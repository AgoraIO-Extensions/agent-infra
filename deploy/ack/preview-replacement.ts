import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { previewNamespace, type PreviewSlot } from "./preview-slot.ts";
import { previewRun } from "./preview-status.ts";

const key = "agent-infra.agora.io/";
const control = "agent-infra-preview-control";
const invalid = "PREVIEW_REPLACE_TARGET_CHANGED";
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

type Client = (args: string[], input?: string) => string;
export type PreviewReplacement = {
	slot: PreviewSlot; namespace: string; oldUid: string; installationId: string;
	branchSha256: string; sourceSha: string; runId: string; attempt: string; newUid?: string;
};

export function previewReplacementRecord(slot: PreviewSlot, kube: Client) {
	const name = slot + "-certificate-backup";
	const annotation = key + slot + "-replacement";
	const args = ["secret", name, "-n", control];
	const fields = ["{{.kind}}", "{{.type}}", "{{.metadata.uid}}", "{{.metadata.resourceVersion}}",
		"{{if .metadata.deletionTimestamp}}deleting{{end}}",
		`{{index .metadata.annotations "${key}certificate-backup"}}`, `{{with index .metadata.annotations "${annotation}"}}{{.}}{{end}}`];
	function read() {
		const values = kube(["get", ...args, "-o", "go-template=" + fields.join("|")]).split("|");
		const [kind, type, objectUid, version, deleting, owner, raw] = values;
		assert(values.length === fields.length && kind === "Secret" && type === "Opaque" && uid.test(objectUid ?? "") && version && !deleting && owner === slot, invalid);
		const claim: PreviewReplacement | undefined = raw ? JSON.parse(raw) : undefined;
		if (raw) {
			assert(claim && typeof claim === "object" && !Array.isArray(claim) && Object.keys(claim).length === (claim.newUid === undefined ? 8 : 9) &&
				(claim.newUid === undefined || (typeof claim.newUid === "string" && uid.test(claim.newUid) && claim.newUid !== claim.oldUid)) && claim.slot === slot && claim.namespace === previewNamespace(slot) && typeof claim.oldUid === "string" && typeof claim.installationId === "string" && uid.test(claim.oldUid) && uid.test(claim.installationId) &&
				typeof claim.branchSha256 === "string" && typeof claim.sourceSha === "string" && /^[a-f0-9]{64}$/u.test(claim.branchSha256) && /^[a-f0-9]{40}$/u.test(claim.sourceSha), invalid);
			previewRun(claim.runId, claim.attempt);
		}
		return { uid: objectUid, version, claim };
	}
	function write(before: ReturnType<typeof read>, claim: PreviewReplacement) {
		// The backup role grants named GET and UPDATE. Preserve the object at its original UID/resourceVersion.
		const object = JSON.parse(kube(["get", ...args, "-o", "json"]));
		assert(object.kind === "Secret" && object.type === "Opaque" && object.metadata?.name === name && object.metadata.namespace === control &&
			object.metadata.uid === before.uid && object.metadata.resourceVersion === before.version && !object.metadata.deletionTimestamp &&
			object.metadata.annotations?.[key + "certificate-backup"] === slot, invalid);
		object.metadata.annotations[annotation] = JSON.stringify(claim);
		kube(["replace", "-f", "-", "-o", "name"], JSON.stringify(object));
		const after = read();
		assert(after.uid === before.uid && isDeepStrictEqual(after.claim, claim), invalid);
		return claim;
	}
	return {
		read: () => read().claim,
		reserve(claim: PreviewReplacement) {
			const before = read();
			if (before.claim?.oldUid === claim.oldUid) {
				assert(isDeepStrictEqual(before.claim, { ...claim, attempt: before.claim.attempt }) && Number(before.claim.attempt) <= Number(claim.attempt), invalid);
				return before.claim;
			}
			return write(before, claim);
		},
		bindSuccessor(claim: PreviewReplacement, newUid: string) {
			const before = read();
			assert(isDeepStrictEqual(before.claim, claim) && uid.test(newUid) && newUid !== claim.oldUid, invalid);
			if (claim.newUid !== undefined) {
				assert(claim.newUid === newUid, invalid);
				return;
			}
			write(before, { ...claim, newUid });
		},
	};
}

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { currentPilotEvidence } from "../pilot-current.ts";
import { pilotGrant, pilotReaderSubject, type PilotGrant } from "../pilot-access.ts";
import { pilotDigest, pilotKey, pilotNamespace } from "../pilot-version.ts";
import { createOnce, localSource } from "./pilot-registration.ts";
import type { RunnerKubectl } from "./runner-status.ts";

const rbac = "rbac.authorization.k8s.io";
const apiVersion = rbac + "/v1";
const mark = "agent-infra.agora.io/pilot-reader";
const allGroups = ["system:authenticated"];

// Only the original authorization owner may bind a separately isolated
// short-lived client. Never bind the production OIDC or deployment account.
export function pilotReaderAccess(grant: PilotGrant) {
	const subject = pilotReaderSubject(grant);
	const digest = pilotDigest(subject);
	const name = "pilot-read-" + digest.slice(0, 32);
	const metadata = { name, namespace: pilotNamespace, annotations: { [mark]: digest } };
	const role = { apiVersion, kind: "Role", metadata,
		rules: [{ apiGroups: [""], resources: ["secrets"], resourceNames: [pilotKey(grant.binding.version)], verbs: ["get"] }] };
	const binding = { apiVersion, kind: "RoleBinding", metadata, roleRef: { apiGroup: rbac, kind: "Role", name },
		subjects: [{ apiGroup: rbac, kind: "User", name: subject }] };
	return { role, binding };
}

type Receipt = { uid: string; resourceVersion: string; marker: string; owner: string };

// The original owner keeps the creation receipt independently of this client.
// Cancellation, timeout and process loss must use the same owner-side cleanup.
// A lost DELETE response may only be followed by reconciliation, never replay.
export async function pilotReaderLease(action: "verify" | "withdraw" | "reconcile", grant: PilotGrant,
	receipt: Receipt, recordDirectory: string, io: RunnerKubectl) {
	try {
		const { role, binding } = pilotReaderAccess(grant);
		const { name, namespace, annotations } = binding.metadata;
		const subject = binding.subjects[0]!.name;
		assert(receipt.marker === annotations[mark] && /^[a-zA-Z0-9-]+$/u.test(receipt.uid) &&
			/^[a-zA-Z0-9_.-]+$/u.test(receipt.resourceVersion));
		assert(typeof receipt.owner === "string" && receipt.owner && receipt.owner !== subject);
		const directory = lstatSync(recordDirectory);
		assert(realpathSync(recordDirectory) === recordDirectory && directory.isDirectory() &&
			directory.uid === process.getuid?.() && (directory.mode & 0o7777) === 0o700);
		const current = () => {
			assert(grant.useOperation && grant.witness);
			currentPilotEvidence("lease-" + action, grant.useOperation, grant.binding.version, grant.witness, {
				permit: pilotDigest(JSON.stringify(grant)), receipt: pilotDigest(JSON.stringify(receipt)),
			});
		};
		current();
		const record = join(recordDirectory, name + ".withdraw");
		const pending = () => lstatSync(record,{throwIfNoEntry:false}) ||
			lstatSync(join(recordDirectory,"pilot-"+grant.useOperation+"-withdraw"),{throwIfNoEntry:false});
		const intent = JSON.stringify({ name, uid: receipt.uid, resourceVersion: receipt.resourceVersion, marker: receipt.marker });
		const read = async (kind: string) => {
			const result = await io.kubectl(["get", kind, name, "-n", namespace, "--ignore-not-found", "-o", "json"]);
			assert(result.status === 0);
			if (!result.stdout) return;
			const value = JSON.parse(result.stdout);
			assert(value.apiVersion === apiVersion && value.kind === kind && value.metadata.name === name &&
				value.metadata.namespace === namespace && !value.metadata.deletionTimestamp &&
				isDeepStrictEqual(value.metadata.annotations, annotations));
			return value;
		};
		const allowed = async (expected: boolean) => {
			const spec = { user: subject, groups: allGroups, resourceAttributes: {
				namespace, resource: "secrets", name: pilotKey(grant.binding.version), verb: "get",
			} };
			const api = "authorization.k8s.io/v1";
			const review = await io.kubectl(["create", "--raw", "/apis/" + api + "/subjectaccessreviews", "-f", "-"],
				JSON.stringify({ apiVersion: api, kind: "SubjectAccessReview", spec }));
			assert(review.status === 0);
			const reply = JSON.parse(review.stdout);
			assert(reply.apiVersion === api && reply.kind === "SubjectAccessReview" && isDeepStrictEqual(reply.spec, spec) &&
				reply.status?.allowed === expected && !reply.status.evaluationError && !reply.status.conditionalDecision &&
				(!expected || !reply.status.denied));
		};
		const reconcile = async () => {
			assert(localSource(record).text === intent && !await read("RoleBinding"));
			await allowed(false);
			assert(!await read("RoleBinding"));
			current();
			return "PILOT_READER_WITHDRAWN";
		};
		if (action === "reconcile") return await reconcile();
		const live = await read("RoleBinding");
		assert(live && live.metadata.uid === receipt.uid && live.metadata.resourceVersion === receipt.resourceVersion &&
			isDeepStrictEqual(live.subjects, binding.subjects) && isDeepStrictEqual(live.roleRef, binding.roleRef));
		if (action === "verify") {
			pilotGrant({ username: subject, groups: allGroups }, "pilot-read",
				{ version: grant.binding.version, sha256: grant.sha256 }, grant, grant.execution);
			const original = await read("Role");
			assert(!pending() && original?.metadata.uid && original.metadata.resourceVersion &&
				isDeepStrictEqual(original.rules, role.rules));
			await allowed(true);
			assert(isDeepStrictEqual(original, await read("Role")) && isDeepStrictEqual(live, await read("RoleBinding")));
			current();
			assert(!pending());
			return "PILOT_READER_BOUND";
		}
		assert(action === "withdraw");
		current();
		createOnce(record, intent);
		try {
			await io.kubectl(["delete", "--raw", "/apis/" + apiVersion + "/namespaces/" + namespace +
				"/rolebindings/" + name, "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions",
				preconditions: { uid: receipt.uid, resourceVersion: receipt.resourceVersion } }));
		} catch { /* Only the original readback can confirm removal. */ }
		return await reconcile();
	} catch {
		throw new Error("PILOT_READER_ACCESS_UNCONFIRMED");
	}
}

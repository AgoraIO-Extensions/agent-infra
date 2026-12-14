import { createHash } from "node:crypto";

export const previewCandidateAdoptionMarker = "preview-slot-status";
export const previewCandidateAdoptionCoordinator =
	"preview-claude-paseo-decisions";
export const previewCandidateAdoptionReceiptKey = "claudePaseoAdoption";
export const previewCandidateDecisionLimit = 128;

type Writer = { runId: string; attempt: string };
type Role = { image: string; assemblySha256: string; configurationUid: string };
export interface PreviewCandidateAdoptionReceiptV1 {
	readonly schemaVersion: 1;
	readonly slot: "p2" | "p3" | "p4" | "p5";
	readonly namespace: string;
	readonly namespaceUid: string;
	readonly installationId: string;
	readonly clusterUid: string;
	readonly markerUid: string;
	readonly release: "agent-infra";
	readonly revision: number;
	readonly source: string;
	readonly agentId: string;
	readonly configurationRevision: number;
	readonly runtimeRevision: number;
	readonly imageDigest: string;
	readonly scopeSha256: string;
	readonly validUntil: number;
	readonly bindingSha256: string;
	readonly archiveSha256: string;
	readonly manifestSha256: string;
	readonly plan: Writer;
	readonly installed: Writer;
	readonly verified: Writer;
	readonly scopeRelease: Writer;
	readonly api: Role;
	readonly worker: Role;
}

const sha = /^[a-f0-9]{64}$/u;
const imageDigest = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const name = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const positive = /^[1-9][0-9]{0,19}$/u;
const immutableImage = /^[a-z0-9][a-z0-9./:-]{0,511}@sha256:[a-f0-9]{64}$/u;

function fields(
	value: unknown,
	keys: readonly string[],
): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== keys.length ||
		!keys.every((key) => Object.hasOwn(value, key))
	)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return value as Record<string, unknown>;
}

function matching(value: unknown, pattern: RegExp) {
	if (typeof value !== "string" || !pattern.test(value))
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return value;
}

function integer(value: unknown) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return value;
}

function writer(value: unknown): Writer {
	const item = fields(value, ["runId", "attempt"]);
	return {
		runId: matching(item.runId, positive),
		attempt: matching(item.attempt, positive),
	};
}

function role(value: unknown): Role {
	const item = fields(value, ["image", "assemblySha256", "configurationUid"]);
	return {
		image: matching(item.image, immutableImage),
		assemblySha256: matching(item.assemblySha256, sha),
		configurationUid: matching(item.configurationUid, uuid),
	};
}

export function parsePreviewCandidateAdoptionReceiptV1(
	value: unknown,
): PreviewCandidateAdoptionReceiptV1 {
	const receipt = fields(value, [
		"schemaVersion",
		"slot",
		"namespace",
		"namespaceUid",
		"installationId",
		"clusterUid",
		"markerUid",
		"release",
		"revision",
		"source",
		"agentId",
		"configurationRevision",
		"runtimeRevision",
		"imageDigest",
		"scopeSha256",
		"validUntil",
		"bindingSha256",
		"archiveSha256",
		"manifestSha256",
		"plan",
		"installed",
		"verified",
		"scopeRelease",
		"api",
		"worker",
	]);
	const slot = receipt.slot;
	if (
		receipt.schemaVersion !== 1 ||
		(slot !== "p2" && slot !== "p3" && slot !== "p4" && slot !== "p5") ||
		receipt.namespace !== `agent-infra-preview-${slot}` ||
		receipt.release !== "agent-infra"
	)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return {
		schemaVersion: 1,
		slot,
		namespace: receipt.namespace,
		namespaceUid: matching(receipt.namespaceUid, uuid),
		installationId: matching(receipt.installationId, uuid),
		clusterUid: matching(receipt.clusterUid, uuid),
		markerUid: matching(receipt.markerUid, uuid),
		release: "agent-infra",
		revision: integer(receipt.revision),
		source: matching(receipt.source, /^[a-f0-9]{40}$/u),
		agentId: matching(receipt.agentId, name),
		configurationRevision: integer(receipt.configurationRevision),
		runtimeRevision: integer(receipt.runtimeRevision),
		imageDigest: matching(receipt.imageDigest, imageDigest),
		scopeSha256: matching(receipt.scopeSha256, sha),
		validUntil: integer(receipt.validUntil),
		bindingSha256: matching(receipt.bindingSha256, sha),
		archiveSha256: matching(receipt.archiveSha256, sha),
		manifestSha256: matching(receipt.manifestSha256, sha),
		plan: writer(receipt.plan),
		installed: writer(receipt.installed),
		verified: writer(receipt.verified),
		scopeRelease: writer(receipt.scopeRelease),
		api: role(receipt.api),
		worker: role(receipt.worker),
	};
}

export function previewCandidateSha256(value: string | Uint8Array) {
	return createHash("sha256").update(value).digest("hex");
}

export function previewCandidateReceiptDigest(
	receipt: PreviewCandidateAdoptionReceiptV1,
) {
	return previewCandidateSha256(
		JSON.stringify(parsePreviewCandidateAdoptionReceiptV1(receipt)),
	);
}

export interface PreviewCandidateDecisionGateV1 {
	readonly namespaceUid: string;
	readonly installationId: string;
	readonly markerUid: string;
	readonly markerVersion: string;
	readonly receiptSha256: string;
	readonly scopeSha256: string;
}

export interface PreviewCandidateDecisionsV1 {
	readonly gate: PreviewCandidateDecisionGateV1;
	readonly open: boolean;
	readonly retired?: boolean;
	readonly decisions: Readonly<Record<string, string>>;
}

export function readPreviewCandidateDecisionsV1(
	data: unknown,
): PreviewCandidateDecisionsV1 {
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	const {
		gate: rawGate,
		open,
		retired,
		...entries
	} = data as Record<string, unknown>;
	if (
		typeof rawGate !== "string" ||
		(open !== "true" && open !== "false") ||
		(retired !== undefined && retired !== "true") ||
		(open === "true" && retired === "true") ||
		Object.keys(entries).length > previewCandidateDecisionLimit
	)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	const gate = fields(JSON.parse(rawGate), [
		"namespaceUid",
		"installationId",
		"markerUid",
		"markerVersion",
		"receiptSha256",
		"scopeSha256",
	]);
	const decisions: Record<string, string> = {};
	for (const [key, value] of Object.entries(entries)) {
		if (!key.startsWith("decision.") || typeof value !== "string")
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		decisions[matching(key.slice(9), uuid)] = matching(
			value,
			/^[a-f0-9-]{36}\.[a-f0-9]{64}$/u,
		);
	}
	return {
		gate: {
			namespaceUid: matching(gate.namespaceUid, uuid),
			installationId: matching(gate.installationId, uuid),
			markerUid: matching(gate.markerUid, uuid),
			markerVersion: matching(gate.markerVersion, positive),
			receiptSha256: matching(gate.receiptSha256, sha),
			scopeSha256: matching(gate.scopeSha256, sha),
		},
		open: open === "true",
		...(retired === "true" ? { retired: true } : {}),
		decisions,
	};
}

export function writePreviewCandidateDecisionsV1(
	state: PreviewCandidateDecisionsV1,
) {
	return {
		gate: JSON.stringify(state.gate),
		open: String(state.open),
		...(state.retired ? { retired: "true" } : {}),
		...Object.fromEntries(
			Object.entries(state.decisions).map(([id, owner]) => [
				`decision.${id}`,
				owner,
			]),
		),
	};
}

export function previewCandidateDecisionOwner(value: {
	readonly role: "api" | "worker";
	readonly process: string;
	readonly instance: string;
	readonly decision: string;
	readonly issuedAt: number;
	readonly operation: string;
}) {
	const { role, process, instance, decision, issuedAt, operation } = value;
	return previewCandidateSha256(
		JSON.stringify({ role, process, instance, decision, issuedAt, operation }),
	);
}

/** The same stable mounted configuration is compared on every ready role Pod. */
export function previewCandidateRoleAssemblyV1(
	pod: {
		readonly spec?: {
			readonly containers?: readonly {
				readonly name?: string;
				readonly image?: string;
				readonly volumeMounts?: readonly {
					readonly name: string;
					readonly mountPath: string;
					readonly subPath?: string;
					readonly subPathExpr?: string;
				}[];
			}[];
			readonly volumes?: readonly {
				readonly name: string;
				readonly secret?: { readonly secretName?: string };
			}[];
		};
	},
	roleName: "platform-api" | "platform-worker",
) {
	const [container, ...others] =
		pod.spec?.containers?.filter((entry) => entry.name === roleName) ?? [];
	if (!container || others.length)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	const mounts = (container.volumeMounts ?? [])
		.flatMap(({ name, mountPath, subPath, subPathExpr }) => {
			const secret = pod.spec?.volumes?.find((entry) => entry.name === name)
				?.secret?.secretName;
			if (!secret) return [];
			return [
				{
					name,
					mountPath,
					subPath: subPath ?? "",
					subPathExpr: subPathExpr ?? "",
					secret,
				},
			];
		})
		.sort((left, right) => left.mountPath.localeCompare(right.mountPath, "en"));
	const path =
		roleName === "platform-api"
			? "/app/deployment"
			: "/var/run/agent-infra/deployment";
	const [configuration, ...duplicates] = mounts.filter(
		(mount) =>
			mount.mountPath === path &&
			mount.subPath === "" &&
			mount.subPathExpr === "",
	);
	if (!configuration || duplicates.length)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return {
		image: matching(container.image, immutableImage),
		assemblySha256: previewCandidateSha256(JSON.stringify(mounts)),
		configurationSecret: configuration.secret,
	};
}

export const previewCandidateDecisionTokenFile = "claude-paseo-adoption-token";

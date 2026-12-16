import { createHash } from "node:crypto";

export type ProductionAdoption = {
	revision: number;
	sourceSha: string;
	version: string;
	publication: { runId: number; attempt: number };
	phase: "legacy" | "compatibility" | "enabled";
	sdkDigest: string;
	workerDigest: string;
	installationSha256: string;
	historySha256: string;
	revisionRecordSha256: string;
	manifestSha256: string;
	releaseSha256: string;
	revisionCreatedAt: string;
};

export type FailedApply = {
	before: ProductionAdoption;
	after?: ProductionAdoption;
	effects: {
		helm: "not-started" | "unknown";
		templatePublication: "not-started" | "unknown";
		secretBaseline: "not-started" | "unknown";
		preflightAdoption: "not-started" | "unknown";
		historyReceipt: "not-started" | "unknown";
		measurement: "not-started" | "unknown";
	};
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const validHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const validDigest = (value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const timestamp = (value: unknown) => typeof value === "string" &&
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) && Number.isFinite(Date.parse(value));

export function isProductionAdoption(value: unknown): value is ProductionAdoption {
	if (!value || typeof value !== "object") return false;
	const observation = value as Partial<ProductionAdoption>;
	return positive(observation.revision) &&
		typeof observation.sourceSha === "string" && /^[0-9a-f]{40}$/u.test(observation.sourceSha) &&
		typeof observation.version === "string" && /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(observation.version) &&
		positive(observation.publication?.runId) && positive(observation.publication?.attempt) &&
		(observation.phase === "legacy" || observation.phase === "compatibility" || observation.phase === "enabled") &&
		validDigest(observation.sdkDigest) && validDigest(observation.workerDigest) &&
		timestamp(observation.revisionCreatedAt) &&
		[observation.installationSha256, observation.historySha256, observation.revisionRecordSha256,
			observation.manifestSha256, observation.releaseSha256].every(validHash);
}

export function adoptedProductionRelease(
	revision: number,
	release: {
		version?: string;
		source: { sha: string; releaseRun: number; attempt: number };
		manifests: Record<string, { images: Record<string, { digest: string }> }>;
	},
	installation: string[],
	history: unknown,
	manifest: string,
	revisionRecord: string,
	phase: unknown,
): ProductionAdoption | undefined {
	// A bounded Helm response at the limit may be truncated. Retained history may
	// start after revision 1, but every remaining revision must be contiguous.
	if (!Array.isArray(history) || history.length === 0 || history.length >= productionAdoptionHistoryLimit ||
		!manifest.trim() || !installation.every(value => typeof value === "string" && value.trim())) return;
	if (!history.every(entry => entry && positive(entry.revision) &&
		typeof entry.updated === "string" && Number.isFinite(Date.parse(entry.updated)) &&
		["deployed", "superseded", "failed"].includes(entry.status))) return;
	const rows = history.map(({ revision, status, updated }) => ({ revision, status, updated }))
		.sort((left, right) => left.revision - right.revision);
	if (rows.at(-1)?.revision !== revision || rows.at(-1)?.status !== "deployed" ||
		rows.filter(row => row.status === "deployed").length !== 1 ||
		rows.some((row, index) => index !== 0 && (row.revision !== rows[index - 1]!.revision + 1 ||
			Date.parse(row.updated) < Date.parse(rows[index - 1]!.updated)))) return;
	const [type, uid, resourceVersion, createdAt, status, extra] = revisionRecord.trim().split("\t");
	if (type !== "helm.sh/release.v1" || !uid || !resourceVersion || status !== "deployed" || extra !== undefined || !timestamp(createdAt)) return;
	const observed = {
		revision,
		sourceSha: release.source.sha,
		version: release.version,
		publication: { runId: release.source.releaseRun, attempt: release.source.attempt },
		phase: phase ?? "legacy",
		sdkDigest: release.manifests["templates-amd64"]?.images.codex?.digest,
		workerDigest: release.manifests["platform-amd64"]?.images.platformWorker?.digest,
		installationSha256: sha256(JSON.stringify(installation)),
		historySha256: sha256(JSON.stringify(rows)),
		revisionRecordSha256: sha256(revisionRecord.trim()),
		manifestSha256: sha256(manifest),
		releaseSha256: sha256(JSON.stringify(release)),
		revisionCreatedAt: createdAt,
	};
	return isProductionAdoption(observed) ? observed : undefined;
}

export const productionAdoptionHistoryLimit = 101;

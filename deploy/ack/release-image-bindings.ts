import { isDeepStrictEqual } from "node:util";

// Release-scoped image bindings of the production lane (workflow Spec §10.3 「部署输入」). The
// private renderer reads `.secrets/prod/release-config/<App source SHA>/image-bindings.json`.
// When a release has no reviewed file, the executor derives one from the file adopted by the
// deployed revision and the release's own image receipt. Errors carry only fixed codes.

const templates = ["claude", "codex", "opencode", "pi"];
const digestPattern = /^sha256:[a-f0-9]{64}$/u;

export type ImageDigests = { CLAUDE: string; CODEX: string; OPENCODE: string; PI: string; RUNTIME_HOST: string; WORKER: string };
type Manifests = Record<string, { images?: Record<string, { digest?: unknown } | undefined> } | undefined>;
type Row = Record<string, unknown> & { templateId: string; imageDigest: string };

const plain = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The six digests the renderer binds, from the release's verified image receipt. */
export function releaseImageDigests(manifests: Manifests): ImageDigests {
	const digest = (manifest: string, key: string): string => {
		const value = manifests?.[manifest]?.images?.[key]?.digest;
		if (typeof value !== "string" || !digestPattern.test(value)) throw new Error("DEPLOY_RELEASE_INVALID");
		return value;
	};
	return {
		CLAUDE: digest("templates-amd64", "claude"),
		CODEX: digest("templates-amd64", "codex"),
		OPENCODE: digest("templates-amd64", "opencode"),
		PI: digest("templates-amd64", "pi"),
		RUNTIME_HOST: digest("runtime-host", "runtimeHost"),
		WORKER: digest("platform-amd64", "platformWorker"),
	};
}

/**
 * Keeps every deployed row and adds, for each row that is current in the deployed file, one copy
 * bound to the new template digest. Other fields and top-level keys stay unchanged.
 */
export function deriveImageBindings(base: Uint8Array, digests: ImageDigests): { bytes: Buffer; rows: { api: number; worker: number } } {
	const invalid = () => new Error("DEPLOY_IMAGE_BINDINGS_BASE_INVALID");
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base));
	} catch {
		throw invalid();
	}
	if (!plain(value) || !plain(value.digests) || !plain(value.bindings)) throw invalid();
	const deployed = value.digests;
	if (templates.some(id => typeof deployed[id.toUpperCase()] !== "string" || !digestPattern.test(deployed[id.toUpperCase()] as string)))
		throw invalid();
	const next = digests as Record<string, string>;
	const role = (rows: unknown): Row[] => {
		if (!Array.isArray(rows) || rows.some(row => !plain(row) || typeof row.templateId !== "string" || typeof row.imageDigest !== "string"))
			throw invalid();
		const derived = [...rows] as Row[];
		for (const row of rows as Row[]) {
			const key = row.templateId.toUpperCase();
			if (!templates.includes(row.templateId) || row.imageDigest !== deployed[key]) continue;
			const copy = { ...row, imageDigest: next[key]! };
			// A redeploy of the deployed images reproduces the deployed rows.
			if (!derived.some(existing => isDeepStrictEqual(existing, copy))) derived.push(copy);
		}
		return derived;
	};
	const api = role(value.bindings.api);
	const worker = role(value.bindings.worker);
	const derived = { ...value, digests: { ...digests }, bindings: { ...value.bindings, api, worker } };
	return { bytes: Buffer.from(`${JSON.stringify(derived, null, 2)}\n`), rows: { api: api.length, worker: worker.length } };
}

/** Reads only the two counts of the private renderer's cache group overflow. */
export function cacheGroupOverflow(output: string): { groups: number; limit: number } | undefined {
	const match = /\bCACHE_GROUP_LIMIT_EXCEEDED: (\d{1,9}) > (\d{1,9})\b/u.exec(output);
	return match ? { groups: Number(match[1]), limit: Number(match[2]) } : undefined;
}

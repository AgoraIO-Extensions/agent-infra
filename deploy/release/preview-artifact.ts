import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repository = "AgoraIO-Extensions/agent-infra";
const receiptLimit = 64 * 1024;

export function previewArtifactReader(env: NodeJS.ProcessEnv, token: string | undefined, temp = env.RUNNER_TEMP!, timeout?: (limit: number) => number) {
	const api = (path: string, flags: string[] = [], maxBuffer = 16 * 1024 * 1024) =>
		execFileSync("gh", ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10", ...flags, `repos/${repository}/${path}`], {
			env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: token },
			timeout: timeout?.(60_000) ?? 60_000, killSignal: timeout ? "SIGKILL" : undefined, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
		});
	const json = (path: string, paginate = false) => JSON.parse(api(path, paginate ? ["--paginate", "--slurp"] : []).toString());
	const jobLog = (id: number) => api(`actions/jobs/${id}/logs`, ["--allow-escape-sequences"]).toString();

	// Only an empty run-scoped listing means the producer may still be uploading.
	function readVerified(runId: number, name: string, member: string,
		{ allowExpired = false, listed }: { allowExpired?: boolean; listed?: (count: number) => void } = {}) {
		const { artifacts, total_count } = json(`actions/runs/${runId}/artifacts?name=${name}&per_page=2`);
		// Record cardinality at this read, without re-listing after an error.
		if (Array.isArray(artifacts) && (total_count === artifacts.length || artifacts.length > 1)) listed?.(artifacts.length);
		assert(Array.isArray(artifacts) && (total_count === undefined || total_count === artifacts.length), "PREVIEW_ARTIFACT_INVALID");
		if (artifacts.length === 0) return;
		const [artifact] = artifacts;
		assert(artifacts.length === 1 && artifact?.name === name &&
			Number.isSafeInteger(artifact.id) && artifact.id > 0 && (!artifact.workflow_run || artifact.workflow_run.id === runId),
		"PREVIEW_ARTIFACT_INVALID");
		if (allowExpired && artifact.expired === true) return;
		assert(artifact.expired === false && Number.isSafeInteger(artifact.size_in_bytes) &&
			artifact.size_in_bytes > 0 && artifact.size_in_bytes <= receiptLimit, "PREVIEW_ARTIFACT_INVALID");
		const zip = api(`actions/artifacts/${artifact.id}/zip`, [], receiptLimit);
		assert(zip.length === artifact.size_in_bytes, "PREVIEW_ARTIFACT_INVALID");
		assert(`sha256:${createHash("sha256").update(zip).digest("hex")}` === artifact.digest, "PREVIEW_ARTIFACT_DIGEST_INVALID");
		const dir = mkdtempSync(join(temp, "preview-receipt-"));
		try {
			const file = join(dir, "receipt.zip");
			writeFileSync(file, zip, { mode: 0o600 });
			const unzip = (...args: string[]) => execFileSync("unzip", args, {
				env: { PATH: env.PATH }, timeout: timeout?.(10_000) ?? 10_000, killSignal: timeout ? "SIGKILL" : undefined, maxBuffer: receiptLimit, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
			});
			assert(unzip("-Z1", file) === member + "\n", "PREVIEW_ARTIFACT_INVALID");
			return { text: unzip("-p", file, member), id: artifact.id as number, digest: artifact.digest as string, run: artifact.workflow_run };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	return { json, readVerified, jobLog, read: (runId: number, name: string, member: string, options?: { allowExpired?: boolean }) => readVerified(runId, name, member, options)?.text };
}

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repository = "AgoraIO-Extensions/agent-infra";
const sha40 = /^[a-f0-9]{40}$/u;

export function main(phase: string, env: NodeJS.ProcessEnv) {
	if (phase !== "plan") throw new Error("PREVIEW_PHASE_INVALID");
	if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REPOSITORY !== repository ||
		env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		!sha40.test(env.GITHUB_SHA ?? "") || !env.GITHUB_WORKSPACE) throw new Error("PREVIEW_EXECUTOR_UNTRUSTED");
	const git = (...args: string[]) => spawnSync("git", args, {
		cwd: env.GITHUB_WORKSPACE, env, encoding: "utf8", timeout: 120_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const mainSha = env.GITHUB_SHA!;
	const head = git("rev-parse", "HEAD");
	if (head.status !== 0 || head.stdout.trim() !== mainSha) throw new Error("PREVIEW_EXECUTOR_UNTRUSTED");

	const inputs = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs;
	const branch: unknown = inputs?.branch;
	const sourceSha: unknown = inputs?.source_sha;
	if (typeof sourceSha !== "string" || !sha40.test(sourceSha)) throw new Error("PREVIEW_SOURCE_INVALID");
	if (typeof branch !== "string" || !branch || git("check-ref-format", `refs/heads/${branch}`).status !== 0)
		throw new Error("PREVIEW_BRANCH_INVALID");

	// A commit can be visible through the shared fork network. Require reachability
	// from the explicit heads ref fetched from the canonical public repository.
	const fetched = git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--filter=tree:0",
		`https://github.com/${repository}.git`, `refs/heads/${branch}`);
	if (fetched.status !== 0) throw new Error("PREVIEW_BRANCH_UNAVAILABLE");
	const tip = git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
	const branchTipSha = tip.stdout.trim();
	if (tip.status !== 0 || !sha40.test(branchTipSha)) throw new Error("PREVIEW_BRANCH_UNAVAILABLE");
	if (git("cat-file", "-t", sourceSha).stdout.trim() !== "commit" ||
		git("merge-base", "--is-ancestor", sourceSha, branchTipSha).status !== 0)
		throw new Error("PREVIEW_SOURCE_OUTSIDE_BRANCH");
	if (git("merge-base", "--is-ancestor", mainSha, sourceSha).status !== 0)
		throw new Error("PREVIEW_SOURCE_REBASE_REQUIRED");

	const plan = { slot: "p1", mainSha, sourceSha, branchTipSha };
	writeFileSync(join(env.RUNNER_TEMP!, "preview-source.json"), JSON.stringify(plan) + "\n");
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `source_sha=${sourceSha}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv[2], process.env);
	} catch (error) {
		console.error(error instanceof Error && /^PREVIEW_[A-Z_]+$/u.test(error.message) ? error.message : "PREVIEW_PLAN_FAILED");
		process.exitCode = 1;
	}
}

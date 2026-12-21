import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { previewBrowserBinding } from "../release/standard-browser.mjs";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { previewRecoveryTarget } from "./preview-recovery-input.ts";
import { previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { previewSourceCheckBinding, previewSourceCheckCommand } from "./preview-source-check.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const sha40 = /^[a-f0-9]{40}$/u;
const parentPath = ".github/workflows/deploy-preview.yml";
const parentWorkflow = `${repository}/${parentPath}@refs/heads/main`;
const childWorkflow = `${repository}/.github/workflows/prepare-preview-images.yml@refs/heads/main`;
type Wait = () => Promise<void>;

function runNumber(input: unknown) {
	assert(typeof input === "string" && /^[1-9]\d*$/u.test(input) && Number.isSafeInteger(Number(input)), "PREVIEW_PARENT_INPUT_INVALID");
	return Number(input);
}

async function parentSource(env: NodeJS.ProcessEnv, slot: PreviewSlot, parentRunId: number, parentAttempt: number, branch: string, sourceSha: string, browserDeclarationSha256: string | undefined, wait: Wait) {
	assert(env.GITHUB_WORKFLOW_REF === childWorkflow && env.GH_TOKEN, "PREVIEW_EXECUTOR_UNTRUSTED");
	const childId = runNumber(env.GITHUB_RUN_ID);
	const { json, read } = previewArtifactReader(env, env.GH_TOKEN);
	const workflow = json("actions/workflows/deploy-preview.yml");
	const runPath = `actions/runs/${parentRunId}`;
	const parent = json(`${runPath}/attempts/${parentAttempt}`);
	assert(workflow.path === parentPath && workflow.name === "Deploy preview" && Number.isSafeInteger(workflow.id) && workflow.id > 0 &&
		parent.workflow_id === workflow.id && [parentPath, parentPath + "@main", parentPath + "@refs/heads/main"].includes(parent.path) &&
		parent.id === parentRunId && parent.run_attempt === parentAttempt && parent.head_branch === "main" &&
		parent.repository?.full_name === repository && parent.head_repository?.full_name === repository &&
		parent.event === "workflow_dispatch" &&
		["deploy", "sample-browser-source"].some(command => parent.display_title === `deploy-preview | ${slot} | ${command}`) &&
		typeof parent.head_sha === "string" && sha40.test(parent.head_sha), "PREVIEW_PARENT_UNTRUSTED");
	const requireAncestor = (base: string, head: string) => {
		if (base !== head) assert(json(`compare/${base}...${head}?per_page=1`).status === "ahead", "PREVIEW_PARENT_ANCESTRY_INVALID");
	};
	requireAncestor(parent.head_sha, env.GITHUB_SHA!);
	const branchHash = createHash("sha256").update(branch, "utf8").digest("hex");
	const maxPolls = 24;
	for (let poll = 1; poll <= maxPolls; poll++) {
		const receipt = read(parentRunId, `preview-parent-source-${parentAttempt}`, "preview-parent-source.json");
		// Run artifacts span all attempts. Reject a superseded attempt even if its ZIP is still present.
		const current = json(runPath);
		assert(current.id === parentRunId && current.run_attempt === parentAttempt && current.head_sha === parent.head_sha, "PREVIEW_PARENT_ATTEMPT_STALE");
		if (receipt !== undefined) {
			const claim = JSON.parse(receipt);
			assert(claim?.slot === slot && claim.parentRunId === parentRunId && claim.parentAttempt === parentAttempt &&
				claim.browserDeclarationSha256 === browserDeclarationSha256 && claim.prepareRunId === childId && claim.mainSha === parent.head_sha && claim.sourceSha === sourceSha &&
				claim.branchSha256 === branchHash && typeof claim.branchTipSha === "string" && sha40.test(claim.branchTipSha), "PREVIEW_PARENT_SOURCE_MISMATCH");
			requireAncestor(sourceSha, claim.branchTipSha);
			assert(claim.previewSlot === undefined || claim.previewSlot === slot, "PREVIEW_PARENT_SOURCE_MISMATCH");
			return { mainSha: parent.head_sha as string, previewSlot: claim.previewSlot };
		}
		if (current.status === "completed" || poll === maxPolls) break;
		await wait();
	}
	throw new Error("PREVIEW_PARENT_SOURCE_MISSING");
}

export async function main(phase: string, env: NodeJS.ProcessEnv, wait: Wait = () => delay(5_000)) {
	if (phase !== "plan") throw new Error("PREVIEW_PHASE_INVALID");
	if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REPOSITORY !== repository ||
		env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		(env.GITHUB_WORKFLOW_REF !== parentWorkflow && env.GITHUB_WORKFLOW_REF !== childWorkflow) ||
		!sha40.test(env.GITHUB_SHA ?? "") || !env.GITHUB_WORKSPACE) throw new Error("PREVIEW_EXECUTOR_UNTRUSTED");
	const git = (...args: string[]) => spawnSync("git", args, {
		cwd: env.GITHUB_WORKSPACE, env: { ...env, GH_TOKEN: undefined }, encoding: "utf8", timeout: 120_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const mainSha = env.GITHUB_SHA!;
	const head = git("rev-parse", "HEAD");
	if (head.status !== 0 || head.stdout.trim() !== mainSha) throw new Error("PREVIEW_EXECUTOR_UNTRUSTED");

	const inputs = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8")).inputs;
	const sourceCheck = env.GITHUB_WORKFLOW_REF === parentWorkflow && inputs?.command === previewSourceCheckCommand
		? previewSourceCheckBinding(inputs, env) : undefined;
	if (env.GITHUB_WORKFLOW_REF === parentWorkflow && inputs) previewRecoveryTarget(inputs);
	const slot = previewSlot(inputs?.slot);
	const browserDeclarationSha256 = previewBrowserBinding(inputs.browser_declaration, slot);
	const branch: unknown = inputs?.branch;
	const sourceSha: unknown = inputs?.source_sha;
	if (typeof sourceSha !== "string" || !sha40.test(sourceSha)) throw new Error("PREVIEW_SOURCE_INVALID");
	if (typeof branch !== "string" || !branch || git("check-ref-format", `refs/heads/${branch}`).status !== 0)
		throw new Error("PREVIEW_BRANCH_INVALID");
	const { parent_run_id: parentId = "", parent_attempt: parentAttempt = "" } = inputs;
	const delegated = parentId !== "" || parentAttempt !== "";
	const admission = delegated
		? await parentSource(env, slot, runNumber(parentId), runNumber(parentAttempt), branch, sourceSha, browserDeclarationSha256, wait)
		: { mainSha, previewSlot: slot };

	// A commit can be visible through the shared fork network. Require reachability
	// from the explicit heads ref fetched from the canonical public repository.
	// A shallow child checkout can cut off an admitted source behind its own HEAD.
	const deepen = delegated && git("rev-parse", "--is-shallow-repository").stdout.trim() === "true" ? ["--unshallow"] : [];
	const fetched = git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--filter=tree:0",
		...deepen, `https://github.com/${repository}.git`, `refs/heads/${branch}`);
	if (fetched.status !== 0) throw new Error("PREVIEW_BRANCH_UNAVAILABLE");
	const tip = git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
	const branchTipSha = tip.stdout.trim();
	if (tip.status !== 0 || !sha40.test(branchTipSha)) throw new Error("PREVIEW_BRANCH_UNAVAILABLE");
	if (git("cat-file", "-t", sourceSha).stdout.trim() !== "commit" ||
		git("merge-base", "--is-ancestor", sourceSha, branchTipSha).status !== 0)
		throw new Error("PREVIEW_SOURCE_OUTSIDE_BRANCH");
	const formal = env.GITHUB_WORKFLOW_REF === parentWorkflow;
	if (formal && git("merge-base", "--is-ancestor", sourceSha, admission.mainSha).status !== 0)
		throw new Error("PREVIEW_SOURCE_NOT_ON_MAIN");
	if (!formal && git("merge-base", "--is-ancestor", admission.mainSha, sourceSha).status !== 0 &&
		!(delegated && git("merge-base", "--is-ancestor", sourceSha, admission.mainSha).status === 0))
		throw new Error("PREVIEW_SOURCE_REBASE_REQUIRED");

	if (sourceCheck) {
		assert(env.GITHUB_OUTPUT, "PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID");
		appendFileSync(env.GITHUB_OUTPUT, `source_check=${sourceCheck}\n`);
		return;
	}
	const plan = { slot, mainSha, sourceSha, branchTipSha, browserDeclarationSha256, previewSlot: admission.previewSlot };
	writeFileSync(join(env.RUNNER_TEMP!, "preview-source.json"), JSON.stringify(plan) + "\n");
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `source_sha=${sourceSha}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await main(process.argv[2], process.env);
	} catch (error) {
		console.error(error instanceof Error && /^PREVIEW_[A-Z_]+$/u.test(error.message) ? error.message : "PREVIEW_PLAN_FAILED");
		process.exitCode = 1;
	}
}

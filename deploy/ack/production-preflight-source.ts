import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { dispatchSha } from "./app-executor.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const main = "refs/heads/main";
const workflowPath = repository + "/.github/workflows/deploy-production.yml";
const workflow = workflowPath + "@" + main;
const sha40 = /^[a-f0-9]{40}$/u;
const sourceInvalid = "PRODUCTION_PREFLIGHT_SOURCE_INVALID";

function checkout(path: string) {
	assert(isAbsolute(path), sourceInvalid);
	const root = realpathSync(path);
	assert(lstatSync(root).isDirectory(), sourceInvalid);
	const git = (args: string[], statuses = [0]) => {
		const result = spawnSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", root,
			"-c", "core.autocrlf=false", "-c", "core.filemode=true", ...args], {
			env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024, timeout: 30_000,
		});
		assert(!result.error && result.status !== null && statuses.includes(result.status), sourceInvalid);
		return result.stdout;
	};
	assert(realpathSync(git(["rev-parse", "--show-toplevel"]).trimEnd()) === root, sourceInvalid);
	const clean = (tree: string) => {
		assert(!git(["diff-index", "--cached", "--name-only", "--ignore-submodules=none", tree, "--"]) &&
			!git(["diff-files", "--name-only", "--ignore-submodules=none", "--"]) &&
			!git(["ls-files", "--others", "--exclude-standard", "-z"]), sourceInvalid);
		const indexed = git(["ls-files", "-v", "-z"]).split("\0").filter(Boolean);
		assert(indexed.every(file => file.startsWith("H ")), sourceInvalid);
		return new Set(indexed.map(file => file.slice(2)));
	};
	return { root, git, clean };
}

/** Select the separately pinned App; its parser reads the complete manifest rendered by the caller. */
export function verifyProductionPreflightApp(worktree: string, toolsSha: string, selected?: string) {
	assert(sha40.test(toolsSha), sourceInvalid);
	const app = checkout(worktree);
	assert((selected === undefined || (isAbsolute(selected) && realpathSync(selected) === app.root)) &&
		app.git(["rev-parse", "--verify", "HEAD"]).trimEnd() === toolsSha, sourceInvalid);
	const tracked = app.clean(toolsSha);
	const packageFile = join(app.root, "package.json");
	assert(tracked.has("package.json") && lstatSync(packageFile).isFile(), sourceInvalid);
	return packageFile;
}

/** Use the commit metadata and index populated by the protected production workflow. */
function productionPreflightDispatch(env: NodeJS.ProcessEnv) {
	const sha = dispatchSha(env) ?? "";
	const runner = env.RUNNER_TEMP ?? "";
	assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === main &&
		env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_WORKFLOW_REF === workflow && env.GITHUB_WORKFLOW_SHA === sha &&
		sha40.test(sha) && isAbsolute(runner), sourceInvalid);
	// Plan and Apply download GitHub's commit metadata before validating their codeload archive.
	const metadataPath = join(realpathSync(runner), "executor-commit.json");
	assert(lstatSync(metadataPath).isFile(), sourceInvalid);
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	const tree = metadata.tree?.sha;
	const declaredTree = env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE;
	assert(metadata.sha === sha && typeof tree === "string" && sha40.test(tree) &&
		(declaredTree === undefined || declaredTree === tree), sourceInvalid);

	const executor = checkout(env.GITHUB_WORKSPACE ?? "");
	const head = executor.git(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1]).trimEnd();
	if (!head) {
		// An unborn archive has a normal symbolic branch but no commit references.
		const reference = executor.git(["symbolic-ref", "--quiet", "HEAD"]).trimEnd();
		assert(reference.startsWith("refs/heads/") && !executor.git(["for-each-ref"]), sourceInvalid);
	} else {
		assert(head === sha &&
			executor.git(["rev-parse", "--verify", "HEAD^{tree}"]).trimEnd() === tree, sourceInvalid);
	}

	const tracked = executor.clean(tree);
	const file = (entry: string, required = true) => {
		const path = join(executor.root, entry);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!required && !info && !tracked.has(entry)) return;
		assert(tracked.has(entry) && info?.isFile() && realpathSync(path) === path, sourceInvalid);
		return path;
	};
	return { root: executor.root, sha, tree, file };
}

export function isProductionPreflightWorkflow(env: NodeJS.ProcessEnv) {
	return env.GITHUB_WORKFLOW_REF?.startsWith(workflowPath + "@") === true;
}

export function resolveProductionPreflightSource(env: NodeJS.ProcessEnv = process.env) {
	return productionPreflightDispatch(env).file("deploy/ack/standard-template-registry-preflight.ts")!;
}

export function resolveProductionPreflightCapacitySource(env: NodeJS.ProcessEnv = process.env) {
	const dispatch = productionPreflightDispatch(env);
	const capacity = dispatch.file("deploy/ack/workload-capacity.ts")!;
	for (const file of [
		"deploy/ack/template-capacity-policy.ts", "deploy/ack/paseo-template.mjs", "deploy/ack/private-input.ts",
		"packages/platform-core/src/workload-resource-configuration.ts",
	]) dispatch.file(file);
	return { ...dispatch, capacity };
}

import type { PreviewSlot } from "./preview-slot.ts";

// Workflow Spec §10.3 「部署输入」: a run keeps the deployment repository commit it recorded. It continues
// while the changes from that commit to the current main leave the environment's input paths untouched.

export type DeploymentEnvironment = "prod" | PreviewSlot;

/** The deployment repository input paths of one environment. A trailing `/` covers the whole directory. */
export function deploymentInputPaths(environment: DeploymentEnvironment): string[] {
	return [
		`agent-infra/values-${environment}.yaml`,
		`agent-infra/values-generic-chart-${environment}.yaml`,
		`agent-infra/environments/${environment}/`,
		`agent-infra/.secrets/${environment}/`,
		"agent-infra/releases/",
		"agent-infra/values.schema.json",
		"agent-infra/deploy.sh",
		"agent-infra/scripts/",
	];
}

export function countDeploymentInputChanges(paths: Iterable<string>, environment: DeploymentEnvironment): number {
	const inputs = deploymentInputPaths(environment);
	let count = 0;
	for (const path of paths)
		if (inputs.some(input => input.endsWith("/") ? path.startsWith(input) : path === input)) count++;
	return count;
}

/** Runs git in the history repository. The caller presets `-C`, environment and logging; it never throws. */
export type HistoryGit = (args: string[]) => { status: number | null; stdout: string };

/**
 * Reads main's committed history in a separate blobless repository, so the executor's checkout keeps its
 * depth and working tree. Only commits and trees are read; no blob is fetched.
 */
export function deploymentRepositoryHistory(git: HistoryGit, remote: string, options: { requireOmittedBlobs?: boolean } = {}) {
	const run = (args: string[]) => {
		const result = git(args);
		if (result.status !== 0) throw new Error("DEPLOYMENT_HISTORY_UNAVAILABLE");
		return result.stdout;
	};
	const fetch = (depth: string[]) => {
		run(["fetch", "--quiet", "--no-tags", "--filter=blob:none", ...depth, "origin", "+refs/heads/main:refs/heads/main"]);
		// A server that ignores the filter sends every blob; refuse instead of reading them.
		if (options.requireOmittedBlobs && !run(["rev-list", "--objects", "--missing=print", "refs/heads/main"]).split("\n").some(line => line.startsWith("?")))
			throw new Error("DEPLOYMENT_HISTORY_UNFILTERED");
	};
	const head = () => run(["rev-parse", "--verify", "refs/heads/main^{commit}"]).trim();
	let initialized = false;
	return {
		/** Counts the environment's input paths changed from `from` to `to`, or undefined when `from` does not lead to `to` on main. */
		changes(from: string, to: string, environment: DeploymentEnvironment): { main: string; changed: number } | undefined {
			if (!initialized) {
				run(["init", "--quiet", "--bare"]);
				run(["remote", "add", "origin", remote]);
				run(["config", "remote.origin.promisor", "true"]);
				run(["config", "remote.origin.partialclonefilter", "blob:none"]);
				fetch(["--depth=1"]);
				initialized = true;
			} else fetch([]);
			let main = head();
			let target = to === "main" ? main : to;
			for (let depth = 256; ; depth *= 2) {
				// Listing commits never fetches a missing object, unlike resolving one.
				const listed = new Set(run(["rev-list", "refs/heads/main"]).split("\n"));
				if (listed.has(from) && listed.has(target)) {
					if (from === target) break;
					const ancestor = git(["merge-base", "--is-ancestor", from, target]).status;
					if (ancestor === 0) break;
					if (ancestor !== 1) throw new Error("DEPLOYMENT_HISTORY_UNAVAILABLE");
				}
				if (run(["rev-parse", "--is-shallow-repository"]).trim() !== "true") return undefined;
				fetch([`--deepen=${depth}`]);
				main = head();
				if (to === "main") target = main;
			}
			// Compare committed trees only. Both sides of a rename count, and a reverted change counts as none.
			const paths = run(["diff-tree", "-r", "--name-only", "--no-renames", "-z", from, target, "--", "agent-infra"]).split("\0").filter(Boolean);
			return { main, changed: countDeploymentInputChanges(paths, environment) };
		},
	};
}

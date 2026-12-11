import { cpSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The dispatch commit's executor runs every command: orchestration, ledger, gates and receipts
// (workflow Spec §10.3 「源码传输」, ADR-0069). The selected App source supplies only these
// App-dependent rendering and validation modules, never a replacement from the dispatch commit.
export const appSourceModules = [
	"deploy/ack/chart",
	"deploy/ack/template-model-preflight.mjs",
	"deploy/ack/template-validation.mjs",
] as const;
export type AppSourceModule = typeof appSourceModules[number];

/** The commit the workflow run was dispatched from, which is the running executor commit. */
export function dispatchSha(env: NodeJS.ProcessEnv): string | undefined {
	return env.GITHUB_SHA;
}

// lstat never follows a symlink; a path through a non-directory counts as missing.
const entry = (path: string) => {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
};
const isFile = (path: string) => entry(path)?.isFile() === true;

/** Refuses an App source that lacks any module; symlinks are refused, not followed. */
export function requireAppSourceModules(root: string, failure: string): string[] {
	if (!entry(join(root, "deploy/ack/chart"))?.isDirectory() || !isFile(join(root, "deploy/ack/chart/Chart.yaml")) ||
		!isFile(join(root, "deploy/ack/template-model-preflight.mjs")) || !isFile(join(root, "deploy/ack/template-validation.mjs")))
		throw new Error(failure);
	return [...appSourceModules];
}

/** Imports an App source module that exports every named function; import errors propagate unchanged. */
export async function loadAppSourceModule(root: string, path: Exclude<AppSourceModule, "deploy/ack/chart">,
	names: readonly string[], failure: string): Promise<Record<string, any>> {
	const file = join(root, path);
	if (!isFile(file)) throw new Error(failure);
	const module = await import(pathToFileURL(file).href);
	if (!names.every(name => typeof module[name] === "function")) throw new Error(failure);
	return module;
}

/**
 * Builds `target/deploy/ack` with a copy of the App source chart and links to every other dispatch entry, and
 * returns the copied chart. The private entry runs publication and Eval entries from `$AGENT_INFRA_CHART_DIR/..`,
 * so they stay the dispatch commit's. A symlinked chart would not do: the kernel resolves `link/..` in its target.
 */
export function composeAppChart(root: string, dispatchAck: string, target: string): string {
	rmSync(target, { recursive: true, force: true });
	const ack = join(target, "deploy/ack");
	mkdirSync(ack, { recursive: true, mode: 0o700 });
	for (const entry of readdirSync(dispatchAck))
		if (entry !== "chart") symlinkSync(join(dispatchAck, entry), join(ack, entry));
	const chart = join(ack, "chart");
	cpSync(join(root, "deploy/ack/chart"), chart, { recursive: true });
	return chart;
}

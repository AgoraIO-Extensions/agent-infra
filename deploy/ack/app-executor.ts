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
type AppSourceScript = Exclude<AppSourceModule, "deploy/ack/chart">;

/** The functions the dispatch commit calls from each App source script. */
export const appSourceExports: Record<AppSourceScript, readonly string[]> = {
	"deploy/ack/template-model-preflight.mjs": ["validateTemplatePreflightJob", "prepareDeployedTemplatePreflightJob", "renderTemplatePreflightPod"],
	"deploy/ack/template-validation.mjs": ["templatePreflightValidationReceipt", "assertTemplateCapacityReceipt",
		"readTemplateValidationAdoptionInputs", "validateTemplateValidationExpectations"],
};

/** The commit the workflow run was dispatched from, which is the running executor commit. */
export function dispatchSha(env: NodeJS.ProcessEnv): string | undefined {
	return env.GITHUB_SHA;
}

// lstat never follows a symlink.
const entry = (path: string) => {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
};
// Every component of `path` below `root` is a real directory and the last one a regular file or directory,
// so no symlink on the way can lead out of the verified App checkout.
function plainPath(root: string, path: string, last: "file" | "directory"): boolean {
	const parts = path.split("/");
	return parts.every((_, index) => {
		const stat = entry(join(root, ...parts.slice(0, index + 1)));
		return index === parts.length - 1 && last === "file" ? stat?.isFile() === true : stat?.isDirectory() === true;
	});
}
// The chart Helm receives holds only regular files and directories.
function plainTree(path: string): boolean {
	const stat = entry(path);
	return stat?.isFile() === true || (stat?.isDirectory() === true && readdirSync(path).every(name => plainTree(join(path, name))));
}

/** Refuses an App source chart that is missing, reached through a symlink or contains anything but files and directories. */
export function requireAppSourceChart(root: string, failure: string): AppSourceModule[] {
	const chart = "deploy/ack/chart";
	if (!plainPath(root, chart, "directory") || !plainTree(join(root, chart)) || !entry(join(root, chart, "Chart.yaml"))?.isFile())
		throw new Error(failure);
	return [chart];
}

/** Imports an App source script that exports every named function; any other outcome is `failure`. */
export async function loadAppSourceModule(root: string, path: AppSourceScript | "packages/model-catalog/dist/index.mjs" | "packages/contracts/dist/runtime/index.mjs",
	names: readonly string[], failure: string): Promise<Record<string, any>> {
	if (!plainPath(root, path, "file")) throw new Error(failure);
	let module: Record<string, any>;
	try {
		module = await import(pathToFileURL(join(root, path)).href);
	} catch (cause) {
		throw new Error(failure, { cause });
	}
	if (!names.every(name => typeof module[name] === "function")) throw new Error(failure);
	return module;
}

/**
 * Imports both App source scripts with the functions the dispatch commit calls. Each path joins `loaded` as soon as
 * it loads, so a receipt built from `loaded` still lists the earlier script when a later one is refused.
 */
export async function loadAppSourceScripts(root: string, failure: string, loaded: string[] = []): Promise<string[]> {
	for (const path of Object.keys(appSourceExports) as AppSourceScript[]) {
		await loadAppSourceModule(root, path, appSourceExports[path], failure);
		loaded.push(path);
	}
	return loaded;
}

/**
 * Builds `target/deploy/ack` with a copy of the App source chart and links to every other dispatch entry, and
 * returns the copied chart. The private entry runs publication and Eval entries from `$AGENT_INFRA_CHART_DIR/..`,
 * so they stay the dispatch commit's. A symlinked chart would not do: the kernel resolves `link/..` in its target.
 * Call it only after `requireAppSourceChart`, so the copy holds only the App checkout's own files.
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

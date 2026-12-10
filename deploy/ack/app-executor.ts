import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Executor selection shared by the production and preview deploy executors (workflow Spec §10.3 「源码传输」).
// An App source carrying this marker runs its own executor; older sources keep the dispatch commit's executor.
export const appExecutorMarker = "deploy/ack/app-executor.json";
export const appExecutorProtocol = { production: 1, preview: 1 } as const;

/** The commit the workflow run was dispatched from. GITHUB_SHA names the running executor commit. */
export function dispatchSha(env: NodeJS.ProcessEnv): string | undefined {
	return env.AGENT_INFRA_DISPATCH_SHA ?? env.GITHUB_SHA;
}

export function appExecutorSupport(root: string, kind: keyof typeof appExecutorProtocol): "absent" | "supported" | "unsupported" {
	const file = join(root, appExecutorMarker);
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return "absent";
	if (!stat.isFile()) return "unsupported";
	let marker: unknown;
	try { marker = JSON.parse(readFileSync(file, "utf8")); } catch { return "unsupported"; }
	const value = marker as Record<string, unknown> | null;
	if (value?.schemaVersion !== 1) return "unsupported";
	if (!Object.hasOwn(value, kind)) return "absent";
	return value[kind] === appExecutorProtocol[kind] ? "supported" : "unsupported";
}

/**
 * Runs an App source entry as the executor and resolves its exit status; runner cancellation reaches the child.
 * onSpawn runs only after the child process has started.
 */
export async function runAppExecutor(entry: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, onSpawn?: () => void): Promise<number> {
	const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: "inherit" });
	if (onSpawn) child.once("spawn", onSpawn);
	const interrupt = () => child.kill("SIGINT");
	const terminate = () => child.kill("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		return await new Promise<number>(resolve => {
			child.once("error", () => resolve(1));
			child.once("close", status => resolve(status ?? 1));
		});
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

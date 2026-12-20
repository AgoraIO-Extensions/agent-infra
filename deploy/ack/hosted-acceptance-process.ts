import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

export type CommandOptions = { input?: string | Uint8Array; timeout?: number };
export type RunCommand = (program: "kubectl" | "tar", args: string[], options?: CommandOptions) => Buffer;
export type Kubectl = (args: string[], options?: CommandOptions) => Buffer;
export type Forward = { port: number; close(): void | Promise<void> };

export const command: RunCommand = (program, args, { input, timeout = 45_000 } = {}) => {
	const result = spawnSync(program, args, { input, timeout, maxBuffer: 96 * 1024 * 1024, killSignal: "SIGKILL" });
	if (result.status !== 0) throw new Error("ACCEPTANCE_HOSTED_COMMAND_FAILED");
	return result.stdout;
};

/** Wait for the long-running operation to exit before the caller can release its resources. */
export async function kubectlAsync(args: string[], { input, timeout, signal }: CommandOptions & { timeout: number; signal?: AbortSignal }) {
	if (signal?.aborted) throw new Error("ACCEPTANCE_CANCELLED");
	const child = spawn("kubectl", args, { stdio: ["pipe", "ignore", "ignore"] });
	const stop = () => child.kill("SIGKILL");
	const timer = setTimeout(stop, timeout);
	signal?.addEventListener("abort", stop, { once: true });
	child.stdin.on("error", () => undefined);
	child.stdin.end(input);
	try {
		await new Promise<void>((resolve, reject) => {
			child.on("error", () => reject(new Error("ACCEPTANCE_BROWSER_SETUP_FAILED")));
			child.once("close", status => status === 0 ? resolve() : reject(new Error("ACCEPTANCE_BROWSER_SETUP_FAILED")));
		});
	} catch {
		throw new Error(signal?.aborted ? "ACCEPTANCE_CANCELLED" : "ACCEPTANCE_BROWSER_SETUP_FAILED");
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}

/** Wait for a random loopback port. The port and runner path stay out of stdout. */
export async function forwardBrowser(kubeconfig: string, namespace: string, role: string, signal?: AbortSignal): Promise<Forward> {
	if (signal?.aborted) throw new Error("ACCEPTANCE_CANCELLED");
	const child = spawn("kubectl", [
		"--kubeconfig", kubeconfig, "-n", namespace, "port-forward", "--address", "127.0.0.1", "pod/" + role, ":4444",
	], { stdio: ["ignore", "pipe", "ignore"] });
	let stopping: Promise<void> | undefined;
	const close = () => stopping ??= new Promise<void>(resolve => {
		if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return resolve();
		const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
		child.once("close", () => { clearTimeout(timer); resolve(); });
		child.kill();
	});
	const lines = createInterface({ input: child.stdout });
	const ready = Promise.withResolvers<number>();
	const timer = setTimeout(() => ready.reject(new Error("ACCEPTANCE_BROWSER_FORWARD_TIMEOUT")), 30_000);
	const abort = () => ready.reject(new Error("ACCEPTANCE_CANCELLED"));
	const failed = () => ready.reject(new Error("ACCEPTANCE_BROWSER_FORWARD_FAILED"));
	const observe = (line: string) => {
		const match = /^Forwarding from 127\.0\.0\.1:(\d+) -> 4444$/u.exec(line);
		const port = match && Number(match[1]);
		if (port && port <= 65_535) ready.resolve(port);
	};
	child.on("error", failed);
	child.once("exit", failed);
	lines.on("line", observe);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		return { port: await ready.promise, close };
	} catch (error) {
		await close();
		throw error;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		lines.close();
	}
}

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function openDatabasePortForward(
	kubeconfig: string,
	namespace: string,
	podName: string,
	env: NodeJS.ProcessEnv,
	errorCode: string,
) {
	const tunnel = spawn(
		"kubectl",
		[
			"--kubeconfig",
			kubeconfig,
			"-n",
			namespace,
			"port-forward",
			"--address=127.0.0.1",
			"pod/" + podName,
			":5432",
		],
		{ env, stdio: ["ignore", "pipe", "ignore"] },
	);
	const lines = createInterface({ input: tunnel.stdout });
	const closed = new Promise<void>((resolve) =>
		tunnel.once("close", () => resolve()),
	);
	let limit: NodeJS.Timeout;
	const port = new Promise<number>((resolve, reject) => {
		const fail = () =>
			reject(new Error(errorCode));
		limit = setTimeout(fail, 8000);
		tunnel.once("error", fail);
		tunnel.once("close", fail);
		lines.on("line", (line) => {
			const match =
				/^Forwarding from 127\.0\.0\.1:([1-9]\d{0,4}) -> 5432$/u.exec(line);
			if (match && Number(match[1]) <= 65535) resolve(Number(match[1]));
		});
	}).finally(() => {
		clearTimeout(limit);
		lines.close();
		tunnel.stdout.resume();
	});
	return { tunnel, port, closed };
}

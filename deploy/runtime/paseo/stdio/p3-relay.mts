import { once } from "node:events";
import { createConnection, Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { protectPaseoStdioProcess } from "./protection.mjs";

if (process.platform !== "linux" || process.getuid?.() !== 1000 ||
	process.argv.length !== 2 || process.execArgv.length !== 1 ||
	process.execArgv[0] !== "--disable-sigusr1" || process.cwd() !== "/" ||
	Object.keys(process.env).length !== 0)
	process.exit(1);

let channel: Socket | undefined;
let input: Socket | undefined;
let output: Socket | undefined;
try {
	protectPaseoStdioProcess();
	channel = createConnection({ path: "/run/paseo-stdio/p3.sock", allowHalfOpen: true });
	await once(channel, "connect");
	input = new Socket({ fd: 0, readable: true, writable: false });
	output = new Socket({ fd: 1, readable: false, writable: true });
	// The p3 connection belongs to one lease. EOF in either direction ends it,
	// even when the Harness still holds its end of the other stdio pipe.
	await Promise.race([pipeline(input, channel), pipeline(channel, output)]);
} catch {
	process.exitCode = 1;
} finally {
	channel?.destroy();
	input?.destroy();
	output?.destroy();
}

import { once } from "node:events";
import { createConnection, Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { protectPaseoStdioProcess } from "./protection.mjs";

if (
	process.platform !== "linux" ||
	process.getuid?.() !== 1000 ||
	process.argv.length !== 2 ||
	process.execArgv.length !== 1 ||
	process.execArgv[0] !== "--disable-sigusr1" ||
	Object.keys(process.env).length !== 0
) {
	process.exit(1);
}

let gate: Socket | undefined;
let channel: Socket | undefined;
let input: Socket | undefined;
let output: Socket | undefined;
try {
	// A connection alone grants no access to the original native pipes.
	// The companion releases them over this private launch pipe after
	// validating the accepted socket. No launch control FD survives then.
	gate = new Socket({ fd: 3, readable: true, writable: false });
	const control = gate[Symbol.asyncIterator]();
	const start: IteratorResult<Buffer> = await control.next();
	if (start.done || start.value.length !== 1 || start.value[0] !== 0x53)
		throw new Error();
	protectPaseoStdioProcess();
	channel = createConnection({
		path: "/run/paseo-stdio/mcp.sock",
		allowHalfOpen: true,
	});
	const abandonLaunch = () => gate?.destroy();
	channel.on("error", abandonLaunch);
	channel.once("close", abandonLaunch);
	await once(channel, "connect");
	const admitted: IteratorResult<Buffer> = await control.next();
	if (
		admitted.done ||
		admitted.value.length !== 1 ||
		admitted.value[0] !== 0x52 ||
		!(await control.next()).done
	)
		throw new Error();
	channel.removeListener("error", abandonLaunch);
	channel.removeListener("close", abandonLaunch);
	input = new Socket({ fd: 0, readable: true, writable: false });
	output = new Socket({ fd: 1, readable: false, writable: true });
	await Promise.all([pipeline(input, channel), pipeline(channel, output)]);
} catch {
	gate?.destroy();
	channel?.destroy();
	input?.destroy();
	output?.destroy();
	process.exitCode = 1;
}

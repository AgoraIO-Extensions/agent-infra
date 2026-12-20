import { once } from "node:events";
import { createConnection, Socket } from "node:net";
import { pipeline } from "node:stream/promises";

if (
	process.platform !== "linux" ||
	process.getuid() !== 1000 ||
	process.argv.length !== 2 ||
	Object.keys(process.env).length !== 0
) {
	process.exit(1);
}

const channel = createConnection({
	path: "/run/paseo-stdio/mcp.sock",
	allowHalfOpen: true,
});
let input;
let output;
try {
	await once(channel, "connect");
	input = new Socket({ fd: 0, readable: true, writable: false });
	output = new Socket({ fd: 1, readable: false, writable: true });
	await Promise.all([pipeline(input, channel), pipeline(channel, output)]);
} catch {
	channel.destroy();
	input?.destroy();
	output?.destroy();
	process.exitCode = 1;
}

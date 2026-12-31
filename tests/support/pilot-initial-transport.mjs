// External transports only. Load and execute the same production entry and
// offline program. This test launcher is never imported by production.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readSync, writeSync } from "node:fs";
import { runMain, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { loopback } from "./pilot-initial-network.mjs";

function read(fd, count) {
	const data = Buffer.alloc(count);
	const until = Date.now() + 5000;
	for (let i = 0; i < count; ) {
		try {
			const n = readSync(fd, data, i, count - i);
			assert(n > 0);
			i += n;
		} catch (error) {
			if (error.code !== "EAGAIN" || Date.now() > until) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
		}
	}
	return data;
}
const entry = fileURLToPath(
	new URL("../../deploy/ack/runners/pilot-initial-run.ts", import.meta.url),
);
const offline = fileURLToPath(
	new URL("../../deploy/ack/runners/pilot-initial-offline.ts", import.meta.url),
);
const location = process.argv[2];
assert([entry, offline].includes(location));
function external(call, details = {}) {
	const fd = call === "managed" ? 4 : 5;
	const bytes = Buffer.from(
		JSON.stringify({
			call,
			process: location === entry ? "client" : "offline",
			...details,
		}),
	);
	const size = Buffer.alloc(4);
	size.writeUInt32BE(bytes.length);
	const packet = Buffer.concat([size, bytes]);
	let offset = 0;
	while (offset < packet.length)
		offset += writeSync(fd, packet, offset, packet.length - offset);
	return read(fd, read(fd, 4).readUInt32BE());
}
const { ports, manager } = JSON.parse(external("transport").toString());
loopback(ports);
cp.execFileSync = (bin, args, opts) => {
	if (bin === "/usr/bin/osascript") {
		assert.deepEqual(args.slice(0, 3), ["-l", "JavaScript", "-e"]);
		assert.equal(args.length, 4);
		assert.ok(args[3].includes("CFPreferencesAppValueIsForced"));
		assert.equal(opts.cwd, "/");
		const pair = JSON.parse(external("managed").toString());
		const values = {
			PilotInitialAuthority: pair[0],
			PilotInitialAuthorization: pair[1],
		};
		const bridge = (value) => value;
		bridge.CFPreferencesAppValueIsForced = (key, domain) =>
			domain === "io.agora.agent-infra.pilot" &&
			typeof values[key] === "string";
		bridge.CFPreferencesCopyAppValue = (key, domain) => {
			assert.equal(domain, "io.agora.agent-infra.pilot");
			return values[key];
		};
		const ObjC = {
			import(name) {
				assert.equal(name, "CoreFoundation");
			},
			unwrap: (value) => value,
		};
		return Buffer.from(
			runInNewContext(args[3], { ObjC, $: bridge }, { timeout: 1000 }) + "\n",
		);
	}
	if (bin.endsWith("/bin/kubectl")) {
		assert.equal(args[0], "--kubeconfig");
		assert.equal(args[1], manager);
		assert.deepEqual(args.slice(2, 5), [
			"--context",
			"control",
			"--request-timeout=15s",
		]);
		assert.deepEqual(opts.env, {
			HOME: "/nonexistent",
			KUBECTL_KUBERC: "false",
		});
		const configSha256 = createHash("sha256")
			.update(readFileSync(args[1]))
			.digest("hex");
		const result = JSON.parse(
			external("kubectl", {
				bin,
				args: args.slice(5),
				input: opts.input,
				configSha256,
			}).toString(),
		);
		if (result.error)
			throw Object.assign(Error("synthetic transport"), {
				stderr: result.error,
			});
		return result.output;
	}
	throw Error("unexpected external execution");
};
const spawn = cp.spawnSync;
cp.spawnSync = (bin, args, options) => {
	assert.equal(bin, process.execPath);
	assert.equal(args[0], offline);
	assert.equal(options.stdio.length, 4);
	return spawn(bin, [import.meta.filename, ...args], {
		...options,
		stdio: [...options.stdio, 4, 5],
	});
};
syncBuiltinESMExports();
process.argv.splice(1, 1);
runMain(location);

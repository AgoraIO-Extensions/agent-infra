import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseNativeSandbox } from "../deploy/runtime/native-sandbox-preflight.mjs";

const fake = (responses) => (binary, args) => {
	const key = `${binary} ${args.join(" ")}`;
	return responses[key] ?? { status: 0, stdout: "", stderr: "" };
};

test("native sandbox validator classifies bwrap namespace permission failures", () => {
	const spawn = fake({
		"bwrap --version": { status: 0, stdout: "bubblewrap 0.9.0" },
		"bwrap --unshare-user --unshare-pid --unshare-net --die-with-parent --ro-bind / / --proc /proc --dev /dev /bin/true":
			{
				status: 1,
				stderr: "bwrap: No permissions to create new namespace",
			},
	});
	assert.deepEqual(diagnoseNativeSandbox({ platform: "linux", spawn }), {
		status: "failed",
		code: "NATIVE_SANDBOX_BWRAP_NAMESPACE_DENIED",
		binary: "bwrap",
		exitCode: 1,
		stderrClass: "namespace-permission",
	});
});

test("native sandbox validator records a successful namespace probe", () => {
	const commands = [];
	const spawn = (binary, args) => {
		commands.push([binary, ...args]);
		return { status: 0 };
	};
	assert.deepEqual(diagnoseNativeSandbox({ platform: "linux", spawn }), {
		status: "passed",
		code: "NATIVE_SANDBOX_PREREQUISITES_READY",
		bwrap: "bwrap",
	});
	assert.equal(commands.length, 2);
	assert.deepEqual(commands[0], ["bwrap", "--version"]);
	assert.equal(commands[1][0], "bwrap");
	assert.ok(commands[1].includes("--unshare-user"));
});

test("non-Linux hosts are reported as unavailable instead of passed", () => {
	assert.deepEqual(diagnoseNativeSandbox({ platform: "darwin" }), {
		status: "unavailable",
		code: "NATIVE_SANDBOX_LINUX_REQUIRED",
	});
});

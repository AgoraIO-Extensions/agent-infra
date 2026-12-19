import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(
	new URL("../scripts/dev-agents/orca-notify", import.meta.url),
);

test("the installed entry handles --help under the patrol PATH without creating state", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "notify-cli-"));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const entry = join(folder, "orca-notify");
	symlinkSync(launcher, entry);
	const result = spawnSync(entry, ["--help"], {
		encoding: "utf8",
		env: {
			HOME: folder,
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
			ORCA_NOTIFY_NODE: process.execPath,
		},
	});
	assert.equal(result.status, 0, result.stderr || result.error?.message);
	assert.match(
		result.stdout,
		/orca-notify.*--action.*--message.*--file.*--check/,
	);
	assert.deepEqual(readdirSync(folder), ["orca-notify"]);
});

test("--check distinguishes missing and malformed receiver configuration without writing state", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "notify-config-"));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const check = () =>
		spawnSync(launcher, ["--check"], {
			encoding: "utf8",
			env: {
				HOME: folder,
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				ORCA_NOTIFY_NODE: process.execPath,
				DEV_AGENTS_STATE_DIR: folder,
			},
		});
	const missing = check();
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /RECEIVER_MISSING/);
	assert.deepEqual(readdirSync(folder), []);
	const configDir = join(folder, "orca-mobile");
	mkdirSync(configDir);
	const config = join(configDir, "receiver.json");
	writeFileSync(config, "{ sensitive-invalid-marker");
	const malformed = check();
	assert.equal(malformed.status, 1);
	assert.match(malformed.stderr, /RECEIVER_INVALID/);
	assert.doesNotMatch(malformed.stderr, /sensitive-invalid-marker/);
	assert.deepEqual(readdirSync(configDir), ["receiver.json"]);
	assert.equal(readFileSync(config, "utf8"), "{ sensitive-invalid-marker");
});

test("stdin, --message and --file share filtering and accept a stable --action", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "notify-input-"));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const body = join(folder, "ordinary.txt");
	writeFileSync(body, "例行检查已完成，历史汇总 key: human-1234");
	const run = (args, input) =>
		spawnSync(launcher, args, {
			encoding: "utf8",
			env: {
				HOME: folder,
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				ORCA_NOTIFY_NODE: process.execPath,
				DEV_AGENTS_STATE_DIR: folder,
			},
			input,
		});
	for (const [args, input] of [
		[[], "例行检查已完成"],
		[["--message", "例行检查已完成"]],
		[["--file", body]],
	]) {
		const result = run(args, input);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), {
			accepted: false,
			suppressed: true,
			reason: "no-action",
		});
	}
	const action = run(["--action", "fixture-1"], "需要你：确认示例资料");
	assert.equal(action.status, 1);
	assert.match(action.stderr, /RECEIVER_MISSING/);
	assert.doesNotMatch(action.stderr, /fixture-1|确认示例资料/);
	assert.deepEqual(readdirSync(folder), ["ordinary.txt"]);
});

test("an installed entry through a symlinked checkout runs help and returns real check and send errors", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "notify-checkout-link-"));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	symlinkSync(
		fileURLToPath(new URL("..", import.meta.url)),
		join(folder, "checkout"),
	);
	symlinkSync(
		"checkout/scripts/dev-agents/orca-notify",
		join(folder, "orca-notify"),
	);
	const run = (args) =>
		spawnSync("orca-notify", args, {
			encoding: "utf8",
			env: {
				HOME: folder,
				PATH: `${folder}:/usr/bin:/bin:/usr/sbin:/sbin`,
				ORCA_NOTIFY_NODE: process.execPath,
				DEV_AGENTS_STATE_DIR: folder,
			},
		});
	const help = run(["--help"]);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /orca-notify.*--check/);
	for (const args of [
		["--check"],
		["--action", "fixture-1", "--message", "需要你：确认示例资料"],
	]) {
		const result = run(args);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /RECEIVER_MISSING/);
	}
	assert.deepEqual(readdirSync(folder).sort(), ["checkout", "orca-notify"]);
});

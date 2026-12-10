import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	appExecutorMarker,
	appExecutorSupport,
	dispatchSha,
	runAppExecutor,
} from "../deploy/ack/app-executor.ts";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

function sourceRoot(t) {
	const root = mkdtempSync(join(tmpdir(), "app-executor-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, dirname(appExecutorMarker)), { recursive: true });
	return root;
}

test("#5442 the dispatch commit falls back to the running executor commit", () => {
	const dispatch = "a".repeat(40);
	const executor = "b".repeat(40);
	assert.equal(
		dispatchSha({ AGENT_INFRA_DISPATCH_SHA: dispatch, GITHUB_SHA: executor }),
		dispatch,
	);
	assert.equal(dispatchSha({ GITHUB_SHA: executor }), executor);
	assert.equal(dispatchSha({}), undefined);
});

test("#5442 an App source runs its own executor only with a known marker protocol", (t) => {
	const root = sourceRoot(t);
	const marker = join(root, appExecutorMarker);
	assert.equal(appExecutorSupport(root, "production"), "absent");
	const cases = [
		['{"schemaVersion": 1}', "absent"],
		['{"schemaVersion": 1, "preview": 1}', "absent"],
		['{"schemaVersion": 1, "production": 1}', "supported"],
		['{"schemaVersion": 1, "production": 2}', "unsupported"],
		['{"schemaVersion": 2, "production": 1}', "unsupported"],
		["null", "unsupported"],
		["{", "unsupported"],
	];
	for (const [bytes, expected] of cases) {
		writeFileSync(marker, bytes);
		assert.equal(appExecutorSupport(root, "production"), expected, bytes);
	}
	rmSync(marker);
	const target = join(root, "marker.json");
	writeFileSync(target, '{"schemaVersion": 1, "production": 1}');
	symlinkSync(target, marker);
	assert.equal(appExecutorSupport(root, "production"), "unsupported");
	rmSync(marker);
	mkdirSync(marker);
	assert.equal(appExecutorSupport(root, "production"), "unsupported");
});

test("#5442 the committed marker declares the production and preview executor protocols", () => {
	assert.equal(appExecutorSupport(repositoryRoot, "production"), "supported");
	assert.equal(appExecutorSupport(repositoryRoot, "preview"), "supported");
});

test("#5442 the App source executor runs with the given environment and returns its exit status", async (t) => {
	const root = sourceRoot(t);
	const entry = join(root, "entry.mjs");
	const record = join(root, "record.json");
	writeFileSync(
		entry,
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), sha: process.env.GITHUB_SHA }));
process.exitCode = 3;
`,
	);
	let started = 0;
	const status = await runAppExecutor(
		entry,
		["plan"],
		{ PATH: process.env.PATH, GITHUB_SHA: "c".repeat(40) },
		root,
		() => started++,
	);
	assert.equal(status, 3);
	assert.equal(started, 1);
	const recorded = JSON.parse(readFileSync(record, "utf8"));
	assert.deepEqual(recorded.args, ["plan"]);
	assert.equal(recorded.cwd, realpathSync(root));
	assert.equal(recorded.sha, "c".repeat(40));
});

test("#5442 an App source executor that cannot start reports no start", async (t) => {
	const root = sourceRoot(t);
	writeFileSync(join(root, "entry.mjs"), "");
	let started = false;
	const status = await runAppExecutor(
		join(root, "entry.mjs"),
		[],
		{ PATH: process.env.PATH },
		join(root, "missing"),
		() => {
			started = true;
		},
	);
	assert.equal(status, 1);
	assert.equal(started, false);
});

test("#5442 a runner cancellation reaches the App source executor", async (t) => {
	const root = sourceRoot(t);
	const entry = join(root, "entry.mjs");
	const ready = join(root, "ready");
	const received = join(root, "received");
	writeFileSync(
		entry,
		`import { writeFileSync } from "node:fs";
process.on("SIGINT", () => { writeFileSync(${JSON.stringify(received)}, "SIGINT"); process.exit(1); });
writeFileSync(${JSON.stringify(ready)}, "ready");
setInterval(() => {}, 1000);
`,
	);
	const listeners = process.listenerCount("SIGINT");
	const running = runAppExecutor(entry, [], { PATH: process.env.PATH }, root);
	for (let i = 0; !existsSync(ready) && i < 300; i++) await delay(100);
	assert.ok(existsSync(ready));
	process.emit("SIGINT");
	assert.equal(await running, 1);
	assert.equal(readFileSync(received, "utf8"), "SIGINT");
	assert.equal(process.listenerCount("SIGINT"), listeners);
});

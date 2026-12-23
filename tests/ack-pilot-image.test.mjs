import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const dockerfile = readFileSync(
	"deploy/ack/runners/pilot-execution.Dockerfile",
	"utf8",
);
const helper = "tests/support/pilot-image-review.mjs";
function scratch(t) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pilot-image-")));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return {
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: cwd,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ALLOW_PROTOCOL: "",
			GIT_TERMINAL_PROMPT: "0",
		},
		encoding: "utf8",
	};
}

test("the execution image includes the deployment commit's Worker dependency and imports the actual preflight", (t) => {
	const options = scratch(t);
	const copy = /^COPY --from=pilot-code --chown=0:0 \/(\S+) \.\/(\S+)$/gmu;
	const paths = Array.from(
		dockerfile.matchAll(copy),
		([, source, destination]) => {
			assert.equal(source, destination);
			return source;
		},
	);
	assert.deepEqual(paths.sort(), [
		"apps/platform-worker",
		"deploy",
		"node_modules",
		"package.json",
		"packages",
	]);
	assert.ok(
		dockerfile.includes(
			'USER 1002:1002\nRUN --network=none result="$(/home/runner/externals/node24/bin/node deploy/ack/runners/pilot-image-check.ts)" && test "$result" = PILOT_IMAGE_CHECKED\nENTRYPOINT',
		),
	);
	const load = () =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
   await import("./deploy/ack/pilot-deploy.ts");
   await import("./deploy/ack/pilot-projection.ts");
   await import("./deploy/ack/template-model-preflight.mjs");
 `,
			],
			options,
		);
	// Keep app, which may be a different commit, out of the executor's import path.
	for (const file of paths) {
		const dest = join(options.cwd, file);
		if (file === "apps/platform-worker") continue;
		if (file === "packages" || file === "node_modules")
			symlinkSync(resolve(file), dest, "dir");
		else
			cpSync(file, dest, {
				recursive: true,
				filter: (source) => !source.endsWith("/node_modules"),
			});
	}
	const before = load();
	assert.equal(before.status, 1);
	assert.match(before.stderr, /ERR_MODULE_NOT_FOUND/);
	assert.match(before.stderr, /apps\/platform-worker\/src\//);
	mkdirSync(join(options.cwd, "apps"));
	symlinkSync(
		resolve("apps/platform-worker"),
		join(options.cwd, "apps/platform-worker"),
		"dir",
	);
	const after = load();
	assert.equal(after.status, 0, after.stderr);
	assert.equal(after.stdout, "");
});

test("image review exports only a fixed public tree, creates an isolated synthetic Git application and refuses wrong tools", (t) => {
	const options = scratch(t);
	const root = options.cwd;
	const git = (...args) => execFileSync("git", args, options).trim();
	const file = (name, content) => {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), content);
	};
	for (const path of [
		"apps",
		"packages",
		"deploy/ack",
		"migrations",
		"scripts",
	])
		file(`${path}/kept`, "fixed");
	for (const path of [
		"package.json",
		"pnpm-workspace.yaml",
		"pnpm-lock.yaml",
		"tsconfig.json",
		"turbo.json",
		".node-version",
	])
		file(path, "{}");
	file(helper, readFileSync(helper));
	git("init", "-q", "--template=", "-b", "main");
	git("add", "-f", ".");
	git(
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"fixture",
	);
	const head = git("rev-parse", "HEAD");
	file("deploy/ack/kept", "dirty");
	file("deploy/ack/untracked", "synthetic-private");
	const stage = join(scratch(t).cwd, "export");
	const invoke = (action, value) =>
		spawnSync(process.execPath, [helper, action, stage, value], options);
	assert.equal(invoke("prepare", "main").status, 1);
	assert.equal(invoke("prepare", head).status, 0);
	assert.equal(invoke("prepare", head).status, 1);
	for (const folder of ["pilot-app", "pilot-code"]) {
		assert.equal(
			readFileSync(join(stage, folder, "deploy/ack/kept"), "utf8"),
			"fixed",
		);
		assert.throws(
			() => readFileSync(join(stage, folder, "deploy/ack/untracked")),
			{ code: "ENOENT" },
		);
	}
	const app = join(stage, "pilot-app");
	assert.equal(git("-C", app, "remote"), "");
	assert.match(
		git("-C", app, "ls-tree", "HEAD", "--", "deploy/ack/pilot-selection.json"),
		/^100644 blob /,
	);
	file("kubectl", "synthetic-private");
	file("helm-v3.18.5-linux-amd64.tar.gz", "synthetic-private");
	const bad = invoke("tools", root);
	assert.equal(bad.status, 1);
	assert.equal(bad.stderr, "PILOT_REVIEW_CONTEXT_INVALID\n");
	assert.equal(bad.stdout, "");
});

test("a missing import.meta.main or missing probe receipt cannot make a build green", (t) => {
	const options = scratch(t);
	const path = join(options.cwd, "probe.ts");
	const source = readFileSync(
		"deploy/ack/runners/pilot-image-check.ts",
		"utf8",
	);
	for (const main of ["undefined", "false", "true"]) {
		writeFileSync(path, source.replaceAll("import.meta.main", main));
		const result = spawnSync(process.execPath, [path], options);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, "PILOT_IMAGE_INVALID\n");
	}
	const step = dockerfile
		.split("\n")
		.find((line) => line.startsWith("RUN --network=none result="))
		.slice("RUN --network=none ".length)
		.replace(
			"/home/runner/externals/node24/bin/node deploy/ack/runners/pilot-image-check.ts",
			"probe",
		);
	for (const [cmd, expected] of [
		["true", 1],
		["echo WRONG", 1],
		["echo PILOT_IMAGE_CHECKED; return 1", 1],
		["echo PILOT_IMAGE_CHECKED", 0],
	]) {
		const result = spawnSync(
			"/bin/sh",
			["-c", `probe() { ${cmd}; }; ${step}`],
			options,
		);
		assert.equal(result.status, expected);
	}
});

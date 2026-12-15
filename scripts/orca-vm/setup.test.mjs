import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "orca-setup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const worktree = join(dir, "linked worktree");
	const script = join(worktree, "scripts/orca-vm/setup.sh");
	const bin = join(dir, "bin");
	const node24Bin = join(dir, "node24-bin");
	const log = join(dir, "install.log");
	for (const path of [
		join(worktree, "scripts/orca-vm"),
		bin,
		node24Bin,
		join(dir, ".nvm"),
	]) {
		mkdirSync(path, { recursive: true });
	}
	copyFileSync(new URL("./setup.sh", import.meta.url), script);
	writeFileSync(join(worktree, ".node-version"), "24\n");
	writeFileSync(
		join(worktree, "package.json"),
		'{"packageManager":"pnpm@11.20.0"}\n',
	);
	writeFileSync(join(worktree, "pnpm-lock.yaml"), "# fixture\n");
	writeFileSync(join(bin, "node"), "#!/bin/sh\necho v25.0.0\n", {
		mode: 0o755,
	});
	writeFileSync(
		join(node24Bin, "node"),
		[
			"#!/bin/sh",
			'if [ "$1" = --version ]; then echo v24.19.0; else exec "$TEST_NODE" "$@"; fi',
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	writeFileSync(
		join(dir, ".nvm/nvm.sh"),
		[
			'nvm() { [ "$*" = "use --silent 24" ] && export PATH="$TEST_NODE24_BIN:$PATH"; }',
			"",
		].join("\n"),
	);
	writeFileSync(
		join(node24Bin, "pnpm"),
		[
			"#!/bin/sh",
			'if [ "$*" = "--version" ]; then echo "$TEST_PNPM_VERSION"; exit; fi',
			'[ -f pnpm-lock.yaml ] && [ "$CI" = 1 ] || exit 98',
			'printf "%s %s\\n" "$(basename "$PWD")" "$*" >>"$TEST_INSTALL_LOG"',
			'exit "$TEST_INSTALL_STATUS"',
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	const env = {
		...process.env,
		HOME: dir,
		NVM_DIR: join(dir, ".nvm"),
		PATH: `${bin}:${process.env.PATH}`,
		TEST_NODE: process.execPath,
		TEST_NODE24_BIN: node24Bin,
		TEST_PNPM_VERSION: "11.20.0",
		TEST_INSTALL_LOG: log,
		TEST_INSTALL_STATUS: "0",
	};
	return {
		log,
		run: (overrides) =>
			spawnSync("bash", [script], {
				cwd: dir,
				env: { ...env, ...overrides },
				encoding: "utf8",
			}),
	};
}

test("setup selects the worktree toolchain and repeats the frozen install", (t) => {
	const host = fixture(t);
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const result = host.run();
		assert.equal(result.status, 0, result.stderr);
	}
	assert.equal(
		readFileSync(host.log, "utf8"),
		"linked worktree install --frozen-lockfile\n".repeat(2),
	);
});

test("setup refuses a mismatched pnpm version before installing", (t) => {
	const host = fixture(t);
	const result = host.run({ TEST_PNPM_VERSION: "10.0.0" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Expected pnpm 11\.20\.0/);
	assert.equal(existsSync(host.log), false);
});

test("setup reports a failed frozen install", (t) => {
	const host = fixture(t);
	const result = host.run({ TEST_INSTALL_STATUS: "9" });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /install --frozen-lockfile failed/);
});

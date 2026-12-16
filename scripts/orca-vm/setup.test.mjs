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
	const cacheScript = join(dir, ".config/agent-infra/orca-cache.mjs");
	for (const path of [
		join(worktree, "scripts/orca-vm"),
		bin,
		node24Bin,
		join(dir, ".nvm"),
		join(dir, ".config/agent-infra"),
	]) {
		mkdirSync(path, { recursive: true });
	}
	copyFileSync(new URL("./setup.sh", import.meta.url), script);
	writeFileSync(
		join(worktree, "scripts/orca-vm/workspace.mjs"),
		'if (process.argv[2] !== "setup") throw new Error("wrong command"); console.log("workspace setup");',
	);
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
		join(bin, "git"),
		[
			"#!/bin/sh",
			'[ "$*" = "config --local --bool --get orca.managedCache" ] || exit 99',
			'[ -n "$TEST_MANAGED_CACHE" ] || exit 1',
			'printf "%s\\n" "$TEST_MANAGED_CACHE"',
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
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
			'if [ -n "$pnpm_config_store_dir$pnpm_config_cache_dir" ]; then printf "%s\\n" "$pnpm_config_store_dir" "$pnpm_config_cache_dir" >>"$TEST_INSTALL_LOG"; fi',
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
		TEST_MANAGED_CACHE: "",
		pnpm_config_store_dir: "",
		pnpm_config_cache_dir: "",
	};
	return {
		log,
		config: join(dir, ".config/agent-infra/orca-docker.json"),
		cacheScript,
		cacheBase: join(dir, "managed pnpm"),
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

test("setup uses the host-managed cache only when explicitly enabled", (t) => {
	const host = fixture(t);
	writeFileSync(
		host.cacheScript,
		`if (process.argv.length !== 2) process.exit(2); console.log(${JSON.stringify(host.cacheBase)});\n`,
	);
	const result = host.run({ TEST_MANAGED_CACHE: "true" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		readFileSync(host.log, "utf8"),
		`${host.cacheBase}/store\n${host.cacheBase}/cache\nlinked worktree install --frozen-lockfile\n`,
	);
	writeFileSync(host.cacheScript, "process.exitCode = 1;\n");
	assert.equal(host.run({ TEST_MANAGED_CACHE: "false" }).status, 0);
	assert.match(
		readFileSync(host.log, "utf8"),
		/frozen-lockfile\nlinked worktree install --frozen-lockfile\n$/,
	);
});

for (const [label, source] of [
	["missing", null],
	["failed", "console.log('/ignored'); process.exitCode = 1;"],
	["relative", "console.log('relative/path');"],
	["multiline", "console.log('/volume/cache\\n/another/path');"],
	["extra blank line", "console.log('/volume/cache\\n');"],
]) {
	test(`setup stops before install when the managed cache script is ${label}`, (t) => {
		const host = fixture(t);
		if (source !== null) writeFileSync(host.cacheScript, source);
		const result = host.run({ TEST_MANAGED_CACHE: "true" });
		assert.equal(result.status, 1);
		assert.match(result.stderr, /managed cache/i);
		assert.equal(existsSync(host.log), false);
	});
}

test("setup invokes workspace initialization only on an opted-in host", (t) => {
	const host = fixture(t);
	const disabled = host.run();
	assert.equal(disabled.status, 0, disabled.stderr);
	assert.doesNotMatch(disabled.stdout, /workspace setup/);
	writeFileSync(host.config, '{"context":"colima-agent-infra"}');
	const enabled = host.run();
	assert.equal(enabled.status, 0, enabled.stderr);
	assert.match(enabled.stdout, /workspace setup/);
	assert.equal(
		readFileSync(host.log, "utf8"),
		"linked worktree install --frozen-lockfile\n".repeat(2),
	);
});

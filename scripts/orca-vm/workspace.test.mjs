import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

async function fixture(t, aPath = "a/work", bPath = "b/work") {
	const host = mkdtempSync(join(tmpdir(), "orca-docker-"));
	const socket = join(host, "engine.sock");
	const server = createServer();
	await new Promise((resolve) => server.listen(socket, resolve));
	t.after(() => {
		server.close();
		rmSync(host, { force: true, recursive: true });
	});
	const bin = join(host, "bin");
	const config = join(host, ".config/agent-infra");
	const cache = join(host, "cache");
	for (const dir of [bin, config, cache]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(config, "orca-docker.json"), '{"context":"dedicated"}');
	writeFileSync(
		join(config, "orca-cache.mjs"),
		`if (process.argv.slice(2).join(" ") !== "--check") process.exit(2);
		console.log(${JSON.stringify(cache)});`,
	);
	const docker = fileURLToPath(
		new URL("./fixtures/docker.mjs", import.meta.url),
	);
	writeFileSync(
		join(bin, "docker"),
		`#!/bin/sh\nexec "${process.execPath}" "${docker}" "$@"\n`,
		{ mode: 0o755 },
	);
	const env = {
		...process.env,
		HOME: host,
		PATH: `${bin}:${process.env.PATH}`,
		DOCKER_HOST: "tcp://forbidden.example.test:2375",
		DOCKER_CONTEXT: "forbidden",
		DOCKER_CONFIG: "/forbidden",
		SSH_AUTH_SOCK: "/forbidden-agent",
		GH_TOKEN: "synthetic-host-only-token",
	};
	const cli = fileURLToPath(new URL("./workspace.mjs", import.meta.url));
	const root = join(host, "source");
	const a = join(host, aPath);
	const b = join(host, bPath);
	mkdirSync(root);
	const git = (cwd, ...args) => {
		const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
	};
	git(root, "init", "-q");
	writeFileSync(
		join(root, "package.json"),
		'{"packageManager":"pnpm@11.20.0"}',
	);
	writeFileSync(join(root, ".node-version"), "24\n");
	writeFileSync(join(root, "pnpm-lock.yaml"), "# fixture\n");
	writeFileSync(join(root, "source.txt"), "before\n");
	writeFileSync(join(root, ".env"), "SYNTHETIC_DO_NOT_COPY=1\n");
	git(root, "add", ".");
	git(
		root,
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.test",
		"commit",
		"-qm",
		"initial",
	);
	git(root, "worktree", "add", "--detach", a);
	git(root, "worktree", "add", "--detach", b);
	const statePath = join(host, "engine.json");
	const read = () => JSON.parse(readFileSync(statePath, "utf8"));
	const state = (update) => {
		const value = read();
		update(value);
		writeFileSync(statePath, JSON.stringify(value));
	};
	const run = (cwd, ...args) =>
		spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
	const ok = (cwd, ...args) => {
		const result = run(cwd, ...args);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	return { a, b, config, state, read, git, run, ok };
}

test("the CLI uses only the designated Docker socket and checks the disk first", async (t) => {
	const { a, config, run, ok, read } = await fixture(t);
	assert.equal(JSON.parse(ok(a, "status")).dev, "absent");
	writeFileSync(join(config, "orca-docker.json"), '{"context":"missing"}');
	const missing = run(a, "up");
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /context.*failed/);
	assert.deepEqual(read().commands, [["info", "--format", "{{json .}}"]]);
	writeFileSync(join(config, "orca-docker.json"), '{"context":"default"}');
	assert.match(run(a, "up").stderr, /named, dedicated Docker context/);
	rmSync(join(config, "orca-cache.mjs"));
	assert.match(run(a, "setup").stderr, /Managed cache check failed/);
	assert.equal(read().commands.length, 1);
});

test("workspaces with the same basename have separate data, networks and ports across setup and branch changes", async (t) => {
	const { a, b, git, ok, read } = await fixture(t);
	const first = JSON.parse(ok(a, "setup"));
	const second = JSON.parse(ok(b, "setup"));
	assert.notEqual(first.addresses.api, second.addresses.api);
	assert.notEqual(first.addresses.web, second.addresses.web);
	assert.equal(Object.keys(read().volume).length, 2);
	assert.equal(Object.keys(read().network).length, 4);
	assert.equal(Object.keys(read().container).length, 4);
	git(a, "switch", "-c", "other");
	assert.deepEqual(JSON.parse(ok(a, "setup")), first);
	assert.equal(
		read().commands.filter(([command]) => command === "build").length,
		2,
	);

	writeFileSync(join(a, "source.txt"), "local edit\n");
	writeFileSync(join(a, "new file"), "new\n");
	git(a, "add", "-N", "new file");
	ok(a, "sync");
	assert.equal(read().uploads.at(-1)["source.txt"], "local edit\n");
	assert.equal(read().uploads.at(-1)["new file"], "new\n");
	assert.equal(read().uploads.at(-1)[".env"], undefined);
});

test("a failed create can be retried and cleanup only reclaims the selected worktree", async (t) => {
	const { a, b, read, run, ok, state } = await fixture(t);
	ok(b, "up");
	state((value) => {
		value.failPostgres = true;
	});
	assert.match(run(a, "up").stderr, /injected creation failure/);
	assert.equal(Object.keys(read().volume).length, 2);
	ok(a, "up");
	ok(a, "down");
	assert.equal(JSON.parse(ok(a, "status")).postgres, "exited");
	assert.equal(Object.keys(read().volume).length, 2);
	assert.equal(run(a, "clean").status, 1);
	ok(a, "clean", "--volumes");
	assert.equal(JSON.parse(ok(a, "status")).dev, "absent");
	assert.equal(JSON.parse(ok(b, "status")).dev, "running");
	assert.equal(Object.keys(read().volume).length, 1);
	ok(a, "clean", "--volumes");
});

test("mismatched labels, unexpected topology and changed daemon prevent mutations", async (t) => {
	const { a, read, run, ok, state } = await fixture(t);
	ok(a, "up");
	const box = Object.keys(read().container).find((name) =>
		name.endsWith("-dev"),
	);
	const before = read().commands.length;
	state((value) => {
		value.container[box].Mounts = [{ Type: "bind", Source: "/foreign" }];
	});
	assert.match(run(a, "exec", "--", "true").stderr, /Unexpected container/);
	state((value) => {
		value.container[box].Mounts = [];
		value.container[box].Config.Labels = {};
	});
	assert.match(run(a, "clean", "--volumes").stderr, /Unexpected ownership/);
	state((value) => {
		value.daemon = "replacement";
	});
	assert.match(run(a, "down").stderr, /identity does not match/);
	assert.deepEqual(
		read()
			.commands.slice(before)
			.filter(
				([cmd, operation]) =>
					["start", "stop"].includes(cmd) || operation === "rm",
			),
		[],
	);
});

test("a worktree with a trailing space syncs untrimmed names and cleans only its own resources", async (t) => {
	const { a, b, git, read, ok } = await fixture(t, "work", "work ");
	const keep = JSON.parse(ok(a, "up"));
	const original = read();
	writeFileSync(
		join(b, " source with spaces "),
		"only in the second checkout\n",
	);
	git(b, "add", "-N", " source with spaces ");
	ok(b, "up");
	assert.equal(Object.keys(read().volume).length, 2);
	assert.equal(
		read().uploads.at(-1)[" source with spaces "],
		"only in the second checkout\n",
	);

	ok(b, "clean", "--volumes");
	assert.deepEqual(JSON.parse(ok(a, "status")), keep);
	const remaining = read();
	for (const kind of ["container", "network", "volume"]) {
		assert.deepEqual(remaining[kind], original[kind]);
	}
});

test("gateway mode mismatches reject workspace reuse and cleanup before touching resources", async (t) => {
	const { a, ok, read, run, state } = await fixture(t);
	ok(a, "up");
	ok(a, "down");
	const option = "com.docker.network.bridge.gateway_mode_ipv4";
	const before = read();
	const db = Object.keys(before.network).find((name) => name.endsWith("-db"));
	const services = Object.keys(before.network).find((name) =>
		name.endsWith("-services"),
	);
	state((value) => {
		value.network[db].Options[option] = "nat";
	});
	const boot = run(a, "up");
	assert.equal(boot.status, 1);
	assert.match(boot.stderr, /Unexpected network configuration/);
	state((value) => {
		value.network[db].Options[option] = "isolated";
		delete value.network[services].Options[option];
	});
	const clean = run(a, "clean", "--volumes");
	assert.equal(clean.status, 1);
	assert.match(clean.stderr, /Unexpected network configuration/);
	assert.deepEqual(read().container, before.container);
	assert.deepEqual(read().volume, before.volume);
	assert.deepEqual(Object.keys(read().network), Object.keys(before.network));
});

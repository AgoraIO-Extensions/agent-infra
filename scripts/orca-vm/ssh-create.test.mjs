import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const create = fileURLToPath(new URL("./ssh-create.sh", import.meta.url));

function fixture(t) {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "orca-ssh-")));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const bin = join(directory, "bin");
	const remoteHome = join(directory, "remote home");
	const remoteRoot = join(remoteHome, "orca/repos/agent-infra");
	const configDir = join(directory, ".config/agent-infra");
	mkdirSync(bin);
	mkdirSync(remoteRoot, { recursive: true });
	mkdirSync(configDir, { recursive: true });
	return {
		directory,
		remoteRoot,
		command(name, contents) {
			writeFileSync(join(bin, name), `#!/bin/sh\nset -eu\n${contents}\n`, {
				mode: 0o755,
			});
		},
		config(values) {
			writeFileSync(join(configDir, "orca-ssh.json"), JSON.stringify(values));
		},
		env: {
			...process.env,
			HOME: directory,
			PATH: `${bin}:${process.env.PATH}`,
			REMOTE_HOME: remoteHome,
			REMOTE_ROOT: remoteRoot,
		},
	};
}

const target = { host: "dev.example.test", username: "developer", port: 2222 };
const expectedOrigin = "git@github.com:AgoraIO-Extensions/agent-infra.git";

function mockSsh(host) {
	host.command(
		"ssh",
		[
			'case " $* " in *" -o BatchMode=yes "*) ;; *) exit 99 ;; esac',
			'case " $* " in *" -o StrictHostKeyChecking=yes "*) ;; *) exit 99 ;; esac',
			'case " $* " in *" -o ForwardAgent=no "*) ;; *) exit 99 ;; esac',
			"for arg do last=$arg; done",
			'HOME="$REMOTE_HOME" exec sh -c "$last"',
		].join("\n"),
	);
}

function remoteCommands(
	host,
	origin,
	pushLookup = `printf "%s\\n" "${origin}"`,
) {
	mockSsh(host);
	host.command(
		"git",
		[
			'[ "$PWD" = "$REMOTE_ROOT" ]',
			'case "$*" in',
			'  "rev-parse --show-toplevel") pwd -P ;;',
			`  "remote get-url origin") printf "%s\\n" "${origin}" ;;`,
			`  "remote get-url --push --all origin") ${pushLookup} ;;`,
			"  *) exit 99 ;;",
			"esac",
		].join("\n"),
	);
}

function expectRefused(host, diagnostic) {
	const result = spawnSync(create, { env: host.env, encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, diagnostic);
	return result.stderr;
}

test("create checks SSH and returns one linked-worktree connection on each run", (t) => {
	const host = fixture(t);
	const identityFile = join(host.directory, "example key path");
	host.config({ ...target, identityFile });
	remoteCommands(
		host,
		expectedOrigin,
		`printf "%s\\n" "${expectedOrigin}" "https://github.com/AgoraIO-Extensions/agent-infra"`,
	);
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const result = spawnSync(create, { env: host.env, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr ?? result.error?.message);
		assert.deepEqual(JSON.parse(result.stdout), {
			schemaVersion: 1,
			connection: {
				type: "ssh",
				projectRoot: host.remoteRoot,
				target: {
					label: "agent-infra SSH",
					...target,
					identityFile,
					identitiesOnly: true,
				},
			},
		});
	}
});

test("create refuses missing connection configuration before invoking SSH", (t) => {
	const host = fixture(t);
	const called = join(host.directory, "ssh.called");
	host.command("ssh", `touch "${called}"`);
	expectRefused(host, /configuration/);
	assert.equal(existsSync(called), false);
});

test("create refuses a checkout with a different origin and omits its URL", (t) => {
	const host = fixture(t);
	const wrongOrigin = "https://fake-secret@example.test/another/repo.git";
	host.config({ ...target, projectRoot: host.remoteRoot });
	remoteCommands(host, wrongOrigin);
	const stderr = expectRefused(host, /origin fetch URL/);
	assert.ok(!stderr.includes(wrongOrigin));
	assert.doesNotMatch(stderr, /fake-secret/);
});

for (const [scenario, pushUrls] of [
	["a rewritten wrong URL", ["fixture:repo"]],
	["one wrong URL in a list", [expectedOrigin, "fixture:repo"]],
]) {
	test(`create rejects effective push URLs containing ${scenario}`, (t) => {
		const host = fixture(t);
		const wrongPush = "https://fake-secret@example.test/another/repo.git";
		Object.assign(host.env, {
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
		});
		const git = (...args) => {
			const result = spawnSync("git", args, {
				cwd: host.remoteRoot,
				env: host.env,
				encoding: "utf8",
			});
			assert.equal(result.status, 0, result.stderr);
		};
		git("init", "--quiet");
		git("remote", "add", "origin", expectedOrigin);
		for (const pushUrl of pushUrls) {
			git("config", "--local", "--add", "remote.origin.pushurl", pushUrl);
		}
		git("config", "--local", `url.${wrongPush}.insteadOf`, "fixture:repo");
		host.config(target);
		mockSsh(host);
		const stderr = expectRefused(host, /origin push URLs/);
		assert.doesNotMatch(stderr, /fake-secret|example\.test|fixture:repo/);
	});
}

test("create fails closed when Git cannot query the push URLs", (t) => {
	const host = fixture(t);
	host.config(target);
	remoteCommands(host, expectedOrigin, "echo fake-secret >&2; exit 1");
	assert.doesNotMatch(expectRefused(host, /origin push URLs/), /fake-secret/);
});

test("create refuses a trailing empty push URL reported by Git", (t) => {
	const host = fixture(t);
	host.config(target);
	remoteCommands(host, expectedOrigin, `printf "%s\\n" "${expectedOrigin}" ""`);
	expectRefused(host, /origin push URLs/);
});

test("create fails closed when SSH rejects the host key", (t) => {
	const host = fixture(t);
	host.config(target);
	host.command("ssh", 'echo "Host key verification failed." >&2\nexit 255');
	expectRefused(host, /verified host key in known_hosts/);
});

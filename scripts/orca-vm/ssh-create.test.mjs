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

function remoteCommands(host, origin) {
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
	host.command(
		"git",
		[
			'[ "$PWD" = "$REMOTE_ROOT" ]',
			'case "$*" in',
			'  "rev-parse --show-toplevel") pwd -P ;;',
			`  "remote get-url origin") printf "%s\\n" "${origin}" ;;`,
			"  *) exit 99 ;;",
			"esac",
		].join("\n"),
	);
}

test("create checks SSH and returns one linked-worktree connection on each run", (t) => {
	const host = fixture(t);
	const identityFile = join(host.directory, "example key path");
	host.config({ ...target, identityFile });
	remoteCommands(host, "git@github.com:AgoraIO-Extensions/agent-infra.git");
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
	const result = spawnSync(create, { env: host.env, encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /configuration/);
	assert.equal(existsSync(called), false);
});

test("create refuses a checkout with a different origin and omits its URL", (t) => {
	const host = fixture(t);
	const wrongOrigin = "https://fake-secret@example.test/another/repo.git";
	host.config({ ...target, projectRoot: host.remoteRoot });
	remoteCommands(host, wrongOrigin);
	const result = spawnSync(create, { env: host.env, encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /origin must identify/);
	assert.doesNotMatch(result.stderr, /fake-secret/);
});

test("create fails closed when SSH rejects the host key", (t) => {
	const host = fixture(t);
	host.config(target);
	host.command("ssh", 'echo "Host key verification failed." >&2\nexit 255');
	const result = spawnSync(create, { env: host.env, encoding: "utf8" });
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /verified host key in known_hosts/);
});

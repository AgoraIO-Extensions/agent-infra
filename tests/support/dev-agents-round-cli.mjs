// The test PATH contains just node and these four shims. Inputs are raw
// read responses, never a lane, an adopted identity, or an expected verdict.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { record } from "./dev-agents-round-probe.mjs";

const { LAB, ROLE, PROBE, TARGET } = process.env;
const fixture = JSON.parse(readFileSync(join(LAB, "input"), "utf8"));
const bin = basename(process.argv[1]);
const args = process.argv.slice(2);
const remote = "10.90.0.129";
const ssh = [
	"-o",
	"BatchMode=yes",
	"-o",
	"ConnectTimeout=10",
	"-o",
	"StrictHostKeyChecking=yes",
	"-o",
	"UpdateHostKeys=no",
	remote,
	'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" node --input-type=module -',
];
const argv = (...expected) => assert.deepEqual(args, expected);
function respond(key, value) {
	const failure = fixture.fail[key];
	record(key, { status: failure ? 1 : 0 });
	if (failure) {
		process.stderr.write(failure);
		process.exitCode = 1;
		return;
	}
	assert.notEqual(value, undefined, key);
	process.stdout.write(
		typeof value === "string" ? value : JSON.stringify(value),
	);
}

function run() {
	const stdin = readFileSync(0, "utf8");
	if (bin === "ssh") {
		const token = args.at(-1);
		argv(...ssh, token);
		assert.match(token, /^[\w-]+$/);
		const request = JSON.parse(Buffer.from(token, "base64url"));
		const evidence = !!request.session;
		if (evidence) {
			assert.equal(ROLE, "supervise");
			assert.match(stdin, /readRemote\(simpleCommands\);$/);
			assert.ok(
				fixture.hosts[remote].agents.some(
					(s) => s.orcaSessionId === request.session.orcaSessionId,
				),
			);
		} else {
			assert.match(stdin, /agent_session_records/);
			assert.match(stdin, /readOnly:\s*true/);
		}
		const key = evidence
			? `probe:${request.session.orcaSessionId}`
			: `bindings:${remote}`;
		if (fixture.fail[key]) return respond(key);
		// Forward the exact request and actual stdin, including '-' in argv.
		const child = spawnSync(
			process.execPath,
			["--input-type=module", "-", token],
			{
				input: stdin,
				encoding: "utf8",
				env: {
					...process.env,
					PROBE: evidence ? "evidence" : remote,
					HOME: join(LAB, "R"),
				},
			},
		);
		record(key, { status: child.status });
		assert.equal(child.status, fixture.exit?.[key] ?? 0, child.stderr);
		process.exitCode = child.status;
		process.stdout.write(child.stdout);
		return;
	}
	assert.equal(stdin, "");
	if (bin === "gh") {
		assert.notEqual(ROLE, "origin");
		if (args.includes("graphql")) {
			const n = /^number=(\d+)$/.exec(args.at(-1))[1];
			const query = args.at(-3);
			argv(
				"api",
				"--hostname",
				"github.com",
				"--cache",
				"5m",
				"--paginate",
				"--slurp",
				"graphql",
				"-f",
				query,
				"-F",
				`number=${n}`,
			);
			assert.equal(
				createHash("sha256").update(query).digest("hex"),
				"d6738a0c7d3c65d4b8fff80eea273f8a8bc0cb0b4d3c1210a53edd93d52af2a9",
			);
			return respond(`gh:reviews:${n}`, fixture.routes[`reviews:${n}`]);
		}
		const path = args.at(-1);
		const key = path.replace(/^repos\/AgoraIO-Extensions\/agent-infra\//, "");
		assert.ok(Object.hasOwn(fixture.routes, key));
		const many = key.endsWith("per_page=100");
		argv(
			"api",
			"--hostname",
			"github.com",
			"--cache",
			"5m",
			...(many ? ["--paginate", "--slurp"] : []),
			`repos/AgoraIO-Extensions/agent-infra/${key}`,
		);
		return respond(`gh:${key}`, fixture.routes[key]);
	}
	if (bin === "git") {
		assert.ok(
			ROLE === "supervise" ||
				(ROLE === "coordinate" && fixture.allowProjectLookup),
		);
		if (PROBE === "evidence") {
			const path = args[2];
			assert.ok(
				fixture.hosts[remote].agents.some((s) =>
					s.worktreeId.endsWith(`::${path}`),
				),
			);
			argv(
				"--no-optional-locks",
				"-C",
				path,
				"rev-parse",
				"--abbrev-ref",
				"HEAD",
			);
			return respond("git:remote", "main\n");
		}
		argv("worktree", "list", "--porcelain");
		return respond("git:local", fixture.git);
	}
	assert.equal(bin, "orca");
	if (args[0] === "orchestration" && args.includes("--id")) {
		argv("orchestration", "worker-show", "--full", "--json", "--id", "D0");
		record("invalid-flag:--id", { status: 1 });
		process.exitCode = 1;
		return;
	}
	if (args[0] === "bot" && args[1] === "work" && args.includes("--all")) {
		argv(
			"bot",
			"work",
			"list",
			"--bot",
			"交付协调",
			"--all",
			"--environment",
			"local",
			"--json",
		);
		record("invalid-flag:--all", { status: 1 });
		process.exitCode = 1;
		return;
	}
	if (args[0] === "bot" && args[1] === "item") {
		assert.equal(ROLE, "coordinate");
		const n =
			/^https:\/\/github.com\/AgoraIO-Extensions\/agent-infra\/pull\/(\d+)$/.exec(
				args[7],
			)[1];
		argv(
			"bot",
			"item",
			"list",
			"--bot",
			"独立评审",
			"--all",
			"--link",
			args[7],
			"--environment",
			"local",
			"--json",
		);
		assert.ok(Object.hasOwn(fixture.routes, `reviews:${n}`));
		return respond(`review:${n}`, {
			ok: true,
			result: { botName: "独立评审", botId: "review", items: [] },
		});
	}
	if (args[0] === "orchestration") {
		assert.equal(ROLE, "origin");
		const id = args[3];
		argv("orchestration", "worker-show", "--dispatch", id, "--full", "--json");
		assert.ok(["local", remote].includes(TARGET));
		assert.equal(process.env.HOME, join(LAB, TARGET === "local" ? "L" : "R"));
		return respond(`receipt:${TARGET}:${id}`, fixture.receipts[id]);
	}
	if (args[0] === "bot" && args[1] === "work") {
		assert.equal(ROLE, "origin");
		assert.equal(TARGET, "local");
		argv(
			"bot",
			"work",
			"list",
			"--bot",
			"交付协调",
			"--environment",
			"local",
			"--json",
		);
		return respond("work", fixture.work);
	}
	if (args[0] === "bot" && args[1] === "chats") {
		assert.equal(ROLE, "origin");
		assert.equal(TARGET, "local");
		argv(
			"bot",
			"chats",
			"--bot",
			"交付协调",
			"--environment",
			"local",
			"--json",
		);
		return respond("chats", { ok: true, result: { chats: fixture.chats } });
	}
	if (args[0] === "worktree") {
		assert.equal(ROLE, "origin");
		assert.equal(TARGET, "local");
		argv("worktree", "ps", "--environment", "local", "--json");
		return respond("worktrees", {
			ok: true,
			result: { worktrees: fixture.worktrees },
		});
	}
	const target = args.at(-2);
	assert.ok(["local", remote].includes(target));
	if (args[0] === "agent" && args[1] === "list") {
		argv("agent", "list", "--environment", target, "--json");
		assert.notEqual(ROLE, "origin");
		return respond(`list:${target}`, {
			ok: fixture.hosts[target].ok ?? true,
			result: fixture.hosts[target],
		});
	}
	if (args[0] === "agent" && args[1] === "read") {
		assert.equal(ROLE, "supervise");
		const id = args[2].split(":")[1];
		argv(
			"agent",
			"read",
			`orca_session_id:${id}`,
			"--limit",
			"100",
			"--environment",
			target,
			"--json",
		);
		assert.ok(
			fixture.hosts[target].agents.some((s) => s?.orcaSessionId === id),
		);
		return respond(`read:${target}:${id}`, {
			ok: true,
			result: {
				entries: fixture.entries[id] ?? [],
				orcaSessionId: id,
			},
		});
	}
	assert.fail("unexpected command");
}

try {
	run();
} catch (error) {
	record("unexpected", {
		bin,
		operation:
			bin === "git" && args.includes("worktree") ? "worktree-list" : bin,
		status: 2,
		code: error.code,
	});
	process.exitCode = 2;
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { patrol } from "../scripts/dev-agents/patrol.mjs";
import {
	NOTICE_WAKE_PREFIX,
	takeNotices,
} from "../scripts/dev-agents/state.mjs";

// Shared by the tests/dev-agents-patrol-run-*.test.mjs files. They drive whole
// patrol rounds: state is written through the state.mjs command entry, GitHub
// and Codex Desktop are fakes, and assertions look only at what reaches the
// user, the sessions and the state files.

const STATE = fileURLToPath(
	new URL("../scripts/dev-agents/state.mjs", import.meta.url),
);
export const OWNER = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export const HOUR = 3_600_000;
export const GIB = 1024 ** 3;

export function fakeGithub(world) {
	return {
		status: () => world.status ?? {},
		// `pulls: null` makes the open PR list read fail.
		pulls: () => {
			if (world.pulls === null) throw new Error("pulls read failed");
			return { pulls: world.pulls ?? [] };
		},
		// Each Issue is open with no §5.3 claim unless the world says otherwise.
		issues: (numbers) =>
			new Map(
				numbers.map((number) => [
					number,
					world.issues?.[number] ?? {
						open: !(world.closed ?? []).includes(number),
						type: "Issue",
					},
				]),
			),
		pullRequest: (number) => world.prs?.[number],
		mergeCommit: (number) => world.merges?.[number] ?? null,
		includes: (source, commit) =>
			(world.histories?.[source] ?? []).includes(commit),
		deployStatus: (target) =>
			world.deploy?.[target] ?? {
				target,
				status: "idle",
				active: [],
				lastWrite: { run: 1, conclusion: "success" },
				findings: [],
			},
	};
}

export function fakeDesktop(world) {
	const queued = [];
	return {
		queued,
		sessions: () =>
			new Map(
				Object.entries(world.sessions ?? {}).map(([id, entry]) => [
					id,
					{ archived: false, path: `${id}.jsonl`, ...entry },
				]),
			),
		blocked: () => false,
		// No rollout to read: the status falls back to `mtimeMs`.
		turnAt: () => undefined,
		turnCwd: () => null,
		// A thread goal, or null when the thread has none or it cannot be read.
		objective: async (session) => world.objectives?.[session] ?? null,
		cliPath: () => undefined,
		freeBytes: () => world.freeBytes ?? 500 * GIB,
		// `cleanup.mjs --apply` from the checkout, never the real one: it records
		// the checkout in `world.cleaned`, frees `world.freed` bytes and returns
		// `world.cleanup`, the applied items with `done`. With `world.cleanupError`
		// it throws that message instead, as a failing git or gh call does.
		cleanup: (cwd) => {
			world.cleaned = [...(world.cleaned ?? []), cwd];
			if (world.cleanupError) throw new Error(world.cleanupError);
			world.freeBytes = (world.freeBytes ?? 500 * GIB) + (world.freed ?? 0);
			return world.cleanup ?? [];
		},
		// With `resume: false`, codex queues the wake-up but cannot resume the
		// thread, and says so as it does on stderr; a Codex Desktop root thread
		// (listed in `desktop`) is then opened through its deep link, which
		// `open: false` makes fail (#5473).
		queue: (session, message) => {
			queued.push({ session, message });
			if (world.resume !== false) return true;
			const warning = `Warning: message was queued, but could not resume thread ${session}: start a local daemon or specify a server with --remote`;
			if (!(world.desktop ?? []).includes(session))
				return { unresumed: warning };
			return world.open === false
				? {
						unresumed: `${warning}；深链接 codex://threads/${session} 未能打开`,
					}
				: { opened: true };
		},
		inQueue: (session) => queued.some((item) => item.session === session),
		// No rollout to read: no session is running a turn.
		inTurn: () => false,
	};
}

export function harness(world = {}) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-run-"));
	const github = fakeGithub(world);
	const codex = fakeDesktop(world);
	const messages = [];
	// state.mjs reads GitHub for an Issue its cache lacks; this gh fails, so no
	// command reaches GitHub.
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'gh: offline' >&2\nexit 1\n");
	chmodSync(join(bin, "gh"), 0o755);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH}`,
		DEV_AGENTS_STATE_DIR: dir,
		CODEX_HOME: join(dir, "codex-home"),
		CODEX_THREAD_ID: "",
	};
	const runState = (args, nodeArgs = []) =>
		execFileSync(process.execPath, [...nodeArgs, STATE, ...args], {
			encoding: "utf8",
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
	return {
		dir,
		env,
		github,
		codex,
		messages,
		state: (...args) => runState(args),
		// Set the clock only inside this invocation of the real state CLI.
		stateAt: (now, ...args) => {
			const clock = `import { mock } from "node:test";
				mock.timers.enable({ apis: ["Date"], now: ${now.getTime()} });`;
			return runState(args, [
				"--import",
				`data:text/javascript,${encodeURIComponent(clock)}`,
			]);
		},
		// A state.mjs command run from inside a Codex session.
		stateAs: (session, ...args) =>
			execFileSync(process.execPath, [STATE, ...args], {
				encoding: "utf8",
				env: { ...env, CODEX_THREAD_ID: session },
			}),
		round: (now = new Date()) =>
			patrol({
				dir,
				github,
				codex,
				orca: world.orca,
				checkout: "/checkout",
				diskPath: dir,
				targets: world.targets ?? [],
				// world.notify can fail a delivery: it answers before the message
				// is kept.
				notify: (message) => {
					const outcome = world.notify ? world.notify(message) : true;
					if (outcome === true) messages.push(message);
					return outcome;
				},
				wake: true,
				now,
			}),
		// The error a rejected state.mjs command prints.
		rejects: (...args) => {
			try {
				execFileSync(process.execPath, [STATE, ...args], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					env,
				});
			} catch (error) {
				return String(error.stderr);
			}
			assert.fail(`state.mjs ${args.join(" ")} was accepted`);
		},
		owners: () => JSON.parse(readFileSync(join(dir, "owners.json"), "utf8")),
		takeover: () =>
			JSON.parse(readFileSync(join(dir, "patrol", "takeover.json"), "utf8")),
		notices: (session) => {
			const path = join(dir, "notices", `${session}.json`);
			return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
		},
		// A session's unread notices taken once, as its hooks inject them.
		read: (session, now) => takeNotices(session, { dir, now }),
		// The content-free wake-ups queued for a session.
		wakes: (session) =>
			codex.queued.filter(
				(item) =>
					item.session === session &&
					item.message.startsWith(NOTICE_WAKE_PREFIX),
			),
		blocker: (key) =>
			JSON.parse(readFileSync(join(dir, "blockers", `${key}.json`), "utf8")),
		close: () => rmSync(dir, { recursive: true, force: true }),
	};
}

export const GONE = "33333333-3333-4333-8333-333333333333";
export const KEEPER = "44444444-4444-4444-8444-444444444444";
export const BANNED = "66666666-6666-4666-8666-666666666666";
export const IDLER = "55555555-5555-4555-8555-555555555555";

export const provenance = (session) =>
	`<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: ${session}\n<!-- agent-provenance:end -->`;

// An Issue as GitHub answers it: created by `session`, then handed over by
// each claim comment in turn (§5.3).
export function issue(session, ...handoffs) {
	const user = { type: "User", id: 7 };
	let from = session;
	return {
		open: true,
		type: "Issue",
		issue: {
			body: provenance(session),
			user,
			created_at: "2026-11-01T00:00:00Z",
		},
		comments: handoffs.map((to, index) => {
			const at = new Date(Date.UTC(2026, 11, 1, index)).toISOString();
			const body = `<!-- agent-claim:start -->\nClaimed-By-Session: ${to}\nHandoff-From: ${from}\n<!-- agent-claim:end -->`;
			from = to;
			return {
				body,
				id: `synthetic-claim-${index}`,
				author_association: "MEMBER",
				user,
				created_at: at,
				updated_at: at,
			};
		}),
	};
}

export function agentPull(number, primary, fields = {}) {
	return {
		number,
		title: `PR ${number}`,
		url: `https://github.com/AgoraIO-Extensions/agent-infra/pull/${number}`,
		isDraft: false,
		updatedAt: new Date(Date.now() - HOUR).toISOString(),
		mergeable: "MERGEABLE",
		mergeStateStatus: "BLOCKED",
		baseRefName: "main",
		body: `Closes #${primary}`,
		author: "owner",
		labels: ["agent:codex"],
		behindBy: 0,
		comments: [],
		...fields,
	};
}

// The lines of the user's message after its timestamped heading.
export const items = (message) => message.split("\n").slice(1);

// The raw read pr-blockers diagnoses for an open PR.
export function openPull(
	number,
	{ threads = [], pending = false, ...fields } = {},
) {
	return {
		repository: {
			branchProtectionRules: {
				nodes: [{ pattern: "main", requiredStatusCheckContexts: ["PR Gate"] }],
			},
		},
		pullRequest: {
			number,
			state: "OPEN",
			isDraft: false,
			baseRefName: "main",
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			commits: {
				nodes: [
					{
						commit: {
							oid: "a".repeat(40),
							statusCheckRollup: {
								contexts: {
									nodes: [
										{
											__typename: "StatusContext",
											context: "PR Gate",
											state: pending ? "PENDING" : "SUCCESS",
											createdAt: new Date(Date.now() - 60_000).toISOString(),
										},
									],
								},
							},
						},
					},
				],
			},
			reviewThreads: {
				nodes: threads.map((login) => ({
					isResolved: false,
					comments: { nodes: [{ author: { login } }] },
				})),
			},
			...fields,
		},
	};
}

// The rest of a complete person's task (ADR-0064) after --who, --action and
// --reason, as command line words and as record fields.
export const ASK_ARGS = [
	"--recommend",
	"同意",
	"--if-not",
	"这一步一直停着",
	"--workaround",
	"已查过仓库与已有授权，没有可替代的做法",
	"--reversible",
	"no",
];
export const ASK_FIELDS = {
	recommend: "同意",
	ifNot: "这一步一直停着",
	workaround: "已查过仓库与已有授权，没有可替代的做法",
	reversible: false,
};

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Executed as the only gh on the test PATH. The transcript holds call names,
// and the model returns synthetic responses without contacting GitHub.
function fakeGh() {
	const args = process.argv.slice(2);
	const settings = JSON.parse(
		readFileSync(new URL("settings.json", import.meta.url), "utf8"),
	);
	const path = args
		.find((arg) => arg.startsWith("repos/"))
		?.split("/")
		.slice(3)
		.join("/");
	const reply = (value) => console.log(JSON.stringify(value));
	const record = (name) =>
		appendFileSync(new URL("calls", import.meta.url), name + "\n");
	const fail = (message) => {
		console.error(message);
		process.exit(1);
	};
	if (args.includes("rate_limit")) {
		record("rate");
		return reply({ resources: {} });
	}
	if (args.includes("graphql")) {
		const query = args.find((arg) => arg.startsWith("query=")) ?? "";
		const issues = [...query.matchAll(/i(\d+):issueOrPullRequest/g)];
		const ids = [...query.matchAll(/"(IC_\d+_\d+)"/g)].map((match) => match[1]);
		if (!issues.length && ids.length) {
			record("overflow");
			if (settings.graphqlExit !== undefined) {
				reply({ data: null, errors: [{ type: "RATE_LIMITED" }] });
				process.exitCode = settings.graphqlExit;
				return;
			}
			return reply({ data: { claims: ids.map(() => null) } });
		}
		if (!issues.length) {
			record("pulls");
			return reply({ data: { repository: { pullRequests: { nodes: [] } } } });
		}
		record("owners");
		const count = settings.commentsPerIssue ?? 0;
		const repository = Object.fromEntries(
			issues.map(([, number]) => [
				`i${number}`,
				{
					__typename: "Issue",
					state: "OPEN",
					number: Number(number),
					body: settings.provenance,
					createdAt: "2026-12-01T00:00:00Z",
					author: { __typename: "User", databaseId: 1 },
					comments: {
						totalCount: count,
						nodes: count > 0 ? [{ id: `IC_${number}_${count - 1}` }] : [],
					},
				},
			]),
		);
		const claims = ids.map((id) => ({ id, updatedAt: "2026-12-01T00:00:00Z" }));
		return reply({ data: { repository, claims } });
	}
	const run = (slot, status = "completed") => ({
		id: 10 + slot,
		head_branch: "main",
		display_title: `deploy-preview | p${slot} | deploy`,
		status,
		conclusion: status === "completed" ? "success" : null,
		created_at: "2026-12-01T00:00:00Z",
		run_attempt: 1,
	});
	if (path?.startsWith("actions/workflows/deploy-preview.yml/")) {
		record("preview listing");
		if (settings.listError) return fail(settings.listError);
		reply({ total_count: 4, workflow_runs: [run(1), run(2)] });
		if (!settings.incomplete)
			reply({
				total_count: 4,
				workflow_runs: [run(3, settings.p3Status ?? "queued"), run(4)],
			});
		return;
	}
	if (path?.startsWith("actions/workflows/")) {
		const name = path.split("/")[2];
		record(name);
		const workflowRuns =
			name === "deploy-production.yml" && settings.production
				? [
						{
							...run(1),
							id: 21,
							display_title: `workflow_dispatch | deploy-production | ${settings.production}`,
							run_started_at: "2026-12-01T00:00:00Z",
							updated_at: "2026-12-01T00:30:00Z",
						},
					]
				: [];
		return reply({
			total_count: workflowRuns.length,
			workflow_runs: workflowRuns,
		});
	}
	if (path?.startsWith("pulls?")) {
		record("merged list");
		return reply([]);
	}
	const jobs = /^actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(path ?? "");
	if (jobs) {
		const id = Number(jobs[1]);
		record(`jobs ${id}`);
		if (id === 11 && settings.jobsError) return fail(settings.jobsError);
		return reply([
			{
				total_count: 1,
				jobs: [{ id: id * 10, name: "write / apply", conclusion: "success" }],
			},
		]);
	}
	const logs = /^actions\/jobs\/(\d+)\/logs$/.exec(path ?? "");
	if (logs) {
		record(`log ${logs[1]}`);
		return reply({
			passed: true,
			command: "deploy",
			sourceSha: "a".repeat(40),
			revision: 1,
		});
	}
	const commentIssue = /^issues\/(\d+)\/comments/.exec(path ?? "")?.[1];
	if (commentIssue) {
		record(
			settings.commentsPerIssue !== undefined
				? `comments ${commentIssue}`
				: "comments",
		);
		if (commentIssue === "801" && settings.fresh401)
			return fail("gh: Bad credentials (HTTP 401)");
		return reply([[]]);
	}
	if (path === "pulls/57") {
		record("merge");
		return reply({
			merged: settings.merged !== false,
			merge_commit_sha: "b".repeat(40),
		});
	}
	if (path === `compare/${"b".repeat(40)}...${"a".repeat(40)}`) {
		record("compare");
		return reply({ status: settings.relation ?? "ahead" });
	}
	if (path?.startsWith("actions/runs/21/artifacts?")) {
		record("production receipt listing");
		return reply({ total_count: 0, artifacts: [] });
	}
	return fail("Unexpected simulated gh request");
}

function simulate(
	settings,
	{ targets = ["p1", "p2", "p3", "p4", "p5"], rounds = 1 } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "patrol-github-count-"));
	const callsPath = join(dir, "calls");
	try {
		const ghProgram = `import { appendFileSync, readFileSync } from "node:fs";\n(${fakeGh})();\n`;
		writeFileSync(join(dir, "fake-gh.mjs"), ghProgram);
		// The artifact reader supplies only its minimal command environment.
		const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
		const command = [process.execPath, join(dir, "fake-gh.mjs")]
			.map(shellQuote)
			.join(" ");
		writeFileSync(join(dir, "gh"), `#!/bin/sh\nexec ${command} "$@"\n`, {
			mode: 0o700,
		});
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				...settings,
				provenance:
					"<!-- agent-provenance:start -->\nAgent: codex\nAgent-Session-ID: 11111111-1111-4111-8111-111111111111\n<!-- agent-provenance:end -->",
			}),
		);
		const output = execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
			import { checkTakeover, githubAdapter, patrol } from "./scripts/dev-agents/patrol.mjs";
			import { fakeDesktop, OWNER } from "./tests/dev-agents-patrol-harness.mjs";
			import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
			import { openBlocker } from "./scripts/dev-agents/state.mjs";
			const dir = process.env.PATROL_TEST_DIR;
			const now = new Date("2026-12-01T02:00:00Z");
			const fixture = JSON.parse(readFileSync(dir + "/settings.json", "utf8"));
			const codex = fakeDesktop({ sessions: { [OWNER]: {
				mtimeMs: now.getTime() - 60_000, archived: fixture.fresh401 === "patrol",
			} } });
			if (fixture.issueCount) {
				const owners = {};
				mkdirSync(dir + "/cache");
				for (let n = 801; n < 801 + fixture.issueCount; n++) {
					owners[n] = { session: OWNER, since: now.toISOString() };
					const count = fixture.commentsPerIssue;
					const comments = Array.from({ length: count }, (_, i) => ({
						id: "IC_" + n + "_" + i, claim: null, updated_at: "2026-12-01T00:00:00Z",
					}));
					writeFileSync(dir + "/cache/claims-" + n + ".json", JSON.stringify({
						version: 2, count, latest: comments.at(-1)?.id ?? null, comments,
					}));
				}
				writeFileSync(dir + "/owners.json", JSON.stringify(owners));
				if (fixture.fresh401 === "heartbeat") {
					mkdirSync(dir + "/patrol");
					const request = { issues: Object.keys(owners).map(Number), prompt: "fixture", at: now.toISOString() };
					writeFileSync(dir + "/patrol/takeover.json", JSON.stringify({ [OWNER]: request }));
				}
			}
			const waits = ${JSON.stringify(settings.waits ?? [])};
			if (waits.length) {
				writeFileSync(dir + "/owners.json", JSON.stringify({ 801: { session: OWNER, since: now.toISOString() } }));
				for (const [key, wait] of waits) openBlocker(key, { dir, wait, issue: 801, agent: "main", now });
			}
			const reports = [];
			const github = await githubAdapter({ dir });
			if (fixture.fresh401 === "heartbeat") reports.push(await checkTakeover(OWNER, { dir, github, now }));
			for (let i = 0; i < (fixture.fresh401 === "heartbeat" ? 0 : ${rounds}); i += 1) {
				if (i > 0 && ${Boolean(settings.p3NextStatus)}) {
					const path = dir + "/settings.json";
					const values = JSON.parse(readFileSync(path, "utf8"));
					writeFileSync(path, JSON.stringify({ ...values, p3Status: values.p3NextStatus }));
				}
				reports.push(await patrol({
					dir, codex, github, targets: ${JSON.stringify(targets)},
					checkout: "/checkout", now,
					wake: false, notify: null,
				}));
			}
			console.log(JSON.stringify(reports));
		`,
			],
			{
				cwd: new URL("..", import.meta.url),
				encoding: "utf8",
				env: {
					...process.env,
					PATH: dir,
					PATROL_TEST_DIR: dir,
					GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
				},
			},
		);
		return {
			reports: JSON.parse(output),
			calls: readFileSync(callsPath, "utf8").trim().split("\n"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("five preview targets share the complete workflow listing and read it again each round", (t) => {
	const { reports, calls } = simulate({}, { rounds: 2 });
	t.diagnostic(`${calls.length} gh invocations in two simulated patrol rounds`);
	assert.equal(calls.filter((call) => call === "preview listing").length, 2);
	assert.deepEqual(calls, [
		"rate",
		"pulls",
		"preview listing",
		"rate",
		"pulls",
		"preview listing",
	]);
	for (const report of reports) {
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			report.findings.map((item) => [item.key, item.state]),
			[["deploy-p3", "queued:13"]],
		);
	}
});

test("a reused adapter sees the changed preview queue in the next round", () => {
	const { reports, calls } = simulate(
		{ p3Status: "completed", p3NextStatus: "queued" },
		{ rounds: 2 },
	);
	assert.deepEqual(calls, [
		"rate",
		"pulls",
		"preview listing",
		"rate",
		"pulls",
		"preview listing",
	]);
	assert.deepEqual(reports[0].findings, []);
	assert.deepEqual(
		reports[1].findings.map((item) => [item.key, item.state]),
		[["deploy-p3", "queued:13"]],
	);
});

test("an incomplete or failed preview listing is shared without suppressing other workflow reads", () => {
	for (const settings of [
		{ incomplete: true },
		{ listError: "gh: Unavailable (HTTP 502)" },
		{ listError: "gh: Forbidden (HTTP 403)" },
	]) {
		const {
			reports: [report],
			calls,
		} = simulate(settings, { targets: ["p1", "p2", "production"] });
		assert.equal(calls.filter((call) => call === "preview listing").length, 1);
		assert.ok(calls.includes("deploy-production.yml"));
		assert.deepEqual(
			report.errors.map((error) => error.split(":")[0]),
			["deploy-p1", "deploy-p2"],
		);
	}
});

test("a fatal preview listing failure stops later requests and is read again next round", () => {
	for (const listError of [
		"gh: Bad credentials (HTTP 401)",
		"gh: API rate limit exceeded (HTTP 403)",
	]) {
		const { reports, calls } = simulate(
			{ listError },
			{ targets: ["p1", "p2", "production"], rounds: 2 },
		);
		assert.deepEqual(calls, [
			"rate",
			"pulls",
			"preview listing",
			"rate",
			"pulls",
			"preview listing",
		]);
		for (const report of reports) {
			assert.deepEqual(
				report.errors.map((error) => error.split(":")[0]),
				["deploy-p1", "deploy-p2", "deploy-production"],
			);
		}
	}
});

test("explicit deployment waits read the actual source once and verify that it contains each merged PR", () => {
	const waits = [
		["preview-a", "deployed:p1:57"],
		["preview-b", "deployed:p1:57"],
		["production-pr", "deployed:production:57"],
	];
	const {
		reports: [report],
		calls,
	} = simulate({ waits, production: "deploy" });
	assert.deepEqual(report.errors, []);
	assert.deepEqual(report.resolutions.map((item) => item.key).sort(), [
		"preview-a",
		"preview-b",
	]);
	assert.ok(
		report.resolutions.every((item) =>
			item.conclusion.includes("aaaaaaaaaaaa"),
		),
	);
	assert.deepEqual(
		calls.filter((call) =>
			/^(jobs|log|merge|compare|production receipt)/.test(call),
		),
		["jobs 11", "log 110", "merge", "compare", "production receipt listing"],
	);
	assert.deepEqual(report.wakes, []);
});

test("missing preview source evidence leaves that wait open and a later slot still resolves", () => {
	const waits = [
		["broken-slot", "deployed:p1:57"],
		["healthy-slot", "deployed:p2:57"],
	];
	const {
		reports: [report],
		calls,
	} = simulate({ waits, jobsError: "gh: Forbidden (HTTP 403)" });
	assert.deepEqual(report.errors, []);
	assert.deepEqual(
		report.resolutions.map((item) => item.key),
		["healthy-slot"],
	);
	assert.deepEqual(
		calls.filter((call) => /^(jobs|log|merge|compare)/.test(call)),
		["jobs 11", "jobs 12", "log 120", "merge", "compare"],
	);
	const fatal = simulate({
		waits,
		jobsError: "gh: Bad credentials (HTTP 401)",
	});
	assert.deepEqual(fatal.reports[0].resolutions, []);
	assert.equal(fatal.calls.at(-1), "jobs 11");
});

test("production blockers still require a newer successful write and report rollback readback", () => {
	const waits = [["deploy-production"]];
	const {
		reports: [settled],
		calls,
	} = simulate({ waits, production: "deploy" }, { targets: ["production"] });
	assert.deepEqual(settled.errors, []);
	assert.deepEqual(
		settled.resolutions.map((item) => [item.key, item.successStartedAt]),
		[["deploy-production", "2026-12-01T00:00:00Z"]],
	);
	assert.ok(!calls.includes("production receipt listing"));
	const {
		reports: [rollback],
	} = simulate({ waits, production: "rollback" }, { targets: ["production"] });
	assert.deepEqual(rollback.errors, []);
	assert.deepEqual(rollback.resolutions, []);
	assert.deepEqual(
		rollback.findings.map((item) => [item.key, item.state]),
		[["blocker-deploy-production", "status-readback:21"]],
	);
});

test("a structured GraphQL rate limit on overflow stops the round for either gh exit code", () => {
	for (const graphqlExit of [0, 1]) {
		const { reports, calls } = simulate(
			{ issueCount: 12, commentsPerIssue: 10, graphqlExit },
			{ targets: ["p1"] },
		);
		assert.deepEqual(calls, ["rate", "pulls", "owners", "overflow"]);
		assert.match(reports[0].errors.join("\n"), /RATE_LIMITED/);
	}
	const missing = simulate(
		{ issueCount: 12, commentsPerIssue: 10 },
		{ targets: ["p1"] },
	);
	assert.deepEqual(missing.calls, [
		"rate",
		"pulls",
		"owners",
		"overflow",
		"comments 811",
		"comments 812",
		"preview listing",
	]);
	assert.deepEqual(missing.reports[0].errors, []);
});

test("the heartbeat's fresh takeover check stops after the first comment request returns 401", () => {
	const { reports, calls } = simulate({
		issueCount: 2,
		commentsPerIssue: 0,
		fresh401: "heartbeat",
	});
	assert.deepEqual(calls, ["owners", "comments 801"]);
	assert.equal(reports[0].ok, false);
});

test("patrol's fresh reread before listing a takeover stops after the first 401", () => {
	const { reports, calls } = simulate(
		{ issueCount: 2, commentsPerIssue: 0, fresh401: "patrol" },
		{ targets: [] },
	);
	assert.deepEqual(calls, [
		"rate",
		"pulls",
		"owners",
		"owners",
		"comments 801",
	]);
	assert.deepEqual(reports[0].wakes, []);
});

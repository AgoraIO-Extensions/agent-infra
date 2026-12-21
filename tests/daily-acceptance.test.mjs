import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stateDir } from "../scripts/dev-agents/state.mjs";

const entry = fileURLToPath(
	new URL("../scripts/dev-agents/daily-acceptance.mjs", import.meta.url),
);
const sha = "a".repeat(40);
const version = {
	state: "ready",
	sourceSha: sha,
	revision: "17",
	version: "1.2.3",
	source: "synthetic-installation",
};
const ac = (issue, number, environment, fields = {}) => ({
	issue,
	ac: number,
	environment,
	requirement: "Open the assigned workspace",
	commits: [{ repository: "synthetic/platform", sha }],
	state: "ready",
	evidence: [],
	...fields,
});
const running = {
	id: "preview-dependency",
	value: "pending",
	reference: "synthetic-pr:123",
};
const blocked = ac(42, 1, "p1", {
	state: "not-ready",
	evidence: [running],
});
const snapshot = (observedAt, items, fields = {}) => ({
	observedAt,
	complete: true,
	environments: { p1: version, production: version },
	items,
	...fields,
});

function fixture(t) {
	const directory = mkdtempSync(join(tmpdir(), "daily-selection-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const options = { env: { ...process.env, DEV_AGENTS_STATE_DIR: directory } };
	let inputs = 0;
	function command(name, argument, data) {
		const input = join(directory, `input-${inputs++}.json`);
		writeFileSync(
			input,
			JSON.stringify(
				name === "select"
					? { evidenceDir: `daily/orca/${argument}-synthetic`, ...data }
					: data,
			),
		);
		return [entry, name, argument, input];
	}
	function invoke(name, argument, data) {
		const result = spawnSync(process.execPath, command(name, argument, data), {
			...options,
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	}
	return {
		invoke,
		reject(name, argument, data, reason) {
			const result = spawnSync(
				process.execPath,
				command(name, argument, data),
				{
					...options,
					encoding: "utf8",
				},
			);
			assert.equal(result.status, 1);
			assert.match(result.stderr, reason);
		},
		write(relative, value) {
			const file = join(stateDir(options.env), relative);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(
				file,
				typeof value === "string" ? value : JSON.stringify(value),
			);
		},
		async parallel(name, argument, data) {
			const args = command(name, argument, data);
			return new Promise((resolve, reject) => {
				execFile(process.execPath, args, options, (error, stdout) =>
					error ? reject(error) : resolve(JSON.parse(stdout)),
				);
			});
		},
		remove(relative) {
			rmSync(join(stateDir(options.env), relative));
		},
		readText(relative) {
			return readFileSync(join(stateDir(options.env), relative), "utf8");
		},
		read(relative) {
			return JSON.parse(
				readFileSync(join(stateDir(options.env), relative), "utf8"),
			);
		},
	};
}

test("unchanged preview blockage is carried forward and same-version production unblocking is selected", (t) => {
	const { invoke } = fixture(t);
	const production = ac(43, 1, "production", {
		state: "not-ready",
		evidence: [running],
	});
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [blocked, production]),
	);
	assert.deepEqual(first.dispatch, []);
	assert.equal(
		first.results.find((row) => row.issue === 42).result,
		"not-ready",
	);

	const second = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [
			ac(43, 1, "production", {
				evidence: [{ ...running, value: "completed" }],
			}),
			blocked,
		]),
	);
	assert.deepEqual(
		second.dispatch.map(({ issue, acs, environment }) => ({
			issue,
			acs,
			environment,
		})),
		[{ issue: 43, acs: [1], environment: "production" }],
	);
	const reused = second.results.find((row) => row.issue === 42);
	assert.equal(reused.result, "not-ready");
	assert.equal(reused.reusedFrom.slot, "2026-01-02-10");
	assert.equal(reused.verifiedThisWake, false);
	assert.equal(reused.verificationDispatched, false);
});

const report = (dispatch, result = "pass", fields = {}) => ({
	state: "completed",
	reference: "synthetic-verifier:report",
	results: dispatch.acs.map((number) => ({
		ac: number,
		result,
		sourceSha: dispatch.sourceSha,
		revision: dispatch.revision,
		version: dispatch.version,
		source: dispatch.source,
		evidenceSource: "synthetic-verify:run-1",
		...fields,
	})),
});

test("one reservation survives simultaneous sessions, unknown acceptance and midnight", async (t) => {
	const { invoke, parallel } = fixture(t);
	const item = ac(42, 1, "p1");
	const slot = "2026-01-02-10";
	const input = snapshot("2026-01-02T02:05:00Z", [item]);
	const outputs = await Promise.all([
		parallel("select", slot, input),
		parallel("select", slot, input),
	]);
	const dispatches = outputs.flatMap(({ dispatch }) => dispatch);
	assert.equal(dispatches.length, 1);
	const [request] = dispatches;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic-request:1",
	});
	const next = snapshot("2026-01-03T02:05:00Z", [item]);
	assert.deepEqual(invoke("select", "2026-01-03-10", next).dispatch, []);
	invoke("record", request.id, {
		state: "paused",
		reference: "synthetic-pause:1",
	});
	assert.deepEqual(invoke("select", "2026-01-03-10", next).dispatch, []);
	invoke("record", request.id, {
		state: "not-started",
		reference: "synthetic-request:confirmed-no-start",
	});
	assert.equal(invoke("select", "2026-01-03-10", next).dispatch.length, 1);
});

test("backfilled verification is fresh in its own wake, reused until expiry, and checked again next day", (t) => {
	const { invoke } = fixture(t);
	const item = ac(44, 1, "production");
	const slot = "2026-01-02-10";
	const input = snapshot("2026-01-02T02:05:00Z", [item]);
	const {
		dispatch: [request],
	} = invoke("select", slot, input);
	invoke("record", request.id, {
		state: "accepted",
		reference: "synthetic-agent:1",
	});
	invoke(
		"record",
		request.id,
		report(request, "pass", { validUntil: "2026-01-02T04:00:00Z" }),
	);
	const sameWake = invoke("select", slot, input);
	assert.deepEqual(sameWake.dispatch, []);
	assert.equal(sameWake.results[0].verifiedThisWake, true);
	const later = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:00:00Z", [item]),
	);
	assert.deepEqual(later.dispatch, []);
	assert.equal(later.results[0].result, "pass");
	assert.equal(later.results[0].verifiedThisWake, false);
	assert.equal(later.results[0].verificationDispatched, false);
	assert.equal(later.results[0].reusedFrom.slot, slot);
	assert.equal(later.results[0].evidenceSource, "synthetic-verify:run-1");
	const expired = invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:00:00Z", [item]),
	);
	assert.equal(expired.dispatch.length, 1);
	invoke("record", expired.dispatch[0].id, report(expired.dispatch[0]));
	assert.equal(
		invoke("select", "2026-01-03-10", snapshot("2026-01-03T02:05:00Z", [item]))
			.dispatch.length,
		1,
	);
});

test("selection tracks changed requirements, child commits, revision, added and removed ACs", (t) => {
	const { invoke, read } = fixture(t);
	const original = [
		ac(42, 1, "p1"),
		ac(42, 2, "p1"),
		ac(42, 3, "p1"),
		ac(42, 4, "p1"),
	];
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", original),
	);
	assert.equal(first.dispatch.length, 1);
	invoke("record", first.dispatch[0].id, report(first.dispatch[0]));
	const change = [
		{ ...original[1], requirement: "Open a shared workspace" },
		{
			...original[2],
			commits: [
				{ repository: "synthetic/child", sha: "b".repeat(40) },
				...original[2].commits,
			],
		},
		{
			...original[3],
			collectedAt: "2026-01-02T03:05:00Z",
			session: "different",
		},
		ac(42, 5, "p1"),
	];
	const second = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", change.reverse()),
	);
	assert.deepEqual(
		second.dispatch.map(({ acs }) => acs),
		[[2, 3, 5]],
	);
	assert.equal(
		second.results.find((row) => row.ac === 4).reusedFrom.slot,
		"2026-01-02-10",
	);
	assert.equal(
		second.results.some((row) => row.ac === 1),
		false,
	);
	const rows = read("daily/orca/2026-01-02-11-synthetic/all-results.json");
	assert.equal(
		rows.some((row) => row.ac === 1),
		false,
	);
	invoke("record", second.dispatch[0].id, report(second.dispatch[0]));
	const revised = snapshot("2026-01-02T04:05:00Z", change, {
		environments: { p1: { ...version, revision: "18" } },
	});
	assert.deepEqual(
		invoke("select", "2026-01-02-12", revised).dispatch.map(({ acs }) => acs),
		[[2, 3, 4, 5]],
	);
});

test("legacy request and unknown accept are reconciled in place without reviving old evidence", (t) => {
	const { invoke, write, read, reject } = fixture(t);
	const file = "daily/orca/2026-01-01.json";
	const old = {
		date: "2026-01-01",
		activeVerifications: {
			old: {
				issue: 42,
				environment: "p1",
				acs: [1],
				state: "paused",
				reference: "synthetic-paused",
			},
		},
		priorUnconfirmedRequestsToday: [
			{
				type: "production-accept",
				status: "acceptance-unknown",
				replayAllowed: false,
			},
		],
		productionSmokeToday: { version: "1.2.3", run: "synthetic-run-1" },
	};
	write(file, old);
	const directory = "daily/orca/2026-01-02-10-synthetic";
	write(`${directory}/summary.md`, "# Existing Daily summary\n");
	write(`${directory}/all-results.json`, [
		{ issue: 42, ac: 1, environment: "p1", result: "pass" },
		{ environment: "p2", issue: 100, ac: 1, result: "unrelated" },
	]);
	const input = snapshot("2026-01-02T02:05:00Z", [
		ac(42, 1, "p1"),
		ac(43, 1, "production"),
	]);
	const first = invoke("select", "2026-01-02-10", input);
	assert.deepEqual(first.dispatch, []);
	assert.deepEqual(
		first.results.map(({ result }) => result),
		["in-flight", "in-flight"],
	);
	for (const { field, key, token } of first.holds) {
		const proof = {
			field,
			key,
			token,
			state: "not-started",
			reference: "synthetic-receipt:no-start",
		};
		reject(
			"reconcile",
			old.date,
			{ ...proof, token: "stale" },
			/does not match/,
		);
		invoke("reconcile", old.date, proof);
	}
	const second = invoke("select", "2026-01-02-10", input);
	assert.equal(second.dispatch.length, 2);
	assert.equal(
		second.results.some((row) => row.result === "pass"),
		false,
	);
	assert.deepEqual(read(file).productionSmokeToday, old.productionSmokeToday);
	assert.equal(read(file).activeVerifications.old.state, "paused");
	assert.equal(
		read(`${directory}/all-results.json`).find(
			(row) => row.environment === "p2",
		).result,
		"unrelated",
	);
});

test("partial inventory, malformed evidence, and mismatched reports cannot certify or replay an AC", (t) => {
	const { invoke, write, reject } = fixture(t);
	const item = ac(42, 1, "p1");
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	const [request] = first.dispatch;
	reject(
		"record",
		request.id,
		report(request, "pass", { revision: "99" }),
		/mismatched/,
	);
	const partial = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [], { complete: false }),
	);
	assert.deepEqual(partial.dispatch, []);
	assert.equal(partial.results.find((row) => row.ac === 1).result, "unknown");
	const awaiting = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(awaiting.dispatch, []);
	assert.equal(awaiting.results[0].result, "in-flight");
	invoke("record", request.id, report(request));
	write("daily/orca/2026-01-02-10-synthetic/all-results.json", "{ unreadable");
	const later = invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:05:00Z", [item]),
	);
	assert.equal(later.dispatch.length, 1);
	assert.equal(later.results[0].result, "in-flight");
});

test("legacy terminal auxiliary actions are not global holds and unknown smoke only guards production", (t) => {
	const { invoke, write } = fixture(t);
	write("daily/orca/2025-12-31.json", {
		date: "2025-12-31",
		activeVerifications: {
			productionSmoke: { state: "completed", terminal: true },
		},
	});
	write("daily/orca/2026-01-01.json", {
		date: "2026-01-01",
		activeVerifications: {
			externalAcceptReadback: { state: "completed", readbackOnly: true },
			51: { state: "completed", result: "failed-transferred" },
			productionSmoke: { state: "unknown" },
		},
		priorUnconfirmedRequestsToday: [
			{
				type: "production-accept",
				status: "acceptance-unknown",
				replayAllowed: false,
			},
		],
	});
	const heldButKnown = ac(56, 1, "production", {
		state: "not-ready",
		evidence: [running],
	});
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [blocked, heldButKnown]),
	);
	assert.equal(first.results[0].result, "not-ready");
	assert.equal(first.results[1].result, "not-ready");
	const second = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [
			blocked,
			ac(50, 1, "p1"),
			ac(51, 1, "production"),
			heldButKnown,
		]),
	);
	assert.deepEqual(
		second.dispatch.map(({ issue, environment }) => ({ issue, environment })),
		[{ issue: 50, environment: "p1" }],
	);
	assert.equal(
		second.results.find((row) => row.issue === 42).reusedFrom.slot,
		"2026-01-02-10",
	);
	assert.equal(
		second.results.find((row) => row.issue === 51).result,
		"in-flight",
	);
	assert.ok(second.holds.every((hold) => hold.environment === "production"));
	assert.equal(
		second.results.find((row) => row.issue === 56).reusedFrom.slot,
		"2026-01-02-10",
	);
});

test("edited historical conclusion, running identity or proof cannot masquerade as original evidence", async (t) => {
	for (const edits of [
		{ result: "pass" },
		{ sourceSha: "b".repeat(40), revision: "99" },
		{ evidenceSource: "synthetic-edited-proof" },
	]) {
		await t.test(Object.keys(edits).join(", "), (t) => {
			const { invoke, read, write } = fixture(t);
			const item = ac(52, 1, "p1");
			const slot = "2026-01-02-10";
			const first = invoke(
				"select",
				slot,
				snapshot("2026-01-02T02:05:00Z", [item]),
			);
			invoke("record", first.dispatch[0].id, report(first.dispatch[0], "fail"));
			const file = "daily/orca/2026-01-02-10-synthetic/all-results.json";
			const [original] = read(file);
			write(file, [{ ...original, ...edits }]);
			const next = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", [item]),
			);
			assert.equal(next.dispatch.length, 1);
			assert.equal(next.results[0].reusedFrom, null);
			assert.equal(next.results[0].verifiedThisWake, false);
		});
	}
});

test("surviving slot reservation guards the AC when its day record or active entries disappear", async (t) => {
	for (const loss of ["day", "activeVerifications"]) {
		await t.test(loss, (t) => {
			const { invoke, write, read, remove } = fixture(t);
			const item = ac(53, 1, "p1");
			const slot = "2026-01-02-10";
			const input = snapshot("2026-01-02T02:05:00Z", [item]);
			const first = invoke("select", slot, input);
			const [request] = first.dispatch;
			invoke("record", request.id, {
				state: "unknown",
				reference: "synthetic-accept:unknown",
			});
			const dayFile = "daily/orca/2026-01-02.json";
			if (loss === "day") remove(dayFile);
			else {
				const day = read(dayFile);
				delete day.activeVerifications;
				write(dayFile, day);
			}
			const resumed = invoke("select", slot, input);
			assert.deepEqual(resumed.dispatch, []);
			assert.equal(resumed.results[0].result, "in-flight");
			assert.equal(
				resumed.holds.find((hold) => hold.key === request.id).orphan,
				true,
			);
			invoke("record", request.id, {
				state: "not-started",
				reconcile: true,
				reference: "synthetic-accept:confirmed-no-start",
			});
			assert.equal(invoke("select", slot, input).dispatch.length, 1);
		});
	}
});

test("ordinary backfill keeps the reservation when its exact slot rows are missing or changed", async (t) => {
	for (const mutation of ["missing", "issue", "revision", "same-slot change"]) {
		await t.test(mutation, (t) => {
			const { invoke, write, read, reject } = fixture(t);
			const item = ac(54, 1, "p1");
			const slot = "2026-01-02-10";
			const input = snapshot("2026-01-02T02:05:00Z", [item]);
			const [request] = invoke("select", slot, input).dispatch;
			const file = "daily/orca/2026-01-02-10-synthetic/all-results.json";
			const originalRows = read(file);
			if (mutation === "same-slot change") {
				invoke(
					"select",
					slot,
					snapshot("2026-01-02T02:06:00Z", [
						{ ...item, requirement: "New requirement" },
					]),
				);
			} else {
				write(
					file,
					originalRows.flatMap((row) => {
						if (row.ac !== 1) return [row];
						if (mutation === "missing") return [];
						return [{ ...row, [mutation]: mutation === "issue" ? 55 : "99" }];
					}),
				);
			}
			const failure = report(request, "fail");
			reject("record", request.id, failure, /reconcile/i);
			const later = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", [item]),
			);
			assert.deepEqual(later.dispatch, []);
			assert.equal(later.results[0].result, "in-flight");
			if (mutation === "issue") {
				reject("record", request.id, { ...failure, reconcile: true }, /scope/i);
				assert.equal(
					read(file).find((row) => row.issue === 55).result,
					"in-flight",
				);
				write(file, originalRows);
			}
			invoke("record", request.id, { ...failure, reconcile: true });
			const state = read("daily/orca/2026-01-02.json").activeVerifications[
				request.id
			];
			assert.equal(state.outcomes[0].result, "fail");
			const resumed = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", [item]),
			);
			assert.deepEqual(resumed.dispatch, []);
			assert.equal(resumed.results[0].result, "fail");
			assert.equal(resumed.results[0].verifiedThisWake, false);
			assert.equal(
				read(file).some((row) => row.issue === 55 && row.result === "fail"),
				false,
			);
		});
	}
});

test("realistic p1 and production deployment receipt shapes remain eligible", (t) => {
	const { invoke } = fixture(t);
	const slot = "2026-01-02-10";
	const items = [ac(57, 1, "p1"), ac(58, 1, "production")];
	const input = snapshot("2026-01-02T02:05:00Z", items, {
		environments: {
			p1: { ...version, version: null, revision: 17 },
			production: { ...version, revision: 17 },
		},
	});
	const { dispatch } = invoke("select", slot, input);
	assert.equal(dispatch.length, 2);
	const p1 = dispatch.find((request) => request.environment === "p1");
	assert.equal(p1.version, p1.sourceSha);
	invoke("record", p1.id, report(p1, "pass", { version: null, revision: 17 }));
	const production = dispatch.find(
		(request) => request.environment === "production",
	);
	invoke("record", production.id, report(production, "pass", { revision: 17 }));
	const bad = snapshot("2026-01-03T02:05:00Z", items, {
		environments: { production: { ...version, version: null, revision: 17 } },
	});
	const invalid = invoke("select", "2026-01-03-10", bad);
	assert.equal(
		invalid.results.find((row) => row.environment === "production").result,
		"unknown",
	);
});

test("a copied acceptance index cannot extend evidence reuse into the next Beijing date", (t) => {
	const { invoke, read, write } = fixture(t);
	const item = ac(59, 1, "p1");
	const used = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	invoke("record", used.dispatch[0].id, report(used.dispatch[0]));
	write("daily/orca/2026-01-03.json", {
		date: "2026-01-03",
		acceptanceSelection: read("daily/orca/2026-01-02.json").acceptanceSelection,
	});
	const next = invoke(
		"select",
		"2026-01-03-10",
		snapshot("2026-01-03T02:05:00Z", [item]),
	);
	assert.equal(next.dispatch.length, 1);
	assert.equal(next.results[0].reusedFrom, null);
});

test("a day-only terminal marker cannot release a request contradicted by the surviving slot", (t) => {
	const { invoke, read, write, reject } = fixture(t);
	const item = ac(60, 1, "p1");
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	const [request] = first.dispatch;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic-accept:unknown",
	});
	const file = "daily/orca/2026-01-02.json";
	const day = read(file);
	day.activeVerifications[request.id].state = "completed";
	write(file, day);
	const next = snapshot("2026-01-02T03:05:00Z", [item]);
	assert.deepEqual(invoke("select", "2026-01-02-11", next).dispatch, []);
	reject("record", request.id, report(request), /reconcile/i);
	invoke("record", request.id, { ...report(request), reconcile: true });
	const resumed = invoke("select", "2026-01-02-11", next);
	assert.deepEqual(resumed.dispatch, []);
	assert.equal(resumed.results[0].result, "pass");
});

test("p1 retains a named deployed version and only accepts null for a SHA-derived version", (t) => {
	const { invoke, reject } = fixture(t);
	const item = ac(61, 1, "p1");
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	const [request] = first.dispatch;
	assert.equal(request.version, "1.2.3");
	reject(
		"record",
		request.id,
		report(request, "pass", { version: null }),
		/mismatched/,
	);
	invoke("record", request.id, report(request));
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item], {
			environments: { p1: { ...version, version: "1.2.4" } },
		}),
	);
	assert.equal(next.dispatch.length, 1);
	assert.equal(next.dispatch[0].version, "1.2.4");
	assert.equal(next.results[0].reusedFrom, null);
});

test("a reopened request suppresses its own reused pass while its slot remains terminal", (t) => {
	const { invoke, read, write } = fixture(t);
	const item = ac(62, 1, "p1");
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	const [request] = first.dispatch;
	const receipt = report(request);
	invoke("record", request.id, receipt);
	const file = "daily/orca/2026-01-02.json";
	const day = read(file);
	day.activeVerifications[request.id].state = "unknown";
	write(file, day);
	const next = snapshot("2026-01-02T03:05:00Z", [item]);
	const unresolved = invoke("select", "2026-01-02-11", next);
	assert.deepEqual(unresolved.dispatch, []);
	assert.equal(unresolved.results[0].result, "in-flight");
	assert.equal(unresolved.results[0].reusedFrom, null);
	invoke("record", request.id, receipt);
	assert.equal(
		invoke("select", "2026-01-02-11", next).results[0].result,
		"pass",
	);
});

test("an old request reconciliation cannot authorize a different legacy request at the same key", (t) => {
	const { invoke, read, write } = fixture(t);
	const day = "2026-01-02";
	const file = `daily/orca/${day}.json`;
	const item = ac(63, 1, "p1");
	write(file, {
		date: day,
		activeVerifications: {
			63: {
				issue: 63,
				acs: [1],
				environment: "p1",
				state: "paused",
				reference: "synthetic:original",
			},
		},
	});
	const first = invoke(
		"select",
		`${day}-10`,
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	const [{ field, key, token }] = first.holds;
	invoke("reconcile", day, {
		field,
		key,
		token,
		state: "not-started",
		reference: "synthetic:no-send",
	});
	const changed = read(file);
	Object.assign(changed.activeVerifications[63], {
		state: "unknown",
		reference: "synthetic:replacement",
	});
	write(file, changed);
	const next = invoke(
		"select",
		`${day}-11`,
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(next.dispatch, []);
	assert.equal(next.holds[0].state, "unknown");
});

test("a bare surviving in-flight slot row guards the original request until explicit reconciliation", (t) => {
	const { invoke, read, write } = fixture(t);
	const item = ac(64, 1, "p1");
	const slot = "2026-01-02-10";
	const [request] = invoke(
		"select",
		slot,
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic:spawn-unknown",
	});
	const slotFile = `daily/orca/${slot}-synthetic/all-results.json`;
	write(
		slotFile,
		read(slotFile).filter((row) => row.selection?.requestId === request.id),
	);
	write("daily/orca/2026-01-02.json", { date: "2026-01-02" });
	invoke("select", slot, snapshot("2026-01-02T02:06:00Z", []));
	const next = snapshot("2026-01-03T02:05:00Z", [item]);
	assert.deepEqual(invoke("select", "2026-01-03-10", next).dispatch, []);
	invoke("record", request.id, {
		state: "not-started",
		reconcile: true,
		reference: "synthetic:confirmed-no-send",
	});
	assert.equal(invoke("select", "2026-01-03-10", next).dispatch.length, 1);
});

test("an independent pending request for the same AC suppresses a reused pass only for that AC", (t) => {
	const { invoke, write, read } = fixture(t);
	const items = [ac(65, 1, "p1"), ac(66, 1, "p1")];
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	);
	for (const request of first.dispatch)
		invoke("record", request.id, report(request));
	const file = "daily/orca/2026-01-02.json";
	const day = read(file);
	day.activeVerifications.other = {
		issue: 65,
		acs: [1],
		environment: "p1",
		state: "unknown",
	};
	write(file, day);
	const { results } = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", items),
	);
	assert.equal(results.find((row) => row.issue === 65).result, "in-flight");
	assert.equal(results.find((row) => row.issue === 66).result, "pass");
});

test("a receipt already expired when reserved cannot close the in-flight request", (t) => {
	const { invoke, reject } = fixture(t);
	const item = ac(67, 1, "p1");
	const input = snapshot("2026-01-02T02:05:00Z", [item]);
	const [request] = invoke("select", "2026-01-02-10", input).dispatch;
	reject(
		"record",
		request.id,
		report(request, "pass", { validUntil: "2026-01-02T01:00:00Z" }),
		/expired/,
	);
	assert.deepEqual(invoke("select", "2026-01-02-10", input).dispatch, []);
});

test("identical recovered report values for two reservations preserve both original conclusions", (t) => {
	const { invoke, write, read } = fixture(t);
	const items = [ac(68, 1, "p1"), ac(69, 1, "p1")];
	const { dispatch } = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	);
	const file = "daily/orca/2026-01-02-10-synthetic/all-results.json";
	write(
		file,
		read(file).filter((row) => row.recordType === "daily-verifier-reservation"),
	);
	for (const request of dispatch)
		invoke("record", request.id, { ...report(request), reconcile: true });
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", items),
	);
	assert.deepEqual(next.dispatch, []);
	assert.deepEqual(
		next.results.map((row) => row.result),
		["pass", "pass"],
	);
});

test("a conflicting slot receipt holds its matching reservation without blocking unrelated work or recovery", (t) => {
	const { invoke, write, read, reject } = fixture(t);
	const item = ac(70, 1, "p1");
	const slot = "2026-01-02-10";
	const [request] = invoke(
		"select",
		slot,
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	const file = `daily/orca/${slot}-synthetic/all-results.json`;
	write(
		file,
		read(file).map((row) =>
			row.request
				? { ...row, request: { ...row.request, revision: "88" } }
				: row,
		),
	);
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item, ac(71, 1, "production")]),
	);
	assert.deepEqual(
		next.dispatch.map(({ issue }) => issue),
		[71],
	);
	assert.equal(
		next.results.find((row) => row.issue === 70).result,
		"in-flight",
	);
	reject("record", request.id, report(request), /reconcile/i);
	invoke("record", request.id, { ...report(request), reconcile: true });
	assert.equal(
		invoke("select", "2026-01-02-12", snapshot("2026-01-02T04:05:00Z", [item]))
			.results[0].result,
		"pass",
	);
});

test("consecutive partial inventories retain the union of known unknown ACs until a full inventory", (t) => {
	const { invoke } = fixture(t);
	const items = [ac(72, 1, "p1"), ac(73, 1, "production")];
	const partial = (when, rows) => snapshot(when, rows, { complete: false });
	assert.equal(
		invoke(
			"select",
			"2026-01-02-10",
			partial("2026-01-02T02:05:00Z", [items[0]]),
		).results.length,
		1,
	);
	assert.equal(
		invoke(
			"select",
			"2026-01-02-11",
			partial("2026-01-02T03:05:00Z", [items[1]]),
		).results.length,
		2,
	);
	const third = invoke(
		"select",
		"2026-01-03-10",
		partial("2026-01-03T02:05:00Z", []),
	);
	assert.deepEqual(
		third.results.map(({ issue, result }) => ({ issue, result })),
		[
			{ issue: 72, result: "unknown" },
			{ issue: 73, result: "unknown" },
		],
	);
	assert.deepEqual(
		invoke("select", "2026-01-03-11", snapshot("2026-01-03T03:05:00Z", []))
			.results,
		[],
	);
});

test("an environmentless pending production issue serializes production while p1 still dispatches", (t) => {
	const { invoke, write } = fixture(t);
	write("daily/orca/2026-01-02.json", {
		date: "2026-01-02",
		activeVerifications: { 74: { acs: [1], state: "unknown" } },
	});
	const { dispatch, results } = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [
			ac(74, 1, "production"),
			ac(75, 1, "production"),
			ac(76, 1, "p1"),
		]),
	);
	assert.deepEqual(
		dispatch.map(({ issue }) => issue),
		[76],
	);
	assert.equal(results.find((row) => row.issue === 74).result, "in-flight");
});

test("reconciliation binds both observed slot copies and a later change needs a new readback", (t) => {
	const { invoke, read, write } = fixture(t);
	const item = ac(77, 1, "production");
	const firstSlot = "2026-01-02-10";
	const [request] = invoke(
		"select",
		firstSlot,
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic:original",
	});
	const firstDir = `daily/orca/${firstSlot}-synthetic`;
	const duplicateDir = `daily/orca/${firstSlot}-duplicate`;
	const original = read(`${firstDir}/all-results.json`);
	const duplicate = original.filter((row) => row.request);
	write(`${duplicateDir}/all-results.json`, duplicate);
	invoke("record", request.id, {
		...report(request),
		reconcile: true,
		reservation: request,
	});
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item, ac(78, 1, "production")]),
	);
	assert.deepEqual(
		next.dispatch.map((row) => row.issue),
		[78],
	);
	assert.equal(
		next.holds.some((hold) => hold.key === request.id),
		false,
	);
	assert.equal(next.results.find((row) => row.issue === 77).result, "pass");
	duplicate[0].request.reference = "synthetic:later-change";
	write(`${duplicateDir}/all-results.json`, duplicate);
	const changed = invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:05:00Z", [item]),
	);
	assert.equal(changed.results[0].result, "in-flight");
});

test("a smaller mirror cannot conceal the accepted ACs that still appear in slot rows", (t) => {
	const { invoke, read, write } = fixture(t);
	const items = [ac(79, 1, "p1"), ac(79, 2, "p1")];
	const [request] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	).dispatch;
	invoke("record", request.id, {
		state: "accepted",
		reference: "synthetic:accepted",
	});
	write("daily/orca/2026-01-02.json", { date: "2026-01-02" });
	const file = "daily/orca/2026-01-02-10-synthetic/all-results.json";
	write(
		file,
		read(file).map((row) =>
			row.request ? { ...row, request: { ...row.request, acs: [1] } } : row,
		),
	);
	const next = invoke(
		"select",
		"2026-01-03-10",
		snapshot("2026-01-03T02:05:00Z", items),
	);
	assert.deepEqual(next.dispatch, []);
	assert.deepEqual(
		next.results.map((row) => row.result),
		["in-flight", "in-flight"],
	);
	invoke("record", request.id, {
		...report(request),
		reconcile: true,
		reservation: request,
	});
	const later = invoke(
		"select",
		"2026-01-03-11",
		snapshot("2026-01-03T03:05:00Z", items),
	);
	assert.equal(
		later.holds.some((row) => row.key === request.id),
		false,
	);
});

test("an earlier reported reservation time cannot make an expired proof valid during recovery", (t) => {
	const { invoke, read, write, reject } = fixture(t);
	const item = ac(80, 1, "p1");
	const input = snapshot("2026-01-02T02:05:00Z", [item]);
	const [request] = invoke("select", "2026-01-02-10", input).dispatch;
	const file = "daily/orca/2026-01-02-10-synthetic/all-results.json";
	write(
		file,
		read(file).filter((row) => row.selection?.requestId === request.id),
	);
	write("daily/orca/2026-01-02.json", { date: "2026-01-02" });
	const expired = report(request, "pass", {
		validUntil: "2026-01-02T02:04:00Z",
	});
	reject(
		"record",
		request.id,
		{
			...expired,
			reconcile: true,
			reservation: {
				...request,
				observedAt: Date.parse("2026-01-02T01:55:00Z"),
			},
		},
		/original reservation|expired|time/i,
	);
	const later = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(later.dispatch, []);
	assert.equal(later.results[0].result, "in-flight");
});

test("direct backfill after losing the day record restores reusable results from the original reservation", (t) => {
	const { invoke, read, remove } = fixture(t);
	const item = ac(81, 1, "p1");
	const [request] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic:unknown",
	});
	remove("daily/orca/2026-01-02.json");
	invoke("record", request.id, { ...report(request), reconcile: true });
	assert.equal(
		read("daily/orca/2026-01-02.json").acceptanceSelection.recoveredOnly,
		true,
	);
	const later = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(later.dispatch, []);
	assert.equal(later.results[0].reusedFrom.slot, "2026-01-02-10");
});

test("an in-flight result in the same slot preserves the earlier original evidence", (t) => {
	const { invoke, read, write } = fixture(t);
	const slot = "2026-01-02-10";
	const item = ac(82, 1, "p1");
	const [request] = invoke(
		"select",
		slot,
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, report(request));
	const file = "daily/orca/2026-01-02.json";
	const day = read(file);
	day.activeVerifications.other = {
		issue: 82,
		acs: [1],
		environment: "p1",
		state: "unknown",
	};
	write(file, day);
	const unresolved = invoke(
		"select",
		slot,
		snapshot("2026-01-02T02:06:00Z", [item]),
	);
	assert.equal(unresolved.results[0].result, "in-flight");
	const [{ field, key, token }] = unresolved.holds;
	invoke("reconcile", day.date, {
		field,
		key,
		token,
		state: "not-started",
		reference: "synthetic:confirmed",
	});
	const later = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(later.dispatch, []);
	assert.equal(later.results[0].result, "pass");
});

test("an intervening day with only smoke does not supersede an incomplete inventory", (t) => {
	const { invoke, write } = fixture(t);
	const item = ac(83, 1, "p1");
	invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item], { complete: false }),
	);
	write("daily/orca/2026-01-03.json", {
		date: "2026-01-03",
		productionSmokeToday: { run: "synthetic:smoke" },
	});
	const later = invoke(
		"select",
		"2026-01-04-10",
		snapshot("2026-01-04T02:05:00Z", [], { complete: false }),
	);
	assert.equal(later.results[0].issue, 83);
	assert.equal(later.results[0].result, "unknown");
});

test("reconciling an older result cannot replace a later verified origin for the same AC", (t) => {
	const { invoke, read, write } = fixture(t);
	const item = ac(84, 1, "p1");
	const [older] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke(
		"record",
		older.id,
		report(older, "fail", { validUntil: "2026-01-02T03:00:00Z" }),
	);
	const [newer] = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	).dispatch;
	invoke("record", newer.id, report(newer, "pass"));
	const file = "daily/orca/2026-01-02.json";
	const changed = read(file);
	changed.activeVerifications[older.id].state = "unknown";
	write(file, changed);
	invoke("record", older.id, { ...report(older, "fail"), reconcile: true });
	const later = invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:05:00Z", [item]),
	);
	assert.deepEqual(later.dispatch, []);
	assert.equal(later.results[0].reusedFrom.slot, "2026-01-02-11");
	assert.equal(later.results[0].result, "pass");
});

test("a partial report cannot close other accepted ACs recorded under the same ID", async (t) => {
	for (const larger of ["day", "slot", "same directory", "surviving row"]) {
		await t.test(larger, (t) => {
			const { invoke, read, write, reject } = fixture(t);
			const items = [ac(85, 1, "p1"), ac(85, 2, "p1")];
			const slot = "2026-01-02-10";
			const [original] = invoke(
				"select",
				slot,
				snapshot("2026-01-02T02:05:00Z", items),
			).dispatch;
			invoke("record", original.id, {
				state: "accepted",
				reference: "synthetic:accepted",
			});
			const narrow = {
				...original,
				acs: [1],
				signatures: { 1: original.signatures[1] },
			};
			const dayFile = "daily/orca/2026-01-02.json";
			const day = read(dayFile);
			const slotFile = `daily/orca/${slot}-synthetic/all-results.json`;
			const rows = read(slotFile);
			const mirror = rows.find((row) => row.request);
			const narrowMirror = {
				...mirror,
				request: { ...mirror.request, ...narrow },
			};
			const firstRow = rows.find((row) => row.ac === 1);
			const secondRow = rows.find((row) => row.ac === 2);
			if (larger !== "day") {
				day.activeVerifications[original.id] = {
					...day.activeVerifications[original.id],
					...narrow,
				};
				write(dayFile, day);
			}
			if (larger === "slot") write(slotFile, [mirror, firstRow]);
			else if (larger === "same directory")
				write(slotFile, [narrowMirror, mirror, firstRow]);
			else if (larger === "surviving row")
				write(slotFile, [narrowMirror, firstRow, secondRow]);
			else write(slotFile, [narrowMirror, firstRow]);
			const pending = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", items),
			);
			assert.deepEqual(pending.dispatch, []);
			for (const state of ["completed", "not-started"]) {
				const receipt =
					state === "completed"
						? report(narrow)
						: { state, reference: "synthetic:partial-readback" };
				reject(
					"record",
					original.id,
					{ ...receipt, reconcile: true, reservation: narrow },
					/scope|cover/i,
				);
			}
			const later = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", items),
			);
			assert.deepEqual(later.dispatch, []);
			assert.deepEqual(
				later.results.map(({ result }) => result),
				["in-flight", "in-flight"],
			);
			invoke("record", original.id, {
				...report(original),
				reconcile: true,
				reservation: original,
			});
			const reconciled = invoke(
				"select",
				"2026-01-02-13",
				snapshot("2026-01-02T05:05:00Z", items),
			);
			assert.deepEqual(reconciled.dispatch, []);
			assert.deepEqual(
				reconciled.results.map(({ result }) => result),
				["pass", "pass"],
			);
		});
	}
});

test("a rebuilt index retains the latest original revision regardless of backfill sequence", async (t) => {
	for (const order of ["chronological", "reverse", "fresh inventory"]) {
		await t.test(order, (t) => {
			const { invoke, read, remove } = fixture(t);
			const item = ac(86, 1, "p1");
			const input = (observedAt, revision) =>
				snapshot(observedAt, [item], {
					environments: { p1: { ...version, revision } },
				});
			const [older] = invoke(
				"select",
				"2026-01-02-10",
				input("2026-01-02T02:05:00Z", "17"),
			).dispatch;
			invoke("record", older.id, report(older));
			const [newer] = invoke(
				"select",
				"2026-01-02-11",
				input("2026-01-02T03:05:00Z", "18"),
			).dispatch;
			invoke("record", newer.id, report(newer));
			const file = "daily/orca/2026-01-02.json";
			remove(file);
			if (order === "fresh inventory") {
				const [fresh] = invoke(
					"select",
					"2026-01-02-12",
					input("2026-01-02T04:05:00Z", "19"),
				).dispatch;
				invoke("record", fresh.id, report(fresh));
			}
			const recovery =
				order === "chronological" ? [older, newer] : [newer, older];
			for (const request of recovery) {
				invoke("record", request.id, {
					...report(request),
					reconcile: true,
					reservation: request,
				});
			}
			const later = invoke(
				"select",
				"2026-01-02-13",
				input(
					"2026-01-02T05:05:00Z",
					order === "fresh inventory" ? "19" : "18",
				),
			);
			assert.deepEqual(later.dispatch, []);
			assert.equal(
				later.results[0].reusedFrom.slot,
				order === "fresh inventory" ? "2026-01-02-12" : "2026-01-02-11",
			);
			assert.equal(
				read(file).acceptanceSelection.items["86/1/p1"].origin.slot,
				later.results[0].reusedFrom.slot,
			);
		});
	}
});

test("a wider carried day copy also remains protected until the complete readback", (t) => {
	const { invoke, read, write, reject } = fixture(t);
	const items = [ac(87, 1, "p1"), ac(87, 2, "p1")];
	const [original] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	).dispatch;
	invoke("record", original.id, {
		state: "accepted",
		reference: "synthetic:accepted",
	});
	const first = "daily/orca/2026-01-02.json";
	const next = "daily/orca/2026-01-03.json";
	const day = read(first);
	const wide = day.activeVerifications[original.id];
	const narrow = { ...wide, acs: [1], signatures: { 1: wide.signatures[1] } };
	write(first, { ...day, activeVerifications: { [original.id]: narrow } });
	write(next, {
		date: "2026-01-03",
		activeVerifications: { [original.id]: wide },
	});
	const slot = "daily/orca/2026-01-02-10-synthetic/all-results.json";
	write(
		slot,
		read(slot)
			.filter((row) => row.ac !== 2)
			.map((row) => (row.request ? { ...row, request: narrow } : row)),
	);
	const input = snapshot("2026-01-03T02:05:00Z", items);
	assert.deepEqual(invoke("select", "2026-01-03-10", input).dispatch, []);
	reject(
		"record",
		original.id,
		{ ...report(narrow), reconcile: true, reservation: narrow },
		/scope/,
	);
	invoke("record", original.id, {
		...report(original),
		reconcile: true,
		reservation: original,
	});
	const resumed = invoke("select", "2026-01-03-10", input);
	assert.deepEqual(resumed.holds, []);
	assert.deepEqual(resumed.dispatch[0].acs, [1, 2]);
	assert.deepEqual(read(next).activeVerifications[original.id].acs, [1, 2]);
});

test("recovery advances the original observation floor and rejects older snapshots in either order", async (t) => {
	for (const order of ["chronological", "reverse"]) {
		await t.test(order, (t) => {
			const { invoke, remove, read } = fixture(t);
			const item = ac(88, 1, "p1");
			const input = (when, revision) =>
				snapshot(when, [item], {
					environments: { p1: { ...version, revision } },
				});
			const earliest = input("2026-01-02T02:05:00Z", "17");
			const [older] = invoke("select", "2026-01-02-10", earliest).dispatch;
			invoke("record", older.id, report(older));
			const [newer] = invoke(
				"select",
				"2026-01-02-11",
				input("2026-01-02T03:05:00Z", "18"),
			).dispatch;
			invoke("record", newer.id, report(newer));
			const file = "daily/orca/2026-01-02.json";
			remove(file);
			for (const request of order === "chronological"
				? [older, newer]
				: [newer, older]) {
				invoke("record", request.id, {
					...report(request),
					reconcile: true,
					reservation: request,
				});
			}
			const stale = invoke("select", "2026-01-02-10", earliest);
			assert.equal(stale.status, "incomplete");
			assert.deepEqual(stale.dispatch, []);
			assert.equal(read(file).acceptanceSelection.observedAt, newer.observedAt);
			const latest = invoke(
				"select",
				"2026-01-02-12",
				input("2026-01-02T04:05:00Z", "18"),
			);
			assert.deepEqual(latest.dispatch, []);
			assert.equal(latest.results[0].reusedFrom.slot, "2026-01-02-11");
		});
	}
});

test("recovery covers every observed carryover even when one substitutes for the missing original day", async (t) => {
	for (const change of [
		"stable",
		"selected copy changes",
		"other copy changes",
	]) {
		await t.test(change, (t) => {
			const { invoke, remove, read, write, reject } = fixture(t);
			const items = [ac(89, 1, "p1"), ac(89, 2, "p1")];
			const [original] = invoke(
				"select",
				"2026-01-02-10",
				snapshot("2026-01-02T02:05:00Z", items),
			).dispatch;
			invoke("record", original.id, {
				state: "accepted",
				reference: "synthetic:original",
			});
			const dayFile = "daily/orca/2026-01-02.json";
			const originalDay = read(dayFile).activeVerifications[original.id];
			const nextFile = "daily/orca/2026-01-03.json";
			const anotherFile = "daily/orca/2026-01-04.json";
			write(nextFile, {
				date: "2026-01-03",
				activeVerifications: {
					[original.id]: { ...originalDay, reference: "synthetic:next-copy" },
				},
			});
			write(anotherFile, {
				date: "2026-01-04",
				activeVerifications: {
					[original.id]: {
						...originalDay,
						reference: "synthetic:another-copy",
					},
				},
			});
			remove(dayFile);
			const slotFile = "daily/orca/2026-01-02-10-synthetic/all-results.json";
			write(
				slotFile,
				read(slotFile).filter(
					(row) => row.selection?.requestId === original.id,
				),
			);
			const next = snapshot("2026-01-04T02:05:00Z", items);
			assert.deepEqual(invoke("select", "2026-01-04-10", next).dispatch, []);
			const partial = {
				...original,
				acs: [1],
				signatures: { 1: original.signatures[1] },
			};
			reject(
				"record",
				original.id,
				{ ...report(partial), reconcile: true, reservation: partial },
				/scope|reservation|mismatched/i,
			);
			assert.deepEqual(invoke("select", "2026-01-04-10", next).dispatch, []);
			invoke("record", original.id, {
				...report(original),
				reconcile: true,
				reservation: original,
			});
			if (change !== "stable") {
				const file =
					change === "selected copy changes" ? nextFile : anotherFile;
				const changed = read(file);
				changed.activeVerifications[original.id].reference += "-changed";
				write(file, changed);
			}
			const resumption = invoke("select", "2026-01-04-10", next);
			assert.equal(
				resumption.holds.some((hold) => hold.key === original.id),
				change !== "stable",
			);
			assert.deepEqual(
				resumption.dispatch.flatMap((record) => record.acs),
				change === "stable" ? [1, 2] : [],
			);
		});
	}
});

test("a recovered no-start receipt keeps the verified observation newer than an old snapshot", (t) => {
	const { invoke, remove } = fixture(t);
	const item = ac(90, 1, "p1");
	const observed = snapshot("2026-01-02T03:05:00Z", [item]);
	const [request] = invoke("select", "2026-01-02-11", observed).dispatch;
	remove("daily/orca/2026-01-02.json");
	invoke("record", request.id, {
		state: "not-started",
		reconcile: true,
		reference: "synthetic:no-start",
	});
	const stale = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	);
	assert.equal(stale.status, "incomplete");
	assert.deepEqual(stale.dispatch, []);
	assert.equal(invoke("select", "2026-01-02-11", observed).dispatch.length, 1);
});

test("a late verifier receipt does not reintroduce an AC removed by a complete inventory", (t) => {
	const { invoke, read } = fixture(t);
	const item = ac(91, 1, "p1");
	const [request] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, {
		state: "accepted",
		reference: "synthetic:accepted",
	});
	invoke("select", "2026-01-02-11", snapshot("2026-01-02T03:05:00Z", []));
	invoke("record", request.id, report(request));
	const day = read("daily/orca/2026-01-02.json");
	assert.deepEqual(day.acceptanceSelection.items, {});
	assert.ok(!day.acceptanceSelection.recoveredOnly);
	assert.equal(
		day.acceptanceSelection.observedAt,
		Date.parse("2026-01-02T03:05:00Z"),
	);
	invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:05:00Z", [item], { complete: false }),
	);
	const readded = invoke(
		"select",
		"2026-01-02-13",
		snapshot("2026-01-02T05:05:00Z", [item]),
	);
	assert.equal(readded.dispatch.length, 1);
	assert.equal(readded.results[0].reusedFrom, null);
});

test("recording a result after a full daily inventory does not revive omitted prior-day work on a partial read", (t) => {
	const { invoke } = fixture(t);
	const yesterday = ac(92, 1, "p1");
	const today = ac(93, 1, "p1");
	invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [yesterday], { complete: false }),
	);
	const [request] = invoke(
		"select",
		"2026-01-03-10",
		snapshot("2026-01-03T02:05:00Z", [today]),
	).dispatch;
	invoke("record", request.id, report(request));
	const partial = invoke(
		"select",
		"2026-01-03-11",
		snapshot("2026-01-03T03:05:00Z", [], { complete: false }),
	);
	assert.deepEqual(
		partial.results.map(({ issue }) => issue),
		[93],
	);
});

test("reconciliation replaces a damaged items map and preserves known partial inventory", async (t) => {
	for (const [name, damagedItems] of [
		["array", [null]],
		["null", null],
		["string", "legacy"],
	]) {
		await t.test(name, (t) => {
			const { invoke, read, write } = fixture(t);
			const item = ac(94, 1, "p1");
			const partial = ac(95, 1, "p1");
			const [request] = invoke(
				"select",
				"2026-01-02-10",
				snapshot("2026-01-02T02:05:00Z", [item]),
			).dispatch;
			invoke("record", request.id, {
				state: "accepted",
				reference: "synthetic:accepted",
			});
			const file = "daily/orca/2026-01-02.json";
			const day = read(file);
			const observedAt = Date.parse("2026-01-02T03:05:00Z");
			const incompleteItems = { "95/1/p1": partial };
			day.acceptanceSelection = {
				...day.acceptanceSelection,
				items: damagedItems,
				observedAt,
				incompleteItems,
				unrelated: "keep",
			};
			write(file, day);
			invoke("record", request.id, {
				...report(request),
				reconcile: true,
				reservation: request,
			});
			const index = read(file).acceptanceSelection;
			assert.equal(index.version, 1);
			assert.equal(index.recoveredOnly, true);
			assert.equal(index.observedAt, observedAt);
			assert.equal(index.unrelated, "keep");
			assert.deepEqual(index.incompleteItems, incompleteItems);
			assert.deepEqual(Object.keys(index.items), ["94/1/p1"]);
			const next = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", [item]),
			);
			assert.deepEqual(next.dispatch, []);
			assert.equal(next.results[0].result, "pass");
			assert.equal(next.results[0].reusedFrom.slot, "2026-01-02-10");
		});
	}
});

test("rebuilding an unsupported index uses only the verified reservation and observation", (t) => {
	const { invoke, read, write } = fixture(t);
	const items = [ac(96, 1, "p1"), ac(97, 1, "p1")];
	const first = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	);
	const previous = first.dispatch.find(({ issue }) => issue === 96);
	const request = first.dispatch.find(({ issue }) => issue === 97);
	invoke("record", previous.id, report(previous));
	invoke("record", request.id, {
		state: "accepted",
		reference: "synthetic:accepted",
	});
	const file = "daily/orca/2026-01-02.json";
	const day = read(file);
	day.acceptanceSelection.version = 0;
	day.acceptanceSelection.observedAt = "legacy timestamp";
	write(file, day);
	invoke("record", request.id, {
		...report(request),
		reconcile: true,
		reservation: request,
	});
	const index = read(file).acceptanceSelection;
	assert.equal(index.version, 1);
	assert.equal(index.observedAt, request.observedAt);
	assert.deepEqual(Object.keys(index.items), ["97/1/p1"]);
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", items),
	);
	assert.deepEqual(
		next.dispatch.map(({ issue }) => issue),
		[96],
	);
	assert.equal(next.results.find(({ issue }) => issue === 97).result, "pass");
});

test("unreadable slot results preserve the original scope after the day file is lost", async (t) => {
	for (const [name, contents] of [
		["missing", undefined],
		["invalid JSON", "{ unreadable"],
		["wrong shape", {}],
		["missing rows", []],
		["partial rows", []],
	]) {
		await t.test(name, (t) => {
			const { invoke, read, write, remove, reject } = fixture(t);
			const items = [ac(98, 1, "p1"), ac(98, 2, "p1")];
			const [request] = invoke(
				"select",
				"2026-01-02-10",
				snapshot("2026-01-02T02:05:00Z", items),
			).dispatch;
			invoke("record", request.id, {
				state: "unknown",
				reference: "synthetic:unknown",
			});
			const slotFile = `${request.evidenceDir}/all-results.json`;
			const original = read(slotFile);
			remove("daily/orca/2026-01-02.json");
			if (contents === undefined) remove(slotFile);
			else if (name === "partial rows")
				write(
					slotFile,
					original.filter(({ ac }) => ac === 1),
				);
			else write(slotFile, contents);
			const guarded = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", [
					...items,
					ac(98, 3, "p1"),
					ac(99, 1, "p1"),
				]),
			);
			assert.deepEqual(
				guarded.dispatch.map(({ issue, acs }) => [issue, acs]),
				[
					[98, [3]],
					[99, [1]],
				],
			);
			assert.deepEqual(
				guarded.holds.find(({ key }) => key === request.id)?.acs,
				[1, 2],
			);
			if (name === "invalid JSON" || name === "wrong shape")
				write(slotFile, original);
			const narrowed = {
				...request,
				acs: [1],
				signatures: { 1: request.signatures[1] },
			};
			reject(
				"record",
				request.id,
				{ ...report(narrowed), reconcile: true, reservation: narrowed },
				/scope|reservation|mismatch/i,
			);
			invoke("record", request.id, {
				...report(request),
				reconcile: true,
				reservation: request,
			});
			const next = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", items),
			);
			assert.deepEqual(next.dispatch, []);
			assert.ok(next.results.every(({ result }) => result === "pass"));
		});
	}
});

test("only generated legacy summary counts cause incomplete slot recovery", (t) => {
	const { invoke, write } = fixture(t);
	const slot = "2026-01-02-10";
	const directory = `daily/orca/${slot}-synthetic`;
	const boundary = `<!-- daily-ac-results:${slot} -->`;
	const [unrelated] = invoke(
		"select",
		slot,
		snapshot("2026-01-02T02:05:00Z", [ac(102, 1, "p1")]),
	).dispatch;
	invoke("record", unrelated.id, report(unrelated));
	const next = snapshot("2026-01-02T03:05:00Z", [ac(100, 1, "p1")]);
	write(
		`${directory}/summary.md`,
		`- in-flight — 1\n${boundary}\n- in-flight — 1\n${boundary}\n`,
	);
	write(`${directory}/all-results.json`, [
		{ ...ac(100, 1, "p1"), slot, result: "in-flight" },
	]);
	const guarded = invoke("select", "2026-01-02-11", next);
	assert.equal(guarded.status, "incomplete");
	assert.deepEqual(guarded.dispatch, []);
	assert.equal(guarded.holds[0].evidenceDir, directory);
	write(
		`${directory}/summary.md`,
		`An inline ${boundary} in the notes\n- in-flight — 1\n${boundary}\n- pass — 1\n${boundary}\n- in-flight — 1\n`,
	);
	assert.equal(invoke("select", "2026-01-02-11", next).dispatch.length, 1);
});

test("a stale slot summary does not block a proved terminal request or a later display-only wake", (t) => {
	const { invoke, write, remove, readText } = fixture(t);
	const item = ac(101, 1, "p1");
	const [request] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	const originalSummary = readText(`${request.evidenceDir}/summary.md`);
	assert.equal(
		invoke("select", "2026-01-02-11", snapshot("2026-01-02T03:05:00Z", [item]))
			.results[0].result,
		"in-flight",
	);
	invoke("record", request.id, report(request));
	const later = "daily/orca/2026-01-02-11-synthetic";
	const displaySummary = readText(`${later}/summary.md`);
	write(
		`${later}/summary.md`,
		displaySummary
			.split("\n")
			.filter((line) => !line.startsWith("<!-- daily-ac-reservations: "))
			.join("\n"),
	);
	assert.equal(
		invoke("select", "2026-01-02-12", snapshot("2026-01-02T04:05:00Z", [item]))
			.results[0].result,
		"pass",
	);
	write(`${later}/summary.md`, displaySummary);
	remove(`${later}/all-results.json`);
	assert.equal(
		invoke("select", "2026-01-02-13", snapshot("2026-01-02T05:05:00Z", [item]))
			.results[0].result,
		"pass",
	);
	write(
		`${request.evidenceDir}/summary.md`,
		originalSummary.trim().split("\n").slice(0, -1).join("\n"),
	);
	write(`${request.evidenceDir}/all-results.json`, "{ unreadable");
	const newProof = invoke(
		"select",
		"2026-01-02-14",
		snapshot("2026-01-02T06:05:00Z", [item]),
	);
	assert.deepEqual(newProof.holds, []);
	assert.equal(newProof.dispatch.length, 1);
});

test("recovering one damaged slot reservation preserves other requests in that slot", async (t) => {
	for (const damage of ["missing", "empty", "only first request"]) {
		await t.test(damage, (t) => {
			const { invoke, read, write, remove } = fixture(t);
			const items = [ac(103, 1, "p1"), ac(104, 1, "p1")];
			const first = invoke(
				"select",
				"2026-01-02-10",
				snapshot("2026-01-02T02:05:00Z", items),
			);
			const [a, b] = first.dispatch;
			for (const request of [a, b]) {
				invoke("record", request.id, {
					state: "unknown",
					reference: "synthetic:unknown",
				});
			}
			const results = `${a.evidenceDir}/all-results.json`;
			const original = read(results);
			remove("daily/orca/2026-01-02.json");
			if (damage === "missing") remove(results);
			else if (damage === "empty") write(results, []);
			else
				write(
					results,
					original.filter(
						(row) => (row.request?.issue ?? row.issue) === a.issue,
					),
				);
			const guarded = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", items),
			);
			assert.deepEqual(guarded.dispatch, []);
			assert.deepEqual(
				new Set(guarded.holds.map(({ key }) => key)),
				new Set([a.id, b.id]),
			);
			invoke("record", a.id, { ...report(a), reconcile: true, reservation: a });
			const partial = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", items),
			);
			assert.deepEqual(partial.dispatch, []);
			assert.deepEqual(
				partial.holds.map(({ key }) => key),
				[b.id],
			);
			assert.equal(
				partial.results.find(({ issue }) => issue === a.issue).result,
				"pass",
			);
			invoke("record", b.id, { ...report(b), reconcile: true, reservation: b });
			const finished = invoke(
				"select",
				"2026-01-02-13",
				snapshot("2026-01-02T05:05:00Z", items),
			);
			assert.deepEqual(finished.dispatch, []);
			assert.deepEqual(finished.holds, []);
			assert.deepEqual(
				finished.results.map(({ result, reusedFrom }) => [
					result,
					reusedFrom?.slot,
				]),
				[
					["pass", "2026-01-02-10"],
					["pass", "2026-01-02-10"],
				],
			);
		});
	}
});

test("recording a known request cannot erase an unresolved legacy count in its slot", (t) => {
	const { invoke, reject, write, read, readText } = fixture(t);
	const items = [ac(105, 1, "p1"), ac(106, 1, "p1")];
	const [a, b] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", items),
	).dispatch;
	const dayFile = "daily/orca/2026-01-02.json";
	const day = read(dayFile);
	delete day.activeVerifications[b.id];
	write(dayFile, day);
	const file = `${a.evidenceDir}/summary.md`;
	const legacy = readText(file)
		.split("\n")
		.filter((line) => !line.startsWith("<!-- daily-ac-reservations: "))
		.join("\n");
	write(file, legacy);
	write(`${a.evidenceDir}/all-results.json`, []);
	reject(
		"record",
		a.id,
		{ ...report(a), reconcile: true, reservation: a },
		/slot|scope|reconcile/i,
	);
	assert.equal(readText(file), legacy);
	assert.equal(read(dayFile).activeVerifications[a.id].state, "reserved");
	const later = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", items),
	);
	assert.equal(later.status, "incomplete");
	assert.deepEqual(later.dispatch, []);
});

test("complete same-slot copies retain their original summary reference during reconciliation", (t) => {
	const { invoke, read, write, readText } = fixture(t);
	const item = ac(107, 1, "production");
	const [request] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", request.id, {
		state: "unknown",
		reference: "synthetic:unknown",
	});
	const mirror = "daily/orca/2026-01-02-10-copy";
	const mirrorFile = `${mirror}/all-results.json`;
	write(mirrorFile, read(`${request.evidenceDir}/all-results.json`));
	write(`${mirror}/summary.md`, readText(`${request.evidenceDir}/summary.md`));
	const proof = { ...report(request), reconcile: true, reservation: request };
	invoke("record", request.id, proof);
	const work = ac(108, 1, "production");
	const next = snapshot("2026-01-02T03:05:00Z", [item, work]);
	const verified = invoke("select", "2026-01-02-11", next);
	assert.equal(
		verified.results.find(({ issue }) => issue === item.issue).result,
		"pass",
	);
	const [other] = verified.dispatch;
	assert.equal(other.issue, work.issue);
	invoke("record", other.id, report(other));
	const rows = read(mirrorFile);
	rows.find(({ request }) => request).request.reference = "synthetic:changed";
	write(mirrorFile, rows);
	const later = invoke(
		"select",
		"2026-01-02-12",
		snapshot("2026-01-02T04:05:00Z", [item, ac(109, 1, "production")]),
	);
	assert.ok(later.holds.some(({ key }) => key === request.id));
	assert.deepEqual(later.dispatch, []);
});

function dispatchWithChangedRequirement(t) {
	const { invoke, read, readText, write, remove } = fixture(t);
	const item = ac(110, 1, "p1");
	const [original] = invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:05:00Z", [item]),
	).dispatch;
	invoke("record", original.id, {
		state: "accepted",
		reference: "synthetic:accepted",
	});
	const changed = {
		...item,
		requirement: "Open and name the assigned workspace",
	};
	invoke(
		"select",
		"2026-01-02-10",
		snapshot("2026-01-02T02:06:00Z", [changed]),
	);
	const results = `${original.evidenceDir}/all-results.json`;
	const rows = read(results);
	const row = rows.find(({ ac }) => ac === item.ac);
	assert.equal(row.result, "in-flight");
	assert.equal(row.selection?.requestId, original.id);
	assert.equal(row.verificationDispatched, true);
	// Preserve the previously generated row shape for recovery regressions.
	row.selection = null;
	write(results, rows);
	return {
		invoke,
		read,
		readText,
		write,
		remove,
		original,
		changed,
		row,
		results,
	};
}

test("same-slot deployment changes keep the original request bound until its terminal receipt", async (t) => {
	for (const environment of ["p1", "production"]) {
		for (const outcome of ["not-started", "completed"]) {
			await t.test(`${environment} ${outcome}`, (t) => {
				const { invoke, read, remove } = fixture(t);
				const item = ac(120, 1, environment);
				const slot = "2026-01-02-10";
				const changedDeployment = {
					...version,
					version: "1.2.4",
					revision: "18",
					sourceSha: "b".repeat(40),
				};
				const changed = (at) =>
					snapshot(at, [item], {
						environments: { [environment]: changedDeployment },
					});
				const [original] = invoke(
					"select",
					slot,
					snapshot("2026-01-02T02:05:00Z", [item]),
				).dispatch;
				invoke("record", original.id, {
					state: "accepted",
					reference: "synthetic:accepted",
				});
				const whileAccepted = invoke(
					"select",
					slot,
					changed("2026-01-02T02:06:00Z"),
				);
				assert.deepEqual(whileAccepted.dispatch, []);
				assert.equal(
					whileAccepted.results[0].selection?.requestId,
					original.id,
				);
				assert.equal(whileAccepted.results[0].version, original.version);
				invoke("record", original.id, {
					state: "unknown",
					reference: "synthetic:verifier pending readback",
				});
				assert.deepEqual(
					invoke("select", slot, changed("2026-01-02T02:07:00Z")).dispatch,
					[],
				);
				const receipt = {
					...(outcome === "completed"
						? report(original)
						: {
								state: "not-started",
								reference: "synthetic:original verifier confirmed no run",
							}),
					reconcile: true,
					reservation: original,
				};
				invoke("record", original.id, receipt);
				const file = `${original.evidenceDir}/all-results.json`;
				const stored = read(file);
				assert.equal(
					stored.find((row) => row.request?.id === original.id).request.state,
					outcome,
				);
				assert.equal(
					stored.find((row) => row.ac === item.ac && !row.recordType).result,
					outcome === "not-started" ? "pending" : "in-flight",
				);
				if (environment === "production") remove("daily/orca/2026-01-02.json");
				const sameSlot = environment === "p1" && outcome === "not-started";
				const nextSlot = sameSlot
					? slot
					: environment === "production"
						? "2026-01-03-10"
						: "2026-01-02-11";
				const nextSnapshot = changed(
					sameSlot
						? "2026-01-02T02:08:00Z"
						: environment === "production"
							? "2026-01-03T02:05:00Z"
							: "2026-01-02T03:05:00Z",
				);
				const next = invoke("select", nextSlot, nextSnapshot);
				assert.equal(next.dispatch.length, 1);
				assert.notEqual(next.dispatch[0].id, original.id);
				assert.equal(next.dispatch[0].revision, changedDeployment.revision);
				assert.equal(next.results[0].reusedFrom, null);
				invoke("record", original.id, receipt);
				const repeated = invoke("select", nextSlot, nextSnapshot);
				assert.deepEqual(repeated.dispatch, []);
				assert.deepEqual(
					repeated.holds.map(({ key }) => key),
					[next.dispatch[0].id],
				);
			});
		}
	}
});

test("a dispatched slot row missing its request ID holds only its original AC", async (t) => {
	for (const [name, content] of [
		["no summary", ""],
		["unrelated summary", "- notes from another request\n"],
		[
			"bare start and count",
			"<!-- daily-ac-results:2026-01-02-10 -->\n- in-flight — 1\n",
		],
		[
			"bare count and end",
			"- in-flight — 1\n<!-- daily-ac-results:2026-01-02-10 -->\n",
		],
		[
			"generated legacy count",
			"<!-- daily-ac-results:2026-01-02-10 -->\nDaily 现场 AC 见 [all-results.json](all-results.json)。\n- in-flight — 1\n",
		],
	]) {
		await t.test(name, (t) => {
			const { invoke, read, write, remove, original, changed, row, results } =
				dispatchWithChangedRequirement(t);
			const originalRows = read(results);
			const summary = `${original.evidenceDir}/summary.md`;
			write(summary, content);
			write(results, [row]);
			remove("daily/orca/2026-01-02.json");
			const side = ac(110, 2, "p1");
			const guarded = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", [changed, side]),
			);
			assert.deepEqual(
				guarded.dispatch.flatMap(({ acs }) => acs),
				[2],
			);
			assert.equal(guarded.holds.length, 1);
			assert.equal(guarded.holds[0].evidenceDir, original.evidenceDir);
			assert.deepEqual(guarded.holds[0].acs, [1]);
			write(summary, "");
			write(results, originalRows);
			invoke("record", original.id, {
				...report(original),
				reconcile: true,
				reservation: original,
			});
			const next = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", [changed]),
			);
			assert.equal(next.dispatch.length, 1);
			assert.ok(
				!next.holds.some(
					(hold) => hold.issue === changed.issue && hold.acs?.includes(1),
				),
			);
		});
	}
});

test("accepted and completed original requests explain a dispatched row without an ID", async (t) => {
	for (const keepDay of [true, false]) {
		await t.test(keepDay ? "day and slot" : "slot alone", (t) => {
			const { invoke, read, remove, original, changed, results } =
				dispatchWithChangedRequirement(t);
			const side = ac(110, 2, "p1");
			const guarded = invoke(
				"select",
				"2026-01-02-11",
				snapshot("2026-01-02T03:05:00Z", [changed, side]),
			);
			assert.deepEqual(
				guarded.dispatch.flatMap(({ acs }) => acs),
				[2],
			);
			assert.deepEqual(
				guarded.holds.map(({ key }) => key),
				[original.id],
			);
			invoke("record", original.id, {
				...report(original),
				reconcile: true,
				reservation: original,
			});
			assert.ok(
				read(results).some(
					(row) => row.recordType === "daily-verifier-recovered-result",
				),
			);
			if (!keepDay) remove("daily/orca/2026-01-02.json");
			const next = invoke(
				"select",
				"2026-01-02-12",
				snapshot("2026-01-02T04:05:00Z", [changed]),
			);
			assert.equal(next.dispatch.length, 1);
			assert.ok(
				!next.holds.some(
					(hold) => hold.issue === changed.issue && hold.acs?.includes(1),
				),
			);
		});
	}
});

test("a recovered result with a different scope cannot release a dispatched row missing its ID", (t) => {
	const { invoke, read, write, remove, original, changed, results } =
		dispatchWithChangedRequirement(t);
	invoke("record", original.id, {
		...report(original),
		reconcile: true,
		reservation: original,
	});
	const rows = read(results);
	for (const row of rows) {
		if (row.request?.id === original.id) row.request.issue += 1;
		if (row.recordType === "daily-verifier-recovered-result") row.issue += 1;
	}
	write(results, rows);
	remove("daily/orca/2026-01-02.json");
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [changed]),
	);
	assert.deepEqual(next.dispatch, []);
	assert.deepEqual(next.holds[0].acs, [1]);
});

test("a display-only row without a request ID does not create a dispatch hold", (t) => {
	const { invoke, write, remove, original, changed, row, results } =
		dispatchWithChangedRequirement(t);
	remove("daily/orca/2026-01-02.json");
	write(`${original.evidenceDir}/summary.md`, "");
	write(results, [{ ...row, verificationDispatched: false }]);
	const next = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [changed]),
	);
	assert.deepEqual(next.holds, []);
	assert.equal(next.dispatch.length, 1);
});

test("damaged generated summary boundaries preserve readable reservation scope or leave it unknown", async (t) => {
	for (const [caseName, corrupt, scoped] of [
		["missing end", (lines) => lines.slice(0, -1), true],
		["missing start", (lines) => lines.slice(1), true],
		["missing both boundaries", (lines) => lines.slice(1, -1), true],
		[
			"missing boundaries amid notes",
			(lines) => ["Previous notes", ...lines.slice(1, -1), "Later notes"],
			true,
		],
		[
			"padded boundaries",
			(lines) =>
				lines.map((line) =>
					line.startsWith("<!-- daily-ac-results:") ? ` ${line}  ` : line,
				),
			true,
		],
		["repeated boundary", (lines) => [lines[0], ...lines, lines.at(-1)], true],
		[
			"repeated generation",
			(lines) => [...lines, ...lines, "- in-flight — 1"],
			true,
		],
		[
			"repeated start without end",
			(lines) => [lines[0], ...lines.slice(0, -1)],
			true,
		],
		[
			"truncated declaration",
			(lines) => [lines[0], lines[1].slice(0, -10)],
			false,
		],
		[
			"legacy count without end",
			(lines) => lines.filter((_, i) => i !== 1 && i !== lines.length - 1),
			false,
		],
		["legacy count without start", (lines) => lines.slice(2), false],
		[
			"legacy count with padded boundaries",
			(lines) =>
				lines
					.filter((_, i) => i !== 1)
					.map((line) =>
						line.startsWith("<!-- daily-ac-results:") ? `${line}  ` : line,
					),
			false,
		],
	]) {
		await t.test(caseName, (t) => {
			const { invoke, readText, write, remove } = fixture(t);
			const item = ac(111, 1, "p1");
			const [original] = invoke(
				"select",
				"2026-01-02-10",
				snapshot("2026-01-02T02:05:00Z", [item]),
			).dispatch;
			invoke("record", original.id, {
				state: "accepted",
				reference: "synthetic:accepted",
			});
			const summary = `${original.evidenceDir}/summary.md`;
			const originalSummary = readText(summary);
			write(summary, corrupt(originalSummary.trim().split("\n")).join("\n"));
			remove(`${original.evidenceDir}/all-results.json`);
			remove("daily/orca/2026-01-02.json");
			const next = snapshot("2026-01-02T03:05:00Z", [item, ac(112, 1, "p1")]);
			const guarded = invoke("select", "2026-01-02-11", next);
			assert.deepEqual(
				guarded.dispatch.map(({ issue }) => issue),
				scoped ? [112] : [],
			);
			assert.equal(guarded.status, scoped ? "selected" : "incomplete");
			assert.equal(
				guarded.holds[0].key,
				scoped ? original.id : original.evidenceDir,
			);
			if (scoped) {
				write(summary, originalSummary);
				invoke("record", original.id, {
					...report(original),
					reconcile: true,
					reservation: original,
				});
				const completed = invoke(
					"select",
					"2026-01-02-12",
					snapshot("2026-01-02T04:05:00Z", [item]),
				);
				assert.deepEqual(completed.dispatch, []);
				assert.equal(completed.results[0].result, "pass");
			}
		});
	}
});

test("legacy counts without a generated heading and boundary do not create a slot hold", (t) => {
	const { invoke, write } = fixture(t);
	const scope = {
		id: "synthetic-detached",
		issue: 113,
		environment: "p1",
		acs: [1],
		identity: "a".repeat(64),
	};
	write(
		"daily/orca/2026-01-02-08-synthetic/summary.md",
		`<!-- daily-ac-reservations: ${JSON.stringify([scope])} -->\n`,
	);
	write(
		"daily/orca/2026-01-02-09-synthetic/summary.md",
		"Daily 现场 AC 见 [all-results.json](all-results.json)。\n- in-flight — 1\n",
	);
	write(
		"daily/orca/2026-01-02-10-synthetic/summary.md",
		"<!-- daily-ac-results:2026-01-02-10 -->\n- in-flight — 1\n",
	);
	const item = ac(113, 1, "p1");
	const selected = invoke(
		"select",
		"2026-01-02-11",
		snapshot("2026-01-02T03:05:00Z", [item]),
	);
	assert.deepEqual(selected.holds, []);
	assert.equal(selected.dispatch.length, 1);
});

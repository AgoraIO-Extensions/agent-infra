import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "./support/pilot-custodian.mjs";

const { setup, consumeVersion, bashReconcile } = await import(
	"./support/pilot-sync-fixture.mjs"
);

const read = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const attempts = (f) => f.state.trace.filter((x) => x === "attempt").length;
const waitFor = async (path) => {
	for (let n = 0; n < 1000; n++) {
		if (fs.existsSync(path)) return;
		await delay(40);
	}
	assert.fail("missing event");
};
const intentFile = (f) => join(f.records, "pilot-history-000000000006.json");
const revoke = (f) => {
	f.item.state = "revoked";
	f.item.permissions = [];
	f.mount("approval", f.approval);
};
const checkB = (r, f) => {
	assert.equal(r.candidates, 1);
	assert.equal(r.unrelated, 2);
	assert.deepEqual(r.rows, [
		{
			repositorySha256: f.binding.repositorySha256,
			installationId: f.binding.installationId,
			helmCommit: f.B,
		},
	]);
};
test("unnotified A B C, same root and copy contend, one submit and three independent witnesses", async (t) => {
	const f = setup(t);
	const copy = join(f.dir, "copy");
	fs.cpSync(f.records, copy, { recursive: true });
	f.pause = true;
	const first = f.startRun();
	await waitFor(intentFile(f));
	for (const root of [copy, f.records]) {
		const blocked = await f.run({ root, hint: f.C });
		assert.equal(blocked.status, "exclusive");
		assert.equal(attempts(f), 0);
	}
	f.pause = false;
	const r = await first.done;
	assert.equal(r.status, "confirmed");
	assert.equal(r.code, 0);
	assert.deepEqual(f.state.trace, [
		"precheck",
		"attempt",
		"created",
		"verify",
		"verify",
	]);
	assert.deepEqual(f.seen, ["submitted", "observed", "confirmed"]);
	checkB(r, f);
	f.mount("offset", 86400000);
	for (const hint of [f.A, f.B]) {
		const repeat = await f.run({ hint });
		assert.equal(repeat.status, "reused");
		assert.equal(repeat.candidates, 0);
	}
	assert.equal(attempts(f), 1);
});

test("later confirmed D cannot cover missed B, missing first audit cannot shift the start", async (t) => {
	const f = setup(t, { later: true });
	const older = await f.run();
	checkB(older, f);
	assert.equal(older.status, "source");
	revoke(f);
	const r = await f.run({ hint: f.D });
	checkB(r, f);
	assert.equal(r.status, "approval");
	fs.unlinkSync(f.path(`${f.approval.approvals[0].operation}.creation.json`));
	assert.equal((await f.run()).status, "no-start");
	assert.equal(attempts(f), 0);
});
test("reserved without any proven confirmation is not a start", async (t) => {
	const f = setup(t, { start: false });
	assert.equal((await f.run()).status, "no-start");
	assert.equal(attempts(f), 0);
});
test("two unrelated changes, unknown directory, unmerged branch, forged notice and rewritten history", async (t) => {
	const f = setup(t, { unrelated: true });
	const { git } = f;
	git("branch", "other", f.B);
	git("commit", "--allow-empty", "-qm", "another unrelated");
	const r = await f.run({ hint: f.B });
	assert.equal(r.unrelated, 2);
	assert.equal(r.candidates, 0);
	assert.equal(r.status, "source");
	git("read-tree", f.A);
	git(
		"update-index",
		"--add",
		"--cacheinfo",
		"100644",
		git("rev-parse", `${f.A}:agent-infra/Chart.yaml`),
		"agent-infra/other",
	);
	const tree = git("write-tree");
	const change = git("commit-tree", tree, "-p", f.A, "-m", "unknown");
	git("update-ref", "refs/heads/main", change);
	const unknown = await f.run({ hint: f.B });
	assert.equal(unknown.impactUnknown, 1);
	assert.equal(unknown.candidates, 0);
	git(
		"update-ref",
		"refs/heads/main",
		git("commit-tree", tree, "-m", "rewritten"),
	);
	assert.equal((await f.run()).status, "main-history");
	assert.equal(
		(await f.run({ extra: ["--version", f.binding.version] })).status,
		"arguments",
	);
	assert.equal(attempts(f), 0);
});

test("only merge, missing selection, only approval, mismatch, expired, withdrawn and conflicting X/Y all stop before intent", async (t) => {
	const f = setup(t);
	const { operation } = f.plan;
	const permit = `${operation}.pilot-create.json`;
	const original = read(f.path(permit));
	const approved = structuredClone(f.approval);
	const reset = () => f.mount("approval", approved);
	const missing = () =>
		f.mount("approval", {
			...approved,
			approvals: approved.approvals.slice(0, 1),
		});
	const app = (...args) => f.git("-C", f.app, ...args);
	app("rm", "-q", "deploy/ack/pilot-selection.json");
	app("commit", "-qm", "unselected");
	missing();
	const merge = await f.run({ pipe: false });
	assert.equal(merge.status, "selection");
	assert.equal(merge.handedOff, false);
	assert.equal(merge.code, 1);
	assert.equal(merge.unrelated, 2);
	assert.deepEqual(merge.rows, []);
	assert.equal(merge.candidates, 1);
	reset();
	assert.equal((await f.run()).status, "selection");
	fs.mkdirSync(join(f.app, "deploy/ack"), { recursive: true });
	f.publish(JSON.stringify({ ...f.selection, sha256: "b".repeat(64) }));
	assert.equal((await f.run()).status, "approval");
	app("checkout", "--detach", "-q", f.sourceSha);
	missing();
	assert.equal((await f.run()).status, "approval");
	f.mount("offset", 4 * 86400000);
	reset();
	assert.equal((await f.run()).status, "approval");
	f.mount("offset", 0);
	revoke(f);
	assert.equal((await f.run()).status, "approval");
	const wrongWriter = structuredClone(approved);
	wrongWriter.approvals.at(-1).content.installer = "other";
	f.mount("approval", wrongWriter);
	assert.equal((await f.run()).status, "approval");
	const onlyX = structuredClone(approved);
	const target = onlyX.approvals.at(-1);
	target.content.scope = { sourceSha: f.sourceSha };
	app("commit", "-q", "--allow-empty", "-m", "same version selected by Y");
	const y = app("rev-parse", "HEAD");
	app("checkout", "--detach", "-q", f.sourceSha);
	const grantY = { ...original, approvedAppSha: y, approvedMainSha: y };
	const digestY = createHash("sha256")
		.update(JSON.stringify(grantY))
		.digest("hex");
	for (const permission of target.permissions) {
		if (["pilot-intent", "pilot-submit"].includes(permission.action))
			permission.records.permit = digestY;
	}
	f.mount("approval", onlyX);
	f.mount(permit, grantY);
	assert.equal((await f.run()).status, "create-approval");
	reset();
	f.mount(permit, original);
	const branch = read(f.path("app"));
	f.mount("app", { ...branch, protectedBranch: false });
	assert.equal((await f.run()).status, "create-approval");
	f.mount("app", branch);
	fs.writeFileSync(
		join(f.store, `${f.binding.version}.sha256`),
		"b".repeat(64),
		{ mode: 0o600 },
	);
	assert.equal((await f.run()).code, 1);
	assert.equal(fs.existsSync(intentFile(f)), false);
	assert.equal(attempts(f), 0);
});

for (const fault of ["exit", "timeout", "directory", "revoke"]) {
	test(`witness boundary ${fault} cannot regain a first send`, async (t) => {
		const f = setup(t, { separateWindows: fault === "exit" });
		f.pause = true;
		const job = f.startRun();
		await waitFor(intentFile(f));
		if (fault === "exit") job.child.kill("SIGKILL");
		if (fault === "timeout") f.mount("offset", 4 * 86400000);
		if (fault === "directory") {
			fs.renameSync(f.store, `${f.store}-old`);
			fs.cpSync(`${f.store}-old`, f.store, { recursive: true });
		}
		if (fault === "revoke") {
			revoke(f);
			f.witness();
		}
		const r = await job.done;
		assert.ok(r.signal || r.code === 1);
		if (fault !== "revoke") f.witness();
		if (fault === "exit") f.advanceClock(86400000);
		else f.mount("offset", 0);
		const again = await f.run();
		assert.equal(again.submitCalls, 0);
		assert.equal(
			again.status,
			fault === "revoke" ? "approval" : "attempt-unknown",
		);
		assert.equal(attempts(f), 0);
	});
}

for (const scenario of [
	"after-attempt",
	"lost",
	"late-audit",
	"missing-fence",
	"installer-read",
]) {
	test(`original operation only after ${scenario}`, async (t) => {
		const f = setup(t, { scenario });
		const first = await f.run();
		const created = ["lost", "late-audit"].includes(scenario);
		assert.equal(attempts(f), Number(created));
		if (scenario === "late-audit") {
			assert.equal(first.status, "audit");
			f.mount(`${f.plan.operation}.creation.json`, f.state.creation);
			f.mount("offset", 86400000);
			const original = structuredClone(f.state.objects);
			Object.values(f.state.objects)[0].metadata.uid = "replacement";
			f.flush();
			assert.equal((await f.run()).status, "observe");
			f.state.objects = original;
			f.flush();
			assert.equal((await f.run()).status, "confirmed");
		} else if (scenario === "lost") {
			assert.equal(first.status, "confirmed");
			assert.equal(
				fs.existsSync(join(f.store, `${f.binding.version}.created`)),
				false,
			);
		} else {
			assert.equal(first.code, 1);
			assert.equal(
				first.status,
				scenario === "after-attempt" ? "submit-unverified" : "submit-rejected",
			);
		}
		const again = await f.run();
		assert.equal(
			again.status,
			created
				? "reused"
				: scenario === "after-attempt"
					? "audit"
					: "attempt-unknown",
		);
		assert.equal(attempts(f), Number(created));
	});
}

test("two selected applications, fresh jobs and one-use grants, private Git denied at deployment", async (t) => {
	const f = setup(t);
	f.privateCalls = 0;
	assert.equal((await f.run()).status, "confirmed");
	assert.equal(await consumeVersion(f), f.sourceSha);
	await assert.rejects(consumeVersion(f));
	const previous = f.state.authority.useOperation;
	f.git("-C", f.app, "commit", "--allow-empty", "-qm", "second application");
	f.sourceSha = f.git("-C", f.app, "rev-parse", "HEAD");
	f.git("-C", f.app, "update-ref", "refs/remotes/origin/main", f.sourceSha);
	f.mount("app", {
		main: f.sourceSha,
		selection: f.selection,
		protectedBranch: true,
	});
	f.flush();
	assert.equal((await f.run()).status, "reused");
	f.state.previous = [
		{
			operation: previous,
			run: "111",
			attempt: "2",
			leaseUid: "grant-1",
			removedLeaseUid: "grant-1",
			podUid: "pod-1",
			removedPodUid: "pod-1",
			authorization: "expired",
			expires: Date.now() - 1,
		},
	];
	delete f.state.claimed;
	f.state.nextUnit = true;
	f.state.nextExecution = {
		workflowSha: f.sourceSha,
		run: "112",
		attempt: "1",
		job: "81",
		tag: "v1.2.4",
		releaseSha256: "c".repeat(64),
	};
	f.state.authority.useOperation = "33333333-1111-4111-8111-111111111111";
	assert.equal(await consumeVersion(f), f.sourceSha);
	f.flush();
	revoke(f);
	await assert.rejects(consumeVersion(f));
	assert.equal((await f.run()).status, "approval");
	assert.equal(attempts(f), 1);
	assert.equal(f.state.trace.filter((x) => x === "consume").length, 2);
	assert.equal(f.privateCalls, 0);
});

for (const withdrawn of [false, true]) {
	test(`lost CREATE, expired write window and deferred audit: ${withdrawn ? "withdrawal denies recovery" : "only the independent query window can confirm"}`, async (t) => {
		const f = setup(t, { scenario: "lost", separateWindows: true });
		const {
			operation,
			binding: { version },
		} = f.plan;
		const original = (name) => read(f.path(`${operation}.${name}.json`));
		const create = original("pilot-create");
		const query = original("pilot-status");
		assert.ok(
			create.expires < query.notBefore && query.expires < f.item.expires,
		);
		const first = await f.run();
		assert.equal(first.status, "submit-unknown");
		assert.equal(first.code, 1);
		assert.equal(first.submitCalls, 1);
		assert.equal(first.confirmed, 0);
		assert.equal(fs.existsSync(join(f.store, `${version}.created`)), false);
		assert.equal(fs.existsSync(f.path(`${operation}.creation.json`)), false);
		const before = ["precheck", "attempt", "created"];
		assert.deepEqual(f.state.trace, before);
		assert.deepEqual(f.seen, ["submitted"]);
		f.advanceClock(3600000);
		const gap = Date.now() + 3600000;
		assert.ok(create.expires <= gap && gap < query.notBefore);
		const audit = original("creation");
		assert.ok(
			create.notBefore <= audit.createdAt && audit.createdAt < create.expires,
		);
		assert.equal(audit.code, 201);
		assert.equal(audit.operation, operation);
		const early = await f.run();
		assert.equal(early.status, "observe");
		assert.equal(early.code, 1);
		assert.equal(early.submitCalls, 0);
		assert.equal(early.confirmed, 0);
		assert.deepEqual(f.state.trace, before);
		assert.deepEqual(f.seen, ["submitted"]);
		if (withdrawn) revoke(f);
		f.advanceClock(86400000);
		const now = Date.now() + 86400000;
		assert.ok(
			query.notBefore <= now && now < query.expires && now < f.item.expires,
		);
		const resumed = await f.run();
		assert.equal(resumed.status, withdrawn ? "approval" : "confirmed");
		assert.equal(resumed.code, Number(withdrawn));
		assert.equal(resumed.submitCalls, 0);
		assert.equal(resumed.confirmed, Number(!withdrawn));
		assert.deepEqual(
			f.state.trace,
			withdrawn ? before : [...before, "verify", "verify"],
		);
		assert.deepEqual(
			f.seen,
			withdrawn ? ["submitted"] : ["submitted", "observed", "confirmed"],
		);
		assert.deepEqual(original("creation"), audit);
		assert.deepEqual(original("pilot-create"), create);
		assert.deepEqual(original("pilot-status"), query);
	});
}

test("documented Bash keeps B in caller scope and reports receiver failure after reuse", async (t) => {
	const f = setup(t);
	const first = await bashReconcile(f);
	assert.deepEqual(first.result, [0, 0, 0, 1]);
	assert.equal(first.report.status, "confirmed");
	assert.equal(first.report.handedOff, true);
	assert.equal(first.report.candidates, 1);
	assert.equal(first.report.unrelated, 2);
	const repeat = await bashReconcile(f);
	assert.deepEqual(repeat.result, [0, 0, 0, 0]);
	assert.equal(repeat.report.status, "reused");
	assert.equal(repeat.report.candidates, 0);
	assert.equal(repeat.report.unrelated, 2);
	assert.equal(repeat.report.submitCalls, 0);
	const failed = await bashReconcile(f, true);
	assert.deepEqual(failed.result, [23, 0, 23, 0]);
	assert.equal(attempts(f), 1);
});

test("documented Bash retains observed B on selection stop but clears it on receiver error", async (t) => {
	const f = setup(t);
	f.git("-C", f.app, "rm", "-q", "deploy/ack/pilot-selection.json");
	f.git("-C", f.app, "commit", "-qm", "no selection");
	const pending = await bashReconcile(f);
	assert.deepEqual(pending.result, [1, 1, 0, 1]);
	assert.equal(pending.report.status, "selection");
	assert.equal(pending.report.handedOff, true);
	assert.equal(pending.report.candidates, 1);
	const both = await bashReconcile(f, true);
	assert.deepEqual(both.result, [23, 1, 23, 0]);
	assert.equal(both.report.status, "selection");
	assert.equal(attempts(f), 0);
});

test("documented Bash distinguishes unrelated main and no proven start", async (t) => {
	const f = setup(t, { unrelated: true });
	f.git("commit", "--allow-empty", "-qm", "still unrelated");
	const unrelated = await bashReconcile(f);
	assert.deepEqual(unrelated.result, [1, 1, 0, 0]);
	assert.equal(unrelated.report.status, "source");
	assert.equal(unrelated.report.unrelated, 2);
	assert.equal(unrelated.report.candidates, 0);
	assert.equal(attempts(f), 0);
	const empty = setup(t, { start: false });
	const result = await bashReconcile(empty);
	assert.deepEqual(result.result, [1, 1, 0, 0]);
	assert.equal(result.report.status, "no-start");
	assert.equal(result.report.candidates, 0);
	assert.equal(result.report.handedOff, false);
	assert.equal(attempts(empty), 0);
});

function moveApplication(f, phase) {
	const git = (...args) => f.git("-C", f.app, ...args);
	if (phase === "created")
		git("commit", "--allow-empty", "-qm", "same selection on different HEAD");
	else f.publish(JSON.stringify({ ...f.selection, sha256: "e".repeat(64) }));
	const sha = git("rev-parse", "HEAD");
	git("update-ref", "HEAD", f.sourceSha);
	const original = read(f.path("app"));
	f.mount("app", { ...original, move: { phase, sha } });
	return () => {
		assert.equal(git("rev-parse", "HEAD"), sha);
		git("update-ref", "HEAD", f.sourceSha);
		f.mount("app", original);
	};
}

for (const phase of ["precheck", "created", "verify", "contents"]) {
	test(`application drift at ${phase} stops the current operation`, async (t) => {
		const f = setup(t);
		if (phase === "contents") assert.equal((await f.run()).status, "confirmed");
		const restore = moveApplication(f, phase);
		const stopped = await f.run();
		restore();
		t.diagnostic(
			JSON.stringify({
				phase,
				status: stopped.status,
				code: stopped.code,
				trace: f.state.trace,
			}),
		);
		assert.equal(stopped.code, 1);
		assert.equal(stopped.status, "selection");
		assert.equal(stopped.confirmed + stopped.reused, 0);
		const reads = f.state.trace.filter((x) => x === "verify").length;
		assert.equal(
			reads,
			{ precheck: 0, created: 0, verify: 1, contents: 2 }[phase],
		);
		assert.equal(attempts(f), Number(phase !== "precheck"));
		const again = await f.run();
		assert.equal(again.submitCalls, 0);
		assert.equal(
			again.status,
			phase === "precheck"
				? "attempt-unknown"
				: phase === "contents"
					? "reused"
					: "confirmed",
		);
		assert.equal(attempts(f), Number(phase !== "precheck"));
	});
}

for (const [scenario, status, trace] of [
	["missing-fence", "submit-rejected", []],
	["race", "submit-unknown", ["precheck", "attempt"]],
	["invalid-receipt", "submit-unverified", ["precheck", "attempt", "created"]],
]) {
	test(`submit outcome ${scenario} does not claim acceptance`, async (t) => {
		const f = setup(t, { scenario });
		const stopped = await f.run();
		t.diagnostic(
			JSON.stringify({
				scenario,
				status: stopped.status,
				code: stopped.code,
				trace: f.state.trace,
			}),
		);
		assert.equal(stopped.status, status);
		assert.equal(stopped.code, 1);
		assert.equal(stopped.confirmed, 0);
		assert.equal(stopped.submitCalls, 1);
		assert.deepEqual(f.state.trace, trace);
		const next = await f.run();
		assert.equal(next.submitCalls, 0);
		assert.equal(
			next.status,
			scenario === "missing-fence"
				? "attempt-unknown"
				: scenario === "race"
					? "audit"
					: "confirmed",
		);
		assert.equal(attempts(f), Number(scenario !== "missing-fence"));
	});
}

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { github } from "./pr-gate-receipt.mjs";
import { targetStatus } from "./queue-status.mjs";

const root = resolve(import.meta.dirname, "../..");
const directory = () => join(userInfo().homedir, ".local/state/dev-agents/agent-infra");
const file = (dir: string) => join(dir, "blockers", "deploy-production.json");
const attempt = /^[1-9]\d{0,14}\/[1-9]\d{0,14}$/u;
const correction = /^已修正生产 (Plan|Apply) ([1-9]\d*\/[1-9]\d*) ([0-9a-f]{40})。\s*\S/u;
const invalid = "invalid production correction evidence";
type Queue = ReturnType<typeof targetStatus>;
type Worker = { thread: string; dispatch: string; workspace: string };
type ProductionRecord = {
	key: string; kind?: string; investigator: string; status: string; registration?: string;
	failureAttempt?: string; failureWindow?: string; updatedAt?: string; conclusion?: string;
	worker?: Worker; waiting?: number[];
};

function time(value?: string) {
	assert(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value) &&
		new Date(value).toISOString() === value.replace(/(\d\d:\d\d:\d\d)Z$/u, "$1.000Z"), invalid);
	return Date.parse(value);
}

function windowOf(value?: string) {
	const [start, end, extra] = (value ?? "").split("/").map(time);
	assert(extra === undefined && start <= end, invalid);
	return { start, end };
}

function verifiedWorker(worker?: Worker) {
	assert(worker && [worker.thread, worker.dispatch, worker.workspace].every(field =>
		typeof field === "string" && field.trim()), "verified release Worker required");
	const { thread, dispatch, workspace } = worker;
	return { thread, dispatch, workspace };
}

function view(record?: ProductionRecord) {
	if (record === undefined) return { registration: "none" };
	assert(record?.key === "deploy-production" && (record.kind === undefined || record.kind === "deploy") &&
		record.investigator === "releaser" && ["investigating", "waiting", "located", "resolved"].includes(record.status) &&
		(record.conclusion === undefined || typeof record.conclusion === "string"), invalid);
	if (record.registration !== undefined) assert(typeof record.registration === "string" &&
		/^(?:release:)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(record.registration), invalid);
	if (record.worker !== undefined || record.registration?.startsWith("release:")) {
		assert(record.registration?.startsWith("release:") && record.failureWindow, invalid);
		verifiedWorker(record.worker);
	}
	const match = correction.exec(record.conclusion ?? "");
	if (record.conclusion?.startsWith("已修正生产")) assert(match, invalid);
	if (record.failureAttempt !== undefined) assert(typeof record.failureAttempt === "string" &&
		attempt.test(record.failureAttempt) && (!match || match[2] === record.failureAttempt), invalid);
	if (record.failureWindow !== undefined) {
		assert(record.failureAttempt, invalid);
		windowOf(record.failureWindow);
	}
	if (record.updatedAt !== undefined || record.status === "located") time(record.updatedAt);
	const registration = record.registration ?? createHash("sha256").update(JSON.stringify(record)).digest("hex");
	return { registration, status: record.status, failureAttempt: record.failureAttempt ?? match?.[2],
		failureWindow: record.failureWindow, updatedAt: record.updatedAt, stage: match?.[1], sourceSha: match?.[3] };
}

function read(dir: string) {
	const path = file(dir);
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return;
	assert(info.isFile(), invalid);
	return JSON.parse(readFileSync(path, "utf8")) as ProductionRecord;
}

function stageOf(queue: Queue) {
	const { failure, baselineConfirmation, settledWrite } = queue;
	if (queue.status !== "chain-failed" || queue.active.length || failure?.attempt !== 1 || !failure.endedAt) return;
	if (baselineConfirmation && !failure.applyReconciled) return "Plan";
	if (settledWrite?.verifyAfter !== failure.endedAt || !!failure.beforeApply === !!failure.applyReconciled) return;
	if (failure.beforeApply?.endedAt === failure.endedAt) return "Plan";
	if (failure.applyReconciled?.endedAt === failure.endedAt) return "Apply";
}

// The registration is a compare-and-swap token. Only the observed failure and
// the releaser's diagnosis can establish a source, never permission to deploy.
export function correctedSource(queue: Queue, records?: () => ProductionRecord[]) {
	const stage = stageOf(queue);
	if (!stage) return;
	try {
		const entries = records ? records() : [read(directory())];
		if (entries.length !== 1) return;
		const record = view(entries[0]);
		const failure = queue.failure!;
		if (record.status === "located" && record.stage === stage && record.failureAttempt === failure.run + "/" + failure.attempt &&
			record.failureWindow === failure.startedAt + "/" + failure.endedAt && time(record.updatedAt) > time(failure.endedAt))
			return record.sourceSha;
	} catch {
		// Missing or damaged evidence keeps the original failed chain visible.
	}
}

function originalWindow(id: string) {
	const [run, number] = id.split("/");
	const original = github("actions/runs/" + run + "/attempts/" + number);
	assert(original.id === Number(run) && original.run_attempt === Number(number) && original.status === "completed" &&
		original.conclusion === "failure" && original.repository?.full_name === "AgoraIO-Extensions/agent-infra" &&
		original.head_repository?.full_name === original.repository.full_name && original.head_branch === "main" &&
		original.path?.split("@")[0] === ".github/workflows/deploy-production.yml" && original.event === "workflow_dispatch" &&
		original.display_title === "workflow_dispatch | deploy-production | deploy", invalid);
	return original.run_started_at + "/" + original.updated_at;
}

async function productionCorrection(args: string[], dir: string) {
	const [action, id, expected, stage, source] = args;
	if (action === "show" && args.length === 1) return view(read(dir));
	assert(attempt.test(id) && (action === "correct" ? args.length === 5 && /^(Plan|Apply)$/u.test(stage) &&
		/^[0-9a-f]{40}$/u.test(source) : args.length === 3 && ["register", "resolve"].includes(action)),
		"expected show, register <run/attempt> <registration|none>, correct <run/attempt> <registration> <Plan|Apply> <SHA> or resolve <run/attempt> <registration>");
	const { requireReleaseWorker } = await import("../../scripts/checks/authority.mjs");
	const worker = verifiedWorker(requireReleaseWorker(root));
	const record = read(dir);
	const previous = view(record);
	assert(previous.registration === expected, "production registration changed");
	const queue = targetStatus("production");
	assert(!queue.active.length, "production busy");
	const now = new Date().toISOString();
	const registration = "release:" + randomUUID();
	let next: ProductionRecord;
	if (action === "resolve") {
		const { settledWrite: write, deployed } = queue;
		assert(record && previous.failureAttempt === id && record.status !== "resolved" && queue.status === "idle" &&
			write?.command === "deploy" && queue.lastWrite?.conclusion === "success" && queue.lastWrite.run === write.run &&
			deployed?.run === write.run && deployed.attempt === write.attempt && !deployed.conflictingReceipt &&
			/^[0-9a-f]{40}$/u.test(deployed.sourceSha ?? "") && time(write.startedAt) > windowOf(record.failureWindow).end,
			"later successful production deploy unproven");
		next = { ...record, status: "resolved", updatedAt: now, worker, registration };
	} else {
		const { failure } = queue;
		const same = id === previous.failureAttempt;
		const backfill = same && action === "register" && !previous.failureWindow;
		const current = queue.status === "chain-failed" && failure && id === failure.run + "/" + failure.attempt;
		assert(current || backfill, "production failure attempt changed");
		const failureWindow = current ? failure.startedAt + "/" + failure.endedAt : originalWindow(id);
		const { start, end } = windowOf(failureWindow);
		assert(time(now) > end, invalid);
		if (action === "register" && !same) {
			assert(!record || start > windowOf(record.failureWindow).end, "production failure order unproven");
			next = { key: "deploy-production", kind: "deploy", investigator: "releaser", status: "investigating",
				worker, registration, failureAttempt: id, failureWindow, waiting: record?.waiting ?? [] };
		} else {
			assert(record && same && (backfill || record.failureWindow === failureWindow), "production failure binding changed");
			next = action === "register" && !backfill ? record : { ...record, worker, registration, failureAttempt: id, failureWindow };
			if (action === "correct") {
				assert(record.status !== "resolved" && stage === stageOf(queue), "production failure stage unproven");
				next.status = "located";
				next.updatedAt = now;
				next.conclusion = "已修正生产 " + stage + " " + id + " " + source + "。已按原派单复核输入";
			}
		}
	}

	// Keep remote reads outside the shared lock. Re-read under it, including
	// fields that an older writer could change without rotating registration.
	assert(isDeepStrictEqual(worker, verifiedWorker(requireReleaseWorker(root))), "release Worker changed");
	mkdirSync(join(dir, "blockers"), { recursive: true, mode: 0o700 });
	const lock = join(dir, ".blocker-deploy-production.lock");
	mkdirSync(lock, { mode: 0o700 });
	try {
		const current = read(dir);
		assert(view(current).registration === expected && isDeepStrictEqual(record, current), "production registration changed");
		if (next === record) return previous;
		const result = view(next);
		const temp = file(dir) + "." + randomUUID() + ".tmp";
		writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		renameSync(temp, file(dir));
		return result;
	} finally {
		rmdirSync(lock);
	}
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await productionCorrection(process.argv.slice(2), directory())));
	} catch (error) {
		console.error(error instanceof assert.AssertionError ? error.message :
			(error as NodeJS.ErrnoException)?.code === "EEXIST" ? "production registration busy" : "production correction unavailable");
		process.exitCode = 1;
	}
}

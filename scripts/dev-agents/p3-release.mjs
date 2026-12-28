import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	localSources,
	planFingerprint,
	readP3Caller,
	readP3Install,
	readP3Owner,
	workerCallback,
} from "./p3-caller.mjs";
import {
	inFlight,
	jobPrefix,
	mirrorSteps,
	pendingInstallApply,
	reconcileP3,
} from "./p3-cancel.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const permitPath = ".github/p3-release-6045.json";
const remainingPath = ".github/p3-remaining-6045.json";
const measurementPath = ".github/p3-next-measurement-6045.json";
const programRoot = join(import.meta.dirname, "../..");
const programs = [
	"scripts/dev-agents/p3-release.mjs",
	"scripts/dev-agents/p3-caller.mjs",
	"scripts/dev-agents/p3-cancel.mjs",
	"deploy/ack/preview-p3-scope.ts",
	"deploy/ack/preview-p3-sequence.ts",
	"deploy/ack/preview-ordinary-diff.ts",
];
const source = "510c6e9f731700ef4689ea7ead376f42ce6974b6";
// Digest of the reviewed schema serialization at the pinned application commit.
const browserDeclarationSha256 =
	"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110";
const steps = ["check-input-source", "prepare-namespace", "deploy"];
const originalHead = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
const originalRun = 51348330462;
const stages = [
	"install",
	"ordinary",
	"codex",
	"withdraw-codex",
	"claude",
	"withdraw-claude",
	"pi",
	"withdraw-pi",
	"opencode",
	"withdraw-opencode",
];
const recoveryStem = `check-input-source.${originalRun}-1`;
// These three native pairs predate the local submitter. They remain bound
// to their own executor, original permit and attempt. Never regenerate them.
const recoveryHead = "61dfb4b85b0feb7b36d59202103a3cf1ffde0da0";
const preparedRun = 51381248649;
const historicalPairs = new Map([
	[originalRun, [steps[0], originalHead]],
	[51377977567, [recoveryStem, recoveryHead]],
	[preparedRun, [steps[1], recoveryHead]],
]);
const deadline = Date.parse("2026-12-24T13:38:29Z");
const folder = ".local/state/dev-agents/agent-infra/p3-6045";
const day = 86_400_000;
const sha = /^[a-f0-9]{40}$/;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const actorDigest = (id) =>
	createHash("sha256").update(`github.com/user/${id}`).digest("hex");

const entry = "node scripts/dev-agents/p3-release.mjs";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const exclusive = { flag: "wx", mode: 0o600, flush: true };

function stepFor(stem) {
	if (stem === recoveryStem) return { step: steps[0], recovery: true };
	if (steps.includes(stem)) return { step: stem };
	const match = /^deploy\.([1-9]\d*)-1\.([a-z-]+)$/.exec(stem);
	if (match && positive(Number(match[1])) && stages.indexOf(match[2]) > 0)
		return { step: "deploy", previousRun: Number(match[1]), stage: match[2] };
}

// The only variable payload is the original reviewed browser declaration.
// The CLI builds the native request itself and owns the exclusive response.
export function p3Request(command) {
	const match =
		/^node scripts\/dev-agents\/p3-release\.mjs submit ([a-z.0-9-]+)(?: '([^'\r\n]+)')?$/.exec(
			command,
		);
	if (!match) return;
	const request = stepFor(match[1]);
	if (!request) return;
	if (request.step !== "deploy") return match[2] ? undefined : request;
	if (
		match[2] &&
		Buffer.byteLength(match[2]) === 457 &&
		hash(match[2]) === browserDeclarationSha256
	)
		return { ...request, browserDeclarationSha256 };
}

function parseCommand(command) {
	const request = p3Request(command);
	if (request)
		return { action: "submit", request, stem: command.split(" ")[3] };
	const match =
		/^node scripts\/dev-agents\/p3-release\.mjs (cancel|reconcile) ([a-z.0-9-]+)$/.exec(
			command,
		);
	if (!match) return;
	const [, action, target] = match;
	if (/^[1-9]\d*$/.test(target) && positive(Number(target)))
		return { action, id: Number(target) };
	if (action === "reconcile" && stepFor(target))
		return { action, stem: target };
}

function mainHead(get) {
	const branch = get("branches/main");
	assert(
		branch.name === "main" &&
			branch.protected === true &&
			sha.test(branch.commit.sha),
	);
	return branch.commit.sha;
}

function permitHistoryPath(head) {
	return `commits?sha=${head}&path=${permitPath}&per_page=2`;
}

function reviewedPermit(get, head, caller, historyHeads = []) {
	// Exactly one addition in the whole history of this single-use path.
	// Editing, deleting or restoring it cannot restart the validity window.
	const history = get(permitHistoryPath(head));
	assert(
		Array.isArray(history) && history.length === 1 && sha.test(history[0].sha),
	);
	const merge = history[0].sha;
	const pulls = get(`commits/${merge}/pulls?per_page=2`);
	assert(Array.isArray(pulls) && pulls.length === 1);
	const pr = pulls[0];
	assert(
		positive(pr.number) &&
			pr.state === "closed" &&
			pr.merge_commit_sha === merge &&
			pr.base.ref === "main" &&
			pr.base.repo.full_name === repo &&
			pr.head.repo.full_name === repo &&
			sha.test(pr.head.sha),
	);
	const mergedAt = Date.parse(pr.merged_at);
	assert(
		new Date(mergedAt).toISOString().replace(".000Z", "Z") === pr.merged_at,
	);
	const checks = get(
		`commits/${pr.head.sha}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
	);
	assert(checks.total_count === 1 && checks.check_runs.length === 1);
	const check = checks.check_runs[0];
	assert(
		positive(check.id) &&
			check.head_sha === pr.head.sha &&
			check.name === "PR Gate" &&
			check.app.id === 15368 &&
			check.status === "completed" &&
			check.conclusion === "success" &&
			Date.parse(check.completed_at) <= mergedAt,
	);
	const files = get(`pulls/${pr.number}/files?per_page=2`);
	assert(
		files.length === 1 &&
			files[0].filename === permitPath &&
			files[0].status === "added" &&
			sha.test(files[0].sha),
	);
	const expected = {
		purpose: "6045-p3-in-place-release",
		repository: repo,
		workflow,
		ref: "refs/heads/main",
		slot: "p3",
		sourceSha: source,
		steps,
		maxHours: 24,
		bindingSha256: caller.bindingSha256,
		browserDeclarationSha256,
	};
	const bytes = Buffer.from(`${JSON.stringify(expected, null, 2)}\n`);
	const blob = createHash("sha1")
		.update(`blob ${bytes.length}\0`)
		.update(bytes)
		.digest("hex");
	assert(files[0].sha === blob);
	for (const ref of new Set([pr.head.sha, merge, head, ...historyHeads])) {
		const file = get(`contents/${permitPath}?ref=${ref}`);
		assert(
			file.type === "file" &&
				file.path === permitPath &&
				file.encoding === "base64" &&
				file.sha === blob &&
				file.content.replaceAll("\n", "") === bytes.toString("base64"),
		);
	}
	return {
		merge,
		number: pr.number,
		reviewedHead: pr.head.sha,
		gate: check.id,
		completed: check.completed_at,
		start: Math.max(mergedAt, caller.start),
		taskId: caller.taskId,
		bindingSha256: caller.bindingSha256,
	};
}

function checkTime(now, start) {
	assert(
		Number.isSafeInteger(now) &&
			now >= start &&
			now < start + day &&
			now < deadline,
	);
}

function readMarker(path) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const file = fstatSync(fd);
		assert(
			file.isFile() &&
				file.uid === process.getuid() &&
				file.nlink === 1 &&
				file.size > 0 &&
				file.size <= 512,
		);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function checkDirectory(dir) {
	const stat = lstatSync(dir);
	assert(
		stat.isDirectory() &&
			stat.uid === process.getuid() &&
			realpathSync(dir) === dir &&
			!(stat.mode & 0o077),
	);
}

function checkApplication(get) {
	const ci = get(
		`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${source}&per_page=2`,
	);
	assert(ci.total_count === 1 && ci.workflow_runs.length === 1);
	const run = ci.workflow_runs[0];
	assert(
		positive(run.id) &&
			positive(run.run_attempt) &&
			run.repository.full_name === repo &&
			run.head_repository.full_name === repo &&
			run.path === ".github/workflows/ci.yml" &&
			run.head_branch === "main" &&
			run.event === "push" &&
			run.head_sha === source &&
			run.status === "completed" &&
			run.conclusion === "success",
	);
}

// The native run and attempt responses lack workflow inputs. Pin the original
// run, job identities and exact pre-write boundary instead of matching by time.
const originalJobs = new Map([
	["namespace_source", 158637135151],
	["invalid_slot", 158637138169],
	["prepare", 158637139228],
	["precheck_browser_site", 158637139328],
	["candidate", 158637143597],
	["status", 158637241128],
	["write / publish_inputs", 158637290232],
	["write / ensure_images", 158640673927],
	["write / apply", 158640675181],
	["write / cleanup_images", 158640676313],
]);

function checkSourceJobs(get, run, failed, live, preparation) {
	const { total_count, jobs } = get(
		`actions/runs/${run.id}/attempts/1/jobs?per_page=100`,
	);
	assert(
		Array.isArray(jobs) &&
			total_count === originalJobs.size &&
			jobs.length === total_count,
	);
	assert(new Set(jobs.map((job) => job.id)).size === total_count);
	const names = new Set();
	let apply;
	for (const job of jobs) {
		assert(
			originalJobs.has(job.name) &&
				!names.has(job.name) &&
				positive(job.id) &&
				job.run_id === run.id &&
				job.run_attempt === 1 &&
				job.head_sha === run.head_sha &&
				job.status === "completed" &&
				Array.isArray(job.steps),
		);
		names.add(job.name);
		if (failed) assert(job.id === originalJobs.get(job.name));
		if (job.name === "namespace_source") {
			assert(
				job.conclusion === "success" &&
					job.steps.length === 7 &&
					job.steps.every(
						(step) =>
							step.status === "completed" && step.conclusion === "success",
					),
			);
			assert.deepEqual(
				job.steps.map((step) => step.number),
				[1, 2, 3, 4, 7, 8, 9],
			);
			assert(
				job.steps[3].name ===
					"Verify the namespace preparation or p3 input check source",
			);
		} else if (job.name === "write / publish_inputs") {
			assert(job.conclusion === run.conclusion);
			const expected = [
				["Set up job", "success"],
				["Download trusted executor code", failed ? "failure" : "success"],
				["Install kubectl and pnpm", failed ? "skipped" : "success"],
				[
					"Publish selected preview inputs",
					preparation ? "success" : "skipped",
				],
				[
					"Check the p3 private main reference",
					failed || preparation ? "skipped" : "success",
				],
				["Complete job", "success"],
			];
			assert(job.steps.length === expected.length);
			for (const [index, step] of job.steps.entries()) {
				assert(
					step.status === "completed" &&
						step.number === index + 1 &&
						step.name === expected[index][0] &&
						step.conclusion === expected[index][1],
				);
			}
			if (!failed && !preparation)
				assert(live.sourceCheckPassed(job.id, run.id) === true);
		} else if (preparation && job.name === "write / apply") {
			const commands = job.steps.filter(
				(step) => step.name === "Apply preview command",
			);
			assert(
				job.conclusion === "success" &&
					commands.length === 1 &&
					commands[0].conclusion === "success" &&
					job.steps.every(
						(step) =>
							step.status === "completed" &&
							["success", "skipped"].includes(step.conclusion),
					),
			);
			apply = job.id;
		} else assert(job.conclusion === "skipped" && job.steps.length === 0);
	}
	if (preparation) {
		assert(positive(apply) && run.id === preparedRun);
		const receipt = live.p3Deployment(
			apply,
			steps[1],
			preparation.namespaceUidSha256,
		);
		assert(
			receipt.namespaceVerified === true &&
				receipt.passed === true &&
				receipt.slot === "p3" &&
				receipt.command === steps[1] &&
				receipt.state === "namespace-prepared" &&
				receipt.sourceSha === source &&
				receipt.executor?.sha === recoveryHead &&
				receipt.executor.dispatchSha === recoveryHead &&
				receipt.executor.relation === "dispatch",
		);
	}
}

function checkRun(row, id, intent, actor, conclusion, now) {
	assert(
		row.repository.full_name === repo &&
			row.head_repository.full_name === repo &&
			row.id === id &&
			row.head_branch === "main" &&
			row.head_sha === intent.head &&
			row.path === workflow &&
			row.event === "workflow_dispatch" &&
			row.run_attempt === 1 &&
			row.actor.id === actor &&
			row.display_title === `deploy-preview | p3 | ${intent.step}` &&
			row.status === "completed" &&
			row.conclusion === conclusion &&
			Date.parse(row.created_at) >= Math.floor(intent.at / 1000) * 1000 &&
			Date.parse(row.updated_at) >= Date.parse(row.created_at) &&
			Date.parse(row.updated_at) <= now,
	);
}

// Filtered Actions listings have a finite search horizon. Do not treat the
// last visible page, a gap, or an overlapping page as a complete ledger.
function workflowRuns(get, route) {
	const rows = [];
	const ids = new Set();
	let total;
	for (let page = 1; ; page++) {
		const result = get(page === 1 ? route : `${route}&page=${page}`);
		total ??= result.total_count;
		assert(
			Number.isSafeInteger(total) &&
				total >= 0 &&
				total < 1000 &&
				total === result.total_count &&
				Array.isArray(result.workflow_runs) &&
				result.workflow_runs.length === Math.min(total - rows.length, 100),
		);
		for (const row of result.workflow_runs) {
			assert(
				positive(row.id) &&
					!ids.has(row.id) &&
					/^deploy-preview \| p[1-5] \| [a-z-]+$/.test(row.display_title),
			);
			ids.add(row.id);
			rows.push(row);
		}
		if (rows.length === total) return rows;
	}
}

function writeQueue(get, start) {
	const rows = workflowRuns(
		get,
		"actions/workflows/deploy-preview.yml/runs?branch=main&event=workflow_dispatch&per_page=100&created=" +
			encodeURIComponent(
				`>=${new Date(start).toISOString().replace(".000Z", "Z")}`,
			),
	);
	return rows.filter(
		(run) =>
			run.display_title.startsWith("deploy-preview | p3 | ") &&
			run.display_title !== "deploy-preview | p3 | status",
	);
}

// An attempt of an older run may hold the slot even when its creation was
// before the permit. Read all live writers independently of creation time.
function checkIdle(get) {
	for (const status of [
		"queued",
		"in_progress",
		"waiting",
		"pending",
		"requested",
	]) {
		const rows = workflowRuns(
			get,
			`actions/workflows/deploy-preview.yml/runs?branch=main&status=${status}&per_page=100`,
		);
		for (const row of rows) {
			assert(row.status === status);
			assert(
				!row.display_title.startsWith("deploy-preview | p3 | ") ||
					row.display_title === "deploy-preview | p3 | status",
			);
		}
	}
}

function checkRecoveryHead(get, head, install) {
	assert(head !== originalHead);
	const code = new Map();
	for (const path of install ? programs : [programs[0]]) {
		const file = get(`contents/${path}?ref=${head}`);
		const bytes = readFileSync(join(programRoot, path));
		assert(
			file.type === "file" &&
				file.path === path &&
				file.encoding === "base64" &&
				Buffer.from(file.content, "base64").equals(bytes),
		);
		code.set(path, bytes);
	}
	return code;
}

function requireUnused(dir, stem) {
	for (const extension of ["intent", "run"]) {
		assert(
			!lstatSync(join(dir, `${stem}.${extension}`), { throwIfNoEntry: false }),
		);
	}
}

function deployStem(run, stage) {
	return `deploy.${run}-1.${stage}`;
}

function precedingDeployments(dir, request, reserved) {
	const install = Number(readMarker(join(dir, "deploy.run")));
	assert(positive(install));
	const ordinaryMarker = join(dir, `${deployStem(install, "ordinary")}.run`);
	const orderedStages =
		lstatSync(ordinaryMarker, { throwIfNoEntry: false }) ||
		request.stage === "ordinary"
			? stages
			: stages.filter((stage) => stage !== "ordinary");
	let stem = "deploy";
	const prior = [];
	const files = new Set();
	for (const stage of orderedStages) {
		if (stage === request.stage) break;
		const raw = readMarker(join(dir, `${stem}.run`));
		const id = Number(raw);
		assert(positive(id) && raw === `${id}\n`);
		prior.push({
			step: "deploy",
			stage,
			stem,
			id,
			previousRun: prior.at(-1)?.id,
		});
		files.add(`${stem}.intent`);
		files.add(`${stem}.run`);
		stem = deployStem(id, orderedStages[prior.length]);
	}
	assert(
		prior.at(-1)?.id === request.previousRun &&
			stem === deployStem(request.previousRun, request.stage),
	);
	if (reserved) files.add(`${stem}.intent`);
	const actual = readdirSync(dir).filter((name) => name.startsWith("deploy."));
	assert.deepEqual(new Set(actual), files);
	return prior;
}

function confirmedDeployment(get, run, stage, live) {
	const { total_count, jobs } = get(
		`actions/runs/${run.id}/attempts/1/jobs?per_page=100`,
	);
	assert(
		total_count === 10 &&
			jobs.length === total_count &&
			new Set(jobs.map((job) => job.id)).size === total_count,
	);
	const success = new Set([
		"precheck_browser_site",
		"prepare",
		"candidate / candidate",
		"write / publish_inputs",
		"write / ensure_images",
		"write / apply",
	]);
	const skipped = new Set([
		"invalid_slot",
		"namespace_source",
		"status",
		"write / cleanup_images",
	]);
	let apply;
	for (const job of jobs) {
		assert(
			positive(job.id) &&
				job.run_id === run.id &&
				job.run_attempt === 1 &&
				job.head_sha === run.head_sha &&
				job.status === "completed" &&
				Array.isArray(job.steps),
		);
		if (success.delete(job.name)) {
			assert(
				job.conclusion === "success" &&
					job.steps.length > 0 &&
					job.steps.every(
						(step) =>
							step.status === "completed" &&
							["success", "skipped"].includes(step.conclusion),
					),
			);
			if (job.name === "write / apply") {
				const steps = job.steps.filter(
					(step) => step.name === "Apply preview command",
				);
				assert(steps.length === 1 && steps[0].conclusion === "success");
				apply = job.id;
			}
		} else
			assert(
				skipped.delete(job.name) &&
					job.conclusion === "skipped" &&
					job.steps.length === 0,
			);
	}
	assert(apply && !success.size && !skipped.size);
	const receipt = live.p3Deployment(apply);
	assert(
		receipt?.passed === true &&
			receipt.command === "deploy" &&
			receipt.slot === "p3" &&
			receipt.sourceSha === source &&
			receipt.executor?.dispatchSha === run.head_sha &&
			receipt.executor.sha === run.head_sha &&
			receipt.executor.relation === "dispatch" &&
			receipt.p3?.stage === stage &&
			receipt.p3.run === run.id &&
			receipt.p3.attempt === 1 &&
			positive(receipt.revision) &&
			/^[0-9a-f]{64}$/.test(receipt.p3.configuration),
	);
	return { receipt, jobs };
}

// Each entry is the preceding dispatch's own exclusive reservation, native
// response and exact executor SHA. The failed check never substitutes for a
// successful check, even after the new run has completed.
function priorSteps(
	get,
	dir,
	request,
	permit,
	actor,
	live,
	head,
	reserved,
	install,
) {
	const index = steps.indexOf(request.step);
	const recovery = permit.merge === originalHead;
	const originals = new Map();
	if (install) assert(recovery && request.step === "deploy" && !request.stage);
	const prior = steps.slice(0, index).map((step) => ({ step, stem: step }));
	if (recovery) {
		assert(Boolean(request.recovery) === (index === 0));
		if (!install) assert(live.now() < deadline);
		if (!install) checkRecoveryHead(get, head);
		if (index > 0) prior[0].stem = recoveryStem;
		prior.unshift({ step: steps[0], stem: steps[0], failed: true });
	} else assert(!request.recovery);
	if (prior.length) checkDirectory(dir);
	if (request.stage) {
		assert(recovery && request.step === "deploy");
		prior.push(...precedingDeployments(dir, request, reserved));
	}
	const writes = writeQueue(get, permit.start);
	assert(writes.length === prior.length);
	if (recovery)
		assert(writes.every((row) => row.workflow_id === writes[0].workflow_id));
	const now = live.now();
	let last = permit.start;
	let previous;
	let namespaceRun;
	const packages = new Set();
	for (const {
		step,
		stem,
		failed = false,
		stage,
		id: previousId,
		previousRun,
	} of prior) {
		const text = readMarker(join(dir, `${stem}.intent`));
		const intent = JSON.parse(text);
		const raw = readMarker(join(dir, `${stem}.run`));
		const id = Number(raw);
		assert(positive(id) && raw === `${id}\n`);
		if (install) {
			assert(historicalPairs.has(id));
			checkTime(intent.at, permit.start);
			// Reconstruct the exact original layouts, including the recovery's
			// predecessor. No new submission or synthetic receipt may stand in.
			assert(
				text ===
					JSON.stringify({
						step,
						...(stem === recoveryStem && {
							previousRun: originalRun,
							previousAttempt: 1,
						}),
						merge: originalHead,
						head: historicalPairs.get(id)[1],
						actorDigest: actorDigest(actor),
						at: intent.at,
					}),
			);
			originals.set(`${stem}.intent`, text);
			originals.set(`${stem}.run`, raw);
		}
		if (historicalPairs.has(id)) {
			assert(
				recovery &&
					intent.taskId === undefined &&
					intent.bindingSha256 === undefined,
			);
			assert.deepEqual(historicalPairs.get(id), [stem, intent.head]);
			assert(absent(dir, `submit.${stem}`) && absent(dir, `response.${stem}`));
		} else {
			assert(
				intent.bindingSha256 === permit.bindingSha256 &&
					intent.taskId === permit.taskId,
			);
			assert(findReceipt(dir, id) === stem);
			const submittedAt = receipt(dir, stem, id, intent);
			checkTime(submittedAt, permit.start);
			assert(submittedAt <= now);
		}
		assert(
			intent.merge === permit.merge &&
				intent.actorDigest === actorDigest(actor) &&
				intent.step === step &&
				typeof intent.head === "string" &&
				sha.test(intent.head) &&
				Number.isSafeInteger(intent.at) &&
				intent.at >= last &&
				intent.at <= now,
		);
		if (failed) assert(id === originalRun && intent.head === originalHead);
		if (stem === recoveryStem)
			assert(
				id !== originalRun &&
					intent.head !== originalHead &&
					intent.previousRun === originalRun &&
					intent.previousAttempt === 1,
			);
		const listed = writes.filter((row) => row.id === id);
		assert(listed.length === 1);
		const route = `actions/runs/${id}`;
		const run = get(route);
		const outcome = failed ? "failure" : "success";
		checkRun(listed[0], id, intent, actor, outcome, now);
		checkRun(run, id, intent, actor, outcome, now);
		if (recovery) {
			const attempt = get(`${route}/attempts/1`);
			checkRun(attempt, id, intent, actor, outcome, now);
			if (install) {
				assert(
					Date.parse(run.created_at) < Math.min(permit.start + day, deadline) &&
						run.updated_at === attempt.updated_at &&
						run.updated_at === listed[0].updated_at &&
						listed[0].triggering_actor.id === actor,
				);
				if (step === steps[1]) checkSourceJobs(get, run, false, live, install);
			}
			assert(
				positive(run.workflow_id) &&
					run.workflow_id === attempt.workflow_id &&
					run.workflow_id === listed[0].workflow_id &&
					run.triggering_actor.id === actor &&
					attempt.triggering_actor.id === actor &&
					run.created_at === attempt.created_at &&
					run.created_at === listed[0].created_at,
			);
			if (step === steps[0]) checkSourceJobs(get, run, failed, live);
			if (stage) {
				assert(
					id === previousId &&
						intent.head === head &&
						intent.previousRun === previousRun,
				);
				if (stage !== "install")
					assert(intent.stage === stage && intent.previousAttempt === 1);
				const { receipt } = confirmedDeployment(get, run, stage, live);
				if (stage === "install")
					assert(receipt.p3.previousRun === namespaceRun);
				if (stage === "install" || stage.startsWith("withdraw-"))
					assert(receipt.p3.validUntil === undefined);
				else
					assert(
						positive(receipt.p3.validUntil) &&
							receipt.p3.validUntil > intent.at &&
							receipt.p3.validUntil < deadline,
					);
				assert(!packages.has(receipt.p3.configuration));
				packages.add(receipt.p3.configuration);
				if (previous)
					assert(
						receipt.revision === previous.revision + 1 &&
							receipt.p3.previousRun === previous.p3.run,
					);
				previous = receipt;
			}
		}
		if (step === steps[1]) namespaceRun = run.id;
		last = Date.parse(run.updated_at);
	}
	if (recovery && !install) {
		checkIdle(get);
		assert.deepEqual(writeQueue(get, permit.start), writes);
	}
	if (request.stage) {
		assert(previous?.p3.run === request.previousRun);
		if (request.stage === "ordinary") {
			// The ordinary transition is the first post-install receipt. Its
			// validity window is created by that receipt and is checked when the
			// next adoption is scheduled, so the install predecessor has no window
			// to inherit here.
			assert(
				previous.p3.stage === "install" &&
					previous.p3.validUntil === undefined &&
					now < deadline,
			);
		} else if (request.stage === "codex") {
			assert(
				previous.p3.stage === "ordinary" &&
					Number.isSafeInteger(previous.p3.validUntil) &&
					previous.p3.validUntil > 0 &&
					now < previous.p3.validUntil &&
					now < deadline,
			);
		} else if (request.stage.startsWith("withdraw-")) {
			assert(
				Number.isSafeInteger(previous.p3.validUntil) &&
					previous.p3.validUntil > 0 &&
					now >= previous.p3.validUntil &&
					now < deadline,
			);
		} else {
			// No protected bound for the whole recovery or guarantee of a
			// reusable tip at expiry exists. A correct name cannot enable adoption.
			assert.fail("P3_RECOVERY_UNPROVEN");
		}
	}
	return {
		namespaceRun,
		validUntil: previous?.p3.validUntil,
		originals,
		writes,
	};
}

function checkPrograms(root, code) {
	for (const path of programs) {
		const file = join(root, path);
		const trusted = join(programRoot, path);
		assert(realpathSync(file) === file && realpathSync(trusted) === trusted);
		const bytes = readFileSync(trusted);
		assert(
			readFileSync(file).equals(bytes) &&
				(!code || bytes.equals(code.get(path))),
		);
	}
}

function scope(live, callback) {
	// The registered hook may live in a separate trusted checkout. The CLI
	// itself must run from the checked directory, even for a pathless issuer.
	const root = callback ? callback.cwd : process.cwd();
	if (!callback) {
		assert(
			pathToFileURL(join(root, "scripts/dev-agents/p3-release.mjs")).href ===
				import.meta.url,
		);
	}
	checkPrograms(root);
	return {
		live,
		thread: callback ? callback.session_id : live.thread,
		root,
		dir: join(live.home, folder),
		get: (path) => live.github(`repos/${repo}/${path}`),
	};
}

// Only the original release process reads these private receipts. An
// account discovered on this invocation cannot establish its own baseline.
function probeActor(dir) {
	checkDirectory(dir);
	let actor;
	let last = deadline - day;
	const originals = [];
	for (const [id, [stem, head]] of historicalPairs) {
		const text = readMarker(join(dir, `${stem}.intent`));
		const intent = JSON.parse(text);
		actor ??= intent.actorDigest;
		assert(typeof actor === "string" && /^[a-f0-9]{64}$/.test(actor));
		checkTime(intent.at, deadline - day);
		assert(intent.at >= last);
		last = intent.at;
		assert(
			text ===
				JSON.stringify({
					step: stepFor(stem).step,
					...(stem === recoveryStem && {
						previousRun: originalRun,
						previousAttempt: 1,
					}),
					merge: originalHead,
					head,
					actorDigest: actor,
					at: intent.at,
				}) &&
				readMarker(join(dir, `${stem}.run`)) === `${id}\n` &&
				absent(dir, `submit.${stem}`) &&
				absent(dir, `response.${stem}`),
		);
		originals.push(text);
	}
	return { actor, originals };
}

// No requester-provided URLs, account selectors or transport. Keep the
// native response (including /user) within this child and charge every GET.
function probeTransport(live, end, actor) {
	function read(route) {
		const timeout = Math.min(
			live.readTimeout(),
			Math.floor(end - performance.now()),
		);
		assert(timeout > 0);
		const raw = execFileSync(
			live.gh,
			[
				"api",
				"--hostname",
				"github.com",
				"--method",
				"GET",
				"--include",
				route,
			],
			{
				cwd: live.home,
				env: live.env,
				encoding: "utf8",
				timeout,
				killSignal: "SIGKILL",
				maxBuffer: 512 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const parts = raw.replaceAll("\r\n", "\n");
		const at = parts.indexOf("\n\n");
		assert(at > 0 && performance.now() < end);
		const [status, ...headers] = parts.slice(0, at).split("\n");
		assert(/^HTTP\/(?:1\.1|2(?:\.0)?) 200(?: OK)?$/.test(status));
		const header = (name) => {
			const key = `x-ratelimit-${name}:`;
			const rows = headers.filter((row) => row.toLowerCase().startsWith(key));
			assert(rows.length === 1);
			return rows[0].slice(key.length).trim();
		};
		const integer = (value) => {
			assert(
				/^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)),
			);
			return Number(value);
		};
		assert(header("resource") === "core");
		return {
			limit: integer(header("limit")),
			left: integer(header("remaining")),
			value: JSON.parse(parts.slice(at + 2)),
		};
	}
	return {
		identity() {
			const { value, limit, left } = read("user");
			assert(positive(value.id) && actorDigest(value.id) === actor);
			return { limit, left };
		},
		get: (route) => read(`repos/${repo}/${route}`),
	};
}

// Invoked with a minimal environment from the original local installation.
// probe-current rechecks the native binding before each effect. It cannot
// open a window, renew it or run any GitHub operation.
export function readP3Probe(args) {
	const [mode, action, head] = args;
	assert(
		args.length === 3 &&
			["probe-review", "probe-current"].includes(mode) &&
			sha.test(head),
	);
	const end = performance.now() + 20_000;
	const { live, thread, root, dir } = scope(localSources());
	const { readPublisherP3Scope, checkPublisherRoot } = createRequire(
		import.meta.url,
	)("../../deploy/ack/preview-p3-scope.ts");
	assert(
		["acquire", "probe", "retire-deny", "retire-recovery", "seal"].includes(
			action,
		),
	);
	if (mode === "probe-current") checkPublisherRoot(head, end);
	const caller = readP3Caller(live, thread, root);
	const { actor, originals } = probeActor(dir);
	const stamp = hash(JSON.stringify([head, action, caller, originals]));
	if (mode === "probe-current") {
		assert(performance.now() < end);
		return stamp;
	}
	const review = readPublisherP3Scope(
		probeTransport(live, end, actor),
		head,
		action,
		caller,
		end,
	);
	assert.deepEqual(probeActor(dir).originals, originals);
	assert.deepEqual(readP3Caller(live, thread, root), caller);
	assert(performance.now() < end && live.now() < review.taskDeadline);
	return { ...review, stamp };
}

// Keep the private intent within the original 512-byte boundary. Pin the six
// exact historical bytes and the old review across hook and CLI, even where
// two different timestamps would independently satisfy the same interval.
function commitment(fields) {
	return createHash("sha256")
		.update(JSON.stringify(fields))
		.digest("base64url");
}

function intentFor(
	request,
	caller,
	head,
	permit,
	actor,
	namespaceRun,
	at,
	prior,
) {
	return {
		step: request.step,
		...(request.stage && {
			stage: request.stage,
			previousRun: request.previousRun,
			previousAttempt: 1,
		}),
		...(request.recovery && { previousRun: originalRun, previousAttempt: 1 }),
		...(request.step === "deploy" && !request.stage && { namespaceRun }),
		// The original nine-field fingerprint does not include the issuer's
		// native binding or the assignment's earlier deadline.
		...(permit.reviewId && {
			review: commitment([
				permit.reviewId,
				caller.issuer,
				prior,
				caller.expiresAt,
			]),
			prior,
			until: caller.expiresAt,
		}),
		merge: permit.merge,
		head,
		actorDigest: actorDigest(actor),
		taskId: caller.taskId,
		bindingSha256: caller.bindingSha256,
		at,
	};
}

function absent(dir, name) {
	return !lstatSync(join(dir, name), { throwIfNoEntry: false });
}

function checkOpen(dir, stem) {
	checkDirectory(dir);
	assert(absent(dir, `${stem}.run`) && absent(dir, `response.${stem}`));
	assert(!readdirSync(dir).some((file) => file.startsWith("cancel.")));
}

function installation(get, head, caller, action, at) {
	const review = readP3Install(get, head, action, at);
	const { scope } = review;
	assert(
		scope.bindingSha256 === caller.bindingSha256 &&
			scope.sourceSha === source &&
			scope.executorSha === head &&
			scope.start >= deadline &&
			caller.start <= scope.start &&
			scope.expiresAt <= scope.start + day,
	);
	return review;
}

// All six pre-submitter originals must still be present and byte-identical.
// Even an orphan intent, response without a run number, or interrupted claim
// outside this one reservation prevents another write.
function checkLedger(dir, expected, claim) {
	checkDirectory(dir);
	const entries = new Set(readdirSync(dir));
	if (claim !== undefined) {
		const pending = fstatSync(claim);
		const path = lstatSync(join(dir, "submit.deploy"));
		assert(
			pending.dev === path.dev &&
				pending.ino === path.ino &&
				pending.size === 0 &&
				pending.nlink === 1 &&
				entries.delete("submit.deploy"),
		);
	}
	assert.deepEqual(entries, new Set(expected.keys()));
	for (const [name, text] of expected) {
		assert(readMarker(join(dir, name)) === text);
	}
}

// Reconciliation is append-only. Only the installed reader may recognise
// these observations. They cannot satisfy any of the ten original files.
function installedReadback(path) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const file = fstatSync(fd);
		// A full job projection can exceed the 512-byte marker limit. Bound
		// this independent read by the same byte budget as the Actions reader.
		assert(
			file.isFile() &&
				file.uid === process.getuid() &&
				file.nlink === 1 &&
				!(file.mode & 0o077) &&
				file.size > 0 &&
				file.size <= 2 * 1024 * 1024,
		);
		const bytes = Buffer.alloc(file.size + 1);
		assert(readSync(fd, bytes) === file.size);
		const raw = bytes.toString("utf8", 0, file.size);
		const row = JSON.parse(raw);
		assert(JSON.stringify(row) === raw && Buffer.byteLength(raw) === file.size);
		const current = lstatSync(path);
		assert(
			current.dev === file.dev &&
				current.ino === file.ino &&
				current.ctimeMs === file.ctimeMs,
		);
		return {
			row,
			pin: commitment([path, file.dev, file.ino, file.ctimeMs, hash(raw)]),
		};
	} finally {
		closeSync(fd);
	}
}

// Compare only what was actually observed. A terminal fact cannot be
// replaced by a later answer, and an unknown is never a progress state.
function advances(from, to) {
	if (from === to) return true;
	if (from === "in_progress") return to === "success";
	if (!["requested", "waiting", "pending", "queued"].includes(from))
		return false;
	return (
		["in_progress", "success", "skipped"].includes(to) ||
		(to === "queued" && from !== "queued") ||
		(from === "requested" && ["waiting", "pending"].includes(to))
	);
}

function checkSteps(before, after, complete) {
	assert(
		Array.isArray(before) &&
			Array.isArray(after) &&
			before.length <= after.length,
	);
	if (complete) return assert.deepEqual(before, after);
	for (const [index, step] of before.entries()) {
		const next = after[index];
		assert(advances(step.status, next.status));
		assert.deepEqual(step, { ...next, status: step.status });
	}
}

// Pages need not have the same order. A visible job must keep both ids
// (name and number) and every already reported step, including its result.
function checkJobs(before, after, complete = false) {
	assert(Array.isArray(before) && Array.isArray(after));
	const remaining = new Map(after.map((job) => [job.job, job]));
	assert(remaining.size === after.length);
	for (const row of before) {
		const next = remaining.get(row.job);
		assert(
			next && remaining.delete(row.job) && advances(row.status, next.status),
		);
		const ended = ["success", "skipped"].includes(row.status);
		if (complete) assert(ended);
		if (next.steps) checkSteps(row.steps, next.steps, ended);
		assert.deepEqual(row, {
			job: next.job,
			name: next.name,
			status: row.status,
			...(next.steps && { steps: row.steps }),
		});
	}
	if (complete) assert(!remaining.size);
}

function checkPair(pair, child, at, proof) {
	assert(
		positive(pair.workflow) &&
			typeof pair.head === "string" &&
			sha.test(pair.head),
	);
	const created = Date.parse(pair.created);
	const current = Date.parse(pair.currentCreated);
	assert(
		typeof pair.created === "string" &&
			typeof pair.currentCreated === "string" &&
			positive(current) &&
			current <= created &&
			created <= at,
	);
	// A rerun can have an attempt timestamp later than the run's creation.
	if (child.attempt === 1) assert(pair.created === pair.currentCreated);
	if (!proof) return;
	const route = "actions/runs/" + child.id;
	const attempt = route + "/attempts/" + child.attempt;
	for (const [key, time] of [
		[route, pair.currentCreated],
		[attempt, pair.created],
	]) {
		for (const original of proof.get(key))
			assert(
				original.id === child.id &&
					original.run_attempt === child.attempt &&
					original.workflow_id === pair.workflow &&
					original.head_sha === pair.head &&
					original.created_at === time,
			);
	}
}

function completedJobs(jobs) {
	return jobs.map(({ id, name, status, conclusion }) => {
		assert(status === "completed");
		return { job: id, name, status: conclusion };
	});
}

function selectedJobs(proof, child) {
	const route = "actions/runs/" + child.id + "/attempts/" + child.attempt;
	const replies = proof.get(route + "/jobs?per_page=100");
	const jobs = replies[0].flatMap((page) => page.jobs);
	// Prepare is read for both the plan and its completion time. A later
	// page cannot replace an earlier, contradictory job.
	for (const pages of replies.slice(1)) {
		const current = pages.flatMap((page) => page.jobs);
		checkJobs(completedJobs(jobs), completedJobs(current), true);
	}
	return jobs;
}

function checkImages(rows, names, states) {
	assert(Array.isArray(rows) && rows.length === names.length);
	assert.deepEqual(new Set(rows.map((row) => row.name)), new Set(names));
	for (const row of rows) {
		assert(states.includes(row.status));
		assert.deepEqual(row, { name: row.name, status: row.status });
	}
}

function checkMirror(row, names, resolved, proof) {
	const { prepare, mirror, evidence, at } = row;
	if (mirror === "unknown") {
		assert(
			!resolved &&
				evidence.automatic === "empty" &&
				!evidence.mirror &&
				evidence.receipt === "unread",
		);
		return;
	}
	const { id, attempt, status, job, images } = mirror;
	assert(
		positive(id) &&
			id !== row.id &&
			id !== prepare.id &&
			positive(attempt) &&
			positive(job) &&
			advances(status, "success"),
	);
	assert.deepEqual(mirror, { id, attempt, status, job, images });
	if (resolved) assert(status === "success");
	if (proof) {
		const selected = proof.get("selection");
		assert(id === selected.mirrorRun && attempt === selected.mirrorAttempt);
		const final = selectedJobs(proof, mirror);
		assert(final.length === 1 && final[0].id === job);
	}
	if (evidence) {
		assert(evidence.automatic === "unique");
		const pair = evidence.mirror;
		const {
			head,
			workflow,
			created,
			currentCreated,
			listedCreated,
			listedStatus,
			steps,
		} = pair;
		assert.deepEqual(pair, {
			head,
			workflow,
			created,
			currentCreated,
			listedCreated,
			listedStatus,
			job: pair.job,
			steps,
		});
		checkPair(pair, mirror, at, proof);
		assert(
			listedCreated === currentCreated &&
				Date.parse(currentCreated) >= Date.parse(evidence.prepare.created) &&
				advances(listedStatus, status) &&
				advances(pair.job, "success"),
		);
		assert(Array.isArray(steps) && steps.length === 2);
		const [copy, upload] = steps;
		for (const step of steps) {
			assert(advances(step.status, "success"));
			assert.deepEqual(step, {
				...(positive(step.number) && { number: step.number }),
				status: step.status,
			});
		}
		if (copy.number && upload.number) assert(copy.number < upload.number);
		if (status === "success") assert(pair.job === "success");
		if (pair.job === "success") assert(upload.status === "success");
		if (["in_progress", "success"].includes(upload.status))
			assert(copy.status === "success");
		if (["in_progress", "success"].includes(copy.status))
			assert(["in_progress", "success"].includes(pair.job));
		if (proof) {
			const actual = mirrorSteps(selectedJobs(proof, mirror)[0]);
			assert(
				Array.isArray(actual) &&
					actual.every((step) => step.status === "success"),
			);
			checkSteps(steps, actual, false);
		}
		if (upload.status !== "success") {
			assert(evidence.receipt === "unread" && images === "unknown");
			return;
		}
		const receipt = evidence.receipt;
		assert(
			positive(receipt.id) &&
				typeof receipt.digest === "string" &&
				/^sha256:[a-f0-9]{64}$/.test(receipt.digest),
		);
		assert.deepEqual(receipt, { id: receipt.id, digest: receipt.digest });
		if (proof) assert.deepEqual(proof.get("mirror"), { ...receipt, images });
	}
	checkImages(images, names, ["copied", "present"]);
	if (proof) assert.deepEqual(images, proof.get("mirror").images);
}

// The parent receipt is uploaded before Resolve starts. Never infer that
// it wasn't due solely from the absence of the receipt itself.
function checkChildren(row, proof) {
	const { evidence, prepare, mirror, at } = row;
	const parent = row.jobs.find((job) => job.name === "prepare");
	const done = (name) =>
		parent?.steps.some(
			(step) => step.name === name && step.status === "success",
		);
	const resolved =
		row.current.status === "success" ||
		parent?.status === "success" ||
		done("Resolve preview images") ||
		done("Upload resolved preview release") ||
		row.jobs.some((job) =>
			[
				"candidate / candidate",
				"write / publish_inputs",
				"write / ensure_images",
				"write / apply",
			].includes(job.name),
		);
	if (prepare === "unknown") {
		assert(
			!resolved &&
				!done("Upload parent source receipt") &&
				!parent?.steps.some(
					(step) =>
						step.name === "Resolve preview images" &&
						step.status === "in_progress",
				) &&
				evidence.parent === "empty" &&
				!evidence.prepare &&
				evidence.plan === "unread" &&
				evidence.automatic === "unread" &&
				!evidence.mirror &&
				evidence.receipt === "unread" &&
				mirror === "unknown",
		);
		return;
	}
	const {
		id,
		artifactId,
		digest,
		origin,
		attempt,
		status,
		jobs,
		images,
		plan,
	} = prepare;
	assert.deepEqual(prepare, {
		id,
		attempt,
		origin,
		status,
		artifactId,
		digest,
		jobs,
		images,
		plan,
	});
	assert(
		positive(id) &&
			id !== row.id &&
			positive(artifactId) &&
			typeof digest === "string" &&
			/^sha256:[a-f0-9]{64}$/.test(digest) &&
			positive(attempt) &&
			(origin === "reused" || (origin === "dispatched" && attempt === 1)) &&
			advances(status, "success"),
	);
	if (resolved) assert(status === "success");
	const { previewImageNames } = createRequire(import.meta.url)(
		"../../deploy/release/image-mirror.ts",
	);
	const names = new Set([
		"plan",
		"registry_target",
		...previewImageNames.map((name) => "build (" + name + ")"),
	]);
	assert(
		Array.isArray(jobs) &&
			new Set(jobs.map((job) => job.job)).size === jobs.length,
	);
	for (const job of jobs) {
		assert(
			positive(job.job) &&
				names.delete(job.name) &&
				advances(job.status, "success"),
		);
		assert.deepEqual(job, { job: job.job, name: job.name, status: job.status });
		if (status === "success") assert(job.status === "success");
	}
	if (attempt === 1 && status === "success") assert(!names.size);
	if (attempt === 1) {
		const succeeded = (name) =>
			jobs.some((job) => job.name === name && job.status === "success");
		for (const job of jobs) {
			if (!["success", "in_progress"].includes(job.status)) continue;
			if (job.name !== "plan") assert(succeeded("plan"));
			if (job.name.startsWith("build (")) assert(succeeded("registry_target"));
		}
	}
	if (proof) {
		const selected = proof.get("selection");
		assert(id === selected.id && attempt === selected.release.source.attempt);
		assert.deepEqual(proof.get("parent"), {
			id: artifactId,
			digest,
			origin,
			previousRun: preparedRun,
		});
		const final = selectedJobs(proof, prepare);
		checkJobs(jobs, completedJobs(final), status === "success");
	}
	if (evidence) {
		const pair = evidence.prepare;
		assert(evidence.parent === "unique");
		const { head, workflow, created, currentCreated } = pair;
		assert.deepEqual(pair, {
			head,
			workflow,
			created,
			currentCreated,
			jobs: jobs.length,
		});
		checkPair(pair, prepare, at, proof);
		if (origin === "dispatched")
			assert(Date.parse(created) >= Date.parse(evidence.created));
		if (proof) assert(head === proof.get("selection").prepareHeadSha);
	}
	if (status !== "success") {
		assert(
			plan === "unknown" &&
				images === "unknown" &&
				mirror === "unknown" &&
				evidence.plan === "unread" &&
				evidence.automatic === "unread" &&
				!evidence.mirror &&
				evidence.receipt === "unread",
		);
		return;
	}
	assert(plan === "verified");
	checkImages(images, previewImageNames, ["present", "published"]);
	if (evidence)
		assert(
			typeof evidence.plan === "string" && /^[0-9a-f]{64}$/.test(evidence.plan),
		);
	if (proof) {
		const actual = proof.get("plan");
		if (evidence) assert(evidence.plan === planFingerprint(actual.originals));
		assert.deepEqual(images, actual.images);
	}
	checkMirror(row, previewImageNames, resolved, proof);
}

function checkInstallReadback(row, ticket, run, deployment, now, proof) {
	const { at, jobs, prepare, mirror, evidence, original, current } = row;
	const completed = Date.parse(run.updated_at);
	assert(positive(at) && at <= now);
	const terminal = original === "success";
	assert(
		advances(original, current.status) && advances(current.status, "success"),
	);
	const writer =
		Array.isArray(jobs) && jobs.some((job) => job.name === "write / apply");
	const unread = evidence && Object.hasOwn(evidence, "apply");
	if (unread) {
		assert(writer && !terminal);
		const pending = pendingInstallApply(jobs);
		assert(pending);
		assert.deepEqual(evidence.apply, { ...pending, log: "unread" });
	}
	const needsReport = writer && !unread;
	assert.deepEqual(row, {
		ticket,
		at,
		id: run.id,
		cancellation: "not-requested",
		attempt: 1,
		current: { attempt: 1, status: current.status },
		original,
		terminal,
		jobs,
		helm: "unknown",
		controller: "unknown",
		authorization: "unknown",
		materials: "unknown",
		model: "unknown",
		billing: "unknown",
		prepare,
		mirror,
		...(needsReport && {
			writerReported: {
				revision: deployment.receipt.revision,
				passed: true,
				stage: "install",
			},
		}),
		...(evidence && { evidence }),
	});
	if (!evidence) {
		// Old double-success observations have a terminal comparison. An old
		// non-terminal record cannot distinguish a mismatched creation time.
		assert(terminal && at >= completed);
	} else {
		const { firstAt, currentAt, parent, plan, automatic, receipt } = evidence;
		assert.deepEqual(evidence, {
			assigned: true,
			workflow: run.workflow_id,
			created: run.created_at,
			currentCreated: run.created_at,
			firstAt,
			currentAt,
			parent,
			plan,
			automatic,
			receipt,
			...(evidence.prepare && { prepare: evidence.prepare }),
			...(evidence.mirror && { mirror: evidence.mirror }),
			...(unread && { apply: evidence.apply }),
			...(needsReport && {
				configuration: deployment.receipt.p3.configuration,
			}),
		});
		assert(
			positive(firstAt) &&
				positive(currentAt) &&
				firstAt >= Date.parse(run.created_at) &&
				firstAt <= currentAt &&
				currentAt <= at &&
				(terminal ? firstAt >= completed : firstAt <= completed) &&
				(current.status === "success"
					? currentAt >= completed
					: at <= completed),
		);
	}
	checkJobs(jobs, jobPrefix(deployment.jobs), terminal);
	if (!["success", "in_progress"].includes(current.status)) {
		assert(
			!writer &&
				jobs.every(
					(job) =>
						!["success", "in_progress"].includes(job.status) &&
						job.steps.length === 0,
				),
		);
	}
	checkChildren(row, proof);
}

function checkProgress(before, after) {
	// Neither UUID order nor local file times establish order. Concurrent
	// observations that cannot be ordered must agree on all known facts.
	if (before.at === after.at) return assert.deepEqual(before, after);
	if (before.evidence) assert(after.evidence);
	assert(before.at <= (after.evidence?.firstAt ?? after.at));
	assert(advances(before.current.status, after.original));
	checkJobs(before.jobs, after.jobs);
	// The log may already have reported a result while its job was running.
	// A later page cannot turn that report back into an unstarted command.
	if (before.writerReported) {
		assert.deepEqual(after.writerReported, before.writerReported);
		if (before.evidence)
			assert(after.evidence.configuration === before.evidence.configuration);
	}
	if (before.prepare === "unknown") return;
	const p = before.prepare;
	const next = after.prepare;
	assert(
		p.id === next.id &&
			p.attempt === next.attempt &&
			p.origin === next.origin &&
			p.artifactId === next.artifactId &&
			p.digest === next.digest &&
			advances(p.status, next.status),
	);
	checkJobs(p.jobs, next.jobs);
	const a = before.evidence;
	const b = after.evidence;
	if (a && b) {
		assert.deepEqual({ ...a.prepare, jobs: next.jobs.length }, b.prepare);
		if (p.plan === "verified") assert(a.plan === b.plan);
	}
	if (p.plan === "verified") assert.deepEqual(p.images, next.images);
	if (before.mirror === "unknown") return;
	const m = before.mirror;
	const last = after.mirror;
	assert(
		m.id === last.id &&
			m.attempt === last.attempt &&
			m.job === last.job &&
			advances(m.status, last.status),
	);
	if (m.images !== "unknown") assert.deepEqual(m.images, last.images);
	if (a && b) {
		assert(
			advances(a.mirror.job, b.mirror.job) &&
				advances(m.status, b.mirror.listedStatus),
		);
		checkSteps(a.mirror.steps, b.mirror.steps, false);
		assert.deepEqual(
			{
				...a.mirror,
				job: b.mirror.job,
				listedStatus: b.mirror.listedStatus,
				steps: b.mirror.steps,
			},
			b.mirror,
		);
		if (m.images !== "unknown") assert.deepEqual(a.receipt, b.receipt);
	}
}

function checkInstalledLedger(dir, ledger, run, deployment, seen, now, proof) {
	checkDirectory(dir);
	const entries = new Set(readdirSync(dir));
	const current = new Set();
	for (const [name, text] of ledger) {
		assert(entries.delete(name) && readMarker(join(dir, name)) === text);
		current.add(commitment([name, text]));
	}
	const ticket = hash(
		JSON.stringify({
			id: run.id,
			attempt: 1,
			submission: hash(ledger.get("submit.deploy")),
		}),
	);
	// The selector reads the same parent again. It cannot identify a
	// different execution or a different Apply job as this observation.
	if (proof && entries.size) {
		const route = "actions/runs/" + run.id;
		for (const path of [route, route + "/attempts/1"]) {
			for (const selected of proof.get(path))
				assert(
					selected.head_sha === run.head_sha &&
						selected.workflow_id === run.workflow_id &&
						selected.created_at === run.created_at &&
						selected.run_started_at === run.run_started_at,
				);
		}
		const jobs = selectedJobs(proof, { id: run.id, attempt: 1 });
		checkJobs(jobPrefix(deployment.jobs), jobPrefix(jobs), true);
	}
	const submitted = JSON.parse(ledger.get("submit.deploy")).at;
	const observations = [];
	for (const name of entries) {
		const match =
			/^readback\.([1-9]\d*)\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.exec(
				name,
			);
		assert(match && match[1] === String(run.id));
		const { row, pin } = installedReadback(join(dir, name));
		assert((row.evidence?.firstAt ?? row.at) >= submitted);
		checkInstallReadback(row, ticket, run, deployment, now, proof);
		observations.push({ row, known: seen.has(pin) });
		current.add(pin);
	}
	observations.sort(
		(a, b) => a.row.at - b.row.at || Number(b.known) - Number(a.known),
	);
	for (let i = 1; i < observations.length; i++) {
		const previous = observations[i - 1];
		const next = observations[i];
		assert(previous.known || !next.known);
		checkProgress(previous.row, next.row);
	}
	// A previous observation can only veto a changed or missing original.
	// Every pass independently authenticates every entry, including additions.
	for (const pin of seen) assert(current.has(pin));
	for (const pin of current) seen.add(pin);
}

// The installer cannot select an Actions number, supply a success flag or
// obtain the submitter. Resolve the original worker and its durable response
// here. Only this reader has access to the assignment, ledger and Apply log.
export function readP3InstalledApply(seen = new Set()) {
	try {
		const dir = join(userInfo().homedir, folder);
		// This probe can only require the stronger path. No file, including
		// an interrupted reservation, grants access to later stages.
		if (!lstatSync(dir, { throwIfNoEntry: false })) return;
		checkDirectory(dir);
		if (
			!readdirSync(dir).some((name) =>
				/^(?:deploy\.|readback\.|(?:submit|response)\.deploy(?:\.|$))/.test(
					name,
				),
			)
		)
			return;
		const live = localSources();
		const { get, thread, root } = scope(live);
		const caller = readP3Caller(live, thread, root);
		const executor = mainHead(get);
		const ledger = new Map();
		function original(name) {
			const text = readMarker(join(dir, name));
			ledger.set(name, text);
			return text;
		}
		const text = original("deploy.intent");
		const intent = JSON.parse(text);
		const id = Number(original("deploy.run"));
		assert(
			sha.test(intent.head) &&
				positive(intent.at) &&
				positive(id) &&
				id > preparedRun &&
				findReceipt(dir, id) === "deploy",
		);
		original("submit.deploy");
		original("response.deploy");
		const submitted = receipt(dir, "deploy", id, intent);
		const actor = live.github("user").id;
		assert(positive(actor));

		// Check the old grant at the two recorded instants only. Its end is
		// never a deadline or a start for a new post-install operation.
		const review = installation(get, intent.head, caller, "reserve", intent.at);
		review.check("reserve", intent.at, caller.expiresAt);
		review.check("deploy", submitted, caller.expiresAt);
		const history = reviewedPermit(get, intent.head, caller, [recoveryHead]);
		assert(history.merge === originalHead && history.number === 6060);
		const writes = writeQueue(get, history.start);
		assert(writes.length === historicalPairs.size + 1);
		const prior = new Map();
		const now = live.now();
		let previous = history.start;
		for (const [number, [stem, head]] of historicalPairs) {
			const raw = original(`${stem}.intent`);
			const response = original(`${stem}.run`);
			const request = JSON.parse(raw);
			const listed = writes.find((row) => row.id === number);
			assert(
				response === `${number}\n` &&
					request.head === head &&
					request.step === (number === preparedRun ? steps[1] : steps[0]) &&
					request.at >= previous &&
					raw ===
						JSON.stringify({
							step: request.step,
							...(stem === recoveryStem && {
								previousRun: originalRun,
								previousAttempt: 1,
							}),
							merge: originalHead,
							head,
							actorDigest: actorDigest(actor),
							at: request.at,
						}),
			);
			checkTime(request.at, history.start);
			checkRun(
				listed,
				number,
				request,
				actor,
				number === originalRun ? "failure" : "success",
				now,
			);
			previous = Date.parse(listed.updated_at);
			prior.set(`${stem}.intent`, raw);
			prior.set(`${stem}.run`, response);
		}
		assert(
			intent.at >= previous &&
				submitted <= now &&
				text ===
					JSON.stringify(
						intentFor(
							{ step: "deploy" },
							caller,
							intent.head,
							review.scope,
							actor,
							preparedRun,
							intent.at,
							commitment([history, ...prior]),
						),
					),
		);
		const route = `actions/runs/${id}`;
		const run = get(route);
		const attempt = get(`${route}/attempts/1`);
		const listed = writes.find((row) => row.id === id);
		for (const row of [run, attempt, listed]) {
			checkRun(row, id, { ...intent, at: submitted }, actor, "success", now);
			assert(
				positive(row.workflow_id) &&
					row.workflow_id === run.workflow_id &&
					row.triggering_actor.id === actor &&
					row.created_at === run.created_at &&
					row.updated_at === run.updated_at,
			);
		}
		assert(
			attempt.run_started_at === run.run_started_at &&
				Date.parse(run.run_started_at) >= Date.parse(run.created_at) &&
				Date.parse(run.run_started_at) <= Date.parse(run.updated_at) &&
				writes.every((row) => row.workflow_id === run.workflow_id),
		);
		const deployment = confirmedDeployment(get, run, "install", live);
		const deployed = deployment.receipt;
		assert(
			deployed.p3.previousRun === preparedRun &&
				deployed.p3.validUntil === undefined,
		);
		let selection;
		function checkAssignment() {
			try {
				checkInstalledLedger(
					dir,
					ledger,
					run,
					deployment,
					seen,
					live.now(),
					selection,
				);
				assert.deepEqual(readP3Caller(live, thread, root), caller);
			} catch {
				throw new Error("PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
			}
		}
		function checkCurrent() {
			try {
				checkIdle(get);
				assert.deepEqual(writeQueue(get, history.start), writes);
				assert(mainHead(get) === executor && live.github("user").id === actor);
			} catch {
				throw new Error("PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
			}
			checkAssignment();
		}
		checkAssignment();
		const facts = Object.freeze({
			sourceSha: source,
			taskId: caller.taskId,
			run: id,
			attempt: 1,
			executorSha: run.head_sha,
			completedAt: Date.parse(run.updated_at),
			revision: deployed.revision,
			configurationSha256: deployed.p3.configuration,
			configurationVersion: review.scope.configurationVersion,
			materialVersion: review.scope.materialVersion,
			reviewId: review.scope.reviewId,
			reviewBlob: review.scope.blob,
			...(review.scope.creation && {
				creation: review.scope.creation,
				interruption: review.scope.interruption,
			}),
			installationSha256: review.scope.installationSha256,
			namespaceUidSha256: review.scope.namespaceUidSha256,
			bindingSha256: caller.bindingSha256,
			start: caller.start,
			expiresAt: caller.expiresAt,
		});
		// Selection consumes the verified previous number and current protected
		// head. The installed executor is allowed to be an ancestor of it.
		async function select(stage) {
			assert(stage === "ordinary" || stage === "codex");
			const proof = new Map();
			assert((await live.p3Reuse(executor, id, stage, proof)) === true);
			selection = proof;
			checkCurrent();
		}
		return Object.freeze({
			facts,
			executor,
			select,
			checkCurrent,
			checkAssignment,
		});
	} catch {
		throw new Error("PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID");
	}
}

function authorizeInstall(context, caller, head, reserved) {
	const { live, root, thread, get, dir } = context;
	const action = reserved ? "deploy" : "reserve";
	const code = checkRecoveryHead(get, head, true);
	// Both reviews check the same immutable history at this exact commit.
	// Share only that response. The independent reread below uses get directly.
	const historyPath = permitHistoryPath(head);
	let history;
	function firstRound(path) {
		if (path !== historyPath) return get(path);
		history ??= get(path);
		return history;
	}
	const review = installation(firstRound, head, caller, action, live.now());
	const historical = reviewedPermit(firstRound, head, caller, [recoveryHead]);
	assert(historical.merge === originalHead && historical.number === 6060);
	checkApplication(get);
	const actor = live.github("user").id;
	assert(positive(actor));
	const request = { step: "deploy" };
	const { originals, writes, namespaceRun } = priorSteps(
		get,
		dir,
		request,
		historical,
		actor,
		live,
		head,
		reserved,
		review.scope,
	);
	assert(namespaceRun === preparedRun && originals.size === 6);
	const prior = commitment([historical, ...originals]);
	const intent = (at) =>
		JSON.stringify(
			intentFor(
				request,
				caller,
				head,
				review.scope,
				actor,
				namespaceRun,
				at,
				prior,
			),
		);
	const file = join(dir, "deploy.intent");
	const at = reserved ? JSON.parse(readMarker(file)).at : undefined;
	if (reserved) {
		review.check("reserve", at, caller.expiresAt);
		originals.set("deploy.intent", intent(at));
	}
	function finalTime(current, claim) {
		checkIdle(get);
		assert.deepEqual(writeQueue(get, historical.start), writes);
		assert(mainHead(get) === head && live.github("user").id === actor);
		assert.deepEqual(readP3Caller(live, thread, root), caller);
		checkPrograms(root, code);
		checkLedger(dir, originals, claim);
		const now = live.now();
		assert(!reserved || at <= now);
		current.check(action, now, caller.expiresAt);
		return now;
	}
	function reread() {
		const current = installation(get, head, caller, action, live.now());
		assert.deepEqual(current.scope, review.scope);
		return current;
	}
	const verifiedAt = finalTime(reserved ? review : reread());
	if (!reserved) {
		const text = intent(verifiedAt);
		assert(Buffer.byteLength(text) <= 512);
		writeFileSync(file, text, exclusive);
		return;
	}
	return {
		check() {
			const submission = join(dir, "submit.deploy");
			// Do not consume the claim if even the next read cannot start.
			// Expiry during the independent reads still leaves the claim in place.
			live.readTimeout();
			const fd = openSync(submission, "wx", 0o600);
			try {
				const current = reread();
				const now = finalTime(current, fd);
				assert(now >= verifiedAt);
				const text = JSON.stringify({
					stem: "deploy",
					intent: hash(intent(at)),
					at: now,
				});
				writeFileSync(fd, text);
				fsyncSync(fd);
				originals.set("submit.deploy", text);
				checkLedger(dir, originals);
				const sent = live.now();
				assert(sent >= now);
				current.check(action, sent, caller.expiresAt);
				return hash(text);
			} finally {
				closeSync(fd);
			}
		},
	};
}

// The hook exclusively reserves the step. The local submitter independently
// repeats all checks against the same reservation, including reuse and order.
async function authorize(context, { request, stem }, reserved) {
	const { live, thread, root, dir, get } = context;
	const caller = readP3Caller(live, thread, root);
	const head = mainHead(get);
	if (live.now() >= deadline) {
		assert(stem === "deploy" && !request.stage && !request.recovery);
		return authorizeInstall(context, caller, head, reserved);
	}
	const permit = reviewedPermit(get, head, caller);
	checkTime(live.now(), permit.start);
	checkApplication(get);
	const actor = live.github("user").id;
	assert(positive(actor));
	const checkPrior = () =>
		priorSteps(get, dir, request, permit, actor, live, head, reserved);
	const prior = checkPrior();
	if (request.stage) {
		assert(
			(await live.p3Reuse(head, request.previousRun, request.stage)) === true,
		);
		assert.deepEqual(checkPrior(), prior);
	}
	function lastCheck() {
		assert(mainHead(get) === head && live.github("user").id === actor);
		assert.deepEqual(readP3Caller(live, thread, root), caller);
		const at = live.now();
		checkTime(at, permit.start);
		if (request.stage === "codex") assert(at < prior.validUntil);
		return at;
	}
	const now = lastCheck();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	checkOpen(dir, stem);
	assert(absent(dir, `submit.${stem}`));
	if (permit.merge === originalHead) {
		if (request.stage) precedingDeployments(dir, request, reserved);
		else
			assert(
				!readdirSync(dir).some(
					(name) =>
						name.startsWith("deploy.") &&
						!(reserved && name === `${stem}.intent`),
				),
			);
		for (const later of steps.slice(steps.indexOf(request.step) + 1))
			requireUnused(dir, later);
	}
	const file = join(dir, `${stem}.intent`);
	const at = reserved ? JSON.parse(readMarker(file)).at : now;
	assert(Number.isSafeInteger(at) && at >= permit.start && at <= now);
	const text = JSON.stringify(
		intentFor(request, caller, head, permit, actor, prior.namespaceRun, at),
	);
	if (!reserved) {
		writeFileSync(file, text, exclusive);
		return;
	}
	assert(readMarker(file) === text);
	const submitted = JSON.stringify({ stem, intent: hash(text), at: now });
	const submission = join(dir, `submit.${stem}`);
	writeFileSync(submission, submitted, exclusive);
	return {
		check() {
			assert.deepEqual(reviewedPermit(get, head, caller), permit);
			assert(lastCheck() >= now);
			checkOpen(dir, stem);
			assert(readMarker(file) === text && readMarker(submission) === submitted);
			return hash(submitted);
		},
	};
}

function receipt(dir, stem, id, intent, original) {
	const raw = readMarker(join(dir, `submit.${stem}`));
	const submit = JSON.parse(raw);
	const submission = hash(raw);
	assert(
		(!original || original.submission === submission) &&
			submit.stem === stem &&
			readMarker(join(dir, `${stem}.intent`)) === JSON.stringify(intent) &&
			submit.intent === hash(JSON.stringify(intent)) &&
			Number.isSafeInteger(submit.at) &&
			submit.at >= intent.at &&
			readMarker(join(dir, `response.${stem}`)) ===
				JSON.stringify({ submission, workflow_run_id: id }) &&
			((original?.unnumbered && absent(dir, `${stem}.run`)) ||
				readMarker(join(dir, `${stem}.run`)) === `${id}\n`),
	);
	return submit.at;
}

function findReceipt(dir, id, unnumbered = false) {
	let reply;
	let number;
	for (const file of readdirSync(dir)) {
		if (file.startsWith("response.")) {
			const response = JSON.parse(readMarker(join(dir, file)));
			if (response.workflow_run_id === id) {
				assert(reply === undefined);
				reply = file.slice("response.".length);
			}
		}
		if (!file.endsWith(".run")) continue;
		const stem = file.slice(0, -4);
		const raw = readMarker(join(dir, file));
		assert(
			stepFor(stem) && positive(Number(raw)) && raw === `${Number(raw)}\n`,
		);
		if (raw === `${id}\n`) {
			assert(number === undefined);
			number = stem;
		}
	}
	// A step may reconcile its sole durable reply before the number lands.
	// It still cannot share that id with a different reply or number.
	assert(reply && (number === reply || (unnumbered && number === undefined)));
	return reply;
}

// A deleted permit is a positive withdrawal signal. A failed read, changed
// file, expired clock or newly claimed task is not cancellation authority.
function removed(get, merge, path) {
	const head = mainHead(get);
	const history = get(`commits?sha=${head}&path=${path}&per_page=2`);
	if (
		history.length !== 2 ||
		history[1].sha !== merge ||
		!sha.test(history[0].sha)
	)
		return false;
	const commit = get(`commits/${history[0].sha}`);
	return (
		commit.sha === history[0].sha &&
		commit.files.filter(
			(file) => file.filename === path && file.status === "removed",
		).length === 1 &&
		mainHead(get) === head
	);
}

function ownerOf({ live, thread, root, dir, get }, command) {
	checkDirectory(dir);
	const stem = command.stem ?? findReceipt(dir, command.id);
	const request = stepFor(stem);
	assert(request);
	const raw = readMarker(join(dir, `${stem}.intent`));
	const intent = JSON.parse(raw);
	assert(sha.test(intent.head) && Number.isSafeInteger(intent.at));
	const owner = readP3Owner(live, thread, root, intent.taskId);
	// Only these two protected timestamps authorize a historical comparison.
	// The current time, branch or a subsequently reviewed grant cannot renew it.
	const remaining = intent.at >= deadline;
	if (remaining) assert(stem === "deploy");
	const review = remaining
		? installation(get, intent.head, owner, "reserve", intent.at)
		: undefined;
	const permit = review?.scope ?? reviewedPermit(get, intent.head, owner);
	if (review) {
		// The old originals were compared by both writers. Closeout is bound
		// to their recorded commitment and cannot consume another reservation.
		assert(
			typeof intent.prior === "string" && /^[\w-]{43}$/.test(intent.prior),
		);
		review.check("reserve", intent.at, intent.until);
	} else checkTime(intent.at, permit.start);
	const actor = live.github("user").id;
	assert(positive(actor));
	const namespaceRun =
		stem === "deploy"
			? Number(readMarker(join(dir, "prepare-namespace.run")))
			: undefined;
	if (stem === "deploy") assert(positive(namespaceRun));
	if (remaining) assert(namespaceRun === preparedRun);
	assert(
		raw ===
			JSON.stringify(
				intentFor(
					request,
					{ ...owner, expiresAt: intent.until },
					intent.head,
					permit,
					actor,
					namespaceRun,
					intent.at,
					intent.prior,
				),
			),
	);
	// The response may have been flushed just before the process lost its
	// numeric marker. Only reconcile may read that original response alone.
	const unnumbered = command.stem !== undefined && absent(dir, `${stem}.run`);
	if (unnumbered && absent(dir, `response.${stem}`)) return { stem };
	const response = JSON.parse(readMarker(join(dir, `response.${stem}`)));
	const id = response.workflow_run_id;
	const original = { submission: response.submission, unnumbered };
	assert(
		positive(id) &&
			(command.id === undefined || id === command.id) &&
			!historicalPairs.has(id) &&
			findReceipt(dir, id, unnumbered) === stem,
	);
	if (request.previousRun) assert(id > request.previousRun);
	if (namespaceRun) assert(id > namespaceRun);
	const at = receipt(dir, stem, id, intent, original);
	if (review) review.check("deploy", at, intent.until);
	else checkTime(at, permit.start);
	assert(at <= live.now());
	const approval = review?.scope.interruption
		? measurementPath
		: remaining
			? remainingPath
			: permitPath;
	const revoked =
		owner.revokedAt !== null
			? owner.revokedAt >= Math.floor(at / 1000) * 1000 &&
				owner.revokedAt <= live.now()
			: command.action === "cancel" && removed(get, permit.merge, approval);
	return {
		id,
		stem,
		intent,
		assignment: owner,
		original,
		at,
		actor,
		revoked,
		repo,
		source,
		browserDeclarationSha256,
	};
}

export async function admitP3Command(payload, sources, root = payload.cwd) {
	try {
		if (!workerCallback(payload) || payload.cwd !== root) return false;
		const command = parseCommand(payload.tool_input.command);
		if (!command) return false;
		const context = scope(sources ?? localSources(), payload);
		if (command.action === "submit") await authorize(context, command, false);
		else {
			const owner = ownerOf(context, command);
			if (command.action === "cancel") assert(owner.revoked);
		}
		return true;
	} catch {
		// Keep denial local even if the generic hook catches internal errors.
		return false;
	}
}

// This transport is private to the authorized CLI. Neither the hook nor a
// caller-supplied adapter can request an arbitrary write or supply the run id.
function post({ gh, env, home }, path, flags) {
	return execFileSync(
		gh,
		[
			"api",
			"--hostname",
			"github.com",
			"--method",
			"POST",
			"-H",
			"X-GitHub-Api-Version: 2026-03-10",
			...flags,
			`repos/${repo}/actions/${path}`,
		],
		{
			cwd: home,
			env,
			encoding: "utf8",
			timeout: 10_000,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer: 64 * 1024,
		},
	);
}

function cancelOnce(live, id) {
	let response;
	try {
		response = post(live, `runs/${id}/cancel`, ["--include"]);
	} catch (error) {
		response = error.stdout;
	}
	const status = /^HTTP\/\d(?:\.\d)? (\d{3})\b/.exec(response ?? "")?.[1];
	return status === "202"
		? "accepted"
		: status === "409"
			? "conflict"
			: status && Number(status) >= 400
				? "refused"
				: "unknown";
}

async function closeout(context, command, owner = ownerOf(context, command)) {
	const { dir, get, live } = context;
	if (owner.id === undefined)
		return { stem: owner.stem, submission: "unconfirmed" };
	const { id } = owner;
	if (command.action === "cancel") assert(owner.revoked);
	const claim = join(dir, `cancel.${id}.intent`);
	const outcome = join(dir, `cancel.${id}.result`);
	let cancellation = absent(dir, `cancel.${id}.intent`)
		? "not-requested"
		: "unknown";
	const ticket = JSON.stringify({
		id,
		attempt: 1,
		submission: owner.original.submission,
	});
	const verifyReceipt = () => {
		const { stem, intent, original } = owner;
		assert(findReceipt(dir, id, original.unnumbered) === stem);
		assert(receipt(dir, stem, id, intent, original) === owner.at);
	};
	// A remote lookup can outlive the original checkout or either binding.
	// Repeat the same ownership check before cancellation and before recording
	// a readback, including when reconcile was invoked on its own.
	const verifyOwnership = () => {
		assert(scope(live).root === context.root);
		assert.deepEqual(
			readP3Owner(live, context.thread, context.root, owner.intent.taskId),
			owner.assignment,
		);
	};
	if (command.action === "cancel" && cancellation === "not-requested") {
		try {
			// Any interruption after this point leaves the original number
			// exclusively reserved for reads, even if the POST reply was lost.
			writeFileSync(claim, ticket, exclusive);
			assert.deepEqual(ownerOf(context, command), owner);
			const active = inFlight(get, owner);
			verifyOwnership();
			checkDirectory(dir);
			assert(
				readMarker(claim) === ticket && absent(dir, `cancel.${id}.result`),
			);
			verifyReceipt();
			cancellation = active ? cancelOnce(live, id) : "not-sent";
			writeFileSync(
				outcome,
				JSON.stringify({ ticket: hash(ticket), cancellation }),
				exclusive,
			);
		} catch {
			// A lost race or reply permits only the original owner to read back.
			verifyOwnership();
		}
	}
	if (!absent(dir, `cancel.${id}.intent`)) {
		try {
			assert(readMarker(claim) === ticket);
			const recorded = JSON.parse(readMarker(outcome));
			assert(recorded.ticket === hash(ticket));
			assert(
				["not-sent", "accepted", "conflict", "refused", "unknown"].includes(
					recorded.cancellation,
				),
			);
			cancellation = recorded.cancellation;
		} catch {
			cancellation = "unknown";
		}
	}
	// Keep the additional evidence in the same exclusive local record only.
	const evidence =
		owner.intent.step === "deploy" && !owner.intent.stage
			? {
					assigned:
						owner.assignment.status === "dispatched" &&
						owner.assignment.revokedAt === null &&
						!owner.revoked,
				}
			: undefined;
	const report = await reconcileP3(get, live, owner, evidence, cancellation);
	const observation = {
		id,
		cancellation,
		...report,
		...(evidence && { evidence }),
	};
	verifyOwnership();
	checkDirectory(dir);
	try {
		verifyReceipt();
	} catch {
		// Keep the one cancellation outcome. A changed original cannot
		// support a terminal observation, even if the remote run finished.
		return { id, cancellation, terminal: false };
	}
	writeFileSync(
		join(dir, `readback.${id}.${randomUUID()}`),
		JSON.stringify({ ticket: hash(ticket), at: live.now(), ...observation }),
		exclusive,
	);
	return { id, cancellation, ...report };
}

async function submit(context, command, declaration) {
	const { live, dir } = context;
	const { stem, request } = command;
	const fields = [
		"ref=main",
		"inputs[slot]=p3",
		`inputs[command]=${request.step}`,
		"inputs[branch]=main",
		`inputs[source_sha]=${source}`,
	];
	if (request.step === "deploy")
		fields.push(`inputs[browser_declaration]=${declaration}`);
	const flags = fields.flatMap((field) => ["-f", field]);
	const { check } = await authorize(context, command, true);
	let id;
	const submission = check();
	try {
		id = JSON.parse(
			post(live, "workflows/deploy-preview.yml/dispatches", flags),
		).workflow_run_id;
		assert(positive(id));
		writeFileSync(
			join(dir, `response.${stem}`),
			JSON.stringify({ submission, workflow_run_id: id }),
			exclusive,
		);
		writeFileSync(join(dir, `${stem}.run`), `${id}\n`, exclusive);
	} catch {
		return { stem, submission: "unconfirmed" };
	}
	// A withdrawal can arrive while the one native request is in flight.
	// A later withdrawal uses the same CLI with the recorded run number.
	try {
		const cancel = { action: "cancel", id };
		const fresh = scope(localSources());
		const owner = ownerOf(fresh, cancel);
		if (owner.revoked) return await closeout(fresh, cancel, owner);
		return { id, submission: "received" };
	} catch {
		return { id, submission: "reconcile" };
	}
}

export async function runP3(args) {
	assert(args.length === 2 || args.length === 3);
	const [action, target, declaration] = args;
	const command = parseCommand(
		`${entry} ${action} ${target}` +
			(declaration === undefined ? "" : ` '${declaration}'`),
	);
	assert(
		command &&
			action === command.action &&
			target === (command.stem ?? String(command.id)),
	);
	const context = scope(localSources());
	return action === "submit"
		? submit(context, command, declaration)
		: closeout(context, command);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const probe = ["probe-review", "probe-current"].includes(process.argv[2]);
		const result = probe
			? readP3Probe(process.argv.slice(2))
			: await runP3(process.argv.slice(2));
		console.log(JSON.stringify(result));
		if (!probe && result.submission !== "received" && result.terminal !== true)
			process.exitCode = 1;
	} catch {
		console.error("P3_REQUEST_UNVERIFIED");
		process.exitCode = 1;
	}
}

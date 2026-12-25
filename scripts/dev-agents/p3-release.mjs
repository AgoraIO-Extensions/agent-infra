import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	localSources,
	readP3Caller,
	readP3Owner,
	workerCallback,
} from "./p3-caller.mjs";
import { inFlight, reconcileP3 } from "./p3-cancel.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const permitPath = ".github/p3-release-6045.json";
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
const historicalPairs = new Map([
	[originalRun, [steps[0], originalHead]],
	[51377977567, [recoveryStem, recoveryHead]],
	[51381248649, [steps[1], recoveryHead]],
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

function reviewedPermit(get, head, caller) {
	// Exactly one addition in the whole history of this single-use path.
	// Editing, deleting or restoring it cannot restart the validity window.
	const history = get(`commits?sha=${head}&path=${permitPath}&per_page=2`);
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
		`commits/${pr.head.sha}/check-runs?check_name=PR%20Gate&filter=latest`,
	);
	assert(checks.total_count === 1 && checks.check_runs.length === 1);
	const check = checks.check_runs[0];
	assert(
		check.head_sha === pr.head.sha &&
			check.name === "PR Gate" &&
			check.app.id === 15368 &&
			check.status === "completed" &&
			check.conclusion === "success",
	);
	const files = get(`pulls/${pr.number}/files?per_page=2`);
	const file = get(`contents/${permitPath}?ref=${head}`);
	assert(
		files.length === 1 &&
			files[0].filename === permitPath &&
			files[0].status === "added" &&
			file.type === "file" &&
			file.path === permitPath &&
			file.encoding === "base64" &&
			sha.test(file.sha) &&
			files[0].sha === file.sha,
	);
	const text = Buffer.from(file.content, "base64").toString("utf8");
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
	assert(text === `${JSON.stringify(expected, null, 2)}\n`);
	return {
		merge,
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

function checkSourceJobs(get, run, failed, live) {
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
				["Publish selected preview inputs", "skipped"],
				["Check the p3 private main reference", failed ? "skipped" : "success"],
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
			if (!failed) assert(live.sourceCheckPassed(job.id, run.id) === true);
		} else assert(job.conclusion === "skipped" && job.steps.length === 0);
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

function writeQueue(get, start) {
	const listing = get(
		"actions/workflows/deploy-preview.yml/runs?branch=main&event=workflow_dispatch&per_page=100&created=" +
			encodeURIComponent(
				`>=${new Date(start).toISOString().replace(".000Z", "Z")}`,
			),
	);
	assert(
		Array.isArray(listing.workflow_runs) &&
			listing.total_count === listing.workflow_runs.length &&
			listing.workflow_runs.every(
				(run) =>
					positive(run.id) &&
					/^deploy-preview \| p[1-5] \| [a-z-]+$/.test(run.display_title),
			) &&
			new Set(listing.workflow_runs.map((run) => run.id)).size ===
				listing.total_count,
	);
	return listing.workflow_runs.filter(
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
		const page = get(
			`actions/workflows/deploy-preview.yml/runs?branch=main&status=${status}&per_page=100`,
		);
		assert(
			Array.isArray(page.workflow_runs) &&
				page.workflow_runs.length === page.total_count,
		);
		for (const row of page.workflow_runs) {
			assert(
				row.status === status &&
					/^deploy-preview \| p[1-5] \| [a-z-]+$/.test(row.display_title),
			);
			assert(
				!row.display_title.startsWith("deploy-preview | p3 | ") ||
					row.display_title === "deploy-preview | p3 | status",
			);
		}
	}
}

function checkRecoveryHead(get, head) {
	assert(head !== originalHead);
	const path = "scripts/dev-agents/p3-release.mjs";
	const file = get(`contents/${path}?ref=${head}`);
	assert(
		file.type === "file" &&
			file.path === path &&
			file.encoding === "base64" &&
			Buffer.from(file.content, "base64").equals(
				readFileSync(new URL(import.meta.url)),
			),
	);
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
	return receipt;
}

// Each entry is the preceding dispatch's own exclusive reservation, native
// response and exact executor SHA. The failed check never substitutes for a
// successful check, even after the new run has completed.
function priorSteps(get, dir, request, permit, actor, live, head, reserved) {
	const index = steps.indexOf(request.step);
	const recovery = permit.merge === originalHead;
	const prior = steps.slice(0, index).map((step) => ({ step, stem: step }));
	if (recovery) {
		assert(Boolean(request.recovery) === (index === 0));
		assert(live.now() < deadline);
		checkRecoveryHead(get, head);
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
		const intent = JSON.parse(readMarker(join(dir, `${stem}.intent`)));
		const raw = readMarker(join(dir, `${stem}.run`));
		const id = Number(raw);
		assert(positive(id) && raw === `${id}\n`);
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
				const receipt = confirmedDeployment(get, run, stage, live);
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
	if (recovery) {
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
	return { namespaceRun, validUntil: previous?.p3.validUntil };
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
	for (const name of ["p3-release.mjs", "p3-caller.mjs", "p3-cancel.mjs"]) {
		const file = join(root, "scripts/dev-agents", name);
		assert(
			realpathSync(file) === file &&
				readFileSync(file).equals(readFileSync(new URL(name, import.meta.url))),
		);
	}
	return {
		live,
		thread: callback ? callback.session_id : live.thread,
		root,
		dir: join(live.home, folder),
		get: (path) => live.github(`repos/${repo}/${path}`),
	};
}

function intentFor(request, caller, head, permit, actor, namespaceRun, at) {
	return {
		step: request.step,
		...(request.stage && {
			stage: request.stage,
			previousRun: request.previousRun,
			previousAttempt: 1,
		}),
		...(request.recovery && { previousRun: originalRun, previousAttempt: 1 }),
		...(request.step === "deploy" && !request.stage && { namespaceRun }),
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

// The hook exclusively reserves the step. The local submitter independently
// repeats all checks against the same reservation, including reuse and order.
async function authorize(context, { request, stem }, reserved) {
	const { live, thread, root, dir, get } = context;
	const caller = readP3Caller(live, thread, root);
	const head = mainHead(get);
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
		submission: hash(submitted),
		check() {
			assert.deepEqual(reviewedPermit(get, head, caller), permit);
			assert(lastCheck() >= now);
			checkOpen(dir, stem);
			assert(readMarker(file) === text && readMarker(submission) === submitted);
		},
	};
}

function receipt(dir, stem, id, intent, requireNumber = true) {
	const raw = readMarker(join(dir, `submit.${stem}`));
	const submit = JSON.parse(raw);
	assert(
		submit.stem === stem &&
			readMarker(join(dir, `${stem}.intent`)) === JSON.stringify(intent) &&
			submit.intent === hash(JSON.stringify(intent)) &&
			Number.isSafeInteger(submit.at) &&
			submit.at >= intent.at &&
			readMarker(join(dir, `response.${stem}`)) ===
				JSON.stringify({ submission: hash(raw), workflow_run_id: id }) &&
			(!requireNumber || readMarker(join(dir, `${stem}.run`)) === `${id}\n`),
	);
	return submit.at;
}

function findReceipt(dir, id) {
	const matches = [];
	for (const file of readdirSync(dir)) {
		if (file.startsWith("response.")) {
			const response = JSON.parse(readMarker(join(dir, file)));
			if (response.workflow_run_id === id)
				matches.push(file.slice("response.".length));
		}
		if (!file.endsWith(".run")) continue;
		const stem = file.slice(0, -4);
		const raw = readMarker(join(dir, file));
		assert(
			stepFor(stem) && positive(Number(raw)) && raw === `${Number(raw)}\n`,
		);
		if (raw === `${id}\n`) matches.push(stem);
	}
	assert(matches.length === 2 && matches[0] === matches[1]);
	return matches[0];
}

// A deleted permit is a positive withdrawal signal. A failed read, changed
// file, expired clock or newly claimed task is not cancellation authority.
function removed(get, merge) {
	const head = mainHead(get);
	const history = get(`commits?sha=${head}&path=${permitPath}&per_page=2`);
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
			(file) => file.filename === permitPath && file.status === "removed",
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
	const permit = reviewedPermit(get, intent.head, owner);
	checkTime(intent.at, permit.start);
	const actor = live.github("user").id;
	assert(positive(actor));
	const namespaceRun =
		stem === "deploy"
			? Number(readMarker(join(dir, "prepare-namespace.run")))
			: undefined;
	if (stem === "deploy") assert(positive(namespaceRun));
	assert(
		raw ===
			JSON.stringify(
				intentFor(
					request,
					owner,
					intent.head,
					permit,
					actor,
					namespaceRun,
					intent.at,
				),
			),
	);
	// The response may have been flushed just before the process lost its
	// numeric marker. Only reconcile may read that original response alone.
	const missing = command.stem && absent(dir, `${stem}.run`);
	if (missing && absent(dir, `response.${stem}`)) return { stem };
	const id =
		command.id ??
		JSON.parse(readMarker(join(dir, `response.${stem}`))).workflow_run_id;
	assert(
		positive(id) &&
			!historicalPairs.has(id) &&
			(missing || findReceipt(dir, id) === stem),
	);
	if (request.previousRun) assert(id > request.previousRun);
	if (namespaceRun) assert(id > namespaceRun);
	const at = receipt(dir, stem, id, intent, !missing);
	checkTime(at, permit.start);
	assert(at <= live.now());
	const revoked =
		owner.revokedAt !== null
			? owner.revokedAt >= Math.floor(at / 1000) * 1000 &&
				owner.revokedAt <= live.now()
			: command.action === "cancel" && removed(get, permit.merge);
	return {
		id,
		stem,
		intent,
		assignment: owner,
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
		submission: hash(readMarker(join(dir, `submit.${owner.stem}`))),
	});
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
				readMarker(claim) === ticket &&
					absent(dir, `cancel.${id}.result`) &&
					findReceipt(dir, id) === owner.stem &&
					receipt(dir, owner.stem, id, owner.intent) === owner.at,
			);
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
	const observation = {
		id,
		cancellation,
		...(await reconcileP3(get, live, owner)),
	};
	verifyOwnership();
	checkDirectory(dir);
	writeFileSync(
		join(dir, `readback.${id}.${randomUUID()}`),
		JSON.stringify({ ticket: hash(ticket), at: live.now(), ...observation }),
		exclusive,
	);
	return observation;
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
	const { submission, check } = await authorize(context, command, true);
	let id;
	check();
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
		const result = await runP3(process.argv.slice(2));
		console.log(JSON.stringify(result));
		if (result.submission !== "received" && result.terminal !== true)
			process.exitCode = 1;
	} catch {
		console.error("P3_REQUEST_UNVERIFIED");
		process.exitCode = 1;
	}
}

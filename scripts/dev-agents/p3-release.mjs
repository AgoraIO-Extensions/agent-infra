import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { localSources, readP3Caller, workerCallback } from "./p3-caller.mjs";

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const permitPath = ".github/p3-release-6045.json";
const source = "510c6e9f731700ef4689ea7ead376f42ce6974b6";
// Digest of the reviewed schema serialization at the pinned application commit.
const browserDeclarationSha256 =
	"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110";
const steps = ["check-input-source", "prepare-namespace", "deploy"];
const folder = ".local/state/dev-agents/agent-infra/p3-6045";
const day = 86_400_000;
const sha = /^[a-f0-9]{40}$/;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const actorDigest = (id) =>
	createHash("sha256").update(`github.com/user/${id}`).digest("hex");

// Match the complete shell input. No prefixes, extra fields, expansions,
// redirects to caller-selected files or mapping to a general release role.
export function p3Request(command) {
	const prefix =
		`gh api repos/${repo}/actions/workflows/deploy-preview.yml/dispatches` +
		" --hostname github.com -X POST -H 'X-GitHub-Api-Version: 2026-03-10' -f ref=main -f 'inputs[slot]=p3'";
	if (!command.startsWith(prefix)) return;
	for (const step of steps) {
		const start = `${prefix} -f 'inputs[command]=${step}' -f 'inputs[branch]=main' -f 'inputs[source_sha]=${source}'`;
		const end = ` --jq .workflow_run_id > ~/${folder}/${step}.run`;
		if (!command.startsWith(start) || !command.endsWith(end)) continue;
		const extra = command.slice(start.length, -end.length);
		if (step !== "deploy") return extra ? undefined : { step };
		const match = /^ -f 'inputs\[browser_declaration\]=([^'\r\n]+)'$/.exec(
			extra,
		);
		if (!match) return;
		const text = match[1];
		if (
			Buffer.byteLength(text) === 457 &&
			createHash("sha256").update(text).digest("hex") ===
				browserDeclarationSha256
		)
			return { step, browserDeclarationSha256 };
	}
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
	return { merge, start: Math.max(mergedAt, caller.start) };
}

function checkTime(now, start) {
	assert(Number.isSafeInteger(now) && now >= start && now < start + day);
}

function readMarker(path) {
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const file = fstatSync(fd);
		assert(
			file.isFile() && file.nlink === 1 && file.size > 0 && file.size <= 512,
		);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function checkDirectory(dir) {
	assert(realpathSync(dir) === dir && !(lstatSync(dir).mode & 0o077));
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

// Local markers only prevent replay and identify the native response to
// reconcile. All positive evidence must still be read from Orca and GitHub.
function priorSteps(get, dir, index, permit, actor, now) {
	if (index > 0) checkDirectory(dir);
	const listing = get(
		"actions/workflows/deploy-preview.yml/runs?branch=main&event=workflow_dispatch&per_page=100&created=" +
			encodeURIComponent(
				`>=${new Date(permit.start).toISOString().replace(".000Z", "Z")}`,
			),
	);
	assert(
		Array.isArray(listing.workflow_runs) &&
			listing.total_count === listing.workflow_runs.length,
	);
	const writes = listing.workflow_runs.filter(
		(run) =>
			run.display_title.startsWith("deploy-preview | p3 | ") &&
			run.display_title !== "deploy-preview | p3 | status",
	);
	assert(writes.length === index);
	let last = permit.start;
	for (const step of steps.slice(0, index)) {
		const intent = JSON.parse(readMarker(join(dir, `${step}.intent`)));
		const receipt = readMarker(join(dir, `${step}.run`));
		const id = Number(receipt);
		assert(positive(id) && receipt === `${id}\n`);
		assert(
			intent.merge === permit.merge &&
				intent.actorDigest === actorDigest(actor) &&
				intent.step === step &&
				sha.test(intent.head) &&
				Number.isSafeInteger(intent.at) &&
				intent.at >= last &&
				intent.at <= now,
		);
		const listed = writes.filter((run) => run.id === id);
		assert(listed.length === 1);
		const run = get(`actions/runs/${id}`);
		for (const row of [listed[0], run]) {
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
					row.display_title === `deploy-preview | p3 | ${step}` &&
					row.status === "completed" &&
					row.conclusion === "success" &&
					Date.parse(row.created_at) >= Math.floor(intent.at / 1000) * 1000 &&
					Date.parse(row.updated_at) >= Date.parse(row.created_at) &&
					Date.parse(row.updated_at) <= now,
			);
		}
		last = Date.parse(run.updated_at);
	}
}

export function reserveP3Step(payload, sources) {
	try {
		if (!workerCallback(payload)) return false;
		const request = p3Request(payload.tool_input.command);
		if (!request) return false;
		const live = sources ?? localSources();
		const caller = readP3Caller(live, payload.session_id, payload.cwd);
		const get = (path) => live.github(`repos/${repo}/${path}`);
		const head = mainHead(get);
		const permit = reviewedPermit(get, head, caller);
		checkTime(live.now(), permit.start);
		checkApplication(get);
		const actor = live.github("user").id;
		assert(positive(actor));
		const dir = join(live.home, folder);
		const index = steps.indexOf(request.step);
		priorSteps(get, dir, index, permit, actor, live.now());
		assert.deepEqual(
			readP3Caller(live, payload.session_id, payload.cwd),
			caller,
		);
		assert(mainHead(get) === head);
		const at = live.now();
		checkTime(at, permit.start);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		checkDirectory(dir);
		assert(
			!lstatSync(join(dir, `${request.step}.run`), { throwIfNoEntry: false }),
		);
		writeFileSync(
			join(dir, `${request.step}.intent`),
			JSON.stringify({
				step: request.step,
				merge: permit.merge,
				head,
				actorDigest: actorDigest(actor),
				at,
			}),
			{ flag: "wx", mode: 0o600, flush: true },
		);
		return true;
	} catch {
		// Keep denial local even if the generic hook catches internal errors.
		return false;
	}
}

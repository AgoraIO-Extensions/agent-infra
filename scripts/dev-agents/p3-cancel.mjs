// Read-only reconciliation. No job, child workflow, timestamp or log can
// select the parent to cancel. Only its own protected native response can.
import assert from "node:assert/strict";
import { p3Artifact, p3Selection } from "./p3-caller.mjs";

const active = new Set([
	"queued",
	"in_progress",
	"waiting",
	"pending",
	"requested",
]);
const conclusions = new Set([
	"success",
	"failure",
	"cancelled",
	"timed_out",
	"skipped",
	"neutral",
	"action_required",
	"stale",
	"startup_failure",
]);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const unknown = "unknown";

function state(row) {
	if (row.status === "completed") {
		assert(conclusions.has(row.conclusion));
		return row.conclusion;
	}
	assert(active.has(row.status) && row.conclusion === null);
	return row.status;
}

function definition(get, file, name) {
	const workflow = get(`actions/workflows/${file}`);
	assert(
		positive(workflow.id) &&
			workflow.name === name &&
			workflow.path === `.github/workflows/${file}`,
	);
	return workflow;
}

function checkRun(row, workflow, repo, id, head, event, title) {
	assert(
		row.id === id &&
			positive(row.run_attempt) &&
			row.workflow_id === workflow.id &&
			row.repository?.full_name === repo &&
			row.head_repository?.full_name === repo &&
			[
				workflow.path,
				`${workflow.path}@main`,
				`${workflow.path}@refs/heads/main`,
			].includes(row.path) &&
			row.head_branch === "main" &&
			row.head_sha === head &&
			row.event === event &&
			row.display_title === title,
	);
	return state(row);
}

function parent(row, workflow, { id, repo, intent, at, actor }) {
	const status = checkRun(
		row,
		workflow,
		repo,
		id,
		intent.head,
		"workflow_dispatch",
		`deploy-preview | p3 | ${intent.step}`,
	);
	assert(
		row.actor?.id === actor &&
			row.triggering_actor?.id === actor &&
			Date.parse(row.created_at) >= Math.floor(at / 1000) * 1000,
	);
	return status;
}

export function inFlight(get, owner) {
	const workflow = definition(get, "deploy-preview.yml", "Deploy preview");
	const path = `actions/runs/${owner.id}`;
	const first = get(`${path}/attempts/1`);
	parent(first, workflow, owner);
	assert(first.run_attempt === 1);
	// GitHub accepts only the run id. This is the final remote read before
	// POST. A later race is observable but cannot be excluded by that API.
	const current = get(path);
	parent(current, workflow, owner);
	return (
		current.run_attempt === 1 &&
		current.created_at === first.created_at &&
		active.has(first.status) &&
		active.has(current.status)
	);
}

function jobsFor(get, run) {
	const page = get(
		`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
	);
	const jobs = page.jobs;
	assert(
		Array.isArray(jobs) &&
			page.total_count === jobs.length &&
			new Set(jobs.map((j) => j.id)).size === jobs.length &&
			new Set(jobs.map((j) => j.name)).size === jobs.length,
	);
	for (const job of jobs) {
		assert(
			positive(job.id) &&
				job.run_id === run.id &&
				job.head_sha === run.head_sha &&
				(job.run_attempt === undefined || job.run_attempt === run.run_attempt),
		);
		state(job);
	}
	return jobs;
}

const operations = new Map([
	[
		"namespace_source",
		["Verify the namespace preparation or p3 input check source"],
	],
	[
		"precheck_browser_site",
		["Check the selected browser site before preparing images"],
	],
	[
		"prepare",
		[
			"Freeze parent source",
			"Upload parent source receipt",
			"Resolve preview images",
			"Upload resolved preview release",
		],
	],
	["candidate / candidate", ["Admit release from its verified manifests"]],
	[
		"write / publish_inputs",
		["Check the p3 private main reference", "Publish selected preview inputs"],
	],
	["write / ensure_images", ["Ensure admitted preview images"]],
	["write / apply", ["Apply preview command"]],
]);

// A failed or cancelled workflow can have a real, partially accepted prefix.
// Expose only fixed step names, never arbitrary logs, payloads or credentials.
function prefix(jobs) {
	return jobs.map((job) => {
		const allowed = operations.get(job.name);
		const name =
			allowed ||
			[
				"candidate",
				"status",
				"invalid_slot",
				"write / cleanup_images",
			].includes(job.name)
				? job.name
				: unknown;
		const seen = new Set();
		const steps = job.steps?.map((step) => {
			const operation = allowed?.includes(step.name) ? step.name : undefined;
			if (operation) {
				assert(!seen.has(operation));
				seen.add(operation);
			}
			return {
				...(positive(step.number) && { number: step.number }),
				...(operation && { name: operation }),
				status: state(step),
			};
		});
		return { job: job.id, name, status: state(job), steps: steps ?? unknown };
	});
}

function effect(live, jobs, { id, intent, source }) {
	if (intent.step === "check-input-source") {
		const job = jobs.find((row) => row.name === "write / publish_inputs");
		assert(
			job &&
				job.conclusion !== "skipped" &&
				live.sourceCheckPassed(job.id, id) === true,
		);
		return { sourceCheck: "passed" };
	}
	const apply = jobs.find((row) => row.name === "write / apply");
	assert(apply && apply.conclusion !== "skipped");
	const result = live.p3Deployment(apply.id, intent.step);
	assert(
		result.slot === "p3" &&
			result.command === intent.step &&
			result.sourceSha === source &&
			result.executor?.dispatchSha === intent.head &&
			result.executor.sha === intent.head &&
			result.executor.relation === "dispatch",
	);
	if (intent.step === "prepare-namespace") {
		assert(result.state === "namespace-prepared" && result.passed === true);
		return { writerReported: { state: result.state } };
	}
	assert(
		result.p3?.run === id &&
			result.p3.attempt === 1 &&
			result.p3.stage === (intent.stage ?? "install") &&
			result.p3.previousRun === (intent.previousRun ?? intent.namespaceRun) &&
			typeof result.passed === "boolean" &&
			positive(result.revision) &&
			/^[a-f0-9]{64}$/.test(result.p3.configuration),
	);
	return {
		writerReported: {
			revision: result.revision,
			passed: result.passed,
			stage: result.p3.stage,
		},
	};
}

function attemptPair(get, workflow, repo, { id, attempt, head }, event, title) {
	assert(positive(id) && positive(attempt));
	const path = `actions/runs/${id}`;
	const original = get(`${path}/attempts/${attempt}`);
	const current = get(path);
	for (const row of [original, current]) {
		checkRun(row, workflow, repo, id, head, event, title);
		assert(row.run_attempt === attempt);
	}
	assert(state(original) === state(current));
	return original;
}

async function preparePlan(reader, run, selection, owner) {
	const { planFromRun } = await import("../../deploy/release/image-mirror.ts");
	const images = [];
	const plan = await planFromRun(
		String(run.id),
		String(run.run_attempt),
		reader.json,
		async (name, file) => {
			const { value } = p3Artifact(reader, run, name, file);
			if (file === "preview-image.json")
				images.push({ name: value.name, status: value.status });
			if (file === "preview-source.json")
				assert(
					value.browserDeclarationSha256 === owner.browserDeclarationSha256 &&
						value.sourceSha === owner.source &&
						value.mainSha === run.head_sha &&
						value.slot === "p3" &&
						value.previewSlot === "p3",
				);
			return JSON.stringify(value);
		},
	);
	assert(
		plan.status === "planned" &&
			plan.images.length === 10 &&
			plan.sourceSha === owner.source &&
			plan.previewSlot === "p3" &&
			plan.previewRegistryPrefixSha256 === selection.registry,
	);
	return {
		digests: new Map(plan.images.map(({ name, digest }) => [name, digest])),
		images,
	};
}

function automaticMirror(get, reader, repo, prepare) {
	const workflow = definition(get, "mirror-images.yml", "Mirror images");
	const title = `workflow_run | mirror-images | main | ${prepare.id}`;
	// Bound discovery to possible children, then independently prove both
	// attempts via the upstream id and attempt in the automatic job.
	assert(Number.isFinite(Date.parse(prepare.created_at)));
	const created = encodeURIComponent(`>=${prepare.created_at}`);
	const pages = reader.json(
		`actions/workflows/${workflow.id}/runs?event=workflow_run&branch=main&created=${created}&per_page=100`,
		true,
	);
	const rows = pages.flatMap((page) => page.workflow_runs);
	assert(
		pages.length && pages.every((page) => page.total_count === rows.length),
	);
	const matches = rows.filter((row) => row.display_title === title);
	assert(matches.length === 1);
	const [listed] = matches;
	assert(positive(listed.id) && /^[a-f0-9]{40}$/.test(listed.head_sha));
	checkRun(
		listed,
		workflow,
		repo,
		listed.id,
		listed.head_sha,
		"workflow_run",
		title,
	);
	const mirror = attemptPair(
		get,
		workflow,
		repo,
		{ id: listed.id, attempt: listed.run_attempt, head: listed.head_sha },
		"workflow_run",
		title,
	);
	const jobs = jobsFor(get, mirror);
	assert(
		jobs.length === 1 &&
			jobs[0].name ===
				`mirror preview ${prepare.id} attempt ${prepare.run_attempt}`,
	);
	return { mirror, job: jobs[0] };
}

function mirrorResults(reader, run, plan, owner) {
	const { value } = p3Artifact(
		reader,
		run,
		`mirror-receipt-${run.run_attempt}`,
		"mirror-receipt.json",
	);
	assert(
		value.schemaVersion === 2 &&
			value.previewSlot === "p3" &&
			value.sourceSha === owner.source &&
			Array.isArray(value.images) &&
			value.images.length === plan.size &&
			value.status ===
				(value.images.some((image) => image.status === "failed")
					? "failed"
					: "passed") &&
			new Set(value.images.map((image) => image.name)).size === plan.size,
	);
	return value.images.map(({ name, digest, status, reason }) => {
		assert(
			plan.has(name) &&
				plan.get(name) === digest &&
				["copied", "present", "failed"].includes(status),
		);
		return {
			name,
			status:
				status === "failed" && reason === "MIRROR_NOT_STARTED"
					? "not-started"
					: status,
		};
	});
}

async function children(get, live, owner, report) {
	const reader = await live.artifacts();
	const selected = p3Selection(reader, owner);
	if (!selected) return;
	if (selected.origin === unknown) {
		report.prepare = selected;
		return;
	}
	const workflow = definition(
		get,
		"prepare-preview-images.yml",
		"Prepare preview images",
	);
	const run = attemptPair(
		get,
		workflow,
		owner.repo,
		selected,
		"workflow_dispatch",
		"preview-images | p3",
	);
	report.prepare = {
		id: run.id,
		attempt: run.run_attempt,
		origin: selected.origin,
		status: state(run),
		artifactId: selected.artifactId,
		digest: selected.digest,
		jobs: unknown,
		images: unknown,
		plan: unknown,
	};
	const { previewImageNames } = await import(
		"../../deploy/release/image-mirror.ts"
	);
	const names = new Set([
		"plan",
		"registry_target",
		...previewImageNames.map((name) => `build (${name})`),
	]);
	try {
		report.prepare.jobs = jobsFor(get, run)
			.filter((job) => names.has(job.name))
			.map((job) => ({ job: job.id, name: job.name, status: state(job) }));
	} catch {
		/* An unavailable job page cannot establish a build result. */
	}
	if (run.conclusion !== "success") return;
	let plan;
	try {
		plan = await preparePlan(reader, run, selected, owner);
		report.prepare.plan = "verified";
		report.prepare.images = plan.images;
	} catch {
		/* Missing plan evidence must not hide an automatic workflow. */
	}
	const { mirror, job } = automaticMirror(get, reader, owner.repo, run);
	report.mirror = {
		id: mirror.id,
		attempt: mirror.run_attempt,
		status: state(mirror),
		job: job.id,
		images: unknown,
	};
	const uploads = job.steps?.filter(
		(step) => step.name === "Upload mirror receipt",
	);
	if (plan && uploads?.length === 1 && state(uploads[0]) === "success")
		report.mirror.images = mirrorResults(reader, mirror, plan.digests, owner);
}

export async function reconcileP3(get, live, owner) {
	const report = {
		attempt: 1,
		current: unknown,
		original: unknown,
		terminal: false,
		jobs: unknown,
		helm: unknown,
		controller: unknown,
		authorization: unknown,
		materials: unknown,
		model: unknown,
		billing: unknown,
	};
	if (owner.intent.step === "deploy") {
		report.prepare = unknown;
		report.mirror = unknown;
	}
	const path = `actions/runs/${owner.id}`;
	let workflow;
	try {
		workflow = definition(get, "deploy-preview.yml", "Deploy preview");
	} catch {
		return report;
	}
	let originalCreatedAt;
	try {
		const original = get(`${path}/attempts/1`);
		assert(original.run_attempt === 1);
		report.original = parent(original, workflow, owner);
		originalCreatedAt = original.created_at;
		const jobs = jobsFor(get, original);
		report.jobs = prefix(jobs);
		Object.assign(report, effect(live, jobs, owner));
	} catch {
		/* Preserve previously verified facts when a later read fails. */
	}
	try {
		const current = get(path);
		const status = parent(current, workflow, owner);
		report.current = { attempt: current.run_attempt, status };
		report.terminal =
			current.run_attempt === 1 &&
			current.created_at === originalCreatedAt &&
			current.status === "completed" &&
			status === report.original;
	} catch {
		/* A lost read is not a terminal result. */
	}
	if (
		owner.intent.step === "deploy" &&
		!owner.intent.stage &&
		report.original !== unknown
	) {
		try {
			await children(get, live, owner, report);
		} catch {
			/* Never infer child outcomes from the parent. */
		}
	}
	return report;
}

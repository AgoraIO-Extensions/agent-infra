import assert from "node:assert/strict";
import test from "node:test";
import {
	originalPublicationRun,
	requireOriginalImages,
	restorePublicationPlan,
	resumePublicationPhase,
} from "../deploy/ack/production-publication-resume.ts";

const app = "a".repeat(40);
const helm = "b".repeat(40);
const executor = "c".repeat(40);
const repository = { id: 1000, full_name: "AgoraIO-Extensions/agent-infra" };
const workflow = { id: 92, path: ".github/workflows/deploy-production.yml" };
const run = 7001;
const attempt = 2;
const templates = ["claude", "codex", "opencode", "pi"];
const reference = { run, attempt };
const timestamp = (minutes) =>
	`2026-01-01T00:${String(minutes).padStart(2, "0")}:00Z`;
const artifactRun = {
	id: run,
	head_sha: executor,
	head_branch: "main",
	repository_id: repository.id,
	head_repository_id: repository.id,
};
const approval = { required: true, reasons: ["migrations-pending"] };

function fixture() {
	const receipt = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		command: "deploy",
		run: { id: String(run), attempt: String(attempt) },
		helmCommit: helm,
		sourceSha: app,
		version: "v1.2.3",
		revisionBefore: 6,
		preflight: "reuse",
		publication: { runId: 5021, attempt: 1 },
	};
	const plan = {
		...receipt,
		phase: "plan",
		passed: true,
		approval,
		steps: [{ name: "gate", exitCode: 0 }],
	};
	const apply = {
		...receipt,
		phase: "apply",
		passed: false,
		revisionAfter: 7,
		error: "DEPLOY_STEP_FAILED: deploy failed; see the command output Secret",
		approval: { ...approval, approved: true },
		steps: [{ name: "deploy", exitCode: 2 }],
	};
	const candidate = {
		target: "production",
		status: "queued",
		writerRun: run,
		writerAttempt: attempt,
		sourceSha: app,
	};
	const jobs = [
		["Plan", "success", ["Plan", "Upload plan receipt"]],
		[
			"candidate / candidate",
			"success",
			["Admit release from its verified manifests", "Upload Release Candidate"],
		],
		["Approve", "success", ["Record approval"]],
		[
			"Apply",
			"failure",
			["Download trusted executor code", "Upload apply receipt"],
		],
	].map(([name, conclusion, steps], index) => ({
		name,
		conclusion,
		id: 500 + index,
		run_id: run,
		run_attempt: attempt,
		head_sha: executor,
		status: "completed",
		started_at: timestamp(3),
		completed_at: timestamp(12),
		steps: steps.map((name) => ({ name, conclusion: "success" })),
	}));
	const native = {
		id: run,
		run_attempt: attempt,
		status: "completed",
		conclusion: "failure",
		head_sha: executor,
		workflow_id: workflow.id,
		path: workflow.path,
		display_title: "workflow_dispatch | deploy-production | deploy",
		repository,
		head_repository: repository,
		event: "workflow_dispatch",
		head_branch: "main",
	};
	const items = {
		plan,
		apply,
		candidate,
		jobs,
		native,
		artifactRun: { ...artifactRun },
		plannerSha: "d".repeat(40),
	};
	const reader = {
		json(path) {
			switch (path) {
				case "actions/workflows/deploy-production.yml":
					return workflow;
				case `actions/runs/${run}/attempts/${attempt}`:
					return items.native;
				case `actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`:
					return { jobs: items.jobs, total_count: items.jobs.length };
				case `compare/${executor}...main`:
					return { status: "ahead" };
				case `contents/deploy/ack/template-publication-deploy.ts?ref=${executor}`:
					return { type: "file", sha: items.plannerSha };
				default:
					throw new Error("unexpected API route");
			}
		},
		jobLog: (id) => {
			assert.equal(id, 503);
			return `${timestamp(3)}   PLANNED_DEPLOY_IDENTITY: direct-oidc\n`;
		},
		readVerified(runId, name, file) {
			assert.equal(runId, run);
			const records = [
				[`deploy-plan-receipt-${attempt}`, "deploy-receipt.json", items.plan],
				[`deploy-apply-receipt-${attempt}`, "deploy-receipt.json", items.apply],
				[
					`release-candidate-production-${attempt}`,
					"release-candidate.json",
					items.candidate,
				],
			];
			const index = records.findIndex(
				([key, member]) => name === key && file === member,
			);
			assert.ok(index >= 0);
			return {
				text: JSON.stringify(records[index][2]),
				id: 130 + index,
				digest: "sha256:" + String(index).repeat(64),
				run: items.artifactRun,
			};
		},
	};
	function revision(version, id, image) {
		const policy = {
			enabled: true,
			origin: "https://publication.example",
			secretRef: { name: "authority", key: "publications.json" },
			publicationIds: Object.fromEntries(
				templates.map((template) => [template, `${id}-${template}`]),
			),
		};
		const checksum = `sha256:${image.repeat(64)}`;
		return {
			name: "agent-infra",
			namespace: "agent-infra",
			version,
			info: {
				status: version === 6 ? "superseded" : "deployed",
				last_deployed: timestamp(5),
			},
			hooks: [
				{
					name: "agent-infra-smoke",
					events: ["test"],
					last_run: {
						phase: "Succeeded",
						started_at: timestamp(8),
						completed_at: timestamp(9),
					},
				},
			],
			manifest: `    agent-infra.agora.io/template-publication-config: "${Buffer.from(JSON.stringify(policy)).toString("base64")}"\n`,
			config: {
				automaticTemplatePublication: policy,
				configuration: {
					api: Object.fromEntries(
						templates.map((templateId) => [
							`template-validation-${templateId}.json`,
							Buffer.from(
								JSON.stringify({
									schemaVersion: 2,
									candidate: {
										templateId,
										imageDigest: checksum,
										configurationRevision: `catalog-${id}`,
									},
									adoption: { target: { installationId: "installation-1" } },
								}),
							).toString("base64"),
						]),
					),
				},
				deploymentRelease: {
					version: receipt.version,
					source: {
						sha: app,
						releaseRun: receipt.publication.runId,
						attempt: receipt.publication.attempt,
					},
					environmentCommit: helm,
					secretBaselineSha256: "e".repeat(64),
					manifests: {
						"templates-amd64": {
							images: Object.fromEntries(
								templates.map((template) => [template, { digest: checksum }]),
							),
						},
					},
				},
				deploymentPreflightResults: "synthetic-original-measurements",
			},
		};
	}
	return {
		reader,
		items,
		before: revision(6, "prior", "c"),
		after: revision(7, "candidate", "d"),
	};
}

test("rebuilds the original plan with all four original predecessors", () => {
	const { reader, before, after } = fixture();
	const recovered = restorePublicationPlan(
		originalPublicationRun(reference, reader),
		before,
		after,
	);
	assert.deepEqual(recovered.helm, { from: 6, to: 7, smoke: "succeeded" });
	assert.equal(recovered.measurement.outcome, "reuse");
	assert.deepEqual(
		recovered.items.map((item) => [
			item.publicationId,
			item.expectedPreviousPublicationId,
			item.change,
			item.catalogRevision,
		]),
		[
			["candidate-claude", "prior-claude", true, "catalog-candidate"],
			["candidate-codex", "prior-codex", true, "catalog-candidate"],
			["candidate-opencode", "prior-opencode", true, "catalog-candidate"],
			["candidate-pi", "prior-pi", true, "catalog-candidate"],
		],
	);
});

// The original attempt ran the App source executor; only the App source holds its planner.
function appExecutorFixture(change = () => {}) {
	const value = fixture();
	const ran = { dispatchSha: executor, sha: app, relation: "app-source" };
	value.items.plan.executor = ran;
	value.items.apply.executor = { ...ran };
	change(value.items, ran);
	const json = value.reader.json;
	value.reader.json = (path) => {
		if (!path.startsWith("contents/")) return json(path);
		assert.equal(
			path,
			`contents/deploy/ack/template-publication-deploy.ts?ref=${app}`,
		);
		return { type: "file", sha: value.items.plannerSha };
	};
	return value;
}

test("#5442 an original attempt run from the App source executor reads its planner at the App source", () => {
	const { reader, items } = appExecutorFixture();
	const original = originalPublicationRun(reference, reader);
	assert.equal(original.planner, items.plannerSha);
	assert.equal(original.executor, executor);
	for (const change of [
		(items, ran) => {
			items.apply.executor = {
				...ran,
				sha: executor,
				relation: "dispatch-transition",
			};
		},
		(items) => {
			delete items.apply.executor;
		},
		(items, ran) => {
			items.plan.executor = { ...ran, dispatchSha: helm };
			items.apply.executor = { ...ran, dispatchSha: helm };
		},
		(items, ran) => {
			items.plan.executor = { ...ran, sha: helm };
			items.apply.executor = { ...ran, sha: helm };
		},
		(items, ran) => {
			items.plan.executor = { ...ran, relation: "dispatch" };
			items.apply.executor = { ...ran, relation: "dispatch" };
		},
	])
		assert.throws(
			() =>
				originalPublicationRun(reference, appExecutorFixture(change).reader),
			/original executor does not match its deployment attempt/u,
		);
});

test("#5506 an original attempt run by the dispatch commit reads its planner at the dispatch commit", () => {
	const dispatched = (change = () => {}) => {
		const value = fixture();
		const ran = { dispatchSha: executor, sha: executor, relation: "dispatch" };
		value.items.plan.executor = ran;
		value.items.apply.executor = { ...ran };
		change(value.items, ran);
		const json = value.reader.json;
		value.reader.json = (path) => {
			if (path.startsWith("contents/"))
				assert.equal(
					path,
					`contents/deploy/ack/template-publication-deploy.ts?ref=${executor}`,
				);
			return json(path);
		};
		return value;
	};
	const { reader, items } = dispatched();
	const original = originalPublicationRun(reference, reader);
	assert.equal(original.planner, items.plannerSha);
	assert.equal(original.executor, executor);
	for (const change of [
		(items, ran) => {
			items.plan.executor = { ...ran, dispatchSha: helm };
			items.apply.executor = { ...ran, dispatchSha: helm };
		},
		(items, ran) => {
			items.plan.executor = { ...ran, sha: app };
			items.apply.executor = { ...ran, sha: app };
		},
	])
		assert.throws(
			() => originalPublicationRun(reference, dispatched(change).reader),
			/original executor does not match its deployment attempt/u,
		);
});

test("the actually applied digest must appear in both original Registry receipts", () => {
	const digest = `sha256:${"a".repeat(64)}`;
	const image = {
		repository: "ghcr.io/agoraio-extensions/agent-infra/platform-worker",
		digest,
	};
	const validated = {
		images: {
			passed: true,
			images: [{ name: "platform-worker", digest, status: "present" }],
		},
	};
	requireOriginalImages([validated, validated], [image]);
	const drifted = structuredClone(validated);
	drifted.images.images[0].digest = `sha256:${"b".repeat(64)}`;
	assert.throws(
		() => requireOriginalImages([validated, drifted], [image]),
		/original registry checks/u,
	);
});

test("recovery fails closed on changed source, attempt, approval, history, and smoke", () => {
	for (const change of [
		({ items }) => {
			items.native.run_attempt++;
		},
		({ items }) => {
			items.artifactRun.head_sha = app;
		},
		({ items }) => {
			items.candidate.writerAttempt++;
		},
		({ items }) => {
			items.apply.approval.approved = false;
		},
		({ items }) => {
			items.jobs[2].steps[0].conclusion = "failure";
		},
		({ after }) => {
			after.config.deploymentRelease.source.sha = helm;
		},
		({ after }) => {
			after.config.deploymentRelease.environmentCommit = app;
		},
		({ before }) => {
			before.version++;
		},
		({ after }) => {
			after.info.status = "pending-upgrade";
		},
		({ after }) => {
			after.hooks[0].last_run.phase = "Failed";
		},
		({ after }) => {
			after.hooks[0].last_run.started_at = timestamp(1);
		},
		({ after }) => {
			delete after.config.deploymentPreflightResults;
		},
		({ after }) => {
			after.config.automaticTemplatePublication.publicationIds.pi =
				"unapproved-pi";
		},
	]) {
		const value = fixture();
		change(value);
		assert.throws(() =>
			restorePublicationPlan(
				originalPublicationRun(reference, value.reader),
				value.before,
				value.after,
			),
		);
	}
});

test("reads every durable status before continuing only the three prepared original operations", async () => {
	const { reader, before, after } = fixture();
	const { items } = restorePublicationPlan(
		originalPublicationRun(reference, reader),
		before,
		after,
	);
	const status = {
		claude: "completed",
		codex: "prepared",
		opencode: "prepared",
		pi: "prepared",
	};
	const calls = [];
	const request = async (command, item) => {
		calls.push([
			command,
			item.publicationId,
			item.expectedPreviousPublicationId,
		]);
		if (command === "activate") {
			assert.equal(status[item.templateId], "prepared");
			status[item.templateId] = {
				codex: "active",
				opencode: "partial",
				pi: "completed",
			}[item.templateId];
			if (item.templateId === "codex")
				throw new Error("lost activation response");
		}
		return {
			publicationId: item.publicationId,
			status: status[item.templateId],
			counts: {},
		};
	};
	const summaries = new Map();
	await resumePublicationPhase(items, request, (result) =>
		summaries.set(result.publicationId, result),
	);
	assert.deepEqual(
		[...summaries.values()].map((result) => result.status),
		["completed", "active", "partial", "completed"],
	);
	assert.deepEqual(
		calls.slice(0, 4),
		templates.map((template) => [
			"status",
			`candidate-${template}`,
			`prior-${template}`,
		]),
	);
	assert.deepEqual(
		calls.filter(([command]) => command === "activate"),
		templates
			.slice(1)
			.map((template) => [
				"activate",
				`candidate-${template}`,
				`prior-${template}`,
			]),
	);
	assert.deepEqual(
		calls.filter(
			([command, id]) => command === "status" && id === "candidate-codex",
		).length,
		3,
	);
	calls.length = 0;
	await resumePublicationPhase(items, request, () => {});
	assert.equal(calls.length, 4);
	assert.ok(calls.every(([command]) => command === "status"));
});

test("a later ineligible publication prevents every activation", async () => {
	const { reader, before, after } = fixture();
	const { items } = restorePublicationPlan(
		originalPublicationRun(reference, reader),
		before,
		after,
	);
	const observations = [];
	await assert.rejects(
		resumePublicationPhase(
			items,
			async (command, item) => {
				assert.equal(command, "status");
				if (item.templateId === "pi")
					throw new Error("protected API refused the original binding");
				return {
					publicationId: item.publicationId,
					status: "prepared",
					counts: {},
				};
			},
			(item) => observations.push(item.action),
		),
		/refused the original binding/u,
	);
	assert.deepEqual(observations, [
		"not-attempted",
		"not-attempted",
		"not-attempted",
	]);
});

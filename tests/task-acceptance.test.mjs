import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { workloadResourceNameV1 } from "../apps/platform-worker/src/workload-resource-name.ts";
import { runTaskJourney, sha256 } from "../deploy/ack/preview-task-journey.ts";
import {
	runMatrix,
	runProductionTaskAcceptance,
} from "../deploy/ack/task-acceptance.ts";
import { taskTemplates } from "../deploy/ack/task-acceptance-evidence.ts";
import { acceptanceAgentBinding } from "../deploy/ack/task-acceptance-provision.ts";

const origin = "https://task-fixture.invalid";
const ownerId = "fixture-human";
const owner = `papi_${"O".repeat(43)}`;
const application = {
	id: "fixture-application",
	credential: `papi_${"A".repeat(43)}`,
	bodies: Object.fromEntries(
		taskTemplates.map((templateId) => [
			templateId,
			{ schemaVersion: 3, source: { kind: "standard", templateId } },
		]),
	),
};
const run = { run: "10", attempt: "1" };
const lane = {
	namespace: "workloads",
	release: "fixture",
	helmHistoryNamespace: "history",
	publishedPrefix: "publish.invalid/example/app",
	images: { pullPrefix: "mirrors.invalid/example/app" },
	logStorage: {
		current: "logs",
		legacy: "previous",
		owner: "runner",
		role: "deploy-logs",
	},
};
const digest = "sha256:" + "a".repeat(64);
const image = (template) =>
	`${lane.images.pullPrefix}/agent-runtime-${template}@${digest}`;
const release = {
	sourceSha: "a".repeat(40),
	version: "v1.2.3",
	templates: Object.fromEntries(
		taskTemplates.map((id) => [
			id,
			{ repository: `${lane.publishedPrefix}/agent-runtime-${id}`, digest },
		]),
	),
};
const binding = (template) =>
	acceptanceAgentBinding({ templateId: template, principalId: application.id });
const attest = {
	origin,
	receiptSha256: "b".repeat(64),
	users: {
		boundInDeploymentIdentities: true,
		owner: sha256(ownerId).slice(0, 16),
	},
};
const live = {
	publicOrigin: origin,
	platformWeb: { loginMode: "oidc" },
	deploymentRelease: {
		source: { sha: release.sourceSha },
		version: release.version,
	},
	imageCaches: { images: taskTemplates.map(image) },
	configuration: {
		api: {
			"deployment-identities.json": Buffer.from(
				JSON.stringify({
					subjects: {
						owner: { userId: ownerId },
						other: { userId: "historical" },
					},
				}),
			).toString("base64"),
		},
	},
};
const handles = Object.fromEntries(
	taskTemplates.map((id) => [
		id,
		{
			conversationId: "opaque-conversation-" + id,
			executionId: "opaque-execution-" + id,
		},
	]),
);

function fixture() {
	const events = [];
	const receipts = [];
	const helmReads = [];
	const logReads = [];
	let original;
	let wrongOwner = false;
	let wrongAudit;
	const task = (id) => {
		const selected = handles[id];
		const base = { ...selected, kind: "event" };
		return {
			...selected,
			schemaVersion: 1,
			status: "completed",
			output: "READY",
			events: [
				{
					...base,
					type: "execution.operation",
					payload: {
						kind: "model",
						phase: "completed",
						operationRef: "op",
						attemptRef: "attempt",
						model: { modelId: "test" },
					},
				},
				{ ...base, type: "text.delta", payload: { text: "READY" } },
			],
		};
	};
	const kube = (args) => {
		assert.deepEqual(args.slice(0, 3), [
			"--kubeconfig",
			"/fixture/config",
			"--request-timeout=20s",
		]);
		if (args[3] === "get") {
			assert.deepEqual(args.slice(4, 6), [
				"namespace",
				lane.logStorage.current,
			]);
			return "logs/runner/deploy-logs";
		}
		if (args[3] === "auth") return "yes";
		if (args[6] === "secret") {
			logReads.push(args.slice(4, 8));
			return JSON.stringify({
				data: {
					"output.log.gz": gzipSync(JSON.stringify(original)).toString(
						"base64",
					),
				},
			});
		}
		const selector = args[args.indexOf("-l") + 1];
		assert.deepEqual(args.slice(3, 7), ["-n", lane.namespace, "get", "pods"]);
		const id = taskTemplates.find((id) =>
			selector.includes(sha256(binding(id).agentId).slice(0, 32)),
		);
		assert.ok(id);
		const { agentId } = binding(id);
		const name = workloadResourceNameV1(agentId);
		const adopted = selector.startsWith("agent-infra.agora.io/agent=");
		const container = adopted ? "agent" : "runtime";
		return JSON.stringify({
			items: [
				{
					metadata: {
						name: name + "-0",
						labels: { "agent-infra.agora.io/agent": name },
						ownerReferences: [
							{
								controller: true,
								kind: "StatefulSet",
								apiVersion: "apps/v1",
								name,
								uid: "bound-sts",
							},
						],
						annotations: {
							"agent-infra.agora.io/agent-id": agentId,
							"agent-infra.agora.io/session-id": handles[id].conversationId,
						},
					},
					spec: {
						serviceAccountName: name,
						containers: [{ name: container, image: image(id) }],
					},
					status: {
						phase: "Running",
						containerStatuses: [
							{
								name: container,
								imageID: "containerd://" + digest,
								ready: true,
							},
						],
					},
				},
			],
		});
	};
	const request = async (input, init) => {
		const url = new URL(input);
		assert.equal(url.origin, origin);
		const token = new Headers(init.headers).get("authorization");
		const method = init.method ?? "GET";
		const path = url.pathname;
		events.push({
			method,
			path,
			token,
			key: new Headers(init.headers).get("idempotency-key"),
		});
		if (path === "/api/v2/me/api-identity")
			return token === "Bearer " + owner
				? Response.json({
						schemaVersion: 1,
						credentialId: "human-credential",
						principal: {
							kind: "user",
							id: wrongOwner ? "different-user" : ownerId,
						},
					})
				: Response.json({}, { status: 403 });
		if (path === "/api/v1/audit") {
			assert.equal(token, "Bearer " + application.credential);
			assert.equal(url.searchParams.get("principalKind"), "application");
			assert.equal(url.searchParams.get("principalId"), application.id);
			const executionId = url.searchParams.get("executionId");
			if (!executionId) return Response.json({ items: [], nextCursor: null });
			const id = executionId.replace("opaque-execution-", "");
			return Response.json({
				nextCursor: null,
				items: [
					{
						schemaVersion: 1,
						auditId: "fixture-audit",
						action: "task.authorization.accepted",
						result: "accepted",
						agentId: binding(id).agentId,
						conversationId: handles[id].conversationId,
						executionId,
						subject: { kind: "execution", subjectId: executionId },
						actor: { kind: "application", actorId: application.id },
						authorizationRecordId: "bound-authorization",
						originalPrincipal: {
							kind: "application",
							id: id === wrongAudit ? "other-application" : application.id,
						},
					},
				],
			});
		}
		if (path === "/api/v2/agents" && method === "POST") {
			assert.equal(token, "Bearer " + application.credential);
			const template = JSON.parse(init.body).source.templateId;
			assert.equal(events.at(-1).key, binding(template).idempotencyKey);
			return Response.json(
				{
					schemaVersion: 1,
					agentId: binding(template).agentId,
					replayed: false,
				},
				{ status: 201 },
			);
		}
		const parts = path.split("/");
		const id = taskTemplates.find((id) => binding(id).agentId === parts[4]);
		if (path.startsWith("/api/v2/agents/") && !path.endsWith("/state")) {
			assert.equal(token, "Bearer " + owner);
			return Response.json({
				schemaVersion: 2,
				agentId: binding(id).agentId,
				source: { kind: "standard", templateId: id },
				configuration: { owners: [{ userId: ownerId }] },
			});
		}
		assert.equal(token, "Bearer " + application.credential);
		if (path.endsWith("/state"))
			return Response.json({
				schemaVersion: 1,
				agentId: binding(id).agentId,
				status: "available",
				serviceAvailability: "ready",
			});
		if (method === "POST")
			return Response.json(
				{
					...handles[id],
					schemaVersion: 1,
					status: "accepted",
					messageId: "accepted",
				},
				{ status: 202 },
			);
		return Response.json(task(parts.at(-1).replace("opaque-execution-", "")));
	};
	const acceptance = (overrides = {}) =>
		runProductionTaskAcceptance({
			run,
			revision: 5,
			lane,
			release,
			input: { owner, application },
			attestation: attest,
			inputFile: "/fixture/material.json",
			deployCommand: "accept",
			kubeconfig: "/fixture/config",
			helm: (args) => {
				helmReads.push(args);
				return JSON.stringify(live);
			},
			kubectl: kube,
			identity: "service-account",
			request,
			writeReceipt: (receipt) => receipts.push(receipt),
			...overrides,
		});
	return {
		acceptance,
		events,
		receipts,
		helmReads,
		logReads,
		task,
		setOriginal: (value) => {
			original = value;
		},
		changeOwner: () => {
			wrongOwner = true;
		},
		changeAudit: (id) => {
			wrongAudit = id;
		},
	};
}

test("production Task acceptance verifies the human Owner, then admits and reads each Task as the bound application", async () => {
	const f = fixture();
	const fresh = await f.acceptance();
	assert.equal(fresh.passed, true);
	assert.equal(fresh.subjectCount, 1);
	assert.equal(fresh.primarySubjectVerified, true);
	assert.deepEqual(Object.keys(fresh.templates), taskTemplates);
	assert.deepEqual(f.helmReads, [
		[
			"--kubeconfig",
			"/fixture/config",
			"get",
			"values",
			lane.release,
			"-n",
			lane.helmHistoryNamespace,
			"--revision",
			"5",
			"-o",
			"json",
		],
	]);
	assert.equal(f.events[0].token, "Bearer " + owner);
	const submissions = f.events.filter(
		(event) => event.method === "POST" && event.path.endsWith("/tasks"),
	);
	assert.deepEqual(
		submissions.map((event) => event.path.split("/")[4]),
		taskTemplates.map((id) => binding(id).agentId),
	);
	assert.equal(
		f.events.filter(
			(event) => event.method === "POST" && event.path === "/api/v2/agents",
		).length,
		4,
	);
	assert.doesNotMatch(
		JSON.stringify(fresh),
		/papi_|opaque-(?:conversation|execution)|fixture-human|fixture-application/u,
	);
	f.setOriginal(fresh);
	const input = { owner, application, recheck: { ...run, tasks: handles } };
	f.events.length = 0;
	const again = await f.acceptance({ run: { run: "11", attempt: "2" }, input });
	assert.equal(again.passed, true);
	assert.deepEqual(again.originalAdmission, run);
	assert.deepEqual(f.logReads, [
		[lane.logStorage.current, "get", "secret", "deploy-log-10-1-plan"],
	]);
	assert.ok(
		f.events.length && f.events.every((event) => event.method === "GET"),
	);

	f.events.length = 0;
	f.setOriginal({ ...fresh, revision: 4 });
	await assert.rejects(
		f.acceptance({ run: { run: "11", attempt: "2" }, input }),
		/ORIGINAL_RELEASE_MISMATCH/u,
	);
	assert.equal(f.receipts.at(-1).passed, false);
	assert.deepEqual(
		f.events.map((event) => event.path),
		["/api/v2/me/api-identity"],
	);
});

test("a foreign audit fails that template, and a wrong human Owner stops before any POST", async () => {
	const f = fixture();
	f.changeAudit("pi");
	const receipt = await f.acceptance();
	assert.equal(receipt.passed, false);
	assert.equal(receipt.templates.pi.stage, "primary-application");
	assert.equal(receipt.templates.pi.releaseImage, true);
	assert.equal(receipt.templates.codex.passed, true);
	f.changeOwner();
	f.events.length = 0;
	await assert.rejects(f.acceptance(), /TASK_ACCEPTANCE_OWNER_UNAVAILABLE/u);
	assert.deepEqual(
		f.events.map((event) => event.method),
		["GET"],
	);
	assert.deepEqual(f.receipts.at(-1).templates, {});
});

test("an unexpected deployed release stops both admission and original task reads", async () => {
	const f = fixture();
	await assert.rejects(
		f.acceptance({ release: { ...release, sourceSha: "c".repeat(40) } }),
		/TASK_ACCEPTANCE_RELEASE_MISMATCH/u,
	);
	assert.deepEqual(f.events, []);
	assert.deepEqual(f.logReads, []);
	assert.equal(f.receipts.at(-1).passed, false);
});

test("a historical second-subject Task is recorded without reading it as the current Owner", async () => {
	const { task } = fixture();
	const requests = [];
	const agents = Object.fromEntries(
		taskTemplates.map((id) => [
			id,
			{ agentId: id, submitAs: id === "pi" ? "other" : "owner" },
		]),
	);
	const receipt = await runMatrix({
		input: { owner, agents },
		origin,
		runKey: "original-key",
		priorTasks: handles,
		inspect: async () => ({ imageMatches: true, primaryOwner: true }),
		journey: (args) =>
			runTaskJourney({
				...args,
				request: async (url, init) => {
					requests.push([args.agentId, init.method]);
					assert.equal(init.headers.authorization, `Bearer ${owner}`);
					assert.equal(
						url.pathname,
						`/api/v1/conversations/${args.priorTask.conversationId}/tasks/${args.priorTask.executionId}`,
					);
					return Response.json(task(args.agentId));
				},
			}),
	});
	assert.deepEqual(receipt.templates.pi, {
		passed: false,
		stage: "original-task-owned-by-other",
	});
	assert.equal(receipt.passed, false);
	assert.equal(receipt.subjectCount, 1);
	assert.equal(receipt.primarySubjectVerified, true);
	assert.deepEqual(requests, [
		["opencode", "GET"],
		["codex", "GET"],
		["claude", "GET"],
		["claude", "GET"],
	]);
});

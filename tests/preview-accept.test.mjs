import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptPreview } from "../deploy/ack/preview-accept.ts";
import { stepErrorCodes } from "../deploy/ack/step-error-codes.ts";

const state = {
	revision: 4,
	sourceSha: "a".repeat(40),
	branchSha256: "b".repeat(64),
	sourceRun: "deployment",
};
const uid = "aaaaaaaa-1111-2222-3333-444444444444";
const templates = ["codex", "claude", "opencode", "pi"];
const ownerCredential = `papi_${"a".repeat(43)}`;

function taskInput(recheck) {
	return {
		owner: ownerCredential,
		agents: Object.fromEntries(
			templates.map((id) => [
				id,
				{ agentId: `agent-${id}`, submitAs: "owner" },
			]),
		),
		...(recheck && { recheck }),
	};
}

function fixture(t, store = new Map(), selected = "p1") {
	const namespace = `agent-infra-preview-${selected}`;
	const work = realpathSync(mkdtempSync(join(tmpdir(), "accept-p1-")));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const env = { GITHUB_RUN_ID: "91", GITHUB_RUN_ATTEMPT: "1" };
	const dir = join(work, ".secrets", selected, "material");
	mkdirSync(dir, { recursive: true });
	const setTask = (input) =>
		writeFileSync(join(dir, "task-acceptance.json"), JSON.stringify(input));
	setTask(taskInput());
	const environment = join(work, "environments", selected);
	mkdirSync(environment, { recursive: true });
	const origin = `https://${selected}.example.test`;
	writeFileSync(
		join(environment, "certificate.json"),
		JSON.stringify({
			publicOrigin: origin,
			ingress: { host: new URL(origin).hostname },
		}),
	);
	writeFileSync(
		join(environment, "oidc-acceptance.json"),
		JSON.stringify({
			origin,
			users: { owner: "a".repeat(16), boundInDeploymentIdentities: true },
			receiptSha256: "c".repeat(64),
		}),
	);
	const calls = [];
	const ctx = {
		work,
		env,
		releaseFile: join(work, "release.json"),
		slot: { laneRoot: work, kubeconfig: "config", id: selected },
		kube(args, body) {
			if (args[0] === "get" && args[1] === "namespace") return uid;
			if (args[0] === "get" && args[1] === "secret")
				return store.has(args[2]) ? JSON.stringify(store.get(args[2])) : "";
			const obj = JSON.parse(body);
			const name = obj.metadata.name;
			assert.equal(obj.metadata.namespace, namespace);
			if (args[0] === "create") {
				assert(!store.has(name));
				const saved = {
					...obj,
					metadata: {
						...obj.metadata,
						uid: "object-uid",
						resourceVersion: "17",
					},
				};
				store.set(name, saved);
				return JSON.stringify(saved);
			}
			assert.equal(args[0], "replace");
			assert.equal(obj.metadata.uid, store.get(name).metadata.uid);
			assert.equal(
				obj.metadata.resourceVersion,
				store.get(name).metadata.resourceVersion,
			);
			store.set(name, obj);
			return name;
		},
		command(phase, mode) {
			assert.deepEqual([phase, mode], ["accept", "--task-api"]);
			const request = JSON.parse(
				readFileSync(env.AGENT_INFRA_TASK_ACCEPTANCE_FILE),
			);
			calls.push(request);
			const evidence = join(
				work,
				"state/acceptance",
				`${selected}-task-original`,
			);
			mkdirSync(evidence, { recursive: true });
			const receipt = {
				kind: "agent-infra-hosted-task-accept",
				...(selected === "p1" ? {} : { slot: selected, namespace }),
				run: env.GITHUB_RUN_ID,
				attempt: env.GITHUB_RUN_ATTEMPT,
				revision: state.revision,
				version: null,
				sourceSha: state.sourceSha,
				subjectCount: 1,
				primarySubjectVerified: true,
				oidcReceiptSha256: "c".repeat(64),
				passed: true,
				templates: Object.fromEntries(
					templates.map((id) => [
						id,
						{
							passed: true,
							persistedReply: true,
							modelCompleted: true,
							releaseImage: true,
						},
					]),
				),
			};
			writeFileSync(join(evidence, "receipt.json"), JSON.stringify(receipt));
			if (!request.recheck)
				writeFileSync(
					env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE,
					JSON.stringify({ codex: { conversationId: "opaque-task" } }),
				);
		},
	};
	const io = {
		deployed: () => state,
		restorePreviewMaterial: () => ({ identity: { uid } }),
		installedPreviewRelease: () => {},
	};
	return { ctx, io, calls, store, setTask };
}

test("p1 accept seals the original run and a retry reads the same Tasks", (t) => {
	const fresh = fixture(t);
	const passed = acceptPreview(fresh.ctx, fresh.io);
	assert.equal(passed.outcome.passed, true);
	assert.equal(passed.outcome.subjectCount, 1);
	assert.equal(passed.outcome.passedTemplateCount, 4);
	assert(!JSON.stringify(passed).includes(ownerCredential));
	assert(!JSON.stringify(passed).includes("opaque-task"));
	const sealed = fresh.store.get("preview-accept-91-1");
	assert.equal(sealed.immutable, true);
	assert.equal(sealed.metadata.ownerReferences[0].uid, uid);
	assert.ok(
		Buffer.from(sealed.data["tasks.json"], "base64")
			.toString()
			.includes("opaque-task"),
	);
	const retry = fixture(t, fresh.store);
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	assert.equal(acceptPreview(retry.ctx, retry.io).outcome.passed, true);
	assert.deepEqual(retry.calls[0].recheck, { run: "91", attempt: "1" });
	assert.equal(fresh.store.size, 2);
});

test("a p2 acceptance claim binds the original Task to p2 and refuses a p3 claim", (t) => {
	const f = fixture(t, new Map(), "p2");
	assert.equal(acceptPreview(f.ctx, f.io).outcome.passed, true);
	const claim = f.store.get("preview-accept-91-started");
	assert.equal(
		claim.metadata.ownerReferences[0].name,
		"agent-infra-preview-p2",
	);
	assert.equal(claim.metadata.ownerReferences[0].uid, uid);
	claim.metadata.ownerReferences[0].name = "agent-infra-preview-p3";
	const retry = fixture(t, f.store, "p2");
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	assert.throws(
		() => acceptPreview(retry.ctx, retry.io),
		/PREVIEW_ACCEPT_CLAIM_INVALID/,
	);
	assert.equal(retry.calls.length, 0);
});

test("a changed p1 revision prevents Task submission; an unsuccessful private command cannot pass", (t) => {
	const changed = fixture(t);
	let reads = 0;
	changed.io.deployed = () =>
		++reads === 1 ? state : { ...state, revision: 5 };
	assert.throws(
		() => acceptPreview(changed.ctx, changed.io),
		/PREVIEW_ACCEPT_REVISION_CHANGED/,
	);
	assert.equal(changed.calls.length, 0);
	const failed = fixture(t);
	const original = failed.ctx.command;
	failed.ctx.command = (...args) => {
		original(...args);
		throw Error("private diagnostic");
	};
	assert.equal(acceptPreview(failed.ctx, failed.io).outcome.passed, false);
	assert.equal(failed.store.get("preview-accept-91-1").immutable, true);
});

test("a retried run keeps its first selection across private configuration changes", (t) => {
	const other = { run: "82", attempt: "2" };
	for (const firstRecheck of [true, false]) {
		const first = fixture(t);
		if (firstRecheck) first.setTask(taskInput(other));
		acceptPreview(first.ctx, first.io);
		const retry = fixture(t, first.store);
		retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
		if (!firstRecheck) retry.setTask(taskInput(other));
		acceptPreview(retry.ctx, retry.io);
		assert.deepEqual(
			retry.calls[0].recheck,
			firstRecheck ? other : { run: "91", attempt: "1" },
		);
	}
});

test("p1 accept preserves the admitted Tasks when final sealing is interrupted", (t) => {
	const first = fixture(t);
	const name = "preview-accept-91-1";
	const submit = first.ctx.command;
	const readOrWrite = first.ctx.kube;
	const checkpoint = Buffer.from("opaque partial sample").toString("base64");
	first.ctx.command = (...args) => {
		const pending = first.store.get(name);
		assert.equal(
			first.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
			"true",
		);
		assert.equal(
			first.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_SECRET_UID,
			pending.metadata.uid,
		);
		pending.metadata.resourceVersion = "18";
		pending.data = { "checkpoint.json": checkpoint };
		submit(...args);
	};
	first.ctx.kube = (args, body) => {
		if (args[0] === "replace") {
			const sealed = JSON.parse(body);
			assert.equal(sealed.metadata.resourceVersion, "18");
			assert.equal(sealed.data["checkpoint.json"], checkpoint);
			throw Error("write interrupted");
		}
		return readOrWrite(args, body);
	};
	assert.throws(() => acceptPreview(first.ctx, first.io), /write interrupted/);
	const retry = fixture(t, first.store);
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	acceptPreview(retry.ctx, retry.io);
	assert.deepEqual(retry.calls[0].recheck, { run: "91", attempt: "1" });
	assert.equal(
		retry.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
		undefined,
	);
	assert.equal(first.store.get(name).data["checkpoint.json"], checkpoint);
});

test("p1 accept cannot seal a replacement for the original receipt Secret", (t) => {
	const first = fixture(t);
	const name = "preview-accept-91-1";
	const submit = first.ctx.command;
	first.ctx.command = (...args) => {
		submit(...args);
		first.store.get(name).metadata.uid = "new-object";
	};
	assert.throws(
		() => acceptPreview(first.ctx, first.io),
		/INSTALLATION_CHANGED/,
	);
	assert.equal(first.store.get(name).immutable, undefined);
});

for (const missing of ["certificate.json", "oidc-acceptance.json"]) {
	test(`p1 with a valid historical Task input and missing ${missing} writes no acceptance claim or evidence`, (t) => {
		const f = fixture(t);
		rmSync(join(f.ctx.work, "environments/p1", missing));
		assert.throws(
			() => acceptPreview(f.ctx, f.io),
			/PREVIEW_ACCEPT_INPUT_REQUIRED/,
		);
		assert.equal(f.store.size, 0);
		assert.equal(f.calls.length, 0);
	});
}

for (const selected of ["p1", "p5"]) {
	test(`${selected} validates fresh Task material before any claim, evidence or Task command`, (t) => {
		const missingAgent = taskInput();
		delete missingAgent.agents.pi;
		const otherSubmitter = taskInput();
		otherSubmitter.agents.pi.submitAs = "other";
		const missingOwner = taskInput();
		delete missingOwner.owner;
		for (const invalid of [{}, missingOwner, missingAgent, otherSubmitter]) {
			const f = fixture(t, new Map(), selected);
			f.setTask(invalid);
			assert.throws(
				() => acceptPreview(f.ctx, f.io),
				/PREVIEW_ACCEPT_INPUT_REQUIRED/,
			);
			assert.equal(f.store.size, 0);
			assert.equal(f.calls.length, 0);

			const retry = fixture(t, f.store, selected);
			retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
			acceptPreview(retry.ctx, retry.io);
			assert.equal(retry.calls[0].recheck, undefined);
			assert.equal(retry.store.get("preview-accept-91-2").immutable, true);
		}
	});
}

const optionalAgent = { template: "codex", key: `accept-${"b".repeat(32)}` };
const optionalAgentBody = {
	schemaVersion: 3,
	name: "Preview browser Agent",
	description: "Synthetic Agent creation contract",
	source: { kind: "standard", templateId: "codex" },
	coOwnerIds: [],
	availability: [],
	environment: [],
	secrets: [],
	defaultRelayKey: "controlled-key-material",
	modelConfiguration: {
		options: [
			{
				optionId: "model",
				endpointId: "relay",
				modelId: "model-a",
				reasoningLevels: ["low"],
			},
		],
		defaultOptionId: "model",
		defaultReasoningLevel: "low",
	},
};

for (const selected of ["p1", "p5"]) {
	test(`${selected} validates the selected optional Agent body before the first claim`, (t) => {
		const invalidBodies = [
			{},
			undefined,
			{ schemaVersion: 2, source: optionalAgentBody.source },
			{ schemaVersion: 3, source: { kind: "custom", templateId: "codex" } },
			{ ...optionalAgentBody, source: { kind: "standard", templateId: "pi" } },
			{ ...optionalAgentBody, defaultRelayKey: undefined },
			{ ...optionalAgentBody, modelConfiguration: undefined },
		];
		for (const body of invalidBodies) {
			const first = fixture(t, new Map(), selected);
			first.ctx.prepareAgentSchema = () => {
				assert.equal(first.store.size, 0);
				assert.equal(first.calls.length, 0);
			};
			first.setTask({
				...taskInput(),
				previewCreate: { ...optionalAgent, body },
			});
			assert.throws(
				() => acceptPreview(first.ctx, first.io),
				/PREVIEW_ACCEPT_INPUT_REQUIRED/,
			);
			assert.equal(first.store.size, 0);
			assert.equal(first.calls.length, 0);

			const retry = fixture(t, first.store, selected);
			retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
			const valid = {
				...taskInput(),
				previewCreate: { ...optionalAgent, body: optionalAgentBody },
			};
			let prepared = false;
			retry.ctx.prepareAgentSchema = () => {
				assert.equal(retry.store.size, 0);
				prepared = true;
			};
			retry.setTask(valid);
			acceptPreview(retry.ctx, retry.io);
			assert.equal(prepared, true);
			assert.deepEqual(retry.calls, [valid]);
			assert.equal(retry.store.get("preview-accept-91-2").immutable, true);
		}
	});
}

test("explicit and claimed rechecks preserve a historical other submitter without pending evidence", (t) => {
	const first = fixture(t, new Map(), "p5");
	const original = { run: "82", attempt: "2" };
	const input = { ...taskInput(original), previewCreate: optionalAgent };
	input.agents.pi.submitAs = "other";
	first.ctx.prepareAgentSchema = () =>
		assert.fail("recheck loaded creation dependencies");
	first.setTask(input);
	acceptPreview(first.ctx, first.io);
	assert.deepEqual(first.calls, [input]);
	assert.deepEqual([...first.store.keys()], ["preview-accept-91-started"]);
	assert.equal(
		first.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
		undefined,
	);

	for (const recheck of [undefined, { run: "83", attempt: "3" }]) {
		const retry = fixture(t, first.store, "p5");
		retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
		retry.ctx.prepareAgentSchema = first.ctx.prepareAgentSchema;
		retry.setTask({ ...input, recheck });
		acceptPreview(retry.ctx, retry.io);
		assert.deepEqual(retry.calls, [input]);
		assert.deepEqual([...retry.store.keys()], ["preview-accept-91-started"]);
		assert.equal(
			retry.ctx.env.AGENT_INFRA_PREVIEW_ADMISSION_CHECKPOINT,
			undefined,
		);
	}
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
const privateDetail = "synthetic private path, account, credential and task-id";
const genericFailure = "PREVIEW_TASK_ACCEPTANCE_FAILED";

function commandFixture(f, fail) {
	const { ctx, store } = f;
	const { work, env, releaseFile } = ctx;
	const namespace = "agent-infra-preview-p1";
	const environment = join(work, "environments/p1");
	const origin = "https://p1.example.test";
	const ownerId = "fixture-owner";
	const claimEvidence = "preview-accept-91-1";
	const registry = "registry.example.test/project";
	const repository = "AgoraIO-Extensions/agent-infra";
	const revision = state.revision;
	const image = (name) => ({
		repository: `ghcr.io/agoraio-extensions/agent-infra/${name}`,
		digest: `sha256:${hash(name)}`,
	});
	const pin = (template) => {
		const name = `agent-runtime-${template}`;
		return `${registry}/${name}@${image(name).digest}`;
	};
	const manifest = (roles) => ({
		schemaVersion: 1,
		platform: "linux/amd64",
		commitSha: state.sourceSha,
		images: Object.fromEntries(
			Object.entries(roles).map(([role, name]) => [role, image(name)]),
		),
	});
	const release = {
		source: { repository, sha: state.sourceSha, releaseRun: 12, attempt: 1 },
		manifests: {
			"platform-amd64": manifest({
				web: "web",
				platformApi: "platform-api",
				platformWorker: "platform-worker",
				enterpriseDirectorySync: "enterprise-directory-sync",
			}),
			"runtime-host": manifest({
				runtimeHost: "agent-runtime-host",
				customBase: "custom-agent-base",
			}),
			"templates-amd64": manifest(
				Object.fromEntries(templates.map((id) => [id, `agent-runtime-${id}`])),
			),
		},
	};
	const json = (path, data) =>
		writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
	chmodSync(join(environment, "certificate.json"), 0o600);
	chmodSync(join(environment, "oidc-acceptance.json"), 0o600);
	json(releaseFile, release);
	json(join(environment, "lane.json"), {
		namespace,
		environment: "p1",
		release: "agent-infra",
		cluster: { kubeSystemUid: "fixture-system-uid" },
		productionHosts: [],
		images: { pullPrefix: registry, pullSecret: "fixture-pull" },
	});
	json(join(environment, "oidc-acceptance.json"), {
		origin,
		users: {
			owner: hash(ownerId).slice(0, 16),
			boundInDeploymentIdentities: true,
		},
		receiptSha256: "c".repeat(64),
	});
	const live = {
		publicOrigin: origin,
		platformWeb: { loginMode: "oidc" },
		deploymentRelease: structuredClone(release),
		configuration: {
			api: {
				"deployment-identities.json": encode({
					subjects: { owner: { userId: ownerId } },
				}),
				"oidc.json": encode({ issuer: "https://oidc.example.test" }),
			},
		},
		imageCaches: { images: templates.map(pin) },
	};
	if (fail === "release") live.deploymentRelease.source.sha = privateDetail;
	if (fail === "oidc") live.platformWeb.loginMode = privateDetail;
	if (fail === "images") live.imageCaches.images = [privateDetail];
	const eventPath = join(work, "event.json");
	json(eventPath, { inputs: { slot: "p1", command: "accept" } });
	const callsPath = join(work, "http-calls");
	writeFileSync(callsPath, "");
	const pods = Object.fromEntries(
		templates.map((template) => {
			const agent = `agent-${template}`;
			return [
				hash(agent).slice(0, 32),
				{
					metadata: {
						namespace,
						annotations: {
							"agent-infra.agora.io/agent-id": agent,
							"agent-infra.agora.io/session-id": `conversation-${template}`,
						},
					},
					spec: { containers: [{ name: "runtime", image: pin(template) }] },
					status: {
						containerStatuses: [
							{ name: "runtime", ready: true, imageID: pin(template) },
						],
					},
				},
			];
		}),
	);
	const secretPath = join(work, "admission-secret.json");
	const bin = join(work, "bin");
	mkdirSync(bin);
	const shim = (name, run, data) =>
		writeFileSync(
			join(bin, name),
			"#!" +
				process.execPath +
				"\n(" +
				run.toString() +
				")(" +
				JSON.stringify(data) +
				", require);\n",
			{ mode: 0o700 },
		);
	shim("helm", fakeHelm, {
		status: {
			version: fail === "state" ? privateDetail : revision,
			info: { status: "deployed" },
			name: "agent-infra",
			namespace,
		},
		live,
	});
	shim("kubectl", fakeKubectl, { secretPath, pods, namespace, uid });
	const preload = join(work, "fetch-fixture.mjs");
	writeFileSync(
		preload,
		[
			"import { appendFileSync } from 'node:fs';",
			"const fixture = " +
				JSON.stringify({ callsPath, ownerId, fail, detail: privateDetail }) +
				";",
			"globalThis.fetch = (" +
				fakeTaskFetch.toString() +
				").bind(null, appendFileSync, fixture);",
		].join("\n"),
	);
	Object.assign(env, {
		PATH: bin,
		GITHUB_REPOSITORY: repository,
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_EVENT_PATH: eventPath,
		AGENT_INFRA_KUBECONFIG: "synthetic-config",
		AGENT_INFRA_STATE_DIR: join(work, "state"),
		AGENT_INFRA_RELEASE_FILE: releaseFile,
	});
	let command;
	ctx.command = () => {
		if (fail === "task-input")
			writeFileSync(env.AGENT_INFRA_TASK_ACCEPTANCE_FILE, privateDetail);
		const secret = structuredClone(store.get(claimEvidence));
		if (fail === "checkpoint") secret.metadata.uid = privateDetail;
		if (fail === "original") delete secret.data;
		json(secretPath, secret);
		const initial = readFileSync(secretPath, "utf8");
		command = spawnSync(
			process.execPath,
			[
				"--import",
				preload,
				fileURLToPath(
					new URL("../deploy/ack/preview-task-acceptance.ts", import.meta.url),
				),
				work,
			],
			{ env, encoding: "utf8", timeout: 15_000 },
		);
		assert.ifError(command.error);
		const updated = readFileSync(secretPath, "utf8");
		if (updated !== initial) store.set(claimEvidence, JSON.parse(updated));
		if (command.status !== 0) throw Error(genericFailure);
	};
	return {
		get command() {
			return command;
		},
		get calls() {
			return readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean);
		},
		receipt() {
			const directory = join(work, "state", "acceptance");
			const [entry] = readdirSync(directory);
			return JSON.parse(
				readFileSync(join(directory, entry, "receipt.json"), "utf8"),
			);
		},
	};
}

function fakeHelm({ status, live }) {
	const [verb, target] = process.argv.slice(4);
	if (verb === "status") console.log(JSON.stringify(status));
	else if (verb === "get" && target === "values")
		console.log(JSON.stringify(live));
	else process.exitCode = 1;
}

function fakeKubectl({ secretPath, pods, namespace, uid }, require) {
	const fs = require("node:fs");
	const args = process.argv.slice(5);
	const [verb, resource] = args;
	if (verb === "get" && resource === "namespace") {
		console.log(
			JSON.stringify({
				metadata: {
					uid,
					name: namespace,
					labels: { "agent-infra.agora.io/environment": "p1" },
				},
			}),
		);
	} else if (verb === "get" && resource === "secret") {
		console.log(fs.readFileSync(secretPath, "utf8"));
	} else if (verb === "get" && resource === "pods") {
		const [, agentHash] = /agent-ref=agent-([a-f0-9]+)/u.exec(
			args[args.indexOf("-l") + 1],
		);
		console.log(JSON.stringify({ items: [pods[agentHash]] }));
	} else if (verb === "replace") {
		const secret = JSON.parse(fs.readFileSync(0, "utf8"));
		secret.metadata.resourceVersion = String(
			Number(secret.metadata.resourceVersion) + 1,
		);
		fs.writeFileSync(secretPath, JSON.stringify(secret));
		console.log(JSON.stringify(secret));
	} else process.exitCode = 1;
}

function fakeTaskFetch(
	appendCall,
	{ callsPath, ownerId, fail, detail },
	url,
	options,
) {
	appendCall(callsPath, `${options.method} ${url.pathname}\n`);
	const principal = { kind: "user", id: ownerId };
	const segments = url.pathname.split("/");
	if (segments.at(-1) === "api-identity") {
		if (fail === "owner") return new Response(detail, { status: 503 });
		return Response.json({
			schemaVersion: 1,
			credentialId: "synthetic-credential",
			principal,
		});
	}
	const agentId = url.searchParams.get("agentId") ?? segments[4];
	const template = agentId?.startsWith("agent-")
		? agentId.slice(6)
		: segments[4].slice("conversation-".length);
	const task = {
		conversationId: `conversation-${template}`,
		executionId: `execution-${template}`,
		messageId: `message-${template}`,
	};
	if (url.pathname.startsWith("/api/v2/agents/"))
		return Response.json({
			schemaVersion: 2,
			agentId,
			source: { kind: "standard", templateId: template },
			configuration: { owners: [{ userId: ownerId }] },
		});
	if (options.method === "POST")
		return Response.json(
			{ schemaVersion: 1, ...task, status: "accepted" },
			{ status: 202 },
		);
	if (url.pathname === "/api/v1/audit")
		return Response.json({
			nextCursor: null,
			items: [
				{
					schemaVersion: 1,
					auditId: "synthetic-audit",
					action: "task.authorization.accepted",
					result: "accepted",
					agentId,
					...task,
					subject: { kind: "execution", subjectId: task.executionId },
					actor: { kind: "user", actorId: ownerId },
					authorizationRecordId: "synthetic-record",
					originalPrincipal: principal,
				},
			],
		});
	return Response.json({
		schemaVersion: 1,
		...task,
		status: fail === "after-admission" ? "failed" : "completed",
		output: "READY",
		events: [
			{
				kind: "event",
				...task,
				type: "execution.operation",
				payload: {
					kind: "model",
					phase: "completed",
					operationRef: "op",
					attemptRef: "attempt",
					model: { modelId: "fixture" },
				},
			},
			{
				kind: "event",
				...task,
				type: "text.delta",
				payload: { text: "READY" },
			},
		],
	});
}

test("the protected preview command distinguishes failures before preparing admissions", async (t) => {
	for (const [failure, stage, calls] of [
		["state", "INSTALLATION_BINDING", []],
		["release", "INSTALLATION_BINDING", []],
		["oidc", "OIDC_EVIDENCE", []],
		["task-input", "ACCEPTANCE_INPUT", []],
		["owner", "OWNER_READBACK", ["GET /api/v2/me/api-identity"]],
		["images", "TEMPLATE_IMAGES", ["GET /api/v2/me/api-identity"]],
		["checkpoint", "ADMISSION_PREPARATION", ["GET /api/v2/me/api-identity"]],
	]) {
		await t.test(failure, (t) => {
			const f = fixture(t);
			f.setTask({
				...taskInput(),
				previewCreate: { ...optionalAgent, body: optionalAgentBody },
			});
			const child = commandFixture(f, failure);
			assert.throws(
				() => acceptPreview(f.ctx, f.io),
				/PREVIEW_ACCEPT_ADMISSIONS_UNAVAILABLE/,
			);
			assert.equal(child.command.status, 1);
			assert.equal(child.command.stdout, "");
			assert.deepEqual(child.calls, calls);
			assert.equal(child.receipt().passed, false);
			assert.deepEqual(child.receipt().templates, {});
			assert.equal(
				existsSync(f.ctx.env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
				false,
			);
			assert.equal(f.store.get("preview-accept-91-started").immutable, true);
			assert.equal(f.store.get("preview-accept-91-1").immutable, undefined);
			assert.deepEqual(stepErrorCodes(child.command.stderr), [genericFailure]);
			assert.equal(
				child.command.stderr,
				`preview-task-acceptance stage=${stage}\n${genericFailure}\n`,
			);
		});
	}
});

const ownerRead = "GET /api/v2/me/api-identity";
const freshTaskPosts = templates.map(
	(template) => `POST /api/v1/agents/agent-${template}/tasks`,
);
const taskPosts = (calls) =>
	calls.filter((call) => call.startsWith("POST ")).sort();

test("the protected preview command accepts four Tasks and reuses the existing claim for read-only checks", (t) => {
	const first = fixture(t);
	const fresh = commandFixture(first);
	const { outcome } = acceptPreview(first.ctx, first.io);
	assert.equal(outcome.passed, true);
	assert.equal(outcome.passedTemplateCount, 4);
	assert.equal(fresh.command.status, 0);
	assert.equal(fresh.command.stdout, "");
	assert.equal(fresh.command.stderr, "");
	assert.deepEqual(taskPosts(fresh.calls), [...freshTaskPosts].sort());
	const sealed = structuredClone(first.store);
	assert.equal(sealed.get("preview-accept-91-1").immutable, true);
	assert.equal(
		Object.keys(
			JSON.parse(
				Buffer.from(
					sealed.get("preview-accept-91-1").data["tasks.json"],
					"base64",
				),
			),
		).length,
		4,
	);

	const retry = fixture(t, first.store);
	retry.ctx.env.GITHUB_RUN_ATTEMPT = "2";
	const recheck = commandFixture(retry);
	assert.deepEqual(acceptPreview(retry.ctx, retry.io).outcome, outcome);
	assert.equal(recheck.command.status, 0);
	assert.equal(recheck.command.stderr, "");
	assert.deepEqual(
		recheck.calls,
		fresh.calls.filter((call) => call.startsWith("GET ")),
	);
	assert.deepEqual(recheck.receipt().originalAdmission, {
		run: "91",
		attempt: "1",
	});
	assert.equal(
		existsSync(retry.ctx.env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
		false,
	);
	assert.deepEqual(retry.store, sealed);

	const damaged = fixture(t, structuredClone(sealed));
	damaged.ctx.env.GITHUB_RUN_ATTEMPT = "3";
	const missing = commandFixture(damaged, "original");
	assert.equal(acceptPreview(damaged.ctx, damaged.io).outcome.passed, false);
	assert.equal(missing.command.status, 1);
	assert.deepEqual(missing.calls, [ownerRead]);
	assert.deepEqual(missing.receipt().templates, {});
	assert.equal(
		missing.command.stderr,
		"preview-task-acceptance stage=ORIGINAL_TASK_READBACK\n" +
			genericFailure +
			"\n",
	);
	assert.equal(
		existsSync(damaged.ctx.env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
		false,
	);
	assert.deepEqual(damaged.store, sealed);
});

test("a failed preview Task after admission uses the existing failure log and retains the admitted Task", (t) => {
	const f = fixture(t);
	const child = commandFixture(f, "after-admission");
	const { outcome } = acceptPreview(f.ctx, f.io);
	assert.equal(outcome.passed, false);
	assert.equal(outcome.passedTemplateCount, 0);
	assert.equal(child.command.status, 1);
	assert.equal(child.command.stderr, `${genericFailure}\n`);
	assert.deepEqual(taskPosts(child.calls), [...freshTaskPosts].sort());
	assert.equal(f.store.get("preview-accept-91-1").immutable, true);
	assert.deepEqual(
		Object.values(child.receipt().templates).map(({ stage }) => stage),
		Array(4).fill("persisted-reply"),
	);
});

test("a blocked receipt directory reports the preparation failure through the protected command", (t) => {
	const f = fixture(t);
	const child = commandFixture(f);
	writeFileSync(f.ctx.env.AGENT_INFRA_STATE_DIR, privateDetail);
	assert.throws(
		() => acceptPreview(f.ctx, f.io),
		/PREVIEW_ACCEPT_RECEIPT_UNAVAILABLE/,
	);
	assert.equal(child.command.status, 1);
	assert.equal(child.command.stdout, "");
	assert.deepEqual(child.calls, []);
	assert.equal(
		existsSync(f.ctx.env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
		false,
	);
	assert.equal(f.store.get("preview-accept-91-1").immutable, undefined);
	assert.deepEqual(stepErrorCodes(child.command.stderr), [genericFailure]);
	assert.equal(
		child.command.stderr,
		"preview-task-acceptance stage=RECEIPT_PREPARATION\n" +
			genericFailure +
			"\n",
	);
});

test("an untrusted invocation emits the generic error without a phase diagnosis", (t) => {
	const f = fixture(t);
	const child = commandFixture(f);
	f.ctx.env.GITHUB_REF_PROTECTED = "false";
	assert.throws(
		() => acceptPreview(f.ctx, f.io),
		/PREVIEW_ACCEPT_RECEIPT_UNAVAILABLE/,
	);
	assert.equal(child.command.status, 1);
	assert.equal(child.command.stderr, `${genericFailure}\n`);
	assert.deepEqual(child.calls, []);
	assert.equal(
		existsSync(f.ctx.env.AGENT_INFRA_PREVIEW_ADMISSIONS_FILE),
		false,
	);
	assert.equal(f.store.get("preview-accept-91-1").immutable, undefined);
});

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptPreview } from "../deploy/ack/preview-accept.ts";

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
	const work = mkdtempSync(join(tmpdir(), "accept-p1-"));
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

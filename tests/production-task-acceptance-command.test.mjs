import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { workloadResourceNameV1 } from "../apps/platform-worker/src/workload-resource-name.ts";
import { acceptanceAgentBinding } from "../deploy/ack/task-acceptance-provision.ts";

const app = fileURLToPath(new URL("..", import.meta.url));
const entry = join(app, "deploy/ack/production-task-acceptance-command.ts");
const old = process.env.SYNTHETIC_LEGACY_TASK_SHELL;
const privateMarker = "SYNTHETIC_PRIVATE_COMMAND_DIAGNOSTIC";
const namespace = "agent-infra";
const history = "agent-infra-helm-history";
const templates = ["opencode", "codex", "claude", "pi"];
const origin = "https://task-fixture.invalid";
const sha = "a".repeat(40);
const ownerId = "fixture-owner";
const owner = `papi_${"A".repeat(43)}`;
const application = {
	id: "fixture-application",
	credential: `papi_${"B".repeat(43)}`,
	bodies: Object.fromEntries(
		templates.map((templateId) => [
			templateId,
			{ schemaVersion: 3, source: { kind: "standard", templateId } },
		]),
	),
};
const digest = `sha256:${"1".repeat(64)}`;
const publication = {
	version: "v1.2.3",
	source: {
		repository: "AgoraIO-Extensions/agent-infra",
		sha,
		releaseRun: 8,
		attempt: 1,
	},
	manifests: {
		"templates-amd64": {
			schemaVersion: 1,
			commitSha: sha,
			platform: "linux/amd64",
			images: Object.fromEntries(
				templates.map((id) => [
					id,
					{
						repository: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${id}`,
						digest,
					},
				]),
			),
		},
	},
};
const hash = (value) => createHash("sha256").update(value).digest("hex");
const refs = templates.map(
	(id) => `mirror.invalid/fixture/app/agent-runtime-${id}@${digest}`,
);
const subjects = Object.fromEntries(
	templates.map((id, index) => {
		const { agentId } = acceptanceAgentBinding({
			templateId: id,
			principalId: application.id,
		});
		return [
			id,
			{
				agentId,
				name: workloadResourceNameV1(agentId),
				image: refs[index],
				conversationId: `fixture-conversation-${id}`,
				executionId: `fixture-execution-${id}`,
			},
		];
	}),
);
const handles = Object.fromEntries(
	Object.entries(subjects).map(([id, { conversationId, executionId }]) => [
		id,
		{ conversationId, executionId },
	]),
);
const live = {
	publicOrigin: origin,
	platformWeb: { loginMode: "oidc" },
	deploymentRelease: publication,
	imageCaches: { images: refs },
	configuration: {
		api: {
			"deployment-identities.json": Buffer.from(
				JSON.stringify({
					subjects: { owner: { userId: ownerId } },
				}),
			).toString("base64"),
		},
	},
};

function fixture(t, { prefix = history, variant, taskInput = { owner } } = {}) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "production-task-command-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function write(path, value, mode = 0o600) {
		const file = join(root, path);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode },
		);
		return file;
	}
	write("values-prod.yaml", "");
	write("environments/prod/lane.json", {
		namespace,
		release: namespace,
		helmHistoryNamespace: prefix,
		cluster: { kubeSystemUid: "fixture-cluster" },
		images: { pullPrefix: "mirror.invalid/fixture/app" },
	});
	write("environments/prod/oidc-acceptance.json", {
		origin,
		receiptSha256: "b".repeat(64),
		users: {
			boundInDeploymentIdentities: true,
			owner: hash(ownerId).slice(0, 16),
		},
	});
	write(".secrets/prod/material/installation.json", {
		namespaceUid: "fixture-namespace",
		installationId: "fixture-install",
	});
	const input = write("input.json", taskInput);
	const kubeconfig = write("kubeconfig", "synthetic");
	const release = write("release.json", publication);
	const trace = write("trace", "");
	const tool = write(
		"fixture-tool.mjs",
		`
import { appendFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const tool = process.argv[2];
const args = process.argv.slice(3);
appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify([tool, ...args]) + "\\n");
if (args.shift() !== "--kubeconfig" || args.shift() !== process.env.AGENT_INFRA_KUBECONFIG) process.exit(4);
function finishGuard(stage) {
	if (process.env.FIXTURE_VARIANT !== stage + "-nonzero") return;
	console.error(${JSON.stringify(privateMarker)});
	process.exit(3);
}
if (tool === "helm") {
	if (args[0] === "history") {
		console.log(JSON.stringify(process.env.FIXTURE_VARIANT === "history" ? [] : [{ revision: 9, status: "deployed" }]));
		finishGuard("history");
	} else if (args[0] === "get" && args[1] === "values") {
		if (process.env.FIXTURE_VARIANT === "helm") {
			console.error(${JSON.stringify(privateMarker)});
			process.exit(3);
		}
		const live = ${JSON.stringify(live)};
		if (process.env.FIXTURE_VARIANT === "release") live.deploymentRelease.source.sha = "c".repeat(40);
		console.log(JSON.stringify(live));
	} else process.exit(4);
} else if (tool === "kubectl") {
	args.shift();
	if (args[0] === "auth") {
		console.log(process.env.FIXTURE_VARIANT === "log-permission" ? "no" : "yes");
	} else if (args[2] === "kube-system") {
		console.log(process.env.FIXTURE_VARIANT === "cluster" ? "foreign" : "fixture-cluster");
		finishGuard("cluster");
	} else if (args[2] === ${JSON.stringify(namespace)}) {
		console.log(JSON.stringify({ metadata: { name: ${JSON.stringify(namespace)},
			uid: process.env.FIXTURE_VARIANT === "installation" ? "foreign" : "fixture-namespace",
			labels: { "agent-infra.agora.io/environment": "prod", "agent-infra.agora.io/bootstrap-id": "fixture-install" }
		} }));
		finishGuard("namespace");
	} else if (args[2] === "agent-infra-deploy-logs") {
		console.log("agent-infra-deploy-logs/production-deployer/deploy-executor-logs");
	} else if (args.includes("secret") && args.includes("deploy-log-11-1-plan")) {
		console.log(readFileSync(process.env.FIXTURE_ORIGINAL, "utf8"));
	} else if (args.includes("pods")) {
		const selector = args[args.indexOf("-l") + 1];
		const bound = Object.values(${JSON.stringify(subjects)}).find(({ agentId }) =>
			selector.includes(createHash("sha256").update(agentId).digest("hex").slice(0, 32)));
		if (!bound) process.exit(4);
		const { name, agentId, conversationId, image } = bound;
		const container = selector.startsWith("agent-infra.agora.io/agent=") ? "agent" : "runtime";
		console.log(JSON.stringify({ items: [{
			metadata: { name: name + "-0", namespace: ${JSON.stringify(namespace)}, labels: { "agent-infra.agora.io/agent": name },
				ownerReferences: [{ controller: true, kind: "StatefulSet", apiVersion: "apps/v1", name, uid: "fixture-sts" }],
				annotations: { "agent-infra.agora.io/agent-id": agentId, "agent-infra.agora.io/session-id": conversationId } },
			spec: { serviceAccountName: name, containers: [{ name: container, image }] },
			status: { phase: "Running", containerStatuses: [{ name: container, imageID: image, ready: true }] },
		}] }));
	} else process.exit(4);
} else process.exit(4);
`,
	);
	for (const name of ["helm", "kubectl"]) {
		write(
			`bin/${name}`,
			`#!/bin/sh\nexec "${process.execPath}" "${tool}" ${name} "$@"\n`,
			0o700,
		);
	}
	const fetch = write(
		"fetch.mjs",
		`
import { appendFileSync } from "node:fs";
const subjects = ${JSON.stringify(subjects)};
globalThis.fetch = async (input, init) => {
	const url = new URL(input);
	const { pathname: path, searchParams: query } = url;
	const variant = process.env.FIXTURE_VARIANT;
	const method = init?.method ?? "GET";
	const token = new Headers(init.headers).get("authorization");
	const owner = token === ${JSON.stringify(`Bearer ${owner}`)};
	const application = token === ${JSON.stringify(`Bearer ${application.credential}`)};
	const applicationId = ${JSON.stringify(application.id)};
	const ownerId = ${JSON.stringify(ownerId)};
	const key = new Headers(init.headers).get("idempotency-key");
	appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(["fetch", method, path,
		owner ? "owner" : application ? "application" : "unverified", key]) + "\\n");
	if (url.origin !== ${JSON.stringify(origin)}) throw new Error("synthetic origin drift");
	if (path === "/api/v2/me/api-identity" && owner)
		return Response.json({ schemaVersion: 1, credentialId: "fixture-credential",
			principal: { kind: "user", id: variant === "owner-permission" ? "different-owner" : ownerId } });
	if (path === "/api/v2/agents" && method === "POST" && application) {
		const { agentId } = subjects[JSON.parse(init.body).source.templateId];
		return Response.json({ schemaVersion: 1, agentId, replayed: false }, { status: 201 });
	}
	const [id, subject] = Object.entries(subjects).find(([, subject]) =>
		path.includes(subject.agentId) || path.includes(subject.executionId) || query.get("executionId") === subject.executionId) ?? [];
	if (path === "/api/v1/audit" && application && query.get("principalKind") === "application" && query.get("principalId") === applicationId) {
		if (variant === "application-permission") return Response.json({}, { status: 403 });
		if (!subject) return Response.json({ nextCursor: null, items: [] });
		const { agentId, conversationId, executionId } = subject;
		return Response.json({ nextCursor: null, items: [{ schemaVersion: 1, auditId: "fixture-audit", result: "accepted",
			action: "task.authorization.accepted", agentId, conversationId, executionId,
			subject: { kind: "execution", subjectId: executionId }, actor: { kind: "application", actorId: applicationId },
			authorizationRecordId: "fixture-authorization", originalPrincipal: { kind: "application", id: applicationId } }] });
	}
	if (!subject) throw new Error(${JSON.stringify(privateMarker)});
	const { agentId, conversationId, executionId } = subject;
	if (path === "/api/v2/agents/" + agentId && owner) return Response.json({ schemaVersion: 2, agentId,
		source: { kind: "standard", templateId: id }, configuration: { owners: [{ userId: ownerId }] } });
	if (!application) throw new Error(${JSON.stringify(privateMarker)});
	if (path.endsWith("/state")) return Response.json({ schemaVersion: 1, agentId, status: "available", serviceAvailability: "ready" });
	if (path.endsWith("/cancel")) return Response.json({}, { status: 202 });
	if (method === "POST") {
		if (variant === "unknown" && id === "opencode") throw new Error(${JSON.stringify(privateMarker)});
		return Response.json({ schemaVersion: 1, status: "accepted", conversationId, executionId, messageId: "fixture-message" }, { status: 202 });
	}
	if (variant === "SIGTERM" || variant === "SIGINT") {
		setImmediate(() => process.kill(process.pid, variant));
		await new Promise((_, reject) => {
			const timeout = setTimeout(() => reject(new Error("fixture signal was not handled")), 3_000);
			init.signal.addEventListener("abort", () => {
				clearTimeout(timeout);
				reject(init.signal.reason);
			}, { once: true });
		});
	}
	const base = { kind: "event", conversationId, executionId };
	return Response.json({ schemaVersion: 1, status: "completed", output: "READY", conversationId, executionId, events: [
		{ ...base, type: "execution.operation", payload: { kind: "model", phase: "completed", operationRef: "op", attemptRef: "attempt", model: { modelId: "fixture-model" } } },
		{ ...base, type: "text.delta", payload: { text: "READY" } },
	] });
};
`,
	);
	const state = join(root, "state");
	if (old) {
		for (const path of [
			"deploy.sh",
			"scripts/task-acceptance.mjs",
			"scripts/deployment-release.mjs",
			"scripts/image-registry.mjs",
		]) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			copyFileSync(join(old, path), join(root, path));
		}
	}
	function run(
		extra = {},
		args = ["--deployment-root", root, "--env", "prod"],
	) {
		return spawnSync(
			old ? "/bin/bash" : process.execPath,
			old
				? [join(root, "deploy.sh"), "prod", "accept", "--task-api"]
				: [entry, ...args],
			{
				encoding: "utf8",
				timeout: 35_000,
				env: {
					PATH: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
					HOME: root,
					TMPDIR: root,
					NODE_OPTIONS: `--import=${fetch}`,
					AGENT_INFRA_KUBECONFIG: kubeconfig,
					AGENT_INFRA_STATE_DIR: state,
					AGENT_INFRA_RELEASE_FILE: release,
					AGENT_INFRA_TASK_ACCEPTANCE_FILE: input,
					AGENT_INFRA_ACCEPTANCE_REVISION: "9",
					GITHUB_WORKSPACE: app,
					GITHUB_RUN_ID: "11",
					GITHUB_RUN_ATTEMPT: "1",
					DEPLOY_COMMAND: "accept",
					FIXTURE_VARIANT: variant ?? "",
					FIXTURE_TRACE: trace,
					...extra,
				},
			},
		);
	}
	return {
		run,
		root,
		state,
		kubeconfig,
		write,
		input,
		commands: () =>
			readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
	};
}

function readReceipt(result, root) {
	const lines = result.stdout.trimEnd().split("\n");
	assert.equal(lines.length, 2, result.stdout);
	const [json, pointer] = lines;
	assert.ok(
		pointer.startsWith(`receipt: ${join(root, "state/acceptance/prod-task-")}`),
	);
	const file = pointer.slice("receipt: ".length);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
	assert.equal(readFileSync(file, "utf8"), `${json}\n`);
	return JSON.parse(json);
}

test("cluster, history and installation drift or unsuccessful reads stop before receipts or Task traffic", (t) => {
	for (const [variant, code, count] of [
		["cluster", "TASK_ACCEPTANCE_CLUSTER_MISMATCH", 1],
		["cluster-nonzero", "TASK_ACCEPTANCE_CLUSTER_MISMATCH", 1],
		["history", "TASK_ACCEPTANCE_HISTORY_UNAVAILABLE", 2],
		["history-nonzero", "TASK_ACCEPTANCE_HISTORY_UNAVAILABLE", 2],
		["installation", "TASK_ACCEPTANCE_INSTALLATION_MISMATCH", 3],
		["namespace-nonzero", "TASK_ACCEPTANCE_INSTALLATION_MISMATCH", 3],
	]) {
		const f = fixture(t, { variant });
		const result = f.run();
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stdout, "");
		if (!old) assert.equal(result.stderr, code + "\n");
		assert.equal(f.commands().length, count);
		assert.equal(result.stderr.includes(privateMarker), false);
	}
});

test("interactive preview target support does not admit a preview through the Task command", {
	skip: !!old,
}, (t) => {
	const f = fixture(t);
	const result = f.run({}, ["--deployment-root", f.root, "--env", "p1"]);
	assert.equal(result.status, 2);
	assert.equal(result.stderr, "TASK_ACCEPTANCE_TARGET_INVALID\n");
	assert.equal(result.stdout, "");
	assert.deepEqual(f.commands(), []);
});

test("a rejected Task input writes the original failed receipt and exits nonzero", (t) => {
	const f = fixture(t);
	const result = f.run();
	assert.equal(result.status, 1, result.stderr);
	assert.equal(
		result.stderr,
		"TASK_ACCEPTANCE_FAILED\ncause: TASK_ACCEPTANCE_INPUT_INVALID\n",
	);
	assert.deepEqual(readReceipt(result, f.root), {
		kind: "agent-infra-hosted-task-accept",
		version: publication.version,
		sourceSha: sha,
		revision: 9,
		run: "11",
		attempt: "1",
		templates: {},
		subjectCount: 0,
		primarySubjectVerified: false,
		passed: false,
		oidcReceiptSha256: "b".repeat(64),
	});
	assert.deepEqual(
		f.commands().map((command) => command[0]),
		["kubectl", "helm", "kubectl", "helm"],
	);
});

const taskRequests = (commands, method, suffix = "/tasks") =>
	commands.filter(
		(row) => row[0] === "fetch" && row[1] === method && row[2].endsWith(suffix),
	);

test("the production command binds four Task results and rechecks their original admissions without another POST", (t) => {
	const first = fixture(t, {
		prefix: namespace,
		taskInput: { owner, application },
	});
	const initial = first.run();
	assert.equal(initial.status, 0, initial.stderr);
	assert.equal(initial.stderr, "");
	const receipt = readReceipt(initial, first.root);
	assert.deepEqual(
		[receipt.passed, receipt.subjectCount, receipt.primarySubjectVerified],
		[true, 1, true],
	);
	assert.deepEqual(Object.keys(receipt.templates), templates);
	for (const template of templates)
		assert.equal(receipt.templates[template].passed, true);
	assert.equal(taskRequests(first.commands(), "POST").length, 4);
	assert.equal(
		taskRequests(first.commands(), "POST").every(
			(row) => row[3] === "application",
		),
		true,
	);
	assert.equal(
		first
			.commands()
			.some((row) => row[0] === "helm" && row.includes("history")),
		false,
	);
	assert.equal(initial.stdout.includes(application.credential), false);
	assert.equal(initial.stdout.includes(subjects.codex.executionId), false);

	const second = fixture(t, {
		taskInput: {
			owner,
			application,
			recheck: { run: "11", attempt: "1", tasks: handles },
		},
	});
	const original = second.write("original-log.json", {
		data: {
			"output.log.gz": gzipSync(JSON.stringify(receipt)).toString("base64"),
		},
	});
	const replay = second.run({
		GITHUB_RUN_ATTEMPT: "2",
		PRODUCTION_DEPLOY_IDENTITY: "service-account",
		FIXTURE_ORIGINAL: original,
	});
	assert.equal(replay.status, 0, replay.stderr);
	const retained = readReceipt(replay, second.root);
	assert.deepEqual(retained.originalAdmission, { run: "11", attempt: "1" });
	for (const template of templates) {
		const { lastHttpStatus, ...originalAdmission } =
			receipt.templates[template].admission;
		assert.equal(lastHttpStatus, 202);
		assert.deepEqual(retained.templates[template], {
			...receipt.templates[template],
			admission: originalAdmission,
		});
	}
	assert.deepEqual(
		[retained.passed, retained.subjectCount, retained.primarySubjectVerified],
		[true, 1, true],
	);
	assert.equal(
		second.commands().some((row) => row[0] === "fetch" && row[1] === "POST"),
		false,
	);
	assert.equal(
		second.commands().filter((row) => row.includes("deploy-log-11-1-plan"))
			.length,
		1,
	);

	const denied = fixture(t, {
		variant: "log-permission",
		taskInput: {
			owner,
			application,
			recheck: { run: "11", attempt: "1", tasks: handles },
		},
	});
	const refusal = denied.run({
		GITHUB_RUN_ATTEMPT: "2",
		PRODUCTION_DEPLOY_IDENTITY: "service-account",
		FIXTURE_ORIGINAL: original,
	});
	assert.equal(refusal.status, 1, refusal.stderr);
	assert.match(refusal.stderr, /TASK_ACCEPTANCE_LOG_STORAGE_UNAVAILABLE/u);
	assert.equal(readReceipt(refusal, denied.root).passed, false);
	assert.equal(
		denied.commands().some((row) => row.includes("deploy-log-11-1-plan")),
		false,
	);
	assert.equal(
		denied.commands().some((row) => row[0] === "fetch" && row[1] === "POST"),
		false,
	);
});

test("permission and command failures return a private failed receipt with no mutations", (t) => {
	for (const variant of [
		"owner-permission",
		"application-permission",
		"helm",
	]) {
		const f = fixture(t, { variant, taskInput: { owner, application } });
		const result = f.run();
		assert.equal(result.status, 1, result.stderr);
		assert.equal(readReceipt(result, f.root).passed, false);
		assert.equal(
			f.commands().some((row) => row[0] === "fetch" && row[1] === "POST"),
			false,
		);
		assert.doesNotMatch(result.stderr, new RegExp(privateMarker, "u"));
		assert.match(
			result.stderr,
			/^TASK_ACCEPTANCE_FAILED\ncause: [A-Za-z_]+\n$/u,
		);
	}
});

test("a lost admission response preserves its key without another submission or a cancel", (t) => {
	const f = fixture(t, {
		variant: "unknown",
		taskInput: { owner, application },
	});
	const result = f.run();
	assert.equal(result.status, 1, result.stderr);
	assert.equal(result.stderr, "");
	const receipt = readReceipt(result, f.root);
	assert.equal(receipt.passed, false);
	assert.equal(receipt.templates.opencode.stage, "admission-unknown");
	const posts = taskRequests(f.commands(), "POST");
	assert.equal(posts.length, 4);
	assert.equal(new Set(posts.map((row) => row[2])).size, 4);
	assert.equal(posts[0][4], receipt.templates.opencode.admission.key);
	assert.equal(taskRequests(f.commands(), "POST", "/cancel").length, 0);
});

test("SIGINT and SIGTERM cancel the fresh accepted Execution and still emit a failed receipt", (t) => {
	for (const variant of ["SIGINT", "SIGTERM"]) {
		const f = fixture(t, { variant, taskInput: { owner, application } });
		const result = f.run();
		assert.equal(result.signal, null);
		assert.equal(result.status, 1, result.stderr);
		const receipt = readReceipt(result, f.root);
		assert.equal(receipt.passed, false);
		assert.deepEqual(Object.keys(receipt.templates), ["opencode"]);
		assert.equal(receipt.templates.opencode.cancelRequested, true);
		const posts = taskRequests(f.commands(), "POST");
		assert.equal(posts.length, 1);
		const [cancel] = taskRequests(f.commands(), "POST", "/cancel");
		assert.equal(
			cancel[2],
			`/api/v1/conversations/${handles.opencode.conversationId}/tasks/${handles.opencode.executionId}/cancel`,
		);
		assert.equal(cancel[4], `${posts[0][4]}-cancel`);
	}
});

test("the command rejects a different live publication before making a request", {
	skip: !!old,
}, (t) => {
	const f = fixture(t, {
		variant: "release",
		taskInput: { owner, application },
	});
	const result = f.run();
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /TASK_ACCEPTANCE_RELEASE_MISMATCH/u);
	assert.equal(readReceipt(result, f.root).passed, false);
	assert.equal(
		f.commands().some((row) => row[0] === "fetch"),
		false,
	);
});

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	readPilotCandidate,
	requirePilotDispatch,
} from "../deploy/ack/pilot-dispatch.ts";
import { resolvePilotRelease } from "../deploy/ack/pilot-release.ts";
import {
	projectTemplatePreflightWorkerPolicy,
	runDeployedTemplatePreflightJob,
	runPilotTemplatePreflightJob,
} from "../deploy/ack/template-model-preflight.mjs";
import { fixture as inputFixture } from "./support/pilot-input-fixture.mjs";
import { pilotPublication } from "./support/pilot-publication.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
const workflow = `${repository}/.github/workflows/deploy-pilot.yml@refs/heads/main`;
const dispatch = "1".repeat(40);
const audience = "test-kube";
const tokenUrl = "https://fixture.actions.githubusercontent.com/idtoken";
const issuer = "https://token.actions.githubusercontent.com";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const key = { ...(await exportJWK(publicKey)), kid: "fixture" };

async function sign(overrides = {}, signer = privateKey) {
	return new SignJWT({
		repository,
		repository_id: "1316991471",
		repository_owner_id: "110235789",
		sub: "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
		environment: "production",
		event_name: "workflow_dispatch",
		ref: "refs/heads/main",
		ref_type: "branch",
		runner_environment: "self-hosted",
		workflow_ref: workflow,
		workflow_sha: dispatch,
		sha: dispatch,
		run_id: "111",
		run_attempt: "2",
		aud: audience,
		...overrides,
	})
		.setProtectedHeader({ alg: "RS256", kid: key.kid })
		.setIssuer(issuer)
		.setIssuedAt()
		.setNotBefore("0s")
		.setExpirationTime("5m")
		.setJti("test")
		.sign(signer);
}

// Both network endpoints are local stubs. The verifier checks real signatures.
async function authorized(t) {
	const original = process.env;
	process.env = {
		PATH: "",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: workflow,
		GITHUB_WORKFLOW_SHA: dispatch,
		GITHUB_JOB: "deploy",
		GITHUB_SHA: dispatch,
		GITHUB_RUN_ID: "111",
		GITHUB_RUN_ATTEMPT: "2",
		KUBERNETES_OIDC_AUDIENCE: audience,
		ACTIONS_ID_TOKEN_REQUEST_URL: tokenUrl,
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
	};
	t.after(() => {
		process.env = original;
	});
	const response = { value: await sign() };
	t.mock.method(globalThis, "fetch", async (endpoint, options) => {
		if (String(endpoint) === `${issuer}/.well-known/jwks`)
			return Response.json({ keys: [key] });
		assert.equal(String(endpoint), `${tokenUrl}?audience=${audience}`);
		assert.equal(options.redirect, "error");
		assert.equal(options.headers.Authorization, "Bearer fixture");
		return Response.json(response);
	});
	return response;
}

test("pilot preflight CLI rejects ordinary callers before reading their argument", async () => {
	const result = childProcess.spawnSync(
		process.execPath,
		["deploy/ack/pilot-preflight.mjs", "/missing/private.json"],
		{ encoding: "utf8", env: { PATH: "" } },
	);
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "PILOT_DISPATCH_REQUIRED");
	assert.equal(result.stdout, "");
	await assert.rejects(
		runPilotTemplatePreflightJob("/missing/private.json"),
		/PILOT_DISPATCH_REQUIRED/,
	);
});

test("pilot requires the protected main job and a matching signed deployment identity", async (t) => {
	const response = await authorized(t);
	assert.equal(await requirePilotDispatch(), audience);
	for (const [name, value] of Object.entries({
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF: "refs/heads/test",
		GITHUB_REF_PROTECTED: "false",
		GITHUB_JOB: "build",
		GITHUB_WORKFLOW_SHA: "2".repeat(40),
		GITHUB_WORKFLOW_REF: workflow.replace("pilot", "production"),
	})) {
		const previous = process.env[name];
		process.env[name] = value;
		await assert.rejects(requirePilotDispatch(), /PILOT_DISPATCH_REQUIRED/);
		process.env[name] = previous;
	}
	for (const change of [
		{ repository_id: "2" },
		{ sub: "other" },
		{ environment: "preview" },
		{ event_name: "push" },
		{ ref: "refs/tags/main" },
		{ workflow_ref: workflow.replace("pilot", "production") },
		{ job_workflow_ref: "untrusted" },
		{ sha: "2".repeat(40) },
		{ workflow_sha: "2".repeat(40) },
		{ run_id: "112" },
		{ run_attempt: "1" },
		{ aud: "other" },
		{ aud: [audience, "other"] },
		{ runner_environment: "github-hosted" },
	]) {
		response.value = await sign(change);
		await assert.rejects(requirePilotDispatch(), /PILOT_OIDC_REQUIRED/);
	}
	response.value = await sign({}, (await generateKeyPair("RS256")).privateKey);
	await assert.rejects(requirePilotDispatch(), /PILOT_OIDC_REQUIRED/);
	response.value = await sign();
	Object.assign(process.env, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" });
	await assert.rejects(requirePilotDispatch(), /PILOT_OIDC_REQUIRED/);
});

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pilot-preflight-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sourceCommit = "a".repeat(40);
	const imageDigest = `sha256:${"b".repeat(64)}`;
	const registry = "registry.example.test/prod";
	const file = join(root, "candidate.json");
	const worktree = join(root, "app");
	const ack = join(worktree, "deploy/ack");
	mkdirSync(ack, { recursive: true });
	for (const module of [
		"template-model-preflight.mjs",
		"template-validation.mjs",
	]) {
		const url = new URL(`../deploy/ack/${module}`, import.meta.url);
		writeFileSync(join(ack, module), `export * from "${url.href}";`);
	}
	const job = {
		schemaVersion: 1,
		scope: "isolated-template-real-model",
		kubeconfig: join(root, "config"),
		namespace: "agent-infra",
		sourceCommit,
		templateId: "codex",
		driver: "codex",
		protocol: "openai-responses-v1",
		operatorApprovalRef: "fixture",
		worktree,
		outputDirectory: join(root, "state", "output"),
		imageReference: `${registry}/agent-runtime-codex@${imageDigest}`,
		imageDigest,
		modelId: "test-model",
		modelOptionId: "test:model",
		reasoningLevel: "high",
		configurationRevision: "rev-1",
		runtimeConfigVersion: "v1",
		approvedRelayOrigin: "https://relay.example.test",
		grantPrivateKeyFile: join(root, "grant"),
		runtimeServiceTokenFile: join(root, "token"),
		relayKeyFile: join(root, "relay"),
		expectedResourceLimits: { cpu: "1", memory: "2Gi" },
		placement: eciPlacementFieldsV1("amd64"),
		resourceProfileRef: "small",
		storageSize: "20Gi",
		storageClassName: "test-essd",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [
			{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
		],
		resources: {
			requests: { cpu: "100m", memory: "128Mi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		validationContext: {
			namespace: "agent-infra",
			namespaceUid: "ns-1",
			clusterUid: "cluster",
			sourceCommit,
			installationId: "test-install",
		},
	};
	const binding = {
		templateId: "codex",
		imageDigest,
		driver: "codex",
		protocol: job.protocol,
		transport: "paseo-sdk-pod",
	};
	const input = {
		job,
		compute: { agent: "eci", session: "eci" },
		releaseBinding: binding,
		workerBindings: [binding],
		trustedPolicy: projectTemplatePreflightWorkerPolicy(job),
	};
	Object.assign(process.env, {
		AGENT_INFRA_RELEASE_FILE: join(root, "release.json"),
		AGENT_INFRA_STATE_DIR: join(root, "state"),
		AGENT_INFRA_SOURCE_WORKTREE: worktree,
		GITHUB_WORKSPACE: root,
		PILOT_REGISTRY: registry,
		AGENT_INFRA_KUBECONFIG: job.kubeconfig,
		KUBECONFIG: job.kubeconfig,
		AGENT_INFRA_RELAY_KEY_FILE: job.relayKeyFile,
	});
	writeFileSync(
		join(root, "release.json"),
		JSON.stringify({
			source: { repository, sha: sourceCommit },
			manifests: {
				"templates-amd64": { images: { codex: { digest: imageDigest } } },
			},
		}),
		{ mode: 0o600 },
	);
	for (const path of [job.relayKeyFile, job.runtimeServiceTokenFile])
		writeFileSync(path, "x".repeat(40), { mode: 0o600 });
	writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
	return { file, input };
}

test("pilot binds the private job to the prod Codex digest, source and the current runner paths", async (t) => {
	await authorized(t);
	const { file, input } = fixture(t);
	assert.equal(
		(await readPilotCandidate(file)).job.imageDigest,
		input.job.imageDigest,
	);
	for (const change of [
		{ namespace: "agent-infra-preview-p1" },
		{ templateId: "claude" },
		{ sourceCommit: dispatch },
		{ worktree: "/other" },
		{ kubeconfig: "/other" },
		{ relayKeyFile: "/other" },
		{ imageDigest: `sha256:${"c".repeat(64)}` },
		{ imageReference: "other" },
		{ validationContext: undefined },
		{
			outputDirectory: join(dirname(file), "state-other"),
		},
	]) {
		writeFileSync(
			file,
			JSON.stringify({ ...input, job: { ...input.job, ...change } }),
		);
		await assert.rejects(
			runPilotTemplatePreflightJob(file),
			/PILOT_CANDIDATE_INVALID/,
		);
	}
});

function localIssuer(directory, signed) {
	const endpoints = join(directory, "local-oidc.mjs");
	writeFileSync(
		endpoints,
		`
const local = globalThis.fetch;
globalThis.fetch = async (url, options) => {
	if (String(url) === "${tokenUrl}?audience=${audience}") return Response.json(${JSON.stringify(signed)});
	if (String(url) === "${issuer}/.well-known/jwks") return Response.json({keys:[${JSON.stringify(key)}]});
	if (new URL(url).hostname !== "127.0.0.1") throw new Error("UNEXPECTED_REQUEST");
	return local(url, options);
};
`,
		{ mode: 0o600 },
	);
	return endpoints;
}

test("the protected pilot CLI submits once without a production ledger and writes all three Codex artifacts", async (t) => {
	const signed = await authorized(t);
	const { file, input } = fixture(t);
	const { job } = input;
	await assert.rejects(
		runDeployedTemplatePreflightJob({ ...input, pilot: true }),
		/PREFLIGHT_PROTECTED_EXECUTOR_REQUIRED/,
	);
	const directory = dirname(file);
	const kubeFixture = fileURLToPath(
		new URL("./support/production-preflight-kubectl.mjs", import.meta.url),
	);
	writeFileSync(
		join(directory, "kubectl"),
		`#!/bin/sh\nexec "${process.execPath}" "${kubeFixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(directory, "kube.json"),
		JSON.stringify({ resources: {} }),
	);
	const endpoints = localIssuer(directory, signed);
	const result = childProcess.spawnSync(
		process.execPath,
		["--import", endpoints, "deploy/ack/pilot-preflight.mjs", file],
		{
			env: {
				...process.env,
				PATH: directory,
				PROTECTED_PREFLIGHT_FIXTURE: JSON.stringify({
					directory,
					target: job.validationContext,
					job,
					pilot: true,
				}),
			},
			encoding: "utf8",
			timeout: 65_000,
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(
		JSON.parse(result.stdout.trim().split("\n").at(-1)).status,
		"passed",
	);
	const read = (base, name) =>
		JSON.parse(readFileSync(join(base, name), "utf8"));
	const candidate = read(
		job.outputDirectory,
		"template-validation-codex.candidate.json",
	);
	const receipt = read(
		job.outputDirectory,
		"template-model-validation.receipt.json",
	);
	const capacity = read(job.outputDirectory, "runtime-capacity.receipt.json");
	assert.equal(candidate.imageDigest, job.imageDigest);
	assert.equal(candidate.sourceCommit, job.sourceCommit);
	assert.equal(candidate.modelId, job.modelId);
	assert.equal(candidate.executionId, receipt.executionId);
	assert.deepEqual(receipt.validationTarget, job.validationContext);
	assert.equal(capacity.imageDigest, job.imageDigest);
	assert.equal(capacity.terminalStatus, "completed");
	assert.equal(capacity.modelOperationCount, 1);
	assert.deepEqual(read(directory, "requests.json"), {
		accepted: 1,
		rejected: 0,
	});
	assert.deepEqual(read(directory, "kube.json").resources, {});
});

test("the signed pilot dispatch uses the delivered version with private Git blocked and fails closed without independent approval", async (t) => {
	const f = inputFixture(t);
	const app = join(f.dir, "app");
	f.git("init", "-q", "-b", "main", app);
	f.git(
		"-C",
		app,
		"-c",
		"user.name=fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"-qm",
		"application",
		"--allow-empty",
	);
	f.binding.sourceSha = f.git("-C", app, "rev-parse", "HEAD");
	for (const step of ["prepare", "submit"]) {
		const result = f.cli(step);
		assert.equal(result.status, 0, result.stderr);
	}
	const git = childProcess
		.execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" })
		.trim();
	writeFileSync(
		join(f.bin, "git"),
		`#!/bin/sh\nif [ "$1" = init ]; then exit 0; fi\nif [ "$3" = fetch ]; then echo blocked-fetch >> "${f.dir}/trace"; exit 1; fi\nif [ "$*" != "-C ${app} rev-parse HEAD" ]; then echo denied >> "${f.dir}/trace"; exit 1; fi\nexec "${git}" "$@"\n`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(f.dir, "pilot-release.json"),
		JSON.stringify(
			resolvePilotRelease(
				f.binding.tag,
				dispatch,
				pilotPublication(f.binding.sourceSha, dispatch, f.binding.tag).api,
			),
		),
	);
	const endpoints = localIssuer(f.dir, await authorized(t));
	const env = {
		...process.env,
		PATH: f.bin,
		HOME: f.dir,
		RUNNER_TEMP: f.dir,
		GITHUB_WORKSPACE: f.dir,
		PILOT_HELM_COMMIT: f.binding.helmCommit,
	};
	const run = (args) =>
		childProcess.spawnSync(process.execPath, ["--import", endpoints, ...args], {
			env,
			encoding: "utf8",
			timeout: 30000,
		});
	// Same signed job, release and private pin, with the existing Git entry blocked.
	const direct = run(["deploy/ack/pilot-deploy.ts"]);
	assert.equal(direct.status, 1);
	assert.match(
		direct.stderr,
		/PILOT_HELM_FIXED_FETCH_FAILED stage=helm-fixed-fetch/,
	);
	const denied = run([
		"--input-type=module",
		"-e",
		'import {runPilot} from "./deploy/ack/pilot-deploy.ts"; await runPilot(undefined);',
	]);
	assert.equal(denied.status, 1);
	assert.match(denied.stderr, /PILOT_INPUT_AUTHORIZATION_REQUIRED/);
	const invoke = () =>
		run([
			"--input-type=module",
			"-e",
			`
		import { runPilot } from "./deploy/ack/pilot-deploy.ts";
		import { simulatedDelivery } from "./tests/support/pilot-input-fixture.mjs";
		import { readFileSync } from "node:fs";
		const read=(file)=>JSON.parse(readFileSync(process.env.HOME+"/"+file));
		await runPilot(simulatedDelivery(read("proof"),read("object")));
	`,
		]);
	const wrong = { ...f.approval("read"), expectedSha256: "1".repeat(64) };
	writeFileSync(join(f.dir, "proof"), JSON.stringify(wrong));
	const refused = invoke();
	assert.match(refused.stderr, /PILOT_HELM_INPUTS_INVALID/);
	assert.equal(
		readFileSync(join(f.dir, "trace"), "utf8"),
		"switch\nblocked-fetch\n",
	);
	writeFileSync(join(f.dir, "proof"), JSON.stringify(f.approval("read")));
	const accepted = invoke();
	// The synthetic Helm boundary intentionally stops at its first read.
	assert.match(
		accepted.stdout,
		new RegExp(
			`Pilot app ${f.binding.sourceSha}, chart ${f.binding.helmCommit}`,
		),
	);
	assert.match(accepted.stderr, /Pilot step failed: list/);
	assert.doesNotMatch(
		accepted.stderr + accepted.stdout + refused.stderr + direct.stderr,
		/synthetic-private|fixture\.invalid/,
	);
	assert.equal(
		readFileSync(join(f.dir, "trace"), "utf8"),
		"switch\nblocked-fetch\nhelm list\n",
	);
});

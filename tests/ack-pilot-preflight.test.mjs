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
import { createServer } from "node:http";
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
import {
	forwardUrl,
	listenForward,
	pilotEvidence,
} from "./support/pilot-preflight-fixture.mjs";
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

test("pilot preflight admits only the release Codex SDK pair and renders the same digest with its private companion", async (t) => {
	const { preparePilotTemplatePreflightJob, renderTemplatePreflightPod } =
		await import("../deploy/ack/template-model-preflight.mjs");
	const original = process.env;
	process.env = { ...original };
	t.after(() => {
		process.env = original;
	});
	const { input } = fixture(t);
	const native = { ...input.releaseBinding, transport: undefined };
	const previous = { ...native, imageDigest: `sha256:${"0".repeat(64)}` };
	for (const invalid of [
		{ compute: undefined, releaseBinding: native, workerBindings: [native] },
		{ workerBindings: [native] },
		{ releaseBinding: native },
		{ workerBindings: [previous] },
		{ workerBindings: [input.releaseBinding, native] },
		{ workerBindings: [{ ...input.releaseBinding, protocol: "other" }] },
		{ workerBindings: [{ ...input.releaseBinding, paseoStdioCandidate: {} }] },
		{
			job: { ...input.job, imageDigest: previous.imageDigest },
			workerBindings: [previous, input.releaseBinding],
		},
	]) {
		assert.throws(
			() => preparePilotTemplatePreflightJob({ ...input, ...invalid }),
			/PILOT_CODEX_BINDING_INVALID/,
		);
	}
	const { job } = preparePilotTemplatePreflightJob({
		...input,
		workerBindings: [previous, input.releaseBinding],
	});
	const { pod } = renderTemplatePreflightPod({
		job,
		owner: "a1234567",
		publicKey: "isolated",
		modelConfig: "{}",
		serviceToken: "synthetic",
	});
	const [host, companion] = pod.spec.containers;
	assert.deepEqual(
		pod.spec.containers.map((item) => item.image),
		[input.job.imageReference, input.job.imageReference],
	);
	assert.equal(
		host.env.find((item) => item.name === "AGENT_INFRA_RUNTIME_TRANSPORT")
			.value,
		"paseo-sdk-pod",
	);
	assert.equal(
		companion.env.find((item) => item.name === "AGENT_INFRA_PASEO_PROVIDER")
			.value,
		"codex",
	);
	assert.ok(companion.command.includes("/opt/paseo/companion.mjs"));
	assert.ok(!pod.spec.volumes.some((volume) => volume.name === "paseo-stdio"));
});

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

function localIssuer(directory, signed, forward = false) {
	const bridge = new URL(
		"./support/pilot-preflight-fixture.mjs",
		import.meta.url,
	);
	const endpoints = join(directory, "local-oidc.mjs");
	writeFileSync(
		endpoints,
		`
${forward ? `import {forwardUrl} from ${JSON.stringify(bridge.href)};` : ""}
const local = globalThis.fetch;
globalThis.fetch = async (url, options) => {
	if (String(url) === "${tokenUrl}?audience=${audience}") return Response.json(${JSON.stringify(signed)});
	if (String(url) === "${issuer}/.well-known/jwks") return Response.json({keys:[${JSON.stringify(key)}]});
	if (new URL(url).hostname !== "127.0.0.1") throw new Error("UNEXPECTED_REQUEST");
	return local(${forward ? "forwardUrl(import.meta.dirname,url)" : "url"}, options);
};
`,
		{ mode: 0o600 },
	);
	return endpoints;
}

async function protectedPilot(t, failure) {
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
	const endpoints = localIssuer(directory, signed, true);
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
					failure,
				}),
			},
			encoding: "utf8",
			timeout: 65_000,
		},
	);
	return { directory, job, result };
}

function checkPilotArtifacts({ directory, job, result }) {
	assert.equal(result.status, 0);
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
}

// A failed assertion may contain candidate fields or captured child output.
// Report only the phase we were checking and observations from this case.
function verifyProtectedPilot(run) {
	try {
		checkPilotArtifacts(run);
	} catch {
		const { directory, job, result } = run;
		const status =
			result.error?.code === "ETIMEDOUT" ? "timeout" : result.status;
		assert.fail(
			JSON.stringify({
				status,
				check: status === 0 ? "artifacts" : "cli",
				...pilotEvidence(directory, job.outputDirectory),
			}),
		);
	}
}

test("the protected pilot CLI submits once without a production ledger and writes all three Codex artifacts", async (t) => {
	verifyProtectedPilot(await protectedPilot(t));
});

for (const [failure, stage, accepted, remaining] of [
	["forward-disconnect", "turn-probe", null, 0],
	["event-mismatch", "events", 1, 0],
	["last-delete", "terminal", 1, 1],
]) {
	test(`protected pilot rejects ${failure} with independent cleanup evidence`, async (t) => {
		const { directory, job, result } = await protectedPilot(t, failure);
		const complete = failure === "last-delete";
		const evidence = pilotEvidence(directory, job.outputDirectory);
		assert.equal(result.status, 1, JSON.stringify(evidence));
		assert.ok(result.stderr.trim() === "PILOT_PREFLIGHT_FAILED");
		assert.deepEqual(evidence, {
			stage,
			cleanup: complete ? "delete" : "wait",
			count: accepted === null ? null : { accepted, rejected: 0 },
			resources: remaining,
			intent: accepted === 1,
			candidate: complete,
			receipt: complete,
			capacity: complete,
		});
	});
}

function pilotScratch(t) {
	const directory = mkdtempSync(join(tmpdir(), "pilot-fixture-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

test("pilot forwards with the same requested port keep separate live listeners", async (t) => {
	const logical = "35001";
	const url = "http://127.0.0.1:35001/healthz";
	const directories = [pilotScratch(t), pilotScratch(t)];
	const forwards = await Promise.all(
		directories.map(async (directory, i) => {
			const server = createServer((_request, response) =>
				response.end(String(i)),
			);
			t.after(() => server.close());
			assert.throws(() => forwardUrl(directory, url));
			await listenForward(directory, logical, server);
			assert.throws(() =>
				forwardUrl(directory, "http://127.0.0.1:35002/healthz"),
			);
			return forwardUrl(directory, url);
		}),
	);
	assert.ok(forwards[0].port !== forwards[1].port);
	for (const [i, endpoint] of forwards.entries()) {
		const response = await fetch(endpoint, { redirect: "error" });
		assert.ok((await response.text()) === String(i));
	}
});

test("pilot diagnostics preserve unknowns, distinguish zero and never echo private records", (t) => {
	const directory = pilotScratch(t);
	const report = () => pilotEvidence(directory, directory);
	assert.equal(report().count, null);
	assert.equal(report().resources, null);
	const write = (name, text) => writeFileSync(join(directory, name), text);
	for (const name of [
		"pilot.stage",
		"cleanup.stage",
		"kube.json",
		"requests.json",
	])
		write(name, "synthetic-private");
	assert.equal(report().count, null);
	assert.equal(report().resources, null);
	write(
		"requests.json",
		JSON.stringify({ accepted: 0, rejected: 1, detail: "synthetic-private" }),
	);
	assert.deepEqual(report().count, { accepted: 0, rejected: 1 });
	assert.ok(!JSON.stringify(report()).includes("synthetic-private"));
	for (const status of [0, 1]) {
		assert.throws(
			() =>
				verifyProtectedPilot({
					directory,
					job: { outputDirectory: directory },
					result: {
						status,
						stdout: "synthetic-private",
						stderr: "synthetic-private",
					},
				}),
			(error) => {
				const diagnostic = JSON.parse(error.message);
				return (
					diagnostic.status === status &&
					diagnostic.count.accepted === 0 &&
					diagnostic.check === (status === 0 ? "artifacts" : "cli") &&
					!error.message.includes(directory) &&
					!error.message.includes("synthetic-private")
				);
			},
		);
	}
});

test("the signed pilot CLI selects the published app blob and consumes only the isolated immutable version", async (t) => {
	const f = inputFixture(t);
	const absent = f.cli("prepare", "normal", false);
	assert.equal(absent.status, 1);
	assert.equal(absent.stderr.trim(), "RUNNER_INSTALL_PILOT_INPUT_INVALID");
	assert.deepEqual(f.state.trace, []);
	const { witnessDelivery } = await import(
		"./support/pilot-delivery-owner.mjs"
	);
	for (const step of ["prepare", "intent", "submit", "observe", "confirm"]) {
		const start = performance.now();
		const result = f.cli(step);
		t.diagnostic(
			JSON.stringify({
				synthetic: true,
				step,
				durationMs: Math.round(performance.now() - start),
				status: result.status,
				timedOut: result.error?.code === "ETIMEDOUT",
				interrupted: result.signal !== null,
				attempts: f.state.trace.filter((event) => event === "attempt").length,
				created: f.state.trace.filter((event) => event === "created").length,
			}),
		);
		assert.equal(result.status, 0, result.stderr);
		const expected = { intent: 2, observe: 3, confirm: 4 }[step];
		if (expected) {
			assert.equal(f.state.witness.sequence, expected - 1);
			assert.equal(witnessDelivery(f.state, f.records).sequence, expected);
		}
	}
	const release = resolvePilotRelease(
		"v1.2.3",
		dispatch,
		pilotPublication(f.sourceSha, dispatch, "v1.2.3").api,
	);
	const publication = JSON.stringify(release);
	const { pilotDigest } = await import("../deploy/ack/pilot-version.ts");
	const releaseSha256 = pilotDigest(publication);
	const execution = {
		workflowSha: dispatch,
		run: "111",
		attempt: "2",
		job: "77",
		tag: release.version,
		sourceSha: f.sourceSha,
		releaseSha256,
	};
	f.state.authority.execution = execution;
	f.state.role = "pilot-read";
	const git = childProcess
		.execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" })
		.trim();
	writeFileSync(
		join(f.bin, "git"),
		`#!/bin/sh\nif [ "$1" != --no-replace-objects ] || [ "$3" != "${f.app}" ]; then echo forbidden >> "${f.dir}/git"; exit 1; fi\ncase "$4" in rev-parse|ls-tree|cat-file) exec "${git}" "$@";; *) echo forbidden >> "${f.dir}/git"; exit 1;; esac\n`,
		{ mode: 0o700 },
	);
	writeFileSync(join(f.dir, "git"), "");
	writeFileSync(join(f.dir, "pilot-release.json"), publication);
	// A later workspace edit must not replace the reviewed selection.
	writeFileSync(f.selectionFile, '{"version":"latest"}');
	const { issuedGrant } = await import("./support/pilot-service.mjs");
	const { pilotReaderSubject } = await import("../deploy/ack/pilot-access.ts");
	f.state.authority.expires = Date.now() + 25 * 60 * 60 * 1000;
	const grant = issuedGrant(f.state);
	writeFileSync(join(f.independent, "approval.json"), JSON.stringify(grant), {
		mode: 0o600,
	});
	const { testRequest } = await import("./support/pilot-test-csr.mjs");
	const certificate = testRequest(f.independent, pilotReaderSubject(grant), {
		certificate: true,
	});
	writeFileSync(join(f.independent, "tls.crt"), certificate, { mode: 0o600 });
	const endpoints = localIssuer(f.dir, await authorized(t));
	const env = {
		...process.env,
		PATH: f.bin,
		HOME: f.dir,
		RUNNER_TEMP: f.dir,
		GITHUB_WORKSPACE: f.dir,
		PILOT_TAG: release.version,
		PILOT_JOB_ID: execution.job,
		PILOT_PUBLICATION_SHA256: releaseSha256,
	};
	const run = (change = {}, syntheticOwner = true) => {
		f.flush();
		const result = childProcess.spawnSync(
			process.execPath,
			[
				"--import",
				join(import.meta.dirname, "support/pilot-authority-fs.mjs"),
				...(syntheticOwner
					? [
							"--import",
							join(import.meta.dirname, "support/pilot-delivery-process.mjs"),
						]
					: []),
				"--import",
				endpoints,
				"deploy/ack/pilot-deploy.ts",
			],
			{ env: { ...env, ...change }, encoding: "utf8", timeout: 60000 },
		);
		f.reload();
		assert.equal(result.status, 1, result.stderr);
		assert.doesNotMatch(
			result.stdout + result.stderr,
			/synthetic-private|fixture\.invalid|\.secrets|material\/|helm-repository/,
		);
		assert.equal(readFileSync(join(f.dir, "git"), "utf8"), "");
		return result;
	};
	for (const change of [
		{ PILOT_JOB_ID: "78" },
		{ PILOT_PUBLICATION_SHA256: "0".repeat(64) },
		{ PILOT_TAG: "v1.2.4" },
	]) {
		assert.match(run(change).stderr, /PILOT_(RELEASE|HELM_INPUTS)_INVALID/);
	}
	writeFileSync(
		join(f.independent, "approval.json"),
		JSON.stringify({ ...grant, operation: "synthetic-private" }),
	);
	assert.match(run().stderr, /PILOT_EXECUTION_UNVERIFIED/);
	writeFileSync(join(f.independent, "approval.json"), JSON.stringify(grant));
	assert.equal(run({}, false).stderr.trim(), "PILOT_PROJECTION_UNCONFIRMED");
	f.state.scenario = "normal-runner";
	assert.equal(run().stderr.trim(), "PILOT_EXECUTION_UNVERIFIED");
	const originalCertificate = readFileSync(join(f.independent, "tls.crt"));
	f.state.scenario = "normal";
	writeFileSync(join(f.independent, "tls.crt"), "synthetic-private");
	assert.equal(run().stderr.trim(), "PILOT_READER_CREDENTIAL_INVALID");
	writeFileSync(join(f.independent, "tls.crt"), originalCertificate);
	f.state.scenario = "broad";
	assert.match(run().stderr, /PILOT_HELM_INPUTS_INVALID/);
	assert.deepEqual(f.state.trace, ["attempt", "created", "verify", "verify"]);
	f.state.scenario = "normal";
	const result = run();
	assert.match(result.stdout, /^PILOT_INPUT_VERIFIED\n$/);
	// No real Helm, database or installation action. Stop at the first read.
	assert.match(result.stderr, /Pilot step failed: list/);
	assert.deepEqual(f.state.trace, [
		"attempt",
		"created",
		"verify",
		"verify",
		"consume",
		"helm list",
	]);
	assert.match(run().stderr, /PILOT_EXECUTION_UNVERIFIED/);
	assert.equal(f.state.trace.filter((item) => item === "consume").length, 1);
});

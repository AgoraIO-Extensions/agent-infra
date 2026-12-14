import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	paseoDevelopmentBrowserDeclaration,
	paseoDevelopmentProjection,
} from "../deploy/release/ci-paseo-file-probe.mjs";
import {
	admitPaseoFileQualification,
	paseoBrowserHosts,
	projectPaseoFileCapabilityEvidence,
} from "../deploy/release/paseo-file-qualification.mjs";
import { paseoProbeResources } from "../deploy/release/runtime-probe.mjs";
import {
	projectProviderCapabilities,
	selectProviderDeploymentBinding,
} from "../packages/agent-runtime/src/provider-registry.ts";
import {
	readPaseoAuthorizationRefusal,
	signedSubmitTurnV4,
} from "./support/runtime-file-bridge-probe.mjs";

const imageDigest = "sha256:" + "a".repeat(64);
const browser = {
	schemaVersion: 1,
	capabilityVersion: 1,
	operations: ["navigate", "observe", "files", "side_effects"],
	policy: {
		allowedOrigins: ["https://browser.example.test/"],
		maxContexts: 1,
		maxTabs: 1,
		maxPages: 4,
		maxViewportWidth: 1280,
		maxViewportHeight: 720,
		maxConcurrentActions: 1,
		maxBrowserDurationMs: 60_000,
		maxRetainedProfileBytes: 0,
		navigationTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		requireSideEffectConfirmation: true,
		maxUploadBytes: 4096,
		maxDownloads: 1,
		maxDownloadBytes: 4096,
		maxScreenshotBytes: 4096,
		allowUserHandoff: false,
	},
};
function projection(role) {
	const content = {
		schemaVersion: 4,
		agentId: "qualification-agent",
		configurationRevision: 8,
		catalogRevision: "catalog-3",
		defaultOptionId: "model",
		defaultReasoningLevel: "high",
		standardTemplateBinding: {
			templateId: role,
			imageDigest,
			driver: role === "claude" ? "claude" : "acp",
			protocol: "anthropic-messages-v1",
			transport: "paseo-sdk-pod",
		},
		options: [
			{
				optionId: "model",
				endpoint: {
					endpointId: "relay",
					baseUrl: "https://relay.example.test",
					origin: "https://relay.example.test",
					protocol: "anthropic-messages-v1",
					authentication: "bearer",
					security: { tls: "verify-peer", redirects: "reject" },
					capabilities: {
						streaming: true,
						tools: true,
						reasoningLevels: ["high"],
					},
					allowedModels: null,
					available: true,
				},
				modelId: "claude-opus-5",
				reasoningLevels: ["high"],
			},
		],
	};
	return {
		...content,
		fingerprint: createHash("sha256")
			.update(JSON.stringify(content))
			.digest("hex"),
	};
}
for (const role of ["claude", "opencode"]) {
	test(`qualifies only the exact ${role} SDK projection and image browser declaration`, async () => {
		const input = { role, imageDigest, browser, projection: projection(role) };
		const admitted = await admitPaseoFileQualification(input);
		assert.equal(admitted.transport, "paseo-sdk-pod");
		assert.equal(admitted.configurationRevision, 8);
		assert.equal(
			admitted.configVersion,
			"configuration-8-" + input.projection.fingerprint,
		);
		assert.equal(
			JSON.parse(admitted.configuration).modelOptions[0].endpoint,
			"https://relay.example.test",
		);
		for (const invalid of [
			{ imageDigest: "sha256:" + "b".repeat(64) },
			{ role: role === "claude" ? "opencode" : "claude" },
			{ browser: { ...browser, operations: ["observe"] } },
			{ projection: { ...input.projection, configurationRevision: 9 } },
			{ projection: { ...input.projection, credential: "synthetic" } },
		])
			await assert.rejects(
				admitPaseoFileQualification({ ...input, ...invalid }),
				/PASEO_FILE_QUALIFICATION_INVALID/,
			);
	});
}

test("both CI projections pass the production admission for the image they bind", async () => {
	const browser = JSON.parse(await paseoDevelopmentBrowserDeclaration());
	for (const role of ["claude", "opencode"]) {
		const result = await admitPaseoFileQualification({
			role,
			browser,
			imageDigest,
			projection: paseoDevelopmentProjection(role, imageDigest),
		});
		assert.equal(result.imageDigest, imageDigest);
		assert.equal(result.transport, "paseo-sdk-pod");
	}
});

test("the Paseo authorization observations accept only explicit production refusals", async () => {
	const contracts = await import(
		"../packages/contracts/dist/runtime/index.mjs"
	);
	const denied = {
		status: 200,
		json: {
			schemaVersion: 4,
			hostSessionRef: "session",
			operationId: "op",
			result: {
				outcome: "rejected",
				code: "RUNTIME_TURN_NOT_SUBMITTED",
				message: "Runtime turn was not submitted",
				reason: "session_preparation_failed",
				retryable: true,
			},
		},
	};
	assert.equal(
		readPaseoAuthorizationRefusal(contracts, "missing-browser-binding", denied)
			.reason,
		"session_preparation_failed",
	);
	for (const response of [
		{ status: 500, json: denied.json },
		{ status: 200, json: undefined },
		{ status: 200, json: { ...denied.json, result: { outcome: "unknown" } } },
		{
			status: 200,
			json: {
				...denied.json,
				result: { ...denied.json.result, reason: "file_input_unavailable" },
			},
		},
	])
		assert.throws(() =>
			readPaseoAuthorizationRefusal(
				contracts,
				"missing-browser-binding",
				response,
			),
		);
	const outOfScope = {
		status: 403,
		json: {
			schemaVersion: 1,
			code: "RUNTIME_SESSION_BINDING_MISMATCH",
			retryable: false,
			message: "Runtime session does not match this request",
			traceId: "b3dd88fc-959a-42f7-ab98-935a38f07c02",
		},
	};
	assert.equal(
		readPaseoAuthorizationRefusal(contracts, "wrong-session", outOfScope)
			.status,
		403,
	);
	assert.throws(() =>
		readPaseoAuthorizationRefusal(contracts, "wrong-session", {
			status: 403,
			json: { ...outOfScope.json, message: "other cause" },
		}),
	);
	assert.throws(() =>
		readPaseoAuthorizationRefusal(contracts, "wrong-session", denied),
	);
	assert.throws(() =>
		readPaseoAuthorizationRefusal(contracts, "wrong-subject", denied),
	);
});

test("the signed probe requests reuse the original Runtime Host session across both explicit refusals", async (t) => {
	const contracts = await import(
		"../packages/contracts/dist/runtime/index.mjs"
	);
	const {
		FileRuntimeStore,
		FakeRuntimeDriver,
		RuntimeHost,
		createRuntimeExecutionGrantValidatorV4,
	} = await import("../packages/agent-runtime/dist/index.mjs");
	const root = await mkdtemp(join(tmpdir(), "paseo-session-binding-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const store = await FileRuntimeStore.open(join(root, "host.json"));
	const selection = {
		schemaVersion: 1,
		modelOptionId: "fixture-model",
		reasoningLevel: "high",
	};
	const driver = await FakeRuntimeDriver.open(join(root, "driver.json"), [
		selection,
	]);
	const grantValidation = {
		expectedIssuer: "synthetic-platform",
		expectedWorkerId: "synthetic-worker",
	};
	const host = await RuntimeHost.open({
		store,
		driver,
		grantValidation,
		grantValidationV2: grantValidation,
		validateGrantV4: createRuntimeExecutionGrantValidatorV4(
			new Map([["file-bridge-probe-key", publicKey]]),
			grantValidation,
		),
	});
	try {
		const submit = async (name, conversationId, options = {}) => {
			const { transport } = await signedSubmitTurnV4({
				contracts,
				privateKey,
				selection,
				relayKey: "synthetic-canary",
				attachments: [],
				binding: {
					conversationId,
					executionId: `execution-${name}`,
					turnId: `turn-${name}`,
				},
				...options,
			});
			return host.submitTurnV4(transport);
		};
		const original = await submit("original", "session-original");
		assert.equal(original.result.outcome, "accepted");
		const { hostSessionRef } = original;
		for (const [name, conversation, options] of [
			["wrong-session", "session-other", { hostSessionRef }],
			[
				"wrong-subject",
				"session-original",
				{ hostSessionRef, requestPrincipalId: "synthetic-other-owner" },
			],
		]) {
			await assert.rejects(submit(name, conversation, options), (error) => {
				readPaseoAuthorizationRefusal(contracts, name, {
					status: error.httpStatus,
					json: {
						schemaVersion: 1,
						code: error.code,
						message: error.message,
						retryable: error.retryable,
						traceId: "b3dd88fc-959a-42f7-ab98-935a38f07c02",
					},
				});
				return true;
			});
		}
		assert.equal(await driver.sideEffectCount(), 1);
	} finally {
		await host.close();
		await store.close();
	}
});

test("cleanup removes every Docker-owned directory without using the runner UID", () => {
	const operations = [];
	const resources = paseoProbeResources((args) => {
		operations.push(args);
		if (args[0] === "container" && args[1] === "rm")
			throw new Error("Docker rejected removal");
		if (args[0] === "container" && args[1] === "ls")
			return args
				.find((value) => value.startsWith("name="))
				.slice(5)
				.endsWith("-host")
				? host
				: "";
		return "";
	});
	const mount = resources.volume("state", "32m");
	const host = resources.container("host");
	const companion = resources.container("companion");
	assert.match(
		mount("/var/lib/pi-state")[1],
		/^type=volume,src=.+-state,dst=\/var\/lib\/pi-state,volume-nocopy$/,
	);
	assert.ok(operations[0].includes("o=uid=1000,gid=1000,mode=0700,size=32m"));
	assert.deepEqual(resources.cleanup(), ["container"]);
	assert.deepEqual(
		operations.filter((args) => args[1] === "rm").map((args) => args.at(-1)),
		[companion, host, operations[0].at(-1)],
	);
});

const hash = (value) => createHash("sha256").update(value).digest("hex");

async function syntheticConversionInput(role) {
	const admitted = await admitPaseoFileQualification({
		role,
		imageDigest,
		browser,
		projection: projection(role),
	});
	const workflow = ".github/workflows/qualify-runtime-file-bridge.yml";
	const repo = "AgoraIO-Extensions/agent-infra";
	const source = "c".repeat(40);
	const tool = "d".repeat(40);
	const namespace = "agent-infra-preview-p2";
	const images = Object.fromEntries(
		["codex", "claude", "opencode", "pi"].map((template) => [
			template,
			{
				repository: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${template}`,
				digest: imageDigest,
			},
		]),
	);
	const image = `${images[role].repository}@${imageDigest}`;
	const runtimeDriverBinding = {
		template: role,
		path: "paseo-sdk",
		adapter: role === "claude" ? "claude-query" : "generic-acp",
	};
	const evidence = {
		schemaVersion: 1,
		kind: "runtime-image-file-bridge-qualification",
		status: "passed",
		tool: { commitSha: tool, sourceDirty: false, sourceTree: "e".repeat(40) },
		image: {
			role,
			reference: image,
			repository: image.split("@")[0],
			digest: imageDigest,
			imageId: `sha256:${"b".repeat(64)}`,
			codexReleaseSha256: `sha256:${"c".repeat(64)}`,
			platform: "linux/amd64",
			sourceCommit: source,
			sourceRepository: `https://github.com/${repo}`,
		},
		sourceRelation: { imageSourceInToolHistory: true },
		boundary: { network: "shared-loopback", externalModelRequests: 0 },
		fileBridgeOrigin: {
			role,
			consumer: "runtime-host",
			cleanup: { status: "passed" },
			namespace,
			imageReference: image,
			browserHosts: [
				{
					host: "browser.example.test",
					addresses: ["93.184.216.34"],
					resolvedAt: new Date(500).toISOString(),
				},
			],
			drivers: [
				{
					driver: admitted.driver,
					status: "passed",
					installation: {
						platform: "linux",
						architecture: "amd64",
						codexReleaseSha256: `sha256:${"c".repeat(64)}`,
						runtimeHostEntrySha256: `sha256:${"d".repeat(64)}`,
						startScriptSha256: `sha256:${"e".repeat(64)}`,
					},
					paseo: {
						runtimeDriverBinding,
						transport: admitted.transport,
						configurationRevision: admitted.configurationRevision,
						configVersion: admitted.configVersion,
						fingerprint: admitted.fingerprint,
						configurationSha256: admitted.configurationSha256,
						declarationSha256: admitted.declarationSha256,
						browserProbe: {
							capabilityVersion: 1,
							operations: ["files"],
							provenance: {
								browser: "chromium",
								chromiumVersion: "100",
								playwrightVersion: "1",
								imageDigest,
							},
							conformance: {
								schemaVersion: 1,
								receiptId: "probe-receipt",
								probeVersion: "v1",
								verifiedAt: new Date(500).toISOString(),
								manifestDigest: imageDigest,
								evidenceHash: "e".repeat(64),
								operations: ["files"],
							},
							binding: {
								agentId: admitted.agentId,
								sessionId: "session",
								sessionGeneration: 1,
								resourceFence: 1,
								workloadRevision: 1,
								imageDigest,
							},
							requestId: "b3dd88fc-959a-42f7-ab98-935a38f07c02",
							issuedAt: 400,
							expiresAt: 30_400,
						},
						authorizationCases: [
							{
								name: "missing-browser-binding",
								status: 200,
								code: "RUNTIME_TURN_NOT_SUBMITTED",
								reason: "session_preparation_failed",
							},
							{
								name: "wrong-session",
								status: 403,
								code: "RUNTIME_SESSION_BINDING_MISMATCH",
								reason: "Runtime session does not match this request",
							},
							{
								name: "wrong-subject",
								status: 403,
								code: "RUNTIME_GRANT_INVALID",
								reason:
									"Runtime authorization is unavailable or does not authorize this operation",
							},
						],
						screenshotLimit: { limitBytes: 1, files: false },
						operation: {
							operationId: "execution",
							executionId: "execution",
							turnId: "turn",
							conversationId: "session",
							hostSessionRefSha256: "d".repeat(64),
						},
						attachments: {
							status: "passed",
							sha256: hash("synthetic file"),
							source: "runtime-file-exchange-read",
						},
						resultFiles: {
							status: "passed",
							fileId: "result-file",
							sha256: hash("synthetic file"),
							source: "runtime-file-exchange-result-completion",
						},
						terminal: "completed",
						recovery: {
							hostRestart: true,
							before: {
								eventCount: 8,
								eventsSha256: "d".repeat(64),
								terminal: "completed",
								resultFileId: "result-file",
							},
							after: {
								eventCount: 8,
								eventsSha256: "d".repeat(64),
								terminal: "completed",
								resultFileId: "result-file",
							},
							modelRequests: 0,
							fileRequests: 0,
						},
						isolatedRelay: {
							resolution: "loopback",
							browserDns: "resolved-public-addresses",
							interfaces: ["lo"],
							tls: "probe-ca",
							externalModelRequests: 0,
							localModelRequests: 2,
						},
					},
				},
			],
		},
	};
	const input = {
		receipt: {
			schemaVersion: 1,
			kind: "runtime-image-file-bridge-qualification-run",
			status: "passed",
			evidenceBoundToInputs: true,
			inputs: {
				role,
				namespace,
				image,
				platform: "linux/amd64",
				imageSourceSha: source,
				toolSourceSha: tool,
				paseoProjectionSha256: hash(JSON.stringify(projection(role))),
			},
			run: {
				repository: repo,
				id: "100",
				attempt: "2",
				event: "workflow_dispatch",
				ref: "refs/heads/main",
				workflowRef: `${repo}/${workflow}@refs/heads/main`,
				workflowSha: tool,
			},
			files: {},
			toolSource: { commit: tool, tree: "e".repeat(40) },
			image: {
				id: `sha256:${"b".repeat(64)}`,
				os: "linux",
				architecture: "amd64",
				revision: source,
				standardTemplate: role,
				repoDigests: [image],
			},
		},
		qualificationRun: {
			id: 100,
			run_attempt: 2,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			event: "workflow_dispatch",
			head_branch: "main",
			head_sha: tool,
			path: workflow,
			status: "completed",
			conclusion: "success",
			run_started_at: new Date(100).toISOString(),
			updated_at: new Date(800).toISOString(),
		},
		browserScope: {
			schemaVersion: 1,
			namespace,
			source,
			releaseRun: 300,
			attempt: 1,
			validUntil: 2000,
			userIds: ["synthetic-owner"],
		},
		browserRelease: {
			source: { repository: repo, sha: source, releaseRun: 300, attempt: 1 },
			manifests: {
				"templates-amd64": {
					schemaVersion: 1,
					platform: "linux/amd64",
					commitSha: source,
					images,
				},
			},
		},
		reviewedEvidence: {
			runtimeDriverBinding,
			imageDigest,
			configVersion: admitted.configVersion,
			configurationRevision: 8,
			conformance: "passed",
			probe: "passed",
			recovery: "supported",
			result: "confirmed",
		},
		now: 1000,
		projection: projection(role),
		browser,
	};
	return {
		evidence,
		withEvidence(value = evidence) {
			const evidenceBytes = Buffer.from(JSON.stringify(value));
			return {
				...input,
				evidenceBytes,
				receipt: {
					...input.receipt,
					files: { "evidence.json": "sha256:" + hash(evidenceBytes) },
				},
			};
		},
	};
}

for (const role of ["claude", "opencode"]) {
	test(`the ${role} conversion feeds the actual consumer and rejects incomplete or stale input`, async () => {
		const fixture = await syntheticConversionInput(role);
		const input = fixture.withEvidence();
		const row = await projectPaseoFileCapabilityEvidence(input);
		const driver = role === "claude" ? "claude" : "acp";
		const binding = selectProviderDeploymentBinding(
			[row],
			driver,
			imageDigest,
			row.configVersion,
			"paseo-sdk-pod",
		);
		const enabled = projectProviderCapabilities(
			binding,
			{ attachments: true, resultFiles: true },
			row.runtimeDriverBinding,
		);
		assert.equal(enabled.attachments, true);
		assert.equal(enabled.resultFiles, true);
		assert.equal(
			selectProviderDeploymentBinding(
				[row, row],
				driver,
				imageDigest,
				row.configVersion,
				"paseo-sdk-pod",
			),
			undefined,
		);
		assert.equal(
			selectProviderDeploymentBinding(
				[row],
				driver,
				imageDigest,
				row.configVersion,
			),
			undefined,
		);

		for (const invalid of [
			{ browserScope: { ...input.browserScope, validUntil: 999 } },
			{ qualificationRun: { ...input.qualificationRun, run_attempt: 3 } },
			{
				qualificationRun: { ...input.qualificationRun, conclusion: "failure" },
			},
			{
				reviewedEvidence: { ...input.reviewedEvidence, conformance: "unknown" },
			},
			{
				reviewedEvidence: {
					...input.reviewedEvidence,
					configVersion: "configuration-8-" + "f".repeat(64),
				},
			},
			{ receipt: { ...input.receipt, evidenceBoundToInputs: false } },
			{ receipt: { ...input.receipt, toolSource: undefined } },
			{
				receipt: {
					...input.receipt,
					image: { ...input.receipt.image, standardTemplate: "pi" },
				},
			},
			{
				qualificationRun: {
					...input.qualificationRun,
					run_started_at: new Date(600).toISOString(),
				},
			},
		])
			await assert.rejects(
				projectPaseoFileCapabilityEvidence({ ...input, ...invalid }),
				/PASEO_FILE_QUALIFICATION_INVALID/,
			);
		for (const invalid of [
			{ terminal: "unknown" },
			{
				browserProbe: {
					manifestDigest: imageDigest,
					operations: ["files"],
					evidenceHash: "e".repeat(64),
				},
			},
			{ resultFiles: undefined },
			{ attachments: { status: "failed" } },
			{ fingerprint: "0".repeat(64) },
			{ recovery: { hostRestart: true, sameEvents: false } },
			{ authorizationCases: [] },
		]) {
			const result = structuredClone(fixture.evidence);
			Object.assign(result.fileBridgeOrigin.drivers[0].paseo, invalid);
			await assert.rejects(
				projectPaseoFileCapabilityEvidence(fixture.withEvidence(result)),
				/PASEO_FILE_QUALIFICATION_INVALID/,
			);
		}
		for (const mutate of [
			(evidence) => {
				evidence.kind = "paseo-file-bridge-development-probe";
			},
			(evidence) => {
				delete evidence.fileBridgeOrigin.drivers[0].installation;
			},
			(evidence) => {
				evidence.fileBridgeOrigin.cleanup.status = "failed";
			},
			(evidence) => {
				evidence.fileBridgeOrigin.drivers[0].paseo.browserProbe.binding.resourceFence = 2;
			},
			(evidence) => {
				evidence.fileBridgeOrigin.drivers[0].paseo.browserProbe.conformance.verifiedAt =
					new Date(850).toISOString();
			},
			(evidence) => {
				evidence.fileBridgeOrigin.drivers[0].paseo.recovery.after.resultFileId =
					"another-file";
			},
		]) {
			const evidence = structuredClone(fixture.evidence);
			mutate(evidence);
			await assert.rejects(
				projectPaseoFileCapabilityEvidence(fixture.withEvidence(evidence)),
				/PASEO_FILE_QUALIFICATION_INVALID/,
			);
		}
	});
}

test("the isolated Browser uses DNS answers for approved origins and rejects private-only answers", async () => {
	const admission = await admitPaseoFileQualification({
		role: "claude",
		imageDigest,
		browser,
		projection: projection("claude"),
	});
	const hosts = await paseoBrowserHosts(
		admission,
		async (hostname, options) => {
			assert.equal(hostname, "browser.example.test");
			assert.deepEqual(options, { all: true });
			return [{ address: "93.184.216.34" }];
		},
	);
	assert.equal(hosts.length, 1);
	assert.equal(hosts[0].host, "browser.example.test");
	assert.deepEqual(hosts[0].addresses, ["93.184.216.34"]);
	assert(Number.isFinite(Date.parse(hosts[0].resolvedAt)));
	await assert.rejects(
		paseoBrowserHosts(admission, async () => [{ address: "127.0.0.1" }]),
		/PASEO_FILE_QUALIFICATION_INVALID/,
	);
});

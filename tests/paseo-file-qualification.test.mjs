import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	admitPaseoFileQualification,
	paseoBrowserHosts,
	projectPaseoFileCapabilityEvidence,
} from "../deploy/release/paseo-file-qualification.mjs";
import {
	projectProviderCapabilities,
	selectProviderDeploymentBinding,
} from "../packages/agent-runtime/src/provider-registry.ts";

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
		tool: { commitSha: tool, sourceDirty: false },
		image: {
			role,
			reference: image,
			digest: imageDigest,
			platform: "linux/amd64",
			sourceCommit: source,
			sourceRepository: `https://github.com/${repo}`,
		},
		sourceRelation: { imageSourceInToolHistory: true },
		boundary: { network: "shared-loopback", externalModelRequests: 0 },
		fileBridgeOrigin: {
			role,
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
					paseo: {
						runtimeDriverBinding,
						transport: admitted.transport,
						configurationRevision: admitted.configurationRevision,
						configVersion: admitted.configVersion,
						fingerprint: admitted.fingerprint,
						configurationSha256: admitted.configurationSha256,
						declarationSha256: admitted.declarationSha256,
						browserProbe: {
							manifestDigest: imageDigest,
							operations: ["files"],
							evidenceHash: "e".repeat(64),
						},
						authorizationCases: [
							"missing-browser-binding",
							"wrong-session",
							"wrong-subject",
						],
						attachments: {
							status: "passed",
							sha256: hash("synthetic file"),
							source: "runtime-file-exchange-read",
						},
						resultFiles: {
							status: "passed",
							sha256: hash("synthetic file"),
							source: "runtime-file-exchange-result-completion",
						},
						terminal: "completed",
						recovery: {
							hostRestart: true,
							sameEvents: true,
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
		])
			await assert.rejects(
				projectPaseoFileCapabilityEvidence({ ...input, ...invalid }),
				/PASEO_FILE_QUALIFICATION_INVALID/,
			);
		for (const invalid of [
			{ terminal: "unknown" },
			{ resultFiles: undefined },
			{ attachments: { status: "failed" } },
			{ fingerprint: "0".repeat(64) },
			{ recovery: { hostRestart: true, sameEvents: false } },
		]) {
			const result = structuredClone(fixture.evidence);
			Object.assign(result.fileBridgeOrigin.drivers[0].paseo, invalid);
			await assert.rejects(
				projectPaseoFileCapabilityEvidence(fixture.withEvidence(result)),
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

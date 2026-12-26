import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRuntimeDriver } from "@agent-infra/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";

/**
 * #6074: the dedicated p3 preflight entry assembles through the real
 * `assembleRuntimeHost` path for the rendered template preflight identity of
 * each template, and keeps every other startup shape on its original path.
 * Native processes are replaced by the Fake Driver; this proves the startup
 * wiring only, not a native client.
 */
const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./process-protection.js", () => ({
	assertRuntimeProcessProtection: vi.fn(),
}));
vi.mock("@agent-infra/agent-runtime", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@agent-infra/agent-runtime")>();
	class MockCodexRuntimeDriver extends actual.CodexRuntimeDriver {}
	Object.defineProperty(MockCodexRuntimeDriver, "open", { value: mocks.open });
	return {
		...actual,
		CodexRuntimeDriver: MockCodexRuntimeDriver,
		verifyCodexPilotInstallation: vi.fn(),
		openPaseoRuntime: mocks.open,
		openOpenCodeRuntime: mocks.open,
		openPiRuntime: mocks.open,
		ClaudeRuntimeDriver: { open: mocks.open },
	};
});
const { assembleRuntimeHost } = await import("./index.js");
const { createRuntimeHostApp, p3PreflightPathsV1 } = await import("./app.js");
const { renderTemplatePreflightPod } = await import(
	new URL("../../../deploy/ack/template-model-preflight.mjs", import.meta.url)
		.href
);

const directories: string[] = [];
afterEach(async () => {
	mocks.open.mockReset();
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

/** The eight p3 rows: four templates, each native and Paseo SDK. */
const rows = [
	["codex", "codex", "openai-responses-v1", undefined],
	["codex", "codex", "openai-responses-v1", "paseo-sdk-pod"],
	["claude", "claude", "anthropic-messages-v1", undefined],
	["claude", "claude", "anthropic-messages-v1", "paseo-sdk-pod"],
	["opencode", "acp", "anthropic-messages-v1", undefined],
	["opencode", "acp", "anthropic-messages-v1", "paseo-sdk-pod"],
	["pi", "pi", "anthropic-messages-v1", undefined],
	["pi", "pi", "anthropic-messages-v1", "paseo-sdk-pod"],
] as const;

/**
 * Environment of the actual rendered template preflight runtime container
 * for a p3 job. Secret references resolve to the synthetic values the
 * renderer itself derived; no other field is added or changed.
 */
async function renderedEnvironment(
	templateId: string,
	driver: string,
	protocol: string,
	transport: string | undefined,
) {
	const directory = await mkdtemp(join(tmpdir(), "p3-preflight-assembly-"));
	directories.push(directory);
	mocks.open.mockImplementation(async () =>
		FakeRuntimeDriver.open(join(directory, "fake-driver.json")),
	);
	const serviceToken = `synthetic-${templateId}-${randomBytes(8).toString("hex")}`;
	const imageDigest = `sha256:${"a".repeat(64)}`;
	const job = {
		schemaVersion: 1,
		scope: "isolated-template-real-model",
		templateId,
		driver,
		protocol,
		...(transport ? { transport } : {}),
		namespace: "agent-infra-preview-p3",
		kubeconfig: "/fixture/kubeconfig",
		worktree: "/fixture/source",
		outputDirectory: "/fixture/output",
		grantPrivateKeyFile: "/fixture/signing",
		runtimeServiceTokenFile: "/fixture/service",
		relayKeyFile: "/fixture/relay",
		operatorApprovalRef: "fixture",
		imageDigest,
		imageReference: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime@${imageDigest}`,
		sourceCommit: "a".repeat(40),
		modelId: "synthetic-model",
		modelOptionId: "primary",
		reasoningLevel: "high",
		configurationRevision: "r1",
		runtimeConfigVersion: "p3-preflight-fixture",
		approvedRelayOrigin: "https://models.example.test",
		expectedResourceLimits: { cpu: "1", memory: "2Gi" },
		resourceProfileRef: "sdk",
		placement: { nodeSelector: { type: "virtual-kubelet" } },
		storageClassName: "disk",
		storageSize: "20Gi",
		modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
		dnsEgress: [{ ip: "192.0.2.2" }],
	};
	const modelConfig = JSON.stringify({
		schemaVersion: 4,
		configVersion: "p3-preflight-fixture",
		defaultModelOptionId: "primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "primary",
				protocol,
				authentication: "bearer",
				endpoint: "https://models.example.test",
				model: "synthetic-model",
				reasoningLevels: ["high"],
			},
		],
	});
	const { pod, attestation } = renderTemplatePreflightPod({
		job,
		owner: "0123abcd",
		publicKey: generateKeyPairSync("ed25519")
			.publicKey.export({ type: "spki", format: "pem" })
			.toString(),
		modelConfig,
		serviceToken,
	});
	const env: NodeJS.ProcessEnv = {};
	for (const { name, value, valueFrom } of pod.spec.containers[0].env) {
		if (value !== undefined) env[name] = value;
		else if (valueFrom?.secretKeyRef?.key === "service-token")
			env[name] = serviceToken;
		else if (valueFrom?.secretKeyRef?.key === "attestation")
			env[name] = attestation;
		else throw new Error("Unexpected preflight Pod input");
	}
	env.AGENT_INFRA_RUNTIME_DATA_DIR = directory;
	return env;
}

const startup = (templateId: string) => ({
	runId: "123",
	runAttempt: 1,
	templateId: templateId as "codex",
	measureId: "measure-1",
});

it.each(rows)(
	"assembles the p3 entry from the rendered %s (%s, %s) preflight Pod, transport %s",
	async (templateId, driver, protocol, transport) => {
		const values = await renderedEnvironment(
			templateId,
			driver,
			protocol,
			transport,
		);
		expect(values.AGENT_INFRA_RUNTIME_TEMPLATE_VALIDATION_POD).toBeUndefined();
		const runtime = await assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup(templateId),
		});
		try {
			expect(runtime.p3PreflightV1).toBeDefined();
			expect(runtime.validationPurpose).toBeUndefined();
			const app = createRuntimeHostApp(runtime);
			const post = (path: string, body: string) =>
				app.request(path, {
					method: "POST",
					headers: {
						authorization: `Bearer ${values.AGENT_INFRA_RUNTIME_SERVICE_TOKEN}`,
						"content-type": "application/json",
					},
					body,
				});
			// The bare V4 submit stays closed; only the preflight entry answers.
			expect((await post("/internal/runtime/v4/turns", "{}")).status).toBe(403);
			const nonce = await post(p3PreflightPathsV1.nonce, "{}");
			expect(await nonce.json()).toEqual({
				v: 1,
				hostNonce: runtime.p3PreflightV1?.hostNonce,
			});
		} finally {
			await runtime.close();
		}
	},
);

it.each([
	[
		"another template's Agent",
		{ AGENT_INFRA_RUNTIME_AGENT_ID: "template-validation-agent-pi-0123abcd" },
	],
	["an ordinary worker", { AGENT_INFRA_RUNTIME_WORKER_ID: "worker-a" }],
	["an ordinary issuer", { AGENT_INFRA_RUNTIME_GRANT_ISSUER: "platform" }],
	["an ordinary key", { AGENT_INFRA_RUNTIME_GRANT_KEY_ID: "synthetic-key" }],
	[
		"a forged scope proof",
		{ AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION: "A".repeat(43) },
	],
])("refuses the SDK p3 entry with %s", async (_name, patch) => {
	const values = {
		...(await renderedEnvironment(
			"claude",
			"claude",
			"anthropic-messages-v1",
			"paseo-sdk-pod",
		)),
		...patch,
	};
	await expect(
		assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup("claude"),
		}),
	).rejects.toThrow();
	expect(mocks.open).not.toHaveBeenCalled();
});

it.each([
	[
		"a forged container-boundary proof",
		{ AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION: "A".repeat(43) },
	],
	["no container boundary", { AGENT_INFRA_RUNTIME_ISOLATION_MODE: undefined }],
	[
		"a scope for another Agent",
		{
			AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE:
				"template-validation-agent-pi-0123abcd:x",
		},
	],
])("refuses the native p3 entry with %s", async (_name, patch) => {
	const values = {
		...(await renderedEnvironment(
			"pi",
			"pi",
			"anthropic-messages-v1",
			undefined,
		)),
		...patch,
	};
	await expect(
		assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup("pi"),
		}),
	).rejects.toThrow();
	expect(mocks.open).not.toHaveBeenCalled();
});

it("refuses a startup template that differs from the Driver", async () => {
	const values = await renderedEnvironment(
		"claude",
		"claude",
		"anthropic-messages-v1",
		undefined,
	);
	await expect(
		assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup("pi"),
		}),
	).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
});

it("keeps the rendered Pod on its ordinary path without the p3 entry", async () => {
	const values = await renderedEnvironment(
		"claude",
		"claude",
		"anthropic-messages-v1",
		"paseo-sdk-pod",
	);
	const runtime = await assembleRuntimeHost(values);
	try {
		expect(runtime.p3PreflightV1).toBeUndefined();
	} finally {
		await runtime.close();
	}
});

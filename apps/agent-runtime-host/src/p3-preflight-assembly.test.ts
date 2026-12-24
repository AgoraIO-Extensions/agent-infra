import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRuntimeDriver } from "@agent-infra/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { sessionScopeAttestationV1 } from "../../platform-worker/src/container-boundary-attestation.js";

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
	return {
		...actual,
		openPaseoRuntime: mocks.open,
		openOpenCodeRuntime: mocks.open,
		openPiRuntime: mocks.open,
		ClaudeRuntimeDriver: { open: mocks.open },
	};
});
const { assembleRuntimeHost } = await import("./index.js");
const { createRuntimeHostApp, p3PreflightPathsV1 } = await import("./app.js");

const directories: string[] = [];
afterEach(async () => {
	mocks.open.mockReset();
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

const templates = [
	["codex", "codex", "openai-responses-v1"],
	["claude", "claude", "anthropic-messages-v1"],
	["opencode", "acp", "anthropic-messages-v1"],
	["pi", "pi", "anthropic-messages-v1"],
] as const;

async function p3Environment(
	templateId: string,
	driver: string,
	protocol: string,
) {
	const directory = await mkdtemp(join(tmpdir(), "p3-preflight-assembly-"));
	directories.push(directory);
	mocks.open.mockImplementation(async () =>
		FakeRuntimeDriver.open(join(directory, "fake-driver.json")),
	);
	const serviceToken = `synthetic-${templateId}-service`;
	const agentId = `template-validation-agent-${templateId}-0123abcd`;
	const scope = `${agentId}:sandbox-preflight-0123abcd`;
	const values: NodeJS.ProcessEnv = {
		AGENT_INFRA_RUNTIME_DRIVER: driver,
		AGENT_INFRA_RUNTIME_TRANSPORT: "paseo-sdk-pod",
		AGENT_INFRA_RUNTIME_DATA_DIR: directory,
		AGENT_INFRA_RUNTIME_AGENT_ID: agentId,
		AGENT_INFRA_RUNTIME_WORKER_ID: "ack-template-validator",
		AGENT_INFRA_RUNTIME_GRANT_ISSUER: "ack-template-validation",
		AGENT_INFRA_RUNTIME_GRANT_KEY_ID: "ack-validation-v1",
		AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY: generateKeyPairSync("ed25519")
			.publicKey.export({ type: "spki", format: "pem" })
			.toString(),
		AGENT_INFRA_RUNTIME_SERVICE_TOKEN: serviceToken,
		AGENT_INFRA_RUNTIME_SESSION_SCOPE: scope,
		AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION: sessionScopeAttestationV1(
			serviceToken,
			scope,
		),
		AGENT_INFRA_RUNTIME_MODEL_CONFIG: JSON.stringify({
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
		}),
	};
	return values;
}

const startup = (templateId: string) => ({
	runId: "123",
	runAttempt: 1,
	templateId: templateId as "codex",
	measureId: "measure-1",
});

it.each(templates)(
	"assembles the p3 entry for the %s template preflight identity",
	async (templateId, driver, protocol) => {
		const values = await p3Environment(templateId, driver, protocol);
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
		"no attested Session scope",
		{
			AGENT_INFRA_RUNTIME_SESSION_SCOPE: undefined,
			AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION: undefined,
		},
	],
])("refuses the p3 entry with %s", async (_name, patch) => {
	const values = {
		...(await p3Environment("codex", "codex", "openai-responses-v1")),
		...patch,
	};
	await expect(
		assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup("codex"),
		}),
	).rejects.toThrow();
	expect(mocks.open).not.toHaveBeenCalled();
});

it("refuses a startup template that differs from the Driver", async () => {
	const values = await p3Environment(
		"claude",
		"claude",
		"anthropic-messages-v1",
	);
	await expect(
		assembleRuntimeHost(values, undefined, {
			p3PreflightStartup: startup("pi"),
		}),
	).rejects.toThrow("RUNTIME_CONFIGURATION_INVALID");
});

it("keeps the same identity on the ordinary path without the p3 entry", async () => {
	const values = await p3Environment(
		"claude",
		"claude",
		"anthropic-messages-v1",
	);
	const runtime = await assembleRuntimeHost(values);
	try {
		expect(runtime.p3PreflightV1).toBeUndefined();
	} finally {
		await runtime.close();
	}
});

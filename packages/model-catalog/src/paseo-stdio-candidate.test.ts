import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
	adoptTemplateValidationV2,
	parsePaseoStdioCandidateBindingV1,
	paseoStdioCandidateBindingFile,
	readInstalledPaseoStdioCandidateV1,
	resolvePaseoStdioCandidateModelBindingV1,
	type StandardTemplateModelBindingV1,
} from "./index.js";

const now = 10_000;
const uid = "12345678-abcd-1234-abcd-123456abcdef";
const imageDigest = "sha256:" + "b".repeat(64);
const context = {
	sourceCommit: "a".repeat(40),
	clusterUid: uid,
	namespace: "agent-infra-preview-p2",
	namespaceUid: uid,
	installationId: uid,
};

const templates = [
	["codex", "codex", "codex", "openai-responses-v1"],
	["claude", "claude", "claude", "anthropic-messages-v1"],
	["pi", "pi", "pi", "anthropic-messages-v1"],
	["opencode", "opencode", "acp", "anthropic-messages-v1"],
] as const;

function fixture(
	[templateId, provider, driver, protocol]: (typeof templates)[number],
	source = context.sourceCommit,
) {
	const targetContext = { ...context, sourceCommit: source };
	const imageRepository = `registry.example/preview/p2/agent-runtime-${templateId}`;
	const scope = {
		schemaVersion: 1,
		namespace: context.namespace,
		source,
		releaseRun: 19,
		attempt: 1,
		validUntil: 60_000,
		userIds: ["tester"],
	};
	const target = {
		slot: "p2",
		clusterUid: uid,
		namespaceUid: uid,
		installationId: uid,
		agentId: "agent",
		configurationRevision: 8,
		runtimeRevision: 6,
		installedRun: 31,
		installedAttempt: 1,
		templateId,
		imageDigest,
		transport: "paseo-sdk-pod",
		provider,
		paseoVersion: "0.17.4",
		sessionLayout: "session-sandbox",
		...(templateId === "claude" && { browserScopeSha256: "c".repeat(64) }),
	};
	const evidence = {
		templateId,
		sourceCommit: source,
		imageDigest,
		driver,
		configurationRevision: "template-1",
		executionId: "execution",
		modelId: "model",
		validatedAt: 1000,
	};
	const preflight = Buffer.from(
		JSON.stringify({
			...evidence,
			schemaVersion: 4,
			scope: "isolated-template-real-model",
			transportEvidence: "original-driver-session",
			stdioRelaySha256: "a".repeat(64),
			provider,
			paseoVersion: target.paseoVersion,
			sessionLayout: target.sessionLayout,
			transport: target.transport,
			validationTarget: targetContext,
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
		}),
	);
	const binding = {
		schemaVersion: 1,
		target,
		scope,
		imageRepository,
		preflight: preflight.toString("base64"),
		validation: adoptTemplateValidationV2({
			candidate: {
				schemaVersion: 1,
				...evidence,
				status: "passed",
				evidenceKind: "real-runtime-model",
				validUntil: 30_000,
			},
			context: targetContext,
			adoptedAt: 2_000,
			candidateFileSha256: "d".repeat(64),
			preflightFileSha256: createHash("sha256").update(preflight).digest("hex"),
		}),
		capacity: {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: "profile",
			resourceConfigurationHash: "e".repeat(64),
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: "f".repeat(64),
		},
	};
	const base: StandardTemplateModelBindingV1 = {
		templateId,
		imageDigest,
		imageRepository,
		driver,
		protocol,
		...(templateId !== "claude" && { transport: "paseo-sdk-pod" }),
	};
	return { binding, base };
}

it.each(templates.map((row) => [row[0], row] as const))(
	"pins the named %s candidate independently of a legacy SDK binding",
	(_name, row) => {
		const { binding, base } = fixture(row);
		const installed = parsePaseoStdioCandidateBindingV1(binding, now);
		const request = {
			agentId: "agent",
			revision: 8,
			runtimeRevision: 6,
			userId: "tester",
		};
		expect(
			resolvePaseoStdioCandidateModelBindingV1(undefined, [base], request, now),
		).toBeUndefined();
		expect(
			resolvePaseoStdioCandidateModelBindingV1(installed, [base], request, now),
		).toMatchObject({
			templateId: row[0],
			driver: row[2],
			transport: "paseo-sdk-pod",
			paseoStdioCandidate: {
				provider: row[1],
				validUntil: 60_000,
				sourceCommit: context.sourceCommit,
				sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
			},
		});
		for (const invalid of [
			{ ...request, revision: 9 },
			{ ...request, runtimeRevision: 9 },
			{ ...request, userId: "another-user" },
		])
			expect(() =>
				resolvePaseoStdioCandidateModelBindingV1(
					installed,
					[base],
					invalid,
					now,
				),
			).toThrow();
		expect(() =>
			resolvePaseoStdioCandidateModelBindingV1(
				installed,
				[base, base],
				request,
				now,
			),
		).toThrow();
		expect(() =>
			resolvePaseoStdioCandidateModelBindingV1(
				installed,
				[base],
				request,
				60_000,
			),
		).toThrow();
		expect(() =>
			parsePaseoStdioCandidateBindingV1(
				{
					...binding,
					target: { ...binding.target, provider: "agent-infra-opencode" },
				},
				now,
			),
		).toThrow();
		expect(() =>
			parsePaseoStdioCandidateBindingV1(
				{ ...binding, scope: { ...binding.scope, namespace: "agent-infra" } },
				now,
			),
		).toThrow();
		const raw = JSON.parse(
			Buffer.from(binding.preflight, "base64").toString("utf8"),
		);
		for (const sourceCommit of [
			undefined,
			"01",
			"c".repeat(40),
			"sha256:" + "b".repeat(64),
		]) {
			const preflight = Buffer.from(JSON.stringify({ ...raw, sourceCommit }));
			const { candidate, adoption } = binding.validation;
			// Retain valid file provenance to exercise the source comparison.
			const validation = adoptTemplateValidationV2({
				candidate,
				context,
				adoptedAt: adoption.adoptedAt,
				candidateFileSha256: adoption.provenance.candidateFileSha256,
				preflightFileSha256: createHash("sha256")
					.update(preflight)
					.digest("hex"),
			});
			expect(() =>
				parsePaseoStdioCandidateBindingV1(
					{
						...binding,
						preflight: preflight.toString("base64"),
						validation,
					},
					now,
				),
			).toThrow();
		}
		expect(() =>
			parsePaseoStdioCandidateBindingV1(
				fixture(row, "0".repeat(40)).binding,
				now,
			),
		).toThrow();
	},
);

it("requires a matching protected deployment declaration and role binding", async () => {
	const path = await mkdtemp(join(tmpdir(), "paseo-stdio-"));
	const directory = pathToFileURL(`${path}/`);
	try {
		const { binding } = fixture(templates[3]);
		expect(
			await readInstalledPaseoStdioCandidateV1(directory, undefined),
		).toBeUndefined();
		await expect(
			readInstalledPaseoStdioCandidateV1(directory, undefined, binding.target),
		).rejects.toThrow();
		const payload = JSON.stringify(binding);
		await writeFile(join(path, paseoStdioCandidateBindingFile), payload);
		expect(
			await readInstalledPaseoStdioCandidateV1(
				directory,
				undefined,
				binding.target,
			),
		).toMatchObject({
			binding: { target: binding.target },
			bindingSha256: createHash("sha256").update(payload).digest("hex"),
		});
		await expect(
			readInstalledPaseoStdioCandidateV1(directory, undefined, {
				...binding.target,
				installedAttempt: 2,
			}),
		).rejects.toThrow();
		await expect(
			readInstalledPaseoStdioCandidateV1(directory, undefined),
		).rejects.toThrow();
	} finally {
		await rm(path, { recursive: true, force: true });
	}
});

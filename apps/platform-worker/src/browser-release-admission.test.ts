import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserCapabilityDeclarationV1Schema } from "@agent-infra/contracts/runtime";
import type { ClaudePaseoCandidateBindingV1 } from "@agent-infra/model-catalog";
import { afterEach, beforeEach, expect, it } from "vitest";
import { browserConformanceCapability as fixture } from "../../../packages/agent-runtime/src/browser-conformance.test-support.js";
import { createStandardBrowserReleaseAdmission } from "./browser-release-admission.js";

const digest = "sha256:" + "d".repeat(64);
const source = {
	repository: "AgoraIO-Extensions/agent-infra",
	sha: "a".repeat(40),
	releaseRun: 42,
	attempt: 1,
};
const scope = {
	schemaVersion: 1,
	namespace: "browser-qa",
	source: source.sha,
	releaseRun: 42,
	attempt: 1,
	userIds: ["tester"],
	validUntil: 2000,
};
const release = {
	source,
	manifests: {
		"templates-amd64": {
			schemaVersion: 1,
			platform: "linux/amd64",
			commitSha: source.sha,
			images: Object.fromEntries(
				["pi", "codex", "claude", "opencode"].map((name) => [
					name,
					{
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-" + name,
						digest,
					},
				]),
			),
		},
	},
};
const template = {
	templateId: "pi",
	imageDigest: digest,
	modelBinding: {
		templateId: "pi",
		driver: "pi" as const,
		imageDigest: digest,
	},
	browserDeclaration: BrowserCapabilityDeclarationV1Schema.parse({
		schemaVersion: 1,
		capabilityVersion: fixture.capabilityVersion,
		operations: fixture.operations,
		policy: fixture.policy,
	}),
};
const denied = { kind: "standard", validUntil: 1 };
let dir: string;
let url: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "browser-release-"));
	url = pathToFileURL(join(dir, "configuration.mjs")).href;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

it("admits only the selected release and test owner in a candidate installation", async () => {
	const read = createStandardBrowserReleaseAdmission(
		url,
		scope.namespace,
		() => 1000,
	);
	expect(await read(template, "tester")).toEqual(denied);
	await writeFile(
		join(dir, "browser-conformance-candidate.json"),
		JSON.stringify(scope),
	);
	expect(await read(template, "tester")).toEqual(denied);
	await writeFile(
		join(dir, "browser-deployment-release.json"),
		JSON.stringify(release),
	);
	expect(await read(template, "tester")).toEqual({
		kind: "standard",
		validUntil: 2000,
		candidateUserId: "tester",
	});
	expect(await read(template)).toEqual(denied);
	expect(
		await read(
			{
				...template,
				modelBinding: { ...template.modelBinding, templateId: "codex" },
			},
			"tester",
		),
	).toEqual(denied);
	expect(
		await read(
			{
				...template,
				modelBinding: { ...template.modelBinding, driver: "codex" },
			},
			"tester",
		),
	).toEqual(denied);
	expect(
		await createStandardBrowserReleaseAdmission(
			url,
			"other-install",
			() => 1000,
		)(template, "tester"),
	).toEqual(denied);
	expect(
		await createStandardBrowserReleaseAdmission(
			url,
			scope.namespace,
			() => 2000,
		)(template, "tester"),
	).toEqual(denied);
	await writeFile(
		join(dir, "browser-conformance-candidate.json"),
		JSON.stringify({ ...scope, attempt: 2 }),
	);
	expect(await read(template, "tester")).toEqual(denied);
});

it("requires formal release evidence on the production installation", async () => {
	await writeFile(
		join(dir, "browser-conformance-candidate.json"),
		JSON.stringify({ ...scope, namespace: "agent-infra" }),
	);
	await writeFile(
		join(dir, "browser-deployment-release.json"),
		JSON.stringify(release),
	);
	expect(
		await createStandardBrowserReleaseAdmission(
			url,
			"agent-infra",
			() => 1000,
		)(template, "tester"),
	).toEqual(denied);
});

it("binds a Claude candidate to the installed adoption and the original named Session", async () => {
	const namespace = "agent-infra-preview-p2";
	const uid = "12345678-abcd-1234-abcd-123456abcdef";
	const claudeTemplate = {
		...template,
		templateId: "claude",
		modelBinding: {
			...template.modelBinding,
			templateId: "claude",
			driver: "claude" as const,
			transport: "paseo-sdk-pod" as const,
		},
	};
	const selectedScope = { ...scope, namespace, schemaVersion: 1 as const };
	const target = {
		slot: "p2" as const,
		clusterUid: uid,
		installationId: uid,
		namespaceUid: uid,
		agentId: "named-agent",
		configurationRevision: 9,
		templateId: "claude" as const,
		transport: "paseo-sdk-pod" as const,
		imageDigest: digest,
		browserDeclarationSha256: createHash("sha256")
			.update(JSON.stringify(template.browserDeclaration))
			.digest("hex"),
	};
	const session = {
		agentId: target.agentId,
		sessionId: "original",
		resourceFence: 4,
		sessionGeneration: 3,
		workloadRevision: 8,
		imageDigest: digest,
		configurationRevision: target.configurationRevision - 1,
		currentConfigurationRevision: target.configurationRevision,
	};
	await writeFile(
		join(dir, "browser-conformance-candidate.json"),
		JSON.stringify({ ...selectedScope, claudePaseo: target }),
	);
	await writeFile(
		join(dir, "browser-deployment-release.json"),
		JSON.stringify(release),
	);
	const bound = {
		scope: selectedScope,
		target,
	} as ClaudePaseoCandidateBindingV1;
	const read = createStandardBrowserReleaseAdmission(
		url,
		namespace,
		() => 1000,
		bound,
	);
	expect(await read(claudeTemplate, "tester", session)).toEqual({
		kind: "standard",
		validUntil: 2000,
		candidateUserId: "tester",
	});
	expect(await read(template, "tester", session)).toEqual(denied);
	expect(
		await read(claudeTemplate, "tester", {
			...session,
			agentId: "another-agent",
		}),
	).toEqual(denied);
	expect(
		await read(claudeTemplate, "tester", {
			...session,
			currentConfigurationRevision: 8,
		}),
	).toEqual(denied);
	expect(await read(claudeTemplate, "tester")).toEqual(denied);
	expect(
		await createStandardBrowserReleaseAdmission(url, namespace, () => 1000)(
			claudeTemplate,
			"tester",
			session,
		),
	).toEqual(denied);
});

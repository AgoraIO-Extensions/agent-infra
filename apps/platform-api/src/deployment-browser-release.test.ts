import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserCapabilityDeclarationV1Schema } from "@agent-infra/contracts/runtime";
import { readPublishedBrowserDeclarationV1 } from "@agent-infra/image-registry/deployment";
import {
	type BrowserReleaseTemplateBindingV1,
	createDeploymentBrowserReader,
} from "@agent-infra/model-catalog";
import { afterEach, beforeEach, expect, it } from "vitest";
import { browserConformanceCapability } from "../../../packages/agent-runtime/src/browser-conformance.test-support.js";

const names = ["codex", "claude", "opencode", "pi"] as const;
type Template = (typeof names)[number];
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const declaration = BrowserCapabilityDeclarationV1Schema.parse({
	schemaVersion: 1,
	capabilityVersion: browserConformanceCapability.capabilityVersion,
	operations: browserConformanceCapability.operations,
	policy: browserConformanceCapability.policy,
});
const source = {
	repository: "AgoraIO-Extensions/agent-infra",
	sha: "a".repeat(40),
	releaseRun: 82,
	attempt: 2,
};
const publication = { source, version: "v1.0.0" };
const versions = {
	chromiumVersion: browserConformanceCapability.provenance.chromiumVersion,
	playwrightVersion: browserConformanceCapability.provenance.playwrightVersion,
	capabilityRevision: declaration.capabilityVersion,
};
const verifiedAt = Date.UTC(2026, 9, 12);
const validUntil = verifiedAt + 60_000;
const receiptFile = "browser-conformance-receipt.json";
const adoptionFile = "browser-conformance-adoption.json";
const releaseFile = "browser-deployment-release.json";

function templateImage(template: Template) {
	const manifestLabel = JSON.stringify({
		schemaVersion: 1,
		interactionMode: "platform-adapter",
		protocol: "acp",
		service: { port: 3003 },
		health: { path: "/healthz" },
		capabilities: { browser: declaration },
	});
	const ociConfig = JSON.stringify({
		os: "linux",
		architecture: "amd64",
		config: {
			Labels: {
				"io.agora.agent.runtime.manifest": manifestLabel,
				"org.opencontainers.image.title": template,
			},
		},
	});
	const ociManifest = JSON.stringify({
		schemaVersion: 2,
		mediaType: "application/vnd.oci.image.manifest.v1+json",
		config: {
			mediaType: "application/vnd.oci.image.config.v1+json",
			digest: `sha256:${sha(ociConfig)}`,
			size: Buffer.byteLength(ociConfig),
		},
		layers: [],
	});
	return { ociConfig, ociManifest, imageDigest: `sha256:${sha(ociManifest)}` };
}

const images = {
	codex: templateImage("codex"),
	claude: templateImage("claude"),
	opencode: templateImage("opencode"),
	pi: templateImage("pi"),
};
const release = {
	...publication,
	manifests: {
		"templates-amd64": {
			schemaVersion: 1,
			platform: "linux/amd64",
			commitSha: source.sha,
			images: Object.fromEntries(
				names.map((name) => [
					name,
					{
						repository: `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${name}`,
						digest: images[name].imageDigest,
					},
				]),
			),
		},
	},
};
const runnerUrl = new URL(
	"../../../tests/local-real-e2e/browser-conformance-runner.mjs",
	import.meta.url,
);
const { runBrowserConformanceSuite, browserConformanceChecks } = await import(
	runnerUrl.href
);
function observation(template: Template) {
	return {
		template,
		...versions,
		release: publication,
		imageDigest: images[template].imageDigest,
		agentHash: sha(`${template}/agent`),
		sessionHash: sha(`${template}/session`),
		executionHash: sha(`${template}/execution`),
		checks: Object.fromEntries(
			(browserConformanceChecks as string[]).map((check) => [
				check,
				{ status: "passed", evidenceHash: sha(`${template}/${check}`) },
			]),
		),
	};
}
const {
	receipt,
}: { receipt: { templates: ReturnType<typeof observation>[] } } =
	await runBrowserConformanceSuite({
		commit: source.sha,
		deployment: versions,
		deploymentRelease: release,
		runTemplate: observation,
	});

function adoption(template: "pi" | "codex") {
	const { ociConfig, ociManifest } = images[template];
	return {
		driver: template,
		transport: "paseo-sdk-pod",
		verifiedAt,
		validUntil,
		declarationSha256: sha(JSON.stringify(declaration)),
		ociConfig,
		ociManifest,
	};
}

const registered = names.map((name) => ({
	templateId: name,
	imageDigest: images[name].imageDigest,
	modelBinding: {
		templateId: name,
		driver: name === "opencode" ? ("acp" as const) : name,
		transport: "paseo-sdk-pod" as const,
		imageDigest: images[name].imageDigest,
	},
	browserDeclaration: declaration,
}));
const missing = { status: "not_configured", reason: "missing_receipt" };
const mismatch = { status: "unavailable", reason: "binding_mismatch" };
const available = {
	status: "available",
	operations: declaration.operations,
	validUntil,
};
let directory: string;
let now: number;
let adoptionRecord: {
	schemaVersion: 1;
	templates: {
		pi: ReturnType<typeof adoption>;
		codex: ReturnType<typeof adoption>;
	};
	receiptSha256: string;
};

function reader(
	templates: readonly BrowserReleaseTemplateBindingV1[] = registered,
) {
	return createDeploymentBrowserReader(
		pathToFileURL(join(directory, "configuration.mjs")).href,
		templates,
		readPublishedBrowserDeclarationV1,
		() => now,
	);
}

function save(file: string, value: unknown) {
	return writeFile(join(directory, file), JSON.stringify(value));
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "template-browser-api-"));
	now = verifiedAt + 1;
	adoptionRecord = {
		schemaVersion: 1,
		receiptSha256: sha(JSON.stringify(receipt)),
		templates: { pi: adoption("pi"), codex: adoption("codex") },
	};
	await Promise.all([
		save(releaseFile, release),
		save(receiptFile, receipt),
		save(adoptionFile, adoptionRecord),
	]);
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it("keeps a passed journey independent of a failed sibling and unadopted siblings", async () => {
	const mixed = structuredClone(receipt);
	const codex = mixed.templates.find((row) => row.template === "codex");
	if (!codex?.checks.handoff) throw new Error("Missing Codex handoff fixture");
	codex.checks.handoff.status = "failed";
	adoptionRecord.receiptSha256 = sha(JSON.stringify(mixed));
	await Promise.all([
		save(receiptFile, mixed),
		save(adoptionFile, adoptionRecord),
	]);
	expect(Object.fromEntries(await reader()())).toEqual({
		pi: available,
		codex: { status: "probe_failed", reason: "failed", check: "handoff" },
		claude: missing,
		opencode: missing,
	});
});

it("reports the missing check or a measured blocker in a bound partial journey", async () => {
	const mixed = structuredClone(receipt);
	const pi = mixed.templates.find((row) => row.template === "pi");
	const codex = mixed.templates.find((row) => row.template === "codex");
	if (!pi || !codex?.checks.files) throw new Error("Missing journey fixture");
	delete pi.checks.approval;
	delete codex.checks.approval;
	codex.checks.files.status = "blocked";
	adoptionRecord.receiptSha256 = sha(JSON.stringify(mixed));
	await Promise.all([
		save(receiptFile, mixed),
		save(adoptionFile, adoptionRecord),
	]);
	const rows = await reader()();
	expect(rows.get("pi")).toEqual({
		status: "unavailable",
		reason: "unknown",
		check: "approval",
	});
	expect(rows.get("codex")).toEqual({
		status: "unavailable",
		reason: "blocked",
		check: "files",
	});
});

it.each(["manifest", "config", "policy digest", "runtime path"] as const)(
	"rejects a different %s for Pi while keeping Codex Paseo Browser blocked",
	async (change) => {
		const entry = adoptionRecord.templates.pi;
		if (change === "manifest") entry.ociManifest = images.claude.ociManifest;
		if (change === "config") entry.ociConfig = images.claude.ociConfig;
		if (change === "policy digest")
			entry.declarationSha256 = sha(
				JSON.stringify({
					...declaration,
					policy: { ...declaration.policy, maxDownloads: 0 },
				}),
			);
		if (change === "runtime path") entry.transport = "paseo-sdk";
		await save(adoptionFile, adoptionRecord);
		const rows = await reader()();
		expect(rows.get("pi")).toEqual(mismatch);
		expect(rows.get("codex")).toEqual({
			status: "unavailable",
			reason: "blocked",
		});
	},
);

it("matches the installation's approved policy and expires an already-read receipt", async () => {
	const current = structuredClone(registered);
	const pi = current.find((row) => row.templateId === "pi");
	if (!pi) throw new Error("Missing Pi fixture");
	pi.browserDeclaration.policy.allowUserHandoff = false;
	expect((await reader(current)()).get("pi")).toEqual(mismatch);
	const read = reader();
	expect((await read()).get("pi")).toEqual(available);
	now = validUntil;
	expect((await read()).get("pi")).toEqual({
		status: "stale",
		reason: "expired",
	});
});

it("rejects a model binding for a different registered template without an image repository", async () => {
	const current = structuredClone(registered);
	const pi = current.find((row) => row.templateId === "pi");
	if (!pi) throw new Error("Missing Pi fixture");
	pi.modelBinding.templateId = "claude";
	const rows = await reader(current)();
	expect(rows.get("pi")).toEqual(mismatch);
	expect(rows.get("codex")).toEqual({
		status: "unavailable",
		reason: "blocked",
	});
});

it("uses an opaque registration ID shared by the template and its model binding", async () => {
	const pi = registered.find((row) => row.templateId === "pi");
	if (!pi) throw new Error("Missing Pi fixture");
	const templateId = "standard-template-pi";
	const rows = await reader([
		{ ...pi, templateId, modelBinding: { ...pi.modelBinding, templateId } },
	])();
	expect(rows.get(templateId)).toEqual(available);
});

it.each([receiptFile, releaseFile, adoptionFile])(
	"loses the positive rows when %s disappears",
	async (name) => {
		const read = reader();
		expect((await read()).get("pi")).toEqual(available);
		await rm(join(directory, name));
		const rows = await read();
		for (const template of names)
			expect(rows.get(template)).toEqual(
				name === releaseFile
					? { status: "unavailable", reason: "unreadable" }
					: missing,
			);
	},
);

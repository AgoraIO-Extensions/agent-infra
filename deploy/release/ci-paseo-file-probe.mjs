import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	paseoStdioImageTargets,
	verifyPaseoStdioImages,
} from "../runtime/paseo/verify-stdio-images.mjs";
import { admitPaseoFileQualification } from "./paseo-file-qualification.mjs";
import { runCommand } from "./run-command.mjs";
import { runPaseoFileBridgeQualification } from "./runtime-probe.mjs";
import { sha256 } from "./image-manifest.mjs";

export const paseoDevelopmentRoles = Object.freeze(["claude", "opencode"]);
const digestPattern = /^sha256:(?!0{64}$)[a-f0-9]{64}$/;
const browser = {
	schemaVersion: 1,
	capabilityVersion: 1,
	operations: ["navigate", "observe", "files", "side_effects"],
	policy: {
		allowedOrigins: ["https://example.com/"],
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
		maxScreenshotBytes: 128 * 1024,
		allowUserHandoff: false,
	},
};
export async function paseoDevelopmentBrowserDeclaration() {
	const { BrowserCapabilityDeclarationV1Schema } = await import(
		"../../packages/contracts/dist/runtime/index.mjs"
	);
	return JSON.stringify(BrowserCapabilityDeclarationV1Schema.parse(browser));
}
export function paseoDevelopmentProjection(role, imageDigest) {
	const protocol = "anthropic-messages-v1";
	const configuration = {
		schemaVersion: 4,
		agentId: "qualification-agent",
		configurationRevision: 1,
		catalogRevision: "ci-file-qualification",
		defaultOptionId: "model",
		defaultReasoningLevel: "high",
		standardTemplateBinding: {
			templateId: role,
			imageDigest,
			driver: role === "claude" ? "claude" : "acp",
			protocol,
			transport: "paseo-sdk-pod",
		},
		options: [{
			optionId: "model",
			endpoint: {
				endpointId: "relay",
				baseUrl: "https://relay.example.test",
				origin: "https://relay.example.test",
				protocol,
				authentication: "bearer",
				security: { tls: "verify-peer", redirects: "reject" },
				capabilities: { streaming: true, tools: true, reasoningLevels: ["high"] },
				allowedModels: null,
				available: true,
			},
			modelId: "claude-opus-5",
			reasoningLevels: ["high"],
		}],
	};
	return { ...configuration, fingerprint: sha256(JSON.stringify(configuration)) };
}

export function paseoStdioBuildImageIds(manifest) {
	const imageIds = paseoStdioImageTargets.map((role) => {
		const matches = manifest.images.filter((image) => image.name === `agent-runtime-${role}`);
		assert.equal(matches.length, 1, `expected one Paseo stdio image for ${role}`);
		const [build] = matches;
		assert.equal(build.templateTarget, role);
		assert.equal(build.os, "linux");
		assert.equal(build.architecture, "amd64");
		assert.match(build.imageId, digestPattern);
		return build.imageId;
	});
	assert.equal(new Set(imageIds).size, imageIds.length, "Paseo stdio image IDs must be distinct");
	return imageIds;
}

async function main([manifestPath, output, ...extra]) {
	assert.ok(manifestPath && output && !extra.length);
	const command = (bin, args) => runCommand(bin, args, {
		cwd: process.cwd(), timeoutMs: 30_000, name: "Paseo development probe provenance",
	});
	const commit = command("git", ["rev-parse", "HEAD"]);
	assert.equal(commit, process.env.SOURCE_COMMIT);
	assert.equal(command("git", ["status", "--porcelain"]), "");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	assert.equal(manifest.source.commit, commit);
	assert.equal(manifest.source.runId, process.env.GITHUB_RUN_ID);
	assert.equal(manifest.source.runAttempt, process.env.GITHUB_RUN_ATTEMPT);
	const files = await readFile("packages/agent-runtime/src/codex-release.json");
	const failures = [];
	for (const role of paseoDevelopmentRoles) {
		const name = `agent-runtime-${role}`;
		const proof = {
			schemaVersion: 1, kind: "paseo-file-bridge-development-probe",
			status: "failed", role, source: manifest.source,
		};
		try {
			const matches = manifest.images.filter((image) => image.name === name);
			assert.equal(matches.length, 1);
			const [build] = matches;
			assert.match(build.imageId, digestPattern);
			assert.equal(build.templateTarget, role);
			assert.equal(build.os, "linux");
			assert.equal(build.architecture, "amd64");
			const inspect = () => JSON.parse(command("docker", [
				"image", "inspect", "--format", "{{json .}}", build.imageId,
			]));
			const image = inspect();
			const labels = image.Config.Labels;
			assert.equal(image.Id, build.imageId);
			assert.equal(labels["org.opencontainers.image.revision"], commit);
			assert.equal(labels["agent-infra.lockfile-sha256"], manifest.source.lockfileSha256);
			assert.equal(labels["io.agora.agent.standard-template"], role);
			assert.deepEqual(image.RootFS.Layers, build.diffIds);
			proof.image = { id: image.Id, architecture: image.Architecture, os: image.Os, target: role };
			assert.equal(image.Os, build.os);
			assert.equal(image.Architecture, build.architecture);
			const declaration = JSON.parse(labels["io.agora.agent.runtime.manifest"]).capabilities.browser;
			assert.deepEqual(declaration, JSON.parse(await paseoDevelopmentBrowserDeclaration()));
			const admission = await admitPaseoFileQualification({
				role, imageDigest: image.Id, browser: declaration, projection: paseoDevelopmentProjection(role, image.Id),
			});
			proof.fileBridgeOrigin = await runPaseoFileBridgeQualification({
				admission, role, docker: "docker", imageId: image.Id, platform: "linux/amd64",
				architecture: "amd64", contextPath: process.cwd(), namespace: "agent-infra-probe",
				imageReference: `localhost/agent-infra-ci/${name}@${image.Id}`,
				expectedCodexReleaseSha256: `sha256:${sha256(files)}`,
			});
			assert.deepEqual(inspect(), image);
			assert.equal(proof.fileBridgeOrigin.cleanup.status, "passed");
			proof.status = "passed";
		} catch (error) {
			failures.push(role);
			console.error(`Paseo development probe (${role}) failed: ${error.message}`);
		}
		await writeFile(join(output, `${role}.json`), `${JSON.stringify(proof, null, 2)}\n`, { flag: "wx" });
	}
	const stdio = {
		schemaVersion: 1,
		kind: "paseo-stdio-image-validation",
		source: manifest.source,
		status: "failed",
		images: [],
	};
	try {
		const imageIds = paseoStdioBuildImageIds(manifest);
		const context = command("docker", ["context", "show"]);
		stdio.images = verifyPaseoStdioImages(context, commit, imageIds);
		if (stdio.images.every(({ status }) => status === "passed")) stdio.status = "passed";
	} catch (error) {
		console.error(`Paseo stdio image verification could not complete: ${error.message}`);
	}
	await writeFile(join(output, "stdio.json"), `${JSON.stringify(stdio, null, 2)}\n`, { flag: "wx" });
	if (stdio.status !== "passed") failures.push("stdio");
	assert.equal(command("git", ["status", "--porcelain"]), "");
	if (failures.length) throw new Error(`Paseo development probe failed: ${failures.join(", ")}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}

#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { namespace } from "./pilot-bootstrap.ts";
import { configurationMount, readCodexReleaseTemplateBinding, readCodexWorkerTemplateBindings } from "./configuration-source-preflight.ts";
import { assertPilotCodexBinding } from "./paseo-template.mjs";
import type { PilotRelease } from "./pilot-release.ts";
import { pilotDigest } from "./pilot-version.ts";

const pinned = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._-]+(?:\/[a-z0-9._-]+)*@sha256:[a-f0-9]{64}$/u;
export const pilotSkillFile = "codex-workspace-summary.json";

// Helm may append deployment declarations to configuration.mjs. Inspect the
// actual immutable mounts without executing the configuration modules.
export function pilotCodexConfiguration(documents: any[], release: PilotRelease, prefix: string) {
	try {
		const mounted = (role: "api" | "worker") => {
			const deployments = documents.filter(doc => doc.kind === "Deployment" && doc.metadata?.name === `agent-infra-${role}`);
			assert(deployments.length === 1);
			const { name } = configurationMount(deployments[0].spec.template.spec, role);
			const secrets = documents.filter(doc => doc.kind === "Secret" && doc.metadata?.name === name);
			assert(secrets.length === 1 && secrets[0].immutable === true && !secrets[0].stringData);
			const files = secrets[0].data;
			if (Object.hasOwn(files, pilotSkillFile)) {
				const skill = configurationMount(deployments[0].spec.template.spec, role, pilotSkillFile);
				assert(skill.name === name && skill.directory);
			}
			const encoded = files["configuration.mjs"];
			const bytes = Buffer.from(encoded, "base64");
			assert(bytes.length && bytes.toString("base64") === encoded);
			return { files, module: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
		};
		const api = mounted("api");
		const worker = mounted("worker");
		assert(api.files[pilotSkillFile] === worker.files[pilotSkillFile]);
		const binding = readCodexReleaseTemplateBinding(api.module);
		const digest = release.manifests["templates-amd64"]!.images.codex!.digest;
		const bindings = assertPilotCodexBinding(binding, readCodexWorkerTemplateBindings(worker.module), digest, `${prefix}/agent-runtime-codex@${digest}`);
		// Helm renders again for the upgrade. Compare the final mounts with the verified template.
		const mountedDigest = pilotDigest(JSON.stringify([bindings, binding.configurationRevision,
			api.files[pilotSkillFile], api.files["template-validation-codex.json"], worker.files["execution-capacity-profiles.json"]]));
		return { api: api.files, worker: worker.files, configurationRevision: binding.configurationRevision, bindings, mountedDigest };
	} catch {
		throw new Error("PILOT_CODEX_BINDING_INVALID");
	}
}

// Helm handles hooks separately. Check the full template (including migrations and
// smoke) before writing and use the same guard on Helm's actual post-render stream.
export function checkPilotImages(rendered: string, release: PilotRelease, prefix: string) {
	const expected = new Map<string, string>();
	for (const manifest of Object.values(release.manifests)) {
		for (const { repository, digest } of Object.values(manifest.images)) {
			const name = repository.split("/").at(-1)!;
			expected.set(name, `${prefix}/${name}@${digest}`);
		}
	}
	const roles = new Map([
		["web", "web"], ["platform-api", "platform-api"], ["platform-worker", "platform-worker"],
		["directory", "enterprise-directory-sync"], ["smoke", "platform-api"],
		["agent-infra-platform-migration", "platform-api"], ["agent-infra-directory-migration", "enterprise-directory-sync"],
		["PLATFORM_WORKER_SKILL_INIT_IMAGE", "platform-worker"],
	]);
	function check(image: unknown, role?: string) {
		assert(typeof image === "string" && pinned.test(image), "PILOT_IMAGE_NOT_PINNED");
		const name = roles.get(role ?? "");
		const selected = expected.get(name ?? image.split("@")[0]!.split("/").at(-1)!);
		assert((!name && !selected) || selected === image, "PILOT_IMAGE_RELEASE_MISMATCH");
	}
	function visit(node: unknown, resource: string): void {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) return node.forEach(item => visit(item, resource));
		const obj = node as Record<string, unknown>;
		if (Object.hasOwn(obj, "image")) {
			check(obj.image, obj.name === "migrate" ? resource : String(obj.name));
			if (obj.name === "platform-worker") assert(Array.isArray(obj.env), "PILOT_RUNTIME_IMAGE_MISMATCH");
		}
		if (Array.isArray(obj.images)) obj.images.forEach(image => check(image));
		if (Array.isArray(obj.env)) {
			const runtime = obj.env.filter(e => e.name === "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY" || e.name === "AGENT_INFRA_RUNTIME_IMAGE_DIGEST");
			if (runtime.length || obj.name === "platform-worker") {
				const repository = runtime.find(e => e.name.endsWith("_REPOSITORY"))?.value;
				const digest = runtime.find(e => e.name.endsWith("_DIGEST"))?.value;
				assert(runtime.length === 2 && `${repository}@${digest}` === expected.get("agent-runtime-host"), "PILOT_RUNTIME_IMAGE_MISMATCH");
			}
			for (const variable of obj.env) if (variable.name?.endsWith("_IMAGE")) check(variable.value, variable.name);
		}
		for (const value of Object.values(obj)) visit(value, resource);
	}
	const documents = parseAllDocuments(rendered).map(doc => {
		assert(doc.errors.length === 0, "PILOT_MANIFEST_INVALID");
		return doc.toJSON();
	}).filter(Boolean);
	assert(documents.length, "PILOT_MANIFEST_EMPTY");
	for (const doc of documents) {
		assert(doc.kind !== "Namespace" && (!doc.metadata?.namespace || doc.metadata.namespace === namespace), "PILOT_NAMESPACE_INVALID");
		visit(doc, doc.metadata?.name);
	}
	return documents;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const rendered = readFileSync(0, "utf8");
		const release = JSON.parse(readFileSync(process.env.AGENT_INFRA_RELEASE_FILE!, "utf8"));
		const prefix = process.env.PILOT_REGISTRY!;
		const docs = checkPilotImages(rendered, release, prefix);
		if (process.argv[2] || docs.some(doc => doc.kind === "Deployment")) {
			const checked = pilotCodexConfiguration(docs, release, prefix);
			assert(checked.mountedDigest === process.argv[2]);
		}
		process.stdout.write(rendered);
	} catch {
		// The manifest contains Secrets. Never include YAML excerpts in Actions output.
		console.error("PILOT_IMAGE_CHECK_FAILED");
		process.exitCode = 1;
	}
}

#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { namespace } from "./pilot-bootstrap.ts";
import type { PilotRelease } from "./pilot-release.ts";

const pinned = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._-]+(?:\/[a-z0-9._-]+)*@sha256:[a-f0-9]{64}$/u;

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
		checkPilotImages(rendered, JSON.parse(readFileSync(process.env.AGENT_INFRA_RELEASE_FILE!, "utf8")), process.env.PILOT_REGISTRY!);
		process.stdout.write(rendered);
	} catch {
		// The manifest contains Secrets. Never include YAML excerpts in Actions output.
		console.error("PILOT_IMAGE_CHECK_FAILED");
		process.exitCode = 1;
	}
}

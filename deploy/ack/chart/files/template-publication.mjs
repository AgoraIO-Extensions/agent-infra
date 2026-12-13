import { readFile } from "node:fs/promises";
import { TemplatePublicationBindingV1Schema } from "@agent-infra/contracts/pilot";
import { createTemplatePublicationServiceTransportV1 } from "@agent-infra/platform-core";

const mountedFile = "/var/run/agent-infra/template-publication/publications.json";
const reference = /^[A-Za-z0-9._~:-]{1,128}$/;
// The production executor selects version-derived IDs only for an App whose module derives their bindings.
export const deploymentDerivedBindings = true;
// Contract TemplatePublicationDeploymentBindingV1; built from the binding schema so older images can load this module.
const deploymentBinding = TemplatePublicationBindingV1Schema.omit({
	validationRef: true, expectedPreviousPublicationId: true, operatorIds: true,
});

function invalid() {
	throw new Error("TEMPLATE_PUBLICATION_CONFIGURATION_INVALID");
}

function serviceMaterial(binding, principalRef, {issuer, keyVersion, keyBase64}) {
	if (![principalRef, issuer, keyVersion].every(value => typeof value === "string" && reference.test(value)) ||
		typeof keyBase64 !== "string") invalid();
	const key = Buffer.from(keyBase64, "base64");
	if (key.length < 32 || key.length > 128 || key.toString("base64") !== keyBase64) invalid();
	return {principalRef, issuer, keyVersion, key, publicationId: binding.publicationId, deploymentRef: binding.deploymentRef};
}

// Workflow Spec §10.3.3: a catalog ID without its own row is bound by the deployment's standing identity.
function deploymentRecord(doc, publicationId, catalog) {
	const standing = doc.deployment;
	const targets = catalog.filter((target) => target.publicationId === publicationId);
	if (!standing || typeof standing !== "object" || targets.length !== 1 ||
		(standing.revokedPublicationIds !== undefined && !Array.isArray(standing.revokedPublicationIds)) ||
		standing.revokedPublicationIds?.includes(publicationId) || targets[0].deploymentRef !== standing.deploymentRef) invalid();
	const [target] = targets;
	const binding = {
		...deploymentBinding.parse({
			schemaVersion: 1, publicationId, deploymentRef: target.deploymentRef, catalogRevision: target.catalogRevision,
			templateId: target.templateId, targetImageDigest: target.targetImageDigest, servicePrincipalRef: standing.principalRef,
			authorizationRevision: standing.authorizationRevision, expiresAt: standing.expiresAt,
		}),
		authority: "deployment",
	};
	return { binding, material: serviceMaterial(binding, binding.servicePrincipalRef, standing),
		completedStatusReader: standing.completedStatusReader };
}

// Read the projected Secret on each authenticated request so revocation and key rotation take effect.
async function loadRecord(publicationId, file, read = readFile, catalog = []) {
	try {
		const doc = JSON.parse(await read(file, "utf8"));
		if (doc.schemaVersion !== 1 || !Array.isArray(doc.publications) || doc.publications.length > 64) invalid();
		const matches = doc.publications.filter((row) => row.binding?.publicationId === publicationId);
		if (!matches.length && catalog.length) return deploymentRecord(doc, publicationId, catalog);
		if (matches.length !== 1) invalid();
		const row = matches[0];
		const binding = TemplatePublicationBindingV1Schema.parse(row.binding);
		return { binding, material: serviceMaterial(binding, binding.servicePrincipalRef, row),
			completedStatusReader: row.completedStatusReader };

	} catch {
		// Parse, I/O and schema errors can contain confidential input.
		invalid();
	}
}

// The catalog is the Helm revision's selected publications; without it only explicit rows bind.
export function createApiPublicationConfiguration(file = mountedFile, read = readFile, catalog = []) {
	return {
		loadBinding: async (id) => (await loadRecord(id, file, read, catalog)).binding,
		serviceAuthentication: {
			currentKey: async (id) => (await loadRecord(id, file, read, catalog)).material,
			async completedStatusReader(id) {
				const { binding, material: publisher, completedStatusReader: reader } = await loadRecord(id, file, read, catalog);
				if (!reader || typeof reader.expiresAt !== "string" || !(Date.parse(reader.expiresAt) > Date.now())) invalid();
				const material = serviceMaterial(binding, reader.principalRef, reader);
				if (material.principalRef === publisher.principalRef || material.key.equals(publisher.key)) invalid();
				return {material, expiresAt:reader.expiresAt};
			},
		},
	};
}

function matchesCatalog(binding, target) {
	return (
		binding.templateId === target.templateId &&
		binding.catalogRevision === target.catalogRevision &&
		binding.targetImageDigest === target.targetImageDigest &&
		binding.deploymentRef === target.deploymentRef
	);
}

export function createTemplatePublicationImageAuthorization(catalog, file = mountedFile) {
	return async (input, { registry, templates } = {}) => {
		if (!input.subjectRef.startsWith("template-publication:")) return null;
		const denied = { status: "rejected" };
		if (
			input.usage !== "standard-template" ||
			!registry?.admissionPolicyRef ||
			input.admissionPolicyRef !== registry.admissionPolicyRef ||
			!Array.isArray(templates) ||
			!input.imageReference.endsWith(`@${input.immutableDigest}`)
		) return denied;

		// The publication route authenticates the subject and checks the active lease.
		const matches = catalog.filter((target) =>
			target.targetImageDigest === input.immutableDigest &&
			templates.some((template) =>
				template.templateId === target.templateId &&
				template.configurationRevision === target.catalogRevision &&
				template.imageDigest === target.targetImageDigest &&
				template.imageReference === input.imageReference
			)
		);
		if (matches.length !== 1) return denied;
		const [target] = matches;
		try {
			const { binding } = await loadRecord(target.publicationId, file, readFile, catalog);
			const now = new Date();
			if (
				!matchesCatalog(binding, target) ||
				input.subjectRef !== `template-publication:${binding.servicePrincipalRef}` ||
				!(Date.parse(binding.expiresAt) > now.getTime())
			) return denied;
			return {
				status: "admitted",
				decisionRef: binding.authorizationRevision,
				evaluatedAt: now.toISOString(),
			};
		} catch {
			return denied;
		}
	};
}

// A deployment's private CA is trusted only for its publication origin.
export async function publicationFetch(origin, caFile = process.env.PLATFORM_PUBLICATION_CA_FILE) {
	if (!caFile) return undefined;
	return publicationFetchWithCa(origin, await readFile(caFile));
}

export async function publicationFetchWithCa(origin, ca) {
	const {Agent} = await import("undici");
	const dispatcher = new Agent({connect: {ca}});
	return request => {
		if (new URL(request.url).origin !== new URL(origin).origin) invalid();
		return fetch(request, {dispatcher, redirect: "error"});
	};
}

export async function createWorkerPublicationConfiguration(origin, catalog, file = mountedFile) {
	const base = new URL(origin);
	if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) invalid();
	const send = await publicationFetch(base.origin);
	return Promise.all(catalog.map(async (target) => {
		const { templateId, publicationId, catalogRevision, targetImageDigest, deploymentRef } = target;
		// The Worker may retain many older digests. Only this Helm revision's adopted target can report ready.
		async function currentKey() {
			const row = await loadRecord(publicationId, file, readFile, catalog);
			if (!matchesCatalog(row.binding, target)) invalid();
			return row.material;
		}
		await currentKey();
		const transport = createTemplatePublicationServiceTransportV1({ currentKey, fetch: send });
		const path = `/internal/ops/standard-template-releases/${publicationId}/`;
		return {
			publicationId, templateId, catalogRevision, targetImageDigest, origin: base.origin,
			async request(request) {
				const url = new URL(request.url);
				const mayRead = request.method === "GET" && url.pathname === path + "status-automatic";
				const mayWrite = request.method === "POST" &&
					(url.pathname === path + "worker-ready" || url.pathname === path + "run-automatic");
				if (url.origin !== base.origin || url.username || url.password || url.hash || !(mayRead || mayWrite)) invalid();
				return transport.request(request);
			},
		};
	}));
}

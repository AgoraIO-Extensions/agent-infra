import { createApiPublicationConfiguration } from "./template-publication.mjs";

function matchesCatalog(binding, target) {
	return (
		binding.templateId === target.templateId &&
		binding.catalogRevision === target.catalogRevision &&
		binding.targetImageDigest === target.targetImageDigest &&
		binding.deploymentRef === target.deploymentRef
	);
}

export function createTemplatePublicationImageAuthorization(catalog, file) {
	const { loadBinding } = createApiPublicationConfiguration(file);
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
			const binding = await loadBinding(target.publicationId);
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

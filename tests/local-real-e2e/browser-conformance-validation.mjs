import { isDeepStrictEqual } from "node:util";
import {
	browserConformanceTemplates,
	readBrowserConformanceHeader,
	readBrowserConformanceRow,
} from "../../packages/platform-core/src/browser-release-evidence.ts";

export {
	browserConformanceChecks,
	browserConformanceRelease,
	browserConformanceTemplates,
} from "../../packages/platform-core/src/browser-release-evidence.ts";

function rejection(reasons, evidence = {}) {
	return {
		status: "rejected",
		reasons: [...new Set(reasons)],
		evidence: Object.fromEntries(Object.entries(evidence).sort()),
	};
}

/**
 * Validate an externally produced D7 receipt without treating declarations,
 * health checks, fixtures or unknown results as Browser acceptance.
 * The returned passed form contains hashes and versions only.
 */
export function validateBrowserConformanceReceipt(value, ...releaseInput) {
	const header = readBrowserConformanceHeader(value, releaseInput);
	if (typeof header === "string") return rejection([header]);
	const { input, deployment, expected, reasons } = header;
	const isRelease = input.schemaVersion === 2;
	const rejectedEvidence = {};
	if (
		!Array.isArray(input.templates) ||
		input.templates.length !== browserConformanceTemplates.length
	) {
		reasons.push("templates:count");
	}
	const templates = Array.isArray(input.templates) ? input.templates : [];
	const validatedTemplates = [];
	const seen = new Set();
	for (const [index, value] of templates.entries()) {
		const template =
			value && typeof value === "object" && !Array.isArray(value)
				? value
				: undefined;
		const knownTemplate = browserConformanceTemplates.includes(
			template?.template,
		);
		let path =
			isRelease && knownTemplate
				? `templates.${template.template}`
				: `templates[${index}]`;
		if (!template) {
			reasons.push(`${path}:shape`);
			continue;
		}
		if (!knownTemplate) {
			reasons.push(`${path}:template`);
		} else if (seen.has(template.template)) {
			reasons.push(`${path}:duplicate-template`);
			if (isRelease) path += `[${index}]`;
		} else {
			seen.add(template.template);
		}
		const row = readBrowserConformanceRow(template, path, header);
		reasons.push(...row.reasons);
		Object.assign(rejectedEvidence, row.evidence);
		if (!row.failure) {
			validatedTemplates.push({
				template: template.template,
				...(isRelease && { imageDigest: template.imageDigest }),
				agentHash: template.agentHash,
				sessionHash: template.sessionHash,
				executionHash: template.executionHash,
				checks: row.passedChecks,
			});
		}
	}
	for (const template of browserConformanceTemplates) {
		if (!seen.has(template)) reasons.push(`templates:missing-${template}`);
	}
	if (reasons.length) return rejection(reasons, rejectedEvidence);
	return {
		status: "passed",
		commit: input.commit,
		deployment: {
			...(isRelease ? expected : { imageDigest: deployment.imageDigest }),
			chromiumVersion: deployment.chromiumVersion,
			playwrightVersion: deployment.playwrightVersion,
			capabilityRevision: deployment.capabilityRevision,
		},
		templates: validatedTemplates,
	};
}

export function sameBrowserConformanceTuple(left, right) {
	return isDeepStrictEqual(left?.deployment, right?.deployment);
}

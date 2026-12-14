import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { DeploymentTemplateBrowserV1 } from "@agent-infra/contracts/pilot";
import {
	type BrowserCapabilityDeclarationV1,
	BrowserCapabilityOperationV1Schema,
	type BrowserReleaseAdoptionV1,
	BrowserReleaseAdoptionV1Schema,
	BrowserTemplateAdoptionV1Schema,
} from "@agent-infra/contracts/runtime";
import { readBrowserTemplateConformanceV2 } from "@agent-infra/platform-core";
import type { StandardTemplateModelBindingV1 } from "./projection.js";
import { standardTemplateDefinitionsV1 } from "./standard-templates.js";

export type BrowserReleaseTemplateBindingV1 = {
	readonly templateId: string;
	readonly imageDigest: string;
	readonly modelBinding?: Pick<
		StandardTemplateModelBindingV1,
		"templateId" | "driver" | "transport" | "imageDigest" | "claudePaseoScope"
	>;
	readonly browserDeclaration?: BrowserCapabilityDeclarationV1;
};
type ReadPublishedBrowserDeclaration = (
	imageDigest: string,
	manifest: Uint8Array,
	config: Uint8Array,
) => BrowserCapabilityDeclarationV1 | undefined;
export type AdoptedTemplateBrowserV1 =
	| (Extract<DeploymentTemplateBrowserV1, { status: "available" }> & {
			readonly validUntil: number;
	  })
	| Exclude<DeploymentTemplateBrowserV1, { status: "available" }>;
export type ReadDeploymentBrowsers = () => Promise<
	ReadonlyMap<string, AdoptedTemplateBrowserV1>
>;

const missing = {
	status: "not_configured",
	reason: "missing_receipt",
} as const;
const mismatch = { status: "unavailable", reason: "binding_mismatch" } as const;
const unreadable = { status: "unavailable", reason: "unreadable" } as const;

function hash(bytes: string | Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

async function roleFile(moduleUrl: string, name: string) {
	const bytes = await readFile(new URL(name, moduleUrl));
	// The mounted role Secret is limited to 1 MiB.
	if (bytes.length > 1024 * 1024)
		throw new Error("BROWSER_RELEASE_FILE_TOO_LARGE");
	return bytes;
}

async function optionalRoleFile(moduleUrl: string, name: string) {
	try {
		return await roleFile(moduleUrl, name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function templateBrowserStatus(
	template: BrowserReleaseTemplateBindingV1,
	receipt: unknown,
	release: unknown,
	entries: BrowserReleaseAdoptionV1["templates"],
	now: number,
	readPublishedDeclaration: ReadPublishedBrowserDeclaration,
): AdoptedTemplateBrowserV1 {
	const binding = template.modelBinding;
	const name = binding?.driver === "acp" ? "opencode" : binding?.driver;
	if (!binding || !name || binding.templateId !== template.templateId)
		return mismatch;
	if (
		standardTemplateDefinitionsV1.some(
			({ templateId }) =>
				templateId === template.templateId && templateId !== name,
		)
	)
		return mismatch;
	const verified = readBrowserTemplateConformanceV2(receipt, release, name);
	const entry = entries[name];
	if (verified.status === "missing" || entry === undefined) return missing;
	if (
		verified.status === "mismatch" ||
		!("imageDigest" in verified) ||
		verified.imageDigest !== template.imageDigest ||
		template.imageDigest !== binding.imageDigest
	)
		return mismatch;
	const field = BrowserTemplateAdoptionV1Schema.safeParse(entry);
	if (!field.success) return mismatch;
	const original = field.data;
	if (
		original.driver !== binding.driver ||
		original.transport !== (binding.transport ?? null) ||
		original.verifiedAt > now ||
		original.validUntil <= original.verifiedAt
	)
		return mismatch;
	if (original.validUntil <= now) return { status: "stale", reason: "expired" };
	if (verified.status !== "passed") {
		return {
			status: verified.status === "failed" ? "probe_failed" : "unavailable",
			reason: verified.status,
			...(verified.check ? { check: verified.check } : {}),
		};
	}
	// The standard Codex Paseo path still rejects Browser sessions because the
	// pinned provider does not expose the protected native tool callback. Keep
	// the capability unavailable even when a complete Browser receipt exists;
	// the existing directory UI will show the blocked reason.
	if (binding.driver === "codex" && binding.transport === "paseo-sdk-pod")
		return { status: "unavailable", reason: "blocked" };
	const declaration = readPublishedDeclaration(
		template.imageDigest,
		Buffer.from(original.ociManifest),
		Buffer.from(original.ociConfig),
	);
	if (
		!declaration ||
		declaration.capabilityVersion !== verified.capabilityRevision ||
		hash(JSON.stringify(declaration)) !== original.declarationSha256 ||
		(template.browserDeclaration !== undefined &&
			!isDeepStrictEqual(declaration, template.browserDeclaration)) ||
		!BrowserCapabilityOperationV1Schema.options.every((operation) =>
			declaration.operations.includes(operation),
		)
	)
		return mismatch;
	return {
		status: "available",
		operations: declaration.operations,
		validUntil: original.validUntil,
	};
}

/** Snapshot the registered templates but re-evaluate the mounted release and its expiry on each read. */
export function createDeploymentBrowserReader(
	moduleUrl: string,
	registered: readonly BrowserReleaseTemplateBindingV1[],
	readPublishedDeclaration: ReadPublishedBrowserDeclaration,
	clock: () => number = Date.now,
): ReadDeploymentBrowsers {
	const templates = registered.map(
		({ templateId, imageDigest, modelBinding, browserDeclaration }) => ({
			templateId,
			imageDigest,
			modelBinding: structuredClone(modelBinding),
			browserDeclaration: structuredClone(browserDeclaration),
		}),
	);
	return async () => {
		const rows = new Map<string, AdoptedTemplateBrowserV1>();
		const fill = (status: AdoptedTemplateBrowserV1) =>
			new Map(templates.map((template) => [template.templateId, status]));
		if (!templates.length) return rows;
		try {
			const adoptionBytes = await optionalRoleFile(
				moduleUrl,
				"browser-conformance-adoption.json",
			);
			if (!adoptionBytes) return fill(missing);
			const input = BrowserReleaseAdoptionV1Schema.safeParse(
				JSON.parse(adoptionBytes.toString("utf8")),
			);
			if (!input.success) return fill(mismatch);
			const [receiptBytes, releaseBytes] = await Promise.all([
				optionalRoleFile(moduleUrl, "browser-conformance-receipt.json"),
				roleFile(moduleUrl, "browser-deployment-release.json"),
			]);
			if (!receiptBytes) return fill(missing);
			if (hash(receiptBytes) !== input.data.receiptSha256)
				return fill(mismatch);
			const receipt: unknown = JSON.parse(receiptBytes.toString("utf8"));
			const release: unknown = JSON.parse(releaseBytes.toString("utf8"));
			const now = clock();
			for (const template of templates) {
				try {
					rows.set(
						template.templateId,
						templateBrowserStatus(
							template,
							receipt,
							release,
							input.data.templates,
							now,
							readPublishedDeclaration,
						),
					);
				} catch {
					rows.set(template.templateId, mismatch);
				}
			}
			return rows;
		} catch {
			return fill(unreadable);
		}
	};
}

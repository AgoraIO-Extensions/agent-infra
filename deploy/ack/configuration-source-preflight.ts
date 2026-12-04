import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import ts from "typescript";
import { codexTrialImageDigest, codexTrialRepository } from "./active-codex-trial.ts";
import { privateBytes, privateJson } from "./private-input.ts";

const failureCodes = [
	"CONFIG_SOURCE_INPUT_INVALID",
	"CONFIG_RUNTIME_DIGEST_MISMATCH",
	"CONFIG_TEMPLATE_DIGEST_MISMATCH",
] as const;
type FailureCode = (typeof failureCodes)[number];

function failure(failureCode: FailureCode, detail: string) {
	return { schemaVersion: 1, kind: "ack-configuration-source-preflight", status: "failed", failureCode, detail, businessVerified: false };
}

export function configurationMount(spec: any, component: "api" | "worker", file = "configuration.mjs") {
	const containers = spec?.containers?.filter((entry: any) => entry.name === `platform-${component}`);
	assert(containers?.length === 1);
	const container = containers[0];
	const variable = component === "api" ? "PLATFORM_API_CONFIGURATION_MODULE" : "PLATFORM_WORKER_DEPLOYMENT_MODULE";
	const environment = container.env?.filter((entry: any) => entry.name === variable);
	assert(environment?.length === 1 && typeof environment[0].value === "string");
	const url = new URL(environment[0].value);
	assert(url.protocol === "file:" && !url.host && !url.search && !url.hash);
	const entryPath = fileURLToPath(url);
	assert(posix.basename(entryPath) === (component === "api" ? "configuration.mjs" : "deployment.mjs"));
	const path = fileURLToPath(new URL(file, url));
	const mounts = container.volumeMounts?.filter((mount: any) => typeof mount.mountPath === "string" &&
		(path === mount.mountPath || path.startsWith(`${mount.mountPath.replace(/\/$/u, "")}/`)));
	assert(mounts?.length === 1 && mounts[0].readOnly === true && !mounts[0].subPathExpr);
	const mount = mounts[0];
	assert(mount.subPath ? mount.mountPath === path && mount.subPath === file : mount.mountPath === posix.dirname(path));
	const volumes = spec.volumes?.filter((volume: any) => volume.name === mounts[0].name);
	assert(volumes?.length === 1 && typeof volumes[0].secret?.secretName === "string" && !volumes[0].secret.items);
	return { name: volumes[0].secret.secretName as string, directory: !mount.subPath };
}

function configurationFiles(input: any, documents: any[], component: "api" | "worker") {
	const deployments = documents.filter((entry) => entry?.kind === "Deployment" && entry.metadata?.name === `agent-infra-${component}`);
	assert(deployments.length === 1);
	const spec = deployments[0].spec?.template?.spec;
	const mount = configurationMount(spec, component);
	const objects = input.objects?.filter((entry: any) => entry.kind === "Secret" && entry.name === mount.name);
	assert(objects?.length === 1);
	if (component === "worker" && mount.directory)
		assert(typeof objects[0].files?.["deployment.mjs"] === "string");
	assert(typeof objects[0].files?.["configuration.mjs"] === "string", "CONFIG_SOURCE_INPUT_INVALID");
	return objects[0].files as Record<string, string>;
}

function renderedDocuments(rendered: string) {
	return parseAllDocuments(rendered).map((document) => {
		assert(document.errors.length === 0);
		return document.toJSON();
	});
}

export const workerNetworkFiles = ["worker-network.mjs", "worker-network-fields.mjs", "executor-base-configuration.mjs"] as const;

/** Read the network projection inputs from the same private bootstrap object the rendered Worker mounts. */
export async function workerConfigurationSource(bootstrapFile: string, documents: any[]) {
	const bootstrap = await privateJson(bootstrapFile);
	assert(bootstrap.schemaVersion === 1);
	const files = configurationFiles(bootstrap, documents, "worker");
	const publicationFile = files["template-publication.mjs"];
	const modules: Record<string, Buffer> = {};
	for (const key of workerNetworkFiles) {
		if (files[key] !== undefined) modules[key] = await privateBytes(files[key]);
	}
	return {
		bytes: await privateBytes(files["configuration.mjs"]!),
		publication: publicationFile === undefined ? undefined : await privateBytes(publicationFile),
		modules,
	};
}

type RecoveryConfiguration = {
	sourceCommit: string;
	imageDigest: string;
	activeImage: string;
	live: { api: string; worker: string };
};
const templateIds = ["codex", "claude", "opencode", "pi"] as const;
const immutableDigest = /^sha256:[a-f0-9]{64}$/u;

/** Read the actual consumer's literal bindings without executing deployment configuration. */
function templateDigests(configuration: string, component: "api" | "worker") {
	const invalid = "CONFIG_TEMPLATE_DIGEST_MISMATCH";
	const { diagnostics } = ts.transpileModule(configuration, {
		fileName: "configuration.mjs",
		compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
		reportDiagnostics: true,
	});
	assert(!diagnostics?.some(entry => entry.category === ts.DiagnosticCategory.Error), invalid);
	const file = ts.createSourceFile("configuration.mjs", configuration, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const root = component === "api" ? "apiInput" : "workloadInput";
	const bindingsKey = component === "api" ? "templates" : "templateModelBindings";
	const constants = new Map<string, ts.Expression>();
	let exportedRoot: string | undefined;
	const exportRoot = (name: string) => {
		assert(exportedRoot === undefined, invalid);
		exportedRoot = name;
	};
	for (const statement of file.statements) {
		if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
			for (const declaration of statement.declarationList.declarations) {
				if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
				const name = declaration.name.text;
				assert(!constants.has(name), invalid);
				constants.set(name, declaration.initializer);
				if (name === root && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
					exportRoot(name);
			}
		} else if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
			for (const specifier of statement.exportClause.elements) {
				if (specifier.name.text !== root) continue;
				assert(!statement.moduleSpecifier, invalid);
				exportRoot(specifier.propertyName?.text ?? root);
			}
		}
	}
	const resolve = (expression: ts.Expression | undefined) => {
		const seen = new Set<string>();
		while (expression && ts.isIdentifier(expression)) {
			assert(!seen.has(expression.text), invalid);
			seen.add(expression.text);
			expression = constants.get(expression.text);
		}
		assert(expression, invalid);
		return expression;
	};
	const property = (expression: ts.Expression, name: string, binding: boolean) => {
		assert(ts.isObjectLiteralExpression(expression), invalid);
		let match: ts.Expression | undefined;
		for (const entry of expression.properties) {
			const key = entry.name;
			if (!key || (!ts.isIdentifier(key) && !ts.isStringLiteral(key))) {
				// A preceding root spread cannot shadow the explicit list.
				assert(!binding && !match, invalid);
			} else if (key.text === name) {
				assert(!match && (ts.isPropertyAssignment(entry) || ts.isShorthandPropertyAssignment(entry)), invalid);
				match = ts.isPropertyAssignment(entry) ? entry.initializer : entry.name;
			}
		}
		return resolve(match);
	};
	assert(exportedRoot, invalid);
	const entries = property(resolve(constants.get(exportedRoot)), bindingsKey, false);
	assert(ts.isArrayLiteralExpression(entries), invalid);
	const digests = new Map<string, Set<string>>();
	for (const element of entries.elements) {
		const binding = resolve(element);
		const template = property(binding, "templateId", true);
		const digest = property(binding, "imageDigest", true);
		assert(ts.isStringLiteralLike(template) && ts.isStringLiteralLike(digest) && immutableDigest.test(digest.text), invalid);
		const values = digests.get(template.text) ?? new Set<string>();
		assert(!values.has(digest.text), invalid);
		values.add(digest.text);
		digests.set(template.text, values);
	}
	return digests;
}

function matchesRuntime(worker: string, api: string, digest: string) {
	const apiHasRuntimeBinding = /(?:runtimeDigest|AGENT_INFRA_RUNTIME_IMAGE_DIGEST|agent-runtime-host@sha256:|runtimeHost[^\n]*sha256:)/u.test(api);
	return worker.includes(`runtimeDigest!=="${digest}"`) && (!apiHasRuntimeBinding || api.includes(digest));
}

export async function validateConfigurationSourceBindings(
	bootstrapFile: string,
	runtimeManifestFile: string,
	templateManifestFile: string,
	sourceSha: string,
	rendered: string,
	recovery?: RecoveryConfiguration,
) {
	try {
		assert(/^[a-f0-9]{40}$/u.test(sourceSha));
		const [bootstrap, runtime, templates] = await Promise.all([
			privateJson(bootstrapFile),
			privateJson(runtimeManifestFile),
			privateJson(templateManifestFile),
		]);
		const documents = renderedDocuments(rendered);
		assert(bootstrap.schemaVersion === 1 && runtime.commitSha === sourceSha && templates.commitSha === (recovery?.sourceCommit ?? sourceSha));
		const runtimeDigest = runtime.images?.runtimeHost?.digest ?? runtime.digest;
		assert(typeof runtimeDigest === "string" && /^sha256:[a-f0-9]{64}$/u.test(runtimeDigest));
		const expectedTemplates: Record<string, string> = Object.fromEntries(
			Object.entries(templates.images ?? {}).map(([templateId, image]: [string, any]) => [templateId, image.digest]),
		);
		const worker = new TextDecoder("utf-8", { fatal: true }).decode(await privateBytes(configurationFiles(bootstrap, documents, "worker")["configuration.mjs"]!));
		const api = new TextDecoder("utf-8", { fatal: true }).decode(await privateBytes(configurationFiles(bootstrap, documents, "api")["configuration.mjs"]!));
		if (!matchesRuntime(worker, api, runtimeDigest))
			return failure("CONFIG_RUNTIME_DIGEST_MISMATCH", "worker or API runtime binding differs from the published RuntimeHost digest");
		if (recovery) {
			const activeDigest = codexTrialImageDigest(recovery.activeImage);
			assert(runtime.platform === "linux/amd64" && templates.schemaVersion === 1 && templates.platform === "linux/amd64" &&
				/^[a-f0-9]{40}$/u.test(recovery.sourceCommit) && immutableDigest.test(recovery.imageDigest) &&
				activeDigest && activeDigest !== recovery.imageDigest &&
				templates.images?.codex?.repository === codexTrialRepository && expectedTemplates.codex === recovery.imageDigest);
			if (!matchesRuntime(recovery.live.worker, recovery.live.api, runtimeDigest))
				return failure("CONFIG_RUNTIME_DIGEST_MISMATCH", "installed runtime binding differs from the published RuntimeHost digest");
			for (const [component, proposedSource] of [["worker", worker], ["api", api]] as const) {
				const proposed = templateDigests(proposedSource, component);
				const active = templateDigests(recovery.live[component], component);
				if (proposed.get("codex")?.size !== 1 || !proposed.get("codex")?.has(recovery.imageDigest) ||
					active.get("codex")?.size !== 1 || !active.get("codex")?.has(activeDigest) ||
					templateIds.slice(1).some(id => {
						const old = [...(active.get(id) ?? [])].sort();
						const next = [...(proposed.get(id) ?? [])].sort();
						return old.join() !== next.join();
					}))
					return failure("CONFIG_TEMPLATE_DIGEST_MISMATCH", "installed or proposed template binding differs from the approved recovery transition");
			}
			return { schemaVersion: 1, kind: "ack-configuration-source-preflight", status: "passed", sourceSha,
				templateSource: recovery.sourceCommit, runtimeDigest, templateCount: 1, businessVerified: false };
		}
		for (const templateId of templateIds)
			assert(immutableDigest.test(expectedTemplates[templateId] ?? ""));
		for (const [templateId, digest] of Object.entries(expectedTemplates)) {
			const escapedTemplate = templateId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
			const escapedDigest = digest.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
			const binding = new RegExp(`["']?templateId["']?\\s*[:=]\\s*["']${escapedTemplate}["'][\\s\\S]{0,300}?["']?imageDigest["']?\\s*[:=]\\s*["']${escapedDigest}["']`, "u");
			if (!binding.test(worker) || !binding.test(api)) return failure("CONFIG_TEMPLATE_DIGEST_MISMATCH", `active ${templateId} binding differs from the published template digest`);
		}
		return { schemaVersion: 1, kind: "ack-configuration-source-preflight", status: "passed", sourceSha, runtimeDigest, templateCount: 4, businessVerified: false };
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		const failureCode = failureCodes.find((code) => message.startsWith(code)) ?? "CONFIG_SOURCE_INPUT_INVALID";
		return failure(failureCode, "source-bound configuration inputs are incomplete or invalid");
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [bootstrap, runtime, templates, sourceSha, output, rendered] = process.argv.slice(2);
		assert(bootstrap && runtime && templates && sourceSha && output && rendered);
		const receipt = await validateConfigurationSourceBindings(bootstrap, runtime, templates, sourceSha, await readFile(rendered, "utf8"));
		await readFile(bootstrap); // Keep the CLI's required input contract explicit for private callers.
		await writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
		process.stdout.write(`${JSON.stringify(receipt)}\n`);
		if (receipt.status !== "passed") process.exitCode = 1;
	} catch {
		process.stderr.write("ACK_CONFIGURATION_SOURCE_PREFLIGHT_FAILED\n");
		process.exitCode = 1;
	}
}

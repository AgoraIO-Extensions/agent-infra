import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import ts from "typescript";
import { codexTrialImageDigest, codexTrialRepository } from "./active-codex-trial.ts";
import { assertConfigurationBindingsReadOnly } from "./configuration-binding-guard.ts";
import { configurationMount } from "./configuration-mount.ts";
import { privateBytes, privateJson } from "./private-input.ts";

export { configurationMount } from "./configuration-mount.ts";

const failureCodes = [
	"CONFIG_SOURCE_INPUT_INVALID",
	"CONFIG_RUNTIME_DIGEST_MISMATCH",
	"CONFIG_TEMPLATE_DIGEST_MISMATCH",
] as const;
type FailureCode = (typeof failureCodes)[number];

function failure(failureCode: FailureCode, detail: string) {
	return { schemaVersion: 1, kind: "ack-configuration-source-preflight", status: "failed", failureCode, detail, businessVerified: false };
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

type WorkerTemplateBinding = {
	templateId: string; imageDigest: string; imageRepository: string; driver: string; protocol: string; transport?: string;
};
type ReleaseTemplateBinding = Omit<WorkerTemplateBinding, "imageRepository"> & {
	imageRepository?: string; configurationRevision: string;
};
type CodexBindingInspection =
	| { fields: "transport"; inspect: (imageDigest: string, transport: string | undefined) => void }
	| { fields: "release"; inspect: (binding: ReleaseTemplateBinding) => void }
	| { fields: "complete"; inspect: (binding: WorkerTemplateBinding) => void };

/** Read the actual consumer's literal bindings without executing deployment configuration. */
function templateDigests(configuration: string, component: "api" | "worker",
	codexBindingInspection?: CodexBindingInspection) {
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
	const protectedNames = new Map<string, "root" | "value">();
	const identityCalls = new Set<ts.Node>();
	const verifiedCalls = new Set<ts.Node>();
	const verifiedReturns = new Set<ts.Node>();
	const declarations: [string, ts.Expression][] = [];
	let shadowsObject = false;
	const freezeCall = (node: ts.Node): node is ts.CallExpression =>
		ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression) &&
		!node.expression.questionDotToken && ts.isIdentifier(node.expression.expression) &&
		node.expression.expression.text === "Object" && node.expression.name.text === "freeze" &&
		node.arguments.length === 1 && !ts.isSpreadElement(node.arguments[0]!);
	const objectKeysCall = (node: ts.Node) => ts.isCallExpression(node) && !node.questionDotToken &&
		ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken &&
		ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Object" &&
		node.expression.name.text === "keys" && node.arguments.length === 1 && !ts.isSpreadElement(node.arguments[0]!);
	const collect = (node: ts.Node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
			declarations.push([node.name.text, node.initializer]);
		if (ts.isBindingElement(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) ||
			ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
			ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node))
			shadowsObject ||= node.name !== undefined && ts.isIdentifier(node.name) && node.name.text === "Object";
		if (freezeCall(node)) {
			identityCalls.add(node);
			verifiedCalls.add(node);
		} else if (objectKeysCall(node)) verifiedCalls.add(node);
		ts.forEachChild(node, collect);
	};
	collect(file);
	if (verifiedCalls.size) {
		assert(!shadowsObject, invalid);
		protectedNames.set("Object", "root");
	}

	function property(expression: ts.Expression, name: string, binding: boolean): ts.ObjectLiteralElementLike;
	function property(expression: ts.Expression, name: string, binding: boolean, required: false): ts.ObjectLiteralElementLike | undefined;
	function property(expression: ts.Expression, name: string, binding: boolean, required = true) {
		assert(ts.isObjectLiteralExpression(expression), invalid);
		let match: ts.ObjectLiteralElementLike | undefined;
		for (const entry of expression.properties) {
			const key = entry.name;
			if (!key || (!ts.isIdentifier(key) && !ts.isStringLiteral(key))) {
				// A preceding root spread cannot shadow the explicit list.
				assert(!binding && !match, invalid);
			} else if (key.text === name) {
				assert(!match, invalid);
				match = entry;
			}
		}
		if (required) assert(match, invalid);
		return match;
	}
	const initializer = (entry: ts.ObjectLiteralElementLike) => {
		assert(ts.isPropertyAssignment(entry) || ts.isShorthandPropertyAssignment(entry), invalid);
		return ts.isPropertyAssignment(entry) ? entry.initializer : entry.name;
	};
	const resolve = (
		start: ts.Expression | undefined,
		locals: ReadonlyMap<string, ts.Expression> = constants,
		kind: "root" | "value" = "value",
		seen = new Set<ts.Expression>(),
	): ts.Expression => {
		let expression = start;
		while (expression) {
			assert(!seen.has(expression), invalid);
			seen.add(expression);
			if (ts.isIdentifier(expression)) {
				const name = expression.text;
				if (protectedNames.get(name) !== "value") protectedNames.set(name, kind);
				expression = locals.get(name) ?? constants.get(name);
			} else if (ts.isParenthesizedExpression(expression)) {
				expression = expression.expression;
			} else if (freezeCall(expression)) {
				expression = expression.arguments[0];
			} else if (ts.isPropertyAccessExpression(expression) && !expression.questionDotToken) {
				const object = resolve(expression.expression, locals, "value", seen);
				expression = initializer(property(object, expression.name.text, true));
			} else if (ts.isElementAccessExpression(expression) && !expression.questionDotToken) {
				const list = resolve(expression.expression, locals, "value", seen);
				const index = expression.argumentExpression;
				assert(ts.isArrayLiteralExpression(list) && ts.isNumericLiteral(index) && /^\d+$/u.test(index.text) &&
					list.elements.every(entry => !ts.isSpreadElement(entry)), invalid);
				expression = list.elements[Number(index.text)];
			} else return expression;
		}
		throw new Error(invalid);
	};

	assert(exportedRoot, invalid);
	protectedNames.set(exportedRoot, "root");
	const exported = resolve(constants.get(exportedRoot), constants, "root");
	const bindingList = property(exported, bindingsKey, false);
	let locals: ReadonlyMap<string, ts.Expression> = constants;
	let listExpression: ts.Expression;
	if (component === "worker" && ts.isGetAccessor(bindingList)) {
		const getterReturn = bindingList.body?.statements[0];
		assert(bindingList.body?.statements.length === 1 && getterReturn && ts.isReturnStatement(getterReturn) &&
			getterReturn.expression && ts.isCallExpression(getterReturn.expression), invalid);
		const call = getterReturn.expression;
		assert(!call.questionDotToken && !call.arguments.length && ts.isIdentifier(call.expression) &&
			call.expression.text === "codexBinding", invalid);
		const helpers = file.statements.filter((statement): statement is ts.FunctionDeclaration =>
			ts.isFunctionDeclaration(statement) && statement.name?.text === "codexBinding");
		const helper = helpers[0];
		assert(helpers.length === 1 && helper?.body && !helper.parameters.length && !helper.asteriskToken &&
			!helper.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword), invalid);
		const result = helper.body.statements.at(-1);
		assert(result && ts.isReturnStatement(result) && result.expression && ts.isArrayLiteralExpression(result.expression) &&
			result.expression.elements.length === 1, invalid);
		const helperLocals = new Map<string, ts.Expression>();
		for (const statement of helper.body.statements.slice(0, -1)) {
			if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
				for (const declaration of statement.declarationList.declarations) {
					assert(ts.isIdentifier(declaration.name) && declaration.initializer && !helperLocals.has(declaration.name.text), invalid);
					helperLocals.set(declaration.name.text, declaration.initializer);
				}
			} else {
				// The installed helper uses guard clauses to fail closed before returning its binding.
				assert(ts.isIfStatement(statement) && !statement.elseStatement, invalid);
				const guard = ts.isBlock(statement.thenStatement) ? statement.thenStatement.statements : [statement.thenStatement];
				const outcome = guard[0];
				assert(guard.length === 1 && outcome && (ts.isThrowStatement(outcome) ||
					(ts.isReturnStatement(outcome) && outcome.expression && ts.isArrayLiteralExpression(outcome.expression) &&
						outcome.expression.elements.length === 0)), invalid);
			}
		}
		// The original readiness guard calls the packaged model-catalog implementation.
		// Leave the statement under the mutation guard, except for that known read-only invocation.
		const named = (node: ts.Node | undefined, name: string) => node && ts.isIdentifier(node) && node.text === name;
		const text = (node: ts.Node | undefined, value: string) => node && ts.isStringLiteral(node) && node.text === value;
		const callTo = (node: ts.Node | undefined, name: string, arity: number): node is ts.CallExpression =>
			!!node && ts.isCallExpression(node) && !node.questionDotToken && !!named(node.expression, name) && node.arguments.length === arity;
		const readinessCalls: ts.CallExpression[] = [];
		const findReadiness = (node: ts.Node) => {
			if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression) &&
				!node.expression.questionDotToken && node.expression.name.text === "standardTemplateReadinessV1" &&
				callTo(node.expression.expression, "models", 0)) readinessCalls.push(node);
			ts.forEachChild(node, findReadiness);
		};
		findReadiness(helper.body);
		if (readinessCalls.length) {
			assert(!helperLocals.has("models"), invalid);
			const models = constants.get("models");
			const require = constants.get("require");
			const packageFile = constants.get("packageFile");
			const imported = (name: string, path: string) => file.statements.some(statement => {
				if (!ts.isImportDeclaration(statement) || !text(statement.moduleSpecifier, path)) return false;
				const bindings = statement.importClause?.namedBindings;
				return bindings && ts.isNamedImports(bindings) &&
					bindings.elements.some(element => element.name.text === name && !element.propertyName);
			});
			assert(models && ts.isArrowFunction(models) && !models.parameters.length && callTo(models.body, "require", 1) &&
				callTo(models.body.arguments[0], "packageFile", 1) && text(models.body.arguments[0].arguments[0], "model-catalog"), invalid);
			assert(callTo(require, "createRequire", 1) && ts.isPropertyAccessExpression(require.arguments[0]!) &&
				require.arguments[0]!.name.text === "url" && ts.isMetaProperty(require.arguments[0]!.expression) &&
				require.arguments[0]!.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
				require.arguments[0]!.expression.name.text === "meta" && imported("createRequire", "node:module"), invalid);
			assert(packageFile && ts.isArrowFunction(packageFile) && packageFile.parameters.length === 1 &&
				named(packageFile.parameters[0]!.name, "name") && !packageFile.parameters[0]!.initializer &&
				callTo(packageFile.body, "join", 3) && named(packageFile.body.arguments[1], "name") &&
				text(packageFile.body.arguments[2], "dist/index.mjs") && imported("join", "node:path"), invalid);
			const root = packageFile.body.arguments[0]!;
			assert(ts.isBinaryExpression(root) && root.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
				text(root.right, "/app/node_modules/@agent-infra") && ts.isPropertyAccessExpression(root.left) &&
				root.left.name.text === "AGENT_INFRA_WORKER_PACKAGE_ROOT" && ts.isPropertyAccessExpression(root.left.expression) &&
				root.left.expression.name.text === "env" && named(root.left.expression.expression, "process"), invalid);
			// The const loader returns the ES module namespace. Only the readiness call
			// may receive a reference to the selected binding.
			for (const readiness of readinessCalls) {
				assert(readiness.arguments.length === 1 && ts.isObjectLiteralExpression(readiness.arguments[0]!), invalid);
				verifiedCalls.add(readiness);
			}
		}
		protectedNames.set("codexBinding", "value");
		verifiedCalls.add(call);
		verifiedReturns.add(getterReturn);
		verifiedReturns.add(result);
		locals = helperLocals;
		listExpression = result.expression;
	} else listExpression = initializer(bindingList);
	const entries = resolve(listExpression, locals);
	assert(ts.isArrayLiteralExpression(entries), invalid);
	const digests = new Map<string, Set<string>>();
	for (const element of entries.elements) {
		const binding = resolve(element, locals);
		const template = resolve(initializer(property(binding, "templateId", true)), locals);
		const digest = resolve(initializer(property(binding, "imageDigest", true)), locals);
		assert(ts.isStringLiteralLike(template) && ts.isStringLiteralLike(digest) && immutableDigest.test(digest.text), invalid);
		const values = digests.get(template.text) ?? new Set<string>();
		assert(!values.has(digest.text), invalid);
		values.add(digest.text);
		digests.set(template.text, values);
		if (codexBindingInspection && template.text === "codex") {
			const readText = (entry: ts.ObjectLiteralElementLike) => {
				const value = resolve(initializer(entry), locals);
				assert(ts.isStringLiteralLike(value), invalid);
				return value.text;
			};
			if (codexBindingInspection.fields === "release") {
				const model = resolve(initializer(property(binding, "modelBinding", true)), locals);
				const repository = property(model, "imageRepository", true, false);
				assert(ts.isObjectLiteralExpression(model) && model.properties.length === (repository ? 6 : 5) &&
					readText(property(model, "templateId", true)) === template.text &&
					readText(property(model, "imageDigest", true)) === digest.text, invalid);
				codexBindingInspection.inspect({
					templateId: template.text, imageDigest: digest.text,
					configurationRevision: readText(property(binding, "configurationRevision", true)),
					driver: readText(property(model, "driver", true)),
					protocol: readText(property(model, "protocol", true)),
					transport: readText(property(model, "transport", true)),
					...(repository && { imageRepository: readText(repository) }),
				});
				continue;
			}
			const transportField = property(binding, "transport", true, false);
			const transport = transportField && readText(transportField);
			if (codexBindingInspection.fields === "transport") {
				codexBindingInspection.inspect(digest.text, transport);
				continue;
			}
			assert(ts.isObjectLiteralExpression(binding) && binding.properties.length === (transportField ? 6 : 5), invalid);
			codexBindingInspection.inspect({
				templateId: template.text, imageDigest: digest.text,
				imageRepository: readText(property(binding, "imageRepository", true)),
				driver: readText(property(binding, "driver", true)),
				protocol: readText(property(binding, "protocol", true)),
				...(transportField && { transport }),
			});
		}
	}
	assertConfigurationBindingsReadOnly({
		file, declarations, protectedNames, verifiedCalls, verifiedReturns, identityCalls, failureCode: invalid,
		rootProperties: new Set([bindingsKey, "freeze", "keys"]),
		// Decision references and profile comparisons consume fields without returning their objects.
		isPrimitiveRead: node => ts.isTemplateExpression(node) ||
			(ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) ||
			(ts.isBinaryExpression(node) && [
				ts.SyntaxKind.PlusToken,
				ts.SyntaxKind.EqualsEqualsEqualsToken,
				ts.SyntaxKind.ExclamationEqualsEqualsToken,
			].includes(node.operatorToken.kind)),
	});
	return digests;
}

/** Read the Worker template identities from the mounted module, without executing it. */
export function workerConfigurationRecoveryBindings(configuration: string) {
	const codexTransports = new Map<string, string | undefined>();
	const templateImages = templateDigests(configuration, "worker", {
		fields: "transport", inspect: (imageDigest, transport) => codexTransports.set(imageDigest, transport),
	});
	return { codexTransports, templateImages };
}

export function readCodexWorkerTemplateBindings(configuration: string) {
	const bindings: WorkerTemplateBinding[] = [];
	templateDigests(configuration, "worker", { fields: "complete", inspect: binding => bindings.push(binding) });
	return bindings;
}

/** Read the current API template, including the nested binding used for readiness. */
export function readCodexReleaseTemplateBinding(configuration: string) {
	const bindings: ReleaseTemplateBinding[] = [];
	templateDigests(configuration, "api", { fields: "release", inspect: binding => bindings.push(binding) });
	assert(bindings.length === 1, "CONFIG_TEMPLATE_DIGEST_MISMATCH");
	return bindings[0]!;
}

/** Change only the checked module's Codex digest and the two readiness bindings. */
export function rebindRecoveryConfiguration(configuration: string, component: "api" | "worker", binding: {
	previousDigest: string;
	imageDigest: string;
	sourceCommit: string;
	configurationRevision: string;
}) {
	const invalid = "CONFIG_TEMPLATE_DIGEST_MISMATCH";
	const before = templateDigests(configuration, component);
	assert(before.get("codex")?.size === 1 && before.get("codex")?.has(binding.previousDigest) &&
		immutableDigest.test(binding.imageDigest) && binding.imageDigest !== binding.previousDigest &&
		/^[a-f0-9]{40}$/u.test(binding.sourceCommit) && binding.configurationRevision.length > 0, invalid);
	const file = ts.createSourceFile("configuration.mjs", configuration, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const fills = new Map<string, { start: number; end: number; replacement: string }>();
	const walk = (node: ts.Node) => {
		if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
			const name = node.name.text;
			const value = node.initializer;
			let replacement: string | undefined;
			if (name === "imageDigest" && ts.isStringLiteral(value) && value.text === binding.previousDigest)
				replacement = binding.imageDigest;
			if (name === "sourceCommit" && (component === "api" ? ts.isIdentifier(value) && value.text === "sourceSha" :
				ts.isStringLiteral(value) && /^[a-f0-9]{40}$/u.test(value.text))) replacement = binding.sourceCommit;
			if (name === "configurationRevision" && ts.isStringLiteral(value)) replacement = binding.configurationRevision;
			if (replacement !== undefined) {
				assert(!fills.has(name), invalid);
				fills.set(name, { start: value.getStart(file), end: value.end, replacement: JSON.stringify(replacement) });
			}
		}
		ts.forEachChild(node, walk);
	};
	walk(file);
	assert(fills.size === 3, invalid);
	const proposed = [...fills.values()].sort((a, b) => b.start - a.start).reduce((source, edit) =>
		source.slice(0, edit.start) + edit.replacement + source.slice(edit.end), configuration);
	const after = templateDigests(proposed, component);
	assert(after.get("codex")?.size === 1 && after.get("codex")?.has(binding.imageDigest) &&
		templateIds.slice(1).every(id => [...(before.get(id) ?? [])].sort().join() === [...(after.get(id) ?? [])].sort().join()), invalid);
	return proposed;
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

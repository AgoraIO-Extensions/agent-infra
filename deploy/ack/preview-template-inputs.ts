import assert from "node:assert/strict";
import ts from "typescript";

const templates = ["codex", "claude", "opencode", "pi"] as const;
type Template = typeof templates[number];
type Image = { repository: string; digest: string };
const drivers: Record<Template, string> = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" };

function apiTemplates(source: string) {
	const invalid = "PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID";
	const parsed = ts.createSourceFile("configuration.mjs", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
	assert(!ts.transpileModule(source, { fileName: "configuration.mjs", reportDiagnostics: true }).diagnostics?.some(
		diagnostic => diagnostic.category === ts.DiagnosticCategory.Error), invalid);
	const variables = parsed.statements.filter(ts.isVariableStatement).filter(statement =>
		(statement.declarationList.flags & ts.NodeFlags.Const) !== 0 && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
		.flatMap(statement => [...statement.declarationList.declarations]).filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === "apiInput");
	assert(variables.length === 1, invalid);
	function property(object: ts.Expression | undefined, name: string, optional = false) {
		assert(object && ts.isObjectLiteralExpression(object), invalid);
		let value: ts.Expression | undefined;
		for (const entry of object.properties) {
			assert(entry.name && (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)), invalid);
			if (entry.name.text !== name) continue;
			assert(!value && ts.isPropertyAssignment(entry), invalid);
			value = entry.initializer;
		}
		assert(value || optional, invalid);
		return value;
	}
	function literal(object: ts.Expression | undefined, name: string, optional = false) {
		const value = property(object, name, optional);
		if (!value) return undefined;
		assert(ts.isStringLiteral(value), invalid);
		return value.text;
	}
	const list = property(variables[0]!.initializer, "templates");
	assert(list && ts.isArrayLiteralExpression(list), invalid);
	const bindings = new Map();
	for (const item of list.elements) {
		const id = literal(item, "templateId");
		const pin = literal(item, "imageDigest");
		const configuration = literal(item, "configurationRevision");
		const model = property(item, "modelBinding");
		assert(id && !bindings.has(id) && literal(model, "templateId") === id && literal(model, "imageDigest") === pin, invalid);
		bindings.set(id, { pin, configuration, transport: literal(model, "transport", true) });
	}
	return bindings;
}

export function previewTemplateBindings({
	api, worker, images, settings, compute, capacity,
}: {
	api: string;
	worker: string;
	images: Record<Template, Image>;
	settings: any;
	compute?: { agent: "eci" | "acs"; session: "eci" | "acs" };
	capacity: any;
}) {
	const invalid = "PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID";
	assert(settings?.schemaVersion === 1 && (settings.attempts === undefined ||
		Number.isSafeInteger(settings.attempts) && settings.attempts > 0 && settings.attempts <= 8), invalid);
	const runtimeBindings = JSON.parse(worker.match(/^const templateModelBindings=(\[.*\]);$/mu)?.[1] ?? "");
	assert(Array.isArray(runtimeBindings), invalid);
	const published = apiTemplates(api);
	return (compute ? ["codex"] as const : templates).map(id => {
		const image = images[id];
		const selected = runtimeBindings.filter(item => item.templateId === id && item.imageDigest === image.digest);
		const declaration = published.get(id);
		const spec = settings.templates?.[id];
		assert(selected.length === 1 && selected[0].imageRepository === image.repository && declaration && spec &&
			declaration.pin === image.digest && declaration.configuration === spec.configurationRevision &&
			selected[0].transport === declaration.transport, invalid);
		const transport = declaration.transport;
		assert(transport === undefined || transport === "paseo-sdk-pod", invalid);
		if (compute) assert(id === "codex" && transport === "paseo-sdk-pod" && capacity.codexSessionExecutor === undefined, invalid);
		return {
			id, driver: drivers[id], protocol: id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
			image, ...(transport && { transport }), settings: spec,
		};
	});
}

export function previewClaudePaseoBinding(bindings: ReturnType<typeof previewTemplateBindings>, target: {
	templateId: "claude"; transport: "paseo-sdk-pod"; imageDigest: string;
} | undefined) {
	if (!target) return;
	const native = bindings.find(row => row.id === target.templateId);
	assert(native && native.transport === undefined && native.image.digest === target.imageDigest,
		"PREVIEW_PREFLIGHT_TEMPLATE_BINDING_INVALID");
	return { ...native, transport: target.transport };
}

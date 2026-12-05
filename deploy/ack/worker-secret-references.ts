import assert from "node:assert/strict";
import ts from "typescript";
import { assertConfigurationBindingsReadOnly } from "./configuration-binding-guard.ts";

const invalid = "FILE_STORAGE_CREDENTIALS_INVALID";

// These configuration values become Secret references only after the Worker creates a Pod.
// Read the selected properties without importing the deployment's configuration code.
export function workerSecretReferences(
	entry: string,
	source: (file: string) => string,
	manualInstallation: boolean,
) {
	type Expression = { owner: Module; node: ts.Expression };
	type Module = ReturnType<typeof parse>;
	const modules = new Map<string, Module>();
	function binds(name: ts.BindingName, key: string): boolean {
		return ts.isIdentifier(name)
			? name.text === key
			: name.elements.some(
					(item) => !ts.isOmittedExpression(item) && binds(item.name, key),
				);
	}
	function parse(name: string) {
		const file = ts.createSourceFile(
			name,
			source(name),
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS,
		);
		assert(
			!(file as ts.SourceFile & { parseDiagnostics?: unknown[] })
				.parseDiagnostics?.length,
			invalid,
		);
		const declarations = new Map<string, ts.VariableDeclaration>();
		let shadowsUndefined = false;
		for (const statement of file.statements) {
			if (ts.isVariableStatement(statement)) {
				for (const declaration of statement.declarationList.declarations) {
					shadowsUndefined ||= binds(declaration.name, "undefined");
					if (ts.isIdentifier(declaration.name))
						declarations.set(declaration.name.text, declaration);
				}
			}
			if (ts.isImportDeclaration(statement)) {
				const bindings = statement.importClause?.namedBindings;
				shadowsUndefined ||=
					statement.importClause?.name?.text === "undefined" ||
					(bindings &&
						(ts.isNamespaceImport(bindings)
							? bindings.name.text === "undefined"
							: bindings.elements.some(
									(item) => item.name.text === "undefined",
								))) === true;
			}
			if (
				ts.isFunctionDeclaration(statement) ||
				ts.isClassDeclaration(statement)
			)
				shadowsUndefined ||= statement.name?.text === "undefined";
		}
		return {
			file,
			declarations,
			shadowsUndefined,
			used: new Map<string, "value">(),
		};
	}
	function load(name: string) {
		const existing = modules.get(name);
		if (existing) return existing;
		const module = parse(name);
		modules.set(name, module);
		return module;
	}
	function variable(owner: Module, name: string): Expression {
		const declaration = owner.declarations.get(name);
		assert(
			declaration?.initializer && declaration.parent.flags & ts.NodeFlags.Const,
			invalid,
		);
		owner.used.set(name, "value");
		return { owner, node: declaration.initializer };
	}
	function exported(
		owner: Module,
		name: string,
		chain: readonly Module[] = [],
	): Expression | undefined {
		assert(!chain.includes(owner), invalid);
		const stars: ts.ExportDeclaration[] = [];
		const imported = (statement: ts.ExportDeclaration, key: string) => {
			const specifier = statement.moduleSpecifier;
			assert(
				specifier &&
					ts.isStringLiteral(specifier) &&
					/^\.\/[\w-]+\.mjs$/u.test(specifier.text),
				invalid,
			);
			return exported(load(specifier.text.slice(2)), key, [...chain, owner]);
		};
		for (const statement of owner.file.statements) {
			if (ts.isExportDeclaration(statement)) {
				if (!statement.exportClause) stars.push(statement);
				else if (ts.isNamedExports(statement.exportClause)) {
					const binding = statement.exportClause.elements.find(
						(item) => item.name.text === name,
					);
					if (binding) {
						const key = (binding.propertyName ?? binding.name).text;
						const result = statement.moduleSpecifier
							? imported(statement, key)
							: variable(owner, key);
						assert(result, invalid);
						return result;
					}
				} else assert(statement.exportClause.name.text !== name, invalid);
			} else if (
				ts.canHaveModifiers(statement) &&
				ts
					.getModifiers(statement)
					?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
			) {
				if (
					ts.isVariableStatement(statement) &&
					statement.declarationList.declarations.some((item) =>
						binds(item.name, name),
					)
				)
					return variable(owner, name);
				if (
					(ts.isFunctionDeclaration(statement) ||
						ts.isClassDeclaration(statement)) &&
					statement.name?.text === name
				)
					assert.fail(invalid);
			}
		}
		const inherited = stars
			.map((statement) => imported(statement, name))
			.filter((result) => result !== undefined);
		assert(inherited.length <= 1, invalid);
		return inherited[0];
	}
	const active = new Set<ts.Node>();
	function read<T>(
		value: Expression | undefined,
		inspect: (value: Expression) => T,
	): T | undefined {
		if (!value) return undefined;
		const { owner, node } = value;
		assert(!active.has(node), invalid);
		active.add(node);
		try {
			if (ts.isParenthesizedExpression(node))
				return read({ owner, node: node.expression }, inspect);
			if (ts.isIdentifier(node)) {
				if (node.text === "undefined" && !owner.shadowsUndefined)
					return undefined;
				return read(variable(owner, node.text), inspect);
			}
			return inspect(value);
		} finally {
			active.delete(node);
		}
	}
	function property(
		value: Expression | undefined,
		key: string,
	): Expression | undefined {
		return read(value, ({ owner, node }) => {
			assert(ts.isObjectLiteralExpression(node), invalid);
			for (const item of [...node.properties].reverse()) {
				if (ts.isSpreadAssignment(item)) {
					const member = property({ owner, node: item.expression }, key);
					if (member) return member;
					continue;
				}
				const name = item.name;
				assert(
					name &&
						(ts.isIdentifier(name) ||
							ts.isStringLiteral(name) ||
							ts.isNumericLiteral(name)),
					invalid,
				);
				assert(name.text !== "__proto__", invalid);
				if (name.text !== key) continue;
				if (ts.isShorthandPropertyAssignment(item)) return variable(owner, key);
				assert(ts.isPropertyAssignment(item), invalid);
				return { owner, node: item.initializer };
			}
		});
	}
	const module = load(entry);
	const oauth = exported(module, "connectionOAuthProvisioning");
	const policy = property(exported(module, "workloadInput"), "policy");
	const approval =
		manualInstallation ||
		read(
			exported(module, "connectionConsistencyExceptionApproval"),
			({ node }) => node.kind !== ts.SyntaxKind.NullKeyword,
		);
	const install = approval
		? exported(module, "connectionInstallBootstrap")
		: undefined;
	if (approval) assert(install, invalid);
	const tlsForSandbox = read(
		property(install, "tlsSecretForSandbox"),
		({ owner, node }) => {
			assert(ts.isArrowFunction(node) && !ts.isBlock(node.body), invalid);
			return { owner, node: node.body };
		},
	);
	const nameOf = (value: Expression | undefined) =>
		read(value, ({ node }) => {
			assert(ts.isStringLiteralLike(node), invalid);
			return node.text;
		});
	const manualNames = [
		property(install, "callbackAuthSecretRef"),
		property(install, "workerCaSecretRef"),
		tlsForSandbox,
	].map((ref) => nameOf(property(ref, "name")));
	assert(!approval || manualNames.every((name) => name !== undefined), invalid);
	const references = [
		property(oauth, "tlsSecretRef"),
		property(oauth, "callbackAuthSecretRef"),
		property(property(oauth, "bindingRead"), "serviceAuthSecretRef"),
		property(property(policy, "runtimeAuth"), "serviceTokenSecret"),
	];
	const names = [
		...references.map((ref) => nameOf(property(ref, "name"))),
		...manualNames,
		nameOf(property(policy, "imagePullSecretName")),
	];
	for (const { file, declarations, used } of modules.values()) {
		if (!used.size) continue;
		assertConfigurationBindingsReadOnly({
			file,
			protectedNames: used,
			rootProperties: new Set(),
			failureCode: invalid,
			declarations: [...declarations].flatMap(([name, declaration]) =>
				declaration.initializer
					? [[name, declaration.initializer] as const]
					: [],
			),
		});
	}
	return names.filter((name) => name !== undefined);
}

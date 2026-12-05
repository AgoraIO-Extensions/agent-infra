import assert from "node:assert/strict";
import ts from "typescript";

/** Reject writes or escapes of selected configuration bindings and their aliases. */
export function assertConfigurationBindingsReadOnly({
	file, declarations, protectedNames, rootProperties, failureCode,
	verifiedAssignments = new Set(), verifiedCalls = new Set(), verifiedReturns = new Set(),
	identityCalls = new Set(), isPrimitiveRead = () => false,
	rootPathProtected = (_name, path) => path.length === 0 || path[0] === undefined || rootProperties.has(path[0]),
}: {
	file: ts.SourceFile;
	declarations: Iterable<readonly [string, ts.Expression]>;
	protectedNames: Map<string, "root" | "value">;
	rootProperties: ReadonlySet<string>;
	failureCode?: string;
	verifiedAssignments?: ReadonlySet<ts.Node>;
	verifiedCalls?: ReadonlySet<ts.Node>;
	verifiedReturns?: ReadonlySet<ts.Node>;
	identityCalls?: ReadonlySet<ts.Node>;
	isPrimitiveRead?: (node: ts.Node) => boolean;
	rootPathProtected?: (root: string, path: readonly (string | undefined)[]) => boolean;
}) {
	const pathBinding = (node: ts.Node): boolean | undefined => {
		const properties: (string | undefined)[] = [];
		while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isParenthesizedExpression(node)) {
			if (ts.isParenthesizedExpression(node)) { node = node.expression; continue; }
			properties.unshift(ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined);
			node = node.expression;
		}
		if (!ts.isIdentifier(node)) return undefined;
		const kind = protectedNames.get(node.text);
		if (!kind) return undefined;
		return kind === "value" || rootPathProtected(node.text, properties);
	};
	const touches = (node: ts.Node, readsOnly = false): boolean => {
		if (readsOnly && isPrimitiveRead(node)) return false;
		if (ts.isCallExpression(node) && identityCalls.has(node)) return node.arguments.some(argument => touches(argument, readsOnly));
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const protectedPath = pathBinding(node);
			if (protectedPath !== undefined) return protectedPath;
		}
		if (ts.isIdentifier(node) && protectedNames.has(node.text)) {
			const parent = node.parent;
			if (ts.isPropertyAccessExpression(parent) && parent.name === node ||
				ts.isPropertyAssignment(parent) && parent.name === node ||
				ts.isVariableDeclaration(parent) && parent.name === node) return false;
			return true;
		}
		return ts.forEachChild(node, (child) => touches(child, readsOnly) || undefined) === true;
	};
	// Aliases may otherwise hide a later assignment or a call that mutates the selected bindings.
	for (let previous = -1; previous !== protectedNames.size;) {
		previous = protectedNames.size;
		for (const [name, initializer] of declarations) if (!protectedNames.has(name) && touches(initializer)) protectedNames.set(name, ts.isIdentifier(initializer) && protectedNames.get(initializer.text) === "root" ? "root" : "value");
	}
	const escapes = (node: ts.Node) => touches(node, true);
	const mutates = (node: ts.Node) =>
		ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
		ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator) || ts.isDeleteExpression(node);
	const readOnlyMethods = new Set(["every", "filter", "find", "findIndex", "includes", "indexOf", "join", "lastIndexOf", "map", "slice", "some"]);
	const pure = (node: ts.Node): boolean => {
		if (mutates(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) return false;
		if (ts.isCallExpression(node)) {
			if (!ts.isPropertyAccessExpression(node.expression) || !readOnlyMethods.has(node.expression.name.text)) return false;
			return pure(node.expression.expression) && node.arguments.every(pure);
		}
		return ts.forEachChild(node, (child) => !pure(child) || undefined) !== true;
	};
	const check = (node: ts.Node) => {
		if (verifiedAssignments.has(node)) return;
		if (mutates(node)) assert(!touches(node), failureCode);
		if (ts.isVariableDeclaration(node) && !ts.isIdentifier(node.name) && node.initializer) assert(!touches(node.initializer), failureCode);
		if (ts.isPropertyDeclaration(node) && node.initializer) assert(!touches(node.initializer), failureCode);
		if (ts.isForOfStatement(node) || ts.isForInStatement(node)) assert(!touches(node.expression), failureCode);
		if (ts.isReturnStatement(node) && node.expression && !verifiedReturns.has(node)) assert(!escapes(node.expression), failureCode);
		if (ts.isTaggedTemplateExpression(node)) assert(!touches(node), failureCode);
		if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && !verifiedCalls.has(node)) {
			assert(!(ts.isIdentifier(node.expression) && ["eval", "Function"].includes(node.expression.text)), failureCode);
			assert(!(node.arguments ?? []).some(escapes), failureCode);
			if (touches(node.expression)) {
				assert(ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && readOnlyMethods.has(node.expression.name.text), failureCode);
				assert(node.arguments.every((argument) => !escapes(argument) && pure(argument)), failureCode);
			}
		}
		ts.forEachChild(node, check);
	};
	check(file);
}

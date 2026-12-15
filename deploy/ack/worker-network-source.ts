import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { posix } from "node:path";
import ts from "typescript";
import { parse } from "yaml";

type Read = (path: string) => string;

// Follow workspace links and pinned transitive packages from the actual Docker
// build filter. Tooling used only by the repository or a different app is absent.
function workerDependencies(source: string) {
	const { importers, packages, snapshots, ...settings } = parse(source);
	const closure = new Map<string, unknown>();
	function visit(name: string) {
		if (closure.has(name)) return;
		const local = Object.hasOwn(importers, name);
		const dependencies = local ? importers[name] : snapshots[name];
		assert(dependencies);
		if (!local) {
			const metadata = packages[name.split("(")[0]];
			assert(metadata);
			delete metadata.deprecated;
			closure.set(name, { metadata, dependencies });
		} else {
			// A leaf workspace importing a package already pinned by the Worker
			// does not change resolution for the compiler or its callers.
			if (name === "packages/agent-runtime") {
				const leaf = structuredClone(dependencies);
				for (const [key, entry] of Object.entries(leaf.dependencies ?? {})) {
					const direct = importers["apps/platform-worker"].dependencies?.[key];
					if (direct && !direct.version.startsWith("link:") && isDeepStrictEqual(entry, direct))
						delete leaf.dependencies[key];
				}
				closure.set(name, leaf);
			} else closure.set(name, dependencies);
		}
		for (const group of ["dependencies", "optionalDependencies", "devDependencies"]) {
			for (const [key, entry] of Object.entries(dependencies[group] ?? {})) {
				const version = local ? (entry as { version: string }).version : entry;
				assert(typeof version === "string");
				if (version.startsWith("link:")) visit(posix.join(name, version.slice(5)));
				else visit(key + "@" + version);
			}
		}
	}
	visit("apps/platform-worker");
	return { settings, closure };
}

function dockerBuild(source: string, file: Read) {
	// The two COPYs recombine exactly the directories moved by the executor's
	// own split helper. Never accept an arbitrary build step in its place.
	const split = " && node scripts/split-pnpm-deployment.mjs /prod/platform-worker /prod/platform-worker-dependencies";
	const copy = "COPY --from=builder --chown=node:node /prod/platform-worker-dependencies/ ./\n";
	if (!source.includes(split) || !source.includes(copy)) return source;
	const helper = "scripts/split-pnpm-deployment.mjs";
	assert.equal(file(helper), readFileSync(new URL("../../" + helper, import.meta.url), "utf8").trim());
	return source.replace("# Split the copied directories while they are still in the writable overlay layer.\n", "")
		.replace(" \\\n   " + split, "").replace(copy, "");
}

// Compare AST nodes, never lines selected by a name regexp or evaluated code.
// Keep complete expressions (including spread order, arguments and predicates).
const printer = ts.createPrinter({ removeComments: true });
function checkedSource(path: string, source: string) {
	const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
	assert.equal((tree as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length, 0);
	return tree;
}

// Inspect real value bindings. Comments, aliases and type-only imports cannot
// witness a runtime call, even if they contain the expected source text.
export function directWorkerBindings(source: string, statement: "import" | "export", module: string, names: string[]) {
	const tree = checkedSource("bindings.ts", source);
	const exposed: string[] = [];
	for (const node of tree.statements) {
		const bindings = statement === "import" && ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly
			? node.importClause?.namedBindings
			: statement === "export" && ts.isExportDeclaration(node) && !node.isTypeOnly ? node.exportClause : undefined;
		if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) continue;
		const from = (node as ts.ImportDeclaration | ts.ExportDeclaration).moduleSpecifier;
		for (const binding of bindings.elements) {
			if (binding.isTypeOnly || !names.includes(binding.name.text)) continue;
			if (!from || !ts.isStringLiteral(from) || from.text !== module || binding.propertyName) return false;
			exposed.push(binding.name.text);
		}
	}
	return names.every(name => exposed.filter(value => value === name).length === 1);
}

// Compare the entire apply method. The optional last argument carries the
// catalog revision; all parameters affecting policy selection stay explicit.
function application(method: ts.MethodDeclaration, tree: ts.SourceFile) {
	assert(method.body);
	const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, tree);
	const statements = method.body.statements.map(print);
	const index = statements.indexOf("const currentConfigurationRevision = await currentClaudeRevision(state.agentId);");
	if (index >= 0 && statements[index + 1] ===
		'const adapter = createAdapter(undefined, state, "authorize", false, undefined, undefined, currentConfigurationRevision);' &&
		statements[index + 2] === "await revalidateCandidateCatalog(state, currentConfigurationRevision);") {
		statements.splice(index, 3, "const adapter = createAdapter(undefined, state);", "await revalidateCandidateCatalog(state);");
	}
	return [...method.parameters.map(print), ...statements];
}

// A verified archive only reads a copy of the state. Its optional snapshot
// suppression is unreachable from apply (whose complete arguments are checked).
// Normalize just that ternary, retaining both the ordinary fallback and the
// lookup order. Do not remove any arbitrary conditional based on readiness.
function writePath(tree: ts.SourceFile) {
	const edits: [number, number, string][] = [];
	function visit(node: ts.Node) {
		if (ts.isPropertyAssignment(node) && node.name.getText(tree) === "archiveReadOnly" &&
			node.initializer.getText(tree) === "readiness?.archiveReadOnly" &&
			ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "createAdapter") {
			assert(tree.text[node.end] === ",");
			edits.push([node.getStart(tree), node.end + 1, ""]);
		}
		if (ts.isConditionalExpression(node) && node.condition.getText(tree) === "readiness?.archiveReadOnly" &&
			node.whenTrue.getText(tree) === "undefined" &&
			["options.workspaceSnapshotProjection", "options.onWorkspaceSnapshot"].includes(node.whenFalse.getText(tree)) &&
			ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "createAdapter") {
			const outer = ts.isParenthesizedExpression(node.parent) ? node.parent : node;
			edits.push([outer.getStart(tree), outer.end, node.whenFalse.getText(tree)]);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	let source = tree.text;
	for (const [start, end, replacement] of edits.reverse()) source = source.slice(0, start) + replacement + source.slice(end);
	return checkedSource(tree.fileName, source);
}

// Tokenize printed nodes instead of removing whitespace in string literals.
// Exact substitutions below describe the optional preview-only binding checks.
// Nothing in an unknown predicate or argument is discarded.
function tokens(node: ts.Node, tree: ts.SourceFile) {
	const parts: string[] = [];
	function collect(current: ts.Node) {
		const children = current.getChildren(tree);
		if (children.length) for (const child of children) collect(child);
		else if (current.kind !== ts.SyntaxKind.SyntaxList && current.kind !== ts.SyntaxKind.EndOfFileToken)
			parts.push(current.getText(tree));
	}
	collect(node);
	return parts.join(" ");
}
function exact(text: string) {
	const tree = checkedSource("statement.ts", text);
	return tokens(tree, tree);
}

// Inspect the entire tick. Deployment binding invalidation only advances an
// already failed, rejected or ready state, never one that is applying.
function reconciliation(tree: ts.SourceFile) {
	const method = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "createWorkloadReconciliationV1");
	assert(method);
	const binding = exact(`
		const attemptedBinding = state.attemptedDeploymentBinding;
		const fingerprint = runtime.deploymentBindingFingerprint?.(state);
		const deploymentBinding = typeof fingerprint === "object" ? await fingerprint : fingerprint;
		const needsBindingPreflight =
			state.phase === "failed" || state.phase === "rejected"
				? deploymentBinding !== undefined && deploymentBinding !== attemptedBinding
				: state.phase === "ready" && (deploymentBinding === undefined || deploymentBinding !== attemptedBinding) &&
					(await runtime.deploymentBindingChanged?.(state));
		if (!stopped && !state.retainedFailure && needsBindingPreflight)
			return advance("preflight", {
				candidate: { configuration: state.candidate.configuration, deployment: null, },
				revision: nextRevision(state.revision), failureCode: null, rollback: false,
				...(deploymentBinding === undefined ? {} : { attemptedDeploymentBinding: deploymentBinding }),
			});`);
	const update = exact(`if (deploymentBinding !== undefined && deploymentBinding !== attemptedBinding)
		state = { ...state, attemptedDeploymentBinding: deploymentBinding, };`);
	const code = tokens(method, tree);
	const split = exact("let state: WorkloadReconciliationStateV1 = startingState;");
	if (!code.includes(split)) return code;
	const [start, rest, ...duplicates] = code.split(split);
	assert(!duplicates.length && rest.includes(binding) && rest.includes(update));
	return (start.replace(/\bstartingState\b/gu, "state").replace("attemptedDeploymentBinding : ___ , ", "") +
		rest.replace(binding, "").replace(update, "")).replace(/ {2,}/gu, " ");
}

function adapterBindings(node: ts.FunctionDeclaration, tree: ts.SourceFile) {
	assert(node.body);
	const statements = node.body.statements.map(stmt => printer.printNode(ts.EmitHint.Unspecified, stmt, tree));
	const lines = statements.slice(0, -1).map(value => value.replace(/\s+/gu, " "));
	const oldBinding = 'const agentBindings = state ? bindingsForAgent(state.candidate.configuration.agentId) : templateModelBindings;';
	const verified = 'if (modelProjection && state && purpose === "authorize") { const binding = standardTemplateModelBindingV1(state.candidate.configuration.source, agentBindings); if (!isDeepStrictEqual(modelProjection.standardTemplateBinding, binding)) throw new ModelConfigurationErrorV1(); }';
	const ordinary = 'const standardTemplateBinding = state?.candidate.configuration.source.kind === "standard" && purpose === "authorize" ? standardTemplateModelBindingV1(state.candidate.configuration.source, agentBindings) : undefined;';
	// apply always supplies "authorize" and no readiness override. Validate the
	// preview predicate as written before taking the ordinary binding branch.
	if (lines.length === 6 &&
		lines[0] === 'const agentBindings = state && purpose === "authorize" ? bindingsForAgent(state.candidate.configuration.agentId, currentConfigurationRevision) : templateModelBindings;' &&
		lines[2] === 'const frozenBinding = modelProjection?.standardTemplateBinding;' &&
		lines[3] === 'const scopedClaudeReadback = readiness?.retainScopedClaude && state && frozenBinding?.driver === "claude" && /^agent-infra-preview-p[2-5]$/u.test(options.policy.namespace) && (frozenBinding.transport === "paseo-sdk-pod" || options.claudePaseoCandidate?.target.agentId === state.candidate.configuration.agentId);' &&
		lines[4] === ordinary.replace("? standardTemplateModelBindingV1", "? scopedClaudeReadback ? frozenBinding : standardTemplateModelBindingV1") &&
		lines[5] === 'if (modelProjection && purpose === "authorize" && !isDeepStrictEqual(frozenBinding, standardTemplateBinding)) throw new ModelConfigurationErrorV1();')
		return [oldBinding, lines[1], verified, ordinary, statements.at(-1)];
	return [...lines, statements.at(-1)];
}

// Compare executable statements in order at module initialization and while
// constructing the two objects handed to the Worker. A new alias need not
// contain "policy" in its name. Even an entirely unfamiliar call must be seen.
function initialization(tree: ts.SourceFile) {
	const sequence: string[] = [];
	const emit = (statement: ts.Statement) => tokens(statement, tree);
	for (const statement of tree.statements) {
		if (ts.isImportDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
			ts.isTypeAliasDeclaration(statement)) continue;
		if (!ts.isFunctionDeclaration(statement)) {
			if (ts.isVariableStatement(statement) && statement.declarationList.declarations.every(decl => !decl.initializer))
				continue;
			sequence.push(emit(statement).replace("archiveUserDirectory : configuredArchiveUserDirectory , ", ""));
			continue;
		}
		const name = statement.name?.text;
		if (!statement.body || (name !== "createPreparedOwning" && name !== "createWorkloadRuntimeV1")) continue;
		for (const step of statement.body.statements) {
			if (ts.isFunctionDeclaration(step)) continue;
			if (ts.isReturnStatement(step)) {
				// The prepared workload property and runtime.apply implementation
				// are checked separately. Reject early returns or wrapper calls.
				assert(step.expression && ts.isObjectLiteralExpression(step.expression));
				sequence.push("return");
				continue;
			}
			if (ts.isVariableStatement(step) && step.declarationList.declarations.length === 1) {
				const declaration = step.declarationList.declarations[0];
				const binding = declaration.name.getText(tree);
				if (name === "createWorkloadRuntimeV1" &&
					["catalog", "currentClaudeRevision", "bindingsForAgent"].includes(binding)) continue;
				if (name === "createPreparedOwning" && [
					"candidate", "candidateInstance", "candidateDirectory", "expectedCandidateTarget",
					"[candidateBytes, candidateCredential]", "candidateAdoption", "candidateDecisionApp",
					"holdCandidateDecision", "retention",
				].includes(binding)) {
					// Preview adoption and archive retention are outside the writer.
					// They may read the namespace, never change it or the environment.
					const body = emit(step).replace("workload . policy . namespace", "");
					if (!/\b(policy|egress|workerSelector|configuredWorkloadInput|configuredNativeMetadataGateway)\b/iu.test(body) &&
						!/(?:Object \. (assign|defineProperty)|Reflect \. set) \( (?:workload|productionWorkload|process|options)|process \. env [^;]*? = /u.test(body)) continue;
				}
			}
			if (name === "createPreparedOwning" && ts.isVariableStatement(step) &&
				emit(step) === exact(`const workspaceRetention = retention && ((signal: AbortSignal) =>
					startSessionWorkspaceRetention({
						databaseUrl: workload.databaseUrl,
						client: workload.client,
						policy: {
							namespace: workload.policy.namespace,
							minimumStoppedMs: retention.finalDeleteAfterDays * 86_400_000,
							retainedAgentIds: retention.retainedAgentIds,
							retainedSessionIds: retention.retainedSessionIds,
							retainedSandboxIds: retention.retainedSandboxIds,
						},
						...(workspaceCheckpointProfile && {
							archive: { profile: workspaceCheckpointProfile, policy: workload.policy,
								serviceToken, minimumStoppedMs: retention.archiveAfterDays * 86_400_000, },
						}),
						signal,
					}));`)) continue;
			if (name === "createPreparedOwning" && ts.isIfStatement(step) &&
				emit(step) === exact(`if (retention && (!Number.isSafeInteger(retention.archiveAfterDays) ||
					!Number.isSafeInteger(retention.finalDeleteAfterDays) || retention.archiveAfterDays < 1 ||
					retention.archiveAfterDays >= retention.finalDeleteAfterDays))
					throw new Error("WORKSPACE_RETENTION_POLICY_INVALID");`)) continue;
			sequence.push(emit(step)
				.replace("candidateAdoption , candidateDecisionApp , holdCandidateDecision , ", "")
				.replace("readStandardTemplateReleaseAuthority : maintenanceReader . readStandardTemplateReleaseAuthority . bind ( maintenanceReader , ) , ", "")
				.replace("candidateAgentId : expectedCandidateTarget ?? candidate ?. target . agentId , ", ""));
		}
	}
	return sequence;
}

// A helper invoked during initialization executes before the egress inputs are
// captured. Keep its entire implementation, including reads through aliases.
// Only declarations on independently observed capacity, archive, conversation
// and readiness paths have a narrower comparison. Those paths must still not
// write to policy or process state.
function localWiring(tree: ts.SourceFile) {
	const imports = new Map<string, string>();
	const functions = new Map<string, string>();
	const references = new Map<string, number>();
	const separate = new Set([
		"createPreparedOwning", "createProductionWorkloadWorkerOptionsV1", "createWorkloadRuntimeV1", "createAdapter",
		"createConversationPrepared", "closePlatformWorkerSharedDeploymentV1", "createPlatformSessionReserveWorkerOptionsV1",
		"createPlatformNativeMetadataGatewayOptionsV1", "verifyClaudePaseoWithdrawalV1",
		"resolveWorkloadExecutionCapacityV1", "matchingCapacity", "isRetainedSessionCapacityCurrentV1",
		"supportsAcsSession", "resolveNewSessionCapacity", "createSessionSandboxWorkerPolicyV1",
		"isWorkloadExecutionCapacityCurrentV1", "observeRecoveryBindings",
		"observe", "observeForDrain", "observeVerifiedControl", "sessionRecoveryConversationAdmissionsV1",
		"capacityForBinding", "alternateCodexSessionCapacity", "verifiedClaudeBindingCurrent",
		"createWorkloadRuntimeProbeV1", "createWorkloadReadinessAuthorizationV1", "signReadiness",
	]);
	function visit(node: ts.Node) {
		if (ts.isIdentifier(node)) references.set(node.text, (references.get(node.text) ?? 0) + 1);
		if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
			const bindings = node.importClause?.namedBindings;
			if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
				if (binding.isTypeOnly) continue;
				const name = binding.name.text;
				assert(!imports.has(name));
				if (name === "isOpenCodePaseoPodBinding" && node.moduleSpecifier.getText(tree) === '"./pi-pod.js"') continue;
				imports.set(name, JSON.stringify([binding.getText(tree), node.moduleSpecifier.getText(tree)]));
			}
		}
		if (ts.isFunctionDeclaration(node) && node.name && node.body && !separate.has(node.name.text)) {
			const key = node.name.text;
			let body = tokens(node, tree);
			if (key === "revalidateCandidateCatalog") {
				// The revision argument is supplied by the verified apply method.
				// Keep the entire helper, including all statements before validation.
				const signature = "state : WorkloadReconciliationStateV1 , currentConfigurationRevision : number | undefined , force = false ,";
				const lookup = "bindingsForAgent ( state . agentId , currentConfigurationRevision )";
				if (body.includes(signature) && body.includes(lookup)) body = body
					.replace(signature, "state : WorkloadReconciliationStateV1 , force = false ,")
					.replace(lookup, "bindingsForAgent ( state . agentId )");
			}
			functions.set(key, (functions.get(key) ?? "") + body);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	return { imports, functions, references };
}

function matchingWiring(before: ts.SourceFile, after: ts.SourceFile) {
	const a = localWiring(before);
	const b = localWiring(after);
	// Unreferenced declarations cannot run during initialization. Direct
	// exports that are Worker entry points are checked separately below.
	for (const name of new Set([...a.functions.keys(), ...b.functions.keys()])) {
		if (a.functions.get(name) === b.functions.get(name)) continue;
		if (a.functions.has(name) && b.functions.has(name)) return false;
		if ((a.references.get(name) ?? 0) + (b.references.get(name) ?? 0) !== 1) return false;
	}
	return [...a.imports].every(([name, binding]) => b.imports.get(name) === binding);
}

function projection(path: string, source: string) {
	const parsed = checkedSource(path, source);
	const tree = path.endsWith("/workload-runtime.ts") ? writePath(parsed) : parsed;
	if (path.endsWith("/workload-reconciliation.ts")) return [reconciliation(tree)];
	const result = new Map<ts.Node, string>();
	const emit = (node: ts.Node) => result.set(node, printer.printNode(ts.EmitHint.Unspecified, node, tree));
	function visit(node: ts.Node) {
		if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
		if (ts.isExpressionStatement(node) &&
			node.expression.getText(tree) === "snapshotProjections.set(verifiedState, shape)" &&
			ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "observeVerifiedControl") {
			const owner = ts.findAncestor(node, ts.isFunctionDeclaration);
			assert(owner?.body?.statements.some(stmt => printer.printNode(ts.EmitHint.Unspecified, stmt, tree) ===
				"const verifiedState = { ...state, candidate: state.verified };"));
			return;
		}
		if (ts.isFunctionDeclaration(node) && node.name?.text === "createAdapter") {
			// Defaults can alter policy even when the invocation is unchanged.
			for (const parameter of node.parameters) {
				if (parameter.name.getText(tree) !== "currentConfigurationRevision" || parameter.initializer)
					emit(parameter.name);
				if (parameter.initializer) emit(parameter.initializer);
			}
			result.set(node, JSON.stringify(adapterBindings(node, tree)));
		}
		if (ts.isFunctionDeclaration(node) && node.name && ["createWorkloadRuntimeV1", "createProductionWorkloadWorkerOptionsV1", "createPreparedOwning", "createWorkloadReconciliationV1"].includes(node.name.text)) {
			for (const parameter of node.parameters) {
				emit(parameter.name);
				if (parameter.initializer) emit(parameter.initializer);
			}
		}
		if (ts.isMethodDeclaration(node) && node.name.getText(tree) === "apply" && node.body) {
			result.set(node, JSON.stringify(application(node, tree)));
			return;
		}
		if (ts.isImportDeclaration(node)) {
			if (node.importClause?.isTypeOnly) return;
			const bindings = node.importClause?.namedBindings;
			if (!bindings || !ts.isNamedImports(bindings) || node.importClause?.name) emit(node);
			else for (const binding of bindings.elements) {
				if (/egress|network|snapshot|createKubernetesRuntimeAdapter|createWorkerKubernetesClient|standardTemplateModelBinding|workerTemplateBindingsForAgent|createMultiServiceRuntimeOperations|createProductionWorkloadWorkerOptions|bindHostnameRouteConfiguration|^WorkloadKubernetesError/i.test(binding.getText(tree)) && !binding.isTypeOnly)
					result.set(binding, JSON.stringify([node.moduleSpecifier.getText(tree), binding.getText(tree)]));
			}
			return;
		}
		if (ts.isFunctionDeclaration(node) && node.name && [
			"createKubernetesRuntimeAdapterV1", "createMultiServiceRuntimeOperations", "resolveWorkerEffectiveEgressV1",
			"captureWorkloadInput", "createPrepared", "prepare", "createPlatformWorkloadWorkerOptionsV1",
			"restoreSnapshotProjection", "assertSnapshotDeploymentPolicy", "desired",
		].includes(node.name.text)) emit(node);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "createProductionWorkloadWorkerOptionsV1") {
			// Retain the entire startup path, including client construction,
			// namespace checks, configuration loading, aliases and early exits.
			const code = tokens(node, tree);
			const preview = exact(`
				const roleDirectory = "file:///var/run/agent-infra/deployment/";
				const claudePaseoCandidate = await readClaudePaseoCandidateBindingV1(roleDirectory);
				if (claudePaseoCandidate) {
					const { target, scope, capacity } = claudePaseoCandidate;
					const raw = BrowserReleaseCandidateV1Schema.parse(
						JSON.parse(await readFile(new URL("browser-conformance-candidate.json", roleDirectory), "utf8",),),
					);
					const approved = parseWorkloadExecutionCapacityV1(capacity);
					if (scope.namespace !== input.policy.namespace ||
						!isDeepStrictEqual(raw, { ...scope, claudePaseo: target }) ||
						approved.imageDigest !== target.imageDigest ||
						approved.resourceProfileRef !== input.policy.resourceProfileRef ||
						approved.maximumConcurrentExecutions !== 1 ||
						approved.resourceConfigurationHash !== workloadResourceConfigurationHashV1(input.policy))
						throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
				}`);
			result.set(node, code.replace(preview + " ", "")
				.replace("input . policy . namespace , Date . now , claudePaseoCandidate , )", "input . policy . namespace , )")
				.replace("templateModelBindings , claudePaseoCandidate , singleAgentReadiness", "templateModelBindings , singleAgentReadiness"));
			return;
		}
		if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer?.getText(tree) === "configuration") {
			for (const element of node.name.elements)
				if (element.getText(tree) !== "archiveUserDirectory: configuredArchiveUserDirectory") emit(element);
		}
		if (ts.isVariableDeclaration(node) && node.initializer &&
			/^(input|options|configuredWorkloadInput|productionWorkload|workloadInput|readiness)(\.policy)?$/u.test(node.initializer.getText(tree))) {
			const owner = ts.findAncestor(node, ts.isFunctionDeclaration);
			if (ts.isIdentifier(node.name) || !owner || ["createAdapter", "createPreparedOwning", "createProductionWorkloadWorkerOptionsV1", "createWorkloadRuntimeV1"].includes(owner.name?.text ?? "")) emit(node);
		}
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
			const name = node.name.text;
			if (name === "catalog" || name === "bindingsForAgent" || name === "currentClaudeRevision") {
				const text = printer.printNode(ts.EmitHint.Unspecified, node, tree).replace(/\s+/gu, " ");
				if (text !== "currentClaudeRevision = (agentId: string) => readClaudePaseoConfigurationRevisionV1(catalog, agentId)") {
					result.set(node, text
						.replace("claudePaseoCandidate: options.claudePaseoCandidate, readStandardTemplateReleaseAuthority: options.readStandardTemplateReleaseAuthority, ", "")
						.replace("bindingsForAgent = (agentId: string, currentConfigurationRevision?: number) => workerTemplateBindingsForAgentV1(catalog, agentId, currentConfigurationRevision)", "bindingsForAgent = (agentId: string) => workerTemplateBindingsForAgentV1(catalog, agentId)"));
				}
			}
			if (["client", "configuredWorkloadInput", "hostnameRouteConfigurationSource", "templateModelBindings",
				"fileExchangeOrigin", "nativeMetadataGatewayPort", "configuredNativeMetadataWorkerOrigin", "nativeMetadataWorkerOrigin", "nativeMetadataGateway", "workloadInput", "effectiveWorkerEgress", "fileExchangeEgress",
				"createKubernetesRuntimeAdapterV1", "createMultiServiceRuntimeOperations", "resolveWorkerEffectiveEgressV1",
				"runtime", "runtimeAuth", "productionWorkload", "multiServiceFor", "snapshotProjections", "modelProjection"].includes(name) ||
				(name === "configuration" && ts.isSourceFile(node.parent.parent.parent))) emit(node);
			if (name === "workload" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
				for (const prop of node.initializer.properties)
					if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name) ||
						["policy", "client", "workspaceSnapshotProjection", "workspaceSnapshotResolver"].includes(
							ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(tree))) emit(prop);
			}
		}
		if (ts.isBindingElement(node) && node.name.getText(tree) === "configuredWorkloadInputFromModule") {
			emit(node);
			const declaration = node.parent.parent;
			assert(ts.isVariableDeclaration(declaration) && declaration.initializer);
			emit(declaration.initializer);
		}
		if (ts.isReturnStatement(node)) {
			const owner = ts.findAncestor(node, ts.isFunctionLike);
			if (owner && ts.isFunctionDeclaration(owner) && owner.name) {
				const name = owner.name.text;
				if (name === "createWorkloadRuntimeV1") {
					assert(node.expression && ts.isObjectLiteralExpression(node.expression));
					// An extra spread or computed member could replace the audited writer.
					for (const prop of node.expression.properties) {
						if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) emit(prop);
						else if (prop.name.getText(tree).replace(/["']/gu, "") === "apply") assert(ts.isMethodDeclaration(prop));
					}
				}
				if (["createPreparedOwning", "createProductionWorkloadWorkerOptionsV1"].includes(name)) {
					assert(node.expression && ts.isObjectLiteralExpression(node.expression));
					for (const prop of node.expression.properties)
						if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name) ||
							["workload", "policy", "client", "workspaceSnapshotProjection", "workspaceSnapshotResolver"].includes(
								ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(tree))) emit(prop);
				}
				if (name === "createAdapter") emit(node);
			}
		}
		if (ts.isCallExpression(node)) {
			const callee = node.expression.getText(tree);

			if (["resolveWorkerEffectiveEgressV1", "createProductionWorkloadWorkerOptionsV1", "createMultiServiceRuntimeOperations",
				"createKubernetesRuntimeAdapterV1", "createWorkerKubernetesClientV1", "requireWorkspaceSnapshotEgressV1", "adapter.reconcile",
				"multiServiceFor(state).apply", "runtime.apply"].includes(callee) || callee.startsWith("snapshotProjections.")) emit(node);
		}
		if (ts.isCallExpression(node) && node.expression.getText(tree) !== "workloadResourceConfigurationHashV1" && node.arguments.some(arg =>
			/^(options|input|productionWorkload|workloadInput|configuredWorkloadInput)(\.policy)?$/u.test(arg.getText(tree)))) {
			const owner = ts.findAncestor(node, ts.isFunctionDeclaration);
			if (owner && ["createPreparedOwning", "createProductionWorkloadWorkerOptionsV1", "createAdapter"].includes(owner.name?.text ?? "")) emit(node);
		}
		if (ts.isPropertyAssignment(node) && node.name.getText(tree) === "policy" && node.initializer.getText(tree).includes("options.policy")) emit(node);
		if (ts.isIdentifier(node) && /egress|networkpolicy|snapshotprojection|^workerSelector$|^routeSelector$|^platformApiSelector$|^dnsSelector$|PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT|resolveWorkerEffective|^createKubernetesRuntimeAdapter|^createMultiServiceRuntimeOperations/i.test(node.text)) {
			const expression = ts.findAncestor(node, parent => ts.isStatement(parent) || ts.isPropertyAssignment(parent));
			if (expression && !ts.isFunctionDeclaration(expression)) emit(expression);
		}
		if (ts.isIfStatement(node) && /egress|networkPolicy|workspaceSnapshotProjection/i.test(node.expression.getText(tree))) emit(node);
		if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
			ts.isDeleteExpression(node) || ts.isElementAccessExpression(node) ||
			ts.isCallExpression(node) && ["Object.assign", "Object.defineProperty", "Reflect.set"].includes(node.expression.getText(tree))) {
			const target = ts.isBinaryExpression(node) ? node.left : node;
			assert(target);
			if (/policy|workload|options|input|snapshot|egress|network|adapter|prepared|readiness|\bruntime\b|purpose|process|metadataGateway/i.test(target.getText(tree))) emit(node);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	assert(result.size);
	return [...initialization(tree), ...result.values()];
}

// Keep every existing export and implementation in these shared modules.
// New capacity helpers must be declarations, never top-level execution.
function additiveSource(path: string, previous: string, executor: string) {
	const declarations = (text: string) => {
		const tree = checkedSource(path, text);
		const keys: string[] = [];
		for (const node of tree.statements) {
			if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) continue;
			if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
				assert(node.moduleSpecifier);
				for (const binding of node.exportClause.elements)
					keys.push(JSON.stringify([node.moduleSpecifier.getText(tree), binding.getText(tree), node.isTypeOnly]));
			} else keys.push(printer.printNode(ts.EmitHint.Unspecified, node, tree));
		}
		return keys;
	};
	const before = declarations(previous), after = declarations(executor);
	let cursor = 0;
	for (const key of after) {
		if (key === before[cursor]) cursor++;
		else if (path.endsWith("workload-resource-configuration.ts")) {
			if (!key.startsWith("export function ") || /egress|networkPolicy|snapshotProjection/i.test(key.split("(")[0])) return false;
		} else if ((!key.startsWith('export * from "./') && !key.startsWith("[")) ||
			/egress|network|snapshot|kubernetes/i.test(key)) return false;
	}
	return cursor === before.length;
}

// Observation of archive Secrets, additional policies and container environment
// have no write authority. Preserve all of the surrounding renderer and client,
// including every call site. Reject effects added inside those read-only blocks.
function rendererSource(path: string, source: string) {
	const tree = checkedSource(path, source);
	const edits: [number, number, string][] = [];
	function visit(node: ts.Node) {
		if (path.endsWith("/kubernetes-client.ts") && ts.isArrayLiteralExpression(node) &&
			ts.findAncestor(node, ts.isMethodDeclaration)?.name.getText(tree) === "readMetadata" &&
			node.elements.every(ts.isStringLiteral) && node.elements.length > 0 &&
			ts.findAncestor(node, ts.isCallExpression)?.expression.getText(tree).endsWith(".map")) {
			edits.push([node.getStart(tree), node.end, "[]"]);
			return;
		}
		if (path.endsWith("/kubernetes-runtime-adapter.ts")) {
			if (ts.isPropertySignature(node) && node.getText(tree) === "readonly archiveReadOnly?: true;")
				edits.push([node.getStart(tree), node.end, ""]);
			if (ts.isConditionalExpression(node) && node.condition.getText(tree) === "options.archiveReadOnly" &&
				ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "observe" &&
				ts.findAncestor(node, ts.isForOfStatement)?.expression.getText(tree) === "value.secretRefs") {
				const fallback = node.whenFalse.getText(tree);
				const archive = printer.printNode(ts.EmitHint.Unspecified, node.whenTrue, tree);
				assert(archive === '((await client.readMetadata?.("Secret", ref.name)) ?? null)' ||
					archive.replace(/\s+/gu, " ") === "!secret.metadata?.resourceVersion || secret.metadata.namespace !== client.namespace || secret.metadata.deletionTimestamp || !isOwnedSecret(secret, value, ref)");
				assert(['await client.read<V1Secret>("Secret", ref.name)', '!isLiveOwnedImmutableSecret(secret, value, ref)'].includes(fallback));
				const outer = ts.isParenthesizedExpression(node.parent) ? node.parent : node;
				edits.push([outer.getStart(tree), outer.end, fallback]);
			}
		}
		if (path.endsWith("/kubernetes-runtime-policy.ts") &&
			(ts.isVariableStatement(node) || ts.isIfStatement(node) || ts.isPropertyAssignment(node)) &&
			ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "workloadEnvironment") {
			const text = printer.printNode(ts.EmitHint.Unspecified, node, tree).replace(/\s+/gu, " ");
			if (text === 'const nativeCodex = standardTemplateBinding !== undefined && injection !== undefined && !policy.sigCoreSdkTrialImage && runtimeDriver === "codex" && templateBinding?.transport === undefined;' ||
				text === 'if ((nativeCodex && policy.codexContainerBoundaryEnabled !== true) || templateBinding?.transport === "paseo-sdk") throw new WorkloadKubernetesError("policy");')
				edits.push([node.getStart(tree), node.end, ""]);
			if (text === 'enabled: standardTemplateBinding !== undefined && injection !== undefined && !policy.sigCoreSdkTrialImage && runtimeDriver === "codex" && !templateBinding?.transport && policy.codexContainerBoundaryEnabled === true')
				edits.push([node.getStart(tree), node.end, "enabled: nativeCodex"]);
		}
		if (path.endsWith("/workload-network.ts") && (ts.isIfStatement(node) || ts.isParameter(node)) &&
			ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text === "hasAdditionalEgressPolicyV1") {
			const text = printer.printNode(ts.EmitHint.Unspecified, node, tree).replace(/\s+/gu, " ");
			if (text === "podLabels?: Readonly<Record<string, string>>") {
				assert(tree.text[node.end] === ",");
				edits.push([node.getStart(tree), node.end + 1, ""]);
			}
			if (text === "if (podLabels) return (labelsSatisfySelectorV1(podLabels, policy.spec.podSelector) && policy.spec.egress.some((rule) => !expected.spec?.egress?.some((allowed) => matchesNetworkPolicySpec({ podSelector: {}, egress: [rule] }, { podSelector: {}, egress: [allowed] }))));")
				edits.push([node.getStart(tree), node.end, ""]);
		}
		ts.forEachChild(node, visit);
	}
	visit(tree);
	for (const [start, end, replacement] of edits.reverse()) source = source.slice(0, start) + replacement + source.slice(end);
	if (path.endsWith("/workload-network.ts")) source = source
		.replace(/^\tlabelsSatisfySelectorV1,\n/mu, "")
		.replace(/^import \{ matchesNetworkPolicySpec \} from "\.\/kubernetes-runtime-comparison\.js";\n/mu, "");
	if (path.endsWith("/kubernetes-runtime-adapter.ts")) source = source
		.replace(/!secret \|\|\s+!isLiveOwnedImmutableSecret\(secret, value, ref\)/gu, "!secret || !isLiveOwnedImmutableSecret(secret, value, ref)")
		.replace('const secret: V1Secret | null = await client.read<V1Secret>("Secret", ref.name);',
			'const secret = await client.read<V1Secret>("Secret", ref.name);');
	return printer.printFile(checkedSource(path, source));
}

// The mount observation is added to the deferred conversation readback only.
// Its imported modules must have inert initialization and their executable
// bodies must only render, read and hash. Check the full closure against the
// supported operations, including aliases, callback defaults and call order.
// These AST comparisons are independent of the release and file digests.
export const workerNetworkObservationSources = [
	"apps/platform-worker/src/network-mount-observation.ts",
	"packages/platform-core/src/worker-network-mount.ts",
] as const;

// Retain the parse tree boundaries. Leaf tokens alone cannot distinguish a
// return expression from a bare return followed by an expression statement.
function mountSyntax(node: ts.Node, tree: ts.SourceFile) {
	const shape: (string | number)[] = [];
	function visit(child: ts.Node) {
		const children = child.getChildren(tree);
		shape.push(child.kind, children.length);
		if (children.length) for (const nested of children) visit(nested);
		else shape.push(child.getText(tree));
	}
	visit(node);
	return JSON.stringify(shape);
}

function mountModuleSyntax(source: string) {
	const tree = checkedSource("mount-observation.ts", source);
	return mountSyntax(tree, tree);
}

const mountObservationSource = mountModuleSyntax(`
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	type NetworkPolicyDeploymentConfigV1,
	networkPolicyTemplateDigestsV1,
	type WorkerNetworkMountV1,
	workerNetworkMountFiles,
} from "@agent-infra/platform-core";

function currentContainerId(cgroups: Buffer) {
	const ids = new Set<string>();
	if (cgroups.length > 16_384) return undefined;
	for (const line of cgroups.toString("utf8").trimEnd().split("\\n")) {
		const path = /^[0-9]+:[a-z0-9_,=.-]*:(\\/[^\\r\\n]*)$/u.exec(line)?.[1];
		if (!path) return undefined;
		const leaf = path.split("/").at(-1) ?? "";
		const id =
			/^(?:(?:cri-containerd|crio|docker)-([a-f0-9]{64})\\.scope|([a-f0-9]{64}))$/u.exec(
				leaf,
			);
		if (id) ids.add(id[1] ?? id[2]!);
	}
	return ids.size === 1 ? ids.values().next().value : undefined;
}

export function readNetworkMountObservation(
	deployment: URL,
	sourceSha: string,
	manifestRevision: number,
	assemblySha256: string,
	read: (path: URL | string) => Buffer = readFileSync,
): WorkerNetworkMountV1 | undefined {
	try {
		if (
			!/^[a-f0-9]{40}$/u.test(sourceSha) ||
			!Number.isSafeInteger(manifestRevision) ||
			manifestRevision < 1 ||
			!/^[a-f0-9]{64}$/u.test(assemblySha256)
		)
			return undefined;
		const containerId = currentContainerId(read("/proc/self/cgroup"));
		if (!containerId) return undefined;
		const files: WorkerNetworkMountV1["files"] = {};
		for (const file of workerNetworkMountFiles) {
			try {
				files[file] = createHash("sha256")
					.update(read(new URL(file, deployment)))
					.digest("hex");
			} catch (error) {
				if (
					file === "configuration.mjs" ||
					(error as NodeJS.ErrnoException).code !== "ENOENT"
				)
					return undefined;
			}
		}
		return { sourceSha, manifestRevision, containerId, assemblySha256, files };
	} catch {
		return undefined;
	}
}

export function observeAssembledWorkerNetworkMount(
	deployment: URL,
	sourceSha: string,
	manifestRevision: number,
	config: NetworkPolicyDeploymentConfigV1,
	read?: (path: URL | string) => Buffer,
) {
	try {
		const templates = networkPolicyTemplateDigestsV1(config);
		return readNetworkMountObservation(
			deployment,
			sourceSha,
			manifestRevision,
			createHash("sha256").update(JSON.stringify(templates)).digest("hex"),
			read,
		);
	} catch {
		return undefined;
	}
}
`);
const mountDigestSource = mountModuleSyntax(`
import { createHash } from "node:crypto";

export const workerNetworkMountFiles = [
	"configuration.mjs",
	"worker-network.mjs",
	"worker-network-fields.mjs",
	"executor-base-configuration.mjs",
	"template-publication.mjs",
] as const;

export type WorkerNetworkMountV1 = {
	sourceSha: string;
	manifestRevision: number;
	containerId: string;
	assemblySha256: string;
	files: Partial<Record<(typeof workerNetworkMountFiles)[number], string>>;
};

function workerNetworkMountSha256V1(value: WorkerNetworkMountV1) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				value.sourceSha,
				value.manifestRevision,
				value.containerId,
				value.assemblySha256,
				workerNetworkMountFiles.map((file) => value.files[file] ?? null),
			]),
		)
		.digest("hex");
}

export function workerNetworkMountSetSha256V1(
	mounts: ReadonlyArray<{ uid: string; mount: WorkerNetworkMountV1 }>,
) {
	const entries = mounts.map(({ uid, mount }) => [
		uid,
		workerNetworkMountSha256V1(mount),
	]);
	entries.sort(([left], [right]) => left!.localeCompare(right!));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
`);
const mountReadbackImport = exact('import { observeAssembledWorkerNetworkMount } from "./network-mount-observation.js";');
const mountDigestExport = exact(`
	export {
		type WorkerNetworkMountV1,
		workerNetworkMountFiles,
		workerNetworkMountSetSha256V1,
	} from "./worker-network-mount.js";
`);
const readbackObject = checkedSource("readback.ts", `({
...(process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID && {
	ordinaryNamespaceUid:
		process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID,
	async readOrdinaryRevision() {
		const deployment = await workload.client.read(
			"Deployment",
			"agent-infra-worker",
		);
		const raw =
			deployment?.metadata?.annotations?.[
				"agent-infra.agora.io/ordinary-readback-installation"
			];
		if (!raw || deployment?.metadata?.deletionTimestamp) return null;
		const binding = JSON.parse(raw);
		return binding.namespaceUid ===
			process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID &&
			binding.sourceSha ===
				process.env.AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA &&
			Number.isSafeInteger(binding.revision) &&
			binding.revision > 0
			? (binding.revision as number)
			: null;
	},
	readNetworkMount: () => {
		const { runtimeAuth: _runtimeAuth, ...egress } = workload.policy;
		return observeAssembledWorkerNetworkMount(
			new URL(import.meta.url),
			process.env.AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA ?? "",
			Number(process.env.AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION),
			{
				workerSelector: workload.policy.workerSelector,
				routeNamespace: workload.policy.routeNamespace,
				routeSelector: workload.policy.routeSelector,
				platformApiSelector: workload.policy.platformApiSelector,
				workspaceSnapshotProjection:
					typeof workload.workspaceSnapshotResolver?.project ===
					"function",
				egress,
			},
		);
	},
	ordinaryCapacitySha256: ordinaryWorkerCapacitySha256V1(
		workload.policy,
		workload.executionCapacityProfiles ?? [],
		createHash("sha256")
			.update(
				readFileSync(new URL("./configuration.mjs", import.meta.url)),
			)
			.digest("hex"),
	),
}),
});`);
const readbackStatement = readbackObject.statements[0];
assert(ts.isExpressionStatement(readbackStatement));
const readbackLiteral = ts.skipParentheses(readbackStatement.expression);
assert(ts.isObjectLiteralExpression(readbackLiteral));
const mountReadback = mountSyntax(readbackLiteral.properties[0], readbackObject);
const mountReadbackGuard = exact("process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID");

function withoutMountObservation(path: string, source: string, file: Read) {
	const tree = checkedSource(path, source);
	if (path === "packages/platform-core/src/index.ts") {
		const reexports = tree.statements.filter(node => ts.isExportDeclaration(node) &&
			node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "./worker-network-mount.js");
		if (!reexports.length) return source;
		const [reexport] = reexports;
		assert(reexports.length === 1 && tokens(reexport, tree) === mountDigestExport);
		assert(supportedWorkerMountHelper(workerNetworkObservationSources[1], file(workerNetworkObservationSources[1])));
		return source.slice(0, reexport.getFullStart()) + source.slice(reexport.end);
	}

	const imports = tree.statements.filter(node => ts.isImportDeclaration(node) &&
		ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "./network-mount-observation.js");
	if (!imports.length) return source;
	const [binding] = imports;
	assert(imports.length === 1 && tokens(binding, tree) === mountReadbackImport);

	const prepare = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "createPreparedOwning");
	assert(prepare && ts.isFunctionDeclaration(prepare));
	const result = prepare.body?.statements.at(-1);
	assert(result && ts.isReturnStatement(result) && result.expression && ts.isObjectLiteralExpression(result.expression));
	const conversation = result.expression.properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(tree) === "conversation");
	assert(conversation && ts.isPropertyAssignment(conversation) && ts.isObjectLiteralExpression(conversation.initializer));
	// Verify the complete conditional spread before removing a single callback.
	// Sibling properties and spreads are evaluated while assembling the Worker.
	const observations = conversation.initializer.properties.filter(node => {
		if (!ts.isSpreadAssignment(node)) return false;
		const expression = ts.skipParentheses(node.expression);
		return ts.isBinaryExpression(expression) && tokens(expression.left, tree) === mountReadbackGuard;
	});
	const [observation] = observations;
	assert(observations.length === 1 && ts.isSpreadAssignment(observation));
	assert(mountSyntax(observation, tree) === mountReadback);
	const expression = ts.skipParentheses(observation.expression);
	assert(ts.isBinaryExpression(expression) && ts.isObjectLiteralExpression(expression.right));
	const readback = expression.right.properties.find(node =>
		ts.isPropertyAssignment(node) && node.name.getText(tree) === "readNetworkMount");
	assert(readback);
	assert(supportedWorkerMountHelper(workerNetworkObservationSources[0], file(workerNetworkObservationSources[0])));

	// Check the import has no other consumers, then compare the remaining
	// startup and writer code through the existing wiring and projection.
	const { references } = localWiring(tree);
	assert(references.get("observeAssembledWorkerNetworkMount") === 2 && references.get("readNetworkMount") === 1);
	assert(source[readback.end] === ",");
	return source.slice(0, binding.getFullStart()) + source.slice(binding.end, readback.getFullStart()) + source.slice(readback.end + 1);
}

export function supportedWorkerMountHelper(path: typeof workerNetworkObservationSources[number], source: string) {
	return mountModuleSyntax(source) === (path === workerNetworkObservationSources[0] ? mountObservationSource : mountDigestSource);
}

export function equivalentWorkerFile(path: string, previous: Read, executor: Read): boolean {
	const hasReadback = path === "apps/platform-worker/src/deployment-entry.ts" || path === "packages/platform-core/src/index.ts";
	const left = hasReadback ? withoutMountObservation(path, previous(path), previous) : previous(path);
	const right = hasReadback ? withoutMountObservation(path, executor(path), executor) : executor(path);
	if (left === right && path !== "apps/platform-worker/Dockerfile") return true;
	if (["apps/platform-worker/src/deployment-entry.ts", "apps/platform-worker/src/workload-runtime.ts",
		"apps/platform-worker/src/workload-deployment.ts"].includes(path) &&
		!matchingWiring(checkedSource(path, left), checkedSource(path, right))) return false;
	if (["packages/platform-core/src/index.ts", "packages/contracts/src/pilot/index.ts",
		"packages/platform-core/src/workload-resource-configuration.ts"].includes(path))
		return additiveSource(path, left, right);
	function normalized(source: string, file: Read) {
		switch (path) {
			case "apps/platform-worker/Dockerfile": return dockerBuild(source, file);
			case "pnpm-lock.yaml": return workerDependencies(source);
			case "package.json": {
				const root = JSON.parse(source);
				delete root.scripts["test:meta"];
				// Root-only additions do not enter the Docker filter. Existing build
				// tools must keep their version even when an unrelated tool is added.
				const base = JSON.parse(left);
				for (const name of Object.keys(root.devDependencies))
					if (!Object.hasOwn(base.devDependencies, name)) delete root.devDependencies[name];
				return root;
			}
			case "pnpm-workspace.yaml":
				return source.replace("\n  - deploy/ack/production-action\n", "\n");
			case "packages/contracts/package.json": {
				const manifest = JSON.parse(source);
				for (const [key, entry] of Object.entries(manifest.exports))
					if (/^\.\/(openapi|json-schema)\//u.test(key) && typeof entry === "string" && entry.endsWith(".json")) delete manifest.exports[key];
				return manifest;
			}
			case "apps/platform-worker/src/kubernetes-runtime-policy.ts":
			case "apps/platform-worker/src/kubernetes-client.ts":
			case "apps/platform-worker/src/kubernetes-runtime-adapter.ts":
			case "apps/platform-worker/src/multi-service-runtime.ts":
			case "apps/platform-worker/src/workload-network.ts":
				return rendererSource(path, source);
			case "apps/platform-worker/src/deployment-entry.ts":
			case "apps/platform-worker/src/workload-runtime.ts":
			case "apps/platform-worker/src/workload-deployment.ts":
			case "packages/platform-core/src/workload-reconciliation.ts":
				return projection(path, source);
			default: return source;
		}
	}
	return isDeepStrictEqual(normalized(left, previous), normalized(right, executor));
}

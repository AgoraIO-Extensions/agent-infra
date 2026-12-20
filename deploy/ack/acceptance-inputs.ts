import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument } from "yaml";
import { privateBytes } from "./private-input.ts";

const standardTemplates = ["codex", "claude", "opencode", "pi"] as const;
const standardFeatures = ["files", "skills"] as const;
const preferredModelId = "gpt-5.6-sol";
const environmentName = /^[a-z][a-z0-9-]{0,30}$/u;
const userId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const maxBytes = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const invalidSelection = "ACCEPTANCE_SELECTION_INVALID";
const invalidTarget = "ACCEPTANCE_TARGET_INVALID";
const invalidSettings = "ACCEPTANCE_MODEL_SETTINGS_INVALID";
const invalidIdentity = "ACCEPTANCE_IDENTITY_INPUT_INVALID";
const invalidAccount = "ACCEPTANCE_OWNER_CREDENTIALS_INVALID";
const invalidRelayKey = "ACCEPTANCE_RELAY_KEY_INVALID";

type Template = typeof standardTemplates[number];
type ModelSettings = { modelId: string; reasoningLevel: string; preferredModelId: string };
type Identity = { state: "bound"; boundOwnerId: string } | { state: "pending-bind"; previousOwnerId?: string };
type Login =
	| { mode: "compatibility"; account: { username: string; password: string } }
	| { mode: "oidc"; expectedUserId: string; desktop: "local" }
	| { mode: "oidc"; expectedUserId: string; desktop: "hosted";
		hosted: { root: string; env: string; host: string; source: string; kubeconfig: string; runId: string; attempt: string } };

type Inputs = {
	/** Selected by the protected caller, independent of CLI options and process environment. */
	deploymentRoot: string;
	environment: string;
	/** The App checkout already verified by the caller and used by its browser adapter. */
	worktree?: string;
	args: readonly string[];
	env: Readonly<NodeJS.ProcessEnv>;
};

function rejected(code: string): never {
	throw new Error(code);
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown> : undefined;
}

function chooseList<Item extends string>(raw: string, allowed: readonly Item[]): Item[] {
	const values = raw.split(",").map(value => value.trim()).filter(Boolean);
	const found = values.map(value => allowed.find(item => item === value) ?? rejected(invalidSelection));
	if (found.length !== new Set(found).size) return rejected(invalidSelection);
	return found;
}

function parseSelection(request: Inputs) {
	let parsed;
	try {
		parsed = parseArgs({ args: [...request.args], tokens: true, options: {
			env: { type: "string" },
			templates: { type: "string", default: standardTemplates.join(",") },
			features: { type: "string", default: "" },
			browser: { type: "boolean", default: false },
			"bind-identities": { type: "boolean", default: false },
			"keep-agents": { type: "boolean", default: false },
			"stop-agents": { type: "boolean", default: false },
		} });
	} catch { return rejected(invalidSelection); }
	const { tokens, values } = parsed;
	const seen = new Set<string>();
	for (const token of tokens) {
		if (token.kind !== "option" || seen.has(token.name)) return rejected(invalidSelection);
		seen.add(token.name);
	}
	const { env, browser, "keep-agents": keepAgents, "stop-agents": stopAgents, "bind-identities": bindIdentities } = values;
	if (!env || !environmentName.test(env)) return rejected(invalidSelection);
	if (env !== request.environment) return rejected(invalidTarget);
	const templates = values.templates === "none" ? [] : chooseList(values.templates, standardTemplates);
	const features = chooseList(values.features, standardFeatures);
	if ((!templates.length && values.templates !== "none") ||
		(!templates.length && !features.length && !stopAgents) || (browser && !templates.length))
		return rejected(invalidSelection);
	return { env, templates, features, browser, keepAgents, stopAgents, bindIdentities };
}

function sameFile(first: Awaited<ReturnType<typeof lstat>>, current: Awaited<ReturnType<typeof lstat>>) {
	return current.isFile() && first.dev === current.dev && first.ino === current.ino &&
		first.size === current.size && first.mtimeMs === current.mtimeMs && first.ctimeMs === current.ctimeMs;
}

async function readDeploymentInput(file: string) {
	if (await realpath(file) !== file) throw new Error();
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const original = await handle.stat();
		if (!original.isFile() || original.size > maxBytes) throw new Error();
		const data = Buffer.alloc(original.size + 1);
		const { bytesRead } = await handle.read(data, 0, data.length, 0);
		if (bytesRead !== original.size || await realpath(file) !== file || !sameFile(original, await lstat(file))) throw new Error();
		return decoder.decode(data.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}

function parseJson(text: string): unknown {
	const data: unknown = JSON.parse(text);
	// JSON.parse alone accepts duplicate object keys, including an ambiguous Owner or pointer target.
	if (parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" }).errors.length) throw new Error();
	return data;
}

async function target(request: Inputs, selection: ReturnType<typeof parseSelection>) {
	try {
		if (!isAbsolute(request.deploymentRoot)) throw new Error();
		const root = await realpath(request.deploymentRoot);
		const doc = parseDocument(await readDeploymentInput(join(root, `values-${selection.env}.yaml`)),
			{ version: "1.1", merge: true, uniqueKeys: true, logLevel: "silent" });
		if (doc.errors.length) throw new Error();
		const values = object(doc.toJS());
		const origin = typeof values?.publicOrigin === "string" ? URL.parse(values.publicOrigin) : null;
		if (!origin || origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" ||
			origin.search || origin.hash) throw new Error();
		const web = object(values?.platformWeb);
		const mode = web?.loginMode;
		if ((values?.platformWeb !== undefined && !web) ||
			(mode !== undefined && mode !== "build" && mode !== "compatibility" && mode !== "oidc")) throw new Error();
		const browser = mode === "oidc" || (selection.browser && !selection.stopAgents);
		let worktree: string | undefined;
		if (browser) {
			if (!request.worktree || !isAbsolute(request.worktree)) throw new Error();
			worktree = await realpath(request.worktree);
			if (!(await lstat(worktree)).isDirectory()) throw new Error();
		}
		return { root, origin: origin.origin, host: origin.hostname, oidc: mode === "oidc", worktree };
	} catch { return rejected(invalidTarget); }
}

async function readModels(root: string, selection: ReturnType<typeof parseSelection>) {
	try {
		const modelFile = join(root, "environments", selection.env, "template-preflight.json");
		const templates = object(object(parseJson(await readDeploymentInput(modelFile)))?.templates);
		if (!templates) throw new Error();
		const selected: Template[] = selection.stopAgents ? [] :
			[...new Set([...selection.templates, ...(selection.features.length ? ["codex" as const] : [])])];
		const models: Partial<Record<Template, ModelSettings>> = {};
		for (const template of selected) {
			const settings = object(templates[template]);
			if (typeof settings?.modelId !== "string" || !settings.modelId.trim() ||
				typeof settings.reasoningLevel !== "string" || !settings.reasoningLevel.trim()) throw new Error();
			models[template] = { modelId: settings.modelId, reasoningLevel: settings.reasoningLevel, preferredModelId };
		}
		return models;
	} catch { return rejected(invalidSettings); }
}

async function readBoundOwner(root: string, environment: string, origin: string) {
	try {
		const file = join(root, ".secrets", environment, "config", "api", "deployment-identities.json");
		const binding = object(parseJson(await readDeploymentInput(file)));
		if (!binding || (binding.schemaVersion !== undefined && binding.schemaVersion !== 1) ||
			(binding.origin !== undefined && binding.origin !== origin)) throw new Error();
		const subjects = object(binding.subjects);
		if (binding.subjects !== undefined && !subjects) throw new Error();
		const owner = object(subjects?.owner)?.userId;
		if (subjects?.owner !== undefined && (typeof owner !== "string" || !userId.test(owner))) throw new Error();
		return typeof owner === "string" ? owner : undefined;
	} catch { return rejected(invalidIdentity); }
}

async function readReference(reference: string | undefined, code: string): Promise<unknown> {
	try {
		if (typeof reference !== "string") throw new Error();
		const separator = reference.indexOf("#");
		const file = separator < 0 ? reference : reference.slice(0, separator);
		const pointer = separator < 0 ? "" : reference.slice(separator + 1);
		if (!isAbsolute(file) || (pointer && !pointer.startsWith("/")) || /~(?![01])/u.test(pointer)) throw new Error();
		let node: unknown = parseJson(decoder.decode(await privateBytes(file)));
		for (const part of pointer.split("/").slice(1)) {
			const member = part.replaceAll("~1", "/").replaceAll("~0", "~");
			const children = object(node) ?? (Array.isArray(node) && /^(?:0|[1-9][0-9]*)$/u.test(member) ? node : undefined);
			if (!children || !Object.hasOwn(children, member)) throw new Error();
			node = (children as Record<string, unknown>)[member];
		}
		if (node === undefined || node === null) throw new Error();
		return node;
	} catch { return rejected(code); }
}

/** Read only the protected input selection. Authentication and writes belong to later consumers. */
export async function readAcceptanceInputs(request: Inputs) {
	const selection = parseSelection(request);
	const { root, origin, host, oidc, worktree } = await target(request, selection);
	const models = await readModels(root, selection);
	const boundOwnerId = await readBoundOwner(root, selection.env, origin);
	const { env } = request;
	const expectedUserId = oidc && selection.bindIdentities ? env.AGENT_INFRA_OWNER_USER_ID : boundOwnerId;
	if (oidc && (typeof expectedUserId !== "string" || !userId.test(expectedUserId))) return rejected(invalidIdentity);
	const pending = !boundOwnerId || (oidc && expectedUserId !== boundOwnerId);
	if (pending && (!selection.bindIdentities || selection.stopAgents)) return rejected(invalidIdentity);
	const identity: Identity = pending
		? { state: "pending-bind", ...(boundOwnerId && { previousOwnerId: boundOwnerId }) }
		: { state: "bound", boundOwnerId };

	let login: Login;
	if (oidc) {
		if (expectedUserId === undefined) return rejected(invalidIdentity);
		const desktop = env.AGENT_INFRA_ACCEPTANCE_DESKTOP;
		if (desktop === "hosted") {
			const { AGENT_INFRA_KUBECONFIG: kubeconfig, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
			if (selection.env !== "prod" || !worktree || !kubeconfig || !isAbsolute(kubeconfig) ||
				!runId || !/^[1-9]\d{0,19}$/u.test(runId) || !attempt || !/^[1-9]\d{0,4}$/u.test(attempt))
				return rejected(invalidTarget);
			login = { mode: "oidc", expectedUserId, desktop, hosted: {
				root, env: selection.env, host, source: worktree, kubeconfig, runId, attempt,
			} };
		} else {
			if (desktop !== undefined && desktop !== "local") return rejected(invalidTarget);
			login = { mode: "oidc", expectedUserId, desktop: "local" };
		}
	} else {
		const account = object(await readReference(env.AGENT_INFRA_OWNER_CREDENTIALS, invalidAccount));
		if (typeof account?.username !== "string" || !account.username.trim() ||
			typeof account.password !== "string" || !account.password.trim()) return rejected(invalidAccount);
		login = { mode: "compatibility", account: { username: account.username, password: account.password } };
	}
	const relayKey = await readReference(env.AGENT_INFRA_RELAY_KEY, invalidRelayKey);
	if (typeof relayKey !== "string" || !/^[\x21-\x7e]{16,8192}$/u.test(relayKey)) return rejected(invalidRelayKey);
	return { selection: { ...selection, origin }, host, worktree, models, identity, login, relayKey };
}

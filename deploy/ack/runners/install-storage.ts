import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { parseAllDocuments } from "yaml";
import { renderRunnerAdmission } from "./render-admission.ts";

type CommandResult = { status: number; stdout: string; stderr: string };
type SecretMetadataRequest = {
	method: "GET" | "PATCH";
	path: string;
	headers: Record<string, string>;
	body?: string;
};

/** The caller binds both clients to the same verified cluster and installer identity. */
type StorageInstaller = {
	kubectl(args: string[], input?: string): Promise<CommandResult>;
	request(request: SecretMetadataRequest): Promise<{ status: number; body: unknown }>;
	delay?(ms: number): Promise<void>;
};

type HistoryInstaller = StorageInstaller & {
	/** Return only native Helm release metadata using the verified installer context. */
	helm(args: string[], env: { HELM_DRIVER: "secret" }): Promise<CommandResult>;
};

const logNamespace = "agent-infra-deploy-logs";
const historyNamespace = "agent-infra-helm-history";
const namespaceRole = "agent-infra.agora.io/role";
const logOwner = "agent-infra.agora.io/log-owner";
const installer = "production-deployer";
const installerNamespace = "agent-infra-deployer";
const logRole = "production-deployer-logs";
const historyRole = "production-deployer-helm-history";
const logManager = "agent-infra-runners";
const historyManager = "production-helm-history";
const release = "agent-infra";
const historyType = "helm.sh/release.v1";
const rbac = "rbac.authorization.k8s.io";
const tableMedia = "application/json;as=Table;g=meta.k8s.io;v=v1";
const metadataMedia = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1";
const historyStateFormat = 'go-template={{.metadata.uid}}/{{index .metadata.labels "agent-infra.agora.io/role"}}';
const bindingFormat = "go-template={{.metadata.uid}} {{.metadata.resourceVersion}} {{range .metadata.ownerReferences}}{{.kind}}/{{.uid}}{{end}}";
const logName = /^deploy-log-[0-9]+-[0-9]+-(?:plan|apply)$/u;
const historyName = /^sh\.helm\.release\.v1\.agent-infra\.v([1-9][0-9]*)$/u;

async function kubectl(io: StorageInstaller, error: string, args: string[], input?: string) {
	const result = await io.kubectl(args, input).catch(() => undefined);
	if (result?.status !== 0) throw new Error(error);
	return result.stdout.trim();
}

function listBody(items: unknown[]) {
	return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

function accessManifest(name: string) {
	const docs = parseAllDocuments(readFileSync(new URL(`./storage/${name}.yaml`, import.meta.url), "utf8"));
	if (docs.some(doc => doc.errors.length)) throw new Error("RUNNER_STORAGE_MANIFEST_INVALID");
	return listBody(docs.map(doc => doc.toJS()));
}

function createNamespace(io: StorageInstaller, name: string, labels: Record<string, string>) {
	return kubectl(io, "RUNNER_STORAGE_NAMESPACE_CREATE_FAILED", ["create", "-f", "-"], JSON.stringify({
		apiVersion: "v1", kind: "Namespace", metadata: { name, labels },
	}));
}

function apply(io: StorageInstaller, manager: string, body: string, error: string) {
	return kubectl(io, error, ["apply", "--server-side", `--field-manager=${manager}`, "-f", "-"], body);
}

async function confirmAdmission(io: StorageInstaller, namespace: string, history: boolean) {
	const policy = history ? "agent-infra-production-helm-history" : "agent-infra-deploy-log-secrets";
	const denial = history ? "This namespace accepts only production Helm history" : "This namespace accepts only deploy executor run logs.";
	const attempts = history ? 10 : 5;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		const probe = history ? `history-admission-probe-${randomInt(32768)}` : "deploy-log-admission-probe";
		const result = await io.kubectl([
			"-n", namespace, "create", "secret", "generic", probe,
			"--dry-run=server", "--from-literal=probe=synthetic", "-o", "name",
		]).catch(() => undefined);
		if (result?.status !== 0) {
			const message = (result?.stdout ?? "") + "\n" + (result?.stderr ?? "");
			if (message.includes(policy) && message.includes(denial)) return;
			throw new Error("RUNNER_STORAGE_ADMISSION_PROBE_FAILED");
		}
		if (history || attempt + 1 < attempts) await (io.delay ?? setTimeout)(1000);
	}
	throw new Error("RUNNER_STORAGE_ADMISSION_INACTIVE");
}

async function inventory(io: StorageInstaller, namespace: string, namePattern: RegExp, type: string) {
	const reply = await io.request({
		method: "GET",
		path: `/api/v1/namespaces/${namespace}/secrets?includeObject=None`,
		headers: { Accept: tableMedia },
	}).catch(() => undefined);
	const table = reply?.body as {
		apiVersion?: string; kind?: string;
		metadata?: { continue?: string; remainingItemCount?: number };
		columnDefinitions?: { name: string }[];
		rows?: { cells?: unknown[]; object?: unknown }[];
	} | undefined;
	const reason = "RUNNER_STORAGE_INVENTORY_INVALID";
	if (reply?.status !== 200 || table?.apiVersion !== "meta.k8s.io/v1" || table.kind !== "Table" ||
		table.metadata?.continue || table.metadata?.remainingItemCount ||
		!Array.isArray(table.columnDefinitions) ||
		table.columnDefinitions.map(column => column?.name).join(",") !== "Name,Type,Data,Age" ||
		!Array.isArray(table.rows)) throw new Error(reason);

	const names = new Set<string>();
	for (const row of table.rows) {
		if (!Array.isArray(row?.cells) || row.cells.length !== 4 || row.object != null) throw new Error(reason);
		const [name, recordType, count, age] = row.cells;
		if (typeof name !== "string" || !namePattern.test(name) || recordType !== type || count !== 1 ||
			typeof age !== "string" || !age || names.has(name)) throw new Error(reason);
		names.add(name);
	}
	return names;
}

async function checkStoredRecord(io: StorageInstaller, namespace: string, name: string, manager: string, log: boolean) {
	const reply = await io.request({
		method: "PATCH",
		path: `/api/v1/namespaces/${namespace}/secrets/${name}?dryRun=All&fieldManager=${manager}`,
		headers: {
			Accept: metadataMedia,
			"Content-Type": log ? "application/apply-patch+yaml" : "application/merge-patch+json",
		},
		body: JSON.stringify({
			...(log ? { apiVersion: "v1", kind: "Secret" } : {}),
			metadata: { name, namespace, annotations: { [`agent-infra.agora.io/${manager}`]: "validated" } },
		}),
	}).catch(() => undefined);
	const record = reply?.body as {
		apiVersion?: string; kind?: string;
		data?: unknown; stringData?: unknown;
		metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
	} | undefined;
	if (reply?.status !== 200 || record?.apiVersion !== "meta.k8s.io/v1" || record.kind !== "PartialObjectMetadata" ||
		record.data !== undefined || record.stringData !== undefined ||
		record.metadata?.namespace !== namespace || record.metadata?.name !== name)
		throw new Error("RUNNER_STORAGE_RECORD_ADMISSION_FAILED");
	return record.metadata.labels?.status;
}

export async function installRunnerLogStorage(io: StorageInstaller) {
	const owned = await kubectl(io, "RUNNER_LOG_NAMESPACE_READ_FAILED", [
		"get", "namespace", logNamespace, "--ignore-not-found", "-o",
		'go-template={{.metadata.name}}/{{index .metadata.labels "agent-infra.agora.io/log-owner"}}',
	]);
	if (!owned) await createNamespace(io, logNamespace, { [logOwner]: installer });
	else if (owned !== `${logNamespace}/${installer}`) throw new Error("RUNNER_LOG_NAMESPACE_OWNER_INVALID");

	try {
		await apply(io, logManager, listBody(renderRunnerAdmission("log-admission")), "RUNNER_LOG_ADMISSION_APPLY_FAILED");
		await confirmAdmission(io, logNamespace, false);
		for (const name of await inventory(io, logNamespace, logName, "Opaque")) {
			await checkStoredRecord(io, logNamespace, name, "deploy-log-install-probe", true);
		}
		await apply(io, logManager, accessManifest("log-access"), "RUNNER_LOG_ACCESS_APPLY_FAILED");
		await kubectl(io, "RUNNER_LOG_READINESS_FAILED", ["label", "namespace", logNamespace, `${namespaceRole}=deploy-executor-logs`, "--overwrite"]);
	} catch (cause) {
		const label = await kubectl(io, "RUNNER_LOG_READINESS_WITHDRAWAL_FAILED", [
			"label", "namespace", logNamespace, `${namespaceRole}-`,
		]).then(() => true, () => false);
		const binding = await kubectl(io, "RUNNER_LOG_BINDING_WITHDRAWAL_FAILED", [
			"-n", logNamespace, "delete", "rolebinding", logRole, "--ignore-not-found",
		]).then(() => true, () => false);
		if (!label || !binding) throw new Error("RUNNER_LOG_ACCESS_WITHDRAWAL_FAILED", { cause });
		throw cause;
	}
}

async function historyState(io: HistoryInstaller) {
	return kubectl(io, "RUNNER_HISTORY_NAMESPACE_READ_FAILED", ["get", "namespace", historyNamespace, "--ignore-not-found", "-o", historyStateFormat]);
}

async function withdrawHistory(io: HistoryInstaller, installed: string, namespaceUid: string) {
	const [uid, resourceVersion, owner, ...extra] = installed.split(/\s+/u);
	if (!uid || !resourceVersion || owner !== `Namespace/${namespaceUid}` || extra.length)
		throw new Error("RUNNER_HISTORY_BINDING_OWNER_INVALID");
	await kubectl(io, "RUNNER_HISTORY_BINDING_WITHDRAWAL_FAILED", [
		"delete", "--raw", `/apis/${rbac}/v1/namespaces/${historyNamespace}/rolebindings/${historyRole}`, "-f", "-",
	], JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid, resourceVersion } }));
}

function historyRoleRules(text: string) {
	const error = "RUNNER_HISTORY_ROLE_RULES_INVALID";
	let role: { rules?: { apiGroups?: unknown; resources?: unknown; verbs?: unknown; resourceNames?: unknown[]; nonResourceURLs?: unknown[] }[] };
	try { role = JSON.parse(text); } catch { throw new Error(error); }
	const matches = (value: unknown, expected: string[]) =>
		Array.isArray(value) && value.length === expected.length &&
		[...value].sort().every((item, index) => item === expected[index]);
	const rule = role?.rules?.[0];
	if (!Array.isArray(role?.rules) || role.rules.length !== 1 || !rule ||
		!matches(rule.apiGroups, [""]) || !matches(rule.resources, ["secrets"]) ||
		!matches(rule.verbs, ["create", "delete", "get", "list", "update"]) ||
		(rule.resourceNames !== undefined && (!Array.isArray(rule.resourceNames) || rule.resourceNames.length > 0)) ||
		(rule.nonResourceURLs !== undefined && (!Array.isArray(rule.nonResourceURLs) || rule.nonResourceURLs.length > 0)))
		throw new Error(error);
}

async function checkHistory(io: HistoryInstaller) {
	const records = await inventory(io, historyNamespace, historyName, historyType);
	if (!records.size) {
		await kubectl(io, "RUNNER_HISTORY_EMPTY_PROBE_FAILED", ["-n", historyNamespace, "create", "-f", "-", "--dry-run=server", "-o", "name"], JSON.stringify({
			apiVersion: "v1", kind: "Secret", type: historyType,
			metadata: { name: `sh.helm.release.v1.${release}.v1`, labels: { owner: "helm", name: release, version: "1", status: "deployed" } },
			stringData: { release: "H4sIAAAAAAAAE6uuBQBDv6ajAgAAAA==" },
		}));
	}
	for (const name of records) {
		const status = await checkStoredRecord(io, historyNamespace, name, "history-install-probe", false);
		if (typeof status !== "string" || !status) throw new Error("RUNNER_HISTORY_RECORD_STATUS_MISSING");
		const revision = name.slice(name.lastIndexOf(".v") + 2);
		const result = await io.helm(["get", "metadata", release, "-n", historyNamespace, "--revision", revision, "-o", "json"], { HELM_DRIVER: "secret" }).catch(() => undefined);
		const error = "RUNNER_HISTORY_RELEASE_METADATA_INVALID";
		if (result?.status !== 0) throw new Error(error);
		let metadata: { name?: string; namespace?: string; revision?: number | string; status?: string };
		try { metadata = JSON.parse(result.stdout); } catch { throw new Error(error); }
		if (metadata?.name !== release || metadata.namespace !== historyNamespace ||
			String(metadata.revision) !== revision || metadata.status !== status) throw new Error(error);
	}
}

export async function installProductionHelmHistory(io: HistoryInstaller) {
	let state = await historyState(io);
	if (!state) {
		await createNamespace(io, historyNamespace, { [namespaceRole]: historyManager });
		state = await historyState(io);
	}
	const [uid] = state.split("/");
	const expectedState = `${uid}/${historyManager}`;
	const existing = await kubectl(io, "RUNNER_HISTORY_BINDING_READ_FAILED", [
		"-n", historyNamespace, "get", "rolebinding", historyRole, "--ignore-not-found", "-o", bindingFormat,
	]);
	if (!uid || state !== expectedState) {
		if (uid && existing.endsWith(` Namespace/${uid}`)) await withdrawHistory(io, existing, uid);
		throw new Error("RUNNER_HISTORY_NAMESPACE_OWNER_INVALID");
	}
	if (existing) await withdrawHistory(io, existing, uid);
	if (await kubectl(io, "RUNNER_HISTORY_BINDINGS_READ_FAILED", ["-n", historyNamespace, "get", "rolebindings", "-o", "name"]))
		throw new Error("RUNNER_HISTORY_BINDINGS_UNEXPECTED");
	const existingRole = await kubectl(io, "RUNNER_HISTORY_ROLE_READ_FAILED", [
		"-n", historyNamespace, "get", "role", historyRole, "--ignore-not-found", "-o",
		'go-template={{.metadata.name}}/{{index .metadata.labels "agent-infra.agora.io/role"}}',
	]);
	if (existingRole && existingRole !== `${historyRole}/${historyManager}`) throw new Error("RUNNER_HISTORY_ROLE_OWNER_INVALID");

	await apply(io, historyManager, listBody(renderRunnerAdmission("production-history-admission")), "RUNNER_HISTORY_ADMISSION_APPLY_FAILED");
	await confirmAdmission(io, historyNamespace, true);
	await checkHistory(io);
	await apply(io, historyManager, accessManifest("production-history-role"), "RUNNER_HISTORY_ROLE_APPLY_FAILED");
	historyRoleRules(await kubectl(io, "RUNNER_HISTORY_ROLE_READ_FAILED", ["-n", historyNamespace, "get", "role", historyRole, "-o", "json"]));
	if (await historyState(io) !== expectedState) throw new Error("RUNNER_HISTORY_NAMESPACE_CHANGED");

	const created = await kubectl(io, "RUNNER_HISTORY_GRANT_FAILED", ["create", "-f", "-", "-o", bindingFormat], JSON.stringify({
		apiVersion: `${rbac}/v1`, kind: "RoleBinding",
		metadata: {
			name: historyRole, namespace: historyNamespace,
			ownerReferences: [{ apiVersion: "v1", kind: "Namespace", name: historyNamespace, uid }],
		},
		roleRef: { apiGroup: rbac, kind: "Role", name: historyRole },
		subjects: [{ kind: "ServiceAccount", name: installer, namespace: installerNamespace }],
	}));
	if (await historyState(io).catch(() => undefined) !== expectedState) {
		await withdrawHistory(io, created, uid);
		throw new Error("RUNNER_HISTORY_NAMESPACE_CHANGED_DURING_GRANT");
	}
}

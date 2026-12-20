import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNativePostgresUrl } from "./database-initialization.ts";

const targetFile = "standard-template-target.json";
const legacyBinding = "standard-template-release.json";
const planFile = "single-agent-release-plan.json";
const databaseUnsupported = "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED";
const revisionInvalid = "SINGLE_AGENT_RELEASE_REVISION_INVALID";
const digest = /^sha256:[a-f0-9]{64}$/u;
const sha = /^[a-f0-9]{40}$/u;
const role = /^[a-z_][a-z0-9_]{0,62}$/u;

type Database = {
	service: string;
	name: string;
	applicationRole: string;
	administratorRole: string;
};

type Lane = {
	namespace: string;
	helmHistoryNamespace?: string;
	release: string;
	// The caller supplies the protected database identity. Candidate values never select this target.
	database: Database | (() => Database);
};

type Client = (args: string[], input?: string) => string;

type Inputs = {
	// Resolve the verified publication's SHA or the protected lane source and read the corresponding
	// optional operator file. An absent file is undefined. A present JSON null is invalid.
	readReleaseInput: () => { sourceSha: string | undefined; approval: unknown };
	helm: Client;
	kubectl: Client;
};

type Revision = { revision: number; status: string };
type JsonObject = Record<string, any>;

function boundedText(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.length > 0 && value.isWellFormed() &&
		!value.includes("\0") && Buffer.byteLength(value) <= limit;
}

function readApproval(sourceSha: string | undefined, approval: unknown) {
	if (approval === undefined) return null;
	const record = approval as JsonObject;
	const invalid = "SINGLE_AGENT_RELEASE_BINDING_INVALID";
	if (!record || typeof record !== "object" || Object.keys(record).sort().join(",") !== "binding,sourceSha" ||
		typeof record.sourceSha !== "string" || !sha.test(record.sourceSha)) throw new Error(invalid);
	if (record.sourceSha !== sourceSha) return null;

	const binding = record.binding;
	const target = binding?.target;
	if (!target || Object.keys(target).sort().join(",") !==
		"agentId,expectedConfigurationRevision,expectedImageDigest,releaseId,schemaVersion,targetImageDigest,templateId" ||
		target.schemaVersion !== 1 || !boundedText(target.releaseId, 128) || !/^[A-Za-z0-9._~-]+$/u.test(target.releaseId) ||
		!boundedText(target.agentId, 1024) || !boundedText(target.templateId, 1024) ||
		!Number.isSafeInteger(target.expectedConfigurationRevision) || target.expectedConfigurationRevision < 1 ||
		typeof target.expectedImageDigest !== "string" || !digest.test(target.expectedImageDigest) ||
		typeof target.targetImageDigest !== "string" || !digest.test(target.targetImageDigest) ||
		target.expectedImageDigest === target.targetImageDigest) throw new Error("SINGLE_AGENT_RELEASE_TARGET_INVALID");

	const operators: unknown = binding.operatorIds;
	const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
	const expiresAt: unknown = binding.expiresAt;
	const expiry = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
	if (binding.schemaVersion !== 1 || !boundedText(binding.revision, 1024) ||
		!Array.isArray(operators) || operators.length !== 1 || typeof operators[0] !== "string" || !uuid.test(operators[0]) ||
		Object.keys(binding).some(key => !["schemaVersion", "revision", "target", "operatorIds", "expiresAt"].includes(key)) ||
		(expiresAt !== undefined && (typeof expiresAt !== "string" || !expiry.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt)))))
		throw new Error(invalid);
	return { sourceSha, binding };
}

type Approval = ReturnType<typeof readApproval>;

function checkProjection(values: JsonObject, approval: Approval) {
	const files = values?.configuration?.api ?? {};
	if (Object.hasOwn(files, legacyBinding)) throw new Error("SINGLE_AGENT_RELEASE_UNSCOPED");
	const expected = approval ? Buffer.from(JSON.stringify(approval.binding.target)).toString("base64") : undefined;
	if (files[targetFile] !== expected) throw new Error("SINGLE_AGENT_RELEASE_TARGET_DRIFT");
}

export function singleAgentDatabaseTarget(namespace: string, service: string, text: string, administratorRole: unknown): Database {
	try {
		const url = assertNativePostgresUrl(text);
		const localHosts = [service, ...["", ".svc", ".svc.cluster.local"].map(suffix => service + "." + namespace + suffix)];
		const name = url.pathname.slice(1);
		const applicationRole = url.username;
		if (localHosts.includes(url.hostname) && (url.port === "" || url.port === "5432") &&
			role.test(name) && !["postgres", "template0", "template1"].includes(name) &&
			typeof administratorRole === "string" && role.test(applicationRole) && role.test(administratorRole) &&
			applicationRole !== administratorRole && ![applicationRole, administratorRole].some(value => value.startsWith("pg_")) &&
			!["host", "hostaddr", "port", "dbname", "database", "user"].some(key => url.searchParams.has(key)))
			return { service, name, applicationRole, administratorRole };
	} catch {
		// Private connection data does not belong in diagnostics.
	}
	throw new Error(databaseUnsupported);
}

function checkDatabaseUrl(namespace: string, database: Database, encoded: unknown) {
	const text = typeof encoded === "string" ? Buffer.from(encoded, "base64").toString("utf8") : "";
	const projected = singleAgentDatabaseTarget(namespace, database.service, text, database.administratorRole);
	if (projected.name !== database.name || projected.applicationRole !== database.applicationRole)
		throw new Error(databaseUnsupported);
}

function renderedObjects(rendered: string) {
	const objects = new Map<string, string>();
	for (const part of rendered.split(/^---[ \t]*$/mu)) {
		const body = part.split("\n").filter(line => !line.startsWith("# Source:")).join("\n").trim();
		const kind = body.match(/^kind:[ \t]*(\S+)[ \t]*$/mu)?.[1];
		const name = body.match(/^metadata:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]{2}name:[ \t]*["']?([^"'\s]+)/mu)?.[1];
		if (kind && name) objects.set(kind + "/" + name, body);
	}
	return objects;
}

function checkedClient(command: "helm" | "kubectl", client: Client): Client {
	return (args, input) => {
		try {
			return client(args, input);
		} catch {
			// Subprocess errors may include Helm values, SQL input or a connection URL.
			throw new Error("SINGLE_AGENT_RELEASE_" + command.toUpperCase() + "_FAILED");
		}
	};
}

/** Run one phase after the outer executor has verified its target, sources and approval policy. */
export function reconcileSingleAgentRelease(lane: Lane, phase: string, argument: string, io: Inputs): void {
	try {
		reconcile(lane, phase, argument, io);
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		throw new Error(/^SINGLE_AGENT_RELEASE_[A-Z_]+$/u.test(message) ? message : "SINGLE_AGENT_RELEASE_INPUT_INVALID");
	}
}

function reconcile(lane: Lane, phase: string, argument: string, io: Inputs) {
	const kubectl = checkedClient("kubectl", io.kubectl);
	let selectedDatabase: Database | undefined;
	const database = () => selectedDatabase ??= typeof lane.database === "function" ? lane.database() : lane.database;
	const helmClient = checkedClient("helm", io.helm);
	const helm = (...args: string[]) => helmClient([...args, "-n", lane.helmHistoryNamespace ?? lane.namespace, "-o", "json"]);
	const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
	const valuesAt = (revision: number | string): JsonObject =>
		JSON.parse(helm("get", "values", lane.release, "--all", "--revision", String(revision)));

	function releaseHistory(): Revision[] {
		const rows = JSON.parse(helm("history", lane.release, "--max", "10"));
		if (!Array.isArray(rows) || !rows.length || rows.some(item => !Number.isSafeInteger(item?.revision) || item.revision < 1))
			throw new Error(revisionInvalid);
		return rows;
	}

	function managedTarget(values: JsonObject) {
		if (!Object.hasOwn(values?.configuration?.api ?? {}, targetFile)) return false;
		if (values.postgres?.enabled !== true) throw new Error(databaseUnsupported);
		const secret = values.chartSecrets?.enabled && values.chartSecrets.items?.[values.secrets?.database];
		checkDatabaseUrl(lane.namespace, database(), secret?.data?.url);
		return true;
	}

	function checkRenderedDatabase(rendered: string) {
		const objects = renderedObjects(rendered);
		if (!objects.has("StatefulSet/" + database().service)) throw new Error(databaseUnsupported);
		const readObject = (key: string): JsonObject => {
			const document = objects.get(key);
			if (!document) throw new Error(databaseUnsupported);
			return JSON.parse(kubectl(["patch", "--local", "--dry-run=client", "--type=merge", "-p", "{}", "-f", "-", "-o", "json"], document));
		};
		const api = readObject("Deployment/agent-infra-api");
		const container = api.spec?.template?.spec?.containers?.find((item: JsonObject) => item.name === "platform-api");
		const reference = container?.env?.find((item: JsonObject) => item.name === "PLATFORM_DATABASE_URL")?.valueFrom?.secretKeyRef;
		checkDatabaseUrl(lane.namespace, database(), readObject("Secret/" + reference?.name).data?.[reference?.key]);
	}

	function writeBinding(approval: Approval, next?: Approval) {
		const { service, name, applicationRole, administratorRole } = database();
		const args = ["--request-timeout=30s", "-n", lane.namespace, "exec", "-i", service + "-0",
			"-c", "postgres", "--", "psql", "-XqAt", "-U", administratorRole, "-d", name,
			"-v", "ON_ERROR_STOP=1", "-v", "release_record=" + JSON.stringify(approval)];
		if (next) args.push("-v", "next_release_record=" + JSON.stringify(next));
		args.push("-v", "database_name=" + name, "-v", "application_role=" + applicationRole,
			"-v", "administrator_role=" + administratorRole, "-f", "-");
		kubectl(args, readFileSync(new URL("./operator/single-agent-release-compat.sql", import.meta.url), "utf8"));
	}

	if (phase === "rollback-check" || phase === "rollback") {
		if (!/^[1-9][0-9]*$/u.test(argument)) throw new Error(revisionInvalid);
		const target = valuesAt(argument);
		if (Object.hasOwn(target?.configuration?.api ?? {}, legacyBinding)) throw new Error("SINGLE_AGENT_RELEASE_LEGACY_BINDING");
		managedTarget(target);
		const rows = releaseHistory();
		const current = rows.at(-1)!;
		if (!["deployed", "failed"].includes(current.status)) throw new Error(revisionInvalid);
		const currentManaged = managedTarget(valuesAt(current.revision));
		let priorManaged = false;
		if (current.status === "failed") {
			const prior = rows.findLast(row => row.revision < current.revision && ["deployed", "superseded"].includes(row.status));
			if (!prior) throw new Error(revisionInvalid);
			priorManaged = managedTarget(valuesAt(prior.revision));
		}
		if (phase === "rollback" && (currentManaged || priorManaged)) writeBinding(null);
		return;
	}
	if (!["check", "prepare", "publish"].includes(phase)) throw new Error("SINGLE_AGENT_RELEASE_PHASE_INVALID");
	const rendered: JsonObject = json(join(argument, "values.json"));
	const { sourceSha, approval: raw } = io.readReleaseInput();
	const approval = readApproval(sourceSha, raw);
	checkProjection(rendered, approval);

	if (phase === "check") {
		if (approval) checkRenderedDatabase(readFileSync(join(argument, "rendered.yaml"), "utf8"));
		return;
	}
	const planPath = join(argument, planFile);
	if (phase === "prepare") {
		// A first, database-only Helm install consumes revision one before the full rollout.
		let revision = 2;
		if (json(join(argument, "current-values.json")) !== null) {
			const rows = releaseHistory();
			const last = rows.at(-1)!;
			const prior = rows.findLast(row => row.status === "deployed") ?? rows.findLast(row => row.status === "superseded");
			const managed = prior && managedTarget(valuesAt(prior.revision));
			if ((managed || approval) && !["deployed", "failed"].includes(last.status)) throw new Error(revisionInvalid);
			if (managed) writeBinding(null, approval);
			revision = last.revision + 1;
		}
		writeFileSync(planPath, JSON.stringify(approval ? { revision, sourceSha, record: approval } : null), { mode: 0o600 });
		return;
	}
	const plan = json(planPath);
	if (!approval) {
		if (plan !== null) throw new Error("SINGLE_AGENT_RELEASE_PLAN_DRIFT");
		checkProjection(JSON.parse(helm("get", "values", lane.release, "--all")), null);
		return;
	}
	const current = releaseHistory().at(-1)!;
	if (current.status !== "deployed") throw new Error(revisionInvalid);
	const { revision } = current;
	if (!isDeepStrictEqual(plan, { revision, sourceSha, record: approval })) throw new Error("SINGLE_AGENT_RELEASE_PLAN_DRIFT");
	const live = valuesAt(revision);
	checkProjection(live, approval);
	if (!isDeepStrictEqual(live.deploymentRelease, rendered.deploymentRelease) ||
		live.deploymentRelease?.source?.sha !== sourceSha || live.configuration?.enabled !== true || !managedTarget(live))
		throw new Error("SINGLE_AGENT_RELEASE_DEPLOYMENT_DRIFT");

	try {
		writeBinding(approval);
	} catch (error) {
		// The grant may have committed before its reply was lost. Revoke without retrying the grant.
		writeBinding(null);
		throw error;
	}
}

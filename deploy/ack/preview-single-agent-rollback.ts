import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { deployRollback } from "./deploy-rollback.ts";
import { previewNamespace } from "./preview-slot.ts";
import { parseProductionEnvironmentValues } from "./production-evaluation-input.ts";
import { field, readProtected, readRegular } from "./single-agent-input.ts";
import { reconcileSingleAgentRelease, singleAgentDatabaseTarget } from "./single-agent-release-deploy.ts";

type Target = Pick<Parameters<typeof deployRollback>[0],
	"deploymentRoot" | "environment" | "namespace" | "release" | "helmHistoryNamespace" | "clusterUid" | "installation" | "kubeconfig">;
type Action = { phase: "rollback-check" | "rollback"; revision: string };
type Command = "helm" | "kubectl";
type PrivateCommandOptions = {
	input?: string; encoding: "utf8"; stdio: ["ignore" | "pipe", "pipe", "pipe"]; timeout: number; maxBuffer: number;
};
type Start = (command: Command, args: string[], options: PrivateCommandOptions) =>
	{ status: number | null; stdout: string | null; error?: unknown; signal?: unknown };
type Result = { status: 0; stdout: "" } | { status: 1; stdout: ""; errorCode: string };

const invalid = "SINGLE_AGENT_RELEASE_INPUT_INVALID";
const targetInvalid = "SINGLE_AGENT_RELEASE_PREVIEW_TARGET_INVALID";
const databaseUnsupported = "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED";
const slot = "p1";
const scope = "environments/p1";
const secrets = ".secrets/p1";
const service = "agent-infra-postgres";
const targetFile = "standard-template-target.json";
const legacyBinding = "standard-template-release.json";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const resource = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const pathPart = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const labelPrefix = "agent-infra.agora.io/";
const chartValues = fileURLToPath(new URL("./chart/values.yaml", import.meta.url));

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mappedPath(path: unknown): path is string {
	return typeof path === "string" && path.split("/").every(part => pathPart.test(part));
}

function readBoundTarget(target: Target) {
	const { deploymentRoot, environment, namespace, release, helmHistoryNamespace = namespace, clusterUid, installation, kubeconfig } = target;
	assert(environment === slot && namespace === previewNamespace(slot) && release === "agent-infra" && helmHistoryNamespace === namespace &&
		typeof clusterUid === "string" && clusterUid.length && uuid.test(installation.namespaceUid) && uuid.test(installation.installationId) &&
		[deploymentRoot, kubeconfig].every(path => isAbsolute(path) && !/[\r\n\0]/u.test(path) && realpathSync(path) === path), targetInvalid);

	const lane = readProtected(deploymentRoot, scope, "lane.json", true);
	const marker = readProtected(deploymentRoot, secrets, "material/installation.json", true);
	const config = readRegular(kubeconfig, true);
	const laneRecord: unknown = JSON.parse(lane.text);
	const installed: unknown = JSON.parse(marker.text);
	assert(field(laneRecord, "namespace") === namespace && field(laneRecord, "release") === release &&
		(field(laneRecord, "environment") ?? slot) === slot && (field(laneRecord, "helmHistoryNamespace") ?? namespace) === namespace &&
		field(field(laneRecord, "cluster"), "kubeSystemUid") === clusterUid &&
		field(installed, "schemaVersion") === 1 && field(installed, "environment") === slot && field(installed, "namespace") === namespace &&
		field(installed, "namespaceUid") === installation.namespaceUid && field(installed, "installationId") === installation.installationId, targetInvalid);
	return () => { lane.confirm(); marker.confirm(); config.confirm(); };
}

function valueLayers(layers: readonly unknown[], key: "postgres" | "secrets" | "chartSecrets") {
	let values: Record<string, unknown> = {};
	for (const layer of layers) {
		if (!object(layer) || !Object.hasOwn(layer, key)) continue;
		const next = layer[key];
		values = object(next) ? { ...values, ...next } : {};
	}
	return values;
}

function readDatabase(target: Target) {
	const { deploymentRoot: root, namespace, installation } = target;
	const defaults = readRegular(chartValues);
	const values = ["values-p1.yaml", "values-generic-chart-p1.yaml"].map(name => readRegular(join(root, name), true));
	const overlay = readProtected(root, scope, "certificate.json", true);
	const manifest = readProtected(root, secrets, "secrets.json", true);
	const certificate: unknown = JSON.parse(overlay.text);
	assert(object(certificate), databaseUnsupported);
	const authored = [...values.map(layer => parseProductionEnvironmentValues(layer.text)), certificate];
	const layers = [parseProductionEnvironmentValues(defaults.text), ...authored];
	const workloadNamespace = layers.reduce<unknown>((selected, layer) =>
		object(layer) && Object.hasOwn(layer, "workloadNamespace") ? layer.workloadNamespace : selected, undefined);
	assert(workloadNamespace === undefined || workloadNamespace === "" || workloadNamespace === namespace, databaseUnsupported);
	const postgres = valueLayers(layers, "postgres");
	const names = valueLayers(layers, "secrets");
	const { database: databaseSecret } = names;
	const { adminSecret, adminUser } = postgres;
	const certificatePostgres = field(certificate, "postgres");
	assert(valueLayers(layers, "chartSecrets").enabled === true && postgres.enabled === true && adminUser === valueLayers(authored, "postgres").adminUser &&
		typeof databaseSecret === "string" && resource.test(databaseSecret) &&
		typeof adminSecret === "string" && resource.test(adminSecret) && adminSecret !== databaseSecret &&
		(!object(certificatePostgres) || !Object.hasOwn(certificatePostgres, "bootstrapInstallationId") ||
			postgres.bootstrapInstallationId === installation.installationId), databaseUnsupported);

	// The render projects the Secret manifest between the generic values and certificate overlay.
	// A later layer may not replace either approved database Secret with inline data.
	const chartSecrets = field(certificate, "chartSecrets");
	const overrides = field(chartSecrets, "items");
	assert(chartSecrets === undefined || (object(chartSecrets) &&
		(field(chartSecrets, "enabled") === undefined || field(chartSecrets, "enabled") === true) &&
		(overrides === undefined || (object(overrides) && !Object.hasOwn(overrides, databaseSecret) &&
			!Object.hasOwn(overrides, adminSecret)))), databaseUnsupported);
	const items = field(JSON.parse(manifest.text), "items");
	const secretPath = (name: string, key: string) => {
		const item = field(items, name);
		const type = field(item, "type");
		const path = field(field(item, "keys"), key);
		assert((type === undefined || type === "Opaque") && mappedPath(path), databaseUnsupported);
		return path;
	};
	const file = secretPath(databaseSecret, "url");
	assert(secretPath(adminSecret, "password") !== file, databaseUnsupported);
	const url = readProtected(root, secrets, file, true);
	const parameters = new URL(url.text).searchParams;
	assert(!/[#\\]/u.test(url.text) && parameters.size <= 1 &&
		[...parameters].every(([key, value]) =>
			key === "sslmode" && ["allow", "disable", "prefer", "require", "verify-ca", "verify-full"].includes(value)), databaseUnsupported);
	const binding = singleAgentDatabaseTarget(namespace, service, url.text, adminUser);
	const confirm = () => [defaults, ...values, overlay, manifest, url].forEach(file => file.confirm());
	confirm();
	return { binding, confirm };
}

function checkHistoricalDatabase(values: unknown, database: ReturnType<typeof readDatabase>, installationId: string) {
	const postgres = field(values, "postgres");
	const administrator = field(postgres, "adminUser");
	const adminSecret = field(postgres, "adminSecret");
	const marker = field(postgres, "bootstrapInstallationId");
	const name = field(field(values, "secrets"), "database");
	const chartItem = typeof name === "string" ? field(field(field(values, "chartSecrets"), "items"), name) : undefined;
	const url = field(field(chartItem, "data"), "url");
	assert(typeof name === "string" && resource.test(name) &&
		(administrator === undefined || administrator === database.binding.administratorRole) &&
		(adminSecret === undefined || adminSecret === "" || (typeof adminSecret === "string" && resource.test(adminSecret))) &&
		(marker === undefined || marker === installationId) &&
		typeof url === "string" && Buffer.from(url, "base64").toString("base64") === url, databaseUnsupported);
}

/** Run one p1 stage inside the existing rollback's already selected approval context. */
export function runPreviewSingleAgentRollback(target: Target, action: Action, start: Start = spawnSync): Result {
	let localFailure: string | undefined;
	try {
		target = { ...target, installation: { ...target.installation } };
		const { namespace, release, kubeconfig, clusterUid, installation } = target;
		const { phase, revision } = action;
		assert(phase === "rollback-check" || phase === "rollback", invalid);
		assert(typeof revision === "string" && /^[1-9][0-9]*$/u.test(revision), "SINGLE_AGENT_RELEASE_REVISION_INVALID");
		const confirmTarget = readBoundTarget(target);
		let database: ReturnType<typeof readDatabase> | undefined;
		const local = <T>(code: string, check: () => T) => {
			try { return check(); }
			catch {
				localFailure ??= code;
				throw new Error(code);
			}
		};
		const confirm = () => {
			local(targetInvalid, confirmTarget);
			if (database) local(databaseUnsupported, database.confirm);
		};
		const command = (tool: Command, args: string[], input?: string) => {
			confirm();
			let result: ReturnType<Start>;
			try {
				result = start(tool, ["--kubeconfig", kubeconfig, ...args], {
					...(input === undefined ? {} : { input }), encoding: "utf8",
					stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], timeout: 45_000, maxBuffer: 64 * 1024 * 1024,
				});
			} catch { throw new Error("SINGLE_AGENT_RELEASE_" + tool.toUpperCase() + "_FAILED"); }
			finally { confirm(); }
			assert(result.status === 0 && !result.error && !result.signal && typeof result.stdout === "string",
				"SINGLE_AGENT_RELEASE_" + tool.toUpperCase() + "_FAILED");
			return result.stdout;
		};
		const verifyLive = () => {
			const inspect = (name: string) => {
				const output = command("kubectl", ["--request-timeout=30s", "get", "namespace", name, "-o", "json"]);
				const document: unknown = JSON.parse(output);
				const metadata = field(document, "metadata");
				assert(field(document, "kind") === "Namespace" && field(metadata, "name") === name &&
					field(metadata, "deletionTimestamp") === undefined, targetInvalid);
				return metadata;
			};
			assert(field(inspect("kube-system"), "uid") === clusterUid, targetInvalid);
			const current = inspect(namespace);
			const labels = field(current, "labels");
			assert(field(current, "uid") === installation.namespaceUid && field(labels, labelPrefix + "environment") === slot &&
				field(labels, labelPrefix + "bootstrap-id") === installation.installationId, targetInvalid);
		};
		const targetGuard = () => {
			try { verifyLive(); }
			catch (error) {
				const message = error instanceof Error ? error.message : "";
				localFailure ??= message === "SINGLE_AGENT_RELEASE_KUBECTL_FAILED" ? message : targetInvalid;
				throw new Error(localFailure);
			}
		};
		targetGuard();
		const selectedDatabase = () => database ??= local(databaseUnsupported, () => readDatabase(target));
		reconcileSingleAgentRelease({ namespace, release, helmHistoryNamespace: namespace, database: () => selectedDatabase().binding },
			phase, revision, {
				readReleaseInput: () => { throw new Error(invalid); },
				helm: args => {
					const output = command("helm", args);
					if (args[0] === "get") {
						let values: unknown;
						try { values = JSON.parse(output); }
						catch { return output; } // The core owns the malformed history diagnostic.
						const api = field(field(values, "configuration"), "api");
						const requested = args[args.indexOf("--revision") + 1];
						if (object(api) && Object.hasOwn(api, targetFile) && field(field(values, "postgres"), "enabled") === true &&
							!(requested === revision && Object.hasOwn(api, legacyBinding)))
							local(databaseUnsupported, () => checkHistoricalDatabase(values, selectedDatabase(), installation.installationId));
					}
					return output;
				},
				kubectl: (args, input) => {
					assert(phase === "rollback" && input && args.includes("release_record=null") &&
						!args.some(value => value.startsWith("next_release_record=")), invalid);
					targetGuard();
					return command("kubectl", args, input);
				},
			});
		confirm();
		return { status: 0, stdout: "" };
	} catch (error) {
		const code = localFailure ?? (error instanceof Error ? error.message : "");
		return { status: 1, stdout: "", errorCode: /^SINGLE_AGENT_RELEASE_[A-Z_]+$/u.test(code) ? code : invalid };
	}
}

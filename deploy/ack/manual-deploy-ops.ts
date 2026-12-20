import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadPreviewLane } from "./preview-installation.ts";
import { skillPolicyPath } from "./preview-skill-hub.ts";
import { isPreviewSlot } from "./preview-slot.ts";

// Protected target checks from workflow Spec §10.3. The lane supplies the actual values.
const productionNamespace = "agent-infra";
const productionHistoryNamespace = "agent-infra-helm-history";
const scannerDescription = `
const { createScanner } = await import("/app/deployment/skill-scanner.mjs");
process.stdout.write(JSON.stringify(await createScanner().describe()));
`;
const identityFields = ["scannerId", "policyRevision", "maximumReceiptAgeMs"] as const;

class OperationError extends Error {
	readonly status: number;

	constructor(message: string, status = 2) {
		super(message);
		this.status = status;
	}
}

function parseObject(text: string, error: OperationError): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch { /* Report a fixed error without the JSON input. */ }
	throw error;
}

function readTarget(root: string, environment: string, kubeconfig: string, historyOverride: string | undefined) {
	const invalid = new OperationError("MANUAL_DEPLOY_TARGET_INVALID");
	const slot = isPreviewSlot(environment) ? environment : undefined;
	let lane: Record<string, unknown>;
	try {
		if (!statSync(join(root, `values-${environment}.yaml`)).isFile()) throw invalid;
		lane = slot ? loadPreviewLane({ laneRoot: root, id: slot, kubeconfig }) :
			parseObject(readFileSync(join(root, "environments", environment, "lane.json"), "utf8"), invalid);
	} catch { throw invalid; }
	const { namespace, release, cluster, helmHistoryNamespace, environment: declared } = lane;
	const uid = (cluster as { kubeSystemUid?: unknown } | undefined)?.kubeSystemUid;
	if (typeof namespace !== "string" || typeof release !== "string" || typeof uid !== "string" || !uid.trim() ||
		(declared !== undefined && declared !== environment) ||
		(!slot && (namespace !== productionNamespace || release !== productionNamespace))) throw invalid;

	const allowedHistory = (location: unknown): location is string =>
		location === namespace || (!slot && location === productionHistoryNamespace);
	const configured = helmHistoryNamespace === undefined ? namespace : helmHistoryNamespace;
	const history = slot ? configured : historyOverride ?? configured;
	if (!allowedHistory(configured) || !allowedHistory(history))
		throw new OperationError("MANUAL_DEPLOY_HISTORY_NAMESPACE_INVALID");

	return { namespace, release, history, clusterUid: uid, environment };
}

function commandStatus(result: ReturnType<typeof spawnSync>) {
	return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1);
}

function commandClients(kubeconfig: string) {
	const environment = { ...process.env };
	delete environment.ACTIONS_RESULTS_URL;
	delete environment.ACTIONS_RUNTIME_TOKEN;
	delete environment.ACTIONS_RUNTIME_URL;
	const kubectl = (args: string[], diagnostic: string, status?: number) => {
		const result = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], {
			env: environment, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0 || result.error)
			throw new OperationError(diagnostic, status ?? commandStatus(result));
		return result.stdout.trimEnd();
	};
	const helm = (args: string[], inherit: boolean) => spawnSync("helm", ["--kubeconfig", kubeconfig, ...args], {
		env: environment, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
		stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
	});
	return { kubectl, helm };
}

type Target = ReturnType<typeof readTarget>;
type Clients = ReturnType<typeof commandClients>;

function guardCluster({ clusterUid, namespace, release, history }: Target, { kubectl, helm }: Clients) {
	const code = "MANUAL_DEPLOY_CLUSTER_MISMATCH";
	if (kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"], code, 2) !== clusterUid)
		throw new OperationError(code);
	if (history === namespace) return;
	const result = helm(["history", release, "-n", history, "--max", "10", "-o", "json"], false);
	try {
		const rows: unknown = result.status === 0 && !result.error && JSON.parse(result.stdout);
		if (Array.isArray(rows) && rows.some(row => Number.isSafeInteger(row?.revision) && row.revision > 0 && row.status === "deployed")) return;
	} catch { /* Helm diagnostics and history stay private. */ }
	throw new OperationError("MANUAL_DEPLOY_HISTORY_UNREADABLE");
}

function guardInstallation(root: string, { namespace, environment }: Target, kubectl: Clients["kubectl"]) {
	const error = new OperationError("MANUAL_DEPLOY_INSTALLATION_MISMATCH");
	const live = parseObject(kubectl(["get", "namespace", namespace, "-o", "json"], error.message, 2), error);
	const { uid, labels } = (live.metadata ?? {}) as { uid?: unknown; labels?: Record<string, unknown> };
	let installation: Record<string, unknown>;
	try {
		installation = parseObject(readFileSync(join(root, ".secrets", environment, "material/installation.json"), "utf8"), error);
	} catch { throw error; }
	if (typeof uid !== "string" || !uid || installation.namespaceUid !== uid ||
		typeof installation.installationId !== "string" || !installation.installationId ||
		labels?.["agent-infra.agora.io/environment"] !== environment ||
		labels?.["agent-infra.agora.io/bootstrap-id"] !== installation.installationId) throw error;
}

function readScannerPolicy(environmentRoot: string) {
	const invalid = new OperationError("MANUAL_SCANNER_POLICY_INVALID", 1);
	try {
		const path = realpathSync(join(environmentRoot, skillPolicyPath));
		if (!path.startsWith(environmentRoot + sep)) throw invalid;
		const stat = statSync(path);
		if (!stat.isFile()) throw invalid;
		return { path, stat, bytes: readFileSync(path) };
	} catch { throw invalid; }
}

function refreshScanner(root: string, target: Target, { kubectl }: Clients) {
	guardInstallation(root, target, kubectl);
	const { namespace, environment } = target;
	const pod = kubectl(["-n", namespace, "get", "pods", "-l", "app.kubernetes.io/component=platform-api",
		"--field-selector=status.phase=Running", "-o", "jsonpath={.items[0].metadata.name}"], "MANUAL_SCANNER_POD_READ_FAILED");
	if (!/^[a-z0-9](?:[-.a-z0-9]{0,251}[a-z0-9])?$/u.test(pod)) throw new OperationError("MANUAL_SCANNER_POD_UNAVAILABLE");
	const text = kubectl(["-n", namespace, "exec", pod, "-c", "platform-api", "--", "node", "--input-type=module", "-e", scannerDescription],
		"MANUAL_SCANNER_DESCRIBE_FAILED", 2);
	const invalid = new OperationError("MANUAL_SCANNER_DESCRIPTION_INVALID", 1);
	const description = parseObject(text, invalid);
	const { scannerId, policyRevision, maximumReceiptAgeMs, engineVersion, rulesetDigest } = description;
	if (typeof scannerId !== "string" || !scannerId || typeof policyRevision !== "string" || !policyRevision ||
		typeof maximumReceiptAgeMs !== "number" || !Number.isSafeInteger(maximumReceiptAgeMs) || maximumReceiptAgeMs <= 0 ||
		typeof engineVersion !== "string" || !engineVersion.trim() ||
		typeof rulesetDigest !== "string" || !/^[a-f0-9]{64}$/u.test(rulesetDigest)) throw invalid;

	const environmentRoot = join(root, ".secrets", environment);
	const { path, stat, bytes: previous } = readScannerPolicy(environmentRoot);
	const policy = parseObject(previous.toString("utf8"), new OperationError("MANUAL_SCANNER_POLICY_INVALID", 1));
	for (const field of identityFields) {
		if (description[field] !== policy[field]) throw new OperationError(`MANUAL_SCANNER_POLICY_MISMATCH ${field}`, 1);
	}
	if (engineVersion === policy.engineVersion && rulesetDigest === policy.rulesetDigest) {
		console.log("Skill admission policy matches the running scanner.");
		return;
	}

	const temporaryDirectory = mkdtempSync(join(dirname(path), ".scanner-policy-"));
	const temporary = join(temporaryDirectory, "policy.json");
	try {
		writeFileSync(temporary, `${JSON.stringify({ ...policy, engineVersion, rulesetDigest })}\n`, { mode: 0o600, flag: "wx" });
		chmodSync(temporary, stat.mode & 0o777);
		const current = readScannerPolicy(environmentRoot);
		if (current.path !== path || current.stat.dev !== stat.dev || current.stat.ino !== stat.ino ||
			current.stat.mode !== stat.mode || !current.bytes.equals(previous))
			throw new OperationError("MANUAL_SCANNER_POLICY_CHANGED", 1);
		renameSync(temporary, path);
	} finally {
		rmSync(temporaryDirectory, { recursive: true, force: true });
	}
	console.log("Updated the scanner engine and ruleset in the Skill admission policy. Commit the change, then deploy.");
}

function main() {
	const [command, ...args] = process.argv.slice(2);
	if (command !== "test" && command !== "scanner") throw new OperationError("MANUAL_DEPLOY_COMMAND_REQUIRED");
	const { values } = parseArgs({ args, options: { "deployment-root": { type: "string" }, env: { type: "string" } } });
	const { env } = values;
	if (!values["deployment-root"] || (env !== "prod" && !isPreviewSlot(env)))
		throw new OperationError("MANUAL_DEPLOY_TARGET_REQUIRED");
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
	if (!kubeconfig) throw new OperationError("MANUAL_DEPLOY_KUBECONFIG_REQUIRED");
	const root = realpathSync(values["deployment-root"]);
	const target = readTarget(root, env, kubeconfig, process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE);
	const clients = commandClients(kubeconfig);
	guardCluster(target, clients);
	if (command === "scanner") {
		refreshScanner(root, target, clients);
	} else {
		const result = clients.helm(["test", target.release, "-n", target.history, "--timeout", "5m"], true);
		if (result.error) throw new OperationError("MANUAL_HELM_TEST_UNAVAILABLE", 1);
		process.exitCode = commandStatus(result);
	}
}

if (import.meta.main) {
	try { main(); }
	catch (error) {
		process.stderr.write(`${error instanceof OperationError ? error.message : "MANUAL_DEPLOY_OPERATION_FAILED"}\n`);
		process.exitCode = error instanceof OperationError ? error.status : 1;
	}
}

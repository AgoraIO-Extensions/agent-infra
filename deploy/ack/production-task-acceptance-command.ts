import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { privateJson } from "./private-input.ts";
import { sourceTaskRun, taskTemplates } from "./task-acceptance-evidence.ts";
import { runProductionTaskAcceptance } from "./task-acceptance.ts";

const namespace = "agent-infra";
const historyNamespace = "agent-infra-helm-history";
const repository = "AgoraIO-Extensions/agent-infra";
const publishedPrefix = "ghcr.io/agoraio-extensions/agent-infra";
const logStorage = {
	current: "agent-infra-deploy-logs", legacy: "agent-infra-deployer",
	owner: "production-deployer", role: "deploy-executor-logs",
};
type TaskOptions = Parameters<typeof runProductionTaskAcceptance>[0];
type RecordInput = Record<string, unknown>;

const reject = (code: string): never => { throw new Error(code); };
const json = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const object = (value: unknown): RecordInput | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordInput : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const absolute = (value: string | undefined): value is string => !!value && isAbsolute(value);

const guardErrors = new Set([
	"TASK_ACCEPTANCE_TARGET_INVALID", "TASK_ACCEPTANCE_CLUSTER_MISMATCH",
	"TASK_ACCEPTANCE_HISTORY_UNAVAILABLE", "TASK_ACCEPTANCE_INSTALLATION_MISMATCH",
]);
const taskErrors = new Set([
	"TASK_ACCEPTANCE_INPUT_INVALID", "TASK_ACCEPTANCE_RELEASE_INVALID",
	"TASK_ACCEPTANCE_RELEASE_UNAVAILABLE", "TASK_ACCEPTANCE_RELEASE_MISMATCH",
	"OIDC_ACCEPTANCE_EVIDENCE_MISMATCH", "TASK_ACCEPTANCE_ORIGINAL_RECEIPT_REQUIRED",
	"TASK_ACCEPTANCE_ORIGINAL_COMMAND_INVALID", "TASK_ACCEPTANCE_INTERNAL_REGISTRY_REQUIRED",
	"IMAGE_PULL_PREFIX_INVALID", "IMAGE_REPOSITORY_NOT_PUBLISHED", "TASK_ACCEPTANCE_RELEASE_IMAGE_MISMATCH",
	"TASK_ACCEPTANCE_OWNER_UNAVAILABLE", "TASK_ACCEPTANCE_ORIGINAL_RUN_INVALID",
	"TASK_ACCEPTANCE_READBACK_INPUT_INVALID", "TASK_ACCEPTANCE_PROVISION_INPUT_INVALID",
	"TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED",
	"TASK_ACCEPTANCE_LOG_STORAGE_UNAVAILABLE", "TASK_ACCEPTANCE_ORIGINAL_RECEIPT_UNAVAILABLE",
	"TASK_ACCEPTANCE_ORIGINAL_RELEASE_MISMATCH", "TASK_ACCEPTANCE_ORIGINAL_ADMISSION_MISMATCH",
	"TASK_ACCEPTANCE_RECEIPT_UNAVAILABLE",
]);

function target(root: string, override: string | undefined) {
	const invalid = "TASK_ACCEPTANCE_TARGET_INVALID";
	try {
		if (!isAbsolute(root) || !statSync(join(root, "values-prod.yaml")).isFile()) return reject(invalid);
		const lane = object(json(join(root, "environments/prod/lane.json")));
		const configured = lane?.helmHistoryNamespace === undefined ? namespace : lane.helmHistoryNamespace;
		const history = override ?? configured;
		const allowed = (value: unknown): value is string => value === namespace || value === historyNamespace;
		const clusterUid = object(lane?.cluster)?.kubeSystemUid;
		if (lane?.namespace !== namespace || lane.release !== namespace || !allowed(configured) ||
			!allowed(history) || !text(clusterUid) || !clusterUid.trim()) return reject(invalid);
		const pullPrefix = object(lane.images)?.pullPrefix;
		return { namespace, release: namespace, helmHistoryNamespace: history, clusterUid,
			images: { pullPrefix: typeof pullPrefix === "string" ? pullPrefix : undefined }, publishedPrefix, logStorage };
	} catch { return reject(invalid); }
}

function guardTarget(root: string, lane: ReturnType<typeof target>, run: (tool: string, args: string[]) => string, kubeconfig: string) {
	const kube = (...args: string[]) => run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args]);
	try {
		if (kube("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}").trimEnd() !== lane.clusterUid)
			throw new Error();
	} catch { reject("TASK_ACCEPTANCE_CLUSTER_MISMATCH"); }
	if (lane.helmHistoryNamespace !== lane.namespace) {
		try {
			const rows = JSON.parse(run("helm", ["--kubeconfig", kubeconfig, "history", lane.release,
				"-n", lane.helmHistoryNamespace, "--max", "10", "-o", "json"]));
			if (!Array.isArray(rows) || !rows.some(row => Number.isSafeInteger(row?.revision) && row.revision > 0 && row.status === "deployed"))
				throw new Error();
		} catch { reject("TASK_ACCEPTANCE_HISTORY_UNAVAILABLE"); }
	}
	try {
		const { metadata } = JSON.parse(kube("get", "namespace", lane.namespace, "-o", "json"));
		const installation = object(json(join(root, ".secrets/prod/material/installation.json")));
		if (!text(installation?.namespaceUid) || !text(installation?.installationId) ||
			metadata?.uid !== installation.namespaceUid || metadata.labels?.["agent-infra.agora.io/environment"] !== "prod" ||
			metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== installation.installationId)
			throw new Error();
	} catch { reject("TASK_ACCEPTANCE_INSTALLATION_MISMATCH"); }
}

async function selectedRelease(file: string | undefined) {
	const invalid = "TASK_ACCEPTANCE_RELEASE_INVALID";
	const publication = absolute(file) ? object(await privateJson(file).catch(() => undefined)) : undefined;
	const source = object(publication?.source);
	const manifest = object(object(publication?.manifests)?.["templates-amd64"]);
	const images = object(manifest?.images);
	const version = publication?.version ?? null;
	const sha = source?.sha;
	if (!publication || source?.repository !== repository || source.previewSlot !== undefined ||
		typeof sha !== "string" || !/^[0-9a-f]{40}$/u.test(sha) ||
		(version !== null && !text(version)) || manifest?.commitSha !== sha || manifest.platform !== "linux/amd64" ||
		!images || Object.keys(images).length !== taskTemplates.length) return reject(invalid);
	const templates: TaskOptions["release"]["templates"] = {};
	for (const id of taskTemplates) {
		const image = object(images[id]);
		if (image?.repository !== `${publishedPrefix}/agent-runtime-${id}` ||
			typeof image.digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(image.digest)) return reject(invalid);
		templates[id] = { repository: image.repository, digest: image.digest };
	}
	return { release: { sourceSha: sha, version, templates }, publication };
}

function privateReceiptFile(state: string) {
	try {
		const directory = join(state, "acceptance");
		mkdirSync(directory, { mode: 0o700, recursive: true });
		const stat = lstatSync(directory);
		if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error();
		return join(mkdtempSync(join(directory, "prod-task-")), "receipt.json");
	} catch { return reject("TASK_ACCEPTANCE_RECEIPT_UNAVAILABLE"); }
}

async function runCommand(root: string, env: NodeJS.ProcessEnv) {
	const {
		AGENT_INFRA_KUBECONFIG: kubeconfig, AGENT_INFRA_STATE_DIR: state, AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_TASK_ACCEPTANCE_FILE: inputFile, AGENT_INFRA_HELM_HISTORY_NAMESPACE: history,
		PRODUCTION_DEPLOY_IDENTITY: identity, DEPLOY_COMMAND: deployCommand,
	} = env;
	if (!absolute(kubeconfig)) return reject("TASK_ACCEPTANCE_TARGET_INVALID");
	const lane = target(root, history);
	const childEnv = { ...env };
	delete childEnv.ACTIONS_RESULTS_URL;
	delete childEnv.ACTIONS_RUNTIME_TOKEN;
	delete childEnv.ACTIONS_RUNTIME_URL;
	const command = (tool: string, args: string[], timeout = 30_000) =>
		execFileSync(tool, args, { env: childEnv, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"] });
	guardTarget(root, lane, command, kubeconfig);
	if (!absolute(state)) return reject("TASK_ACCEPTANCE_INPUT_INVALID");
	const run = { run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
	const revision = Number(env.AGENT_INFRA_ACCEPTANCE_REVISION);
	if (!sourceTaskRun(run) || !Number.isSafeInteger(revision) || revision < 1) return reject("TASK_ACCEPTANCE_RELEASE_INVALID");
	const { release, publication } = await selectedRelease(releaseFile);
	const file = privateReceiptFile(state);
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	try {
		let attestation: unknown;
		try { attestation = json(join(root, "environments/prod/oidc-acceptance.json")); }
		catch { /* The deployed OIDC validator reports the failed receipt. */ }
		const input = absolute(inputFile) ? object(await privateJson(inputFile).catch(() => undefined)) : undefined;
		const receipt = await runProductionTaskAcceptance({
			run, revision, lane, release, selectedPublication: publication, attestation,
			input: input as TaskOptions["input"], inputFile: inputFile ?? "", kubeconfig, identity,
			deployCommand: deployCommand ?? "", signal: controller.signal,
			helm: args => command("helm", args),
			kubectl: args => command("kubectl", args, 25_000),
			writeReceipt: receipt => {
				if (controller.signal.aborted) receipt.passed = false;
				const line = JSON.stringify(receipt);
				try { writeFileSync(file, line + "\n", { mode: 0o600, flag: "wx" }); }
				catch { reject("TASK_ACCEPTANCE_RECEIPT_UNAVAILABLE"); }
				process.stdout.write(line + "\nreceipt: " + file + "\n");
			},
		});
		return receipt.passed ? 0 : 1;
	} finally {
		process.off("SIGTERM", stop);
		process.off("SIGINT", stop);
	}
}

if (import.meta.main) {
	try {
		let root: string;
		try {
			const { values } = parseArgs({ options: { "deployment-root": { type: "string" }, env: { type: "string" } } });
			if (!absolute(values["deployment-root"]) || values.env !== "prod") throw new Error();
			root = values["deployment-root"];
		} catch { root = reject("TASK_ACCEPTANCE_TARGET_INVALID"); }
		process.exitCode = await runCommand(root, process.env);
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		if (guardErrors.has(code)) {
			process.stderr.write(code + "\n");
			process.exitCode = 2;
		} else {
			const cause = taskErrors.has(code) ? code : "Error";
			process.stderr.write("TASK_ACCEPTANCE_FAILED\ncause: " + cause + "\n");
			process.exitCode = 1;
		}
	}
}

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareRollback } from "./deploy-rollback-preflight.ts";
import { verifyPreviewRollbackSource } from "./preview-rollback-source.ts";
import { runPreviewSingleAgentRollback } from "./preview-single-agent-rollback.ts";
import { previewNamespace } from "./preview-slot.ts";
import { readRegular } from "./single-agent-input.ts";

type ProductionAgent = typeof import("./production-single-agent.ts");
type Target = {
	environment: string;
	release: string;
	namespace: string;
	helmHistoryNamespace?: string;
	productionHosts: readonly string[];
	clusterUid: string;
	installation: { namespaceUid: string; installationId: string };
	deploymentRoot: string;
	chart: string;
	kubeconfig: string;
	scopedNetworkReadback?: boolean;
	approval?: { deploymentCommit: string; fromRevision?: string };
};
type Command = "helm" | "kubectl" | "node";
type CommandOptions = { env?: NodeJS.ProcessEnv; artifact?: true };
type CommandResult = { status: number; stdout: string };
type Operations = {
	/** Bind the subprocess to the protected identity and keep diagnostics private. */
	run: (command: Command, args: string[], options?: CommandOptions) => CommandResult;
	confirm: () => boolean;
	/** Protected dispatch metadata, separate from the candidate and deployment source. */
	executorEnvironment?: NodeJS.ProcessEnv;
	/** Keep the adapter's stdin and captured output separate from the rollback command log. */
	singleAgentStart?: NonNullable<Parameters<typeof runPreviewSingleAgentRollback>[2]>;
	/** A managed production caller supplies source verification and its private transport. */
	productionSingleAgent?: {
		/** Recheck the original dispatch source. If provided, verify the exact compatibility SQL input. */
		confirmSource: (sql?: string) => void;
		start: Parameters<ProductionAgent["runProductionSingleAgent"]>[2];
	};
};

export class RollbackError extends Error {
	readonly exitCode: number;
	constructor(code: string, exitCode = 2, options?: ErrorOptions) {
		super(code, options);
		this.exitCode = exitCode;
	}
}

function checkKubeconfig<T>(read: () => T, preview: boolean): T {
	try { return read(); }
	catch {
		throw new RollbackError(preview ? "DEPLOY_ROLLBACK_PREVIEW_KUBECONFIG_UNVERIFIED" : "DEPLOY_ROLLBACK_PRODUCTION_KUBECONFIG_UNVERIFIED");
	}
}

const withoutTrailingNewlines = (text: string) => text.replace(/\n+$/u, "");

type HistoryRow = { revision?: unknown; status?: unknown };

function readProductionHistory(text: string): HistoryRow[] | undefined {
	try {
		const rows: unknown = JSON.parse(text);
		if (Array.isArray(rows) && rows.length > 0 &&
			rows.every(row => row && typeof row === "object" && !Array.isArray(row))) return rows;
	} catch { /* Exclude the private Helm response from the error. */ }
	return undefined;
}

function requireRetainedProductionHistory(text: string, targetRevision: string, expected: HistoryRow) {
	const rows = readProductionHistory(text);
	const current = rows?.at(-1);
	// The real adapter rejects malformed history and preserves the phase-specific failure.
	if (!rows || !current || typeof current.revision !== "number" || !Number.isSafeInteger(current.revision) ||
		current.revision < 1 || typeof current.status !== "string") return;
	if (current.revision !== expected.revision || current.status !== expected.status)
		throw new RollbackError("DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED");
	const retained = rows.find(row => String(row.revision) === targetRevision);
	if (!retained) throw new RollbackError("DEPLOY_ROLLBACK_TARGET_NOT_RETAINED");
	if (retained.status !== "deployed" && retained.status !== "superseded")
		throw new RollbackError("DEPLOY_ROLLBACK_TARGET_STATUS_INVALID");
}

const productionSourceError = () => new RollbackError("DEPLOY_ROLLBACK_PRODUCTION_EXECUTOR_UNVERIFIED");

function loadProductionAgent(): ProductionAgent["runProductionSingleAgent"] {
	try {
		// The p1 dispatch archive does not carry this production-only dependency.
		const module: ProductionAgent = createRequire(import.meta.url)("./production-single-agent.ts");
		if (typeof module.runProductionSingleAgent === "function") return module.runProductionSingleAgent;
	} catch { /* Report an unavailable protected module without exposing its path. */ }
	throw productionSourceError();
}

/** Check or execute one rollback against an already bound installation and source. */
export function deployRollback(target: Target, args: readonly string[], io: Operations) {
	const { environment, release, namespace, helmHistoryNamespace = namespace, kubeconfig } = target;
	const preview = environment === "p1";
	const suppliedProductionAgent = environment === "prod" ? io.productionSingleAgent : undefined;
	const productionAgent = suppliedProductionAgent === undefined ? undefined : {
		confirmSource: suppliedProductionAgent?.confirmSource,
		start: suppliedProductionAgent?.start,
	};
	if (productionAgent && (typeof productionAgent.confirmSource !== "function" ||
		typeof productionAgent.start !== "function")) throw productionSourceError();
	const confirmProductionSource = (input?: string) => {
		try { productionAgent?.confirmSource(input); }
		catch { throw productionSourceError(); }
	};
	if (preview && (namespace !== previewNamespace("p1") || helmHistoryNamespace !== namespace))
		throw new RollbackError("DEPLOY_ROLLBACK_PREVIEW_TARGET_INVALID");
	const sourceError = (cause: unknown) => new RollbackError("DEPLOY_ROLLBACK_PREVIEW_EXECUTOR_UNVERIFIED", 2, { cause });
	const protectedSource = <T>(verify: () => T) => {
		try { return verify(); }
		catch (cause) { throw sourceError(cause); }
	};
	const source = preview
		? protectedSource(() => verifyPreviewRollbackSource(target.chart, io.executorEnvironment ?? process.env))
		: undefined;
	if (source) target = { ...target, installation: { ...target.installation }, approval: target.approval && { ...target.approval } };
	if (productionAgent) target = { ...target, approval: target.approval && { ...target.approval } };
	const { installation } = target;
	const chart = source?.chart ?? target.chart;
	const boundKubeconfig = (source || productionAgent) && checkKubeconfig(() => readRegular(kubeconfig, true), preview);
	const confirmKubeconfig = () => { if (boundKubeconfig) checkKubeconfig(boundKubeconfig.confirm, preview); };
	confirmProductionSource();
	const run: Operations["run"] = (...request) => {
		confirmKubeconfig();
		return io.run(...request);
	};
	const location = ["-n", helmHistoryNamespace];
	const helm = (...args: string[]) => run("helm", ["--kubeconfig", kubeconfig, ...args]);
	const kubectl = (...args: string[]) => run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args]);
	const env = {
		AGENT_INFRA_KUBECONFIG: kubeconfig,
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: helmHistoryNamespace,
	};
	const script = (name: string) => join(target.deploymentRoot, "scripts", name);
	const node = (args: string[], overrides?: NodeJS.ProcessEnv, artifact?: true) =>
		run("node", args, { env: { ...env, ...overrides }, ...(artifact && { artifact }) });
	const required = (result: CommandResult, code: string, preserveStatus = false) => {
		if (result.status !== 0) throw new RollbackError(code, preserveStatus ? result.status : 2);
		return result.stdout;
	};
	const guardTarget = () => {
		const uid = required(kubectl("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"), "DEPLOY_ROLLBACK_CLUSTER_UNVERIFIED");
		if (!target.clusterUid || withoutTrailingNewlines(uid) !== target.clusterUid)
			throw new RollbackError("DEPLOY_ROLLBACK_CLUSTER_UNVERIFIED");
		if (helmHistoryNamespace !== namespace) {
			const history = required(helm("history", release, ...location, "--max", "10", "-o", "json"), "DEPLOY_ROLLBACK_HISTORY_UNVERIFIED");
			try {
				const rows = JSON.parse(history);
				if (!Array.isArray(rows) || !rows.some(row => Number.isSafeInteger(row.revision) && row.revision > 0 && row.status === "deployed"))
					throw new Error();
			} catch { throw new RollbackError("DEPLOY_ROLLBACK_HISTORY_UNVERIFIED"); }
		}
		const live = required(kubectl("get", "namespace", namespace, "-o", "json"), "DEPLOY_ROLLBACK_NAMESPACE_UNREADABLE");
		try {
			const { metadata } = JSON.parse(live);
			if (!installation.namespaceUid || !installation.installationId || metadata.uid !== installation.namespaceUid ||
				metadata.labels?.["agent-infra.agora.io/environment"] !== environment ||
				metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== installation.installationId) throw new Error();
		} catch { throw new RollbackError("DEPLOY_ROLLBACK_INSTALLATION_UNVERIFIED"); }
		return undefined;
	};
	const protectedEntry = (name: string) => {
		const file = join(chart, "..", name);
		try {
			if (resolve(chart) !== resolve(target.deploymentRoot) && statSync(file).isFile()) return file;
		} catch { /* Report the missing protected entry without its path. */ }
		throw new RollbackError("DEPLOY_ROLLBACK_PUBLICATION_ENTRY_UNAVAILABLE");
	};
	const work = mkdtempSync(join(tmpdir(), "agent-infra-rollback-"));
	const stage = (name: string, content: string) => {
		const file = join(work, name);
		writeFileSync(file, content, { flag: "wx", mode: 0o600 });
		return file;
	};
	const previewState = (phase: "changing" | "reconcile", version?: string) =>
		node([join(chart, "../preview-slot-writer.ts"), phase, namespace, release, ...(version ? [version] : [])],
			{ AGENT_INFRA_PREVIEW_NAMESPACE_UID: installation.namespaceUid });
	let previewVersion: string | undefined;
	let completed = false;
	try {
		let originalHistory = "";
		const selected = prepareRollback({ ...target, preview }, args, {
			helm(...args) {
				const result = helm(...args);
				if (productionAgent && args[0] === "history" && result.status === 0) originalHistory = result.stdout;
				return result;
			},
			kubectl, guardTarget,
			confirm: () => {
				if (!io.confirm()) throw new RollbackError("DEPLOY_ROLLBACK_NOT_CONFIRMED");
				if (productionAgent) confirmKubeconfig();
			},
			beginPreviewChange: () => {
				const version = withoutTrailingNewlines(required(previewState("changing"), "DEPLOY_ROLLBACK_PREVIEW_MARK_FAILED"));
				if (!version) throw new RollbackError("DEPLOY_ROLLBACK_PREVIEW_MARK_FAILED");
				previewVersion = version;
			},
		});
		const { targetRevision, currentRevision, checkOnly } = selected;
		if (productionAgent && !checkOnly &&
			(!target.approval?.fromRevision || !/^[a-f0-9]{40}$/u.test(target.approval.deploymentCommit)))
			throw new RollbackError("DEPLOY_ROLLBACK_APPROVAL_CHANGED");
		const candidate = stage("target.yaml", selected.targetManifest);
		const peer = stage("current.yaml", selected.currentManifest);
		required(node([script("networkpolicy-gate.mjs"), "--env", environment, "--rendered", candidate,
			"--kubeconfig", kubeconfig, "--rollout", "rollback", "--atomic-peer", peer],
			{ ACK_NETWORK_MOUNTS_DIRECTION: "rollback" }, environment === "prod" && target.scopedNetworkReadback ? true : undefined),
		"DEPLOY_ROLLBACK_NETWORK_REJECTED");
		const singleAgent = (phase: "rollback-check" | "rollback", code: string) => {
			if (productionAgent) {
				confirmProductionSource();
				confirmKubeconfig();
				const runProductionAgent = loadProductionAgent();
				const originalCurrent = readProductionHistory(originalHistory)?.at(-1);
				if (!originalCurrent) throw new RollbackError("DEPLOY_ROLLBACK_HISTORY_INVALID");
				let protectionFailure: unknown;
				const protect = (verify: () => void) => {
					try { verify(); }
					catch (error) { protectionFailure = error; throw error; }
				};
				const result = runProductionAgent({
					root: target.deploymentRoot, release, namespace, helmHistoryNamespace, kubeconfig,
				}, { phase, revision: targetRevision }, (tool, args, input) => {
					protect(() => {
						confirmProductionSource(input);
						confirmKubeconfig();
					});
					const response = productionAgent.start(tool, args, input);
					if (tool === "helm" && args[2] === "history" && response.status === 0)
						protect(() => requireRetainedProductionHistory(response.stdout, targetRevision, originalCurrent));
					return response;
				});
				if (protectionFailure) throw protectionFailure;
				if (result.status !== 0) throw new RollbackError(code, result.status, { cause: new Error(result.errorCode) });
				confirmKubeconfig();
				confirmProductionSource();
				return;
			}
			if (!source) {
				required(node([script("single-agent-release-deploy.mjs"), environment, phase, targetRevision]), code, true);
				return;
			}
			protectedSource(source.confirm);
			confirmKubeconfig();
			let protectionFailure: unknown;
			const result = runPreviewSingleAgentRollback(target, { phase, revision: targetRevision }, (command, args, options) => {
				try {
					const { input } = options;
					if (input !== undefined) protectedSource(() => source.confirmSql(input));
					confirmKubeconfig();
				} catch (error) {
					protectionFailure = error;
					throw error;
				}
				return io.singleAgentStart ? io.singleAgentStart(command, args, options) : spawnSync(command, args, options);
			});
			if (protectionFailure) throw protectionFailure;
			if (result.status !== 0) throw new RollbackError(code, result.status, { cause: new Error(result.errorCode) });
			confirmKubeconfig();
		};
		singleAgent("rollback-check", "DEPLOY_ROLLBACK_AGENT_CHECK_FAILED");
		const currentValues = stage("current-values.json", required(helm("get", "values", release, ...location, "-o", "json"), "DEPLOY_ROLLBACK_CURRENT_VALUES_UNREADABLE", true));
		const targetValues = stage("rollback-values.json", required(helm("get", "values", release, ...location, "--revision", targetRevision, "-o", "json"), "DEPLOY_ROLLBACK_TARGET_VALUES_UNREADABLE", true));
		const plan = withoutTrailingNewlines(required(node([protectedEntry("template-publication-deploy.ts"), currentValues, targetValues, "rollback"]), "DEPLOY_ROLLBACK_PUBLICATION_PLAN_FAILED", true));
		if (plan !== "[]")
			required(node([protectedEntry("template-publication-run.ts"), "check", kubeconfig, helmHistoryNamespace, plan, candidate]), "DEPLOY_ROLLBACK_PUBLICATION_CHECK_FAILED");
		if (!checkOnly) {
			if (target.approval) {
				const from = String(currentRevision);
				if ((target.approval.fromRevision ?? from) !== from) throw new RollbackError("DEPLOY_ROLLBACK_APPROVED_REVISION_CHANGED");
				required(node([script("deploy-gate.mjs"), "--env", environment, "--rollback-from", from],
					{ PLANNED_HELM_COMMIT: target.approval.deploymentCommit }), "DEPLOY_ROLLBACK_APPROVAL_CHANGED");
				confirmKubeconfig();
			}
			singleAgent("rollback", "DEPLOY_ROLLBACK_AGENT_REVOKE_FAILED");
			required(helm("rollback", release, targetRevision, ...location, "--wait", "--timeout", "15m", "--history-max", "10"), "DEPLOY_ROLLBACK_HELM_FAILED", true);
			required(helm("test", release, ...location, "--timeout", "5m"), "DEPLOY_ROLLBACK_HELM_TEST_FAILED", true);
		}
		completed = true;
		return { checkOnly, targetRevision, currentRevision };
	} finally {
		let failed = !completed;
		try {
			if (previewVersion) {
				try { required(previewState("reconcile", previewVersion), "DEPLOY_ROLLBACK_PREVIEW_RECONCILE_FAILED", true); }
				catch (error) {
					failed = true;
					if (completed) throw error;
				}
			}
		} finally {
			try { rmSync(work, { recursive: true, force: true }); }
			catch (error) { if ((!preview && !productionAgent) || !failed) throw error; }
		}
	}
}

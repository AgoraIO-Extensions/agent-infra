import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPreviewSlot, matchesInstalledPreviewSlot, previewNamespace } from "./preview-slot.ts";

type Options = {
	deploymentRoot: string;
	environment: string;
	kubeconfig: string;
	/** The production Task command keeps its existing history selection override. */
	productionHistoryNamespace?: string;
};

type FailureCode = "ACCEPTANCE_TARGET_INVALID" | "ACCEPTANCE_CLUSTER_MISMATCH" |
	"ACCEPTANCE_HISTORY_UNAVAILABLE" | "ACCEPTANCE_INSTALLATION_MISMATCH";

export class AcceptanceTargetError extends Error {
	constructor(code: FailureCode) { super(code); }
}

const release = "agent-infra";
const productionHistory = "agent-infra-helm-history";
const environmentLabel = "agent-infra.agora.io/environment";
const installationLabel = "agent-infra.agora.io/bootstrap-id";
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
	? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function checked<T>(code: FailureCode, read: () => T): T {
	try { return read(); }
	catch { throw new AcceptanceTargetError(code); }
}

function configuredTarget({ deploymentRoot, environment, kubeconfig, productionHistoryNamespace }: Options) {
	if ((environment !== "prod" && !isPreviewSlot(environment)) ||
		!isAbsolute(deploymentRoot) || !isAbsolute(kubeconfig) || /[\r\n\0]/u.test(kubeconfig) ||
		!statSync(join(deploymentRoot, `values-${environment}.yaml`)).isFile()) throw new Error();

	const lane = object(json(join(deploymentRoot, "environments", environment, "lane.json")));
	const clusterUid = object(lane?.cluster)?.kubeSystemUid;
	if (!lane || lane.release !== release || !text(clusterUid) || !clusterUid.trim()) throw new Error();
	let namespace: string;
	let helmHistoryNamespace: string;
	if (environment === "prod") {
		namespace = release;
		const allowed = (value: unknown): value is string => value === namespace || value === productionHistory;
		const configured = lane.helmHistoryNamespace === undefined ? namespace : lane.helmHistoryNamespace;
		const history = productionHistoryNamespace ?? configured;
		if (lane.namespace !== namespace || (lane.environment !== undefined && lane.environment !== environment) ||
			!allowed(configured) || !allowed(history)) throw new Error();
		helmHistoryNamespace = history;
	} else {
		if (productionHistoryNamespace !== undefined ||
			!matchesInstalledPreviewSlot(lane.environment, environment)) throw new Error();
		namespace = previewNamespace(environment);
		if (lane.namespace !== namespace ||
			(lane.helmHistoryNamespace !== undefined && lane.helmHistoryNamespace !== namespace)) throw new Error();
		helmHistoryNamespace = namespace;
	}

	const pullPrefix = object(lane.images)?.pullPrefix;
	return { namespace, release, helmHistoryNamespace, clusterUid,
		images: { pullPrefix: typeof pullPrefix === "string" ? pullPrefix : undefined } };
}

/** Confirm the selected installation using the original read order, before any acceptance login or Task request. */
export function verifyAcceptanceTarget(options: Options, env: NodeJS.ProcessEnv = process.env) {
	const { deploymentRoot, environment, kubeconfig } = options;
	const target = checked("ACCEPTANCE_TARGET_INVALID", () => configuredTarget(options));
	const childEnv = { ...env };
	delete childEnv.ACTIONS_RESULTS_URL;
	delete childEnv.ACTIONS_RUNTIME_TOKEN;
	delete childEnv.ACTIONS_RUNTIME_URL;
	const run = (tool: string, args: string[]) => execFileSync(tool, ["--kubeconfig", kubeconfig, ...args], {
		env: childEnv, encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
	});
	const kube = (...args: string[]) => run("kubectl", ["--request-timeout=30s", ...args]);

	checked("ACCEPTANCE_CLUSTER_MISMATCH", () => {
		if (kube("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}").trimEnd() !== target.clusterUid)
			throw new Error();
	});
	if (target.helmHistoryNamespace !== target.namespace) {
		checked("ACCEPTANCE_HISTORY_UNAVAILABLE", () => {
			const rows = JSON.parse(run("helm", ["history", target.release, "-n", target.helmHistoryNamespace, "--max", "10", "-o", "json"]));
			if (!Array.isArray(rows) || !rows.some(row => Number.isSafeInteger(row?.revision) && row.revision > 0 && row.status === "deployed"))
				throw new Error();
		});
	}
	const installation = checked("ACCEPTANCE_INSTALLATION_MISMATCH", () => {
		const { metadata } = JSON.parse(kube("get", "namespace", target.namespace, "-o", "json"));
		const selected = object(json(join(deploymentRoot, ".secrets", environment, "material", "installation.json")));
		if (!text(selected?.namespaceUid) || !text(selected?.installationId) ||
			metadata?.uid !== selected.namespaceUid || metadata.labels?.[environmentLabel] !== environment ||
			metadata.labels?.[installationLabel] !== selected.installationId) throw new Error();
		return { namespaceUid: selected.namespaceUid, installationId: selected.installationId };
	});
	return { ...target, ...installation };
}

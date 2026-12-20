type DiffTarget = {
	release: string;
	namespace: string;
	helmHistoryNamespace: string;
	kubeSystemUid: string;
	chart: string;
	cutover: boolean;
	productionHosts: string[];
	checkImages: boolean;
};

type CommandResult = { status: number; stdout: string };
type DiffReads = {
	kubectl: (...args: string[]) => CommandResult;
	helm: (...args: string[]) => CommandResult;
	readInstallation: () => { installationId: string; namespaceUid: string };
	readEnvironmentValues: () => string;
	copyValues: () => { layers: string[]; hasMissingValidations: boolean } | undefined;
	supportsWorkloadNamespace: () => boolean;
	stageManifest: (rendered: string) => string;
	checkPlacement: (manifest: string) => boolean;
	checkStandardTemplateRegistry: (manifest: string) => boolean;
	checkImageRegistry: (manifest: string) => boolean;
};
type DiffResult = {
	exitCode: number;
	errorCode?: "DEPLOY_DIFF_CLUSTER_UNVERIFIED" | "DEPLOY_DIFF_PLUGIN_LIST_FAILED";
	message?: string;
};

function deployedHistory(result: CommandResult): boolean {
	if (result.status !== 0) return false;
	try {
		const rows = JSON.parse(result.stdout);
		return Array.isArray(rows) && rows.some(row =>
			Number.isSafeInteger(row.revision) && row.revision > 0 && row.status === "deployed");
	} catch {
		return false;
	}
}

function matchesInstallation(result: CommandResult, readInstallation: DiffReads["readInstallation"]): boolean {
	if (result.status !== 0) return false;
	try {
		const { metadata } = JSON.parse(result.stdout);
		const installation = readInstallation();
		return metadata.labels?.["agent-infra.agora.io/environment"] === "prod" &&
			metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === installation.installationId &&
			metadata.uid === installation.namespaceUid;
	} catch {
		return false;
	}
}

function hostsAllowed(target: DiffTarget, values: string): boolean {
	if (target.cutover) return true;
	const hosts = new Set(target.productionHosts);
	const used = values.matchAll(/^\s*(?:host|publicOrigin):\s*(?:https:\/\/)?([A-Za-z0-9.-]+)/gmu);
	return ![...used].some(([, host]) => hosts.has(host!));
}

function releaseHostsRetained(target: DiffTarget, ingress: CommandResult, values: string): boolean {
	if (ingress.status !== 0) return false;
	try {
		const served = JSON.parse(ingress.stdout).items
			.filter((item: { metadata: { annotations?: Record<string, string> } }) =>
				item.metadata.annotations?.["meta.helm.sh/release-name"] === target.release)
			.flatMap((item: { spec: { rules?: { host?: string }[] } }) => (item.spec.rules ?? []).map(rule => rule.host))
			.filter((host: string) => target.productionHosts.includes(host));
		const block = values.match(/^ingress:\n((?:[ \t]+.*\n|\n)*)/mu)?.[1] ?? "";
		const nextHost = block.match(/^[ \t]+host:\s*(\S+)/mu)?.[1];
		return served.every((host: string) => host === nextHost);
	} catch {
		return false;
	}
}

type UpgradeChecks = Pick<DiffReads, "helm"> & {
	stageAtomicManifest: (rendered: string) => string;
	checkNetwork: (
		manifest: string,
		direction: "upgrade" | "atomic-recovery",
		rollout: "check" | "deploy" | "rollback",
		atomicPeer?: string,
	) => boolean;
};
type GateReads = DiffReads & UpgradeChecks & { readGate: (manifest: string) => number };
type WriteReads = DiffReads & UpgradeChecks & { confirm: () => boolean; verifyCapacity: (manifest: string) => boolean };

type PendingDiffReads = GateReads & { pendingValues: (layers: string[]) => string | undefined };
type ReadyGateReads = GateReads & { checkPublication: (manifest: string) => number };
type Gate = { pending: true; reads: PendingDiffReads } | { pending: false; reads: ReadyGateReads };

function recoveryRevision(history: CommandResult): number | undefined {
	if (history.status !== 0) return;
	try {
		const rows: { revision: number; status: string }[] = JSON.parse(history.stdout);
		if (!Array.isArray(rows) || rows.length === 0 || rows.some(row =>
			!Number.isSafeInteger(row?.revision) || row.revision < 1 || typeof row.status !== "string")) return;
		return rows.reduce((latest, row) => row.status === "deployed" || row.status === "superseded"
			? Math.max(latest, row.revision) : latest, 0);
	} catch { return; }
}

function checkUpgradeNetwork(target: DiffTarget, reads: UpgradeChecks, manifest: string, rollout: "check" | "deploy"): boolean {
	const { helm, checkNetwork, stageAtomicManifest } = reads;
	const { release, helmHistoryNamespace } = target;
	const location = ["-n", helmHistoryNamespace];
	const installed = helm("list", ...location, "--all", "--filter", `^${release}$`, "--short");
	if (installed.status !== 0) return false;
	let atomic: string | undefined;
	if (installed.stdout.replace(/\n+$/u, "")) {
		const revision = recoveryRevision(helm("history", release, ...location, "--max", "2147483647", "-o", "json"));
		if (revision === undefined) return false;
		if (revision > 0) {
			const recovery = helm("get", "manifest", release, ...location, "--revision", String(revision));
			if (recovery.status !== 0) return false;
			atomic = stageAtomicManifest(recovery.stdout);
		}
	}
	return checkNetwork(manifest, "upgrade", rollout, atomic) &&
		(!atomic || checkNetwork(atomic, "atomic-recovery", "rollback", manifest));
}

function checkGate(target: DiffTarget, gate: Gate, manifest: string): DiffResult {
	if (!checkUpgradeNetwork(target, gate.reads, manifest, "check")) return { exitCode: 2 };
	if (!gate.pending) {
		const status = gate.reads.checkPublication(manifest);
		if (status !== 0) return { exitCode: status };
	}
	return { exitCode: gate.reads.readGate(manifest) };
}

/** Runs formal diff using the protected caller's already bound tools and inputs. */
export function deployDiff(target: DiffTarget, reads: DiffReads): DiffResult {
	return runDiff(target, reads);
}

/** Continues the existing read-only pending gate after a formal render. */
export function deployPendingDiff(target: DiffTarget, reads: PendingDiffReads): DiffResult {
	return runDiff(target, reads, { pending: true, reads });
}

/** Checks a ready candidate's networks and publication before the existing read-only gate. */
export function deployReadyGate(target: DiffTarget, reads: ReadyGateReads): DiffResult {
	return runDiff(target, reads, { pending: false, reads });
}

type RenderedCandidate = { manifest: string; values: string[] };

type PreflightReads = DiffReads & UpgradeChecks & Pick<PendingDiffReads, "pendingValues"> & {
	confirmApproval: (manifest: string) => boolean;
	bootstrapRegistry: (manifest: string) => boolean;
	measure: (manifest: string) => number;
};

/** Run the original ordinary preflight gates and measurement on one verified candidate. */
export function runDeployPreflight(target: DiffTarget, reads: PreflightReads): DiffResult {
	const candidate = renderCandidate(target, reads, {
		protectLiveHosts: false, checkImages: true, pendingValues: reads.pendingValues, preflight: true,
	});
	if ("exitCode" in candidate) return candidate;
	const { manifest } = candidate;
	if (!checkUpgradeNetwork(target, reads, manifest, "deploy") ||
		!reads.confirmApproval(manifest) || !reads.bootstrapRegistry(manifest))
		return { exitCode: 2 };
	return { exitCode: reads.measure(manifest) };
}

/** Prepare the final ordinary write using the same checked layers as the formal diff. */
export function prepareDeployWrite(target: DiffTarget, reads: WriteReads): DiffResult | (RenderedCandidate & { message?: string }) {
	const rendered = renderCandidate(target, reads, { protectLiveHosts: true, checkImages: true });
	if ("exitCode" in rendered) return rendered;
	const diff = showDiff(target, reads.helm, rendered.values);
	if (diff.exitCode !== 0) return diff;
	if (!reads.confirm() || !reads.verifyCapacity(rendered.manifest) || !checkUpgradeNetwork(target, reads, rendered.manifest, "deploy"))
		return { exitCode: 2, message: diff.message };
	return { ...rendered, message: diff.message };
}

function runDiff(target: DiffTarget, reads: DiffReads, gate?: Gate): DiffResult {
	const rendered = renderCandidate(target, reads, { protectLiveHosts: !!gate, checkImages: !gate || gate.pending,
		pendingValues: gate?.pending ? gate.reads.pendingValues : undefined });
	if ("exitCode" in rendered) return rendered;
	return gate ? checkGate(target, gate, rendered.manifest) : showDiff(target, reads.helm, rendered.values);
}

function renderCandidate(target: DiffTarget, reads: DiffReads, options: {
	protectLiveHosts: boolean; checkImages: boolean; pendingValues?: (layers: string[]) => string | undefined;
	preflight?: boolean;
}): RenderedCandidate | DiffResult {
	const { release, namespace, helmHistoryNamespace, chart } = target;
	const { kubectl, helm } = reads;
	const split = helmHistoryNamespace !== namespace;
	const location = ["-n", helmHistoryNamespace];
	const refused = { exitCode: 2 };
	const uid = kubectl("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}");
	if (uid.status !== 0) return options.preflight ? refused : { ...refused, errorCode: "DEPLOY_DIFF_CLUSTER_UNVERIFIED" };
	// Match command substitution, which strips trailing newlines without stripping other whitespace.
	if (!target.kubeSystemUid || uid.stdout.replace(/\n+$/u, "") !== target.kubeSystemUid) return refused;
	if (split && !deployedHistory(helm("history", release, ...location, "--max", "10", "-o", "json"))) return refused;
	if (!matchesInstallation(kubectl("get", "namespace", namespace, "-o", "json"), reads.readInstallation)) return refused;
	try {
		const environmentValues = reads.readEnvironmentValues();
		if (!options.preflight && !hostsAllowed(target, environmentValues)) return refused;
		if (options.protectLiveHosts && !releaseHostsRetained(target, kubectl("-n", namespace, "get", "ingress", "-o", "json"), environmentValues))
			return refused;
		const keys = [...environmentValues.matchAll(/^([A-Za-z_][A-Za-z0-9_]*):/gmu)].map(([, key]) => key);
		if (new Set(keys).size !== keys.length) return refused;
	} catch { return refused; }

	const copied = reads.copyValues();
	if (!copied) return { exitCode: 1 };
	const values = copied.layers.flatMap(path => ["-f", path]);
	if (split) {
		if (!reads.supportsWorkloadNamespace()) return refused;
		values.push("--set-string", `workloadNamespace=${namespace}`);
	}
	if (options.pendingValues) {
		const publication = options.pendingValues(copied.layers);
		if (publication !== "enabled" && publication !== "disabled") return refused;
		values.push("--set-json", publication === "enabled" ? "automaticTemplatePublication.publicationIds={}" :
			'automaticTemplatePublication={"enabled":false}', "--set-json", "publicationAdminIngress=null");
	}
	const version = kubectl("version", "-o", "json");
	if (version.status !== 0) return { exitCode: version.status };
	let kubeVersion: string;
	try { kubeVersion = String(JSON.parse(version.stdout).serverVersion.gitVersion); }
	catch { return { exitCode: 1 }; }

	const renderArgs = [...location, "--kube-version", kubeVersion, ...values];
	if (helm("lint", chart, ...location, "--strict", "--kube-version", kubeVersion, ...values).status !== 0) return refused;
	const rendered = helm("template", release, chart, ...renderArgs);
	if (rendered.status !== 0) return refused;
	const manifest = reads.stageManifest(rendered.stdout);
	if (copied.hasMissingValidations && !reads.checkPlacement(manifest)) return refused;
	if (!reads.checkStandardTemplateRegistry(manifest)) return refused;
	if (options.checkImages && target.checkImages && !reads.checkImageRegistry(manifest)) return refused;
	return { manifest, values };
}

function showDiff({ release, namespace, helmHistoryNamespace, chart }: DiffTarget, helm: DiffReads["helm"], values: string[]): DiffResult {
	const location = ["-n", helmHistoryNamespace];
	const refused = { exitCode: 2 };
	const plugins = helm("plugin", "list");
	if (plugins.status !== 0) return { ...refused, errorCode: "DEPLOY_DIFF_PLUGIN_LIST_FAILED" };
	if (/^diff/mu.test(plugins.stdout)) {
		const result = helm("diff", "upgrade", release, chart, ...location, "--allow-unreleased", "--detailed-exitcode", ...values);
		if (result.status === 0) return { exitCode: 0, message: "helm diff: no changes (cluster matches git)" };
		if (result.status === 2) return { exitCode: 0, message: "helm diff: changes above" };
		return refused;
	}
	const upgrade = helmHistoryNamespace !== namespace ? ["upgrade"] : ["upgrade", "--install"];
	return {
		exitCode: helm(...upgrade, release, chart, ...location, ...values, "--dry-run=server").status,
		message: "helm-diff plugin not installed; running a server-side dry run instead",
	};
}

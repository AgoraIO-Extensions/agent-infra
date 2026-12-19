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

function environmentValuesAllowed(target: DiffTarget, readValues: () => string): boolean {
	try {
		const values = readValues();
		if (!target.cutover) {
			const hosts = new Set(target.productionHosts);
			const used = values.matchAll(/^\s*(?:host|publicOrigin):\s*(?:https:\/\/)?([A-Za-z0-9.-]+)/gmu);
			if ([...used].some(([, host]) => hosts.has(host!))) return false;
		}
		const keys = [...values.matchAll(/^([A-Za-z_][A-Za-z0-9_]*):/gmu)].map(([, key]) => key);
		return new Set(keys).size === keys.length;
	} catch {
		return false;
	}
}

/** Runs the formal standalone diff using the protected caller's already bound tools and inputs. */
export function deployDiff(target: DiffTarget, reads: DiffReads): DiffResult {
	const { release, namespace, helmHistoryNamespace, chart } = target;
	const { kubectl, helm } = reads;
	const split = helmHistoryNamespace !== namespace;
	const location = ["-n", helmHistoryNamespace];
	const refused = { exitCode: 2 };

	const uid = kubectl("get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}");
	if (uid.status !== 0) return { ...refused, errorCode: "DEPLOY_DIFF_CLUSTER_UNVERIFIED" };
	// Match command substitution, which strips trailing newlines without stripping other whitespace.
	if (!target.kubeSystemUid || uid.stdout.replace(/\n+$/u, "") !== target.kubeSystemUid) return refused;
	if (split && !deployedHistory(helm("history", release, ...location, "--max", "10", "-o", "json"))) return refused;
	if (!matchesInstallation(kubectl("get", "namespace", namespace, "-o", "json"), reads.readInstallation)) return refused;
	if (!environmentValuesAllowed(target, reads.readEnvironmentValues)) return refused;

	const copied = reads.copyValues();
	if (!copied) return { exitCode: 1 };
	const values = copied.layers.flatMap(path => ["-f", path]);
	if (split) {
		if (!reads.supportsWorkloadNamespace()) return refused;
		values.push("--set-string", `workloadNamespace=${namespace}`);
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
	if (target.checkImages && !reads.checkImageRegistry(manifest)) return refused;

	const plugins = helm("plugin", "list");
	if (plugins.status !== 0) return { ...refused, errorCode: "DEPLOY_DIFF_PLUGIN_LIST_FAILED" };
	if (/^diff/mu.test(plugins.stdout)) {
		const result = helm("diff", "upgrade", release, chart, ...location, "--allow-unreleased", "--detailed-exitcode", ...values);
		if (result.status === 0) return { exitCode: 0, message: "helm diff: no changes (cluster matches git)" };
		if (result.status === 2) return { exitCode: 0, message: "helm diff: changes above" };
		return refused;
	}
	const upgrade = split ? ["upgrade"] : ["upgrade", "--install"];
	return {
		exitCode: helm(...upgrade, release, chart, ...location, ...values, "--dry-run=server").status,
		message: "helm-diff plugin not installed; running a server-side dry run instead",
	};
}

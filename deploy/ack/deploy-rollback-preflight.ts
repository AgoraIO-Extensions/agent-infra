type RollbackTarget = {
	release: string;
	namespace: string;
	helmHistoryNamespace?: string;
	productionHosts: readonly string[];
	preview: boolean;
};

type ReadCommand = (...args: string[]) => { status: number; stdout: string };
type RollbackPreflight = {
	// These hooks complete synchronously or throw. The target guard checks cluster, split history and installation.
	guardTarget: () => undefined;
	confirm: () => undefined;
	beginPreviewChange: () => undefined;
	helm: ReadCommand;
	kubectl: ReadCommand;
};

type Revision = { revision: unknown; status: string };
type Ingress = {
	metadata: { annotations?: Record<string, string> };
	spec: { rules?: { host?: string }[] };
};

function read(command: ReadCommand, args: string[], errorCode: string): string {
	try {
		const result = command(...args);
		if (result.status === 0) return result.stdout;
	} catch { /* The caller retains command diagnostics in the protected log. */ }
	throw new Error(errorCode);
}

function rollbackHistory(text: string, revision: string): Revision {
	let history: Revision[];
	let target: Revision | undefined;
	try {
		history = JSON.parse(text);
		target = history.find(row => String(row.revision) === revision);
	} catch {
		throw new Error("DEPLOY_ROLLBACK_HISTORY_INVALID");
	}
	const current = history.at(-1);
	if (!target) throw new Error("DEPLOY_ROLLBACK_TARGET_NOT_RETAINED");
	if (target.status !== "deployed" && target.status !== "superseded")
		throw new Error("DEPLOY_ROLLBACK_TARGET_STATUS_INVALID");
	if (target === current) throw new Error("DEPLOY_ROLLBACK_TARGET_IS_CURRENT");
	if (current?.status !== "deployed" && current?.status !== "failed")
		throw new Error("DEPLOY_ROLLBACK_CURRENT_STATUS_INVALID");
	return current;
}

function retainProductionHosts(target: RollbackTarget, live: string, manifest: string) {
	let served: (string | undefined)[];
	try {
		const items: Ingress[] = JSON.parse(live).items;
		served = items.filter(item => item.metadata.annotations?.["meta.helm.sh/release-name"] === target.release)
			.flatMap(item => (item.spec.rules ?? []).map(rule => rule.host));
	} catch {
		throw new Error("DEPLOY_ROLLBACK_INGRESSES_INVALID");
	}
	// Match the original release guard's Ingress documents and host lines in retained manifests.
	const restored = new Set(manifest.split(/^---[ \t]*$/mu)
		.filter(document => /^kind:[ \t]*Ingress[ \t]*$/mu.test(document))
		.flatMap(document => [...document.matchAll(/^[ \t-]*host:[ \t]*["']?([A-Za-z0-9.-]+)/gmu)].map(([, host]) => host)));
	if (served.some(host => host !== undefined && target.productionHosts.includes(host) && !restored.has(host)))
		throw new Error("DEPLOY_ROLLBACK_PRODUCTION_HOST_LOST");
}

/** Read the retained pair for the caller's network, single Agent and publication checks. */
export function prepareRollback(target: RollbackTarget, args: readonly string[], io: RollbackPreflight) {
	io.guardTarget();
	const [targetRevision, option] = args;
	if (!targetRevision || !/^[1-9][0-9]*$/u.test(targetRevision))
		throw new Error("DEPLOY_ROLLBACK_REVISION_INVALID");
	if (option && option !== "--check") throw new Error("DEPLOY_ROLLBACK_OPTION_INVALID");
	const checkOnly = option === "--check";
	if (target.preview && !checkOnly) {
		io.confirm();
		io.beginPreviewChange();
	}

	const { release, namespace, helmHistoryNamespace = namespace } = target;
	const location = ["-n", helmHistoryNamespace];
	const history = read(io.helm, ["history", release, ...location, "--max", "10", "-o", "json"], "DEPLOY_ROLLBACK_HISTORY_UNREADABLE");
	const current = rollbackHistory(history, targetRevision);
	const live = read(io.kubectl, ["-n", namespace, "get", "ingress", "-o", "json"], "DEPLOY_ROLLBACK_INGRESSES_UNREADABLE");
	const manifestArgs = ["get", "manifest", release, ...location, "--revision"];
	const targetManifest = read(io.helm, [...manifestArgs, targetRevision], "DEPLOY_ROLLBACK_TARGET_MANIFEST_UNREADABLE");
	retainProductionHosts(target, live, targetManifest);
	if (!target.preview && !checkOnly) io.confirm();

	const currentRevision = current.revision;
	if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision < 1)
		throw new Error("DEPLOY_ROLLBACK_CURRENT_REVISION_INVALID");
	const currentManifest = read(io.helm, [...manifestArgs, String(currentRevision)], "DEPLOY_ROLLBACK_CURRENT_MANIFEST_UNREADABLE");
	return { targetRevision, currentRevision, targetManifest, currentManifest, checkOnly };
}

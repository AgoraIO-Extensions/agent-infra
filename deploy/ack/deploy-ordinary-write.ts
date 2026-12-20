type Target = { release: string; namespace: string; helmHistoryNamespace: string; chart: string };
type CommandResult = { status: number; stdout: string };
type Operations = {
	helm: (...args: string[]) => CommandResult;
	singleAgent: (phase: "check" | "prepare" | "publish") => number;
	planPublication: () => CommandResult;
	publication: (phase: "check" | "activate", plan: string) => number;
	confirmApproval: () => number;
	bootstrapRegistry: () => number;
	prewarm: () => number;
};

/** Apply a checked render once. The caller reads the resulting revision, including after an error. */
export function deployOrdinaryWrite(target: Target, values: string[], archive: string | undefined, io: Operations): number {
	const { release, namespace, helmHistoryNamespace, chart } = target;
	const location = ["-n", helmHistoryNamespace];
	const colocated = helmHistoryNamespace === namespace;
	const upgrade = ["upgrade", ...(colocated ? ["--install"] : []), release, chart, ...location, ...values];
	const wait = (timeout: string) => ["--atomic", "--wait", "--timeout", timeout, "--history-max", "10"];
	const checkAgent = io.singleAgent("check");
	if (checkAgent !== 0) return checkAgent;
	const planned = io.planPublication();
	if (planned.status !== 0) return planned.status;
	const publication = planned.stdout.replace(/\n+$/u, "");
	if (publication !== "[]") {
		const checked = io.publication("check", publication);
		if (checked !== 0) return checked;
	}
	const approved = io.confirmApproval();
	if (approved !== 0) return approved;
	const preparedAgent = io.singleAgent("prepare");
	if (preparedAgent !== 0) return preparedAgent;
	const registry = io.bootstrapRegistry();
	if (registry !== 0) return registry;
	if (colocated && io.helm("status", release, ...location).status !== 0) {
		const database = io.helm(...upgrade, "--set", "bootstrap.databaseOnly=true", ...wait("10m"));
		if (database.status !== 0) return database.status;
	}
	const prewarmed = io.prewarm();
	if (prewarmed !== 0) return prewarmed;
	const privateArchive = archive ? ["--set-file", `deploymentPreflightResults=${archive}`] : [];
	const deployed = io.helm(...upgrade, ...privateArchive, ...wait("120m"));
	if (deployed.status !== 0) return deployed.status;
	const tested = io.helm("test", release, ...location, "--timeout", "5m");
	if (tested.status !== 0) return tested.status;
	if (publication !== "[]") {
		const activated = io.publication("activate", publication);
		if (activated !== 0) return activated;
	}
	return io.singleAgent("publish");
}

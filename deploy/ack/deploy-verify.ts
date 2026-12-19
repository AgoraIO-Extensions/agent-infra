type VerifyLane = {
	release: string;
	namespace: string;
	helmHistoryNamespace: string;
	kubeSystemUid: unknown;
};

type VerifyReaders = {
	readClusterUid(): string;
	readNamespace(namespace: string): string;
	readInstallation(): unknown;
	helm(...args: string[]): string;
};

type HistoryEntry = { status?: unknown; revision?: unknown };

function deployedRevision(entry: HistoryEntry | undefined): entry is { status: "deployed"; revision: number } {
	return entry?.status === "deployed" && typeof entry.revision === "number" &&
		Number.isSafeInteger(entry.revision) && entry.revision > 0;
}

export function readVerifyManifest(lane: VerifyLane, scoped: boolean, readers: VerifyReaders): {
	manifest: string;
	revision?: number;
} {
	const target = [lane.release, "-n", lane.helmHistoryNamespace];
	// The original shell comparison discards trailing LF and uses the UID even
	// when kubectl exits nonzero. The two stricter status rules are status-only.
	const shellOutput = (value: string) => value.replaceAll("\0", "").replace(/\n+$/u, "");
	if (shellOutput(readers.readClusterUid()) !== shellOutput(String(lane.kubeSystemUid)))
		throw new Error("DEPLOY_VERIFY_CLUSTER_UNVERIFIED");

	if (lane.helmHistoryNamespace !== lane.namespace) {
		try {
			const rows = JSON.parse(readers.helm("history", ...target, "--max", "10", "-o", "json")) as HistoryEntry[];
			if (!rows.some(row => {
				if (row === null) throw new Error();
				return deployedRevision(row);
			})) throw new Error();
		} catch {
			throw new Error("DEPLOY_VERIFY_HISTORY_UNVERIFIED");
		}
	}
	try {
		const { metadata } = JSON.parse(readers.readNamespace(lane.namespace));
		const installation = readers.readInstallation() as { installationId?: unknown; namespaceUid?: unknown };
		if (metadata.labels?.["agent-infra.agora.io/environment"] !== "prod" ||
			metadata.labels?.["agent-infra.agora.io/bootstrap-id"] !== installation.installationId ||
			metadata.uid !== installation.namespaceUid)
			throw new Error();
	} catch {
		throw new Error("DEPLOY_VERIFY_NAMESPACE_UNVERIFIED");
	}

	if (!scoped) return { manifest: readers.helm("get", "manifest", ...target) };
	let current: HistoryEntry | undefined;
	try {
		current = JSON.parse(readers.helm("history", ...target, "--max", "1", "-o", "json")).at(-1);
	} catch {
		throw new Error("DEPLOY_ORDINARY_READBACK_UNAVAILABLE");
	}
	if (!deployedRevision(current)) throw new Error("DEPLOY_ORDINARY_READBACK_UNAVAILABLE");
	const revision = current.revision;
	return { manifest: readers.helm("get", "manifest", ...target, "--revision", String(revision)), revision };
}

export function verifyWorkerReadback(proof: unknown, revision: number): boolean {
	const result = proof as { revision?: unknown; readyWorkers?: unknown } | undefined;
	return result?.revision === revision && typeof result.readyWorkers === "number" &&
		Number.isSafeInteger(result.readyWorkers) && result.readyWorkers > 0;
}

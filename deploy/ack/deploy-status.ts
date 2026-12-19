type StatusTarget = {
	release: string;
	namespace: string;
	helmHistoryNamespace: string;
	cluster: { kubeSystemUid: string };
};

type StatusReads = {
	kubectl: (
		timeout: "--request-timeout=30s",
		...args:
			| ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]
			| ["-n", namespace: string, "get", "pods", "-o", "wide"]
	) => string | Promise<string>;
	helm: (
		...args:
			| ["history", release: string, "-n", namespace: string, "--max", "10"]
			| ["history", release: string, "-n", namespace: string, "--max", "10", "-o", "json"]
	) => string | Promise<string>;
};

type StatusFailure =
	| "DEPLOY_STATUS_CLUSTER_UNVERIFIED"
	| "DEPLOY_STATUS_HISTORY_UNVERIFIED"
	| "DEPLOY_STATUS_HISTORY_UNREADABLE"
	| "DEPLOY_STATUS_PODS_UNREADABLE";

type StatusResult = { ok: true } | { ok: false; code: StatusFailure };

// The protected caller binds the reads to its existing identity and captures private output.
// The callbacks throw or reject on command failure. This function returns only a public outcome.
export async function deployStatus(
	{ release, namespace, helmHistoryNamespace, cluster }: StatusTarget,
	{ kubectl, helm }: StatusReads,
): Promise<StatusResult> {
	let code: StatusFailure = "DEPLOY_STATUS_CLUSTER_UNVERIFIED";
	if (!cluster.kubeSystemUid.trim()) return { ok: false, code };
	try {
		const uid = await kubectl("--request-timeout=30s", "get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}");
		// Bash command substitution removes trailing newlines only.
		if (uid.replace(/\n+$/u, "") !== cluster.kubeSystemUid) return { ok: false, code };

		if (helmHistoryNamespace !== namespace) {
			code = "DEPLOY_STATUS_HISTORY_UNVERIFIED";
			const rows: unknown = JSON.parse(
				await helm("history", release, "-n", helmHistoryNamespace, "--max", "10", "-o", "json"),
			);
			if (
				!Array.isArray(rows) ||
				!rows.some(row => Number.isSafeInteger(row.revision) && row.revision > 0 && row.status === "deployed")
			) return { ok: false, code };
		}

		code = "DEPLOY_STATUS_HISTORY_UNREADABLE";
		await helm("history", release, "-n", helmHistoryNamespace, "--max", "10");

		code = "DEPLOY_STATUS_PODS_UNREADABLE";
		await kubectl("--request-timeout=30s", "-n", namespace, "get", "pods", "-o", "wide");
		return { ok: true };
	} catch {
		return { ok: false, code };
	}
}

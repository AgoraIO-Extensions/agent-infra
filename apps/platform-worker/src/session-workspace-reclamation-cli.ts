import { readFileSync } from "node:fs";
import {
	createSessionWorkspaceReclamationV1,
	type SessionWorkspaceReclamationTargetV1,
	type SessionWorkspaceRetentionPolicyV1,
} from "@agent-infra/platform-core";
import { PostgresSessionWorkspaceReclamationStoreV1 } from "@agent-infra/platform-store";
import { KubeConfig } from "@kubernetes/client-node";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";

/** Deployment operator preview and inspection, plus the existing exact-target entry. */
async function main() {
	const [mode, policyFile, inputFile, ...extra] = process.argv.slice(2);
	if (
		!["dry-run", "execute", "inspect", "plan", "inspect-retention"].includes(
			mode ?? "",
		) ||
		!policyFile ||
		!inputFile ||
		extra.length !== 0
	)
		throw new Error("WORKSPACE_COMMAND_INVALID");
	const policy = JSON.parse(
		readFileSync(policyFile, "utf8"),
	) as SessionWorkspaceRetentionPolicyV1 & { archiveMinimumStoppedMs?: number };
	const input = JSON.parse(readFileSync(inputFile, "utf8"));
	const databaseUrl = process.env.PLATFORM_DATABASE_URL;
	const owner = process.env.DEPLOYMENT_OWNER;
	const kubeconfig = process.env.KUBECONFIG;
	if (!databaseUrl || !owner || !kubeconfig)
		throw new Error("WORKSPACE_OPERATOR_CONTEXT_REQUIRED");
	const config = new KubeConfig();
	config.loadFromFile(kubeconfig);
	const client = createWorkerKubernetesClientV1(policy.namespace, config);
	const store = new PostgresSessionWorkspaceReclamationStoreV1(
		databaseUrl,
		policy,
		owner,
		policy.archiveMinimumStoppedMs,
	);
	const usecase = createSessionWorkspaceReclamationV1(store, {
		async read(name) {
			const pvc = await client.read("PersistentVolumeClaim", name);
			if (!pvc) return null;
			const uid = pvc.metadata?.uid;
			const resourceVersion = pvc.metadata?.resourceVersion;
			if (!uid || !resourceVersion)
				throw new Error("WORKSPACE_PVC_IDENTITY_MISSING");
			return { uid, resourceVersion };
		},
		async delete(t) {
			await client.delete({
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: {
					namespace: t.namespace,
					name: t.name,
					uid: t.uid,
					resourceVersion: t.resourceVersion,
				},
			});
		},
	});
	try {
		if (mode === "plan") {
			if (typeof input !== "string")
				throw new Error("WORKSPACE_COMMAND_INVALID");
			const [archives, pvc, checkpoints] = await Promise.all([
				store.duePvcArchives(input),
				store.duePvcCandidates(input),
				store.dueCheckpointCandidates(input),
			]);
			const matchPvc = async (candidates: typeof pvc.candidates) => {
				const results = await Promise.all(
					candidates.map(async (entry) => {
						const found = await client.read(
							"PersistentVolumeClaim",
							entry.name,
						);
						return found?.metadata?.uid === entry.uid &&
							found.metadata.resourceVersion
							? { ...entry, resourceVersion: found.metadata.resourceVersion }
							: null;
					}),
				);
				return results.filter((entry) => entry !== null);
			};
			process.stdout.write(
				`${JSON.stringify({
					schemaVersion: 1,
					mode,
					archives: {
						...archives,
						candidates: await matchPvc(archives.candidates),
					},
					pvc: { ...pvc, candidates: await matchPvc(pvc.candidates) },
					checkpoints,
				})}\n`,
			);
			return;
		}
		const result =
			mode === "inspect-retention"
				? await store.inspectRetention(
						input as SessionWorkspaceReclamationTargetV1,
					)
				: mode === "inspect"
					? await store.inspect(input as SessionWorkspaceReclamationTargetV1)
					: mode === "dry-run"
						? await usecase.dryRun(input)
						: await usecase.execute(
								input as SessionWorkspaceReclamationTargetV1,
							);
		const inspectedPvc =
			mode === "inspect"
				? await client.read(
						"PersistentVolumeClaim",
						(input as SessionWorkspaceReclamationTargetV1).name,
					)
				: undefined;
		process.stdout.write(
			`${JSON.stringify({ schemaVersion: 1, mode, result, ...(mode === "inspect" ? { pvc: inspectedPvc ? { uid: inspectedPvc.metadata?.uid, resourceVersion: inspectedPvc.metadata?.resourceVersion, deletionTimestamp: inspectedPvc.metadata?.deletionTimestamp } : null } : {}) })}\n`,
		);
	} finally {
		await store.close();
	}
}
main().catch(() => {
	process.stderr.write(
		"WORKSPACE_RECLAMATION_FAILED; preserve target and inspect durable audit before retry\n",
	);
	process.exitCode = 1;
});

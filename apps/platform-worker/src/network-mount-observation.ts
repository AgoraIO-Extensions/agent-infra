import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	type NetworkPolicyDeploymentConfigV1,
	networkPolicyTemplateDigestsV1,
	type WorkerNetworkMountV1,
	workerNetworkMountFiles,
} from "@agent-infra/platform-core";

function currentContainerId(cgroups: Buffer) {
	const ids = new Set<string>();
	if (cgroups.length > 16_384) return undefined;
	for (const line of cgroups.toString("utf8").trimEnd().split("\n")) {
		const path = /^[0-9]+:[a-z0-9_,=.-]*:(\/[^\r\n]*)$/u.exec(line)?.[1];
		if (!path) return undefined;
		const leaf = path.split("/").at(-1) ?? "";
		const id =
			/^(?:(?:cri-containerd|crio|docker)-([a-f0-9]{64})\.scope|([a-f0-9]{64}))$/u.exec(
				leaf,
			);
		if (id) ids.add(id[1] ?? id[2]!);
	}
	return ids.size === 1 ? ids.values().next().value : undefined;
}

export function readNetworkMountObservation(
	deployment: URL,
	sourceSha: string,
	manifestRevision: number,
	assemblySha256: string,
	read: (path: URL | string) => Buffer = readFileSync,
): WorkerNetworkMountV1 | undefined {
	try {
		if (
			!/^[a-f0-9]{40}$/u.test(sourceSha) ||
			!Number.isSafeInteger(manifestRevision) ||
			manifestRevision < 1 ||
			!/^[a-f0-9]{64}$/u.test(assemblySha256)
		)
			return undefined;
		const containerId = currentContainerId(read("/proc/self/cgroup"));
		if (!containerId) return undefined;
		const files: WorkerNetworkMountV1["files"] = {};
		for (const file of workerNetworkMountFiles) {
			try {
				files[file] = createHash("sha256")
					.update(read(new URL(file, deployment)))
					.digest("hex");
			} catch (error) {
				if (
					file === "configuration.mjs" ||
					(error as NodeJS.ErrnoException).code !== "ENOENT"
				)
					return undefined;
			}
		}
		return { sourceSha, manifestRevision, containerId, assemblySha256, files };
	} catch {
		return undefined;
	}
}

export function observeAssembledWorkerNetworkMount(
	deployment: URL,
	sourceSha: string,
	manifestRevision: number,
	config: NetworkPolicyDeploymentConfigV1,
	read?: (path: URL | string) => Buffer,
) {
	try {
		const templates = networkPolicyTemplateDigestsV1(config);
		return readNetworkMountObservation(
			deployment,
			sourceSha,
			manifestRevision,
			createHash("sha256").update(JSON.stringify(templates)).digest("hex"),
			read,
		);
	} catch {
		return undefined;
	}
}

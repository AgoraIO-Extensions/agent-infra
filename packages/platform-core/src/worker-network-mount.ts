import { createHash } from "node:crypto";

export const workerNetworkMountFiles = [
	"configuration.mjs",
	"worker-network.mjs",
	"worker-network-fields.mjs",
	"executor-base-configuration.mjs",
	"template-publication.mjs",
] as const;

export type WorkerNetworkMountV1 = {
	sourceSha: string;
	manifestRevision: number;
	containerId: string;
	assemblySha256: string;
	files: Partial<Record<(typeof workerNetworkMountFiles)[number], string>>;
};

function workerNetworkMountSha256V1(value: WorkerNetworkMountV1) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				value.sourceSha,
				value.manifestRevision,
				value.containerId,
				value.assemblySha256,
				workerNetworkMountFiles.map((file) => value.files[file] ?? null),
			]),
		)
		.digest("hex");
}

export function workerNetworkMountSetSha256V1(
	mounts: ReadonlyArray<{ uid: string; mount: WorkerNetworkMountV1 }>,
) {
	const entries = mounts.map(({ uid, mount }) => [
		uid,
		workerNetworkMountSha256V1(mount),
	]);
	entries.sort(([left], [right]) => left!.localeCompare(right!));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

import { isDeepStrictEqual } from "node:util";

export type OrdinaryManifestArchive = {
	version: number;
	info: { description?: string };
	manifest: string;
	values: unknown;
};

export function ordinaryManifestRevision(
	active: OrdinaryManifestArchive,
	readArchive: (revision: number) => OrdinaryManifestArchive | undefined,
) {
	const unavailable = () => new Error("DEPLOY_ORDINARY_READBACK_UNAVAILABLE");
	let current = active;
	for (let depth = 0; depth < 10; depth++) {
		const description = current.info.description ?? "";
		if (!description.startsWith("Rollback to ")) return current.version;
		const previous = Number(/^Rollback to ([1-9][0-9]*)$/u.exec(description)?.[1]);
		if (!Number.isSafeInteger(previous) || previous >= current.version)
			throw unavailable();
		const archive = readArchive(previous);
		if (archive?.version !== previous || archive.manifest !== active.manifest ||
			!isDeepStrictEqual(archive.values, active.values)) throw unavailable();
		current = archive;
	}
	throw unavailable();
}

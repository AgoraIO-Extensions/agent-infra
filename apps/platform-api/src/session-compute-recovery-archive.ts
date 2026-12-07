import { once } from "node:events";
import { crc32 } from "node:zlib";
import {
	sessionRecoveryFinalPlanEntryV1,
	sessionRecoveryMaximumArchiveBytesV1,
	sessionRecoveryMaximumPlanBytesV1,
} from "@agent-infra/contracts/pilot";
import { type Entry, fromBuffer, type ZipFile } from "yauzl";

const invalid = () => new Error("RECOVERY_PLAN_ARCHIVE_INVALID");

/** Read the single known file from the native artifact, entirely in memory. */
export async function readSessionRecoveryPlanArchive(
	archive: Buffer,
): Promise<unknown> {
	if (archive.length > sessionRecoveryMaximumArchiveBytesV1) throw invalid();
	const zip = await new Promise<ZipFile>((resolve, reject) =>
		fromBuffer(
			archive,
			{ lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
			(error, file) =>
				error || !file ? reject(error ?? invalid()) : resolve(file),
		),
	);
	try {
		if (zip.entryCount !== 1) throw invalid();
		const next = once(zip, "entry");
		zip.readEntry();
		const [entry] = (await next) as [Entry];
		if (
			entry.fileName !== sessionRecoveryFinalPlanEntryV1 ||
			entry.uncompressedSize < 1 ||
			entry.uncompressedSize > sessionRecoveryMaximumPlanBytesV1
		)
			throw invalid();
		const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) =>
			zip.openReadStream(entry, (error, output) =>
				error || !output ? reject(error ?? invalid()) : resolve(output),
			),
		);
		const chunks: Buffer[] = [];
		let length = 0;
		for await (const chunk of stream) {
			if (!Buffer.isBuffer(chunk)) throw invalid();
			length += chunk.length;
			if (length > sessionRecoveryMaximumPlanBytesV1) throw invalid();
			chunks.push(chunk);
		}
		const bytes = Buffer.concat(chunks, length);
		if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32)
			throw invalid();
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} finally {
		zip.close();
	}
}

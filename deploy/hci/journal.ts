import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "./portal.ts";
import type {
	JournalRecord,
	PlanRecord,
	PublisherRuntime,
} from "./publisher.ts";

type JournalWriter = Readonly<{ run: string; attempt: string }>;

const sha256 = /^[0-9a-f]{64}$/u;

function journalPath(
	directory: string,
	candidate: string,
	previous: string | null,
) {
	if (!sha256.test(candidate) || (previous !== null && !sha256.test(previous)))
		throw new Error("SUPPLIER_JOURNAL_INVALID");
	return join(directory, `${candidate}.${previous ?? "start"}.json`);
}

function code(error: unknown) {
	return (error as NodeJS.ErrnoException)?.code;
}

async function syncDirectory(directory: string) {
	const handle = await open(
		directory,
		constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** One successor may be durably linked for each previous version, even across runners. */
export function openSupplierJournal(
	directory: string,
	writer: JournalWriter,
): PublisherRuntime["journal"] {
	return {
		async read(candidate) {
			let head: JournalRecord | null = null;
			for (let count = 0; count < 128; count++) {
				const previous: string | null = head?.version ?? null;
				const path = journalPath(directory, candidate, previous);
				const handle = await open(
					path,
					constants.O_RDONLY | constants.O_NOFOLLOW,
				).catch((error: unknown) => {
					if (code(error) === "ENOENT") return null;
					throw error;
				});
				if (!handle) {
					if (head) await syncDirectory(directory);
					return head;
				}
				try {
					const stat = await handle.stat();
					if (!stat.isFile() || stat.size > 8192)
						throw new Error("SUPPLIER_JOURNAL_INVALID");
					const {
						plan,
						prior,
						version,
						writer: recordedWriter,
					} = JSON.parse(await handle.readFile("utf8"));
					if (
						prior !== previous ||
						plan?.candidate !== candidate ||
						!/^[1-9][0-9]{0,19}$/u.test(recordedWriter?.run) ||
						!/^[1-9][0-9]{0,19}$/u.test(recordedWriter?.attempt) ||
						version !== digest({ prior, plan, writer: recordedWriter })
					)
						throw new Error("SUPPLIER_JOURNAL_INVALID");
					head = { version, plan };
				} finally {
					await handle.close();
				}
			}
			throw new Error("SUPPLIER_JOURNAL_INVALID");
		},
		async compareAndSet(previous, plan: PlanRecord) {
			const current = await this.read(plan.candidate);
			if ((current?.version ?? null) !== previous) return false;

			const path = journalPath(directory, plan.candidate, previous);
			const temp = join(directory, `.journal-${randomUUID()}`);
			const record = { prior: previous, plan, writer };
			const version = digest(record);
			const handle = await open(temp, "wx", 0o600);
			try {
				await handle.writeFile(JSON.stringify({ version, ...record }));
				await handle.sync();
				await handle.close();
				try {
					await link(temp, path);
				} catch (error) {
					if (code(error) === "EEXIST") return false;
					throw error;
				}
				await syncDirectory(directory);
				return true;
			} finally {
				await handle.close();
				await unlink(temp).catch(() => {});
			}
		},
	};
}

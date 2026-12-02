import { addAbortListener } from "node:events";
import type { createPersonalRelayKeyUseCaseV1 } from "@agent-infra/platform-core";
import {
	type ConfirmSavedPersonalRelayKeyV1,
	PostgresRelayKeyVersionStoreV1,
} from "@agent-infra/platform-store";
import type { RelayKeyWorkerDecryptorV1 } from "@agent-infra/secret-store/worker";

export function createSavedPersonalKeyConfirmationV1(input: {
	readonly databaseUrl: string;
	readonly decryptor: RelayKeyWorkerDecryptorV1;
	readonly confirmUsage: NonNullable<
		Parameters<typeof createPersonalRelayKeyUseCaseV1>[0]["confirmUsage"]
	>;
}): { confirm: ConfirmSavedPersonalRelayKeyV1; close: () => Promise<void> } {
	const store = new PostgresRelayKeyVersionStoreV1(input);
	return {
		async confirm(request, signal) {
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
			if (deadline.aborted) return false;
			const binding = {
				purpose: "personal" as const,
				subjectId: request.subjectId,
				keyId: request.keyId,
				keyVersion: request.keyVersion,
			};
			const encrypted = await store.readCurrentPersonalManual(binding);
			if (!encrypted || deadline.aborted) return false;
			const decrypted = await input.decryptor.decrypt({
				encryptedRecord: encrypted,
				expectedBinding: binding,
			});
			if (decrypted.outcome !== "decrypted") return false;
			try {
				if (deadline.aborted) return false;
				const aborted = Promise.withResolvers<"unavailable">();
				const listener = addAbortListener(deadline, () =>
					aborted.resolve("unavailable"),
				);
				try {
					const outcome = await Promise.race([
						input.confirmUsage(
							{
								subjectId: request.subjectId,
								authorizationRevision: request.authorizationRevision,
								keyValue: new TextDecoder("utf-8", { fatal: true }).decode(
									decrypted.plaintext,
								),
							},
							deadline,
						),
						aborted.promise,
					]);
					return outcome === "authorized" && !deadline.aborted;
				} finally {
					listener[Symbol.dispose]();
				}
			} finally {
				decrypted.plaintext.fill(0);
			}
		},
		close: () => store.close(),
	};
}

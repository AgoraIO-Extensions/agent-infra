import type { Transaction } from "./conversation-execution-common.js";

const observers = new WeakMap<Transaction, () => void>();

/** The transaction owner keeps the signal active until COMMIT or rollback finishes. */
export function observeSessionRecoveryTransactionV1(
	transaction: Transaction,
	onWrite: () => void,
) {
	observers.set(transaction, onWrite);
	return () => observers.delete(transaction);
}

export function noteSessionRecoveryWriteV1(transaction: Transaction): void {
	observers.get(transaction)?.();
}

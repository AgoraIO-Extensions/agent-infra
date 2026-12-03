export type PaseoTransportFailure =
	| "unavailable"
	| "binding_mismatch"
	| "acceptance_unknown"
	| "permission_conflict"
	| "thread_conflict"
	| "not_submitted";

export class PaseoTransportError extends Error {
	constructor(readonly code: PaseoTransportFailure) {
		super(code);
	}
}

export function isPaseoSubmissionConflict(error: unknown): boolean {
	return (
		error instanceof PaseoTransportError &&
		(error.code === "permission_conflict" ||
			error.code === "thread_conflict" ||
			error.code === "not_submitted")
	);
}

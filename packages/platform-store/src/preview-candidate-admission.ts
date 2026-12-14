import type { Transaction } from "./conversation-dispatch-common.js";

export type CandidateAdmission = (input: {
	readonly agentId: string;
	readonly actorId: string;
	readonly principalKind?: string;
	readonly operation: string;
}) => Promise<
	| {
			readonly configurationRevision: number;
			readonly runtimeRevision: number;
			readonly validUntil: number;
			release(): Promise<void>;
	  }
	| undefined
>;

/** Release stored occupancy only after the transaction's terminal acknowledgement. */
export async function runCandidateAdmissionTransaction<T>(
	run: <Value>(
		work: (transaction: Transaction) => Promise<Value>,
	) => Promise<Value>,
	admission: Awaited<ReturnType<CandidateAdmission>>,
	agentId: string,
	work: (transaction: Transaction) => Promise<T>,
): Promise<T> {
	if (!admission) return run(work);
	const authorized = async (transaction: Transaction) => {
		const [agent] = await transaction<
			{
				revision: string;
				runtime_revision: string;
				current_scope: boolean;
			}[]
		>`
				select a.current_configuration_revision::text as revision, c.runtime_revision::text,
					clock_timestamp() < ${new Date(admission.validUntil).toISOString()}::timestamptz as current_scope
				from platform.agents a join platform.agent_configuration_revisions c
					on c.agent_id = a.id and c.revision = a.current_configuration_revision
				where a.id = ${agentId} for share of a`;
		return (
			agent?.revision === String(admission.configurationRevision) &&
			agent.runtime_revision === String(admission.runtimeRevision) &&
			agent.current_scope
		);
	};
	// On an acknowledged rollback of the savepoint, commit an empty outer
	// transaction so we have a positive terminal observation for both outcomes.
	const settled = await run(async (transaction) => {
		try {
			const value = await transaction.savepoint(async (child) => {
				if (!(await authorized(child)))
					throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
				const result = await work(child);
				if (!(await authorized(child)))
					throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
				return { result };
			});
			return { outcome: "success" as const, value: value.result };
		} catch (error) {
			return { outcome: "failure" as const, error };
		}
	});
	await admission.release().catch(() => {});
	if (settled.outcome === "failure") throw settled.error;
	return settled.value;
}

import {
	type PaseoStdioCandidateIdentityV1,
	PaseoStdioCandidateIdentityV1Schema,
	PaseoStdioSourceCommitV1Schema,
} from "@agent-infra/contracts/runtime";
import type { Transaction } from "./conversation-dispatch-common.js";

export type CandidateAdmission = (input: {
	readonly agentId: string;
	readonly actorId: string;
	readonly principalKind?: string;
	readonly operation: string;
	readonly session?: {
		readonly paseoStdioCandidate?: PaseoStdioCandidateIdentityV1;
	};
}) => Promise<
	| {
			readonly configurationRevision: number;
			readonly runtimeRevision: number;
			readonly validUntil: number;
			readonly paseoStdioCandidate?: PaseoStdioCandidateIdentityV1;
			readonly imageDigest?: string;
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
	const stdio = admission.paseoStdioCandidate;
	const hasStdioSource = PaseoStdioSourceCommitV1Schema.safeParse(
		stdio?.sourceCommit,
	).success;
	const authorized = async (transaction: Transaction) => {
		const [agent] = await transaction<
			{
				revision: string;
				runtime_revision: string;
				current_scope: boolean;
				source_kind: string;
				template_id: string;
				image_digest: string;
			}[]
		>`
				select a.current_configuration_revision::text as revision, c.runtime_revision::text,
					clock_timestamp() < ${new Date(admission.validUntil).toISOString()}::timestamptz as current_scope,
					c.configuration #>> '{source,kind}' as source_kind,
					c.configuration #>> '{source,templateId}' as template_id,
					c.configuration #>> '{source,imageDigest}' as image_digest
				from platform.agents a join platform.agent_configuration_revisions c
					on c.agent_id = a.id and c.revision = a.current_configuration_revision
				where a.id = ${agentId} for share of a`;
		return (
			agent?.revision === String(admission.configurationRevision) &&
			agent.runtime_revision === String(admission.runtimeRevision) &&
			agent.current_scope &&
			(!stdio ||
				(hasStdioSource &&
					agent.source_kind === "standard" &&
					agent.template_id === stdio.provider &&
					agent.image_digest === admission.imageDigest))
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

/** The allocation audit is written once, in the same transaction as the original Conversation. */
export async function readPaseoStdioSessionBindingV1(
	transaction: Transaction,
	conversationId: string,
	agentId: string,
	run: <T>(statement: Promise<T>) => Promise<T> = (statement) => statement,
) {
	const rows = await run(transaction<{ binding: unknown }[]>`
		select details->'paseoStdioCandidate' as binding
		from platform.conversation_audit_events
		where conversation_id = ${conversationId} and agent_id = ${agentId}
			and action = 'conversation.sandbox.allocated'
			and details ? 'paseoStdioCandidate'
		limit 2`);
	if (!rows.length) return undefined;
	if (rows.length !== 1)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return PaseoStdioCandidateIdentityV1Schema.parse(rows[0]?.binding);
}

/** Compare only a strictly validated V4 binding with the original API decision. */
export function paseoStdioSessionBindingMatchesV1(
	original: PaseoStdioCandidateIdentityV1 | undefined,
	projection: unknown,
): boolean {
	if (
		!projection ||
		typeof projection !== "object" ||
		!("standardTemplateBinding" in projection)
	)
		return original === undefined;
	const binding = projection.standardTemplateBinding;
	const candidate =
		binding && typeof binding === "object" && "paseoStdioCandidate" in binding
			? binding.paseoStdioCandidate
			: undefined;
	if (candidate === undefined) return original === undefined;
	const parsed = PaseoStdioCandidateIdentityV1Schema.safeParse(candidate);
	return (
		parsed.success &&
		original?.sha256 === parsed.data.sha256 &&
		original.provider === parsed.data.provider &&
		original.validUntil === parsed.data.validUntil &&
		original.sourceCommit === parsed.data.sourceCommit
	);
}

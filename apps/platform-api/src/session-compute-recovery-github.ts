import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type SessionRecoveryFinalPlanV1,
	SessionRecoveryFinalPlanV1Schema,
	type SessionRecoveryRequestV1,
	sessionRecoveryArtifactNameV1,
	sessionRecoveryWriterArtifactNameV1,
} from "@agent-infra/contracts/pilot";
import { parseDocument } from "yaml";
import { z } from "zod";
import { readSessionRecoveryPlanArchive } from "./session-compute-recovery-archive.js";

export const recoveryRepository = "AgoraIO-Extensions/agent-infra";
export const recoveryRepositoryId = 1316991471;
export const recoveryOwnerId = 110235789;
export const recoveryWorkflowPath = ".github/workflows/deploy-production.yml";
const workflowId = 430114487;
const origin = `https://api.github.com/repos/${recoveryRepository}`;
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z.string();
const githubRepository = z.object({ id, full_name: text });
const runSchema = z.object({
	id,
	run_attempt: id,
	head_sha: text,
	path: text,
	head_branch: text,
	workflow_id: id,
	status: text,
	event: text,
	display_title: text,
	repository: githubRepository,
	head_repository: githubRepository,
});
const jobsSchema = z.object({
	total_count: z.number().int().nonnegative(),
	jobs: z.array(
		z.object({
			id,
			name: text,
			run_id: id,
			run_attempt: id,
			head_sha: text,
			status: text,
			conclusion: text.nullable(),
			started_at: z.iso.datetime().nullable(),
			completed_at: z.iso.datetime().nullable(),
			steps: z.array(z.object({ name: text, conclusion: text.nullable() })),
		}),
	),
});
const artifactsSchema = z.object({
	total_count: z.number().int().nonnegative(),
	artifacts: z.array(
		z.object({
			id,
			name: text,
			digest: text.nullable(),
			expired: z.boolean(),
			created_at: z.iso.datetime(),
			workflow_run: z.object({
				id,
				repository_id: id,
				head_repository_id: id,
				head_branch: text,
				head_sha: text,
			}),
		}),
	),
});

const candidateWorkflowPath = ".github/workflows/release-admission.yml";
const workflowFileSchema = z.object({
	path: text,
	type: z.literal("file"),
	encoding: z.literal("base64"),
	sha: z.string().regex(/^[0-9a-f]{40}$/u),
	size: z
		.number()
		.int()
		.positive()
		.max(64 * 1024),
	content: z.string().max(96 * 1024),
});
const productionJobsSchema = z.object({
	jobs: z.strictObject({
		plan: z.object({ name: z.literal("Plan"), uses: z.never().optional() }),
		candidate: z.object({
			name: z.literal("candidate").optional(),
			needs: z.literal("plan"),
			uses: z.literal(`./${candidateWorkflowPath}`),
		}),
		approve: z.object({
			name: z.literal("Approve"),
			uses: z.never().optional(),
		}),
		apply: z.object({
			name: z.literal("Apply"),
			uses: z.never().optional(),
			needs: z
				.array(z.enum(["plan", "candidate", "approve"]))
				.length(3)
				.refine((needs) => new Set(needs).size === 3),
		}),
	}),
});
const candidateJobsSchema = z.object({
	jobs: z.strictObject({
		candidate: z.object({
			name: z.literal("candidate").optional(),
			uses: z.never().optional(),
		}),
	}),
});

async function readWorkflow(
	path: string,
	executorSha: string,
	read: (path: string) => Promise<unknown>,
) {
	const file = workflowFileSchema.safeParse(
		await read(`contents/${path}?ref=${executorSha}`),
	);
	if (!file.success || file.data.path !== path) throw new RecoveryDenied();
	const bytes = Buffer.from(file.data.content, "base64");
	const blobSha = createHash("sha1")
		.update(`blob ${bytes.length}\0`)
		.update(bytes)
		.digest("hex");
	if (bytes.length !== file.data.size || blobSha !== file.data.sha)
		throw new RecoveryDenied();
	try {
		const document = parseDocument(bytes.toString("utf8"));
		if (document.errors.length) throw new RecoveryDenied();
		return document.toJS({ maxAliasCount: 0 }) as unknown;
	} catch {
		throw new RecoveryDenied();
	}
}

export class RecoveryDenied extends Error {}

export async function verifyNativeRecoveryPlan(
	query: SessionRecoveryRequestV1,
	checkRunId: string,
	signal: AbortSignal,
	fetchMetadata: typeof fetch,
) {
	const { run, attempt, executorSha, command, approvalReasons } = query.plan;
	const runPath = `actions/runs/${run}`;
	const attemptPath = `${runPath}/attempts/${attempt}`;
	const read = async (path: string): Promise<unknown> => {
		const response = await fetchMetadata(`${origin}/${path}`, {
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
			redirect: "error",
			signal,
		});
		if (!response.ok) throw new Error("RECOVERY_NATIVE_READBACK_FAILED");
		return response.json();
	};
	const [runEvidence, jobEvidence, artifactEvidence] = await Promise.all([
		read(attemptPath).then(runSchema.parse),
		read(`${attemptPath}/jobs?per_page=100`).then(jobsSchema.parse),
		read(`${runPath}/artifacts?per_page=100`).then(artifactsSchema.parse),
	]);
	if (
		String(runEvidence.id) !== run ||
		String(runEvidence.run_attempt) !== attempt ||
		runEvidence.head_sha !== executorSha ||
		runEvidence.path !== recoveryWorkflowPath ||
		runEvidence.workflow_id !== workflowId ||
		runEvidence.head_branch !== "main" ||
		runEvidence.status !== "in_progress" ||
		runEvidence.event !== "workflow_dispatch" ||
		runEvidence.display_title !==
			`workflow_dispatch | deploy-production | ${command}` ||
		[runEvidence.head_repository, runEvidence.repository].some(
			(repo) =>
				repo.id !== recoveryRepositoryId ||
				repo.full_name !== recoveryRepository,
		) ||
		jobEvidence.total_count !== jobEvidence.jobs.length ||
		new Set(jobEvidence.jobs.map(({ id }) => id)).size !==
			jobEvidence.jobs.length ||
		artifactEvidence.total_count !== artifactEvidence.artifacts.length
	)
		throw new RecoveryDenied();

	function job(name: string) {
		const matches = jobEvidence.jobs.filter((row) => row.name === name);
		const [result] = matches;
		if (
			matches.length !== 1 ||
			!result ||
			String(result.run_id) !== run ||
			String(result.run_attempt) !== attempt ||
			result.head_sha !== executorSha
		)
			throw new RecoveryDenied();
		return result;
	}
	const plan = job("Plan");
	const current = query.phase === "plan" ? plan : job("Apply");
	if (
		String(current.id) !== checkRunId ||
		current.status !== "in_progress" ||
		!current.started_at ||
		!plan.started_at
	)
		throw new RecoveryDenied();

	// Only Plan can run before its registration. Any other job in the
	// protected workflow starts after Plan, and cannot supply either artifact.
	const planStarted = Date.parse(plan.started_at);
	const firstOtherJob = Math.min(
		...jobEvidence.jobs
			.filter((row) => row.id !== plan.id && row.started_at !== null)
			.map((row) => Date.parse(row.started_at ?? "")),
	);
	function registeredArtifact(name: string, started: number, finished: number) {
		const matches = artifactEvidence.artifacts.filter(
			(artifact) => artifact.name === name,
		);
		const [artifact] = matches;
		if (
			matches.length !== 1 ||
			!artifact ||
			artifact.expired ||
			!/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? "") ||
			String(artifact.workflow_run.id) !== run ||
			artifact.workflow_run.head_sha !== executorSha ||
			artifact.workflow_run.head_branch !== "main" ||
			artifact.workflow_run.repository_id !== recoveryRepositoryId ||
			artifact.workflow_run.head_repository_id !== recoveryRepositoryId ||
			Date.parse(artifact.created_at) < started ||
			Date.parse(artifact.created_at) >= finished
		)
			throw new RecoveryDenied();
		return artifact;
	}
	const planArtifact = (kind: "query" | "plan") =>
		registeredArtifact(
			sessionRecoveryArtifactNameV1(kind, attempt, query.planSha256),
			planStarted,
			firstOtherJob,
		);
	const registration = planArtifact("query");
	let finalPlan: SessionRecoveryFinalPlanV1 | undefined;
	if (query.phase === "apply") {
		const approval = job("Approve");
		const artifact = planArtifact("plan");
		const archive = Buffer.from(query.finalPlanArchive, "base64");
		if (
			plan.status !== "completed" ||
			plan.conclusion !== "success" ||
			!plan.completed_at ||
			Date.parse(artifact.created_at) > Date.parse(plan.completed_at) ||
			Date.parse(registration.created_at) > Date.parse(artifact.created_at) ||
			artifact.digest !== `sha256:${query.finalPlanSha256}` ||
			createHash("sha256").update(archive).digest("hex") !==
				query.finalPlanSha256 ||
			approval.status !== "completed" ||
			(approvalReasons.length
				? approval.conclusion !== "success" ||
					!approval.steps.some(
						(step) =>
							step.name === "Record approval" && step.conclusion === "success",
					)
				: approval.conclusion !== "skipped")
		)
			throw new RecoveryDenied();
		try {
			finalPlan = SessionRecoveryFinalPlanV1Schema.parse(
				await readSessionRecoveryPlanArchive(archive),
			);
			const plannedBindings = finalPlan.projection.bindings.map(
				({ allocation: _, writer: __, ...binding }) => binding,
			);
			if (
				finalPlan.query.planSha256 !== query.planSha256 ||
				!isDeepStrictEqual(finalPlan.query.plan, query.plan) ||
				finalPlan.projection.requestSha256 !==
					createHash("sha256")
						.update(JSON.stringify(finalPlan.query))
						.digest("hex") ||
				!isDeepStrictEqual(plannedBindings, query.plan.bindings) ||
				Date.parse(finalPlan.projection.observedAt) < planStarted ||
				Date.parse(finalPlan.projection.observedAt) >
					Date.parse(artifact.created_at) + 999
			)
				throw new RecoveryDenied();
		} catch {
			throw new RecoveryDenied();
		}
	}
	if (query.writerReadback) {
		const writerSha = createHash("sha256")
			.update(JSON.stringify(query.writerReadback))
			.digest("hex");
		const started = Date.parse(current.started_at);
		const observed = Date.parse(query.writerReadback.observedAt);
		if (observed < started) throw new RecoveryDenied();
		const now = Date.now();
		const overlapping = jobEvidence.jobs.filter((row) => {
			if (row.id === current.id) return false;
			const jobStart =
				row.started_at === null ? null : Date.parse(row.started_at);
			const jobEnd =
				row.completed_at === null ? null : Date.parse(row.completed_at);
			// A recorded start through this job with an earlier completion still needs proof.
			if (
				jobStart !== null &&
				jobStart >= started &&
				jobEnd !== null &&
				jobEnd < started
			)
				return true;
			return (
				(jobStart === null
					? row.status === "in_progress" || row.status === "completed"
					: jobStart <= now) &&
				(jobEnd === null || jobEnd >= started)
			);
		});
		if (overlapping.length) {
			if (query.phase !== "apply") throw new RecoveryDenied();
			const approval = job("Approve");
			const candidateRows = jobEvidence.jobs.filter(
				({ name }) => name === "candidate" || name === "candidate / candidate",
			);
			const [candidateRow] = candidateRows;
			if (!candidateRow || candidateRows.length !== 1)
				throw new RecoveryDenied();
			const candidate = job(candidateRow.name);
			const ranCandidate = candidate.name === "candidate / candidate";
			const predecessors = [plan, approval, candidate];

			// The exact workflow establishes prerequisite order. GitHub may give a
			// skipped prerequisite a start timestamp even though it never ran.
			if (
				(ranCandidate && command !== "deploy") ||
				candidate.conclusion !== (ranCandidate ? "success" : "skipped") ||
				predecessors.some(
					({ status, conclusion, started_at, completed_at }) =>
						status !== "completed" ||
						!completed_at ||
						Date.parse(completed_at) > started ||
						(conclusion !== "skipped" &&
							(!started_at ||
								Date.parse(started_at) > Date.parse(completed_at))),
				) ||
				overlapping.some((row) => !predecessors.includes(row))
			)
				throw new RecoveryDenied();
			const [workflow, called] = await Promise.all([
				readWorkflow(recoveryWorkflowPath, executorSha, read),
				ranCandidate
					? readWorkflow(candidateWorkflowPath, executorSha, read)
					: undefined,
			]);
			if (
				!productionJobsSchema.safeParse(workflow).success ||
				(ranCandidate && !candidateJobsSchema.safeParse(called).success)
			)
				throw new RecoveryDenied();
		}
		registeredArtifact(
			sessionRecoveryWriterArtifactNameV1(
				query.phase,
				attempt,
				query.planSha256,
				writerSha,
			),
			Math.max(started, observed - 999),
			Date.now() + 1_001,
		);
	}
	return finalPlan;
}

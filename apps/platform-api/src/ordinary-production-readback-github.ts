import {
	networkMountsPlanProcessPrefixV1,
	type OrdinaryReadbackScopeV1,
	ordinaryReadbackPlanNameV1,
	ordinaryReadbackPlanPrefixV1,
	ordinaryReadbackScopeNameV1,
} from "@agent-infra/contracts/pilot";
import { z } from "zod";
import {
	recoveryRepository,
	recoveryRepositoryId,
	recoveryWorkflowPath,
} from "./session-compute-recovery-github.js";

const repo = z.object({ id: z.number().int() });
const head = z.object({
	head_sha: z.string(),
	head_branch: z.string(),
	event: z.string(),
	head_repository: repo,
});
const runInfo = head.extend({
	id: z.number().int(),
	run_attempt: z.number().int(),
	path: z.string(),
	repository: repo,
	status: z.string(),
	display_title: z.string(),
});
const jobInfo = z.object({
	id: z.number().int(),
	run_id: z.number().int(),
	run_attempt: z.number().int(),
	head_sha: z.string(),
	status: z.string(),
	name: z.string(),
	started_at: z.iso.datetime().nullable(),
	completed_at: z.iso.datetime().nullable(),
	conclusion: z.string().nullable(),
});
const jobsInfo = z.object({
	total_count: z.number().int(),
	jobs: z.array(jobInfo),
});
const artifactsInfo = z.object({
	total_count: z.number().int(),
	artifacts: z.array(
		z.object({
			name: z.string(),
			digest: z.string(),
			created_at: z.iso.datetime(),
			size_in_bytes: z.number().int().nonnegative(),
			expired: z.boolean(),
			workflow_run: z.object({
				id: z.number().int(),
				head_sha: z.string(),
				head_branch: z.string(),
				repository_id: z.number().int(),
				head_repository_id: z.number().int(),
			}),
		}),
	),
});
const commitSha = z.string().regex(/^[a-f0-9]{40}$/u);
const gitObject = z.object({ type: z.string(), sha: commitSha });
const tagInfo = z.object({
	ref: z.string(),
	object: gitObject,
});
const annotatedTag = z.object({ sha: commitSha, object: gitObject });
const publication = z.object({
	workflow_runs: z.array(head.extend({ conclusion: z.string() })),
});

const stableMetadata = new Map<string, { expires: number; value: unknown }>();

export async function verifyOrdinaryNativeBinding(
	scope: OrdinaryReadbackScopeV1,
	jobId: string,
	parent: AbortSignal,
	fetchMetadata: typeof fetch = fetch,
): Promise<boolean | { processesSha256: string }> {
	const origin = `https://api.github.com/repos/${recoveryRepository}`;
	const signal = AbortSignal.any([parent, AbortSignal.timeout(4_000)]);
	const read = async (path: string) => {
		const response = await fetchMetadata(`${origin}/${path}`, {
			signal,
			redirect: "error",
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		if (!response.ok) throw new Error("ORDINARY_NATIVE_BINDING_UNAVAILABLE");
		return response.json();
	};
	// Jobs and artifact registrations are always read live. Reuse only repository
	// and publication provenance within one attempt to stay inside the public API quota.
	const stableRead = async (runKey: string, path: string): Promise<unknown> => {
		if (fetchMetadata !== fetch) return read(path);
		const key = `${runKey}|${path}`;
		const now = Date.now();
		const cached = stableMetadata.get(key);
		if (cached && cached.expires > now) return cached.value;
		for (const [entry, { expires }] of stableMetadata)
			if (expires <= now) stableMetadata.delete(entry);
		const value = await read(path);
		if (stableMetadata.size < 64)
			stableMetadata.set(key, { value, expires: now + 120_000 });
		return value;
	};
	try {
		const { run, attempt, dispatchSha, purpose, phase, target } = scope;
		const runPath = `actions/runs/${run}`;
		const attemptPath = `${runPath}/attempts/${attempt}`;
		const [execution, jobs, registered] = await Promise.all([
			stableRead(attemptPath, attemptPath).then(runInfo.parse),
			read(`${attemptPath}/jobs?per_page=100`).then(jobsInfo.parse),
			read(`${runPath}/artifacts?per_page=100`).then(artifactsInfo.parse),
		]);
		const current = jobs.jobs.filter(
			({ name }) => name === (phase === "plan" ? "Plan" : "Apply"),
		);
		const [job] = current;
		const commands =
			purpose === "network-mounts"
				? [scope.command]
				: phase === "apply"
					? ["deploy"]
					: purpose === "gate"
						? ["deploy", "diff"]
						: ["verify"];
		if (
			String(execution.id) !== run ||
			String(execution.run_attempt) !== attempt ||
			execution.head_sha !== dispatchSha ||
			execution.head_branch !== "main" ||
			execution.path !== recoveryWorkflowPath ||
			execution.repository?.id !== recoveryRepositoryId ||
			execution.head_repository?.id !== recoveryRepositoryId ||
			execution.status !== "in_progress" ||
			execution.event !== "workflow_dispatch" ||
			(purpose === "network-mounts" &&
				phase === "apply" &&
				scope.command === "diff") ||
			!commands.some(
				(command) =>
					execution.display_title ===
					`workflow_dispatch | deploy-production | ${command}`,
			) ||
			jobs.total_count !== jobs.jobs.length ||
			current.length !== 1 ||
			!job ||
			String(job.id) !== jobId ||
			String(job.run_id) !== run ||
			String(job.run_attempt) !== attempt ||
			job.head_sha !== dispatchSha ||
			job.status !== "in_progress" ||
			!job.started_at ||
			registered.total_count !== registered.artifacts.length
		)
			return false;
		const exactRegistration = (
			matches: typeof registered.artifacts,
			name: string,
			start: number,
			end: number,
		) => {
			const [artifact] = matches;
			if (
				matches.length !== 1 ||
				!artifact ||
				artifact.name !== name ||
				artifact.expired ||
				artifact.size_in_bytes < 1 ||
				artifact.size_in_bytes > 4096 ||
				!/^sha256:[0-9a-f]{64}$/u.test(artifact.digest)
			)
				return false;
			const created = Date.parse(artifact.created_at);
			const owner = artifact.workflow_run;
			return (
				created >= start &&
				created <= end &&
				String(owner.id) === run &&
				owner.head_sha === dispatchSha &&
				owner.head_branch === "main" &&
				owner.repository_id === recoveryRepositoryId &&
				owner.head_repository_id === recoveryRepositoryId
			);
		};
		const now = Date.now();
		const started = Date.parse(job.started_at);
		const scopeName = await ordinaryReadbackScopeNameV1(scope);
		if (
			!exactRegistration(
				registered.artifacts.filter(({ name }) => name === scopeName),
				scopeName,
				Math.max(started, now - 120_000),
				now + 1_000,
			)
		)
			return false;
		if (purpose === "verify") return true;

		const planName = await ordinaryReadbackPlanNameV1(scope);
		const planPrefix = ordinaryReadbackPlanPrefixV1(attempt, purpose);
		const selections = registered.artifacts.filter(({ name }) =>
			name.startsWith(planPrefix),
		);
		const plans = jobs.jobs.filter(({ name }) => name === "Plan");
		const [plan] = plans;
		if (phase === "apply") {
			if (
				plans.length !== 1 ||
				!plan?.started_at ||
				!plan.completed_at ||
				plan.head_sha !== dispatchSha ||
				String(plan.run_id) !== run ||
				String(plan.run_attempt) !== attempt ||
				plan.status !== "completed" ||
				plan.conclusion !== "success" ||
				Date.parse(plan.completed_at) > started ||
				!exactRegistration(
					selections,
					planName,
					Date.parse(plan.started_at),
					Date.parse(plan.completed_at),
				)
			)
				return false;
		} else if (!exactRegistration(selections, planName, started, now + 1_000)) {
			return false;
		}
		let authorization: true | { processesSha256: string } = true;
		if (purpose === "network-mounts" && phase === "apply") {
			const prefix = await networkMountsPlanProcessPrefixV1(scope);
			const matches = registered.artifacts.filter(({ name }) =>
				name.startsWith(prefix),
			);
			const name = matches[0]?.name ?? "";
			const processesSha256 = name.slice(prefix.length);
			if (
				!/^[a-f0-9]{64}$/u.test(processesSha256) ||
				!exactRegistration(
					matches,
					name,
					Date.parse(plan!.started_at!),
					Date.parse(plan!.completed_at!),
				)
			)
				return false;
			authorization = { processesSha256 };
		}

		if (purpose === "network-mounts" && scope.command === "rollback") {
			if (phase === "plan") return true;
			const approvals = jobs.jobs.filter(({ name }) => name === "Approve");
			const [approval] = approvals;
			const approved =
				approvals.length === 1 &&
				approval !== undefined &&
				String(approval.run_id) === run &&
				String(approval.run_attempt) === attempt &&
				approval.head_sha === dispatchSha &&
				approval.status === "completed" &&
				approval.conclusion === "success" &&
				!!approval.started_at &&
				!!approval.completed_at &&
				Date.parse(approval.started_at) >= Date.parse(plan!.completed_at!) &&
				Date.parse(approval.completed_at) <= started;
			return approved ? authorization : false;
		}
		const candidate = scope.candidate;
		if (!candidate.version)
			return candidate.sourceSha === target.sourceSha ? authorization : false;
		const [tag, published] = await Promise.all([
			stableRead(attemptPath, `git/ref/tags/${candidate.version}`).then(
				tagInfo.parse,
			),
			stableRead(
				attemptPath,
				`actions/workflows/publish-images.yml/runs?branch=${candidate.version}&event=push&status=success&per_page=1`,
			).then(publication.parse),
		]);
		let object = tag.object;
		for (let depth = 0; object.type === "tag" && depth < 5; depth++) {
			const annotated = annotatedTag.parse(
				await stableRead(attemptPath, `git/tags/${object.sha}`),
			);
			if (annotated.sha !== object.sha) return false;
			object = annotated.object;
		}
		const release = published.workflow_runs?.[0];
		const publishedCandidate =
			tag.ref === `refs/tags/${candidate.version}` &&
			object.type === "commit" &&
			object.sha === candidate.sourceSha &&
			release?.head_sha === candidate.sourceSha &&
			release.head_branch === candidate.version &&
			release.event === "push" &&
			release.conclusion === "success" &&
			release.head_repository?.id === recoveryRepositoryId;
		return publishedCandidate ? authorization : false;
	} catch {
		return false;
	}
}

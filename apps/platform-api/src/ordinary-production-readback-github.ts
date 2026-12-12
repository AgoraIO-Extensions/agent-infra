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
});
const tagInfo = z.object({
	ref: z.string(),
	object: z.object({ type: z.string(), sha: z.string() }),
});
const publication = z.object({
	workflow_runs: z.array(head.extend({ conclusion: z.string() })),
});

export type OrdinaryNativeBinding = {
	run: string;
	attempt: string;
	dispatchSha: string;
	phase: "plan" | "apply";
	purpose: "gate" | "verify";
	target: { sourceSha: string };
	candidate?: { sourceSha: string; version?: string };
};

export async function verifyOrdinaryNativeBinding(
	scope: OrdinaryNativeBinding,
	jobId: string,
	parent: AbortSignal,
	fetchMetadata: typeof fetch = fetch,
): Promise<boolean> {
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
	try {
		const { run, attempt, dispatchSha, purpose, phase, candidate, target } =
			scope;
		const [execution, job] = await Promise.all([
			read(`actions/runs/${run}/attempts/${attempt}`).then(runInfo.parse),
			read(`actions/jobs/${jobId}`).then(jobInfo.parse),
		]);
		const commands =
			phase === "apply"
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
			!commands.some(
				(command) =>
					execution.display_title ===
					`workflow_dispatch | deploy-production | ${command}`,
			) ||
			String(job.id) !== jobId ||
			String(job.run_id) !== run ||
			String(job.run_attempt) !== attempt ||
			job.head_sha !== dispatchSha ||
			job.status !== "in_progress" ||
			job.name !== (phase === "plan" ? "Plan" : "Apply")
		)
			return false;
		if (!candidate || candidate.sourceSha === target.sourceSha) return true;
		if (!candidate.version) return false;
		const [tag, published] = await Promise.all([
			read(`git/ref/tags/${candidate.version}`).then(tagInfo.parse),
			read(
				`actions/workflows/publish-images.yml/runs?branch=${candidate.version}&event=push&status=success&per_page=1`,
			).then(publication.parse),
		]);
		const release = published.workflow_runs?.[0];
		return (
			tag.ref === `refs/tags/${candidate.version}` &&
			tag.object?.type === "commit" &&
			tag.object.sha === candidate.sourceSha &&
			release?.head_sha === candidate.sourceSha &&
			release.head_branch === candidate.version &&
			release.event === "push" &&
			release.conclusion === "success" &&
			release.head_repository?.id === recoveryRepositoryId
		);
	} catch {
		return false;
	}
}

const repository = "AgoraIO-Extensions/agent-infra";
const api = "https://api.github.com/repos/" + repository + "/";
export const assemblyWorkflow = ".github/workflows/assemble-ack-4405-publication.yml";
const environment = "ack-4405-publication-assembly";
const planTitle = "ack-4405-publication | plan";
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const numberPattern = /^[1-9][0-9]{0,15}$/u;
export const assemblyPlanReference = /^([1-9][0-9]{0,15})\/([1-9][0-9]{0,15})$/u;

export type AssemblyExecutor = { source: string; tree: string; run: string; attempt: string };
export type ReadAssemblyEvidence = (path: string, mode?: "log" | "public") => Promise<string>;
type Row = Record<string, any>;

export class AssemblyPlanError extends Error {
	constructor() {
		super("ACK_4405_PUBLICATION_PLAN_SOURCE_UNVERIFIED");
	}
}

function requireProof(value: unknown): asserts value {
	if (!value) throw new AssemblyPlanError();
}

const nativeId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function assemblyExecutor(env: NodeJS.ProcessEnv, tree: string): AssemblyExecutor {
	const { GITHUB_SHA: source = "", GITHUB_RUN_ID: run = "", GITHUB_RUN_ATTEMPT: attempt = "" } = env;
	requireProof(sourcePattern.test(source) && sourcePattern.test(tree) && numberPattern.test(run) && numberPattern.test(attempt) &&
		nativeId(Number(run)) && nativeId(Number(attempt)));
	return { source, tree, run, attempt };
}

export function executorReceipt(executor: AssemblyExecutor) {
	return { executorSource: executor.source, executorTree: executor.tree, executorRun: executor.run, executorAttempt: executor.attempt };
}

export function githubAssemblyEvidence(token: string | undefined): ReadAssemblyEvidence {
	return async (path, mode) => {
		requireProof(token);
		const response = await fetch(api + path, {
			headers: mode === "public" ? {} : { Authorization: "Bearer " + token },
			redirect: mode === "log" ? "follow" : "error",
			signal: AbortSignal.timeout(20_000),
		});
		requireProof(response.ok && new URL(response.url).protocol === "https:");
		return await response.text();
	};
}

export async function readAssemblyPlan(reference: string, approved: string, current: AssemblyExecutor,
	env: NodeJS.ProcessEnv, read: ReadAssemblyEvidence) {
	try {
		const json = async (path: string, mode?: "public"): Promise<Row> => JSON.parse(await read(path, mode));
		const sameRepo = (repo: Row) => repo?.full_name === repository && nativeId(repo.id) &&
			String(repo.id) === env.GITHUB_REPOSITORY_ID && nativeId(repo.owner?.id) && String(repo.owner.id) === env.GITHUB_REPOSITORY_OWNER_ID;
		const boundRun = async (id: number, attempt: number) => {
			requireProof(nativeId(id) && nativeId(attempt) && String(id) !== current.run);
			const path = `actions/runs/${id}/attempts/${attempt}`;
			const run = await json(path);
			requireProof(run.id === id && run.run_attempt === attempt && run.workflow_id === 440870304 && run.path === assemblyWorkflow &&
				run.event === "workflow_dispatch" && run.head_branch === "main" && run.display_title === planTitle &&
				run.status === "completed" && run.conclusion === "success" && nativeId(run.check_suite_id) &&
				sameRepo(run.repository) && sameRepo(run.head_repository) && sourcePattern.test(run.head_sha ?? "") &&
				(reference || run.head_sha === current.source));
			const jobs = await json(path + "/jobs");
			requireProof(jobs.total_count === 1 && jobs.jobs?.length === 1);
			const [job] = jobs.jobs;
			requireProof(nativeId(job.id) && job.name === "assemble" && job.run_id === id && job.run_attempt === attempt &&
				job.head_sha === run.head_sha && job.status === "completed" && job.conclusion === "success" &&
				job.steps?.filter((step: Row) => step.name === "Download trusted executor code" && step.conclusion === "success").length === 1 &&
				job.steps?.filter((step: Row) => step.name === "Assemble original ACK publication channel" && step.conclusion === "success").length === 1);
			// The repository's public check run exposes the linked deployment without granting the writer new permissions.
			const check = await json(`check-runs/${job.id}`, "public");
			requireProof(check.id === job.id && check.head_sha === run.head_sha && check.check_suite?.id === run.check_suite_id &&
				check.app?.slug === "github-actions" && check.status === "completed" && check.conclusion === "success" &&
				check.details_url === `https://github.com/${repository}/actions/runs/${id}/job/${job.id}` &&
				nativeId(check.deployment?.id) && check.deployment.environment === environment &&
				check.deployment.original_environment === environment && check.deployment.repository_url === api.slice(0, -1));
			const log = await read(`actions/jobs/${job.id}/logs`, "log");
			const planned = log.split(/\r?\n/u).flatMap((line) => {
				const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z (\{.*\})$/u.exec(line);
				if (!match) return [];
				const candidate = JSON.parse(match[1]!);
				return candidate?.status === "planned" ? [candidate] : [];
			});
			requireProof(planned.length === 1 && planned[0].executorSource === run.head_sha && digestPattern.test(planned[0].plan ?? ""));
			if (planned[0].plan !== approved) return undefined;
			const commit = await json(`git/commits/${run.head_sha}`);
			requireProof(commit.sha === run.head_sha && sourcePattern.test(commit.tree?.sha ?? ""));
			if (run.head_sha === current.source) {
				requireProof(commit.tree.sha === current.tree);
			} else {
				const ancestry = await json(`compare/${run.head_sha}...${current.source}?per_page=1`);
				requireProof(ancestry.status === "ahead" && ancestry.base_commit?.sha === run.head_sha &&
					ancestry.merge_base_commit?.sha === run.head_sha);
			}
			const executor = { source: run.head_sha, tree: commit.tree.sha, run: String(id), attempt: String(attempt) };
			return { executor, receipt: planned[0] as Row };
		};

		if (reference) {
			const match = assemblyPlanReference.exec(reference);
			requireProof(match);
			const original = await boundRun(Number(match[1]), Number(match[2]));
			requireProof(original);
			return original;
		}

		// The original digest-only invocation searches the current source, and still needs one exact match.
		const list = await json(`actions/workflows/440870304/runs?branch=main&event=workflow_dispatch&status=success&head_sha=${current.source}&per_page=20`);
		requireProof(Array.isArray(list.workflow_runs) && list.total_count === list.workflow_runs.length && list.total_count <= 20);
		const matches = [];
		for (const row of list.workflow_runs) {
			if (row.display_title !== planTitle) continue;
			const original = await boundRun(row.id, row.run_attempt);
			if (original) matches.push(original);
		}
		requireProof(matches.length === 1);
		return matches[0]!;
	} catch {
		throw new AssemblyPlanError();
	}
}

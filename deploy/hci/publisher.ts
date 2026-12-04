import { randomUUID } from "node:crypto";
import { digest, object, type PortalClient, target } from "./portal.ts";

export const chartCommit = "5c3f22d1d4b7d264290a6a1a6105544b08bfbb61";
const chartPackage =
	"64efb5ab420beed10ff2f1f337e02745f1f4ba5efba3b23b9e7221366f3dc8";
const source = "17da63a6f600c844d5365290c1e754ae2554a6b2";
const image =
	"sha256:c5df85a90ba4e84110e7e444c127126e9807cd30a459ad0cefd2d8091dada6ab";
const sha = /^[0-9a-f]{40}$/u;
const sha256 = /^[0-9a-f]{64}$/u;
const states = [
	"created",
	"modified",
	"dryrun-running",
	"dryrun-failed",
	"dryrun-successful",
	"committing",
	"committed-failed",
	"committed-successful",
	"deployed-failed",
	"deployed-successful",
	"canceled",
] as const;
type PortalStatus = (typeof states)[number];

export type Candidate = Readonly<{
	privateCommit: string;
	chartCommit: string;
	chartPackage: string;
	source: string;
	image: string;
	published: string;
	prHead: string;
	prChecks: string;
	daily: string;
	projectId: number;
	envId: number;
	releaseId: number;
	subjectId: number;
	subject: string;
	releaseDigest: string;
	clusterValuesDigest: string;
	taskSettingsDigest: string;
	dryrunDigest: string;
}>;

export type Site = Readonly<{
	namespaceUid: string;
	revision: number;
	nativeConfig: string;
	reservation: string;
	materials: string;
}>;

type Phase =
	| "reserved"
	| "creating"
	| "created"
	| "dryrunning"
	| "ready"
	| "committing";
export type PlanRecord = Readonly<{
	candidate: string;
	executor: string;
	taskId: string;
	siteDigest: string;
	baseRevision: number;
	phase: Phase;
}>;
export type JournalRecord = Readonly<{ version: string; plan: PlanRecord }>;

export type PublisherRuntime = Readonly<{
	portal: PortalClient;
	// The protected provider must verify approvals and evidence before returning candidate data.
	approvedCandidate(privateCommit: string): Promise<Candidate>;
	// Must read the external reservation, HCI release, namespace and material objects for this candidate.
	readSite(candidate: Candidate): Promise<Site>;
	verifyDeployed(candidate: Candidate, taskId: string): Promise<number>;
	journal: {
		read(): Promise<JournalRecord | null>;
		compareAndSet(
			previousVersion: string | null,
			next: PlanRecord,
		): Promise<boolean>;
	};
}>;

export type Dispatch = Readonly<{
	privateCommit: string;
	candidateDigest: string;
	executor: string;
}>;

function rejectUnless(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function checkCandidate(candidate: Candidate, input: Dispatch) {
	rejectUnless(
		digest(candidate) === input.candidateDigest &&
			candidate.privateCommit === input.privateCommit &&
			candidate.source === source &&
			candidate.image === image &&
			candidate.chartCommit === chartCommit &&
			candidate.chartPackage === chartPackage &&
			sha.test(candidate.prHead) &&
			[
				candidate.published,
				candidate.prChecks,
				candidate.daily,
				candidate.releaseDigest,
				candidate.clusterValuesDigest,
				candidate.taskSettingsDigest,
				candidate.dryrunDigest,
			].every((field) => sha256.test(field)) &&
			[
				candidate.projectId,
				candidate.envId,
				candidate.releaseId,
				candidate.subjectId,
			].every(positiveInteger) &&
			typeof candidate.subject === "string" &&
			candidate.subject.length > 0,
		"CANDIDATE_REJECTED",
	);
}

function portalStatus(task: Record<string, unknown>) {
	const status = states.find((value) => value === task.status);
	rejectUnless(
		status && status !== "modified",
		"PORTAL_TASK_MODIFIED_OR_UNKNOWN",
	);
	return status;
}

function checkTask(value: unknown, id: string, candidate: Candidate) {
	const task = object(value);
	const configuration = object(task.latest_commit_configuration);
	rejectUnless(
		task.task_id === id &&
			task.project_id === candidate.projectId &&
			task.env_id === candidate.envId &&
			task.release_id === candidate.releaseId &&
			task.creator === candidate.subject &&
			task.modifier === candidate.subject &&
			(task.operator === undefined || task.operator === candidate.subject) &&
			digest(task.clusters) === digest([target.cluster]) &&
			(configuration.release_override === undefined ||
				digest(configuration.release_override) === digest({})) &&
			digest(object(task.task_info).created_params) === digest(configuration) &&
			configuration.env === target.env &&
			configuration.release === target.release &&
			digest(configuration.selector) === digest([target.cluster]) &&
			!configuration.app_version &&
			!configuration.skip_dry_run &&
			digest(task.deployment_dryrun_params) === candidate.taskSettingsDigest &&
			object(object(task.task_info).release).commit === chartCommit,
		"PORTAL_TASK_BINDING_MISMATCH",
	);
	return { status: portalStatus(task), task };
}

function dryrunDigest(value: unknown) {
	const { state, workflow } = object(value);
	rejectUnless(
		Array.isArray(workflow) && workflow.length > 0,
		"PORTAL_DRYRUN_DIFF_MISMATCH",
	);
	rejectUnless(
		typeof state === "string" && state.length > 0,
		"PORTAL_DRYRUN_DIFF_MISMATCH",
	);
	return digest({ state, workflow });
}

async function assertUnoccupied(
	portal: PortalClient,
	candidate: Candidate,
	ownId: string,
) {
	let seen = 0;
	let count: number | undefined;
	for (let page = 1; ; page++) {
		const data = object(
			await portal.page(
				page,
				candidate.projectId,
				candidate.envId,
				candidate.releaseId,
			),
		);
		rejectUnless(
			data.page_number === page &&
				data.page_size === 50 &&
				typeof data.count === "number" &&
				Number.isSafeInteger(data.count) &&
				data.count >= 0 &&
				(count === undefined || count === data.count),
			"PORTAL_OCCUPANCY_UNKNOWN",
		);
		count = data.count;
		const tasks = data.data_set ?? [];
		rejectUnless(
			Array.isArray(tasks) && tasks.length === Math.min(50, count - seen),
			"PORTAL_OCCUPANCY_UNKNOWN",
		);
		for (const entry of tasks) {
			const task = object(entry);
			rejectUnless(
				task.project_id === candidate.projectId &&
					task.env_id === candidate.envId &&
					task.release_id === candidate.releaseId &&
					Array.isArray(task.clusters),
				"PORTAL_OCCUPANCY_UNKNOWN",
			);
			if (task.task_id === ownId || !task.clusters.includes(target.cluster))
				continue;
			const status = portalStatus(task);
			rejectUnless(
				status === "canceled" ||
					status === "deployed-successful" ||
					status === "dryrun-failed",
				"SUPPLIER_RELEASE_OCCUPIED",
			);
		}
		seen += tasks.length;
		if (seen === count) return;
	}
}

async function readPortal(portal: PortalClient, approved: Candidate) {
	const [identity, rawClusters, rawRelease, values] = await Promise.all([
		portal.identity(),
		portal.clusters(),
		portal.release(),
		portal.clusterValues(),
	]);
	const principal = object(identity);
	rejectUnless(
		principal.id === approved.subjectId &&
			principal.email === approved.subject &&
			principal.user_type === 2 &&
			principal.disabled === false &&
			principal.admin === false &&
			Array.isArray(principal.groups),
		"PORTAL_IDENTITY_MISMATCH",
	);
	const groups = principal.groups
		.map(object)
		.filter((group) => group.project_id === approved.projectId);
	const group = groups[0];
	rejectUnless(
		groups.length === 1 &&
			group?.project_name === target.project &&
			group.role === 2 &&
			group.coverage_all === false &&
			Array.isArray(group.develop_permissions),
		"PORTAL_PERMISSIONS_MISMATCH",
	);
	const permissions = group.develop_permissions
		.map(object)
		.filter((entry) => entry.id === approved.envId);
	rejectUnless(
		permissions.length === 1 &&
			permissions[0]?.env_name === target.env &&
			Array.isArray(permissions[0].permissions) &&
			digest([...permissions[0].permissions].sort()) ===
				digest(["commit", "dryrun"]),
		"PORTAL_PERMISSIONS_MISMATCH",
	);
	rejectUnless(
		Array.isArray(rawClusters) &&
			rawClusters
				.map(object)
				.filter(
					(cluster) =>
						cluster.cluster === target.cluster &&
						cluster.env_id === approved.envId,
				).length === 1,
		"PORTAL_CLUSTER_MISMATCH",
	);
	const release = object(rawRelease);
	rejectUnless(
		release.id === approved.releaseId &&
			release.env_id === approved.envId &&
			release.name === target.release &&
			release.commit === chartCommit &&
			release.chart_path === "agents-anywhere" &&
			digest(release) === approved.releaseDigest &&
			digest(values) === approved.clusterValuesDigest,
		"PORTAL_RELEASE_MISMATCH",
	);
	return (
		release.always_use_default_service_artifacts === true &&
		release.disabled_change_default_service_artifacts === true
	);
}

export async function publish(
	command: "plan" | "apply" | "status" | "verify",
	input: Dispatch,
	runtime?: PublisherRuntime,
) {
	rejectUnless(runtime, "SUPPLIER_EXECUTION_UNAVAILABLE");
	rejectUnless(
		sha.test(input.privateCommit) &&
			sha256.test(input.candidateDigest) &&
			sha.test(input.executor),
		"INVALID_CANDIDATE_REFERENCE",
	);
	const supplier = runtime;
	const { portal, journal } = supplier;
	const candidate = await runtime.approvedCandidate(input.privateCommit);
	checkCandidate(candidate, input);
	let entry = await journal.read();

	async function persist(next: PlanRecord) {
		rejectUnless(
			await journal.compareAndSet(entry?.version ?? null, next),
			"SUPPLIER_JOURNAL_CHANGED",
		);
		entry = await journal.read();
		rejectUnless(
			entry && digest(entry.plan) === digest(next),
			"SUPPLIER_JOURNAL_CHANGED",
		);
	}

	if (entry) {
		rejectUnless(
			entry.plan.candidate === input.candidateDigest &&
				entry.plan.executor === input.executor,
			"PLAN_DRIFT",
		);
	}
	if (command === "plan" && !entry) {
		const site = await supplier.readSite(candidate);
		rejectUnless(
			positiveInteger(site.revision) &&
				!!site.namespaceUid &&
				sha256.test(site.nativeConfig) &&
				!!site.reservation &&
				sha256.test(site.materials),
			"SITE_EVIDENCE_MISSING",
		);
		await readPortal(portal, candidate);
		const taskId = randomUUID();
		await assertUnoccupied(portal, candidate, taskId);
		await persist({
			phase: "reserved",
			taskId,
			candidate: input.candidateDigest,
			executor: input.executor,
			siteDigest: digest(site),
			baseRevision: site.revision,
		});
	}
	rejectUnless(
		entry &&
			entry.plan.candidate === input.candidateDigest &&
			entry.plan.executor === input.executor,
		"PLAN_MISSING_OR_DRIFTED",
	);
	let plan = entry.plan;
	async function phase(next: Phase) {
		await persist({ ...plan, phase: next });
		plan = { ...plan, phase: next };
	}
	async function inspect() {
		const response = await portal.task(plan.taskId);
		return response === null
			? null
			: checkTask(response, plan.taskId, candidate);
	}
	async function checkSite() {
		const site = await supplier.readSite(candidate);
		rejectUnless(digest(site) === plan.siteDigest, "SITE_DRIFT");
		const lockedArtifacts = await readPortal(portal, candidate);
		await assertUnoccupied(portal, candidate, plan.taskId);
		return lockedArtifacts;
	}
	function receipt(status: PortalStatus | "unknown", revision?: number) {
		return {
			candidate: plan.candidate,
			phase: plan.phase,
			portalStatus: status,
			...(revision ? { verifiedRevision: revision } : {}),
		};
	}

	let task = await inspect();
	if (command === "status") return receipt(task?.status ?? "unknown");
	if (command === "verify") {
		rejectUnless(
			task?.status === "deployed-successful" && plan.phase === "committing",
			"DEPLOYMENT_UNCONFIRMED",
		);
		const revision = await runtime.verifyDeployed(candidate, plan.taskId);
		rejectUnless(
			positiveInteger(revision) && revision > plan.baseRevision,
			"DEPLOYMENT_UNCONFIRMED",
		);
		return receipt(task.status, revision);
	}
	if (plan.phase === "committing") return receipt(task?.status ?? "unknown");

	if (command === "plan") {
		if (plan.phase === "reserved") {
			rejectUnless(task === null, "PORTAL_TASK_ALREADY_EXISTS");
			const lockedArtifacts = await checkSite();
			await phase("creating");
			try {
				await portal.create(plan.taskId, lockedArtifacts);
			} catch {
				return receipt((await inspect())?.status ?? "unknown");
			}
			task = await inspect();
		}
		if (plan.phase === "creating" && task?.status === "created")
			await phase("created");
		if (plan.phase === "created" && task?.status === "created") {
			await checkSite();
			await phase("dryrunning");
			try {
				await portal.dryrun(plan.taskId);
			} catch {
				return receipt((await inspect())?.status ?? "unknown");
			}
			task = await inspect();
		}
		if (plan.phase === "dryrunning" && task?.status === "dryrun-successful") {
			rejectUnless(
				dryrunDigest(task.task.dryrun_status) === candidate.dryrunDigest,
				"PORTAL_DRYRUN_DIFF_MISMATCH",
			);
			await checkSite();
			await phase("ready");
		}
		return receipt(task?.status ?? "unknown");
	}

	rejectUnless(
		plan.phase === "ready" && task?.status === "dryrun-successful",
		"PORTAL_DRYRUN_REQUIRED",
	);
	await checkSite();
	task = await inspect();
	rejectUnless(
		task?.status === "dryrun-successful" &&
			dryrunDigest(task.task.dryrun_status) === candidate.dryrunDigest,
		"PORTAL_DRYRUN_DIFF_MISMATCH",
	);
	await phase("committing");
	try {
		await portal.commit(plan.taskId);
	} catch {
		return receipt((await inspect())?.status ?? "unknown");
	}
	return receipt((await inspect())?.status ?? "unknown");
}

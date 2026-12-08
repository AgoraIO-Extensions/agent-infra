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
// A non-nil Go Release round-trips its zero time values and fields without omitempty.
const emptyReleaseOverrides = [
	digest({}),
	digest({
		created_at: "0001-01-01T00:00:00Z",
		updated_at: "0001-01-01T00:00:00Z",
		deleted_at: "0001-01-01T00:00:00Z",
		disabled_change_default_service_artifacts: false,
		remark: "",
		archive: false,
	}),
];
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
type ObservedStatus = PortalStatus | "unknown";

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
	taskConfigurationDigest: string;
	allowedChangesDigest: string;
}>;

export type Site = Readonly<{
	namespaceUid: string;
	revision: number;
	nativeConfig: string;
	reservation: string;
	materials: string;
}>;

export type NativeWriteRequest = Readonly<{
	taskId: string;
	candidate: string;
	site: Site;
	changes: Readonly<{ manifests: string; updates: string }>;
}>;

type Phase =
	| "reserved"
	| "creating"
	| "created"
	| "dryrunning"
	| "ready"
	| "committing";
type CommitResult = Readonly<{
	portalStatus: ObservedStatus;
	observedRevision?: number;
}>;
export type PlanRecord = Readonly<{
	schemaVersion: 2;
	candidate: string;
	executor: string;
	taskId: string;
	siteDigest: string;
	namespaceUid: string;
	baseRevision: number;
	phase: Phase;
	creationStatus?: ObservedStatus;
	dryrunStatus?: ObservedStatus;
	taskBindingDigest?: string;
	dryrunResultDigest?: string;
	nativeWriteDigest?: string;
	commitResult?: CommitResult;
}>;
export type JournalRecord = Readonly<{ version: string; plan: PlanRecord }>;

export type ClosedFailure = Readonly<{
	taskId: string;
	status: "dryrun-failed" | "committed-failed" | "deployed-failed";
	projectId: number;
	envId: number;
	releaseId: number;
	cluster: string;
	namespaceUid: string;
	reservation: string;
	revision: number;
	proofDigest: string;
}>;

export type PublisherRuntime = Readonly<{
	portal: PortalClient;
	// The protected provider must verify approvals and evidence before returning candidate data.
	approvedCandidate(privateCommit: string): Promise<Candidate>;
	// Confirms this candidate owns the sole supplier write window and reads its live HCI inputs.
	readSite(candidate: Candidate): Promise<Site>;
	// Binds validated release history, live workloads and an authoritative proposed write.
	verifyNativeWrite(request: NativeWriteRequest): Promise<string>;
	// Reads the actual Helm release in the fixed namespace even after the original write window ends.
	readRelease(
		candidate: Candidate,
	): Promise<Pick<Site, "namespaceUid" | "revision">>;
	// Loads a verified supplier-owner record of the reconciled release and closed write window.
	readClosedFailure(taskId: string): Promise<ClosedFailure | null>;
	verifyDeployed(candidate: Candidate, taskId: string): Promise<number>;
	journal: {
		read(candidateDigest: string): Promise<JournalRecord | null>;
		// Updates the record identified by next.candidate.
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
			!Object.hasOwn(candidate, "dryrunDigest") &&
			!Object.hasOwn(candidate, "taskSettingsDigest") &&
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
				candidate.taskConfigurationDigest,
				candidate.allowedChangesDigest,
			].every((field) => typeof field === "string" && sha256.test(field)) &&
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
	// Only these Deployment DTO fields can change as Portal advances a task.
	const {
		status: _status,
		operator: _operator,
		updated_at: _updated,
		commit_time: _commitTime,
		error_msg: _error,
		dryrun_status: _dryrun,
		deployment_status: _deployment,
		...binding
	} = task;
	const status = portalStatus(task);
	const configuration = object(task.latest_commit_configuration);
	const info = object(task.task_info);
	const release = object(info.release);
	const settings = object(task.deployment_dryrun_params);
	const chart = object(object(settings.release_settings).helmChart);
	const git = object(chart.gitRepositorySpec);
	rejectUnless(
		Object.keys(binding).every((field) =>
			[
				"id",
				"created_at",
				"deleted_at",
				"creator",
				"modifier",
				"task_id",
				"project_id",
				"env_id",
				"release_id",
				"clusters",
				"latest_commit_configuration",
				"task_info",
				"deployment_dryrun_params",
				"runtimes",
			].includes(field),
		) &&
			task.runtimes == null &&
			task.task_id === id &&
			task.project_id === candidate.projectId &&
			task.env_id === candidate.envId &&
			task.release_id === candidate.releaseId &&
			task.creator === candidate.subject &&
			task.modifier === candidate.subject &&
			task.operator ===
				(status === "created" ? undefined : candidate.subject) &&
			digest(task.clusters) === digest([target.cluster]) &&
			Object.keys(configuration).every((field) =>
				[
					"task_id",
					"env",
					"release",
					"selector",
					"skip_dry_run",
					"release_override",
				].includes(field),
			) &&
			(configuration.release_override === undefined ||
				emptyReleaseOverrides.includes(
					digest(configuration.release_override),
				)) &&
			Object.keys(info).length === 2 &&
			digest(info.created_params) === digest(configuration) &&
			configuration.task_id === id &&
			configuration.env === target.env &&
			configuration.release === target.release &&
			digest(configuration.selector) === digest([target.cluster]) &&
			(configuration.skip_dry_run === undefined ||
				configuration.skip_dry_run === false) &&
			release.id === candidate.releaseId &&
			release.env_id === candidate.envId &&
			release.name === target.release &&
			release.commit === chartCommit &&
			settings.release === target.release &&
			digest(settings.virtualClusterIDs) === digest([target.cluster]) &&
			object(git.reference).commit === chartCommit &&
			!Object.hasOwn(git, "gitCredential") &&
			digest({ release, settings }) === candidate.taskConfigurationDigest,
		"PORTAL_TASK_BINDING_MISMATCH",
	);
	return { status, task, bindingDigest: digest(binding) };
}

function validatedDryrunResult(
	task: Record<string, unknown>,
	candidate: Candidate,
) {
	const result = object(task.dryrun_status);
	const { state, reason, started, finished, workflow, ...extra } = result;
	// Demeter returns at WaitUserConfirm, while the one Helm dryrun step has finished.
	rejectUnless(
		state === "Running" &&
			reason === "" &&
			positiveInteger(started) &&
			finished === 0 &&
			Object.keys(extra).length === 0 &&
			Array.isArray(workflow) &&
			workflow.length === 1 &&
			(task.error_msg === undefined || task.error_msg === "") &&
			task.deployment_status === undefined,
		"PORTAL_DRYRUN_DIFF_MISMATCH",
	);
	const {
		name,
		desc,
		state: stepState,
		diff,
		updates,
		manifests,
		...stepExtra
	} = object(workflow[0]);
	rejectUnless(
		name === target.cluster &&
			desc === "" &&
			stepState === "Succeeded" &&
			Object.keys(stepExtra).length === 0 &&
			typeof diff === "string" &&
			typeof updates === "string" &&
			typeof manifests === "string" &&
			manifests.length > 0 &&
			digest({ diff, updates, manifests }) === candidate.allowedChangesDigest,
		"PORTAL_DRYRUN_DIFF_MISMATCH",
	);
	return { taskDigest: digest(task), changes: { manifests, updates } };
}

export async function verifySupplierVacancy(
	runtime: PublisherRuntime,
	candidate: Candidate,
	ownId: string | null,
	site: Pick<Site, "namespaceUid" | "revision" | "reservation">,
) {
	const { portal } = runtime;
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
			if (!task.clusters.includes(target.cluster)) continue;
			const taskId = task.task_id;
			rejectUnless(
				typeof taskId === "string" && taskId.trim().length > 0,
				"PORTAL_OCCUPANCY_UNKNOWN",
			);
			const status = portalStatus(task);
			if (
				(ownId && taskId === ownId) ||
				status === "canceled" ||
				status === "deployed-successful"
			)
				continue;
			rejectUnless(
				status === "dryrun-failed" ||
					status === "committed-failed" ||
					status === "deployed-failed",
				"SUPPLIER_RELEASE_OCCUPIED",
			);
			const closed = await runtime.readClosedFailure(taskId);
			rejectUnless(
				closed &&
					closed.taskId === taskId &&
					closed.status === status &&
					closed.projectId === candidate.projectId &&
					closed.envId === candidate.envId &&
					closed.releaseId === candidate.releaseId &&
					closed.cluster === target.cluster &&
					closed.namespaceUid === site.namespaceUid &&
					!!closed.reservation &&
					closed.reservation !== site.reservation &&
					positiveInteger(closed.revision) &&
					closed.revision <= site.revision &&
					sha256.test(closed.proofDigest),
				"SUPPLIER_RELEASE_OCCUPIED",
			);
		}
		seen += tasks.length;
		if (seen === count) return;
	}
}

export async function verifyPortalRegistration(
	portal: PortalClient,
	approved: Candidate,
) {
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
	const readOnly = command === "status" || command === "verify";
	let entry = await journal.read(input.candidateDigest);

	if (entry) {
		rejectUnless(
			entry.plan.schemaVersion === 2 &&
				(!["created", "dryrunning", "ready", "committing"].includes(
					entry.plan.phase,
				) ||
					sha256.test(entry.plan.taskBindingDigest ?? "")) &&
				(!["ready", "committing"].includes(entry.plan.phase) ||
					sha256.test(entry.plan.dryrunResultDigest ?? "")),
			"SUPPLIER_JOURNAL_INCOMPATIBLE",
		);
	}
	const candidate = await supplier.approvedCandidate(input.privateCommit);
	checkCandidate(candidate, input);

	async function persist(next: PlanRecord) {
		rejectUnless(
			await journal.compareAndSet(entry?.version ?? null, next),
			"SUPPLIER_JOURNAL_CHANGED",
		);
		entry = await journal.read(input.candidateDigest);
		rejectUnless(
			entry && digest(entry.plan) === digest(next),
			"SUPPLIER_JOURNAL_CHANGED",
		);
	}

	if (entry) {
		// Once commit intent exists, apply can only read Portal and reconcile the journal.
		const recovering = command === "apply" && entry.plan.phase === "committing";
		rejectUnless(
			entry.plan.candidate === input.candidateDigest &&
				sha.test(entry.plan.executor) &&
				(readOnly || recovering || entry.plan.executor === input.executor),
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
		await verifyPortalRegistration(portal, candidate);
		const taskId = randomUUID();
		await verifySupplierVacancy(supplier, candidate, taskId, site);
		await persist({
			schemaVersion: 2,
			phase: "reserved",
			taskId,
			candidate: input.candidateDigest,
			executor: input.executor,
			siteDigest: digest(site),
			namespaceUid: site.namespaceUid,
			baseRevision: site.revision,
		});
	}
	rejectUnless(entry, "PLAN_MISSING_OR_DRIFTED");
	let plan = entry.plan;
	async function update(fields: Partial<PlanRecord>) {
		const next = { ...plan, ...fields };
		if (digest(next) === digest(plan)) return;
		await persist(next);
		plan = next;
	}
	async function inspect(allowUnavailable = false) {
		const response = await portal.task(plan.taskId).catch((error: unknown) => {
			if (!allowUnavailable) throw error;
			return null;
		});
		if (response === null) return null;
		const task = checkTask(response, plan.taskId, candidate);
		rejectUnless(
			plan.taskBindingDigest === undefined ||
				plan.taskBindingDigest === task.bindingDigest,
			"PORTAL_TASK_BINDING_MISMATCH",
		);
		return task;
	}
	async function checkSite() {
		checkCandidate(
			await supplier.approvedCandidate(input.privateCommit),
			input,
		);
		const site = await supplier.readSite(candidate);
		rejectUnless(digest(site) === plan.siteDigest, "SITE_DRIFT");
		const lockedArtifacts = await verifyPortalRegistration(portal, candidate);
		await verifySupplierVacancy(supplier, candidate, plan.taskId, site);
		return { lockedArtifacts, site };
	}
	function receipt(
		status: ObservedStatus,
		observedRevision?: number,
		verifiedRevision?: number,
	) {
		return {
			candidate: plan.candidate,
			phase: plan.phase,
			portalStatus: status,
			...(observedRevision === undefined ? {} : { observedRevision }),
			...(verifiedRevision === undefined ? {} : { verifiedRevision }),
		};
	}

	async function reconcileCommit() {
		const [task, live] = await Promise.all([
			inspect(true),
			supplier.readRelease(candidate).catch(() => null),
		]);
		rejectUnless(
			live === null ||
				(live.namespaceUid === plan.namespaceUid &&
					positiveInteger(live.revision)),
			"SITE_DRIFT",
		);
		if (!readOnly) {
			const observedRevision =
				live?.revision ?? plan.commitResult?.observedRevision;
			await update({
				commitResult: {
					portalStatus:
						task?.status ?? plan.commitResult?.portalStatus ?? "unknown",
					...(observedRevision === undefined ? {} : { observedRevision }),
				},
			});
		}
		if (command !== "verify")
			return receipt(task?.status ?? "unknown", live?.revision);
		rejectUnless(
			task?.status === "deployed-successful" &&
				live &&
				live.revision > plan.baseRevision,
			"DEPLOYMENT_UNCONFIRMED",
		);
		const revision = await supplier.verifyDeployed(candidate, plan.taskId);
		rejectUnless(revision === live.revision, "DEPLOYMENT_UNCONFIRMED");
		return receipt(task.status, live.revision, revision);
	}

	if (plan.phase === "committing") return reconcileCommit();
	let task = await inspect(
		plan.phase === "creating" || plan.phase === "dryrunning",
	);
	function checkReadyResult(observed: typeof task) {
		rejectUnless(
			observed?.status === "dryrun-successful",
			"PORTAL_DRYRUN_REQUIRED",
		);
		const dryrun = validatedDryrunResult(observed.task, candidate);
		rejectUnless(
			dryrun.taskDigest === plan.dryrunResultDigest,
			"PORTAL_DRYRUN_DIFF_MISMATCH",
		);
		return dryrun;
	}
	async function checkNativeWrite(site: Site, dryrun: ReturnType<typeof validatedDryrunResult>) {
		const evidence = await supplier.verifyNativeWrite({
			taskId: plan.taskId,
			candidate: plan.candidate,
			site,
			changes: dryrun.changes,
		});
		rejectUnless(typeof evidence === "string" && sha256.test(evidence), "HCI_NATIVE_WRITE_EVIDENCE_INVALID");
		return digest({
			candidate: plan.candidate,
			executor: plan.executor,
			taskId: plan.taskId,
			site,
			dryrunResultDigest: dryrun.taskDigest,
			evidence,
		});
	}
	if (command === "status") {
		if (plan.phase === "ready" && task?.status === "dryrun-successful")
			checkReadyResult(task);
		return receipt(task?.status ?? "unknown");
	}
	if (command === "verify") throw new Error("DEPLOYMENT_UNCONFIRMED");

	if (command === "plan") {
		if (plan.phase === "ready") {
			checkReadyResult(task);
			rejectUnless(sha256.test(plan.nativeWriteDigest ?? ""), "HCI_NATIVE_WRITE_EVIDENCE_MISSING");
			return receipt(task?.status ?? "unknown");
		}
		if (plan.phase === "reserved") {
			rejectUnless(task === null, "PORTAL_TASK_ALREADY_EXISTS");
			const { lockedArtifacts } = await checkSite();
			await update({ phase: "creating", creationStatus: "unknown" });
			await portal.create(plan.taskId, lockedArtifacts).catch(() => {});
			task = await inspect(true);
		}
		if (plan.phase === "creating") {
			await update({
				creationStatus: task?.status ?? plan.creationStatus ?? "unknown",
				...(task?.status === "created"
					? {
							phase: "created",
							taskBindingDigest: task.bindingDigest,
						}
					: {}),
			});
		}
		if (plan.phase === "created" && task?.status === "created") {
			await checkSite();
			task = await inspect();
			rejectUnless(
				task?.status === "created" && task.task.dryrun_status === undefined,
				"PORTAL_TASK_BINDING_MISMATCH",
			);
			await update({ phase: "dryrunning", dryrunStatus: "unknown" });
			await portal.dryrun(plan.taskId).catch(() => {});
			task = await inspect(true);
		}
		if (plan.phase === "dryrunning") {
			if (task?.status === "dryrun-successful") {
				const { site } = await checkSite();
				task = await inspect();
				rejectUnless(
					task?.status === "dryrun-successful",
					"PORTAL_DRYRUN_REQUIRED",
				);
				const dryrun = validatedDryrunResult(task.task, candidate);
				const nativeWriteDigest = await checkNativeWrite(site, dryrun);
				await update({
					phase: "ready",
					dryrunStatus: task.status,
					dryrunResultDigest: dryrun.taskDigest,
					nativeWriteDigest,
				});
			} else {
				await update({
					dryrunStatus: task?.status ?? plan.dryrunStatus ?? "unknown",
				});
			}
		}
		return receipt(task?.status ?? "unknown");
	}

	rejectUnless(
		plan.phase === "ready" && task?.status === "dryrun-successful",
		"PORTAL_DRYRUN_REQUIRED",
	);
	const { site } = await checkSite();
	task = await inspect();
	const dryrun = checkReadyResult(task);
	rejectUnless(sha256.test(plan.nativeWriteDigest ?? ""), "HCI_NATIVE_WRITE_EVIDENCE_MISSING");
	rejectUnless(
		(await checkNativeWrite(site, dryrun)) === plan.nativeWriteDigest,
		"HCI_NATIVE_WRITE_EVIDENCE_DRIFT",
	);
	await update({
		phase: "committing",
		commitResult: { portalStatus: "unknown" },
	});
	await portal.commit(plan.taskId).catch(() => {});
	return reconcileCommit();
}

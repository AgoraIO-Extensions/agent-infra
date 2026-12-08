import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import { openSupplierJournal } from "../deploy/hci/journal.ts";
import { createPortalClient, digest, target } from "../deploy/hci/portal.ts";
import { requireSupplierWriteChartBinding } from "../deploy/hci/protected-runtime.ts";
import {
	type Candidate,
	type ClosedFailure,
	chartCommit,
	type JournalRecord,
	type NativeWriteRequest,
	type PublisherRuntime,
	publish,
	type Site,
	verifySupplierVacancy,
} from "../deploy/hci/publisher.ts";
import { runWorkflow } from "../deploy/hci/workflow.ts";
// Produced by DevPlat v2.7.15 CMDUpgrade and its HelmPostRenderer on a
// synthetic revision-23 release, using Portal's b0941bb Release DTO and
// Hydra v1.3.22 JsonnetEval for the Portal response.
import firstDryrunResponse from "./fixtures/hci-first-dryrun.json" with {
	type: "json",
};

const chartMetadata = { version: "0.0.1", appVersion: "fixture" };
const helmVersionAnnotations = {
	"meta.helm.sh/release-appVersion": chartMetadata.appVersion,
	"meta.helm.sh/release-appversion": chartMetadata.appVersion,
	"meta.helm.sh/release-version": chartMetadata.version,
};

test("Portal task creation uses the fixed release and rejects an error envelope", async () => {
	const taskId = "00000000-0000-4000-8000-000000000001";
	const portal = createPortalClient(async (path, options) => {
		assert.equal(
			path,
			"/api/rest/projects/static-spaces/pipeline/deployment/hci/task",
		);
		assert.equal(options.method, "POST");
		assert.equal(options.redirect, "error");
		assert.deepEqual(JSON.parse(String(options.body)), {
			task_id: taskId,
			env: "prod",
			release: "agents-anywhere-prod",
			selector: ["shanghai3s-bgp"],
			skip_dry_run: false,
			release_override: {},
		});
		return Response.json({ code: 500, msg: "test private error" });
	});

	await assert.rejects(portal.create(taskId, true), {
		message: "PORTAL_REQUEST_FAILED",
	});
});

test("the publisher rejects missing protected access before any write", async () => {
	await assert.rejects(publish("plan", dispatch), {
		message: "SUPPLIER_EXECUTION_UNAVAILABLE",
	});
});

test("unbound production Chart prevents Portal writes and permits read-only reconciliation", async () => {
	const { input, runtime, requests } = publicationFixture();
	const unbound: PublisherRuntime = {
		...runtime,
		async readSite(candidate) {
			requireSupplierWriteChartBinding();
			return runtime.readSite(candidate);
		},
	};
	await assert.rejects(publish("plan", input, unbound), {
		message: "SUPPLIER_CHART_SOURCE_NOT_BOUND",
	});
	assert.equal(requests.length, 0);
	assert.equal(await runtime.journal.read(input.candidateDigest), null);

	await publish("plan", input, runtime);
	await assert.rejects(publish("apply", input, unbound), {
		message: "SUPPLIER_CHART_SOURCE_NOT_BOUND",
	});
	assert.equal(
		(await publish("status", input, unbound)).portalStatus,
		"dryrun-successful",
	);
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 0);

	await publish("apply", input, runtime);
	assert.equal(
		(await publish("apply", input, unbound)).portalStatus,
		"committing",
	);
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 1);
});

test("a first Portal dryrun binds the observed result and commits the same task", async (context) => {
	const { manifests, diff, updates } = firstDryrunResponse.changes;
	const objects = JSON.parse(updates);
	assert.match(manifests, /app\.agoralab\.co\/appsuite: fixture-appsuite/u);
	assert.match(manifests, /app\.agoralab\.co\/cluster: shanghai3s-bgp/u);
	assert.doesNotMatch(
		manifests,
		/meta\.helm\.sh\/release-|app\.kubernetes\.io\/managed-by/u,
	);
	assert.equal(
		objects.created[0].metadata.labels["app.kubernetes.io/managed-by"],
		"Helm",
	);
	for (const [annotation, value] of Object.entries(helmVersionAnnotations)) {
		assert(!manifests.includes(annotation));
		assert(diff.includes(`${annotation}: ${value}`));
		assert.equal(objects.created[0].metadata.annotations[annotation], value);
		assert(
			!Object.hasOwn(
				JSON.parse(objects.updated[0].from).metadata.annotations ?? {},
				annotation,
			),
		);
		assert.equal(
			JSON.parse(objects.updated[0].to).metadata.annotations[annotation],
			value,
		);
	}
	const fixture = publicationFixture();
	const { input, runtime, requests, taskReads } = fixture;
	const directory = await mkdtemp(join(tmpdir(), "hci-first-dryrun-"));
	context.after(() => rm(directory, { recursive: true, force: true }));
	const journal = openSupplierJournal(directory, { run: "11", attempt: "1" });
	assert.equal(await journal.read(input.candidateDigest), null);
	assert.equal(
		(await publish("plan", input, { ...runtime, journal })).phase,
		"ready",
	);
	const planned = await journal.read(input.candidateDigest);
	assert.equal(planned?.plan.baseRevision, 23);
	assert.match(planned?.plan.dryrunResultDigest ?? "", /^[0-9a-f]{64}$/u);
	const reopened = openSupplierJournal(directory, { run: "12", attempt: "1" });
	assert.equal(
		(await publish("apply", input, { ...runtime, journal: reopened }))
			.portalStatus,
		"committing",
	);
	assert.deepEqual(
		requests.map((path) => path.split("/").at(-1)),
		["task", "dryrun", "commit"],
	);
	assert.deepEqual([...new Set(taskReads)], [planned?.plan.taskId]);
});

test("apply rejects any rewrite of the approved first dryrun", async (context) => {
	const edits: Record<string, (result: Record<string, unknown>) => void> = {
		"changed Portal time": (result) => {
			result.started = 1_800_000_999;
		},
		"unknown result field": (result) => {
			result.injected = true;
		},
		"wrong Demeter state": (result) => {
			result.state = "Failed";
		},
		"failed Helm step": (result) => {
			(result.workflow as Record<string, unknown>[])[0].state = "Failed";
		},
		"changed manifests": (result) => {
			(result.workflow as Record<string, unknown>[])[0].manifests =
				"unapproved manifest";
		},
		"changed updates": (result) => {
			(result.workflow as Record<string, unknown>[])[0].updates = "[{}]";
		},
	};
	for (const [name, edit] of Object.entries(edits)) {
		await context.test(name, async () => {
			const { input, runtime, requests, editTask } = publicationFixture();
			await publish("plan", input, runtime);
			editTask((task) => edit(task.dryrun_status as Record<string, unknown>));
			await assert.rejects(publish("apply", input, runtime), {
				message: "PORTAL_DRYRUN_DIFF_MISMATCH",
			});
			assert.equal(
				requests.filter((path) => path.endsWith("/commit")).length,
				0,
			);
		});
	}
});

test("first Portal dryrun rejects each changed Helm version annotation", async (context) => {
	for (const annotation of Object.keys(helmVersionAnnotations)) {
		await context.test(annotation, async () => {
			const { input, runtime, requests, editTask, setTaskUnavailable } =
				publicationFixture({ loseDryrunReadback: true });
			assert.equal((await publish("plan", input, runtime)).phase, "dryrunning");
			setTaskUnavailable(false);
			editTask((task) => {
				const workflow = (
					task.dryrun_status as { workflow: { updates: string }[] }
				).workflow;
				const updates = JSON.parse(workflow[0].updates);
				const annotations = updates.created[0].metadata.annotations;
				assert(Object.hasOwn(annotations, annotation));
				annotations[annotation] = "drift";
				workflow[0].updates = `${JSON.stringify(updates, null, 3)}\n`;
			});
			await assert.rejects(publish("plan", input, runtime), {
				message: "PORTAL_DRYRUN_DIFF_MISMATCH",
			});
			const recorded = await runtime.journal.read(input.candidateDigest);
			assert.equal(recorded?.plan.phase, "dryrunning");
			assert.equal(recorded?.plan.dryrunResultDigest, undefined);
			await assert.rejects(publish("apply", input, runtime), {
				message: "PORTAL_DRYRUN_REQUIRED",
			});
			assert.deepEqual(
				requests.map((path) => path.split("/").at(-1)),
				["task", "dryrun"],
			);
		});
	}
});

test("apply rechecks protected source and does not accept an injected task setting", async () => {
	const { input, runtime, requests, editTask, replaceCandidate } =
		publicationFixture();
	await publish("plan", input, runtime);
	const initial = await runtime.approvedCandidate(input.privateCommit);
	let candidateReads = 0;
	const driftedRuntime = {
		...runtime,
		async approvedCandidate() {
			if (++candidateReads === 2)
				return replaceCandidate({ prChecks: "e".repeat(64) });
			return initial;
		},
	};
	await assert.rejects(publish("apply", input, driftedRuntime), {
		message: "CANDIDATE_REJECTED",
	});
	replaceCandidate(initial);
	editTask((task) => {
		const params = task.deployment_dryrun_params as {
			release_settings: {
				helmChart: { gitRepositorySpec: Record<string, unknown> };
			};
		};
		params.release_settings.helmChart.gitRepositorySpec.gitCredential =
			"fixture-injected";
	});
	await assert.rejects(publish("apply", input, runtime), {
		message: "PORTAL_TASK_BINDING_MISMATCH",
	});
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 0);
});

test("unknown dryrun and interrupted journal write recover on the same task", async () => {
	const fixture = publicationFixture({ loseDryrunReadback: true });
	const { input, runtime, requests, taskReads, setTaskUnavailable } = fixture;
	assert.equal((await publish("plan", input, runtime)).portalStatus, "unknown");
	const pending = await runtime.journal.read(input.candidateDigest);
	assert.equal(pending?.plan.phase, "dryrunning");
	assert.equal(pending?.plan.dryrunResultDigest, undefined);
	setTaskUnavailable(false);
	const conflicted = {
		...runtime,
		journal: {
			...runtime.journal,
			compareAndSet: async () => false,
		},
	};
	await assert.rejects(publish("plan", input, conflicted), {
		message: "SUPPLIER_JOURNAL_CHANGED",
	});
	assert.deepEqual(await runtime.journal.read(input.candidateDigest), pending);
	await assert.rejects(publish("apply", input, runtime), {
		message: "PORTAL_DRYRUN_REQUIRED",
	});
	assert.equal((await publish("plan", input, runtime)).phase, "ready");
	assert.equal(
		(await publish("apply", input, runtime)).portalStatus,
		"committing",
	);
	assert.deepEqual(
		requests.map((path) => path.split("/").at(-1)),
		["task", "dryrun", "commit"],
	);
	assert.deepEqual([...new Set(taskReads)], [pending?.plan.taskId]);
});

test("journal entries without first dryrun bindings fail explicitly and remain inspectable", async () => {
	const { input, runtime, requests } = publicationFixture();
	await publish("plan", input, runtime);
	const entry = await runtime.journal.read(input.candidateDigest);
	assert(entry);
	const { schemaVersion, dryrunResultDigest, ...legacy } = entry.plan;
	assert.equal(schemaVersion, 2);
	assert(dryrunResultDigest);
	assert(
		await runtime.journal.compareAndSet(
			entry.version,
			legacy as typeof entry.plan,
		),
	);
	for (const command of ["plan", "status", "apply"] as const) {
		await assert.rejects(publish(command, input, runtime), {
			message: "SUPPLIER_JOURNAL_INCOMPATIBLE",
		});
	}
	assert.deepEqual(
		(await runtime.journal.read(input.candidateDigest))?.plan,
		legacy,
	);
	assert.deepEqual(
		requests.map((path) => path.split("/").at(-1)),
		["task", "dryrun"],
	);
});

test("a locked Portal task accepts the Go empty override and refuses real overrides", async () => {
	const { input, runtime, requests, changeOverride } = publicationFixture({
		lockedArtifacts: true,
	});
	assert.equal(
		(await publish("plan", input, runtime)).portalStatus,
		"dryrun-successful",
	);
	changeOverride({ custom_values: "fixture: changed" });
	await assert.rejects(publish("apply", input, runtime), {
		message: "PORTAL_TASK_BINDING_MISMATCH",
	});
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 0);
});

test("a task must report the approved operator once dryrun starts", async () => {
	const { input, runtime, requests, setOperator } = publicationFixture();
	await publish("plan", input, runtime);
	for (const operator of [undefined, "another-operator"]) {
		setOperator(operator);
		await assert.rejects(publish("apply", input, runtime), {
			message: "PORTAL_TASK_BINDING_MISMATCH",
		});
	}
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 0);
});

test("commit recovery reads the original task and live release and persists outcomes without repeating commit", async () => {
	const {
		input,
		runtime,
		requests,
		taskReads,
		releaseReads,
		setTaskUnavailable,
		setStatus,
		setRevision,
	} = publicationFixture({ loseCommitReadback: true });
	assert.equal(
		(await publish("plan", input, runtime)).portalStatus,
		"dryrun-successful",
	);
	const recorded = await runtime.journal.read(input.candidateDigest);
	assert(recorded);
	assert.equal(recorded.plan.creationStatus, "created");
	assert.equal(recorded.plan.dryrunStatus, "dryrun-successful");
	assert.deepEqual(await publish("apply", input, runtime), {
		candidate: input.candidateDigest,
		phase: "committing",
		portalStatus: "unknown",
		observedRevision: 23,
	});
	assert.deepEqual(
		(await runtime.journal.read(input.candidateDigest))?.plan.commitResult,
		{
			portalStatus: "unknown",
			observedRevision: 23,
		},
	);
	setTaskUnavailable(false);
	setRevision(24);
	const recovered = await publish("apply", input, { ...runtime });
	assert.equal(recovered.portalStatus, "committing");
	assert.equal(recovered.observedRevision, 24);
	assert.deepEqual(
		(await runtime.journal.read(input.candidateDigest))?.plan.commitResult,
		{
			portalStatus: "committing",
			observedRevision: 24,
		},
	);
	assert.deepEqual(releaseReads, [23, 24]);
	assert(taskReads.every((taskId) => taskId === recorded.plan.taskId));
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 1);
	await assert.rejects(publish("verify", input, runtime), {
		message: "DEPLOYMENT_UNCONFIRMED",
	});
	setStatus("deployed-successful");
	assert.equal((await publish("verify", input, runtime)).verifiedRevision, 24);
});

test("a newer main can persist recovery through apply without writing to Portal", async () => {
	const {
		input,
		runtime,
		requests,
		setStatus,
		setRevision,
		setSite,
		setTaskUnavailable,
	} = publicationFixture({ loseCommitReadback: true });
	const later = { ...input, executor: "e".repeat(40) };
	const protectedRuntime = {
		...runtime,
		prepare: async () => {
			throw new Error("unexpected material preparation");
		},
	};
	await publish("plan", input, runtime);
	await assert.rejects(publish("apply", later, runtime), {
		message: "PLAN_DRIFT",
	});
	await publish("apply", input, runtime);
	const written = await runtime.journal.read(input.candidateDigest);
	assert(written);
	assert.deepEqual(written.plan.commitResult, {
		portalStatus: "unknown",
		observedRevision: 23,
	});
	const previousWrites = [...requests];
	await assert.rejects(publish("plan", later, runtime), {
		message: "PLAN_DRIFT",
	});
	setTaskUnavailable(false);
	setStatus("deployed-successful");
	assert.equal((await publish("status", later, runtime)).observedRevision, 23);
	await assert.rejects(publish("verify", later, runtime), {
		message: "DEPLOYMENT_UNCONFIRMED",
	});
	setRevision(24);
	const live = await runtime.readSite(
		await runtime.approvedCandidate(input.privateCommit),
	);
	setSite({ ...live, namespaceUid: "other" });
	await assert.rejects(publish("verify", later, runtime), {
		message: "SITE_DRIFT",
	});
	setSite(live);
	assert.equal((await publish("verify", later, runtime)).verifiedRevision, 24);
	assert.deepEqual(await runtime.journal.read(input.candidateDigest), written);
	const recovered = await runWorkflow(
		workflowEnv(later, "apply"),
		protectedRuntime,
	);
	assert("portalStatus" in recovered);
	assert.equal(recovered.portalStatus, "deployed-successful");
	assert.equal(recovered.observedRevision, 24);
	const after = await runtime.journal.read(input.candidateDigest);
	assert(after);
	assert.notEqual(after.version, written.version);
	assert.deepEqual(after.plan, {
		...written.plan,
		commitResult: { portalStatus: "deployed-successful", observedRevision: 24 },
	});
	assert.deepEqual(requests, previousWrites);
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 1);
});

test("unknown creation leaves its recorded task pending and never recreates it", async () => {
	const { input, runtime, requests } = publicationFixture({
		createUnknown: true,
	});
	assert.equal((await publish("plan", input, runtime)).portalStatus, "unknown");
	assert.equal((await publish("plan", input, runtime)).portalStatus, "unknown");
	assert.deepEqual(requests, [
		"/api/rest/projects/static-spaces/pipeline/deployment/hci/task",
	]);
});

test("live drift and cross-target task changes refuse commit", async () => {
	const { input, runtime, requests, setSite, setStatus, setTaskEnv } =
		publicationFixture();
	await publish("plan", input, runtime);
	setStatus("modified");
	await assert.rejects(publish("apply", input, runtime), {
		message: "PORTAL_TASK_MODIFIED_OR_UNKNOWN",
	});
	setStatus("dryrun-successful");
	setTaskEnv(777);
	await assert.rejects(publish("apply", input, runtime), {
		message: "PORTAL_TASK_BINDING_MISMATCH",
	});
	setTaskEnv(22);
	setSite({
		namespaceUid: "fixture-ns",
		nativeConfig: "d".repeat(64),
		revision: 24,
		reservation: "fixture-window",
		materials: "a".repeat(64),
	});
	await assert.rejects(publish("apply", input, runtime), {
		message: "SITE_DRIFT",
	});
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 0);
});

test("concurrent plans record one ID and create one task", async () => {
	const { input, runtime, requests } = publicationFixture();
	const results = await Promise.allSettled([
		publish("plan", input, runtime),
		publish("plan", input, runtime),
	]);
	assert.equal(
		results.filter((result) => result.status === "fulfilled").length,
		1,
	);
	assert.equal(requests.filter((path) => path.endsWith("/task")).length, 1);
});

test("Portal occupancy on a later page rejects before task creation", async () => {
	const { input, runtime, requests } = publicationFixture({ occupied: true });
	await assert.rejects(publish("plan", input, runtime), {
		message: "SUPPLIER_RELEASE_OCCUPIED",
	});
	assert.equal(requests.length, 0);
});

test("prepare cannot treat an unidentifiable Portal task as its own task", async () => {
	const { input, runtime, requests } = publicationFixture();
	const candidate = await runtime.approvedCandidate(input.privateCommit);
	const site = await runtime.readSite(candidate);
	const own = "00000000-0000-4000-8000-000000000001";
	const withTask = (task_id: unknown, status: string) => ({
		...runtime,
		portal: {
			...runtime.portal,
			page: async () => ({
				page_number: 1,
				page_size: 50,
				count: 1,
				data_set: [
					{
						project_id: candidate.projectId,
						env_id: candidate.envId,
						release_id: candidate.releaseId,
						clusters: [target.cluster],
						task_id,
						status,
					},
				],
			}),
		},
	});
	for (const id of [null, undefined, "", "  ", 42]) {
		for (const status of ["dryrun-running", "canceled"] as const) {
			await assert.rejects(
				verifySupplierVacancy(withTask(id, status), candidate, null, site),
				{
					message: "PORTAL_OCCUPANCY_UNKNOWN",
				},
			);
		}
	}
	await assert.rejects(
		verifySupplierVacancy(withTask(own, "unknown"), candidate, own, site),
		{
			message: "PORTAL_TASK_MODIFIED_OR_UNKNOWN",
		},
	);
	await assert.rejects(
		verifySupplierVacancy(
			withTask(own, "dryrun-running"),
			candidate,
			null,
			site,
		),
		{
			message: "SUPPLIER_RELEASE_OCCUPIED",
		},
	);
	await verifySupplierVacancy(
		withTask(own, "dryrun-running"),
		candidate,
		own,
		site,
	);
	assert.deepEqual(requests, []);
});

test("a failed Portal task blocks the next candidate until its prior window is authoritatively closed", async () => {
	for (const status of ["committed-failed", "deployed-failed"] as const) {
		const {
			input,
			runtime,
			requests,
			setStatus,
			setSite,
			replaceCandidate,
			setClosedFailure,
		} = publicationFixture();
		await publish("plan", input, runtime);
		await publish("apply", input, runtime);
		setStatus(status);
		await publish("apply", input, runtime);
		const previous = await runtime.journal.read(input.candidateDigest);
		assert(previous);
		assert.equal(previous.plan.commitResult?.portalStatus, status);

		const privateCommit = "f".repeat(40);
		const reviewed = replaceCandidate({ privateCommit });
		const later = {
			...input,
			privateCommit,
			candidateDigest: digest(reviewed),
		};
		setSite({
			namespaceUid: "fixture-ns",
			nativeConfig: "d".repeat(64),
			revision: 24,
			reservation: "later-window",
			materials: "a".repeat(64),
		});
		await assert.rejects(publish("plan", later, runtime), {
			message: "SUPPLIER_RELEASE_OCCUPIED",
		});
		const closed = {
			taskId: previous.plan.taskId,
			status,
			projectId: 11,
			envId: 22,
			releaseId: 33,
			cluster: target.cluster,
			namespaceUid: "fixture-ns",
			reservation: "fixture-window",
			revision: 24,
			proofDigest: "b".repeat(64),
		};
		for (const proof of [
			{ ...closed, taskId: "another" },
			{ ...closed, namespaceUid: "other" },
			{ ...closed, revision: 25 },
			{ ...closed, reservation: "later-window" },
		]) {
			setClosedFailure(proof);
			await assert.rejects(publish("plan", later, runtime), {
				message: "SUPPLIER_RELEASE_OCCUPIED",
			});
		}
		assert.equal(requests.filter((path) => path.endsWith("/task")).length, 1);
		setClosedFailure(closed);
		assert.equal(
			(await publish("plan", later, runtime)).portalStatus,
			"dryrun-successful",
		);
		assert.equal(requests.filter((path) => path.endsWith("/task")).length, 2);
		assert.deepEqual(
			await runtime.journal.read(input.candidateDigest),
			previous,
		);
	}
});

test("a refused dryrun or an unexpected diff cannot reach commit", async () => {
	const refused = publicationFixture({ dryrunStatus: "dryrun-failed" });
	assert.equal(
		(await publish("plan", refused.input, refused.runtime)).portalStatus,
		"dryrun-failed",
	);
	await assert.rejects(publish("apply", refused.input, refused.runtime), {
		message: "PORTAL_DRYRUN_REQUIRED",
	});
	const drift = publicationFixture({ diff: "unapproved change" });
	await assert.rejects(publish("plan", drift.input, drift.runtime), {
		message: "PORTAL_DRYRUN_DIFF_MISMATCH",
	});
	const record = await drift.runtime.journal.read(drift.input.candidateDigest);
	assert.equal(record?.plan.phase, "dryrunning");
	assert.equal(record?.plan.dryrunResultDigest, undefined);
	await assert.rejects(publish("apply", drift.input, drift.runtime), {
		message: "PORTAL_DRYRUN_REQUIRED",
	});
	assert.equal(
		drift.requests.filter((path) => path.endsWith("/commit")).length,
		0,
	);
});

const dispatch = {
	privateCommit: "a".repeat(40),
	candidateDigest: "b".repeat(64),
	executor: "c".repeat(40),
};

// Approve the template output, the two Demeter annotations and the exact
// Helm metadata derived from the task. The revision-23 manifest has only
// the chart's instance label; the first Portal run post-renders both objects.
function reviewedDryrunChanges() {
	const instanceLabel = "    app.kubernetes.io/instance: agents-anywhere-prod";
	const chartLabels = ["  labels:", instanceLabel];
	const demeterAnnotations = [
		"  annotations:",
		"    app.agoralab.co/appsuite: fixture-appsuite",
		"    app.agoralab.co/cluster: shanghai3s-bgp",
	];
	const versionLine = (key: keyof typeof helmVersionAnnotations) =>
		`    ${key}: ${helmVersionAnnotations[key]}`;
	const targetAnnotations = [
		...demeterAnnotations,
		versionLine("meta.helm.sh/release-appVersion"),
		versionLine("meta.helm.sh/release-appversion"),
		"    meta.helm.sh/release-name: agents-anywhere-prod",
		"    meta.helm.sh/release-namespace: sh3-static-spaces-prod",
		versionLine("meta.helm.sh/release-version"),
	];
	const managedBy = "    app.kubernetes.io/managed-by: Helm";
	const renderedMetadata = [...demeterAnnotations, ...chartLabels];
	const targetMetadata = [...targetAnnotations, ...chartLabels, managedBy];
	const nativeHeader = [
		"apiVersion: v1",
		"data:",
		"  mode: existing",
		"kind: ConfigMap",
		"metadata:",
	];
	const nativeIdentity = [
		"  name: fixture-native",
		"  namespace: sh3-static-spaces-prod",
	];
	const installed = [...nativeHeader, ...chartLabels, ...nativeIdentity];
	const renderedNative = [
		...nativeHeader,
		...renderedMetadata,
		...nativeIdentity,
	];
	const targetNative = [...nativeHeader, ...targetMetadata, ...nativeIdentity];
	const service = (metadata: string[]) => [
		"apiVersion: v1",
		"kind: Service",
		"metadata:",
		...metadata,
		"  name: fixture-adapter",
		"  namespace: sh3-static-spaces-prod",
		"spec:",
		"  ports:",
		"  - port: 80",
		"  selector:",
		"    app: fixture-adapter",
	];
	const yamlDocument = (lines: string[]) => `${lines.join("\n")}\n`;
	const resourceJSON = (lines: string[]) =>
		`${JSON.stringify(parseYaml(yamlDocument(lines)))}\n`;
	const addition = (line: string) => `\u001b[0;32m+ ${line}\u001b[0m`;
	const context = (line: string) => `  ${line}`;
	return {
		diff: [
			"",
			"\u001b[0;33mConfigMap/fixture-native has changed:\u001b[0m",
			...nativeHeader.map(context),
			...targetAnnotations.map(addition),
			...chartLabels.map(context),
			addition(managedBy),
			...nativeIdentity.map(context),
			"",
			"\u001b[0;33mService/fixture-adapter has been added:\u001b[0m",
			...service(targetMetadata).map(addition),
			"",
			"",
		].join("\n"),
		updates: `${JSON.stringify(
			{
				created: [parseYaml(yamlDocument(service(targetMetadata)))],
				deleted: null,
				updated: [
					{ from: resourceJSON(installed), to: resourceJSON(targetNative) },
				],
			},
			null,
			3,
		)}\n`,
		manifests: `---\n${yamlDocument(renderedNative)}\n---\n${yamlDocument(service(renderedMetadata))}`,
	};
}

function publicationFixture(
	options: {
		occupied?: boolean;
		lockedArtifacts?: boolean;
		loseCommitReadback?: boolean;
		loseDryrunReadback?: boolean;
		createUnknown?: boolean;
		dryrunStatus?: string;
		diff?: string;
	} = {},
) {
	const requests: string[] = [];
	const taskReads: string[] = [];
	const releaseReads: number[] = [];
	let taskUnavailable = false;
	let closedFailure: ClosedFailure | null = null;
	let task: Record<string, unknown> | null = null;
	const tasks = new Map<string, Record<string, unknown>>();
	const entries = new Map<string, JournalRecord>();
	let version = 0;
	let site: Site = {
		namespaceUid: "fixture-ns",
		nativeConfig: "d".repeat(64),
		revision: 23,
		reservation: "fixture-window",
		materials: "a".repeat(64),
	};
	const release = {
		id: 33,
		env_id: 22,
		name: target.release,
		commit: chartCommit,
		app_version: chartMetadata.appVersion,
		chart_repo: "ssh://git@git.agoralab.co/fixture/synthetic-hci-chart.git",
		branch: "main",
		chart_path: "agents-anywhere",
		created_at: "2027-01-15T07:30:00Z",
		updated_at: "2027-01-15T07:30:00Z",
		deleted_at: "0001-01-01T00:00:00Z",
		remark: "",
		archive: false,
		...(options.lockedArtifacts
			? { always_use_default_service_artifacts: true }
			: {}),
		disabled_change_default_service_artifacts: options.lockedArtifacts ?? false,
	};
	// Expected task configuration comes from the reviewed registration and the
	// first release version (0.0.1), before a Portal task or a dryrun exists.
	const releaseSnapshot = {
		...release,
		release_version: chartMetadata.version,
	};
	const artifactFlags = options.lockedArtifacts
		? {
				always_use_default_service_artifacts: true,
				disabled_change_default_service_artifacts: true,
			}
		: {};
	const settings = {
		release: target.release,
		description: `release: ${target.release}, commit: ${chartCommit}`,
		virtualClusterIDs: [target.cluster],
		maintainer: "robot",
		release_settings: {
			helmChart: {
				source: "GitRepository",
				gitRepositorySpec: {
					url: "ssh://git@git.agoralab.co/fixture/synthetic-hci-chart.git",
					reference: { branch: "main", commit: chartCommit },
					chartPath: "agents-anywhere",
				},
				metadata: chartMetadata,
			},
			clusters: [
				{
					cluster: target.cluster,
					deliveryTrait: { updateStrategy: {} },
					values: {
						global: {
							portal: {
								cluster: {
									name: target.cluster,
									env: "prod",
									kind: "fixture",
									namespacePrefix: "sh3",
									tags: [],
								},
							},
						},
					},
				},
			],
			updateStrategy: {},
			values: {
				build_version: {},
				build_image_tag: {},
				appVersion: chartMetadata.appVersion,
				releaseVersion: chartMetadata.version,
				global: {
					build_version: {},
					build_image_tag: {},
					appVersion: chartMetadata.appVersion,
					releaseVersion: chartMetadata.version,
				},
			},
		},
	};
	const identity = {
		id: 44,
		email: "fixture-robot",
		user_type: 2,
		admin: false,
		disabled: false,
		groups: [
			{
				project_id: 11,
				project_name: target.project,
				role: 2,
				coverage_all: false,
				develop_permissions: [
					{ id: 22, env_name: target.env, permissions: ["dryrun", "commit"] },
				],
			},
		],
	};
	let candidate: Candidate = {
		privateCommit: dispatch.privateCommit,
		chartCommit,
		chartPackage:
			"64efb5ab420beed10ff2f1f337e02745f1f4ba5efba3b23b9e7221366f3dc8",
		source: "17da63a6f600c844d5365290c1e754ae2554a6b2",
		image:
			"sha256:c5df85a90ba4e84110e7e444c127126e9807cd30a459ad0cefd2d8091dada6ab",
		published: "1".repeat(64),
		prHead: "2".repeat(40),
		prChecks: "3".repeat(64),
		daily: "4".repeat(64),
		projectId: 11,
		envId: 22,
		releaseId: 33,
		subjectId: 44,
		subject: "fixture-robot",
		releaseDigest: digest(release),
		clusterValuesDigest: digest([]),
		taskConfigurationDigest: digest({ release: releaseSnapshot, settings }),
		allowedChangesDigest: digest(reviewedDryrunChanges()),
	};
	const ok = (data: unknown) =>
		Response.json({ code: 200, msg: "Success", data });
	const portal = createPortalClient(async (path, request) => {
		if (request.method === "POST") {
			requests.push(path);
			const body = JSON.parse(String(request.body));
			if (path.endsWith("/task")) {
				if (options.createUnknown) throw new Error("fixture dropped creation");
				if (options.lockedArtifacts) {
					assert.deepEqual(body.release_override, {});
					body.release_override = {
						created_at: "0001-01-01T00:00:00Z",
						updated_at: "0001-01-01T00:00:00Z",
						deleted_at: "0001-01-01T00:00:00Z",
						disabled_change_default_service_artifacts: false,
						remark: "",
						archive: false,
					};
				}
				// DeployTaskParams.SkipDryRun is false and omitted by Go JSON encoding.
				delete body.skip_dry_run;
				task = {
					task_id: body.task_id,
					id: tasks.size + 1,
					created_at: "2027-01-15T08:00:00Z",
					updated_at: "2027-01-15T08:00:00Z",
					deleted_at: "0001-01-01T00:00:00Z",
					commit_time: "0001-01-01T00:00:00Z",
					runtimes: null,
					status: "created",
					project_id: 11,
					env_id: 22,
					release_id: 33,
					creator: candidate.subject,
					modifier: candidate.subject,
					clusters: [target.cluster],
					latest_commit_configuration: body,
					task_info: {
						release: { ...firstDryrunResponse.taskRelease, ...artifactFlags },
						created_params: body,
					},
					deployment_dryrun_params: structuredClone(
						firstDryrunResponse.settings,
					),
				};
				tasks.set(body.task_id, task);
			} else {
				assert(task);
				assert.equal(body.task_id, task.task_id);
				task.operator = candidate.subject;
				if (path.endsWith("/commit")) {
					task.status = "committing";
					taskUnavailable = options.loseCommitReadback ?? false;
					throw new Error("fixture dropped response");
				}
				task.status = options.dryrunStatus ?? "dryrun-successful";
				task.updated_at = "2027-01-15T08:00:04Z";
				task.dryrun_status = {
					started: 1_800_000_000 + requests.length,
					finished: 0,
					reason: "",
					state: "Running",
					workflow: [
						{
							name: target.cluster,
							desc: "",
							state: "Succeeded",
							...firstDryrunResponse.changes,
							diff: options.diff ?? firstDryrunResponse.changes.diff,
						},
					],
				};
				if (options.loseDryrunReadback) {
					taskUnavailable = true;
					throw new Error("fixture dropped dryrun response");
				}
			}
			return ok(task);
		}
		if (path.endsWith("/userinfo")) return ok(identity);
		if (path.endsWith("/clusters"))
			return ok([{ cluster: target.cluster, env_id: 22 }]);
		if (path.endsWith("/custom_values")) return ok([]);
		if (path.includes("/releases/"))
			return ok({ ...firstDryrunResponse.release, ...artifactFlags });
		if (path.includes("/task?")) {
			const page = Number(
				new URLSearchParams(path.split("?")[1]).get("page_number"),
			);
			const match = {
				project_id: 11,
				env_id: 22,
				release_id: 33,
				clusters: [target.cluster],
			};
			if (options.occupied) {
				const entries =
					page === 1
						? Array.from({ length: 50 }, (_, i) => ({
								...match,
								task_id: String(i),
								status: "deployed-successful",
							}))
						: [{ ...match, task_id: "another", status: "committing" }];
				return ok({
					page_number: page,
					page_size: 50,
					count: 51,
					data_set: entries,
				});
			}
			return ok({
				page_number: page,
				page_size: 50,
				count: tasks.size,
				data_set: [...tasks.values()],
			});
		}
		const taskId = path.slice(path.lastIndexOf("/") + 1);
		taskReads.push(taskId);
		if (taskUnavailable) throw new Error("fixture task query unavailable");
		return ok(tasks.get(taskId) ?? null);
	});
	const runtime: PublisherRuntime = {
		portal,
		approvedCandidate: async () => candidate,
		readSite: async () => site,
		verifyNativeWrite: async () => "e".repeat(64),
		readRelease: async () => {
			releaseReads.push(site.revision);
			return { namespaceUid: site.namespaceUid, revision: site.revision };
		},
		readClosedFailure: async () => closedFailure,
		verifyDeployed: async () => 24,
		journal: {
			read: async (candidateDigest) => entries.get(candidateDigest) ?? null,
			compareAndSet: async (previous, plan) => {
				if ((entries.get(plan.candidate)?.version ?? null) !== previous)
					return false;
				entries.set(plan.candidate, { version: String(++version), plan });
				return true;
			},
		},
	};
	return {
		input: { ...dispatch, candidateDigest: digest(candidate) },
		runtime,
		requests,
		taskReads,
		releaseReads,
		editTask: (edit: (current: Record<string, unknown>) => void) => {
			assert(task);
			edit(task);
		},
		setTaskUnavailable: (unavailable: boolean) => {
			taskUnavailable = unavailable;
		},
		setClosedFailure: (proof: ClosedFailure) => {
			closedFailure = proof;
		},
		setRevision: (revision: number) => {
			site = { ...site, revision };
		},
		setStatus: (status: string) => {
			assert(task);
			task.status = status;
		},
		setTaskEnv: (env: number) => {
			assert(task);
			task.env_id = env;
		},
		setOperator: (operator: string | undefined) => {
			assert(task);
			task.operator = operator;
		},
		changeOverride: (overrides: Record<string, unknown>) => {
			assert(task);
			const configuration = task.latest_commit_configuration as {
				release_override: Record<string, unknown>;
			};
			Object.assign(configuration.release_override, overrides);
		},
		setIdentity: (id: number) => {
			identity.id = id;
		},
		replaceCandidate: (fields: Partial<Candidate>) => {
			candidate = { ...candidate, ...fields };
			return candidate;
		},
		setSite: (next: Site) => {
			site = next;
		},
	};
}

function workflowEnv(input = dispatch, command = "plan") {
	return {
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-agents-anywhere-hci.yml@refs/heads/main",
		GITHUB_SHA: input.executor,
		HCI_COMMAND: command,
		HCI_CANDIDATE: input.privateCommit,
		HCI_CANDIDATE_DIGEST: input.candidateDigest,
	};
}

test("protected workflow refuses a branch dispatch and missing supplier binding", async () => {
	const env = workflowEnv();
	await assert.rejects(
		runWorkflow({ ...env, GITHUB_REF: "refs/heads/other" }),
		{ message: "UNTRUSTED_SUPPLIER_WORKFLOW" },
	);
	await assert.rejects(runWorkflow(env), {
		message: "SUPPLIER_EXECUTION_UNAVAILABLE",
	});
});

test("Portal identity, unapproved image, and missing site evidence cannot create a task", async () => {
	const { input, runtime, requests, setSite, setIdentity, replaceCandidate } =
		publicationFixture();
	setIdentity(999);
	await assert.rejects(publish("plan", input, runtime), {
		message: "PORTAL_IDENTITY_MISMATCH",
	});
	setIdentity(44);
	setSite({
		namespaceUid: "fixture-ns",
		nativeConfig: "d".repeat(64),
		revision: 23,
		reservation: "fixture-window",
		materials: "",
	});
	await assert.rejects(publish("plan", input, runtime), {
		message: "SITE_EVIDENCE_MISSING",
	});
	const invalid = replaceCandidate({ image: "sha256:unknown" });
	await assert.rejects(
		publish("plan", { ...input, candidateDigest: digest(invalid) }, runtime),
		{ message: "CANDIDATE_REJECTED" },
	);
	assert.deepEqual(requests, []);
});

test("a successful Portal dryrun cannot become ready without native write evidence", async () => {
	const { input, runtime, requests } = publicationFixture();
	const withoutPreview = {
		...runtime,
		async verifyNativeWrite() {
			throw new Error("HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE");
		},
	};
	await assert.rejects(publish("plan", input, withoutPreview), {
		message: "HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE",
	});
	assert.equal(
		(await runtime.journal.read(input.candidateDigest))?.plan.phase,
		"dryrunning",
	);
	assert(!requests.some((path) => path.endsWith("/commit")));
});

test("the protected writer gets the approved Portal result binding without Portal object bodies", async () => {
	const { input, runtime } = publicationFixture();
	const requests: NativeWriteRequest[] = [];
	const verified = {
		...runtime,
		async verifyNativeWrite(request: NativeWriteRequest) {
			requests.push(request);
			return "e".repeat(64);
		},
	};
	await publish("plan", input, verified);
	const entry = await runtime.journal.read(input.candidateDigest);
	assert(entry);
	await publish("apply", input, verified);
	const request = {
		taskId: entry.plan.taskId,
		candidate: input.candidateDigest,
		site: await runtime.readSite(
			await runtime.approvedCandidate(input.privateCommit),
		),
		dryrunResultDigest: entry.plan.dryrunResultDigest,
	};
	assert.deepEqual(requests, [request, request]);
});

test("native write proof drift blocks commit without recording a write intent", async () => {
	const { input, runtime, requests } = publicationFixture();
	let observed = "e".repeat(64);
	const reads: Array<{
		taskId: string;
		revision: number;
		reservation: string;
	}> = [];
	const verified = {
		...runtime,
		async verifyNativeWrite(binding: {
			taskId: string;
			site: { revision: number; reservation: string };
		}) {
			reads.push({
				taskId: binding.taskId,
				revision: binding.site.revision,
				reservation: binding.site.reservation,
			});
			return observed;
		},
	};
	await publish("plan", input, verified);
	const original = await runtime.journal.read(input.candidateDigest);
	assert(original);
	observed = "f".repeat(64);
	await assert.rejects(publish("apply", input, verified), {
		message: "HCI_NATIVE_WRITE_EVIDENCE_DRIFT",
	});
	const site = await runtime.readSite(
		await runtime.approvedCandidate(input.privateCommit),
	);
	const request = {
		taskId: original.plan.taskId,
		revision: 23,
		reservation: site.reservation,
	};
	assert.deepEqual(reads, [request, request]);
	assert.deepEqual(await runtime.journal.read(input.candidateDigest), original);
	assert(!requests.some((path) => path.endsWith("/commit")));
});

test("a legacy ready plan is visible through status but cannot send commit without the new evidence", async () => {
	const { input, runtime, requests } = publicationFixture();
	await publish("plan", input, runtime);
	const entry = await runtime.journal.read(input.candidateDigest);
	assert(entry?.plan.nativeWriteDigest);
	const { nativeWriteDigest: _nativeWriteDigest, ...legacy } = entry.plan;
	assert(await runtime.journal.compareAndSet(entry.version, legacy));
	assert.equal((await publish("status", input, runtime)).phase, "ready");
	await assert.rejects(publish("apply", input, runtime), {
		message: "HCI_NATIVE_WRITE_EVIDENCE_MISSING",
	});
	assert(!requests.some((path) => path.endsWith("/commit")));
});

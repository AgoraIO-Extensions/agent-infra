import assert from "node:assert/strict";
import test from "node:test";
import { createPortalClient, digest, target } from "../deploy/hci/portal.ts";
import {
	type Candidate,
	chartCommit,
	type JournalRecord,
	type PublisherRuntime,
	publish,
	type Site,
} from "../deploy/hci/publisher.ts";

import { runWorkflow } from "../deploy/hci/workflow.ts";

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

test("an unknown commit is queried through the recorded task and never submitted twice", async () => {
	const { input, runtime, requests, setStatus } = publicationFixture();
	assert.equal(
		(await publish("plan", input, runtime)).portalStatus,
		"dryrun-successful",
	);
	assert.equal(
		(await publish("apply", input, runtime)).portalStatus,
		"committing",
	);
	assert.equal(
		(await publish("apply", input, runtime)).portalStatus,
		"committing",
	);
	assert.equal(requests.filter((path) => path.endsWith("/commit")).length, 1);
	await assert.rejects(publish("verify", input, runtime), {
		message: "DEPLOYMENT_UNCONFIRMED",
	});
	setStatus("deployed-successful");
	assert.equal((await publish("verify", input, runtime)).verifiedRevision, 24);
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
});

const dispatch = {
	privateCommit: "a".repeat(40),
	candidateDigest: "b".repeat(64),
	executor: "c".repeat(40),
};

function publicationFixture(
	options: {
		occupied?: boolean;
		createUnknown?: boolean;
		dryrunStatus?: string;
		diff?: string;
	} = {},
) {
	const requests: string[] = [];
	let task: Record<string, unknown> | null = null;
	let entry: JournalRecord | null = null;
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
		chart_path: "agents-anywhere",
	};
	const settings = { release: target.release, settings: { fixture: 1 } };
	const workflow = [
		{ name: "fixture", state: "Successful", diff: "Adapter only" },
	];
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
		taskSettingsDigest: digest(settings),
		dryrunDigest: digest({ state: "Successful", workflow }),
	};
	const ok = (data: unknown) =>
		Response.json({ code: 200, msg: "Success", data });
	const portal = createPortalClient(async (path, request) => {
		if (request.method === "POST") {
			requests.push(path);
			const body = JSON.parse(String(request.body));
			if (path.endsWith("/task")) {
				if (options.createUnknown) throw new Error("fixture dropped creation");
				task = {
					task_id: body.task_id,
					status: "created",
					project_id: 11,
					env_id: 22,
					release_id: 33,
					creator: candidate.subject,
					modifier: candidate.subject,
					clusters: [target.cluster],
					latest_commit_configuration: body,
					task_info: { release, created_params: body },
					deployment_dryrun_params: settings,
				};
			} else {
				assert(task);
				assert.equal(body.task_id, task.task_id);
				if (path.endsWith("/commit")) {
					task.status = "committing";
					throw new Error("fixture dropped response");
				}
				task.status = options.dryrunStatus ?? "dryrun-successful";
				task.dryrun_status = {
					started: 123,
					state: "Successful",
					workflow: [{ ...workflow[0], diff: options.diff ?? "Adapter only" }],
				};
			}
			return ok(task);
		}
		if (path.endsWith("/userinfo")) return ok(identity);
		if (path.endsWith("/clusters"))
			return ok([{ cluster: target.cluster, env_id: 22 }]);
		if (path.endsWith("/custom_values")) return ok([]);
		if (path.includes("/releases/")) return ok(release);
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
				count: Number(!!task),
				data_set: task ? [task] : [],
			});
		}
		return ok(task);
	});
	const runtime: PublisherRuntime = {
		portal,
		approvedCandidate: async () => candidate,
		readSite: async () => site,
		verifyDeployed: async () => 24,
		journal: {
			read: async () => entry,
			compareAndSet: async (previous, plan) => {
				if ((entry?.version ?? null) !== previous) return false;
				entry = { version: String(++version), plan };
				return true;
			},
		},
	};
	return {
		input: { ...dispatch, candidateDigest: digest(candidate) },
		runtime,
		requests,
		setStatus: (status: string) => {
			assert(task);
			task.status = status;
		},
		setTaskEnv: (env: number) => {
			assert(task);
			task.env_id = env;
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

test("protected workflow refuses a branch dispatch and missing supplier binding", async () => {
	const env = {
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-agents-anywhere-hci.yml@refs/heads/main",
		GITHUB_SHA: dispatch.executor,
		HCI_COMMAND: "plan",
		HCI_CANDIDATE: dispatch.privateCommit,
		HCI_CANDIDATE_DIGEST: dispatch.candidateDigest,
	};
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

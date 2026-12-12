import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
	applyApprovedAgentVolumes,
	inspectApprovedAgentVolumes,
	readApprovedAgentVolumes,
} from "../deploy/ack/production-agent-volume-reclamation.ts";

const target = {
	agentId: "synthetic-agent",
	namespace: "agent-infra",
	name: "agent-00000000000000000000000000000001-data",
	uid: "synthetic-uid",
	resourceVersion: "123",
};
const manifest =
	JSON.stringify({ schemaVersion: 1, mode: "dry-run", result: [target] }) +
	"\n";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const approval = { count: 1, sha256: sha256(manifest) };

test("the approval binds the original raw CLI receipt and the exact target set", () => {
	assert.deepEqual(readApprovedAgentVolumes(manifest, approval), [target]);
	assert.throws(
		() => readApprovedAgentVolumes(manifest.trim(), approval),
		/AGENT_VOLUME_APPROVAL_INVALID/u,
	);
	const changed = manifest.replace("synthetic-uid", "synthetic-other");
	assert.throws(
		() => readApprovedAgentVolumes(changed, approval),
		/AGENT_VOLUME_APPROVAL_INVALID/u,
	);
});

test("Plan and status report only anonymous counts, and Apply leaves drift and protected targets alone", async () => {
	for (const [pvc, candidates, outcome] of [
		[{ ...target, resourceVersion: "456" }, [target], "changed"],
		[{ ...target, uid: "replacement" }, [target], "changed"],
		[target, [], "retained"],
	]) {
		const commands = [];
		const cli = (mode, input) => {
			commands.push(mode);
			if (mode === "dry-run") {
				assert.deepEqual(input, [target.agentId]);
				return candidates;
			}
			assert.deepEqual(input, target);
			assert.equal(mode, "inspect");
			return { journal: null, pvc };
		};
		assert.equal(
			(await inspectApprovedAgentVolumes([target], cli))[outcome],
			1,
		);
		assert.equal(
			(await applyApprovedAgentVolumes([target], cli, () => {}))[outcome],
			1,
		);
		assert.deepEqual(
			commands,
			outcome === "retained"
				? ["inspect", "dry-run", "inspect", "inspect", "dry-run", "inspect"]
				: ["inspect", "inspect"],
		);
	}
});

test("an empty dry-run rechecks the exact PVC before reporting retention", async (t) => {
	for (const [name, second, expected] of [
		["the original disappears", null, "changed"],
		[
			"a same-name replacement appears",
			{ ...target, uid: "replacement" },
			"changed",
		],
		["the fresh read fails", undefined, "unknown"],
	]) {
		await t.test(name, async () => {
			const calls = [];
			const cli = (mode) => {
				calls.push(mode);
				if (mode === "dry-run") return [];
				if (calls.length === 1) return { journal: null, pvc: target };
				if (second === undefined) throw new Error("fixture read failure");
				return { journal: null, pvc: second };
			};
			const counts = await inspectApprovedAgentVolumes([target], cli);
			assert.equal(counts[expected], 1);
			assert.equal(counts.retained, 0);
			assert.deepEqual(calls, ["inspect", "dry-run", "inspect"]);
		});
	}
});

test("Apply reads back an uncertain response without replaying its deletion", async () => {
	const commands = [];
	let journal = null;
	let pvc = target;
	const cli = (mode) => {
		commands.push(mode);
		if (mode === "dry-run") return pvc ? [pvc] : [];
		if (mode === "inspect") return { journal, pvc };
		if (journal === null) {
			journal = "started";
			throw new Error("private transport error");
		}
		assert.equal(pvc, null);
		journal = "completed";
		return "completed";
	};
	assert.equal(
		(await applyApprovedAgentVolumes([target], cli, () => {})).unknown,
		1,
	);
	assert.deepEqual(commands, ["inspect", "dry-run", "execute", "inspect"]);
	assert.equal(
		(await applyApprovedAgentVolumes([target], cli, () => {})).unknown,
		1,
	);
	assert.equal(commands.filter((mode) => mode === "execute").length, 1);
	pvc = null;
	assert.equal(
		(await applyApprovedAgentVolumes([target], cli, () => {})).completed,
		1,
	);
	assert.equal(
		(await applyApprovedAgentVolumes([target], cli, () => {})).completed,
		1,
	);
	assert.equal(commands.filter((mode) => mode === "execute").length, 2);
});

test("an unreadable target does not hide independent audit states or prevent safe reconciliation", async () => {
	const targets = ["unreadable", "in-progress", "vanished", "eligible"].map(
		(agentId, index) => ({
			...target,
			agentId,
			uid: agentId,
			name: `agent-${String(index + 1).padStart(32, "0")}-data`,
		}),
	);
	const [unreadable, inProgress, vanished, eligible] = targets;
	const touched = [];
	let settled = false;
	const cli = (mode, input) => {
		if (mode === "dry-run") {
			if (input.includes(unreadable.agentId))
				throw new Error("fixture discovery failed");
			return [eligible];
		}
		if (mode === "execute") {
			touched.push(input.agentId);
			if (input === vanished) settled = true;
			return;
		}
		if (input === vanished)
			return { journal: settled ? "completed" : "started", pvc: null };
		if (input === inProgress) return { journal: "started", pvc: inProgress };
		if (input === eligible && touched.includes(eligible.agentId))
			return { journal: "completed", pvc: null };
		return { journal: null, pvc: input };
	};
	const before = await inspectApprovedAgentVolumes(targets, cli);
	assert.equal(before.unknown, 2);
	assert.equal(before.reconcilable, 1);
	assert.equal(before.pending, 1);
	assert.deepEqual(touched, []);
	const { requireAgentVolumeOutcome } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	assert.throws(
		() => requireAgentVolumeOutcome("agent-volume-plan", "plan", before),
		/AGENT_VOLUME_OUTCOME_UNKNOWN/u,
	);
	assert.throws(
		() => requireAgentVolumeOutcome("agent-volume-status", "plan", before),
		/AGENT_VOLUME_OUTCOME_UNKNOWN/u,
	);
	assert.doesNotThrow(() =>
		requireAgentVolumeOutcome("agent-volume-apply", "plan", before),
	);
	const after = await applyApprovedAgentVolumes(targets, cli, () => {});
	assert.equal(after.unknown, 2);
	assert.equal(after.completed, 2);
	assert.deepEqual(touched, [vanished.agentId, eligible.agentId]);
	assert.throws(
		() => requireAgentVolumeOutcome("agent-volume-apply", "apply", after),
		/AGENT_VOLUME_OUTCOME_UNKNOWN/u,
	);
});

test("Apply reports proven pre-write protection and drift while keeping uncertain responses unknown", async () => {
	for (const [code, afterPvc, afterJournal, expected] of [
		["AGENT_VOLUME_NOT_ELIGIBLE", target, null, "retained"],
		[
			"AGENT_VOLUME_IDENTITY_CONFLICT",
			{ ...target, resourceVersion: "456" },
			null,
			"changed",
		],
		["unexpected transport error", target, null, "unknown"],
	]) {
		let executed = false;
		const cli = (mode) => {
			if (mode === "dry-run") return [target];
			if (mode === "inspect")
				return executed
					? { journal: afterJournal, pvc: afterPvc }
					: { journal: null, pvc: target };
			executed = true;
			throw new Error(code);
		};
		assert.equal(
			(await applyApprovedAgentVolumes([target], cli, () => {}))[expected],
			1,
		);
	}
});

test("Apply classifies second-lock refusals and Status keeps the original started audit", async (t) => {
	class FixtureDriverError extends Error {}
	for (const [name, error, pvc, outcome, status] of [
		[
			"a new reference",
			new Error("AGENT_VOLUME_NOT_ELIGIBLE"),
			target,
			"retained",
			"unknown",
		],
		[
			"a resourceVersion change",
			new Error("AGENT_VOLUME_IDENTITY_CONFLICT"),
			{ ...target, resourceVersion: "456" },
			"changed",
			"changed",
		],
		[
			"a lost response",
			new Error("fixture transport failure"),
			target,
			"unknown",
			"unknown",
		],
		[
			"a driver error resembles a core refusal",
			new FixtureDriverError("AGENT_VOLUME_NOT_ELIGIBLE"),
			target,
			"unknown",
			"unknown",
		],
	]) {
		await t.test(name, async () => {
			let executions = 0;
			const cli = (mode) => {
				if (mode === "dry-run") return [target];
				if (mode === "inspect")
					return executions
						? { journal: "started", pvc }
						: { journal: null, pvc: target };
				executions++;
				throw error;
			};
			assert.equal(
				(await applyApprovedAgentVolumes([target], cli, () => {}))[outcome],
				1,
			);
			assert.equal(
				(await inspectApprovedAgentVolumes([target], cli))[status],
				1,
			);
			assert.equal(
				(await applyApprovedAgentVolumes([target], cli, () => {}))[status],
				1,
			);
			assert.equal(executions, 1);
		});
	}
});

test("named production commands only take the approved manifest or native Plan reference", async () => {
	const { parseAgentVolumeInputs } = await import(
		"../deploy/ack/agent-volume-maintenance.ts"
	);
	const { approvedAgentVolumeBatch } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const manifest = `4985/${approvedAgentVolumeBatch.sha256}`;
	const plan = `4985/12/1/34/${"a".repeat(64)}`;
	const planInput = {
		AGENT_VOLUME_COMMAND: "agent-volume-plan",
		AGENT_VOLUME_REFERENCE: manifest,
	};
	assert.deepEqual(parseAgentVolumeInputs(planInput), {
		command: "agent-volume-plan",
	});
	assert.deepEqual(
		parseAgentVolumeInputs({
			...planInput,
			AGENT_VOLUME_COMMAND: "agent-volume-status",
		}),
		{ command: "agent-volume-status" },
	);
	assert.deepEqual(
		parseAgentVolumeInputs({
			AGENT_VOLUME_COMMAND: "agent-volume-apply",
			AGENT_VOLUME_REFERENCE: plan,
		}).plan,
		{
			run: 12,
			attempt: 1,
			artifact: 34,
			digest: `sha256:${"a".repeat(64)}`,
		},
	);
	for (const invalid of [
		{ ...planInput, AGENT_VOLUME_REFERENCE: `4985/${"b".repeat(64)}` },
		{ ...planInput, AGENT_VOLUME_COMMAND: "agent-volume-apply" },
		{ ...planInput, AGENT_VOLUME_REFERENCE: plan },
		{ ...planInput, AGENT_VOLUME_COMMAND: "rollback" },
		{ ...planInput, AGENT_VOLUME_COMMAND: "retirement-apply" },
		{ AGENT_VOLUME_REFERENCE: manifest },
	])
		assert.throws(
			() => parseAgentVolumeInputs(invalid),
			/^Error: AGENT_VOLUME_INPUT_INVALID$/u,
		);
});

test("production operations reject unprotected branches and foreign workflow sources", async () => {
	const { requireAgentVolumeExecutor } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const env = {
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_REPOSITORY_ID: "12",
		GITHUB_REPOSITORY_OWNER_ID: "34",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			"AgoraIO-Extensions/agent-infra/.github/workflows/maintain-agent-volumes.yml@refs/heads/main",
		GITHUB_SHA: "a".repeat(40),
		GITHUB_RUN_ID: "56",
		GITHUB_RUN_ATTEMPT: "1",
	};
	assert.equal(requireAgentVolumeExecutor(env).repositoryId, 12);
	for (const changed of [
		{ GITHUB_REPOSITORY: "fork/agent-infra" },
		{ GITHUB_REF: "refs/heads/task" },
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_EVENT_NAME: "pull_request_target" },
		{
			GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace(
				"maintain-agent-volumes",
				"other",
			),
		},
		// #5508: the deploy workflow no longer runs Agent volume operations.
		{
			GITHUB_WORKFLOW_REF:
				"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
		},
		{ GITHUB_RUN_ATTEMPT: "2" },
	])
		assert.throws(
			() => requireAgentVolumeExecutor({ ...env, ...changed }),
			/AGENT_VOLUME_EXECUTOR_UNCONFIRMED/u,
		);
});

test("Apply rejects a foreign, edited or mismatched native Plan", async () => {
	const { requireAgentVolumePlan, approvedAgentVolumeBatch } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const reference = {
		run: 12,
		attempt: 1,
		artifact: 77,
		digest: `sha256:${"a".repeat(64)}`,
	};
	const executorSha = "c".repeat(40);
	const policySha256 = "d".repeat(64);
	const planSha256 = "e".repeat(64);
	const native = {
		id: 12,
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		head_branch: "main",
		event: "workflow_dispatch",
		workflow_id: 33,
		head_sha: executorSha,
	};
	const receipt = {
		stage: "plan-completed",
		planSha256,
		approvedSha256: approvedAgentVolumeBatch.sha256,
		policySha256,
		counts: { pending: 84 },
	};
	const artifact = {
		id: 77,
		digest: reference.digest,
		run: {
			id: 12,
			head_sha: executorSha,
			head_branch: "main",
			head_repository_id: 55,
			repository_id: 55,
		},
		text: JSON.stringify(receipt),
	};
	const expected = {
		workflowId: 33,
		repositoryId: 55,
		executorSha,
		policySha256,
		planSha256,
	};
	requireAgentVolumePlan(reference, native, artifact, expected);
	for (const changed of [
		{ id: 78 },
		{ digest: `sha256:${"b".repeat(64)}` },
		{ run: { ...artifact.run, head_repository_id: 56 } },
		{ text: JSON.stringify({ ...receipt, planSha256: "f".repeat(64) }) },
		{ text: JSON.stringify({ ...receipt, policySha256: "f".repeat(64) }) },
		{
			text: JSON.stringify({ ...receipt, stage: "apply-preflight-completed" }),
		},
	])
		assert.throws(
			() =>
				requireAgentVolumePlan(
					reference,
					native,
					{ ...artifact, ...changed },
					expected,
				),
			/AGENT_VOLUME_PLAN_UNVERIFIED/u,
		);
	assert.throws(
		() =>
			requireAgentVolumePlan(
				reference,
				{ ...native, head_sha: "f".repeat(40) },
				artifact,
				expected,
			),
		/AGENT_VOLUME_PLAN_UNVERIFIED/u,
	);
});

test("a changed installation aborts the batch before the first write", async () => {
	const cli = (mode) => {
		if (mode === "dry-run") return [target];
		assert.equal(mode, "inspect");
		return { journal: null, pvc: target };
	};
	await assert.rejects(
		applyApprovedAgentVolumes([target], cli, () => {
			throw new Error("installation changed");
		}),
		/installation changed/u,
	);
});

test("a foreign dispatch fails before opening any production connection and redacts the receipt", async (t) => {
	const { mkdtemp, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { main } = await import("../deploy/ack/agent-volume-maintenance.ts");
	const { approvedAgentVolumeBatch } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const temp = await mkdtemp(join(tmpdir(), "production-agent-volume-test-"));
	t.after(() => rm(temp, { recursive: true, force: true }));
	t.mock.method(console, "error", () => {});
	assert.equal(
		await main("plan", {
			RUNNER_TEMP: temp,
			GITHUB_REPOSITORY: "synthetic-fork",
			GITHUB_STEP_SUMMARY: join(temp, "summary.md"),
			AGENT_VOLUME_COMMAND: "agent-volume-plan",
			AGENT_VOLUME_REFERENCE: `4985/${approvedAgentVolumeBatch.sha256}`,
		}),
		1,
	);
	const receipt = JSON.parse(
		await readFile(join(temp, "agent-volume-receipt.json"), "utf8"),
	);
	assert.deepEqual(receipt, { stage: "plan-refused" });
	assert.equal(
		await readFile(join(temp, "summary.md"), "utf8"),
		"## Agent volume reclamation: plan-refused\n",
	);
});

test("Apply refuses a missing approval or a changed executor before it builds any production credential", async (t) => {
	const { existsSync } = await import("node:fs");
	const { mkdtemp, readFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { main } = await import("../deploy/ack/agent-volume-maintenance.ts");
	const errors = t.mock.method(console, "error", () => {});
	for (const [changed, code] of [
		[{ APPROVAL_RESULT: "skipped" }, "AGENT_VOLUME_APPROVAL_REQUIRED"],
		[
			{ APPROVAL_RESULT: "success", PLANNED_EXECUTOR_SHA: "b".repeat(40) },
			"AGENT_VOLUME_EXECUTOR_UNCONFIRMED",
		],
	]) {
		const temp = await mkdtemp(join(tmpdir(), "production-agent-volume-test-"));
		t.after(() => rm(temp, { recursive: true, force: true }));
		errors.mock.resetCalls();
		assert.equal(
			await main("apply", {
				GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
				GITHUB_REPOSITORY_ID: "12",
				GITHUB_REPOSITORY_OWNER_ID: "34",
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_EVENT_NAME: "workflow_dispatch",
				GITHUB_WORKFLOW_REF:
					"AgoraIO-Extensions/agent-infra/.github/workflows/maintain-agent-volumes.yml@refs/heads/main",
				GITHUB_SHA: "a".repeat(40),
				GITHUB_RUN_ID: "56",
				GITHUB_RUN_ATTEMPT: "1",
				RUNNER_TEMP: temp,
				AGENT_VOLUME_COMMAND: "agent-volume-apply",
				AGENT_VOLUME_REFERENCE: `4985/12/1/34/${"a".repeat(64)}`,
				PLANNED_EXECUTOR_SHA: "a".repeat(40),
				...changed,
			}),
			1,
		);
		assert.deepEqual(
			errors.mock.calls.map((call) => call.arguments),
			[[code]],
		);
		assert.deepEqual(
			JSON.parse(
				await readFile(join(temp, "agent-volume-receipt.json"), "utf8"),
			),
			{ stage: "apply-refused" },
		);
		assert.equal(
			existsSync(join(temp, "agent-volume-executor", "kubeconfig")),
			false,
		);
	}
});

test("a dispatch commit is accepted while protected main contains it", async () => {
	const { dispatchOnProtectedMain } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const executorSha = "d".repeat(40);
	const reader = (status) => ({
		json: (path) => {
			assert.equal(path, `compare/${executorSha}...main`);
			return status === undefined ? {} : { status };
		},
	});
	for (const [status, accepted] of [
		["ahead", true],
		["identical", true],
		["behind", false],
		["diverged", false],
		[undefined, false],
	])
		assert.equal(
			dispatchOnProtectedMain(reader(status), executorSha),
			accepted,
			status,
		);
});

test("the public receipt keeps only the stage, digests and counts", async () => {
	const { agentVolumePublicReceipt, agentVolumeSummary } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const counts = {
		pending: 1,
		retained: 0,
		changed: 0,
		unknown: 1,
		reconcilable: 0,
		completed: 0,
	};
	const digests = {
		approvedSha256: "a".repeat(64),
		policySha256: "b".repeat(64),
		planSha256: "c".repeat(64),
	};
	const reclamation = {
		...digests,
		counts,
		targets: [target],
		session: "synthetic-session",
	};
	const receipt = agentVolumePublicReceipt(
		"agent-volume-apply",
		"plan",
		false,
		reclamation,
	);
	assert.deepEqual(receipt, {
		stage: "apply-preflight-incomplete",
		...digests,
		counts,
	});
	const text = JSON.stringify(receipt) + agentVolumeSummary(receipt);
	for (const secret of [
		target.name,
		target.uid,
		target.agentId,
		"synthetic-session",
	])
		assert.equal(text.includes(secret), false);
	assert.equal(
		agentVolumePublicReceipt("agent-volume-status", "plan", true, reclamation)
			.stage,
		"status-completed",
	);
	assert.deepEqual(
		agentVolumePublicReceipt("agent-volume-apply", "apply", false),
		{ stage: "apply-refused" },
	);
});

test("the tunnel is bound to production and resolves only the installed Worker's database key", async () => {
	const { readAgentVolumeInstallation } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const nsUid = "00000000-1111-2222-3333-444444444444";
	const metadata = { namespace: "agent-infra", uid: nsUid };
	let databaseUrl =
		"postgresql://fixture-user:fixture-password@agent-infra-postgres:5432/agent_infra_platform";
	const records = {
		namespace: { metadata },
		statefulset: { metadata },
		pod: {
			metadata: {
				...metadata,
				ownerReferences: [
					{
						controller: true,
						kind: "StatefulSet",
						name: "agent-infra-postgres",
						uid: nsUid,
					},
				],
			},
			status: { conditions: [{ type: "Ready", status: "True" }] },
		},
		deployment: {
			metadata,
			spec: {
				template: {
					spec: {
						serviceAccountName: "agent-infra-worker",
						containers: [
							{
								name: "platform-worker",
								env: [
									{
										name: "PLATFORM_DATABASE_URL",
										valueFrom: {
											secretKeyRef: { name: "fixture-db", key: "url" },
										},
									},
								],
							},
						],
					},
				},
			},
		},
	};
	const kube = ([, namespace, , kind, name, , output]) => {
		assert.equal(namespace, "agent-infra");
		if (kind === "secret") {
			assert.equal(name, "fixture-db");
			assert.match(output, /data\.url/u);
			return [nsUid, "123", Buffer.from(databaseUrl).toString("base64")].join(
				"\n",
			);
		}
		return JSON.stringify(records[kind]);
	};
	assert.equal(
		readAgentVolumeInstallation(kube, nsUid).databaseUrl,
		databaseUrl,
	);
	assert.throws(
		() => readAgentVolumeInstallation(kube, "foreign-namespace"),
		/^Error: AGENT_VOLUME_INSTALLATION_UNVERIFIED$/u,
	);
	const originalUrl = databaseUrl;
	for (const query of [
		"?user=other",
		"?database=other",
		"?options=-c%20role%3Dother",
		"?sslmode=require&sslmode=disable",
		"?sslmode=prefer",
		"?sslmode=require&sslrootcert=system",
	]) {
		databaseUrl = originalUrl + query;
		assert.throws(
			() => readAgentVolumeInstallation(kube, nsUid),
			/AGENT_VOLUME_INSTALLATION_UNVERIFIED/u,
		);
	}
	databaseUrl = `${originalUrl}?sslmode=verify-full`;
	assert.deepEqual(readAgentVolumeInstallation(kube, nsUid).ssl, {
		servername: "agent-infra-postgres",
		rejectUnauthorized: true,
	});
	databaseUrl = originalUrl;
	records.pod.metadata.ownerReferences[0].uid = "different-controller";
	assert.throws(
		() => readAgentVolumeInstallation(kube, nsUid),
		/^Error: AGENT_VOLUME_INSTALLATION_UNVERIFIED$/u,
	);
});

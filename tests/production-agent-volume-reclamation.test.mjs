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
		assert.deepEqual(commands, ["dry-run", "inspect", "dry-run", "inspect"]);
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
	assert.deepEqual(commands, ["dry-run", "inspect", "execute", "inspect"]);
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

test("named production commands only take the approved manifest or native Plan reference", async () => {
	const { parseInputs, writes } = await import(
		"../deploy/ack/production-deploy.ts"
	);
	const { approvedAgentVolumeBatch } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const manifest = `4985/${approvedAgentVolumeBatch.sha256}`;
	const plan = `4985/12/1/34/${"a".repeat(64)}`;
	const planInput = {
		DEPLOY_COMMAND: "agent-volume-plan",
		DEPLOY_AGENT_VOLUME_REFERENCE: manifest,
	};
	assert.equal(parseInputs(planInput).command, "agent-volume-plan");
	assert.equal(
		parseInputs({ ...planInput, DEPLOY_COMMAND: "agent-volume-status" })
			.command,
		"agent-volume-status",
	);
	assert.deepEqual(
		parseInputs({
			DEPLOY_COMMAND: "agent-volume-apply",
			DEPLOY_AGENT_VOLUME_REFERENCE: plan,
		}).agentVolumePlan,
		{
			run: 12,
			attempt: 1,
			artifact: 34,
			digest: `sha256:${"a".repeat(64)}`,
		},
	);
	for (const invalid of [
		{ ...planInput, DEPLOY_AGENT_VOLUME_REFERENCE: `4985/${"b".repeat(64)}` },
		{ ...planInput, DEPLOY_HELM_COMMIT: "a".repeat(40) },
		{ ...planInput, DEPLOY_COMMAND: "agent-volume-apply" },
		{ ...planInput, DEPLOY_COMMAND: "rollback" },
	])
		assert.throws(() => parseInputs(invalid), /DEPLOY_INPUT_INVALID/u);
	assert.equal(writes("agent-volume-plan"), false);
	assert.equal(writes("agent-volume-status"), false);
	assert.equal(writes("agent-volume-apply"), true);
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
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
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
				"deploy-production",
				"other",
			),
		},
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
	const helmCommit = "d".repeat(40);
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
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "plan",
		command: "agent-volume-plan",
		passed: true,
		helmCommit,
		run: { id: "12", attempt: "1" },
		agentVolumeReclamation: {
			planSha256,
			approvedSha256: approvedAgentVolumeBatch.sha256,
		},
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
		helmCommit,
		planSha256,
	};
	requireAgentVolumePlan(reference, native, artifact, expected);
	for (const changed of [
		{ id: 78 },
		{ digest: `sha256:${"b".repeat(64)}` },
		{ run: { ...artifact.run, head_repository_id: 56 } },
		{
			text: JSON.stringify({
				...receipt,
				agentVolumeReclamation: {
					...receipt.agentVolumeReclamation,
					planSha256: "f".repeat(64),
				},
			}),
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
	const { main } = await import("../deploy/ack/production-deploy.ts");
	const { approvedAgentVolumeBatch } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const temp = await mkdtemp(join(tmpdir(), "production-agent-volume-test-"));
	t.after(() => rm(temp, { recursive: true, force: true }));
	assert.equal(
		await main("plan", {
			RUNNER_TEMP: temp,
			GITHUB_REPOSITORY: "synthetic-fork",
			DEPLOY_COMMAND: "agent-volume-plan",
			DEPLOY_AGENT_VOLUME_REFERENCE: `4985/${approvedAgentVolumeBatch.sha256}`,
		}),
		1,
	);
	const receipt = JSON.parse(
		await readFile(join(temp, "deploy-receipt.json"), "utf8"),
	);
	assert.equal(receipt.error, "AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	assert.deepEqual(receipt.steps, []);
	assert.equal(JSON.stringify(receipt).includes("synthetic-fork"), false);
});

test("the tunnel is bound to production and resolves only the installed Worker's database key", async () => {
	const { readAgentVolumeInstallation } = await import(
		"../deploy/ack/production-agent-volume-reclamation.ts"
	);
	const nsUid = "00000000-1111-2222-3333-444444444444";
	const metadata = { namespace: "agent-infra", uid: nsUid };
	const databaseUrl =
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
	records.pod.metadata.ownerReferences[0].uid = "different-controller";
	assert.throws(
		() => readAgentVolumeInstallation(kube, nsUid),
		/^Error: AGENT_VOLUME_INSTALLATION_UNVERIFIED$/u,
	);
});

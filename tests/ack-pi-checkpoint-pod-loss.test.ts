import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import {
	acceptPreviewPiCheckpointPodLoss,
	previewPiCheckpointSample,
	previewPiCheckpointSampleSha256,
	previewPiCheckpointSelection,
	runPiCheckpointPodLoss,
} from "../deploy/ack/pi-checkpoint-pod-loss.ts";
import {
	previewPiCheckpointSqlProfile,
	previewPiCheckpointSqlReader,
} from "../deploy/ack/pi-checkpoint-readonly.ts";
import { acceptPreviewPiCheckpointIfSelected } from "../deploy/ack/preview-pi-checkpoint-accept.ts";

const namespace = "agent-infra-preview-p1";
const applicationId = "dedicated-acceptance";
const binding = {
	namespaceUid: "00000000-0000-4000-8000-000000000001",
	podUid: "00000000-0000-4000-8000-000000000002",
	sandboxId: "00000000-0000-4000-8000-000000000003",
	sessionId: "00000000-0000-4000-8000-000000000004",
	executionId: "execution-fixture",
	agentId: "dedicated-pi",
	actorId: applicationId,
	sessionGeneration: 1,
	resourceFence: 2,
	sourceSha: "a".repeat(40),
	hostImageDigest: `sha256:${"b".repeat(64)}`,
	revision: 9,
	sequence: 3,
	baseSequence: 1,
	boundary: "after-confirm",
} as const;

function fixture() {
	const name = `sandbox-${binding.sandboxId}`;
	const now = 1_770_000_000_000;
	const round = {
		status: "processing",
		currentSequence: binding.baseSequence as number,
		outcome: "",
		modelStarted: true,
		agentCreationChannel: "api",
		agentCreatorType: "application",
		agentCreatorId: applicationId,
		sessionPrincipalType: "application",
		sessionPrincipalId: applicationId,
	};
	const pod = {
		kind: "Pod",
		metadata: {
			name,
			namespace,
			uid: binding.podUid as string,
			resourceVersion: "393",
			labels: {
				"agent-infra.agora.io/managed": "session-sandbox-v1",
				"agent-infra.agora.io/sandbox-id": binding.sandboxId,
				"agent-infra.agora.io/generation": "1",
			},
			annotations: {
				"agent-infra.agora.io/agent-id": binding.agentId,
				"agent-infra.agora.io/session-id": binding.sessionId,
				"agent-infra.agora.io/fence": "2",
			},
		},
		spec: {
			shareProcessNamespace: false,
			containers: [
				{
					name: "runtime",
					env: [
						{
							name: "AGENT_INFRA_RUNTIME_CHECKPOINT_NAMESPACE",
							valueFrom: {
								fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
							},
						},
					],
					volumeMounts: [{ name: "runtime-tmp", mountPath: "/tmp" }],
				},
				{ name: "pi-paseo" },
			],
			initContainers: [{ name: "workspace-checkpoint-restore" }],
		},
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "runtime",
					imageID: `registry.example/host@${binding.hostImageDigest}`,
					restartCount: 0,
					ready: true,
				},
			],
		},
	};
	const target = { namespaceUid: binding.namespaceUid as string };
	const slot = {
		state: "deployed",
		sourceSha: binding.sourceSha,
		revision: String(binding.revision),
	};
	const confirmed = {
		agentId: binding.agentId,
		sessionId: binding.sessionId,
		sandboxId: binding.sandboxId,
		podUid: binding.podUid,
		sessionGeneration: binding.sessionGeneration,
		resourceFence: binding.resourceFence,
		executionId: binding.executionId as string,
		sequence: binding.sequence as number,
		releaseAt: now + 20_000,
	};
	let armed = false;
	let absent = false;
	const deletes: Array<{ args: string[]; body: unknown }> = [];
	return {
		round,
		pod,
		confirmed,
		slot,
		target,
		deletes,
		armed: () => armed,
		io: {
			now: () => now,
			wait: async () => {
				throw new Error("TEST_DID_NOT_REACH_BOUNDARY");
			},
			readRound: () => round,
			beforeDelete: () => {},
			kube(args: string[], input?: string) {
				if (args[0] === "delete") {
					deletes.push({ args, body: JSON.parse(input ?? "") });
					absent = true;
					return "";
				}
				if (args.includes("namespace"))
					return JSON.stringify({
						kind: "Namespace",
						metadata: {
							name: namespace,
							uid: target.namespaceUid,
							labels: {
								"agent-infra.agora.io/environment": "p1",
								"agent-infra.agora.io/preview-status": "ready",
							},
						},
						status: { phase: "Active" },
					});
				if (args.includes("preview-slot-status"))
					return `${slot.state} ${slot.sourceSha} ${slot.revision}`;
				if (args.includes("exec")) {
					if (!armed) {
						armed = true;
						if (JSON.parse(input ?? "").action === "after-confirm") {
							round.currentSequence = binding.sequence;
							round.outcome = "saved";
						}
						return "";
					}
					return JSON.stringify({ proof: confirmed, observedAt: now });
				}
				if (args.includes(name)) return absent ? "" : JSON.stringify(pod);
				throw new Error("unexpected Kubernetes operation");
			},
		},
	};
}

test("drops only the original Pod after a matching confirmed round, with both Kubernetes preconditions", async () => {
	const f = fixture();
	await runPiCheckpointPodLoss(binding, f.io, applicationId);
	assert.deepEqual(f.deletes, [
		{
			args: [
				"delete",
				"--raw",
				`/api/v1/namespaces/${namespace}/pods/sandbox-${binding.sandboxId}`,
				"-f",
				"-",
			],
			body: {
				apiVersion: "v1",
				kind: "DeleteOptions",
				gracePeriodSeconds: 0,
				preconditions: { uid: binding.podUid, resourceVersion: "393" },
			},
		},
	]);
});

test("rejects another execution's confirmation before issuing any deletion", async () => {
	const f = fixture();
	f.confirmed.executionId = "different-execution";
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/CONFIRMATION_MISMATCH/,
	);
	assert.equal(f.deletes.length, 0);
});

test("rejects a replacement at the same Pod name", async () => {
	const f = fixture();
	f.pod.metadata.uid = "00000000-0000-4000-8000-000000000009";
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/POD_MISMATCH/,
	);
	assert.equal(f.deletes.length, 0);
});

test("refuses a mid-turn loss with no Runtime evidence that the model started", async () => {
	const f = fixture();
	f.round.outcome = "";
	f.round.currentSequence = 1;
	f.round.modelStarted = false;
	await assert.rejects(
		() =>
			runPiCheckpointPodLoss(
				{ ...binding, boundary: "midturn" },
				f.io,
				applicationId,
			),
		/TEST_DID_NOT_REACH_BOUNDARY/,
	);
	assert.equal(f.deletes.length, 0);
});

test("uses the previous confirmed sequence for an original mid-turn model delta", async () => {
	const f = fixture();
	const receipt = await runPiCheckpointPodLoss(
		{ ...binding, boundary: "midturn" },
		f.io,
		applicationId,
	);
	assert.equal(receipt.confirmedSequence, 1);
	assert.equal(receipt.terminalHeldUntil, undefined);
	assert.equal(f.deletes.length, 1);
});

test("rejects a recreated namespace, a changed revision or the old Pod without the projection", async () => {
	const cases = [
		[
			(f: ReturnType<typeof fixture>) => {
				f.target.namespaceUid = f.pod.metadata.uid;
			},
			/NAMESPACE_MISMATCH/,
		],
		[
			(f: ReturnType<typeof fixture>) => {
				f.slot.revision = "10";
			},
			/DEPLOYMENT_MISMATCH/,
		],
		[
			(f: ReturnType<typeof fixture>) => {
				f.pod.spec.containers[0]?.env?.pop();
			},
			/POD_MISMATCH/,
		],
	] as const;
	for (const [change, rejection] of cases) {
		const f = fixture();
		change(f);
		await assert.rejects(
			() => runPiCheckpointPodLoss(binding, f.io, applicationId),
			rejection,
		);
		assert.equal(f.deletes.length, 0);
	}
});

test("rejects a late or differently sequenced confirmation", async () => {
	const expired = fixture();
	expired.confirmed.releaseAt = expired.io.now() + 1000;
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, expired.io, applicationId),
		/CONFIRMATION_EXPIRED/,
	);
	assert.equal(expired.deletes.length, 0);
	const wrongSequence = fixture();
	wrongSequence.confirmed.sequence = binding.baseSequence;
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, wrongSequence.io, applicationId),
		/CONFIRMATION_MISMATCH/,
	);
	assert.equal(wrongSequence.deletes.length, 0);
});

test("a terminal original execution fails closed before deletion", async () => {
	const f = fixture();
	const originalKube = f.io.kube;
	f.io.kube = (args, body) => {
		const result = originalKube(args, body);
		if (body && args.includes("exec") && JSON.parse(body).action === "read")
			f.round.status = "completed";
		return result;
	};
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/ROUND_NOT_OPEN/,
	);
	assert.equal(f.deletes.length, 0);
});

test("an unconfirmed Kubernetes response issues the original delete only once", async () => {
	const f = fixture();
	const originalKube = f.io.kube;
	const milestones: string[] = [];
	f.io.beforeDelete = () => {
		milestones.push("persisted");
	};
	f.io.kube = (args, body) => {
		const result = originalKube(args, body);
		if (args[0] === "delete") {
			milestones.push("sent");
			throw new Error("unconfirmed response");
		}
		return result;
	};
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/unconfirmed response/,
	);
	assert.deepEqual(milestones, ["persisted", "sent"]);
	assert.equal(f.deletes.length, 1);
});

test("rejects terminal delivery that occurs while journaling the delete attempt", async () => {
	const f = fixture();
	f.io.beforeDelete = () => {
		f.round.status = "completed";
	};
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/ROUND_NOT_OPEN/,
	);
	assert.equal(f.deletes.length, 0);
});

test("rejects a midturn checkpoint that confirms while journaling the delete attempt", async () => {
	const f = fixture();
	f.io.beforeDelete = () => {
		f.round.currentSequence = binding.sequence;
		f.round.outcome = "saved";
	};
	await assert.rejects(
		() =>
			runPiCheckpointPodLoss(
				{ ...binding, boundary: "midturn" },
				f.io,
				applicationId,
			),
		/MIDTURN_ALREADY_SAVED/,
	);
	assert.equal(f.deletes.length, 0);
});

test("rejects a changed old Pod resource version while journaling the same delete", async () => {
	const f = fixture();
	f.io.beforeDelete = () => {
		f.pod.metadata.resourceVersion = "394";
	};
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/POD_CHANGED/,
	);
	assert.equal(f.deletes.length, 0);
});

test("rejects a real managed Pi round created by an ordinary user before arming", async () => {
	const f = fixture();
	f.round.agentCreatorType = "user";
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/ACCEPTANCE_PROVENANCE_MISMATCH/,
	);
	assert.equal(f.armed(), false);
	assert.equal(f.deletes.length, 0);
});

test("rejects a same-ID user Session and a different registered application before arming", async () => {
	const f = fixture();
	f.round.sessionPrincipalType = "user";
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId),
		/ACCEPTANCE_PROVENANCE_MISMATCH/,
	);
	assert.equal(f.armed(), false);
	const g = fixture();
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, g.io, "other-application"),
		/ACCEPTANCE_PROVENANCE_MISMATCH/,
	);
	assert.equal(g.armed(), false);
});

test("a first queued p1 accept binds one unexpired protected sample", () => {
	const now = 1_770_000_000_000;
	const sample = { applicationId, expiresAt: now + 25_000, binding };
	const material = { piCheckpointPodLoss: sample };
	const digest = previewPiCheckpointSampleSha256(material, now);
	const dispatch = {
		command: "accept",
		slot: "p1",
		pi_checkpoint_sample_sha256: digest,
	};
	assert.equal(
		previewPiCheckpointSelection({ command: "accept" }, "2"),
		undefined,
	);
	assert.equal(previewPiCheckpointSelection(dispatch, "1"), digest);
	assert.throws(
		() => previewPiCheckpointSelection(dispatch, "2"),
		/DISPATCH_SELECTION_INVALID/,
	);
	assert.throws(
		() => previewPiCheckpointSelection({ ...dispatch, slot: "p2" }, "1"),
		/DISPATCH_SELECTION_INVALID/,
	);
	assert.throws(
		() => previewPiCheckpointSelection({ ...dispatch, command: "deploy" }, "1"),
		/DISPATCH_SELECTION_INVALID/,
	);
	assert.deepEqual(previewPiCheckpointSample(material, digest, now), sample);
	assert.throws(
		() =>
			previewPiCheckpointSample(
				{ piCheckpointPodLoss: { ...sample, expiresAt: now + 26_000 } },
				digest,
				now,
			),
		/ACCEPTANCE_SAMPLE_MISMATCH/,
	);
	assert.throws(
		() =>
			previewPiCheckpointSample(
				{ ...material, recheck: { run: "20", attempt: "1" } },
				digest,
				now,
			),
		/RECHECK_NOT_WRITABLE/,
	);
	assert.throws(
		() => previewPiCheckpointSample(material, digest, sample.expiresAt),
		/ACCEPTANCE_INPUT_INVALID/,
	);
});

test("the Pod-loss phase rejects standalone execution and a protected run on another deployment", async () => {
	const sample = { applicationId, expiresAt: Date.now() + 25_000, binding };
	const options = {
		env: {},
		kubeconfig: "/synthetic/queued-preview-kubeconfig",
		sqlMaterial: Buffer.from("{}"),
		deployed: {
			namespaceUid: binding.namespaceUid,
			revision: binding.revision,
			sourceSha: "c".repeat(40),
		},
		journal: () =>
			assert.fail("a rejected sample must not journal or send a write"),
	};
	await assert.rejects(
		() => acceptPreviewPiCheckpointPodLoss(sample, options),
		/UNTRUSTED_PREVIEW_EXECUTOR/,
	);
	await assert.rejects(
		() =>
			acceptPreviewPiCheckpointPodLoss(sample, {
				...options,
				env: {
					GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_EVENT_NAME: "workflow_dispatch",
					GITHUB_WORKFLOW_REF:
						"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-preview.yml@refs/heads/main",
				},
			}),
		/DEPLOYMENT_MISMATCH/,
	);
});

test("an approval that expires while journaling cannot authorize a delete", async () => {
	const f = fixture();
	const start = f.io.now();
	const approvedUntil = start + 25_000;
	let now = start;
	f.io.now = () => now;
	f.io.beforeDelete = () => {
		now = approvedUntil;
	};
	await assert.rejects(
		() => runPiCheckpointPodLoss(binding, f.io, applicationId, approvedUntil),
		/BOUNDARY_EXPIRED/,
	);
	assert.equal(f.deletes.length, 0);
});

test("queued p1 acceptance ignores ordinary material and fails closed on a malformed selected fault sample", async () => {
	const laneRoot = await mkdtemp(join(tmpdir(), "preview-pi-checkpoint-"));
	try {
		const directory = join(laneRoot, ".secrets/p1/material");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const file = join(directory, "task-acceptance.json");
		const journal: string[] = [];
		const options = {
			slot: { laneRoot, kubeconfig: join(laneRoot, "kubeconfig") },
			releaseFile: join(laneRoot, "release.json"),
			env: {},
			kube: () =>
				assert.fail("acceptance selection must precede cluster access"),
			journal: (entry: string) => journal.push(entry),
		};
		await writeFile(file, '{"ordinary":"acceptance"}', { mode: 0o600 });
		assert.equal(await acceptPreviewPiCheckpointIfSelected(options), undefined);
		assert.deepEqual(journal, []);
		await writeFile(
			file,
			'{"piCheckpointPodLoss":{"untrusted":"SYNTHETIC-PRIVATE-MATERIAL"}}',
		);
		await assert.rejects(
			() =>
				acceptPreviewPiCheckpointIfSelected({
					...options,
					selectedSha256: "a".repeat(64),
				}),
			/PREVIEW_PI_CHECKPOINT_POD_LOSS_FAILED/,
		);
		assert.deepEqual(
			journal.map((entry) => JSON.parse(entry)),
			[
				{
					phase: "failed",
					code: "PI_CHECKPOINT_POD_LOSS_ACCEPTANCE_INPUT_INVALID",
				},
			],
		);
	} finally {
		await rm(laneRoot, { recursive: true, force: true });
	}
});

test("normal and recheck runs keep the existing acceptance route with an approved fault sample present", async () => {
	const laneRoot = await mkdtemp(join(tmpdir(), "preview-pi-checkpoint-"));
	try {
		const directory = join(laneRoot, ".secrets/p1/material");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const file = join(directory, "task-acceptance.json");
		const options = {
			slot: { laneRoot, kubeconfig: join(laneRoot, "kubeconfig") },
			releaseFile: join(laneRoot, "release.json"),
			env: {},
			kube: () =>
				assert.fail("ordinary accept must not enter the Pod-loss path"),
			journal: () => assert.fail("ordinary accept must not journal a Pod loss"),
		};
		const piCheckpointPodLoss = {
			applicationId,
			expiresAt: Date.now() + 60_000,
			binding,
		};
		for (const material of [
			{ piCheckpointPodLoss },
			{ recheck: { run: "11", attempt: "1" }, piCheckpointPodLoss },
		]) {
			await writeFile(file, JSON.stringify(material), { mode: 0o600 });
			assert.equal(
				await acceptPreviewPiCheckpointIfSelected(options),
				undefined,
			);
		}
	} finally {
		await rm(laneRoot, { recursive: true, force: true });
	}
});

function readOnlyDatabaseFixture() {
	const namespace = "agent-infra-preview-p1";
	const name = "agent-infra-postgres";
	const image = "registry.example/postgres@sha256:" + "a".repeat(64);
	const sts = {
		kind: "StatefulSet",
		metadata: {
			namespace,
			name,
			uid: "database-controller-uid",
			generation: 2,
		},
		spec: {
			replicas: 1,
			template: { spec: { containers: [{ name: "postgres", image }] } },
		},
		status: { observedGeneration: 2, readyReplicas: 1 },
	};
	const pod = {
		kind: "Pod",
		metadata: {
			namespace,
			name: name + "-0",
			uid: "database-pod-uid",
			ownerReferences: [
				{
					apiVersion: "apps/v1",
					kind: "StatefulSet",
					name,
					uid: sts.metadata.uid,
					controller: true,
				},
			],
		},
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "postgres",
					ready: true,
					state: { running: {} },
					imageID: "docker-pullable://" + image,
					containerID: "database-container-id",
				},
			],
		},
	};
	const profile = {
		schemaVersion: 1,
		host: name + "." + namespace + ".svc",
		port: 5432,
		database: "platform",
		user: "readonly_fixture",
		password: "synthetic:pass\\fixture",
		caCertificate: rootCertificates[0],
	};
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
	const exec: { args: string[]; input: string }[] = [];
	const kube = (args: string[], input?: string) => {
		if (args[0] === "get" && args[1] === "statefulset") {
			assert.equal(args[2], name);
			return JSON.stringify(sts);
		}
		if (args[0] === "get" && args[1] === "pod") {
			assert.equal(args[2], pod.metadata.name);
			return JSON.stringify(pod);
		}
		assert.equal(args[0], "exec");
		assert(input);
		exec.push({ args, input });
		return '{"status":"processing"}';
	};
	return { pod, profile, kube, exec, encode };
}

test("p1 SQL exec uses only the fixed controller container and authenticates Service DNS over loopback", () => {
	const { profile, kube, exec, encode } = readOnlyDatabaseFixture();
	for (const invalid of [
		{ ...profile, host: "agent-infra-postgres.agent-infra.svc" },
		{ ...profile, port: 443 },
		{ ...profile, caCertificate: "bad-ca" },
		{ ...profile, sslmode: "disable" },
		{ ...profile, password: "synthetic\nfixture" },
	]) {
		assert.throws(
			() => previewPiCheckpointSqlProfile(encode(invalid)),
			/READ_ONLY_SERVICE_REQUIRED/,
		);
	}
	const read = previewPiCheckpointSqlReader(kube, encode(profile));
	assert.equal(
		read("begin read only;\nselect 1;\nrollback;", { execution: "fixture" }),
		'{"status":"processing"}',
	);
	const request = exec[0];
	assert(request);
	assert.deepEqual(request.args.slice(0, 10), [
		"exec",
		"-i",
		"-n",
		"agent-infra-preview-p1",
		"agent-infra-postgres-0",
		"-c",
		"postgres",
		"--",
		"/usr/bin/env",
		"-i",
	]);
	const source = request.args[13];
	assert(
		source?.includes("hostaddr=127.0.0.1") &&
			source.includes("sslmode=verify-full") &&
			source.includes("gssencmode=disable") &&
			source.includes("require_auth=scram-sha-256"),
	);
	assert(
		!request.args.some(
			(value) =>
				value.includes(profile.password) || value.includes("BEGIN CERTIFICATE"),
		),
	);
	const [pass, ca, ...query] = request.input.split("\n");
	assert(pass && ca);
	assert.ok(
		Buffer.from(pass, "base64")
			.toString("utf8")
			.endsWith(":synthetic\\:pass\\\\fixture\n"),
	);
	assert.ok(
		Buffer.from(ca, "base64").toString("utf8") === profile.caCertificate,
	);
	assert.equal(query.join("\n"), "begin read only;\nselect 1;\nrollback;");
});

test("a replacement database container or mismatched owner cannot receive the protected SQL bytes", () => {
	const { kube, profile, encode, pod, exec } = readOnlyDatabaseFixture();
	const read = previewPiCheckpointSqlReader(kube, encode(profile));
	const container = pod.status.containerStatuses[0];
	const owner = pod.metadata.ownerReferences[0];
	assert(container && owner);
	container.containerID = "other-container";
	assert.throws(() => read("select 1", {}), /DATABASE_TARGET_MISMATCH/);
	owner.uid = "different-controller";
	assert.throws(
		() => previewPiCheckpointSqlReader(kube, encode(profile)),
		/DATABASE_TARGET_MISMATCH/,
	);
	assert.equal(exec.length, 0);
});

test("the fixed database shell clears ambient PG credentials, forwards the script intact and cleans temporary material", async () => {
	const { kube, profile, encode, exec } = readOnlyDatabaseFixture();
	const read = previewPiCheckpointSqlReader(kube, encode(profile));
	const sql = "begin read only;\nselect 1;\nrollback;\n";
	read(sql, {});
	const request = exec[0];
	assert(request);
	const bin = await mkdtemp(join(tmpdir(), "preview-pi-psql-fixture-"));
	try {
		const fake = [
			"#!" + process.execPath,
			'const fs=require("node:fs");',
			"const env=process.env;",
			"const mode=path=>fs.statSync(path).mode & 0o777;",
			'process.stdout.write(JSON.stringify({sql:fs.readFileSync(0,"utf8"),pass:env.PGPASSFILE,ca:env.PGSSLROOTCERT,passMode:mode(env.PGPASSFILE),caMode:mode(env.PGSSLROOTCERT),ambient:!!env.POSTGRES_PASSWORD}));',
		].join("\n");
		await writeFile(join(bin, "psql"), fake, { mode: 0o700 });
		const [program, ...args] = request.args.slice(
			request.args.indexOf("--") + 1,
		);
		assert(program && args[1]?.startsWith("PATH="));
		args[1] = "PATH=" + bin + ":/usr/bin:/bin";
		const result = JSON.parse(
			execFileSync(program, args, {
				env: { POSTGRES_PASSWORD: "synthetic-bootstrap-password" },
				input: request.input,
				encoding: "utf8",
			}),
		);
		assert.equal(result.sql, sql);
		assert.equal(result.ambient, false);
		assert.equal(result.passMode, 0o600);
		assert.equal(result.caMode, 0o600);
		assert.equal(existsSync(result.pass), false);
		assert.equal(existsSync(result.ca), false);
	} finally {
		await rm(bin, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { appSourceModules } from "../deploy/ack/app-executor.ts";
import { fencePreviewNamespace } from "../deploy/ack/preview-namespace-fence.ts";
import { admitPreviewRecovery } from "../deploy/ack/preview-recovery.ts";
import { previewRecoveryBinding } from "../deploy/ack/preview-recovery-input.ts";
import { renderPreviewValues } from "../deploy/ack/preview-render-values.ts";
import { claudePaseoScopeIdentityPayloadV1 } from "../packages/contracts/src/runtime/browser-release-adoption.ts";
import {
	previewCandidateAdoptionCoordinator,
	previewCandidateReceiptDigest,
	previewCandidateRoleAssemblyV1,
	writePreviewCandidateDecisionsV1,
} from "../packages/model-catalog/src/preview-candidate-adoption.ts";
import { writeNetworkPolicyEvidence } from "./support/networkpolicy-evidence.mjs";
import {
	candidateReleaseManifests,
	previewCandidateArchiveFixture,
} from "./support/preview-candidate-archive.mjs";
import {
	apiConfiguration,
	readActiveRoleBinding,
	workerConfiguration,
	writeRoleMount,
} from "./support/preview-candidate-role.mjs";

const encode = (value) => Buffer.from(value).toString("base64");
const namespace = "agent-infra-preview-p2";
const namespaceUid = "946c00ab-58c0-4dd0-aeb9-7b39b38f07e2";
const markerUid = "9da900ab-c990-4d33-8ff1-5e831ccff832";
const clusterUid = "93daf088-10ec-4c2c-a88a-f8a9722514cb";
const installationId = "d1270b0d-70d8-4db2-a855-a10a281a18a5";
const repository = "AgoraIO-Extensions/agent-infra";
const principal =
	"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview";
const plan = `ValidatingAdmissionPolicy.admissionregistration.k8s.io ${namespace}-agent-workload-eci`;
const mark = "preview-slot-status";
const metadata = {
	name: namespace,
	uid: namespaceUid,
	resourceVersion: "999",
	labels: {
		"agent-infra.agora.io/environment": "p2",
		"agent-infra.agora.io/bootstrap-id": installationId,
		"agent-infra.agora.io/preview-status": "ready",
	},
};
const markerPath = `/api/v1/namespaces/${namespace}/secrets/${mark}`;

function fixture(t) {
	const inputs = {
		command: "deploy",
		slot: "p2",
		branch: "main",
		source_sha: "a".repeat(40),
		recovery_target: `${namespaceUid}/${markerUid}/123`,
	};
	const laneRoot = mkdtempSync(join(tmpdir(), "preview-recovery-"));
	t.after(() => rmSync(laneRoot, { recursive: true, force: true }));
	const laneDir = join(laneRoot, "environments/p2");
	const materials = join(laneRoot, ".secrets/p2/material");
	mkdirSync(laneDir, { recursive: true });
	mkdirSync(materials, { recursive: true });
	writeFileSync(
		join(laneDir, "lane.json"),
		JSON.stringify({
			namespace,
			environment: "p2",
			release: "agent-infra",
			cluster: { kubeSystemUid: clusterUid },
			images: { pullSecret: "harbor-pull" },
		}),
	);
	const material = {
		schemaVersion: 1,
		namespace,
		environment: "p2",
		installationId,
	};
	const installationFile = join(materials, "installation.json");
	writeFileSync(installationFile, JSON.stringify(material));
	const event = join(laneRoot, "event.json");
	writeFileSync(event, JSON.stringify({ inputs }));
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/deploy-preview.yml@refs/heads/main`,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_SHA: "e".repeat(40),
		GITHUB_RUN_ID: "996",
		GITHUB_RUN_ATTEMPT: "1",
		PREVIEW_PRIVATE_SHA: "b".repeat(40),
		GITHUB_EVENT_PATH: event,
	};
	const binding = previewRecoveryBinding(inputs, env.GITHUB_SHA);
	const currentNamespace = {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			...structuredClone(metadata),
			annotations: {
				"agent-infra.agora.io/p2-created-attempt": "900/1",
				"agent-infra.agora.io/p2-created-branch-sha256": binding.branchSha256,
			},
		},
	};
	const owners = [
		{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: namespaceUid },
	];
	const marker = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: mark,
			uid: markerUid,
			namespace,
			resourceVersion: "123",
			ownerReferences: owners,
		},
		data: Object.fromEntries(
			Object.entries({
				state: "changing",
				freshDestroy: "false",
				inventoryComplete: "true",
				slot: "p2",
				namespaceUid,
				runId: "981",
				attempt: "3",
				plannedObjects: plan,
			}).map(([key, value]) => [key, encode(value)]),
		),
	};
	const replies = new Map([
		[
			"/api/v1/namespaces/kube-system",
			{
				apiVersion: "v1",
				kind: "Namespace",
				metadata: { name: "kube-system", uid: clusterUid },
			},
		],
		[`/api/v1/namespaces/${namespace}`, currentNamespace],
		[markerPath, marker],
		[
			`/api/v1/namespaces/${namespace}/secrets`,
			{
				kind: "SecretList",
				metadata: { resourceVersion: "1000" },
				items: [
					marker,
					{
						type: "Opaque",
						immutable: true,
						metadata: {
							name: "preview-installation-material",
							namespace,
							uid: "4a9f5420-51ac-452f-99b8-f2e5d8450d4d",
							resourceVersion: "998",
							ownerReferences: owners,
							annotations: {
								"agent-infra.agora.io/namespace-uid": namespaceUid,
								"agent-infra.agora.io/bootstrap-id": installationId,
							},
						},
					},
				],
			},
		],
	]);
	const listKinds = {
		secrets: "Secret",
		pods: "Pod",
		services: "Service",
		persistentvolumeclaims: "PersistentVolumeClaim",
		configmaps: "ConfigMap",
		serviceaccounts: "ServiceAccount",
		resourcequotas: "ResourceQuota",
		deployments: "Deployment",
		statefulsets: "StatefulSet",
		replicasets: "ReplicaSet",
		daemonsets: "DaemonSet",
		cronjobs: "CronJob",
		replicationcontrollers: "ReplicationController",
		jobs: "Job",
		ingresses: "Ingress",
		networkpolicies: "NetworkPolicy",
		certificates: "Certificate",
	};
	const calls = [];
	const state = { username: principal };
	const kube = (args) => {
		calls.push(args);
		if (args[0] === "auth")
			return JSON.stringify({
				status: { userInfo: { username: state.username } },
			});
		if (args[1] === "--raw") {
			const path = args[2];
			const reply = replies.get(path);
			if (reply instanceof Error) throw reply;
			if (replies.has(path)) return JSON.stringify(reply);
			const kind = listKinds[path.split("/").at(-1)];
			if (kind)
				return JSON.stringify({
					kind: `${kind}List`,
					metadata: { resourceVersion: "1001" },
					items: [],
				});
		}
		const named = replies.get(`${args[1]}/${args[2]}`);
		if (named instanceof Error) throw named;
		if (named) return named;
		if (args.includes("--ignore-not-found")) return "";
		throw new Error("Unexpected read");
	};
	const run = (verify = () => {}) =>
		admitPreviewRecovery({ id: "p2", laneRoot }, env, kube, verify);
	return {
		laneRoot,
		inputs,
		currentNamespace,
		listKinds,
		calls,
		run,
		replies,
		marker,
		env,
		binding,
		state,
		installationFile,
		material,
	};
}

test("recovery admits the original failed first install using read-only scope and the protected source", (t) => {
	const f = fixture(t);
	const original = structuredClone(f.marker);
	const historical = {
		sourceSha: "d".repeat(40),
		mainSha: "f".repeat(40),
		sourceArtifactAttempt: "4",
	};
	const receipt = f.run((writer, slot, branchSha256) => {
		assert.deepEqual(writer, { runId: "981", attempt: "3" });
		assert.equal(slot, "p2");
		assert.equal(branchSha256, f.binding.branchSha256);
		return historical;
	});
	assert.deepEqual(receipt.failedWriter, {
		runId: "981",
		attempt: "3",
		...historical,
	});
	assert.equal(receipt.sourceSha, "a".repeat(40));
	assert.equal(receipt.executor, f.env.GITHUB_SHA);
	assert.equal(receipt.privateSha, f.env.PREVIEW_PRIVATE_SHA);
	assert.equal(receipt.namespaceUid, namespaceUid);
	assert.equal(receipt.markerUid, markerUid);
	assert.equal(receipt.resourceVersion, "123");
	assert.equal(receipt.runId, f.env.GITHUB_RUN_ID);
	assert.equal(receipt.attempt, f.env.GITHUB_RUN_ATTEMPT);
	assert.equal(receipt.installationId, installationId);
	assert.deepEqual(receipt.retainedObjects, {
		configMap: null,
		serviceAccount: null,
		pullSecret: null,
	});
	assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	assert(
		!f.calls.some((args) =>
			args.some((arg) => arg === "/api/v1/persistentvolumes"),
		),
	);
	assert.deepEqual(f.marker, original);
});

test("recovery rejects malformed planned lines and occupied or unreadable named workload RBAC", (t) => {
	const badPlan = fixture(t);
	badPlan.marker.data.plannedObjects = encode(
		`${plan}  unexpected-extra-field`,
	);
	assert.throws(() => badPlan.run(), /PREVIEW_RECOVERY_TARGET_INVALID/u);
	for (const kind of ["role", "rolebinding"]) {
		for (const name of ["agent-infra-worker", "agent-infra-operations"]) {
			for (const reply of [`${kind}/${name}`, new Error("forbidden")]) {
				const f = fixture(t);
				f.replies.set(`${kind}/${name}`, reply);
				assert.throws(() => f.run(), /PREVIEW_RECOVERY_OCCUPIED|forbidden/u);
				assert(
					f.calls.some(
						(args) =>
							args.slice(0, 5).join(" ") ===
							`get ${kind} ${name} -n ${namespace}`,
					),
				);
			}
		}
	}
});

test("recovery recheck refuses a proven target after marker or occupancy drift", (t) => {
	const claims = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;
	for (const advance of [
		(f) => {
			f.marker.metadata.resourceVersion = "124";
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
				items: [{ metadata: { namespace, name: "pgdata" } }],
			});
		},
	]) {
		const f = fixture(t);
		assert.equal(f.run().markerUid, markerUid);
		advance(f);
		assert.throws(() => f.run(), /PREVIEW_RECOVERY_/u);
		assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	}
});

test("the first normal fence writes once and reads back only the same namespace after a lost response", (t) => {
	for (const status of ["committed", "unknown", "conflict", "stale"]) {
		const f = fixture(t);
		const proof = f.run();
		const live = f.replies.get(`/api/v1/namespaces/${namespace}`);
		const calls = [];
		if (status === "stale") live.metadata.resourceVersion = "1000";
		const kube = (args) => {
			calls.push(args);
			assert.equal(args[2], namespace);
			if (args[0] === "get") return JSON.stringify(live);
			assert.equal(args[0], "patch");
			const operations = JSON.parse(args[5]);
			assert.deepEqual(operations.slice(0, 2), [
				{ op: "test", path: "/metadata/uid", value: namespaceUid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: proof.namespaceResourceVersion,
				},
			]);
			if (status === "committed") {
				live.metadata.resourceVersion = "1000";
				for (const { path, value } of operations.slice(2))
					live.metadata[path.split("/").at(-1)] = value;
			} else if (status === "conflict") {
				live.metadata.resourceVersion = "1001";
				live.metadata.annotations["agent-infra.agora.io/p2-bootstrap-attempt"] =
					"998/1";
			}
			throw new Error("Unknown response");
		};
		const hold = () =>
			fencePreviewNamespace(
				"hold",
				{
					slot: "p2",
					namespace,
					uid: namespaceUid,
					installationId,
					resourceVersion: proof.namespaceResourceVersion,
				},
				f.env,
				kube,
			);
		if (status === "committed") assert.doesNotThrow(hold);
		else if (status === "stale")
			assert.throws(hold, /PREVIEW_NAMESPACE_FENCE_FAILED/u);
		else assert.throws(hold, /PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN/u);
		assert.deepEqual(
			calls.map((args) => args[0]),
			status === "stale" ? ["get"] : ["get", "patch", "get"],
		);
	}
});

test("recovery refuses an occupied slot, stale target, foreign bindings and unreadable facts during read-only admission", (t) => {
	const secrets = `/api/v1/namespaces/${namespace}/secrets`;
	const claims = `/api/v1/namespaces/${namespace}/persistentvolumeclaims`;
	for (const alter of [
		(f) => {
			f.env.GITHUB_EVENT_NAME = "pull_request";
		},
		(f) => {
			f.env.PREVIEW_PRIVATE_SHA = "bad";
		},
		(f) => {
			f.state.username = "github:environment:production";
		},
		(f) => {
			writeFileSync(
				f.installationFile,
				JSON.stringify({ ...f.material, namespaceUid: clusterUid }),
			);
		},
		(f) => {
			f.marker.metadata.uid = clusterUid;
		},
		(f) => {
			f.marker.metadata.resourceVersion = "124";
		},
		(f) => {
			f.marker.data.previousDeployment = encode("{}");
		},
		(f) => {
			f.marker.data.revision = encode("1");
		},
		(f) => {
			f.marker.data.intent = encode("destroy");
		},
		(f) => {
			f.marker.data.runId = encode(f.env.GITHUB_RUN_ID);
		},
		(f) => {
			f.replies.get(`/api/v1/namespaces/${namespace}`).metadata.uid =
				clusterUid;
		},
		(f) => {
			f.replies.get(`/api/v1/namespaces/${namespace}`).metadata.annotations[
				"agent-infra.agora.io/p2-created-branch-sha256"
			] = "9".repeat(64);
		},
		(f) => {
			f.replies.get(secrets).items.push({
				type: "helm.sh/release.v1",
				metadata: { namespace, name: "sh.helm.release.v1.agent-infra.v1" },
			});
		},
		(f) => {
			f.replies.set(claims, new Error("forbidden"));
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
			});
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33", continue: "next" },
				items: [],
			});
		},
		(f) => {
			f.replies.set(claims, {
				kind: "PersistentVolumeClaimList",
				metadata: { resourceVersion: "33" },
				items: [{ metadata: { namespace, name: "pgdata" } }],
			});
		},
	]) {
		const f = fixture(t);
		alter(f);
		assert.throws(() => f.run(), /PREVIEW_|forbidden/u);
		assert(f.calls.every(([name]) => ["get", "auth"].includes(name)));
	}
	const active = fixture(t);
	assert.throws(
		() =>
			active.run(() => {
				throw new Error("PREVIEW_RECOVERY_FAILED_WRITER_INVALID");
			}),
		/PREVIEW_/u,
	);
	assert(active.calls.every(([name]) => ["get", "auth"].includes(name)));
});

test("the real preview CLI rechecks recovery before the original first write and reports both outcomes", async (t) => {
	const f = fixture(t);
	const writerPath = fileURLToPath(
		new URL("../deploy/ack/preview-deploy.ts", import.meta.url),
	);
	const support = new URL("./support/preview-recovery-cli.mjs", import.meta.url)
		.href;
	const { env, inputs, laneRoot, marker, currentNamespace, listKinds } = f;
	currentNamespace.metadata.creationTimestamp = "2026-01-01T00:00:00Z";
	const prefix = "registry.example/project/preview-source";
	const lane = JSON.parse(
		readFileSync(join(laneRoot, "environments/p2/lane.json")),
	);
	lane.productionHosts = [];
	Object.assign(lane.images, {
		pullPrefix: prefix,
		releasePullPrefix: prefix + "/preview/p2",
	});
	lane.standardTemplateRegistry = {
		endpoint: "https://registry.example",
		imageReferencePrefix: "registry.example",
		authentication: {
			realm: "https://registry.example/token",
			service: "fixture",
		},
		credentialsSecretRef: { name: "registry-reader", key: "credentials.json" },
		repositories: ["codex", "claude", "opencode", "pi"].map(
			(id) => prefix.split("/").slice(1).join("/") + "/agent-runtime-" + id,
		),
	};
	lane.images.retainedTemplateReleases = [];

	const rbac = "rbac.authorization.k8s.io/v1";
	const deployer = {
		apiVersion: rbac,
		kind: "RoleBinding",
		metadata: { namespace, name: namespace + "-deployer" },
		roleRef: {
			apiGroup: "rbac.authorization.k8s.io",
			kind: "ClusterRole",
			name: namespace + "-deployer",
		},
		subjects: [
			{ apiGroup: "rbac.authorization.k8s.io", kind: "User", name: principal },
		],
	};
	const statusAccess = [
		{ apiVersion: rbac, kind: "Role", metadata: { namespace, name: mark } },
		{
			...deployer,
			metadata: { namespace, name: mark },
			roleRef: { ...deployer.roleRef, kind: "Role", name: mark },
		},
	]
		.map((row) => JSON.stringify(row))
		.join("\n---\n");
	const {
		env: { ACK_NETWORKPOLICY_EVIDENCE_FILE: evidence },
	} = await writeNetworkPolicyEvidence(laneRoot, {
		namespace,
		namespaceUid,
		kubeSystemNamespaceUid: clusterUid,
	});
	const enc = (value) =>
		Buffer.from(
			typeof value === "string" ? value : JSON.stringify(value),
		).toString("base64");
	const archive = (extra = {}) =>
		gzipSync(
			JSON.stringify(
				Object.fromEntries(
					Object.entries({
						"values-p2.yaml": "{}",
						"values-generic-chart-p2.yaml": "{}",
						"environments/p2/lane.json": lane,
						"environments/p2/certificate.json": {
							publicOrigin: "https://p2.example.test",
							ingress: { host: "p2.example.test" },
						},
						"environments/p2/deploy-access.yaml": deployer,
						"environments/p2/status-access.yaml": statusAccess,
						".secrets/p2/secrets.json": {},
						".secrets/p2/material/installation.json": f.material,
						".secrets/p2/evidence.json": readFileSync(evidence, "utf8"),
						...extra,
					}).map(([key, value]) => [key, enc(value)]),
				),
			),
		);
	const digest = (value) => createHash("sha256").update(value).digest("hex");
	const historicMain = "f".repeat(40);
	const historicSource = "d".repeat(40);
	const workflow = ".github/workflows/deploy-preview.yml";
	const run = {
		id: 981,
		run_attempt: 3,
		workflow_id: 123,
		path: workflow,
		head_sha: historicMain,
		head_branch: "main",
		event: "workflow_dispatch",
		display_title: "deploy-preview | p2 | deploy",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		status: "completed",
		conclusion: "failure",
		run_started_at: "2026-01-01T00:00:00Z",
	};
	const job = (name, step, conclusion, id) => ({
		id,
		run_id: 981,
		run_attempt: 3,
		head_sha: historicMain,
		name,
		status: "completed",
		conclusion,
		started_at: "2026-01-01T00:01:00Z",
		completed_at: "2026-01-01T00:02:00Z",
		steps: [{ name: step, status: "completed", conclusion }],
	});
	writeFileSync(
		join(laneRoot, "preview-parent-source.json"),
		JSON.stringify({
			mainSha: historicMain,
			sourceSha: historicSource,
			branchSha256: f.binding.branchSha256,
			slot: "p2",
			previewSlot: "p2",
			parentRunId: 981,
			parentAttempt: 3,
		}),
	);
	execFileSync("zip", ["-q", "receipt.zip", "preview-parent-source.json"], {
		cwd: laneRoot,
	});
	const zip = readFileSync(join(laneRoot, "receipt.zip"));
	const github = {
		"actions/workflows/deploy-preview.yml": {
			id: 123,
			name: "Deploy preview",
			path: workflow,
		},
		"actions/runs/981": run,
		"actions/runs/981/attempts/3": run,
		"actions/runs/981/attempts/3/jobs?per_page=100": [
			{
				total_count: 2,
				jobs: [
					job("prepare", "Upload resolved preview release", "success", 1),
					job("write / apply", "Apply preview command", "failure", 2),
				],
			},
		],
		"actions/runs/981/artifacts?per_page=100": [
			{
				total_count: 1,
				artifacts: [
					{
						id: 321,
						name: "preview-parent-source-3",
						expired: false,
						size_in_bytes: zip.length,
						digest: "sha256:" + digest(zip),
					},
				],
			},
		],
		"actions/artifacts/321/zip": zip.toString("base64"),
		[`compare/${historicMain}...${env.GITHUB_SHA}`]: { status: "ahead" },
		[`compare/${historicSource}...${historicMain}`]: { status: "ahead" },
		// #5442: the App source is checked against main before the executor is chosen.
		[`compare/${inputs.source_sha}...main`]: { status: "ahead" },
	};
	const declaration = {
		schemaVersion: 1,
		capabilityVersion: 1,
		operations: ["navigate"],
		policy: {
			allowedOrigins: [],
			maxContexts: 1,
			maxTabs: 1,
			maxPages: 1,
			maxViewportWidth: 320,
			maxViewportHeight: 240,
			maxConcurrentActions: 1,
			maxDownloads: 0,
			maxDownloadBytes: 0,
			maxUploadBytes: 0,
			maxScreenshotBytes: 0,
			maxBrowserDurationMs: 1000,
			maxRetainedProfileBytes: 0,
			navigationTimeoutMs: 100,
			actionTimeoutMs: 100,
			requireSideEffectConfirmation: true,
			allowUserHandoff: false,
		},
	};
	const terms = {
		schemaVersion: 1,
		namespace,
		source: inputs.source_sha,
		releaseRun: 981,
		attempt: 3,
		validUntil: Date.now() + 120_000,
		userIds: ["fixture-user"],
	};
	const target = {
		slot: "p2",
		clusterUid,
		namespaceUid,
		installationId,
		agentId: "agent-1",
		configurationRevision: 8,
		templateId: "claude",
		transport: "paseo-sdk-pod",
		imageDigest: "sha256:" + digest("model"),
		browserDeclarationSha256: digest(JSON.stringify(declaration)),
	};
	const planWriter = { runId: "981", attempt: "3" };
	const verifier = { runId: "982", attempt: "1" };
	async function prepareCandidate(terms) {
		const candidateArchive = await previewCandidateArchiveFixture(
			laneRoot,
			terms,
			target,
			prefix + "/preview/p2",
		);
		const configPath = join(laneRoot, "role-kubeconfig.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				apiVersion: "v1",
				kind: "Config",
				clusters: [
					{ name: "fixture", cluster: { server: "http://127.0.0.1:1" } },
				],
				contexts: [
					{
						name: "fixture",
						context: { cluster: "fixture", user: "fixture", namespace },
					},
				],
				users: [{ name: "fixture", user: { token: "synthetic" } }],
				"current-context": "fixture",
			}),
			{ mode: 0o600 },
		);
		const rolePolicy = {
			...JSON.parse(candidateArchive.capacityInput),
			namespace,
			namespaceRef: "pilot",
			storageProfileRef: "persistent",
			networkPolicyRef: "isolated",
			imageRepository: prefix + "/preview/p2/agent-runtime-host",
			workerSelector: { component: "worker" },
			platformApiSelector: { component: "platform-api" },
			routeNamespace: "routes",
			routeSelector: { component: "gateway" },
			ingressClassName: "fixture-nginx",
			routeHostSuffix: "agent.example.test",
			tlsSecretName: "workload-tls",
			platformAuthAnnotations: {
				"nginx.ingress.kubernetes.io/auth-url":
					"https://auth.example.test/verify",
			},
		};
		const apiSource =
			candidateArchive.apiConfiguration + "\n" + apiConfiguration;
		const workerSource =
			workerConfiguration({
				policy: rolePolicy,
				modelBindings: candidateArchive.modelBindings,
				kubeconfig: configPath,
			}) +
			'\nconst runtimeHostDigest = "sha256:' +
			digest("agent-runtime-host") +
			'";';
		const candidateToken = "a".repeat(64);
		const adoptionRoot = join(laneRoot, "original-installation");
		const originalRoleFiles = {
			"environments/p2/lane.json": enc(lane),
			".secrets/p2/material/installation.json": enc({
				...f.material,
				namespaceUid,
			}),
			".secrets/p2/secrets.json": enc({ items: {} }),
			".secrets/p2/config/api/configuration.mjs": enc(apiSource),
			".secrets/p2/config/worker/configuration.mjs": enc(workerSource),
			".secrets/p2/config/api/oidc.json": enc({
				corporationId: "fixture-corporation",
			}),
			".secrets/p2/config/worker/oidc.json": enc({
				corporationId: "fixture-corporation",
			}),
			".secrets/p2/config/worker/session-capacity.json": enc(
				candidateArchive.capacityInput,
			),
			".secrets/p2/config/worker/browser-conformance-candidate.json": enc({
				...terms,
				claudePaseo: target,
			}),
		};
		for (const [relative, value] of Object.entries(
			candidateArchive.nativeFiles,
		)) {
			if (relative.startsWith("api/") || relative.startsWith("worker/"))
				originalRoleFiles[
					".secrets/p2/release-config/" + terms.source + "/" + relative
				] = value;
		}
		for (const [relative, value] of Object.entries(originalRoleFiles)) {
			const destination = join(adoptionRoot, relative);
			mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
			writeFileSync(destination, Buffer.from(value, "base64"), { mode: 0o600 });
		}
		const release = {
			source: {
				repository,
				sha: terms.source,
				previewSlot: "p2",
				releaseRun: terms.releaseRun,
				attempt: terms.attempt,
			},
			manifests: candidateReleaseManifests(
				terms.source,
				candidateArchive.images,
			),
		};
		const slot = { id: "p2", laneRoot: adoptionRoot, kubeconfig: configPath };
		const projected = await renderPreviewValues(slot, release, {
			expectedUid: namespaceUid,
			candidateBinding: candidateArchive.candidateBinding,
			candidateAdoptionToken: candidateToken,
		});
		const files = projected.values.configuration;
		assert.equal(
			files.api["claude-paseo-adoption-token"],
			files.worker["claude-paseo-adoption-token"],
		);
		assert.equal(
			files.api["claude-paseo-adoption-target"],
			enc(target.agentId),
		);
		const activeBindings = [];
		const clock = Date.now();
		for (const role of ["api", "worker"]) {
			const mount = join(adoptionRoot, role);
			writeRoleMount(mount, files[role]);
			activeBindings.push(
				readActiveRoleBinding({
					mount,
					namespace,
					installationUid: installationId,
					clock,
					role,
					actorId: terms.userIds[0],
					target,
				}),
			);
		}
		assert.deepEqual(activeBindings[0], activeBindings[1]);
		const candidateManifest = ["api", "worker"]
			.flatMap((role) => {
				const name = "agent-infra-" + role;
				return [
					{
						apiVersion: "v1",
						kind: "Secret",
						metadata: { name: name + "-configuration", namespace },
						data: files[role],
					},
					{
						apiVersion: "apps/v1",
						kind: "Deployment",
						metadata: { name, namespace },
						spec: {
							template: {
								spec: {
									containers: [
										{
											name: "platform-" + role,
											image:
												prefix +
												"/preview/p2/platform-" +
												role +
												"@sha256:" +
												digest("platform-" + role),
											volumeMounts: [
												{
													name: role + "-configuration",
													readOnly: true,
													mountPath:
														role === "api"
															? "/app/deployment"
															: "/var/run/agent-infra/deployment",
												},
											],
											env: [
												{
													name:
														role === "api"
															? "PLATFORM_API_NATIVE_METADATA_INSTANCE_UID"
															: "PLATFORM_WORKER_CANDIDATE_INSTANCE_UID",
													valueFrom: {
														fieldRef: { fieldPath: "metadata.uid" },
													},
												},
											],
										},
									],
									volumes: [
										{
											name: role + "-configuration",
											secret: { secretName: name + "-configuration" },
										},
									],
								},
							},
						},
					},
				].map((value) => JSON.stringify(value));
			})
			.join("\n---\n");
		const adoptionPlan = {
			plan: planWriter,
			slot: "p2",
			namespaceUid,
			installationId,
			source: inputs.source_sha,
			scopeSha256: digest(claudePaseoScopeIdentityPayloadV1(target, terms)),
			validUntil: terms.validUntil,
			bindingSha256: digest(
				Buffer.from(candidateArchive.candidateBinding, "base64"),
			),
			archiveSha256: digest(candidateArchive.archive),
		};
		const pods = Object.fromEntries(
			candidateManifest
				.split("\n---\n")
				.map((value) => JSON.parse(value))
				.filter((value) => value.kind === "Deployment")
				.map((value) => [
					value.metadata.name.endsWith("-api") ? "api" : "worker",
					{
						metadata: { namespace, name: value.metadata.name },
						spec: value.spec.template.spec,
						status: { conditions: [{ type: "Ready", status: "True" }] },
					},
				]),
		);
		const roles = Object.fromEntries(
			Object.entries(pods).map(([role, pod]) => {
				const { configurationSecret: _ignored, ...assembly } =
					previewCandidateRoleAssemblyV1(pod, "platform-" + role);
				return [role, { ...assembly, configurationUid: installationId }];
			}),
		);
		const receipt = {
			...adoptionPlan,
			schemaVersion: 1,
			namespace,
			clusterUid,
			markerUid,
			release: "agent-infra",
			revision: 3,
			agentId: target.agentId,
			configurationRevision: 8,
			runtimeRevision: 7,
			imageDigest: target.imageDigest,
			manifestSha256: digest(candidateManifest),
			installed: planWriter,
			verified: verifier,
			scopeRelease: planWriter,
			...roles,
		};
		return {
			candidateArchive,
			files,
			candidateManifest,
			adoptionPlan,
			roles,
			pods,
			receipt,
		};
	}
	const active = await prepareCandidate(terms);
	const afterExpiry = Date.now() + 11 * 60_000;
	for (const [mode, error, reads] of [
		["ordinary", "PREVIEW_SLOT_HISTORY_INVALID", 0],
		["single-agent-wrong-db", "PREVIEW_SINGLE_AGENT_RELEASE_INVALID", 0],
		["occupied", "PREVIEW_RECOVERY_OCCUPIED", 1],
		...["daemonsets", "cronjobs", "replicationcontrollers"].flatMap(
			(resource) => [
				["occupied-" + resource, "PREVIEW_RECOVERY_OCCUPIED", 1],
				["forbidden-" + resource, "PREVIEW_RECOVERY_INVENTORY_UNREADABLE", 1],
			],
		),
		["late-marker", "PREVIEW_RECOVERY_TARGET_INVALID", 1],
		[
			"dependency-failed",
			"error codes: PREVIEW_FIXTURE_BUILD_FAILED\nPREVIEW_DEPLOYMENT_FAILED",
			1,
		],
		["pull-failed", "PREVIEW_FIXTURE_PULL_FAILED", 1],
		["app-scripts-unsupported", "PREVIEW_APP_SOURCE_UNSUPPORTED", 1],
		["late-pvc", "PREVIEW_RECOVERY_OCCUPIED", 2],
		...[
			"pull-deleted",
			"pull-replaced",
			"pull-updated",
			"configmap",
			"serviceaccount",
		].map((object) => ["late-" + object, "PREVIEW_RECOVERY_TARGET_INVALID", 2]),
		["normal", "", 2],
		["lost-committed", "", 2],
		["lost-unreadable", "PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN", 2],
		["lost-mismatch", "PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN", 2],
		...["before-helm", "after-helm", "verified", "open"].map((stage) => [
			"candidate-" + stage,
			"",
			0,
		]),
		["candidate-changed-scope", "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE", 0],
		["candidate-old-app", "PREVIEW_APP_SOURCE_UNSUPPORTED", 0],
		["candidate-no-scope", "PREVIEW_SLOT_HISTORY_INVALID", 0],
		["candidate-withdrawn", "", 0],
		["candidate-expired", "", 0],
		["candidate-withdrawal-unknown", "PREVIEW_STATE_UNAVAILABLE", 0],
		[
			"candidate-withdrawal-policy-drift",
			"PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH",
			0,
		],
		["candidate-withdrawal-lost-changing", "", 0],
		["candidate-withdrawal-after-changing", "", 0],
	]) {
		const params = { ...inputs };
		const adoption = mode.startsWith("candidate-");
		const singleAgent = mode === "single-agent-wrong-db";
		const withdrawing = [
			"candidate-withdrawn",
			"candidate-expired",
			"candidate-withdrawal-unknown",
			"candidate-withdrawal-policy-drift",
			"candidate-withdrawal-lost-changing",
			"candidate-withdrawal-after-changing",
		].includes(mode);
		const interruptChanging =
			mode === "candidate-withdrawal-lost-changing"
				? "lost-response"
				: mode === "candidate-withdrawal-after-changing"
					? "after-response"
					: undefined;
		const verified =
			mode === "candidate-verified" || mode === "candidate-open" || withdrawing;
		const scopeTerms = terms;
		const {
			candidateArchive,
			files,
			candidateManifest,
			adoptionPlan,
			roles,
			pods,
			receipt,
		} = active;
		const candidateScope =
			adoption &&
			(!withdrawing || mode === "candidate-expired") &&
			mode !== "candidate-no-scope"
				? {
						...scopeTerms,
						claudePaseo: target,
						...(mode === "candidate-changed-scope"
							? { userIds: ["another-user"] }
							: {}),
					}
				: undefined;
		if (mode === "ordinary" || singleAgent || adoption)
			delete params.recovery_target;
		if (candidateScope)
			params.browser_declaration = JSON.stringify(declaration);
		const singleAgentFiles = singleAgent
			? {
					"values-generic-chart-p2.yaml": {
						configuration: { enabled: true },
						chartSecrets: { enabled: true },
						postgres: {
							enabled: true,
							adminUser: "fixture_admin",
							adminSecret: "db-admin",
						},
						secrets: { database: "db-app" },
					},
					"environments/p2/operator/single-agent-template-release.json": {
						sourceSha: inputs.source_sha,
						binding: {
							schemaVersion: 1,
							revision: "revision-1",
							operatorIds: [namespaceUid],
							target: {
								schemaVersion: 1,
								releaseId: "publication-1",
								agentId: target.agentId,
								templateId: "claude",
								expectedConfigurationRevision: 8,
								expectedImageDigest: "sha256:" + digest("previous-native"),
								targetImageDigest: target.imageDigest,
							},
						},
					},
					"environments/p2/certificate.json": {
						publicOrigin: "https://p2.example.test",
						ingress: {
							enabled: true,
							className: "fixture-nginx",
							host: "p2.example.test",
							tlsSecret: "fixture-tls",
						},
						certificates: [
							{
								name: "fixture-tls",
								secretName: "fixture-tls",
								dnsNames: ["p2.example.test"],
								clusterIssuer: "fixture",
							},
						],
					},
					".secrets/p2/secrets.json": {
						items: {
							"db-app": { keys: { url: "app-url" } },
							"db-admin": { keys: { password: "admin-password" } },
						},
					},
					".secrets/p2/app-url":
						"postgresql://fixture_app:fixture-password@foreign-postgres/fixture_platform",
					".secrets/p2/admin-password": "fixture-admin-password",
					...Object.fromEntries(
						["api", "worker"].flatMap((role) =>
							["configuration.mjs", "oidc.json"].map((name) => [
								".secrets/p2/config/" + role + "/" + name,
								Buffer.from(files[role][name], "base64").toString(),
							]),
						),
					),
				}
			: {};
		const contents = archive(
			adoption
				? {
						".secrets/p2/material/installation.json": {
							...f.material,
							namespaceUid,
						},
						"environments/p2/template-preflight.json":
							candidateArchive.settings,
						".secrets/p2/config/api/configuration.mjs": Buffer.from(
							files.api["configuration.mjs"],
							"base64",
						).toString(),
						".secrets/p2/config/worker/configuration.mjs": Buffer.from(
							files.worker["configuration.mjs"],
							"base64",
						).toString(),
						".secrets/p2/config/api/oidc.json": {
							corporationId: "fixture-corporation",
						},
						".secrets/p2/config/worker/oidc.json": {
							corporationId: "fixture-corporation",
						},

						".secrets/p2/config/worker/session-capacity.json":
							candidateArchive.capacityInput,
						"environments/p2/deploy-materials.json": {
							...f.material,
							slot: "p2",
							namespaceUid,
							version: markerUid,
							files: { "material/relay-key": "text" },
						},
						".secrets/p2/secrets.json": { items: {} },
						...(candidateScope
							? {
									".secrets/p2/config/worker/browser-conformance-candidate.json":
										candidateScope,
								}
							: {}),
					}
				: singleAgentFiles,
		);
		const candidateMarker = verified
			? {
					...marker,
					data: {
						...marker.data,
						state: encode("deployed"),
						revision: encode("3"),
						runId: encode(verifier.runId),
						attempt: encode(verifier.attempt),
						installedRunId: encode(planWriter.runId),
						installedAttempt: encode(planWriter.attempt),
						branch: encode(inputs.branch),
						sourceSha: encode(inputs.source_sha),
						claudePaseoAdoption: enc(receipt),
					},
				}
			: {
					...marker,
					data: {
						...marker.data,
						claudePaseoPlan: enc({
							...adoptionPlan,
							installation: {
								archive: candidateArchive.archive,
								assemblySha256: digest("[]"),
								priorRevision: 2,
								writer: planWriter,
							},
						}),
					},
				};
		writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ inputs: params }));
		const control = "agent-infra-preview-control";
		const input = {
			type: "Opaque",
			metadata: {
				namespace: control,
				name: "p2-deploy-input",
				resourceVersion: "1",
			},
			data: {
				"inputs.gz": contents.toString("base64"),
				"binding.json": enc({
					slot: "p2",
					run: env.GITHUB_RUN_ID,
					attempt: env.GITHUB_RUN_ATTEMPT,
					commit: env.PREVIEW_PRIVATE_SHA,
					sha256: digest(contents),
					recovery: previewRecoveryBinding(params, env.GITHUB_SHA),
				}),
			},
		};
		let privateRepo;
		let privateSha = env.PREVIEW_PRIVATE_SHA;
		if (withdrawing) {
			privateRepo = join(laneRoot, mode + "-private");
			mkdirSync(privateRepo);
			for (const [relative, value] of Object.entries(
				JSON.parse(gunzipSync(contents)),
			)) {
				const file = join(privateRepo, "agent-infra", relative);
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, Buffer.from(value, "base64"), { mode: 0o600 });
			}
			const git = (...args) =>
				execFileSync("git", ["-C", privateRepo, ...args], { encoding: "utf8" });
			git("init", "--quiet", "--initial-branch=main");
			git("add", ".");
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"commit",
				"-qm",
				"protected inputs",
			);
			privateSha = git("rev-parse", "HEAD").trim();
			input.data = {};
		}
		const file = join(laneRoot, mode + ".json");
		writeFileSync(
			file,
			JSON.stringify({
				live: singleAgent
					? {
							metadata: {
								...currentNamespace.metadata,
								labels: {
									...currentNamespace.metadata.labels,
									"agent-infra.agora.io/preview-status": "initializing",
								},
							},
						}
					: currentNamespace,
				marker: adoption ? candidateMarker : marker,
				candidateScope,
				withdrawing,
				privateRepo,
				interruptChanging,
				clock: withdrawing ? afterExpiry : undefined,
				candidateInstallation: adoption
					? {
							...candidateArchive,
							files,
							manifest: candidateManifest,
							roles,
							pods,
							original: planWriter,
						}
					: undefined,
				verificationRun: verified ? verifier : undefined,
				coordinator: verified
					? {
							apiVersion: "v1",
							kind: "ConfigMap",
							metadata: {
								name: previewCandidateAdoptionCoordinator,
								namespace,
								uid: clusterUid,
								resourceVersion: "123",
								ownerReferences: [
									{
										apiVersion: "v1",
										kind: "Namespace",
										name: namespace,
										uid: namespaceUid,
									},
								],
							},
							data: writePreviewCandidateDecisionsV1({
								gate: {
									namespaceUid,
									installationId,
									markerUid,
									markerVersion:
										mode === "candidate-verified" ||
										(withdrawing && mode !== "candidate-withdrawal-unknown")
											? "122"
											: marker.metadata.resourceVersion,
									receiptSha256:
										mode === "candidate-verified" ||
										(withdrawing && mode !== "candidate-withdrawal-unknown")
											? digest("older receipt")
											: previewCandidateReceiptDigest(receipt),
									scopeSha256:
										mode === "candidate-verified" ||
										(withdrawing && mode !== "candidate-withdrawal-unknown")
											? digest("older Scope")
											: receipt.scopeSha256,
								},
								open: mode === "candidate-open",
								retired: mode === "candidate-verified" || withdrawing,
								decisions:
									mode === "candidate-withdrawal-unknown"
										? {
												[namespaceUid]:
													installationId + "." + digest("original owner"),
											}
										: {},
							}),
						}
					: undefined,
				installation: f.replies.get(`/api/v1/namespaces/${namespace}/secrets`)
					.items[1],
				input,
				github,
				mode,
				listKinds,
				clusterUid,
				installationUid: installationId,
				principal,
				branch: inputs.branch,
				candidate: inputs.source_sha,
			}),
		);
		const hook = join(laneRoot, mode + ".mjs");
		writeFileSync(
			hook,
			`import { installPreviewRecoveryFixture } from ${JSON.stringify(support)}; installPreviewRecoveryFixture(${JSON.stringify(file)});`,
		);
		const invokeWriter = (runId = env.GITHUB_RUN_ID) =>
			spawnSync(process.execPath, ["--import", hook, writerPath], {
				encoding: "utf8",
				env: {
					...process.env,
					...env,
					PREVIEW_PRIVATE_SHA: privateSha,
					GITHUB_RUN_ID: runId,
					RUNNER_TEMP: laneRoot,
					KUBERNETES_OIDC_AUDIENCE: "fixture",
					GITHUB_STEP_SUMMARY: file + ".summary",
					PREVIEW_RELEASE: enc({
						source: {
							repository,
							sha: inputs.source_sha,
							branchSha256: f.binding.branchSha256,
							previewSlot: "p2",
						},
						...(singleAgent
							? {
									manifests: candidateReleaseManifests(
										inputs.source_sha,
										candidateArchive.images,
									),
								}
							: {}),
					}),
				},
			});
		let run = invokeWriter();
		if (interruptChanging) {
			assert.equal(run.status, 1, run.stderr);
			assert.match(run.stderr.trim(), /PREVIEW_STATE_UNAVAILABLE$/u);
			const transcript = readFileSync(file + ".trace", "utf8");
			assert.doesNotMatch(
				transcript,
				/helmUpgrade|helm-start|newModelMeasurement/u,
			);
			const state = JSON.parse(readFileSync(file + ".interrupted", "utf8"));
			assert.equal(
				Buffer.from(state.marker.data.state, "base64").toString(),
				"changing",
			);
			assert.ok(state.marker.data.previousClaudePaseoAdoption);
			assert.equal(state.marker.data.claudePaseoWithdrawal, undefined);
			assert.equal(state.coordinator.data.retired, "true");
			const input = JSON.parse(readFileSync(file, "utf8"));
			const nextRun = String(Number(env.GITHUB_RUN_ID) + 1);
			writeFileSync(
				file,
				JSON.stringify({ ...input, ...state, interruptChanging: undefined }),
			);
			writeFileSync(file + ".trace", "");
			run = invokeWriter(nextRun);
		}
		const trace = readFileSync(file + ".trace", "utf8")
			.trim()
			.split("\n")
			.map((row) => JSON.parse(row));
		assert.ifError(run.error);
		assert.equal(
			run.stderr.trim(),
			error,
			mode + " " + JSON.stringify(trace.slice(-7)),
		);
		assert.equal(run.status, error ? 1 : 0, mode);
		assert.equal(
			trace.filter((row) => row.github?.endsWith("/zip")).length,
			reads,
			mode,
		);
		const writes = trace.filter(
			(row) =>
				["apply", "patch"].includes(row.operation) ||
				(row.operation === "create" && row.kind !== "--dry-run=client"),
		);
		if (adoption) {
			assert.equal(
				trace.some((row) => row.adoptionContinuation),
				!error,
				mode,
			);
			assert.equal(
				writes.some(
					(row) =>
						(row.operation === "patch" && row.name !== "p2-deploy-input") ||
						row.operation === "apply",
				),
				false,
				mode,
			);
			const receipt = JSON.parse(run.stdout.trim().split("\n").at(-1));
			assert.equal(receipt.passed, !error, mode);
			if (withdrawing) {
				assert.ok(
					trace.some((row) => row.protectedInputsPublished),
					mode,
				);
				const final = trace.find((row) => row.adoptionContinuation);
				assert.equal(
					trace.some((row) => row.newModelMeasurement),
					false,
					mode,
				);
				if (error) {
					assert.equal(
						trace.some((row) => row.helmUpgrade),
						false,
						mode,
					);
					if (mode === "candidate-withdrawal-policy-drift") {
						assert.deepEqual(
							trace.find((row) => row.roleRejection),
							{
								roleRejection: "worker",
								reason: "WORKER_CONFIGURATION_INVALID",
							},
						);
					} else {
						assert.equal(
							trace.find((row) => row.adoptionFixtureFailure)?.pendingDecisions,
							1,
							mode,
						);
					}
					continue;
				}
				assert.deepEqual(
					trace
						.filter((row) => row.roleAssembly)
						.map((row) => row.roleAssembly),
					["api", "worker"],
					mode,
				);
				assert.ok(
					trace.some((row) => row.renderedWithdrawal),
					mode,
				);
				assert.equal(receipt.revision, 4, mode);
				assert.equal(final.registrationOpen, "false", mode);
				assert.equal(final.retiredScope, adoptionPlan.scopeSha256, mode);
				assert.deepEqual(
					trace.filter((row) => row.slotPhase).map((row) => row.slotPhase),
					[
						"values",
						"changing",
						"helm-start",
						"withdrawal-exit",
						"withdrawal-targets",
						"reconcile",
					],
					mode,
				);
				continue;
			}
			if (!error) {
				assert.equal(receipt.revision, 3, mode);
				assert.equal(
					trace.find((row) => row.adoptionContinuation)?.registrationOpen,
					"true",
					mode,
				);
				assert.equal(
					trace.filter((row) => row.helmUpgrade).length,
					mode === "candidate-before-helm" ? 1 : 0,
					mode,
				);
				assert.equal(
					trace.filter((row) => row.helmSmoke).length,
					verified ? 0 : 1,
					mode,
				);
				assert.deepEqual(
					trace.filter((row) => row.slotPhase).map((row) => row.slotPhase),
					verified
						? ["values", "adoption-open"]
						: ["values", "adoption-resume", "reconcile"],
					mode,
				);
			}
			continue;
		}

		if (singleAgent) {
			assert.deepEqual(writes, []);
			assert.ok(trace.some((row) => row.singleAgentChart === "template"));
			assert.equal(JSON.parse(run.stdout).passed, false);
			continue;
		}
		const hold = trace.findIndex((row) => row.fence === "hold");
		const receipts = run.stdout
			.trim()
			.split("\n")
			.map((row) => JSON.parse(row));
		assert(
			!run.stdout.includes("fixture-pull-credential") &&
				!run.stdout.includes(encode("fixture-pull-credential")),
			mode,
		);
		assert.equal(receipts.at(-1).passed, !error, mode);
		// #5506: once the App source is selected, a result names it and lists only the modules loaded so far.
		const loaded = {
			"pull-failed": 1,
			"dependency-failed": 1,
			"app-scripts-unsupported": 2,
			normal: 3,
			"lost-committed": 3,
		}[mode];
		if (loaded) {
			assert.equal(receipts.at(-1).sourceSha, inputs.source_sha, mode);
			assert.deepEqual(
				receipts.at(-1).appModules,
				appSourceModules.slice(0, loaded),
				mode,
			);
		}
		if (mode === "dependency-failed") {
			assert.deepEqual(
				receipts.at(-1).errorCodes,
				["PREVIEW_FIXTURE_BUILD_FAILED"],
				mode,
			);
			for (const text of [run.stdout, run.stderr])
				assert(
					!text.includes("preview.internal") && !text.includes("SECRET_X"),
					mode,
				);
		} else assert.equal(receipts.at(-1).errorCodes, undefined, mode);
		assert.deepEqual(
			readFileSync(file + ".summary", "utf8")
				.trim()
				.split("\n")
				.map((row) => JSON.parse(row)),
			receipts,
		);
		if (error && error !== "PREVIEW_RECOVERY_FIRST_WRITE_UNKNOWN") {
			assert.deepEqual(
				writes,
				mode === "ordinary"
					? [{ operation: "create", kind: "-n", name: namespace + "-logs" }]
					: [],
				mode,
			);
			assert.equal(hold, -1, mode);
			if (mode !== "ordinary")
				assert.equal(receipts[0].outcome, "not-admitted", mode);
			continue;
		}
		assert.equal(receipts[0].kind, "preview-recovery-admission", mode);
		assert.equal(receipts[0].outcome, "admitted", mode);
		assert.equal(receipts[0].sourceSha, inputs.source_sha, mode);
		assert.deepEqual(
			receipts[0].retainedObjects.pullSecret,
			{
				name: "harbor-pull",
				uid: "2529fa67-d25d-46dd-ad90-15ebbc0041ee",
				resourceVersion: "10",
			},
			mode,
		);
		assert.deepEqual(
			receipts[0].failedWriter,
			{
				runId: "981",
				attempt: "3",
				sourceSha: historicSource,
				mainSha: historicMain,
				sourceArtifactAttempt: "3",
			},
			mode,
		);
		assert.deepEqual(
			trace[hold],
			{ fence: "hold", uid: namespaceUid, version: "999" },
			mode,
		);
		assert.equal(trace.filter((row) => row.fence === "hold").length, 1, mode);
		if (mode.startsWith("lost-")) {
			assert.deepEqual(
				trace[hold + 1],
				{ operation: "get", kind: "namespace", name: namespace },
				mode,
			);
		}
		if (error) {
			assert.deepEqual(
				writes,
				[{ operation: "patch", kind: "namespace", name: namespace }],
				mode,
			);
			assert.equal(trace.length, hold + 2, mode);
		} else {
			assert.deepEqual(
				writes.map((row) => row.operation),
				["patch", "apply", "apply", "patch", "create"],
				mode,
			);
			const helm = trace.find((row) => row.helm);
			assert.deepEqual(
				helm.helm,
				{ namespaceUid, markerUid, resourceVersion: "123" },
				mode,
			);
			assert.deepEqual(helm.marker, marker.data, mode);
			assert.equal(receipts.at(-1).sourceSha, inputs.source_sha, mode);
			assert.equal(receipts.at(-1).revision, 1, mode);
		}
	}
});

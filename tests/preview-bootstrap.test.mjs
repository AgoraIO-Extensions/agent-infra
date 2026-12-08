import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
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
import { parseDocument } from "yaml";
import {
	bootstrapPreviewInstallation,
	prepareReplacementNamespace,
} from "../deploy/ack/preview-bootstrap.ts";
import { previewCommand } from "../deploy/ack/preview-deploy.ts";
import {
	preparePreviewDeployment,
	restorePreviewMaterial,
} from "../deploy/ack/preview-installation.ts";
import { admitPreviewRecovery } from "../deploy/ack/preview-recovery.ts";
import { previewReplacementRecord } from "../deploy/ack/preview-replacement.ts";

test("the protected preview CLI reaches its command guard from a cold source archive", (t) => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const work = mkdtempSync(join(tmpdir(), "preview-writer-cold-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const archive = join(work, "source.tar");
	execFileSync(
		"git",
		[
			"archive",
			"--output",
			archive,
			"HEAD",
			"deploy",
			"packages",
			"package.json",
		],
		{ cwd: root },
	);
	execFileSync("tar", ["-xf", archive, "-C", work]);
	for (const args of [[], ["plan-destroy"]]) {
		const result = spawnSync(
			process.execPath,
			["deploy/ack/preview-deploy.ts", ...args],
			{
				cwd: work,
				env: {},
				encoding: "utf8",
				timeout: 30_000,
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, 1, result.stderr);
		assert.equal(result.stderr, "PREVIEW_EXECUTOR_UNTRUSTED\n");
	}
});

function fixture(t, id, { agentAdmission = false } = {}) {
	const work = mkdtempSync(join(tmpdir(), "preview-bootstrap-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-" + id;
	const control = "agent-infra-preview-control";
	const uid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const installationId = "11111111-2222-3333-4444-555555555555";
	const kubecfg = join(work, "kubeconfig");
	const config = (path, data) => {
		const full = join(work, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(
			full,
			typeof data === "string" ? data : JSON.stringify(data),
			{ mode: 0o600 },
		);
		return full;
	};
	const roleVersion = "rbac.authorization.k8s.io/v1";
	const role = {
		apiVersion: roleVersion,
		kind: "Role",
		metadata: { namespace, name: "preview-slot-status" },
	};
	const roleBinding = (kind, name) => ({
		apiVersion: roleVersion,
		kind: "RoleBinding",
		metadata: { namespace, name: kind === "ClusterRole" ? name : "access" },
		roleRef: { apiGroup: "rbac.authorization.k8s.io", kind, name },
		...(kind === "ClusterRole"
			? {
					subjects: [
						{
							apiGroup: "rbac.authorization.k8s.io",
							kind: "User",
							name: "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
						},
					],
				}
			: {}),
	});
	config(`environments/${id}/lane.json`, {
		environment: id,
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-uid" },
		productionHosts: ["production.example.test"],
		images: { pullSecret: id + "-pull" },
	});
	const accessFile = config(
		`environments/${id}/deploy-access.yaml`,
		roleBinding("ClusterRole", namespace + "-deployer"),
	);
	config(
		`environments/${id}/status-access.yaml`,
		[role, roleBinding("Role", role.metadata.name)]
			.map((object) => JSON.stringify(object))
			.join("\n---\n"),
	);
	config(`environments/${id}/certificate.json`, {
		publicOrigin: "https://preview.example.test",
		ingress: { host: "preview.example.test", tlsSecret: id + "-tls" },
		certificates: [
			{
				name: id + "-tls",
				secretName: id + "-tls",
				dnsNames: ["preview.example.test"],
				clusterIssuer: "test-issuer",
			},
		],
		previewCertificateBackup: {
			namespace: control,
			name: id + "-certificate-backup",
		},
	});
	const installFile = config(`.secrets/${id}/material/installation.json`, {
		schemaVersion: 1,
		namespace,
		environment: id,
		installationId,
	});
	const sourceSha = "a".repeat(40);
	const event = config("event.json", {
		inputs: {
			slot: id,
			command: "deploy",
			branch: "main",
			source_sha: sourceSha,
		},
	});
	const repository = "AgoraIO-Extensions/agent-infra";
	const release = config("release.json", {
		source: {
			repository,
			sha: sourceSha,
			branch: "main",
			previewSlot: id,
			branchSha256: createHash("sha256").update("main").digest("hex"),
		},
	});
	const keys = [
		["MutatingAdmissionPolicy", namespace + "-session-eci"],
		["MutatingAdmissionPolicyBinding", namespace + "-session-eci"],
	];
	const objectKey = (name, kind) => `${name}/${kind.toLowerCase()}`;
	const ownedByPlatform = (object) => ({
		...object,
		metadata: {
			...object.metadata,
			annotations: { [`agent-infra.agora.io/${id}-platform`]: id },
			labels: {
				"app.kubernetes.io/managed-by": "agent-infra-preview-installer",
			},
		},
	});
	const clusterObjects = new Map(
		keys.map(([kind, name]) => [
			objectKey(name, kind),
			ownedByPlatform({
				apiVersion: "admissionregistration.k8s.io/v1",
				kind,
				metadata: { name },
				spec: { matchConstraints: {} },
			}),
		]),
	);
	const rendered = config(
		"expected-manifest",
		[...clusterObjects.values()]
			.map((object) => JSON.stringify(object))
			.join("\n---\n"),
	);
	const namespaceSnapshot = join(work, "namespace-snapshot.json");
	const markerSnapshot = join(work, "marker-snapshot.json");
	const materialSnapshot = join(work, "material-snapshot.json");

	const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
	const agentValues = config(`values-${id}.yaml`, {
		agentWorkloadScheduling: { enabled: true },
	});
	const genericValues = config(`values-generic-chart-${id}.yaml`, {
		agentWorkloadScheduling: { manageAdmissionPolicy: false },
	});
	if (agentAdmission) {
		clusterObjects.clear();
		const installed = execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				chart,
				"-n",
				namespace,
				"--kube-version",
				"1.36.0",
				"-f",
				agentValues,
				"-f",
				genericValues,
				"--show-only",
				"templates/agent-workload-eci.yaml",
				"--set",
				"agentWorkloadScheduling.manageAdmissionPolicy=true",
			],
			{ encoding: "utf8" },
		);
		for (const manifest of installed
			.split(/^---[ \t]*$/mu)
			.filter((part) => part.trim())) {
			const object = parseDocument(manifest).toJSON();
			const match = object.spec.matchConstraints ?? object.spec.matchResources;
			match.matchPolicy = "Equivalent";
			for (const rule of match.resourceRules ?? []) rule.scope = "*";
			clusterObjects.set(
				objectKey(object.metadata.name, object.kind),
				ownedByPlatform(object),
			);
		}
	}
	const kubectl = config(
		"kubectl",
		`#!/bin/sh
case "$*" in
  *"get namespace kube-system "*) printf '%s' '{"metadata":{"uid":"cluster-uid"}}' ;;
  *"get namespace ${namespace} "*) cat '${namespaceSnapshot}' ;;
  *"get secret preview-slot-status "*) cat '${markerSnapshot}' ;;
  *"get secret preview-installation-material "*) cat '${materialSnapshot}' ;;
  *"get secrets "*) exit 0 ;;
  *"get secret ${id}-certificate-backup "*) printf '%s' '${JSON.stringify({
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace: control,
			name: id + "-certificate-backup",
			uid: "backup",
			resourceVersion: "1",
			annotations: { "agent-infra.agora.io/certificate-backup": id },
		},
	})}' ;;
  *"get secret ${id}-tls "*) exit 0 ;;
  *) exit 21 ;;
esac
`,
	);
	chmodSync(kubectl, 0o700);
	if (!agentAdmission)
		chmodSync(
			config(
				"helm",
				'#!/bin/sh\ncase "$*" in *" list "*) echo "[]";; *) cat "$PREVIEW_TEST_RENDERED";; esac\n',
			),
			0o700,
		);
	const calls = [];
	let live;
	let status;
	function kube(args, input) {
		if (args[0] === "create" && args.includes("--dry-run=client"))
			return agentAdmission
				? JSON.stringify(parseDocument(input).toJSON())
				: input;
		if (args[0] === "get") {
			if (args[2] === "kube-system") return "cluster-uid";
			if (args[1] === "namespace" && args[2] === namespace)
				return live ? JSON.stringify(live) : "";
			if (args[1] === "secret" && args[2] === "preview-slot-status")
				return status ? JSON.stringify(status) : "";
			const kind = args[1].split(".")[0];
			if (agentAdmission && args[2] === `${namespace}-agent-workload-eci`)
				calls.push(`get ${kind}`);
			const object = clusterObjects.get(objectKey(args[2], kind));
			return object ? JSON.stringify(object) : "";
		}
		if (args[0] === "create") {
			const object = JSON.parse(input);
			if (object.kind === "Namespace") {
				assert.equal(object.metadata.name, namespace);
				calls.push("create namespace");
				live = { metadata: { ...object.metadata, uid, resourceVersion: "1" } };
				return JSON.stringify(live);
			}
			assert.equal(object.metadata.namespace, namespace);
			assert.equal(object.metadata.ownerReferences[0].uid, uid);
			calls.push("create status");
			status = {
				...object,
				metadata: {
					...object.metadata,
					uid: "secret-uid",
					resourceVersion: "1",
				},
				data: Object.fromEntries(
					Object.entries(object.stringData).map(([key, value]) => [
						key,
						Buffer.from(value).toString("base64"),
					]),
				),
			};
			return JSON.stringify(status);
		}
		if (args[0] === "apply") {
			calls.push(
				args
					.find((arg) => arg.startsWith("--field-manager="))
					.split("-")
					.at(-1) + " access",
			);
			return "";
		}
		assert.equal(args[0], "patch");
		const patch = JSON.parse(args[args.indexOf("-p") + 1]);
		assert.equal(args[2], namespace);
		assert.equal(patch[0].value, uid);
		for (const change of patch.slice(2)) {
			const part = change.path.slice("/metadata/".length);
			if (part.includes("/"))
				live.metadata.labels["agent-infra.agora.io/preview-status"] =
					change.value;
			else live.metadata[part] = change.value;
		}
		calls.push(
			patch.some((operation) => operation.path.startsWith("/metadata/labels/"))
				? "ready namespace"
				: "hold namespace",
		);
		return "";
	}
	const env = {
		...process.env,
		PATH: work + ":" + process.env.PATH,
		AGENT_INFRA_KUBECONFIG: kubecfg,
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_RELEASE_FILE: release,
		PREVIEW_TEST_RENDERED: rendered,
		GITHUB_EVENT_PATH: event,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "19",
		GITHUB_RUN_ATTEMPT: "1",
	};
	return {
		accessFile,
		genericValues,
		clusterObjects,
		objectKey,
		namespace,
		installFile,
		calls,
		uid,
		env,
		kube,
		setRecoveryState(namespace, marker, material) {
			live = namespace;
			status = marker;
			writeFileSync(namespaceSnapshot, JSON.stringify(namespace));
			writeFileSync(markerSnapshot, JSON.stringify(marker));
			writeFileSync(materialSnapshot, JSON.stringify(material));
		},
		slot: { laneRoot: work, kubeconfig: kubecfg, id },
		main: () =>
			bootstrapPreviewInstallation(
				{ laneRoot: work, kubeconfig: kubecfg, id },
				work,
				env,
				kube,
			),
	};
}

for (const slot of ["p2", "p5"]) {
	test(`${slot} bootstrap creates, binds, and marks ready only the selected installation`, async (t) => {
		const f = fixture(t, slot);
		assert.equal(await f.main(), f.uid);
		assert.deepEqual(f.calls, [
			"create namespace",
			"deploy access",
			"status access",
			"create status",
			"ready namespace",
		]);
		assert.equal(JSON.parse(readFileSync(f.installFile)).namespaceUid, f.uid);
	});
}

test("a protected recovery dispatch passes the real installation selection and reaches the original bootstrap fence", async (t) => {
	const f = fixture(t, "p2");
	const app = "agent-infra.agora.io/";
	const markerUid = "b7afeada-cdc9-4dc1-b0d3-f00455e10dd8";
	const install = JSON.parse(readFileSync(f.installFile, "utf8"));
	const { inputs } = JSON.parse(readFileSync(f.env.GITHUB_EVENT_PATH, "utf8"));
	inputs.recovery_target = `${f.uid}/${markerUid}/31`;
	writeFileSync(f.env.GITHUB_EVENT_PATH, JSON.stringify({ inputs }));
	Object.assign(f.env, {
		GITHUB_SHA: "b".repeat(40),
		PREVIEW_PRIVATE_SHA: "c".repeat(40),
		RUNNER_TEMP: f.slot.laneRoot,
	});
	const previousPath = process.env.PATH;
	process.env.PATH = f.env.PATH;
	t.after(() => {
		process.env.PATH = previousPath;
	});
	const branchHash = createHash("sha256").update("main").digest("hex");
	const namespace = {
		kind: "Namespace",
		metadata: {
			name: f.namespace,
			uid: f.uid,
			resourceVersion: "35",
			creationTimestamp: "2026-01-01T00:00:00Z",
			labels: {
				[app + "environment"]: "p2",
				[app + "bootstrap-id"]: install.installationId,
				[app + "preview-status"]: "ready",
			},
			annotations: {
				[app + "p2-created-attempt"]: "10/1",
				[app + "p2-created-branch-sha256"]: branchHash,
			},
		},
	};
	const owners = [
		{ apiVersion: "v1", kind: "Namespace", name: f.namespace, uid: f.uid },
	];
	const marker = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "preview-slot-status",
			namespace: f.namespace,
			uid: markerUid,
			resourceVersion: "31",
			ownerReferences: owners,
		},
		data: Object.fromEntries(
			Object.entries({
				state: "changing",
				freshDestroy: "false",
				inventoryComplete: "true",
				plannedObjects: "",
				runId: "18",
				attempt: "3",
				slot: "p2",
				namespaceUid: f.uid,
			}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
		),
	};
	const materials = {
		kind: "Secret",
		type: "Opaque",
		immutable: true,
		metadata: {
			name: "preview-installation-material",
			namespace: f.namespace,
			uid: "retained-material",
			resourceVersion: "30",
			ownerReferences: owners,
			annotations: {
				[app + "namespace-uid"]: f.uid,
				[app + "bootstrap-id"]: install.installationId,
			},
		},
		data: {},
	};
	f.setRecoveryState(namespace, marker, materials);
	const originalMarker = structuredClone(marker);
	const names = {
		pods: "Pod",
		services: "Service",
		persistentvolumeclaims: "PersistentVolumeClaim",
		resourcequotas: "ResourceQuota",
		deployments: "Deployment",
		statefulsets: "StatefulSet",
		replicasets: "ReplicaSet",
		jobs: "Job",
		ingresses: "Ingress",
		networkpolicies: "NetworkPolicy",
		certificates: "Certificate",
		configmaps: "ConfigMap",
		serviceaccounts: "ServiceAccount",
		secrets: "Secret",
	};
	const read = (args) => {
		if (args[0] === "auth")
			return JSON.stringify({
				status: {
					userInfo: {
						username:
							"github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
					},
				},
			});
		assert.deepEqual(args.slice(0, 2), ["get", "--raw"]);
		const path = args[2];
		if (path.endsWith("/kube-system"))
			return JSON.stringify({
				kind: "Namespace",
				metadata: { name: "kube-system", uid: "cluster-uid" },
			});
		if (path.endsWith(`/${f.namespace}`)) return JSON.stringify(namespace);
		if (path.endsWith("/preview-slot-status")) return JSON.stringify(marker);
		assert(path.includes(`/namespaces/${f.namespace}/`));
		const kind = names[path.split("/").at(-1)];
		assert(kind);
		return JSON.stringify({
			kind: kind + "List",
			metadata: { resourceVersion: "36" },
			items: kind === "Secret" ? [marker, materials] : [],
		});
	};
	const dispatch = previewCommand(f.env);
	assert(dispatch.recovery);
	const verify = () =>
		admitPreviewRecovery(f.slot, f.env, read, (prior, slot, source) => {
			assert.deepEqual(prior, { runId: "18", attempt: "3" });
			assert.equal(slot, dispatch.slot);
			assert.equal(source.sourceSha, dispatch.sourceSha);
		});
	const localWriter = {
		runId: f.env.GITHUB_RUN_ID,
		attempt: f.env.GITHUB_RUN_ATTEMPT,
	};
	const select = (admission) =>
		preparePreviewDeployment(
			f.slot,
			dispatch.branch,
			{ state: "incomplete" },
			false,
			localWriter,
			() => assert.fail("replace"),
			() => assert.fail("owner lookup"),
			undefined,
			admission,
		);
	assert.throws(() => select(), /PREVIEW_SLOT_HISTORY_INVALID/u);
	const admission = verify();
	assert.deepEqual(f.calls, []);
	const uid = select(admission);
	assert.equal(uid, f.uid);
	restorePreviewMaterial(f.slot, uid);
	const recheck = () => {
		assert.deepEqual(f.calls, []);
		assert.deepEqual(verify(), admission);
		return admission;
	};
	assert.equal(
		await bootstrapPreviewInstallation(
			f.slot,
			f.slot.laneRoot,
			f.env,
			f.kube,
			recheck,
		),
		uid,
	);
	assert.deepEqual(f.calls, [
		"hold namespace",
		"deploy access",
		"status access",
		"ready namespace",
	]);
	assert.deepEqual(marker, originalMarker);
});

test("p1 Bootstrap accepts the platform Agent ECI pair before any writes", async (t) => {
	const f = fixture(t, "p1", { agentAdmission: true });
	assert.equal(await f.main(), f.uid);
	assert.deepEqual(f.calls, [
		"get ValidatingAdmissionPolicy",
		"get ValidatingAdmissionPolicyBinding",
		"create namespace",
		"deploy access",
		"status access",
		"create status",
		"ready namespace",
	]);
});

test("p1 Bootstrap rejects missing or drifted platform Agent ECI objects before writes", async (t) => {
	const f = fixture(t, "p1", { agentAdmission: true });
	const name = `${f.namespace}-agent-workload-eci`;
	const keys = [
		"ValidatingAdmissionPolicy",
		"ValidatingAdmissionPolicyBinding",
	].map((kind) => f.objectKey(name, kind));
	const cases = [
		["missing Policy", 0],
		["missing Binding", 1],
		[
			"wrong kind",
			0,
			(o) => Object.assign(o, { kind: "MutatingAdmissionPolicy" }),
		],
		["wrong name", 1, (o) => Object.assign(o.metadata, { name: "foreign" })],
		[
			"wrong API version",
			0,
			(o) =>
				Object.assign(o, {
					apiVersion: "admissionregistration.k8s.io/v1beta1",
				}),
		],
		[
			"namespace-scoped object",
			1,
			(o) => Object.assign(o.metadata, { namespace: f.namespace }),
		],
		[
			"wrong slot selector",
			0,
			(o) =>
				Object.assign(o.spec.matchConstraints.namespaceSelector.matchLabels, {
					"kubernetes.io/metadata.name": "agent-infra-preview-p2",
				}),
		],
		[
			"empty Binding namespace scope",
			1,
			(o) => delete o.spec.matchResources.namespaceSelector,
		],
		["missing installer marker", 1, (o) => delete o.metadata.annotations],
		[
			"wrong installer marker",
			0,
			(o) =>
				Object.assign(o.metadata.annotations, {
					"agent-infra.agora.io/p1-platform": "p2",
				}),
		],
		[
			"p1 marker without installer ownership",
			1,
			(o) =>
				Object.assign(o.metadata.labels, {
					"app.kubernetes.io/managed-by": "untrusted",
				}),
		],
		[
			"Helm release name present",
			0,
			(o) =>
				Object.assign(o.metadata.annotations, {
					"meta.helm.sh/release-name": "agent-infra",
				}),
		],
		[
			"Helm release namespace present",
			1,
			(o) =>
				Object.assign(o.metadata.annotations, {
					"meta.helm.sh/release-namespace": "",
				}),
		],
		[
			"deletion pending",
			1,
			(o) =>
				Object.assign(o.metadata, {
					deletionTimestamp: "2026-01-01T00:00:00Z",
				}),
		],
		[
			"wrong policy reference",
			1,
			(o) => Object.assign(o.spec, { policyName: "foreign" }),
		],
		[
			"relaxed enforcement",
			1,
			(o) => Object.assign(o.spec, { validationActions: ["Warn"] }),
		],
		["policy expression drift", 0, (o) => o.spec.validations.pop()],
	];
	for (const [scenario, index, change] of cases) {
		await t.test(scenario, async () => {
			const key = keys[index];
			const original = f.clusterObjects.get(key);
			if (change) {
				const modified = structuredClone(original);
				change(modified);
				f.clusterObjects.set(key, modified);
			} else {
				f.clusterObjects.delete(key);
			}
			try {
				await assert.rejects(f.main, /PREVIEW_PLATFORM_ACCESS_INVALID/);
				assert(f.calls.length > 0);
				assert(f.calls.every((call) => call.startsWith("get ")));
			} finally {
				f.clusterObjects.set(key, original);
				f.calls.length = 0;
			}
		});
	}
	writeFileSync(
		f.genericValues,
		JSON.stringify({
			workloadNamespace: "agent-infra-preview-p2",
			agentWorkloadScheduling: { manageAdmissionPolicy: false },
		}),
	);
	await assert.rejects(f.main, /PREVIEW_PLATFORM_TEMPLATE_INVALID/);
	assert.deepEqual(f.calls, []);
});

test("Bootstrap retains Helm ownership checks outside the verified p1 Agent ECI pair", async (t) => {
	const f = fixture(t, "p1", { agentAdmission: true });
	const foreign = f.objectKey(
		`${f.namespace}-session-image-cache`,
		"ValidatingAdmissionPolicy",
	);
	f.clusterObjects.set(foreign, {
		metadata: { name: `${f.namespace}-session-image-cache` },
	});
	for (const values of [
		{ agentWorkloadScheduling: { manageAdmissionPolicy: false } },
		{},
		{ agentWorkloadScheduling: { manageAdmissionPolicy: "false" } },
		{ agentWorkloadScheduling: { manageAdmissionPolicy: true } },
	]) {
		writeFileSync(f.genericValues, JSON.stringify(values));
		await assert.rejects(f.main, /PREVIEW_BOOTSTRAP_FOREIGN_OBJECT/);
		assert(f.calls.every((call) => call.startsWith("get ")));
		f.calls.length = 0;
		f.clusterObjects.delete(foreign);
	}
	const otherSlot = fixture(t, "p2", { agentAdmission: true });
	await assert.rejects(otherSlot.main, /PREVIEW_BOOTSTRAP_FOREIGN_OBJECT/);
	assert.deepEqual(otherSlot.calls, ["get validatingadmissionpolicy"]);
	for (const object of f.clusterObjects.values()) {
		object.metadata.annotations = {
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": f.namespace,
		};
		object.metadata.labels["app.kubernetes.io/managed-by"] = "Helm";
	}
	assert.equal(await f.main(), f.uid);
	assert.deepEqual(f.calls.slice(0, 3), [
		"get validatingadmissionpolicy",
		"get validatingadmissionpolicybinding",
		"create namespace",
	]);
});

test("a production RoleBinding cannot be applied by a prepared p2 bootstrap", async (t) => {
	const f = fixture(t, "p2");
	const access = JSON.parse(readFileSync(f.accessFile));
	access.metadata.namespace = "agent-infra";
	writeFileSync(f.accessFile, JSON.stringify(access));
	await assert.rejects(f.main, /PREVIEW_BOOTSTRAP_ACCESS_INVALID/);
	assert.deepEqual(f.calls, []);
});

test("a completed replacement creates only its new empty namespace and recovers an acknowledged or lost create", (t) => {
	const f = fixture(t, "p2");
	const oldUid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
	const replacement = {
		slot: "p2",
		namespace: "agent-infra-preview-p2",
		oldUid,
		installationId: JSON.parse(readFileSync(f.installFile)).installationId,
		branchSha256: createHash("sha256").update("main").digest("hex"),
		sourceSha: "a".repeat(40),
		runId: "19",
		attempt: "1",
	};
	const mark = "agent-infra.agora.io/";
	const data = {};
	const backup = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p2-certificate-backup",
			namespace: "agent-infra-preview-control",
			uid: oldUid,
			resourceVersion: "5",
			annotations: {
				[mark + "certificate-backup"]: "p2",
				[mark + "p2-destroy-uid"]: oldUid,
				[mark + "p2-destroy-certificate"]: "never-issued",
				[mark + "p2-destroy-certificate-sha256"]: createHash("sha256")
					.update("")
					.digest("hex"),
			},
		},
		data,
	};
	const backupPath = join(f.slot.laneRoot, "replacement-backup.json");
	writeFileSync(backupPath, JSON.stringify(backup));
	const kubectl = join(f.slot.laneRoot, "kubectl");
	writeFileSync(
		kubectl,
		`#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);if(!a.includes('p2-certificate-backup')||!a.includes('get'))process.exit(1);process.stdout.write(fs.readFileSync(${JSON.stringify(backupPath)}));\n`,
		{ mode: 0o700 },
	);
	const path = process.env.PATH;
	process.env.PATH = f.env.PATH;
	t.after(() => {
		process.env.PATH = path;
	});
	const reserve = previewReplacementRecord("p2", (args, input) => {
		if (args[0] === "get") {
			assert(args.includes("p2-certificate-backup"));
			assert(args.includes("agent-infra-preview-control"));
			if (args.at(-1) === "json") return JSON.stringify(backup);
			return [
				"Secret",
				"Opaque",
				oldUid,
				backup.metadata.resourceVersion,
				"",
				"p2",
				backup.metadata.annotations[mark + "p2-replacement"] ?? "",
			].join("|");
		}
		assert.deepEqual(args, ["replace", "-f", "-", "-o", "name"]);
		const next = JSON.parse(input);
		const annotation = next.metadata.annotations[mark + "p2-replacement"];
		delete next.metadata.annotations[mark + "p2-replacement"];
		const expected = structuredClone(backup);
		delete expected.metadata.annotations[mark + "p2-replacement"];
		assert.deepEqual(next, expected);
		backup.metadata.annotations[mark + "p2-replacement"] = annotation;
		backup.metadata.resourceVersion = String(
			Number(backup.metadata.resourceVersion) + 1,
		);
		writeFileSync(backupPath, JSON.stringify(backup));
		return "secret/p2-certificate-backup";
	});
	assert.deepEqual(reserve.reserve(replacement), replacement);
	assert.deepEqual(
		reserve.reserve({ ...replacement, attempt: "2" }),
		replacement,
	);
	assert.throws(
		() => reserve.reserve({ ...replacement, sourceSha: "c".repeat(40) }),
		/PREVIEW_REPLACE_TARGET_CHANGED/,
	);
	assert.deepEqual(JSON.parse(readFileSync(backupPath)).data, data);
	const create = (env = f.env) =>
		prepareReplacementNamespace(f.slot, env, f.kube, replacement, "main");
	assert.throws(
		() =>
			prepareReplacementNamespace(f.slot, f.env, f.kube, replacement, "other"),
		/PREVIEW_REPLACE_TARGET_CHANGED/,
	);
	assert.deepEqual(f.calls, []);
	const result = create();
	assert.deepEqual(result, {
		slot: "p2",
		state: "replacement-prepared",
		namespace: replacement.namespace,
		namespaceUid: f.uid,
		sourceSha: replacement.sourceSha,
	});
	reserve.bindSuccessor(replacement, result.namespaceUid);
	const bound = { ...replacement, newUid: f.uid };
	assert.deepEqual(reserve.read(), bound);
	assert.throws(
		() => reserve.bindSuccessor(bound, "cccccccc-cccc-cccc-cccc-cccccccccccc"),
		/PREVIEW_REPLACE_TARGET_CHANGED/,
	);
	assert.deepEqual(create({ ...f.env, GITHUB_RUN_ATTEMPT: "2" }), result);
	assert.throws(
		() => create({ ...f.env, GITHUB_RUN_ID: "20" }),
		/PREVIEW_BOOTSTRAP_PREDECESSOR_UNVERIFIED/,
	);
	assert.deepEqual(f.calls, ["create namespace"]);
	assert.equal(JSON.parse(readFileSync(f.installFile)).namespaceUid, undefined);
});

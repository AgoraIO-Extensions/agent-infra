import assert from "node:assert/strict";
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
import { bootstrapPreviewInstallation } from "../deploy/ack/preview-bootstrap.ts";

function fixture(t, id) {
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
		metadata: { namespace, name: "access" },
		roleRef: { apiGroup: "rbac.authorization.k8s.io", kind, name },
	});
	config(`environments/${id}/lane.json`, {
		environment: id,
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-uid" },
		productionHosts: ["production.example.test"],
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
		["ClusterRole", namespace + "-operations"],
		["ClusterRoleBinding", namespace + "-operations"],
	];
	const clusterRoles = new Map(
		keys.map(([kind, name]) => [
			name + kind,
			{
				apiVersion: kind.startsWith("Cluster")
					? "rbac.authorization.k8s.io/v1"
					: "admissionregistration.k8s.io/v1",
				kind,
				metadata: { name },
				spec: { matchConstraints: {} },
			},
		]),
	);
	const rendered = config(
		"expected-manifest",
		[...clusterRoles.values()]
			.map((object) => JSON.stringify(object))
			.join("\n---\n"),
	);
	const helm = config("helm", '#!/bin/sh\ncat "$PREVIEW_TEST_RENDERED"\n');
	const kubectl = config(
		"kubectl",
		`#!/bin/sh
case "$*" in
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
	for (const file of [helm, kubectl]) chmodSync(file, 0o700);
	const calls = [];
	let live;
	let status;
	function kube(args, input) {
		if (args[0] === "create" && args.includes("--dry-run=client")) return input;
		if (args[0] === "get") {
			if (args[2] === "kube-system") return "cluster-uid";
			if (args[1] === "namespace" && args[2] === namespace)
				return live ? JSON.stringify(live) : "";
			if (args[1] === "secret" && args[2] === "preview-slot-status")
				return status ? JSON.stringify(status) : "";
			const kind = args[1].split(".")[0];
			const expected = clusterRoles.get(args[2] + kind);
			if (!expected) return "";
			return JSON.stringify({
				...expected,
				metadata: {
					...expected.metadata,
					annotations: { [`agent-infra.agora.io/${id}-platform`]: id },
					labels: {
						"app.kubernetes.io/managed-by": "agent-infra-preview-installer",
					},
				},
			});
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
		calls.push("ready namespace");
		return "";
	}
	const env = {
		...process.env,
		PATH: work + ":" + process.env.PATH,
		AGENT_INFRA_KUBECONFIG: kubecfg,
		AGENT_INFRA_CHART_DIR: fileURLToPath(
			new URL("../deploy/ack/chart", import.meta.url),
		),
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
		installFile,
		calls,
		uid,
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
	test(`${slot} bootstrap creates, binds, and marks ready only the selected installation`, (t) => {
		const f = fixture(t, slot);
		assert.equal(f.main(), f.uid);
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

test("a production RoleBinding cannot be applied by a prepared p2 bootstrap", (t) => {
	const f = fixture(t, "p2");
	const access = JSON.parse(readFileSync(f.accessFile));
	access.metadata.namespace = "agent-infra";
	writeFileSync(f.accessFile, JSON.stringify(access));
	assert.throws(f.main, /PREVIEW_BOOTSTRAP_ACCESS_INVALID/);
	assert.deepEqual(f.calls, []);
});

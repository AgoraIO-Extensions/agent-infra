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
import {
	bootstrapPreviewInstallation,
	prepareReplacementNamespace,
} from "../deploy/ack/preview-bootstrap.ts";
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
		env,
		kube,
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

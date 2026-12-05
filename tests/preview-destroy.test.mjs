import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { previewClusterInventory } from "../deploy/ack/preview-cluster-objects.ts";
import { destroyPreviewInstallation } from "../deploy/ack/preview-destroy.ts";

test("p5 destroy requires its exact confirmation, material UID and cluster identity before querying Helm", (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-destroy-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const namespace = "agent-infra-preview-p5";
	const slot = {
		id: "p5",
		laneRoot: work,
		kubeconfig: join(work, "kubeconfig"),
	};
	const put = (path, data) => {
		const file = join(work, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
	};
	put("environments/p5/lane.json", {
		namespace,
		environment: "p5",
		release: "agent-infra",
		cluster: { kubeSystemUid: "expected-cluster" },
	});
	const installation = (namespaceUid) =>
		put(".secrets/p5/material/installation.json", {
			namespace,
			environment: "p5",
			namespaceUid,
			installationId: "installation",
		});
	const uid = "uid";
	installation(uid);
	const write = () => assert.fail("did not expect an external call");
	assert.throws(
		() =>
			destroyPreviewInstallation(
				slot,
				uid,
				work,
				{ CONFIRM_DESTROY: "agent-infra-preview-p4/" + uid },
				write,
			),
		/PREVIEW_DESTROY_CONFIRMATION_REQUIRED/,
	);
	installation("stale-uid");
	const env = { CONFIRM_DESTROY: namespace + "/" + uid };
	assert.throws(
		() => destroyPreviewInstallation(slot, uid, work, env, write),
		/PREVIEW_DESTROY_TARGET_CHANGED/,
	);
	installation(uid);
	const calls = [];
	assert.throws(
		() =>
			destroyPreviewInstallation(slot, uid, work, env, (args) => {
				calls.push(args);
				return "other-cluster";
			}),
		/PREVIEW_DESTROY_TARGET_CHANGED/,
	);
	assert.deepEqual(calls, [
		["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"],
	]);
});

test("a p5 Helm inventory cannot authorize removal of cluster objects from other lanes", () => {
	const namespace = "agent-infra-preview-p5";
	const kinds = [
		"eci.alibabacloud.com/v1 ImageCache " + namespace + "-cache-test -",
		"cert-manager.io/v1 Certificate preview-tls " + namespace,
	];
	const inventory = (...objects) =>
		previewClusterInventory("manifest", namespace, "agent-infra", () =>
			objects.join("\n"),
		);
	assert.deepEqual(inventory(...kinds), {
		includesCertificate: true,
		objects: ["ImageCache.eci.alibabacloud.com " + namespace + "-cache-test"],
	});
	for (const other of [
		"agent-infra-preview-p1",
		"agent-infra-preview-p2",
		"agent-infra",
	]) {
		assert.throws(
			() =>
				inventory(
					...kinds,
					"eci.alibabacloud.com/v1 ImageCache " + other + "-cache-test -",
				),
			/PREVIEW_CLUSTER_OBJECT_INVALID/,
		);
	}
});

test("an explicitly confirmed prepare-only slot uses the ordinary UID-bound destroy receipt", (t) => {
	const work = mkdtempSync(join(tmpdir(), "preview-prepared-destroy-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const id = "p5";
	const namespace = "agent-infra-preview-" + id;
	const uid = "fixture-namespace-uid";
	const key = "agent-infra.agora.io/";
	const control = "agent-infra-preview-control";
	const stateFile = join(work, "state.json");
	const kubectl = execFileSync("which", ["kubectl"], {
		encoding: "utf8",
	}).trim();
	const repo = "AgoraIO-Extensions/agent-infra";
	const put = (path, data, mode = 0o600) => {
		const file = join(work, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			typeof data === "string" ? data : JSON.stringify(data),
			{ mode },
		);
	};
	put("environments/p5/lane.json", {
		namespace,
		environment: id,
		release: "agent-infra",
		cluster: { kubeSystemUid: "cluster-uid" },
		productionHosts: ["prod.example.test"],
	});
	put(".secrets/p5/material/installation.json", {
		namespace,
		environment: id,
		namespaceUid: uid,
		installationId: "installation",
	});
	put("environments/p5/deploy-access.yaml", {
		apiVersion: "rbac.authorization.k8s.io/v1",
		kind: "RoleBinding",
		metadata: { namespace, name: namespace + "-deployer" },
		roleRef: {
			apiGroup: "rbac.authorization.k8s.io",
			kind: "ClusterRole",
			name: namespace + "-deployer",
		},
		subjects: [
			{
				apiGroup: "rbac.authorization.k8s.io",
				kind: "User",
				name: "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview",
			},
		],
	});
	const host = "p5.example.test";
	put("environments/p5/certificate.json", {
		publicOrigin: "https://" + host,
		ingress: { host, tlsSecret: "p5-tls" },
		certificates: [
			{
				name: "p5-tls",
				secretName: "p5-tls",
				dnsNames: [host],
				clusterIssuer: "fixture-issuer",
			},
		],
		previewCertificateBackup: {
			name: "p5-certificate-backup",
			namespace: control,
		},
	});
	put("event.json", { inputs: { command: "destroy", slot: id } });
	const original = {
		metadata: {
			name: namespace,
			uid,
			resourceVersion: "1",
			finalizers: [key + id + "-bootstrap"],
			labels: {
				[key + "environment"]: id,
				[key + "bootstrap-id"]: "installation",
				[key + "preview-status"]: "initializing",
			},
			annotations: {
				[key + id + "-prepared-source"]: "a".repeat(40),
				[key + id + "-created-branch-sha256"]: "b".repeat(64),
				[key + id + "-created-attempt"]: "39/1",
				[key + id + "-previous-uid"]: "",
			},
		},
	};
	const backup = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "p5-certificate-backup",
			namespace: control,
			uid: "backup",
			resourceVersion: "1",
			annotations: { [key + "certificate-backup"]: id },
		},
	};
	const cli = (name, code) =>
		put(name, "#!" + process.execPath + "\n" + code, 0o700);
	cli(
		"gh",
		`
		const assert=require("node:assert/strict");
		assert.match(process.argv.at(-1),/runs\\/39\\/attempts\\/1$/);
		console.log(JSON.stringify({id:39, run_attempt:1, status:process.env.FIXTURE_LIVE_CREATOR ? "in_progress" : "completed", conclusion:"success", repository:{full_name:${JSON.stringify(repo)}},head_repository:{full_name:${JSON.stringify(repo)}},path:".github/workflows/deploy-preview.yml",event:"workflow_dispatch",head_branch:"main",display_title:"deploy-preview | p5 | prepare-namespace"}));
	`,
	);
	cli(
		"helm",
		'if (!process.argv.includes("list")) process.exit(1); console.log("[]");',
	);
	cli(
		"kubectl",
		`
		const fs=require("node:fs"), assert=require("node:assert/strict");
		const path=${JSON.stringify(stateFile)}, ns=${JSON.stringify(namespace)}, key=${JSON.stringify(key)};
		const s=JSON.parse(fs.readFileSync(path)), a=process.argv.slice(2), has=(word)=>a.includes(word);
		const save=()=>fs.writeFileSync(path,JSON.stringify(s));
		const print=(object)=>console.log(JSON.stringify(object));
		const input=()=>JSON.parse(fs.readFileSync(0,"utf8"));
		const materialize=(object)=>Object.fromEntries(Object.entries(object).map(([key,value])=>[key,Buffer.from(value).toString("base64")]));
		if(has("get")&&has("namespace")&&has("kube-system")) console.log("cluster-uid");
		else if(has("get")&&has("namespace")&&has(ns)) { if(s.live) print(s.live); }
		else if(has("get")&&has("secret")&&has("p5-certificate-backup")) print(s.backup);
		else if(has("get")&&has("secret")&&has("p5-tls")) { assert(s.bound); }
		else if(has("get")&&has("secret")&&has("preview-slot-status")) {
			assert(s.bound); if(s.marker) print(s.marker); else if(!has("--ignore-not-found")) process.exit(1);
		}
		else if(has("get")&&a.some(arg=>arg.includes("persistentvolumeclaims,"))) {
			assert(s.bound); if(process.env.FIXTURE_FORBIDDEN_INVENTORY) process.exit(1);
			// Keep the supplied row template intact and render one item with the real CLI parser.
			const output=a[a.indexOf("-o")+1].replace("{{range .items}}", "{{with .}}");
			const {execFileSync}=require("node:child_process");
			process.stdout.write(execFileSync(${JSON.stringify(kubectl)},[
				"--kubeconfig=/dev/null","--server=http://127.0.0.1:1",
				"create","configmap","kube-root-ca.crt","-n",ns,"--dry-run=client","--validate=false","-o",output,
			],{encoding:"utf8"}));
			if(s.marker) console.log("Secret "+ns+" preview-slot-status");
			if(process.env.FIXTURE_UNKNOWN_OBJECT) console.log("PersistentVolumeClaim "+ns+" foreign-volume");
		}
		else if(has("create")&&has("--dry-run=client")) print(input());
		else if(has("apply")) { assert.equal(input().metadata.namespace,ns); s.bound=true;save(); }
		else if(has("create")&&has("-f")) {
			const object=input();assert(s.bound&&!s.marker&&object.metadata.ownerReferences[0].uid===s.live.metadata.uid);
			s.marker={...object,metadata:{...object.metadata,uid:"status-uid",resourceVersion:"1"},data:materialize(object.stringData)};save();print(s.marker);
		}
		else if(has("patch")&&has("preview-slot-status")) {
			const patch=JSON.parse(fs.readFileSync(a[a.indexOf("--patch-file")+1],"utf8"));
			assert.equal(patch.metadata.uid,s.marker.metadata.uid);assert.equal(patch.metadata.resourceVersion,s.marker.metadata.resourceVersion);
			s.marker.data=materialize(patch.stringData);s.marker.metadata.resourceVersion="2";save();console.log("2");
		}
		else if(has("patch")&&has("namespace")) {
			const patches=JSON.parse(a[a.indexOf("-p")+1]), meta=s.live.metadata;
			assert.deepEqual(patches.slice(0,2).map(row=>row.value),[meta.uid,meta.resourceVersion]);
			for(const row of patches.slice(2)) meta[row.path.split("/").at(-1)]=row.value;
			meta.resourceVersion=String(Number(meta.resourceVersion)+1);
			if(meta.deletionTimestamp&&!meta.finalizers.length)s.live=null;
			save();
		}
		else if(has("replace")) { s.backup=JSON.parse(fs.readFileSync(a[a.indexOf("-f")+1],"utf8"));save(); }
		else if(has("delete")) {
			const target=input();assert.equal(s.backup.metadata.annotations[key+"p5-destroy-uid"],s.live.metadata.uid);
			assert.deepEqual(target.preconditions,{uid:s.live.metadata.uid});
			assert(a.includes("/api/v1/namespaces/"+ns));s.deletes++;s.live.metadata.deletionTimestamp="test";save();
		}
		else assert.fail(JSON.stringify(a));
	`,
	);
	const env = {
		...process.env,
		PATH: work + ":" + process.env.PATH,
		AGENT_INFRA_KUBECONFIG: join(work, "unused"),
		CONFIRM_DESTROY: namespace + "/" + uid,
		GITHUB_REPOSITORY: repo,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			repo + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_EVENT_PATH: join(work, "event.json"),
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const subject = fileURLToPath(
		new URL("../deploy/ack/preview-destroy.ts", import.meta.url),
	);
	const run = (extra = {}) =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
		import { execFileSync } from "node:child_process";
		import { destroyPreviewInstallation } from ${JSON.stringify(subject)};
		const kube=(args,input)=>execFileSync("kubectl",args,{input,encoding:"utf8",stdio:["pipe","pipe","pipe"]}).trim();
		destroyPreviewInstallation(${JSON.stringify({ id, laneRoot: work, kubeconfig: env.AGENT_INFRA_KUBECONFIG })},${JSON.stringify(uid)},${JSON.stringify(work)},process.env,kube);
	`,
			],
			{ env: { ...env, ...extra }, encoding: "utf8" },
		);
	const reset = () => put("state.json", { live: original, backup, deletes: 0 });
	const state = () => JSON.parse(readFileSync(stateFile));
	for (const bad of [
		{ FIXTURE_LIVE_CREATOR: "yes" },
		{ FIXTURE_UNKNOWN_OBJECT: "yes" },
		{ FIXTURE_FORBIDDEN_INVENTORY: "yes" },
	]) {
		reset();
		assert.notEqual(run(bad).status, 0);
		assert.equal(state().deletes, 0);
		assert.equal(state().marker, undefined);
	}
	reset();
	const completed = run();
	assert.equal(completed.status, 0, completed.stderr);
	assert.equal(state().live, null);
	assert.equal(state().deletes, 1);
	assert.equal(
		state().backup.metadata.annotations[key + "p5-destroy-certificate"],
		"never-issued",
	);
	assert.equal(run().status, 0);
	assert.equal(state().deletes, 1);
});

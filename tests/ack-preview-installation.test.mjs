import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { confirmDestroyTarget } from "../deploy/ack/preview-deploy.ts";
import {
	assertPreviewBranch,
	installedPreviewImages,
	observeDestroyTarget,
	persistPreviewMaterial,
	preparePreviewDeployment,
	preparePreviewDestroy,
	preparePreviewPreflight,
	restorePreviewMaterial,
	verifyPreviewPreflight,
} from "../deploy/ack/preview-installation.ts";

const slot = "agent-infra-preview-p1";
const id = "10ecdc37-fa29-4f65-9cbd-78364f1aca47";
const uid = "3d077710-0dc1-40d8-8b90-f8ec1b5f6b79";
function fixture(t, selected = "p1") {
	const slot = "agent-infra-preview-" + selected;
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "p1-install-")));
	const laneRoot = join(dir, "lane");
	const base = join(laneRoot, ".secrets", selected, "material");
	const stateFile = join(dir, "api.json");
	const installation = join(base, "installation.json");
	const originalPath = process.env.PATH;
	t.after(() => {
		process.env.PATH = originalPath;
		rmSync(dir, { recursive: true, force: true });
	});
	mkdirSync(join(laneRoot, "environments", selected), { recursive: true });
	mkdirSync(base, { recursive: true });
	writeFileSync(
		join(laneRoot, "environments", selected, "lane.json"),
		JSON.stringify({
			namespace: slot,
			environment: selected,
			release: "agent-infra",
			cluster: { kubeSystemUid: "cluster-id" },
		}),
	);
	const namespace = {
		metadata: {
			name: slot,
			uid,
			resourceVersion: "11",
			creationTimestamp: "2026-01-01T00:00:00Z",
			labels: {
				"agent-infra.agora.io/environment": selected,
				"agent-infra.agora.io/bootstrap-id": id,
			},
		},
	};
	const state = () => JSON.parse(readFileSync(stateFile));
	const set = (changes) =>
		writeFileSync(stateFile, JSON.stringify({ ...state(), ...changes }));
	writeFileSync(stateFile, JSON.stringify({}));
	for (const name of ["kubectl", "helm"]) {
		const file = join(dir, name);
		const body = [
			"#!/usr/bin/env node",
			"const fs=require('node:fs'); const file=" +
				JSON.stringify(stateFile) +
				";",
			"const s=JSON.parse(fs.readFileSync(file));const a=process.argv.slice(2);const has=x=>a.includes(x);",
			"if(has('apply')&&has('--server-side')&&has('--field-manager=agent-infra-preview-deploy')&&a.at(-1).endsWith('/environments/p1/deploy-access.yaml')){s.bindingMissing=false;s.applies=(s.applies??0)+1;fs.writeFileSync(file,JSON.stringify(s));process.exit(0);}",
			"if(s.bindingMissing&&(has('secrets')||has('secret')||has('list')))process.exit(1);",
			"if(has('secrets')&&has('type=helm.sh/release.v1')){const rows=s.records??s.history??[]; console.log(rows.map(r=>(r.name??'sh.helm.release.v1.agent-infra.v'+r.revision)+'|'+(r.uid??'3d077710-0dc1-40d8-8b90-f8ec1b5f6b79')+'|'+(r.version??'123')+'|'+r.revision+'|'+r.status).join('\\n'));if(s.afterRecords){s.records=s.afterRecords;delete s.afterRecords;fs.writeFileSync(file,JSON.stringify(s));}process.exit(0);}",
			"let o;if(has('list'))o=s.release?[s.release]:[];else if(has('history'))o=s.history;else if(has('get')&&has('values')){const rev=a[a.indexOf('--revision')+1];if(s.unreadableValues?.includes(rev))process.exit(1);o=s.historyValues?.[rev]??s.values;if(s.afterValues){s.release=s.afterValues;delete s.afterValues;fs.writeFileSync(file,JSON.stringify(s));}}",
			"else if(has('patch')&&has('namespace')){const [u,v,add]=JSON.parse(a[a.indexOf('-p')+1]);const m=s.namespace.metadata;if(s.failPatch||u.op!=='test'||u.path!=='/metadata/uid'||u.value!==m.uid||v.op!=='test'||v.path!=='/metadata/resourceVersion'||v.value!==m.resourceVersion)process.exit(1);if(add.path==='/metadata/annotations')m.annotations=add.value;else m.annotations[add.path.split('/').at(-1).replace('~1','/')]=add.value;o=s.namespace;fs.writeFileSync(file,JSON.stringify(s));}",
			"else if(has('get')&&has('namespace')){o=has('kube-system')?{metadata:{uid:s.clusterUid??'cluster-id'}}:s.namespace;if(!has('kube-system')&&s.nextNamespace){s.namespace=s.nextNamespace;delete s.nextNamespace;fs.writeFileSync(file,JSON.stringify(s));}}",
			"else if(has('get')&&has('p1-certificate-backup')){if(!s.proof)process.exit(1);console.log(s.proof);process.exit(0);} else if(has('get')&&has('preview-slot-status')){o=s.marker;if(s.nextMarker){s.marker=s.nextMarker;delete s.nextMarker;fs.writeFileSync(file,JSON.stringify(s));}}else if(has('get')&&has('secret'))o=s.store;",
			"else if(has('create')){const obj=JSON.parse(fs.readFileSync(0));if(obj.metadata.name==='preview-slot-status'){if(s.marker||obj.metadata.ownerReferences[0].uid!==s.namespace.metadata.uid)process.exit(1);s.marker={metadata:obj.metadata,data:Object.fromEntries(Object.entries(obj.stringData).map(([k,v])=>[k,Buffer.from(v).toString('base64')]))};}else{if(s.store)process.exit(1);s.store=obj;s.store.metadata.resourceVersion='1';}fs.writeFileSync(file,JSON.stringify(s));if(s.lostAck)process.exit(1);}",
			"else process.exit(1);if(o)console.log(JSON.stringify(o));",
		];
		writeFileSync(file, body.join("\n"));
		chmodSync(file, 0o700);
	}
	process.env.PATH = dir + ":" + originalPath;
	const options = {
		laneRoot,
		kubeconfig: join(dir, "restricted"),
		id: selected,
	};
	return {
		dir,
		laneRoot,
		state,
		set,
		namespace,
		base,
		options,
		installation,
		write: (name, bytes) => writeFileSync(join(base, name), bytes),
	};
}

test("an absent namespace respects an explicit UID pin before bootstrap", (t) => {
	const f = fixture(t);
	const installation = {
		schemaVersion: 1,
		environment: "p1",
		namespace: slot,
		installationId: id,
	};
	f.write(
		"installation.json",
		JSON.stringify({ ...installation, namespaceUid: uid }),
	);
	const before = readFileSync(f.installation);
	assert.throws(
		() => restorePreviewMaterial(f.options),
		/PREVIEW_INSTALLATION_ID_MISMATCH/,
	);
	assert.deepEqual(readFileSync(f.installation), before);
	assert.equal(f.state().store, undefined);

	f.write("installation.json", JSON.stringify(installation));
	assert(restorePreviewMaterial(f.options).projected.has("installation.json"));
});

for (const selected of ["p2", "p3", "p4", "p5"]) {
	test(`${selected} recovers generated materials only from its own namespace and UID`, (t) => {
		const f = fixture(t, selected);
		const target = f.namespace.metadata.name;
		assert.equal(restorePreviewMaterial(f.options).identity, undefined);
		const prepared = restorePreviewMaterial(f.options);
		f.set({ namespace: f.namespace });
		f.write(
			"installation.json",
			JSON.stringify({
				schemaVersion: 1,
				environment: selected,
				namespace: target,
				installationId: id,
				namespaceUid: uid,
			}),
		);
		f.write("service-token", "synthetic-generated-material");
		persistPreviewMaterial(f.options, prepared);
		const { store } = f.state();
		assert.equal(store.metadata.namespace, target);
		assert.equal(store.metadata.ownerReferences[0].uid, uid);
		f.write(
			"installation.json",
			JSON.stringify({
				schemaVersion: 1,
				environment: selected,
				namespace: target,
				installationId: id,
			}),
		);
		assert.throws(
			() => restorePreviewMaterial(f.options, "recreated-namespace"),
			/PREVIEW_INSTALLATION_NAMESPACE_CHANGED/,
		);
		assert.equal(restorePreviewMaterial(f.options, uid).identity.uid, uid);
		assert.equal(
			JSON.parse(readFileSync(f.installation, "utf8")).namespaceUid,
			uid,
		);

		store.metadata.namespace =
			selected === "p2" ? "agent-infra-preview-p3" : "agent-infra";
		f.set({ store });
		assert.throws(
			() => restorePreviewMaterial(f.options),
			/PREVIEW_INSTALLATION_STORE_MISMATCH/,
		);
	});
}

test("a fresh installation recovers only generated bytes on another runner bound to the same namespace", (t) => {
	const f = fixture(t);
	f.write("relay-key", "SOURCE-DO-NOT-ARCHIVE");
	const prepared = restorePreviewMaterial(f.options);
	f.set({ namespace: f.namespace, lostAck: true });
	f.write(
		"installation.json",
		JSON.stringify({
			schemaVersion: 1,
			environment: "p1",
			namespace: slot,
			installationId: id,
			namespaceUid: uid,
		}),
	);
	f.write("service-token", "DERIVED-BY-BOOTSTRAP");
	persistPreviewMaterial(f.options, prepared);
	const store = f.state().store;
	assert.equal(store.immutable, true);
	assert.equal(store.metadata.namespace, slot);
	assert.equal(
		JSON.stringify(store).includes(
			Buffer.from("SOURCE-DO-NOT-ARCHIVE").toString("base64"),
		),
		false,
	);
	assert.equal(Object.hasOwn(store.data, "relay-key"), false);
	rmSync(join(f.base, "service-token"));
	rmSync(f.installation);
	restorePreviewMaterial(f.options);
	assert.equal(
		readFileSync(join(f.base, "service-token"), "utf8"),
		"DERIVED-BY-BOOTSTRAP",
	);
	assert.equal(JSON.parse(readFileSync(f.installation)).namespaceUid, uid);
	f.set({
		namespace: {
			metadata: {
				...f.namespace.metadata,
				uid: "deb6fff0-3180-4c09-b195-f0997d04a722",
			},
		},
	});
	assert.throws(() => restorePreviewMaterial(f.options), /PREVIEW_/);
});

test("an existing release with missing durable material is never rekeyed", (t) => {
	const f = fixture(t);
	f.set({
		namespace: f.namespace,
		release: {
			name: "agent-infra",
			namespace: slot,
			status: "deployed",
			revision: "1",
		},
	});
	assert.throws(() => restorePreviewMaterial(f.options), /PREVIEW_/);
	assert.equal(existsSync(f.installation), false);
});

test("#5016 preflight reports the failed preparation step and logs only allowed subprocess output", (t) => {
	const f = fixture(t);
	f.set({ namespace: f.namespace });
	persistPreviewMaterial(f.options, restorePreviewMaterial(f.options));
	const scripts = join(f.laneRoot, "scripts");
	mkdirSync(scripts);
	writeFileSync(
		join(scripts, "deployment-tools.mjs"),
		[
			'console.error("SYNTHETIC-PRIVATE-TOOLS-STDERR");',
			'console.log(process.env.FAIL_STEP === "tools" ? "SYNTHETIC-PRIVATE-TOOLS-PATH" : process.env.GITHUB_WORKSPACE);',
		].join("\n"),
	);
	writeFileSync(
		join(f.dir, "pnpm"),
		[
			"#!/bin/sh",
			'step=build; if [ "$1" = install ]; then step=install; fi',
			'echo "$step" >> "$TRACK"',
			'echo "SYNTHETIC-PNPM-$step-STDOUT"',
			'echo "SYNTHETIC-PNPM-$step-STDERR" >&2',
			'[ "$FAIL_STEP" != "$step" ]',
		].join("\n"),
		{ mode: 0o700 },
	);

	const sourceSha = "a".repeat(40);
	const releaseFile = join(f.dir, "release");
	const log = join(f.dir, "private-log");
	const track = join(f.dir, "attempted-preparation");
	writeFileSync(releaseFile, JSON.stringify({ source: { sha: sourceSha } }));
	writeFileSync(log, "", { mode: 0o600 });
	const inputs = { laneRoot: f.laneRoot, sourceSha, work: f.dir };
	const env = {
		...process.env,
		GITHUB_WORKSPACE: f.dir,
		AGENT_INFRA_KUBECONFIG: f.options.kubeconfig,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_PREVIEW_LOG_FILE: log,
		TRACK: track,
	};
	const run = (override) => {
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				[
					"const {preparePreviewPreflight} = await import(process.env.HELPER);",
					"try { preparePreviewPreflight({...JSON.parse(process.env.INPUTS),env:process.env}); }",
					"catch (error) { console.error(error.message); process.exitCode = 1; }",
				].join("\n"),
			],
			{
				env: {
					...env,
					HELPER: new URL(
						"../deploy/ack/preview-installation.ts",
						import.meta.url,
					).href,
					INPUTS: JSON.stringify(inputs),
					...override,
				},
				// Allow the nested Node and CLI shims to start on a busy runner.
				timeout: 30_000,
				encoding: "utf8",
			},
		);
		assert.equal(result.error, undefined);
		assert.deepEqual(
			[result.status, result.stdout, result.stderr],
			[1, "", "PREVIEW_PREFLIGHT_PREPARATION_FAILED\n"],
		);
	};

	for (const step of ["install", "build"]) {
		writeFileSync(log, "");
		run({ FAIL_STEP: step });
		const privateLog = readFileSync(log, "utf8");
		assert.match(privateLog, /SYNTHETIC-PNPM-install-STDOUT/);
		assert.match(privateLog, /SYNTHETIC-PNPM-install-STDERR/);
		assert.equal(
			privateLog.includes("SYNTHETIC-PNPM-build-STDOUT"),
			step === "build",
		);
		assert.equal(
			privateLog.includes("SYNTHETIC-PNPM-build-STDERR"),
			step === "build",
		);
		assert.match(
			privateLog,
			new RegExp(`PREVIEW_PREFLIGHT_PREPARATION_FAILED pnpm-${step}`),
		);
		assert.doesNotMatch(privateLog, /SYNTHETIC-PRIVATE-TOOLS/);
	}

	const failures = [
		[
			{ AGENT_INFRA_RELEASE_FILE: join(f.dir, "missing-release") },
			"release-source",
		],
		[{ FAIL_STEP: "tools" }, "tools"],
	];
	for (const [override, step] of failures) {
		writeFileSync(log, "");
		run(override);
		assert.equal(
			readFileSync(log, "utf8"),
			`PREVIEW_PREFLIGHT_PREPARATION_FAILED ${step}\n`,
		);
	}

	const { store } = f.state();
	f.set({
		store: {
			...store,
			data: { "service-token": "!SYNTHETIC-PRIVATE-MATERIAL!" },
		},
	});
	writeFileSync(log, "");
	run({});
	assert.equal(
		readFileSync(log, "utf8"),
		"PREVIEW_PREFLIGHT_PREPARATION_FAILED installation-store\n",
	);
	f.set({ store, clusterUid: "SYNTHETIC-PRIVATE-IDENTITY" });
	writeFileSync(log, "");
	run({});
	assert.equal(
		readFileSync(log, "utf8"),
		"PREVIEW_PREFLIGHT_PREPARATION_FAILED installation-identity\n",
	);
	f.set({ clusterUid: "cluster-id" });

	writeFileSync(log, "");
	const beforeNoLog = readFileSync(track, "utf8");
	run({ FAIL_STEP: "install", AGENT_INFRA_PREVIEW_LOG_FILE: undefined });
	assert.equal(readFileSync(log, "utf8"), "");
	const attempted = readFileSync(track, "utf8");
	assert.equal(attempted, `${beforeNoLog}install\n`);
	chmodSync(log, 0o644);
	run({ FAIL_STEP: "install" });
	assert.equal(readFileSync(log, "utf8"), "");
	assert.equal(readFileSync(track, "utf8"), attempted);

	chmodSync(log, 0o600);
	const hardlink = join(f.dir, "hardlinked-log");
	linkSync(log, hardlink);
	run({ FAIL_STEP: "install", AGENT_INFRA_PREVIEW_LOG_FILE: hardlink });
	assert.equal(readFileSync(log, "utf8"), "");
	assert.equal(readFileSync(hardlink, "utf8"), "");
	assert.equal(readFileSync(track, "utf8"), attempted);
});

test("preflight archives the measured source and capacity, reuses a matching revision, and fails closed on tampering", (t) => {
	const f = fixture(t);
	f.set({ namespace: f.namespace });
	const prepared = restorePreviewMaterial(f.options);
	persistPreviewMaterial(f.options, prepared);
	const source = "a".repeat(40);
	const content = Buffer.from("{}");
	const encoded = content.toString("base64");
	const capacity = createHash("sha256").update(content).digest("hex");
	const keys = [
		"worker/execution-capacity-profiles.json",
		"evidence/capacity/" + capacity + ".json",
		...["codex", "claude", "pi", "opencode"].flatMap((id) => [
			"api/template-validation-" + id + ".json",
			"evidence/template-validation/" + id + "/candidate.json",
			"evidence/template-validation/" + id + "/preflight.json",
		]),
	];
	const locations = Object.fromEntries(
		keys.map((key) => [
			key,
			key.startsWith("evidence/") ? key : "config/" + key,
		]),
	);
	for (const file of Object.values(locations)) {
		const target = join(dirname(f.base), file);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
	}
	mkdirSync(join(f.laneRoot, "scripts"), { recursive: true });
	const statusFile = join(f.dir, "status");
	writeFileSync(
		statusFile,
		JSON.stringify({
			sameInstallation: false,
			current: false,
			retained: false,
			releaseScoped: false,
			capacityInputSha256: capacity,
			files: locations,
		}),
	);
	writeFileSync(
		join(f.laneRoot, "scripts", "template-preflight.mjs"),
		'import fs from "node:fs"; console.error("PRIVATE-STATUS");console.log(fs.readFileSync(process.env.STATUS,"utf8"));',
	);
	writeFileSync(
		join(f.laneRoot, "scripts", "deployment-tools.mjs"),
		"console.log(process.env.GITHUB_WORKSPACE);",
	);
	const log = join(f.dir, "private-log");
	writeFileSync(log, "", { mode: 0o600 });
	writeFileSync(
		join(f.laneRoot, "deploy.sh"),
		[
			'echo "phase $2"; echo "error $2" >&2; echo "$2" >> "$TRACK"',
			"node --input-type=module - \"$2\" <<'JS'",
			'import fs from "node:fs"; import {join} from "node:path";',
			"const phase=process.argv[2], state=JSON.parse(fs.readFileSync(process.env.STATUS));",
			'if (phase==="preflight") { state.current=true; state.sameInstallation=true; } else state.retained=true;',
			'const key=phase==="preflight"?"api/template-validation-codex.json":"worker/execution-capacity-profiles.json";',
			"fs.writeFileSync(join(process.env.RESULTS,state.files[key]),phase); fs.writeFileSync(process.env.STATUS,JSON.stringify(state));",
			"JS",
		].join("\n"),
	);
	writeFileSync(
		join(f.dir, "pnpm"),
		[
			"#!/bin/sh",
			'step=build; if [ "$1" = install ]; then step=install; fi',
			'echo "SYNTHETIC-PNPM-$step-SUCCESS-STDOUT"',
			'echo "SYNTHETIC-PNPM-$step-SUCCESS-STDERR" >&2',
		].join("\n"),
	);
	chmodSync(join(f.dir, "pnpm"), 0o700);
	const releaseFile = join(f.dir, "release");
	writeFileSync(releaseFile, JSON.stringify({ source: { sha: source } }));
	const track = join(f.dir, "phases");
	writeFileSync(track, "");
	const work = join(f.dir, "work");
	mkdirSync(work);
	const env = {
		...process.env,
		GITHUB_WORKSPACE: f.dir,
		AGENT_INFRA_KUBECONFIG: f.options.kubeconfig,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_PREVIEW_LOG_FILE: log,
		STATUS: statusFile,
		RESULTS: dirname(f.base),
		TRACK: track,
	};
	const inputs = { laneRoot: f.laneRoot, sourceSha: source, work, env };
	const file = preparePreviewPreflight(inputs);
	const [measured] = unpack(readFileSync(file, "utf8"));
	assert.equal(measured.source, source);
	assert.equal(measured.capacity, capacity);
	assert.equal(
		Buffer.from(
			measured.files["api/template-validation-codex.json"],
			"base64",
		).toString(),
		"preflight",
	);
	assert.equal(
		Buffer.from(
			measured.files["worker/execution-capacity-profiles.json"],
			"base64",
		).toString(),
		"preflight-retained",
	);
	assert.deepEqual(readFileSync(track, "utf8").trim().split("\n"), [
		"preflight",
		"preflight-retained",
	]);
	const privateLog = readFileSync(log, "utf8");
	assert.match(privateLog, /error preflight-retained/);
	for (const step of ["install", "build"]) {
		assert.match(
			privateLog,
			new RegExp(`SYNTHETIC-PNPM-${step}-SUCCESS-STDOUT`),
		);
		assert.match(
			privateLog,
			new RegExp(`SYNTHETIC-PNPM-${step}-SUCCESS-STDERR`),
		);
	}
	assert.doesNotMatch(readFileSync(log, "utf8"), /PRIVATE-STATUS/);
	const config = { api: {}, worker: { "session-capacity.json": encoded } };
	for (const key of keys.filter((key) => !key.startsWith("evidence/"))) {
		const [role, name] = key.split("/");
		config[role][name] = measured.files[key];
	}
	const values = {
		deploymentPreflightResults: readFileSync(file, "utf8"),
		previewSlot: { sourceSha: source },
		configuration: config,
	};
	const release = {
		name: "agent-infra",
		namespace: slot,
		status: "deployed",
		revision: 3,
	};
	f.set({ values, release });
	verifyPreviewPreflight(f.options, 3, file);
	f.set({ clusterUid: "different-cluster" });
	assert.throws(
		() => verifyPreviewPreflight(f.options, 3, file),
		/REVISION_MISMATCH/,
	);
	f.set({ clusterUid: "cluster-id", afterValues: { ...release, revision: 4 } });
	assert.throws(
		() => preparePreviewPreflight(inputs),
		/PREVIEW_PREFLIGHT_PREPARATION_FAILED/,
	);
	f.set({ release });
	f.set({ afterValues: { ...release, revision: 4 } });
	assert.throws(
		() => verifyPreviewPreflight(f.options, 3, file),
		/REVISION_MISMATCH/,
	);
	f.set({
		release,
		namespace: {
			metadata: {
				...f.namespace.metadata,
				uid: "6f4fae4b-6149-4022-9cad-dfd644d5d559",
			},
		},
	});
	assert.throws(
		() => verifyPreviewPreflight(f.options, 3, file),
		/REVISION_MISMATCH/,
	);
	f.set({ namespace: f.namespace });
	const originalLog = readFileSync(log, "utf8");
	chmodSync(log, 0o644);
	assert.throws(
		() => preparePreviewPreflight(inputs),
		/PREVIEW_PREFLIGHT_PREPARATION_FAILED/,
	);
	assert.equal(readFileSync(log, "utf8"), originalLog);
	chmodSync(log, 0o600);
	const fifo = join(f.dir, "private-fifo");
	assert.equal(spawnSync("mkfifo", [fifo], { timeout: 2000 }).status, 0);
	const fifoReview = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			[
				"const {preparePreviewPreflight} = await import(process.env.HELPER);",
				"try { preparePreviewPreflight({...JSON.parse(process.env.INPUTS),env:process.env}); }",
				'catch (error) { if (error.message === "PREVIEW_PREFLIGHT_PREPARATION_FAILED") process.exit(0); }',
				"process.exit(1);",
			].join("\n"),
		],
		{
			env: {
				...env,
				AGENT_INFRA_PREVIEW_LOG_FILE: fifo,
				HELPER: new URL(
					"../deploy/ack/preview-installation.ts",
					import.meta.url,
				).href,
				INPUTS: JSON.stringify({
					laneRoot: f.laneRoot,
					sourceSha: source,
					work,
				}),
			},
			timeout: 5000,
		},
	);
	assert.equal(
		fifoReview.status,
		0,
		String(fifoReview.error ?? fifoReview.stderr),
	);
	assert.throws(
		() => verifyPreviewPreflight(f.options, 4, file),
		/REVISION_MISMATCH/,
	);
	writeFileSync(track, "");
	rmSync(join(dirname(f.base), locations[keys[0]]));
	preparePreviewPreflight(inputs);
	assert.equal(readFileSync(track, "utf8"), "");
	assert.equal(
		readFileSync(join(dirname(f.base), locations[keys[0]]), "utf8"),
		"preflight-retained",
	);
	const prior = JSON.parse(readFileSync(statusFile));
	prior.capacityInputSha256 = "b".repeat(64);
	writeFileSync(statusFile, JSON.stringify(prior));
	preparePreviewPreflight(inputs);
	assert.deepEqual(readFileSync(track, "utf8").trim().split("\n"), [
		"preflight",
		"preflight-retained",
	]);
	config.worker["execution-capacity-profiles.json"] = "PRIVATE-LIVE-VALUE";
	f.set({ values, release });
	assert.throws(
		() => preparePreviewPreflight(inputs),
		/PREVIEW_PREFLIGHT_PREPARATION_FAILED/,
	);
	assert.doesNotMatch(
		readFileSync(log, "utf8"),
		/PRIVATE-STATUS|PRIVATE-LIVE-VALUE/,
	);
});

test("a prior UID marker, terminating store and non-derived or empty files are rejected without creating immutable state", (t) => {
	const f = fixture(t);
	f.set({ namespace: f.namespace });
	const prepared = restorePreviewMaterial(f.options);
	const original = JSON.parse(readFileSync(f.installation));
	for (const [name, value] of [
		["service-token", ""],
		["relay-key", "SOURCE-MUST-STAY-PRIVATE"],
	]) {
		f.write(name, value);
		assert.throws(
			() => persistPreviewMaterial(f.options, prepared),
			/STORE_INVALID/,
		);
		assert.equal(f.state().store, undefined);
		rmSync(join(f.base, name));
	}
	f.write("service-token", "generated");
	persistPreviewMaterial(f.options, prepared);
	const store = f.state().store;
	rmSync(join(f.base, "service-token"));
	f.write(
		"installation.json",
		JSON.stringify({
			...original,
			namespaceUid: "65b2832b-af76-4cbf-a398-7296ee2b26d1",
		}),
	);
	assert.throws(() => restorePreviewMaterial(f.options), /ID_MISMATCH/);
	assert.equal(existsSync(join(f.base, "service-token")), false);
	f.write("installation.json", JSON.stringify(original));
	f.set({
		store: {
			...store,
			metadata: {
				...store.metadata,
				deletionTimestamp: "2026-01-01T00:00:01Z",
			},
		},
	});
	assert.throws(() => restorePreviewMaterial(f.options), /STORE_MISMATCH/);
	f.set({
		store: {
			...store,
			data: { "relay-key": Buffer.from("foreign").toString("base64") },
		},
	});
	assert.throws(() => restorePreviewMaterial(f.options), /STORE_INVALID/);
	assert.equal(existsSync(join(f.base, "relay-key")), false);
});

test("interrupted revisions preserve their occupying branch even when status is incomplete", (t) => {
	const f = fixture(t);
	const fullname = "work/A";
	const own = {
		branch: fullname,
		sourceSha: "a".repeat(40),
		runId: "23",
		attempt: "1",
	};
	const other = { ...own, branch: "work/B", runId: "24" };
	const history = [
		{ revision: 1, status: "superseded" },
		{ revision: 2, status: "deployed" },
		{ revision: 3, status: "failed" },
	];
	const values = Object.fromEntries(
		history.map((row) => [row.revision, { previewSlot: own }]),
	);
	const release = {
		name: "agent-infra",
		namespace: slot,
		status: "failed",
		revision: "3",
	};
	f.set({ namespace: f.namespace, release, history, historyValues: values });
	assert.doesNotThrow(() => assertPreviewBranch(f.options, fullname));
	f.set({
		records: [
			...history,
			{
				name: "sh.helm.release.v1.agent-infra.v2.v1",
				revision: 1,
				status: "deployed",
			},
		],
	});
	assert.doesNotThrow(() => assertPreviewBranch(f.options, fullname));
	f.set({
		records: undefined,
		afterRecords: history.map((r) => ({
			...r,
			uid: "67198213-b1c9-445b-84eb-9d49c24dd552",
		})),
	});
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_CHANGED/,
	);
	f.set({ records: undefined });
	const retained = [history[0], { ...history[2], revision: 4 }];
	f.set({
		history: retained,
		release: { ...release, revision: "4" },
		historyValues: { 1: { previewSlot: own }, 4: { previewSlot: own } },
	});
	assert.doesNotThrow(() => assertPreviewBranch(f.options, fullname));
	f.set({
		history,
		release,
		historyValues: values,
		afterRecords: history.map((r) => ({ ...r, version: "124" })),
	});
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_CHANGED/,
	);
	f.set({ records: history });
	assert.throws(() => assertPreviewBranch(f.options, other.branch), /OCCUPIED/);
	f.set({ historyValues: { ...values, 2: { previewSlot: other } } });
	assert.throws(() => assertPreviewBranch(f.options, fullname), /OCCUPIED/);
	f.set({
		historyValues: {
			...values,
			1: { previewSlot: { ...own, runId: 23, attempt: 1 } },
		},
	});
	assert.throws(() => assertPreviewBranch(f.options, fullname), /OCCUPIED/);
	f.set({ historyValues: { ...values, 1: {} } });
	assert.throws(() => assertPreviewBranch(f.options, fullname), /OCCUPIED/);
	f.set({ historyValues: values, history: history.slice(0, -1) });
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_INVALID/,
	);
	f.set({ release: undefined, records: [] });
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_INVALID/,
	);
	f.set({
		marker: {
			metadata: { name: "preview-slot-status", namespace: slot },
			data: {
				state: Buffer.from("initializing").toString("base64"),
				freshDestroy: Buffer.from("true").toString("base64"),
			},
		},
	});
	assert.doesNotThrow(() => assertPreviewBranch(f.options, fullname));
	const initializing = f.state().marker;
	f.set({
		marker: {
			...initializing,
			data: {
				...initializing.data,
				state: Buffer.from("changing").toString("base64"),
				freshDestroy: Buffer.from("false").toString("base64"),
				runId: Buffer.from("87").toString("base64"),
				attempt: Buffer.from("3").toString("base64"),
			},
		},
	});
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/PREVIEW_SLOT_HISTORY_INVALID/u,
	);
	f.set({
		marker: {
			...initializing,
			data: {
				...initializing.data,
				state: Buffer.from("changing").toString("base64"),
			},
		},
	});
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_INVALID/,
	);
	f.set({ marker: initializing });
	f.set({ records: [history[0]] });
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_INVALID/,
	);
	f.set({
		records: [],
		nextMarker: {
			...f.state().marker,
			metadata: { ...f.state().marker.metadata, resourceVersion: "changed" },
		},
	});
	assert.throws(
		() => assertPreviewBranch(f.options, fullname),
		/HISTORY_CHANGED/,
	);
	f.set({ namespace: undefined });
	assert.doesNotThrow(() => assertPreviewBranch(f.options, other.branch));
});

test("replace clears only the verified foreign installation, then bootstrap receives its original source material", (t) => {
	const f = fixture(t);
	const original = JSON.stringify({
		schemaVersion: 1,
		environment: "p1",
		namespace: slot,
		installationId: id,
	});
	f.write("installation.json", original);
	const owner = {
		branch: "work/A",
		sourceSha: "a".repeat(40),
		runId: "49",
		attempt: "1",
	};
	const deployment = {
		name: "agent-infra",
		namespace: slot,
		revision: "1",
		status: "failed",
	};
	const occupied = {
		namespace: f.namespace,
		release: deployment,
		history: [{ revision: 1, status: "failed" }],
		values: { previewSlot: owner },
	};
	const attempts = [];
	const select = (
		branch,
		replace,
		destroy,
		attempt = "1",
		state = "incomplete",
		requiredUid = undefined,
	) =>
		preparePreviewDeployment(
			f.options,
			branch,
			{ state },
			replace,
			{ runId: "50", attempt },
			(uid) => {
				attempts.push(uid);
				assert.equal(
					JSON.parse(readFileSync(f.installation)).namespaceUid,
					uid,
				);
				destroy();
			},
			() => assert.fail("ready installation has actual Helm owner"),
			requiredUid,
		);
	const finish = () =>
		f.set({ namespace: undefined, release: undefined, history: [] });
	assert.equal(select("work/B", true, finish, "1", "empty"), null);
	f.set(occupied);
	assert.equal(select("work/A", true, finish), uid);
	assert.equal(select("work/A", true, finish, "1", "incomplete", uid), uid);
	assert.throws(
		() => select("work/B", true, finish, "1", "incomplete", uid),
		/ID_MISMATCH/,
	);
	assert.throws(
		() => select("work/A", true, finish, "1", "incomplete", "stale-uid"),
		/ID_MISMATCH/,
	);
	assert.equal(f.state().namespace.metadata.annotations, undefined);
	assert.deepEqual(attempts, []);
	assert.throws(() => select("work/B", false, finish), /SLOT_OCCUPIED/);
	assert.throws(() => select("work/B", true, finish, "2"), /TARGET_CHANGED/);
	f.write(
		"installation.json",
		JSON.stringify({ ...JSON.parse(original), namespaceUid: uid }),
	);
	assert.throws(() => select("work/B", true, finish), /ID_MISMATCH/);
	assert.equal(f.state().namespace.metadata.annotations, undefined);
	f.write("installation.json", original);
	f.set({ failPatch: true });
	assert.throws(() => select("work/B", true, finish), /COMMAND_FAILED/);
	f.set({ failPatch: false });
	assert.deepEqual(attempts, []);
	assert.throws(
		() =>
			select("work/B", true, () => {
				throw Error("interrupted");
			}),
		/interrupted/,
	);
	assert.equal(readFileSync(f.installation, "utf8"), original);
	const reserved = f.state().namespace;
	const key = "agent-infra.agora.io/preview-replace-run";
	assert.equal(reserved.metadata.annotations[key], "50/" + uid);
	const differentUid = "deb6fff0-3180-4c09-b195-f0997d04a722";
	f.set({
		namespace: { metadata: { ...reserved.metadata, uid: differentUid } },
	});
	assert.throws(() => select("work/B", true, finish, "2"), /TARGET_CHANGED/);
	f.set({ namespace: reserved });
	assert.throws(
		() => select("work/B", true, () => {}, "2"),
		/DESTROY_INCOMPLETE/,
	);
	assert.equal(select("work/B", true, finish, "3"), null);
	assert.deepEqual(attempts, [uid, uid, uid]);
	assert.equal(readFileSync(f.installation, "utf8"), original);
	assert.equal(restorePreviewMaterial(f.options, null).identity, undefined);
	f.set(occupied);
	assert.throws(
		() => restorePreviewMaterial(f.options, null),
		/NAMESPACE_CHANGED/,
	);
	f.set({
		namespace: { metadata: { ...f.namespace.metadata, uid: undefined } },
	});
	assert.throws(() => select("work/B", true, finish), /NAMESPACE_MISMATCH/);
});

test("an unfinished first install retains the creator branch before Helm records a revision", (t) => {
	const f = fixture(t);
	const key = "agent-infra.agora.io/p1-created-attempt";
	const branch = "work/first";
	const original = JSON.stringify({
		schemaVersion: 1,
		environment: "p1",
		namespace: slot,
		installationId: id,
	});
	f.write("installation.json", original);
	function incomplete(creator, branchSha256) {
		const ns = structuredClone(f.namespace);
		ns.metadata.labels["agent-infra.agora.io/preview-status"] = "initializing";
		ns.metadata.finalizers = ["agent-infra.agora.io/p1-bootstrap"];
		ns.metadata.annotations = {
			[key]: creator,
			"agent-infra.agora.io/p1-created-branch-sha256": branchSha256,
		};
		f.set({ namespace: ns });
	}
	const lookup = (run, attempt) => {
		assert.equal(run, "49");
		assert.equal(attempt, "1");
		return createHash("sha256").update(branch).digest("hex");
	};
	const destroyed = [];
	const deploy = (source, replace, readOwner = lookup) =>
		preparePreviewDeployment(
			f.options,
			source,
			{ state: "incomplete" },
			replace,
			{ runId: "50", attempt: "1" },
			(target) => {
				destroyed.push(target);
				f.set({ namespace: undefined });
			},
			readOwner,
		);
	incomplete("49/1");
	assert.throws(() => deploy("work/other", false), /PREVIEW_SLOT_OCCUPIED/);
	assert.equal(deploy(branch, false), uid);
	assert.throws(
		() =>
			deploy(branch, true, () => {
				throw Error("receipt unavailable");
			}),
		/receipt unavailable/,
	);
	incomplete("49/1", lookup("49", "1"));
	assert.equal(
		deploy(branch, false, () => assert.fail("durable branch hash")),
		uid,
	);
	incomplete("49/1", "invalid");
	assert.throws(() => deploy(branch, true), /PREVIEW_SLOT_HISTORY_INVALID/);
	incomplete("50/1", "f".repeat(64));
	assert.throws(() => deploy(branch, true), /PREVIEW_SLOT_HISTORY_CHANGED/);
	incomplete("unbound");
	assert.throws(() => deploy(branch, true), /PREVIEW_SLOT_HISTORY_INVALID/);
	assert.deepEqual(destroyed, []);
	incomplete("50/2");
	assert.throws(() => deploy(branch, false), /PREVIEW_SLOT_HISTORY_INVALID/);
	incomplete("50/1");
	assert.equal(
		deploy(branch, false, () => assert.fail("same run")),
		uid,
	);
	incomplete("49/1");
	assert.equal(deploy("work/other", true), null);
	assert.deepEqual(destroyed, [uid]);
});

test("interrupted namespace creation can resume before its RoleBinding or status Secret exists", (t) => {
	const f = fixture(t);
	const owner = "work/first";
	const ns = structuredClone(f.namespace);
	ns.metadata.labels["agent-infra.agora.io/preview-status"] = "initializing";
	ns.metadata.finalizers = ["agent-infra.agora.io/p1-bootstrap"];
	ns.metadata.annotations = {
		"agent-infra.agora.io/p1-created-attempt": "49/1",
		"agent-infra.agora.io/p1-created-branch-sha256": createHash("sha256")
			.update(owner)
			.digest("hex"),
	};
	const init = (bindingMissing) =>
		f.set({ namespace: ns, bindingMissing, marker: undefined });
	const deploy = (branch, replace, attempt = "1") =>
		preparePreviewDeployment(
			f.options,
			branch,
			{ state: "incomplete" },
			replace,
			{ runId: "50", attempt },
			(target) => {
				assert.equal(target, uid);
				assert.equal(
					Buffer.from(f.state().marker.data.freshDestroy, "base64").toString(),
					"true",
				);
				assert.equal(
					Buffer.from(
						f.state().marker.data.inventoryComplete,
						"base64",
					).toString(),
					"true",
				);
				f.set({ namespace: undefined });
			},
			() => assert.fail("namespace already records its creator branch"),
		);
	init(true);
	assert.throws(() => deploy("work/other", false), /PREVIEW_SLOT_OCCUPIED/);
	assert.throws(
		() => deploy("work/other", true, "2"),
		/PREVIEW_REPLACE_TARGET_CHANGED/,
	);
	f.set({
		nextNamespace: {
			metadata: { ...ns.metadata, uid: "7c907993-6f7f-427e-90ff-0f47749abf77" },
		},
	});
	assert.throws(() => deploy(owner, false), /PREVIEW_SLOT_HISTORY_CHANGED/);
	assert.equal(f.state().applies, undefined);
	init(true);
	assert.equal(deploy(owner, false), uid);
	init(false);
	assert.equal(deploy("work/other", true), null);
	assert.equal(f.state().applies, 2);
});

test("destroy binds an active, terminating or already gone slot to the original UID and distinguishes an untouched slot", (t) => {
	const f = fixture(t);
	const backup = (record) =>
		"Secret|Opaque|p1-certificate-backup|agent-infra-preview-control|" +
		id +
		"|7||p1|" +
		record;
	f.set({ proof: backup("||") });
	assert.equal(preparePreviewDestroy(f.options), undefined);
	assert.equal(existsSync(f.installation), false);
	f.set({
		namespace: f.namespace,
		nextNamespace: {
			metadata: {
				...f.namespace.metadata,
				uid: "4d34a929-66cd-497a-98ad-32614583910e",
			},
		},
	});
	assert.throws(() => preparePreviewDestroy(f.options), /NAMESPACE_CHANGED/);
	assert.equal(existsSync(f.installation), false);
	f.set({ namespace: f.namespace });
	assert.equal(preparePreviewDestroy(f.options), uid);
	const terminating = {
		metadata: {
			...f.namespace.metadata,
			deletionTimestamp: "2026-01-01T00:02:00Z",
		},
	};
	f.set({ namespace: terminating });
	assert.throws(() => preparePreviewDestroy(f.options), /UID_MISMATCH/);
	f.set({
		proof: backup(uid + "|saved|populated"),
		nextNamespace: f.namespace,
	});
	rmSync(f.installation);
	assert.throws(() => preparePreviewDestroy(f.options), /NAMESPACE_CHANGED/);
	assert.equal(existsSync(f.installation), false);
	f.set({
		namespace: terminating,
		nextNamespace: {
			metadata: {
				...terminating.metadata,
				uid: "d3be42be-af90-470b-9ad8-c61247ccab41",
			},
		},
	});
	assert.throws(() => preparePreviewDestroy(f.options), /NAMESPACE_CHANGED/);
	assert.equal(existsSync(f.installation), false);
	f.set({ namespace: undefined, nextNamespace: f.namespace });
	assert.throws(() => preparePreviewDestroy(f.options), /NAMESPACE_CHANGED/);
	assert.equal(existsSync(f.installation), false);
	f.set({ namespace: terminating });
	f.set({ proof: backup(uid + "|saved|populated") });
	assert.equal(preparePreviewDestroy(f.options), uid);
	f.set({ namespace: undefined });
	rmSync(f.installation);
	assert.equal(preparePreviewDestroy(f.options), uid);
	assert.equal(JSON.parse(readFileSync(f.installation)).namespaceUid, uid);
	f.set({ proof: backup(id + "|never-issued|") });
	assert.throws(() => preparePreviewDestroy(f.options), /UID_MISMATCH/);
	f.set({ proof: backup("||populated") });
	assert.throws(() => preparePreviewDestroy(f.options), /RECEIPT_INVALID/);
	f.set({ namespace: {} });
	assert.throws(() => preparePreviewDestroy(f.options), /NAMESPACE_MISMATCH/);
});

function installedValues(
	sourceSha,
	prefix = "registry.test/project/preview/p1",
) {
	const branch = "feature/cleanup";
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const source = {
		repository: "AgoraIO-Extensions/agent-infra",
		previewSlot: "p1",
		sha: sourceSha,
		branch,
		branchSha256: hash(branch),
		releaseRun: 321,
		attempt: 1,
	};
	const roles = {
		"platform-amd64": {
			web: "web",
			platformApi: "platform-api",
			platformWorker: "platform-worker",
			enterpriseDirectorySync: "enterprise-directory-sync",
		},
		"runtime-host": {
			runtimeHost: "agent-runtime-host",
			customBase: "custom-agent-base",
		},
		"templates-amd64": {
			codex: "agent-runtime-codex",
			claude: "agent-runtime-claude",
			opencode: "agent-runtime-opencode",
			pi: "agent-runtime-pi",
		},
	};
	const manifests = {};
	const actual = {};
	for (const [group, names] of Object.entries(roles)) {
		const images = {};
		for (const [role, name] of Object.entries(names)) {
			const digest = "sha256:" + hash(name === "web" ? sourceSha : name);
			images[role] = {
				repository: "ghcr.io/agoraio-extensions/agent-infra/" + name,
				digest,
			};
			actual[role] = prefix + "/" + name + "@" + digest;
		}
		manifests[group] = {
			schemaVersion: 1,
			platform: "linux/amd64",
			commitSha: sourceSha,
			images,
		};
	}
	return {
		previewSlot: { branch, sourceSha, runId: "99", attempt: "2" },
		postgres: { bootstrapInstallationId: id },
		deploymentRelease: { source, manifests },
		images: {
			web: actual.web,
			api: actual.platformApi,
			worker: actual.platformWorker,
			directory: actual.enterpriseDirectorySync,
			runtimeHost: {
				repository: prefix + "/agent-runtime-host",
				digest: manifests["runtime-host"].images.runtimeHost.digest,
			},
		},
		imageCaches: {
			images: [
				actual.codex,
				actual.claude,
				actual.opencode,
				actual.pi,
				actual.runtimeHost,
				actual.platformApi,
				actual.platformWorker,
			],
		},
	};
}

test("destroy recovers both releases from successful Helm history after a GitHub artifact expires or its producer fails", (t) => {
	const f = fixture(t);
	// This runner has only the Helm and Kubernetes command fixtures. Workload GETs also fail.
	const gh = join(f.dir, "gh");
	writeFileSync(gh, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	const revision = (revision, status) => ({ revision, status });
	const first = installedValues("a".repeat(40));
	const second = installedValues("b".repeat(40));
	const skipped = installedValues("c".repeat(40));
	const legacy = structuredClone(skipped);
	delete legacy.deploymentRelease.source.previewSlot;
	const history = [
		revision(1, "superseded"),
		revision(2, "superseded"),
		revision(3, "failed"),
		revision(4, "superseded"),
		revision(5, "superseded"),
		revision(6, "deployed"),
	];
	f.set({
		namespace: f.namespace,
		history,
		historyValues: {
			1: { ...skipped, bootstrap: { databaseOnly: true } },
			2: first,
			3: skipped,
			4: legacy,
			5: skipped,
			6: second,
		},
		unreadableValues: ["5"],
	});
	const hash = (value) => createHash("sha256").update(value).digest("hex");
	const images = () => installedPreviewImages(f.options, hash(uid));
	const result = images();
	assert.equal(result.length, 11);
	assert.deepEqual(
		result.filter((row) => row.name === "web").map((row) => row.digest),
		[first, second].map(
			(values) =>
				values.deploymentRelease.manifests["platform-amd64"].images.web.digest,
		),
	);
	assert.ok(
		result.every(
			(row) =>
				Object.keys(row).sort().join() === "digest,name,prefixSha256" &&
				row.prefixSha256 === hash("registry.test/project/preview/p1"),
		),
	);
	f.set({ unreadableValues: ["2", "5", "6"] });
	assert.deepEqual(images(), []);
	assert.equal(preparePreviewDestroy(f.options), uid);
	f.set({ bindingMissing: true });
	assert.deepEqual(images(), []);
	const incomplete = structuredClone(first);
	delete incomplete.deploymentRelease.manifests["runtime-host"].images
		.customBase;
	f.set({
		bindingMissing: false,
		unreadableValues: [],
		history: [{ revision: 1, status: "deployed" }],
		historyValues: { 1: incomplete },
	});
	assert.deepEqual(images(), []);
	assert.equal(preparePreviewDestroy(f.options), uid);
});

test("destroy rejects conflicting Helm identity, actual repository, digest or changing records", (t) => {
	const f = fixture(t);
	const first = installedValues("a".repeat(40));
	const read = (values) => {
		f.set({
			namespace: f.namespace,
			history: [{ revision: 1, status: "deployed" }],
			historyValues: { 1: values },
		});
		return installedPreviewImages(
			f.options,
			createHash("sha256").update(uid).digest("hex"),
		);
	};
	for (const change of [
		(v) => {
			v.postgres.bootstrapInstallationId = uid;
		},
		(v) => {
			v.previewSlot.sourceSha = "b".repeat(40);
		},
		(v) => {
			v.images.api = v.images.api.replace("/preview/p1/", "/");
		},
		(v) => {
			v.imageCaches.images = [];
		},
		(v) => {
			v.deploymentRelease.source.previewSlot = "p2";
		},
	]) {
		const values = structuredClone(first);
		change(values);
		assert.throws(
			() => read(values),
			/PREVIEW_DESTROY_IMAGE_PROVENANCE_INVALID/,
		);
	}
	f.set({ afterRecords: [{ revision: 1, status: "superseded" }] });
	assert.throws(() => read(first), /PREVIEW_DESTROY_TARGET_CHANGED/);
});

test("a destroy retry cannot adopt a recreated p1 or a later write to the same namespace", (t) => {
	const f = fixture(t);
	const runId = "904";
	f.namespace.metadata.labels["agent-infra.agora.io/preview-status"] = "ready";
	const marker = {
		metadata: {
			uid: id,
			resourceVersion: "2",
			namespace: slot,
			name: "preview-slot-status",
		},
		data: {},
	};
	const observe = () => observeDestroyTarget(f.options, runId);
	f.set({ namespace: f.namespace, marker });
	const target = { ...observe(), images: [] };
	assert.equal(confirmDestroyTarget(target, observe(), uid), uid);
	marker.metadata.resourceVersion = "3";
	f.set({ marker });
	assert.throws(
		() => confirmDestroyTarget(target, observe(), uid),
		/TARGET_CHANGED/,
	);
	const encode = (v) => Buffer.from(v).toString("base64");
	marker.data = {
		state: encode("changing"),
		intent: encode("destroy"),
		runId: encode("903"),
	};
	f.set({ marker });
	assert.throws(
		() => confirmDestroyTarget(target, observe(), uid),
		/TARGET_CHANGED/,
	);
	marker.data.runId = encode(runId);
	f.set({ marker });
	assert.equal(confirmDestroyTarget(target, observe(), uid), uid);
	const replacement = "2b52c60c-a4e2-4512-8ee3-1067e1cb63e9";
	f.set({
		namespace: { metadata: { ...f.namespace.metadata, uid: replacement } },
	});
	assert.throws(
		() => confirmDestroyTarget(target, observe(), replacement),
		/TARGET_CHANGED/,
	);
	assert.throws(
		() =>
			confirmDestroyTarget(
				{ namespaceHash: null, versionHash: null, images: [] },
				observe(),
				replacement,
			),
		/TARGET_CHANGED/,
	);
	f.set({ namespace: undefined });
	assert.equal(confirmDestroyTarget(target, observe(), uid), uid);
	assert.throws(
		() => confirmDestroyTarget(target, observe(), replacement),
		/TARGET_CHANGED/,
	);
	assert.equal(
		confirmDestroyTarget(
			{ namespaceHash: null, versionHash: null, images: [] },
			observe(),
			replacement,
		),
		undefined,
	);
});

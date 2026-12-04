import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	candidateReceiptName,
	recoveryPublication,
} from "../deploy/ack/isolated-recovery-candidate.ts";
import { writeNetworkPolicyEvidence } from "./support/networkpolicy-evidence.mjs";

test("redeploy reaches the prepared check with separate approved App and Codex sources", async (t) => {
	const namespace = "ack-community-m1-4405";
	const release = "ack4519-d215";
	const source = "a".repeat(40);
	const repository = "ghcr.io/agoraio-extensions/agent-infra";
	const githubRepo = "AgoraIO-Extensions/agent-infra";
	const appDigest = `sha256:${"1".repeat(64)}`;
	const activeDigest = `sha256:${"2".repeat(64)}`;
	const digest = `sha256:${"3".repeat(64)}`;
	const executor = execFileSync("git", ["rev-parse", "HEAD"], {
		encoding: "utf8",
	}).trim();
	const directory = await mkdtemp(join(tmpdir(), "ack-recovery-entry-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const save = async (name, value, mode = 0o600) => {
		const path = join(directory, name);
		await writeFile(
			path,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode },
		);
		return path;
	};
	const uid = (n) => `00000000-0000-4000-8000-00000000000${n}`;
	const owner = "agent-infra.agora.io/bootstrap-id";
	const target = {
		namespace,
		sourceCommit: recoveryPublication.source,
		clusterUid: uid(1),
		namespaceUid: uid(2),
		installationId: uid(3),
	};
	const files = await writeNetworkPolicyEvidence(directory, {
		namespace,
		namespaceUid: target.namespaceUid,
		kubeSystemNamespaceUid: target.clusterUid,
	});
	const [worker, ...other] = parseAllDocuments(files.rendered).map((d) =>
		d.toJS(),
	);
	const appImages = {
		web: "web",
		platformApi: "platform-api",
		platformWorker: "platform-worker",
		enterpriseDirectorySync: "enterprise-directory-sync",
	};
	const image = (name) => ({
		repository: `${repository}/${name}`,
		digest: appDigest,
	});
	const ref = (name) => `${repository}/${name}@${appDigest}`;
	const codexRepository = `${repository}/agent-runtime-codex`;
	const runtime = {
		schemaVersion: 1,
		commitSha: source,
		platform: "linux/amd64",
		images: { runtimeHost: image("agent-runtime-host") },
	};
	const platform = {
		schemaVersion: 1,
		commitSha: source,
		platform: "linux/amd64",
		images: Object.fromEntries(
			Object.entries(appImages).map(([key, name]) => [key, image(name)]),
		),
	};
	const manifest = {
		schemaVersion: 1,
		commitSha: target.sourceCommit,
		platform: "linux/amd64",
		images: { codex: { repository: codexRepository, digest } },
	};
	const policy = {
		enabled: true,
		origin: "https://catalog.example.test",
		publicationIds: { codex: "publication-original" },
	};
	const helm = {
		"meta.helm.sh/release-name": release,
		"meta.helm.sh/release-namespace": namespace,
	};
	const deploy = (name, container, published, traits = {}) => ({
		kind: "Deployment",
		metadata: { name, namespace, annotations: helm },
		spec: {
			template: {
				spec: {
					containers: [{ name: container, image: ref(published), ...traits }],
				},
			},
		},
	});
	const api = deploy("agent-infra-api", "platform-api", "platform-api", {
		env: [
			{ name: "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE", value: namespace },
			{
				name: "PLATFORM_API_CONFIGURATION_MODULE",
				value: "file:///app/deployment/configuration.mjs",
			},
		],
		volumeMounts: [
			{ name: "api-config", mountPath: "/app/deployment", readOnly: true },
			{
				name: "template-publication",
				mountPath: "/var/run/agent-infra/template-publication",
				readOnly: true,
			},
		],
	});
	api.metadata.annotations = {
		...helm,
		"agent-infra.agora.io/template-publication-config": Buffer.from(
			JSON.stringify(policy),
		).toString("base64"),
	};
	api.spec.template.spec.volumes = [
		{ name: "api-config", secret: { secretName: "api-config" } },
	];
	const workerContainer = worker.spec.template.spec.containers[0];
	workerContainer.image = ref("platform-worker");
	workerContainer.env.push(
		{
			name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
			value: `${codexRepository}@${digest}`,
		},
		{ name: "AGENT_INFRA_RUNTIME_IMAGE_DIGEST", value: appDigest },
		{
			name: "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY",
			value: image("agent-runtime-host").repository,
		},
	);
	const web = deploy("agent-infra-web", "web", "web");
	const directorySync = deploy(
		"agent-infra-directory",
		"directory",
		"enterprise-directory-sync",
	);
	const rendered = await save(
		"rendered",
		[worker, api, web, directorySync, ...other]
			.map((doc) =>
				stringify(doc).replace(
					/^( {4}agent-infra\.agora\.io\/template-publication-config: )(.+)$/mu,
					'$1"$2"',
				),
			)
			.join("---\n"),
	);
	const bootstrapFile = files.env.ACK_BOOTSTRAP_INPUTS_FILE;
	const bootstrap = JSON.parse(await readFile(bootstrapFile));
	const workerPath = bootstrap.objects[0].files["configuration.mjs"];
	const workerModule = await readFile(workerPath, "utf8");
	const binding = (imageDigest) =>
		JSON.stringify({ templateId: "codex", imageDigest });
	const apiConfiguration = (imageDigest) =>
		`const publishedTemplates=Object.freeze([${binding(imageDigest)}]);const codex=publishedTemplates[0];
export const apiInput=Object.freeze({templates:[{templateId:codex.templateId,imageDigest:codex.imageDigest,modelBinding:codex}]});
export function authorize(){const descriptor=apiInput.templates[0];return {decisionRef:"fixture:"+descriptor.templateId};}`;
	const workerConfiguration = (imageDigest) =>
		`import { createRequire } from "node:module";
import { join } from "node:path";
const require=createRequire(import.meta.url);
const packageFile=name=>join(process.env.AGENT_INFRA_WORKER_PACKAGE_ROOT ?? "/app/node_modules/@agent-infra",name,"dist/index.mjs");
const models=()=>require(packageFile("model-catalog"));
const runtimeDigest="${appDigest}";if(runtimeDigest!=="${appDigest}")throw Error();
const publishedTemplates=Object.freeze([${binding(imageDigest)}]);
function codexBinding(){
  const record={};
  if(!Object.keys(record).length)return [];
  const binding=publishedTemplates[0];
  if(models().standardTemplateReadinessV1({templateId:binding.templateId,imageDigest:binding.imageDigest,binding,validation:record}).state!=="ready")throw Error();
  return [binding];
}
export function authorize(){
  const descriptor=publishedTemplates[0];
  return {decisionRef:\`fixture:\${descriptor.templateId}\`};
}
${workerModule.replace("policy: {", "get templateModelBindings(){return codexBinding();}, policy: { runtimeAuth: {},")}`;
	await writeFile(workerPath, workerConfiguration(digest));
	await writeFile(
		bootstrapFile,
		JSON.stringify({
			...bootstrap,
			...target,
			objects: [
				...bootstrap.objects,
				{
					kind: "Secret",
					name: "api-config",
					files: {
						"configuration.mjs": await save(
							"api.mjs",
							apiConfiguration(digest),
						),
					},
				},
			],
		}),
	);
	const oldWorker = structuredClone(worker);
	oldWorker.spec.template.spec.containers[0].env.find(
		(e) => e.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
	).value = `${codexRepository}@${activeDigest}`;
	const secret = (name, data) => ({
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace,
			name,
			uid: name,
			resourceVersion: "1",
			labels: { [owner]: target.installationId },
		},
		data,
	});
	const encoded = (value) => Buffer.from(value).toString("base64");
	const now = Date.now();
	const identity = {
		templateId: "codex",
		sourceCommit: target.sourceCommit,
		imageDigest: digest,
		executionId: "measure-1",
		modelId: "model-1",
		configurationRevision: "catalog-2",
		validatedAt: now,
	};
	const receipts = [
		{
			...identity,
			schemaVersion: 1,
			driver: "codex",
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: now + 3_600_000,
		},
		{
			...identity,
			schemaVersion: 3,
			scope: "isolated-template-real-model",
			transport: "paseo-sdk-pod",
			transportEvidence: "original-codex-driver-session",
			validationTarget: target,
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
		},
		{
			scope: "ack-runtime-capacity",
			sourceCommit: identity.sourceCommit,
			imageDigest: digest,
			terminalStatus: "completed",
			completedAt: now,
			modelOperationCount: 1,
			transport: "paseo-sdk-pod",
			replyMatched: true,
			computeInstanceId: "eci-fixture",
		},
	];
	const approval = {
		schemaVersion: 1,
		operation: "11/1",
		installationId: target.installationId,
		namespaceUid: target.namespaceUid,
		sourceCommit: target.sourceCommit,
		targetImageDigest: digest,
		publicationId: "publication-original",
		catalogRevision: "catalog-2",
		executorSource: executor,
		app: { source, run: "22", attempt: "1" },
	};
	const observations = await save("observations", {
		...files.responses,
		[`namespace/${namespace}`]: {
			metadata: {
				name: namespace,
				uid: target.namespaceUid,
				labels: { [owner]: target.installationId },
			},
		},
		"pods,deployments,replicasets/-l": { items: [oldWorker] },
		...Object.fromEntries(
			[oldWorker, api, web, directorySync].map((d) => [
				`deployment/${d.metadata.name}`,
				d,
			]),
		),
		"secret/api-config": secret("api-config", {
			"configuration.mjs": encoded(apiConfiguration(activeDigest)),
		}),
		[`secret/${bootstrap.objects[0].name}`]: secret(bootstrap.objects[0].name, {
			"configuration.mjs": encoded(workerConfiguration(activeDigest)),
		}),
		[`secret/${candidateReceiptName}`]: secret(candidateReceiptName, {
			"receipt.json": encoded(
				JSON.stringify({
					schemaVersion: 1,
					status: "passed",
					architecture: "linux/amd64",
					binding: {
						target,
						imageDigest: digest,
						imageReference: `${codexRepository}@${digest}`,
						activeImage: `${codexRepository}@${activeDigest}`,
						operation: { run: "11", attempt: "1" },
					},
					configurationRevision: "catalog-2",
					modelId: "model-1",
					validUntil: now + 3_600_000,
					files: receipts.map((value) => {
						const bytes = JSON.stringify(value);
						return {
							bytes: encoded(bytes),
							sha256: createHash("sha256").update(bytes).digest("hex"),
						};
					}),
				}),
			),
		}),
	});
	const runPath = ".github/workflows/publish-images.yml";
	const appArtifacts = [
		`published-indexes-${source}-1`,
		`published-platform-indexes-${source}-1`,
	];
	const github = await save("github", {
		responses: {
			"actions/runs/22/attempts/1": {
				id: 22,
				run_attempt: 1,
				status: "completed",
				conclusion: "success",
				path: runPath,
				workflow_id: 7,
				repository: { full_name: githubRepo },
				head_repository: { full_name: githubRepo },
				event: "workflow_dispatch",
				head_branch: "main",
				display_title: `workflow_dispatch | publish-images | main | ${source}`,
			},
			"actions/workflows/publish-images.yml": { id: 7, path: runPath },
			"git/ref/heads/main": {
				ref: "refs/heads/main",
				object: { type: "commit", sha: executor },
			},
			[`compare/${source}...${executor}`]: { status: "ahead" },
			"actions/runs/22/artifacts?per_page=100": [
				{
					artifacts: appArtifacts.map((name) => ({ name, size_in_bytes: 100 })),
				},
			],
		},
		source,
		repository,
		appDigest,
		appImages: Object.values(appImages),
	});
	const actualGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	await save(
		"git",
		`#!/bin/bash
case " $* " in
  *" status --porcelain "*) exit 0 ;;
  *" merge-base --is-ancestor "${executor}" refs/remotes/origin/main "*) exit 0 ;;
esac
exec "${actualGit}" "$@"`,
		0o700,
	);
	await save(
		"helm",
		`#!/bin/bash
case "$1" in
  template) cat "$FIXTURE_RENDERED" ;;
  lint) exit 0 ;;
  *) printf '%s\\n' helm-write >>"$FIXTURE_TRACE"; exit 1 ;;
esac`,
		0o700,
	);
	await save(
		"kubectl",
		`#!/usr/bin/env node
const fs=require("node:fs"), args=process.argv.slice(2), i=args.indexOf("get");
if (args.includes("version")) return console.log(JSON.stringify({serverVersion:{gitVersion:"v1.32.0"}}));
if (args.includes("exec")) {
 const [item]=JSON.parse(args.at(-1));
 if (args.at(-2)!=="check" || item.publicationId!=="publication-original" || item.imageDigest!==process.env.FIXTURE_DIGEST) process.exit(3);
 fs.appendFileSync(process.env.FIXTURE_TRACE,"prepared-check\\n");
 process.exit(4);
}
if(i<0) process.exit(1);
if(args.includes("--ignore-not-found") && args[i+1]==="validatingadmissionpolicy") process.exit(0);
const [kind,name]=args.slice(i+1), responses=JSON.parse(fs.readFileSync(process.env.FIXTURE_OBSERVATIONS));
const result=responses[kind+"/"+name] ?? (kind.includes(",")||kind==="pods"||kind==="sandboxes.agents.x-k8s.io" ? {items:[]} : undefined);
if(!result) process.exit(1);
console.log(JSON.stringify(result));`,
		0o700,
	);
	await save(
		"gh",
		`#!/usr/bin/env node
const fs=require("node:fs"), {join}=require("node:path"), args=process.argv.slice(2);
const f=JSON.parse(fs.readFileSync(process.env.FIXTURE_GITHUB));
if(args[0]==="api"){
 const [,, ...path]=args.at(-1).split("/");
 const result=f.responses[path.slice(1).join("/")];
 if(!result) process.exit(1); return console.log(JSON.stringify(result));
}
const name=args[args.indexOf("--name")+1], dir=args[args.indexOf("--dir")+1], platform=name.includes("-platform-");
fs.mkdirSync(dir);
const names=platform?f.appImages:["agent-runtime-host","agent-runtime-codex","agent-runtime-claude","agent-runtime-opencode","agent-runtime-pi","custom-agent-base"];
fs.writeFileSync(join(dir,platform?"published-platform-indexes.jsonl":"published-indexes.jsonl"),names.map(name=>JSON.stringify({
 name,platform:"linux/amd64",commitSha:f.source,reference:f.repository+"/"+name+":release-"+f.source,
 digest:f.appDigest,indexDigest:f.appDigest,platformDigests:{"linux/amd64":f.appDigest}
})).join("\\n"));`,
		0o700,
	);

	const trace = await save("trace", "");
	const env = {
		...process.env,
		...files.env,
		PATH: `${directory}:${process.env.PATH}`,
		KUBECTL_BIN: join(directory, "kubectl"),
		ACK_NAMESPACE: namespace,
		ACK_RELEASE: release,
		ACK_SOURCE_SHA: source,
		ACK_NETWORKPOLICY_EVIDENCE_FILE: "",
		ACK_IMAGE_CACHE_REQUIRED: "false",
		ACK_IMAGE_MANIFEST: await save("app", platform),
		ACK_RUNTIME_IMAGE_MANIFEST: await save("runtime", runtime),
		ACK_TEMPLATE_IMAGE_MANIFEST: await save("candidate", manifest),
		ACK_TRUSTED_TRIAL_TARGET_FILE: await save("target", target),
		ACK_VALUES_FILE: await save("values", "{}"),
		ACK_KUBECONFIG: await save("kubeconfig", "{}"),
		ACK_EVIDENCE_DIR: directory,
		ACK_4405_CANDIDATE_OPERATION: "11/1",
		ACK_4405_EXECUTOR_SOURCE: executor,
		ACK_4405_RECOVERY_CATALOG_FILE: await save("approval", approval),
		FIXTURE_RENDERED: rendered,
		FIXTURE_TRACE: trace,
		FIXTURE_OBSERVATIONS: observations,
		FIXTURE_GITHUB: github,
		FIXTURE_DIGEST: digest,
	};
	const run = (extra = {}) =>
		spawnSync(
			"bash",
			[
				join(import.meta.dirname, "../deploy/ack/redeploy.sh"),
				"deploy",
				"--codex-trial",
			],
			{ env: { ...env, ...extra }, encoding: "utf8" },
		);
	const ok = run();
	assert.match(ok.stderr, /CODEX_TRIAL_CATALOG_NOT_PREPARED/u);
	assert.equal(await readFile(trace, "utf8"), "prepared-check\n");
	await writeFile(trace, "");
	const bad = run({
		ACK_TEMPLATE_IMAGE_MANIFEST: await save("wrong-candidate", {
			...manifest,
			commitSha: source,
		}),
	});
	assert.match(bad.stderr, /CODEX_TRIAL_CONFIGURATION_BINDING_MISMATCH/u);
	assert.equal(await readFile(trace, "utf8"), "");
	assert.match(
		run({ ACK_4405_EXECUTOR_SOURCE: source }).stderr,
		/approved isolated recovery executor/u,
	);
	assert.equal(await readFile(trace, "utf8"), "");

	const apiConfigPath = join(directory, "api.mjs");
	await writeFile(
		apiConfigPath,
		`export const apiInput={templates:[{templateId:"codex"},{imageDigest:"${digest}"}]};`,
	);
	assert.match(run().stderr, /CODEX_TRIAL_CONFIGURATION_BINDING_MISMATCH/u);
	assert.equal(await readFile(trace, "utf8"), "");

	await writeFile(
		apiConfigPath,
		`${apiConfiguration(digest)}\nconst alias = codex; alias.imageDigest="${activeDigest}";`,
	);
	assert.match(run().stderr, /CODEX_TRIAL_CONFIGURATION_BINDING_MISMATCH/u);
	assert.equal(await readFile(trace, "utf8"), "");

	await writeFile(apiConfigPath, apiConfiguration(digest));
	await writeFile(
		workerPath,
		workerConfiguration(digest).replace(
			'packageFile("model-catalog")',
			'packageFile("unverified-catalog")',
		),
	);
	assert.match(run().stderr, /CODEX_TRIAL_CONFIGURATION_BINDING_MISMATCH/u);
	assert.equal(await readFile(trace, "utf8"), "");
});

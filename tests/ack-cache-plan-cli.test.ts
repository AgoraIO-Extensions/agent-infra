import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(
	new URL("../deploy/ack/cache-plan-cli.ts", import.meta.url),
);

test("cache-plan exposes a manual command with a private output path", () => {
	const result = spawnSync(process.execPath, [entry, "--help"], {
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /--deployment-root.*--env.*--output/u);
});

import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { configurationDataHash } from "../deploy/ack/cache-plan-inventory.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const properties = {
	"platform-amd64": {
		platformApi: "platform-api",
		platformWorker: "platform-worker",
		web: "web",
		enterpriseDirectorySync: "enterprise-directory-sync",
	},
	"templates-amd64": {
		claude: "agent-runtime-claude",
		codex: "agent-runtime-codex",
		opencode: "agent-runtime-opencode",
		pi: "agent-runtime-pi",
	},
	"runtime-host": {
		runtimeHost: "agent-runtime-host",
		customBase: "custom-agent-base",
	},
};
const imageNames = Object.values(properties).flatMap((mapping) =>
	Object.values(mapping),
);
const digest = (name: string) =>
	`sha256:${(imageNames.indexOf(name) + 1).toString(16).repeat(64)}`;
const published = (name: string) =>
	`ghcr.io/agoraio-extensions/agent-infra/${name}`;
const prefix = "synthetic.invalid/agent/images";
const uid = "b0000000-0000-4000-8000-000000000002";
const installation = "b0000000-0000-4000-8000-000000000001";

test("cache-plan binds all Secret bytes and preserves the required production companion", () => {
	const data = {
		"configuration.mjs": "Y29uZmln",
		"template-publication.mjs": "cHVibGljYXRpb24=",
	};
	const first = configurationDataHash(data, true);
	const hidden = configurationDataHash(
		{ ...data, ".fixture": "aGlkZGVu" },
		true,
	);
	assert.equal(first.visible, hidden.visible);
	assert.notEqual(first.complete, hidden.complete);
	assert.throws(
		() =>
			configurationDataHash(
				{ "configuration.mjs": data["configuration.mjs"] },
				true,
			),
		/CACHE_WORKER_CONFIGURATION_CHANGED/u,
	);
	assert.throws(
		() => configurationDataHash({ ...data, "extra.json": "YQ" }, true),
		/CACHE_WORKER_CONFIGURATION_CHANGED/u,
	);
});
const previewProjectors: Record<string, string> = {
	"parent-workload-image-projection.ts":
		'export const parentWorkloadImageProjectionV1 = () => "CACHE_HOST_SYNTHETIC_PROJECTION";',
	"session-demand-images.ts":
		"export const readOnlySessionImageDatabaseUrlV1 = () => '';",
	"session-reserve-adapter.ts":
		"export const createSessionSandboxReserveResourceInputV1 = () => null;",
	"session-workload-adapter.ts":
		"export const sessionSandboxReserveResourcesV1 = () => []; export const hasSessionSandboxIdentityV1 = () => false;",
	"workload-runtime.ts":
		"export const workloadResourceConfigurationHashV1 = () => '';",
};

function fixture(
	t: TestContext,
	renderChart = false,
	{
		p1Scoped = false,
		legacyRenderer = true,
		registerP1Uid = false,
		productionPublication = "off",
		externalWorker = false,
	} = {},
) {
	const workspace = fileURLToPath(new URL("../", import.meta.url));
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "cache-plan-cli-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tools = join(dir, "tools");
	const app = join(dir, "selected-app");
	const deployed = join(dir, "deployment");
	const root = join(deployed, "agent-infra");
	const commandDir = join(dir, "bin");
	const rendered = join(dir, "rendered.json");
	const home = join(dir, "home");
	mkdirSync(tools);
	mkdirSync(commandDir);
	mkdirSync(home);
	mkdirSync(root, { recursive: true });
	const put = (path: string, data: string, mode = 0o600) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data, { mode });
	};
	const json = (path: string, value: unknown) =>
		put(path, JSON.stringify(value));
	const gitEnv = {
		HOME: home,
		PATH: "/usr/bin:/bin:/opt/homebrew/bin",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			env: gitEnv,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const commit = (cwd: string) => {
		git(cwd, "add", "-A");
		git(
			cwd,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"-qm",
			"isolated cache fixture",
		);
		const sha = git(cwd, "rev-parse", "HEAD");
		git(cwd, "update-ref", "refs/remotes/origin/main", sha);
		return sha;
	};
	git(tools, "init", "-q");
	git(deployed, "init", "-q");
	cpSync(join(workspace, "deploy"), join(tools, "deploy"), { recursive: true });
	mkdirSync(join(tools, "packages/config"), { recursive: true });
	const ignored = ["/node_modules"];
	for (const name of readdirSync(join(workspace, "packages")).filter(
		(name) => name !== "config",
	)) {
		symlinkSync(
			join(workspace, "packages", name),
			join(tools, "packages", name),
		);
		ignored.push(`/packages/${name}`);
	}
	put(join(tools, ".gitignore"), `${ignored.join("\n")}\n`);
	put(
		join(tools, "packages/config/tsconfig.base.json"),
		'{"compilerOptions":{"verbatimModuleSyntax":true}}',
	);
	const yaml = createRequire(import.meta.url).resolve("yaml/package.json");
	json(join(tools, "package.json"), {
		type: "module",
		devDependencies: { yaml: JSON.parse(readFileSync(yaml, "utf8")).version },
	});
	for (const [name, source] of Object.entries(previewProjectors))
		put(join(tools, "apps/platform-worker/src", name), source);
	const modules = join(tools, "node_modules");
	mkdirSync(modules);
	for (const name of readdirSync(join(workspace, "node_modules"))) {
		if (name !== "yaml")
			symlinkSync(join(workspace, "node_modules", name), join(modules, name));
	}
	cpSync(dirname(yaml), join(modules, "yaml"), { recursive: true });
	const sha = commit(tools);
	git(tools, "clone", "--shared", tools, app);
	put(
		join(app, "deploy/ack/chart/files/template-publication.mjs"),
		"export const fixture = true;\n",
	);
	const appSha = commit(app);
	const source = { repository, sha: appSha, releaseRun: 1, attempt: 1 };
	const manifests = Object.fromEntries(
		Object.entries(properties).map(([family, roles]) => [
			family,
			{
				schemaVersion: 1,
				platform: "linux/amd64",
				commitSha: appSha,
				images: Object.fromEntries(
					Object.entries(roles).map(([role, name]) => [
						role,
						{ repository: published(name), digest: digest(name) },
					]),
				),
			},
		]),
	);
	const lanePath = (env: string) => join(root, "environments", env);
	const installPath = (env: string) =>
		join(root, ".secrets", env, "material/installation.json");
	const namespace = (env: string) =>
		env === "prod" ? "agent-infra" : `agent-infra-preview-${env}`;
	const hostname = (env: string) => `${env}.fixture.invalid`;
	const ref = (
		env: string,
		name: string,
		scoped = env === "p1" ? p1Scoped : env !== "prod",
	) => `${prefix}${scoped ? `/preview/${env}` : ""}/${name}@${digest(name)}`;
	const workerData = (env: string) => {
		const templates = properties["templates-amd64"];
		const bindings = Object.entries(templates).map(([templateId, name]) => ({
			templateId,
			imageRepository: ref(env, name).split("@")[0],
			imageDigest: digest(name),
		}));
		const role = {
			"configuration.mjs": Buffer.from(
				`const templateModelBindings=${JSON.stringify(bindings)};\n// ${digest("agent-runtime-host")}\nexport const workloadInput={policy:{namespace:${JSON.stringify(namespace(env))}${env === "prod" ? `,skillDeliveryImage:${JSON.stringify(ref(env, "platform-worker"))}` : ""}}};${env === "p1" ? `\nexport const installedNamespaceUid=${JSON.stringify(uid)};` : ""}`,
			).toString("base64"),
			"oidc.json": Buffer.from('{"corporationId":"fixture"}').toString(
				"base64",
			),
		};
		return role;
	};
	for (const env of ["prod", "p1", "p2", "p3", "p4", "p5"]) {
		const ns = namespace(env);
		json(join(lanePath(env), "lane.json"), {
			environment: env,
			namespace: ns,
			release: "agent-infra",
			cluster: { kubeSystemUid: "fixture-system" },
			source,
			productionHosts: [hostname("prod")],
			images: {
				pullPrefix: prefix,
				pullSecret: "fixture-pull",
				releasePullPrefix: `${prefix}/preview/${env}`,
				retainedTemplateReleases: [],
			},
			standardTemplateRegistry: {
				repositories: Object.values(properties["templates-amd64"]).map(
					(name) => `agent/images/${name}`,
				),
				endpoint: "https://synthetic.invalid",
				imageReferencePrefix: "synthetic.invalid",
				authentication: {
					realm: "https://synthetic.invalid/auth",
					service: "registry",
				},
				credentialsSecretRef: { name: "fixture-registry", key: "creds" },
			},
		});
		const installed = {
			schemaVersion: 1,
			environment: env,
			namespace: ns,
			installationId: installation,
		};
		json(
			installPath(env),
			env === "p1" && registerP1Uid
				? installed
				: { ...installed, namespaceUid: uid },
		);
		json(join(root, ".secrets", env, "secrets.json"), { items: {} });
		for (const role of ["api", "worker"]) {
			for (const [name, value] of Object.entries(workerData(env))) {
				let text = Buffer.from(value, "base64").toString("utf8");
				if (env === "p1" && name === "configuration.mjs") {
					text = text
						.replaceAll(
							prefix + (p1Scoped ? "/preview/p1" : ""),
							`${prefix}@@IMAGE_PREVIEW_PATH@@`,
						)
						.replace(
							digest("agent-runtime-host"),
							"@@IMAGE_RUNTIME_HOST_DIGEST@@",
						)
						.replace(uid, "@@AGENT_INFRA_NAMESPACE_UID@@");
				}
				put(join(root, ".secrets", env, "config", role, name), text);
			}
		}
		if (env === "prod" && productionPublication === "pinned") {
			json(
				join(root, ".secrets/prod/config/api/template-validation-codex.json"),
				{
					schemaVersion: 2,
					candidate: {
						templateId: "codex",
						imageDigest: digest("agent-runtime-codex"),
						configurationRevision: "fixture-v2",
					},
					adoption: { target: { installationId: installation } },
				},
			);
		}
		if (renderChart && env === "p2") {
			put(
				join(root, ".secrets", env, "config/worker/worker-network.mjs"),
				"export const fixture = true;",
			);
		}
		if (env !== "prod")
			json(join(lanePath(env), "certificate.json"), {
				ingress: { host: hostname(env) },
				publicOrigin: `https://${hostname(env)}`,
				certificates: [
					{
						name: "fixture-cert",
						secretName: "fixture-cert",
						clusterIssuer: "synthetic",
						dnsNames: [hostname(env)],
					},
				],
			});
		for (const stem of ["values", "values-generic-chart"])
			put(join(root, `${stem}-${env}.yaml`), "{}\n");
		if (renderChart && ["p1", "p2", "p3", "p4", "prod"].includes(env)) {
			json(join(root, `values-generic-chart-${env}.yaml`), {
				configuration: { enabled: env !== "prod" || !externalWorker },
				...(env === "prod" &&
					productionPublication !== "off" && {
						automaticTemplatePublication: {
							enabled: true,
							origin: "https://control.fixture.invalid",
							secretRef: { name: "publication-authority", key: "bindings" },
							...(productionPublication !== "enabled" && {
								publicationIds: { codex: "Codex-next" },
							}),
						},
					}),
				...(env === "p4" && {
					sessionWorkspaceRetention: {
						archiveAfterDays: 7,
						finalDeleteAfterDays: 90,
					},
				}),
			});
		}
	}
	json(join(root, "source.lock.json"), {
		upstream: { repository, sourceSha: appSha, releaseRun: 1, attempt: 1 },
	});
	for (const [name, value] of Object.entries(manifests))
		json(join(root, "releases", `${name}.json`), value);
	const legacyProbe = join(dir, "legacy-renderer-called");
	if (legacyRenderer)
		put(
			join(root, "scripts/render-values.mjs"),
			`import { writeFileSync } from "node:fs";
writeFileSync(process.env.FIXTURE_LEGACY_PROBE, "");
throw new Error("synthetic private renderer rejection");
`,
		);
	const deploymentCommit = commit(deployed);
	if (registerP1Uid) {
		const registered = JSON.parse(readFileSync(installPath("p1"), "utf8"));
		put(
			installPath("p1"),
			`${JSON.stringify({ ...registered, namespaceUid: uid }, null, 2)}\n`,
		);
	}
	const marker = "synthetic-diagnostic-never-publish";
	const calls = join(dir, "calls");
	const collected = join(dir, "collector");
	const imageWorker = (env: string) => ref(env, "platform-worker");
	const stub = `#!${process.execPath}
const assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const env=process.env, args=process.argv.slice(2), binary=path.basename(process.argv[1]);
const send=value=>process.stdout.write(JSON.stringify(value));
fs.appendFileSync(env.FIXTURE_CALLS, JSON.stringify([binary,...args])+"\\n");
const data=JSON.parse(env.FIXTURE_DATA);
const scenario=env.FIXTURE_SCENARIO;
const matches=(...words)=>words.every(word=>args.includes(word));
const configName="agent-infra-worker-configuration";
const markerConfig=()=>JSON.parse(env.FIXTURE_GENERATED).configuration.worker;
const hash=value=>require("node:crypto").createHash("sha256").update(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])))).digest("hex");
const observed=()=>JSON.parse(fs.readFileSync(env.FIXTURE_RENDERED,"utf8"));
if(binary==="helm"){
	if(matches("history"))return send([{revision:4,status:"deployed"}]);
	const lint=matches("lint");
	if(lint&&(!env.FIXTURE_REAL_HELM||data.env!=="prod"))return;
	assert.equal(args[args.indexOf("--namespace")+1],data.history);
	const values=args.filter((_,i)=>args[i-1]==="-f");
	assert.equal(values.length,data.env==="prod"?3:4);
	assert.ok(values.every(file=>(fs.statSync(file).mode&0o777)===0o600));
	if(data.history!==data.namespace)assert.ok(args.includes("workloadNamespace="+data.namespace));
	if(data.env==="prod"){
		const chart=args[lint?1:2];
		assert.ok(chart.includes("/cache-plan-") && chart.endsWith("/chart"));
		const publication=path.join(path.dirname(values[2]),"publication.json");
		assert.equal(fs.statSync(publication).mode&0o777,0o600);
		if(env.AGENT_INFRA_RELEASE_FILE)assert.deepEqual(fs.readFileSync(publication),fs.readFileSync(env.AGENT_INFRA_RELEASE_FILE));
		const selected=JSON.parse(fs.readFileSync(publication));
		assert.equal(selected.source.sha,data.appSha);
		const computed=JSON.parse(fs.readFileSync(values[2]));
		assert.deepEqual(computed.deploymentRelease,selected);
		assert.equal(computed.images.worker,data.worker);
	}
	if(data.env!=="prod") {
		assert.equal(args[2],env.AGENT_INFRA_CHART_DIR);
		assert.equal(JSON.parse(fs.readFileSync(values.at(-1))).ingress.host,data.host);
	}
	if(data.env==="p1") {
		const computed=JSON.parse(fs.readFileSync(values[2]));
		assert.equal(computed.images.worker,data.worker);
		assert.deepEqual(computed.configuration.worker,markerConfig());
		assert.equal(computed.deploymentRelease.source.previewSlot,data.releaseSlot);
	}
	let docs=data.documents;
	let secret={apiVersion:"v1",kind:"Secret",metadata:{name:configName,namespace:data.namespace},type:"Opaque",data:markerConfig()};
	if(env.FIXTURE_REAL_HELM){
		const helm=require("node:child_process").spawnSync(env.FIXTURE_REAL_HELM,args,{encoding:"utf8",maxBuffer:8_000_000});
		if(helm.status!==0){fs.writeFileSync(env.FIXTURE_RENDERED+".error",helm.stderr+helm.stdout);process.exit(91)}
		if(lint)return;
		const parsed=require(env.FIXTURE_YAML).parseAllDocuments(helm.stdout).map(doc=>doc.toJSON()).filter(Boolean);
		const worker=parsed.find(row=>row.kind==="Deployment"&&row.metadata.name==="agent-infra-worker");
		const volume=worker.spec.template.spec.volumes.find(item=>item.name==="worker-configuration");
		const renderedSecret=parsed.find(row=>row.kind==="Secret"&&row.metadata.name===volume.secret.secretName);
		if(data.env==="prod"&&data.externalWorker){
			assert.equal(volume.secret.secretName,configName);
			assert.equal(renderedSecret,undefined);
			assert.ok(worker.spec.template.spec.containers.every(c=>!c.volumeMounts?.some(m=>m.subPath==="template-publication.mjs")));
			if(scenario==="external-with-companion")
				secret.data["template-publication.mjs"]=Buffer.from("export const fixture = true;\\n").toString("base64");
			if(scenario==="external-extra-file")
				secret.data["unexpected.json"]=Buffer.from("{}").toString("base64");
			docs=[worker,...docs.slice(1)];
		}else{
			assert.ok(renderedSecret);
			secret=renderedSecret;
			const generated=JSON.parse(fs.readFileSync(values[2])).configuration.worker;
			assert.equal(hash(secret.data)===hash(generated),["p1","p3"].includes(data.env),"expected rendered data variance");
			if(data.env==="prod"){
				const publication="template-publication.mjs";
				assert.equal(Object.hasOwn(secret.data,publication),data.productionPublication!=="off");
				if(data.productionPublication==="pinned")
					assert.match(Buffer.from(secret.data["configuration.mjs"],"base64").toString(),/Codex-next/);
				if(scenario==="private-release-drift")fs.appendFileSync(path.join(path.dirname(values[2]),"publication.json"),"\\n");
				if(scenario==="locked-release-drift")fs.appendFileSync(path.join(path.dirname(data.laneFile),"../../source.lock.json"),"\\n");
			}
			docs=[worker,...docs.slice(1),secret];
		}
		if(scenario==="missing-secret")docs.pop();
		if(scenario==="wrong-secret-namespace")docs[docs.length-1]={...secret,metadata:{...secret.metadata,namespace:"foreign-fixture"}};
		if(scenario==="duplicate-secret")docs.push(secret);
		if(scenario==="duplicate-mount"){
			const container=worker.spec.template.spec.containers.find(item=>item.name==="platform-worker");
			container.volumeMounts.push(container.volumeMounts.find(mount=>mount.mountPath==="/var/run/agent-infra/deployment"));
		}
	}
	fs.writeFileSync(env.FIXTURE_RENDERED,JSON.stringify({worker:docs[0],secret}));
	return process.stdout.write(docs.map(JSON.stringify).join("\\n---\\n"));
}
assert.equal(args[1],env.AGENT_INFRA_KUBECONFIG);
if(matches("version"))return send({serverVersion:{gitVersion:"v1.36.1"}});
if(matches("get","namespace")){
	const system=matches("kube-system");
	return send({metadata:{uid:system?(scenario==="wrong-cluster"?"other":"fixture-system"):(scenario==="wrong-namespace-uid"?"foreign-uid":data.uid),
		labels:{"agent-infra.agora.io/environment":data.env,"agent-infra.agora.io/bootstrap-id":data.installation,"kubernetes.io/metadata.name":data.namespace}}});
}
if(matches("get","ingress"))return send({kind:"Ingress",metadata:{name:"web",namespace:data.namespace,uid:"ingress",resourceVersion:"1",
	annotations:{"meta.helm.sh/release-name":"agent-infra","meta.helm.sh/release-namespace":data.history}},spec:{rules:[{host:data.host}]}});
if(matches("get","nodes")){
	const logged=fs.readFileSync(env.FIXTURE_CALLS,"utf8");
	if(scenario==="output-race"&&logged.includes('"delete"'))fs.writeFileSync(env.FIXTURE_OUTPUT,"preexisting evidence");
	return send({items:[{metadata:{name:"fixture",uid:scenario==="node-drift"&&logged.includes('"delete"')?"new-node":"old-node",
	labels:{type:"ecs","kubernetes.io/arch":"amd64","node.kubernetes.io/instance-type":"ecs.fixture"}},spec:{}}]});
}
if(args.includes("get")&&(args.includes("secret")||args.includes("secrets"))){
	process.stderr.write("Forbidden: fixture grants no host Secret reads\\n");
	process.exit(87);
}
if(matches("create")){
	const pod=JSON.parse(fs.readFileSync(0,"utf8"));
	assert.equal(pod.metadata.namespace,data.namespace);
	assert.equal(pod.spec.automountServiceAccountToken,false);
	assert.equal(pod.spec.containers[0].resources.limits.memory,"1Gi");
	pod.metadata.uid="collector-uid";
	fs.writeFileSync(env.FIXTURE_COLLECTOR,JSON.stringify(pod));
	return send(pod);
}
if(matches("delete")){
	const input=JSON.parse(fs.readFileSync(0,"utf8"));
	assert.equal(input.preconditions.uid,"collector-uid");
	if (scenario==="cleanup-failure")process.exit(8);
	return send({});
}
if(matches("exec")){
	assert.notEqual(args[args.indexOf("exec")+2],"live-worker");
	const {program,request}=JSON.parse(fs.readFileSync(0,"utf8"));
	assert.match(program.code,/CACHE_HOST_SYNTHETIC_PROJECTION/);
	assert.ok(program.externals.includes("@agent-infra/platform-store"));
	if(env.FIXTURE_REAL_HELM&&!data.externalWorker)assert.equal(request.workerConfigurationHash,hash(observed().secret.data));
	if (data.externalWorker || (scenario === "success" && (data.env === "p1" || data.env === "p3")) || scenario.startsWith("mounted-drift-")) {
		if(!data.externalWorker)assert.equal(request.workerConfigurationHash, hash(observed().secret.data));
		const drift = scenario === "mounted-drift-before" ? "CONFIGURATION_FILES"
			: scenario === "mounted-drift-after" ? "FINAL_CONFIGURATION" : undefined;
		return require(env.FIXTURE_NATIVE_MOUNT_TEST).sampleMountedInventory({
			program, request, drift, data: observed().secret.data, directory: path.join(path.dirname(env.FIXTURE_OUTPUT), "native"),
		}).then(({ stage, normal }) => {
			if (normal) return send(normal);
			const detail = JSON.stringify({ stage, errorType: "Error", code: "UNRECOGNIZED" });
			process.stderr.write("CACHE_NORMAL_DETAIL " + detail + "\\nCACHE_NORMAL_ENUMERATION_UNAVAILABLE\\n");
			process.exitCode = 1;
		}).catch(error => {
			fs.writeFileSync(env.FIXTURE_RENDERED + ".error", error.stack);
			process.exitCode = 99;
		});
	}
	if(scenario==="release-drift"&&!fs.existsSync(env.FIXTURE_COLLECTOR+".changed")){
		fs.writeFileSync(env.FIXTURE_COLLECTOR+".changed","");
		fs.appendFileSync(env.AGENT_INFRA_RELEASE_FILE,"\\n");
	}
	if(scenario==="partial"){
		process.stderr.write(${JSON.stringify(marker)}+"\\nCACHE_NORMAL_DIAGNOSTIC_INVENTORY_DATABASE_SCHEMA\\nCACHE_NORMAL_ENUMERATION_UNAVAILABLE\\n");
		process.exit(1);
	}
	if(scenario==="config-drift"&&!fs.existsSync(env.FIXTURE_COLLECTOR+".changed")){
		fs.writeFileSync(env.FIXTURE_COLLECTOR+".changed","");
		fs.appendFileSync(data.laneFile,"\\n");
	}
	return send({kind:"normal-consumption-inventory-v1",status:"complete",enumerationComplete:true,truncated:false,
		context:request.context,workerConfigurationHash:request.workerConfigurationHash,consumers:[],
		scope:["session","custom","snapshot","reserve","retained"].map(kind=>({kind,status:"disabled",evidenceHash:"a".repeat(64)})),
		coverage:{controllerUids:[],podUids:[]}});
}
const worker=observed().worker;
const running={kind:"Pod",metadata:{name:"live-worker",namespace:data.namespace,uid:"worker",resourceVersion:"1",ownerReferences:[{uid:"worker-deployment",controller:true}]},
	spec:worker.spec.template.spec,status:{phase:"Running",containerStatuses:[{name:"platform-worker",ready:true,imageID:data.worker}]}};
if(matches("get","pods"))return send({items:[running]});
if(matches("get","deployments,statefulsets,daemonsets,jobs,cronjobs,replicasets,pods"))
	return send({items:[running,{...worker,metadata:{...worker.metadata,namespace:data.namespace,uid:"worker-deployment",resourceVersion:"1"}}]});
if(matches("get","pod","live-worker")){
	if(scenario==="worker-rv-drift")running.metadata.resourceVersion="2";
	return send(running);
}
if(matches("get","pod")){
	const pod=JSON.parse(fs.readFileSync(env.FIXTURE_COLLECTOR));
	return send({...pod,status:{phase:"Running",containerStatuses:[{ready:true}]}});
}
process.exit(98);
`;
	for (const name of ["helm", "kubectl"])
		put(join(commandDir, name), stub, 0o700);
	function run(
		env: string,
		{
			scenario = "success",
			split = false,
			extra = [],
			changes = {},
			explicitPublication = false,
			releaseSlot = env === "p1"
				? p1Scoped
					? "p1"
					: undefined
				: env === "prod"
					? undefined
					: env,
		}: {
			scenario?: string;
			split?: boolean;
			extra?: string[];
			changes?: Record<string, string>;
			explicitPublication?: boolean;
			releaseSlot?: string;
		} = {},
	) {
		const ns = namespace(env);
		const host = hostname(env);
		const target = join(dir, "plan.json");
		rmSync(target, { force: true });
		rmSync(calls, { force: true });
		rmSync(legacyProbe, { force: true });
		rmSync(collected, { force: true });
		rmSync(`${collected}.changed`, { force: true });
		rmSync(`${rendered}.error`, { force: true });
		const documents = [
			{
				kind: "Deployment",
				metadata: { name: "agent-infra-worker", namespace: ns },
				spec: {
					template: {
						metadata: {},
						spec: {
							nodeSelector: { type: "ecs" },
							containers: [
								{
									name: "platform-worker",
									image: imageWorker(env),
									env: [
										{
											name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
											value: "file:///app/dist/deployment.mjs",
										},
									],
									volumeMounts: [
										{
											name: "worker-configuration",
											readOnly: true,
											mountPath: "/var/run/agent-infra/deployment",
										},
										{
											name: "worker-configuration",
											readOnly: true,
											mountPath: "/app/dist/configuration.mjs",
											subPath: "configuration.mjs",
										},
									],
								},
							],
							volumes: [
								{
									name: "worker-configuration",
									secret: { secretName: "agent-infra-worker-configuration" },
								},
							],
						},
					},
				},
			},
			{
				kind: "Ingress",
				metadata: { name: "web", namespace: ns },
				spec: { rules: [{ host }] },
			},
			...imageNames
				.filter((name) => name !== "platform-worker")
				.map((name, i) => ({
					kind: "Pod",
					metadata: { name: `declared-${i}`, namespace: ns },
					spec: {
						nodeSelector: { type: "ecs" },
						containers: [{ name: "main", image: ref(env, name) }],
					},
				})),
		];
		const releasePath = join(dir, "runtime.json");
		if (releaseSlot || explicitPublication)
			put(
				releasePath,
				JSON.stringify(
					{
						source: {
							...source,
							...(releaseSlot && { previewSlot: releaseSlot }),
						},
						manifests,
					},
					null,
					2,
				) + "\n",
			);
		const result = spawnSync(
			process.execPath,
			[
				join(tools, "deploy/ack/cache-plan-cli.ts"),
				"--deployment-root",
				root,
				"--deployment-commit",
				deploymentCommit,
				"--env",
				env,
				"--output",
				target,
				...extra,
			],
			{
				encoding: "utf8",
				timeout: externalWorker ? 120_000 : 30_000,
				env: {
					HOME: home,
					PATH: `${commandDir}:${gitEnv.PATH}`,
					AGENT_INFRA_KUBECONFIG: join(dir, "synthetic-config"),
					AGENT_INFRA_CHART_DIR: join(tools, "deploy/ack/chart"),
					AGENT_INFRA_SOURCE_WORKTREE: app,
					AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: sha,
					...((releaseSlot || explicitPublication) && {
						AGENT_INFRA_RELEASE_FILE: releasePath,
					}),
					...(split && {
						AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
					}),
					GITHUB_REPOSITORY: repository,
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_SHA: sha,
					GITHUB_WORKSPACE: tools,
					FIXTURE_CALLS: calls,
					FIXTURE_LEGACY_PROBE: legacyProbe,
					FIXTURE_COLLECTOR: collected,
					FIXTURE_RENDERED: rendered,
					...(renderChart && {
						FIXTURE_REAL_HELM: execFileSync("which", ["helm"], {
							encoding: "utf8",
						}).trim(),
						FIXTURE_YAML: createRequire(import.meta.url).resolve("yaml"),
					}),
					FIXTURE_NATIVE_MOUNT_TEST: join(
						workspace,
						"tests/support/cache-plan-mounted-inventory.cjs",
					),
					FIXTURE_OUTPUT: target,
					FIXTURE_SCENARIO: scenario,
					FIXTURE_GENERATED: JSON.stringify({
						images: { worker: imageWorker(env) },
						configuration: { worker: workerData(env) },
					}),
					FIXTURE_DATA: JSON.stringify({
						env,
						host,
						namespace: ns,
						history: split ? "agent-infra-helm-history" : ns,
						uid,
						installation,
						worker: imageWorker(env),
						releaseSlot,
						productionPublication,
						externalWorker: env === "prod" && externalWorker,
						appSha,
						documents,
						laneFile: join(lanePath(env), "lane.json"),
					}),
					...changes,
				},
			},
		);
		assert.ifError(result.error);
		return {
			...result,
			fixtureError: existsSync(`${rendered}.error`)
				? readFileSync(`${rendered}.error`, "utf8")
				: "",
			target,
			legacyRan: existsSync(legacyProbe),
			readCalls: () =>
				existsSync(calls)
					? readFileSync(calls, "utf8")
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line) as string[])
					: [],
		};
	}
	return { run, root, app, tools };
}

test("cache-plan renders historical p1 inputs when the deployment renderer is absent", (t) => {
	const { run } = fixture(t, true, {
		legacyRenderer: false,
		registerP1Uid: true,
	});
	assertP1Plan(run("p1"), false);
	const replacement = run("p1", { scenario: "wrong-namespace-uid" });
	assert.equal(replacement.status, 1);
	assert.equal(replacement.stderr, "CACHE_TARGET_MISMATCH\n");
	assert.ok(replacement.readCalls().every((call) => !call.includes("create")));
	assert.equal(existsSync(replacement.target), false);
});

test("cache-plan renders explicit p1 publication without executing the deployment renderer", (t) => {
	const { run } = fixture(t, true, { p1Scoped: true });
	assertP1Plan(run("p1"), true);
	const foreign = run("p1", { releaseSlot: "p2" });
	assert.equal(foreign.status, 1);
	assert.equal(foreign.stderr, "CACHE_RELEASE_PROVENANCE_MISMATCH\n");
	assert.deepEqual(foreign.readCalls(), []);
	assert.equal(foreign.legacyRan, false);
	assert.equal(existsSync(foreign.target), false);
	const drift = run("p1", { scenario: "release-drift" });
	assert.equal(drift.status, 1);
	assert.equal(drift.stderr, "CACHE_RELEASE_CHANGED\n");
	assert.equal(drift.legacyRan, false);
	assert.equal(existsSync(drift.target), false);
	assertNoSecretReads(drift.readCalls());
	assert.equal(
		drift.readCalls().filter((call) => call.includes("exec")).length,
		2,
	);
	assert.equal(
		drift.readCalls().filter((call) => call.includes("delete")).length,
		1,
	);
});

function assertP1Plan(
	result: ReturnType<ReturnType<typeof fixture>["run"]>,
	scoped: boolean,
) {
	assert.equal(result.legacyRan, false, "deployment renderer ran");
	assert.equal(result.status, 0, `${result.stderr} ${result.fixtureError}`);
	const plan = JSON.parse(readFileSync(result.target, "utf8"));
	const image = `${prefix}${scoped ? "/preview/p1" : ""}/platform-worker@${digest("platform-worker")}`;
	assert.ok(
		plan.consumers.some((entry: { images: string[] }) =>
			entry.images.includes(image),
		),
	);
	assert.equal(plan.context.namespace, "agent-infra-preview-p1");
	assert.equal(plan.context.namespaceUid, uid);
	assert.equal(JSON.parse(result.stdout).planHash, plan.planHash);
	const calls = result.readCalls();
	assertNoSecretReads(calls);
	for (const [verb, count] of [
		["create", 1],
		["exec", 2],
		["delete", 1],
	] as const)
		assert.equal(calls.filter((call) => call.includes(verb)).length, count);
}

test("cache-plan binds the complete Worker configuration from the real preview chart", (t) => {
	const { run } = fixture(t, true);
	for (const env of ["p2", "p3", "p4"]) {
		const result = run(env);
		assert.equal(
			result.status,
			0,
			`${env}: ${result.stderr} ${result.fixtureError}`,
		);
		const calls = result.readCalls();
		assertNoSecretReads(calls);
		assert.equal(calls.filter((call) => call.includes("exec")).length, 2);
	}
	for (const scenario of [
		"missing-secret",
		"wrong-secret-namespace",
		"duplicate-secret",
		"duplicate-mount",
	]) {
		const result = run("p2", { scenario });
		assert.equal(result.status, 1, scenario);
		assert.equal(
			result.stderr,
			"CACHE_WORKER_CONFIGURATION_CHANGED\n",
			scenario,
		);
		const calls = result.readCalls();
		assertNoSecretReads(calls);
		assert.ok(
			calls.every(
				(call) =>
					!["create", "exec", "delete"].some((verb) => call.includes(verb)),
			),
			scenario,
		);
		assert.equal(existsSync(result.target), false, scenario);
	}
});

test("cache-plan rejects projected configuration drift before and after sampling and cleans up the collector", (t) => {
	const { run } = fixture(t, true);
	for (const [env, scenario, stage] of [
		["p2", "mounted-drift-before", "CONFIGURATION_FILES"],
		["p4", "mounted-drift-after", "FINAL_CONFIGURATION"],
	]) {
		const result = run(env, { scenario, extra: ["--diagnostics"] });
		assert.equal(result.status, 1, result.fixtureError);
		assert.ok(
			result.stderr.includes(`CACHE_NORMAL_DETAIL {"stage":"${stage}"`),
			`${result.stderr} ${result.fixtureError}`,
		);
		assert.match(result.stderr, /CACHE_NORMAL_ENUMERATION_UNAVAILABLE/u);
		assert.equal(result.stdout, "");
		assert.ok(!existsSync(result.target));
		const calls = result.readCalls();
		assertNoSecretReads(calls);
		for (const verb of ["create", "exec", "delete"])
			assert.equal(calls.filter((call) => call.includes(verb)).length, 1, verb);
	}
});

function assertNoSecretReads(calls: string[][]) {
	assert.equal(
		calls.filter(
			(call) =>
				call[0] === "kubectl" &&
				call.includes("get") &&
				(call.includes("secret") || call.includes("secrets")),
		).length,
		0,
		"the host does not require Secret GET",
	);
}

test("cache-plan publishes a private plan using the fixed App and isolated collector on production and each preview", (t) => {
	const { run } = fixture(t);
	for (const [env, split] of [
		["p1", false],
		["p2", false],
		["p3", false],
		["p4", false],
		["p5", false],
		["prod", false],
		["prod", true],
	] as const) {
		const result = run(env, { split });
		assertNoSecretReads(result.readCalls());
		assert.equal(
			result.status,
			0,
			`${env} ${result.stderr} ${JSON.stringify(result.readCalls().map((call) => call.slice(0, 5)))}`,
		);
		const plan = JSON.parse(readFileSync(result.target, "utf8"));
		assert.equal(plan.ecs.images.length, imageNames.length);
		assert.equal(statSync(result.target).mode & 0o777, 0o600);
		assert.equal(JSON.parse(result.stdout).planHash, plan.planHash);
		const calls = result.readCalls();
		assert.equal(calls.filter((call) => call.includes("create")).length, 1);
		assert.equal(calls.filter((call) => call.includes("exec")).length, 2);
		assert.equal(calls.filter((call) => call.includes("delete")).length, 1);
		assert.equal(
			calls.filter((call) => call.includes("history")).length,
			split ? 2 : 0,
		);
	}
});

test("cache-plan stops before collection on source or target mismatch and after drift or cleanup failure", (t) => {
	const { run } = fixture(t);
	const wrongApp = run("p1", {
		changes: { AGENT_INFRA_SOURCE_WORKTREE: "/fixture/missing" },
	});
	assert.equal(wrongApp.status, 1);
	assert.deepEqual(wrongApp.readCalls(), []);
	const wrongCluster = run("p1", { scenario: "wrong-cluster" });
	assert.equal(wrongCluster.stderr, "CACHE_TARGET_MISMATCH\n");
	assert.ok(wrongCluster.readCalls().every((call) => !call.includes("create")));
	const raced = run("p1", { scenario: "output-race" });
	assert.equal(raced.status, 1);
	assert.equal(raced.stderr, "CACHE_OUTPUT_EXISTS\n");
	assert.equal(readFileSync(raced.target, "utf8"), "preexisting evidence");
	assert.equal(
		raced.readCalls().filter((call) => call.includes("delete")).length,
		1,
	);
	for (const [scenario, expected] of [
		["partial", "CACHE_NORMAL_ENUMERATION_UNAVAILABLE"],
		["node-drift", "CACHE_NODE_IDENTITY_CHANGED"],
		["cleanup-failure", "CACHE_COMMAND_FAILED"],
		["worker-rv-drift", "CACHE_WORKER_CHANGED"],
		["config-drift", "CACHE_CONFIGURATION_NOT_FROZEN"],
	]) {
		const failure = run("p1", { scenario, extra: ["--diagnostics"] });
		assert.equal(failure.status, 1, failure.stderr);
		assert.ok(!existsSync(failure.target));
		assert.match(failure.stderr, new RegExp(expected));
		assert.doesNotMatch(failure.stderr, /synthetic-diagnostic-never-publish/u);
		assertNoSecretReads(failure.readCalls());
		if (scenario === "worker-rv-drift")
			assert.ok(failure.readCalls().every((call) => !call.includes("exec")));
		assert.equal(
			failure.readCalls().filter((call) => call.includes("delete")).length,
			1,
		);
	}
});

test("the production CLI renders the selected App with real Helm across both histories and release inputs", async (t) => {
	for (const productionPublication of ["off", "enabled", "pinned"]) {
		await t.test(productionPublication, (t) => {
			const { run } = fixture(t, true, {
				productionPublication,
				legacyRenderer: productionPublication !== "off",
			});
			for (const split of [false, true]) {
				for (const explicitPublication of [false, true]) {
					const result = run("prod", { split, explicitPublication });
					assert.equal(
						result.status,
						0,
						`${split}/${explicitPublication}: ${result.stderr} ${result.fixtureError}`,
					);
					assert.equal(result.legacyRan, false);
					const calls = result.readCalls();
					assertNoSecretReads(calls);
					assert.equal(
						calls.filter((args) => args.includes("history")).length,
						split ? 2 : 0,
					);
					const template = calls.find(
						(args) => args[0] === "helm" && args[1] === "template",
					);
					assert.ok(template);
					assert.equal(
						existsSync(dirname(template[3]!)),
						false,
						"private rendering stage must be removed",
					);
					assert.equal(statSync(result.target).mode & 0o777, 0o600);
				}
			}
		});
	}
});

test("production planning stops on release, tool, App or mounted-data drift and absent adoption", (t) => {
	const { run, tools, app } = fixture(t, true, {
		productionPublication: "pinned",
	});
	for (const [scenario, expected] of [
		["release-drift", "CACHE_RELEASE_CHANGED"],
		["private-release-drift", "CACHE_RELEASE_CHANGED"],
		["missing-secret", "CACHE_WORKER_CONFIGURATION_CHANGED"],
		["wrong-secret-namespace", "CACHE_WORKER_CONFIGURATION_CHANGED"],
		["mounted-drift-before", "CACHE_NORMAL_ENUMERATION_UNAVAILABLE"],
	]) {
		const result = run("prod", { scenario, explicitPublication: true });
		assert.equal(result.status, 1, scenario);
		assert.match(result.stderr, new RegExp(expected));
		assert.ok(!existsSync(result.target));
		assert.equal(result.legacyRan, false);
		assertNoSecretReads(result.readCalls());
	}
	for (const [changes, error] of [
		[
			{ AGENT_INFRA_SOURCE_WORKTREE: tools },
			"CACHE_WORKER_PROJECTION_UNVERIFIED",
		],
		[
			{ AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: "d".repeat(40) },
			"CACHE_PRODUCER_SOURCE_INVALID",
		],
		[
			{
				AGENT_INFRA_EVALUATION_RENDERER_MODULE: join(
					app,
					"deploy/ack/production-evaluation-input.ts",
				),
			},
			"DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID",
		],
	] as const) {
		const result = run("prod", { changes });
		assert.equal(result.status, 1);
		assert.equal(result.stderr, error + "\n");
		assert.ok(result.readCalls().every((args) => !args.includes("create")));
		assert.ok(!existsSync(result.target));
		assert.equal(result.legacyRan, false);
	}
	const unavailable = fixture(t, true, {
		productionPublication: "missing-adoption",
	}).run("prod");
	assert.equal(unavailable.status, 1);
	assert.match(
		unavailable.fixtureError,
		/needs the current API validation receipt/u,
	);
	assert.ok(unavailable.readCalls().every((args) => !args.includes("create")));
	assert.equal(unavailable.legacyRan, false);
	const changed = run("prod", { scenario: "locked-release-drift" });
	assert.equal(changed.status, 1);
	assert.equal(changed.stderr, "CACHE_CONFIGURATION_NOT_FROZEN\n");
	assert.ok(changed.readCalls().every((args) => !args.includes("create")));
	assert.ok(!existsSync(changed.target));
});

test("the native collector binds the full old external Worker mount in both production histories", (t) => {
	const { run } = fixture(t, true, { externalWorker: true });
	for (const split of [false, true]) {
		const result = run("prod", { split, extra: ["--diagnostics"] });
		assert.equal(
			result.status,
			0,
			`${split}: ${result.stderr} ${result.fixtureError}`,
		);
		assert.equal(result.legacyRan, false);
		assert.ok(existsSync(result.target));
		const calls = result.readCalls();
		assertNoSecretReads(calls);
		assert.equal(calls.filter((args) => args.includes("exec")).length, 2);
		assert.equal(calls.filter((args) => args.includes("delete")).length, 1);
		assert.equal(
			calls.filter((args) => args.includes("history")).length,
			split ? 2 : 0,
		);
	}
	const explicit = run("prod", {
		explicitPublication: true,
		scenario: "external-with-companion",
	});
	assert.equal(
		explicit.status,
		0,
		`${explicit.stderr} ${explicit.fixtureError}`,
	);
	assert.equal(explicit.legacyRan, false);
	assert.equal(
		explicit.readCalls().filter((args) => args.includes("exec")).length,
		2,
	);

	for (const [explicitPublication, scenario] of [
		[false, "external-extra-file"],
		[true, "success"],
	] as const) {
		const mismatch = run("prod", {
			explicitPublication,
			scenario,
			extra: ["--diagnostics"],
		});
		assert.equal(mismatch.status, 1, mismatch.fixtureError);
		assert.match(mismatch.stderr, /CACHE_NORMAL_ENUMERATION_UNAVAILABLE/u);
		assertNoSecretReads(mismatch.readCalls());
		assert.equal(
			mismatch.readCalls().filter((args) => args.includes("exec")).length,
			1,
		);
		assert.equal(
			mismatch.readCalls().filter((args) => args.includes("delete")).length,
			1,
		);
		assert.equal(mismatch.legacyRan, false);
		assert.ok(!existsSync(mismatch.target));
	}
});

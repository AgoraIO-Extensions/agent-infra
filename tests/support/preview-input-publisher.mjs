import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { piCheckpointSqlKey } from "../../deploy/ack/pi-checkpoint-readonly.ts";
import {
	encodePreviewConfigurationPackage,
	previewConfigurationPackageBinding,
} from "../../deploy/ack/preview-configuration-package.ts";
import { packInputs } from "../../deploy/ack/preview-deployment-inputs.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const b64 = (value) => Buffer.from(value).toString("base64");
export const fixtureNamespaceUid = "12345678-1234-1234-1234-123456789abc";
export const fixtureClusterUid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

export function inputs(t, slots = ["p1"]) {
	const dir = mkdtempSync(join(tmpdir(), "preview-package-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "uploadpack.allowFilter", "true");
	const file = (path) => join(dir, "agent-infra", path);
	for (const path of [
		"deploy.sh",
		"values.schema.json",
		".secrets/prod/material/example",
		...slots.flatMap((slot) => [
			`values-${slot}.yaml`,
			`values-generic-chart-${slot}.yaml`,
			`environments/${slot}/lane.json`,
			`.secrets/${slot}/secrets.json`,
			`.secrets/${slot}/material/example`,
		]),
	]) {
		mkdirSync(dirname(file(path)), { recursive: true });
		const lane = /^environments\/(p[1-5])\/lane\.json$/.exec(path);
		writeFileSync(
			file(path),
			lane
				? JSON.stringify({
						environment: lane[1],
						namespace: "agent-infra-preview-" + lane[1],
						images: {
							pullPrefix: "registry.example/project/agent-infra",
							releasePullPrefix:
								"registry.example/project/agent-infra/preview/" + lane[1],
						},
					})
				: path,
		);
	}
	for (const slot of slots)
		symlinkSync("material/example", file(`.secrets/${slot}/same-material`));
	const commit = () => {
		git("add", "-f", "agent-infra");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=f@example.invalid",
			"commit",
			"-qm",
			"fixture",
		);
		return git("rev-parse", "HEAD");
	};
	return { dir, file, commit };
}

export function publisher(t, slot, command) {
	const fixture = inputs(t, [...new Set(["p1", "p2", slot])]);
	const { dir, file } = fixture;
	const originalCommit = fixture.commit;
	const requests = join(dir, "git-requests");
	const kubeRequests = join(dir, "kube-requests");
	if (slot !== "p1") {
		const installation = {
			schemaVersion: 1,
			namespace: `agent-infra-preview-${slot}`,
			installationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
		};
		const clusterUid = fixtureClusterUid;
		const laneFile = file(`environments/${slot}/lane.json`);
		const lane = JSON.parse(readFileSync(laneFile));
		writeFileSync(
			laneFile,
			JSON.stringify({ ...lane, cluster: { kubeSystemUid: clusterUid } }),
		);
		writeFileSync(
			file(`environments/${slot}/certificate.json`),
			JSON.stringify({
				publicOrigin: `https://${slot}.example.test`,
				ingress: { host: `${slot}.example.test`, tlsSecret: "platform-tls" },
			}),
		);
		writeFileSync(
			file(`.secrets/${slot}/evidence.json`),
			JSON.stringify({
				schemaVersion: 1,
				kind: "agent-infra-networkpolicy-enforcement-evidence",
				cluster: { kubeSystemNamespaceUid: clusterUid, clusterId: "fixture" },
				namespace: {
					name: installation.namespace,
					uid: installation.installationId,
					...(slot === "p3" && {
						platformAgentAdmissionSha256: "a".repeat(64),
					}),
				},
				enforcer: {
					runtime: "eci",
					component: "poseidon",
					version: "unobservable",
				},
				placement: {
					architecture: "amd64",
					legacyUnplaced: "reject",
					selectorSha256: "1".repeat(64),
				},
				nodes: [],
				probes: [],
				networkPolicy: { templateSha256: {} },
				observedAt: new Date(Date.now() - 60_000).toISOString(),
				expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
			}),
		);
		writeFileSync(
			file(`.secrets/${slot}/material/installation.json`),
			JSON.stringify({ ...installation, environment: slot }),
		);
		writeFileSync(
			file(`environments/${slot}/deploy-materials.json`),
			JSON.stringify({
				...installation,
				slot,
				version: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
				files: {
					"material/relay-key": "text",
					"material/file-signing.pem": "pem",
					"material/skill-signer.pem": "pem",
					"material/oidc-client-secret": "text",
				},
			}),
		);
		writeFileSync(
			file(`.secrets/${slot}/secrets.json`),
			JSON.stringify({
				items: { oidc: { keys: { secret: "material/oidc-client-secret" } } },
			}),
		);
	}
	const bin = join(dir, "fake-bin");
	mkdirSync(bin);
	const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	const remote = "ssh://git@example.invalid/project/config.git";
	writeFileSync(
		join(bin, "git"),
		"#!" +
			process.execPath +
			"\n" +
			`
		const {spawnSync}=require("node:child_process");
		const source=${JSON.stringify(remote)}, local=${JSON.stringify("file://" + dir)};
		const request=process.argv.slice(2);
		require("node:fs").appendFileSync(${JSON.stringify(requests)},JSON.stringify(request)+"\\n");
		// move.json commits {path} on the {at}-th {on} request, before it reaches the repository.
		const fs=require("node:fs"),move=${JSON.stringify(join(dir, "move.json"))};
		if(fs.existsSync(move)){
			const m=JSON.parse(fs.readFileSync(move,"utf8")),counter=move+".count";
			if(request[0]===m.on){
				const n=(fs.existsSync(counter)?Number(fs.readFileSync(counter,"utf8")):0)+1;
				fs.writeFileSync(counter,String(n));
				if(n===m.at){
					const target=${JSON.stringify(join(dir, "agent-infra"))}+"/"+m.path;
					fs.mkdirSync(require("node:path").dirname(target),{recursive:true});
					fs.appendFileSync(target,"moved\\n");
					for(const args of [["add","-f","agent-infra"],["-c","user.name=Fixture","-c","user.email=f@example.invalid","commit","-qm","moved"]])
						if(spawnSync(${JSON.stringify(git)},["-C",${JSON.stringify(dir)},...args],{stdio:"ignore"}).status!==0)process.exit(97);
				}
			}
		}
		const args=request.map(arg=>arg===source ? local : arg==="--remote="+source ? "--remote="+local : arg);
		const r=spawnSync(${JSON.stringify(git)},args,{stdio:"inherit"});process.exit(r.status ?? 1);
	`,
		{ mode: 0o700 },
	);
	const secretFile = join(dir, "target.json");
	const obj = (name, data) => ({
		type: "Opaque",
		metadata: {
			name,
			namespace: "agent-infra-preview-control",
			resourceVersion: "7",
		},
		data,
	});
	const sourceFile = join(dir, "source.json");
	const browserControl = join(dir, "browser-control.json");
	const namespaceFile = join(dir, "namespace.json");
	const sqlName = "p1-pi-checkpoint-readonly";
	const sqlFile = join(dir, "checkpoint-sql.json");
	const reads = join(dir, "secret-reads");
	const writeDedicatedSql = (profile) =>
		writeFileSync(
			sqlFile,
			JSON.stringify(
				obj(sqlName, {
					[piCheckpointSqlKey]: b64(profile),
				}),
			),
		);
	const writeSource = (extra = {}) => {
		const data =
			slot === "p3" && latestPackage
				? {
						"configuration-package": latestPackage.bytes.toString("base64"),
						"configuration-binding.json": Buffer.from(
							JSON.stringify(latestPackage.binding),
						).toString("base64"),
						...extra,
					}
				: {
						"helm-repository": b64(remote),
						"helm-deploy-key": b64("fixture"),
						"known-hosts": b64("fixture"),
						...extra,
					};
		const source = obj(`${slot}-input-source`, data);
		if (slot === "p3") {
			source.metadata.uid = "33333333-3333-3333-3333-333333333333";
			source.metadata.annotations = {
				"agent-infra.agora.io/preview-input-installation":
					"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
			};
		}
		writeFileSync(sourceFile, JSON.stringify(source));
	};
	let latestPackage;
	fixture.commit = () => {
		const sha = originalCommit();
		if (slot === "p3") {
			const files = JSON.parse(gunzipSync(packInputs(dir, sha, "p3")));
			delete files[".secrets/p3/same-material"];
			for (const path of Object.keys(files))
				if (
					path.startsWith(".secrets/p3/material/") &&
					path !== ".secrets/p3/material/installation.json"
				)
					delete files[path];
			const lanePath = "environments/p3/lane.json";
			const lane = JSON.parse(Buffer.from(files[lanePath], "base64"));
			lane.release = "agent-infra";
			files[lanePath] = Buffer.from(JSON.stringify(lane)).toString("base64");
			const version =
				sha.slice(0, 8) +
				"-" +
				sha.slice(8, 12) +
				"-" +
				sha.slice(12, 16) +
				"-" +
				sha.slice(16, 20) +
				"-" +
				sha.slice(20, 32);
			const value = {
				schemaVersion: 1,
				slot: "p3",
				version,
				sourceSha: sha,
				namespace: "agent-infra-preview-p3",
				installationId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
				files,
			};
			const bytes = encodePreviewConfigurationPackage(value);
			latestPackage = {
				bytes,
				binding: previewConfigurationPackageBinding(value, bytes),
			};
			writeSource();
		}
		return sha;
	};
	writeSource();
	writeFileSync(secretFile, JSON.stringify(obj(`${slot}-deploy-input`, {})));
	writeFileSync(
		join(bin, "kubectl"),
		"#!" +
			process.execPath +
			"\n" +
			`
		const fs=require("node:fs"),args=process.argv.slice(2), target=${JSON.stringify(secretFile)};
		fs.appendFileSync(${JSON.stringify(kubeRequests)},JSON.stringify(args)+"\\n");
		if(args.includes("get") && args.includes("secret"))fs.appendFileSync(${JSON.stringify(reads)},args[args.indexOf("secret")+1]+"\\n");
		if(args.includes("patch")){
			if(!args.includes(${JSON.stringify(`${slot}-deploy-input`)}))process.exit(1);
			const patch=args[args.indexOf("--patch-file")+1],s=fs.lstatSync(patch);
			if(!s.isFile()||(s.mode&0o777)!==0o600)process.exit(1);
			const v=JSON.parse(fs.readFileSync(patch)),t=JSON.parse(fs.readFileSync(target));
			if(v.metadata.resourceVersion!==t.metadata.resourceVersion)process.exit(1);
			t.data=v.data;fs.writeFileSync(target,JSON.stringify(t));console.log("secret");
		}else if(args.includes("get") && args.includes("namespace")){
			const control=fs.existsSync(${JSON.stringify(browserControl)}) && JSON.parse(fs.readFileSync(${JSON.stringify(browserControl)}));
			if(args.includes("kube-system")) process.stdout.write(control?.clusterUid ?? ${JSON.stringify(fixtureClusterUid)});
			else if(!args.includes(${JSON.stringify(`agent-infra-preview-${slot}`)})) process.exit(1);
			else if(fs.existsSync(${JSON.stringify(namespaceFile)})) process.stdout.write(fs.readFileSync(${JSON.stringify(namespaceFile)}));
			else if(control?.namespace) process.stdout.write(JSON.stringify(control.namespace));
		}else if(args.includes("auth") && args.includes(${JSON.stringify(`agent-infra-preview-${slot}-logs`)})){
			if(!process.env.PREVIEW_TEST_ALLOW_LOGS)process.exit(1);
			process.stdout.write("yes");
		}else if(args.includes("create")){
			const ns=JSON.parse(fs.readFileSync(0,"utf8"));
			if(process.env.PREVIEW_TEST_ALLOW_LOGS && ns.kind==="Secret" && ns.metadata.namespace===${JSON.stringify(`agent-infra-preview-${slot}-logs`)})process.exit(0);
			if(ns.kind!=="Namespace"||ns.metadata.name!==${JSON.stringify(`agent-infra-preview-${slot}`)}||fs.existsSync(${JSON.stringify(namespaceFile)}))process.exit(1);
			ns.metadata.uid=${JSON.stringify(fixtureNamespaceUid)};ns.metadata.resourceVersion="1";
			fs.writeFileSync(${JSON.stringify(namespaceFile)},JSON.stringify(ns));process.stdout.write(JSON.stringify(ns));
		}else if(args.includes(${JSON.stringify(`${slot}-input-source`)})){process.stdout.write(fs.readFileSync(${JSON.stringify(sourceFile)}));}
		else if(args.includes(${JSON.stringify(`${slot}-deploy-input`)})){process.stdout.write(fs.readFileSync(target));}
		else if(args.includes(${JSON.stringify(sqlName)})){process.stdout.write(fs.readFileSync(${JSON.stringify(sqlFile)}));}
		else if(fs.existsSync(${JSON.stringify(browserControl)})){
			const live=JSON.parse(fs.readFileSync(${JSON.stringify(browserControl)}));
			if(args.includes("get")&&args.includes("configmap")&&live.registration&&args.includes(live.registration.metadata.name))process.stdout.write(JSON.stringify(live.registration));
			else process.exit(1);
		}else process.exit(1);
	`,
		{ mode: 0o700 },
	);
	const event = join(dir, "event.json");
	writeFileSync(event, JSON.stringify({ inputs: { command, slot } }));
	const env = {
		PATH: bin + ":" + process.env.PATH,
		RUNNER_TEMP: dir,
		GITHUB_EVENT_PATH: event,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "42",
		GITHUB_RUN_ATTEMPT: "2",
		KUBERNETES_OIDC_AUDIENCE: "test",
	};
	return {
		...fixture,
		env,
		event,
		secretFile,
		sourceFile,
		writeSource,
		requests,
		kubeRequests,
		browserControl,
		namespaceFile,
		writeDedicatedSql,
		reads,
	};
}

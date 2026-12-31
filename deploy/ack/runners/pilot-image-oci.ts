import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pilotDigest, pilotJson } from "../pilot-version.ts";
import { controlEntry, controlFilePath, readPilotAuthority, withControlFiles } from "../pilot-authority.ts";
import { controlRoot, requireTool } from "./pilot-control.ts";
import { entrypoint, imageDigest, imagePurpose, platform, recipe, type ImageArtifact } from "./pilot-image-binding.ts";
import { physicalDirectory, plainBytes, type ImageInputs } from "./pilot-image-source.ts";

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const timeout = 30 * 60_000;
const path = "/usr/local/bin:/usr/bin:/bin";
const env = { PATH:path, HOME:"/nonexistent", BUILDX_GIT_INFO:"false" };
const sha = (bytes:Buffer) => "sha256:"+pilotDigest(bytes);

// The digest is over the actual serialized bytes. Docker image IDs are
// configuration digests, never substitutes for the manifest digest.
export function fileDigest(file:string) {
	const stat=lstatSync(file);
	assert(stat.isFile() && stat.size>0);
	const digest=createHash("sha256");
	const buffer=Buffer.alloc(1024*1024);
	const fd=openSync(file,"r");
	try {
		let size=0;
		for (;;) {
			const count=readSync(fd,buffer,0,buffer.length,null);
			if (!count) break;
			digest.update(buffer.subarray(0,count));
			size+=count;
		}
		assert(size===stat.size);
		return digest.digest("hex");
	} finally { closeSync(fd); }
}

type Descriptor = { mediaType:string; digest:string; size:number };
function checkBlob(dir:string,entry:Descriptor) {
	assert(imageDigest.test(entry.digest) && Number.isSafeInteger(entry.size) && entry.size>0);
	const file=join(dir,entry.digest.slice(7));
	assert(lstatSync(file).size===entry.size && "sha256:"+fileDigest(file)===entry.digest);
	return file;
}

export function labels(image:Omit<ImageArtifact,"workerImage"|"configDigest">) {
	return {
		"org.opencontainers.image.revision":image.source.workflowSha,
		"org.opencontainers.image.base.digest":image.base.split("@")[1]!,
		"agent-infra.pilot.purpose":imagePurpose,
		"agent-infra.pilot.application":image.source.sourceSha,
		"agent-infra.pilot.program":image.programSha256,
		"agent-infra.pilot.inputs":image.inputsSha256,
	};
}

function verifyFiles(dir:string,expected:string,image:Parameters<typeof labels>[0]) {
	const raw=plainBytes(join(dir,"manifest.json"));
	assert(sha(raw)===expected);
	const manifest=pilotJson(raw.toString("utf8"));
	assert(manifest.schemaVersion===2 && manifest.mediaType===manifestType && !manifest.manifests &&
		manifest.config.mediaType==="application/vnd.oci.image.config.v1+json" &&
		Array.isArray(manifest.layers) && manifest.layers.length>0);
	const config=pilotJson(plainBytes(checkBlob(dir,manifest.config)).toString("utf8"));
	assert(config.os==="linux" && config.architecture==="amd64" && !config.variant &&
		config.config.User==="1002:1002" && config.config.WorkingDir==="/opt/pilot" &&
		isDeepStrictEqual(config.config.Entrypoint,entrypoint) && !config.config.Cmd?.length &&
		!config.config.OnBuild?.length && !Object.keys(config.config.Volumes??{}).length &&
		(config.config.Env??[]).every((v:string)=>!/^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|DOCKER_CONFIG|GH_TOKEN|GITHUB_TOKEN|KUBECONFIG|ACTIONS_ID_TOKEN_REQUEST_TOKEN)=/u.test(v)));
	for (const [key,value] of Object.entries(labels(image))) assert(config.config.Labels[key]===value);
	for (const layer of manifest.layers) {
		assert(/^application\/vnd\.oci\.image\.layer\.v1\.tar(?:\+gzip|\+zstd)?$/u.test(layer.mediaType));
		checkBlob(dir,layer);
	}
	return manifest.config.digest as string;
}

function call(tool:string,args:string[],cwd:string) {
	return execFileSync(tool,args,{cwd,env,timeout,stdio:["ignore","pipe","pipe"],maxBuffer:8*1024*1024});
}

function docker(plan:ImageInputs,cwd:string,args:string[]) {
	return call(requireTool("docker",plan.dockerSha256),
		["--config",controlEntry("buildx"),"--context",plan.context,...args],cwd);
}

export function prepareDependencies(plan:ImageInputs,work:string,tree:string) {
	const base=pilotJson(docker(plan,work,["image","inspect",plan.base]).toString());
	assert(base.length===1 && base[0].RepoDigests.includes(plan.base) && base[0].Os==="linux" && base[0].Architecture==="amd64");
	// No authority files, authentication directory or Git metadata enter
	// either dependency build. pnpm offline mode is an additional constraint.
	const script=[
		"set -eu",
		"export HOME=/tmp PATH=/home/runner/externals/node24/bin:/usr/bin:/bin COREPACK_ENABLE_NETWORK=0",
		"mkdir /tmp/pnpm /tmp/store",
		"tar -xzf /inputs/pnpm.tgz -C /tmp/pnpm --strip-components=1",
		"tar -xf /inputs/store.tar -C /tmp/store",
		"test \"$(node /tmp/pnpm/bin/pnpm.mjs --version)\" = 11.20.0",
		"node /tmp/pnpm/bin/pnpm.mjs install --store-dir=/tmp/store --offline --frozen-lockfile --ignore-scripts --package-import-method=copy --filter agent-infra --filter @agent-infra/platform-worker... --filter @agent-infra/image-registry...",
		// Missing optional native packages must not be mistaken for a complete store.
		"node -e 'const libc=process.report.getReport().header.glibcVersionRuntime ? \"gnu\" : \"musl\"; "+
			"const dir=\"./node_modules/.pnpm/\";const pkg=\"@rolldown/binding-linux-x64-\"+libc; "+
			"const found=require(\"node:fs\").readdirSync(dir).filter(n=>n.startsWith(pkg.replace(\"/\",\"+\")+\"@\")); "+
			"if(!found.length)process.exit(1);for(const n of found)require(dir+n+\"/node_modules/\"+pkg)'",
		"node /tmp/pnpm/bin/pnpm.mjs --config.verify-deps-before-run=false --filter @agent-infra/model-catalog... --filter @agent-infra/image-registry... --filter @agent-infra/agent-runtime... --filter @agent-infra/platform-core... run build",
	].join("\n");
	docker(plan,work,["run","--rm","--pull=never","--platform",platform,"--network=none","--read-only",
		"--cap-drop=ALL","--security-opt=no-new-privileges","--tmpfs","/tmp:rw,exec,mode=1777",
		"--user",process.getuid!()+":"+process.getgid!(),"--workdir","/source",
		"--mount","type=bind,src="+physicalDirectory(tree)+",dst=/source",
		"--mount","type=bind,src="+join(work,"pnpm.tgz")+",dst=/inputs/pnpm.tgz,readonly",
		"--mount","type=bind,src="+plan.store+",dst=/inputs/store.tar,readonly",
		"--entrypoint","/bin/sh",plan.base,"-c",script]);
	assert(lstatSync(join(tree,"packages/model-catalog/dist/index.mjs")).isFile());
}

export function buildArchive(plan:ImageInputs,work:string,image:Parameters<typeof labels>[0],pass="first") {
	const out=join(work,pass);
	mkdirSync(out);
	const archive=join(out,"delivery.oci.tar");
	const metadata=join(out,"metadata.json");
	const contexts=["pilot-code","pilot-tools","pilot-app"].flatMap(name=>["--build-context",name+"="+join(work,name)]);
	const label=Object.entries(labels(image)).flatMap(([key,value])=>["--label",key+"="+value]);
	const empty=join(out,"empty");
	mkdirSync(empty);
	docker(plan,work,["buildx","build","--builder",plan.builder,"--platform",platform,
		"--network=none","--pull=false","--no-cache","--provenance=false","--sbom=false","--progress=quiet",
		"--build-arg","PILOT_BASE="+plan.base,"--build-arg","SOURCE_DATE_EPOCH=0",...contexts,...label,
		"--file",join(work,"pilot-code",recipe),"--metadata-file",metadata,
		"--output","type=oci,oci-mediatypes=true,rewrite-timestamp=true,dest="+archive,empty]);
	const digest=pilotJson(plainBytes(metadata).toString())["containerimage.digest"];
	assert(imageDigest.test(digest));
	const index=pilotJson(call("/usr/bin/tar",["-xOf",archive,"index.json"],work).toString());
	assert(index.schemaVersion===2 && index.manifests.length===1 &&
		index.manifests[0].mediaType===manifestType && index.manifests[0].digest===digest);
	const configDigest=readBack(plan,out,"oci-archive:"+archive,digest,image);
	docker(plan,work,["load","--input",archive]);
	const local=pilotJson(docker(plan,work,["image","inspect",configDigest]).toString());
	assert(local.length===1 && local[0].Id===configDigest && local[0].Os==="linux" && local[0].Architecture==="amd64");
	const output=docker(plan,work,["run","--rm","--pull=never","--platform",platform,"--network=none","--read-only",
		"--cap-drop=ALL","--security-opt=no-new-privileges","--tmpfs","/tmp:rw,nosuid,nodev,mode=1777",
		"--entrypoint",entrypoint[0]!,configDigest,"deploy/ack/runners/pilot-image-check.ts"]);
	assert(output.toString()==="PILOT_IMAGE_CHECKED\n");
	return {archive,artifact:{...image,workerImage:plan.repository+"@"+digest,configDigest}};
}

// A purpose-bound auth file outside all build contexts. A missing reference
// must not fall back to a user's normal Docker login or anonymous access.
export function registryAuth(plan:ImageInputs,purpose:"publish"|"pull") {
	const file="pilot-image-"+purpose+".json";
	return withControlFiles(()=>{
		const auth=readPilotAuthority(file,controlRoot);
		const host=plan.repository.split("/")[0]!;
		assert(isDeepStrictEqual(Object.keys(auth),["auths"]) &&
			isDeepStrictEqual(Object.keys(auth.auths),[host]) && typeof auth.auths[host]?.auth==="string" && auth.auths[host].auth);
		return controlFilePath(file);
	});
}

function readBack(plan:ImageInputs,work:string,source:string,digest:string,image:Parameters<typeof labels>[0]) {
	const dest=join(work,"readback");
	const auth=source.startsWith("docker://") ? ["--src-authfile",registryAuth(plan,"pull")] : [];
	call(requireTool("skopeo",plan.skopeoSha256),["copy","--preserve-digests","--retry-times=0",...auth,source,"dir:"+dest],work);
	return verifyFiles(dest,digest,image);
}

export function readPublished(plan:ImageInputs,work:string,image:ImageArtifact) {
	const digest=image.workerImage.split("@")[1]!;
	assert(imageDigest.test(digest) && image.workerImage===plan.repository+"@"+digest);
	const id=readBack(plan,work,"docker://"+image.workerImage,digest,image);
	assert(id===image.configDigest);
}

export function copyByDigest(plan:ImageInputs,work:string,archive:string,image:ImageArtifact) {
	assert(image.workerImage===plan.repository+"@"+image.workerImage.split("@")[1] &&
		imageDigest.test(image.workerImage.split("@")[1]!));
	// Digest-only destinations are mandatory. Never convert a rejected
	// digest PUT into a tag write, retry, or alternate repository.
	call(requireTool("skopeo",plan.skopeoSha256),["copy","--preserve-digests","--retry-times=0",
		"--dest-authfile",registryAuth(plan,"publish"),"oci-archive:"+archive,"docker://"+image.workerImage],work);
}

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { imageNames } from "../../release/image-manifest.mjs";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { readPilotAuthority } from "../pilot-authority.ts";
import { controlRoot, uuid, type Control } from "./pilot-control.ts";
import { imageByDigest } from "./scale-set-contract.ts";

export const imagePurpose = "pilot-execution-v1";
export const platform = "linux/amd64";
export const program = "deploy/ack/pilot-deploy.ts";
export const entrypoint = ["/home/runner/externals/node24/bin/node", program];
export const recipe = "deploy/ack/runners/pilot-execution.Dockerfile";
export const hash = (value:unknown) => pilotDigest(JSON.stringify(value));
export const imageDigest = /^sha256:[a-f0-9]{64}$/u;
export const sourceId = /^[a-f0-9]{40}$/u;

export type ImageSource = {
	operation:string; original:string; installation:string; workflowSha:string; sourceSha:string;
	tag:string; releaseSha256:string; mirrorRun:number; mirrorAttempt:number; mirrorSha256:string; version:string; sha256:string;
};
export type ImageArtifact = {
	purpose:typeof imagePurpose; platform:typeof platform; source:ImageSource; base:string;
	workerImage:string; programSha256:string; inputsSha256:string; configDigest:string;
};

export function targetRepository(repository:string) {
	assert(typeof repository==="string" &&
		/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(?::[1-9][0-9]{0,4})?(?:\/[a-z0-9][a-z0-9._-]*)+$/u.test(repository) &&
		![...imageNames,"ci-runner","deploy-runner","agent-infra-deploy","agent-infra-mirror"].includes(repository.split("/").at(-1)!));
	return repository;
}

// An independent installation input, never a label or a claim by the job.
// The original installer imports only a verified receipt after registry readback.
export function requirePublishedImage(runtime:{workerImage:string;programSha256:string;imageOperation:string},
	expected:Omit<ImageSource,"operation">,control:Control) {
	const operation=runtime.imageOperation;
	assert(typeof operation==="string" && uuid.test(operation) && operation!==expected.original);
	const record=readPilotAuthority("pilot-image-"+operation+".verified.json",controlRoot);
	checkPilotWindow(record.notBefore,record.expires);
	const image:ImageArtifact=record.artifact;
	assert(image.purpose===imagePurpose && image.platform===platform && isDeepStrictEqual(image.source,{operation,...expected}));
	assert(image.source.installation===control.installation && record.publisher===control.subjects.writer);
	pilotKey(image.source.version);
	assert(imageByDigest.test(image.base) && imageByDigest.test(image.workerImage) &&
		image.workerImage===runtime.workerImage && image.workerImage!==image.base &&
		image.programSha256===runtime.programSha256 && pilotSha256.test(image.programSha256) &&
		pilotSha256.test(image.inputsSha256) && imageDigest.test(image.configDigest));
	targetRepository(image.workerImage.split("@")[0]!);
}

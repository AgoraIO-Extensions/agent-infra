import assert from "node:assert/strict";
import { join, resolve, sep } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { protectedJobOidcToken } from "./github-oidc-credential.ts";
import { privateJson } from "./private-input.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const repositoryId = "1316991471";
const ownerId = "110235789";
const subject = `repo:AgoraIO-Extensions@${ownerId}/agent-infra@${repositoryId}:environment:production`;
const main = "refs/heads/main";
const workflow = `${repository}/.github/workflows/deploy-pilot.yml@${main}`;
const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"), { timeoutDuration: 10_000 });

// Both the deployer and the separate preflight process obtain their own token.
// The signed claims distinguish this job from other writers of the same Environment.
export async function requirePilotDispatch() {
	const env = process.env;
	assert(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_REF === main && env.GITHUB_REF_PROTECTED === "true" && env.GITHUB_WORKFLOW_REF === workflow &&
		env.GITHUB_JOB === "deploy" && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? "") &&
		/^[1-9]\d*$/u.test(env.GITHUB_RUN_ID ?? "") && /^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT ?? ""), "PILOT_DISPATCH_REQUIRED");
	const audience = env.KUBERNETES_OIDC_AUDIENCE ?? "";
	assert(/^[\w.:-]{1,128}$/u.test(audience), "PILOT_OIDC_REQUIRED");
	try {
		const token = await protectedJobOidcToken(audience, AbortSignal.timeout(30_000));
		const { payload } = await jwtVerify(token, keys, {
			issuer, subject, audience, algorithms: ["RS256"], requiredClaims: ["iat", "nbf", "exp", "jti"], maxTokenAge: "5 minutes",
		});
		assert(payload.aud === audience && payload.repository === repository && payload.repository_id === repositoryId && payload.repository_owner_id === ownerId &&
			payload.environment === "production" && payload.event_name === env.GITHUB_EVENT_NAME && payload.ref === main &&
			payload.ref_type === "branch" && payload.runner_environment === "self-hosted" && payload.workflow_ref === workflow &&
			payload.workflow_sha === env.GITHUB_SHA && payload.sha === env.GITHUB_SHA &&
			(payload.job_workflow_ref === undefined || payload.job_workflow_ref === workflow) &&
			(payload.job_workflow_sha === undefined || payload.job_workflow_sha === env.GITHUB_SHA) &&
			payload.run_id === env.GITHUB_RUN_ID && payload.run_attempt === env.GITHUB_RUN_ATTEMPT);
	} catch {
		throw new Error("PILOT_OIDC_REQUIRED");
	}
	return audience;
}

export async function readPilotCandidate(file: string) {
	await requirePilotDispatch();
	const env = process.env;
	const input = await privateJson(file);
	const { job, releaseBinding } = input;
	const release = await privateJson(env.AGENT_INFRA_RELEASE_FILE!);
	const image = release.manifests["templates-amd64"].images.codex;
	const state = env.AGENT_INFRA_STATE_DIR;
	assert(state && resolve(job.outputDirectory).startsWith(resolve(state) + sep) &&
		job.namespace === "agent-infra" && job.templateId === "codex" && job.driver === "codex" && job.validationContext &&
		job.resourceProfileRef && job.sourceCommit === release.source.sha && release.source.repository === repository &&
		job.worktree === env.AGENT_INFRA_SOURCE_WORKTREE && job.worktree === join(env.GITHUB_WORKSPACE!, "app") &&
		job.kubeconfig === env.AGENT_INFRA_KUBECONFIG && job.kubeconfig === env.KUBECONFIG &&
		job.relayKeyFile === env.AGENT_INFRA_RELAY_KEY_FILE &&
		releaseBinding?.templateId === "codex" && releaseBinding.imageDigest === image.digest && job.imageDigest === image.digest &&
		job.imageReference === `${env.PILOT_REGISTRY}/agent-runtime-codex@${image.digest}`, "PILOT_CANDIDATE_INVALID");
	return input;
}

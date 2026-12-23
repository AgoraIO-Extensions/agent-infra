import assert from "node:assert/strict";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import {
	checkPilotBinding, pilotDigest, pilotJson, pilotMaxBytes, pilotRepositorySha256, pilotSelection,
	readPilotInput, type PilotBinding, type PilotReference,
} from "../pilot-version.ts";
import { installationRepository } from "./installation-repository.ts";
import { localSource, pilotRegistration } from "./pilot-registration.ts";
import { buildPilotInput } from "./pilot-version-source.ts";

export type PilotPlan = {
	binding: PilotBinding; installer: string; operation: string; helmMain: string; capacityBytes: number;
	files: string[]; aliasTargets: string[]; references: PilotReference[]; sha256: string;
	scopeSha256: string; namespaceUid: string; notBefore: number; expires: number;
};

export function checkPrivateReview(plan: PilotPlan, text: string, read: (name: string) => unknown) {
	const { installer, operation, sha256, scopeSha256 } = plan;
	assert(typeof operation === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operation));
	const review = read(operation + ".review.json");
	assert(isDeepStrictEqual(review, { installer, planSha256: pilotDigest(text), sha256, scopeSha256 }));
}

// No client, network, registry append, artifact or deployment side effects.
function verify(env: NodeJS.ProcessEnv) {
	const root = env.DEPLOYMENT_ROOT;
	const app = env.AGENT_INFRA_SOURCE_WORKTREE;
	const path = env.PILOT_INPUT_PLAN;
	assert(root && app && path);
	const source = localSource(path);
	const plan: PilotPlan = pilotJson(source.text);
	const binding = checkPilotBinding(plan.binding);
	checkPrivateReview(plan, source.text, readPilotAuthority);
	const { operation, sha256, scopeSha256, capacityBytes } = plan;
	const record = pilotRegistration(dirname(dirname(path)), binding.version, operation, () => readPilotAuthority("witness.json"));
	assert(dirname(path) === dirname(dirname(path)) + "/" + operation && record.status() === "reserved");
	const release = readPilotAuthority(operation + ".selection.json");
	assert(release.operation === operation && release.version === binding.version && release.sha256 === sha256 &&
		typeof release.approvedAppSha === "string" &&
		isDeepStrictEqual(pilotSelection(app, release.approvedAppSha), { version: binding.version, sha256 }));
	const repository = installationRepository(root);
	assert(pilotRepositorySha256(repository.repository) === binding.repositorySha256);
	const bytes = buildPilotInput(root, binding, plan.helmMain, plan.files, plan.aliasTargets, plan.references, { sha256, scopeSha256 });
	assert(Number.isSafeInteger(capacityBytes) && bytes.length <= capacityBytes && capacityBytes <= pilotMaxBytes);
	assert(isDeepStrictEqual(readPilotInput(bytes, { version: binding.version, sha256, scopeSha256 }).binding, binding));
	repository.requireUnchanged();
	source.requireUnchanged();
	assert(record.status() === "reserved");
	checkPrivateReview(plan, source.text, readPilotAuthority);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		assert(process.argv.length === 2);
		verify(process.env);
		console.info("PILOT_VERSION_CHECK_PASSED");
	} catch {
		console.error("PILOT_VERSION_CHECK_FAILED");
		process.exitCode = 1;
	}
}

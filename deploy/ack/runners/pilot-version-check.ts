import assert from "node:assert/strict";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkPilotWindow } from "../pilot-current.ts";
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
	assert(typeof installer === "string" && installer.length > 0 && typeof operation === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operation));
	const review = read(operation + ".review.json");
	assert(isDeepStrictEqual(review, { installer, planSha256: pilotDigest(text), sha256, scopeSha256 }));
}

// The published selection has five fields and one canonical UTF-8 encoding.
// Whitespace and JSON member order in a private transport are immaterial.
export function selectionDigest(selection: Record<string,string>) {
	const { operation, approvedAppSha, approvedMainSha, version, sha256 } = selection;
	const canonical = { operation, approvedAppSha, approvedMainSha, version, sha256 };
	assert(Object.values(canonical).every(v => typeof v === "string") && isDeepStrictEqual(selection, canonical));
	return pilotDigest(JSON.stringify(canonical));
}

// Static mode is offline. Both modes are read-only.
function verify(env: NodeJS.ProcessEnv, staticOnly: boolean) {
	const root = env.DEPLOYMENT_ROOT;
	const app = env.AGENT_INFRA_SOURCE_WORKTREE;
	const path = env.PILOT_INPUT_PLAN;
	assert(root && app && path);
	const source = localSource(path);
	const plan: PilotPlan = pilotJson(source.text);
	checkPilotWindow(plan.notBefore, plan.expires);
	const binding = checkPilotBinding(plan.binding);
	assert(typeof plan.namespaceUid === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(plan.namespaceUid) &&
		plan.namespaceUid !== binding.namespaceUid && plan.namespaceUid !== binding.clusterUid);
	checkPrivateReview(plan, source.text, readPilotAuthority);
	const { operation, sha256, scopeSha256, capacityBytes } = plan;
	const record = pilotRegistration(dirname(dirname(path)), binding.version, operation, () => readPilotAuthority("witness.json"));
	assert(dirname(path) === dirname(dirname(path)) + "/" + operation);
	const release = readPilotAuthority(operation + ".selection.json");
	assert(release.operation === operation && release.version === binding.version && release.sha256 === sha256 &&
		typeof release.approvedAppSha === "string" && typeof release.approvedMainSha === "string" &&
		isDeepStrictEqual(pilotSelection(app, release.approvedAppSha, release.approvedMainSha), { version: binding.version, sha256 }));
	const selected = selectionDigest(release);
	const active = () => {
		checkPilotWindow(plan.notBefore, plan.expires);
		if (staticOnly) return;
		record.requireReserved("verify", {
			plan: pilotDigest(source.text), selection: selected, approval: scopeSha256,
		});
		checkPilotWindow(plan.notBefore, plan.expires);
	};
	active();
	const repository = installationRepository(root);
	assert(pilotRepositorySha256(repository.repository) === binding.repositorySha256);
	const bytes = buildPilotInput(root, binding, plan.helmMain, plan.files, plan.aliasTargets, plan.references, { sha256, scopeSha256 });
	assert(Number.isSafeInteger(capacityBytes) && bytes.length <= capacityBytes && capacityBytes <= pilotMaxBytes);
	assert(isDeepStrictEqual(readPilotInput(bytes, { version: binding.version, sha256, scopeSha256 }).binding, binding));
	repository.requireUnchanged();
	source.requireUnchanged();
	checkPrivateReview(plan, source.text, readPilotAuthority);
	assert(isDeepStrictEqual(release, readPilotAuthority(operation + ".selection.json")));
	active();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const staticOnly = process.argv.length === 3 && process.argv[2] === "--static-only";
		assert(process.argv.length === 2 || staticOnly);
		verify(process.env, staticOnly);
		console.info(staticOnly ? "PILOT_STATIC_MATCH_NO_AUTHORIZATION" : "PILOT_VERSION_CHECK_PASSED");
	} catch {
		console.error("PILOT_VERSION_CHECK_FAILED");
		process.exitCode = 1;
	}
}

import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	currentWindow, pilotGrant, pilotReview, pilotReviews, pilotSecret, pilotSubject, verifyPilotSecret, type PilotGrant,
} from "../pilot-access.ts";
import {
	checkPilotBinding, pilotRepositorySha256, pilotDigest, pilotJson, pilotKey, pilotMaxBytes, pilotNamespace, pilotSha256, pilotSelection,
	readPilotInput,
} from "../pilot-version.ts";
import { checkPilotWindow, currentPilotEvidence } from "../pilot-current.ts";
import { checkPrivateReview, type PilotPlan } from "./pilot-version-check.ts";
import { creationIntent, originalCreation } from "./pilot-creation.ts";
import type { Control } from "./pilot-control.ts";
import { createOnce, localSource, pilotRegistration } from "./pilot-registration.ts";
import { type historyInstallClient } from "./history-install-client.ts";
import { denied, negativePilotSubjects, pilotAdmission } from "./pilot-input-policy.ts";
import { buildPilotInput } from "./pilot-version-source.ts";

const invalid = "RUNNER_INSTALL_PILOT_INPUT_INVALID";
const unknown = "RUNNER_INSTALL_PILOT_RESULT_UNKNOWN";
type Client = Pick<Awaited<ReturnType<typeof historyInstallClient>>, "kubectl"> & {
	readAuthority(name: string): unknown;
};
export type PilotAction = "pilot-policy" | "pilot-prepare" | "pilot-intent" | "pilot-submit" | "pilot-observe" | "pilot-confirm" | "pilot-status" | "pilot-revoked";
type Plan = PilotPlan;
type Selection = {
	action: PilotAction;
	app?: string; root: string; planPath: string; repository: string; clusterUid: string; username: string;
};

function approvedPlan(input: Selection, io: Client) {
	const { planPath, root, clusterUid, repository, username } = input;
	const directory = dirname(planPath);
	const stat = lstatSync(directory);
	assert(isAbsolute(planPath) && realpathSync(directory) === directory && stat.isDirectory() &&
		(stat.mode & 0o7777) === 0o700 && stat.uid === process.getuid?.() &&
		!planPath.startsWith(dirname(root) + sep) && !planPath.startsWith(realpathSync(process.cwd()) + sep));
	const source = localSource(planPath);
	const plan: Plan = pilotJson(source.text);
	const { installer, operation, helmMain, capacityBytes, files, aliasTargets, references, sha256, scopeSha256, namespaceUid, notBefore, expires } = plan;
	const binding = checkPilotBinding(plan.binding);
	assert(isDeepStrictEqual(plan, { binding, installer, operation, helmMain, capacityBytes, files, aliasTargets, references, sha256, scopeSha256, namespaceUid, notBefore, expires }) &&
		installer === username && binding.clusterUid === clusterUid && pilotRepositorySha256(repository) === binding.repositorySha256 && typeof sha256 === "string" && pilotSha256.test(sha256) &&
		typeof scopeSha256 === "string" && pilotSha256.test(scopeSha256) &&
		typeof operation === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operation) &&
		typeof helmMain === "string" && /^[a-f0-9]{40}$/u.test(helmMain) &&
		Number.isSafeInteger(capacityBytes) && capacityBytes > 0 && capacityBytes <= pilotMaxBytes);
	const rootPath = dirname(directory);
	assert(directory === join(rootPath, operation) && typeof namespaceUid === "string" &&
		/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(namespaceUid) && namespaceUid !== clusterUid && namespaceUid !== binding.namespaceUid);
	if (!["pilot-status", "pilot-observe","pilot-confirm","pilot-revoked"].includes(input.action)) checkPilotWindow(notBefore, expires);
	const registration = pilotRegistration(rootPath, binding.version, operation, () =>
		io.readAuthority("witness.json") as { sequence: number; sha256: string });
	const receipt = join(directory, binding.version);
	return { registration, plan, source, planSha256: pilotDigest(source.text), digestPath: receipt + ".sha256",
		policyPath: receipt + ".policy.json" };
}

async function checkIsolation(io: Client, plan: Plan, purpose: PilotGrant["purpose"] | "revoked") {
	for (const review of pilotReviews(plan.binding.version, purpose)) {
		const result = await io.kubectl(review.args, review.input);
		assert(result.status === 0);
		review.verify(result.stdout);
	}
	const control=io.readAuthority("control.json") as Control;
	assert(control.subjects.writer===plan.installer && control.clusterUid===plan.binding.clusterUid &&
		control.namespaceUid===plan.namespaceUid && control.installation===plan.binding.installationId);
	for (const spec of negativePilotSubjects(plan.binding.version, control)) {
		const apiVersion = "authorization.k8s.io/v1";
		const kind = "SubjectAccessReview";
		const result = await io.kubectl(["create", "--raw", "/apis/" + apiVersion + "/subjectaccessreviews", "-f", "-"],
			JSON.stringify({ apiVersion, kind, spec }));
		assert(result.status === 0);
		const reply = JSON.parse(result.stdout);
		assert(reply.kind === kind && reply.apiVersion === apiVersion && isDeepStrictEqual(reply.spec, spec) &&
			reply.status?.allowed === false && !reply.status.evaluationError && reply.status.conditionalDecision === undefined);
	}
}

// The independently installed policy locks the plan bytes. The principal
// presenting that plan may not change or replace the approval itself.
async function checkAdmission(io: Client, plan: Plan, digest: string) {
	for (const expected of pilotAdmission(plan.binding.version, plan.installer, plan.operation, digest)) {
		for (const verb of ["patch", "update", "delete"]) {
			const review = pilotReview({ group: "admissionregistration.k8s.io", resource: expected.kind === "ValidatingAdmissionPolicy" ? "validatingadmissionpolicies" : "validatingadmissionpolicybindings",
				name: expected.metadata.name, verb }, false);
			const response = await io.kubectl(review.args, review.input);
			assert(response.status === 0);
			review.verify(response.stdout);
		}
		const result = await io.kubectl(["get", expected.kind.toLowerCase(), expected.metadata.name, "-o", "json"]);
		assert(result.status === 0);
		const actual = JSON.parse(result.stdout);
		assert(actual.apiVersion === expected.apiVersion && actual.kind === expected.kind &&
			actual.metadata.name === expected.metadata.name && !actual.metadata.deletionTimestamp &&
			isDeepStrictEqual(actual.spec, expected.spec));
		if (expected.kind === "ValidatingAdmissionPolicy") {
			assert(actual.metadata.generation > 0 && actual.status?.observedGeneration === actual.metadata.generation &&
				actual.status.typeChecking && !actual.status.typeChecking.expressionWarnings?.length);
		}
	}
}
async function denialProbe(io: Client, candidate: ReturnType<typeof pilotSecret>) {
	// No payload in the denial probe. An arbitrary forbidden response is insufficient.
	const rejected = await io.kubectl(["create", "--dry-run=server", "-f", "-", "-o", "name"],
		JSON.stringify({ ...candidate, immutable: false, data: { package: "AA==" } }));
	assert(rejected.status !== 0 && rejected.stderr.includes("ValidatingAdmissionPolicy 'agent-infra-pilot-versioned-input'") &&
		rejected.stderr.trimEnd().endsWith(denied));
}

export async function installPilotInput(input: Selection, io: Client) {
	const auditAction=["pilot-status","pilot-observe","pilot-confirm"].includes(input.action);
	let attempted = auditAction;
	try {
		const { registration, plan, source, planSha256, digestPath, policyPath } = approvedPlan(input, io);
		const { binding, installer, operation } = plan;
		const { version } = binding;
		const name = pilotKey(version);
		const recheck = (permit?: PilotGrant) => {
			source.requireUnchanged();
			checkPrivateReview(plan, source.text, key => io.readAuthority(key));
			currentPilotEvidence(input.action, operation, version,
				io.readAuthority("witness.json") as {sequence:number; sha256:string},
				{ plan: planSha256, ...(permit && { permit: pilotDigest(JSON.stringify(permit)) }) });
			if (permit) currentWindow(permit);
			if (!["pilot-status", "pilot-observe","pilot-confirm","pilot-revoked"].includes(input.action)) checkPilotWindow(plan.notBefore, plan.expires);
		};
		if (input.action === "pilot-revoked") {
			recheck();
			await checkIsolation(io, plan, "revoked");
			recheck();
			return "PILOT_UNBOUND_ACCESS_DENIED\n";
		}
		const state = registration.status();
		if(input.action==="pilot-status")assert(["submitted","observed","confirmed"].includes(state));
		else if(input.action==="pilot-submit" || input.action==="pilot-observe")assert(state==="submitted");
		else if(input.action==="pilot-confirm")assert(state==="observed");
		else assert(state==="reserved");
		if (input.action === "pilot-policy") {
			recheck();
			createOnce(policyPath, JSON.stringify({ apiVersion: "v1", kind: "List",
				items: pilotAdmission(version, installer, operation, planSha256) }));
			return "PILOT_POLICY_PROPOSED\n";
		}
		const { sha256, scopeSha256, namespaceUid, notBefore, expires } = plan;
		const purpose = auditAction ? "pilot-status" : input.action === "pilot-prepare" ? "pilot-prepare" : "pilot-create";
		const checked = async (args: string[]) => {
			const result = await io.kubectl(args);
			assert(result.status === 0);
			return result.stdout;
		};
		const authorize = async () => {
			const actor = pilotSubject(await checked(["auth", "whoami", "-o", "json"]));
			const permit = io.readAuthority(operation + "." + purpose + ".json") as PilotGrant & { approvedAppSha?: string; approvedMainSha?: string };
			const auth = pilotGrant(actor, purpose, { version, sha256 }, permit);
			assert(auth.scopeSha256 === scopeSha256 && auth.namespaceUid === namespaceUid);
			if (purpose !== "pilot-status") assert(auth.notBefore === notBefore && auth.expires === expires);
			if (purpose === "pilot-create") {
				assert(input.app && permit.approvedAppSha && permit.approvedMainSha &&
					isDeepStrictEqual(pilotSelection(input.app, permit.approvedAppSha, permit.approvedMainSha), { version, sha256 }));
			}
			const control = io.readAuthority("control.json") as Control;
			assert(actor.username === installer && actor.username === control.subjects.writer &&
				isDeepStrictEqual(actor.groups,control.groups.writer) && isDeepStrictEqual(auth.binding, binding) &&
				auth.operation === operation && auth.planSha256 === planSha256);
			recheck(auth);
			return auth;
		};
		const grant = await authorize();
		if (purpose !== "pilot-status" && input.action!=="pilot-intent") await checkAdmission(io, plan, planSha256);
		const selection = { version, sha256, scopeSha256: grant.scopeSha256 };
		const build = () => buildPilotInput(input.root, binding, plan.helmMain, plan.files, plan.aliasTargets, plan.references, selection);
		if (input.action === "pilot-prepare") {
			const bytes = build();
			assert(bytes.length <= plan.capacityBytes);
			readPilotInput(bytes, selection);
			source.requireUnchanged();
			recheck(grant);
			createOnce(digestPath, sha256);
			return "PILOT_INPUT_PREPARED\n";
		}
		const prepared = localSource(digestPath);
		assert(prepared.text === sha256);
		const original={operation,version,installer,planSha256,sha256,scopeSha256,namespaceUid,clusterUid:binding.clusterUid};
		const intentHash=creationIntent(original);
		if (input.action==="pilot-intent") {
			prepared.requireUnchanged();
			recheck(grant);
			registration.start(intentHash);
			return "PILOT_INPUT_AWAITING_WITNESS\n";
		}
		const ticket = input.action==="pilot-submit" ? registration.ticket(intentHash) : undefined;
		const getNamespace = async (key: string) => JSON.parse(await checked(["get", "namespace", key, "-o", "json"])).metadata;
		const materials = await getNamespace(pilotNamespace);
		const ns = await getNamespace("agent-infra");
		assert(materials.name === pilotNamespace && materials.uid === grant.namespaceUid && !materials.deletionTimestamp &&
			ns.name === "agent-infra" && ns.uid === binding.namespaceUid && !ns.deletionTimestamp &&
			ns.labels["agent-infra.agora.io/environment"] === "prod" &&
			ns.labels["agent-infra.agora.io/bootstrap-id"] === binding.installationId);
		await checkIsolation(io, plan, purpose);
		const get = ["get", "secret", name, "-n", pilotNamespace, "-o", "json"];
		const responseFile=join(dirname(input.planPath),version+".created");
		if (auditAction) {
			registration.requireAttempt(intentHash);
			const recorded=registration.requireOriginal(intentHash);
			const readAudit=()=>io.readAuthority(operation+".creation.json") as {createdAt:number};
			const audit=readAudit();
			const created=originalCreation(original,intentHash,audit);
			assert(audit.createdAt>=notBefore && audit.createdAt<expires &&
				(!recorded || created.uid===recorded) && (!grant.createdUid || created.uid===grant.createdUid));
			if(lstatSync(responseFile,{throwIfNoEntry:false}))
				assert(isDeepStrictEqual(pilotJson(localSource(responseFile).text),created));
			currentWindow(grant);
			const live=await checked(get);
			verifyPilotSecret(live,grant,created.uid);
			assert(pilotJson(live).metadata.resourceVersion===created.resourceVersion &&
				isDeepStrictEqual(grant,await authorize()) && isDeepStrictEqual(audit,readAudit()));
			source.requireUnchanged();
			prepared.requireUnchanged();
			if(input.action==="pilot-status")return "PILOT_INPUT_CONFIRMED\n";
			const witness=io.readAuthority("witness.json") as {sequence:number;sha256:string};
			if(input.action==="pilot-observe")registration.observe(intentHash,created.uid,witness);
			else registration.confirm(intentHash,created.uid,witness);
			return "PILOT_INPUT_AWAITING_WITNESS\n";
		}
		assert(input.action==="pilot-submit" && ticket);
		const bytes = build();
		assert(bytes.length <= plan.capacityBytes && isDeepStrictEqual(readPilotInput(bytes, selection).binding, binding));
		const candidate = pilotSecret(selection, operation, bytes, planSha256);
		await denialProbe(io, candidate);
		currentWindow(grant);
		assert(await checked([...get, "--ignore-not-found"]) === "");
		assert(isDeepStrictEqual(grant, await authorize()));
		source.requireUnchanged();
		prepared.requireUnchanged();
		currentWindow(grant);
		attempted = true;
		registration.requireTip(ticket);
		recheck(grant);
		const result = await io.kubectl(["create", "--raw", "/api/v1/namespaces/" + pilotNamespace + "/secrets", "-f", "-"],
			JSON.stringify(candidate));
		// A later GET cannot identify the original create after a lost response.
		// Missing original evidence is left for independent reconciliation.
		assert(result.status === 0);
		const uid = JSON.parse(result.stdout)?.metadata?.uid;
		assert(typeof uid === "string" && /^[a-zA-Z0-9-]{1,128}$/u.test(uid));
		verifyPilotSecret(result.stdout, grant, uid);
		const resourceVersion=pilotJson(result.stdout).metadata.resourceVersion;
		createOnce(responseFile,JSON.stringify({uid,resourceVersion}));
		return "PILOT_INPUT_AWAITING_AUDIT\n";
	} catch {
		throw new Error(attempted ? unknown : invalid);
	}
}

import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	checkPilotBinding, pilotBytes, pilotDigest, pilotJson, pilotKey, pilotNamespace, pilotOidcUser, pilotSha256,
	readPilotInput, type PilotBinding, type PilotSelection,
} from "./pilot-version.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";

import { verifyPilotExecution } from "./pilot-execution.ts";
import { checkPilotWindow } from "./pilot-current.ts";
import { authorityText, readPilotAuthority } from "./pilot-authority.ts";

export function pilotReadApproval(directory: string) {
	try {
		const grant: PilotGrant = readPilotAuthority("approval.json", directory);
		// Ordinary runner processes stop before opening even the certificate.
		verifyPilotExecution(grant, "launch");
		const certificate = new X509Certificate(authorityText("tls.crt", directory));
		currentWindow(grant);
		// The API server validates the certificate and proof of possession.
		// The certificate itself must expire even if the runner disappears.
		assert(!certificate.ca && certificate.subject === "CN=" + pilotReaderSubject(grant) &&
			certificate.validFromDate.getTime() >= grant.notBefore && certificate.validFromDate.getTime() <= Date.now() &&
			certificate.validToDate.getTime() > Date.now() && certificate.validToDate.getTime() <= grant.expires);
		return grant;
	} catch (error) {
		if (error instanceof Error && error.message === "PILOT_EXECUTION_UNVERIFIED") throw error;
		throw new Error("PILOT_READER_CREDENTIAL_INVALID");
	}
}

export const pilotApproval = "agent-infra.agora.io/pilot-review";
export const pilotOperation = "agent-infra.agora.io/pilot-operation";
export const pilotReader = "pilot-reader-";
export const pilotProgram = "deploy/ack/pilot-deploy.ts";
const reviewApi = "authorization.k8s.io/v1";
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export type PilotExecution = {
	workflowSha: string; run: string; attempt: string; job: string; tag: string;
	sourceSha: string; releaseSha256: string;
};
export type PilotGrant = {
	purpose: "pilot-prepare" | "pilot-create" | "pilot-status" | "pilot-read";
	binding: PilotBinding;
	sha256: string;
	scopeSha256: string;
	namespaceUid: string; // UID of the existing deployment-material namespace
	operation: string;
	notBefore: number;
	expires: number;
	// Only an original create response or independent admission/audit record
	// can establish this UID. Never learn it from a later Secret GET.
	createdUid?: string;
	planSha256?: string;
	// operation is the immutable object's original CREATE. Every consumption
	// has its own independently assigned operation, even on the same version.
	useOperation?: string;
	execution?: PilotExecution;
	witness?: { sequence: number; sha256: string };
	program?: string;
};
export type PilotSubject = { username: string; groups?: string[] };

// An ephemeral native Kubernetes client identity has exactly one audience.
// Its authenticated name commits to the independent issuer's authorization,
// never to caller-supplied extra fields or to a Secret label.
export function pilotReaderSubject(grant: PilotGrant) {
	assert(grant.purpose === "pilot-read" && grant.execution);
	return pilotReader + createHash("sha256").update("pilot-reader-v1\0").update(JSON.stringify(grant)).digest("base64url");
}

export function currentWindow(grant: PilotGrant) {
	checkPilotWindow(grant.notBefore, grant.expires);
}

export function pilotGrant(subject: PilotSubject, purpose: PilotGrant["purpose"], selection: PilotSelection,
	grant: PilotGrant, execution?: PilotExecution): PilotGrant {
	assert(Array.isArray(subject.groups) && subject.groups.includes("system:authenticated") &&
		!subject.groups.includes("system:unauthenticated") && !subject.groups.includes("system:masters"));
	const binding = checkPilotBinding(grant.binding);
	assert(["pilot-prepare", "pilot-create", "pilot-status", "pilot-read"].includes(purpose) && grant.purpose === purpose && binding.version === selection.version &&
		pilotSha256.test(selection.sha256) && grant.sha256 === selection.sha256 && typeof grant.scopeSha256 === "string" && pilotSha256.test(grant.scopeSha256) &&
		typeof grant.operation === "string" && uuid.test(grant.operation) &&
		typeof grant.namespaceUid === "string" && id.test(grant.namespaceUid) &&
		(grant.createdUid === undefined || (typeof grant.createdUid === "string" && id.test(grant.createdUid))));
	currentWindow(grant);
	if (purpose === "pilot-read") {
		assert(typeof grant.useOperation === "string" && uuid.test(grant.useOperation) && grant.useOperation !== grant.operation &&
			isDeepStrictEqual(subject.groups, ["system:authenticated"]) && subject.username === pilotReaderSubject(grant) && grant.program === pilotProgram && grant.createdUid &&
			execution && isDeepStrictEqual(grant.execution, execution) && typeof grant.planSha256 === "string" && pilotSha256.test(grant.planSha256));
		assert([execution.workflowSha, execution.sourceSha].every(v => typeof v === "string" && /^[a-f0-9]{40}$/u.test(v)) &&
			[execution.run, execution.attempt, execution.job].every(v => typeof v === "string" && /^[1-9]\d*$/u.test(v)) &&
			typeof execution.tag === "string" && /^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/u.test(execution.tag) &&
			typeof execution.releaseSha256 === "string" && pilotSha256.test(execution.releaseSha256));
	} else {
		assert(subject.username && ![pilotOidcUser, productionDeployServiceAccount, "system:anonymous"].includes(subject.username) &&
			!subject.username.startsWith(pilotReader) && typeof grant.planSha256 === "string" && pilotSha256.test(grant.planSha256) &&
			grant.useOperation === undefined && grant.execution === undefined && grant.program === undefined && (purpose !== "pilot-create" || !grant.createdUid));
	}
	return grant;
}

export function pilotSubject(text: string) {
	const result = JSON.parse(text);
	assert(result.apiVersion === "authentication.k8s.io/v1" && result.kind === "SelfSubjectReview" &&
		typeof result.status?.userInfo?.username === "string");
	return result.status.userInfo as PilotSubject;
}

type Access = { verb: string; resource: string; namespace?: string; name?: string; subresource?: string; group?: string };
const reviewPath = "/apis/" + reviewApi + "/selfsubjectaccessreviews";
export function pilotReview(attributes: Access, allowed: boolean) {
	const spec = { resourceAttributes: attributes };
	return {
		args: ["create", "--raw", reviewPath, "-f", "-"],
		input: JSON.stringify({ apiVersion: reviewApi, kind: "SelfSubjectAccessReview", spec }),
		verify(text: string) {
			const reply = JSON.parse(text);
			const status = reply.status;
			assert(reply.apiVersion === reviewApi && reply.kind === "SelfSubjectAccessReview" &&
				isDeepStrictEqual(reply.spec, spec) && status?.allowed === allowed && !status.evaluationError &&
				status.conditionalDecision === undefined && (status.denied === undefined || typeof status.denied === "boolean") && (!allowed || !status.denied));
		},
	};
}

export function pilotReviews(version: string, purpose: PilotGrant["purpose"] | "revoked" | "ordinary", reader?: string) {
	const name = pilotKey(version);
	const secret = { namespace: pilotNamespace, resource: "secrets" };
	const checks = [pilotReview({ ...secret, name, verb: "get" }, ["pilot-create", "pilot-read", "pilot-status"].includes(purpose))];
	if (purpose === "ordinary") {
		for (const verb of ["list", "watch"]) {
			checks.push(pilotReview({ ...secret, verb }, false), pilotReview({ ...secret, verb, name }, false));
		}
		assert(reader?.startsWith(pilotReader));
		checks.push(pilotReview({ resource: "users", verb: "impersonate", name: reader }, false));
		return checks;
	}
	for (const verb of ["list", "watch", "deletecollection"]) checks.push(pilotReview({ ...secret, verb }, false));
	for (const verb of ["list", "watch", "patch", "update", "delete"]) checks.push(pilotReview({ ...secret, verb, name }, false));
	checks.push(pilotReview({ ...secret, verb: "create" }, purpose === "pilot-create"));
	if (purpose === "pilot-read") {
		// A named GET must not silently turn the reader into a deployment client.
		for (const access of [
			{ namespace: "agent-infra", resource: "secrets", verb: "list" },
			{ namespace: "agent-infra", resource: "secrets", verb: "create" },
			{ namespace: "agent-infra", resource: "pods", name: "agent-infra-postgres-0", subresource: "exec", verb: "create" },
			{ namespace: "agent-infra", resource: "deployments", group: "apps", verb: "patch" },
			{ namespace: "agent-infra", resource: "jobs", group: "batch", verb: "create" },
			{ resource: "users", name: pilotOidcUser, verb: "impersonate" },
			{ namespace: pilotNamespace, resource: "rolebindings", group: "rbac.authorization.k8s.io", verb: "create" },
		]) checks.push(pilotReview(access, false));
		for (const other of ["production-deployer", pilotKey("pv1-" + (version.endsWith("0") ? "1" : "0").repeat(32))])
			checks.push(pilotReview({ ...secret, verb: "get", name: other }, false));
		for (const [resource, subresource] of [["pods"], ["pods", "exec"], ["serviceaccounts", "token"]])
			checks.push(pilotReview({ namespace: pilotNamespace, verb: "create", resource, ...(subresource && { subresource }) }, false));
	}
	return checks;
}

export function pilotSecret(selection: PilotSelection, operation: string, bytes: Buffer, approval: string) {
	assert(pilotSha256.test(approval) && uuid.test(operation) && pilotDigest(bytes) === selection.sha256);
	return {
		apiVersion: "v1", kind: "Secret", immutable: true, type: "Opaque",
		metadata: { namespace: pilotNamespace, name: pilotKey(selection.version), annotations: { [pilotOperation]: operation, [pilotApproval]: approval } },
		data: { package: bytes.toString("base64") },
	};
}

export function verifyPilotSecret(text: string, grant: PilotGrant, uid: string) {
	currentWindow(grant);
	const object = pilotJson(text);
	const { metadata, data } = object;
	assert(typeof uid === "string" && id.test(uid) && metadata.uid === uid && !metadata.deletionTimestamp &&
		!metadata.ownerReferences?.length && !metadata.finalizers?.length && !metadata.generateName &&
		typeof metadata.resourceVersion === "string" && metadata.resourceVersion && object.immutable === true &&
		object.apiVersion === "v1" && object.kind === "Secret" && object.type === "Opaque" &&
		metadata.namespace === pilotNamespace && metadata.name === pilotKey(grant.binding.version) &&
		isDeepStrictEqual(metadata.annotations, { [pilotOperation]: grant.operation, [pilotApproval]: grant.planSha256 }) &&
		isDeepStrictEqual(metadata.labels ?? {}, {}) && object.stringData === undefined &&
		isDeepStrictEqual(Object.keys(data), ["package"]));
	const bytes = pilotBytes(data.package);
	const decoded = readPilotInput(bytes, { version: grant.binding.version, sha256: grant.sha256, scopeSha256: grant.scopeSha256 });
	assert(isDeepStrictEqual(decoded.binding, grant.binding));
	return decoded;
}

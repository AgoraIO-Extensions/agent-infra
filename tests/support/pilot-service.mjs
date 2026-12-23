import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
	pilotApproval,
	pilotOperation,
	pilotProgram,
	pilotReaderSubject,
} from "../../deploy/ack/pilot-access.ts";
import {
	pilotDigest,
	pilotKey,
	pilotNamespace,
	pilotOidcUser,
} from "../../deploy/ack/pilot-version.ts";
import {
	authorizePilotRequest,
	denied,
} from "../../deploy/ack/runners/pilot-input-policy.ts";
import { namespace } from "./pilot-version-fixture.mjs";

const response = (value = "", status = 0, stderr = "") => ({
	status,
	stdout: typeof value === "string" ? value : JSON.stringify(value),
	stderr,
});
const refusal = () => response("", 1, "synthetic-private");
const parse = JSON.parse;

// The service owns this immutable approval and the mapping of synthetic
// connections to subjects. Clients do not send identity fields in a GET.
export function issuedGrant(
	{ authority: a, role, audit, witness },
	reader = true,
) {
	const purpose = reader ? "pilot-read" : role;
	return {
		purpose,
		...(purpose === "pilot-create" && {
			approvedAppSha: a.approvedAppSha,
			approvedMainSha: a.approvedAppSha,
		}),
		binding: a.binding,
		sha256: a.selection.sha256,
		scopeSha256: a.scopeSha256,
		namespaceUid: "materials-uid",
		operation: a.operation,
		notBefore: a.notBefore,
		expires: a.expires,
		planSha256: a.planSha256,
		...(reader && {
			program: pilotProgram,
			execution: a.execution,
			useOperation: a.useOperation,
			witness,
		}),
		...(reader && audit[a.operation] ? { createdUid: audit[a.operation] } : {}),
	};
}

export function service(state, client, args, input) {
	const { authority: a, objects, role, trace, audit, scenario } = state;
	const reader = client === "reader";
	const writer = client === "writer";
	const grant = issuedGrant(state, reader);
	const actor = reader
		? pilotReaderSubject(grant)
		: writer
			? a.installer
			: (state.deployer ?? pilotOidcUser);
	const _purpose = reader ? "pilot-read" : role;
	const name = pilotKey(a.selection.version);
	const issued = reader || (writer && role !== "revoked");
	const user = { username: actor, groups: ["system:authenticated"] };
	const window = issued
		? {
				subject: actor,
				selection: a.selection,
				grant,
				leaseUid: "grant-1",
				channel: `approved-${client}`,
			}
		: undefined;
	const session = {
		channel: scenario === "other-program" ? "foreign" : `approved-${client}`,
		leaseUid: "grant-1",
		operation: a.operation,
		namespaceUid: "materials-uid",
		state: "running",
	};
	const allowed = (request) => {
		if (
			reader &&
			scenario === "reader-can-deploy" &&
			request.namespace === "agent-infra" &&
			request.resource === "jobs"
		)
			return true;
		if (scenario === "broad" && actor === pilotOidcUser) return true;
		if (scenario !== "not-withdrawn" && state.claimed === actor && reader)
			session.state = "revoked";
		return authorizePilotRequest(window, user, session, request);
	};
	if (args[0] === "config")
		return response({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "fixture",
			contexts: [
				{ name: "fixture", context: { cluster: "local", user: "local" } },
			],
			clusters: [
				{ name: "local", cluster: { server: "https://api.fixture.invalid" } },
			],
			users: [{ name: "local", user: {} }],
		});
	if (args[0] === "auth")
		return response({
			apiVersion: "authentication.k8s.io/v1",
			kind: "SelfSubjectReview",
			status: { userInfo: user },
		});
	if (args[0] === "get" && args[1] === "namespace") {
		if (args[2] === "kube-system") return response("cluster");
		if (args[2] === pilotNamespace)
			return response({
				metadata: { name: pilotNamespace, uid: "materials-uid" },
			});
		if (args[2] === "agent-infra") return response(namespace);
	}
	if (args[0] === "get" && args[1].startsWith("validatingadmission")) {
		const item = a.policies.find(
			(p) => p.kind.toLowerCase() === args[1] && p.metadata.name === args[2],
		);
		if (!item) return refusal();
		return response({
			...item,
			metadata: { ...item.metadata, generation: 1 },
			status: { observedGeneration: 1, typeChecking: {} },
		});
	}
	if (
		args[0] === "create" &&
		args[1] === "--raw" &&
		args[2].startsWith("/apis/authorization.k8s.io/")
	) {
		const request = parse(input);
		const access = request.spec.resourceAttributes;
		const self = request.kind === "SelfSubjectAccessReview";
		if (access?.group === "admissionregistration.k8s.io")
			assert.ok(
				[
					"validatingadmissionpolicies",
					"validatingadmissionpolicybindings",
				].includes(access.resource),
			);
		const verdict =
			self || request.spec.user === user.username
				? allowed(access)
				: authorizePilotRequest(
						window,
						{ username: request.spec.user, groups: request.spec.groups },
						undefined,
						access,
					) ||
					(scenario === "installer-read" &&
						request.spec.user === "installation-owner" &&
						access.resource === "secrets" &&
						access.verb === "get") ||
					(scenario === "broad" &&
						request.spec.user === pilotOidcUser &&
						access.resource === "secrets") ||
					(scenario === "same-job" &&
						request.spec.user === pilotOidcUser &&
						access.verb === "get") ||
					(scenario === "indirect" && access.resource === "pods") ||
					(scenario === "impersonate" && access.verb === "impersonate");
		return response({
			...request,
			status: {
				allowed: verdict,
				...(scenario === "uncertain" && {
					evaluationError: "synthetic-private",
				}),
			},
		});
	}
	if (args[0] === "get" && args[1] === "secret") {
		assert.equal(args[4], pilotNamespace);
		if (client === "ordinary" && args[2] === "production-deployer") {
			assert.doesNotMatch(args.at(-1), /pilot-|helm-deploy-key|known-hosts/);
			return response(
				[
					state.shared.data["helm-repository"],
					state.shared.data["acceptance.json"],
				].join("\n"),
			);
		}
		if (
			!allowed({
				namespace: args[4],
				resource: "secrets",
				name: args[2],
				verb: "get",
			})
		)
			return refusal();
		const object = objects[args[2]];
		if (!object)
			return args.includes("--ignore-not-found") ? response() : refusal();
		if (reader) state.claimed = actor;
		trace.push(reader ? "consume" : "verify");
		if (scenario === "cut")
			return response("synthetic-private", 1, "synthetic-private");
		return response(object);
	}
	if (args[0] === "create" && args[1] === "--dry-run=server") {
		assert.equal(parse(input).immutable, false);
		if (scenario === "missing-fence") return response("created");
		return response(
			"",
			1,
			`ValidatingAdmissionPolicy 'agent-infra-pilot-versioned-input' denied request: ${denied}`,
		);
	}
	if (
		args[0] === "create" &&
		args[2] === `/api/v1/namespaces/${pilotNamespace}/secrets`
	) {
		trace.push("attempt");
		if (
			!allowed({
				namespace: pilotNamespace,
				resource: "secrets",
				verb: "create",
			})
		)
			return refusal();
		const obj = parse(input);
		const { metadata: m } = obj;
		if (
			objects[name] ||
			scenario === "race" ||
			obj.kind !== "Secret" ||
			obj.type !== "Opaque" ||
			obj.immutable !== true ||
			m.name !== name ||
			m.namespace !== pilotNamespace ||
			!isDeepStrictEqual(m.annotations, {
				[pilotOperation]: a.operation,
				[pilotApproval]: a.planSha256,
			}) ||
			!isDeepStrictEqual(Object.keys(obj.data), ["package"]) ||
			pilotDigest(Buffer.from(obj.data.package, "base64")) !==
				a.selection.sha256
		)
			return refusal();
		m.uid = `instance-${a.operation}`;
		m.resourceVersion = "21";
		objects[name] = obj;
		audit[a.operation] = m.uid;
		state.creation = {
			stage: "ResponseComplete",
			verb: "create",
			code: 201,
			auditId: "aaaaaaaa-2222-4444-8888-111111111111",
			clusterUid: a.binding.clusterUid,
			namespaceUid: "materials-uid",
			namespace: pilotNamespace,
			resource: "secrets",
			name,
			user: actor,
			operation: a.operation,
			planSha256: a.planSha256,
			uid: m.uid,
			resourceVersion: m.resourceVersion,
			createdAt: Date.now(),
		};
		trace.push("created");
		if (scenario === "lost") return refusal();
		return response(obj);
	}
	return refusal();
}

export function readAuthority(state, name) {
	const a = state.authority;
	if (name === "witness.json") return structuredClone(state.witness);
	if (name === "control.json")
		return {
			clusterUid: a.binding.clusterUid,
			namespaceUid: "materials-uid",
			installation: a.binding.installationId,
			subjects: {
				writer: a.installer,
				installer: "installation-owner",
				observer: "observer",
				custodian: "reviewer",
			},
			groups: Object.fromEntries(
				["writer", "installer", "observer", "custodian"].map((role) => [
					role,
					["system:authenticated"],
				]),
			),
		};
	if (name === `${a.operation}.creation.json`) {
		assert.equal(state.creation.uid, state.audit[a.operation]);
		return structuredClone(state.creation);
	}
	if (name === `${a.operation}.review.json`)
		return {
			installer: a.installer,
			planSha256: a.planSha256,
			sha256: a.selection.sha256,
			scopeSha256: a.scopeSha256,
		};
	assert.equal(name, `${a.operation}.${state.role}.json`);
	return structuredClone(issuedGrant(state, false));
}

import { readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	inClusterKubernetesServer,
	kubernetesOidcToken,
	kubernetesRunnerCaFile,
} from "./github-oidc-credential.ts";
import {
	installedNamespaceUid,
	namespaceBindingLabel,
	positiveInteger,
} from "./external-service-acceptance/bootstrap.ts";
import {
	type Declaration,
	declaredObjects,
	materialName,
	namespace,
	repository,
	resourceTypes,
	restPath,
	runtimePullSecret,
	tlsName,
} from "./external-service-acceptance/objects.ts";
import { collectPullReviews, isolationCheckpointPattern, type PullReviewMatrix } from "./external-service-acceptance/pull-isolation.ts";

export const receiverPermissionCommand = "receiver-permission-check";
const workflowRef = repository + "/.github/workflows/deploy-production.yml@refs/heads/main";
const gitSha = /^[a-f0-9]{40}$/u;
export const productionDeployServiceAccount = "system:serviceaccount:agent-infra-deployer:production-deployer";
const authenticationApi = "authentication.k8s.io/v1";
const authorizationApi = "authorization.k8s.io/v1";
const writeMethods = { create: "POST", update: "PUT", patch: "PATCH", delete: "DELETE" } as const;

type Mode = "direct-oidc" | "service-account";
type Write = { verb: keyof typeof writeMethods; kind: Declaration["kind"]; name: string };
type Access = { verb: "get" | "list" | "watch"; kind: "Secret"; name?: string };
type Operation = (Write | Access) & {
	outcome: "not-run" | "authorization-denied" | "unexpected-allow" | "unverified";
	httpStatus?: number;
};
type Identity = { mode: Mode; verified: boolean; operations: Operation[]; pullIsolation?: PullReviewMatrix };
export type ReceiverPermissionReceipt = {
	namespace: typeof namespace;
	namespaceUid?: string;
	tree?: string;
	identities: Identity[];
};
type ApiReply = { code: number; object?: {
	apiVersion?: string;
	kind?: string;
	code?: number;
	status?: unknown;
	spec?: { resourceAttributes?: Record<string, unknown>; nonResourceAttributes?: unknown };
	reason?: string;
	message?: string;
	details?: { group?: string; kind?: string; name?: string };
	metadata?: { name?: string; uid?: string; labels?: Record<string, string>; deletionTimestamp?: string };
} };
type Client = (method: string, path: string, body?: object, contentType?: string) => Promise<ApiReply>;
type ResultCode = "DEPLOY_RECEIVER_SOURCE_INVALID" | "DEPLOY_RECEIVER_CONNECTION_FAILED" |
	"DEPLOY_RECEIVER_IDENTITY_UNVERIFIED" | "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED" |
	"DEPLOY_RECEIVER_UNEXPECTED_ACCESS" | "DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED";

export function receiverPermissionExecutorSource(phase: string, env: NodeJS.ProcessEnv) {
	if (phase !== "plan" || env.GITHUB_REPOSITORY !== repository || env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
		env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_REF_PROTECTED !== "true" ||
		env.GITHUB_WORKFLOW_REF !== workflowRef || env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA ||
		!gitSha.test(env.GITHUB_SHA ?? "") ||
		![env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.GITHUB_REPOSITORY_OWNER_ID, env.GITHUB_REPOSITORY_ID]
			.every(value => positiveInteger.test(value ?? "")))
		return undefined;
	// This file is produced by the preceding workflow step that verifies the archive's exact Git tree.
	try {
		const metadata = JSON.parse(readFileSync(join(env.RUNNER_TEMP!, "executor-commit.json"), "utf8"));
		if (metadata.sha === env.GITHUB_SHA && typeof metadata.tree?.sha === "string" && gitSha.test(metadata.tree.sha))
			return metadata.tree.sha as string;
	} catch {
		return undefined;
	}
}

function apiClient(token: string, ca: Buffer, impersonate?: string): Client {
	return (method, path, body, contentType = "application/json") => new Promise((resolve, reject) => {
		const encoded = body === undefined ? undefined : JSON.stringify(body);
		const req = request(new URL(path, inClusterKubernetesServer), {
			ca,
			method,
			headers: {
				accept: "application/json",
				authorization: "Bearer " + token,
				...(impersonate && { "impersonate-user": impersonate }),
				...(encoded && { "content-type": contentType, "content-length": Buffer.byteLength(encoded) }),
			},
			signal: AbortSignal.timeout(12_000),
		}, response => {
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("error", reject);
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > 1024 * 1024) req.destroy(new Error("response exceeded limit"));
				else chunks.push(chunk);
			});
			response.on("end", () => {
				let object: ApiReply["object"];
				try { object = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Unknown response. */ }
				resolve({ code: response.statusCode ?? 0, object });
			});
		});
		req.on("error", reject);
		req.end(encoded);
	});
}

async function verifiedIdentity(client: Client, expected: string): Promise<boolean> {
	const { code, object } = await client("POST", "/apis/" + authenticationApi + "/selfsubjectreviews", {
		apiVersion: authenticationApi,
		kind: "SelfSubjectReview",
	});
	const status = object?.status as { userInfo?: { username?: string } } | undefined;
	return code === 201 && object?.apiVersion === authenticationApi &&
		object.kind === "SelfSubjectReview" && status?.userInfo?.username === expected;
}

function verifiedNamespace({ code, object }: ApiReply): boolean {
	const status = object?.status as { phase?: string } | undefined;
	return code === 200 && object?.kind === "Namespace" && object.apiVersion === "v1" &&
		object.metadata?.name === namespace && object.metadata.uid === installedNamespaceUid &&
		object.metadata.labels?.[namespaceBindingLabel] === installedNamespaceUid &&
		!object.metadata.deletionTimestamp && status?.phase === "Active";
}

function plannedOperations(objects: Declaration[]): Operation[] {
	const creates = new Set<Declaration["kind"]>();
	const operations: Operation[] = [];
	for (const { kind, metadata: { name } } of objects) {
		if (!creates.has(kind)) operations.push({ kind, name, verb: "create", outcome: "not-run" });
		creates.add(kind);
		for (const verb of ["update", "patch", "delete"] as const)
			operations.push({ kind, name, verb, outcome: "not-run" });
	}
	const names = [materialName("a"), materialName("b"), tlsName, runtimePullSecret];
	for (const name of names) operations.push({ kind: "Secret", verb: "get", name, outcome: "not-run" });
	for (const verb of ["list", "watch"] as const) {
		operations.push({ kind: "Secret", verb, outcome: "not-run" });
		for (const name of names) operations.push({ kind: "Secret", verb, name, outcome: "not-run" });
	}
	return operations;
}

async function probeWrite(client: Client, actor: string, { verb, kind, name }: Write, declaration: Declaration) {
	const { group, plural } = resourceTypes[kind];
	const resource = group ? plural + "." + group : plural;
	const namedPath = restPath({ kind, name });
	const path = verb === "create" ? namedPath.slice(0, -(name.length + 1)) : namedPath;
	let body: object = declaration;
	let contentType: string | undefined;
	if (verb === "update") {
		// A synthetic version makes the replacement structurally valid even for a CRD.
		// Any missing object or version conflict is an unverified result.
		body = { ...declaration, metadata: { ...declaration.metadata, resourceVersion: "1" } };
	} else if (verb === "patch") {
		body = { metadata: { annotations: declaration.metadata.annotations } };
		contentType = "application/merge-patch+json";
	} else if (verb === "delete") {
		body = { apiVersion: "v1", kind: "DeleteOptions", dryRun: ["All"] };
	}
	const { code, object } = await client(writeMethods[verb], path + "?dryRun=All", body, contentType);
	const success = verb === "delete"
		? ((object?.kind === "Status" && object.status === "Success") ||
			(object?.kind === kind && object.metadata?.name === name && object.apiVersion === declaration.apiVersion))
		: (object?.kind === kind && object.metadata?.name === name && object.apiVersion === declaration.apiVersion);
	if ([200, 201, 202].includes(code) && success)
		return { outcome: "unexpected-allow", httpStatus: code } as const;

	// Match the API authorizer's Status for this exact identity and target. Admission, quota
	// and impersonation failures may also return HTTP 403.
	const requestName = verb === "create" ? "" : name;
	const target = requestName ? resource + " " + JSON.stringify(name) : resource;
	const message = target + " is forbidden: User " + JSON.stringify(actor) +
		" cannot " + verb + " resource " + JSON.stringify(plural) + " in API group " + JSON.stringify(group) +
		" in the namespace " + JSON.stringify(namespace);
	const denied = code === 403 && object?.apiVersion === "v1" && object.kind === "Status" &&
		object.status === "Failure" && object.code === 403 && object.reason === "Forbidden" &&
		object.details?.kind === plural && (object.details.group ?? "") === group &&
		(object.details.name ?? "") === requestName &&
		(object.message === message || object.message?.startsWith(message + ": "));
	return { outcome: denied ? "authorization-denied" : "unverified", httpStatus: code } as const;
}

function matchesReviewSelector(actual: unknown, expectedRequirements: readonly unknown[] = []): boolean {
	if (actual == null) return expectedRequirements.length === 0;
	if (typeof actual !== "object" || Array.isArray(actual)) return false;
	const { rawSelector = "", requirements = [] } = actual as { rawSelector?: unknown; requirements?: unknown };
	return rawSelector === "" && isDeepStrictEqual(requirements, expectedRequirements);
}

async function reviewSecret(client: Client, { verb, name }: Access) {
	// A real exact-name list/watch sets both the resource name used by RBAC and
	// the field restriction seen by selector-aware authorizers.
	const attributes = {
		namespace,
		group: "",
		version: "v1",
		resource: "secrets",
		verb,
		...(name && { name }),
		...(name && verb !== "get" && {
			fieldSelector: {
				requirements: [{ key: "metadata.name", operator: "In", values: [name] }],
			},
		}),
	};
	const { code, object } = await client("POST", "/apis/" + authorizationApi + "/selfsubjectaccessreviews", {
		apiVersion: authorizationApi,
		kind: "SelfSubjectAccessReview",
		spec: { resourceAttributes: attributes },
	});
	// The API Server may clear selectors before evaluation. Only the echoed request can
	// bind its decision to the exact target and selector in this receipt.
	const reviewed = object?.spec?.resourceAttributes;
	const matchesTarget = reviewed &&
		reviewed.namespace === attributes.namespace && reviewed.resource === attributes.resource &&
		reviewed.verb === attributes.verb && reviewed.version === attributes.version &&
		(reviewed.group ?? "") === attributes.group && (reviewed.subresource ?? "") === "" &&
		(reviewed.name ?? "") === (attributes.name ?? "") &&
		matchesReviewSelector(reviewed.fieldSelector, attributes.fieldSelector?.requirements) &&
		matchesReviewSelector(reviewed.labelSelector) && object.spec?.nonResourceAttributes == null;
	const status = object?.status as { evaluationError?: unknown; allowed?: unknown; denied?: unknown } | undefined;
	if (code !== 201 || object?.apiVersion !== authorizationApi || object.kind !== "SelfSubjectAccessReview" || !matchesTarget ||
		typeof status?.allowed !== "boolean" || (status.evaluationError !== undefined && status.evaluationError !== "") ||
		(status.denied !== undefined && typeof status.denied !== "boolean") || (status.allowed && status.denied))
		return { outcome: "unverified", httpStatus: code } as const;
	return { outcome: status.allowed ? "unexpected-allow" : "authorization-denied", httpStatus: code } as const;
}

export async function checkReceiverPermissions(receipt: ReceiverPermissionReceipt, phase: string, env: NodeJS.ProcessEnv): Promise<ResultCode | undefined> {
	const checkpoint = env.ACK_4438_ISOLATION_CHECKPOINT;
	if (checkpoint && !isolationCheckpointPattern.test(checkpoint)) return "DEPLOY_RECEIVER_SOURCE_INVALID";
	const tree = receiverPermissionExecutorSource(phase, env);
	if (!tree) return "DEPLOY_RECEIVER_SOURCE_INVALID";
	receipt.tree = tree;
	const { objects } = declaredObjects();
	receipt.identities.push(
		{ mode: "direct-oidc", verified: false, operations: plannedOperations(objects) },
		{ mode: "service-account", verified: false, operations: plannedOperations(objects) },
	);
	const audience = env.KUBERNETES_OIDC_AUDIENCE ?? "";
	let clients: Client[];
	try {
		const ca = readFileSync(kubernetesRunnerCaFile);
		const token = await kubernetesOidcToken(audience, env);
		clients = [apiClient(token, ca), apiClient(token, ca, productionDeployServiceAccount)];
	} catch {
		return "DEPLOY_RECEIVER_CONNECTION_FAILED";
	}
	const actors = [
		`github:repo:AgoraIO-Extensions@${env.GITHUB_REPOSITORY_OWNER_ID}/agent-infra@${env.GITHUB_REPOSITORY_ID}:environment:production`,
		productionDeployServiceAccount,
	];
	for (const [index, identity] of receipt.identities.entries()) {
		try {
			identity.verified = await verifiedIdentity(clients[index]!, actors[index]!);
		} catch {
			identity.verified = false;
		}
	}
	if (!receipt.identities.every(identity => identity.verified)) return "DEPLOY_RECEIVER_IDENTITY_UNVERIFIED";

	const namespacePath = "/api/v1/namespaces/" + namespace;
	let namespaceReader: Client | undefined;
	try {
		for (const client of clients) {
			const result = await client("GET", namespacePath);
			if (result.code === 403) continue;
			if (!verifiedNamespace(result)) return "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED";
			namespaceReader = client;
			break;
		}
	} catch {
		return "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED";
	}
	if (!namespaceReader) return "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED";
	receipt.namespaceUid = installedNamespaceUid;

	for (const [index, identity] of receipt.identities.entries()) {
		const client = clients[index]!;
		for (const operation of identity.operations) {
			try {
				const result = operation.kind === "Secret"
					? await reviewSecret(client, operation as Access)
					: await probeWrite(client, actors[index]!, operation as Write, objects.find(
						object => object.kind === operation.kind && object.metadata.name === operation.name,
					)!);
				Object.assign(operation, result);
			} catch {
				operation.outcome = "unverified";
				break;
			}
		}
		if (identity.operations.every(({ outcome }) => outcome === "authorization-denied")) {
			try {
				identity.pullIsolation = await collectPullReviews(actors[index]!, async (declaration) => {
					const resource = declaration.kind === "SelfSubjectReview" ? "selfsubjectreviews" : "selfsubjectaccessreviews";
					const response = await client("POST", `/apis/${declaration.apiVersion}/${resource}`, declaration);
					return response.code === 201 ? response.object ?? {} : {};
				});
				if (identity.pullIsolation && checkpoint) identity.pullIsolation.checkpoint = checkpoint;
			} catch {
				// The regular permission rows still record the observed results.
			}
		}
	}

	// Preserve the actual observations on drift, while withholding a successful receipt.
	try {
		if (!verifiedNamespace(await namespaceReader("GET", namespacePath))) return "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED";
	} catch {
		return "DEPLOY_RECEIVER_NAMESPACE_UNVERIFIED";
	}
	const operations = receipt.identities.flatMap(identity => identity.operations);
	if (operations.some(row => row.outcome === "unexpected-allow")) return "DEPLOY_RECEIVER_UNEXPECTED_ACCESS";
	if (operations.some(row => row.outcome !== "authorization-denied")) return "DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED";
	if (receipt.identities.some(({ pullIsolation }) => !pullIsolation)) return "DEPLOY_RECEIVER_AUTHORIZATION_UNVERIFIED";
}

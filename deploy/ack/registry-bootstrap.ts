import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

type Kubectl = (args: string[], input?: string) => string;
type Document = Record<string, any>;
type Target = { namespace: string; release: string; helmHistoryNamespace?: string };

const type = "kubernetes.io/dockerconfigjson";
const managedBy = "app.kubernetes.io/managed-by";
const releaseName = "meta.helm.sh/release-name";
const releaseNamespace = "meta.helm.sh/release-namespace";
const ownership = `{{.type}}|{{index .metadata.labels "${managedBy}"}}|{{index .metadata.annotations "${releaseName}"}}|{{index .metadata.annotations "${releaseNamespace}"}}`;
const resourceName = /^[a-z0-9][a-z0-9.-]*$/u;
const invalid = "REGISTRY_BOOTSTRAP_INPUT_INVALID";

function renderedSecret(documents: Document[], name: string) {
	const matches = documents.filter(document => document?.kind === "Secret" && document.metadata?.name === name);
	assert(matches.length === 1 && matches[0], invalid);
	return matches[0];
}

function validateSecret(secret: Document, namespace: string) {
	const { metadata } = secret;
	const { annotations } = metadata;
	const dockerConfig = secret.data?.[".dockerconfigjson"];
	assert(secret.apiVersion === "v1" && secret.type === type &&
		(metadata.namespace === undefined || metadata.namespace === namespace) &&
		metadata.labels?.[managedBy] === "Helm" && typeof dockerConfig === "string" && dockerConfig.length > 0 &&
		(annotations == null || (typeof annotations === "object" && !Array.isArray(annotations))), invalid);
}

function ensureOwnedSecret(
	{ namespace, release, helmHistoryNamespace = namespace, name }: Target & { name: string },
	kube: Kubectl,
	prepare: () => Document,
) {
	const expected = [type, "Helm", release, helmHistoryNamespace].join("|");
	const exists = () => {
		const actual = kube(["get", "secret", name, "-n", namespace, "--ignore-not-found", "-o", "go-template=" + ownership]).trim();
		assert(!actual || actual === expected, "REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH");
		return actual === expected;
	};
	if (exists()) return;

	const secret = prepare();
	const input = JSON.stringify({
		...secret,
		metadata: {
			...secret.metadata,
			namespace,
			annotations: {
				...secret.metadata.annotations,
				[releaseName]: release,
				[releaseNamespace]: helmHistoryNamespace,
			},
		},
	});
	let acknowledged = false;
	try {
		kube(["create", "-n", namespace, "-f", "-", "-o", "name"], input);
		acknowledged = true;
	} catch {
		// Kubernetes may have committed the create before the response was lost.
	}
	assert(exists(), acknowledged ? "REGISTRY_BOOTSTRAP_READBACK_FAILED" : "REGISTRY_BOOTSTRAP_CREATE_FAILED");
}

export function bootstrapRegistryPull(
	lane: Target & { images?: { pullPrefix?: string; pullSecret?: string } },
	documents: Document[],
	kube: Kubectl,
) {
	if (!lane.images?.pullPrefix) return;
	const { namespace, release, helmHistoryNamespace = namespace } = lane;
	const name = lane.images.pullSecret;
	assert(typeof name === "string" && resourceName.test(name) &&
		[namespace, release, helmHistoryNamespace].every(value => typeof value === "string" && resourceName.test(value)), invalid);
	const secret = renderedSecret(documents, name);
	const run: Kubectl = (args, input) => {
		try {
			return kube(args, input);
		} catch {
			throw new Error("REGISTRY_BOOTSTRAP_READ_FAILED");
		}
	};
	ensureOwnedSecret({ namespace, release, helmHistoryNamespace, name }, run, () => {
		validateSecret(secret, namespace);
		return secret;
	});
}

export function renderedInitialRegistrySecret(
	{ namespace, release, name }: { namespace: string; release: string; name: string },
	documents: Document[],
) {
	const secret = renderedSecret(documents, name);
	validateSecret(secret, namespace);
	const key = ".dockerconfigjson";
	const content = secret.data[key];
	const { annotations } = secret.metadata;
	const secrets = documents.filter(document => document?.kind === "Secret");
	// Only the installer can retire the item before handoff. A matching
	// omission on the live object must not opt it into Helm cleanup.
	assert(Object.keys(secret.data).length === 1 && !Object.hasOwn(secret, "stringData") &&
		annotations?.["helm.sh/resource-policy"] === "keep" &&
		["uid", "resourceVersion", "deletionTimestamp", "deletionGracePeriodSeconds", "ownerReferences", "finalizers"].every(k => !Object.hasOwn(secret.metadata, k)) &&
		Buffer.from(content, "base64").toString("base64") === content &&
		(annotations?.[releaseName] === undefined || annotations[releaseName] === release) &&
		(annotations?.[releaseNamespace] === undefined || annotations[releaseNamespace] === namespace) &&
		secrets.every(other => other === secret || (other.type !== type && !Object.hasOwn(other.data ?? {}, key) &&
			!Object.hasOwn(other.stringData ?? {}, key) && !Object.values(other.data ?? {}).includes(content) &&
			!Object.values(other.stringData ?? {}).some(value => typeof value === "string" && Buffer.from(value).toString("base64") === content))), invalid);
	return secret;
}

// Validate the render before obtaining the response. A native create
// result and an observation have the same shape but different provenance.
function initialRegistryIdentity(
	{ namespace, release, name }: InitialTarget,
	documents: Document[],
	response: () => Document,
) {
	const secret = renderedInitialRegistrySecret({ namespace, release, name }, documents);
	// Kubernetes defaults an omitted Secret.immutable to false.
	const { immutable = false } = secret;
	assert(typeof immutable === "boolean", invalid);
	const key = ".dockerconfigjson";
	const content = secret.data[key];
	const { labels, annotations } = secret.metadata;
	const live = response();
	const meta = live?.metadata;
	const empty = (items: unknown) => items === undefined || Array.isArray(items) && items.length === 0;
	const expected = { ...annotations, [releaseName]: release, [releaseNamespace]: namespace };
	assert(live?.apiVersion === "v1" && live.kind === "Secret" && live.type === type &&
		(live.immutable === undefined ? false : live.immutable) === immutable &&
		meta?.name === name && meta.namespace === namespace && typeof meta.uid === "string" &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(meta.uid) &&
		typeof meta.resourceVersion === "string" && /^\S+$/u.test(meta.resourceVersion) &&
		meta.deletionTimestamp === undefined && meta.deletionGracePeriodSeconds === undefined &&
		empty(meta.ownerReferences) && empty(meta.finalizers) &&
		Object.entries(labels).every(([k, v]) => meta.labels?.[k] === v) &&
		Object.entries(expected).every(([k, v]) => meta.annotations?.[k] === v) &&
		!Object.hasOwn(live, "stringData") && isDeepStrictEqual(live.data, { [key]: content }), "REGISTRY_BOOTSTRAP_READBACK_INVALID");
	return createHash("sha256").update(JSON.stringify([namespace, release, name, meta.uid, meta.resourceVersion, content, immutable])).digest("hex");
}

type Installation = { clusterUid: string; namespaceUid: string; installationId: string; version: string };
type InitialTarget = { namespace: string; release: string; name: string };
type Writer = { runId: string; attempt: string; installationSha256: string };
type Creation = Installation & { name: string; operation: string };
const originals = new WeakMap<object, { binding: Creation; response: Document; identity: string }>();
const creationUnknown = "REGISTRY_BOOTSTRAP_CREATION_UNKNOWN";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// The cold executor projects materials before checkout dependencies are installed.
// Resolve the strict parser in the checkout issuing the create or GET, before I/O.
function initialRegistryParser() {
	const { parseAcceptanceInputJson } = createRequire(import.meta.url)("./acceptance-source.ts") as typeof import("./acceptance-source.ts");
	assert(typeof parseAcceptanceInputJson === "function", invalid);
	return parseAcceptanceInputJson;
}

// Installer only. Reserve the one operation before receiving its native
// result. Never reopen either file or recover a lost answer from a GET.
// This does not create the item or authorize a cluster operation.
export function retainInitialRegistryCreation(
	directory: string, binding: Creation, documents: Document[], receive: () => string,
	retain?: (identity: string) => void,
) {
	try {
		const { name, operation, clusterUid, namespaceUid, installationId, version } = binding;
		const target = { name, namespace: "agent-infra-preview-p3", release: "agent-infra" };
		assert(typeof operation === "string" && operation.trim() && typeof name === "string" && resourceName.test(name) &&
			[clusterUid, namespaceUid, installationId, version].every(value => typeof value === "string" && uuid.test(value)) &&
			documents.length === 1 && realpathSync(directory) === directory, invalid);
		const scope = { name, operation, clusterUid, namespaceUid, installationId, version };
		const expected = structuredClone(documents);
		renderedInitialRegistrySecret(target, expected);
		const parseAcceptanceInputJson = initialRegistryParser();
		const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			const stat = fstatSync(dir);
			const record = (suffix: string, value: unknown) => {
				const here = lstatSync(directory);
				assert(here.isDirectory() && stat.dev === here.dev && stat.ino === here.ino &&
					here.uid === process.getuid?.() && !(here.mode & 0o077), invalid);
				writeFileSync(join(directory, "initial-registry." + suffix), JSON.stringify(value) + "\n",
					{ flag: "wx", mode: 0o600, flush: true });
				fsyncSync(dir);
			};
			record("started", scope);
			const response = parseAcceptanceInputJson(receive()) as Document;
			const identity = initialRegistryIdentity(target, expected, () => response);
			const { uid, resourceVersion } = response.metadata;
			// The private journal keeps the original identity, not another
			// copy of the credential. No serialized record grants access.
			record("created", { ...scope, ...target, type, uid, resourceVersion, identity });
			retain?.(identity);
			const held = Object.freeze({});
			originals.set(held, { binding: scope, response, identity });
			return held;
		} finally {
			closeSync(dir);
		}
	} catch {
		throw new Error(creationUnknown);
	}
}

// A source commitment is scoped to one reviewed operation. No raw response,
// UID, resourceVersion or credential is published to the configuration reader.
function receiptFor(operation: string, identity: string) {
	return createHash("sha256").update(JSON.stringify(["p3-created", operation, identity])).digest("hex");
}

export function suppliedInitialRegistry(operation: string, receipt: string, supplied: Buffer) {
	return createHmac("sha256", supplied).update(JSON.stringify(["p3-supplied", operation, receipt])).digest("hex");
}

// Invoked by the installer only after the holders have protected the item.
// Reservation and retention must succeed on the same source. No GET, retry,
// replace of an existing business object, or fallback to ordinary bootstrap.
export function createInitialRegistrySecret(directory: string, binding: Creation, documents: Document[], kube: Kubectl,
	reserve: () => void, retain: (receipt: string, supplied: string) => void) {
	const namespace = "agent-infra-preview-p3";
	const release = "agent-infra";
	const secret = renderedInitialRegistrySecret({ namespace, release, name: binding.name }, documents);
	const input = JSON.stringify({ ...secret, metadata: {
		...secret.metadata, namespace,
		annotations: { ...secret.metadata.annotations, [releaseName]: release, [releaseNamespace]: namespace },
	} });
	retainInitialRegistryCreation(directory, binding, documents, () => {
		reserve();
		return kube(["create", "-n", namespace, "-f", "-", "-o", "json"], input);
	}, identity => {
		const receipt = receiptFor(binding.operation, identity);
		retain(receipt, suppliedInitialRegistry(binding.operation, receipt, Buffer.from(secret.data[".dockerconfigjson"], "base64")));
	});
}

// The original response stays with the installer. Each business GET must
// independently match its commitment, including the creation UID and RV.
export function protectedRegistryComparison(
	origin: { operation: string; receipt: string; supplied: string }, name: string, supplied: Buffer, writer: Writer,
) {
	const { operation, receipt } = origin;
	assert(suppliedInitialRegistry(operation, receipt, supplied) === origin.supplied, invalid);
	return (target: InitialTarget, documents: Document[], request: Writer) => {
		assert(target.name === name && target.namespace === "agent-infra-preview-p3" && target.release === "agent-infra" &&
			request.runId === writer.runId && request.attempt === "1" && writer.attempt === request.attempt &&
			request.installationSha256 === writer.installationSha256, invalid);
		const secret = renderedInitialRegistrySecret(target, documents);
		assert(secret.data[".dockerconfigjson"] === supplied.toString("base64"), "REGISTRY_BOOTSTRAP_READBACK_INVALID");
		return (observation: string) => receiptFor(operation, observation) === receipt;
	};
}

// Resolve custody on the supply side. Only a comparison crosses from the
// protected projection into the reviewed checkout, never the raw response.
export function initialRegistryComparison(
	held: object, source: Omit<Creation, "operation" | "namespaceUid"> & { namespaceUid?: string }, supplied: Buffer | undefined, writer: Writer,
) {
	const original = originals.get(held);
	originals.delete(held);
	return (target: InitialTarget, documents: Document[], request: Writer) => {
		assert(original && supplied && target.name === source.name && target.name === original.binding.name &&
			request.runId === writer.runId && request.attempt === "1" && request.attempt === writer.attempt &&
			request.installationSha256 === writer.installationSha256 &&
			(["clusterUid", "namespaceUid", "installationId", "version"] as const).every(key => source[key] === original.binding[key]), invalid);
		const secret = renderedInitialRegistrySecret(target, documents);
		const value = supplied.toString("base64");
		assert(value === secret.data[".dockerconfigjson"] && value === original.response.data[".dockerconfigjson"],
			"REGISTRY_BOOTSTRAP_READBACK_INVALID");
		return (observed: string) => observed === original.identity &&
			initialRegistryIdentity(target, documents, () => original.response) === observed;
	};
}

export function readInitialPreviewRegistrySecret(target: InitialTarget, documents: Document[], kube: Kubectl) {
	return initialRegistryIdentity(target, documents, () => {
		try {
			const parseAcceptanceInputJson = initialRegistryParser();
			return parseAcceptanceInputJson(kube(["get", "secret", target.name, "-n", target.namespace, "-o", "json"])) as Document;
		} catch {
			throw new Error("REGISTRY_BOOTSTRAP_READ_FAILED");
		}
	});
}

export function bootstrapPreviewRegistrySecret(
	{ namespace, release, name }: { namespace: string; release: string; name: string },
	documents: Document[],
	kube: Kubectl,
) {
	const secret = renderedSecret(documents, name);
	validateSecret(secret, namespace);
	ensureOwnedSecret({ namespace, release, name }, kube, () => {
		const annotations = secret.metadata.annotations ?? {};
		assert((annotations[releaseName] === undefined || annotations[releaseName] === release) &&
			(annotations[releaseNamespace] === undefined || annotations[releaseNamespace] === namespace), invalid);
		return secret;
	});
}

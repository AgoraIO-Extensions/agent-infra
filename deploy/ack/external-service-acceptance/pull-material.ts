import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { installedNamespaceUid, namespaceUidPattern, positiveInteger } from "./bootstrap.ts";
import { digest, managedKey, namespace, receiverName, runtimePullSecret } from "./objects.ts";
import { pullOwnerLabel } from "./pull-admission.ts";

const type = "kubernetes.io/dockerconfigjson";
const key = ".dockerconfigjson";
const metadata = {
	name: runtimePullSecret, namespace,
	labels: { [managedKey]: receiverName, [pullOwnerLabel]: installedNamespaceUid },
};

function requirePull(value: unknown, reason: string): asserts value {
	if (!value) throw new Error(reason);
}

export function pullRepository(image: string) {
	const match = /^([a-z0-9][a-z0-9.:-]*)\/([a-z0-9][a-z0-9._/-]*\/ack-4438-receiver)@(sha256:[a-f0-9]{64})$/u.exec(image);
	requirePull(match, "ACK_4438_PULL_IMAGE_INVALID");
	const [, host, repository, manifest] = match;
	return { host, repository, manifest, entry: host + "/" + repository };
}

const harborSource = "/agent-infra/.secrets/prod/external/harbor-dockerconfig.json";

export function readHarborSource(path: string) {
	requirePull(isAbsolute(path) && path.endsWith(harborSource) && realpathSync(path) === path,
		"ACK_4438_PULL_SOURCE_MISMATCH");
	const repository = path.slice(0, -harborSource.length);
	requirePull(repository.length > 1, "ACK_4438_PULL_SOURCE_MISMATCH");
	for (let directory = dirname(path); directory.length >= repository.length; directory = dirname(directory)) {
		const info = lstatSync(directory);
		requirePull(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022),
			"ACK_4438_PULL_SOURCE_INVALID");
	}
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		requirePull(info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o022) && info.nlink === 1 && info.size <= 65536,
			"ACK_4438_PULL_SOURCE_INVALID");
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

export function pullAuth(source: string, runtimeImage: string) {
	const { host, entry } = pullRepository(runtimeImage);
	const config = JSON.parse(source);
	const entries = Object.entries(config?.auths ?? {}).filter(([name]) => name === host || name === "https://" + host || name === entry);
	requirePull(entries.length === 1, "ACK_4438_PULL_SOURCE_MISMATCH");
	const { auth } = entries[0][1] as { auth?: unknown };
	let decoded: Buffer | undefined;
	if (typeof auth === "string") decoded = Buffer.from(auth, "base64");
	requirePull(decoded && decoded.toString("base64") === auth &&
		/^[^:\x00-\x1f]+:[^\x00-\x1f]+$/u.test(decoded.toString("utf8")), "ACK_4438_PULL_SOURCE_INVALID");
	return { auth: auth as string, config: JSON.stringify({ auths: { [entry]: { auth } } }) };
}

export async function verifyRegistryPull(
	image: string,
	auth: string,
	request = fetch,
) {
	const { host, repository, manifest } = pullRepository(image);
	const origin = new URL("https://" + host);
	const target = new URL("/v2/" + repository + "/manifests/" + manifest, origin);
	const scope = "repository:" + repository + ":pull";
	const init = { method: "HEAD", redirect: "error" as const, signal: AbortSignal.timeout(15_000) };
	const accept = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
	const anonymous = await request(target, { ...init, headers: { Accept: accept } });
	const challenge = anonymous.headers.get("www-authenticate") ?? "";
	const realm = /(?:^Bearer\s+|,\s*)realm="([^"]+)"/iu.exec(challenge)?.[1];
	const service = /(?:^Bearer\s+|,\s*)service="([^"]+)"/iu.exec(challenge)?.[1];
	requirePull(anonymous.status === 401 && /^Bearer\s/iu.test(challenge) && realm && service,
		"ACK_4438_PULL_REGISTRY_CHALLENGE_INVALID");
	const tokenUrl = new URL(realm);
	requirePull(tokenUrl.origin === origin.origin && tokenUrl.pathname === "/service/token" &&
		!tokenUrl.username && !tokenUrl.password && !tokenUrl.search && !tokenUrl.hash,
		"ACK_4438_PULL_REGISTRY_REALM_INVALID");
	tokenUrl.searchParams.set("service", service);
	tokenUrl.searchParams.set("scope", scope);
	const response = await request(tokenUrl, { ...init, method: "GET", headers: { Authorization: "Basic " + auth } });
	requirePull(response.status === 200, "ACK_4438_PULL_REGISTRY_AUTH_DENIED");
	const body = await response.json();
	const token = body.token ?? body.access_token;
	requirePull(typeof token === "string" && /^[\w.-]+$/u.test(token), "ACK_4438_PULL_REGISTRY_TOKEN_INVALID");
	const access = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))?.access;
	requirePull(Array.isArray(access) && access.some((grant) =>
		grant.type === "repository" && grant.name === repository && grant.actions?.includes("pull")),
		"ACK_4438_PULL_REGISTRY_SCOPE_DENIED");
	const manifestResponse = await request(target, { ...init, headers: { Accept: accept, Authorization: "Bearer " + token } });
	requirePull(manifestResponse.status === 200 && manifestResponse.headers.get("docker-content-digest") === manifest,
		"ACK_4438_PULL_REGISTRY_MANIFEST_MISMATCH");
}

export type PullMaterialReceipt = {
	name: typeof runtimePullSecret;
	namespaceUid: typeof installedNamespaceUid;
	uid: string;
	resourceVersion: string;
	runtime: string;
	mirrorReceiptSha256: string;
	isolation: string;
};

export function verifyPullMaterialReceipt(value: unknown, image: string, mirrorReceiptSha256: string): value is PullMaterialReceipt {
	const receipt = value as PullMaterialReceipt | undefined;
	return Boolean(receipt && Object.keys(receipt).length === 7 &&
		receipt.name === runtimePullSecret && receipt.namespaceUid === installedNamespaceUid &&
		namespaceUidPattern.test(receipt.uid ?? "") && positiveInteger.test(receipt.resourceVersion ?? "") &&
		receipt.runtime === digest(image) && receipt.mirrorReceiptSha256 === mirrorReceiptSha256 &&
		/^[a-f0-9]{64}$/u.test(receipt.isolation ?? ""));
}

type Secret = {
	apiVersion: string;
	kind: string;
	type: string;
	immutable: boolean;
	data: Record<string, string>;
	metadata: typeof metadata & { uid: string; resourceVersion: string; deletionTimestamp?: string; ownerReferences?: unknown[] };
};
type PullMaterialInstallation = {
	protect: () => string;
	quota: () => void;
	source: () => string;
	registry: typeof verifyRegistryPull;
	read: () => Secret | undefined;
	create: (secret: object, dryRun: boolean) => Secret;
};

export function verifyPullSecretMetadata(live: Omit<Secret, "data"> | undefined, expectedUid?: string, dryRun = false) {
	requirePull(live?.apiVersion === "v1" && live.kind === "Secret" && live.immutable === true && live.type === type &&
		live.metadata?.name === metadata.name && live.metadata.namespace === metadata.namespace &&
		digest(live.metadata.labels) === digest(metadata.labels) && !live.metadata.deletionTimestamp &&
		!live.metadata.ownerReferences?.length && namespaceUidPattern.test(live.metadata.uid ?? "") &&
		(!expectedUid || live.metadata.uid === expectedUid) && (dryRun || positiveInteger.test(live.metadata.resourceVersion ?? "")),
		"ACK_4438_PULL_SECRET_READBACK_MISMATCH");
	return live.metadata;
}

function verifySecret(live: Secret | undefined, bytes: string, expectedUid?: string, dryRun = false) {
	const metadata = verifyPullSecretMetadata(live, expectedUid, dryRun);
	requirePull(digest(live?.data) === digest({ [key]: Buffer.from(bytes).toString("base64") }),
		"ACK_4438_PULL_SECRET_READBACK_MISMATCH");
	return metadata;
}

const desired = (config: string) => ({
	apiVersion: "v1", kind: "Secret", type, immutable: true, metadata, stringData: { [key]: config },
});

export async function stagePullMaterial(
	image: string,
	mirrorReceiptSha256: string,
	io: PullMaterialInstallation,
	previous?: PullMaterialReceipt,
): Promise<PullMaterialReceipt> {
	const isolation = io.protect();
	const pull = pullRepository(image);
	const fixture = Buffer.from(["dry-run", "synthetic"].join(":")).toString("base64");
	const synthetic = JSON.stringify({ auths: { [pull.entry]: { auth: fixture } } });
	const existing = io.read();
	requirePull(previous ? verifyPullMaterialReceipt(previous, image, mirrorReceiptSha256) && existing?.metadata.uid === previous.uid
		: !existing, "ACK_4438_PULL_SECRET_OWNERSHIP_MISMATCH");
	io.quota();
	if (!previous) verifySecret(io.create(desired(synthetic), true), synthetic, undefined, true);
	const { auth, config } = pullAuth(io.source(), image);
	await io.registry(image, auth);
	requirePull(io.protect() === isolation, "ACK_4438_PULL_ISOLATION_DRIFT");
	if (previous) {
		const live = verifySecret(io.read(), config, previous.uid);
		requirePull(BigInt(live.resourceVersion) >= BigInt(previous.resourceVersion), "ACK_4438_PULL_SECRET_READBACK_MISMATCH");
		return { ...previous, isolation };
	}
	io.quota();
	const { uid, resourceVersion } = verifySecret(io.create(desired(config), false), config);
	const native = verifySecret(io.read(), config, uid);
	requirePull(BigInt(native.resourceVersion) >= BigInt(resourceVersion), "ACK_4438_PULL_SECRET_READBACK_MISMATCH");
	return { name: runtimePullSecret, namespaceUid: installedNamespaceUid, uid, resourceVersion, runtime: digest(image), mirrorReceiptSha256, isolation };
}

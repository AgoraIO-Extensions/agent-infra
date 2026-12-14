import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { operatorWhoami, reviewOperatorAccess, verifyOperatorIdentity, verifyUnboundOperator, type OperatorKube } from "./preview-browser-operator-access.ts";
import type { PreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import type { PreviewSlot } from "./preview-slot.ts";
import { privateBytes } from "./private-input.ts";

const invalid = "PREVIEW_BROWSER_OPERATOR_INVALID";
const apiVersion = "certificates.k8s.io/v1";
const api = "/apis/" + apiVersion + "/certificatesigningrequests";
const signer = "kubernetes.io/kube-apiserver-client";
const annotation = "agent-infra.agora.io/browser-operator-binding";
const reason = "PreviewBrowserAcceptanceOperator";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const lifetimeSeconds = 7_200;
const approvalWindowMs = 5 * 60_000;
const backdateMs = 5 * 60_000;

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const pem = (key: ReturnType<typeof createPublicKey>) => key.export({ type: "spki", format: "der" });
export const browserOperatorKeyIdentity = (slot: PreviewSlot, key: Buffer | string) =>
	`preview-browser-${slot}-${sha(pem(createPublicKey(key))).slice(0, 40)}`;
const username = browserOperatorKeyIdentity;

export function isReservedBrowserOperator(user: string) {
	return /^preview-browser-p[1-5]-[a-f0-9]{40}$/u.test(user);
}

function secureDirectory(path: string) {
	const stat = lstatSync(path);
	assert(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() &&
		(stat.mode & 0o777) === 0o700 && realpathSync(path) === path, invalid);
}

function inboxEntry(path: string) {
	const inbox = join(homedir(), ".local/state/agent-infra/private/inbox");
	secureDirectory(inbox);
	assert(normalize(path) === path && dirname(path) === inbox && path !== inbox && !path.endsWith("/"), invalid);
}

function save(path: string, content: string | Buffer) {
	const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	try {
		writeFileSync(fd, content);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		fsyncSync(parent);
	} finally {
		closeSync(parent);
	}
}

async function local(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600, invalid);
	return privateBytes(path);
}

export async function readReservedBrowserOperatorKey(directory: string) {
	inboxEntry(directory);
	secureDirectory(directory);
	const key = await local(join(directory, "client-key.pem"));
	assert(key, invalid);
	return key;
}

export function reserveBrowserOperator(slot: PreviewSlot, directory: string) {
	inboxEntry(directory);
	mkdirSync(directory, { mode: 0o700 });
	secureDirectory(directory);
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs8" }, publicKeyEncoding: { format: "pem", type: "spki" },
	});
	const key = Buffer.from(privateKey);
	save(join(directory, "client-key.pem"), key);
	return username(slot, key);
}

export async function readBrowserOperatorRegistration(path: string) {
	inboxEntry(path);
	const bytes = await local(path);
	assert(bytes, invalid);
	return JSON.parse(bytes.toString());
}

export function browserKubectl(path: string): OperatorKube {
	return (args, input) => execFileSync("kubectl", ["--kubeconfig", path, "--request-timeout=20s", ...args], {
		input, encoding: "utf8", timeout: 25_000, maxBuffer: 4 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
	});
}

function approvedTransport(kube: OperatorKube) {
	const config = JSON.parse(kube(["config", "view", "--minify", "--flatten", "--raw", "-o", "json"]));
	assert(config.kind === "Config" && config.apiVersion === "v1" && config.contexts?.length === 1 &&
		config.users?.length === 1 && config.clusters?.length === 1, invalid);
	const [selected] = config.contexts;
	const [origin] = config.clusters;
	const [identity] = config.users;
	const cluster = origin.cluster;
	assert(config["current-context"] === selected.name && selected.context?.cluster === origin.name &&
		selected.context.user === identity.name && identity.user && Object.keys(identity.user).every(key =>
			!["as", "as-uid", "as-groups", "as-user-extra"].includes(key)) &&
		cluster && Object.keys(cluster).every(key => ["server", "certificate-authority-data", "tls-server-name"].includes(key)) &&
		typeof cluster["certificate-authority-data"] === "string" && cluster["certificate-authority-data"], invalid);
	const server = new URL(cluster.server);
	assert(server.protocol === "https:" && !server.username && !server.password && !server.search && !server.hash && server.pathname === "/", invalid);
	return cluster;
}

function issuerIdentity(kube: OperatorKube, expected: string) {
	const user = operatorWhoami(kube);
	assert(typeof expected === "string" && expected && user.username === expected && !expected.startsWith("system:") &&
		!expected.startsWith("github:repo:") && !isReservedBrowserOperator(expected), invalid);
	return user;
}

type InstallationIdentity = { namespaceUid: string; installationId: string };

export async function prepareBrowserOperator(
	site: PreviewBrowserSite, source: string, installation: InstallationIdentity, expectedIssuer: string, directory: string,
	kube: OperatorKube, fence: () => void, connect = browserKubectl,
) {
	inboxEntry(directory);
	secureDirectory(directory);
	const keyPath = join(directory, "client-key.pem");
	const key = await local(keyPath);
	const { namespaceUid, installationId } = installation;
	assert(key && uuid.test(site.clusterUid) && uuid.test(namespaceUid) && uuid.test(installationId) &&
		(site.namespaceUid === undefined || site.namespaceUid === namespaceUid) && /^[a-f0-9]{40}$/u.test(source), invalid);
	const user = username(site.slot, key);
	assert(user === site.registration.operatorUser, invalid);
	const transport = approvedTransport(kube);
	fence();
	const issuer = issuerIdentity(kube, expectedIssuer);
	const request = execFileSync("openssl", ["req", "-new", "-sha256", "-config", "/dev/null", "-subj", "/CN=" + user, "-key", keyPath], {
		stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
	}).toString("base64");
	const binding = { slot: site.slot, namespace: site.namespace, clusterUid: site.clusterUid, namespaceUid, installationId, source,
		siteHash: sha(JSON.stringify(site)), user, issuer, transportHash: sha(JSON.stringify(transport)), requestHash: sha(request) };

	const csrPath = api + "/" + user;
	const get = () => {
		const value = kube(["get", "certificatesigningrequests.certificates.k8s.io", user, "--ignore-not-found", "-o", "json"]).trim();
		return value ? JSON.parse(value) : undefined;
	};
	const intentPath = join(directory, "request.json");
	const previous = await local(intentPath);
	const pinPath = join(directory, "csr.json");
	const previousPin = await local(pinPath);
	const approvalPath = join(directory, "approval.json");
	const previousApproval = await local(approvalPath);
	const intent = previous ? JSON.parse(previous.toString()) : { binding, started: Date.now() };
	assert(isDeepStrictEqual(intent.binding, binding) && Number.isSafeInteger(intent.started) &&
		intent.started <= Date.now() && intent.started + approvalWindowMs + lifetimeSeconds * 1000 <= Date.parse(site.expiresAt), invalid);
	const mark = sha(JSON.stringify(intent));
	const spec = { request, signerName: signer, expirationSeconds: lifetimeSeconds, usages: ["client auth"] };
	const desired = { apiVersion, kind: "CertificateSigningRequest", metadata: { name: user, annotations: { [annotation]: mark } }, spec };
	type CsrPin = { uid: string; resourceVersion: string; mark: string };
	type ApprovalIntent = { uid: string; resourceVersion: string; approver: typeof issuer; id: string; time: string };
	let pin: CsrPin | undefined = previousPin && JSON.parse(previousPin.toString());
	let approvalIntent: ApprovalIntent | undefined = previousApproval && JSON.parse(previousApproval.toString());
	assert(!pin || (previous && uuid.test(pin.uid) && typeof pin.resourceVersion === "string" &&
		pin.resourceVersion && pin.mark === mark), invalid);
	if (approvalIntent) {
		assert(pin && approvalIntent.uid === pin.uid && typeof approvalIntent.resourceVersion === "string" &&
			approvalIntent.resourceVersion && uuid.test(approvalIntent.id) &&
			isDeepStrictEqual(approvalIntent.approver, issuer) &&
			Date.parse(approvalIntent.time) >= intent.started - 1000 &&
			Date.parse(approvalIntent.time) <= intent.started + approvalWindowMs, invalid);
	}
	const rememberCsr = (metadata: { uid: string; resourceVersion: string }) => {
		const saved = { uid: metadata.uid, resourceVersion: metadata.resourceVersion, mark };
		save(pinPath, JSON.stringify(saved));
		return saved;
	};
	const ensureWindow = () => assert(Date.now() < intent.started + approvalWindowMs, "PREVIEW_BROWSER_OPERATOR_APPROVAL_WINDOW_CLOSED");
	function verifyCsr(csr: any, uid?: string) {
		const metadata = csr?.metadata;
		const actual = csr?.spec;
		const created = Date.parse(metadata?.creationTimestamp);
		assert(csr?.apiVersion === apiVersion && csr.kind === desired.kind && metadata?.name === user &&
			metadata.namespace === undefined && typeof metadata.uid === "string" && uuid.test(metadata.uid) &&
			(!uid || metadata.uid === uid) && typeof metadata.resourceVersion === "string" && metadata.resourceVersion &&
			!metadata.deletionTimestamp && !metadata.ownerReferences?.length && metadata.annotations?.[annotation] === mark &&
			created >= intent.started - 10_000 && created <= intent.started + approvalWindowMs &&
			actual?.username === issuer.username && (actual.uid ?? "") === (issuer.uid ?? "") &&
			isDeepStrictEqual(actual.groups ?? [], issuer.groups ?? []) && isDeepStrictEqual(actual.extra ?? {}, issuer.extra ?? {}) &&
			Object.entries(spec).every(([name, value]) => isDeepStrictEqual(actual[name], value)), invalid);
	}
	function verifyApproval(csr: any) {
		const conditions = csr.status?.conditions ?? [];
		assert(Array.isArray(conditions) && conditions.length <= 1 && conditions.every((condition: any) =>
			condition.type === "Approved" && condition.status === "True" && condition.reason === reason &&
			approvalIntent && csr.metadata.resourceVersion !== approvalIntent.resourceVersion &&
			condition.message === approvalIntent.id &&
			Math.floor(Date.parse(condition.lastUpdateTime) / 1000) === Math.floor(Date.parse(approvalIntent.time) / 1000)) &&
			(!csr.status?.certificate || conditions.length === 1), "PREVIEW_BROWSER_OPERATOR_CSR_REJECTED");
		return conditions[0];
	}

	verifyUnboundOperator(kube, site.slot, user);
	let csr = get();
	if (!previous) {
		assert(!csr && !pin, invalid);
		ensureWindow();
		fence();
		assert(isDeepStrictEqual(issuerIdentity(kube, expectedIssuer), issuer), invalid);
		// The durable intent precedes the one permitted POST, including when its response is lost.
		save(intentPath, JSON.stringify(intent));
		let response: string;
		try {
			response = kube(["create", "--raw", api, "-f", "-"], JSON.stringify(desired));
		} catch {
			throw new Error("PREVIEW_BROWSER_OPERATOR_CREATE_OUTCOME_UNKNOWN");
		}
		const created = JSON.parse(response);
		verifyCsr(created);
		pin = rememberCsr(created.metadata);
		verifyApproval(created);
		csr = get();
	}
	assert(csr, "PREVIEW_BROWSER_OPERATOR_CSR_OUTCOME_UNKNOWN");
	verifyCsr(csr, pin?.uid);
	pin ??= rememberCsr(csr.metadata);
	const uid = pin.uid;
	if (!verifyApproval(csr)) {
		assert(!approvalIntent, "PREVIEW_BROWSER_OPERATOR_APPROVAL_OUTCOME_UNKNOWN");
		ensureWindow();
		fence();
		assert(isDeepStrictEqual(issuerIdentity(kube, expectedIssuer), issuer), invalid);
		verifyUnboundOperator(kube, site.slot, user);
		csr = get();
		verifyCsr(csr, uid);
		assert(!verifyApproval(csr), invalid);
		ensureWindow();
		approvalIntent = {
			uid, resourceVersion: csr.metadata.resourceVersion, approver: issuer, id: randomUUID(),
			time: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
		};
		// Persist the unique approval intent before the one permitted resourceVersion-conditional PUT.
		save(approvalPath, JSON.stringify(approvalIntent));
		const approval = { type: "Approved", status: "True", reason, message: approvalIntent.id, lastUpdateTime: approvalIntent.time };
		let response: string;
		try {
			response = kube(["replace", "--raw", csrPath + "/approval", "-f", "-"],
				JSON.stringify({ ...csr, status: { conditions: [approval] } }));
		} catch {
			throw new Error("PREVIEW_BROWSER_OPERATOR_APPROVAL_OUTCOME_UNKNOWN");
		}
		const updated = JSON.parse(response);
		verifyCsr(updated, uid);
		assert(verifyApproval(updated), invalid);
	}
	csr = get();
	verifyCsr(csr, uid);
	const approved = verifyApproval(csr);
	assert(approved && approvalIntent && csr.status?.certificate, "PREVIEW_BROWSER_OPERATOR_SIGNING_PENDING");

	const certificate = Buffer.from(csr.status.certificate, "base64");
	assert(/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/u.test(certificate.toString()), invalid);
	const cert = new X509Certificate(certificate);
	const validFrom = Date.parse(cert.validFrom);
	const validTo = Date.parse(cert.validTo);
	assert(cert.subject === "CN=" + user && !cert.ca && !cert.subjectAltName &&
		isDeepStrictEqual(cert.keyUsage, ["1.3.6.1.5.5.7.3.2"]) && cert.checkPrivateKey(createPrivateKey(key)) &&
		validFrom >= intent.started - backdateMs - 10_000 && validFrom <= Date.now() &&
		validTo > Date.now() && validTo <= intent.started + approvalWindowMs + lifetimeSeconds * 1000 &&
		validTo - validFrom <= lifetimeSeconds * 1000 + backdateMs + 1000, invalid);

	const operator = "operator";
	const config = JSON.stringify({ apiVersion: "v1", kind: "Config", clusters: [{ name: operator, cluster: transport }],
		contexts: [{ name: operator, context: { cluster: operator, user: operator, namespace: site.namespace } }],
		"current-context": operator, users: [{ name: operator, user: {
			"client-certificate-data": certificate.toString("base64"), "client-key-data": key.toString("base64"),
		} }] });
	const pendingPath = join(directory, "operator-pending.json");
	const pending = await local(pendingPath);
	if (!pending) save(pendingPath, config);
	else assert(pending.toString() === config, invalid);
	const reader = connect(pendingPath);
	verifyOperatorIdentity(reader, user);
	reviewOperatorAccess(reader, site.slot, "unbound");
	fence();
	const receipt = JSON.stringify({ binding, csrUid: uid, resourceVersion: csr.metadata.resourceVersion, approved, approval: approvalIntent,
		signer, certificateIssuer: cert.issuer, fingerprint: cert.fingerprint256, validFrom, validTo, configHash: sha(config) });
	const receiptPath = join(directory, "receipt.json");
	const saved = await local(receiptPath);
	if (!saved) save(receiptPath, receipt);
	else assert(saved.toString() === receipt, invalid);
	const configPath = join(directory, "operator.json");
	const published = await local(configPath);
	if (!published) save(configPath, config);
	else assert(published.toString() === config, invalid);
}

export async function loadBrowserOperator(site: PreviewBrowserSite, source: string, installation: InstallationIdentity, directory: string, issuer: OperatorKube) {
	inboxEntry(directory);
	secureDirectory(directory);
	const receipt = await local(join(directory, "receipt.json"));
	const configPath = join(directory, "operator.json");
	const config = await local(configPath);
	assert(receipt && config, invalid);
	const info = JSON.parse(receipt.toString());
	assert(info.configHash === sha(config) && info.binding?.slot === site.slot && info.binding.namespaceUid === installation.namespaceUid &&
		info.binding.installationId === installation.installationId &&
		info.binding.clusterUid === site.clusterUid && info.binding.source === source && info.binding.siteHash === sha(JSON.stringify(site)) &&
		info.binding.user === site.registration.operatorUser && Date.now() < info.validTo &&
		info.binding.transportHash === sha(JSON.stringify(approvedTransport(issuer))) &&
		info.binding.issuer?.username === issuerIdentity(issuer, info.binding.issuer?.username).username, invalid);
	return browserKubectl(configPath);
}

export async function checkRetiredBrowserOperator(site: PreviewBrowserSite, source: string, installation: InstallationIdentity, expectedIssuer: string, directory: string, kube: OperatorKube) {
	inboxEntry(directory);
	secureDirectory(directory);
	const receipt = await local(join(directory, "receipt.json"));
	assert(receipt, invalid);
	const info = JSON.parse(receipt.toString());
	assert(info.binding?.slot === site.slot && info.binding.namespaceUid === installation.namespaceUid &&
		info.binding.installationId === installation.installationId &&
		info.binding.clusterUid === site.clusterUid && info.binding.user === site.registration.operatorUser &&
		info.binding.source === source && info.binding.siteHash === sha(JSON.stringify(site)) &&
		info.binding.issuer?.username === issuerIdentity(kube, expectedIssuer).username &&
		Number.isSafeInteger(info.validTo), invalid);
	verifyUnboundOperator(kube, site.slot, info.binding.user);
	if (Date.now() >= info.validTo) return "PREVIEW_BROWSER_OPERATOR_EXPIRED";
	const configPath = join(directory, "operator.json");
	const config = await local(configPath);
	assert(config && info.configHash === sha(config), invalid);
	const reader = browserKubectl(configPath);
	verifyOperatorIdentity(reader, info.binding.user);
	reviewOperatorAccess(reader, site.slot, "unbound");
	return "PREVIEW_BROWSER_OPERATOR_REVOKED";
}

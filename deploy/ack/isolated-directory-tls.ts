import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";
import { canonicalJsonValueV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { decodeHelmRelease } from "./copy-helm-history.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";

const namespace = "ack-community-m1-4405";
const directoryName = "agent-infra-directory";
const directoryNames = [directoryName, "enterprise-directory-sync"].flatMap((name) =>
	["", "." + namespace, "." + namespace + ".svc", "." + namespace + ".svc.cluster.local"].map(
		(suffix) => "DNS:" + name + suffix,
	),
);

class DirectoryTlsError extends Error {}

function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new DirectoryTlsError("ACK_4405_DIRECTORY_TLS_" + code);
}

const sha256 = (value: string | Buffer) => "sha256:" + createHash("sha256").update(value).digest("hex");

function certificates(pem: Buffer) {
	const blocks = pem
		.toString("utf8")
		.trim()
		.split(/(?<=-----END CERTIFICATE-----)\s*(?=-----BEGIN CERTIFICATE-----)/u);
	return blocks.map((block) => {
		requireValue(
			/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/u.test(block),
			"CERTIFICATE_ENCODING",
		);
		return new X509Certificate(block);
	});
}

function openssl(args: string[], input?: Buffer) {
	return execFileSync("openssl", args, {
		input,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
		timeout: 10_000,
	});
}

export function validateDirectoryCertificates({
	oldLeaf,
	newLeaf,
	caBundle,
	signerSha256,
	originalKey,
}: {
	oldLeaf: Buffer;
	newLeaf: Buffer;
	caBundle: Buffer;
	signerSha256: string;
	originalKey: Buffer;
}) {
	const oldChain = certificates(oldLeaf);
	const newChain = certificates(newLeaf);
	requireValue(oldChain.length === 1 && newChain.length === 1, "LEAF_REQUIRED");
	const old = oldChain[0]!;
	const next = newChain[0]!;
	const ca = certificates(caBundle).find((certificate) => sha256(certificate.raw) === signerSha256);
	requireValue(
		ca?.ca &&
			old.checkIssued(ca) &&
			old.verify(ca.publicKey) &&
			next.checkIssued(ca) &&
			next.verify(ca.publicKey),
		"SIGNER_MISMATCH",
	);
	const key = createPrivateKey(originalKey);
	requireValue(
		!old.ca && !next.ca && old.checkPrivateKey(key) && next.checkPrivateKey(key) && !old.raw.equals(next.raw),
		"KEY_OR_LEAF_MISMATCH",
	);
	const namesMatch = (leaf: X509Certificate) => {
		const names = leaf.subjectAltName?.split(", ");
		return names?.length === directoryNames.length && directoryNames.every((name) => names.includes(name));
	};
	const extensions = (leaf: Buffer) =>
		openssl(["x509", "-noout", "-ext", "basicConstraints,keyUsage,extendedKeyUsage"], leaf);
	requireValue(
		old.subject === next.subject &&
			namesMatch(old) &&
			namesMatch(next) &&
			extensions(oldLeaf) === extensions(newLeaf),
		"SERVICE_IDENTITY_MISMATCH",
	);
	requireValue(
		next.validFromDate >= ca.validFromDate &&
			next.validToDate <= ca.validToDate &&
			next.validToDate > next.validFromDate,
		"VALIDITY_MISMATCH",
	);
	const temp = mkdtempSync(join(tmpdir(), "ack-directory-verification-"));
	try {
		const trust = join(temp, "signer.pem");
		const leaf = join(temp, "leaf.pem");
		writeFileSync(trust, ca.toString(), { mode: 0o600 });
		writeFileSync(leaf, newLeaf, { mode: 0o600 });
		openssl([
			"verify",
			"-trusted",
			trust,
			"-partial_chain",
			"-purpose",
			"sslserver",
			"-verify_hostname",
			directoryName,
			leaf,
		]);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

const repository = "AgoraIO-Extensions/agent-infra";
const release = "ack4519-d215";
const revision = 29;
const history = "sh.helm.release.v1." + release + ".v";
const apiName = "agent-infra-api";
const runtimeName = "ack4519-directory-runtime-37c5bb09-r2";
const trustName = "ack4519-directory-ca-native-oidc";
const supplyName = "ack4405-maintenance";
const selector = "app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=enterprise-directory-sync";
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const objectName = /^agent-infra-directory-[a-z0-9-]{1,40}$/u;

type JsonObject = Record<string, any>;
type Kubectl = (args: string[], body?: string) => string;
type Services = {
	kube: Kubectl;
	wait?: () => Promise<void>;
};
type Binding = ReturnType<typeof readBinding>;

export const directoryTlsDigest = (value: unknown) => sha256(JSON.stringify(canonicalJsonValueV1(value)));

export function directoryTlsSecretBaseline(secret: JsonObject) {
	const { resourceVersion, managedFields, ...metadata } = secret.metadata;
	const { "tls.crt": leaf, ...data } = secret.data;
	return directoryTlsDigest({ ...secret, metadata, data });
}

function get(kube: Kubectl, kind: string, name: string, optional = false): JsonObject | undefined {
	const result = kube(["get", kind, name, "-o", "json", ...(optional ? ["--ignore-not-found"] : [])]).trim();
	if (!result && optional) return undefined;
	const object = JSON.parse(result);
	requireValue(
		object.kind?.toLowerCase() === kind &&
			object.metadata?.name === name &&
			object.metadata.uid &&
			object.metadata.resourceVersion &&
			(kind === "namespace" || object.metadata.namespace === namespace),
		"OBJECT_IDENTITY",
	);
	return object;
}

function current(kube: Kubectl, kind: string, name: string) {
	const object = get(kube, kind, name);
	requireValue(object && !object.metadata.deletionTimestamp, "OBJECT_UNAVAILABLE");
	return object;
}

function assertDirectoryTarget(target: Binding["input"]["target"], sourceCommit: string, cluster: JsonObject, installed: JsonObject) {
	requireValue(target.namespace === namespace && installed.metadata?.name === namespace &&
		/^[a-f0-9]{40}$/u.test(sourceCommit) &&
		target.namespaceUid && target.namespaceUid === installed.metadata.uid &&
		target.clusterUid && target.clusterUid === cluster.metadata?.uid &&
		target.installationId && target.installationId === installed.metadata?.labels?.["agent-infra.agora.io/bootstrap-id"] &&
		!cluster.metadata?.deletionTimestamp && !installed.metadata?.deletionTimestamp, "TARGET_MISMATCH");
}

function bytes(object: JsonObject, key: string) {
	const value = object.data?.[key];
	requireValue(
		typeof value === "string" &&
			value.length > 0 &&
			Buffer.from(value, "base64").toString("base64") === value,
		"PRIVATE_INPUT_UNAVAILABLE",
	);
	return Buffer.from(value, "base64");
}

function readBinding(kube: Kubectl) {
	const supply = current(kube, "secret", supplyName);
	const input = JSON.parse(bytes(supply, "directory-tls.json").toString("utf8"));
	const hasId = (id: unknown) => typeof id === "string" && id.length > 0;
	requireValue(
		input?.schemaVersion === 1 &&
			input.release === release &&
			input.revision === revision &&
			input.helmHistoryRetained === true &&
			input.dnsName === directoryName &&
			[
				input.releaseSha256,
				input.directory?.specSha256,
				input.api?.specSha256,
				input.runtimeSecret?.baselineSha256,
				input.ca?.sha256,
				input.ca?.signerSha256,
			].every((value) => typeof value === "string" && digestPattern.test(value)) &&
			[input.directory, input.api, input.ca, input.runtimeSecret, input.replicaSet, input.oldPod].every(
				(ref) => hasId(ref?.uid),
			) &&
			[input.replicaSet?.name, input.oldPod?.name].every(
				(name) => typeof name === "string" && objectName.test(name),
			) &&
			input.oldPod.name.startsWith(input.replicaSet.name + "-"),
		"INVALID_BINDING",
	);
	const oldLeaf = bytes(supply, "directory-old-leaf.pem");
	const newLeaf = bytes(supply, "directory-new-leaf.pem");
	return {
		input,
		oldLeaf,
		newLeaf,
		oldValue: oldLeaf.toString("base64"),
		newValue: newLeaf.toString("base64"),
		supplyUid: supply.metadata.uid,
		supplyVersion: supply.metadata.resourceVersion,
	};
}

function mounting(
	spec: JsonObject,
	volumeName: string,
	secretName: string,
	containerName: string,
	mountPath: string,
	files: Record<string, string>,
) {
	const sources = spec.volumes?.filter((volume: JsonObject) => volume.name === volumeName);
	const containers = spec.containers?.filter((container: JsonObject) => container.name === containerName);
	const container = containers?.[0];
	const mounts = container?.volumeMounts?.filter(
		(mount: JsonObject) => mount.name === volumeName || mount.mountPath === mountPath,
	);
	const mount = mounts?.[0];
	requireValue(
		sources?.length === 1 &&
			sources[0].secret?.secretName === secretName &&
			sources[0].secret.optional !== true &&
			containers?.length === 1 &&
			!container.envFrom?.length &&
			mounts?.length === 1 &&
			mount.name === volumeName &&
			mount.mountPath === mountPath &&
			mount.readOnly === true &&
			!mount.subPath &&
			!mount.subPathExpr,
		"TLS_MOUNT_MISMATCH",
	);
	for (const [variable, file] of Object.entries(files)) {
		const items = sources[0].secret.items;
		const entries = container.env?.filter((entry: JsonObject) => entry.name === variable);
		requireValue(
			entries?.length === 1 &&
				entries[0].value === mountPath + "/" + file &&
				!entries[0].valueFrom &&
				(!items || items.filter((item: JsonObject) => item.path === file && item.key === file).length === 1),
			"TLS_MOUNT_MISMATCH",
		);
	}
}

function directoryMount(spec: JsonObject) {
	mounting(spec, "runtime", runtimeName, "directory", "/run/secrets", {
		DIRECTORY_TLS_CERT_FILE: "tls.crt",
		DIRECTORY_TLS_KEY_FILE: "tls.key",
	});
	requireValue(
		Array.isArray(spec.volumes) &&
			!spec.volumes.some(
				(volume: JsonObject) => volume.persistentVolumeClaim || volume.ephemeral || volume.csi,
			),
		"POD_PERSISTENCE",
	);
}

function apiMount(spec: JsonObject) {
	mounting(spec, "directory-ca", trustName, "platform-api", "/var/run/agent-infra/directory-ca", {
		NODE_EXTRA_CA_CERTS: "tls.crt",
	});
}

function controller(object: JsonObject, kind: string, name: string, uid: string) {
	const owners = object.metadata?.ownerReferences;
	requireValue(
		Array.isArray(owners) &&
			owners.length === 1 &&
			owners[0].controller === true &&
			owners[0].apiVersion === "apps/v1" &&
			owners[0].kind === kind &&
			owners[0].name === name &&
			owners[0].uid === uid,
		"OWNER_MISMATCH",
	);
}

function record(kube: Kubectl, binding: Binding) {
	const stored = current(kube, "secret", history + revision);
	const labels = stored.metadata.labels;
	requireValue(
		stored.type === "helm.sh/release.v1" &&
			labels?.owner === "helm" &&
			labels.name === release &&
			labels.version === String(revision) &&
			labels.status === "deployed" &&
			typeof stored.data?.release === "string" &&
			sha256(stored.data.release) === binding.input.releaseSha256,
		"HELM_BASELINE",
	);
	requireValue(!get(kube, "secret", history + (revision + 1), true), "HELM_SUCCESSOR");
	return decodeHelmRelease(stored.data.release);
}

function assertRelease(kube: Kubectl, binding: Binding) {
	const releaseRecord = record(kube, binding);
	requireValue(
		releaseRecord.name === release &&
			releaseRecord.namespace === namespace &&
			releaseRecord.version === revision &&
			releaseRecord.info?.status === "deployed" &&
			releaseRecord.config?.secrets?.directoryRuntime === runtimeName &&
			releaseRecord.config?.secrets?.directoryCa === trustName &&
			typeof releaseRecord.manifest === "string",
		"HELM_BASELINE",
	);
	const manifest = parseAllDocuments(releaseRecord.manifest)
		.map((doc) => {
			requireValue(!doc.errors.length, "HELM_BASELINE");
			return doc.toJSON();
		})
		.filter(Boolean);
	requireValue(
		!manifest.some((resource) => resource.kind === "Secret" && resource.metadata?.name === runtimeName),
		"RUNTIME_SECRET_IS_MANAGED",
	);
	for (const [name, assertMount] of [
		[directoryName, directoryMount],
		[apiName, apiMount],
	] as const) {
		const matches = manifest.filter(
			(resource) => resource.kind === "Deployment" && resource.metadata?.name === name,
		);
		requireValue(matches.length === 1 && matches[0].spec?.template?.spec, "HELM_BASELINE");
		assertMount(matches[0].spec.template.spec);
	}
}

function readBaseline(kube: Kubectl, binding: Binding, sourceCommit: string) {
	const { input } = binding;
	const supply = current(kube, "secret", supplyName);
	requireValue(
		supply.metadata.uid === binding.supplyUid && supply.metadata.resourceVersion === binding.supplyVersion,
		"INPUT_CHANGED",
	);
	try {
		assertDirectoryTarget(input.target, sourceCommit, current(kube, "namespace", "kube-system"), current(kube, "namespace", namespace));
	} catch {
		throw new DirectoryTlsError("ACK_4405_DIRECTORY_TLS_TARGET_MISMATCH");
	}
	assertRelease(kube, binding);
	const directory = current(kube, "deployment", directoryName);
	const api = current(kube, "deployment", apiName);
	for (const [object, expected] of [
		[directory, input.directory],
		[api, input.api],
	]) {
		requireValue(
			object.metadata.uid === expected.uid &&
				directoryTlsDigest(object.spec) === expected.specSha256 &&
				object.metadata.annotations?.["meta.helm.sh/release-name"] === release &&
				object.metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace,
			"DEPLOYMENT_CHANGED",
		);
	}
	requireValue(directory.spec.replicas === 1 && api.spec.replicas === 2, "DEPLOYMENT_CHANGED");
	directoryMount(directory.spec.template.spec);
	apiMount(api.spec.template.spec);
	const rs = current(kube, "replicaset", input.replicaSet.name);
	requireValue(rs.metadata.uid === input.replicaSet.uid && rs.spec?.replicas === 1, "REPLICASET_CHANGED");
	controller(rs, "Deployment", directoryName, directory.metadata.uid);
	directoryMount(rs.spec.template.spec);
	const ca = current(kube, "secret", trustName);
	// This is the API's public trust projection; the signing credential belongs elsewhere.
	requireValue(Object.keys(ca.data ?? {}).join() === "tls.crt", "TRUST_SECRET_NOT_PUBLIC");
	const caBundle = bytes(ca, "tls.crt");
	requireValue(ca.metadata.uid === input.ca.uid && sha256(caBundle) === input.ca.sha256, "TRUST_CHANGED");
	const runtime = current(kube, "secret", runtimeName);
	requireValue(
		runtime.metadata.uid === input.runtimeSecret.uid &&
			runtime.immutable !== true &&
			runtime.type === "Opaque" &&
			runtime.metadata.labels?.["app.kubernetes.io/managed-by"] !== "Helm" &&
			!runtime.metadata.ownerReferences?.length &&
			!runtime.metadata.annotations?.["meta.helm.sh/release-name"] &&
			!runtime.metadata.annotations?.["meta.helm.sh/release-namespace"] &&
			directoryTlsSecretBaseline(runtime) === input.runtimeSecret.baselineSha256,
		"RUNTIME_SECRET_CHANGED",
	);
	requireValue([binding.oldValue, binding.newValue].includes(runtime.data["tls.crt"]), "LEAF_CHANGED");
	return { runtime, caBundle };
}

function readPods(kube: Kubectl, binding: Binding) {
	const { replicaSet, oldPod } = binding.input;
	const checkPod = (pod: JsonObject) => {
		requireValue(
			pod.kind === "Pod" &&
				pod.metadata?.namespace === namespace &&
				pod.metadata.uid &&
				pod.metadata.resourceVersion &&
				pod.metadata.name.startsWith(replicaSet.name + "-"),
			"POD_IDENTITY",
		);
		controller(pod, "ReplicaSet", replicaSet.name, replicaSet.uid);
		directoryMount(pod.spec);
	};
	const { items } = JSON.parse(kube(["get", "pods", "-l", selector, "-o", "json"]));
	requireValue(Array.isArray(items), "POD_READBACK");
	for (const pod of items) checkPod(pod);
	const old = items.find((pod) => pod.metadata.name === oldPod.name);
	if (old) requireValue(old.metadata.uid === oldPod.uid, "OLD_POD_UID_CHANGED");
	else requireValue(!get(kube, "pod", oldPod.name, true), "OLD_POD_OUTSIDE_SELECTOR");
	const replacements = items.filter((pod) => pod.metadata.name !== oldPod.name);
	requireValue(
		replacements.length <= 1 &&
			(!old || old.metadata.deletionTimestamp || replacements.length === 0) &&
			replacements.every((pod) => pod.metadata.uid !== oldPod.uid && !pod.metadata.deletionTimestamp),
		"POD_CHANGED",
	);
	return { old, replacement: replacements[0] };
}

function sourceAllowed(env: NodeJS.ProcessEnv) {
	return (
		env.GITHUB_REPOSITORY === repository &&
		env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" &&
		env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF ===
			repository + "/.github/workflows/renew-ack-4405-directory-tls.yml@refs/heads/main" &&
		/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? "")
	);
}

function podReady(pod: JsonObject | undefined) {
	return pod?.status?.conditions?.some(
		(condition: JsonObject) => condition.type === "Ready" && condition.status === "True",
	) === true;
}

export async function runDirectoryTls(
	env: NodeJS.ProcessEnv,
	report: { stdout: (line: string) => void; stderr: (line: string) => void },
	{ kube, wait = () => delay(5000) }: Services,
) {
	const receipt = {
		kind: "ack-4405-directory-tls",
		executorSource: "",
		certificateUpdate: "not-attempted",
		oldPodOperation: "not-attempted",
		replacementReady: false,
		replacementPodUid: null as string | null,
		leafAdoption: "unconfirmed",
		apiDirectoryTlsVerified: false,
		administratorLoginVerified: false,
		c1OwnerVerified: false,
	};
	let patchDirectory: string | undefined;
	try {
		requireValue(sourceAllowed(env), "UNTRUSTED_SOURCE");
		receipt.executorSource = env.GITHUB_SHA!;
		const binding = readBinding(kube);
		const initial = readBaseline(kube, binding, receipt.executorSource);
		const pods = readPods(kube, binding);
		validateDirectoryCertificates({
			oldLeaf: binding.oldLeaf,
			newLeaf: binding.newLeaf,
			caBundle: initial.caBundle,
			signerSha256: binding.input.ca.signerSha256,
			originalKey: bytes(initial.runtime, "tls.key"),
		});
		if (initial.runtime.data["tls.crt"] === binding.oldValue) {
			requireValue(pods.old && !pods.old.metadata.deletionTimestamp, "BOUND_OLD_POD_REQUIRED");
			const patch = JSON.stringify([
				{
					op: "test",
					path: "/metadata/uid",
					value: initial.runtime.metadata.uid,
				},
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: initial.runtime.metadata.resourceVersion,
				},
				{ op: "test", path: "/data/tls.crt", value: binding.oldValue },
				{ op: "replace", path: "/data/tls.crt", value: binding.newValue },
			]);
			// kubectl reopens --patch-file by path. Node's Linux child stdin is a socket.
			patchDirectory = mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "ack-directory-patch-"));
			const patchFile = join(patchDirectory, "certificate.json");
			writeFileSync(patchFile, patch, { mode: 0o600, flag: "wx" });
			const args = ["patch", "secret", runtimeName, "--type=json", "--patch-file=" + patchFile, "-o", "json"];
			const preview = JSON.parse(kube([...args, "--dry-run=server"]));
			requireValue(
				directoryTlsSecretBaseline(preview) === binding.input.runtimeSecret.baselineSha256 &&
					preview.data["tls.crt"] === binding.newValue,
				"SECRET_DRY_RUN_DRIFT",
			);
			const observed = readBaseline(kube, binding, receipt.executorSource);
			const beforeWrite = readPods(kube, binding).old;
			requireValue(
				observed.runtime.metadata.resourceVersion === initial.runtime.metadata.resourceVersion &&
					observed.runtime.data["tls.crt"] === binding.oldValue &&
					beforeWrite &&
					!beforeWrite.metadata.deletionTimestamp &&
					beforeWrite.metadata.resourceVersion === pods.old.metadata.resourceVersion,
				"PREWRITE_DRIFT",
			);
			receipt.certificateUpdate = "unknown";
			try {
				kube(args);
			} catch {
				/* The named Secret readback settles the write. */
			}
		}
		const confirmed = readBaseline(kube, binding, receipt.executorSource);
		requireValue(confirmed.runtime.data["tls.crt"] === binding.newValue, "SECRET_WRITE_NOT_CONFIRMED");
		receipt.certificateUpdate = "confirmed";
		const { old } = readPods(kube, binding);
		if (old && !old.metadata.deletionTimestamp) {
			const beforeDelete = readBaseline(kube, binding, receipt.executorSource);
			requireValue(
				beforeDelete.runtime.metadata.resourceVersion === confirmed.runtime.metadata.resourceVersion &&
					beforeDelete.runtime.data["tls.crt"] === binding.newValue,
				"PREDELETE_DRIFT",
			);
			receipt.oldPodOperation = "unknown";
			try {
				kube(
					["delete", "--raw", `/api/v1/namespaces/${namespace}/pods/${binding.input.oldPod.name}`, "-f", "-"],
					JSON.stringify({
						apiVersion: "v1",
						kind: "DeleteOptions",
						preconditions: {
							uid: old.metadata.uid,
							resourceVersion: old.metadata.resourceVersion,
						},
					}),
				);
				receipt.oldPodOperation = "accepted";
			} catch {
				const result = readPods(kube, binding).old;
				requireValue(!result || result.metadata.deletionTimestamp, "POD_DELETE_NOT_CONFIRMED");
				receipt.oldPodOperation = result ? "terminating" : "original-absent";
			}
		} else {
			receipt.oldPodOperation = old ? "terminating" : "original-absent";
		}
		for (let attempt = 0; attempt < 48; attempt++) {
			const { old, replacement } = readPods(kube, binding);
			if (!old && replacement && podReady(replacement)) {
				const result = readBaseline(kube, binding, receipt.executorSource);
				const again = readPods(kube, binding);
				requireValue(
					result.runtime.data["tls.crt"] === binding.newValue &&
						!again.old &&
						again.replacement?.metadata.uid === replacement.metadata.uid &&
						podReady(again.replacement),
					"POST_REPLACEMENT_DRIFT",
				);
				receipt.replacementReady = true;
				receipt.replacementPodUid = again.replacement.metadata.uid;
				// Only the two original API instances can reach this TLS endpoint.
				receipt.leafAdoption = "awaiting-api-tls";
				return 0;
			}
			await wait();
		}
		throw new DirectoryTlsError("ACK_4405_DIRECTORY_TLS_REPLACEMENT_UNCONFIRMED");
	} catch (error) {
		report.stderr(error instanceof DirectoryTlsError ? error.message : "ACK_4405_DIRECTORY_TLS_FAILED");
		return 1;
	} finally {
		if (patchDirectory) rmSync(patchDirectory, { recursive: true, force: true });
		report.stdout(JSON.stringify(receipt));
	}
}

async function main() {
	const env = process.env;
	const trustFile = "/etc/agent-infra/kube-ca/ca.crt";
	requireValue(
		sourceAllowed(env) &&
			/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? "") &&
			env.RUNNER_TEMP &&
			existsSync(trustFile),
		"EXECUTOR_CONFIGURATION",
	);
	const temp = mkdtempSync(join(env.RUNNER_TEMP, "ack-directory-tls-"));
	try {
		const config = join(temp, "kubeconfig");
		writeFileSync(
			config,
			oidcKubeconfig(
				env.KUBERNETES_OIDC_AUDIENCE!,
				fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)),
				trustFile,
			),
			{ mode: 0o600 },
		);
		process.exitCode = await runDirectoryTls(
			env,
			{ stdout: console.log, stderr: console.error },
			{
				kube: (args, input) =>
					execFileSync(
						"kubectl",
						["--kubeconfig", config, "--namespace", namespace, "--request-timeout=20s", ...args],
						{
							input,
							stdio: ["pipe", "pipe", "pipe"],
							encoding: "utf8",
							timeout: 25_000,
							maxBuffer: 32 * 1024 * 1024,
						},
					),
			},
		);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await main();
	} catch {
		console.error("ACK_4405_DIRECTORY_TLS_EXECUTOR_FAILED");
		process.exitCode = 1;
	}
}

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
	digest,
	projectSnapshot,
	readerFailures,
	type Scope,
	sha256,
	uid,
	validScope,
} from "./managed-runtime-acceptance-reader.ts";

const namespace = "agent-infra";
const deployment = "agent-infra-api";
const container = "platform-api";
const maximumPinAgeMs = 15 * 60_000;
const apiName = /^agent-infra-api-[a-z0-9-]{1,46}$/u;
const configurationName = /^[a-z0-9][a-z0-9.-]{0,240}-[a-f0-9]{10}$/u;
const imageId = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\w./:-]+@)?sha256:[a-f0-9]{64}$/u;
const image = /^[\w./:@-]{1,253}$/u;

// Usage: node managed-runtime-acceptance-readback.ts --kubeconfig /existing/reader < verified-pins.json
// Pin the deployment from its verified production receipt and read-only metadata;
// the Agent, unique Owner and template come from the original Owner's API receipt.
type Pins = Scope & {
	verifiedAt: string;
	sourceSha: string;
	version: string;
	helmRevision: number;
	namespaceUid: string;
	deploymentUid: string;
	deploymentGeneration: number;
	podName: string;
	podUid: string;
	apiImage: string;
	apiImageId: string;
	configurationName: string;
};

const failures = [
	...readerFailures,
	"MANAGED_RUNTIME_INPUT_INVALID",
	"MANAGED_RUNTIME_KUBERNETES_READ_FAILED",
	"MANAGED_RUNTIME_READER_IDENTITY_MISMATCH",
	"MANAGED_RUNTIME_REPLICA_READ_FAILED",
	"MANAGED_RUNTIME_REPLICA_EXEC_DENIED",
] as const;
type Failure = (typeof failures)[number];

class ReadbackError extends Error {
	constructor(code: Failure) {
		super(code);
	}
}
const sourceMismatch = () => new ReadbackError("MANAGED_RUNTIME_SOURCE_MISMATCH");
const inputInvalid = () => new ReadbackError("MANAGED_RUNTIME_INPUT_INVALID");
const matches = (value: string, pattern: RegExp) =>
	typeof value === "string" && pattern.test(value);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

function fresh(pins: Pins) {
	const time = Date.parse(pins.verifiedAt);
	return matches(pins.verifiedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u) &&
		time <= Date.now() && Date.now() - time <= maximumPinAgeMs;
}

function readPins(): Pins {
	try {
		const bytes = readFileSync(0, "utf8");
		if (bytes.length > 8_192) throw inputInvalid();
		const pins = JSON.parse(bytes) as Pins;
		if (!validScope(pins) || !fresh(pins) ||
			!matches(pins.sourceSha, /^[a-f0-9]{40}$/u) ||
			!matches(pins.version, /^v\d+\.\d+\.\d+$/u) ||
			![pins.helmRevision, pins.deploymentGeneration].every(positive) ||
			![pins.namespaceUid, pins.deploymentUid, pins.podUid].every(value => matches(value, uid)) ||
			!matches(pins.podName, apiName) || !matches(pins.apiImage, image) ||
			!matches(pins.apiImageId, imageId) ||
			!matches(pins.configurationName, configurationName) ||
			!matches(pins.configurationSha256, digest)) throw inputInvalid();
		return pins;
	} catch {
		throw inputInvalid();
	}
}

const metadataFields = (...paths: string[]) =>
	"jsonpath=" + paths.map(path => `{${path}}`).join('{"\\n"}');

function runKubectl(kubeconfig: string, args: string[], input?: string) {
	const result = spawnSync("kubectl", [
		"--kubeconfig", kubeconfig, "--request-timeout=12s", "-n", namespace, ...args,
	], { encoding: "utf8", input, timeout: 30_000, maxBuffer: 65_536 });
	if (result.status !== 0) {
		if (input !== undefined) {
			const code = readerFailures.find(value => value === result.stderr?.split("\n", 1)[0]);
			throw new ReadbackError(code ?? "MANAGED_RUNTIME_REPLICA_READ_FAILED");
		}
		throw new ReadbackError(args[0] === "auth" && args[1] === "can-i"
			? "MANAGED_RUNTIME_REPLICA_EXEC_DENIED" : "MANAGED_RUNTIME_KUBERNETES_READ_FAILED");
	}
	return result.stdout;
}

function verifyReplica(kubeconfig: string, pins: Pins) {
	const get = (kind: string, name: string, ...fields: string[]) =>
		runKubectl(kubeconfig, ["get", kind, name, "-o", metadataFields(...fields)]).split("\n");
	const [namespaceUid, phase, namespaceDeletion] = get(
		"namespace", namespace, ".metadata.uid", ".status.phase", ".metadata.deletionTimestamp",
	);
	const [deploymentUid, generation, observedGeneration, deploymentNamespace, deploymentDeletion, deploymentImage, deploymentConfig, rolloutRevision] = get(
		"deployment", deployment, ".metadata.uid", ".metadata.generation", ".status.observedGeneration",
		".metadata.namespace", ".metadata.deletionTimestamp",
		`.spec.template.spec.containers[?(@.name=="${container}")].image`,
		'.spec.template.spec.volumes[?(@.name=="api-configuration")].secret.secretName',
		'.metadata.annotations.deployment\\.kubernetes\\.io/revision',
	);
	const [podUid, podNamespace, podDeletion, ready, replicaSet, replicaSetUid, podImage, runningImageId, podConfig, mountPath, readOnly] = get(
		"pod", pins.podName, ".metadata.uid", ".metadata.namespace", ".metadata.deletionTimestamp",
		'.status.conditions[?(@.type=="Ready")].status',
		'.metadata.ownerReferences[?(@.controller==true)].name',
		'.metadata.ownerReferences[?(@.controller==true)].uid',
		`.spec.containers[?(@.name=="${container}")].image`,
		`.status.containerStatuses[?(@.name=="${container}")].imageID`,
		'.spec.volumes[?(@.name=="api-configuration")].secret.secretName',
		`.spec.containers[?(@.name=="${container}")].volumeMounts[?(@.name=="api-configuration")].mountPath`,
		`.spec.containers[?(@.name=="${container}")].volumeMounts[?(@.name=="api-configuration")].readOnly`,
	);
	if (
		namespaceUid !== pins.namespaceUid || phase !== "Active" || namespaceDeletion !== "" ||
		deploymentUid !== pins.deploymentUid || generation !== String(pins.deploymentGeneration) ||
		generation !== observedGeneration || deploymentNamespace !== namespace || deploymentDeletion !== "" ||
		deploymentImage !== pins.apiImage || deploymentConfig !== pins.configurationName ||
		podUid !== pins.podUid || podNamespace !== namespace || podDeletion !== "" || ready !== "True" ||
		!replicaSet || !apiName.test(replicaSet) || !replicaSetUid || !uid.test(replicaSetUid) ||
		podImage !== deploymentImage || runningImageId !== pins.apiImageId || podConfig !== deploymentConfig ||
		mountPath !== "/app/deployment" || readOnly !== "true"
	) throw sourceMismatch();
	const [liveUid, liveNamespace, deletion, parentKind, parentName, parentUid, replicaImage, replicaConfig, replicaRevision] = get(
		"replicaset", replicaSet, ".metadata.uid", ".metadata.namespace", ".metadata.deletionTimestamp",
		'.metadata.ownerReferences[?(@.controller==true)].kind',
		'.metadata.ownerReferences[?(@.controller==true)].name',
		'.metadata.ownerReferences[?(@.controller==true)].uid',
		`.spec.template.spec.containers[?(@.name=="${container}")].image`,
		'.spec.template.spec.volumes[?(@.name=="api-configuration")].secret.secretName',
		'.metadata.annotations.deployment\\.kubernetes\\.io/revision',
	);
	if (liveUid !== replicaSetUid || liveNamespace !== namespace || deletion !== "" ||
		parentKind !== "Deployment" || parentName !== deployment || parentUid !== deploymentUid ||
		replicaImage !== deploymentImage || replicaConfig !== deploymentConfig ||
		!rolloutRevision || !/^[1-9]\d*$/u.test(rolloutRevision) || replicaRevision !== rolloutRevision || !fresh(pins))
		throw sourceMismatch();
}

function readerIdentity(kubeconfig: string) {
	const identity = JSON.parse(runKubectl(kubeconfig, ["auth", "whoami", "-o", "json"]));
	const username: unknown = identity?.status?.userInfo?.username;
	if (typeof username !== "string" || !username || username === "system:anonymous" ||
		username.startsWith("system:serviceaccount:agent-infra-deployer:"))
		throw new ReadbackError("MANAGED_RUNTIME_READER_IDENTITY_MISMATCH");
	return sha256(username);
}

function collect(kubeconfig: string, pins: Pins) {
	const readerIdentitySha256 = readerIdentity(kubeconfig);
	verifyReplica(kubeconfig, pins);
	if (runKubectl(kubeconfig, ["auth", "can-i", "create", `pods/${pins.podName}`,
		"--subresource=exec"]).trim() !== "yes")
		throw new ReadbackError("MANAGED_RUNTIME_REPLICA_EXEC_DENIED");
	const script = readFileSync(new URL("./managed-runtime-acceptance-reader.ts", import.meta.url), "utf8");
	const { agentId, ownerId, templateId, configurationSha256 } = pins;
	const response = runKubectl(kubeconfig, [
		"exec", "-i", pins.podName, "-c", container, "--",
		"node", "--input-type=module-typescript", "-e", script,
	], JSON.stringify({ agentId, ownerId, templateId, configurationSha256 }));
	const snapshot = projectSnapshot(JSON.parse(response), agentId);
	verifyReplica(kubeconfig, pins);
	if (readerIdentity(kubeconfig) !== readerIdentitySha256)
		throw new ReadbackError("MANAGED_RUNTIME_READER_IDENTITY_MISMATCH");
	return {
		schemaVersion: 1,
		agentId,
		source: {
			namespace,
			sourceSha: pins.sourceSha, version: pins.version, helmRevision: pins.helmRevision,
			pinsVerifiedAt: pins.verifiedAt, readerSha256: sha256(script), readerIdentitySha256,
			namespaceUid: pins.namespaceUid, deploymentUid: pins.deploymentUid,
			deploymentGeneration: pins.deploymentGeneration, apiPodUid: pins.podUid,
			apiImageId: pins.apiImageId, configurationSha256,
		},
		...snapshot,
	};
}

if (import.meta.main) {
	try {
		const [flag, kubeconfig, ...extra] = process.argv.slice(2);
		if (flag !== "--kubeconfig" || !kubeconfig || !isAbsolute(kubeconfig) || extra.length)
			throw inputInvalid();
		const snapshot = collect(kubeconfig, readPins());
		process.stdout.write(JSON.stringify(snapshot) + "\n");
		if (!snapshot.inFlight.complete) {
			process.stderr.write("MANAGED_RUNTIME_LEDGER_INCOMPLETE\n");
			process.exitCode = 1;
		}
	} catch (error) {
		const code = failures.find(value => error instanceof Error && value === error.message);
		process.stderr.write((code ?? "MANAGED_RUNTIME_REPLICA_READ_FAILED") + "\n");
		process.exitCode = 1;
	}
}

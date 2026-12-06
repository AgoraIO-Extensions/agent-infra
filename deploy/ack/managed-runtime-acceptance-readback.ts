import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { validatePublicationRun } from "../release/image-mirror.ts";
import { previewArtifactReader } from "../release/preview-artifact.ts";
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
const repository = "AgoraIO-Extensions/agent-infra";
const repositoryId = 1316991471;
const productionWorkflow = ".github/workflows/deploy-production.yml";
const statusTitle = "workflow_dispatch | deploy-production | status";
const readCommands = /^workflow_dispatch \| deploy-production \| (status|verify|diff)$/u;
const maximumPinAgeMs = 15 * 60_000;
const apiName = /^agent-infra-api-[a-z0-9-]{1,46}$/u;
const configurationName = /^[a-z0-9][a-z0-9.-]{0,240}-[a-f0-9]{10}$/u;
const imageId = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\w./:-]+@)?sha256:[a-f0-9]{64}$/u;
const image = /^[\w./:@-]{1,253}$/u;

// Usage: node managed-runtime-acceptance-readback.ts --kubeconfig /existing/reader < verified-pins.json
// Provide the existing production status run/attempt and pin the deployment and read-only metadata;
// the Agent, unique Owner and template come from the original Owner's API receipt.
type Pins = Scope & {
	verifiedAt: string;
	sourceSha: string;
	version: string;
	helmRevision: number;
	statusRun: number;
	statusAttempt: number;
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
	"MANAGED_RUNTIME_RELEASE_UNAVAILABLE",
	"MANAGED_RUNTIME_RELEASE_CHANGED",
	"MANAGED_RUNTIME_RELEASE_HISTORY_UNAVAILABLE",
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
			![pins.helmRevision, pins.statusRun, pins.statusAttempt, pins.deploymentGeneration].every(positive) ||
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

type ProductionRun = {
	id: number;
	run_attempt: number;
	head_sha: string;
	display_title: string;
	status: string;
	conclusion: string | null;
	run_started_at: string;
	updated_at: string;
};

function readProductionHistory(reader: ReturnType<typeof previewArtifactReader>, workflowId: number): ProductionRun[] {
	try {
		const pageSize = 100;
		const pages = reader.json(
			`actions/workflows/deploy-production.yml/runs?branch=main&event=workflow_dispatch&per_page=${pageSize}`,
			true,
		);
		const total = pages?.[0]?.total_count;
		if (!Array.isArray(pages) || !positive(total) || pages.length !== Math.ceil(total / pageSize) ||
			!pages.every((page, pageIndex) => page?.total_count === total && Array.isArray(page.workflow_runs) &&
				page.workflow_runs.length === Math.min(pageSize, total - pageIndex * pageSize)))
			throw new Error();

		const runs = pages.flatMap(page => page.workflow_runs);
		if (new Set(runs.map(run => run?.id)).size !== total ||
			runs.some(run => !positive(run?.id) || !positive(run.run_attempt) || run.workflow_id !== workflowId ||
				run.head_branch !== "main" || run.event !== "workflow_dispatch" ||
				run.repository?.id !== repositoryId || run.head_repository?.id !== repositoryId ||
				typeof run.status !== "string" || typeof run.display_title !== "string" ||
				!Number.isFinite(Date.parse(run.run_started_at)) || !Number.isFinite(Date.parse(run.updated_at))))
			throw new Error();
		return runs;
	} catch {
		throw new ReadbackError("MANAGED_RUNTIME_RELEASE_HISTORY_UNAVAILABLE");
	}
}

function verifiedRelease(pins: Pins) {
	const reader = previewArtifactReader(process.env, process.env.GH_TOKEN, tmpdir());
	const { statusRun, statusAttempt } = pins;
	const trustedRun = (run: { repository?: { id?: number; full_name?: string }; head_repository?: { id?: number } }) =>
		run?.repository?.id === repositoryId && run.repository.full_name === repository &&
		run.head_repository?.id === repositoryId;
	const readArtifact = (run: number, name: string, member: string, head: string, branch: string) => {
		const artifact = reader.readVerified(run, name, member);
		const origin = artifact?.run;
		if (!artifact || origin?.id !== run || origin.repository_id !== repositoryId ||
			origin.head_repository_id !== repositoryId || origin.head_sha !== head || origin.head_branch !== branch)
			throw sourceMismatch();
		return artifact;
	};
	const current = (startedAt: number) => startedAt <= Date.now() && Date.now() - startedAt <= maximumPinAgeMs;
	try {
		const run = reader.json(`actions/runs/${statusRun}/attempts/${statusAttempt}`);
		const start = Date.parse(run.run_started_at);
		if (!trustedRun(run) || run.id !== statusRun || run.run_attempt !== statusAttempt || !positive(run.workflow_id) ||
			run.path?.split("@", 1)[0] !== productionWorkflow || run.event !== "workflow_dispatch" ||
			run.head_branch !== "main" || !matches(run.head_sha, /^[a-f0-9]{40}$/u) ||
			run.display_title !== statusTitle || run.status !== "completed" || run.conclusion !== "success" || !current(start))
			throw sourceMismatch();
		const status = readArtifact(statusRun, `deploy-plan-receipt-${statusAttempt}`, "deploy-receipt.json", run.head_sha, "main");
		const record = JSON.parse(status.text);
		const revision = Array.isArray(record.history) && record.history.at(-1);
		const { sourceSha, version, publication } = record;
		if (record.kind !== "agent-infra-production-deploy" || record.schemaVersion !== 1 ||
			record.command !== "status" || record.phase !== "plan" || record.passed !== true ||
			record.run?.id !== String(statusRun) || record.run?.attempt !== String(statusAttempt) ||
			revision?.status !== "deployed" || revision.revision !== record.revisionBefore ||
			revision.revision !== pins.helmRevision || sourceSha !== pins.sourceSha || version !== pins.version ||
			!positive(publication?.runId) || !positive(publication?.attempt))
			throw sourceMismatch();

		const { runId, attempt } = publication;
		const producer = reader.json(`actions/runs/${runId}/attempts/${attempt}`);
		if (!trustedRun(producer) || producer.event !== "push" || producer.head_branch !== version ||
			producer.head_sha !== sourceSha || validatePublicationRun(producer, String(runId), String(attempt)) !== sourceSha)
			throw sourceMismatch();
		const indexes = readArtifact(runId, `published-platform-indexes-${sourceSha}-${attempt}`,
			"published-platform-indexes.jsonl", sourceSha, version);
		const [apiImage, ...duplicates] = indexes.text.trim().split("\n").map(line => JSON.parse(line))
			.filter(row => row.reference === `ghcr.io/agoraio-extensions/agent-infra/platform-api:${version}` && row.sourceTag === undefined);
		const apiDigest = apiImage?.platformDigests?.["linux/amd64"];
		if (!apiImage || duplicates.length > 0 || apiImage.commitSha !== sourceSha ||
			apiImage.digest !== apiImage.indexDigest || !matches(apiImage.indexDigest, /^sha256:[a-f0-9]{64}$/u) ||
			!matches(apiDigest, /^sha256:[a-f0-9]{64}$/u) || !pins.apiImage.endsWith(`/platform-api@${apiDigest}`))
			throw sourceMismatch();

		// Recheck both sides of the sample. The status workflow independently reads
		// Helm, while the protected write queue identifies possible later changes.
		let initialHistory: string | undefined;
		const confirmStable = () => {
			const runs = readProductionHistory(reader, run.workflow_id);
			const history = sha256(JSON.stringify(runs.map(candidate => [candidate.id, candidate.run_attempt])));
			if (!current(start) || (initialHistory !== undefined && initialHistory !== history) ||
				!runs.some(candidate => candidate.id === statusRun && candidate.run_attempt === statusAttempt &&
					candidate.head_sha === run.head_sha && candidate.status === "completed" && candidate.conclusion === "success") ||
				runs.some(candidate => !readCommands.test(candidate.display_title) &&
					(candidate.status !== "completed" ||
						Math.max(Date.parse(candidate.run_started_at), Date.parse(candidate.updated_at)) >= start)))
				throw new ReadbackError("MANAGED_RUNTIME_RELEASE_CHANGED");
			initialHistory = history;
		};
		return {
			confirmStable, sourceSha, version, helmRevision: revision.revision,
			statusRun, statusAttempt, statusReceiptDigest: status.digest,
			publicationRun: runId, publicationAttempt: attempt, publicationReceiptDigest: indexes.digest,
			apiIndexDigest: apiImage.indexDigest, apiImageDigest: apiDigest,
		};
	} catch (error) {
		if (error instanceof ReadbackError) throw error;
		throw new ReadbackError("MANAGED_RUNTIME_RELEASE_UNAVAILABLE");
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

function verifyReplica(kubeconfig: string, pins: Pins, publishedImageDigest: string) {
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
		podImage !== deploymentImage || runningImageId !== pins.apiImageId ||
		runningImageId?.match(/sha256:[a-f0-9]{64}$/u)?.[0] !== publishedImageDigest || podConfig !== deploymentConfig ||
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
	const { confirmStable, ...release } = verifiedRelease(pins);
	confirmStable();
	const readerIdentitySha256 = readerIdentity(kubeconfig);
	verifyReplica(kubeconfig, pins, release.apiImageDigest);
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
	verifyReplica(kubeconfig, pins, release.apiImageDigest);
	if (readerIdentity(kubeconfig) !== readerIdentitySha256)
		throw new ReadbackError("MANAGED_RUNTIME_READER_IDENTITY_MISMATCH");
	confirmStable();
	return {
		schemaVersion: 1,
		agentId,
		source: {
			namespace,
			...release,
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

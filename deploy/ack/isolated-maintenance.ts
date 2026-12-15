import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { planFromRun, targetReference, validatePublicationRun } from "../release/image-mirror.ts";
import { activeWorkerSpecs, hasOnlyImagePullSecret, isolatedAckMirrorPrefix } from "./active-codex-trial.ts";
import { configurationMount, workerNetworkFiles } from "./configuration-source-preflight.ts";
import { inClusterKubernetesServer, kubernetesOidcToken, oidcKubeconfig } from "./github-oidc-credential.ts";
import { githubAssemblyEvidence } from "./isolated-publication-plan.ts";
import type { RecoveryPlanProof, RecoveryPreparationProof } from "./isolated-recovery-adoption.ts";
import { decodeHelmRelease } from "./copy-helm-history.ts";

import {
	candidateReceiptName, assertRecoveryCandidateVacant, claimRecoveryCandidate, publishRecoveryCandidate, RecoveryCandidateError, recoveryPublication,
	type RecoveryQualificationIntent,
} from "./isolated-recovery-candidate.ts";

import { assertQualificationFresh, assertQualificationJob, qualificationAbsence, qualificationActor, qualificationGuardStamps, qualificationImageTransportEvidence, readQualificationScope, verifyQualificationWindow } from "./isolated-recovery-qualification.ts";

import { formatQualificationFailure, qualificationFailure, qualificationLifecycleFailureCodes, readQualificationFailure, withMaintenanceDirectoryFailure } from "./template-preflight-failure-codes.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const inputSecret = "ack4405-maintenance";
const workerName = "agent-infra-worker";
const workflowRef = repository + "/.github/workflows/maintain-ack-4405.yml@refs/heads/main";
const ca = "/etc/agent-infra/kube-ca/ca.crt";
const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const numberPattern = /^[1-9][0-9]*$/u;
const runtimeDigestEnv = "AGENT_INFRA_RUNTIME_IMAGE_DIGEST";
const runtimeRepositoryEnv = "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY";
const codexImageEnv = "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE";
const validationKey = "template-validation-codex.json";
const coreDrainCommands = new Set(["plan-core-drain", "drain-core", "core-drain-status"]);
// Fixed diagnostic codes emitted by the template-model-preflight CLI.
const recoveryPreflightFailureCodes = new Set([
	"ACK_TEMPLATE_PREFLIGHT_FAILED",
	"PREFLIGHT_TRIAL_JOB_INVALID",
	"PREFLIGHT_TRIAL_WORKER_INVALID",
	"PREFLIGHT_TARGET_INVALID",
	"TEMPLATE_POD_READINESS_FAILED",
	"PORT_FORWARD_FAILED",
	"PORT_FORWARD_TIMEOUT",
	"TEMPLATE_PREFLIGHT_FAILED",
	"CAPACITY_MEASUREMENT_INVALID",
	"PREFLIGHT_CLEANUP_FAILED",
	"PREFLIGHT_PRIVATE_CLEANUP_FAILED",
]);
const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("../..", import.meta.url));
const deployments = {
	web: ["agent-infra-web", "web"],
	"platform-api": ["agent-infra-api", "platform-api"],
	"platform-worker": ["agent-infra-worker", "platform-worker"],
	"enterprise-directory-sync": ["agent-infra-directory", "directory"],
} as const;

type Publication = { run: string; attempt: string; source: string };
type Target = { namespace: string; namespaceUid: string; clusterUid: string; installationId: string };
type Inputs = {
	schemaVersion: 1;
	release: string;
	target: Target;
	app: Publication;
	codex: Publication;
	workerConfiguration: { name: string; sha256: string };
	recoveryQualification?: Record<string, unknown>;
	recoveryQualificationIntent?: RecoveryQualificationIntent;
	repair: {
		revision: number;
		helmHistoryRetained?: boolean;
		releaseSha256: string;
		previousDigest: string;
		runtimeHostDigest: string;
	};
};
type Image = { name: string; digest: string; source: string };
type RecordValue = Record<string, any>;
type ReadKubernetes = (...args: string[]) => RecordValue;

class MaintenanceError extends Error {}
function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new MaintenanceError("ACK_4405_" + code);
}

export function assertMaintenanceSource(env: NodeJS.ProcessEnv) {
	requireValue(
		env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === workflowRef && sourcePattern.test(env.GITHUB_SHA ?? ""),
		"UNTRUSTED_SOURCE",
	);
}

function sha256(bytes: string | Buffer) {
	return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function command(file: string, args: string[], options: {
	env?: NodeJS.ProcessEnv; timeout?: number; cwd?: string; input?: string;
	stdio?: ["pipe", "pipe", "pipe", ...number[]];
} = {}) {
	// Child stderr and exceptions can include Helm values, credential paths or response bodies.
	return execFileSync(file, args, {
		encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
		...options, timeout: options.timeout ?? 90_000,
	});
}

export function renderRecoveryPreparation(kube: (args: string[]) => string, chart: string, values: string, run: typeof command = command) {
	const kubeVersion = JSON.parse(kube(["version", "-o", "json"])).serverVersion?.gitVersion;
	requireValue(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion),
		"ADOPTION_SERVER_VERSION_INVALID");
	return run("helm", [
		"template", release, chart, "--namespace", namespace,
		"--kube-version", kubeVersion, "--is-upgrade", "--no-hooks", "-f", "-",
	], { input: values, timeout: 90_000 });
}

export function recoveryHelmUpgrade({
	directory, kubeconfig, history, planTarget, render, run, helm = "helm",
}: {
	directory: string;
	kubeconfig: string;
	history: object;
	planTarget?: () => Promise<{ server: URL; ca?: Buffer; token?: string }>;
	render: (chart: string, values: string) => string;
	run: (...args: Parameters<typeof command>) => string | Promise<string>;
	helm?: string;
}) {
	return async (dryRun: boolean, chart: string, values: string, expectedHash?: string) => {
		if (dryRun && planTarget) {
			const rendered = documents(render(chart, values));
			const configurationSecrets = Object.fromEntries(([
				["api", "agent-infra-api"], ["worker", "agent-infra-worker"],
			] as const).map(([component, name]) => {
				const object = rendered.find(object => object.kind === "Deployment" && object.metadata?.name === name);
				requireValue(object, "ADOPTION_PREPARATION_DRIFT");
				return [component, configurationMount(object.spec.template.spec, component).name];
			}));
			requireValue(new Set(Object.values(configurationSecrets)).size === 2, "ADOPTION_PREPARATION_DRIFT");
			const { planOriginalRecoveryUpgrade } = await import("./isolated-recovery-helm-plan.ts");
			return planOriginalRecoveryUpgrade({
				directory, helm, chart, release, namespace, values, history, configurationSecrets,
				target: await planTarget(),
			});
		}
		return JSON.parse(await run(helm, [
			"upgrade", release, chart, "--namespace", namespace, "--kubeconfig", kubeconfig,
			"--reset-values", "--no-hooks", "--history-max", "0", "-f", "-", "-o", "json",
			...(dryRun ? ["--dry-run=server"] : [
				"--wait", "--timeout", "10m", "--post-renderer", process.execPath,
				"--post-renderer-args", fileURLToPath(new URL("./isolated-publication-assembly.ts", import.meta.url)),
				"--post-renderer-args", "assert-rendered", "--post-renderer-args", expectedHash!,
			]),
		], { input: values, timeout: dryRun ? 90_000 : 630_000 }));
	};
}

// Last protected-main snapshot whose adoption writer could omit preparation.
const lastUnpreparedRecoverySource = "10ad22d9489ed1b0400303133c5af8b52f3503d9";

function verifyUnpreparedRecoverySource(source: string, run: typeof command) {
	requireValue(sourcePattern.test(source), "ADOPTION_PREPARATION_DRIFT");
	const comparison = JSON.parse(run("gh", [
		"api", `repos/${repository}/compare/${source}...${lastUnpreparedRecoverySource}?per_page=1`,
	]));
	requireValue(comparison.merge_base_commit?.sha === source && comparison.behind_by === 0 &&
		["ahead", "identical"].includes(comparison.status), "ADOPTION_PREPARATION_DRIFT");
}

export async function verifyRecoveryAdoptionRun(proof: RecoveryPreparationProof | RecoveryPlanProof, env: NodeJS.ProcessEnv,
	read = githubAssemblyEvidence(env.GH_TOKEN)) {
	const code = proof.kind === "ack-4405-recovery-adoption-plan-proof"
		? "ADOPTION_PLAN_UNVERIFIED" : "ADOPTION_PREPARATION_UNVERIFIED";
	try {
		const id = Number(proof.run);
		const attempt = Number(proof.attempt);
		requireValue(Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(attempt) && attempt > 0 &&
			numberPattern.test(proof.run) && numberPattern.test(proof.attempt) && proof.run !== env.GITHUB_RUN_ID,
			code);
		const path = `actions/runs/${id}/attempts/${attempt}`;
		const run = JSON.parse(await read(path));
		const sameRepo = (repo: RecordValue) => repo?.full_name === repository &&
			Number.isSafeInteger(repo.id) && String(repo.id) === env.GITHUB_REPOSITORY_ID &&
			Number.isSafeInteger(repo.owner?.id) && String(repo.owner.id) === env.GITHUB_REPOSITORY_OWNER_ID;
		const completed = (record: RecordValue) => record?.status === "completed" &&
			["success", "failure", "cancelled", "timed_out"].includes(record.conclusion);
		requireValue(run.id === id && run.run_attempt === attempt && run.path === ".github/workflows/maintain-ack-4405.yml" &&
			run.event === "workflow_dispatch" && run.head_branch === "main" && run.head_sha === proof.executorSource &&
			run.display_title === "workflow_dispatch | maintain-ack-4405 | plan-codex-recovery" &&
			sameRepo(run.repository) && sameRepo(run.head_repository) && completed(run), code);
		const jobs = JSON.parse(await read(path + "/jobs"));
		requireValue(jobs.total_count === 1 && jobs.jobs?.length === 1, code);
		const [job] = jobs.jobs;
		requireValue(Number.isSafeInteger(job.id) && job.id > 0 && job.name === "maintain" && job.run_id === id &&
			job.run_attempt === attempt && job.head_sha === run.head_sha && completed(job) &&
			job.steps?.filter((step: RecordValue) => step.name === "Download trusted executor code" && step.conclusion === "success").length === 1 &&
			job.steps?.filter((step: RecordValue) => step.name === "Maintain original ACK installation" && completed(step)).length === 1,
			code);
		const log = await read(`actions/jobs/${job.id}/logs`, "log");
		const receipts = log.split(/\r?\n/u).flatMap(line => {
			const match = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z (\{.*\})$/u.exec(line);
			if (!match?.[1]?.includes(proof.kind)) return [];
			const record = JSON.parse(match[1]);
			return record.kind === proof.kind ? [record] : [];
		});
		requireValue(receipts.length === 1 && isDeepStrictEqual(receipts[0], proof), code);
	} catch {
		throw new MaintenanceError("ACK_4405_" + code);
	}
}

function documents(manifest: string): RecordValue[] {
	return parseAllDocuments(manifest).map((document) => {
		requireValue(document.errors.length === 0, "MANIFEST_INVALID");
		return document.toJSON();
	}).filter(Boolean);
}

function deployment(manifest: RecordValue[], name: string) {
	const matches = manifest.filter((entry) => entry.kind === "Deployment" && entry.metadata?.name === name);
	requireValue(matches.length === 1, "MANIFEST_INVALID");
	return matches[0]!;
}

function container(resource: RecordValue, name: string) {
	const containers = resource.spec?.template?.spec?.containers?.filter((item: RecordValue) => item.name === name);
	requireValue(containers?.length === 1, "DEPLOYMENT_BINDING");
	return containers[0] as RecordValue;
}

function variable(worker: RecordValue, name: string) {
	const values = worker.env?.filter((item: RecordValue) => item.name === name);
	requireValue(!worker.envFrom?.length && values?.length === 1 && typeof values[0].value === "string" && !values[0].valueFrom, "DEPLOYMENT_BINDING");
	return values[0] as { value: string };
}

function parseInputs(bytes: Buffer): Inputs {
	const value = JSON.parse(bytes.toString("utf8"));
	const validPublication = (publication: Publication) => publication &&
		numberPattern.test(publication.run) && numberPattern.test(publication.attempt) && sourcePattern.test(publication.source);
	requireValue(value?.schemaVersion === 1 && value.release === release && value.target?.namespace === namespace &&
		validPublication(value.app) && validPublication(value.codex) &&
		/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(value.workerConfiguration?.name) &&
		digestPattern.test(value.workerConfiguration?.sha256) &&
		Number.isSafeInteger(value.repair?.revision) && value.repair.revision > 0 && value.repair.revision < Number.MAX_SAFE_INTEGER &&
		[value.repair?.releaseSha256, value.repair?.previousDigest, value.repair?.runtimeHostDigest].every((v) => digestPattern.test(v)) &&
		value.repair.previousDigest !== value.repair.runtimeHostDigest, "INPUT_INVALID");
	return value;
}

export async function officialPublication(reference: Publication, directory: string, runCommand: typeof command = command) {
	try {
		const api = (path: string, paginate = false) => JSON.parse(runCommand("gh", [
			"api", ...(paginate ? ["--paginate", "--slurp"] : []), "repos/" + repository + "/" + path,
		]));
		const run = api(`actions/runs/${reference.run}/attempts/${reference.attempt}`);
		requireValue(validatePublicationRun(run, reference.run, reference.attempt) === reference.source, "PUBLICATION_MISMATCH");
		const plan = await planFromRun(reference.run, reference.attempt, api, async (name, file) => {
			const destination = join(directory, name);
			runCommand("gh", ["run", "download", reference.run, "--repo", repository, "--name", name, "--dir", destination]);
			return readFileSync(join(destination, file), "utf8");
		});
		requireValue(plan.status === "planned" && plan.sourceSha === reference.source, "PUBLICATION_MISMATCH");
		return new Map(plan.images.map((image) => [image.name, image]));
	} catch {
		throw new MaintenanceError("ACK_4405_PUBLICATION_MISMATCH");
	}
}

export function assertMaintenanceImages(inputs: Inputs, app: Map<string, Image>, codex: Map<string, Image>, manifest: RecordValue[], live: RecordValue[]) {
	for (const [imageName, [deploymentName, containerName]] of Object.entries(deployments)) {
		const image = app.get(imageName);
		const declared = container(deployment(manifest, deploymentName), containerName).image;
		requireValue(image && (declared === image.source || declared === targetReference(isolatedAckMirrorPrefix, image).pinned) &&
			container(deployment(live, deploymentName), containerName).image === declared, "APP_IMAGE_MISMATCH");
	}
	const worker = container(deployment(manifest, "agent-infra-worker"), "platform-worker");
	const running = container(deployment(live, "agent-infra-worker"), "platform-worker");
	const runtime = app.get("agent-runtime-host");
	const runtimeDigest = variable(worker, runtimeDigestEnv).value;
	const runtimeRepository = variable(worker, runtimeRepositoryEnv).value;
	const codexImage = codex.get("agent-runtime-codex");
	const liveRuntimeDigest = variable(running, runtimeDigestEnv).value;
	requireValue(digestPattern.test(runtimeDigest) && digestPattern.test(liveRuntimeDigest) &&
		runtime?.digest === inputs.repair.runtimeHostDigest &&
		runtime.source === `${runtimeRepository}@${runtime.digest}` &&
		variable(running, runtimeRepositoryEnv).value === runtimeRepository, "RUNTIME_IMAGE_MISMATCH");
	requireValue(codexImage && variable(worker, codexImageEnv).value === codexImage.source &&
		variable(running, codexImageEnv).value === codexImage.source, "CODEX_IMAGE_MISMATCH");
	const publishedWorker = app.get("platform-worker")!;
	return {
		workerImage: running.image,
		workerPublication: { commitSha: inputs.app.source, source: publishedWorker.source, digest: publishedWorker.digest },
		runtimeDigest, liveRuntimeDigest, codexImage,
	};
}

function runtimeDigestPath(resource: RecordValue) {
	const containers = resource.spec?.template?.spec?.containers;
	const worker = container(resource, "platform-worker");
	const entry = variable(worker, runtimeDigestEnv);
	return ["spec", "template", "spec", "containers", containers.indexOf(worker), "env", worker.env.indexOf(entry), "value"] as const;
}

function workerDigestPatch(worker: RecordValue, previous: string, corrected: string) {
	const [uid, version] = resourceStamp(worker);
	const path = runtimeDigestPath(worker);
	requireValue(variable(container(worker, "platform-worker"), runtimeDigestEnv).value === previous, "STALE_REPAIR");
	const location = "/" + path.join("/");
	return [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: version },
		{ op: "test", path: location, value: previous },
		{ op: "replace", path: location, value: corrected },
	];
}

function assertOnlyWorkerDigestChanged(previous: RecordValue, observed: RecordValue, corrected: string, afterRollout = false) {
	const expected = structuredClone(previous.spec);
	variable(container({ spec: expected }, "platform-worker"), runtimeDigestEnv).value = corrected;
	const identity = ({ metadata }: RecordValue) => {
		const { generation, resourceVersion, managedFields, ...fields } = metadata;
		if (afterRollout && fields.annotations) {
			const { ["deployment.kubernetes.io/revision"]: revision, ...annotations } = fields.annotations;
			fields.annotations = annotations;
		}
		return fields;
	};
	requireValue(isDeepStrictEqual(identity(previous), identity(observed)) &&
		isDeepStrictEqual(expected, observed.spec), "WORKER_PATCH_DRIFT");
}

function resourceStamp(resource: RecordValue) {
	const meta = resource.metadata;
	requireValue(meta?.uid && meta.resourceVersion && !meta.deletionTimestamp, "RESOURCE_IDENTITY");
	return [meta.uid, meta.resourceVersion];
}

export function assertTarget(target: Target, sourceCommit: string, cluster: RecordValue, installed: RecordValue) {
	const labels = installed.metadata?.labels;
	requireValue(/^[a-f0-9]{40}$/u.test(sourceCommit) && target.namespace === namespace && installed.metadata?.name === namespace &&
		typeof target.namespaceUid === "string" && target.namespaceUid !== "" && target.namespaceUid === installed.metadata.uid &&
		typeof target.clusterUid === "string" && target.clusterUid !== "" && target.clusterUid === cluster.metadata?.uid &&
		typeof target.installationId === "string" && target.installationId !== "" &&
		target.installationId === labels?.["agent-infra.agora.io/bootstrap-id"] &&
		!cluster.metadata.deletionTimestamp && !installed.metadata.deletionTimestamp, "TARGET_MISMATCH");
	return { namespace, namespaceUid: target.namespaceUid, clusterUid: target.clusterUid, installationId: target.installationId, sourceCommit };
}

const historyName = (revision: number) => `sh.helm.release.v1.${release}.v${revision}`;
const helmReleaseStatuses = new Set(["deployed", "failed", "pending-upgrade", "pending-install", "pending-rollback", "superseded", "uninstalling", "uninstalled", "unknown"]);

function readStoredRevision(get: ReadKubernetes, revision: number) {
	const secret = get("secret", historyName(revision));
	const { metadata } = secret;
	const status = metadata?.labels?.status;
	requireValue(secret.type === "helm.sh/release.v1" && metadata?.namespace === namespace &&
		metadata.name === historyName(revision) && metadata.labels?.name === release && metadata.labels.owner === "helm" &&
		metadata.labels.version === String(revision) && helmReleaseStatuses.has(status), "RELEASE_OWNER");
	const encoded = secret.data?.release;
	requireValue(typeof encoded === "string" && encoded.length > 0, "RELEASE_OWNER");
	const record = decodeHelmRelease(encoded);
	requireValue(record?.name === release && record.namespace === namespace && record.version === revision &&
		record.info?.status === status && typeof record.manifest === "string", "RELEASE_OWNER");
	return { secret, record, status, digest: sha256(encoded) };
}

type HelmSuccessorState = "present" | "not-found" | "unavailable";

function readHelmSuccessor(kube: (args: string[]) => string, revision: number): HelmSuccessorState {
	const name = historyName(revision + 1);
	try {
		return kube(["get", "secret", name, "-o", "name"]).trim() === `secret/${name}`
			? "present"
			: "unavailable";
	} catch (cause) {
		const error = cause as { status?: number; stderr?: string } | null;
		// Only the API's NotFound for this exact object authorizes a write.
		if (error?.status === 1 && typeof error.stderr === "string" &&
			error.stderr.trim() === `Error from server (NotFound): secrets "${name}" not found`)
			return "not-found";
		return "unavailable";
	}
}

function readInstallation(inputs: Inputs, get: ReadKubernetes, app: Map<string, Image>, codex: Map<string, Image>) {
	const cluster = get("namespace", "kube-system");
	const installed = get("namespace", namespace);
	const target = assertTarget(inputs.target, inputs.codex.source, cluster, installed);
	const revision = inputs.repair.revision;
	const stored = readStoredRevision(get, revision);
	const { manifest } = stored.record;
	const declared = documents(manifest);
	const live = Object.values(deployments).map(([name]) => get("deployment", name));
	for (const resource of live) {
		const meta = resource.metadata;
		requireValue(meta.namespace === namespace && meta.annotations?.["meta.helm.sh/release-name"] === release &&
			meta.annotations?.["meta.helm.sh/release-namespace"] === namespace, "RELEASE_OWNER");
	}
	const binding = assertMaintenanceImages(inputs, app, codex, declared, live);
	requireValue(stored.record.config?.images?.runtimeHost?.digest === binding.runtimeDigest, "RUNTIME_IMAGE_MISMATCH");
	const worker = deployment(live, "agent-infra-worker");
	const workerSpec = worker.spec.template.spec;
	const source = configurationMount(workerSpec, "worker");
	requireValue(source.name === inputs.workerConfiguration.name &&
		isDeepStrictEqual(source, configurationMount(deployment(declared, "agent-infra-worker").spec.template.spec, "worker")), "CONFIGURATION_BINDING");
	const secret = get("secret", source.name);
	requireValue(secret.metadata?.namespace === namespace && secret.metadata.name === source.name, "CONFIGURATION_BINDING");
	const configuration = secretBytes(secret, "configuration.mjs");
	requireValue(sha256(configuration) === inputs.workerConfiguration.sha256 &&
		configuration.includes(`runtimeDigest!=="${inputs.repair.runtimeHostDigest}"`), "CONFIGURATION_BINDING");
	return {
		target, boundRevision: revision, boundReleaseStatus: stored.status, releaseSha256: stored.digest, manifest,
		releaseStamp: resourceStamp(stored.secret),
		liveApi: deployment(live, "agent-infra-api"), liveWorker: worker, workerConfiguration: secret, ...binding,
		stamp: JSON.stringify([revision, stored.status, stored.digest,
			...[cluster, installed, stored.secret, ...live.filter((item) => item !== worker), secret].map(resourceStamp)]),
	};
}

function secretBytes(secret: RecordValue, key: string) {
	const value = secret.data?.[key];
	requireValue(typeof value === "string" && value.length > 0, "PRIVATE_INPUT_UNAVAILABLE");
	return Buffer.from(value, "base64");
}

function safeReceipt(report: Reporter, env: NodeJS.ProcessEnv, selected: string, input: Inputs, state: ReturnType<typeof readInstallation>, successorState: HelmSuccessorState, qualification?: { modelOperationCount: number; durationMs: number; candidateSource?: string; candidateDigest?: string; receipt?: "delivered"; imageTransport?: ReturnType<typeof qualificationImageTransportEvidence> }) {
	const replicas = state.liveWorker.spec.replicas ?? 1;
	const status = state.liveWorker.status;
	const generation = state.liveWorker.metadata.generation;
	const workerReady = replicas > 0 && Number.isSafeInteger(generation) && status?.observedGeneration === generation &&
		status?.readyReplicas === replicas && status.updatedReplicas === replicas && status.availableReplicas === replicas;
	report.stdout(JSON.stringify({
		kind: "ack-4405-maintenance", command: selected, namespace, namespaceUid: state.target.namespaceUid, release,
		run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, executorSource: env.GITHUB_SHA,
		appSource: input.app.source, codexSource: input.codex.source, codexDigest: state.codexImage.digest,
		workerImage: state.workerImage, workerPublication: state.workerPublication,
		boundRevision: state.boundRevision, boundReleaseStatus: state.boundReleaseStatus,
		successorRevision: state.boundRevision + 1, successorState,
		latestRevision: null, latestReleaseStatus: "unknown",
		releaseSha256: state.releaseSha256, runtimeHostDigest: state.runtimeDigest,
		liveRuntimeHostDigest: state.liveRuntimeDigest, liveDiffersFromHelm: state.liveRuntimeDigest !== state.runtimeDigest,
		workerConfigurationSha256: input.workerConfiguration.sha256, workerReady,
		templateQualified: qualification !== undefined, qualification,
		networkDataplaneVerified: false, businessVerified: false,
	}));
}

type MaintenanceServices = { run: typeof command; caExists: typeof existsSync; removeDirectory?: typeof rmSync };
type Reporter = { stdout: (message: string) => void; stderr: (message: string) => void };
type QualificationStage = "input-preparation" | "preflight-unknown" | "terminal-evidence";

function assertRepairBase(inputs: Inputs, state: ReturnType<typeof readInstallation>) {
	const repair = inputs.repair;
	requireValue(state.boundReleaseStatus === "deployed" && state.releaseSha256 === repair.releaseSha256 &&
		state.runtimeDigest === repair.previousDigest &&
		[repair.previousDigest, repair.runtimeHostDigest].includes(state.liveRuntimeDigest), "STALE_REPAIR");
}

async function execute(env: NodeJS.ProcessEnv, { run, caExists, removeDirectory = rmSync }: MaintenanceServices, report: Reporter,
	setQualificationStage: (stage: QualificationStage) => void, onDirectoryFailure: () => void) {
	assertMaintenanceSource(env);
	const selected = env.ACK_4405_COMMAND ?? "";
	const drain = coreDrainCommands.has(selected);
	requireValue(drain || ["status", "repair-runtime-host", "qualify-codex", "qualify-codex-recovery", "plan-codex-recovery", "adopt-codex-recovery", "codex-recovery-status"].includes(selected), "COMMAND_INVALID");
	requireValue(/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? "") && caExists(ca) && env.RUNNER_TEMP, "EXECUTOR_CONFIGURATION");
	const directory = mkdtempSync(join(env.RUNNER_TEMP, "ack-4405-"));
	let directoryRemoved = false;
	const removeMaintenanceDirectory = () => {
		removeDirectory(directory, { recursive: true, force: true });
		directoryRemoved = true;
	};
	const privateFile = (name: string, contents: string | Buffer, parent = directory) => {
		const path = join(parent, name);
		writeFileSync(path, contents, { mode: 0o600, flag: "wx" });
		return path;
	};
	try {
		const kubeconfig = privateFile("kubeconfig", oidcKubeconfig(
			env.KUBERNETES_OIDC_AUDIENCE!, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)), ca,
		));
		const kube = (args: string[], timeout?: number) => run("kubectl", [
			"--kubeconfig", kubeconfig, "--namespace", namespace, "--request-timeout=30s", ...args,
		], { timeout });
		const get = (...args: string[]) => JSON.parse(kube(["get", ...args, "-o", "json"]));
		const recovery = selected === "qualify-codex-recovery";
		const cluster = recovery ? get("namespace", "kube-system") : undefined;
		const installed = recovery ? get("namespace", namespace) : undefined;
		if (recovery) requireValue(
			cluster?.kind === "Namespace" && cluster.metadata?.name === "kube-system" &&
			typeof cluster.metadata.uid === "string" && cluster.metadata.uid.length > 0 && !cluster.metadata.deletionTimestamp &&
			installed?.kind === "Namespace" && installed.metadata?.name === namespace &&
			typeof installed.metadata.uid === "string" && installed.metadata.uid.length > 0 && !installed.metadata.deletionTimestamp &&
			typeof installed.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === "string" &&
			installed.metadata.labels["agent-infra.agora.io/bootstrap-id"].length > 0, "TARGET_MISMATCH");
		const secret = get("secret", inputSecret);
		requireValue(secret.metadata?.namespace === namespace && secret.metadata.name === inputSecret, "PRIVATE_INPUT_UNAVAILABLE");
		const inputs = parseInputs(secretBytes(secret, "maintenance.json"));
		let recoveryImages: ReturnType<typeof officialPublication> | undefined;
		const readRecoveryImages = () => recoveryImages ??=
			officialPublication(recoveryPublication, mkdtempSync(join(directory, "recovery-publication-")), run);
		const officialCandidateDigest = async () => {
			const image = (await readRecoveryImages()).get("agent-runtime-codex");
			requireValue(image && image.source === `${ghcr}/agent-runtime-codex@${image.digest}`, "RECOVERY_IMAGE_MISMATCH");
			return image.digest;
		};
		const recoveryJob = recovery && secret.data?.["codex-recovery-job.json"];
		const operation = { run: env.GITHUB_RUN_ID ?? "", attempt: env.GITHUB_RUN_ATTEMPT ?? "" };
		if (recovery) requireValue(recoveryJob && numberPattern.test(operation.run) && numberPattern.test(operation.attempt),
			"RECOVERY_INPUT_INVALID");
		assertTarget(inputs.target, inputs.codex.source, cluster ?? get("namespace", "kube-system"), installed ?? get("namespace", namespace));
		if (drain) {
			const { assertCoreDrainPublication, coreDrainCatalogReader, readCoreDrainSupply, runCoreDrain } = await import("./isolated-core-drain.ts");
			const scope = (args: string[], input?: string, timeout?: number) => run("kubectl", [
				"--kubeconfig", kubeconfig, "--namespace", namespace, "--request-timeout=30s", ...args,
			], { input, timeout });
			await runCoreDrain({
				command: selected, environment: env, executorTree: run("git", ["-C", root, "write-tree"]).trim(),
				directory, kubeconfig, kube: scope, run,
				readAuthority: () => {
					const authority = get("secret", inputSecret);
					requireValue(authority.metadata?.namespace === namespace && authority.metadata.name === inputSecret, "PRIVATE_INPUT_UNAVAILABLE");
					const current = parseInputs(secretBytes(authority, "maintenance.json"));
					const cluster = get("namespace", "kube-system");
					const installed = get("namespace", namespace);
					assertTarget(current.target, current.codex.source, cluster, installed);
					requireValue(isDeepStrictEqual(resourceStamp(authority), resourceStamp(secret)), "RESOURCE_CHANGED");
					return { target: current.target, stamp: JSON.stringify([authority, cluster, installed].map(resourceStamp)),
						supply: readCoreDrainSupply(secretBytes(authority, "core-drain.json")) };
				},
				readRelease: revision => readStoredRevision(get, revision),
				successorState: revision => readHelmSuccessor(kube, revision),
				readAdoptionReceipt: () => get("secret", candidateReceiptName),
				adoption: async (baseline, receipt) => {
					const { originalCodexRecoveryStatus, readRecoveryAdoptionRequest } = await import("./isolated-recovery-adoption.ts");
					const request = readRecoveryAdoptionRequest(secretBytes(secret, "codex-recovery-adoption.json"));
					const adopted = await originalCodexRecoveryStatus({
						request, executorSource: env.GITHUB_SHA!, target: { ...inputs.target, sourceCommit: recoveryPublication.source }, directory,
						approvedIntent: inputs.recoveryQualificationIntent, officialCandidateDigest,
						verifyProof: proof => verifyRecoveryAdoptionRun(proof, env),
						verifyUnpreparedSource: source => verifyUnpreparedRecoverySource(source, run),
						observeSuccessor: () => ({ successorState: "present", installed: baseline }),
						get: (...args) => args[0] === "secret" && args[1] === candidateReceiptName ? receipt : get(...args),
						kubectl: coreDrainCatalogReader(secretBytes(secret, "core-drain-catalog-pod.json"), get, scope),
					}).catch(error => {
						if (error instanceof Error && error.message === "RUNTIME_INPUT_RECOVERY_CATALOG_UNCONFIRMED")
							throw new MaintenanceError("ACK_4405_DRAIN_CATALOG_READ_UNAVAILABLE");
						throw error;
					});
					assertCoreDrainPublication(adopted.status);
					requireValue("observedRevision" in adopted && adopted.observedRevision === baseline.record.version, "DRAIN_ADOPTION_DRIFT");
					const app = await officialPublication(inputs.app, directory, run);
					const codex = await readRecoveryImages();
					const declared = documents(baseline.record.manifest);
					const live = Object.values(deployments).map(([name]) => get("deployment", name));
					const binding = assertMaintenanceImages(inputs, app, codex, declared, live);
					requireValue(binding.liveRuntimeDigest === binding.runtimeDigest, "DRAIN_RUNTIME_IMAGE_MISMATCH");
					const pulls = deployment(declared, workerName).spec.template.spec.imagePullSecrets ?? [];
					requireValue(Array.isArray(pulls) && pulls.length <= 1, "DRAIN_PROBE_IMAGE_BINDING");
					return { sdkImage: binding.codexImage.source, probeImage: binding.workerImage, probePullSecret: pulls[0]?.name,
						appSource: inputs.app.source, pvc: request.value.pvc };
				},
				report: facts => report.stdout(JSON.stringify(facts)),
			});
			return;
		}
		if (selected === "codex-recovery-status") {
			const { originalCodexRecoveryStatus, readRecoveryAdoptionRequest } = await import("./isolated-recovery-adoption.ts");
			const request = readRecoveryAdoptionRequest(secretBytes(secret, "codex-recovery-adoption.json"));
			report.stdout(JSON.stringify(await originalCodexRecoveryStatus({
				request, executorSource: env.GITHUB_SHA!, target: { ...inputs.target, sourceCommit: recoveryPublication.source }, directory,
				approvedIntent: inputs.recoveryQualificationIntent, officialCandidateDigest,
				verifyProof: proof => verifyRecoveryAdoptionRun(proof, env),
				verifyUnpreparedSource: source => verifyUnpreparedRecoverySource(source, run),
				observeSuccessor: () => {
					const successorState = readHelmSuccessor(kube, 30);
					return { successorState, installed: successorState === "present" ? readStoredRevision(get, 31) : undefined };
				},
				get, kubectl: (args, input) => run("kubectl", ["--kubeconfig", kubeconfig, ...args], { input, timeout: 330_000 }),
			})));
			return;
		}
		const app = await officialPublication(inputs.app, directory, run);
		const codex = isDeepStrictEqual(inputs.app, inputs.codex) ? app : await officialPublication(inputs.codex, directory, run);
		const read = () => readInstallation(inputs, get, app, codex);
		const initial = read();
		const assertCurrent = (state: ReturnType<typeof readInstallation>) => {
			const observed = read();
			requireValue(observed.stamp === state.stamp &&
				isDeepStrictEqual(resourceStamp(observed.liveWorker), resourceStamp(state.liveWorker)) &&
				isDeepStrictEqual(resourceStamp(get("secret", inputSecret)), resourceStamp(secret)), "RESOURCE_CHANGED");
			return observed;
		};
		const observeSuccessor = (state: ReturnType<typeof readInstallation>) =>
			inputs.repair.helmHistoryRetained === true && state.releaseSha256 === inputs.repair.releaseSha256
				? readHelmSuccessor(kube, state.boundRevision)
				: "unavailable";
		const assertSuccessorNotFound = (state: ReturnType<typeof readInstallation>) => {
			const successor = observeSuccessor(state);
			requireValue(successor !== "present", "HELM_SUCCESSOR_PRESENT");
			requireValue(successor === "not-found", "HELM_SUCCESSOR_UNAVAILABLE");
			return successor;
		};
		if (selected === "status") {
			safeReceipt(report, env, selected, inputs, initial, observeSuccessor(initial));
			return;
		}
		if (selected === "repair-runtime-host") {
			assertRepairBase(inputs, initial);
			assertSuccessorNotFound(initial);
			const { previousDigest, runtimeHostDigest } = inputs.repair;
			if (initial.liveRuntimeDigest === previousDigest) {
				const patchFile = privateFile("runtime-host-patch.json", JSON.stringify(
					workerDigestPatch(initial.liveWorker, previousDigest, runtimeHostDigest),
				));
				const patch = (dryRun: boolean) => {
					try {
						return JSON.parse(kube(
							["patch", "deployment", workerName, "--type=json", "--patch-file", patchFile, "-o", "json",
								...(dryRun ? ["--dry-run=server"] : [])],
						));
					} catch {
						throw new MaintenanceError("ACK_4405_WORKER_PATCH_REJECTED");
					}
				};
				assertOnlyWorkerDigestChanged(initial.liveWorker, patch(true), runtimeHostDigest);
				assertSuccessorNotFound(assertCurrent(initial));
				assertOnlyWorkerDigestChanged(initial.liveWorker, patch(false), runtimeHostDigest);
			}
			kube(["rollout", "status", `deployment/${workerName}`, "--timeout=10m"], 620_000);
			const result = read();
			assertRepairBase(inputs, result);
			assertOnlyWorkerDigestChanged(initial.liveWorker, result.liveWorker, runtimeHostDigest, true);
			safeReceipt(report, env, selected, inputs, result, observeSuccessor(result));
			return;
		}
		requireValue(initial.boundReleaseStatus === "deployed" && initial.releaseSha256 === inputs.repair.releaseSha256 &&
			initial.liveRuntimeDigest === inputs.repair.runtimeHostDigest, "RUNTIME_REPAIR_REQUIRED");
		if (initial.runtimeDigest !== initial.liveRuntimeDigest) assertRepairBase(inputs, initial);
		assertSuccessorNotFound(initial);
		const qualificationScope = recovery ? readQualificationScope(inputs.recoveryQualification!) : undefined;
		const mirror = qualificationScope?.approved.imageTransport;
		const assertInstallationPull = (state: typeof initial) => {
			if (!mirror) return;
			const { items } = get("pods,deployments,replicasets", "-l", "app.kubernetes.io/component=platform-worker");
			requireValue(Array.isArray(items), "QUALIFICATION_PULL_REFERENCE_MISMATCH");
			const workerSpecs = activeWorkerSpecs(items);
			const declaredWorker = deployment(documents(state.manifest), workerName).spec.template.spec;
			requireValue(workerSpecs.length > 0 && [declaredWorker, state.liveWorker.spec.template.spec, ...workerSpecs]
				.every(spec => hasOnlyImagePullSecret(spec?.imagePullSecrets, mirror.pullSecretName)), "QUALIFICATION_PULL_REFERENCE_MISMATCH");
		};
		assertInstallationPull(initial);
		const { assertCodexTrialNetworkScope, assertCodexTrialNetworkConfiguration, deriveNetworkPolicyDeploymentConfigV1 } =
			await import("./networkpolicy-enforcement.mjs");
		const networkFiles = Object.fromEntries(
			["configuration.mjs", "deployment.mjs", "template-publication.mjs", ...workerNetworkFiles]
				.filter((key) => Object.hasOwn(initial.workerConfiguration.data, key))
				.map((key) => [key, privateFile(key, secretBytes(initial.workerConfiguration, key))]),
		);
		const bootstrapFile = privateFile("network-source.json", JSON.stringify({
			schemaVersion: 1, ...initial.target,
			objects: [{ kind: "Secret", name: inputs.workerConfiguration.name, files: networkFiles }],
		}));
		const observedDocuments = documents(initial.manifest);
		deployment(observedDocuments, workerName).spec.template.spec = initial.liveWorker.spec.template.spec;
		try {
			const { projected } = await deriveNetworkPolicyDeploymentConfigV1({
				namespace, renderedManifest: observedDocuments.map((doc) => JSON.stringify(doc)).join("\n---\n"),
				bootstrapInputsFile: bootstrapFile,
			});
			assertCodexTrialNetworkConfiguration(projected);
		} catch {
			throw new MaintenanceError("ACK_4405_NETWORK_DECLARATION_REJECTED");
		}
		try {
			assertCodexTrialNetworkScope({
				namespace, source: inputs.codex.source, target: initial.target, bootstrap: initial.target,
				image: initial.codexImage.source, workerImage: initial.workerImage,
				workerPublication: initial.workerPublication, renderedManifest: initial.manifest,
				liveApi: initial.liveApi, get,
			});
		} catch {
			throw new MaintenanceError("ACK_4405_TRIAL_SCOPE_REJECTED");
		}
		const adopting = selected === "plan-codex-recovery" || selected === "adopt-codex-recovery";
		const candidate = recovery || adopting
			? (await readRecoveryImages()).get("agent-runtime-codex")
			: initial.codexImage;
		requireValue(candidate && candidate.source === `${ghcr}/agent-runtime-codex@${candidate.digest}` &&
			(!recovery || candidate.digest !== initial.codexImage.digest), "RECOVERY_IMAGE_MISMATCH");
		const target = { ...initial.target, sourceCommit: recovery || adopting ? recoveryPublication.source : inputs.codex.source };
		if (adopting) {
			requireValue(candidate.digest !== initial.codexImage.digest && initial.boundRevision === 30 &&
				initial.runtimeDigest === initial.liveRuntimeDigest, "ADOPTION_BASELINE_INVALID");
			const { recoverOriginalCodex, readRecoveryAdoptionRequest } = await import("./isolated-recovery-adoption.ts");
			const request = readRecoveryAdoptionRequest(secretBytes(secret, "codex-recovery-adoption.json"));
			const readRelease = (revision: number) => readStoredRevision(get, revision);
			const previous = readRelease(30);
			const current = assertCurrent(initial);
			requireValue(current.boundRevision === previous.record.version && current.boundReleaseStatus === previous.status &&
				current.releaseSha256 === previous.digest && isDeepStrictEqual(current.releaseStamp, resourceStamp(previous.secret)), "RESOURCE_CHANGED");
			const render = (chart: string, values: string) => renderRecoveryPreparation(kube, chart, values, run);
			const helm = recoveryHelmUpgrade({
				directory, kubeconfig, history: previous.secret, render, run,
				planTarget: selected === "plan-codex-recovery" ? async () => ({
					server: new URL(inClusterKubernetesServer),
					ca: readFileSync(ca),
					token: await kubernetesOidcToken(env.KUBERNETES_OIDC_AUDIENCE!),
				}) : undefined,
			});
			let phase: "preflight" | "claim" | "helm" | "consumer-readback" | "activate" = "preflight";
			try {
				const result = await recoverOriginalCodex({
					operation: selected === "plan-codex-recovery" ? "plan" : "adopt",
					executorSource: env.GITHUB_SHA!, request, target, directory, imageDigest: candidate.digest, activeImage: initial.codexImage.source,
					approvedIntent: inputs.recoveryQualificationIntent,
					previous, get, readRelease,
					kubectl: (args, input) => run("kubectl", ["--kubeconfig", kubeconfig, ...args], { input, timeout: 330_000 }),
					helm, render,
					workflowRun: operation,
					reportProof: proof => report.stdout(JSON.stringify(proof)),
					verifyProof: proof => verifyRecoveryAdoptionRun(proof, env),
					verifyTransition: (renderedManifest, image) => {
						assertCodexTrialNetworkScope({
							namespace, source: target.sourceCommit, target, bootstrap: target, image, liveTrialImage: initial.codexImage.source,
							workerImage: initial.workerImage, workerPublication: initial.workerPublication,
							renderedManifest, liveApi: initial.liveApi, get,
						});
					},
					beforeWrite: () => void assertSuccessorNotFound(assertCurrent(initial)),
					claim: (current, bytes, key) => {
						const patch = privateFile("adoption-claim.json", JSON.stringify([
							{ op: "test", path: "/metadata/uid", value: current.metadata.uid },
							{ op: "test", path: "/metadata/resourceVersion", value: current.metadata.resourceVersion },
							{ op: "test", path: "/data", value: current.data },
							{ op: "add", path: `/data/${key}`, value: bytes },
						]));
						kube(["patch", "secret", candidateReceiptName, "--type=json", "--patch-file", patch, "-o", "name"]);
					},
					afterWrite: (step) => { phase = step; },
				});
				report.stdout(JSON.stringify(result));
			} catch (error) {
				if (phase === "preflight") throw error;
				report.stdout(JSON.stringify({ kind: "ack-4405-recovery-adoption", publicationId: request.value.publicationId,
					candidateOperation: request.value.candidateOperation, status: "unconfirmed", phase,
					preparationExecutorSource: request.value.executorSource, executorSource: env.GITHUB_SHA, businessVerified: false }));
				throw new MaintenanceError("ACK_4405_ADOPTION_UNCONFIRMED");
			}
			return;
		}
		const materialDirectory = recovery ? join(directory, "qualification") : directory;
		if (recovery) mkdirSync(materialDirectory, { mode: 0o700 });
		const materialFile = (name: string, contents: string | Buffer) => privateFile(name, contents, materialDirectory);
		const targetFile = materialFile("target.json", JSON.stringify(target));
		const templateManifest = materialFile("templates.json", JSON.stringify({
			schemaVersion: 1, commitSha: target.sourceCommit, platform: "linux/amd64",
			images: { codex: { repository: ghcr + "/agent-runtime-codex", digest: candidate.digest } },
		}));
		const grantPrivateKeyFile = join(materialDirectory, "grant-key");
		const runtimeServiceTokenFile = join(materialDirectory, "service-token");
		const relayKeyFile = join(materialDirectory, "relay-key");
		const preflightJob = {
			...JSON.parse(secretBytes(secret, recovery ? "codex-recovery-job.json" : "codex-job.json").toString("utf8")), kubeconfig,
			worktree: root, outputDirectory: materialDirectory, grantPrivateKeyFile, runtimeServiceTokenFile, relayKeyFile,
		};
		const readCandidateReceipt = () => get("secret", candidateReceiptName);
		let candidateWrites = 0;
		const writeCandidatePatch = (patch: unknown) => void kube(["patch", "secret", candidateReceiptName, "--type=json",
			"--patch-file", privateFile(`receipt-patch-${++candidateWrites}.json`, JSON.stringify(patch)), "-o", "name"]);
		const qualificationKube = (args: string[], input?: string) => run("kubectl", [
			"--kubeconfig", kubeconfig, "--namespace", namespace, "--request-timeout=30s", ...args,
		], { input });
		const candidateBinding = {
			target, operation, imageReference: candidate.source, imageDigest: candidate.digest,
			activeImage: initial.codexImage.source, qualificationScope: qualificationScope?.binding, intent: inputs.recoveryQualificationIntent,
		};
		let scopeFile: string | undefined;
		let claim: ReturnType<typeof claimRecoveryCandidate> | undefined;
		let guardStamps: string[][] | undefined;
		const materializeCredentials = () => {
			materialFile("grant-key", secretBytes(secret, "grant-key"));
			materialFile("service-token", secretBytes(secret, "service-token"));
			materialFile("relay-key", secretBytes(secret, "relay-key"));
		};
		if (!qualificationScope) materializeCredentials();
		else {
			const { approved } = qualificationScope;
			requireValue(approved.actor === qualificationActor(env) && isDeepStrictEqual(approved.target, target) &&
				qualificationScope.imageReference === candidate.source, "QUALIFICATION_SCOPE_INVALID");
			assertRecoveryCandidateVacant(readCandidateReceipt, candidateBinding, approved.receiptUid);
		}
		const { qualificationDryRunObjects } = await import("./template-model-preflight.mjs");
		const qualification = qualificationScope && {
			scope: qualificationScope,
			beforeCredentialRead: (validatedJob: RecordValue) => {
				const { approved } = qualificationScope;
				guardStamps = verifyQualificationWindow(qualificationScope, qualificationKube,
					qualificationDryRunObjects(validatedJob, qualificationScope), {
						secrets: [inputSecret, inputs.workerConfiguration.name, historyName(initial.boundRevision), historyName(initial.boundRevision + 1)],
						deployments: Object.values(deployments).map(([name]) => name),
					});
				const current = assertCurrent(initial);
				assertSuccessorNotFound(current);
				assertInstallationPull(current);
				assertQualificationJob(qualificationScope, validatedJob);
				requireValue(isDeepStrictEqual(qualificationGuardStamps(qualificationScope, qualificationKube), guardStamps), "QUALIFICATION_GUARD_UNVERIFIED");
				qualificationAbsence(qualificationScope, qualificationKube);
				claim = claimRecoveryCandidate({
					...candidateBinding, expectedUid: approved.receiptUid,
					read: readCandidateReceipt, patch: writeCandidatePatch, beforePatch: () => assertQualificationFresh(qualificationScope),
				});
				assertQualificationFresh(qualificationScope);
				scopeFile = materialFile("qualification-scope.json", JSON.stringify({ approved, claim, guardStamps }));
				materializeCredentials();
			},
		};
		const jobPath = materialFile("codex-job.json", JSON.stringify(preflightJob));
		const list = materialFile("template-jobs.json", JSON.stringify({ schemaVersion: 1, jobs: [jobPath] }));
		const { prepareTemplatePreflight } = await import("./prepare-template-preflight.ts");
		const [job] = await prepareTemplatePreflight(list, templateManifest, materialDirectory, root, target.sourceCommit,
			kubeconfig, namespace, targetFile, { trustedTrialTarget: targetFile, qualification }, initial.manifest);
		requireValue(job && (!recovery || scopeFile && claim), "QUALIFICATION_INPUT");

		assertSuccessorNotFound(assertCurrent(initial));
		if (recovery) setQualificationStage("preflight-unknown");
		try {
			run(process.execPath, [fileURLToPath(new URL("./template-model-preflight.mjs", import.meta.url)), job,
				recovery ? "--codex-recovery-candidate" : "--codex-trial"], {
				// The template tool owns readiness, measurement and cleanup deadlines.
				timeout: 0,
				env: { ...env, ACK_SOURCE_SHA: target.sourceCommit, ACK_TRUSTED_TRIAL_TARGET_FILE: targetFile, ACK_TEMPLATE_IMAGE_MANIFEST: templateManifest,
					...(recovery && { ACK_4405_ACTIVE_CODEX_IMAGE: initial.codexImage.source, ACK_4405_QUALIFICATION_SCOPE_FILE: scopeFile }) },
			});
		} catch (error) {
			if (!recovery) throw error;
			const status = error instanceof Error && "status" in error ? error.status : undefined;
			const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
			const diagnostic = readQualificationFailure(status, stderr);
			if (diagnostic) throw new MaintenanceError(formatQualificationFailure(diagnostic.stage, diagnostic.code, diagnostic.cleanup));
			const code = status === 1 && typeof stderr === "string" && stderr.length <= 64 && stderr.endsWith("\n")
				? stderr.slice(0, -1) : "";
			if (recoveryPreflightFailureCodes.has(code)) throw new MaintenanceError(code);
			throw error;
		}
		if (recovery) setQualificationStage("terminal-evidence");
		const result = recovery ? assertCurrent(initial) : read();
		const recoverySuccessor = recovery ? assertSuccessorNotFound(result) : undefined;
		assertInstallationPull(result);
		requireValue(result.boundReleaseStatus === "deployed" && result.boundRevision === initial.boundRevision &&
			result.releaseSha256 === initial.releaseSha256 &&
			result.liveRuntimeDigest === initial.liveRuntimeDigest && result.liveWorker.metadata.uid === initial.liveWorker.metadata.uid &&
			result.target.namespaceUid === initial.target.namespaceUid, "QUALIFICATION_READBACK");
		const measuredJob = JSON.parse(readFileSync(job, "utf8"));
		const output = measuredJob.outputDirectory;
		const measurement = JSON.parse(readFileSync(join(output, "runtime-capacity.receipt.json"), "utf8"));
		const imageTransport = qualificationScope && qualificationImageTransportEvidence(qualificationScope);
		requireValue(measurement?.sourceCommit === target.sourceCommit && measurement.imageDigest === candidate.digest &&
			measurement.transport === "paseo-sdk-pod" && measurement.terminalStatus === "completed" && measurement.replyMatched === true &&
			Number.isSafeInteger(measurement.modelOperationCount) && measurement.modelOperationCount > 0 &&
			Number.isSafeInteger(measurement.completedAt) && Number.isSafeInteger(measurement.submittedAt) &&
			measurement.completedAt >= measurement.submittedAt, "QUALIFICATION_READBACK");
		if (claim && qualificationScope) {
			requireValue(isDeepStrictEqual(measurement.imageTransport, imageTransport), "QUALIFICATION_READBACK");
			assertQualificationJob(qualificationScope, measuredJob);
			requireValue(isDeepStrictEqual(qualificationGuardStamps(qualificationScope, qualificationKube), guardStamps), "QUALIFICATION_GUARD_UNVERIFIED");
			qualificationAbsence(qualificationScope, qualificationKube);
			const finalKube = (args: string[], config: number, ...files: number[]) => run("kubectl", [
				"--kubeconfig", "/dev/fd/3", "--namespace", namespace, "--request-timeout=30s", ...args,
			], { stdio: ["pipe", "pipe", "pipe", config, ...files] });
			const openFiles: number[] = [];
			const holdFile = (path: string) => {
				const fd = openSync(path, "r");
				openFiles.push(fd);
				return fd;
			};
			let finalFiles: { patchConfig: number; patch: number; readConfig: number } | undefined;
			try {
				await publishRecoveryCandidate({
					claim, job: measuredJob,
					read: () => finalFiles
						? JSON.parse(finalKube(["get", "secret", candidateReceiptName, "-o", "json"], finalFiles.readConfig))
						: readCandidateReceipt(),
					patch: () => {
						requireValue(finalFiles, "QUALIFICATION_READBACK");
						finalKube(["patch", "secret", candidateReceiptName, "--type=json", "--patch-file", "/dev/fd/4", "-o", "name"],
							finalFiles.patchConfig, finalFiles.patch);
					},
					beforePatch: operations => {
						// The evidence is validated. Hold only the OIDC config and CAS request for the final native calls.
						const patch = privateFile("receipt-delivery.json", JSON.stringify(operations));
						const descriptors = { patchConfig: holdFile(kubeconfig), patch: holdFile(patch), readConfig: holdFile(kubeconfig) };
						try {
							removeDirectory(materialDirectory, { recursive: true, force: true });
							removeMaintenanceDirectory();
						} catch {
							onDirectoryFailure();
							throw new MaintenanceError(formatQualificationFailure("cleanup", "PREFLIGHT_PRIVATE_CLEANUP_FAILED"));
						}
						assertQualificationFresh(qualificationScope);
						finalFiles = descriptors;
					},
				});
			} finally {
				for (const fd of openFiles) closeSync(fd);
			}
		}
		safeReceipt(report, env, selected, inputs, result, recoverySuccessor ?? observeSuccessor(result), {
			...(claim && { candidateSource: target.sourceCommit, candidateDigest: candidate.digest, receipt: "delivered" }),
			...(imageTransport && { imageTransport }),
			modelOperationCount: measurement.modelOperationCount, durationMs: measurement.completedAt - measurement.submittedAt,
		});
	} finally {
		try {
			if (!directoryRemoved) removeMaintenanceDirectory();
		} catch (error) {
			if (selected !== "qualify-codex-recovery") throw error;
			onDirectoryFailure();
		}
	}
}

export async function runMaintenance(
	env: NodeJS.ProcessEnv,
	report: Reporter = { stdout: console.log, stderr: console.error },
	services: MaintenanceServices = { run: command, caExists: existsSync },
) {
	const recovery = env.ACK_4405_COMMAND === "qualify-codex-recovery";
	let stage: QualificationStage = "input-preparation";
	let directoryFailure = false;
	let qualificationReceipt: string | undefined;
	const qualifyReport = { stdout: (value: string) => { qualificationReceipt = value; }, stderr: report.stderr };
	const noteDirectoryFailure = () => { directoryFailure = true; };
	try {
		await execute(env, services, recovery ? qualifyReport : report, value => { stage = value; }, noteDirectoryFailure);
		if (directoryFailure) {
			report.stderr(withMaintenanceDirectoryFailure(formatQualificationFailure("cleanup", "PREFLIGHT_PRIVATE_CLEANUP_FAILED")));
			return 1;
		}
		if (qualificationReceipt !== undefined) report.stdout(qualificationReceipt);
		return 0;
	} catch (error) {
		// Child errors and malformed private input may contain credentials or resource bodies.
		const safeDrainError = error instanceof Error && coreDrainCommands.has(env.ACK_4405_COMMAND ?? "") &&
			/^ACK_4405_(?:DRAIN_|BASELINE_OBJECT_)[A-Z_]+$/u.test(error.message);
		if (recovery && error instanceof Error && qualificationLifecycleFailureCodes.has(error.message)) {
			const diagnostic = qualificationFailure(stage, error);
			report.stderr(directoryFailure ? withMaintenanceDirectoryFailure(diagnostic) : diagnostic);
			return 1;
		}
		const safeQualificationError = error instanceof Error && recovery &&
			/^ACK_4405_(?:QUALIFICATION_(?:SCOPE_INVALID|RESOURCE_OCCUPIED|GUARD_UNVERIFIED|PERMISSION_UNVERIFIED)|CANDIDATE_(?:SLOT_(?:INVALID|CHANGED)|INTENT_INVALID))$/u.test(error.message);
		const knownError = error instanceof MaintenanceError || error instanceof RecoveryCandidateError || safeDrainError || safeQualificationError;
		const diagnostic = knownError ? error.message : recovery ? qualificationFailure(stage, error) : "ACK_4405_MAINTENANCE_FAILED";
		report.stderr(directoryFailure ? withMaintenanceDirectoryFailure(diagnostic) : diagnostic);
		return 1;
	}
}

if (process.argv[1] === script) process.exitCode = await runMaintenance(process.env);

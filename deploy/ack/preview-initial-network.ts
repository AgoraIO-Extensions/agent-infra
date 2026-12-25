import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { networkPolicySpecSha256V1 as digest, parseNetworkPolicyDeploymentConfigV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { configurationMount } from "./configuration-mount.ts";
import {
	collectNetworkPolicyObservedV1, deriveNetworkPolicyDeploymentConfigV1, eciCandidateNodesV1, labelsSatisfySelectorV1,
	projectNamedWorkerNetworkConfigV1, readPlatformAgentAdmissionV1, readPlatformSessionAdmissionV1,
	renderedWorkloadPlacementV1, validateNetworkPolicyEnforcementV1, workerNetworkEnvironmentV1, workerSelectors,
} from "./networkpolicy-enforcement.mjs";
import { uidPattern } from "./networkpolicy-evidence.ts";
import { previewChartDocuments } from "./preview-chart.ts";
import {
	packageSha256, previewConfigurationArchivePath, previewConfigurationVersionPath, protectedPackagePath,
	readConfigurationArchive, parsePreviewConfigurationPackage, type PreviewConfigurationPackageV1,
} from "./preview-configuration-package.ts";
import { p3Application, p3Branch, p3Deadline, p3PackageStage } from "./preview-p3-sequence.ts";
import { checkProbeBudget, probeGitEnvironment, reviewedP3Window } from "./preview-p3-scope.ts";
import { checkInitialPackage, initialEvidenceFile, initialInputsSha256, initialInvalid, initialPackageWindow,
	initialProbeSource, initialScope, initialWriteWindow } from "./preview-initial-evidence.ts";
import { validatePreviewCapacity } from "./preview-material.ts";
import { installedManifestImages } from "./preview-release.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { inlinePreviewWorkerNetwork, projectPreviewPlacementTokens, projectPreviewRoleConfiguration } from "./preview-render-values.ts";
import { previewNamespace } from "./preview-slot.ts";
import { privateBytesSync } from "./private-input.ts";
import { initialRelayBinding } from "./template-model-egress.ts";

type Kube = (args: string[]) => string;
type Release = { source: { sha: string; branch: string; previewSlot: string; repository: string }; manifests: unknown };
type Candidate = { release: Release; pending: boolean };
const namespace = previewNamespace("p3");
const prefix = "agent-infra.agora.io/";
const workerRoot = ".secrets/p3/config/worker/";
const controlFiles = [
	"Chart.yaml", "values.yaml", "templates/worker.yaml", "templates/configuration-secrets.yaml",
	"templates/_agent-infra.tpl", "templates/_helpers.tpl", "templates/_standard-template-registry.tpl",
	"files/worker-network-assertion.mjs", "files/worker-network-fields.mjs", "files/template-publication.mjs",
];
const hash = (bytes: string | Buffer) => packageSha256(Buffer.from(bytes));
const helm = (args: string[]) => execFileSync("helm", args, {
	encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
});

// Project the pinned App's unmodified Worker template and helpers only. Never
// render a release with the Chart's default images. No projected manifest is
// persisted or supplied to helm upgrade. Only the network module is evaluated.
function project(value: PreviewConfigurationPackageV1, chart: string, candidate?: Candidate) {
	const work = mkdtempSync(join(realpathSync(tmpdir()), "p3-network-"));
	try {
		const read = (path: string) => {
			const encoded = value.files[path];
			assert(encoded, initialInvalid);
			return new TextDecoder("utf8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
		};
		const lane = JSON.parse(read("environments/p3/lane.json"));
		const { scope, prefix: registry } = previewReleasePullContext(lane, "p3", "p3");
		const tokens = {
			AGENT_INFRA_SOURCE_SHA: p3Application, AGENT_INFRA_CLUSTER_UID: lane.cluster.kubeSystemUid,
			AGENT_INFRA_NAMESPACE: namespace, AGENT_INFRA_NAMESPACE_UID: value.namespaceUid!,
			AGENT_INFRA_INSTALLATION_ID: value.installationId,
		};
		assert(uidPattern.test(tokens.AGENT_INFRA_CLUSTER_UID) && uidPattern.test(value.namespaceUid!), initialInvalid);
		const placement = (path: string) => projectPreviewPlacementTokens(read(path), tokens);
		const capacity = JSON.parse(placement(workerRoot + "session-capacity.json"));
		const settings = JSON.parse(read("environments/p3/template-preflight.json"));
		validatePreviewCapacity(capacity, settings);
		const network = inlinePreviewWorkerNetwork(placement(workerRoot + "worker-network.mjs"), () => capacity);
		assert(!network.includes("@@IMAGE_"), initialInvalid);
		const images = candidate && new Map(installedManifestImages(candidate.release.manifests, p3Application)
			.map(row => [row.name, row.digest]));
		const roleModule = (role: "api" | "worker") => {
			const template = read(".secrets/p3/config/" + role + "/configuration.mjs");
			// Leave the approved template opaque until all ten images exist.
			return Buffer.from(images ? projectPreviewRoleConfiguration(template, role, tokens, scope, images) : template).toString("base64");
		};
		const operationsFile = ".secrets/p3/config/operations/configuration.json";
		const operations = value.files[operationsFile] && { "configuration.json": Buffer.from(placement(operationsFile)).toString("base64") };
		const generated = { configuration: {
			...(operations && { operations }),
			api: { "configuration.mjs": roleModule("api") },
			worker: { "configuration.mjs": roleModule("worker"), "worker-network.mjs": Buffer.from(network).toString("base64") },
		},
			...(operations && { operations: { configurationSecret: "agent-infra-operations-configuration-" +
				hash(JSON.stringify(operations)).slice(0, 10) } }),
			...(candidate && { deploymentRelease: candidate.release }),
		};
		const projection = join(work, "chart");
		for (const name of ["templates", "files"]) mkdirSync(join(projection, name), { recursive: true });
		const chartSha256 = digest(controlFiles.map(file => {
			const path = join(chart, file);
			assert(realpathSync(path) === path && lstatSync(path).isFile(), initialInvalid);
			if (file !== "values.yaml" && (candidate || file !== "templates/configuration-secrets.yaml"))
				copyFileSync(path, join(projection, file));
			return [file, hash(readFileSync(path))];
		}));
		const defaults = parseDocument(readFileSync(join(chart, "values.yaml"), "utf8")).toJS();
		defaults.images = { runtimeHost: {} };
		const save = (path: string, data: object) => {
			writeFileSync(path, JSON.stringify(data), { mode: 0o600, flag: "wx" });
			return ["-f", path];
		};
		save(join(projection, "values.yaml"), defaults);
		const args = ["template", "agent-infra", projection, "-n", namespace, "--kube-version", "1.36.0"];
		const agent: Record<string, unknown> = {};
		const session: Record<string, unknown> = {};
		for (const file of ["values-p3.yaml", "values-generic-chart-p3.yaml", "environments/p3/certificate.json"]) {
			if (file.endsWith("certificate.json")) args.push(...save(join(work, "generated.json"), generated));
			const document = parseDocument(read(file), { uniqueKeys: true, logLevel: "silent" });
			assert(!document.errors.length && document.contents, initialInvalid);
			const layer = document.toJS();
			assert(!layer.deploymentRelease && !layer.configuration?.worker?.["configuration.mjs"] &&
				!layer.configuration?.worker?.["worker-network.mjs"], initialInvalid);
			Object.assign(agent, layer.agentWorkloadScheduling);
			Object.assign(session, layer.sessionRuntimeScheduling);
			delete layer.images;
			args.push(...save(join(work, "layer-" + args.length + ".json"), layer));
		}
		assert([agent, session].every(setting => setting.enabled === true && setting.compute === "eci" &&
			setting.architecture === "amd64" && setting.manageAdmissionPolicy === false) &&
			agent.legacyUnplaced === "reject" && !session.runtimeClassName && !session.retainBothComputes, initialInvalid);
		if (!candidate || candidate.pending) args.push("--set-json", 'automaticTemplatePublication={"enabled":false}', "--set-json", "publicationAdminIngress=null");
		const renderedManifest = helm(args);
		return { renderedManifest, network, capacity, approvedRelayOrigin: settings.approvedRelayOrigin,
			chartSha256, clusterUid: tokens.AGENT_INFRA_CLUSTER_UID,
			workerImage: images && registry + "/platform-worker@" + images.get("platform-worker"),
			apiImage: images && registry + "/platform-api@" + images.get("platform-api") };
	} finally { rmSync(work, { recursive: true, force: true }); }
}

function networkScope(value: PreviewConfigurationPackageV1, projected: ReturnType<typeof project>, renderedManifest: string,
	kube: Kube, probeImage: string, clusterId: string, initial: boolean, reviewed: boolean) {
	const { clusterUid, chartSha256, network, capacity } = projected;
	const meta = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
	const annotation = (key: string) => meta.annotations?.[prefix + "p3-" + key];
	const creator = annotation("created-attempt");
	if (reviewed) assert(creator === "51381248649/1", initialInvalid);
	assert(meta.uid === value.namespaceUid && meta.labels[prefix + "bootstrap-id"] === value.installationId &&
		annotation("prepared-source") === p3Application && annotation("created-branch-sha256") === p3Branch &&
		/^[1-9]\d{0,15}\/[1-9]\d{0,8}$/u.test(creator) && !annotation("bootstrap-attempt") && !annotation("destroy-uid") &&
		annotation("previous-uid") === "" && meta.labels[prefix + "preview-status"] === (initial ? "initializing" : "ready") &&
		Boolean(meta.finalizers?.includes(prefix + "p3-bootstrap")) === initial, initialInvalid);
	const platformAgentAdmissionSha256 = readPlatformAgentAdmissionV1(renderedManifest, namespace, kube, "p3")?.installationSha256;
	const platformSessionAdmission = readPlatformSessionAdmissionV1(renderedManifest, namespace, kube);
	assert(platformAgentAdmissionSha256 && platformSessionAdmission?.length === 2, initialInvalid);
	const session = platformSessionAdmission.map(({ metadata, spec }: any) => {
		const annotations = metadata.annotations;
		const plan = annotations[prefix + "session-eci-plan"];
		assert(uidPattern.test(metadata.uid) && !metadata.ownerReferences?.length && !metadata.finalizers?.length &&
			Object.keys(annotations).length === 4 && annotations[prefix + "namespace-uid"] === value.namespaceUid &&
			annotations[prefix + "bootstrap-id"] === value.installationId && /^[a-f0-9]{64}$/u.test(plan), initialInvalid);
		return { uid: metadata.uid, plan, spec };
	});
	const target = renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission);
	const { worker, placement, maintenancePlacement, sessionPlacement, computes } = target;
	const pod = worker.spec.template.spec;
	const container = pod.containers.find((item: any) => item.name === "platform-worker");
	const environment = workerNetworkEnvironmentV1(container, namespace);
	const selectors = workerSelectors(target);
	const mount = configurationMount(pod, "worker");
	for (const file of ["worker-network.mjs", "worker-network-fields.mjs"]) {
		const current = configurationMount(pod, "worker", file);
		assert(!mount.directory && !current.directory && current.name === mount.name, initialInvalid);
	}
	const policies = target.documents.filter((item: any) => item.kind === "NetworkPolicy")
		.map((item: any) => [item.metadata.name, item.spec]);
	const config = projectNamedWorkerNetworkConfigV1(network, container, namespace);
	assert(placement.architecture === "amd64" && placement.legacyUnplaced === "reject" &&
		computes.agent === "eci" && computes.session === "eci" && !target.requiredComputes.includes("acs") &&
		labelsSatisfySelectorV1(selectors.podLabels, config.workerSelector) &&
		["modelEgress", "dnsEgress", "workspaceSnapshotEgress"].every(key => digest(capacity[key] ?? []) === digest(config.egress[key] ?? [])), initialInvalid);
	const declared = value.files[".secrets/p3/networkpolicy-config.json"];
	if (declared) assert(digest(config) === digest({ workspaceSnapshotProjection: false,
		...parseNetworkPolicyDeploymentConfigV1(JSON.parse(Buffer.from(declared, "base64").toString())) }), initialInvalid);
	const observed = collectNetworkPolicyObservedV1(namespace, kube, target);
	assert(observed.kubeSystemNamespaceUid === clusterUid && observed.namespace.uid === value.namespaceUid &&
		observed.namespace.name === namespace && !observed.workers.length, initialInvalid);
	const nodes = eciCandidateNodesV1(observed.nodes, placement.architecture)
		.map(({ metadata }: any) => [metadata.name, metadata.uid, metadata.labels["kubernetes.io/hostname"]])
		.sort(([a]: string[], [b]: string[]) => a.localeCompare(b));
	const placementEnv = container.env.filter(({ name }: any) => name.startsWith("AGENT_INFRA_") && name.endsWith("_PLACEMENT"));
	const networkSha256 = digest({
		nodes, placementEnv, creator, clusterUid, clusterId, chartSha256, platformAgentAdmissionSha256, session, selectors, policies, placement, maintenancePlacement, sessionPlacement,
		computes, scheduling: [pod.nodeName, pod.nodeSelector, pod.tolerations, pod.affinity], environment, config, module: hash(network), probeImage,
	});
	return { config, observed, platformAgentAdmissionSha256, platformSessionAdmission, networkSha256 };
}

function initialChart(work: string, executorSha: string) {
	const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", join(import.meta.dirname, "../.."),
		"-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args],
		{ env: probeGitEnvironment, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
	assert(/^[a-f0-9]{40}$/u.test(executorSha) && git("rev-parse", "HEAD").toString().trim() === executorSha &&
		!git("status", "--porcelain", "--untracked-files=all").length, initialInvalid);
	git("merge-base", "--is-ancestor", p3Application, executorSha);
	execFileSync("tar", ["-xf", "-", "-C", work], { input: git("archive", p3Application, "deploy/ack/chart"), stdio: "pipe" });
	return join(work, "deploy/ack/chart");
}

export function initialProbeInputs(env: NodeJS.ProcessEnv, kube: Kube, readChart = initialChart,
	action: "probe" | "retire-deny" | "retire-recovery" | "seal" = "probe") {
	const work = mkdtempSync(join(realpathSync(tmpdir()), "p3-app-"));
	try {
		const path = env.ACK_P3_INITIAL_PACKAGE!;
		const executorSha = env.ACK_P3_EXECUTOR_SHA!;
		const probeImage = env.NP_PROBE_IMAGE!;
		assert(env.ACK_NAMESPACE === namespace && env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION === "p3" &&
			!env.ACK_RENDERED_MANIFEST_FILE && !env.ACK_BOOTSTRAP_INPUTS_FILE && !env.ACK_ATOMIC_PEER_MANIFEST_FILE &&
			!env.GITHUB_ACTIONS && /^[A-Za-z0-9-]{1,64}$/u.test(env.ACK_CLUSTER_ID ?? "") &&
			/^[a-z0-9][a-z0-9./_:-]*@sha256:(?!0{64}$)[a-f0-9]{64}$/u.test(probeImage), initialInvalid);
		const chart = readChart(work, executorSha);
		const reviewed = initialScope(executorSha, action);
		const window = reviewed ? reviewedP3Window(reviewed) : initialWriteWindow(p3Deadline);
		protectedPackagePath(path);
		window.check();
		const bytes = readFileSync(path);
		assert(hash(bytes) === env.ACK_P3_DRAFT_SHA256, initialInvalid);
		const value = parsePreviewConfigurationPackage(JSON.parse(bytes.toString("utf8")));
		if (reviewed) checkInitialPackage(value, reviewed);
		else assert(p3PackageStage(value) === "install", initialInvalid);
		assert(!Object.hasOwn(value.files, initialEvidenceFile), initialInvalid);
		const { pull } = initialProbeSource(value);
		assert(probeImage === pull.probeImage && env.NP_PROBE_PULL_SECRET === pull.probePullSecret, initialInvalid);
		const projected = project(value, chart);
		window.check();
		const scope = networkScope(value, projected, projected.renderedManifest, kube, probeImage, env.ACK_CLUSTER_ID!, true, !!reviewed);
		const initialNetwork = { applicationSha: p3Application, executorSha, inputsSha256: initialInputsSha256(value),
			networkSha256: scope.networkSha256, ...pull };
		window.check();
		const checkReads = reviewed && ((subsequent: number) => checkProbeBudget(reviewed, subsequent));
		return { ...scope, initialNetwork, value, window, checkReads, renderedManifest: projected.renderedManifest, workerNetworkSha256: hash(projected.network) };
	} finally { rmSync(work, { recursive: true, force: true }); }
}

function mountedModules(manifest: string, projected = false) {
	const documents = previewChartDocuments(manifest, namespace);
	const worker = documents.find(item => item.kind === "Deployment" && item.metadata.name === "agent-infra-worker")!;
	const pod = worker.spec.template.spec;
	const mount = configurationMount(pod, "worker");
	const secret = documents.find(item => item.kind === "Secret" && item.metadata.name === mount.name);
	assert(!mount.directory && secret?.immutable === true && !secret.stringData && secret.type === "Opaque" &&
		secret.metadata.labels?.["app.kubernetes.io/component"] === "platform-worker", initialInvalid);
	const files = ["configuration.mjs", "worker-network.mjs", "worker-network-fields.mjs"];
	for (const file of ["executor-base-configuration.mjs", "template-publication.mjs"]) {
		if (Object.hasOwn(secret.data, file)) files.push(file);
	}
	const modules = files.map(file => {
		const current = configurationMount(pod, "worker", file);
		assert(!current.directory && current.name === mount.name && secret.data[file], initialInvalid);
		return [file, secret.data[file]];
	});
	const api = documents.find(item => item.kind === "Deployment" && item.metadata.name === "agent-infra-api");
	const apiPod = api?.spec.template.spec;
	const apiMount = !projected && configurationMount(apiPod, "api");
	const apiSecret = documents.find(item => item.kind === "Secret" &&
		item.metadata.labels?.["app.kubernetes.io/component"] === "platform-api" &&
		(!apiMount || item.metadata.name === apiMount.name));
	assert((!apiMount || apiMount.directory) && apiSecret?.immutable === true && !apiSecret.stringData &&
		apiSecret.data?.["configuration.mjs"], initialInvalid);
	modules.push(["api/configuration.mjs", apiSecret.data["configuration.mjs"]]);
	return { modules, workerImage: pod.containers.find((item: any) => item.name === "platform-worker").image,
		apiImage: apiPod?.containers.find((item: any) => item.name === "platform-api").image };
}

// Called independently for pending and final. Rebuild only the expected modules
// from the protected archive and the actual release. Always derive the effective
// policy from the candidate's own volume, Secret, environment and selectors.
export async function verifyInitialCandidate({ laneRoot, env, manifestPath, release, pending, kube, configurationSha256 }: Candidate & {
	laneRoot: string; env: NodeJS.ProcessEnv; manifestPath: string; kube: Kube; configurationSha256: string;
}) {
	try {
		const reviewed = initialScope(env.GITHUB_SHA!, pending ? "pending" : "final");
		const file = (name: string) => {
			const path = join(laneRoot, name);
			assert(realpathSync(path) === path && lstatSync(path).nlink === 1, initialInvalid);
			return path;
		};
		const archivePath = file(previewConfigurationArchivePath);
		const stat = lstatSync(archivePath);
		assert(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 18 * 1024 * 1024, initialInvalid);
		const archive = readConfigurationArchive(readFileSync(archivePath));
		const value = archive.package;
		const { evidence, window } = initialPackageWindow(value, release.source.sha, env.GITHUB_SHA!, reviewed);
		assert(archive.binding.packageSha256 === configurationSha256 && (reviewed || p3PackageStage(value) === "install") &&
			release.source.branch === "main" && release.source.repository === "AgoraIO-Extensions/agent-infra" &&
			release.source.previewSlot === "p3" && archive.binding.sourceSha === env.PREVIEW_PRIVATE_SHA &&
			archive.binding.version === env.PREVIEW_CONFIGURATION_VERSION &&
			isDeepStrictEqual(archive.binding, JSON.parse(privateBytesSync(file(previewConfigurationVersionPath)).toString())) &&
			file(initialEvidenceFile) === env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE &&
			privateBytesSync(file(initialEvidenceFile)).toString("base64") === value.files[initialEvidenceFile], initialInvalid);
		window.check();
		const renderedManifest = readFileSync(manifestPath, "utf8");
		const projected = project(value, env.AGENT_INFRA_CHART_DIR!, { release, pending });
		const actual = mountedModules(renderedManifest);
		assert(actual.workerImage === projected.workerImage && actual.apiImage === projected.apiImage &&
			isDeepStrictEqual(actual.modules, mountedModules(projected.renderedManifest, true).modules), initialInvalid);
		const binding = evidence.namespace.initialNetwork;
		const scoped = (args: string[]) => kube(["--namespace", namespace, ...args]);
		const scope = networkScope(value, projected, renderedManifest, scoped, binding.probeImage, evidence.cluster.clusterId, false, !!reviewed);
		const derived = await deriveNetworkPolicyDeploymentConfigV1({ renderedManifest, namespace, platformSessionAdmission: scope.platformSessionAdmission });
		assert(binding.networkSha256 === scope.networkSha256 && digest(derived.config) === digest(scope.config), initialInvalid);
		validateNetworkPolicyEnforcementV1({ ...scope, evidence, renderedManifest, deploymentConfig: derived.config,
			workerConfigurationSha256: derived.workerConfigurationSha256 });
		assert(readFileSync(manifestPath, "utf8") === renderedManifest, initialInvalid);
		window.check();
		// Bind the preflight to the sealed inputs checked against this render.
		// The measurement process must not choose a replacement from its own DNS.
		const approval = initialRelayBinding({
			approvedRelayOrigin: projected.approvedRelayOrigin, modelEgress: projected.capacity.modelEgress,
			dnsEgress: projected.capacity.dnsEgress, validationContext: {
				sourceCommit: p3Application, namespace, namespaceUid: value.namespaceUid,
				clusterUid: projected.clusterUid, installationId: value.installationId,
			},
		}, env, configurationSha256, scope.networkSha256, window.deadline);
		return { ...window, approval };
	} catch { throw new Error(initialInvalid); }
}

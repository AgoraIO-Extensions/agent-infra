import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAsyncFunction, isPromise, isProxy } from "node:util/types";
import { privateBytesSync } from "./private-input.ts";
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
	firstNetworkSource, packageSha256, protectedPackagePath, parsePreviewConfigurationPackage, type PreviewConfigurationPackageV1,
} from "./preview-configuration-package.ts";
import { p3Application, p3Branch, p3Deadline, p3PackageStage } from "./preview-p3-sequence.ts";
import { checkProbeBudget, firstProbeReservation, probeGitEnvironment, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";
import { checkInitialPackage, initialEvidenceFile, initialInputsSha256, initialInvalid, readInitialPackage,
	initialProbeSource, initialScope, initialWriteWindow, originalProbeEvidence } from "./preview-initial-evidence.ts";
import { validatePreviewCapacity } from "./preview-material.ts";
import { verifyInitialRegistryDraft } from "./preview-registry-bootstrap.ts";
import { reviewedProbe, type ProbeInvocation } from "./preview-reviewed-measurement.ts";
import { installedManifestImages } from "./preview-release.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";
import { inlinePreviewWorkerNetwork, projectPreviewPlacementTokens, projectPreviewRoleConfiguration } from "./preview-render-values.ts";
import { previewNamespace } from "./preview-slot.ts";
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

// One protected installation launcher. The command selects neither the
// evidence provider nor a target file. The launcher binds each answer to
// the FIRST invocation (process, input, directory and terminal response).
type ProbeKey = Readonly<{ executorSha: string; reviewId: string; reservedAt: number }>;
type AnswerKey = ProbeKey & Readonly<{ runId: string; step: string }>;
// The protected launcher uses object identity, not the two numbers, to
// associate all reads of one decision. end is monotonic in this process;
// until is an absolute UTC limit. Neither is a transferable credential.
export type FirstNetworkRound = Readonly<{ end:number; until:number }>;
function openDecision(until: number): FirstNetworkRound {
	const start = performance.now();
	const remaining = until - Date.now();
	assert(Number.isSafeInteger(until) && remaining > 0,initialInvalid);
	return Object.freeze({ end:start + Math.min(55_000,remaining),until });
}
function checkDecision(round: FirstNetworkRound) {
	assert(performance.now() < round.end && Date.now() < round.until,initialInvalid);
}
export type FirstNetworkReaders = {
	originals(key: ProbeKey, round: FirstNetworkRound): { source: string; material: string; pullRevision: string; inboxFile: string };
	current(key: ProbeKey, round: FirstNetworkRound): ProbeKey & { installationSha256: string; bindingSha256: string;
		validFrom: number; expiresAt: number; workflows: string[]; cancellations: string[]; unresolved: string[] };
	answer(key: AnswerKey, round: FirstNetworkRound): AnswerKey & { exitCode: number; signal: string | null; result: Record<string, unknown> };
};

let registered = false;
let readers: Readonly<FirstNetworkReaders> | undefined;
export function provideFirstNetworkMeasurement(source: FirstNetworkReaders) {
	readers = undefined;
	assert(!registered, initialInvalid);
	registered = true;
	assert(!isProxy(source) && Object.getPrototypeOf(source) === Object.prototype &&
		isDeepStrictEqual(Reflect.ownKeys(source).sort(), ["answer", "current", "originals"]), initialInvalid);
	const methods = Object.values(Object.getOwnPropertyDescriptors(source)).map(entry => entry.value);
	assert(new Set(methods).size === 3 && methods.every(method =>
		typeof method === "function" && !isProxy(method) && !isAsyncFunction(method)), initialInvalid);
	readers = Object.freeze({ originals: source.originals, current: source.current, answer: source.answer });
	return () => { readers = undefined; };
}

function snapshot<T extends object>(value: T) {
	if (isPromise(value)) {
		void Promise.prototype.then.call(value, undefined, () => undefined);
		throw new Error(initialInvalid);
	}
	assert(!isProxy(value) && Object.getPrototypeOf(value) === Object.prototype &&
		Object.values(Object.getOwnPropertyDescriptors(value)).every(entry => entry.enumerable && "value" in entry),initialInvalid);
	return structuredClone(value);
}

const same = (a: unknown, b: unknown) => assert(isDeepStrictEqual(a,b), initialInvalid);
const keyBytes = (value: object) => Buffer.from(JSON.stringify(value) + "\n");
function directory(path: string, mask = 0o077) {
	const info = lstatSync(path);
	assert(path === realpathSync(path) && info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & mask),initialInvalid);
	return { dev: info.dev, ino: info.ino };
}
function readPrivate(file: string, inbox = false) {
	const info = inbox ? protectedPackagePath(file) : lstatSync(file);
	assert(file === realpathSync(file) && (info.mode & 0o777) === 0o600 && info.nlink === 1,initialInvalid);
	return privateBytesSync(file,info,inbox ? info.size : undefined);
}
function privateRecord(file: string) {
	const raw = readPrivate(file);
	const record = JSON.parse(raw.toString("utf8"));
	assert(raw.equals(keyBytes(record)),initialInvalid);
	return record;
}
function exclusive(folder: string, name: string, record: object) {
	const fd = openSync(folder,constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		directory(folder);
		writeFileSync(join(folder,name),keyBytes(record),{ flag:"wx",mode:0o600,flush:true });
		fsyncSync(fd);
	} finally { closeSync(fd); }
}

function firstPaths() {
	const home = realpathSync(homedir());
	assert(home === realpathSync(userInfo().homedir),initialInvalid);
	const privateRoot = join(home,".local/state/agent-infra/private");
	const parent = join(home,".local/state/dev-agents/agent-infra");
	directory(privateRoot);
	directory(parent,0o022);
	const dir = join(privateRoot,"p3-6045-first-network");
	const shared = join(parent,"p3-6045-first-network");
	return { dir, shared, history:join(privateRoot,"p3-6045-next-measurement"), journal:join(dir,"steps") };
}

const nodeSteps = (node: number) => [
	"probe-" + node + "-allow", "probe-" + node + "-nonWorker", "retire-deny-" + node,
	"probe-" + node + "-deny", "retire-recovery-" + node, "probe-" + node + "-recovery",
];

// The old operators may have interleaved nodes. Validate each node's
// sequence without treating a start marker as a successful operation.
function measurementJournalPrefix(folder: string, tail: string[]) {
	const names = readdirSync(folder);
	const count = names.filter(name => name.endsWith(".start")).length;
	const order = Array.from({length:4}, (_,i) => nodeSteps(i));
	const allowed = (i: number) => i === 0 ? ["render"] : i <= 24 ?
		order.flatMap(steps => steps.slice(0,1)) : tail.slice(i - 25, i - 24);
	assert(names.length === 1 + count * 2 && names.includes("group"),initialInvalid);
	const rows = [];
	for (let index=0; index<count; index++) {
		const start = privateRecord(join(folder,index+".start"));
		const done = privateRecord(join(folder,index+".done"));
		const { step } = start;
		assert(allowed(index).includes(step) && done.step === step,initialInvalid);
		same(start,{step});
		order.find(steps => steps[0] === step)?.shift();
		rows.push(done);
	}
	return { rows, next: allowed(count) };
}

function grant(provider: FirstNetworkReaders, key: ProbeKey, expected: { bindingSha256:string; installationSha256:string },
	round: FirstNetworkRound) {
	assert(readers === provider,initialInvalid);
	checkDecision(round);
	const actual = snapshot(provider.current(key,round));
	const { validFrom,expiresAt } = actual;
	same(actual, { ...key, bindingSha256:expected.bindingSha256, installationSha256:expected.installationSha256,
		validFrom,expiresAt,workflows:[],cancellations:[],unresolved:[] });
	assert(readers === provider && Number.isSafeInteger(validFrom) && validFrom > 0 && Number.isSafeInteger(expiresAt) &&
		validFrom <= Date.now() && Date.now() < expiresAt,initialInvalid);
	checkDecision(round);
	return actual;
}

function firstAnswer(provider: FirstNetworkReaders, key: ProbeKey, runId: string, step: string, round: FirstNetworkRound) {
	const query = Object.freeze({ ...key, runId, step });
	checkDecision(round);
	const answer = snapshot(provider.answer(query,round));
	checkDecision(round);
	same(answer, { ...query, exitCode:0, signal:null, result:answer.result });
	assert(readers === provider && answer.result && typeof answer.result.status === "string",initialInvalid);
	return answer.result;
}

// Read the retained originals, never an installed-role decision flag. A
// source response is the whole named Secret; the original material write
// has only a terminal acknowledgement, not a reconstructed historical RV.
function historicalProbeInputs(paths: ReturnType<typeof firstPaths>, scope: P3Scope, key: ProbeKey,
	provider: FirstNetworkReaders, draft: string, round: FirstNetworkRound) {
	const { history } = paths;
	const identity = directory(history);
	const previous = privateRecord(join(history,"group"));
	const origin = scope.measurement!;
	assert(previous.executorSha === origin.executorSha && previous.reviewId === origin.reviewId &&
		previous.path !== paths.dir && typeof previous.run === "string" && previous.run &&
		typeof previous.binding === "string" && /^[a-f0-9]{64}$/u.test(previous.binding), initialInvalid);
	same(directory(previous.path),{dev:previous.dev,ino:previous.ino});
	const { rows } = measurementJournalPrefix(history, ["assemble","seal","configuration","supply","materials"]);
	assert(rows.length === 30, initialInvalid);
	const seal = rows[26];
	const sealed = readPrivate(seal.output,true);
	assert(hash(sealed) === seal.sealed, initialInvalid);
	const value = parsePreviewConfigurationPackage(JSON.parse(sealed.toString("utf8")));
	const old = originalProbeEvidence(value,scope);
	const bytes = readPrivate(draft,true);
	const { [initialEvidenceFile]: _old, ...files } = value.files;
	same(parsePreviewConfigurationPackage(JSON.parse(bytes.toString("utf8"))),{...value,files});
	checkDecision(round);
	const held = snapshot(provider.originals(key,round));
	checkDecision(round);
	const { source, material, pullRevision, inboxFile } = held;
	same(held,{source,material,pullRevision,inboxFile});
	const delivery = readPrivate(inboxFile,true);
	const records = { seal, configured: rows[27], supply: rows[28], materials: rows[29] };
	const digest = hash(JSON.stringify([identity,previous,rows,draft,hash(bytes),inboxFile,pullRevision,hash(delivery),
		JSON.parse(source).metadata,JSON.parse(material).metadata]));
	checkDecision(round);
	const verify = async () => {
		await firstNetworkSource(source,material,records,{ pullRevision,inboxFile,delivery },scope);
		same(directory(history),identity);
		assert(readPrivate(seal.output,true).equals(sealed) && readPrivate(draft,true).equals(bytes) &&
			readPrivate(inboxFile,true).equals(delivery),initialInvalid);
	};
	return { previous, bytes, digest, old, verify };
}

const follow = ["assemble","handoff"];
type FirstRun = { runId:string; reviewId:string; nodes:unknown[] };
function compareFirstAnswers(provider: FirstNetworkReaders, key: ProbeKey, runId: string,
	rows: Record<string,any>[], round: FirstNetworkRound) {
	for (const row of rows) {
		const result = firstAnswer(provider,key,runId,row.step,round);
		assert(row.answer === hash(JSON.stringify(result)),initialInvalid);
	}
}

function checkedBytes(path: string, reserved: string) {
	const bytes = readPrivate(path);
	assert(hash(bytes) === reserved,initialInvalid);
	const evidence = JSON.parse(bytes.toString("utf8"));
	assert(bytes.equals(Buffer.from(JSON.stringify(evidence,null,2)+"\n")),initialInvalid);
	return bytes;
}

// During cleanup the ordinary implementation retains the precondition
// (including RV) and accepts either a matching object or a successful Status.
// It checks names, the group and derived Pods and ReplicaSets. A later empty
// listing, even paired with a reproduced file, is not that first response.
function cleanupAnswer(provider: FirstNetworkReaders,key: ProbeKey,runId: string,dir: string,assembled: string,round: FirstNetworkRound) {
	const answer = firstAnswer(provider,key,runId,"cleanup",round);
	const bytes = readPrivate(join(dir,"cleanup-receipt.json"));
	assert(bytes.equals(Buffer.from(JSON.stringify(answer,null,2)+"\n")) && answer.status === "cleaned" &&
		answer.runId === runId && answer.evidenceSha256 === assembled && Array.isArray(answer.deleted) &&
		answer.deleted.length === 16,initialInvalid);
	return answer;
}

function privateGroup(paths: ReturnType<typeof firstPaths>) {
	const state = privateRecord(join(paths.journal,"group"));
	same(directory(paths.dir),state.directory);
	same(directory(paths.journal),state.journal);
	same(directory(paths.shared),state.shared);
	same(readdirSync(paths.shared),["group"]);
	same(privateRecord(join(paths.shared,"group")),state.public);
	return state;
}

function independentProbe(scope: P3Scope, invocation: ProbeInvocation, draft: string, deadline: number) {
	const provider = readers;
	const { executorSha, reviewId, measurement } = scope;
	const { dir, command, node, step } = invocation;
	assert(provider && measurement && scope.submissionPr === 6185 && scope.merge === executorSha &&
		command !== "seal" && scope.action === (command === "render" ? "probe" :
			command === "assemble" || command === "handoff" ? "seal" : command),initialInvalid);
	const paths = firstPaths();
	assert(dir === paths.dir,initialInvalid);
	const key = Object.freeze({ executorSha,reviewId,reservedAt:measurement.reservedAt });
	const publicGroup = { measurement:measurement.executorSha,...key };
	// The caller has checked the executing tree and assignment. Do not open an
	// original or observe a protected source before this fresh admission.
	const admission = openDecision(deadline);
	const holding = grant(provider,key,scope,admission);
	const window = reviewedP3Window(scope,holding.expiresAt);
	const previous = historicalProbeInputs(paths,scope,key,provider,draft,admission);
	checkDecision(admission);
	const runId = "nw" + executorSha.slice(0,10);
	assert(previous.previous.run !== runId,initialInvalid);
	const directoryId = directory(dir);
	const binding = {
		public:publicGroup, runId, directory:directoryId, holding,
		reservation:firstProbeReservation(scope), historical:previous.digest,
	};
	const action = command === "probe" ? [command,node,step].join("-") :
		command.startsWith("retire-") ? command+"-"+node : command;
	const initial = command === "render";
	const { shared, journal } = paths;
	if (initial) assert(!lstatSync(shared,{throwIfNoEntry:false}),initialInvalid);
	let opened = !initial;
	// Pure comparisons keep the original local caller and clock checks.
	// Each external decision belongs to exactly one boundary in this step.
	const check = () => {
		assert(readers === provider && Date.now() < window.deadline,initialInvalid);
		same(directory(dir),directoryId);
		if (opened) {
			const state = privateGroup(paths);
			same(state,{ ...binding, journal:state.journal, shared:state.shared });
		}
		window.check();
	};
	const authorize = (round: FirstNetworkRound) => {
		same(grant(provider,key,scope,round),holding);
		check();
		checkDecision(round);
	};
	// A slow decision or a wait cannot restart the current probe's own
	// settle window. The normal step and the holder still expire earlier.
	const effect = (until = window.deadline) => authorize(openDecision(Math.min(until,window.deadline)));
	check();
	let verified = false;
	const assembled = command === "handoff" ? privateRecord(join(journal,"25.done")).assembled : undefined;
	return { check, effect, bytes:previous.bytes, assembled,
		async verifySource() {
			await previous.verify();
			check();
			verified = true;
		},
		enter(run: FirstRun) {
			assert(verified && run.nodes.length === 4 && run.reviewId === reviewId && run.runId === runId,initialInvalid);
			check();
			if (initial) {
				// A fixed name independent of run, input, expiry and executable.
				// Never resume an interrupted render with a second directory.
				assert(readdirSync(dir).length === 0,initialInvalid);
				effect();
				mkdirSync(shared,{mode:0o700});
				exclusive(shared,"group",publicGroup);
				mkdirSync(journal,{mode:0o700});
				exclusive(journal,"group",{ ...binding,journal:directory(journal),shared:directory(shared) });
				opened = true;
			}
			const { rows,next } = measurementJournalPrefix(journal,follow);
			const index = rows.length;
			assert(next.includes(action),initialInvalid);
			const claim = openDecision(window.deadline);
			compareFirstAnswers(provider,key,runId,rows,claim);
			const cleanup = command === "handoff" && cleanupAnswer(provider,key,runId,dir,assembled,claim);
			// A missing, partial or competing first claim is terminal.
			authorize(claim);
			exclusive(journal,index+".start",{ step:action });
			return (result: Record<string,any>, verifiedRun?: {bytes:Buffer; evidence:any; cleanup:unknown}) => {
				check();
				const done: Record<string,unknown> = { step:action,answer:hash(JSON.stringify(result)) };
				if (command === "assemble") {
					assert(result.status === "assembled" && result.gate === "passed" &&
						result.evidenceFile === join(dir,"evidence.json"),initialInvalid);
					checkedBytes(result.evidenceFile,result.evidenceSha256);
					done.assembled = result.evidenceSha256;
				}
				if (command === "handoff") {
					assert(cleanup && verifiedRun && result.status === "handed-off" && result.runId === runId,initialInvalid);
					same(verifiedRun.cleanup,cleanup);
					assert(verifiedRun.bytes.equals(checkedBytes(join(dir,"evidence.json"),assembled)),initialInvalid);
					const observedAt = Date.parse(verifiedRun.evidence.observedAt);
					const expiresAt = Date.parse(verifiedRun.evidence.expiresAt);
					assert(scope.start <= observedAt && observedAt <= Date.now() && Date.now() < expiresAt &&
						expiresAt > Date.parse(previous.old.expiresAt),initialInvalid);
					done.observedAt = observedAt;
					done.expiresAt = expiresAt;
					done.until = window.deadline;
				}
				effect();
				exclusive(journal,index+".done",done);
			};
		},
	};
}

// Only the installer which waited for the first handoff process may call
// this. The child does not publish completion, even after its last check.
// No decision is inferred from a file alone and no second completion after
// uncertainty is allowed. The original bytes stay in the installing domain.
export function confirmFirstNetworkHandoff() {
	try {
		const provider = readers;
		assert(provider,initialInvalid);
		const paths = firstPaths();
		const state = privateGroup(paths);
		const { executorSha,reviewId,reservedAt } = state.public;
		const key = Object.freeze({ executorSha,reviewId,reservedAt });
		const { runId,holding } = state;
		const { dir,journal,shared } = paths;
		// Only the original holder has observed the process exit. Charge a
		// separate decision for confirmation, including its private lease.
		const { until } = privateRecord(join(journal,"26.done"));
		const start = openDecision(until);
		same(grant(provider,key,holding,start),holding);
		checkDecision(start);
		// One attempt, including a lost answer or a crash before completion.
		exclusive(dir,"handoff.confirm",key);
		const { rows } = measurementJournalPrefix(journal,follow);
		assert(rows.length === 27 && !lstatSync(join(dir,"cleanup-recheck.pending"),{throwIfNoEntry:false}),initialInvalid);
		const complete = openDecision(until);
		compareFirstAnswers(provider,key,runId,rows,complete);
		const assembled = rows[25].assembled;
		cleanupAnswer(provider,key,runId,dir,assembled,complete);
		const bytes = checkedBytes(join(dir,"evidence.json"),assembled);
		const { observedAt,expiresAt } = rows[26];
		const evidence = JSON.parse(bytes.toString("utf8"));
		assert(Date.parse(evidence.observedAt) === observedAt && Date.parse(evidence.expiresAt) === expiresAt &&
			evidence.namespace.initialNetwork.executorSha === executorSha && observedAt <= Date.now(),initialInvalid);
		assert(rows[26].until === until,initialInvalid);
		same(grant(provider,key,holding,complete),holding);
		same(privateGroup(paths),state);
		same(measurementJournalPrefix(journal,follow).rows,rows);
		assert(bytes.equals(readPrivate(join(dir,"evidence.json"))) && Date.now() < Math.min(until,expiresAt),initialInvalid);
		checkDecision(complete);
		exclusive(shared,"complete",{...state.public,observedAt,expiresAt});
		return bytes;
	} catch { throw new Error(initialInvalid); }
}

// Before reading the draft we know only the shortest successful suffix,
// not the placement or the number of already confirmed node transitions.
const minimumFollowing = {
	render: 8, probe: 2, "retire-deny": 5, "retire-recovery": 3, assemble: 1, seal: 0, handoff: 0,
};

export function initialProbeInputs(env: NodeJS.ProcessEnv, kube: Kube, readChart = initialChart,
	command: keyof typeof minimumFollowing = "probe", invocation?: ProbeInvocation) {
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
		const action = command === "render" ? "probe" : command === "assemble" || command === "handoff" ? "seal" : command;
		const reviewed = initialScope(executorSha, action);
		if (reviewed) checkProbeBudget(reviewed, minimumFollowing[command]);
		const original = reviewed ? reviewedP3Window(reviewed) : initialWriteWindow(p3Deadline);
		if (reviewed?.creation) assert(invocation?.command === command, initialInvalid);
		assert(command !== "handoff" || reviewed?.measurement,initialInvalid);
		const measurement = reviewed?.measurement ? independentProbe(reviewed,invocation!,path,original.deadline)
			: reviewed?.creation && reviewedProbe(reviewed, invocation!, path);
		const window = measurement ? { ...original, check: measurement.check } : original;
		protectedPackagePath(path);
		window.check();
		const bytes = measurement ? measurement.bytes : readFileSync(path);
		assert(hash(bytes) === env.ACK_P3_DRAFT_SHA256, initialInvalid);
		const value = parsePreviewConfigurationPackage(JSON.parse(bytes.toString("utf8")));
		if (reviewed) checkInitialPackage(value, reviewed);
		else assert(p3PackageStage(value) === "install", initialInvalid);
		assert(!Object.hasOwn(value.files, initialEvidenceFile), initialInvalid);
		const { pull } = initialProbeSource(value);
		assert(probeImage === pull.probeImage && env.NP_PROBE_PULL_SECRET === pull.probePullSecret, initialInvalid);
		verifyInitialRegistryDraft(value, pull.probePullSecret);
		const projected = project(value, chart);
		window.check();
		const scope = networkScope(value, projected, projected.renderedManifest, kube, probeImage, env.ACK_CLUSTER_ID!, true, !!reviewed);
		const initialNetwork = { applicationSha: p3Application, executorSha, inputsSha256: initialInputsSha256(value),
			networkSha256: scope.networkSha256, ...pull };
		window.check();
		const checkReads = reviewed && ((subsequent: number) => checkProbeBudget(reviewed, subsequent));
		// The CLI uses this window immediately before an actual effect and
		// on receipt. Earlier projection and byte checks above stay local.
		const active = measurement && "effect" in measurement
			? { ...window, check:measurement.effect, accepted:measurement.effect } : window;
		return { ...scope, initialNetwork, value, window:active, checkReads, measurement,
			renderedManifest: projected.renderedManifest, workerNetworkSha256: hash(projected.network) };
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
export async function verifyInitialCandidate({ laneRoot, env, manifestPath, release, pending, kube, configurationSha256, reviewed: admission }: Candidate & {
	laneRoot: string; env: NodeJS.ProcessEnv; manifestPath: string; kube: Kube; configurationSha256: string; reviewed?: P3Scope;
}) {
	try {
		const action = pending ? "pending" : "final";
		const reviewed = admission ?? initialScope(env.GITHUB_SHA!, action);
		assert((!reviewed || reviewed.action === action) && release.source.branch === "main" &&
			release.source.repository === "AgoraIO-Extensions/agent-infra" && release.source.previewSlot === "p3", initialInvalid);
		const { evidence, value, window } = readInitialPackage(laneRoot, env, release.source.sha, configurationSha256, reviewed);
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
		}, env, configurationSha256, scope.networkSha256, window.deadline, reviewed);
		return { ...window, approval };
	} catch { throw new Error(initialInvalid); }
}

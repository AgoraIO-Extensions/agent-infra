#!/usr/bin/env node
import { acsPodMetadataV1, observedComputeInstanceIdV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
// NetworkPolicy enforcement probe pack (Engineering Spec §10.1, ADR-0049, #4351).
// It renders the probe objects from the Worker's own NetworkPolicy template, records
// allow -> deny -> recovery and non-Worker results per candidate ECI node, and
// assembles the evidence file that deploy/ack/networkpolicy-enforcement.mjs checks.
//
// Cluster writes are limited to what the operator applies from `render` output and
// UID-checked cleanup and initial p3 policy retirement. Other commands only run `kubectl get` or
// `kubectl exec` into probe Pods. Run it only in an approved window, with the
// reviewed plan, from a pinned checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { uidPattern } from "./networkpolicy-evidence.ts";
import { initialProbeRuntime } from "./preview-initial-probe.ts";
import {
	canonicalJsonValueV1,
	networkPolicySpecSha256V1,
	networkPolicyEvidenceSha256V1,
	networkPolicySpecV1,
	networkPolicyTemplateDigestsV1,
	networkPolicyVariantsV1,
	splitNetworkPolicyVariantV1,
} from "../../packages/platform-core/src/workload-network-policy.ts";
import {
	acsRolloutBackends,
	atomicRolloutPeerV1,
	NetworkPolicyEnforcementError,
	probedRuntime,
	collectNetworkPolicyObservedV1,
	deriveNetworkPolicyDeploymentConfigV1,
	eciCandidateNodesV1,
	eciPlacementFieldsV1,
	matchesComputeLabelsV1,
	maxEvidenceAgeMs,
	placementSelectorSha256V1,
	readPlatformAgentAdmissionV1,
	readPlatformSessionAdmissionV1,
	readProductionProbeWorkerSourceV1,
	renderedWorkloadPlacementV1,
	validateNetworkPolicyEnforcementV1,
	verifyAgentAdmissionSlot,
	verifyRolloutWorkerRenderersV1,
} from "./networkpolicy-enforcement.mjs";

export class NetworkPolicyProbeError extends Error {
	constructor(code) {
		super(code);
		this.code = code;
	}
}
const fail = (code) => {
	throw new NetworkPolicyProbeError(code);
};

export const probeLabelKeysV1 = {
	agent: "np-probe.agent-infra.agora.io/agent",
	source: "np-probe.agent-infra.agora.io/source",
	run: "np-probe.agent-infra.agora.io/run",
	role: "np-probe.agent-infra.agora.io/role",
};
export const probeSteps = ["allow", "nonWorker", "deny", "recovery"];
export const blockedOutcomes = new Set(["timeout", "refused", "reset"]);
export const probeOutcomes = new Set([
	"connected",
	"timeout",
	"refused",
	"reset",
	"error",
]);
const runIdPattern = /^[a-z0-9]{6,12}$/;
const imagePattern = /^[a-z0-9][a-z0-9./_:-]*@sha256:[a-f0-9]{64}$/;
const secretNamePattern = /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/;
const clusterIdPattern = /^[A-Za-z0-9-]{1,64}$/;
const singleServiceVariants = new Set([
	"internal-only",
	"self-managed",
	"platform-auth",
]);

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const canonical = canonicalJsonValueV1;
function platformAdmissionDigest(objects, atomicPeer) {
	const snapshot = (admission) => admission?.map(({ metadata, spec }) => ({ uid: metadata.uid, spec }));
	const recovery = snapshot(atomicPeer?.platformSessionAdmission);
	const candidate = snapshot(objects);
	const admission = recovery ? { candidate: candidate ?? null, recovery } : candidate;
	return admission && sha256(JSON.stringify(canonical(admission)));
}
const same = (a, b) =>
	JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// ---------------------------------------------------------------------------
// Rendering (pure)
// ---------------------------------------------------------------------------

// Runs inside the target Pod: answers every connection with a fixed token.
const serverSource = `const net=require("net");const [port,token]=process.argv.slice(1);
net.createServer((s)=>{s.on("error",()=>{});s.end(token);}).listen(Number(port),"0.0.0.0");`;
// Sleeps inside a source Pod so `kubectl exec` has a container to run in.
const idleSource = "setInterval(()=>{},1<<30);";
// Runs through `kubectl exec` in a source Pod. Only a reply carrying the expected
// token counts as connected: a completed TCP handshake alone does not.
export const clientSource = `const net=require("net");const [host,port,token,timeoutMs]=process.argv.slice(1);
let done=false;
let handshake=false;
const finish=(outcome)=>{if(done)return;done=true;process.stdout.write(JSON.stringify({outcome})+"\\n");process.exit(0);};
const socket=net.connect({host,port:Number(port)});
let data="";
socket.setTimeout(Number(timeoutMs)||5000);
// A completed handshake means the policy did not block this connection. Whatever
// happens after it (idle, reset, wrong bytes) is a client or target fault: "error",
// never "timeout" or "reset", so it cannot count as blocked.
socket.on("connect",()=>{handshake=true;});
socket.on("timeout",()=>finish(handshake?"error":"timeout"));
socket.on("data",(chunk)=>{data+=chunk;});
socket.on("end",()=>finish(data===token?"connected":"error"));
socket.on("close",()=>finish(data===token?"connected":"error"));
socket.on("error",(error)=>{
	if(handshake)finish("error");
	else if(error.code==="ECONNREFUSED")finish("refused");
	else if(error.code==="ECONNRESET"||error.code==="EPIPE")finish("reset");
	else if(error.code==="ETIMEDOUT")finish("timeout");
	else finish("error");
});`;

const names = (runId, index) => {
	const base = `np-probe-${runId}-n${index}`;
	return {
		base,
		target: `${base}-target`,
		original: `${base}-allow`,
		deny: `${base}-deny`,
		sourceWorker: `${base}-src-worker`,
		sourceOther: `${base}-src-other`,
	};
};

function hardenedPod({ placement, hostname, image, pullSecret, command }) {
	return {
		automountServiceAccountToken: false,
		enableServiceLinks: false,
		nodeSelector: {
			...structuredClone(placement.nodeSelector),
			...(hostname === undefined ? {} : { "kubernetes.io/hostname": hostname }),
		},
		tolerations: structuredClone(placement.tolerations),
		securityContext: {
			runAsNonRoot: true,
			runAsUser: 65532,
			runAsGroup: 65532,
			seccompProfile: { type: "RuntimeDefault" },
		},
		...(pullSecret ? { imagePullSecrets: [{ name: pullSecret }] } : {}),
		containers: [
			{
				name: "probe",
				image,
				command,
				securityContext: {
					allowPrivilegeEscalation: false,
					readOnlyRootFilesystem: true,
					capabilities: { drop: ["ALL"] },
				},
				resources: {
					requests: { cpu: "250m", memory: "512Mi" },
					limits: { cpu: "250m", memory: "512Mi" },
				},
			},
		],
	};
}

/** Expected effective spec of the temporary deny-all of one probe target. */
export const denyAllSpecV1 = (agentSelector) => ({
	podSelector: { matchLabels: { [agentSelector.key]: agentSelector.value } },
	policyTypes: ["Ingress"],
});

/**
 * Everything the operator applies for one node, plus the expectations later steps
 * check against. The original NetworkPolicy is the Worker template instantiated with
 * the probe substitution table; nothing is hand-written.
 */
export function probeNodePlanV1({
	runId,
	index,
	node,
	namespace,
	config,
	variant,
	port,
	image,
	pullSecret,
	architecture,
	compute,
}) {
	const id = names(runId, index);
	const hostname = node.metadata?.labels?.["kubernetes.io/hostname"];
	if (typeof hostname !== "string" || !hostname)
		fail("NODE_HOSTNAME_LABEL_MISSING");
	const agentSelector = {
		key: probeLabelKeysV1.agent,
		value: `${runId}-n${index}`,
	};
	const substitutions = {
		agentSelector,
		workerSource: { [probeLabelKeysV1.source]: "worker" },
		port,
	};
	let spec;
	try {
		spec = networkPolicySpecV1({ variant, config, substitutions });
	} catch {
		fail("PROBE_SUBSTITUTION_INVALID");
	}
	const placement = eciPlacementFieldsV1(architecture);
	const computeMetadata = acsPodMetadataV1(compute);
	const runLabel = { [probeLabelKeysV1.run]: runId };
	const targetLabels = {
		...runLabel,
		[agentSelector.key]: agentSelector.value,
		[probeLabelKeysV1.role]: "target",
	};
	const token = `np-probe-ok:${runId}-n${index}`;
	const meta = (name, labels) => ({ name, namespace, labels });
	const objects = {
		target: {
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: meta(id.target, { ...runLabel }),
			spec: {
				replicas: 1,
				selector: { matchLabels: { ...targetLabels } },
				template: {
					metadata: {
						labels: { ...targetLabels, ...computeMetadata.labels },
						...(compute === "acs"
							? { annotations: computeMetadata.annotations }
							: {}),
					},
					spec: {
						// The ACK ACS label path may ignore selectors; bind only this probe to its node.
						...(compute === "acs" ? { nodeName: node.metadata.name } : {}),
						...hardenedPod({
							placement,
							hostname: compute === "acs" ? undefined : hostname,
							image,
							pullSecret,
							command: ["node", "-e", serverSource, String(port), token],
						}),
					},
				},
			},
		},
		original: {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata: meta(id.original, { ...runLabel }),
			spec,
		},
		deny: {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata: meta(id.deny, { ...runLabel }),
			spec: denyAllSpecV1(agentSelector),
		},
		sourceWorker: sourcePod(id.sourceWorker, "worker"),
		sourceOther: sourcePod(id.sourceOther, "other"),
	};
	function sourcePod(name, source) {
		return {
			apiVersion: "v1",
			kind: "Pod",
			metadata: {
				...meta(name, {
					...runLabel,
					...computeMetadata.labels,
					[probeLabelKeysV1.source]: source,
					[probeLabelKeysV1.role]: "source",
				}),
				...(compute === "acs"
					? { annotations: computeMetadata.annotations }
					: {}),
			},
			spec: {
				...hardenedPod({
					placement,
					hostname: undefined,
					image,
					pullSecret,
					command: ["node", "-e", idleSource],
				}),
				restartPolicy: "Always",
			},
		};
	}
	return {
		entry: {
			index,
			...(compute === undefined ? {} : { compute }),
			node: { name: node.metadata.name, uid: node.metadata.uid, hostname },
			names: id,
			agentSelector,
			substitutions,
			token,
			port,
			variant,
			expectedPolicySha256: networkPolicyEvidenceSha256V1(spec, config),
		},
		objects,
		files: {
			"target.deployment.yaml": objects.target,
			"policy-original.yaml": objects.original,
			"policy-deny.yaml": objects.deny,
			"source-worker.pod.yaml": objects.sourceWorker,
			"source-other.pod.yaml": objects.sourceOther,
		},
	};
}

/** The full plan: run description plus every manifest file, keyed by relative path. */
export function probePlanV1(options) {
	return buildProbePlan(options, false);
}

const autoCache = "k8s.aliyun.com/eci-auto-imc";
const eci = entry => (entry.compute ?? "eci") === "eci";

function buildProbePlan({
	runId,
	namespace,
	config,
	workerConfigurationSha256,
	renderedManifest,
	platformSessionAdmission,
	platformAgentAdmissionSha256,
	atomicPeer,
	nodes,
	controllers = [],
	sessions = [],
	liveAdmission,
	workers,
	variant = "internal-only",
	port = 18080,
	image,
	pullSecret,
	now = Date.now(),
}, initial) {
	if (!runIdPattern.test(runId ?? "")) fail("RUN_ID_INVALID");
	if (!imagePattern.test(image ?? "")) fail("PROBE_IMAGE_NOT_PINNED");
	if (pullSecret !== undefined && !secretNamePattern.test(pullSecret))
		fail("PULL_SECRET_INVALID");
	if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535)
		fail("PROBE_PORT_INVALID");
	let split;
	try {
		split = splitNetworkPolicyVariantV1(variant);
	} catch {
		fail("PROBE_VARIANT_INVALID");
	}
	// Multi-service variants need sibling Pods of one Agent and have no Worker source.
	if (!singleServiceVariants.has(split.base)) fail("PROBE_VARIANT_UNSUPPORTED");
	if (!networkPolicyVariantsV1(config).includes(variant))
		fail("PROBE_VARIANT_INVALID");
	const rendered = renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission);
	const { placement } = rendered;
	const candidates = eciCandidateNodesV1(nodes, placement.architecture);
	if (candidates.length === 0) fail("NO_CANDIDATE_NODE");
	const workerComputes = acsRolloutBackends(rendered, workers, sessions, liveAdmission, controllers, atomicPeer);
	const computes = workerComputes.includes("acs") ? rendered.computes : undefined;
	const backends = computes ? workerComputes : [undefined];
	const plans = candidates
		.slice()
		.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))
		.flatMap((node) => backends.map((compute) => ({ node, compute })))
		.map(({ node, compute }, index) =>
			probeNodePlanV1({
				compute,
				runId,
				index,
				node,
				namespace,
				config,
				variant,
				port,
				image,
				pullSecret,
				architecture: placement.architecture,
			}),
		);
	const files = {};
	for (const plan of plans) {
		// Only initialPlan, after the p3 App, package and admission checks.
		// Set this on the Pod template, not the Deployment's own annotations.
		if (initial && eci(plan.entry)) {
			const { target, sourceWorker, sourceOther } = plan.objects;
			for (const pod of [target.spec.template, sourceWorker, sourceOther]) {
				pod.metadata.annotations = { ...pod.metadata.annotations, [autoCache]: "false" };
				// Pin the finite eviction window before hashing and rendering. Admission
				// may otherwise append tolerations with no time limit.
				for (const condition of ["not-ready", "unreachable"])
					pod.spec.tolerations.push({
						key: "node.kubernetes.io/" + condition, operator: "Exists",
						effect: "NoExecute", tolerationSeconds: 300,
					});
			}
			plan.entry.workloadsSha256 = networkPolicySpecSha256V1({ target, sourceWorker, sourceOther });
		}
		for (const [file, object] of Object.entries(plan.files))
			files[`manifests/n${plan.entry.index}/${file}`] = stringify(object, {
				aliasDuplicateObjects: false,
			});
	}
	const platformSessionAdmissionSha256 = platformAdmissionDigest(platformSessionAdmission, atomicPeer);
	return {
		run: {
			schemaVersion: 1,
			kind: "agent-infra-networkpolicy-probe-run",
			runId,
			namespace,
			image,
			variant,
			port,
			placement,
			...(computes === undefined ? {} : { computes }),
			workerConfigurationSha256,
			renderedManifestSha256: sha256(renderedManifest),
			...(platformSessionAdmissionSha256 && { platformSessionAdmissionSha256 }),
			...(platformAgentAdmissionSha256 && { platformAgentAdmissionSha256 }),
			...(atomicPeer && { atomicPeerManifestSha256: atomicPeer.renderedManifestSha256 }),
			createdAt: new Date(now).toISOString(),
			nodes: plans.map((plan) => plan.entry),
		},
		files,
	};
}

// ---------------------------------------------------------------------------
// Step recording
// ---------------------------------------------------------------------------

/** One `kubectl exec` answer; anything but a known outcome is a probe failure. */
export function parseProbeOutput(stdout) {
	let value;
	try {
		value = JSON.parse(String(stdout).trim().split("\n").at(-1));
	} catch {
		fail("PROBE_OUTPUT_INVALID");
	}
	if (
		!value ||
		typeof value !== "object" ||
		Object.keys(value).join(",") !== "outcome" ||
		!probeOutcomes.has(value.outcome)
	)
		fail("PROBE_OUTPUT_INVALID");
	return value.outcome;
}

/**
 * Samples until the step settles. Positive steps stop at the first `connected`.
 * Negative steps need `stable` consecutive blocked samples (an `error` is never
 * blocked, and a `connected` resets the count): policy programming is
 * asynchronous, so a settle window is allowed, and every sample is kept.
 */
export async function settleProbeV1({
	expect,
	sample,
	sleep,
	now = Date.now,
	intervalMs = 5000,
	settleMs = 120_000,
	stable = 3,
	beforeSample,
	acceptSample,
}) {
	const samples = [];
	const deadline = now() + settleMs;
	let streak = 0;
	for (;;) {
		beforeSample?.(deadline);
		const outcome = await sample();
		const at = new Date(now()).toISOString();
		// Preserve the observation time and the original settle deadline
		// while checking the answer, including after a wait.
		acceptSample?.(deadline);
		samples.push({ at, outcome });
		if (expect === "connected") {
			if (outcome === "connected") return { at, outcome, samples };
		} else if (blockedOutcomes.has(outcome)) {
			streak += 1;
			if (streak >= stable) return { at, outcome, samples };
		} else streak = 0;
		if (now() + intervalMs > deadline) {
			const error = new NetworkPolicyProbeError(
				expect === "connected" ? "PROBE_NOT_CONNECTED" : "PROBE_NOT_BLOCKED",
			);
			error.samples = samples;
			throw error;
		}
		await sleep(intervalMs);
	}
}

const expectations = {
	allow: { source: "sourceWorker", expect: "connected" },
	nonWorker: { source: "sourceOther", expect: "blocked" },
	deny: { source: "sourceWorker", expect: "blocked" },
	recovery: { source: "sourceWorker", expect: "connected" },
};

function readJson(file, code) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		fail(code);
	}
}
function writeJson(file, value, mode = 0o600) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode });
}

const objectNamePattern = (runId) =>
	new RegExp(
		`^np-probe-${runId}-n\\d{1,3}(?:-(?:target|allow|deny|src-worker|src-other))?$`,
		"u",
	);
/**
 * Reads `run.json`. Every command that touches the cluster passes the namespace it
 * is about to act in; it must be the one the run was rendered for, and the run id
 * and object names are re-validated because they decide what `cleanup` may delete.
 */
export function loadRun(dir, namespace) {
	const run = readJson(join(dir, "run.json"), "RUN_FILE_INVALID");
	if (
		run?.kind !== "agent-infra-networkpolicy-probe-run" ||
		run.schemaVersion !== 1
	)
		fail("RUN_FILE_INVALID");
	if (namespace !== undefined && run.namespace !== namespace)
		fail("RUN_NAMESPACE_MISMATCH");
	if (!runIdPattern.test(run.runId ?? "") || !Array.isArray(run.nodes))
		fail("RUN_FILE_INVALID");
	const pattern = objectNamePattern(run.runId);
	for (const entry of run.nodes)
		for (const name of Object.values(entry?.names ?? {}))
			if (typeof name !== "string" || !pattern.test(name))
				fail("RUN_FILE_INVALID");
	return run;
}
const resultsFile = (dir, index) => join(dir, "results", `n${index}.json`);
const loadResults = (dir, index) =>
	existsSync(resultsFile(dir, index))
		? readJson(resultsFile(dir, index), "RESULTS_INVALID")
		: { index, steps: {} };

/** Normalizes API defaults so the live spec can be compared to the rendered one. */
export function normalizePolicySpecV1(spec) {
	const normalizePorts = (ports) =>
		ports?.map((port) => ({ ...port, protocol: port.protocol ?? "TCP" }));
	const rules = (list) =>
		list?.map((rule) => ({
			...rule,
			...(rule.ports ? { ports: normalizePorts(rule.ports) } : {}),
		}));
	return canonical({
		...spec,
		...(spec.ingress ? { ingress: rules(spec.ingress) } : {}),
		...(spec.egress ? { egress: rules(spec.egress) } : {}),
	});
}
const emptyAsAbsent = (spec) => {
	const { ingress, egress, ...rest } = spec;
	return {
		...rest,
		...(ingress?.length ? { ingress } : {}),
		...(egress?.length ? { egress } : {}),
	};
};
export const policySpecsMatch = (live, expected) =>
	same(
		emptyAsAbsent(normalizePolicySpecV1(live ?? {})),
		emptyAsAbsent(normalizePolicySpecV1(expected)),
	);

const notFound = (error) =>
	/NotFound|not found/i.test(String(error?.stderr ?? error));

/** `kubectl get`, or `null` for NotFound. Anything else is a read failure. */
function getOptional(kubectl, args) {
	try {
		return JSON.parse(kubectl(["get", ...args, "-o", "json"]));
	} catch (error) {
		if (notFound(error)) return null;
		fail("READ_FAILED");
	}
}
const getRequired = (kubectl, args) => {
	const value = getOptional(kubectl, args);
	if (value === null) fail("PROBE_OBJECT_MISSING");
	return value;
};

function probeController(entry, pod, live) {
	const replicaSet = live.replicaSets.find(
		item => item.metadata?.uid === pod.metadata.ownerReferences?.[0]?.uid,
	);
	const deployment = live.deployments.find(item =>
		item.metadata?.uid === replicaSet?.metadata?.ownerReferences?.[0]?.uid &&
		item.metadata?.name === entry.names.target);
	if (!deployment) fail("PROBE_CONTROLLER_MISSING");
	return { deployment, replicaSet };
}

// Approved files are regenerated and byte-checked by verifyInitialPlan. Use
// those same three declarations for every live comparison, including assembly.
function initialReadback(dir, run, entry, results, { pod, pods, deployment, replicaSet }) {
	const manifest = file => parse(readFileSync(join(dir, "manifests", "n" + entry.index, file + ".yaml"), "utf8"));
	const planned = { target: manifest("target.deployment"), sourceWorker: manifest("source-worker.pod"),
		sourceOther: manifest("source-other.pod") };
	if (networkPolicySpecSha256V1(planned) !== entry.workloadsSha256) fail("INPUTS_CHANGED_SINCE_RENDER");
	const source = name => {
		const matches = pods.filter(item => item.metadata?.name === name);
		if (matches.length !== 1) fail("PROBE_SOURCE_CHANGED");
		return matches[0];
	};
	const actual = { target: pod, sourceWorker: source(entry.names.sourceWorker), sourceOther: source(entry.names.sourceOther) };
	const runtime = initialProbeRuntime(run.namespace, new Set(run.nodes.map(node => node.node.name)),
		planned, actual, deployment, replicaSet);
	if (deployment.metadata.uid !== results.deploymentUid || runtime.sourceWorker.uid !== results.sourceWorkerUid ||
		runtime.sourceOther.uid !== results.sourceOtherUid || runtime.target.uid !== results.target.uid ||
		(results.runtime && !same(runtime, results.runtime))) fail("PROBE_RUNTIME_CHANGED");
	return runtime;
}

function runtimeDigest(run, entry, results) {
	return networkPolicySpecSha256V1({ initialNetwork: run.initialNetwork, entry,
		deploymentUid: results.deploymentUid, target: results.target, runtime: results.runtime });
}

function requireMeasuredRuntime(run, entry, results, runtime, steps = probeSteps) {
	const digest = runtimeDigest(run, entry, results);
	if (results.failed || results.index !== entry.index || !runtime || !same(runtime, results.runtime) ||
		runtime.target?.uid !== results.target?.uid || runtime.sourceWorker?.uid !== results.sourceWorkerUid ||
		runtime.sourceOther?.uid !== results.sourceOtherUid ||
		steps.some(step => results.steps?.[step]?.runtimeSha256 !== digest))
		fail("PROBE_RUNTIME_UNPROVEN");
}

function targetPod(kubectl, run, entry) {
	const list = getRequired(kubectl, [
		"pods",
		"-l",
		`${probeLabelKeysV1.run}=${run.runId},${probeLabelKeysV1.agent}=${entry.agentSelector.value}`,
	]);
	if (list.items?.length !== 1) fail("PROBE_TARGET_NOT_UNIQUE");
	const pod = list.items[0];
	if (
		pod.status?.phase !== "Running" ||
		pod.spec?.nodeName !== entry.node.name ||
		typeof pod.status?.podIP !== "string" ||
		(pod.status?.containerStatuses ?? []).some((status) => !status.ready)
	)
		fail("PROBE_TARGET_NOT_READY");
	return pod;
}

/** Records one step of one node. `exec` runs the client in a source Pod. */
export async function recordProbeStepV1({
	dir,
	index,
	step,
	kubectl,
	exec,
	sleep,
	namespace,
	now = Date.now,
	settleMs,
	intervalMs,
	window,
}) {
	if (!probeSteps.includes(step)) fail("STEP_INVALID");
	const run = loadRun(dir, namespace);
	const entry = run.nodes.find((node) => node.index === index);
	if (!entry) fail("NODE_UNKNOWN");
	const results = loadResults(dir, index);
	const previous = probeSteps[probeSteps.indexOf(step) - 1];
	if ((run.initialNetwork && results.failed) || results.steps[step] || (previous && !results.steps[previous]))
		fail("STEP_OUT_OF_ORDER");
	if (run.initialNetwork && previous)
		requireMeasuredRuntime(run, entry, results, results.runtime, probeSteps.slice(0, probeSteps.indexOf(step)));
	if (run.initialNetwork && (step === "deny" || step === "recovery"))
		requireRetirement(entry, results, step);

	const pod = targetPod(kubectl, run, entry);
	const snapshot = {
		pod: pod.metadata.name,
		uid: pod.metadata.uid,
		podIP: pod.status.podIP,
		restartCount: pod.status.containerStatuses?.[0]?.restartCount,
	};
	if ((snapshot.restartCount ?? 0) !== 0) fail("PROBE_TARGET_CHANGED");
	if (!results.target) results.target = snapshot;
	else if (results.target.uid !== snapshot.uid) fail("PROBE_TARGET_CHANGED");
	const verifySources = (current, beforePolicyUid) => {
		if (run.initialNetwork) {
			const select = kind => getRequired(kubectl, [kind, "-l", probeLabelKeysV1.run + "=" + run.runId]).items;
			const deployments = select("deployments");
			const replicaSets = select("replicasets");
			const pods = [entry.names.sourceWorker, entry.names.sourceOther].map(name => getRequired(kubectl, ["pod", name]));
			if (beforePolicyUid) {
				// Pin the first observed identities before checking content or sampling.
				// A rejected or interrupted step must still clean up the originals.
				results.deploymentUid ??= deployments.find(item => item.metadata?.name === entry.names.target)?.metadata.uid;
				results.sourceWorkerUid ??= pods[0].metadata?.uid;
				results.sourceOtherUid ??= pods[1].metadata?.uid;
				// Pin both generated names before sampling, even if the workload
				// checks below abort. Never reconstruct them from a later list.
				if (results.target === snapshot) {
					const owner = current.metadata.ownerReferences?.[0];
					const rs = owner?.controller && owner.kind === "ReplicaSet" && replicaSets.find(({ metadata }) =>
						metadata?.uid === owner.uid && metadata?.name === owner.name && metadata?.namespace === namespace &&
						metadata.ownerReferences?.[0]?.controller && metadata.ownerReferences[0].uid === results.deploymentUid &&
						metadata.ownerReferences[0].name === entry.names.target);
					if (rs) results.target.replicaSet = { name: rs.metadata.name, uid: rs.metadata.uid };
				}
				results.failed = { step, code: "PROBE_NOT_RECORDED", policyUid: beforePolicyUid };
				writeJson(resultsFile(dir, index), results);
			}
			const controller = probeController(entry, current, { deployments, replicaSets });
			results.runtime = initialReadback(dir, run, entry, results, { pod: current, pods, ...controller });
			if (current.metadata.name !== results.target.pod ||
				controller.replicaSet.metadata.name !== results.target.replicaSet?.name ||
				results.runtime.replicaSetUid !== results.target.replicaSet.uid) fail("PROBE_RUNTIME_CHANGED");
			return;
		}
		for (const source of ["sourceWorker", "sourceOther"]) {
			const live = getRequired(kubectl, ["pod", entry.names[source]]);
			if (live.status?.phase !== "Running") fail("PROBE_SOURCE_NOT_READY");
		}
	};
	if (!run.initialNetwork) verifySources(pod);

	// Which policy objects must exist at this step.
	const original = getOptional(kubectl, [
		"networkpolicy",
		entry.names.original,
	]);
	const deny = getOptional(kubectl, ["networkpolicy", entry.names.deny]);
	const wantOriginal = step !== "deny";
	if ((original !== null) !== wantOriginal || (deny !== null) === wantOriginal)
		fail("PROBE_POLICY_STATE_INVALID");
	const live = wantOriginal ? original : deny;
	const expectedSpec = wantOriginal
		? readManifestSpec(dir, index, "policy-original.yaml")
		: denyAllSpecV1(entry.agentSelector);
	if (!policySpecsMatch(live.spec, expectedSpec))
		fail("PROBE_POLICY_READBACK_MISMATCH");
	// The policy UID live during each step is part of its record. The original
	// policy is re-created for recovery, so allow and nonWorker must agree and
	// recovery is expected to differ.
	const policyUid = live.metadata.uid;
	if (step === "nonWorker" && policyUid !== results.steps.allow.policyUid)
		fail("PROBE_POLICY_STATE_INVALID");

	if (run.initialNetwork) {
		if (!uidPattern.test(policyUid)) fail("PROBE_POLICY_STATE_INVALID");
		verifySources(pod, policyUid);
	}
	const { source, expect } = expectations[step];
	const sourcePodName = entry.names[source];
	const verifyTarget = () => {
		const after = targetPod(kubectl, run, entry);
		if (run.initialNetwork) verifySources(after);
		const afterRestartCount = after.status.containerStatuses?.[0]?.restartCount;
		if (after.metadata.uid !== snapshot.uid || (afterRestartCount ?? 0) !== 0)
			fail("PROBE_TARGET_CHANGED");
		if (!snapshot.uid || snapshot.restartCount !== 0 || afterRestartCount !== 0)
			fail("PROBE_TARGET_UNVERIFIED");
	};
	let settled;
	try {
		settled = await settleProbeV1({
			expect,
			sample: async () =>
				parseProbeOutput(
					await exec({
						pod: sourcePodName,
						host: snapshot.podIP,
						port: entry.port,
						token: entry.token,
					}),
				),
			sleep,
			now,
			settleMs,
			intervalMs,
			beforeSample: window?.check,
			acceptSample: window?.accepted,
		});
		verifyTarget();
		window?.accepted?.();
	} catch (error) {
		if (!(error instanceof NetworkPolicyProbeError || error instanceof NetworkPolicyEnforcementError)) throw error;
		const samples = settled?.samples ?? error.samples;
		if (samples) {
			let targetVerified = false;
			if (!settled) {
				try {
					verifyTarget();
					targetVerified = true;
				} catch {
					// Preserve the sampling failure even when the target cannot be confirmed.
				}
			}
			results.failed = { ...results.failed, step, code: error.code, samples, targetVerified };
			writeJson(resultsFile(dir, index), results);
		}
		throw error;
	}
	results.steps[step] = {
		at: settled.at,
		outcome: settled.outcome,
		policyUid,
		samples: settled.samples,
		...(run.initialNetwork && { runtimeSha256: runtimeDigest(run, entry, results) }),
	};
	delete results.failed;
	writeJson(resultsFile(dir, index), results);
	return results.steps[step];
}

function readManifestSpec(dir, index, file) {
	const text = readFileSync(join(dir, "manifests", `n${index}`, file), "utf8");
	return parseYamlSpec(text);
}
const parseYamlSpec = (text) => parse(text).spec;

// ---------------------------------------------------------------------------
// Evidence assembly
// ---------------------------------------------------------------------------

/**
 * Builds the evidence document from the recorded steps and a live read-back of the
 * probe objects (labels, UIDs, controllers come from the API, not from manifests).
 */
export function buildEvidenceV1({
	dir,
	run,
	resultsByIndex,
	live,
	config,
	clusterId,
	now = Date.now(),
	validForMs = maxEvidenceAgeMs,
}) {
	if (!clusterIdPattern.test(clusterId ?? "")) fail("CLUSTER_ID_INVALID");
	if (validForMs <= 0 || validForMs > maxEvidenceAgeMs)
		fail("VALIDITY_INVALID");
	const observedAt = new Date(now).toISOString();
	const probes = run.nodes.map((entry) => {
		const results = resultsByIndex.get(entry.index);
		if (!results || results.failed) fail("RESULTS_INCOMPLETE");
		for (const step of probeSteps)
			if (!results.steps?.[step]) fail("RESULTS_INCOMPLETE");
		const pods = live.pods.filter(
			(pod) =>
				pod.metadata?.labels?.[probeLabelKeysV1.agent] ===
				entry.agentSelector.value,
		);
		if (pods.length !== 1) fail("PROBE_TARGET_NOT_UNIQUE");
		const pod = pods[0];
		if (
			pod.metadata.uid !== results.target.uid ||
			pod.spec?.nodeName !== entry.node.name
		)
			fail("PROBE_TARGET_CHANGED");
		const instanceId = observedComputeInstanceIdV1(entry.compute, pod.metadata.annotations);
		if (run.computes) {
			if (!instanceId) fail("PROBE_COMPUTE_MISMATCH");
			const metadata = acsPodMetadataV1(entry.compute);
			if (
				!matchesComputeLabelsV1(entry.compute, pod.metadata.labels) ||
				Object.entries(metadata.annotations).some(
					([key, value]) => pod.metadata.annotations?.[key] !== value,
				)
			)
				fail("PROBE_COMPUTE_MISMATCH");
		}
		const controller = probeController(entry, pod, live);
		const { deployment } = controller;
		const runtime = run.initialNetwork && initialReadback(dir, run, entry, results, { pod, pods: live.pods, ...controller });
		if (run.initialNetwork) requireMeasuredRuntime(run, entry, results, runtime);
		const policy = live.policies.find(
			(item) => item.metadata?.name === entry.names.original,
		);
		if (!policy) fail("PROBE_OBJECT_MISSING");
		if (run.initialNetwork && (policy.metadata.uid !== results.steps.recovery.policyUid ||
			new Set([results.steps.allow.policyUid, results.steps.deny.policyUid, policy.metadata.uid]).size !== 3 ||
			!(results.steps.allow.at < results.steps.nonWorker.at && results.steps.nonWorker.at < results.steps.deny.at)))
			fail("PROBE_POLICY_STATE_INVALID");
		const instantiated = networkPolicySpecV1({
			variant: entry.variant,
			config,
			substitutions: entry.substitutions,
		});
		// The Worker inputs must be the ones the probe policy was rendered from.
		if (
			networkPolicyEvidenceSha256V1(instantiated, config) !==
			entry.expectedPolicySha256
		)
			fail("INPUTS_CHANGED_SINCE_RENDER");
		if (!policySpecsMatch(policy.spec, instantiated))
			fail("PROBE_POLICY_READBACK_MISMATCH");
		const source = (name) => {
			const item = live.pods.find(
				(candidate) => candidate.metadata?.name === name,
			);
			if (!item) fail("PROBE_OBJECT_MISSING");
			return { ...item.metadata.labels };
		};
		const step = (name) => ({
			at: results.steps[name].at,
			outcome: results.steps[name].outcome,
		});
		return {
			...(runtime && { runtime }),
			destination: {
				pod: pod.metadata.name,
				...(run.computes ? { compute: entry.compute, instanceId } : {}),
				uid: pod.metadata.uid,
				nodeName: pod.spec.nodeName,
				port: entry.port,
				controller: {
					kind: "Deployment",
					name: deployment.metadata.name,
					uid: deployment.metadata.uid,
				},
			},
			policy: {
				name: policy.metadata.name,
				uid: policy.metadata.uid,
				variant: entry.variant,
				substitutions: entry.substitutions,
				podLabels: {
					target: { ...pod.metadata.labels },
					workerSource: source(entry.names.sourceWorker),
					nonWorkerSource: source(entry.names.sourceOther),
				},
				instantiatedSha256: networkPolicyEvidenceSha256V1(instantiated, config),
			},
			allow: step("allow"),
			deny: { ...step("deny"), policyUid: results.steps.deny.policyUid },
			recovery: step("recovery"),
			nonWorker: step("nonWorker"),
		};
	});
	return {
		schemaVersion: 1,
		kind: "agent-infra-networkpolicy-enforcement-evidence",
		cluster: {
			kubeSystemNamespaceUid: live.kubeSystemNamespaceUid,
			clusterId,
		},
		namespace: {
			name: live.namespace.name,
			uid: live.namespace.uid,
			...(run.platformAgentAdmissionSha256 && { platformAgentAdmissionSha256: run.platformAgentAdmissionSha256 }),
			...(run.initialNetwork && { initialNetwork: run.initialNetwork }),
		},
		enforcer: {
			runtime: probedRuntime(probes),
			component: "poseidon",
			version: "unobservable",
		},
		placement: {
			architecture: run.placement.architecture,
			legacyUnplaced: run.placement.legacyUnplaced,
			selectorSha256: placementSelectorSha256V1(
				run.placement.architecture,
				run.computes,
			),
			...(run.computes ? { computes: run.computes } : {}),
		},
		nodes: [
			...new Map(
				run.nodes.map((entry) => [
					entry.node.name,
					{ name: entry.node.name, uid: entry.node.uid },
				]),
			).values(),
		],
		probes,
		networkPolicy: { templateSha256: networkPolicyTemplateDigestsV1(config) },
		observedAt,
		expiresAt: new Date(now + validForMs).toISOString(),
	};
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function makeKubectl(namespace) {
	return (args, input) =>
		execFileSync(
			process.env.KUBECTL_BIN ?? "kubectl",
			["--request-timeout=30s", "--namespace", namespace, ...args],
			{
				encoding: "utf8",
				input,
				timeout: args[0] === "delete" ? 300_000 : 60_000,
				maxBuffer: 64 * 1024 * 1024,
				stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			},
		);
}

function makeExec(namespace) {
	return async ({ pod, host, port, token }) => {
		try {
			return makeKubectl(namespace)([
				"exec",
				pod,
				"-c",
				"probe",
				"--",
				"node",
				"-e",
				clientSource,
				host,
				String(port),
				token,
			]);
		} catch {
			return fail("PROBE_EXEC_FAILED");
		}
	};
}

function option(argv, name) {
	const index = argv.indexOf(`--${name}`);
	return index === -1 ? undefined : argv[index + 1];
}

function checksAgentAdmission(namespace) {
	return verifyAgentAdmissionSlot(namespace, process.env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION) === "p3";
}

async function inputs(namespace, kubectl, command, readChart, dir, argv) {
	if (process.env.ACK_P3_INITIAL_PACKAGE !== undefined) {
		try {
			const { initialProbeInputs } = await import("./preview-initial-network.ts");
			const prepared = initialProbeInputs(process.env, kubectl, readChart, command, {
				dir, command, node: Number(option(argv, "node")), step: option(argv, "step"),
			});
			await prepared.measurement?.verifySource?.();
			return prepared;
		} catch { fail("PREVIEW_INITIAL_NETWORK_INVALID"); }
	}
	const rendered = process.env.ACK_RENDERED_MANIFEST_FILE;
	if (!rendered) fail("RENDERED_MANIFEST_REQUIRED");
	let renderedManifest;
	let peerManifest;
	try {
		renderedManifest = readFileSync(rendered, "utf8");
		if (process.env.ACK_ATOMIC_PEER_MANIFEST_FILE)
			peerManifest = readFileSync(process.env.ACK_ATOMIC_PEER_MANIFEST_FILE, "utf8");
	} catch {
		fail("RENDERED_MANIFEST_REQUIRED");
	}
	let platformAgentAdmissionSha256;
	if (checksAgentAdmission(namespace)) {
		const slot = process.env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION;
		const agent = readPlatformAgentAdmissionV1(renderedManifest, namespace, kubectl, slot);
		if (!agent?.installationSha256) fail("AGENT_ADMISSION_UNPROVEN");
		platformAgentAdmissionSha256 = agent.installationSha256;
		if (command === "probe") return { renderedManifest, platformAgentAdmissionSha256 };
	}
	const platformSessionAdmission = readPlatformSessionAdmissionV1(renderedManifest, namespace, kubectl);
	const target = renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission);
	const atomicPeer = atomicRolloutPeerV1(peerManifest, namespace, kubectl);
	if (platformAgentAdmissionSha256 && atomicPeer?.worker) {
		const peer = readPlatformAgentAdmissionV1(peerManifest, namespace, kubectl, process.env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION);
		if (peer?.installationSha256 !== platformAgentAdmissionSha256) fail("AGENT_ADMISSION_UNPROVEN");
	}
	const workerSource = readProductionProbeWorkerSourceV1(namespace, target, atomicPeer, command);
	const derived = await deriveNetworkPolicyDeploymentConfigV1({
		bootstrapInputsFile: process.env.ACK_BOOTSTRAP_INPUTS_FILE,
		renderedManifest,
		namespace,
		platformSessionAdmission,
		publicationCompanionForImage: workerSource?.publicationCompanionForImage,
	});
	return {
		...derived, renderedManifest, platformSessionAdmission, platformAgentAdmissionSha256, workerSource, peerManifest, atomicPeer,
	};
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function initialPlan(prepared, settings) {
	const { observed, initialNetwork, config, renderedManifest, workerNetworkSha256,
		platformSessionAdmission, platformAgentAdmissionSha256 } = prepared;
	const plan = buildProbePlan({ ...settings, ...observed, config, renderedManifest,
		platformSessionAdmission, platformAgentAdmissionSha256, namespace: observed.namespace.name,
		image: initialNetwork.probeImage, pullSecret: initialNetwork.probePullSecret }, true);
	plan.run.workerNetworkSha256 = workerNetworkSha256;
	plan.run.initialNetwork = initialNetwork;
	if (prepared.window.reviewId) plan.run.reviewId = prepared.window.reviewId;
	plan.run.initialTarget = { namespace: observed.namespace, clusterUid: observed.kubeSystemNamespaceUid };
	return plan;
}

// A budget observation cannot reserve other callers' traffic. Recount
// unfinished steps after verifying this command's original plan. Cleanup
// spends none of this allowance and remains available on interruption.
function checkInitialReads(prepared, dir, run, command) {
	if (!prepared.checkReads) return;
	const requireBudget = (left) => {
		try { prepared.checkReads(left); }
		catch { fail("PREVIEW_P3_SCOPE_UNVERIFIED"); }
	};
	if (command === "seal" || command === "handoff") return requireBudget(0);
	if (command === "assemble") return requireBudget(1);
	// Four probes, two retirements per observed node, then assemble and seal.
	let left = 6 * run.nodes.length + 2;
	if (command !== "render") {
		left--; // This command has already read its own review.
		for (const entry of run.nodes) {
			const result = loadResults(dir, entry.index);
			const count = probeSteps.filter(step => result.steps?.[step]).length;
			if (count) requireMeasuredRuntime(run, entry, result, result.runtime, probeSteps.slice(0, count));
			left -= count;
			for (const step of ["deny", "recovery"]) if (result.retired?.[step]) {
				requireRetirement(entry, result, step);
				left--;
			}
		}
	}
	requireBudget(left);
}

function verifyInitialPlan(prepared, dir, run, command) {
	if (!prepared.initialNetwork && !run.initialNetwork) return;
	if (!prepared.initialNetwork || !run.initialNetwork) fail("INPUTS_CHANGED_SINCE_RENDER");
	const expected = initialPlan(prepared, { runId: run.runId, variant: run.variant, port: run.port, now: Date.parse(run.createdAt) });
	if (!same(expected.run, run) || Object.entries(expected.files).some(([path, bytes]) =>
		readFileSync(join(dir, path), "utf8") !== bytes)) fail("INPUTS_CHANGED_SINCE_RENDER");
	checkInitialReads(prepared, dir, run, command);
}

// Both final readers must reopen the exact assembly after the original
// cleanup. Only the old seal command may create a package.
async function checkedInitialMeasurement(prepared, dir, run, expected) {
	// Production and historical probe archives do not include the p3 publisher.
	const { initialEvidenceFile, verifyInitialEvidence } = await import("./preview-initial-evidence.ts");
	const { parsePreviewConfigurationPackage } = await import("./preview-configuration-package.ts");
	const cleanup = readJson(join(dir, "cleanup-receipt.json"), "CLEANUP_NOT_COMPLETE");
	const bytes = readFileSync(join(dir, "evidence.json"));
	const evidenceSha256 = sha256(bytes);
	if (!run.initialNetwork || cleanup.status !== "cleaned" || cleanup.runId !== run.runId ||
		evidenceSha256 !== expected || cleanup.evidenceSha256 !== evidenceSha256)
		fail("CLEANUP_NOT_COMPLETE");
	// An empty list after an interruption does not prove deletion of the
	// measured objects. Seal only the original receipts for all four per node.
	const targets = initialCleanupTargets(dir, run);
	if (!Array.isArray(cleanup.deleted) || cleanup.deleted.length !== run.nodes.length * 4)
		fail("CLEANUP_NOT_COMPLETE");
	for (const { kind, name, uid, status, resourceVersion } of cleanup.deleted) {
		const key = kind + "/" + name;
		if (status !== "absent" || !resourceVersion || !uidPattern.test(uid) || targets.get(key)?.uid !== uid)
			fail("CLEANUP_NOT_COMPLETE");
		targets.delete(key);
	}
	if (targets.size) fail("CLEANUP_NOT_COMPLETE");
	const value = parsePreviewConfigurationPackage({ ...prepared.value,
		files: { ...prepared.value.files, [initialEvidenceFile]: bytes.toString("base64") } });
	const evidence = verifyInitialEvidence(value, run.initialNetwork.applicationSha, run.initialNetwork.executorSha);
	if (!same(evidence.namespace.initialNetwork, run.initialNetwork) ||
		evidence.probes.length !== run.nodes.length) fail("INPUTS_CHANGED_SINCE_RENDER");
	for (const entry of run.nodes) {
		const results = loadResults(dir, entry.index);
		const probe = evidence.probes[entry.index];
		if (!probe || probe.destination.controller.uid !== results.deploymentUid ||
			probe.destination.controller.name !== entry.names.target ||
			probe.destination.pod !== results.target?.pod || probe.destination.nodeName !== entry.node.name ||
			probe.policy.uid !== results.steps.recovery?.policyUid) fail("PROBE_CONTROLLER_MISSING");
		requireMeasuredRuntime(run, entry, results, probe.runtime);
	}
	const summary = validateNetworkPolicyEnforcementV1({ ...prepared, evidence, deploymentConfig: prepared.config });
	return { value, evidence, evidenceSha256, summary, cleanup, bytes };
}

async function sealInitialPackage(prepared, dir, run, argv, confirmed) {
	const { previewConfigurationPackageBinding } = await import("./preview-configuration-package.ts");
	const { value, evidence, evidenceSha256, summary } =
		await checkedInitialMeasurement(prepared, dir, run, option(argv, "evidence-sha256"));
	const output = option(argv, "out");
	if (!output || dirname(output) !== dirname(process.env.ACK_P3_INITIAL_PACKAGE)) fail("OUTPUT_INVALID");
	const finish = beginInitialReceiptUse(dir, run);
	prepared.window.check();
	if (!(Date.now() < Date.parse(evidence.expiresAt))) fail("PREVIEW_INITIAL_NETWORK_INVALID");
	const sealed = Buffer.from(JSON.stringify(value));
	writeFileSync(output, sealed, { mode: 0o600, flag: "wx" });
	finish();
	confirmed?.(sealed, output);
	return { status: "sealed", packageSha256: previewConfigurationPackageBinding(value).packageSha256,
		evidenceSha256, fieldAcceptanceSigned: summary.fieldAcceptanceSigned };
}

// Only a local exclusion in the original private run directory. It grants
// nothing. A failed or interrupted recheck must keep the old receipt unusable.
function beginInitialReceiptUse(dir, run) {
	const pending = join(dir, "cleanup-recheck.pending");
	try {
		writeFileSync(pending, run.runId, { flag: "wx", mode: 0o600, flush: true });
	} catch {
		fail("CLEANUP_NOT_COMPLETE");
	}
	return () => unlinkSync(pending);
}

export async function main(argv, io = {}) {
	const [command] = argv;
	const namespace = process.env.ACK_NAMESPACE ?? "agent-infra";
	if (!option(argv, "dir")) fail("DIR_REQUIRED");
	const dir = resolve(option(argv, "dir"));
	const kubectl = io.kubectl ?? makeKubectl(namespace);
	if (process.env.ACK_P3_INITIAL_PACKAGE !== undefined) {
		const stat = lstatSync(dir);
		if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
			(command === "render" && readdirSync(dir).length))
			fail("DIR_INVALID");
	}
	if (command === "render") {
		if (existsSync(join(dir, "run.json"))) fail("RUN_EXISTS");
		const prepared = await inputs(namespace, kubectl, command, io.readChart, dir, argv);
		const settings = {
			runId: option(argv, "run-id"), variant: option(argv, "variant") ?? "internal-only",
			port: Number(option(argv, "port") ?? 18080),
		};
		const plan = prepared.initialNetwork ? initialPlan(prepared, settings) : probePlanV1({
			...prepared, ...settings, ...collectNetworkPolicyObservedV1(namespace, kubectl,
				renderedWorkloadPlacementV1(prepared.renderedManifest, namespace, prepared.platformSessionAdmission), false, prepared.atomicPeer),
			namespace, image: process.env.NP_PROBE_IMAGE, pullSecret: process.env.NP_PROBE_PULL_SECRET || undefined,
		});
		checkInitialReads(prepared, dir, plan.run, command);
		const finish = prepared.measurement?.enter(plan.run);
		prepared.window?.check();
		for (const [file, content] of Object.entries(plan.files)) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), content, { mode: 0o600 });
		}
		writeJson(join(dir, "run.json"), plan.run);
		if (prepared.measurement?.effect) {
			const written = loadRun(dir, namespace);
			if (!same(written,plan.run) || Object.entries(plan.files).some(([file,bytes]) =>
				readFileSync(join(dir,file),"utf8") !== bytes)) fail("INPUTS_CHANGED_SINCE_RENDER");
		}
		const result = {
			status: "rendered",
			runId: plan.run.runId,
			nodes: plan.run.nodes.map((node) => ({
				index: node.index,
				name: node.node.name,
			})),
			files: Object.keys(plan.files).length,
		};
		finish?.(result);
		return result;
	}
	if (command === "retire-policy") {
		if (!process.env.ACK_P3_INITIAL_PACKAGE) fail("PREVIEW_INITIAL_NETWORK_INVALID");
		const step = option(argv, "step");
		if (!["deny", "recovery"].includes(step)) fail("STEP_INVALID");
		const prepared = await inputs(namespace, kubectl, "retire-" + step, io.readChart, dir, argv);
		const run = loadRun(dir, namespace);
		if (!run.initialNetwork) fail("PREVIEW_INITIAL_NETWORK_INVALID");
		verifyInitialPlan(prepared, dir, run, command);
		const finish = prepared.measurement?.enter(run);
		const result = retireInitialPolicy(dir, run, kubectl, Number(option(argv, "node")), step, prepared.window);
		finish?.(result);
		return result;
	}
	if (command === "probe") {
		let window, finish;
		if (checksAgentAdmission(namespace) || process.env.ACK_P3_INITIAL_PACKAGE !== undefined) {
			const current = await inputs(namespace, kubectl, command, io.readChart, dir, argv);
			const run = loadRun(dir, namespace);
			window = current.window;
			verifyInitialPlan(current, dir, run, command);
			finish = current.measurement?.enter(run);
			if (run.platformAgentAdmissionSha256 !== current.platformAgentAdmissionSha256 ||
				run.renderedManifestSha256 !== sha256(current.renderedManifest)) fail("INPUTS_CHANGED_SINCE_RENDER");
		}
		const index = Number(option(argv, "node"));
		const step = option(argv, "step");
		const exec = io.exec ?? makeExec(namespace);
		const result = await recordProbeStepV1({
			dir,
			index,
			step,
			kubectl,
			exec,
			window,
			namespace,
			sleep: io.sleep ?? delay,
			settleMs: option(argv, "settle-seconds")
				? Number(option(argv, "settle-seconds")) * 1000
				: undefined,
		});
		const recorded = {
			status: "recorded",
			node: index,
			step,
			outcome: result.outcome,
			at: result.at,
			samples: result.samples.length,
		};
		finish?.(recorded);
		return recorded;
	}
	if (command === "handoff") {
		if (!process.env.ACK_P3_INITIAL_PACKAGE || argv.length !== 3 || argv[1] !== "--dir" || argv[2] !== dir)
			fail("PREVIEW_INITIAL_NETWORK_INVALID");
		const prepared = await inputs(namespace, kubectl, command, io.readChart, dir, argv);
		const run = loadRun(dir, namespace);
		verifyInitialPlan(prepared, dir, run, command);
		if (!prepared.measurement?.assembled) fail("PREVIEW_INITIAL_NETWORK_INVALID");
		const finish = prepared.measurement.enter(run);
		prepared.window.check();
		const release = beginInitialReceiptUse(dir, run);
		const { bytes, evidence, cleanup } =
			await checkedInitialMeasurement(prepared, dir, run, prepared.measurement.assembled);
		const result = { status: "handed-off", runId: run.runId };
		finish(result, { bytes, evidence, cleanup });
		release();
		return result;
	}
	if (command === "assemble" || command === "seal") {
		if (command === "seal" && !process.env.ACK_P3_INITIAL_PACKAGE) fail("PREVIEW_INITIAL_NETWORK_INVALID");
		const prepared = await inputs(namespace, kubectl, command, io.readChart, dir, argv);
		const run = loadRun(dir, namespace);
		verifyInitialPlan(prepared, dir, run, command);
		const finish = prepared.measurement?.enter(run);
		if (command === "seal") return sealInitialPackage(prepared, dir, run, argv, finish);
		const { evidence, summary } = collectValidatedEvidence({
			dir,
			kubectl,
			namespace,
			inputs: prepared,
			clusterId: process.env.ACK_CLUSTER_ID,
			validForMs: option(argv, "valid-hours")
				? Number(option(argv, "valid-hours")) * 3_600_000
				: undefined,
		});
		if (prepared.workerSource) {
			await verifyRolloutWorkerRenderersV1({
				target: renderedWorkloadPlacementV1(prepared.renderedManifest, namespace, prepared.platformSessionAdmission),
				projected: prepared.projected,
				environment: prepared.environment,
				namespace,
				atomicPeer: prepared.atomicPeer,
				peerManifest: prepared.peerManifest,
				targetMatchesSource: prepared.workerSource.targetMatchesSource,
				networkPolicyTemplates: summary.networkPolicyTemplates,
			});
		}
		prepared.window?.check();
		const result = writeAssembledEvidence(dir, evidence, summary);
		finish?.(result);
		return result;
	}
	if (command === "cleanup") return cleanup({ dir, kubectl, namespace });
	return fail("COMMAND_UNKNOWN");
}

/**
 * Reads the live probe objects back, builds the evidence and lets the production
 * gate's own pure function judge it before anything is cleaned up. Writes
 * `evidence.json` only when the gate passes.
 */
export function assembleEvidenceV1(args) {
	const { evidence, summary } = collectValidatedEvidence(args);
	return writeAssembledEvidence(args.dir, evidence, summary);
}

function collectValidatedEvidence({
	dir,
	kubectl,
	namespace,
	inputs: { config, workerConfigurationSha256, renderedManifest, platformSessionAdmission, platformAgentAdmissionSha256, atomicPeer, workerSource },
	clusterId,
	validForMs,
	now = Date.now(),
}) {
	const run = loadRun(dir, namespace);
	if (
		workerConfigurationSha256 !== run.workerConfigurationSha256 ||
		sha256(renderedManifest) !== run.renderedManifestSha256 ||
		platformAdmissionDigest(platformSessionAdmission, atomicPeer) !== run.platformSessionAdmissionSha256 ||
		platformAgentAdmissionSha256 !== run.platformAgentAdmissionSha256 ||
		atomicPeer?.renderedManifestSha256 !== run.atomicPeerManifestSha256
	)
		fail("INPUTS_CHANGED_SINCE_RENDER");
	const target = renderedWorkloadPlacementV1(renderedManifest, namespace, platformSessionAdmission);
	const observed = collectNetworkPolicyObservedV1(namespace, kubectl, target, true, atomicPeer);
	const nodes = eciCandidateNodesV1(observed.nodes, run.placement.architecture);
	if (
		!same(
			nodes.map((node) => [node.metadata.name, node.metadata.uid]).sort(),
			[
				...new Map(
					run.nodes.map((entry) => [
						entry.node.name,
						[entry.node.name, entry.node.uid],
					]),
				).values(),
			].sort(),
		)
	)
		fail("NODE_SET_CHANGED");
	const select = (kind) =>
		getRequired(kubectl, [kind, "-l", `${probeLabelKeysV1.run}=${run.runId}`])
			.items;
	const live = {
		namespace: observed.namespace,
		kubeSystemNamespaceUid: observed.kubeSystemNamespaceUid,
		pods: select("pods"),
		replicaSets: select("replicasets"),
		deployments: select("deployments"),
		policies: select("networkpolicies"),
	};
	const resultsByIndex = new Map(
		run.nodes.map((entry) => [entry.index, loadResults(dir, entry.index)]),
	);
	if (run.initialNetwork) for (const entry of run.nodes) {
		const results = resultsByIndex.get(entry.index);
		for (const step of ["deny", "recovery"]) requireRetirement(entry, results, step);
	}
	const evidence = buildEvidenceV1({
		dir,
		run,
		resultsByIndex,
		live,
		config,
		clusterId,
		now,
		validForMs,
	});
	const summary = validateNetworkPolicyEnforcementV1({
		evidence,
		deploymentConfig: config,
		workerConfigurationSha256,
		renderedManifest,
		platformSessionAdmission,
		platformAgentAdmissionSha256,
		observed,
		atomicPeer,
		now,
		targetMatchesSource: workerSource?.targetMatchesSource,
		publicationCompanionForImage: workerSource?.publicationCompanionForImage,
	});
	return { evidence, summary };
}

function writeAssembledEvidence(dir, evidence, summary) {
	const file = join(dir, "evidence.json");
	const bytes = `${JSON.stringify(evidence, null, 2)}\n`;
	writeFileSync(file, bytes, { mode: 0o600 });
	return {
		status: "assembled",
		evidenceFile: file,
		evidenceSha256: sha256(bytes),
		gate: summary.status,
		probes: summary.probes,
		candidateNodes: summary.candidateNodes,
		expiresAt: evidence.expiresAt,
	};
}

// The initial p3 probe has two generations of the allow policy. Only the
// confirmed retirement of deny permits a second object under that name.
const initialResources = {
	deployment: ["Deployment", "/apis/apps/v1", "deployments"],
	networkpolicy: ["NetworkPolicy", "/apis/networking.k8s.io/v1", "networkpolicies"],
	pod: ["Pod", "/api/v1", "pods"],
};

function requireRetirement(entry, results, step) {
	const prior = step === "deny" ? "nonWorker" : "deny";
	const name = step === "deny" ? entry.names.original : entry.names.deny;
	const receipt = results.retired?.[step];
	if (receipt?.status !== "absent" || receipt.name !== name || !uidPattern.test(receipt.uid) ||
		receipt.uid !== results.steps[prior]?.policyUid) fail("PROBE_POLICY_RETIREMENT_UNCONFIRMED");
}

function initialObject(kubectl, kind, name) {
	// Only a successful, empty --ignore-not-found response proves absence.
	const raw = kubectl(["get", kind, name, "--ignore-not-found", "-o", "json"]);
	if (raw === "") return;
	const object = JSON.parse(raw);
	if (!object?.metadata?.uid) fail("READ_FAILED");
	return object;
}

function deleteInitialObject(dir, run, kubectl, kind, name, uid, recovered, transition) {
	const [expectedKind, base, plural] = initialResources[kind];
	const object = initialObject(kubectl, kind, name);
	const meta = object?.metadata;
	if (!uidPattern.test(uid) || meta?.uid !== uid) fail("CLEANUP_UID_CHANGED");
	if (object.kind !== expectedKind || meta.namespace !== run.namespace || meta.name !== name ||
		meta.labels?.[probeLabelKeysV1.run] !== run.runId || meta.ownerReferences?.length ||
		meta.deletionTimestamp || typeof meta.resourceVersion !== "string" || !meta.resourceVersion)
		fail("CLEANUP_UNEXPECTED_OBJECT");
	if (transition && !policySpecsMatch(object.spec, transition.spec)) fail("PROBE_POLICY_READBACK_MISMATCH");
	const preconditions = { uid, resourceVersion: meta.resourceVersion };
	const path = base + "/namespaces/" + run.namespace + "/" + plural + "/" + name;
	const body = JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: "Foreground", preconditions });
	// Share the one-shot intent across a switch and interrupted cleanup. Never
	// retry a lost reply, including after process death or a same-name replacement.
	const intent = join(dir, "delete-" + name + (recovered ? "-recovered" : "") + ".json");
	try {
		writeFileSync(intent, JSON.stringify({ path, preconditions }), { mode: 0o600, flag: "wx" });
	} catch { fail("PROBE_DELETE_UNCONFIRMED"); }
	try {
		transition?.window.check();
	} catch {
		// No request was issued. Leave the object eligible for ordinary cleanup.
		unlinkSync(intent);
		fail("PREVIEW_INITIAL_NETWORK_INVALID");
	}
	let acknowledged = false;
	try {
		const reply = JSON.parse(kubectl(["delete", "--raw", path, "-f", "-"], body));
		acknowledged = reply.kind === "Status"
			? reply.status === "Success" && (!reply.details?.uid || reply.details.uid === uid) &&
				(!reply.details?.name || reply.details.name === name)
			: reply.kind === expectedKind && reply.metadata?.uid === uid && reply.metadata.name === name &&
				reply.metadata.namespace === run.namespace;
	} catch { /* Still read back the original name. Never repeat the request. */ }
	const end = performance.now() + 240_000;
	const delay = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		const live = initialObject(kubectl, kind, name);
		if (live && live.metadata.uid !== uid) fail("CLEANUP_UID_CHANGED");
		if (!acknowledged || performance.now() >= end) fail("PROBE_DELETE_UNCONFIRMED");
		if (!live) return { status: "absent", kind, name, ...preconditions };
		Atomics.wait(delay, 0, 0, 1000);
	}
}

function retireInitialPolicy(dir, run, kubectl, index, step, window) {
	const entry = run.nodes.find(node => node.index === index);
	if (!entry || !["deny", "recovery"].includes(step)) fail("STEP_INVALID");
	const results = loadResults(dir, index);
	const original = step === "deny";
	const uid = results.steps[original ? "nonWorker" : "deny"]?.policyUid;
	if (!uid || results.failed || results.steps[step] || results.retired?.[step] ||
		(original && uid !== results.steps.allow?.policyUid)) fail("STEP_OUT_OF_ORDER");
	requireMeasuredRuntime(run, entry, results, results.runtime, probeSteps.slice(0, probeSteps.indexOf(step)));
	if (!original) requireRetirement(entry, results, "deny");
	const name = original ? entry.names.original : entry.names.deny;
	if (initialObject(kubectl, "networkpolicy", original ? entry.names.deny : entry.names.original))
		fail("PROBE_POLICY_STATE_INVALID");
	const spec = readManifestSpec(dir, index, original ? "policy-original.yaml" : "policy-deny.yaml");
	const receipt = deleteInitialObject(dir, run, kubectl, "networkpolicy", name, uid, false, { spec, window });
	window.accepted?.();
	results.retired ??= {};
	results.retired[step] = receipt;
	writeJson(resultsFile(dir, index), results);
	return receipt;
}

function initialCleanupTargets(dir, run) {
	const targets = new Map();
	for (const entry of run.nodes) {
		if (!Number.isSafeInteger(entry.index) || entry.index < 0 || !same(entry.names, names(run.runId, entry.index)))
			fail("RUN_FILE_INVALID");
		const { deploymentUid, sourceWorkerUid, sourceOtherUid, steps, retired, failed } = loadResults(dir, entry.index);
		const policyUid = step => steps[step]?.policyUid ?? (failed?.step === step ? failed.policyUid : undefined);
		const add = (kind, name, uid, recovered = false) => targets.set(kind + "/" + name, { uid, recovered });
		add("deployment", entry.names.target, deploymentUid);
		add("pod", entry.names.sourceWorker, sourceWorkerUid);
		add("pod", entry.names.sourceOther, sourceOtherUid);
		if (retired?.recovery || steps.recovery) add("networkpolicy", entry.names.original, policyUid("recovery"), true);
		else {
			if (!retired?.deny) add("networkpolicy", entry.names.original, policyUid("allow"));
			add("networkpolicy", entry.names.deny, policyUid("deny"));
		}
	}
	return targets;
}

/**
 * Deletes exactly the objects this run created: top-level probe objects carrying the
 * run label, whose names are in `run.json`. A live object with the label but an
 * unexpected name stops the cleanup. UIDs are recorded in the receipt and checked
 * against the listing right before each delete; absence is read back afterwards.
 */
export function cleanup({ dir, kubectl, namespace }) {
	const run = loadRun(dir, namespace);
	const receiptPath = join(dir, "cleanup-receipt.json");
	let targets, previous, finish;
	if (run.initialNetwork || run.initialTarget || (namespace === "agent-infra-preview-p3" && process.env.ACK_P3_INITIAL_PACKAGE !== undefined)) {
		if (existsSync(receiptPath) || existsSync(join(dir, "cleanup-recheck.pending"))) {
			finish = beginInitialReceiptUse(dir, run);
			previous = readJson(receiptPath, "CLEANUP_NOT_COMPLETE");
			if (previous?.status !== "cleaned" || previous.runId !== run.runId || !Array.isArray(previous.deleted))
				fail("CLEANUP_NOT_COMPLETE");
		}
		const ns = getRequired(kubectl, ["namespace", namespace]).metadata;
		const system = getRequired(kubectl, ["namespace", "kube-system"]).metadata;
		if (!run.initialNetwork || namespace !== "agent-infra-preview-p3" || run.initialTarget?.namespace?.name !== namespace ||
			!uidPattern.test(ns.uid) || !uidPattern.test(system.uid) ||
			run.initialTarget.clusterUid !== system.uid || run.initialTarget.namespace.uid !== ns.uid)
			fail("RUN_NAMESPACE_MISMATCH");
		targets = initialCleanupTargets(dir, run);
	}
	const expected = new Set(
		run.nodes.flatMap((entry) => Object.values(entry.names)),
	);
	const selector = `${probeLabelKeysV1.run}=${run.runId}`;
	const list = (kind) => getRequired(kubectl, [kind, "-l", selector]).items;
	const owned = [
		...list("deployments").map((item) => ["deployment", item]),
		...list("networkpolicies").map((item) => ["networkpolicy", item]),
		...list("pods")
			.filter((item) => !item.metadata?.ownerReferences?.length)
			.map((item) => ["pod", item]),
	];
	// Rechecking a completed cleanup is strictly read-only.
	if (previous && owned.length) fail("CLEANUP_NOT_COMPLETE");
	for (const [kind, item] of owned) {
		if (!expected.has(item.metadata.name)) fail("CLEANUP_UNEXPECTED_OBJECT");
		if (targets) {
			const target = targets.get(kind + "/" + item.metadata.name);
			if (!target) fail("CLEANUP_UNEXPECTED_OBJECT");
			if (target.uid && target.uid !== item.metadata.uid) fail("CLEANUP_UID_CHANGED");
		}
	}
	const deleted = [];
	for (const [kind, item] of owned) {
		if (targets) {
			const { name, uid } = item.metadata;
			deleted.push(deleteInitialObject(dir, run, kubectl, kind, name, uid, targets.get(kind + "/" + name).recovered));
			continue;
		}
		const current = getOptional(kubectl, [kind, item.metadata.name]);
		if (current === null) continue;
		if (current.metadata.uid !== item.metadata.uid) fail("CLEANUP_UID_CHANGED");
		kubectl([
			"delete",
			kind,
			item.metadata.name,
			"--cascade=foreground",
			"--wait=true",
			"--timeout=240s",
		]);
		deleted.push({ kind, name: item.metadata.name, uid: item.metadata.uid });
	}
	for (const kind of ["deployments", "replicasets", "pods", "networkpolicies"])
		if (list(kind).length > 0) fail("CLEANUP_NOT_COMPLETE");
	// A replacement or a label change can disappear from the run selector.
	// Check exact names, including after a previous interrupted invocation.
	if (targets) for (const key of targets.keys()) {
		const [kind, name] = key.split("/");
		if (initialObject(kubectl, kind, name)) fail("CLEANUP_NOT_COMPLETE");
	}
	// A measured child can lose both its run label and its controller.
	// Check only the originally observed names, also before receipt reuse.
	if (targets) for (const [index, entry] of run.nodes.entries()) {
		if (index !== entry.index) fail("CLEANUP_NOT_COMPLETE");
		// Aborts can leave later nodes unsampled. An assembled run cannot.
		if (!existsSync(resultsFile(dir, index)) && !existsSync(join(dir, "evidence.json")) &&
			!previous?.deleted.some(item => item.kind === "deployment" && item.name === entry.names.target)) continue;
		const results = loadResults(dir, entry.index);
		const { target, runtime, steps } = results;
		const rs = target?.replicaSet;
		const child = name => typeof name === "string" && name.length <= 253 &&
			name.startsWith(entry.names.target + "-") && /^[a-z0-9-]+[a-z0-9]$/u.test(name);
		const digest = runtime && runtimeDigest(run, entry, results);
		if (results.index !== index || !child(target?.pod) || !child(rs?.name) ||
			typeof target.uid !== "string" || !uidPattern.test(target.uid) ||
			typeof rs.uid !== "string" || !uidPattern.test(rs.uid) || target.uid === rs.uid ||
			(runtime && (runtime.target?.uid !== target.uid || runtime.replicaSetUid !== rs.uid)) ||
			!steps || (!results.failed && !steps.allow) ||
			Object.values(steps).some(step => !digest || step?.runtimeSha256 !== digest))
			fail("CLEANUP_NOT_COMPLETE");
		try {
			if (initialObject(kubectl, "pod", target.pod)) fail("CLEANUP_NOT_COMPLETE");
			const list = getRequired(kubectl, ["replicasets", "--field-selector", "metadata.name=" + rs.name, "--chunk-size=0"]);
			if (!((list.kind === "List" && list.apiVersion === "v1") ||
				(list.kind === "ReplicaSetList" && list.apiVersion === "apps/v1")) ||
				!Array.isArray(list.items) || list.items.length || list.metadata?.continue || list.metadata?.remainingItemCount)
				fail("CLEANUP_NOT_COMPLETE");
		} catch {
			fail("CLEANUP_NOT_COMPLETE");
		}
	}
	if (previous) {
		if (!same(previous, readJson(receiptPath, "CLEANUP_NOT_COMPLETE"))) fail("CLEANUP_NOT_COMPLETE");
		finish();
		return previous;
	}
	const receipt = { status: "cleaned", runId: run.runId, deleted };
	if (run.initialNetwork && existsSync(join(dir, "evidence.json")))
		receipt.evidenceSha256 = sha256(readFileSync(join(dir, "evidence.json")));
	if (targets) writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600, flag: "wx" });
	else writeJson(receiptPath, receipt);
	return receipt;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const result = await main(process.argv.slice(2));
		process.stdout.write(`${JSON.stringify(result)}\n`);
	} catch (error) {
		const code =
			error instanceof NetworkPolicyProbeError || error instanceof NetworkPolicyEnforcementError
				? error.code
				: "UNEXPECTED_FAILURE";
		process.stderr.write(
			`${JSON.stringify({ status: "failed", scope: "networkpolicy-probe", code })}\n`,
		);
		process.exitCode = 2;
	}
}

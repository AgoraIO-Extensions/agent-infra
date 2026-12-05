import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { readPlatformSessionAdmissionV1, renderedWorkloadPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { previewChartDocuments } from "./preview-chart.ts";
import { isPreviewSlot, previewNamespace, type PreviewSlot } from "./preview-slot.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const chart = join(root, "deploy/ack/chart");
const group = "admissionregistration.k8s.io";
const apiVersion = group + "/v1";
const key = "agent-infra.agora.io/";
const manager = "agent-infra-preview-installer";
const managedBy = "app.kubernetes.io/managed-by";
const namespaceUidKey = key + "namespace-uid";
const installationKey = key + "bootstrap-id";
const planKey = key + "session-eci-plan";
const publicRemote = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const privateRemote = "ssh://git@git.agoralab.co/ai/helm.git";
const sha = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const kinds = ["MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding"] as const;
const resources = ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"] as const;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

type ObjectMeta = {
	name: string;
	namespace?: string;
	uid?: string;
	resourceVersion?: string;
	deletionTimestamp?: string;
	ownerReferences?: unknown[];
	finalizers?: string[];
	labels?: Record<string, string>;
	annotations?: Record<string, string>;
};
type Admission = { kind: (typeof kinds)[number]; apiVersion: string; metadata: ObjectMeta; spec: unknown };
type Kube = (args: string[], input?: string) => string;
type Request = {
	slot: PreviewSlot;
	executorSha: string;
	sourceSha: string;
	privateSha: string;
	namespaceUid: string;
	installationId: string;
	installer: string;
	branch: string;
	prepareAttempt: string;
};
type Revision = { uid: string; resourceVersion: string };
type Plan = { request: Request; resources: (Revision | null)[]; clusterUid: string; predecessor: string | null; definitions: string; nonce: string };

function record(value: unknown): Record<string, any> {
	assert(value && typeof value === "object" && !Array.isArray(value), "SESSION_ECI_INPUT_INVALID");
	return value as Record<string, any>;
}

function keys(value: Record<string, any>, expected: string[]) {
	assert(Object.keys(value).length === expected.length && expected.every(name => Object.hasOwn(value, name)), "SESSION_ECI_INPUT_INVALID");
}

function request(input: unknown): Request {
	const value = record(input);
	keys(value, ["slot", "executorSha", "sourceSha", "privateSha", "namespaceUid", "installationId", "installer", "branch", "prepareAttempt"]);
	assert(Object.values(value).every(field => typeof field === "string") && isPreviewSlot(value.slot) &&
		sha.test(value.executorSha) && sha.test(value.sourceSha) && sha.test(value.privateSha) &&
		uid.test(value.namespaceUid) && uid.test(value.installationId) &&
		/^[1-9][0-9]{0,15}\/[1-9][0-9]{0,8}$/u.test(value.prepareAttempt) &&
		value.installer.trim() === value.installer && value.installer.length > 0 && value.installer.length <= 256 &&
		!/^(github:|system:anonymous$)/u.test(value.installer), "SESSION_ECI_INPUT_INVALID");
	return value as Request;
}

function revision(value: unknown): Revision {
	const { uid: id, resourceVersion } = record(value);
	assert(typeof id === "string" && uid.test(id) && typeof resourceVersion === "string" &&
		resourceVersion.length > 0, "SESSION_ECI_OBJECT_IDENTITY_INVALID");
	return { uid: id, resourceVersion };
}

function parsePlan(text: string): Plan {
	const value = record(JSON.parse(text));
	keys(value, ["request", "resources", "clusterUid", "predecessor", "definitions", "nonce"]);
	assert(typeof value.clusterUid === "string" && uid.test(value.clusterUid) &&
		(value.predecessor === null || (typeof value.predecessor === "string" && uid.test(value.predecessor))) &&
		typeof value.definitions === "string" && digest.test(value.definitions) &&
		typeof value.nonce === "string" && uid.test(value.nonce) &&
		Array.isArray(value.resources) && value.resources.length === kinds.length, "SESSION_ECI_INPUT_INVALID");
	return {
		request: request(value.request),
		clusterUid: value.clusterUid,
		predecessor: value.predecessor,
		definitions: value.definitions,
		nonce: value.nonce,
		resources: value.resources.map(object => {
			if (object === null) return null;
			keys(record(object), ["uid", "resourceVersion"]);
			return revision(object);
		}),
	};
}

function privatePath(path: string, directory = false) {
	assert(isAbsolute(path) && realpathSync(path) === path, "SESSION_ECI_PRIVATE_PATH_INVALID");
	const stat = lstatSync(path);
	assert(stat.uid === process.getuid?.() && (stat.mode & 0o777) === (directory ? 0o700 : 0o600) &&
		(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), "SESSION_ECI_PRIVATE_PATH_INVALID");
	return path;
}

function ownedPair(worker: string, slot: PreviewSlot, objects: Admission[]) {
	const namespace = previewNamespace(slot);
	const pair = readPlatformSessionAdmissionV1(worker, namespace, (args: string[]) => {
		const [verb, resource, name] = args;
		assert(verb === "get" && name === namespace + "-session-eci", "SESSION_ECI_TEMPLATE_INVALID");
		return JSON.stringify(objects[resources.indexOf(resource as (typeof resources)[number])]);
	});
	assert(pair?.length === kinds.length, "SESSION_ECI_TEMPLATE_INVALID");
	const placement = renderedWorkloadPlacementV1(worker, namespace, pair);
	assert(placement.placement?.architecture === "amd64" && placement.placement.legacyUnplaced === "reject" &&
		placement.computes?.agent === "eci" && placement.computes.session === "eci" &&
		placement.sessionArchitecture === "amd64", "SESSION_ECI_PLACEMENT_INVALID");
}

export function renderSessionAdmission(
	slot: PreviewSlot,
	overlays: unknown[],
	work: string,
	helm: (args: string[]) => string,
	kubeVersion = "1.36.0",
) {
	const namespace = previewNamespace(slot);
	let explicitAgent = {};
	let explicitSession = {};
	const files = overlays.flatMap((overlay, index) => {
		const values = record(overlay);
		assert((values.workloadNamespace === undefined || values.workloadNamespace === "" || values.workloadNamespace === namespace) &&
			!values.bootstrap?.databaseOnly, "SESSION_ECI_PLACEMENT_INVALID");
		const { agentWorkloadScheduling, sessionRuntimeScheduling } = values;
		if (agentWorkloadScheduling !== undefined) explicitAgent = { ...explicitAgent, ...record(agentWorkloadScheduling) };
		if (sessionRuntimeScheduling !== undefined) explicitSession = { ...explicitSession, ...record(sessionRuntimeScheduling) };
		const file = join(work, "placement-" + index + ".json");
		writeFileSync(file, JSON.stringify({ agentWorkloadScheduling, sessionRuntimeScheduling }), { flag: "wx", mode: 0o600 });
		return ["-f", file];
	});
	const agent = record(explicitAgent);
	const session = record(explicitSession);
	assert(agent.enabled === true && agent.compute === "eci" && agent.architecture === "amd64" && agent.legacyUnplaced === "reject" &&
		session.enabled === true && session.compute === "eci" && session.architecture === "amd64" && session.manageAdmissionPolicy === false &&
		!session.retainBothComputes && !session.runtimeClassName && !session.protectedRuntime?.enabled, "SESSION_ECI_PLACEMENT_INVALID");

	const base = ["template", "agent-infra", chart, "-n", namespace, "--kube-version", kubeVersion, ...files];
	const worker = helm([...base, "--show-only", "templates/worker.yaml"]);
	const rendered = helm([...base, "--show-only", "templates/session-eci-placement.yaml",
		"--set", "sessionRuntimeScheduling.manageAdmissionPolicy=true"]);
	const objects = previewChartDocuments(rendered, namespace) as Admission[];
	assert(objects.length === kinds.length && kinds.every((kind, index) => {
		const object = objects[index];
		return object?.kind === kind && object.apiVersion === apiVersion &&
			object.metadata.name === namespace + "-session-eci" && object.metadata.namespace === undefined;
	}), "SESSION_ECI_TEMPLATE_INVALID");
	for (const object of objects) {
		object.metadata.labels = { ...object.metadata.labels, [managedBy]: manager };
		object.metadata.annotations = { [key + slot + "-platform"]: slot };
	}
	ownedPair(worker, slot, objects);
	return { worker, objects };
}

type Command = (program: string, args: string[], input?: string) => string;

function command(env: NodeJS.ProcessEnv): Command {
	// Resolve the canonical remotes outside either checkout and without caller URL rewrites.
	const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
	gitEnv.GIT_TERMINAL_PROMPT = "0";
	const remoteEnv = { ...gitEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	return (program, args, input) => {
		const result = spawnSync(program, args, {
			env: program === "git" ? (args[3] === "ls-remote" ? remoteEnv : gitEnv) : env,
			encoding: "utf8", input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		assert(result.status === 0, "SESSION_ECI_COMMAND_FAILED");
		return result.stdout;
	};
}

function approvedSources(input: Request, privateRoot: string, run: Command) {
	const git = (directory: string, ...args: string[]) => run("git", ["--no-replace-objects", "-C", directory, ...args]);
	const main = (remote: string) => {
		const match = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(git("/", "ls-remote", "--exit-code", remote, "refs/heads/main").trim());
		assert(match, "SESSION_ECI_SOURCE_UNVERIFIED");
		return match[1]!;
	};
	const verifyPrivate = () => assert(main(privateRemote) === input.privateSha, "SESSION_ECI_SOURCE_UNVERIFIED");
	const mainSha = main(publicRemote);
	assert(git(root, "rev-parse", "--show-toplevel").trim() === realpathSync(root) &&
		git(root, "rev-parse", "HEAD").trim() === input.executorSha &&
		git(root, "status", "--porcelain", "--untracked-files=all").trim() === "", "SESSION_ECI_SOURCE_UNVERIFIED");
	git(root, "merge-base", "--is-ancestor", input.executorSha, mainSha);
	git(root, "merge-base", "--is-ancestor", input.sourceSha, input.executorSha);
	git(root, "check-ref-format", "refs/heads/" + input.branch);
	verifyPrivate();
	const privateFile = (path: string) => {
		const file = "agent-infra/" + path;
		const entry = git(privateRoot, "ls-tree", input.privateSha, "--", file);
		assert(/^100(?:644|755) blob /u.test(entry) && entry.trimEnd().endsWith("\t" + file), "SESSION_ECI_SOURCE_UNVERIFIED");
		return git(privateRoot, "show", input.privateSha + ":" + file);
	};
	const slot = input.slot;
	const lane = record(JSON.parse(privateFile(`environments/${slot}/lane.json`)));
	const installation = record(JSON.parse(privateFile(`.secrets/${slot}/material/installation.json`)));
	const namespace = previewNamespace(slot);
	const clusterUid = lane.cluster?.kubeSystemUid;
	assert(lane.namespace === namespace && lane.release === "agent-infra" &&
		(lane.environment === slot || (slot === "p1" && lane.environment === undefined)) &&
		typeof clusterUid === "string" && uid.test(clusterUid) &&
		installation.schemaVersion === 1 && installation.namespace === namespace && installation.environment === slot &&
		installation.installationId === input.installationId &&
		(installation.namespaceUid === undefined || installation.namespaceUid === input.namespaceUid),
	"SESSION_ECI_SOURCE_TARGET_MISMATCH");
	const overlays = [`values-${slot}.yaml`, `values-generic-chart-${slot}.yaml`].map(file => {
		const document = parseDocument(privateFile(file), { uniqueKeys: true, logLevel: "silent" });
		assert(!document.errors.length && document.contents, "SESSION_ECI_VALUES_INVALID");
		return document.toJS();
	});
	return { clusterUid: clusterUid as string, overlays, verifyPrivate };
}

function review(kube: Kube, api: string, kind: string, resource: string, spec?: object) {
	const result = JSON.parse(kube(["create", "--raw", "/apis/" + api + "/" + resource, "-f", "-"],
		JSON.stringify({ apiVersion: api, kind, ...(spec ? { spec } : {}) })));
	assert(result?.apiVersion === api && result.kind === kind && result.status, "SESSION_ECI_INSTALLER_UNVERIFIED");
	return result.status;
}

function preparedTarget(input: Request, clusterUid: string, kube: Kube) {
	const verify = () => {
		const system = kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]);
		assert(system.trim() === clusterUid, "SESSION_ECI_CLUSTER_MISMATCH");
		const namespace = previewNamespace(input.slot);
		const object = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"]));
		const meta = object?.metadata as ObjectMeta | undefined;
		const prefix = key + input.slot + "-";
		assert(object?.apiVersion === "v1" && object.kind === "Namespace" && meta?.name === namespace &&
			revision(meta).uid === input.namespaceUid && !meta.deletionTimestamp &&
			meta.labels?.["kubernetes.io/metadata.name"] === namespace &&
			meta.labels[key + "environment"] === input.slot && meta.labels[installationKey] === input.installationId &&
			meta.labels[key + "preview-status"] === "initializing" && meta.finalizers?.includes(prefix + "bootstrap") &&
			!meta.annotations?.[prefix + "bootstrap-attempt"] && !meta.annotations?.[prefix + "destroy-uid"] &&
			meta.annotations?.[prefix + "created-attempt"] === input.prepareAttempt &&
			meta.annotations?.[prefix + "created-branch-sha256"] === hash(input.branch) &&
			meta.annotations?.[prefix + "prepared-source"] === input.sourceSha, "SESSION_ECI_NAMESPACE_UNVERIFIED");
		const predecessor = meta.annotations[prefix + "previous-uid"];
		assert(!predecessor || (uid.test(predecessor) && predecessor !== input.namespaceUid), "SESSION_ECI_NAMESPACE_UNVERIFIED");
		return predecessor || undefined;
	};
	const predecessor = verify();
	const identity = review(kube, "authentication.k8s.io/v1", "SelfSubjectReview", "selfsubjectreviews");
	assert(identity.userInfo?.username === input.installer, "SESSION_ECI_INSTALLER_UNVERIFIED");
	return {
		predecessor,
		verify() {
			assert(verify() === predecessor, "SESSION_ECI_NAMESPACE_UNVERIFIED");
		},
	};
}

function livePair(kube: Kube, input: Request, worker: string, desired: Admission[], predecessor: string | undefined) {
	const installed = resources.map((resource, index) => {
		const raw = kube(["get", resource + "." + group, desired[index]!.metadata.name, "--ignore-not-found", "-o", "json"]);
		if (!raw.trim()) return undefined;
		const object: Admission = JSON.parse(raw);
		const meta = object?.metadata;
		const annotations = meta?.annotations;
		assert(meta && object.apiVersion === apiVersion && object.kind === kinds[index] &&
			meta.name === desired[index]!.metadata.name && meta.namespace === undefined &&
			!meta.deletionTimestamp && !meta.ownerReferences?.length && !meta.finalizers?.length &&
			isDeepStrictEqual(meta.labels, desired[index]!.metadata.labels) &&
			annotations?.[key + input.slot + "-platform"] === input.slot &&
			annotations[installationKey] === input.installationId &&
			(annotations[namespaceUidKey] === input.namespaceUid || (predecessor && annotations[namespaceUidKey] === predecessor)) &&
			digest.test(annotations[planKey] ?? ""), "SESSION_ECI_OBJECT_UNOWNED");
		keys(annotations, [key + input.slot + "-platform", installationKey, namespaceUidKey, planKey]);
		revision(meta);
		return object;
	});
	ownedPair(worker, input.slot, installed.map((object, index) => object ?? desired[index]!));
	return installed;
}

type Mutation = "create" | "update" | undefined;

function authorize(kube: Kube, resource: (typeof resources)[number], verb: Exclude<Mutation, undefined>, name?: string) {
	const status = review(kube, "authorization.k8s.io/v1", "SelfSubjectAccessReview", "selfsubjectaccessreviews",
		{ resourceAttributes: { group, resource, verb, ...(name ? { name } : {}) } });
	assert(status.allowed === true && status.denied !== true && !status.evaluationError, "SESSION_ECI_INSTALLER_DENIED");
}

function progress(file: string, planId: string, objectUid?: string) {
	const content = JSON.stringify({ planId, uid: objectUid }) + "\n";
	if (!existsSync(file)) {
		try {
			writeFileSync(file, content, { flag: "wx", mode: 0o600, flush: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	assert(readFileSync(privatePath(file), "utf8") === content, "SESSION_ECI_OBJECT_CHANGED");
}

function install(
	kube: Kube, input: Request, worker: string, objects: Admission[], plan: Plan, planId: string,
	directory: string, target: ReturnType<typeof preparedTarget>, verifyPrivate: () => void,
) {
	for (const object of objects) Object.assign(object.metadata.annotations!, {
		[namespaceUidKey]: input.namespaceUid, [installationKey]: input.installationId, [planKey]: planId,
	});
	const journal = (index: number, suffix: string) => join(directory, resources[index] + "." + suffix);
	const started = (index: number) => journal(index, "started");
	const receipt = (index: number) => journal(index, "uid");
	const snapshot = () => {
		target.verify();
		return livePair(kube, input, worker, objects, target.predecessor).map((live, index) => {
			const before = plan.resources[index];
			const current = live && revision(live.metadata);
			const checkpoint = receipt(index);
			const began = existsSync(started(index));
			if (began) progress(started(index), planId);
			const isCurrent = live?.metadata.annotations?.[namespaceUidKey] === input.namespaceUid;
			const matchesPlan = isCurrent && live?.metadata.annotations?.[planKey] === planId;
			if (existsSync(checkpoint)) {
				assert(current && isCurrent && (!began || matchesPlan), "SESSION_ECI_OBJECT_CHANGED");
				progress(checkpoint, planId, current.uid);
				return { current };
			}
			if (began && matchesPlan && current && (!before || before.uid === current.uid)) {
				// The API can commit a write even when kubectl loses the reply.
				progress(checkpoint, planId, current.uid);
				return { current };
			}
			assert(isDeepStrictEqual(current ?? null, before), "SESSION_ECI_OBJECT_CHANGED");
			const verb: Mutation = current ? (isCurrent ? undefined : "update") : "create";
			return { current, verb };
		});
	};
	const initial = snapshot();
	for (const [index, state] of initial.entries()) {
		if (state.verb === "update") authorize(kube, resources[index]!, "update", objects[index]!.metadata.name);
	}
	for (const [index, object] of objects.entries()) {
		verifyPrivate();
		const state = snapshot()[index]!;
		if (state.verb) {
			authorize(kube, resources[index]!, state.verb, state.verb === "update" ? object.metadata.name : undefined);
			target.verify();
			progress(started(index), planId);
			const payload = state.current ? { ...object, metadata: { ...object.metadata, ...state.current } } : object;
			const response = JSON.parse(kube([state.verb === "update" ? "replace" : "create", "--field-manager=" + manager, "-f", "-", "-o", "json"], JSON.stringify(payload)));
			const identity = revision(response?.metadata);
			assert(response.kind === object.kind && response.apiVersion === apiVersion && response.metadata.name === object.metadata.name &&
				response.metadata.annotations?.[planKey] === planId &&
				(!state.current || state.current.uid === identity.uid), "SESSION_ECI_OBJECT_CHANGED");
			progress(receipt(index), planId, identity.uid);
		} else {
			assert(state.current, "SESSION_ECI_OBJECT_CHANGED");
			progress(receipt(index), planId, state.current.uid);
		}
	}
	verifyPrivate();
	assert(snapshot().every(state => state.current && !state.verb), "SESSION_ECI_OBJECT_CHANGED");
	target.verify();
}

export function main(args: string[], env: NodeJS.ProcessEnv, run = command(env)) {
	const [action, arg, workDirOrDigest] = args;
	assert(args.length === 3 && (action === "plan" || (action === "install" && digest.test(workDirOrDigest!))), "SESSION_ECI_INPUT_INVALID");
	assert(!env.CI && !env.GITHUB_ACTIONS && !env.GITHUB_WORKFLOW_REF && !env.KUBERNETES_SERVICE_HOST &&
		env.AGENT_INFRA_KUBECONFIG && env.AGENT_INFRA_HELM_ROOT, "SESSION_ECI_INSTALLER_UNVERIFIED");
	const directory = privatePath((action === "plan" ? workDirOrDigest : arg)!, true);
	const kubeconfig = privatePath(env.AGENT_INFRA_KUBECONFIG);
	const privateRoot = env.AGENT_INFRA_HELM_ROOT;
	assert(isAbsolute(privateRoot) && realpathSync(privateRoot) === privateRoot, "SESSION_ECI_SOURCE_UNVERIFIED");
	const planFile = join(directory, "session-eci-plan.json");
	const planText = action === "install" ? readFileSync(privatePath(planFile), "utf8") : undefined;
	if (planText !== undefined) assert(hash(planText) === workDirOrDigest, "SESSION_ECI_PLAN_CHANGED");
	const plan = planText === undefined ? undefined : parsePlan(planText);
	const input = plan?.request ?? request(JSON.parse(readFileSync(privatePath(arg!), "utf8")));
	const source = approvedSources(input, privateRoot, run);
	const kube: Kube = (command, bytes) => run("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...command], bytes);
	const target = preparedTarget(input, source.clusterUid, kube);
	for (const resource of resources) authorize(kube, resource, "create");
	const kubeVersion = JSON.parse(kube(["version", "-o", "json"])).serverVersion?.gitVersion;
	assert(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion),
		"SESSION_ECI_SERVER_VERSION_INVALID");
	const work = mkdtempSync(join(tmpdir(), "preview-session-eci-"));
	try {
		const { worker, objects } = renderSessionAdmission(input.slot, source.overlays, work, params => run("helm", params), kubeVersion);
		const definitions = hash(JSON.stringify(objects));
		if (plan) {
			assert(plan.clusterUid === source.clusterUid && (target.predecessor ?? null) === plan.predecessor &&
				definitions === plan.definitions, "SESSION_ECI_PLAN_CHANGED");
			const planId = workDirOrDigest!;
			install(kube, input, worker, objects, plan, planId, directory, target, source.verifyPrivate);
			return { state: "supplied", slot: input.slot, namespaceUid: input.namespaceUid, planSha256: planId };
		}
		assert(!existsSync(planFile), "SESSION_ECI_PLAN_EXISTS");
		target.verify();
		const live = livePair(kube, input, worker, objects, target.predecessor);
		const approved: Plan = {
			request: input, resources: live.map(object => object ? revision(object.metadata) : null),
			clusterUid: source.clusterUid, predecessor: target.predecessor ?? null, definitions, nonce: randomUUID(),
		};
		const contents = JSON.stringify(approved) + "\n";
		writeFileSync(planFile, contents, { flag: "wx", mode: 0o600, flush: true });
		return { state: "planned", slot: input.slot, namespaceUid: input.namespaceUid, planSha256: hash(contents) };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		console.log(JSON.stringify(main(process.argv.slice(2), process.env)));
	} catch (error) {
		const code = error instanceof Error && /^(?:SESSION_ECI_[A-Z_]+|SESSION_PLACEMENT_UNPROVEN|WORKER_PLACEMENT_MISSING)$/u.test(error.message)
			? error.message : "SESSION_ECI_UNVERIFIED";
		console.error(code);
		process.exitCode = 1;
	}
}

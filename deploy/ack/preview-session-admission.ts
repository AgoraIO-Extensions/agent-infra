import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { readPlatformSessionAdmissionV1, renderedWorkloadPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { agentAdmissionDefaults, agentAdmissionKinds, agentAdmissionResources, agentAdmissionSlots, isAgentAdmissionSlot, ownsAgentAdmission } from "./preview-agent-admission.ts";
import { previewChartDocuments } from "./preview-chart.ts";
import { isPreviewInputStorageClass, previewInputRepositoryHost } from "./preview-input-installation.ts";
import { previewReplacementRecord } from "./preview-replacement.ts";
import { completedAttempt } from "./preview-slot-writer.ts";
import { previewRun } from "./preview-status.ts";
import { isPreviewSlot, previewNamespace, type PreviewSlot } from "./preview-slot.ts";
import { encodePreviewConfigurationPackage, previewConfigurationPackageBinding, readPreviewConfigurationPackageFile, verifyPreviewConfigurationSource } from "./preview-configuration-package.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const chart = join(root, "deploy/ack/chart");
const group = "admissionregistration.k8s.io";
const apiVersion = group + "/v1";
const key = "agent-infra.agora.io/";
const manager = "agent-infra-preview-installer";
const controlNamespace = "agent-infra-preview-control";
const legacyPolicy = "agent-infra-preview-p1-deploy-scope";
const managedBy = "app.kubernetes.io/managed-by";
const namespaceUidKey = key + "namespace-uid";
const installationKey = key + "bootstrap-id";
const planKey = key + "session-eci-plan";
const publicRemote = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const sha = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const kinds = ["MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding"] as const;
const resources = ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"] as const;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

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
type Admission = { kind: (typeof kinds | typeof agentAdmissionKinds)[number]; apiVersion: string; metadata: ObjectMeta; spec: unknown };
type Kube = (args: string[], input?: string) => string;
type Request = {
	slot: PreviewSlot;
	executorSha: string;
	sourceSha: string;
	privateSha: string;
	namespaceUid: string;
	installationId: string;
	branch: string;
	prepareAttempt: string;
	configurationVersion?: string;
	admission?: "agent";
};
type InputDescriptor = {
	slot: PreviewSlot; privateSource: string; repository: string; installerSha256: string; installerGroupsSha256: string;
	controlUid: string; legacyUid: string; keyFile: string; knownHostsFile: string; keyFingerprint: string; storageClass: string;
};
type Revision = { uid: string; resourceVersion: string };
type Plan = {
	request: Request; resources: (Revision | null)[]; clusterUid: string; predecessor: string | null;
	definitions: string; nonce: string; descriptorDigest: string; kubeconfigDigest: string; privateSource: string;
};

function record(value: unknown): Record<string, any> {
	assert(value && typeof value === "object" && !Array.isArray(value), "SESSION_ECI_INPUT_INVALID");
	return value as Record<string, any>;
}

function keys(value: Record<string, any>, expected: string[]) {
	assert(Object.keys(value).length === expected.length && expected.every(name => Object.hasOwn(value, name)), "SESSION_ECI_INPUT_INVALID");
}

function request(input: unknown): Request {
	const value = record(input);
	keys(value, ["slot", "executorSha", "sourceSha", "privateSha", "namespaceUid", "installationId", "branch", "prepareAttempt",
		...(Object.hasOwn(value, "admission") ? ["admission"] : []), ...(Object.hasOwn(value, "configurationVersion") ? ["configurationVersion"] : [])]);
	assert(Object.values(value).every(field => typeof field === "string") && isPreviewSlot(value.slot) && value.slot !== "p1" &&
		(value.admission === undefined || (value.admission === "agent" && isAgentAdmissionSlot(value.slot))) &&
		sha.test(value.executorSha) && sha.test(value.sourceSha) && sha.test(value.privateSha) &&
		uid.test(value.namespaceUid) && uid.test(value.installationId) &&
		/^[1-9][0-9]{0,15}\/[1-9][0-9]{0,8}$/u.test(value.prepareAttempt) &&
		(value.configurationVersion === undefined || uid.test(value.configurationVersion)), "SESSION_ECI_INPUT_INVALID");
	return value as Request;
}

function revision(value: unknown): Revision {
	const { uid: id, resourceVersion } = record(value);
	assert(typeof id === "string" && uid.test(id) && typeof resourceVersion === "string" &&
		resourceVersion.length > 0, "SESSION_ECI_OBJECT_IDENTITY_INVALID");
	return { uid: id, resourceVersion };
}

function installerName(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 256 &&
		value === value.trim() && !/^(github:|system:serviceaccount:|system:anonymous$)/u.test(value);
}

function parsePlan(text: string): Plan {
	const value = record(JSON.parse(text));
	keys(value, ["request", "resources", "clusterUid", "predecessor", "definitions", "nonce", "descriptorDigest", "kubeconfigDigest", "privateSource"]);
	assert(typeof value.clusterUid === "string" && uid.test(value.clusterUid) &&
		(value.predecessor === null || (typeof value.predecessor === "string" && uid.test(value.predecessor))) &&
		typeof value.definitions === "string" && digest.test(value.definitions) &&
		typeof value.nonce === "string" && uid.test(value.nonce) && typeof value.descriptorDigest === "string" && digest.test(value.descriptorDigest) &&
		typeof value.kubeconfigDigest === "string" && digest.test(value.kubeconfigDigest) &&
		typeof value.privateSource === "string" && digest.test(value.privateSource) &&
		Array.isArray(value.resources) && value.resources.length === kinds.length, "SESSION_ECI_INPUT_INVALID");
	return {
		request: request(value.request),
		clusterUid: value.clusterUid,
		predecessor: value.predecessor,
		definitions: value.definitions,
		nonce: value.nonce,
		descriptorDigest: value.descriptorDigest,
		kubeconfigDigest: value.kubeconfigDigest,
		privateSource: value.privateSource,
		resources: value.resources.map(object => {
			if (object === null) return null;
			keys(record(object), ["uid", "resourceVersion"]);
			return revision(object);
		}),
	};
}

function privatePath(path: string, directory = false, journal = false) {
	assert(isAbsolute(path) && realpathSync(path) === path, "SESSION_ECI_PRIVATE_PATH_INVALID");
	const stat = lstatSync(path);
	assert(stat.uid === process.getuid?.() && (stat.mode & 0o777) === (directory ? 0o700 : 0o600) &&
		(directory ? stat.isDirectory() : stat.isFile() && (journal || stat.nlink === 1)), "SESSION_ECI_PRIVATE_PATH_INVALID");
	return path;
}

function admissionResources(input: Request) {
	return input.admission === "agent" ? agentAdmissionResources : resources;
}

export { parsePlan as parseSessionAdmissionPlan, admissionResources as sessionAdmissionResources };

function verifyAgentPair(objects: Admission[], desired: Admission[]) {
	const spec = (object: Admission) => {
		const value = structuredClone(record(object.spec));
		const match = record(value.matchConstraints ?? value.matchResources);
		if (match.matchPolicy === "Equivalent") delete match.matchPolicy;
		for (const rule of match.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
		return value;
	};
	assert(objects.every((object, index) => isDeepStrictEqual(spec(object), spec(desired[index]!))),
		"SESSION_ECI_OBJECT_UNOWNED");
}

function renderAgentAdmission(slot: PreviewSlot, overlays: unknown[], work: string, helm: (args: string[]) => string, kubeVersion: string) {
	const namespace = previewNamespace(slot);
	const projection = join(work, "agent-admission");
	mkdirSync(join(projection, "templates"), { recursive: true });
	for (const name of ["Chart.yaml", "values.yaml", "templates/_helpers.tpl", "templates/agent-workload-eci.yaml"])
		copyFileSync(join(chart, name), join(projection, name));
	// Validate the fields these templates use. The published deployment adds material
	// such as the Operations configuration before checking the full Chart schema.
	const { $schema, properties } = JSON.parse(readFileSync(join(chart, "values.schema.json"), "utf8"));
	writeFileSync(join(projection, "values.schema.json"), JSON.stringify({
		$schema, type: "object",
		properties: {
			agentWorkloadScheduling: record(properties.agentWorkloadScheduling),
			bootstrap: record(properties.bootstrap),
			workloadNamespace: record(properties.workloadNamespace),
		},
	}));
	writeFileSync(join(projection, "templates", "ownership.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: preview-agent-admission-ownership
data:
  enabled: {{ .Values.agentWorkloadScheduling.enabled | toJson | quote }}
  managed: {{ .Values.agentWorkloadScheduling.manageAdmissionPolicy | toJson | quote }}
  compute: {{ .Values.agentWorkloadScheduling.compute | quote }}
  architecture: {{ .Values.agentWorkloadScheduling.architecture | quote }}
`);
	const files = overlays.flatMap((overlay, index) => {
		const values = record(overlay);
		assert((values.workloadNamespace === undefined || values.workloadNamespace === "" || values.workloadNamespace === namespace) &&
			!values.bootstrap?.databaseOnly, "SESSION_ECI_PLACEMENT_INVALID");
		const file = join(work, "agent-values-" + index + ".json");
		writeFileSync(file, JSON.stringify(values), { flag: "wx", mode: 0o600 });
		return ["-f", file];
	});
	const args = ["template", "agent-infra", projection, "-n", namespace, "--kube-version", kubeVersion,
		...agentAdmissionDefaults(slot, projection), ...files];
	const ownership = previewChartDocuments(helm(args), namespace);
	assert(ownership.length === 1 && ownership[0]?.kind === "ConfigMap" &&
		ownership[0].metadata.name === "preview-agent-admission-ownership" &&
		ownership[0].data?.enabled === "true" && ownership[0].data?.managed === "false" &&
		ownership[0].data?.compute === "eci" &&
		["amd64", "arm64"].includes(ownership[0].data?.architecture), "SESSION_ECI_PLACEMENT_INVALID");
	const rendered = helm([...args, "--show-only", "templates/agent-workload-eci.yaml",
		"--set", "agentWorkloadScheduling.manageAdmissionPolicy=true"]);
	const objects = previewChartDocuments(rendered, namespace) as Admission[];
	assert(objects.length === agentAdmissionKinds.length && agentAdmissionKinds.every((kind, index) => {
		const object = objects[index];
		return object?.kind === kind && object.apiVersion === apiVersion &&
			object.metadata.name === namespace + "-agent-workload-eci" && object.metadata.namespace === undefined;
	}), "SESSION_ECI_TEMPLATE_INVALID");
	for (const object of objects) {
		object.metadata.labels = { ...object.metadata.labels, [managedBy]: manager };
		object.metadata.annotations = { [key + slot + "-platform"]: slot };
	}
	return { worker: "", objects };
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
		writeFileSync(file, JSON.stringify(values), { flag: "wx", mode: 0o600 });
		return ["-f", file];
	});
	const agent = record(explicitAgent);
	const session = record(explicitSession);
	assert(agent.enabled === true && agent.compute === "eci" && agent.architecture === "amd64" && agent.legacyUnplaced === "reject" &&
		session.enabled === true && session.compute === "eci" && session.architecture === "amd64" && session.manageAdmissionPolicy === false &&
		!session.retainBothComputes && !session.runtimeClassName && !session.protectedRuntime?.enabled, "SESSION_ECI_PLACEMENT_INVALID");

	// Helm evaluates all templates with --show-only. These settings omit deployment-stage
	// material from the placement render without changing any workload placement input.
	const base = ["template", "agent-infra", chart, "-n", namespace, "--kube-version", kubeVersion, ...files,
		"--set", "configuration.enabled=false", "--set", "operations.enabled=false",
		"--set", "automaticTemplatePublication.enabled=false", "--set-json", "publicationAdminIngress=null"];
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

function protectedFile(path: string) {
	const stat = lstatSync(path);
	assert(realpathSync(path) === path && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
		!(stat.mode & 0o022), "SESSION_ECI_PRIVATE_PATH_INVALID");
	return path;
}

function inboxFile(inbox: string, path: string) {
	assert(path.startsWith(inbox + "/"), "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	privatePath(path);
	for (let parent = dirname(path); parent !== inbox; parent = dirname(parent))
		privatePath(parent, true);
	return path;
}

function installationFiles(home: string, env: NodeJS.ProcessEnv, descriptorPath: string) {
	const state = join(home, ".local/state/agent-infra");
	const ack = privatePath(join(state, "ack"), true);
	const configs = readdirSync(ack).filter(name => /\.(?:config|kubeconfig)$/u.test(name));
	assert(configs.length === 1, "SESSION_ECI_INSTALLER_UNVERIFIED");
	const kubeconfig = privatePath(join(ack, configs[0]!));
	const helmRoot = join(home, "helm");
	assert((!env.AGENT_INFRA_KUBECONFIG || env.AGENT_INFRA_KUBECONFIG === kubeconfig) &&
		(!env.AGENT_INFRA_HELM_ROOT || env.AGENT_INFRA_HELM_ROOT === helmRoot), "SESSION_ECI_INSTALLER_UNVERIFIED");
	const inbox = privatePath(join(state, "private/inbox"), true);
	const readDescriptor = () => readFileSync(inboxFile(inbox, descriptorPath), "utf8");
	const bytes = readDescriptor();
	const value = record(JSON.parse(bytes));
	keys(value, ["slot", "privateSource", "repository", "installerSha256", "installerGroupsSha256", "controlUid",
		"legacyUid", "keyFile", "knownHostsFile", "keyFingerprint", "storageClass"]);
	assert(Object.values(value).every(item => typeof item === "string") &&
		previewInputRepositoryHost(value.repository) &&
		sha.test(value.privateSource) && uid.test(value.controlUid) && uid.test(value.legacyUid) &&
		digest.test(value.installerSha256) && digest.test(value.installerGroupsSha256) &&
		/^SHA256:[A-Za-z0-9+/]{43}$/u.test(value.keyFingerprint) && isPreviewInputStorageClass(value.storageClass),
	"SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	const descriptor = value as InputDescriptor;
	const packageMode = descriptor.slot === "p3" && Boolean(env.AGENT_INFRA_PREVIEW_CONFIGURATION_PACKAGE);
	return {
		kubeconfig, helmRoot, descriptor, descriptorDigest: hash(bytes),
		verifyDescriptor() {
			assert(readDescriptor() === bytes, "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
		},
		gitConfig: packageMode ? undefined : protectedFile(join(helmRoot, ".git/config")),
		knownHosts: packageMode ? undefined : inboxFile(inbox, descriptor.knownHostsFile),
		deployKey: packageMode ? undefined : inboxFile(inbox, descriptor.keyFile),
	};
}

function command(env: NodeJS.ProcessEnv, files: ReturnType<typeof installationFiles>): Command {
	// Resolve the repositories without caller-supplied Git or SSH rewrites.
	const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
	gitEnv.GIT_TERMINAL_PROMPT = "0";
	gitEnv.GIT_CONFIG_NOSYSTEM = "1";
	gitEnv.GIT_CONFIG_GLOBAL = "/dev/null";
	const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
	gitEnv.GIT_SSH_COMMAND = "ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none " +
		"-o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=" +
		quote(files.knownHosts ?? "/dev/null") + " -i " + quote(files.deployKey ?? "/dev/null");
	return (program, args, input) => {
		const result = spawnSync(program, args, {
			env: program === "git" ? gitEnv : env,
			encoding: "utf8", input, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		if (result.status !== 0) {
			const api = program === "kubectl" && args[4] === "--raw" && args.at(-1) === mutationDiagnostics &&
				recognizedAdmissionMutation(args[3], args[5]);
			throw new Error("SESSION_ECI_COMMAND_FAILED", api ? { cause: { status: result.status, stderr: result.stderr } } : undefined);
		}
		return result.stdout;
	};
}

function sshRemote(value: string) {
	const scp = /^([a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+):([a-zA-Z0-9._/-]+)$/u.exec(value);
	const remote = scp ? `ssh://${scp[1]}/${scp[2]}` : value;
	assert(/^ssh:\/\/[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9._-]+)+$/u.test(remote) &&
		!remote.split("/").some(part => part === "." || part === ".."), "SESSION_ECI_SOURCE_UNVERIFIED");
	return remote;
}

function approvedSources(input: Request, files: ReturnType<typeof installationFiles>, run: Command, env: NodeJS.ProcessEnv, installerHome: string, kube: Kube) {
	const git = (directory: string, ...args: string[]) => run("git", ["--no-replace-objects", "-C", directory, ...args]);
	const main = (remote: string) => {
		const match = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(git("/", "ls-remote", "--exit-code", remote, "refs/heads/main").trim());
		assert(match, "SESSION_ECI_SOURCE_UNVERIFIED");
		return match[1]!;
	};
	assert(input.slot === files.descriptor.slot, "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	const mainSha = main(publicRemote);
	assert(git(root, "rev-parse", "--show-toplevel").trim() === realpathSync(root) &&
		git(root, "rev-parse", "HEAD").trim() === input.executorSha &&
		git(root, "status", "--porcelain", "--untracked-files=all").trim() === "", "SESSION_ECI_SOURCE_UNVERIFIED");
	git(root, "merge-base", "--is-ancestor", input.executorSha, mainSha);
	git(root, "merge-base", "--is-ancestor", input.sourceSha, input.executorSha);
	git(root, "check-ref-format", "refs/heads/" + input.branch);
	const packagePath = env.AGENT_INFRA_PREVIEW_CONFIGURATION_PACKAGE;
	if (input.slot === "p3") {
		assert(packagePath, "SESSION_ECI_SOURCE_UNVERIFIED");
		const inbox = realpathSync(join(installerHome, ".local/state/agent-infra/private/inbox"));
		const protectedPackage = inboxFile(inbox, packagePath);
		const firstBytes = readFileSync(protectedPackage);
		const packageValue = readPreviewConfigurationPackageFile(protectedPackage);
		const packageBytes = encodePreviewConfigurationPackage(packageValue);
		assert(packageValue.sourceSha === input.privateSha, "SESSION_ECI_SOURCE_UNVERIFIED");
		assert(packageValue.installationId === input.installationId &&
			(!packageValue.namespaceUid || packageValue.namespaceUid === input.namespaceUid) &&
			(!input.configurationVersion || packageValue.version === input.configurationVersion), "SESSION_ECI_SOURCE_TARGET_MISMATCH");
		const privateFile = (path: string) => {
			const encoded = packageValue.files[path];
			assert(encoded, "SESSION_ECI_SOURCE_UNVERIFIED");
			return Buffer.from(encoded, "base64").toString("utf8");
		};
		const lane = record(JSON.parse(privateFile("environments/p3/lane.json")));
		const installation = record(JSON.parse(privateFile(".secrets/p3/material/installation.json")));
		const clusterUid = lane.cluster?.kubeSystemUid;
		assert(lane.namespace === previewNamespace("p3") && lane.release === "agent-infra" && lane.environment === "p3" &&
			lane.previewCertificateBackup?.namespace === controlNamespace &&
			lane.previewCertificateBackup?.name === input.slot + "-certificate-backup" &&
			typeof clusterUid === "string" && uid.test(clusterUid) && installation.schemaVersion === 1 &&
			installation.namespace === lane.namespace && installation.environment === "p3" && installation.installationId === input.installationId &&
			(installation.namespaceUid === undefined || installation.namespaceUid === input.namespaceUid), "SESSION_ECI_SOURCE_TARGET_MISMATCH");
		const overlays = ["values-p3.yaml", "values-generic-chart-p3.yaml", "environments/p3/certificate.json"].map(path => {
			const document = parseDocument(privateFile(path), { uniqueKeys: true, logLevel: "silent" });
			assert(!document.errors.length && document.contents, "SESSION_ECI_VALUES_INVALID");
			return document.toJS();
		});
		const binding = previewConfigurationPackageBinding(packageValue, packageBytes);
		const sourceUid = verifyPreviewConfigurationSource(kube, binding);
		const verifyPackage = () => {
			files.verifyDescriptor();
			assert(verifyPreviewConfigurationSource(kube, binding) === sourceUid, "SESSION_ECI_SOURCE_UNVERIFIED");
			const current = readFileSync(protectedPackage);
			assert(current.equals(firstBytes) && isDeepStrictEqual(readPreviewConfigurationPackageFile(protectedPackage), packageValue), "SESSION_ECI_SOURCE_UNVERIFIED");
		};
		return { clusterUid, overlays, verifyPrivate: verifyPackage, privateSource: hash(JSON.stringify([sourceUid, binding])) };
	}
	const readRemote = () => sshRemote(git("/", "config", "--no-includes", "--file",
		protectedFile(files.gitConfig!), "--get-all", "remote.origin.url").trimEnd());
	const privateRemote = readRemote();
	const { descriptor } = files;
	assert(descriptor.slot === input.slot && descriptor.privateSource === input.privateSha &&
		descriptor.repository === privateRemote, "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	const keyFingerprint = () => {
		const key = run("ssh-keygen", ["-y", "-P", "", "-f", privatePath(files.deployKey!)]).trim().split(/\s+/u)[1];
		assert(key && "SHA256:" + createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/u, "") === descriptor.keyFingerprint,
			"SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	};
	const hostsSha = () => hash(readFileSync(protectedFile(files.knownHosts!)));
	const trustedHosts = hostsSha();
	const verifyPrivate = () => {
		files.verifyDescriptor();
		keyFingerprint();
		assert(readRemote() === privateRemote && hostsSha() === trustedHosts &&
			main(privateRemote) === input.privateSha && hostsSha() === trustedHosts, "SESSION_ECI_SOURCE_UNVERIFIED");
	};
	verifyPrivate();
	const privateFile = (path: string) => {
		const file = "agent-infra/" + path;
		const entry = git(files.helmRoot, "ls-tree", input.privateSha, "--", file);
		assert(/^100(?:644|755) blob /u.test(entry) && entry.trimEnd().endsWith("\t" + file), "SESSION_ECI_SOURCE_UNVERIFIED");
		return git(files.helmRoot, "show", input.privateSha + ":" + file);
	};
	const slot = input.slot;
	const lane = record(JSON.parse(privateFile(`environments/${slot}/lane.json`)));
	const installation = record(JSON.parse(privateFile(`.secrets/${slot}/material/installation.json`)));
	const namespace = previewNamespace(slot);
	const clusterUid = lane.cluster?.kubeSystemUid;
	assert(lane.namespace === namespace && lane.release === "agent-infra" &&
		lane.environment === slot && lane.previewCertificateBackup?.namespace === controlNamespace &&
		lane.previewCertificateBackup?.name === slot + "-certificate-backup" &&
		typeof clusterUid === "string" && uid.test(clusterUid) &&
		installation.schemaVersion === 1 && installation.namespace === namespace && installation.environment === slot &&
		installation.installationId === input.installationId &&
		(installation.namespaceUid === undefined || installation.namespaceUid === input.namespaceUid),
	"SESSION_ECI_SOURCE_TARGET_MISMATCH");
	const overlays = [`values-${slot}.yaml`, `values-generic-chart-${slot}.yaml`, `environments/${slot}/certificate.json`].map(file => {
		const document = parseDocument(privateFile(file), { uniqueKeys: true, logLevel: "silent" });
		assert(!document.errors.length && document.contents, "SESSION_ECI_VALUES_INVALID");
		return document.toJS();
	});
	return { clusterUid: clusterUid as string, overlays, verifyPrivate, privateSource: hash(JSON.stringify([privateRemote, descriptor.keyFingerprint, trustedHosts])) };
}

function review(kube: Kube, api: string, kind: string, resource: string, spec?: object) {
	const result = JSON.parse(kube(["create", "--raw", "/apis/" + api + "/" + resource, "-f", "-"],
		JSON.stringify({ apiVersion: api, kind, ...(spec ? { spec } : {}) })));
	assert(result?.apiVersion === api && result.kind === kind && result.status, "SESSION_ECI_INSTALLER_UNVERIFIED");
	return result.status;
}

function preparedTarget(input: Request, clusterUid: string, descriptor: InputDescriptor, kube: Kube, run: Command) {
	let creatorVerified = false;
	let targetStatus: string | undefined;
	const verify = () => {
		const system = kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]);
		assert(system.trim() === clusterUid, "SESSION_ECI_CLUSTER_MISMATCH");
		const controls = JSON.parse(kube(["get", "namespace", controlNamespace, "-o", "json"]));
		const legacy = JSON.parse(kube(["get", "validatingadmissionpolicies." + group, legacyPolicy, "-o", "json"]));
		assert(controls?.kind === "Namespace" && controls.apiVersion === "v1" && controls.metadata?.name === controlNamespace &&
			controls.metadata.uid === descriptor.controlUid && !controls.metadata.deletionTimestamp &&
			legacy?.kind === "ValidatingAdmissionPolicy" && legacy.apiVersion === apiVersion && legacy.metadata?.name === legacyPolicy &&
			legacy.metadata.uid === descriptor.legacyUid && !legacy.metadata.deletionTimestamp, "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
		const namespace = previewNamespace(input.slot);
		const object = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"]));
		const meta = object?.metadata as ObjectMeta | undefined;
		const prefix = key + input.slot + "-";
		const status = meta?.labels?.[key + "preview-status"];
		const readyAgent = input.admission === "agent" && status === "ready";
		const hasFence = meta?.finalizers?.includes(prefix + "bootstrap");
		assert(object?.apiVersion === "v1" && object.kind === "Namespace" && meta?.name === namespace &&
			revision(meta).uid === input.namespaceUid && !meta.deletionTimestamp &&
			meta.labels?.["kubernetes.io/metadata.name"] === namespace &&
			meta.labels[key + "environment"] === input.slot && meta.labels[installationKey] === input.installationId &&
			(readyAgent ? !hasFence : status === "initializing" && hasFence) &&
			!meta.annotations?.[prefix + "bootstrap-attempt"] && !meta.annotations?.[prefix + "destroy-uid"] &&
			meta.annotations?.[prefix + "created-attempt"] === input.prepareAttempt &&
			meta.annotations?.[prefix + "created-branch-sha256"] === hash(input.branch) &&
			(readyAgent || meta.annotations?.[prefix + "prepared-source"] === input.sourceSha), "SESSION_ECI_NAMESPACE_UNVERIFIED");
		assert(targetStatus === undefined || status === targetStatus, "SESSION_ECI_NAMESPACE_UNVERIFIED");
		targetStatus = status;
		if (readyAgent) return undefined;
		const predecessor = meta.annotations[prefix + "previous-uid"];
		assert(!predecessor || (uid.test(predecessor) && predecessor !== input.namespaceUid), "SESSION_ECI_NAMESPACE_UNVERIFIED");
		if (predecessor) {
			const [runId, attempt] = input.prepareAttempt.split("/");
			const creator = previewRun(runId, attempt);
			const claim = previewReplacementRecord(input.slot, kube).read();
			assert(claim && claim.newUid === input.namespaceUid && claim.oldUid === predecessor &&
				claim.runId === creator.runId && Number(claim.attempt) <= Number(creator.attempt) &&
				claim.sourceSha === input.sourceSha && claim.branchSha256 === hash(input.branch) &&
				claim.installationId === input.installationId, "SESSION_ECI_REPLACEMENT_UNVERIFIED");
			if (!creatorVerified) {
				assert(completedAttempt(creator.runId, creator.attempt, run, input.slot), "SESSION_ECI_REPLACEMENT_UNVERIFIED");
				const current = JSON.parse(run("gh", ["api", "--hostname", "github.com",
					"repos/AgoraIO-Extensions/agent-infra/actions/runs/" + creator.runId]));
				const latest = previewRun(creator.runId, String(current.run_attempt));
				assert(String(current.id) === creator.runId && current.status === "completed" &&
					Number(latest.attempt) >= Number(creator.attempt) &&
					(latest.attempt === creator.attempt || completedAttempt(latest.runId, latest.attempt, run, input.slot)),
				"SESSION_ECI_REPLACEMENT_UNVERIFIED");
				creatorVerified = true;
			}
		}
		return predecessor || undefined;
	};
	const predecessor = verify();
	return {
		predecessor,
		verify() {
			assert(verify() === predecessor, "SESSION_ECI_NAMESPACE_UNVERIFIED");
		},
	};
}

function livePair(kube: Kube, input: Request, worker: string, desired: Admission[], predecessor: string | undefined) {
	const family = admissionResources(input);
	const ownerPlanKey = input.admission === "agent" ? key + "agent-eci-plan" : planKey;
	const installed = family.map((resource, index) => {
		const raw = kube(["get", resource + "." + group, desired[index]!.metadata.name, "--ignore-not-found", "-o", "json"]);
		if (!raw.trim()) return undefined;
		const object: Admission = JSON.parse(raw);
		const meta = object?.metadata;
		const annotations = meta?.annotations;
		assert(meta && object.apiVersion === apiVersion && object.kind === desired[index]!.kind &&
			meta.name === desired[index]!.metadata.name && meta.namespace === undefined &&
			!meta.deletionTimestamp && !meta.ownerReferences?.length && !meta.finalizers?.length &&
			isDeepStrictEqual(meta.labels, desired[index]!.metadata.labels) &&
			annotations?.[key + input.slot + "-platform"] === input.slot &&
			annotations[installationKey] === input.installationId &&
			(annotations[namespaceUidKey] === input.namespaceUid || (predecessor && annotations[namespaceUidKey] === predecessor)) &&
			digest.test(annotations[ownerPlanKey] ?? ""), "SESSION_ECI_OBJECT_UNOWNED");
		keys(annotations, [key + input.slot + "-platform", installationKey, namespaceUidKey, ownerPlanKey]);
		if (input.admission === "agent")
			assert(ownsAgentAdmission(meta, { slot: input.slot, namespaceUid: annotations[namespaceUidKey]!, installationId: input.installationId }),
				"SESSION_ECI_OBJECT_UNOWNED");
		revision(meta);
		return object;
	});
	const combined = installed.map((object, index) => object ?? desired[index]!);
	if (input.admission === "agent") verifyAgentPair(combined, desired);
	else ownedPair(worker, input.slot, combined);
	return installed;
}

type Mutation = "create" | "update" | undefined;

function authorize(kube: Kube, resource: (typeof resources | typeof agentAdmissionResources)[number], verb: Exclude<Mutation, undefined>, name?: string) {
	const status = review(kube, "authorization.k8s.io/v1", "SelfSubjectAccessReview", "selfsubjectaccessreviews",
		{ resourceAttributes: { group, resource, verb, ...(name ? { name } : {}) } });
	assert(status.allowed === true && status.denied !== true && !status.evaluationError, "SESSION_ECI_INSTALLER_DENIED");
}

// Raw requests target a single endpoint, so discovery cannot be mistaken for a write result.
const admissionEndpoint = (resource: string, name?: string) =>
	"/apis/" + apiVersion + "/" + resource + (name === undefined ? "" : "/" + name) + "?fieldManager=" + manager;

function recognizedAdmissionMutation(action: string | undefined, endpoint: string | undefined) {
	return [...resources, ...agentAdmissionResources].some(resource => {
		if (action === "create") return endpoint === admissionEndpoint(resource);
		if (action !== "replace") return false;
		if (agentAdmissionResources.some(agentResource => resource === agentResource))
			return agentAdmissionSlots.some(slot => endpoint === admissionEndpoint(resource, previewNamespace(slot) + "-agent-workload-eci"));
		return (["p2", "p3", "p4", "p5"] as const).some(slot =>
			endpoint === admissionEndpoint(resource, previewNamespace(slot) + "-session-eci"));
	});
}

// Client-go truncates bodies at lower levels. Keep diagnostics in the bounded subprocess buffer.
const mutationDiagnostics = "--v=10";
const mutationRejections = new Map([[400, "BadRequest"], [401, "Unauthorized"], [403, "Forbidden"],
	[409, "AlreadyExists"], [422, "Invalid"]]);

function mutationRejection(error: unknown, action: "create" | "replace", endpoint: string) {
	if (!(error instanceof Error) || !error.cause || typeof error.cause !== "object") return;
	const { status, stderr } = error.cause as { status?: unknown; stderr?: unknown };
	if (status !== 1 || typeof stderr !== "string") return;
	const responses = [...stderr.matchAll(/^I\d{4} [^\n]*?round_trippers\.go:\d+\] "Response" verb="([^"\n]*)" url=("[^\n]*?") status="([^"\n]*)" headers=</gmu)];
	const bodies = [...stderr.matchAll(/^I\d{4} [^\n]*?(create|replace)\.go:\d+\] "Response Body" body=/gmu)];
	if (responses.length !== 1 || bodies.length !== 1 || bodies[0]![1] !== action || responses[0]!.index >= bodies[0]!.index) return;
	const entry = bodies[0]!;
	// The default JSON encoder ends its response with LF, so klog emits a tab-indented block.
	const body = /^(?:("[^\n]+")|<\n((?:\t[^\n]*\n)+) >)(?=\n|$)/u.exec(stderr.slice(entry.index + entry[0].length));
	if (!body) return;
	const [, verb, requestUrl, statusText] = responses[0]!;
	const code = Number(/^(\d{3}) /u.exec(statusText ?? "")?.[1]);
	const reason = action === "replace" && code === 409 ? "Conflict" : mutationRejections.get(code);
	if (verb !== (action === "create" ? "POST" : "PUT") || !reason) return;
	try {
		const request = new URL(JSON.parse(requestUrl!));
		if (request.pathname + "?fieldManager=" + request.searchParams.get("fieldManager") !== endpoint) return;
		const statusBody = body[1] === undefined ? body[2]!.replace(/^\t/gmu, "") : JSON.parse(body[1]);
		const result = JSON.parse(statusBody);
		if (result?.apiVersion === "v1" && result.kind === "Status" && result.status === "Failure" &&
			result.code === code && (result.reason === undefined || result.reason === "" || result.reason === reason)) return code;
	} catch {
		// An incomplete body cannot prove a negative result.
	}
}

function progress(file: string, planId: string, proof: { uid?: string; rejected?: number } = {}) {
	const content = JSON.stringify({ planId, ...proof }) + "\n";
	let published = false;
	if (!existsSync(file)) {
		const work = mkdtempSync(join(dirname(file), ".journal-"));
		try {
			const staged = join(work, "record");
			writeFileSync(staged, content, { flag: "wx", mode: 0o600, flush: true });
			try {
				linkSync(staged, file);
				published = true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}
	// An interrupted publisher can leave its private staging link alongside a complete record.
	assert(readFileSync(privatePath(file, false, true), "utf8") === content, "SESSION_ECI_OBJECT_CHANGED");
	return published;
}

function install(
	kube: Kube, input: Request, worker: string, objects: Admission[], plan: Plan, planId: string,
	directory: string, target: ReturnType<typeof preparedTarget>, verifyPrivate: () => void,
) {
	const family = admissionResources(input);
	const ownerPlanKey = input.admission === "agent" ? key + "agent-eci-plan" : planKey;
	for (const object of objects) Object.assign(object.metadata.annotations!, {
		[namespaceUidKey]: input.namespaceUid, [installationKey]: input.installationId, [ownerPlanKey]: planId,
	});
	const journal = (index: number, suffix: string) => join(directory, family[index] + "." + suffix);
	const started = (index: number) => journal(index, "started");
	const receipt = (index: number) => journal(index, "uid");
	const writeAttempt = (index: number, action: "create" | "replace") => {
		for (let attempt = 1; ; attempt++) {
			const begin = journal(index, action + "-" + attempt);
			const rejected = begin + ".rejected";
			if (!existsSync(begin)) {
				assert(!existsSync(rejected), "SESSION_ECI_OBJECT_CHANGED");
				return { begin, rejected };
			}
			progress(begin, planId);
			assert(existsSync(rejected), "SESSION_ECI_" + action.toUpperCase() + "_UNKNOWN");
			const proof = JSON.parse(readFileSync(privatePath(rejected, false, true), "utf8"));
			assert(mutationRejections.has(proof?.rejected), "SESSION_ECI_OBJECT_CHANGED");
			progress(rejected, planId, { rejected: proof.rejected });
		}
	};
	const snapshot = () => {
		target.verify();
		return livePair(kube, input, worker, objects, target.predecessor).map((live, index) => {
			const before = plan.resources[index];
			const current = live && revision(live.metadata);
			const checkpoint = receipt(index);
			const legacyStarted = existsSync(started(index));
			if (legacyStarted) progress(started(index), planId);
			const firstReplace = journal(index, "replace-1");
			const began = legacyStarted || existsSync(firstReplace);
			if (began && !legacyStarted) progress(firstReplace, planId);
			const isCurrent = live?.metadata.annotations?.[namespaceUidKey] === input.namespaceUid;
			const matchesPlan = isCurrent && live?.metadata.annotations?.[ownerPlanKey] === planId;
			if (existsSync(checkpoint)) {
				assert(current && isCurrent && (!(began || before === null) || matchesPlan), "SESSION_ECI_OBJECT_CHANGED");
				if (input.admission === "agent" && !began && before)
					assert(isDeepStrictEqual(current, before), "SESSION_ECI_OBJECT_CHANGED");
				progress(checkpoint, planId, { uid: current.uid });
				return { current };
			}
			if (began && matchesPlan && current && before?.uid === current.uid) {
				// The API can commit a write even when kubectl loses the reply.
				progress(checkpoint, planId, { uid: current.uid });
				return { current };
			}
			const create = before === null ? writeAttempt(index, "create") : undefined;
			assert(isDeepStrictEqual(current ?? null, before), "SESSION_ECI_OBJECT_CHANGED");
			const verb: Mutation = current ? (isCurrent ? undefined : "update") : "create";
			if (legacyStarted) throw new Error("SESSION_ECI_REPLACE_UNKNOWN");
			const action = verb === "create" ? "create" : verb === "update" ? "replace" : undefined;
			const attempt = create ?? (action === "replace" ? writeAttempt(index, action) : undefined);
			if (action && attempt) return { current, verb, write: { action, ...attempt } };
			return { current };
		});
	};
	const initial = snapshot();
	for (const [index, state] of initial.entries()) {
		if (state.verb) authorize(kube, family[index]!, state.verb, state.verb === "update" ? objects[index]!.metadata.name : undefined);
	}
	for (const [index, object] of objects.entries()) {
		verifyPrivate();
		const state = snapshot()[index]!;
		if (state.verb && state.write) {
			authorize(kube, family[index]!, state.verb, state.verb === "update" ? object.metadata.name : undefined);
			target.verify();
			const { action, begin, rejected } = state.write;
			const codePrefix = "SESSION_ECI_" + action.toUpperCase();
			assert(progress(begin, planId), codePrefix + "_UNKNOWN");
			const endpoint = admissionEndpoint(family[index]!, action === "replace" ? object.metadata.name : undefined);
			const payload = state.current ? { ...object, metadata: { ...object.metadata, ...state.current } } : object;
			try {
				const args = [action, "--raw", endpoint, "-f", "-", mutationDiagnostics];
				const response = JSON.parse(kube(args, JSON.stringify(payload)));
				const identity = revision(response?.metadata);
				assert(response.kind === object.kind && response.apiVersion === apiVersion && response.metadata.name === object.metadata.name &&
					response.metadata.annotations?.[ownerPlanKey] === planId &&
					(!state.current || state.current.uid === identity.uid), "SESSION_ECI_OBJECT_CHANGED");
				progress(receipt(index), planId, { uid: identity.uid });
			} catch (error) {
				if (existsSync(receipt(index))) throw error;
				const proof = mutationRejection(error, action, endpoint);
				if (proof) {
					progress(rejected, planId, { rejected: proof });
					throw new Error(codePrefix + "_REJECTED");
				}
				throw new Error(codePrefix + "_UNKNOWN");
			}
		} else {
			assert(state.current, "SESSION_ECI_OBJECT_CHANGED");
			progress(receipt(index), planId, { uid: state.current.uid });
		}
	}
	verifyPrivate();
	assert(snapshot().every(state => state.current && !state.verb), "SESSION_ECI_OBJECT_CHANGED");
	target.verify();
}

export function main(args: string[], env: NodeJS.ProcessEnv, execute?: Command, installerHome = userInfo().homedir) {
	const [action, arg, workDirOrDigest, descriptorPath] = args;
	assert(args.length === 4 && (action === "plan" || (action === "install" && digest.test(workDirOrDigest!))), "SESSION_ECI_INPUT_INVALID");
	assert(!env.CI && !env.GITHUB_ACTIONS && !env.GITHUB_WORKFLOW_REF && !env.KUBERNETES_SERVICE_HOST, "SESSION_ECI_INSTALLER_UNVERIFIED");
	const directory = privatePath((action === "plan" ? workDirOrDigest : arg)!, true);
	const files = installationFiles(installerHome, env, descriptorPath!);
	const run = execute ?? command(env, files);
	const planFile = join(directory, "session-eci-plan.json");
	const planText = action === "install" ? readFileSync(privatePath(planFile), "utf8") : undefined;
	if (planText !== undefined) assert(hash(planText) === workDirOrDigest, "SESSION_ECI_PLAN_CHANGED");
	const plan = planText === undefined ? undefined : parsePlan(planText);
	const input = plan?.request ?? request(JSON.parse(readFileSync(privatePath(arg!), "utf8")));
	const configDigest = () => hash(readFileSync(privatePath(files.kubeconfig)));
	const kubeconfigDigest = configDigest();
	assert(!plan || plan.kubeconfigDigest === kubeconfigDigest, "SESSION_ECI_INSTALLER_UNVERIFIED");
	assert(!plan || plan.descriptorDigest === files.descriptorDigest, "SESSION_ECI_DESCRIPTOR_UNVERIFIED");
	const kube: Kube = (command, bytes) => {
		assert(configDigest() === kubeconfigDigest, "SESSION_ECI_INSTALLER_UNVERIFIED");
		return run("kubectl", ["--kubeconfig", files.kubeconfig, "--request-timeout=30s", ...command], bytes);
	};
	const source = approvedSources(input, files, run, env, installerHome, kube);
	assert(!plan || plan.privateSource === source.privateSource, "SESSION_ECI_SOURCE_UNVERIFIED");
	const identity = review(kube, "authentication.k8s.io/v1", "SelfSubjectReview", "selfsubjectreviews");
	const { username, groups } = identity.userInfo ?? {};
	assert(installerName(username) && hash(username) === files.descriptor.installerSha256 &&
		Array.isArray(groups) && groups.every(value => typeof value === "string") &&
		hash(JSON.stringify([...groups].sort())) === files.descriptor.installerGroupsSha256, "SESSION_ECI_INSTALLER_UNVERIFIED");
	const target = preparedTarget(input, source.clusterUid, files.descriptor, kube, run);
	const kubeVersion = JSON.parse(kube(["version", "-o", "json"])).serverVersion?.gitVersion;
	assert(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion),
		"SESSION_ECI_SERVER_VERSION_INVALID");
	const work = mkdtempSync(join(tmpdir(), "preview-session-eci-"));
	try {
		const render = (params: string[]) => run("helm", params);
		const { worker, objects } = input.admission === "agent"
			? renderAgentAdmission(input.slot, source.overlays, work, render, kubeVersion)
			: renderSessionAdmission(input.slot, source.overlays, work, render, kubeVersion);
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
			descriptorDigest: files.descriptorDigest, kubeconfigDigest, privateSource: source.privateSource,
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

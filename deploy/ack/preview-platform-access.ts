import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseNetworkPolicyEvidence } from "./networkpolicy-evidence.ts";
import { agentAdmissionDefaults, agentAdmissionInstallationSha256, agentAdmissionTarget, isAgentAdmissionSlot, ownsAgentAdmission } from "./preview-agent-admission.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { previewNamespace, type PreviewSlot } from "./preview-slot.ts";

type PlatformObject = {
	apiVersion: string;
	kind: string;
	metadata: {
		name: string;
		uid?: string;
		resourceVersion?: string;
		namespace?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		deletionTimestamp?: string;
	};
	data?: Record<string, string>;
	rules?: unknown;
	aggregationRule?: unknown;
	roleRef?: unknown;
	subjects?: unknown;
	spec?: {
		matchConstraints?: { matchPolicy?: string; resourceRules?: { scope?: string }[] };
		matchResources?: { matchPolicy?: string; resourceRules?: { scope?: string }[] };
	};
};

function contents(object: PlatformObject) {
	if (object.kind === "ClusterRole") return { rules: object.rules, aggregationRule: object.aggregationRule };
	if (object.kind === "ClusterRoleBinding") return { roleRef: object.roleRef, subjects: object.subjects };
	const spec = structuredClone(object.spec);
	const match = spec?.matchConstraints ?? spec?.matchResources;
	assert(match, "PREVIEW_PLATFORM_ACCESS_INVALID");
	// Normalize Kubernetes' defaults on the provisioned policies.
	if (match.matchPolicy === "Equivalent") delete match.matchPolicy;
	for (const rule of match.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
	return spec;
}

const platformTemplates = [
	"Chart.yaml", "values.yaml", "templates/_helpers.tpl",
	"templates/session-eci-placement.yaml", "templates/operations.yaml",
];
const agentAdmissionTemplate = "templates/agent-workload-eci.yaml";
const platformManager = "agent-infra-preview-installer";
const managerLabel = "app.kubernetes.io/managed-by";
const p1Marker = "agent-infra.agora.io/p1-platform";
type Command = [args: string[], input?: string];
type Client = (...command: Command) => string;
type AsyncClient = (...command: Command) => Promise<string>;
type PlatformCommands = Generator<Command, void, string>;
type P1Target = { id: "p1"; namespace: string; laneRoot: string };

function copyPlatformChart(chart: string, projection: string, includeAgentAdmission = false) {
	mkdirSync(join(projection, "templates"));
	for (const file of includeAgentAdmission ? [...platformTemplates, agentAdmissionTemplate] : platformTemplates)
		copyFileSync(join(chart, file), join(projection, file));
}

function platformValues(laneRoot: string, id: PreviewSlot) {
	return ["-f", join(laneRoot, `values-${id}.yaml`), "-f", join(laneRoot, `values-generic-chart-${id}.yaml`)];
}

function renderPlatformDocuments(projection: string, namespace: string, args: string[], env: NodeJS.ProcessEnv) {
	const rendered = execFileSync("helm", [
		"template", "agent-infra", projection, "-n", namespace, "--kube-version", "1.36.0", ...args,
	], { env, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
	return rendered.split(/^---[ \t]*$/mu).filter(part => part.trim());
}

function parsePlatformDocument(input: string): Command {
	return [["create", "--dry-run=client", "--validate=false", "-f", "-", "-o", "json"], input];
}

function renderPlatformChart(projection: string, namespace: string, args: string[], env: NodeJS.ProcessEnv, kube: Client): PlatformObject[] {
	return renderPlatformDocuments(projection, namespace, args, env).map(part =>
		JSON.parse(kube(...parsePlatformDocument(part))));
}

function platformObjectRead(object: PlatformObject): Command {
	const api = object.apiVersion.split("/")[0];
	return [["get", object.kind + "." + api, object.metadata.name, "--ignore-not-found", "-o", "json"]];
}

const p1TemplateInvalid = "P1_PLATFORM_TEMPLATE_INVALID";
const p1OwnershipMismatch = "P1_PLATFORM_OWNERSHIP_MISMATCH";
const p1ContentMismatch = "P1_PLATFORM_CONTENT_MISMATCH";
const p1AccessFailed = "P1_PLATFORM_ACCESS_FAILED";

function* expectedP1PlatformObjects(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv): Generator<Command, PlatformObject[], string> {
	const { id, namespace, laneRoot } = target;
	assert(id === "p1" && namespace === previewNamespace("p1"), p1TemplateInvalid);
	const expected = new Map([
		["MutatingAdmissionPolicy", namespace + "-session-eci"],
		["MutatingAdmissionPolicyBinding", namespace + "-session-eci"],
		["ValidatingAdmissionPolicy", namespace + "-agent-workload-eci"],
		["ValidatingAdmissionPolicyBinding", namespace + "-agent-workload-eci"],
		["ClusterRole", namespace + "-operations"],
		["ClusterRoleBinding", namespace + "-operations"],
	]);
	const projection = mkdtempSync(join(work, "p1-platform-chart-"));
	try {
		copyPlatformChart(chart, projection, true);
		// The legacy installer owns exactly these six objects, separate from the deployment overlays.
		const documents = renderPlatformDocuments(projection, namespace, [
			...platformValues(laneRoot, id),
			"--set", "agentWorkloadScheduling.manageAdmissionPolicy=true",
			"--set", "sessionRuntimeScheduling.manageAdmissionPolicy=true",
			"--set", "operations.clusterReads=true,operations.configurationSecret=unused",
		], env);
		const resources: PlatformObject[] = [];
		for (const part of documents) {
			const object: PlatformObject = JSON.parse(yield parsePlatformDocument(part));
			if (expected.has(object.kind)) resources.push(object);
		}
		assert(resources.length === expected.size && new Set(resources.map(object => object.kind)).size === expected.size,
			p1TemplateInvalid);
		return resources.map(object => {
			const api = object.kind.startsWith("ClusterRole") ? "rbac.authorization.k8s.io/v1" : "admissionregistration.k8s.io/v1";
			assert(object.apiVersion === api && object.metadata?.name === expected.get(object.kind) && !object.metadata.namespace,
				p1TemplateInvalid);
			return {
				...object,
				metadata: {
					...object.metadata,
					labels: { ...object.metadata.labels, [managerLabel]: platformManager },
					annotations: { [p1Marker]: id },
				},
			};
		});
	} finally {
		rmSync(projection, { recursive: true, force: true });
	}
}

function requireOwnedP1PlatformObject(live: PlatformObject, expected: PlatformObject) {
	const meta = live.metadata;
	assert(live.apiVersion === expected.apiVersion && live.kind === expected.kind && meta?.name === expected.metadata.name &&
		!meta.namespace && !meta.deletionTimestamp && typeof meta.uid === "string" && meta.uid &&
		meta.annotations?.[p1Marker] === "p1" && meta.labels?.[managerLabel] === platformManager &&
		meta.annotations["meta.helm.sh/release-name"] === undefined &&
		meta.annotations["meta.helm.sh/release-namespace"] === undefined, p1OwnershipMismatch);
}

function* p1PlatformCommands(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, write: boolean): PlatformCommands {
	for (const object of yield* expectedP1PlatformObjects(target, chart, work, env)) {
		const read = platformObjectRead(object);
		const before = readP1PlatformObject(yield read);
		if (before) requireOwnedP1PlatformObject(before, object);
		if (write) {
			const mutationArgs = ["--field-manager=" + platformManager, "-f", "-"];
			if (!before) yield [["create", ...mutationArgs], JSON.stringify(object)];
			else if (!isDeepStrictEqual(contents(before), contents(object))) {
				const resourceVersion = before.metadata.resourceVersion;
				assert(typeof resourceVersion === "string" && resourceVersion, p1OwnershipMismatch);
				yield [["replace", ...mutationArgs], JSON.stringify({ ...object, metadata: { ...object.metadata, resourceVersion } })];
			}
		}
		const installed = write ? readP1PlatformObject(yield read) : before;
		assert(installed, p1ContentMismatch);
		requireOwnedP1PlatformObject(installed, object);
		assert((!before || installed.metadata.uid === before.metadata.uid) &&
			isDeepStrictEqual(contents(installed), contents(object)), p1ContentMismatch);
	}
}

function readP1PlatformObject(raw: string): PlatformObject | undefined {
	if (!raw.trim()) return undefined;
	const live = JSON.parse(raw);
	assert(live && typeof live === "object" && !Array.isArray(live), p1AccessFailed);
	return live;
}

function platformFailure(error: unknown): never {
	// Process output can include deployment data. A failed write ends this invocation.
	if (error instanceof Error && [p1TemplateInvalid, p1OwnershipMismatch, p1ContentMismatch].includes(error.message)) throw error;
	throw new Error(p1AccessFailed);
}

function runP1Platform(commands: PlatformCommands, kube: Client | AsyncClient): void | Promise<void> {
	const close = () => {
		try { commands.return(); } catch { throw new Error(p1AccessFailed); }
	};
	async function finish(result: Promise<string>) {
		try {
			let next = commands.next(await result);
			while (!next.done) next = commands.next(await kube(...next.value));
		} catch (error) {
			close();
			platformFailure(error);
		}
	}

	try {
		let next = commands.next();
		while (!next.done) {
			const result = kube(...next.value);
			if (typeof result !== "string") return finish(result);
			next = commands.next(result);
		}
	} catch (error) {
		close();
		platformFailure(error);
	}
}

/** Install the fixed p1 platform objects after the installer has verified the protected source and cluster identity. */
export function installP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: Client): void;
export function installP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: AsyncClient): Promise<void>;
export function installP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: Client | AsyncClient) {
	return runP1Platform(p1PlatformCommands(target, chart, work, env, true), kube);
}

/** Read-only verification of the six objects managed by the p1 installer. */
export function verifyP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: Client): void;
export function verifyP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: AsyncClient): Promise<void>;
export function verifyP1PreviewPlatformAccess(target: P1Target, chart: string, work: string, env: NodeJS.ProcessEnv, kube: Client | AsyncClient) {
	return runP1Platform(p1PlatformCommands(target, chart, work, env, false), kube);
}

export async function verifyPreviewPlatformAccess(
	target: { id: PreviewSlot; namespace: string; laneRoot: string; namespaceUid?: string },
	chart: string,
	work: string,
	env: NodeJS.ProcessEnv,
	kube: Client,
) {
	const { id, namespace, laneRoot } = target;
	const operationsName = namespace + "-operations";
	const agentAdmissionName = namespace + "-agent-workload-eci";
	const externalSlot = id === "p1" || isAgentAdmissionSlot(id);
	if (externalSlot) assert(namespace === previewNamespace(id), "PREVIEW_PLATFORM_TEMPLATE_INVALID");
	const expected = new Map([
		["MutatingAdmissionPolicy", namespace + "-session-eci"],
		["MutatingAdmissionPolicyBinding", namespace + "-session-eci"],
		["ClusterRole", operationsName],
		["ClusterRoleBinding", operationsName],
	]);
	const projection = mkdtempSync(join(work, "preview-platform-chart-"));
	let objects: PlatformObject[];
	let clusterReads = false;
	let externalAgentAdmission = false;
	try {
		copyPlatformChart(chart, projection);
		if (externalSlot) {
			// Read the effective value in Helm's overlay order without exposing the full values.
			writeFileSync(join(projection, "templates", "agent-admission-ownership.yaml"), `apiVersion: v1
kind: ConfigMap
metadata:
  name: preview-agent-admission-ownership
data:
  compute: {{ .Values.agentWorkloadScheduling.compute | toJson | quote }}
  enabled: {{ .Values.agentWorkloadScheduling.enabled | toJson | quote }}
  manageAdmissionPolicy: {{ .Values.agentWorkloadScheduling.manageAdmissionPolicy | toJson | quote }}
`);
		}
		const defaults = agentAdmissionDefaults(id, projection);
		const render = (renderClusterRoles: boolean) => renderPlatformChart(projection, namespace, [
			...defaults, ...platformValues(laneRoot, id),
			"-f", join(laneRoot, "environments", id, "certificate.json"),
			"--set", "sessionRuntimeScheduling.manageAdmissionPolicy=true",
			"--set", "operations.configurationSecret=unused",
			"--set", "operations.clusterReads=" + renderClusterRoles,
			...(externalAgentAdmission ? ["--set", "agentWorkloadScheduling.manageAdmissionPolicy=true"] : []),
		], env, kube);
		objects = render(false);
		if (externalSlot) {
			const ownership = objects.find(object =>
				object.kind === "ConfigMap" && object.metadata?.name === "preview-agent-admission-ownership");
			assert(typeof ownership?.data?.manageAdmissionPolicy === "string", "PREVIEW_PLATFORM_TEMPLATE_INVALID");
			externalAgentAdmission = ownership.data.manageAdmissionPolicy === "false";
			if (isAgentAdmissionSlot(id)) {
				assert(ownership.data.enabled === "true" || ownership.data.enabled === "false", "PREVIEW_PLATFORM_TEMPLATE_INVALID");
				assert(externalAgentAdmission === (ownership.data.enabled === "true") &&
					(!externalAgentAdmission || ownership.data.compute === '"eci"'), "PREVIEW_PLATFORM_AGENT_OWNERSHIP_INVALID");
			}
			if (externalAgentAdmission) {
				copyFileSync(join(chart, agentAdmissionTemplate), join(projection, agentAdmissionTemplate));
				expected.set("ValidatingAdmissionPolicy", agentAdmissionName);
				expected.set("ValidatingAdmissionPolicyBinding", agentAdmissionName);
			}
		}
		const operationsEnabled = objects.some(object => object.kind === "Role" && object.metadata?.name === "agent-infra-operations");
		if (operationsEnabled) {
			const invalid = "PREVIEW_OPERATIONS_CONFIGURATION_INVALID";
			try {
				const secrets = join(realpathSync(laneRoot), ".secrets", id);
				const file = await readPreviewInput(secrets, "config/operations/configuration.json");
				assert(file.length <= 65536);
				const configuration = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file));
				assert(configuration?.schemaVersion === 2 && typeof configuration.enabled === "boolean");
				if (configuration.enabled) {
					const scope = configuration.scope?.namespace;
					assert(scope === namespace || scope === "@@AGENT_INFRA_NAMESPACE@@");
					assert(configuration.readCluster === undefined || typeof configuration.readCluster === "boolean");
					clusterReads = configuration.readCluster === true;
				}
			} catch {
				throw new Error(invalid);
			}
		}
		if (clusterReads || externalAgentAdmission) objects = render(clusterReads);
	} finally {
		rmSync(projection, { recursive: true, force: true });
	}
	const agentTarget = externalAgentAdmission && isAgentAdmissionSlot(id)
		? agentAdmissionTarget(id, kube, "PREVIEW_PLATFORM_ACCESS_INVALID") : undefined;
	if (agentTarget?.slot === "p3") {
		const secrets = join(realpathSync(laneRoot), ".secrets", id);
		const installed = JSON.parse((await readPreviewInput(secrets, "material/installation.json")).toString("utf8"));
		assert(installed?.schemaVersion === 1 && installed.environment === id && installed.namespace === namespace &&
			installed.installationId === agentTarget.installationId && target.namespaceUid === agentTarget.namespaceUid &&
			(installed.namespaceUid === undefined || installed.namespaceUid === agentTarget.namespaceUid), "PREVIEW_PLATFORM_ACCESS_INVALID");
	}
	const resources = objects.filter(object => expected.has(object.kind));
	const kinds = new Set(resources.map(object => object.kind));
	assert(resources.length === kinds.size &&
		kinds.has("MutatingAdmissionPolicy") === kinds.has("MutatingAdmissionPolicyBinding") &&
		kinds.has("ValidatingAdmissionPolicy") === externalAgentAdmission &&
		kinds.has("ValidatingAdmissionPolicyBinding") === externalAgentAdmission &&
		kinds.has("ClusterRole") === clusterReads && kinds.has("ClusterRoleBinding") === clusterReads, "PREVIEW_PLATFORM_TEMPLATE_INVALID");
	// Disabling cluster reads cannot leave the installer grant attached to the reused Operations account.
	if (!clusterReads) {
		const raw = kube(["get", "ClusterRoleBinding.rbac.authorization.k8s.io", operationsName, "--ignore-not-found", "-o", "json"]);
		assert(!raw.trim(), "PREVIEW_PLATFORM_ACCESS_INVALID");
	}
	const installedAgentObjects = new Map<string, PlatformObject["metadata"]>();
	for (const object of resources) {
		assert(object.metadata.name === expected.get(object.kind) && !object.metadata.namespace, "PREVIEW_PLATFORM_TEMPLATE_INVALID");
		const isAgentAdmission = object.metadata.name === agentAdmissionName;
		if (isAgentAdmission) assert(object.apiVersion === "admissionregistration.k8s.io/v1", "PREVIEW_PLATFORM_TEMPLATE_INVALID");
		const raw = kube(...platformObjectRead(object));
		const live: PlatformObject | undefined = raw ? JSON.parse(raw) : undefined;
		if (isAgentAdmission) {
			assert(live?.apiVersion === object.apiVersion &&
				live.metadata?.annotations?.["meta.helm.sh/release-name"] === undefined &&
				live.metadata?.annotations?.["meta.helm.sh/release-namespace"] === undefined &&
				(!agentTarget || ownsAgentAdmission(live.metadata, agentTarget)), "PREVIEW_PLATFORM_ACCESS_INVALID");
		}
		assert(live?.kind === object.kind && live.metadata?.name === object.metadata.name &&
			!live.metadata.namespace && !live.metadata.deletionTimestamp &&
			live.metadata.annotations?.[`agent-infra.agora.io/${id}-platform`] === id &&
			!live.metadata.annotations["meta.helm.sh/release-name"] &&
			live.metadata.labels?.[managerLabel] === platformManager &&
			isDeepStrictEqual(contents(live), contents(object)), "PREVIEW_PLATFORM_ACCESS_INVALID");
		if (isAgentAdmission && agentTarget?.slot === "p3") installedAgentObjects.set(live.kind, live.metadata);
	}
	if (agentTarget?.slot === "p3") {
		const invalid = "PREVIEW_NETWORKPOLICY_INPUT_INVALID";
		try {
			const evidence = parseNetworkPolicyEvidence(JSON.parse(readFileSync(env.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE ?? "", "utf8")));
			assert(evidence.namespace.name === namespace && evidence.namespace.uid === agentTarget.namespaceUid &&
				evidence.namespace.platformAgentAdmissionSha256 === agentAdmissionInstallationSha256(agentTarget, installedAgentObjects, invalid), invalid);
		} catch {
			throw new Error(invalid);
		}
	}
	return externalAgentAdmission;
}

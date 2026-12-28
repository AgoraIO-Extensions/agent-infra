import { previewCandidateRoleAssemblyV1, previewCandidateSha256 } from "../../packages/model-catalog/src/preview-candidate-adoption.ts";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { adoptionKeys, profileKey, type ResultSnapshot } from "./preflight-results.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput, previewImagePullContext, type PreviewPaseoStdioSelection } from "./preview-render-values.ts";

const workerPolicy = [
	"namespace", "ingressClassName", "resourceProfileRef", "resources", "codexSessionExecutor", "workspaceSnapshotEgress",
	"storageSize", "storageClassName", "modelEgress", "dnsEgress", "allowedPodTopologyLabelValues",
];
const readLiveWorker = `const {workloadInput:w}=await import('file:///app/dist/configuration.mjs');
const result=Object.fromEntries(${JSON.stringify(workerPolicy)}.map(key=>[key,w.policy[key]]));
result.sessionRuntimePlacement=process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT===undefined?undefined:JSON.parse(process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT);
result.profiles=w.executionCapacityProfiles;
console.log(JSON.stringify(result));
process.exit(0);`;

export async function verifyPreviewWorkers(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof previewImagePullContext>[1],
	namespaceUid: string,
	manifest: string,
	ingressClassName: string,
	kube: (args: string[]) => string,
) {
	const { namespace } = loadPreviewLane(slot);
	const { selected, sourceSha, reference, digests } = await previewImagePullContext(slot, release);
	const invalid = "PREVIEW_LIVE_WORKER_MISMATCH";
	const root = realpathSync(slot.laneRoot);
	const secrets = join(root, ".secrets", selected);
	const capacity = JSON.parse((await readPreviewInput(secrets, "config/worker/session-capacity.json")).toString("utf8"));
	const releaseConfig = "release-config/" + sourceSha;
	const config = existsSync(join(secrets, releaseConfig)) ? releaseConfig : "config";
	const profiles = JSON.parse((await readPreviewInput(secrets, config + "/worker/execution-capacity-profiles.json")).toString("utf8")).profiles;
	assert(capacity?.schemaVersion === 1 && Array.isArray(profiles), invalid);
	const { codexAcsPlacementV1, renderedCodexAcsPlacementV1 } = await import("./networkpolicy-enforcement.mjs");
	const checkUid = () => assert(kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]) === namespaceUid, invalid);
	checkUid();
	const compute = renderedCodexAcsPlacementV1(manifest, namespace);
	const policy = {
		...capacity,
		...(compute?.session === "acs" ? { sessionRuntimePlacement: { compute: "acs" as const, architecture: "amd64" as const } } : {}),
	};
	const expectedHash = workloadResourceConfigurationHashV1(policy);
	const expectedWorker = reference("platform-worker");
	const pods = JSON.parse(kube(["get", "pods", "-n", namespace, "-l",
		"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker", "-o", "json"])).items
		.filter((pod: any) => !pod.metadata.deletionTimestamp && pod.status?.conditions?.some((condition: any) =>
			condition.type === "Ready" && condition.status === "True"));
	assert(pods.length > 0, invalid);
	for (const pod of pods) {
		const worker = pod.spec?.containers?.filter((container: any) => container.name === "platform-worker");
		assert(pod.metadata.namespace === namespace && worker?.length === 1 && worker[0].image === expectedWorker, invalid);
		assert(isDeepStrictEqual(codexAcsPlacementV1({ metadata: pod.metadata, spec: { template: { spec: pod.spec } } }, namespace), compute), invalid);
		const live = JSON.parse(kube(["exec", "-n", namespace, pod.metadata.name, "-c", "platform-worker",
			"--", "node", "--input-type=module", "-e", readLiveWorker]));
		assert(live.namespace === namespace && !!ingressClassName && live.ingressClassName === ingressClassName &&
			isDeepStrictEqual(live.sessionRuntimePlacement, policy.sessionRuntimePlacement) &&
			workerPolicy.filter(key => key !== "namespace" && key !== "ingressClassName")
				.every(key => isDeepStrictEqual(live[key], capacity[key])) &&
			workloadResourceConfigurationHashV1(live) === expectedHash &&
			isDeepStrictEqual(live.profiles, profiles), invalid);
	}
	for (const id of compute ? ["codex"] : ["codex", "claude", "opencode", "pi"]) {
		const imageDigest = digests.get("agent-runtime-" + id);
		assert(profiles.some((profile: any) => profile.imageDigest === imageDigest &&
			profile.resourceProfileRef === policy.resourceProfileRef && profile.resourceConfigurationHash === expectedHash), invalid);
	}
	checkUid();
	return { workerCount: pods.length, sourceSha };
}

type KubeRead = (args: string[]) => string;
type Role = "platform-api" | "platform-worker";

function readyRolePods(namespace: string, role: Role, kube: KubeRead) {
	const { items } = JSON.parse(kube(["get", "pods", "-n", namespace, "-l",
		"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=" + role, "-o", "json"]));
	return items.filter((pod: any) =>
		pod.metadata.namespace === namespace && !pod.metadata.deletionTimestamp &&
		pod.status?.conditions?.some((condition: any) => condition.type === "Ready" && condition.status === "True"));
}

function candidateRolePods(namespace: string, role: Role, kube: KubeRead) {
	const { items } = JSON.parse(kube(["get", "pods", "-n", namespace, "-l",
		"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=" + role, "-o", "json"]));
	return items.filter((pod: any) => {
		assert(pod.metadata?.namespace === namespace, "PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH");
		const status = pod.status?.containerStatuses?.find((entry: any) => entry.name === role);
		return !(["Failed", "Succeeded"].includes(pod.status?.phase) && status?.state?.terminated?.finishedAt);
	});
}

function inspectRole(namespace: string, pod: string, role: Role, script: string, inputs: string[], kube: KubeRead) {
	return JSON.parse(kube(["exec", "-n", namespace, pod, "-c", role,
		"--", "node", "--input-type=module", "-e", script, ...inputs]));
}

const readCurrentClaudeTarget = `
const [agentId, templateId, expiresAt] = process.argv.slice(1);
const { PostgresAgentConfigurationQueryV1 } = await import('@agent-infra/platform-store');
const query = new PostgresAgentConfigurationQueryV1({ databaseUrl: process.env.PLATFORM_DATABASE_URL });
let answer = null;
try {
	const current = await query.readStandardTemplateReleaseAuthority({ agentId, templateId, expiresAtMs: Number(expiresAt) });
	if (current.outcome === 'found') {
		const { configurationRevision: revision, runtimeRevision, source } = current;
		answer = { revision, runtimeRevision, kind: source.kind, templateId: source.templateId, imageDigest: source.imageDigest };
	}
} finally {
	await query.close();
}
console.log(JSON.stringify(answer));
process.exit(0);`;

function verifyPreviewNamedCandidateTarget(
	namespace: string, validUntil: number,
	target: PreviewPaseoStdioSelection["target"] | NonNullable<Awaited<ReturnType<typeof import("./preview-render-values.ts").readPreviewClaudePaseoCandidate>>>["claudePaseo"],
	release: string,
	kube: KubeRead,
	helm: KubeRead,
) {
	const invalid = "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID";
	const checkUid = () => {
		const uid = kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]);
		assert(uid === target.namespaceUid && Date.now() < validUntil, invalid);
	};
	checkUid();
	const rows = JSON.parse(helm(["list", "--deployed", "-n", namespace, "--filter", "^" + release + "$", "-o", "json"]));
	assert(Array.isArray(rows) && rows.length === 1 && rows[0].name === release &&
		rows[0].namespace === namespace && rows[0].status === "deployed", invalid);
	const current = JSON.parse(helm(["get", "values", release, "-n", namespace, "-o", "json"]));
	const api = current?.configuration?.api ?? {};
	assert(!Object.hasOwn(api, "standard-template-target.json") &&
		!Object.hasOwn(api, "standard-template-release.json"), invalid);
	const pods = readyRolePods(namespace, "platform-api", kube);
	assert(pods.length > 0, invalid);
	let runtimeRevision: number | undefined;
	for (const pod of pods) {
		const actual = inspectRole(namespace, pod.metadata.name, "platform-api", readCurrentClaudeTarget,
			[target.agentId, target.templateId, String(validUntil)], kube);
		assert(actual?.revision === target.configurationRevision && actual.kind === "standard" &&
			actual.templateId === target.templateId && actual.imageDigest === target.imageDigest, invalid);
		if (actual.runtimeRevision !== undefined) {
			assert(Number.isSafeInteger(actual.runtimeRevision) && actual.runtimeRevision > 0 &&
				(runtimeRevision === undefined || runtimeRevision === actual.runtimeRevision), invalid);
			runtimeRevision = actual.runtimeRevision;
		}
	}
	checkUid();
	return runtimeRevision;
}

export function verifyPreviewClaudePaseoTarget(
	scope: NonNullable<Awaited<ReturnType<typeof import("./preview-render-values.ts").readPreviewClaudePaseoCandidate>>>,
	release: string, kube: KubeRead, helm: KubeRead,
) {
	return verifyPreviewNamedCandidateTarget(scope.namespace, scope.validUntil, scope.claudePaseo, release, kube, helm);
}

export function verifyPreviewPaseoStdioTarget(
	selection: PreviewPaseoStdioSelection, release: string, kube: KubeRead, helm: KubeRead,
) {
	const revision = verifyPreviewNamedCandidateTarget(selection.scope.namespace, selection.scope.validUntil,
		selection.target, release, kube, helm);
	assert(revision === selection.target.runtimeRevision, "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID");
	return revision;
}

const readInstalledClaudePaseo = `
const { createHash } = await import('node:crypto');
const { readFile } = await import('node:fs/promises');
const role = process.argv[1];
let loaded;
let mount;
if (role === 'platform-api') {
	const entry = await import(process.env.PLATFORM_API_DEPLOYMENT_MODULE);
	loaded = entry.readPlatformClaudePaseoCandidateV1();
	if (!entry.readPlatformClaudePaseoCoordinatorV1()) throw new Error('PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH');
	mount = new URL('claude-paseo-candidate-binding.json', process.env.PLATFORM_API_CONFIGURATION_MODULE);
} else {
	const entry = await import(process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
	const options = await entry.createPlatformWorkloadWorkerOptionsV1(AbortSignal.timeout(20000));
	loaded = options.claudePaseoCandidate;
	if (!options.candidateAdoption || !options.candidateDecisionApp) throw new Error('PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH');
	mount = new URL('file:///var/run/agent-infra/deployment/claude-paseo-candidate-binding.json');
}
if (!loaded) throw new Error('PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH');
const bytes = await readFile(mount);
const { readClaudePaseoCandidateBindingV1 } = await import('@agent-infra/model-catalog');
const { isDeepStrictEqual } = await import('node:util');
if (!isDeepStrictEqual(loaded, await readClaudePaseoCandidateBindingV1(mount)))
	throw new Error('PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH');
const digest = createHash('sha256').update(bytes).digest('hex');`;

const readInstalledPaseoStdio = `
const { createHash } = await import("node:crypto");
const { readFile } = await import("node:fs/promises");
const [role, expectedAction] = process.argv.slice(1);
const invalid = "PREVIEW_LIVE_PASEO_STDIO_MISMATCH";
let actual;
let mount;
if (role === "platform-api") {
	const entry = await import(process.env.PLATFORM_API_DEPLOYMENT_MODULE);
	actual = entry.readPlatformPaseoStdioCandidateV1();
	if (!entry.readPlatformClaudePaseoCoordinatorV1()) throw new Error(invalid);
	mount = new URL("paseo-stdio-candidate-binding.json", process.env.PLATFORM_API_CONFIGURATION_MODULE);
} else {
	const entry = await import(process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
	const options = await entry.createPlatformWorkloadWorkerOptionsV1(AbortSignal.timeout(20000));
	actual = { binding: options.paseoStdioCandidate, bindingSha256: options.paseoStdioBindingSha256 };
	if (!options.candidateAdoption || !options.candidateDecisionApp) throw new Error(invalid);
	if (expectedAction !== "-") {
		const { isDeepStrictEqual } = await import("node:util");
		if (!isDeepStrictEqual(options.policy.paseoReadOnlyConnectionAction ?? null, JSON.parse(expectedAction)))
			throw new Error(invalid);
	}
	mount = new URL("file:///var/run/agent-infra/deployment/paseo-stdio-candidate-binding.json");
}
const digest = createHash("sha256").update(await readFile(mount)).digest("hex");
if (!actual?.binding || actual.bindingSha256 !== digest) throw new Error(invalid);`;

// The existing exec returns only hashes. Neither archive bytes nor expected
// hashes are sent to the Pod. Keep the original scalar reply on other slots.
function mountedProjection(script: string, names: string[]) {
	if (!names.length) return script + "\nconsole.log(JSON.stringify(digest));\nprocess.exit(0);";
	return script + `
const files = {};
for (const name of ${JSON.stringify(names)}) {
	const raw = await readFile(new URL(name, mount));
	files[name] = createHash("sha256").update(raw).digest("hex");
}
console.log(JSON.stringify({ digest, files }));
process.exit(0);`;
}

async function verifyLivePreviewCandidate(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof previewImagePullContext>[1],
	namespaceUid: string,
	binding: string,
	kube: KubeRead,
	projection: { file: string; script: string; args?: string[] },
	original?: ResultSnapshot,
) {
	const { namespace } = loadPreviewLane(slot);
	const { selected, sourceSha, reference } = await previewImagePullContext(slot, release);
	const expected = createHash("sha256").update(Buffer.from(binding, "base64")).digest("hex");
	const invalid = "PREVIEW_LIVE_CLAUDE_PASEO_MISMATCH";
	if (selected === "p3") assert(original && !original.codexOnly && original.source === sourceSha, invalid);
	const checkUid = () => assert(kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]) === namespaceUid, invalid);
	checkUid();
	const assemblies: Record<string, { image: string; assemblySha256: string; configurationUid: string }> = {};
	for (const role of ["platform-api", "platform-worker"] as const) {
		const keys = role === "platform-api" ? adoptionKeys : [profileKey];
		const files = original && Object.fromEntries(keys.map(key => {
			const encoded = original.files[key];
			assert(encoded, invalid);
			return [key.split("/")[1]!, previewCandidateSha256(Buffer.from(encoded, "base64"))];
		}));
		const script = mountedProjection(projection.script, Object.keys(files ?? {}));
		const pods = candidateRolePods(namespace, role, kube);
		assert(pods.length > 0, invalid);
		for (const pod of pods) {
			assert(!pod.metadata.deletionTimestamp &&
				pod.status?.conditions?.some((condition: any) => condition.type === "Ready" && condition.status === "True"), invalid);
			const containers = pod.spec?.containers?.filter((container: any) => container.name === role);
			assert(containers?.length === 1 && containers[0].image === reference(role), invalid);
			const mounted = inspectRole(namespace, pod.metadata.name, role, script, [role, ...(projection.args ?? [])], kube);
			assert(isDeepStrictEqual(mounted, files ? { digest: expected, files } : expected), invalid);
			const { image, assemblySha256, configurationSecret } = previewCandidateRoleAssemblyV1(pod, role);
			const secret = JSON.parse(kube(["get", "secret", configurationSecret, "-n", namespace, "-o", "json"]));
			assert(secret.kind === "Secret" && secret.metadata?.name === configurationSecret &&
				secret.metadata.namespace === namespace && secret.metadata.uid &&
				!secret.metadata.deletionTimestamp && secret.immutable === true &&
				createHash("sha256").update(Buffer.from(secret.data?.[projection.file] ?? "", "base64")).digest("hex") === expected,
				invalid);
			for (const [name, digest] of Object.entries(files ?? {})) {
				const encoded = secret.data?.[name];
				assert(typeof encoded === "string", invalid);
				const bytes = Buffer.from(encoded, "base64");
				assert(bytes.toString("base64") === encoded && previewCandidateSha256(bytes) === digest, invalid);
			}
			const current = { image, assemblySha256, configurationUid: secret.metadata.uid };
			assert(!assemblies[role] || isDeepStrictEqual(assemblies[role], current), invalid);
			assemblies[role] = current;
		}
	}
	checkUid();
	return { api: assemblies["platform-api"]!, worker: assemblies["platform-worker"]! };
}


export function verifyLivePreviewClaudePaseo(
	slot: PreviewInstallationSlot, release: Parameters<typeof previewImagePullContext>[1], namespaceUid: string,
	binding: string, kube: KubeRead, original?: ResultSnapshot,
) {
	return verifyLivePreviewCandidate(slot, release, namespaceUid, binding, kube,
		{ file: "claude-paseo-candidate-binding.json", script: readInstalledClaudePaseo }, original);
}

export function verifyLivePreviewPaseoStdio(
	slot: PreviewInstallationSlot, release: Parameters<typeof previewImagePullContext>[1], namespaceUid: string,
	binding: string, kube: KubeRead, expectedAction?: PreviewPaseoStdioSelection["readOnlyConnectionAction"] | null,
	original?: ResultSnapshot,
) {
	return verifyLivePreviewCandidate(slot, release, namespaceUid, binding, kube,
		{ file: "paseo-stdio-candidate-binding.json", script: readInstalledPaseoStdio,
			args: [expectedAction === undefined ? "-" : JSON.stringify(expectedAction)] }, original);
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { networkPolicySpecSha256V1, parseNetworkPolicyDeploymentConfigV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { codexAcsPlacementV1, projectNamedWorkerNetworkConfigV1 } from "./networkpolicy-enforcement.mjs";
import { deployedPreviewRevision, type PreviewInstallationSlot } from "./preview-installation.ts";
import { recoverPreviewSourcePlacement, renderPreviewSourcePlacement, requirePreviewSourceAdmission, samplePreviewPlacement, type PendingCleanup } from "./preview-source-placement.ts";
import { previewSamplingOrigin, probePreviewPlatformHealth } from "./preview-source-probe.ts";
import { bindPreviewSourceSample, readPreviewSamplingRoute, readPreviewSourceRecovery } from "./preview-source-sampling.ts";
import { inlinePreviewWorkerNetwork, previewClaudePaseoCandidate, previewClaudePaseoDeclarationVerifier, previewImagePullContext, projectPreviewPlacementTokens, projectPreviewRoleConfiguration, readPreviewInput } from "./preview-render-values.ts";
import { matchesInstalledPreviewSlot, previewSlot } from "./preview-slot.ts";
import { completedAttempt } from "./preview-slot-writer.ts";
import { previewClaudePaseoBinding, previewTemplateBindings } from "./preview-template-inputs.ts";
import { validatePreviewCapacity } from "./preview-material.ts";

type Kube = (args: string[], input?: string) => string;
const invalid = "PREVIEW_SOURCE_SAMPLING_TARGET_INVALID";

export function readPreviewSamplingInstallation(kube: Kube, input: {
	slot: string; namespace: string; clusterUid: string; namespaceUid: string;
	installationId: string; origin: string; ingressClass: string; tlsSecret: string; revision: number;
}) {
	const ns = JSON.parse(kube(["get", "namespace", input.namespace, "-o", "json"])).metadata;
	const cluster = JSON.parse(kube(["get", "namespace", "kube-system", "-o", "json"])).metadata;
	assert(ns?.name === input.namespace && ns.uid && ns.uid === input.namespaceUid &&
		!ns.deletionTimestamp && ns.labels?.["agent-infra.agora.io/environment"] === input.slot &&
		ns.labels?.["agent-infra.agora.io/preview-status"] === "ready" &&
		ns.labels?.["agent-infra.agora.io/bootstrap-id"] === input.installationId &&
		cluster?.uid === input.clusterUid && !cluster.deletionTimestamp, invalid);
	const marker = JSON.parse(kube(["get", "secret", "preview-slot-status", "-n", input.namespace, "-o", "json"]));
	const read = (key: string) => Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
	assert(marker.metadata?.uid && marker.metadata.resourceVersion && !marker.metadata.deletionTimestamp &&
		read("state") === "deployed" && (read("namespaceUid") === ns.uid || (input.slot === "p1" && !read("namespaceUid"))) &&
		matchesInstalledPreviewSlot(read("slot") || undefined, previewSlot(input.slot)) &&
		read("revision") === String(input.revision) && /^[a-f0-9]{40}$/u.test(read("sourceSha")) &&
		/^[1-9]\d{0,15}$/u.test(read("runId")) && /^[1-9]\d{0,8}$/u.test(read("attempt")), invalid);
	return {
		installedSourceSha: read("sourceSha"), markerUid: marker.metadata.uid, markerVersion: marker.metadata.resourceVersion,
		installedRun: read("runId"), installedAttempt: read("attempt"),
		route: readPreviewSamplingRoute(kube, input),
	};
}

async function resolveSampleAddresses(origin: string) {
	const dns = new Resolver({ timeout: 2_000, tries: 1 });
	const host = previewSamplingOrigin(origin).hostname;
	const lookup = async (family: 4 | 6) => {
		try {
			const addresses = await (family === 4 ? dns.resolve4(host) : dns.resolve6(host));
			assert(addresses.length === 1, "PREVIEW_SOURCE_DNS_UNCONFIRMED");
			return { family, address: addresses[0]! };
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENODATA") throw error;
			return undefined;
		}
	};
	const addresses = (await Promise.all([lookup(4), lookup(6)])).filter(value => value !== undefined);
	assert(addresses.length > 0, "PREVIEW_SOURCE_DNS_UNCONFIRMED");
	return addresses;
}

export async function frozenPreviewPendingLayout({ slot, lane, binding, frozen, kube }: {
	slot: PreviewInstallationSlot;
	lane: { namespace: string; images: { pullPrefix: string; releasePullPrefix?: string; pullSecret: string } };
	binding: any;
	frozen: string;
	kube: Kube;
}): Promise<NonNullable<PendingCleanup["render"]>> {
	const selected = previewSlot(slot.id);
	const { namespace } = lane;
	const environment = join(slot.laneRoot, "environments", selected);
	const workerRoot = join(slot.laneRoot, ".secrets", selected, "config/worker");
	const read = async (directory: string, file: string) => (await readPreviewInput(directory, file)).toString("utf8");
	const [settings, capacity, rawNetwork] = await Promise.all([
		read(environment, "template-preflight.json").then(JSON.parse),
		read(workerRoot, "session-capacity.json").then(JSON.parse),
		read(workerRoot, "worker-network.mjs"),
	]);
	const original = (file: string) => pathToFileURL(join(frozen, "deploy/ack", file)).href;
	const [{ renderPreviewSourcePlacement: render }, { projectNamedWorkerNetworkConfigV1: project },
		{ projectPreviewPlacementTokens: projectTokens, inlinePreviewWorkerNetwork: inline }] = await Promise.all([
		import(original("preview-source-placement.ts")), import(original("networkpolicy-enforcement.mjs")),
		import(original("preview-render-values.ts")),
	]);
	const worker = JSON.parse(kube(["get", "deployment", "agent-infra-worker", "-n", namespace, "-o", "json"]));
	const containers = worker.spec?.template?.spec?.containers?.filter((item: any) => item.name === "platform-worker");
	assert(worker.metadata?.uid === binding.workerUid && worker.metadata.namespace === namespace &&
		!worker.metadata.deletionTimestamp && containers?.length === 1, invalid);
	const tokens = {
		AGENT_INFRA_SOURCE_SHA: binding.sourceSha, AGENT_INFRA_CLUSTER_UID: binding.clusterUid,
		AGENT_INFRA_NAMESPACE: namespace, AGENT_INFRA_NAMESPACE_UID: binding.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: binding.installationId,
	};
	const projected = project(inline(projectTokens(rawNetwork, tokens), () => capacity), containers[0], namespace);
	assert(/^[a-f0-9]{64}$/u.test(binding.workerNetworkConfigSha256) &&
		networkPolicySpecSha256V1(projected) === binding.workerNetworkConfigSha256, invalid);
	return (template, image, probe, operation) => {
		const allowedPrefixes = [lane.images.releasePullPrefix, ...(selected === "p1" ? [lane.images.pullPrefix] : [])];
		assert(typeof image === "string" && allowedPrefixes.some(prefix =>
			typeof prefix === "string" && image.startsWith(prefix + "/agent-runtime-" + template + "@")) &&
			(template !== "claude" || binding.candidateImageDigest === undefined || image.endsWith("@" + binding.candidateImageDigest)), invalid);
		const placement = {
			namespace, sourceCommit: binding.sourceSha, templateId: template, imageReference: image,
			imageDigest: image.split("@")[1], imagePullSecret: lane.images.pullSecret, resources: capacity.resources,
			transport: "paseo-sdk-pod", expectedNodePrefix: settings.expectedNodePrefix,
			placement: settings.placement, allowedPodTopologyLabelValues: capacity.allowedPodTopologyLabelValues, egress: projected.egress,
		};
		return { expected: render(placement, probe, operation), topology: capacity.allowedPodTopologyLabelValues ?? {} };
	};
}

export async function samplePreviewBrowserSources({ slot, app, release, executor, kube, run, runner, runnerEnvironment, browserDeclaration, journal, external }: {
	slot: PreviewInstallationSlot;
	app: string;
	release: Parameters<typeof previewImagePullContext>[1];
	executor: string;
	kube: Kube;
	run: { runId: string; attempt: string };
	runner?: string;
	runnerEnvironment?: string;
	browserDeclaration?: unknown;
	journal: (entry: object) => void;
	external?: {
		execute: (tool: string, args: string[]) => string;
		resolve: typeof resolveSampleAddresses;
		connect: typeof request;
	};
}) {
	const context = await previewImagePullContext(slot, release);
	const { root, selected, sourceSha, lane, environment, digests, prefix, scope } = context;
	const { namespace, cluster } = lane;
	const privateRoot = join(root, ".secrets", selected);
	const read = async (directory: string, file: string) => JSON.parse((await readPreviewInput(directory, file)).toString("utf8"));
	const [identity, certificate, settings, capacity, policyConfig, sampling] = await Promise.all([
		read(privateRoot, "material/installation.json"), read(environment, "certificate.json"),
		read(environment, "template-preflight.json"), read(privateRoot, "config/worker/session-capacity.json"),
		read(privateRoot, "networkpolicy-config.json"), read(environment, "operator/preview-source-sampling.json"),
	]);
	const ingressClass = "new-magic-nginx";
	assert(certificate?.publicOrigin === "https://" + certificate?.ingress?.host &&
		certificate.ingress.className === ingressClass && typeof certificate.ingress.tlsSecret === "string" &&
		!lane.productionHosts.includes(certificate.ingress.host) && identity.namespace === namespace &&
		identity.schemaVersion === 1 && identity.environment === selected && runner && runnerEnvironment === "self-hosted" &&
		identity.namespaceUid && identity.installationId, invalid);
	const revision = deployedPreviewRevision(slot, external?.execute);
	const target = {
		slot: selected, namespace, clusterUid: cluster.kubeSystemUid, namespaceUid: identity.namespaceUid,
		installationId: identity.installationId, origin: certificate.publicOrigin,
		ingressClass, tlsSecret: certificate.ingress.tlsSecret, revision,
	};
	const actual = readPreviewSamplingInstallation(kube, target);
	assert(completedAttempt(actual.installedRun, actual.installedAttempt, external?.execute, selected, true), invalid);
	assert(release.source.releaseRun === sampling.scopeReleaseRun && release.source.attempt === sampling.scopeReleaseAttempt, invalid);
	const named = sampling.claudePaseo === undefined ? undefined : await previewClaudePaseoCandidate({
		schemaVersion: 1, namespace, source: sourceSha, releaseRun: sampling.scopeReleaseRun,
		attempt: sampling.scopeReleaseAttempt, validUntil: sampling.scopeExpiresAt,
		userIds: [sampling.operator], claudePaseo: sampling.claudePaseo,
	}, { ...target, source: sourceSha, releaseRun: release.source.releaseRun, attempt: release.source.attempt,
		imageDigest: digests.get("agent-runtime-claude") });
	const execute = external?.execute ?? ((tool, args) => execFileSync(tool, args, { encoding: "utf8", stdio: "pipe", timeout: 60_000 }));
	if (named) {
		const verifyDeclaration = await previewClaudePaseoDeclarationVerifier();
		verifyDeclaration(browserDeclaration, named.claudePaseo.browserDeclarationSha256);
	}
	const checkInstallation = () => assert(deployedPreviewRevision(slot, external?.execute) === revision &&
		isDeepStrictEqual(readPreviewSamplingInstallation(kube, target), actual), invalid);
	const checkCurrent = () => {
		assert(Number.isSafeInteger(sampling.scopeExpiresAt) && sampling.scopeExpiresAt > Date.now(), invalid);
		checkInstallation();
	};
	validatePreviewCapacity(capacity, settings);
	const tokens = {
		AGENT_INFRA_SOURCE_SHA: sourceSha, AGENT_INFRA_CLUSTER_UID: cluster.kubeSystemUid,
		AGENT_INFRA_NAMESPACE: namespace, AGENT_INFRA_NAMESPACE_UID: identity.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: identity.installationId,
	};
	const rawNetwork = (await readPreviewInput(privateRoot, "config/worker/worker-network.mjs")).toString("utf8");
	const workerNetwork = inlinePreviewWorkerNetwork(projectPreviewPlacementTokens(rawNetwork, tokens), () => capacity);
	const readWorker = () => JSON.parse(kube(["get", "deployment", "agent-infra-worker", "-n", namespace, "-o", "json"]));
	const installedWorker = readWorker();
	const workers = installedWorker.spec?.template?.spec?.containers?.filter((container: any) => container.name === "platform-worker");
	assert(installedWorker.metadata?.uid && installedWorker.metadata.resourceVersion && !installedWorker.metadata.deletionTimestamp &&
		installedWorker.metadata.namespace === namespace && workers?.length === 1, invalid);
	const liveNetwork = projectNamedWorkerNetworkConfigV1(workerNetwork, workers[0], namespace);
	const declaredNetwork = parseNetworkPolicyDeploymentConfigV1(policyConfig);
	const networkSha = networkPolicySpecSha256V1(liveNetwork);
	assert(networkSha === networkPolicySpecSha256V1({ workspaceSnapshotProjection: false, ...declaredNetwork }) &&
		["modelEgress", "dnsEgress", "workspaceSnapshotEgress"].every(key =>
			networkPolicySpecSha256V1(capacity[key] ?? []) === networkPolicySpecSha256V1(liveNetwork.egress[key] ?? [])),
		"PREVIEW_SOURCE_EFFECTIVE_EGRESS_UNCONFIRMED");
	const { egress } = liveNetwork;
	const images = Object.fromEntries(["codex", "claude", "opencode", "pi"].map(id => [id, {
		repository: prefix + "/agent-runtime-" + id, digest: digests.get("agent-runtime-" + id)!,
	}])) as Parameters<typeof previewTemplateBindings>[0]["images"];
	const readRole = async (role: "api" | "worker") =>
		projectPreviewRoleConfiguration((await readPreviewInput(privateRoot, "config/" + role + "/configuration.mjs")).toString("utf8"),
			role, tokens, scope, digests);
	const [api, worker] = await Promise.all([readRole("api"), readRole("worker")]);
	const compute = codexAcsPlacementV1(installedWorker, namespace);
	const bindings = previewTemplateBindings({ api, worker, images, settings, capacity, compute });
	const paseo = previewClaudePaseoBinding(bindings, named?.claudePaseo);
	const templates = bindings.filter(binding => sampling.templates.includes(binding.id))
		.map(binding => binding.id === "claude" && paseo ? paseo : binding);
	assert(templates.length === sampling.templates.length &&
		templates.every(item => item.transport === "paseo-sdk-pod"), invalid);
	assert(execute("git", ["-C", app, "rev-parse", "--verify", "HEAD"]).trim() === sourceSha, invalid);
	const tokenTarget = { run: run.runId, attempt: run.attempt, origin: target.origin, controllerPodUid: "" };
	const placementFor = (template: typeof templates[number]) => ({
		namespace, sourceCommit: sourceSha, templateId: template.id, imageReference: template.image.repository + "@" + template.image.digest,
		imageDigest: template.image.digest, imagePullSecret: lane.images.pullSecret, resources: capacity.resources,
		transport: template.transport!, expectedNodePrefix: settings.expectedNodePrefix,
		placement: settings.placement, allowedPodTopologyLabelValues: capacity.allowedPodTopologyLabelValues, egress,
	});
	const operationFor = (expiresAt: string) => ({
		run: run.runId, attempt: run.attempt, namespaceUid: identity.namespaceUid,
		installationId: identity.installationId, expiresAt,
	});
	const local = JSON.parse(kube(["get", "pods,configmaps,networkpolicies", "-n", namespace,
		"-l", "agent-infra.agora.io/preview-source-sample", "-o", "json"]));
	assert(Array.isArray(local.items), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	checkInstallation();
	if (run.attempt !== "1") {
		if (local.items.length > 0) {
			const previous = new Set(local.items.map((item: any) => item.metadata?.annotations?.["agent-infra.agora.io/source-sample-attempt"]));
			const [attempt] = previous;
			assert(previous.size === 1 && typeof attempt === "string" && /^[1-9]\d{0,8}$/u.test(attempt) &&
				Number(attempt) < Number(run.attempt), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
			const { records, probes } = readPreviewSourceRecovery({ slot: selected, namespace, run: run.runId,
				attempt, executor, sourceSha, origin: target.origin, clusterUid: target.clusterUid,
				namespaceUid: target.namespaceUid, installationId: target.installationId }, kube, external?.execute);
			recoverPreviewSourcePlacement({ resources: local.items, placements: templates.map(placementFor),
				operation: { run: run.runId, attempt, namespaceUid: identity.namespaceUid, installationId: identity.installationId }, sourceCommit: sourceSha, namespace,
				kube, checkCurrent: checkInstallation, journal, records, probes,
			});
		}
		journal({ phase: "sampling-rerun-observed", run: run.runId, attempt: run.attempt });
		throw new Error("PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	}
	checkCurrent();
	assert(local.items.length === 0, "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	requirePreviewSourceAdmission(kube, selected, namespace);
	const addresses = await (external?.resolve ?? resolveSampleAddresses)(target.origin);
	journal({ phase: "sampling-binding", ...target, controllerNamespace: sampling.controllerNamespace,
		scopeExpiresAt: sampling.scopeExpiresAt, scopeReleaseRun: sampling.scopeReleaseRun, scopeReleaseAttempt: sampling.scopeReleaseAttempt,
		operatorIdentity: { subject: sampling.operator, publicKey: sampling.operatorPublicKey, user: sampling.operatorUser },
		...actual, run: run.runId, attempt: run.attempt, executor, sourceSha, runner, instance: hostname(),
		workerNetworkConfigSha256: networkSha, workerUid: installedWorker.metadata.uid,
		...(named && { candidateImageDigest: named.claudePaseo.imageDigest,
			candidateBrowserDeclarationSha256: named.claudePaseo.browserDeclarationSha256 }),
		runnerPool: "agent-infra-deploy", addresses });
	for (const endpoint of addresses) {
		checkCurrent();
		for (const path of [{ kind: "operator" as const, operator: sampling.operator }, { kind: "outside" as const }]) {
			const binding = bindPreviewSourceSample(tokenTarget, { ...path, family: endpoint.family }, new Date(), sampling.scopeExpiresAt, endpoint.address);
			journal({ phase: "sample-challenge", binding });
		}
		const runnerSample = bindPreviewSourceSample(tokenTarget, { kind: "runner", family: endpoint.family }, new Date(), sampling.scopeExpiresAt, endpoint.address);
		journal({ phase: "sample-challenge", binding: runnerSample });
		const probe = { origin: target.origin, token: runnerSample.token, ...endpoint };
		for (const template of templates)
			renderPreviewSourcePlacement(placementFor(template), probe, operationFor(runnerSample.expiresAt));
		const result = await probePreviewPlatformHealth({ ...probe, validUntil: Date.parse(runnerSample.expiresAt) }, external?.connect);
		assert(result.localAddress && isIP(result.localAddress) === endpoint.family, "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
		journal({ phase: "runner-terminal", token: runnerSample.token, family: endpoint.family, ...result });
		for (const template of templates) {
			const sample = bindPreviewSourceSample(tokenTarget,
				{ kind: "sandbox", template: template.id, family: endpoint.family }, new Date(), sampling.scopeExpiresAt, endpoint.address);
			journal({ phase: "sample-challenge", binding: sample });
			samplePreviewPlacement(placementFor(template), { ...probe, token: sample.token },
				operationFor(sample.expiresAt), kube, checkCurrent, journal);
		}
	}
	checkCurrent();
	const readbackWorker = readWorker();
	assert(readbackWorker.metadata?.uid === installedWorker.metadata.uid && readbackWorker.metadata?.resourceVersion === installedWorker.metadata.resourceVersion,
		"PREVIEW_SOURCE_EFFECTIVE_EGRESS_UNCONFIRMED");
	journal({ phase: "sampling-awaiting-controller-reconciliation", run: run.runId, attempt: run.attempt });
	return { namespaceUid: identity.namespaceUid };
}

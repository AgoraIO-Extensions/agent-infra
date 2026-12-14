import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseNetworkPolicyDeploymentConfigV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { deployedPreviewRevision, type PreviewInstallationSlot } from "./preview-installation.ts";
import { recoverPreviewSourcePlacement, renderPreviewSourcePlacement, requirePreviewSourceAdmission, samplePreviewPlacement } from "./preview-source-placement.ts";
import { previewSamplingOrigin, probePreviewPlatformHealth } from "./preview-source-probe.ts";
import { bindPreviewSourceSample } from "./preview-source-sampling.ts";
import { previewImagePullContext, projectPreviewRoleConfiguration, readPreviewInput } from "./preview-render-values.ts";
import { matchesInstalledPreviewSlot, previewSlot } from "./preview-slot.ts";
import { completedAttempt } from "./preview-slot-writer.ts";
import { previewTemplateBindings } from "./preview-template-inputs.ts";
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
	const host = previewSamplingOrigin(input.origin).hostname;
	const ingress = JSON.parse(kube(["get", "ingress", "agent-infra-web", "-n", input.namespace, "-o", "json"]));
	assert(ingress.metadata?.name === "agent-infra-web" && ingress.metadata.namespace === input.namespace &&
		ingress.metadata.uid && ingress.metadata.resourceVersion && !ingress.metadata.deletionTimestamp &&
		ingress.spec?.ingressClassName === input.ingressClass &&
		ingress.spec.rules?.length === 1 && ingress.spec.rules[0]?.host === host &&
		isDeepStrictEqual(ingress.spec.tls, [{ hosts: [host], secretName: input.tlsSecret }]) &&
		ingress.metadata.annotations?.["meta.helm.sh/release-name"] === "agent-infra" &&
		ingress.metadata.annotations?.["meta.helm.sh/release-namespace"] === input.namespace, invalid);
	return {
		installedSourceSha: read("sourceSha"), markerUid: marker.metadata.uid, markerVersion: marker.metadata.resourceVersion,
		installedRun: read("runId"), installedAttempt: read("attempt"),
		ingressUid: ingress.metadata.uid, ingressVersion: ingress.metadata.resourceVersion,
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

export async function samplePreviewBrowserSources({ slot, app, release, executor, kube, run, runner, journal }: {
	slot: PreviewInstallationSlot;
	app: string;
	release: Parameters<typeof previewImagePullContext>[1];
	executor: string;
	kube: Kube;
	run: { runId: string; attempt: string };
	runner?: string;
	journal: (entry: object) => void;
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
		identity.schemaVersion === 1 && identity.environment === selected && runner &&
		identity.namespaceUid && identity.installationId, invalid);
	const revision = deployedPreviewRevision(slot);
	const target = {
		slot: selected, namespace, clusterUid: cluster.kubeSystemUid, namespaceUid: identity.namespaceUid,
		installationId: identity.installationId, origin: certificate.publicOrigin,
		ingressClass, tlsSecret: certificate.ingress.tlsSecret, revision,
	};
	const actual = readPreviewSamplingInstallation(kube, target);
	assert(completedAttempt(actual.installedRun, actual.installedAttempt, undefined, selected, true), invalid);
	const checkCurrent = () => assert(Number.isSafeInteger(sampling.scopeExpiresAt) && sampling.scopeExpiresAt > Date.now() &&
		deployedPreviewRevision(slot) === revision &&
		isDeepStrictEqual(readPreviewSamplingInstallation(kube, target), actual), invalid);
	const egress = parseNetworkPolicyDeploymentConfigV1(policyConfig).egress;
	validatePreviewCapacity(capacity, settings);
	const images = Object.fromEntries(["codex", "claude", "opencode", "pi"].map(id => [id, {
		repository: prefix + "/agent-runtime-" + id, digest: digests.get("agent-runtime-" + id)!,
	}])) as Parameters<typeof previewTemplateBindings>[0]["images"];
	const tokens = {
		AGENT_INFRA_SOURCE_SHA: sourceSha, AGENT_INFRA_CLUSTER_UID: cluster.kubeSystemUid,
		AGENT_INFRA_NAMESPACE: namespace, AGENT_INFRA_NAMESPACE_UID: identity.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: identity.installationId,
	};
	const readRole = async (role: "api" | "worker") =>
		projectPreviewRoleConfiguration((await readPreviewInput(privateRoot, "config/" + role + "/configuration.mjs")).toString("utf8"),
			role, tokens, scope, digests);
	const [api, worker] = await Promise.all([readRole("api"), readRole("worker")]);
	const templates = previewTemplateBindings({ api, worker, images, settings, capacity })
		.filter(binding => sampling.templates.includes(binding.id));
	assert(templates.length === sampling.templates.length &&
		templates.every(item => item.transport === "paseo-sdk-pod"), invalid);
	assert(execFileSync("git", ["-C", app, "rev-parse", "--verify", "HEAD"], { encoding: "utf8", stdio: "pipe" }).trim() === sourceSha, invalid);
	const addresses = await resolveSampleAddresses(target.origin);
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
	checkCurrent();
	requirePreviewSourceAdmission(kube, selected, namespace);
	if (run.attempt !== "1") {
		if (local.items.length > 0) recoverPreviewSourcePlacement({
			resources: local.items, placements: templates.map(placementFor), operation: operationFor(""),
			kube, checkCurrent, journal,
		});
		journal({ phase: "sampling-rerun-observed", run: run.runId, attempt: run.attempt });
		throw new Error("PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	}
	assert(local.items.length === 0, "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	journal({ phase: "sampling-binding", ...target, controllerNamespace: sampling.controllerNamespace,
		...actual, run: run.runId, attempt: run.attempt, executor, sourceSha, runner, instance: hostname(), addresses });
	for (const endpoint of addresses) {
		checkCurrent();
		for (const path of [{ kind: "operator" as const, operator: sampling.operator }, { kind: "outside" as const }]) {
			const binding = bindPreviewSourceSample(tokenTarget, { ...path, family: endpoint.family }, new Date());
			journal({ phase: "sample-challenge", binding });
		}
		const runnerSample = bindPreviewSourceSample(tokenTarget, { kind: "runner", family: endpoint.family }, new Date());
		journal({ phase: "sample-challenge", binding: runnerSample });
		const probe = { origin: target.origin, token: runnerSample.token, ...endpoint };
		for (const template of templates)
			renderPreviewSourcePlacement(placementFor(template), probe, operationFor(runnerSample.expiresAt));
		const result = await probePreviewPlatformHealth(probe);
		journal({ phase: "runner-terminal", token: runnerSample.token, ...result });
		for (const template of templates) {
			const sample = bindPreviewSourceSample(tokenTarget,
				{ kind: "sandbox", template: template.id, family: endpoint.family }, new Date());
			journal({ phase: "sample-challenge", binding: sample });
			samplePreviewPlacement(placementFor(template), { ...probe, token: sample.token },
				operationFor(sample.expiresAt), kube, checkCurrent, journal);
		}
	}
	checkCurrent();
	journal({ phase: "sampling-awaiting-controller-reconciliation", run: run.runId, attempt: run.attempt });
	return { namespaceUid: identity.namespaceUid };
}

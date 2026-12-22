import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";
import type { PilotRelease } from "./pilot-release.ts";
import { previewInputRepositoryHost } from "./preview-input-guards.ts";
import { productionEvaluationReference, readProductionEvaluationInput } from "./production-evaluation-input.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";
import { deriveImageBindings, releaseImageDigests } from "./release-image-bindings.ts";

export const namespace = "agent-infra";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
type Kubectl = (args: string[]) => string;

// Use the same Environment selection as deploy-production for every request,
// including access to the private repository and the evaluation runtime.
export function pilotIdentity(mode: string) {
	assert(mode === "" || mode === "service-account", "PILOT_IDENTITY_INVALID");
	return mode === "service-account" ? productionDeployServiceAccount : undefined;
}

export function checkoutPilotChart(work: string, commit: string, kubectl: Kubectl,
	git: (args: string[], ssh: string) => string) {
	assert(/^[a-f0-9]{40}$/u.test(commit), "PILOT_HELM_COMMIT_INVALID");
	const projection = String.raw`jsonpath={.data.helm-repository}{"\n"}{.data.helm-deploy-key}{"\n"}{.data.known-hosts}{"\n"}{.data.acceptance\.json}`;
	const fields = kubectl(["get", "secret", "production-deployer", "-n", "agent-infra-deployer", "-o", projection])
		.split("\n").map(field => Buffer.from(field, "base64").toString("utf8").trim());
	const [repository, deployKey, knownHosts, acceptance] = fields;
	assert(fields.length === 4 && repository && deployKey && knownHosts && acceptance, "PILOT_HELM_ACCESS_MISSING");
	assert(previewInputRepositoryHost(repository), "PILOT_HELM_ACCESS_INVALID");
	const { relayKey } = JSON.parse(acceptance);
	assert(typeof relayKey === "string" && relayKey.trim(), "PILOT_RELAY_MISSING");
	const relayFile = join(work, "preflight-relay-key");
	const key = join(work, "key");
	const hosts = join(work, "known_hosts");
	writeFileSync(relayFile, relayKey, { mode: 0o600 });
	writeFileSync(key, deployKey + "\n", { mode: 0o600 });
	writeFileSync(hosts, knownHosts + "\n", { mode: 0o600 });
	const ssh = `ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${hosts}" -i "${key}"`;
	const dir = join(work, "helm");
	git(["init", "--quiet", dir], ssh);
	git(["-C", dir, "fetch", "--quiet", "--depth=1", "--no-tags", repository, commit], ssh);
	assert(git(["-C", dir, "rev-parse", "FETCH_HEAD"], ssh).trim() === commit, "PILOT_HELM_COMMIT_MISMATCH");
	// Even a redeploy of the same source must start with no previous measurements.
	git(["-C", dir, "checkout", "--quiet", commit, "--", ...[
		".helmignore", "Chart.yaml", "values.yaml", "values.schema.json", "templates", "files", "scripts",
		"values-prod.yaml", "values-generic-chart-prod.yaml", "environments/prod", ".secrets/prod",
	].map(path => "agent-infra/" + path), ...[
		"release-config", "evidence", "config/api/template-validation-*.json", "config/worker/execution-capacity-profiles.json",
	].map(path => ":(exclude)agent-infra/.secrets/prod/" + path)], ssh);
	return { chart: join(dir, "agent-infra"), relayFile };
}

export function preparePilot(chart: string, release: PilotRelease, kubectl: Kubectl) {
	const lane = json(join(chart, "environments/prod/lane.json"));
	const values = parse(readFileSync(join(chart, "values-prod.yaml"), "utf8"));
	const secrets = join(chart, ".secrets/prod");
	const material = json(join(secrets, "material/installation.json"));
	const { installationId, namespaceUid } = material;
	const prefix: string = lane.images.pullPrefix;
	const host = values.ingress.host;
	assert(lane.environment === "prod" && lane.namespace === namespace && lane.release === "agent-infra" &&
		(lane.helmHistoryNamespace ?? namespace) === namespace &&
		material.environment === "prod" && material.namespace === namespace && installationId && namespaceUid &&
		values.postgres.enabled === true && prefixPattern.test(prefix) && !prefix.startsWith("ghcr.io/") &&
		lane.images.pullSecret, "PILOT_INPUTS_INVALID");
	assert(values.ingress.enabled && host && values.publicOrigin === "https://" + host &&
		lane.productionHosts.includes(host) && values.certificates.some((cert: { secretName: string; dnsNames: string[] }) =>
			cert.secretName === values.ingress.tlsSecret && cert.dnsNames.includes(host)), "PILOT_HOST_INVALID");
	const clusterUid = kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim();
	assert(clusterUid && clusterUid === lane.cluster.kubeSystemUid, "PILOT_CLUSTER_INVALID");
	const { metadata } = JSON.parse(kubectl(["get", "namespace", namespace, "-o", "json"]));
	assert(metadata?.name === namespace && metadata.uid === namespaceUid && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/environment"] === "prod" &&
		metadata.labels["agent-infra.agora.io/bootstrap-id"] === installationId, "PILOT_NAMESPACE_INVALID");
	const context = { sourceCommit: release.source.sha, clusterUid, namespace, namespaceUid, installationId };
	const { templates } = json(join(chart, "environments/prod/template-preflight.json"));
	const codex = templates.codex;
	assert(Object.keys(templates).length === 1 && codex?.modelId && codex.configurationRevision, "PILOT_CODEX_ONLY");
	const reference = productionEvaluationReference(json(join(secrets, "secrets.json")));
	const evaluationRuntime = reference && readProductionEvaluationInput(reference, kubectl).runtime;

	// Bind the reviewed prod configuration to this publication in the temporary
	// checkout, without consulting the historical baseline or release archives.
	const file = join(secrets, "image-bindings.json");
	const pins = deriveImageBindings(readFileSync(file), releaseImageDigests(release.manifests));
	const registry = prefix.split("/")[0]!;
	writeFileSync(file, JSON.stringify({
		...JSON.parse(pins.bytes.toString("utf8")),
		registry: { endpoint: "https://" + registry, imageReferencePrefix: registry },
	}), { mode: 0o600 });
	return { context, prefix, codex, evaluationRuntime };
}

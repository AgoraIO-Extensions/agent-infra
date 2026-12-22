import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { prefixPattern } from "../release/image-mirror.ts";
import type { PilotRelease } from "./pilot-release.ts";
import { previewInputRepositoryHost } from "./preview-input-guards.ts";
import { releaseImageDigests } from "./release-image-bindings.ts";

export const namespace = "agent-infra-pilot";
const deployer = "pilot-deployer";
export const pilotIdentity = `system:serviceaccount:${namespace}:${deployer}`;
const environmentKey = "agent-infra.agora.io/environment";
const ownerKey = "agent-infra.agora.io/bootstrap-id";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
type Kubectl = (args: string[], input?: string) => string;

export function checkoutPilotChart(work: string, commit: string, kubectl: Kubectl,
	git: (args: string[], ssh: string) => string) {
	assert(/^[a-f0-9]{40}$/u.test(commit), "PILOT_HELM_COMMIT_INVALID");
	const {data} = JSON.parse(kubectl(["get", "secret", "pilot-deployer", "-n", "agent-infra-deployer", "-o", "json"]));
	const field = (name: string) => {
		const text = Buffer.from(data[name], "base64").toString("utf8").trim();
		assert(text, "PILOT_HELM_ACCESS_MISSING");
		return text;
	};
	const repository = field("helm-repository");
	assert(previewInputRepositoryHost(repository), "PILOT_HELM_ACCESS_INVALID");
	const key = join(work, "key");
	const hosts = join(work, "known_hosts");
	writeFileSync(key, field("helm-deploy-key") + "\n", { mode: 0o600 });
	writeFileSync(hosts, field("known-hosts") + "\n", { mode: 0o600 });
	const ssh = `ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${hosts}" -i "${key}"`;
	const dir = join(work, "helm");
	git(["init", "--quiet", dir], ssh);
	git(["-C", dir, "fetch", "--quiet", "--depth=1", "--no-tags", repository, commit], ssh);
	assert(git(["-C", dir, "rev-parse", "FETCH_HEAD"], ssh).trim() === commit, "PILOT_HELM_COMMIT_MISMATCH");
	// Only materialize the pilot installation and the chart's own entry points.
	git(["-C", dir, "checkout", "--quiet", commit, "--", ...[
		".helmignore", "Chart.yaml", "values.yaml", "values.schema.json", "templates", "files", "scripts",
		"values-pilot.yaml", "environments/pilot", ".secrets/pilot",
	].map(path => "agent-infra/" + path)], ssh);
	const chart = join(dir, "agent-infra");
	chmodSync(join(chart, ".secrets/pilot/material/relay-key"), 0o600);
	return chart;
}

export function preparePilot(chart: string, release: PilotRelease, kubectl: Kubectl) {
	const lane = json(join(chart, "environments/pilot/lane.json"));
	const values = parse(readFileSync(join(chart, "values-pilot.yaml"), "utf8"));
	const secrets = join(chart, ".secrets/pilot");
	const installation = join(secrets, "material/installation.json");
	const material = json(installation);
	const { installationId } = material;
	const prefix: string = lane.images.pullPrefix;
	const host = values.ingress.host;
	assert(lane.environment === "pilot" && lane.namespace === namespace && lane.release === "agent-infra" &&
		material.environment === "pilot" && material.namespace === namespace && installationId &&
		values.postgres.enabled === true && prefixPattern.test(prefix) && !prefix.startsWith("ghcr.io/") &&
		lane.images.pullSecret && !existsSync(join(secrets, "release-config")), "PILOT_INPUTS_INVALID");
	assert(values.ingress.enabled && host && values.publicOrigin === "https://" + host &&
		lane.productionHosts.length && !lane.productionHosts.includes(host) &&
		values.certificates.length === 1 && values.certificates[0].secretName === values.ingress.tlsSecret &&
		values.certificates[0].dnsNames.length === 1 && values.certificates[0].dnsNames[0] === host, "PILOT_HOST_INVALID");
	const clusterUid = kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim();
	assert(clusterUid && clusterUid === lane.cluster.kubeSystemUid, "PILOT_CLUSTER_INVALID");
	const existing = kubectl(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
	const labels = { [environmentKey]: "pilot", [ownerKey]: installationId };
	assert(existing || !material.namespaceUid, "PILOT_NAMESPACE_INVALID");
	const { metadata } = JSON.parse(existing || kubectl(["create", "-f", "-", "-o", "json"],
		JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels } })));
	assert(metadata.name === namespace && metadata.uid && !metadata.deletionTimestamp &&
		metadata.labels?.[environmentKey] === "pilot" && metadata.labels[ownerKey] === installationId &&
		(!material.namespaceUid || material.namespaceUid === metadata.uid), "PILOT_NAMESPACE_INVALID");
	const context = { sourceCommit: release.source.sha, clusterUid, namespace, namespaceUid: metadata.uid, installationId };
	writeFileSync(installation, JSON.stringify({ ...material, namespaceUid: metadata.uid }));
	const registry = prefix.split("/")[0]!;
	writeFileSync(join(secrets, "image-bindings.json"), JSON.stringify({
		digests: releaseImageDigests(release.manifests), bindings: {api: [], worker: []},
		registry: { endpoint: "https://" + registry, imageReferencePrefix: registry },
	}), {flag: "wx", mode: 0o600});

	const access = {name: deployer, namespace};
	const apiGroup = "rbac.authorization.k8s.io";
	kubectl(["apply", "--server-side", "-n", namespace, "-f", "-"], JSON.stringify({
		apiVersion: "v1", kind: "List", items: [
			{ apiVersion: "v1", kind: "ServiceAccount", metadata: access, automountServiceAccountToken: false },
			{ apiVersion: apiGroup + "/v1", kind: "RoleBinding", metadata: access,
				subjects: [{kind: "ServiceAccount", ...access}], roleRef: {apiGroup, kind: "ClusterRole", name: "agent-infra-pilot-deployer"} },
		],
	}));
	return {context, prefix};
}

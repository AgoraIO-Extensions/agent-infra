import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { stringify } from "yaml";
import {
	matchesDeploymentTemplate,
	publicationChannel,
	publicationMaterial,
	recoverPublicationChannel,
} from "../deploy/ack/publication-channel.ts";

const namespace = "agent-infra";
const origin = "https://agent-infra-template-publication.agent-infra.svc";
const listener = `${readFileSync(
	new URL(
		"../deploy/ack/chart/files/publication-deployer.conf",
		import.meta.url,
	),
	"utf8",
)
	.trimEnd()
	.split("\n")
	.map((line) => `  ${line}`)
	.join("\n")}\n`;
const originalConfig = "http {\n  server { listen 8443 ssl; }\n}\n";
const selector = {
	"app.kubernetes.io/name": "agent-infra",
	"app.kubernetes.io/component": "platform-api",
};

function fixture({ declared = false, rollback = true } = {}) {
	const resource = (kind, name, fields) => ({
		kind,
		metadata: { name, namespace, uid: `${name}-uid`, resourceVersion: "1" },
		...fields,
	});
	const config = declared
		? `${originalConfig.slice(0, -2) + listener}}\n`
		: originalConfig;
	const apiPort = { name: "pub-deploy", containerPort: 8444 };
	const servicePort = {
		name: "deploy-https",
		port: 4443,
		targetPort: apiPort.name,
	};
	const resources = [
		resource("ConfigMap", "agent-infra-publication-proxy", {
			data: { "nginx.conf": config },
		}),
		resource("Deployment", "agent-infra-api", {
			spec: {
				template: {
					spec: {
						containers: [
							{ name: "platform-api", image: "original-api" },
							{
								name: "publication-tls",
								image: "original-nginx",
								ports: [
									{ name: "publication-tls", containerPort: 8443 },
									...(declared ? [apiPort] : []),
								],
							},
						],
					},
				},
			},
		}),
		resource("Service", "agent-infra-template-publication", {
			spec: {
				type: "ClusterIP",
				selector,
				ports: [
					{ name: "https", port: 443, targetPort: "publication-tls" },
					...(declared ? [servicePort] : []),
				],
			},
		}),
	];
	const release = {
		version: 153,
		info: {
			status: "deployed",
			description: rollback ? "Rollback to 152" : "Upgrade complete",
		},
		manifest: resources.map((item) => stringify(item)).join("---\n"),
		policy: {
			enabled: true,
			origin,
			secretRef: { name: "publication-authority", key: "publications.json" },
			clusterTLS: { caConfigMapName: "publication-ca", deployerPort: declared },
		},
	};
	const calls = [];
	const read = (kind, name) =>
		resources.find((item) => item.kind === kind && item.metadata.name === name);
	const cluster = {
		readRelease: () => release,
		get: (kind, name) => structuredClone(read(kind, name)),
		patch(kind, name, patch, dryRun) {
			calls.push(dryRun ? `dry-${kind}` : kind);
			const item = read(kind, name);
			for (const op of patch) {
				if (op.op === "test") {
					const field = op.path.split("/").at(-1);
					assert.equal(
						item.metadata[field],
						op.value,
						"atomic precondition rejected",
					);
				} else if (!dryRun) {
					if (kind === "ConfigMap") item.data["nginx.conf"] = op.value;
					if (kind === "Deployment")
						item.spec.template.spec.containers[1].ports.push(op.value);
					if (kind === "Service") item.spec.ports.push(op.value);
					item.metadata.resourceVersion = String(
						Number(item.metadata.resourceVersion) + 1,
					);
				}
			}
		},
		wait() {
			calls.push("wait");
		},
	};
	return { release, cluster, calls, resources, read };
}

test("a legacy revision requires the existing OIDC staging path and a declared broken listener fails closed", () => {
	const old = fixture({ rollback: false });
	assert.throws(
		() => publicationChannel(old.cluster, old.release, false),
		/UNAVAILABLE/,
	);
	assert.equal(publicationChannel(old.cluster, old.release, true), "legacy");
	const current = fixture({ declared: true });
	assert.equal(
		publicationChannel(current.cluster, current.release, false),
		"tls",
	);
	current.resources[2].spec.ports.pop();
	assert.throws(
		() => publicationChannel(current.cluster, current.release, true),
		/UNAVAILABLE/,
	);
});

test("rollback recovery restores the three fields in order and accepts a repeat readback", () => {
	const f = fixture();
	recoverPublicationChannel(f.cluster, 153);
	assert.doesNotMatch(
		f.cluster.get("ConfigMap", "agent-infra-publication-proxy").data[
			"nginx.conf"
		],
		/session-compute-recovery/,
	);
	assert.deepEqual(f.calls, [
		"dry-ConfigMap",
		"dry-Deployment",
		"dry-Service",
		"ConfigMap",
		"Deployment",
		"wait",
		"Service",
	]);
	assert.equal(publicationChannel(f.cluster, f.release, false), "tls");
	assert.equal(
		f.resources[1].spec.template.spec.containers[1].image,
		"original-nginx",
	);
	f.calls.length = 0;
	recoverPublicationChannel(f.cluster, 153);
	assert.deepEqual(f.calls, []);
});

test("rollback recovery tolerates known Kubernetes defaulted fields", () => {
	const f = fixture();
	f.resources[1].spec.revisionHistoryLimit = 10;
	f.resources[1].spec.template.spec.restartPolicy = "Always";
	f.resources[1].spec.template.spec.dnsPolicy = "ClusterFirst";
	f.resources[1].spec.template.spec.containers[1].imagePullPolicy = "Always";
	f.resources[2].spec.clusterIP = "10.0.0.10";
	f.resources[2].spec.clusterIPs = ["10.0.0.10"];
	f.resources[2].spec.ipFamilies = ["IPv4"];
	f.resources[2].spec.ipFamilyPolicy = "SingleStack";
	f.resources[2].spec.internalTrafficPolicy = "Cluster";
	f.resources[2].spec.sessionAffinity = "None";
	recoverPublicationChannel(f.cluster, 153);
	assert.equal(f.resources[2].spec.ports.length, 2);
});

test("recovery accepts the Kubernetes service account alias and rejects conflicting aliases", () => {
	const expected = fixture().resources[1];
	expected.spec.template.spec.serviceAccountName = "production-worker";
	const actual = structuredClone(expected);
	actual.spec.template.spec.serviceAccount = "production-worker";
	actual.spec.template.spec.schedulerName = "default-scheduler";
	assert.equal(matchesDeploymentTemplate(actual, expected), true);
	actual.spec.template.spec.serviceAccount = "other-worker";
	assert.equal(matchesDeploymentTemplate(actual, expected), false);
});

test("default-like names in arbitrary Pod template mappings remain deployment input", () => {
	const expected = fixture().resources[1];
	const spec = expected.spec.template.spec;
	spec.nodeSelector = { "agora.io/compute": "eci" };
	spec.containers[0].resources = { requests: { cpu: "100m" } };
	expected.spec.template.metadata = { labels: { app: "worker" } };
	for (const mutate of [
		(actual) => {
			actual.spec.template.spec.nodeSelector.schedulerName =
				"default-scheduler";
		},
		(actual) => {
			actual.spec.template.spec.containers[0].resources.requests.priority = 0;
		},
		(actual) => {
			actual.spec.template.metadata.labels.apiVersion = "v1";
		},
	]) {
		const actual = structuredClone(expected);
		mutate(actual);
		assert.equal(matchesDeploymentTemplate(actual, expected), false);
	}
});

test("rollback recovery tolerates the dedicated Helm history owner namespace", () => {
	const f = fixture();
	for (const resource of f.resources) {
		resource.metadata.annotations = {
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": "agent-infra-helm-history",
		};
	}
	recoverPublicationChannel(f.cluster, 153);
	assert.equal(f.resources[2].spec.ports.length, 2);
});

for (const mutate of [
	[
		"sidecar command",
		(f) => {
			f.resources[1].spec.template.spec.containers[1].command = ["drift"];
		},
	],
	[
		"sidecar probe default",
		(f) => {
			f.resources[1].spec.template.spec.containers[1].readinessProbe = {
				failureThreshold: 9,
			};
		},
	],
	[
		"original container port",
		(f) => {
			f.resources[1].spec.template.spec.containers[1].ports = [
				{ name: "publication-tls", containerPort: 8443, hostPort: 9999 },
			];
		},
	],
	[
		"original service port",
		(f) => {
			f.resources[2].spec.ports = [
				{
					name: "https",
					port: 443,
					targetPort: "publication-tls",
					appProtocol: "drift",
				},
			];
		},
	],
	[
		"service selector",
		(f) => {
			f.resources[2].spec.selector = { ...selector, drift: "true" };
		},
	],
	[
		"service affinity config",
		(f) => {
			f.resources[2].spec.sessionAffinityConfig = {
				clientIP: { timeoutSeconds: 999 },
			};
		},
	],
]) {
	test(`rollback recovery rejects ${mutate[0]} drift`, () => {
		const f = fixture();
		mutate[1](f);
		assert.throws(
			() => recoverPublicationChannel(f.cluster, 153),
			/UNAVAILABLE/,
		);
		assert.deepEqual(f.calls, []);
	});
}

for (const field of ["resourceVersion", "uid"]) {
	test(`rollback recovery rejects ${field} changes between dry-run and PATCH`, () => {
		const f = fixture();
		const patch = f.cluster.patch;
		f.cluster.patch = (kind, name, operations, dryRun) => {
			if (!dryRun && kind === "Deployment")
				f.read(kind, name).metadata[field] = "changed";
			patch(kind, name, operations, dryRun);
		};
		assert.throws(
			() => recoverPublicationChannel(f.cluster, 153),
			/atomic precondition rejected/,
		);
		assert.equal(
			f.resources[1].spec.template.spec.containers[1].ports.length,
			1,
		);
		assert.equal(f.resources[2].spec.ports.length, 1);
		assert.throws(
			() => publicationChannel(f.cluster, f.release, false),
			/UNAVAILABLE/,
		);
	});
}

test("material uses only named reads and loads the original Secret on each request", async () => {
	const f = fixture({ declared: true });
	const calls = [];
	let material = "synthetic-only";
	f.cluster.get = (kind, name) => {
		calls.push([kind, name]);
		return kind === "ConfigMap"
			? { data: { "ca.crt": "-----BEGIN CERTIFICATE-----" } }
			: {
					data: {
						"publications.json": Buffer.from(material).toString("base64"),
					},
				};
	};
	const input = publicationMaterial(f.cluster, f.release);
	assert.deepEqual(calls, [["ConfigMap", "publication-ca"]]);
	assert.equal(await input.readAuthority(), "synthetic-only");
	material = "rotated";
	assert.equal(await input.readAuthority(), "rotated");
	assert.deepEqual(
		calls.slice(1),
		Array(2).fill(["Secret", "publication-authority"]),
	);
});

test("#5590 the release reader accepts only a failed --atomic rollback copy of the deployed manifest", async (t) => {
	const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import(
		"node:fs"
	);
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { publicationCluster } = await import(
		"../deploy/ack/publication-channel.ts"
	);
	const dir = mkdtempSync(join(tmpdir(), "publication-release-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "helm"),
		`#!/usr/bin/env bash
case "$5 $6" in
  "status agent-infra") printf '{"version":172,"info":{"status":"failed","description":"Rollback to 170"}}' ;;
  "history agent-infra") printf '[{"revision":170,"status":"deployed"},{"revision":171,"status":"failed"},{"revision":172,"status":"'"$LATEST_STATUS"'"}]' ;;
  "get manifest") [[ "$9" == 171 ]] && echo upgraded || echo "kind: ConfigMap" ;;
  "get values") echo '{}' ;;
  *) exit 9 ;;
esac
`,
	);
	chmodSync(join(dir, "helm"), 0o755);
	const read = (env) => {
		const saved = {
			PATH: process.env.PATH,
			LATEST_STATUS: process.env.LATEST_STATUS,
		};
		Object.assign(process.env, { PATH: `${dir}:${process.env.PATH}`, ...env });
		try {
			return publicationCluster(
				join(dir, "kubeconfig"),
				namespace,
			).readRelease();
		} finally {
			for (const [key, value] of Object.entries(saved))
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
		}
	};
	assert.equal(read({ LATEST_STATUS: "failed" }).version, 172);
	assert.throws(
		() => read({ LATEST_STATUS: "pending-rollback" }),
		/PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE/u,
	);
});

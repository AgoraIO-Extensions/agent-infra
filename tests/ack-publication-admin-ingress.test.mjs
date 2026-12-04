import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const chart =
	process.env.AGENT_INFRA_TEST_PUBLICATION_CHART ??
	resolve(import.meta.dirname, "../deploy/ack/chart");
const host = "ops.example.test";
const api = Buffer.from("export const fixture=true;").toString("base64");
const options = () => ({
	publicOrigin: `https://${host}`,
	ingress: {
		enabled: true,
		className: "private-nginx",
		host,
		tlsSecret: "web-tls",
	},
	configuration: {
		enabled: true,
		api: { "configuration.mjs": api },
		worker: { "configuration.mjs": api },
	},
	automaticTemplatePublication: {
		enabled: true,
		origin: "https://control.example.test",
		secretRef: { name: "publication-authority", key: "bindings" },
	},
	publicationAdminIngress: {
		publicationIds: ["Pi-next"],
		sourceNetwork: { address: "192.0.2.0", prefixLength: 24 },
	},
});

function render(values, overrides = []) {
	return spawnSync(
		"helm",
		[
			"template",
			"ops",
			chart,
			"--kube-version",
			"1.36.1",
			"-f",
			"-",
			...overrides,
		],
		{ input: JSON.stringify(values), encoding: "utf8" },
	);
}

test("the ops CIDR reaches only the two selected browser actions on the existing TLS host", () => {
	const result = render(options());
	assert.equal(result.status, 0, result.stderr);
	const objects = parseAllDocuments(result.stdout).map((d) => d.toJSON());
	const ingress = objects.find(
		(o) =>
			o.kind === "Ingress" &&
			o.metadata.name === "agent-infra-publication-admin",
	);
	assert.ok(ingress);
	assert.equal(ingress.spec.rules[0].host, host);
	assert.equal(ingress.spec.ingressClassName, "private-nginx");
	assert.equal(
		ingress.metadata.annotations[
			"nginx.ingress.kubernetes.io/whitelist-source-range"
		],
		"192.0.2.0/24",
	);
	assert.deepEqual(ingress.spec.tls, [
		{ hosts: [host], secretName: "web-tls" },
	]);
	const paths = ingress.spec.rules[0].http.paths;
	assert.deepEqual(
		paths.map((p) => p.path),
		["prepare-automatic", "revoke-automatic"].map(
			(op) => `/internal/ops/standard-template-releases/Pi-next/${op}`,
		),
	);
	assert.ok(
		paths.every(
			(p) =>
				p.pathType === "Exact" &&
				p.backend.service.name === "agent-infra-web" &&
				p.backend.service.port.number === 8081,
		),
	);
	const web = objects.find(
		(o) => o.kind === "Deployment" && o.metadata.name === "agent-infra-web",
	).spec.template.spec;
	const volume = web.volumes.find((v) => v.name === "publication-admin");
	const config = objects.find(
		(o) => o.kind === "ConfigMap" && o.metadata.name === volume.configMap.name,
	).data["admin.conf"];
	for (const { path } of paths)
		assert.ok(config.includes(`location = ${path} {`));
	assert.ok(config.includes("location / { return 404; }"));
	assert.ok(config.includes("proxy_pass_request_headers off;"));
	assert.doesNotMatch(
		config,
		/worker-ready|status-automatic|activate-automatic|run-automatic/,
	);
});

test("default Web has no approval listener, mount or Ingress", () => {
	const disabled = render({});
	assert.equal(disabled.status, 0, disabled.stderr);
	assert.doesNotMatch(
		disabled.stdout,
		/agent-infra-publication-admin|name: publication, port: 8081|name: nginx-config/,
	);
});

test("pending template preflight removes configured admin access with a null override", () => {
	const result = render(options(), [
		"--set-json",
		'automaticTemplatePublication={"enabled":false}',
		"--set-json",
		"publicationAdminIngress=null",
	]);
	assert.equal(result.status, 0, result.stderr);
	const objects = parseAllDocuments(result.stdout).map((d) => d.toJSON());
	assert.ok(
		objects.every(
			(o) => !o.metadata.name.startsWith("agent-infra-publication-admin"),
		),
	);
	const service = objects.find(
		(o) => o.kind === "Service" && o.metadata.name === "agent-infra-web",
	);
	assert.ok(service.spec.ports.every((p) => p.port !== 8081));
	const web = objects.find(
		(o) => o.kind === "Deployment" && o.metadata.name === "agent-infra-web",
	).spec.template.spec;
	for (const name of ["publication-admin", "nginx-config"]) {
		assert.ok(web.volumes.every((v) => v.name !== name));
		assert.ok(
			web.containers.every((c) => c.volumeMounts.every((v) => v.name !== name)),
		);
	}
});

test("admin access requires existing HTTPS nginx host and a non-global network", () => {
	for (const change of [
		(v) => {
			delete v.publicationAdminIngress.sourceNetwork;
		},
		(v) => {
			v.publicationAdminIngress.sourceNetwork = {
				address: "0.0.0.0",
				prefixLength: 0,
			};
		},
		(v) => {
			v.publicationAdminIngress.sourceNetwork = {
				address: "::",
				prefixLength: 0,
			};
		},
		(v) => {
			v.publicationAdminIngress.sourceNetwork.address = "192.0.2.333";
		},
		(v) => {
			v.publicationAdminIngress.sourceNetwork.prefixLength = 33;
		},
		(v) => {
			v.publicationAdminIngress.publicationIds = ["wrong.id"];
		},
		(v) => {
			v.publicationAdminIngress.publicationIds = [];
		},
		(v) => {
			v.publicationAdminIngress.host = "external.example.test";
		},
		(v) => {
			v.automaticTemplatePublication.enabled = false;
		},
		(v) => {
			v.ingress.enabled = false;
		},
		(v) => {
			v.ingress.className = "alb";
		},
		(v) => {
			v.ingress.tlsSecret = "";
		},
		(v) => {
			v.ingress.host = "";
		},
		(v) => {
			v.ingress.host = "*.example.test";
		},
		(v) => {
			v.publicOrigin = "https://another.example.test";
		},
	]) {
		const values = options();
		change(values);
		assert.notEqual(render(values).status, 0, String(change));
	}
	const v6 = options();
	v6.publicationAdminIngress.sourceNetwork = {
		address: "2001:db8::",
		prefixLength: 64,
	};
	const result = render(v6);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /whitelist-source-range: "2001:db8::\/64"/);
});

function isolatedOptions() {
	const values = options();
	values.publicOrigin = "https://localhost:18451";
	values.ingress = { enabled: false };
	values.publicationAdminIngress = null;
	values.isolatedPublicationAdminId = "codex-recovery-1";
	values.automaticTemplatePublication.origin =
		"https://agent-infra-template-publication.ack-community-m1-4405.svc";
	values.automaticTemplatePublication.clusterTLS = {
		serverSecretName: "ack4405-publication-tls",
		caConfigMapName: "ack4405-publication-ca",
	};
	return values;
}

function renderIsolated(
	values,
	release = "ack4519-d215",
	namespace = "ack-community-m1-4405",
) {
	return spawnSync(
		"helm",
		["template", release, chart, "--namespace", namespace, "-f", "-"],
		{
			input: JSON.stringify(values),
			encoding: "utf8",
		},
	);
}

test("the original localhost login can reach only named approval through a pod loopback listener", () => {
	const result = renderIsolated(isolatedOptions());
	assert.equal(result.status, 0, result.stderr);
	const objects = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	assert.ok(objects.every((o) => o.kind !== "Ingress"));
	const service = objects.find(
		(o) => o.kind === "Service" && o.metadata.name === "agent-infra-web",
	);
	assert.ok(service.spec.ports.every((p) => p.port !== 8081));
	const config = objects.find(
		(o) =>
			o.kind === "ConfigMap" &&
			o.metadata.name.startsWith("agent-infra-publication-admin-"),
	).data["admin.conf"];
	assert.match(config, /listen 127\.0\.0\.1:8081;/);
	assert.match(
		config,
		/if \(\$http_origin != "https:\/\/localhost:18451"\) \{ return 403; \}/,
	);
	assert.match(config, /if \(\$request_method != POST\) \{ return 405; \}/);
	assert.match(
		config,
		/if \(\$request_uri != "\/internal\/ops\/standard-template-releases\/codex-recovery-1\/prepare-automatic"\)/,
	);
	assert.match(config, /location ~\* \^\/internal\/ \{ return 404; \}/);
	assert.match(config, /proxy_pass http:\/\/127\.0\.0\.1:8080;/);
	assert.doesNotMatch(
		config,
		/activate-automatic|worker-ready|X-Platform-Template-Publication/,
	);
});

test("the localhost approval listener is fixed to the original installation and origin", () => {
	assert.notEqual(renderIsolated(isolatedOptions(), "foreign").status, 0);
	assert.notEqual(
		renderIsolated(isolatedOptions(), "ack4519-d215", "agent-infra").status,
		0,
	);
	for (const change of [
		(v) => {
			v.publicOrigin = "https://localhost:18452";
		},
		(v) => {
			v.ingress = options().ingress;
		},
		(v) => {
			v.automaticTemplatePublication.clusterTLS = null;
		},
		(v) => {
			v.isolatedPublicationAdminId = "invalid/id";
		},
	]) {
		const values = isolatedOptions();
		change(values);
		assert.notEqual(renderIsolated(values).status, 0);
	}
});

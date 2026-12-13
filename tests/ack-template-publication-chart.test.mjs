import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseAllDocuments, stringify } from "yaml";
import {
	collectNetworkPolicyObservedV1,
	deriveNetworkPolicyDeploymentConfigV1,
	renderedWorkloadPlacementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	networkPolicyDeploymentConfig,
	workerConfigurationSource,
} from "./support/networkpolicy-evidence.mjs";
import { cluster } from "./support/networkpolicy-probe-cluster.mjs";

const root = resolve(import.meta.dirname, "..");
const chart =
	process.env.AGENT_INFRA_TEST_PUBLICATION_CHART ??
	join(root, "deploy/ack/chart");
const b64 = (value) => Buffer.from(value).toString("base64");
const templateId = "pi";
const publicationId = "release-pi-v2";
const targetImageDigest = "sha256:" + "a".repeat(64);
const catalogRevision = "revision-v2";
const deploymentRef = "installation-test";
const imageReference = `ghcr.io/fixture/agent-runtime-pi@${targetImageDigest}`;
const admissionPolicyRef = "ack-template-policy";
const stagedImageDigest = `sha256:${"b".repeat(64)}`;
const stagedImageReference = `ghcr.io/fixture/agent-runtime-codex@${stagedImageDigest}`;
const binding = {
	schemaVersion: 1,
	publicationId,
	templateId,
	targetImageDigest,
	catalogRevision,
	deploymentRef,
	validationRef: "validation-v2",
	servicePrincipalRef: "template-publication",
	authorizationRevision: "approval-v2",
	expiresAt: "2099-01-01T00:00:00.000Z",
	expectedPreviousPublicationId: null,
	operatorIds: [],
};
const fixture = (origin) => ({
	automaticTemplatePublication: {
		enabled: true,
		origin,
		publicationIds: { pi: publicationId },
		secretRef: { name: "publication-authority", key: "publications.json" },
	},
	configuration: {
		enabled: true,
		api: {
			"configuration.mjs": b64(`
export const apiInput = {
  registry: {admissionPolicyRef: ${JSON.stringify(admissionPolicyRef)}},
  templates: ${JSON.stringify([
		{
			templateId,
			imageDigest: targetImageDigest,
			imageReference,
			configurationRevision: catalogRevision,
		},
		{
			templateId: "codex",
			imageDigest: stagedImageDigest,
			imageReference: stagedImageReference,
			configurationRevision: "revision-v3",
		},
	])},
};
export async function authorizeImage(input) {
  return await authorizeTemplatePublicationImage(input, apiInput) ?? {status: "existing-policy"};
}
`),
			"template-validation-pi.json": b64(
				JSON.stringify({
					schemaVersion: 2,
					candidate: {
						templateId,
						imageDigest: targetImageDigest,
						configurationRevision: catalogRevision,
					},
					adoption: { target: { installationId: deploymentRef } },
				}),
			),
		},
		worker: {
			"configuration.mjs": b64("export const component='worker'"),
			"template-publication.mjs": b64(
				readFileSync(join(chart, "files", "template-publication.mjs")),
			),
		},
	},
});

function render(values) {
	return spawnSync(
		"helm",
		["template", "agent-infra", chart, "--kube-version", "v1.36.1", "-f", "-"],
		{
			input: JSON.stringify(values),
			encoding: "utf8",
		},
	);
}

function publicationNetworkInputs(
	t,
	enabled,
	addition = "",
	networkSource = null,
	workerCompanion = null,
) {
	const dir = mkdtempSync(join(tmpdir(), "acs-publication-network-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const values = fixture("https://control.invalid");
	let selectedCompanion = workerCompanion;
	values.automaticTemplatePublication.enabled = enabled;
	if (!enabled) delete values.configuration.worker["template-publication.mjs"];
	if (enabled && selectedCompanion === null)
		selectedCompanion = readFileSync(
			join(chart, "files", "template-publication.mjs"),
			"utf8",
		);
	if (selectedCompanion)
		values.configuration.worker["template-publication.mjs"] =
			b64(selectedCompanion);
	values.agentWorkloadScheduling = { enabled: true, compute: "acs" };
	values.sessionRuntimeScheduling = { enabled: true, compute: "acs" };
	values.configuration.worker["configuration.mjs"] = b64(
		workerConfigurationSource(networkPolicyDeploymentConfig()).replace(
			"policy: {",
			"policy: { runtimeAuth: {},",
		) + addition,
	);
	if (networkSource)
		values.configuration.worker["worker-network.mjs"] = b64(networkSource);
	const rendered = render(values);
	assert.equal(rendered.status, 0, rendered.stderr);
	const docs = parseAllDocuments(rendered.stdout).map((doc) => doc.toJS());
	const pod = docs.find(
		(doc) =>
			doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
	).spec.template.spec;
	const worker = pod.containers.find((c) => c.name === "platform-worker");
	const volume = pod.volumes.find((v) => v.name === "worker-configuration");
	const secret = docs.find(
		(doc) =>
			doc.kind === "Secret" && doc.metadata.name === volume.secret.secretName,
	);
	const files = {};
	for (const [name, bytes] of Object.entries(secret.data)) {
		files[name] = join(dir, name);
		writeFileSync(files[name], Buffer.from(bytes, "base64"), { mode: 0o600 });
	}
	const bootstrapInputsFile = join(dir, "bootstrap.json");
	writeFileSync(
		bootstrapInputsFile,
		JSON.stringify({
			schemaVersion: 1,
			objects: [{ kind: "Secret", name: secret.metadata.name, files }],
		}),
		{ mode: 0o600 },
	);
	const manifest = () => docs.map((doc) => stringify(doc)).join("---\n");
	const derive = () =>
		deriveNetworkPolicyDeploymentConfigV1({
			bootstrapInputsFile,
			renderedManifest: manifest(),
			namespace: "default",
		});
	return { derive, manifest, files, pod, worker, secret };
}

test("the Worker renders selected App companion bytes only when publication is enabled", async (t) => {
	const name = "template-publication.mjs";
	const bytes = readFileSync(join(chart, "files", name));
	const supplied = Buffer.concat([
		bytes,
		Buffer.from("\n// selected App bytes\n"),
	]);
	const network = workerConfigurationSource(
		networkPolicyDeploymentConfig(),
	).replace("policy: {", "policy: { runtimeAuth: {},");
	const pending = publicationNetworkInputs(t, false, "", network);
	assert.equal(
		pending.worker.volumeMounts.some((mount) => mount.subPath === name),
		false,
	);
	const full = publicationNetworkInputs(t, true, "", network, supplied);
	assert.deepEqual(readFileSync(full.files[name]), supplied);
	const rendered = parseAllDocuments(full.manifest()).map((doc) => doc.toJS());
	const api = rendered.find(
		(item) =>
			item.kind === "Deployment" && item.metadata.name === "agent-infra-api",
	);
	const apiSecret = api.spec.template.spec.volumes.find(
		(volume) => volume.name === "api-configuration",
	).secret.secretName;
	assert.equal(
		rendered.find(
			(item) => item.kind === "Secret" && item.metadata.name === apiSecret,
		).data[name],
		b64(bytes),
	);
});

test("disabled publication leaves a Worker without a selected companion valid", () => {
	const values = fixture("https://control.invalid");
	values.automaticTemplatePublication.enabled = false;
	delete values.configuration.worker["template-publication.mjs"];
	const rendered = render(values);
	assert.equal(rendered.status, 0, rendered.stderr);
});

test("disabled publication drops a supplied Worker companion overlay", () => {
	const values = fixture("https://control.invalid");
	values.automaticTemplatePublication.enabled = false;
	values.configuration.worker["template-publication.mjs"] = b64(
		"selected App companion",
	);
	const rendered = render(values);
	assert.equal(rendered.status, 0, rendered.stderr);
	const docs = parseAllDocuments(rendered.stdout).map((doc) => doc.toJSON());
	const worker = docs.find(
		(doc) =>
			doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
	);
	assert.equal(
		worker.spec.template.spec.containers[0].volumeMounts.some(
			(mount) => mount.subPath === "template-publication.mjs",
		),
		false,
	);
});

test("enabled publication rejects a missing selected App Worker companion", () => {
	const values = fixture("https://control.invalid");
	values.automaticTemplatePublication.enabled = true;
	delete values.configuration.worker["template-publication.mjs"];
	values.agentWorkloadScheduling = { enabled: true, compute: "acs" };
	values.sessionRuntimeScheduling = { enabled: true, compute: "acs" };
	const rendered = render(values);
	assert.notEqual(rendered.status, 0);
	assert.match(rendered.stderr, /selected App Worker companion/u);
});

test("automatic publication preserves the ACS network policy and binds its mounted companion", async (t) => {
	const plain = await publicationNetworkInputs(t, false).derive();
	const active = publicationNetworkInputs(t, true);
	const published = await active.derive();
	assert.deepEqual(published.config, plain.config);
	assert.deepEqual(
		await deriveNetworkPolicyDeploymentConfigV1({
			renderedManifest: active.manifest(),
			namespace: "default",
		}),
		published,
	);
	assert.notEqual(
		published.workerConfigurationSha256,
		plain.workerConfigurationSha256,
	);
	assert.notEqual(
		published.workerConfigurationSha256,
		createHash("sha256")
			.update(readFileSync(active.files["configuration.mjs"]))
			.digest("hex"),
	);
});

test("ACS network preflight rejects a missing, modified or mis-mounted publication companion", async (t) => {
	const companion = "template-publication.mjs";
	for (const variant of ["missing", "modified", "wrong mount"]) {
		await t.test(variant, async (t) => {
			const active = publicationNetworkInputs(t, true);
			if (variant === "missing") {
				delete active.secret.data[companion];
				unlinkSync(active.files[companion]);
			} else if (variant === "modified") {
				const changed =
					readFileSync(active.files[companion], "utf8") +
					"\n// changed chart bytes\n";
				writeFileSync(active.files[companion], changed);
				active.secret.data[companion] = b64(changed);
			} else {
				active.worker.volumeMounts.find(
					(mount) => mount.subPath === companion,
				).name = "template-publication";
			}
			await assert.rejects(
				active.derive(),
				/WORKER_CONFIGURATION_UNVERIFIABLE/,
			);
		});
	}
});

test("the Worker starts only with the same network fields declared to the ACS preflight", async (t) => {
	const source = workerConfigurationSource(
		networkPolicyDeploymentConfig(),
	).replace("policy: {", "policy: { runtimeAuth: {},");
	const original = await publicationNetworkInputs(t, false).derive();
	for (const enabled of [false, true]) {
		const active = publicationNetworkInputs(t, enabled, "", source);
		assert.deepEqual((await active.derive()).config, original.config);
	}
	const run = (dir) =>
		spawnSync(process.execPath, [dir.files["configuration.mjs"]], {
			encoding: "utf8",
			env: {},
		});
	const same = publicationNetworkInputs(t, false, "", source);
	assert.equal(run(same).status, 0);
	const different = publicationNetworkInputs(
		t,
		false,
		"workloadInput.policy.routeNamespace = 'another-namespace';",
		source,
	);
	const refused = run(different);
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /WORKER_NETWORK_CONFIGURATION_MISMATCH/);
	const helper = "worker-network-fields.mjs";
	writeFileSync(
		same.files[helper],
		"export const assertWorkerNetworkFields = () => {};\n",
	);
	same.secret.data[helper] = readFileSync(same.files[helper]).toString(
		"base64",
	);
	await assert.rejects(same.derive(), /WORKER_CONFIGURATION_UNVERIFIABLE/);
});

test("publication may be documented in a Worker configuration but cannot supply its network policy", async (t) => {
	const comment =
		"// Helm supplies automaticTemplatePublications for this installation.";
	const independent = await publicationNetworkInputs(t, true, comment).derive();
	assert.deepEqual(
		independent.config,
		(await publicationNetworkInputs(t, false, comment).derive()).config,
	);
	const dependent = publicationNetworkInputs(
		t,
		true,
		"Object.defineProperty(workloadInput.policy, 'routeNamespace', {get() { return automaticTemplatePublications[0]?.deploymentRef; }});",
	);
	await assert.rejects(dependent.derive(), /WORKER_CONFIGURATION_UNVERIFIABLE/);
});

test("an old ACS publication Worker proves both live subPaths during rollback", async (t) => {
	const old = publicationNetworkInputs(t, true);
	const next = publicationNetworkInputs(t, false);
	const rendered = renderedWorkloadPlacementV1(next.manifest(), "default");
	const world = cluster();
	const pod = {
		kind: "Pod",
		metadata: {
			name: "prior-worker",
			namespace: "default",
			uid: "2dfe74f0-7ebd-4360-9974-96369313ced3",
			creationTimestamp: "2021-01-01T00:00:00Z",
		},
		spec: old.pod,
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "platform-worker",
					containerID: "containerd://prior",
					state: { running: {} },
				},
			],
		},
	};
	world.state.workers = [pod];
	Object.assign(old.secret.metadata, {
		namespace: "default",
		resourceVersion: "51",
		creationTimestamp: "2020-01-01T00:00:00Z",
	});
	const paths = [
		"/app/dist/configuration.mjs",
		"/app/dist/template-publication.mjs",
	];
	const mounted = new Map(
		paths.map((path) => [
			path,
			Buffer.from(old.secret.data[basename(path)], "base64"),
		]),
	);
	const seen = new Set();
	const read = (args) => {
		if (
			args[0] === "get" &&
			args[1] === "secret" &&
			args[2] === old.secret.metadata.name
		)
			return JSON.stringify(old.secret);
		if (args[0] !== "exec") return world.kubectl(args);
		assert.deepEqual(args.slice(0, 6), [
			"exec",
			pod.metadata.name,
			"-c",
			"platform-worker",
			"--",
			"sha256sum",
		]);
		return args
			.slice(6)
			.map((path) => {
				seen.add(path);
				return (
					createHash("sha256").update(mounted.get(path)).digest("hex") +
					"  " +
					path +
					"\n"
				);
			})
			.join("");
	};
	const observe = () =>
		collectNetworkPolicyObservedV1("default", read, rendered, true);
	const sources = observe().workerSources;
	assert.deepEqual(seen, new Set(paths));
	assert.equal(
		sources.get(old.secret.metadata.name).digest,
		(await old.derive()).workerConfigurationSha256,
	);
	for (const path of paths) {
		const original = mounted.get(path);
		mounted.set(path, Buffer.concat([original, Buffer.from("\n")]));
		assert.throws(observe, /ACS_WORKER_MOUNT_UNPROVEN/);
		mounted.set(path, original);
	}
});

test("publication is opt-in and both deployments must use valid pinned catalog inputs", () => {
	const disabled = render({});
	assert.equal(disabled.status, 0, disabled.stderr);
	assert.doesNotMatch(disabled.stdout, /name: template-publication/);
	for (const change of [
		(v) => {
			v.automaticTemplatePublication.origin = "http://control.invalid";
		},
		(v) => {
			v.configuration.enabled = false;
		},
		(v) => {
			v.automaticTemplatePublication.publicationIds.codex = publicationId;
		},
		(v) => {
			delete v.configuration.api["template-validation-pi.json"];
		},
		(v) => {
			v.deploymentRelease = {
				manifests: {
					"templates-amd64": {
						images: { pi: { digest: "sha256:" + "b".repeat(64) } },
					},
				},
			};
		},
	]) {
		const values = fixture("https://control.invalid");
		change(values);
		assert.notEqual(render(values).status, 0);
	}
});

test("v0.1.7 config-only preparation mounts the legacy API on exact pending IDs and leaves the Worker idle", () => {
	const values = fixture("https://control.invalid");
	values.deploymentRelease = {
		version: "v0.1.7",
		source: { sha: "e423c29734e17aad2414c2ed09fba6dc0586ee21" },
	};
	values.files = { enabled: true };
	values.automaticTemplatePublication.publicationIds = {};
	values.automaticTemplatePublication.bootstrapPrepareIds = {
		pi: "pi-next",
		claude: "claude-next",
	};
	const result = render(values);
	assert.equal(result.status, 0, result.stderr);
	const objects = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	function config(component) {
		const spec = objects.find(
			(o) =>
				o.kind === "Deployment" &&
				o.metadata.name === "agent-infra-" + component,
		).spec.template.spec;
		const files = objects.find(
			(o) =>
				o.kind === "Secret" &&
				o.metadata.name ===
					spec.volumes.find((v) => v.name === component + "-configuration")
						.secret.secretName,
		).data;
		return { spec, files };
	}
	const api = config("api");
	assert.equal(
		api.spec.containers
			.find((c) => c.name === "platform-api")
			.env.find((e) => e.name === "PLATFORM_API_DEPLOYMENT_MODULE").value,
		"file:///app/deployment/bootstrap-deployment.mjs",
	);
	assert.match(
		Buffer.from(api.files["bootstrap-deployment.mjs"], "base64").toString(),
		/"claude":"claude-next".*"pi":"pi-next"/,
	);
	assert.ok(api.files["template-publication-bootstrap.mjs"]);
	assert.doesNotMatch(
		Buffer.from(api.files["configuration.mjs"], "base64").toString(),
		/export const automaticTemplatePublication/,
	);
	assert.doesNotMatch(
		Buffer.from(
			config("worker").files["configuration.mjs"],
			"base64",
		).toString(),
		/pi-next|claude-next/,
	);
	for (const change of [
		(v) => (v.deploymentRelease.source.sha = "a".repeat(40)),
		(v) => (v.files.enabled = false),
		(v) => (v.automaticTemplatePublication.publicationIds = { pi: "pi-next" }),
		(v) =>
			(v.automaticTemplatePublication.bootstrapPrepareIds.claude = "pi-next"),
	]) {
		const invalid = structuredClone(values);
		change(invalid);
		assert.notEqual(render(invalid).status, 0);
	}
});

test("the ClusterIP publication listener accepts only service operations and isolates its TLS key", () => {
	const values = fixture(
		"https://agent-infra-template-publication.default.svc",
	);
	values.automaticTemplatePublication.clusterTLS = {
		serverSecretName: "publication-server",
		caConfigMapName: "publication-root",
	};
	const result = render(values);
	assert.equal(result.status, 0, result.stderr);
	const docs = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	const pick = (kind, name) =>
		docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
	const svc = pick("Service", "agent-infra-template-publication");
	assert.equal(svc.spec.type, "ClusterIP");
	assert.deepEqual(svc.spec.ports, [
		{ name: "https", port: 443, targetPort: "publication-tls" },
	]);
	assert.ok(
		pick("Service", "agent-infra-api").spec.ports.some(
			(port) => port.port === 3000,
		),
	);
	const proxy = pick("ConfigMap", "agent-infra-publication-proxy").data[
		"nginx.conf"
	];
	assert.match(proxy, /proxy_pass_request_headers off/);
	assert.doesNotMatch(
		proxy,
		/prepare-automatic|revoke-automatic|[Cc]ookie|[Aa]uthorization/,
	);
	assert.ok(
		docs
			.filter((doc) => doc.kind === "Ingress")
			.every((doc) => !JSON.stringify(doc.spec).includes(svc.metadata.name)),
	);
	for (const role of ["api", "worker"]) {
		const pod = pick("Deployment", "agent-infra-" + role).spec.template.spec;
		assert.equal(
			pod.volumes.find((v) => v.name === "publication-ca").configMap.name,
			"publication-root",
		);
		const consumers = pod.containers.filter((c) =>
			c.volumeMounts?.some((m) => m.name === "publication-server"),
		);
		assert.deepEqual(
			consumers.map((c) => c.name),
			role === "api" ? ["publication-tls"] : [],
		);
		const main = pod.containers.find((c) => c.name === "platform-" + role);
		assert.ok(main.env.some((v) => v.name === "PLATFORM_PUBLICATION_CA_FILE"));
		assert.ok(
			!main.env.some(
				(v) =>
					v.name === "NODE_EXTRA_CA_CERTS" && v.value?.includes("publication"),
			),
		);
	}
	values.automaticTemplatePublication.origin = "https://other.example";
	assert.notEqual(render(values).status, 0);
	delete values.automaticTemplatePublication.clusterTLS;
	const external = render(values);
	assert.equal(external.status, 0, external.stderr);
	assert.doesNotMatch(
		external.stdout,
		/name: publication-tls|PLATFORM_PUBLICATION_CA_FILE/,
	);
});

test("rendered API and Worker modules use the release-pinned binding and signed HTTPS transport", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "publication-chart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			"tls.key",
			"-out",
			"tls.crt",
		],
		{ cwd: dir, stdio: "ignore" },
	);
	const cert = readFileSync(join(dir, "tls.crt"), "utf8");
	const oldCA = process.env.PLATFORM_PUBLICATION_CA_FILE;
	process.env.PLATFORM_PUBLICATION_CA_FILE = join(dir, "tls.crt");
	t.after(() => {
		if (oldCA === undefined) delete process.env.PLATFORM_PUBLICATION_CA_FILE;
		else process.env.PLATFORM_PUBLICATION_CA_FILE = oldCA;
	});

	const events = [];
	let verifier;
	const server = createServer(
		{ cert, key: readFileSync(join(dir, "tls.key")) },
		async (req, res) => {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const identity = await verifier.resolveService(
				new Request(origin + req.url, {
					method: req.method,
					headers: req.headers,
					body: chunks.length ? Buffer.concat(chunks) : undefined,
				}),
			);
			if (identity) events.push(identity);
			res.writeHead(identity ? 200 : 403).end();
		},
	);
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(
		() =>
			new Promise((done) => {
				server.close(done);
				server.closeAllConnections();
			}),
	);
	const origin = "https://127.0.0.1:" + server.address().port;
	const values = fixture(origin);
	const rendered = render(values);
	assert.equal(rendered.status, 0, rendered.stderr);
	const objects = parseAllDocuments(rendered.stdout).map((doc) => doc.toJSON());
	const authorityFile = join(dir, "publications.json");
	const row = (item, keyVersion) => ({
		binding: item,
		keyVersion,
		issuer: "fixture",
		keyBase64: randomBytes(32).toString("base64"),
	});
	const save = (rows) =>
		writeFileSync(
			authorityFile,
			JSON.stringify({ schemaVersion: 1, publications: rows }),
			{ mode: 0o600 },
		);
	const staged = {
		...binding,
		publicationId: "release-codex-v3",
		templateId: "codex",
		catalogRevision: "revision-v3",
		targetImageDigest: stagedImageDigest,
	};
	save([row(binding, "v1"), row(staged, "v1")]);
	const loaded = {};
	for (const component of ["api", "worker"]) {
		const deployment = objects.find(
			(o) =>
				o.kind === "Deployment" &&
				o.metadata.name === "agent-infra-" + component,
		);
		const pod = deployment.spec.template.spec;
		const mounts = pod.containers.filter((c) =>
			c.volumeMounts?.some((m) => m.name === "template-publication"),
		);
		assert.deepEqual(
			mounts.map((c) => c.name),
			["platform-" + component],
		);
		assert.equal(
			pod.volumes.find((v) => v.name === "template-publication").secret
				.defaultMode,
			0o440,
		);
		if (component === "api") {
			assert.deepEqual(
				JSON.parse(
					Buffer.from(
						deployment.metadata.annotations[
							"agent-infra.agora.io/template-publication-config"
						],
						"base64",
					),
				),
				values.automaticTemplatePublication,
			);
		}
		const configSecret = pod.volumes.find(
			(v) => v.name === component + "-configuration",
		).secret.secretName;
		const files = objects.find(
			(o) => o.kind === "Secret" && o.metadata.name === configSecret,
		).data;
		const app = join(dir, component, "app");
		const moduleDir = join(app, component === "api" ? "deployment" : "dist");
		mkdirSync(moduleDir, { recursive: true });
		symlinkSync(
			join(root, "apps/platform-" + component, "node_modules"),
			join(app, "node_modules"),
			"dir",
		);
		for (const [name, bytes] of Object.entries(files)) {
			const text = Buffer.from(bytes, "base64")
				.toString("utf8")
				.replace(
					"/var/run/agent-infra/template-publication/publications.json",
					authorityFile,
				);
			writeFileSync(join(moduleDir, name), text);
		}
		loaded[component] = await import(
			pathToFileURL(join(moduleDir, "configuration.mjs")).href
		);
	}
	const api = loaded.api.automaticTemplatePublication;
	const authorizeImage = loaded.api.authorizeImage;
	const imageRequest = {
		schemaVersion: 1,
		requestId: "request-test",
		traceId: "trace-test",
		subjectRef: `template-publication:${binding.servicePrincipalRef}`,
		agentId: "agent-test",
		imageReference,
		immutableDigest: targetImageDigest,
		usage: "standard-template",
		admissionPolicyRef,
	};
	const decision = await authorizeImage(imageRequest);
	assert.equal(decision.status, "admitted");
	assert.equal(decision.decisionRef, binding.authorizationRevision);
	for (const subjectRef of ["employee-test", `api-subject-${"c".repeat(64)}`]) {
		assert.deepEqual(await authorizeImage({ ...imageRequest, subjectRef }), {
			status: "existing-policy",
		});
	}
	for (const wrong of [
		{ subjectRef: "template-publication:" },
		{ subjectRef: `${imageRequest.subjectRef}-suffix` },
		{ usage: "custom-agent" },
		{ admissionPolicyRef: "other-policy" },
		{ imageReference: imageReference.replace("/fixture/", "/other/") },
		{ imageReference: imageReference.replace("@", ":latest@") },
		{ immutableDigest: stagedImageDigest },
		{
			imageReference: stagedImageReference,
			immutableDigest: stagedImageDigest,
		},
	]) {
		assert.deepEqual(
			await authorizeImage({ ...imageRequest, ...wrong }),
			{
				status: "rejected",
			},
			JSON.stringify(wrong),
		);
	}
	const deniedImage = async () =>
		assert.deepEqual(await authorizeImage(imageRequest), {
			status: "rejected",
		});
	for (const wrong of [
		{ deploymentRef: "other-installation" },
		{ catalogRevision: "other-revision" },
		{ templateId: "codex" },
		{ targetImageDigest: stagedImageDigest },
		{ servicePrincipalRef: "other-subject" },
		{ expiresAt: "2000-01-01T00:00:00.000Z" },
	]) {
		save([row({ ...binding, ...wrong }, "v1"), row(staged, "v1")]);
		await deniedImage();
	}
	save([row(staged, "v1")]);
	await deniedImage();
	save([row(binding, "v1"), row(staged, "v1")]);
	assert.equal((await authorizeImage(imageRequest)).status, "admitted");
	assert.deepEqual(await api.loadBinding(staged.publicationId), staged);
	assert.equal(api.resolveAdministrator, undefined);
	await assert.rejects(
		api.serviceAuthentication.completedStatusReader(publicationId),
	);
	const publisher = row(binding, "v1");
	const reader = {
		principalRef: "read-completion",
		issuer: "fixture",
		keyVersion: "completion-v1",
		keyBase64: randomBytes(32).toString("base64"),
		expiresAt: "2099-02-01T00:00:00.000Z",
	};
	save([{ ...publisher, completedStatusReader: reader }]);
	const receipt =
		await api.serviceAuthentication.completedStatusReader(publicationId);
	assert.equal(receipt.material.principalRef, reader.principalRef);
	assert.ok(
		receipt.material.key.equals(Buffer.from(reader.keyBase64, "base64")),
	);
	for (const bad of [
		{ ...reader, keyBase64: publisher.keyBase64 },
		{ ...reader, expiresAt: "2000-01-01T00:00:00.000Z" },
	]) {
		save([{ ...publisher, completedStatusReader: bad }]);
		await assert.rejects(
			api.serviceAuthentication.completedStatusReader(publicationId),
		);
	}
	save([publisher]);
	const signer = await import(
		pathToFileURL(join(root, "packages/platform-core/dist/index.mjs")).href
	);
	verifier = signer.createTemplatePublicationServiceVerifierV1({
		currentKey: () => api.serviceAuthentication.currentKey(publicationId),
		consumeNonce: async () => true,
	});
	const [worker] = loaded.worker.automaticTemplatePublications;
	const base =
		origin + "/internal/ops/standard-template-releases/" + publicationId + "/";
	const call = (command) =>
		worker.request(
			new Request(base + command, {
				method: "POST",
				body: '{"schemaVersion":1}',
			}),
		);
	assert.equal((await call("worker-ready")).status, 200);
	save([row(binding, "v2")]);
	assert.equal(
		(await worker.request(new Request(base + "status-automatic"))).status,
		200,
	);
	assert.deepEqual(
		events.map((e) => [e.purpose, e.keyVersion]),
		[
			["ready", "v1"],
			["read", "v2"],
		],
	);
	await assert.rejects(call("activate-automatic"));
	await assert.rejects(
		worker.request(
			new Request(base.replace("127.0.0.1", "localhost") + "status-automatic"),
		),
	);
	save([
		row({ ...binding, targetImageDigest: "sha256:" + "b".repeat(64) }, "v3"),
	]);
	await assert.rejects(call("worker-ready"));
	save([row(binding, "v1"), row(binding, "v2")]);
	await assert.rejects(api.loadBinding(publicationId));
	await deniedImage();
	unlinkSync(authorityFile);
	await deniedImage();
	assert.equal(events.length, 2);
	// #5509 workflow Spec §10.3.3: a catalog ID without its own row is bound by the deployment's standing identity.
	const standing = {
		deploymentRef,
		principalRef: "deployment-publisher",
		issuer: "deployment",
		keyVersion: "standing-v1",
		keyBase64: randomBytes(32).toString("base64"),
		authorizationRevision: "deployment-permit-1",
		expiresAt: "2099-03-01T00:00:00.000Z",
	};
	const saveStanding = (deployment, rows = []) =>
		writeFileSync(
			authorityFile,
			JSON.stringify({ schemaVersion: 1, publications: rows, deployment }),
			{ mode: 0o600 },
		);
	const derivedImage = {
		...imageRequest,
		subjectRef: "template-publication:deployment-publisher",
	};
	saveStanding(standing);
	assert.deepEqual(await api.loadBinding(publicationId), {
		schemaVersion: 1,
		publicationId,
		deploymentRef,
		catalogRevision,
		templateId,
		targetImageDigest,
		servicePrincipalRef: "deployment-publisher",
		authorizationRevision: "deployment-permit-1",
		expiresAt: standing.expiresAt,
		authority: "deployment",
	});
	const derivedDecision = await authorizeImage(derivedImage);
	assert.equal(derivedDecision.status, "admitted");
	assert.equal(derivedDecision.decisionRef, "deployment-permit-1");
	assert.equal((await call("worker-ready")).status, 200);
	assert.deepEqual(events.at(-1).principalRef, "deployment-publisher");
	assert.equal(events.at(-1).keyVersion, "standing-v1");
	// Only this Helm revision's catalog derives a binding.
	await assert.rejects(api.loadBinding(staged.publicationId));
	for (const wrong of [
		{ revokedPublicationIds: [publicationId] },
		{ revokedPublicationIds: publicationId },
		{ deploymentRef: "other-installation" },
		{ keyBase64: "short" },
	]) {
		saveStanding({ ...standing, ...wrong });
		await assert.rejects(api.loadBinding(publicationId), JSON.stringify(wrong));
		assert.deepEqual(await authorizeImage(derivedImage), {
			status: "rejected",
		});
	}
	// An explicit row still takes precedence over the standing identity.
	saveStanding(standing, [row(binding, "v1")]);
	assert.deepEqual(await api.loadBinding(publicationId), binding);
	unlinkSync(authorityFile);
});
test("the deployment listener shares the Service and rejects Worker operations", () => {
	const values = fixture(
		"https://agent-infra-template-publication.agent-infra.svc",
	);
	values.workloadNamespace = "agent-infra";
	values.automaticTemplatePublication.clusterTLS = {
		serverSecretName: "publication-server",
		caConfigMapName: "publication-root",
		deployerPort: true,
	};
	const result = render(values);
	assert.equal(result.status, 0, result.stderr);
	const docs = parseAllDocuments(result.stdout).map((doc) => doc.toJSON());
	const svc = docs.find(
		(doc) =>
			doc.kind === "Service" &&
			doc.metadata.name === "agent-infra-template-publication",
	);
	assert.deepEqual(svc.spec.ports, [
		{ name: "https", port: 443, targetPort: "publication-tls" },
		{ name: "deploy-https", port: 4443, targetPort: "pub-deploy" },
	]);
	const proxy = docs.find(
		(doc) =>
			doc.kind === "ConfigMap" &&
			doc.metadata.name === "agent-infra-publication-proxy",
	);
	const deploymentListener =
		proxy.data["nginx.conf"].split("listen 8444 ssl;")[1];
	assert.match(deploymentListener, /status-automatic/);
	assert.match(deploymentListener, /activate-automatic/);
	// #5509: only the deploy executor's listener prepares deployment-derived publications.
	assert.match(deploymentListener, /prepare-automatic/);
	assert.doesNotMatch(
		proxy.data["nginx.conf"].split("listen 8444 ssl;")[0],
		/prepare-automatic/,
	);
	assert.match(deploymentListener, /\$request_method != GET/);
	assert.match(deploymentListener, /\$request_method != POST/);
	assert.doesNotMatch(deploymentListener, /worker-ready|run-automatic/);

	values.workloadNamespace = "agent-infra-preview-p1";
	values.automaticTemplatePublication.origin =
		"https://agent-infra-template-publication.agent-infra-preview-p1.svc";
	assert.notEqual(render(values).status, 0);
});

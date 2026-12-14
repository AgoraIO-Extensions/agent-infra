import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { browserOperatorKeyIdentity } from "../deploy/ack/preview-browser-operator.ts";
import {
	previewCommand,
	savePreviewLog,
} from "../deploy/ack/preview-deploy.ts";
import {
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import {
	recoverPreviewSourcePlacement,
	renderPreviewSourcePlacement,
	samplePreviewPlacement,
} from "../deploy/ack/preview-source-placement.ts";
import { probePreviewPlatformHealth } from "../deploy/ack/preview-source-probe.ts";
import { samplePreviewBrowserSources } from "../deploy/ack/preview-source-run.ts";
import {
	bindPreviewSourceSample,
	initiatePreviewOperatorSample,
	previewSourceChallenges,
	readPreviewSamplingRoute,
	readPreviewSourceRunRecords,
	reconcilePreviewSourceSamples,
	reconcileProtectedPreviewSourceRun,
	verifyDeliveredPreviewSourceChallenge,
} from "../deploy/ack/preview-source-sampling.ts";
import { runtimeTlsFixture } from "./runtime-tls-fixture.ts";
import { publisher } from "./support/preview-input-publisher.mjs";

const imageDigest = `sha256:${"a".repeat(64)}`;
const placement = {
	namespace: "agent-infra-preview-p2",
	sourceCommit: "b".repeat(40),
	templateId: "claude",
	imageReference: `registry.example.test/preview/p2/agent-runtime-claude@${imageDigest}`,
	imageDigest,
	imagePullSecret: "registry-reader",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	transport: "paseo-sdk-pod",
	expectedNodePrefix: "virtual-kubelet-",
	placement: eciPlacementFieldsV1("amd64"),
	egress: {
		nativeEgress: {
			mode: "public-web",
			protectedNetworks: {
				platformDatabase: ["10.10.0.0/24"],
				connectionDatabase: ["10.20.0.0/24"],
				kubernetesApi: ["10.30.0.0/24"],
				sandboxPodNetworks: ["10.40.0.0/24"],
			},
		},
	},
};

const target = {
	run: "123456",
	attempt: "2",
	origin: "https://preview.example.test",
	controllerPodUid: "17507262-f7a1-4519-9138-51fff32d067e",
};
const start = new Date("2026-12-14T12:00:00.000Z");
const observedAt = "2026-12-14T12:00:01.000Z";

test("projects only the fixed probe on the approved candidate image and limits its outbound destination", () => {
	const operation = {
		run: target.run,
		attempt: target.attempt,
		namespaceUid: "target-uid",
		installationId: "install-uid",
		expiresAt: new Date(Date.now() + 100_000).toISOString(),
	};
	const sample = bindPreviewSourceSample(
		target,
		{ kind: "runner", family: 4 },
		start,
	);
	const probe = {
		origin: target.origin,
		token: sample.token,
		family: 4,
		address: "8.8.4.4",
	};
	const { config, pod, policy } = renderPreviewSourcePlacement(
		placement,
		probe,
		operation,
	);
	assert.equal(config.immutable, true);
	assert.equal(pod.spec.automountServiceAccountToken, false);
	assert.equal(pod.spec.initContainers, undefined);
	assert.equal(pod.spec.containers[0].env, undefined);
	assert.equal(pod.spec.containers[0].image, placement.imageReference);
	assert.deepEqual(pod.spec.containers[0].command, [
		"/usr/local/bin/node",
		"/probe/probe.ts",
		"/probe/probe.json",
	]);
	assert.deepEqual(policy.spec.egress, [
		{
			to: [{ ipBlock: { cidr: "8.8.4.4/32" } }],
			ports: [{ port: 443, protocol: "TCP" }],
		},
	]);
	assert.throws(
		() =>
			renderPreviewSourcePlacement(
				placement,
				{ ...probe, address: "10.10.0.5" },
				operation,
			),
		/PREVIEW_SOURCE_PLACEMENT_INVALID/u,
	);
	assert.throws(
		() =>
			renderPreviewSourcePlacement(
				{
					...placement,
					egress: {
						...placement.egress,
						connectionEgress: [
							{ destination: { ip: probe.address }, port: 8443 },
						],
					},
				},
				probe,
				operation,
			),
		/PREVIEW_SOURCE_PLACEMENT_INVALID/u,
	);
	assert.equal(
		renderPreviewSourcePlacement(placement, probe, {
			...operation,
			expiresAt: observedAt,
		}).pod.metadata.name,
		pod.metadata.name,
	);
});

test("persists the intended operation and does not recreate an object after an unknown response", () => {
	const operation = {
		run: target.run,
		attempt: target.attempt,
		namespaceUid: "target-uid",
		installationId: "install-uid",
		expiresAt: new Date(Date.now() + 100_000).toISOString(),
	};
	const sample = bindPreviewSourceSample(
		target,
		{ kind: "runner", family: 4 },
		start,
	);
	const probe = {
		origin: target.origin,
		token: sample.token,
		family: 4,
		address: "8.8.4.4",
	};
	const calls = [];
	const journal = [];
	const kube = (args) => {
		calls.push(args[0]);
		if (args[0] === "create") throw new Error("connection terminated");
		return "";
	};
	assert.throws(
		() =>
			samplePreviewPlacement(
				placement,
				probe,
				operation,
				kube,
				() => {},
				(entry) => journal.push(entry),
			),
		/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
	);
	assert.deepEqual(calls, ["get", "create", "get"]);
	assert.equal(journal[0].phase, "placement-starting");
	assert.equal(journal[0].operation.namespaceUid, "target-uid");
});

function samples() {
	return [
		bindPreviewSourceSample(target, { kind: "runner", family: 4 }, start),
		bindPreviewSourceSample(
			target,
			{ kind: "sandbox", family: 4, template: "claude" },
			start,
		),
		bindPreviewSourceSample(
			target,
			{ kind: "operator", family: 4, operator: "approved-tester" },
			start,
			Number.POSITIVE_INFINITY,
			"192.0.2.3",
		),
		bindPreviewSourceSample(target, { kind: "outside", family: 4 }, start),
	];
}

function fakePlacementKube(fallback) {
	const objects = new Map();
	const requests = [];
	const kindFor = {
		pod: "Pod",
		configmap: "ConfigMap",
		networkpolicy: "NetworkPolicy",
	};
	const kube = (args, raw) => {
		requests.push(args[0]);
		const external = fallback?.(args, raw);
		if (external !== undefined) return external;
		if (args[0] === "create") {
			const resource = JSON.parse(raw);
			if (resource.kind === "NetworkPolicy") delete resource.spec.ingress;
			objects.set(resource.kind, {
				...resource,
				metadata: {
					...resource.metadata,
					uid: "uid-" + resource.kind,
					resourceVersion: "1",
				},
			});
			return JSON.stringify(objects.get(resource.kind));
		}
		if (args[0] === "get" && args[1] === "nodes")
			return JSON.stringify({
				items: [
					{
						metadata: {
							name: "virtual-kubelet-xyz",
							uid: "node-uid",
							labels: {
								type: "virtual-kubelet",
								"kubernetes.io/arch": "amd64",
							},
						},
					},
				],
			});
		if (args[0] === "get" && args[1] === "networkpolicy" && args[2] === "-n") {
			return JSON.stringify({
				items: [...objects.values()].filter(
					(item) => item.kind === "NetworkPolicy",
				),
			});
		}
		if (args[0] === "get")
			return JSON.stringify(objects.get(kindFor[args[1]])) ?? "";
		const pod = objects.get("Pod");
		if (args[0] === "patch") {
			assert.equal(pod.spec.schedulingGates.length, 1);
			assert.equal(JSON.parse(raw)[0].value, "uid-Pod");
			assert.equal(JSON.parse(raw)[1].value, "1");
			pod.spec.schedulingGates = [];
			return "";
		}
		if (args[0] === "wait") {
			assert.equal(pod.spec.schedulingGates.length, 0);
			pod.spec.nodeName = "virtual-kubelet-xyz";
			pod.metadata.resourceVersion = "2";
			pod.metadata.annotations["k8s.aliyun.com/eci-instance-id"] =
				"eci-fixture";
			pod.status = {
				phase: "Succeeded",
				containerStatuses: [
					{ name: "source-sample", imageID: pod.spec.containers[0].image },
				],
			};
			return "";
		}
		if (args[0] === "logs")
			return JSON.stringify({
				status: 200,
				requestedAt: observedAt,
				completedAt: observedAt,
			});
		assert.equal(args[0], "delete");
		const kind = {
			pods: "Pod",
			networkpolicies: "NetworkPolicy",
			configmaps: "ConfigMap",
		}[args[2].split("/").at(-2)];
		const selected = objects.get(kind);
		assert.deepEqual(JSON.parse(raw).preconditions, {
			uid: selected.metadata.uid,
			resourceVersion: selected.metadata.resourceVersion,
		});
		objects.delete(kind);
		return "";
	};
	return { objects, requests, kube };
}

function accessLog(sample, address, route, time) {
	const timestamp = time.toISOString();
	const date =
		timestamp.slice(8, 10) +
		"/" +
		time.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }) +
		"/" +
		timestamp.slice(0, 4) +
		":" +
		timestamp.slice(11, 19) +
		" +0000";
	return `${timestamp} ${address} - - [${date}] "GET ${sample.requestPath} HTTP/2.0" 200 2 "-" "fixture" 64 0.001 [${route.upstream}] [] ${route.addresses[0]} 2 0.001 200 request-abc\n`;
}

function controllerResource(args, startTime) {
	const namespace = "ingress-namespace";
	if (args[1] === "pod")
		return JSON.stringify({
			metadata: {
				name: args[2],
				namespace,
				uid: args[2] + "-uid",
				labels: { "app.kubernetes.io/name": "ingress-nginx" },
			},
			status: {
				containerStatuses: [
					{
						name: "controller",
						ready: true,
						containerID: args[2] + "-container",
						imageID: imageDigest,
						restartCount: 0,
						state: { running: { startedAt: startTime } },
					},
				],
			},
			spec: {
				containers: [
					{
						name: "controller",
						args: ["--configmap=$(POD_NAMESPACE)/controller-cfg"],
					},
				],
			},
		});
	if (args[1] === "ingressclass")
		return JSON.stringify({
			metadata: {
				name: args[2],
				uid: "ingress-class-uid",
				resourceVersion: "1",
			},
			spec: { controller: "k8s.io/ingress-nginx" },
		});
	if (args[1] === "configmap")
		return JSON.stringify({
			kind: "ConfigMap",
			metadata: {
				name: args[2],
				namespace,
				uid: "controller-config",
				resourceVersion: "1",
			},
		});
}

test("creates the guarded candidate, reads its exact running layout and cleans it by UID and version", () => {
	const operation = {
		run: target.run,
		attempt: target.attempt,
		namespaceUid: "target-uid",
		installationId: "install-uid",
		expiresAt: new Date(Date.now() + 100_000).toISOString(),
	};
	const sample = bindPreviewSourceSample(
		target,
		{ kind: "runner", family: 4 },
		start,
	);
	const probe = {
		origin: target.origin,
		token: sample.token,
		family: 4,
		address: "8.8.4.4",
	};
	const { objects, requests, kube } = fakePlacementKube();
	const sequence = [];
	const result = samplePreviewPlacement(
		placement,
		probe,
		operation,
		kube,
		() => {},
		(entry) => sequence.push(entry.phase),
	);
	assert.equal(result.podUid, "uid-Pod");
	assert.equal(result.podResourceVersion, "2");
	assert.equal(result.policyUid, "uid-NetworkPolicy");
	assert.equal(result.imageID, placement.imageReference);
	assert.equal(objects.size, 0);
	assert.ok(requests.indexOf("logs") < requests.indexOf("delete"));
	assert.deepEqual(sequence.slice(-3), [
		"placement-terminal",
		"placement-delete-intent",
		"placement-cleaned",
	]);
});

test("a completed attempt can only clean a gated Pod or a reverified terminal layout with original UIDs", () => {
	const operation = {
		run: target.run,
		attempt: "1",
		namespaceUid: "target-uid",
		installationId: "install-uid",
		expiresAt: new Date(Date.now() + 100_000).toISOString(),
	};
	const sample = bindPreviewSourceSample(
		target,
		{ kind: "sandbox", template: "claude", family: 4 },
		start,
	);
	const probe = {
		origin: target.origin,
		token: sample.token,
		family: 4,
		address: "8.8.4.4",
	};
	for (const state of ["gated", "terminal"]) {
		const { objects, requests, kube } = fakePlacementKube();
		const recorded = [];
		assert.throws(
			() =>
				samplePreviewPlacement(
					placement,
					probe,
					operation,
					kube,
					() => {},
					(entry) => {
						recorded.push(entry);
						if (state === "gated" && entry.kind === "Pod")
							throw new Error("interrupted");
						if (
							state === "terminal" &&
							entry.phase === "placement-delete-intent"
						) {
							const policy = objects.get("NetworkPolicy");
							policy.metadata.resourceVersion = "99";
							policy.spec.egress = [];
						}
					},
				),
			/PREVIEW_SOURCE_OPERATION_UNCONFIRMED|interrupted/u,
		);
		assert.equal(objects.has("NetworkPolicy"), true);
		const recover = (records) =>
			recoverPreviewSourcePlacement({
				resources: [...objects.values()],
				placements: [placement],
				operation: { ...operation, attempt: "2" },
				kube,
				checkCurrent() {},
				journal() {},
				readOriginal: () => records,
			});
		assert.throws(() => recover([]), /PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u);
		if (state === "terminal") {
			assert.throws(
				() => recover(recorded),
				/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
			);
			assert.equal(objects.has("NetworkPolicy"), true);
			continue;
		}
		assert.ok(!requests.includes("patch"));
		const pod = objects.get("Pod");
		pod.metadata.uid = "replacement";
		assert.throws(
			() => recover(recorded),
			/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
		);
		pod.metadata.uid = recorded.find((entry) => entry.kind === "Pod").uid;
		recover(recorded);
		assert.equal(objects.size, 0);
		assert.equal(requests.filter((action) => action === "create").length, 3);
	}
});

test("the protected sampling command uses the original release, real TLS client and candidate writer paths", async (t) => {
	const material = publisher(t, "p2", "sample-browser-source");
	const work = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-sampling-writer-")),
	);
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const write = (path, value) => {
		const file = material.file(path);
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
		return file;
	};
	const repository = "AgoraIO-Extensions/agent-infra";
	const source = placement.sourceCommit;
	const executor = "d".repeat(40);
	const namespace = placement.namespace;
	const registry = "registry.example.test";
	const prefix = registry + "/preview/p2";
	const branch = "main";
	const env = {
		...material.env,
		GITHUB_SHA: executor,
		GITHUB_RUN_ATTEMPT: "1",
	};
	writeFileSync(
		material.event,
		JSON.stringify({
			inputs: {
				command: "sample-browser-source",
				slot: "p2",
				branch,
				source_sha: source,
			},
		}),
	);
	const ids = ["codex", "claude", "opencode", "pi"];
	const imageRoles = {
		"platform-amd64": {
			web: "web",
			platformApi: "platform-api",
			platformWorker: "platform-worker",
			enterpriseDirectorySync: "enterprise-directory-sync",
		},
		"runtime-host": {
			runtimeHost: "agent-runtime-host",
			customBase: "custom-agent-base",
		},
		"templates-amd64": Object.fromEntries(
			ids.map((id) => [id, "agent-runtime-" + id]),
		),
	};
	const release = {
		source: {
			repository,
			sha: source,
			previewSlot: "p2",
			releaseRun: 44,
			attempt: 1,
		},
		manifests: Object.fromEntries(
			Object.entries(imageRoles).map(([name, roles]) => [
				name,
				{
					schemaVersion: 1,
					commitSha: source,
					platform: "linux/amd64",
					images: Object.fromEntries(
						Object.entries(roles).map(([role, image]) => [
							role,
							{
								repository: "ghcr.io/agoraio-extensions/agent-infra/" + image,
								digest: imageDigest,
							},
						]),
					),
				},
			]),
		),
	};
	const nsUid = "33333333-3333-3333-3333-333333333333";
	const clusterUid = "11111111-1111-1111-1111-111111111111";
	const installId = "22222222-2222-2222-2222-222222222222";
	const settings = {
		schemaVersion: 1,
		approvedRelayOrigin: "https://model.invalid",
		expectedNodePrefix: placement.expectedNodePrefix,
		placement: placement.placement,
		templates: Object.fromEntries(
			ids.map((id) => [id, { configurationRevision: "revision-" + id }]),
		),
	};
	const api = ids.map((id) => ({
		templateId: id,
		imageDigest,
		configurationRevision: "revision-" + id,
		modelBinding: {
			templateId: id,
			imageDigest,
			...(id === "claude" ? { transport: "paseo-sdk-pod" } : {}),
		},
	}));
	write("environments/p2/lane.json", {
		environment: "p2",
		namespace,
		release: "agent-infra",
		cluster: { kubeSystemUid: clusterUid },
		productionHosts: [],
		images: {
			pullPrefix: registry + "/project",
			releasePullPrefix: registry + "/project/preview/p2",
			pullSecret: placement.imagePullSecret,
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			repositories: ids.map((id) => "project/agent-runtime-" + id),
		},
	});
	write("environments/p2/certificate.json", {
		publicOrigin: target.origin,
		ingress: {
			host: "preview.example.test",
			className: "new-magic-nginx",
			tlsSecret: "site-tls",
		},
	});
	write("environments/p2/template-preflight.json", settings);
	write("environments/p2/operator/preview-source-sampling.json", {
		operator: operatorIdentity.subject,
		operatorUser: operatorIdentity.user,
		operatorPublicKey: operatorIdentity.publicKey,
		templates: ["claude"],
		controllerNamespace: "ingress-namespace",
	});
	write(".secrets/p2/config/worker/browser-conformance-candidate.json", {
		schemaVersion: 1,
		namespace,
		source,
		validUntil: Date.now() + 300_000,
		releaseRun: release.source.releaseRun,
		attempt: release.source.attempt,
		userIds: [operatorIdentity.subject],
	});
	write(".secrets/p2/material/installation.json", {
		schemaVersion: 1,
		environment: "p2",
		namespace,
		namespaceUid: nsUid,
		installationId: installId,
	});
	write(
		".secrets/p2/config/api/configuration.mjs",
		"export const apiInput=" + JSON.stringify({ templates: api }) + ";",
	);
	write(
		".secrets/p2/config/worker/configuration.mjs",
		"const templateModelBindings=" +
			JSON.stringify(
				ids.map((id) => ({
					templateId: id,
					imageRepository: registry + "/project/preview/p2/agent-runtime-" + id,
					imageDigest,
					...(id === "claude" ? { transport: "paseo-sdk-pod" } : {}),
				})),
			) +
			";",
	);
	write(".secrets/p2/config/worker/session-capacity.json", {
		schemaVersion: 1,
		resourceProfileRef: "approved-capacity",
		storageSize: "8Gi",
		storageClassName: "approved-disks",
		resources: placement.resources,
		modelEgress: [{ destination: { ip: "192.0.2.100" }, port: 443 }],
		dnsEgress: [{ ip: "10.40.0.1" }],
	});
	write(".secrets/p2/networkpolicy-config.json", {
		routeNamespace: "ingress-namespace",
		routeSelector: { app: "ingress" },
		workerSelector: { app: "worker" },
		egress: { ...placement.egress, dnsEgress: [{ ip: "10.40.0.1" }] },
	});
	const commit = material.commit();
	const precheckFile = join(work, "precheck");
	execFileSync(
		process.execPath,
		["deploy/ack/preview-deployment-inputs.ts", "precheck"],
		{ env: { ...env, GITHUB_OUTPUT: precheckFile } },
	);
	const protectedEnv = {
		...env,
		PREVIEW_PRIVATE_SHA: commit,
		PREVIEW_SITE_PRECHECK: readFileSync(precheckFile, "utf8")
			.trim()
			.slice("site_precheck=".length),
	};
	assert.equal(publishInputs(protectedEnv).commit, commit);
	const root = readInputs(work, "offline", commit, protectedEnv, "p2");
	const command = previewCommand(protectedEnv);
	assert.equal(command.command, "sample-browser-source");
	assert.equal(command.sourceSha, source);
	const journal = [];
	const expectedMarker = Object.fromEntries(
		Object.entries({
			state: "deployed",
			namespaceUid: nsUid,
			slot: "p2",
			revision: "12",
			sourceSha: source,
			runId: "41",
			attempt: "1",
		}).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
	);
	const identity = {
		namespace,
		name: "agent-infra-web",
		uid: "route-object",
		resourceVersion: "8",
	};
	const { objects, kube } = fakePlacementKube((args) => {
		const [action, kind, name] = args;
		if (action === "create" && kind === "--dry-run=server")
			throw Object.assign(new Error("denied"), {
				stderr: "P2_SOURCE_SAMPLE_SCOPE",
			});
		if (action === "get" && kind === "namespace")
			return JSON.stringify({
				metadata:
					name === "kube-system"
						? { uid: clusterUid }
						: {
								name: namespace,
								uid: nsUid,
								labels: {
									"agent-infra.agora.io/environment": "p2",
									"agent-infra.agora.io/preview-status": "ready",
									"agent-infra.agora.io/bootstrap-id": installId,
								},
							},
			});
		if (action === "get" && kind === "secret")
			return JSON.stringify({
				metadata: { uid: "marker-id", resourceVersion: "50" },
				data: expectedMarker,
			});
		if (action === "get" && kind === "pods,configmaps,networkpolicies")
			return JSON.stringify({ items: [] });
		if (action === "get" && kind === "ingress")
			return JSON.stringify({
				items: [
					{
						metadata: {
							...identity,
							annotations: {
								"meta.helm.sh/release-name": "agent-infra",
								"meta.helm.sh/release-namespace": namespace,
							},
						},
						spec: {
							ingressClassName: "new-magic-nginx",
							tls: [
								{ hosts: ["preview.example.test"], secretName: "site-tls" },
							],
							rules: [
								{
									host: "preview.example.test",
									http: {
										paths: [
											{
												path: "/",
												pathType: "Prefix",
												backend: {
													service: {
														name: "agent-infra-web",
														port: { number: 8080 },
													},
												},
											},
										],
									},
								},
							],
						},
					},
				],
			});
		if (action === "get" && kind === "service")
			return JSON.stringify({
				metadata: identity,
				spec: {
					type: "ClusterIP",
					ports: [{ name: "http", port: 8080, protocol: "TCP" }],
				},
			});
		if (action === "get" && kind === "endpoints")
			return JSON.stringify({
				metadata: identity,
				subsets: [
					{
						ports: [{ name: "http", protocol: "TCP", port: 8080 }],
						addresses: [
							{
								ip: "10.5.0.1",
								targetRef: { kind: "Pod", namespace, uid: "web-pod-uid" },
							},
						],
					},
				],
			});
		if (action === "logs") {
			const now = new Date().toISOString();
			return JSON.stringify({
				status: 200,
				requestedAt: now,
				completedAt: now,
			});
		}
	});
	const tls = await runtimeTlsFixture({ dnsNames: ["preview.example.test"] });
	t.after(tls.cleanup);
	const requestPaths = [];
	const server = createServer(
		{ cert: tls.cert, key: tls.key },
		(incoming, outgoing) => {
			requestPaths.push(incoming.url);
			outgoing.end("discard this response");
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const result = await samplePreviewBrowserSources({
		slot: { laneRoot: root, id: command.slot, kubeconfig: "offline" },
		app: root,
		release,
		executor,
		kube,
		run: { runId: "42", attempt: "1" },
		runner: "approved-runner",
		runnerEnvironment: "self-hosted",
		journal: (row) => journal.push(row),
		external: {
			execute(tool) {
				if (tool === "git") return source;
				if (tool === "helm")
					return JSON.stringify([
						{
							namespace,
							name: "agent-infra",
							revision: "12",
							status: "deployed",
						},
					]);
				assert.equal(tool, "gh");
				return JSON.stringify({
					status: "completed",
					id: 41,
					run_attempt: 1,
					repository: { full_name: repository },
					head_repository: { full_name: repository },
					path: ".github/workflows/deploy-preview.yml",
					event: "workflow_dispatch",
					head_branch: "main",
					conclusion: "success",
					display_title: "deploy-preview | p2 | deploy",
				});
			},
			resolve: async () => [{ family: 4, address: "8.8.4.4" }],
			connect: (options, receive) =>
				request(
					{
						...options,
						port: server.address().port,
						ca: tls.ca,
						lookup: (_host, _opts, done) => done(null, "127.0.0.1", 4),
					},
					receive,
				),
		},
	});
	assert.equal(result.namespaceUid, nsUid);
	assert.equal(objects.size, 0);
	assert.deepEqual(requestPaths, [
		journal.find((row) => row.binding?.kind === "runner").binding.requestPath,
	]);
	const terminal = journal.find((row) => row.phase === "placement-terminal");
	assert.equal(terminal.status, "Succeeded");
	assert.equal(
		terminal.imageID,
		registry + "/project/preview/p2/agent-runtime-claude@" + imageDigest,
	);
	assert.equal(
		journal.at(-1).phase,
		"sampling-awaiting-controller-reconciliation",
	);
	const journalFile = join(work, "sampling.log");
	writeFileSync(
		journalFile,
		journal.map((row) => JSON.stringify(row)).join("\n") + "\n",
		{ mode: 0o600 },
	);
	const retained = [];
	assert.equal(
		savePreviewLog(
			journalFile,
			"42",
			"1",
			(body) => retained.push(JSON.parse(body)),
			"p2",
		),
		1,
	);
	assert.equal(retained[0].metadata.name, "preview-log-42-1-1");
	assert.equal(retained[0].immutable, true);
	const now = new Date();
	const initial = new Date(now.getTime() - 300_000).toISOString();
	const names = ["controller-1", "controller-2"];
	const sampling = journal
		.filter((row) => row.phase === "sample-challenge")
		.map((row) => row.binding);
	const route = journal.find((row) => row.phase === "sampling-binding").route;
	const logRows = sampling.map((sample, index) =>
		accessLog(sample, `192.0.2.${index + 1}`, route, now),
	);
	let replay = false;
	let restart = false;
	let missingStart = false;
	const leadIn = `${new Date(now.getTime() - 2000).toISOString()} controller active\n`;
	const reader = (args) => {
		if (["ingress", "service", "endpoints"].includes(args[1]))
			return kube(args);
		if (args[1] === "secret")
			return JSON.stringify({
				...retained[0],
				metadata: { ...retained[0].metadata, uid: "journal-uid" },
			});
		if (args[1] === "pods")
			return JSON.stringify({
				items: names.map((name) => ({ metadata: { name } })),
			});
		if (args[0] === "logs")
			return (
				(missingStart ? "" : leadIn) +
				(args[1] === names[1] ? logRows.join("") : replay ? logRows[0] : "")
			);
		return controllerResource(
			args,
			restart && args[2] === names[1]
				? new Date(now.getTime() + 1).toISOString()
				: initial,
		);
	};
	const records = readPreviewSourceRunRecords("p2", "42", "1", reader, 1);
	const challenge = previewSourceChallenges(
		"p2",
		"42",
		"1",
		records,
		now.getTime(),
	);
	const bytes = Buffer.from(JSON.stringify(challenge));
	const digest = createHash("sha256").update(bytes).digest("hex");
	assert.deepEqual(
		verifyDeliveredPreviewSourceChallenge(
			bytes,
			"p2",
			"42",
			"1",
			digest,
			now.getTime(),
		),
		challenge,
	);
	assert.throws(
		() =>
			verifyDeliveredPreviewSourceChallenge(
				Buffer.from(
					JSON.stringify({
						...challenge,
						origin: "https://other.example.test",
					}),
				),
				"p2",
				"42",
				"1",
				digest,
				now.getTime(),
			),
		/PREVIEW_SOURCE_BINDING_INVALID/u,
	);
	assert.throws(
		() =>
			verifyDeliveredPreviewSourceChallenge(
				bytes,
				"p2",
				"42",
				"1",
				digest,
				challenge.scopeExpiresAt,
			),
		/PREVIEW_SOURCE_BINDING_INVALID/u,
	);
	const operator = await initiatePreviewOperatorSample({
		slot: "p2",
		sample: challenge.samples.find((item) => item.kind === "operator"),
		address: "8.8.4.4",
		user: operatorIdentity.user,
		key: Buffer.from(keys.privateKey),
		probe: (input) =>
			probePreviewPlatformHealth(input, (options, receive) =>
				request(
					{
						...options,
						ca: tls.ca,
						port: server.address().port,
						lookup: (_host, _opts, done) => done(null, "127.0.0.1", 4),
					},
					receive,
				),
			),
	});
	const reconcile = () =>
		reconcileProtectedPreviewSourceRun({
			slot: "p2",
			run: "42",
			attempt: "1",
			logParts: 1,
			operator: [operator],
			pod: names[0],
			now: new Date(),
			kube: reader,
		});
	const receipt = reconcile();
	assert.deepEqual(
		receipt.observations.map((row) => row.controllerPodUid),
		sampling.map(() => "controller-2-uid"),
	);
	assert.equal(
		receipt.observations.find((row) => row.kind === "sandbox").template,
		"claude",
	);
	assert.equal(
		receipt.observations.find((row) => row.kind === "outside").address,
		"192.0.2.2/32",
	);
	replay = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_MATCH_INVALID/u);
	replay = false;
	missingStart = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_INVALID/u);
	missingStart = false;
	restart = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_INVALID/u);
});

function log(samples, addresses) {
	return (
		samples
			.map((sample, index) =>
				JSON.stringify({
					host: "preview.example.test",
					request: `GET ${sample.requestPath} HTTP/1.1`,
					status: 200,
					time: observedAt,
					remote_addr: addresses[index],
				}),
			)
			.join("\n") + "\n"
	);
}

const keys = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const operatorIdentity = {
	subject: "approved-tester",
	publicKey: keys.publicKey,
	user: browserOperatorKeyIdentity("p2", keys.publicKey),
};
async function input(samples, bytes) {
	return {
		target,
		samples,
		controller: { uid: target.controllerPodUid, truncated: false, bytes },
		now: new Date(observedAt),
		operator: {
			identity: operatorIdentity,
			initiations: [
				await initiatePreviewOperatorSample({
					slot: "p2",
					user: operatorIdentity.user,
					key: Buffer.from(keys.privateKey),
					sample: samples[2],
					address: "192.0.2.3",
					now: () => start.getTime(),
					probe: async () => ({
						requestedAt: observedAt,
						completedAt: observedAt,
						status: 200,
					}),
				}),
			],
		},
	};
}

test("reads immutable original writer and controller evidence through the existing Kubernetes reader", async () => {
	const requests = samples();
	const addresses = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"];
	const namespace = "agent-infra-preview-p2";
	const namespaceUid = "actual-namespace-internal-id";
	const ingressClass = "new-magic-nginx";
	const tlsSecret = "web-tls";
	const routeOptions = {
		origin: target.origin,
		namespace,
		ingressClass,
		tlsSecret,
	};
	const routeMetadata = (uid) => ({
		uid,
		resourceVersion: "90",
		namespace,
		name: "agent-infra-web",
	});
	const ingress = {
		metadata: {
			...routeMetadata("ingress-uid"),
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": namespace,
			},
		},
		spec: {
			ingressClassName: ingressClass,
			tls: [{ hosts: ["preview.example.test"], secretName: tlsSecret }],
			rules: [
				{
					host: "preview.example.test",
					http: {
						paths: [
							{
								path: "/",
								pathType: "Prefix",
								backend: {
									service: { name: "agent-infra-web", port: { number: 8080 } },
								},
							},
						],
					},
				},
			],
		},
	};
	let aliased = false;
	let endpointAddress = "10.5.0.1";
	const routeRead = (args) => {
		if (args[1] === "ingress")
			return JSON.stringify({
				items: [
					ingress,
					...(aliased
						? [
								{
									metadata: { ...routeMetadata("alias"), name: "alias" },
									spec: ingress.spec,
								},
							]
						: []),
				],
			});
		if (args[1] === "service")
			return JSON.stringify({
				metadata: routeMetadata("service-uid"),
				spec: {
					type: "ClusterIP",
					ports: [{ name: "http", protocol: "TCP", port: 8080 }],
				},
			});
		return JSON.stringify({
			metadata: routeMetadata("endpoints-uid"),
			subsets: [
				{
					ports: [{ name: "http", protocol: "TCP", port: 8080 }],
					addresses: [
						{
							ip: endpointAddress,
							targetRef: { kind: "Pod", namespace, uid: "endpoint-pod-uid" },
						},
					],
				},
			],
		});
	};
	const route = readPreviewSamplingRoute(routeRead, routeOptions);
	const protectedReceipt = [
		{
			phase: "sampling-binding",
			...target,
			namespace,
			namespaceUid,
			installationId: "installation-id",
			controllerNamespace: "ingress-namespace",
			scopeExpiresAt: start.getTime() + 15 * 60_000,
			scopeReleaseRun: 44,
			scopeReleaseAttempt: 1,
			operatorIdentity,
			ingressClass,
			tlsSecret,
			route,
		},
		...requests.map((binding) => ({ phase: "sample-challenge", binding })),
		{ phase: "runner-terminal", token: requests[0].token, status: 200 },
		{
			phase: "placement-terminal",
			token: requests[1].token,
			status: "Succeeded",
			template: "claude",
			name: "sample",
		},
		{ phase: "placement-cleaned", name: "sample" },
		{
			phase: "sampling-awaiting-controller-reconciliation",
			run: target.run,
			attempt: target.attempt,
		},
	]
		.map((row) => JSON.stringify(row))
		.join("\n");
	const row = (
		address,
		requestPath,
		upstream,
		upstreamAddress = "10.5.0.1:8080",
		referer = "-",
	) =>
		`2026-12-14T12:00:01.010000001Z ${address} - - [14/Dec/2026:12:00:01 +0000] "GET ${requestPath} HTTP/2.0" 200 2 "${referer}" "runner" 64 0.001 [${upstream}] [] ${upstreamAddress} 2 0.001 200 request-abc\n`;
	const nginxLogs = () =>
		requests
			.map((item, index) =>
				row(addresses[index], item.requestPath, route.upstream),
			)
			.join("");
	let controllerLogs =
		nginxLogs() +
		row(
			"192.0.2.9",
			"/favicon.ico",
			route.upstream,
			undefined,
			requests[2].requestPath,
		);
	const requestArgs = [];
	const kube = (args) => {
		requestArgs.push(args);
		if (["ingress", "service", "endpoints"].includes(args[1]))
			return routeRead(args);
		if (args[1] === "secret")
			return JSON.stringify({
				kind: "Secret",
				immutable: true,
				metadata: {
					name: args[2],
					namespace: namespace + "-logs",
					uid: "receipt-uid",
					labels: { "agent-infra.agora.io/preview-log": "p2" },
				},
				data: {
					"output.log.gz": gzipSync(protectedReceipt).toString("base64"),
				},
			});
		if (args[1] === "pods")
			return JSON.stringify({
				items: [{ metadata: { name: "controller-1" } }],
			});
		if (args[1] === "pod")
			return JSON.stringify({
				metadata: {
					name: "controller-1",
					namespace: "ingress-namespace",
					uid: target.controllerPodUid,
					labels: { "app.kubernetes.io/name": "ingress-nginx" },
				},
				status: {
					containerStatuses: [
						{
							name: "controller",
							ready: true,
							containerID: "live-container",
							imageID: imageDigest,
							restartCount: 0,
							state: { running: { startedAt: "2026-12-14T11:59:00.000Z" } },
						},
					],
				},
				spec: {
					containers: [
						{
							name: "controller",
							args: ["--configmap=$(POD_NAMESPACE)/controller-cfg"],
						},
					],
				},
			});
		if (args[1] === "ingressclass")
			return JSON.stringify({
				metadata: {
					name: ingressClass,
					uid: "ingress-class-uid",
					resourceVersion: "1",
				},
				spec: { controller: "k8s.io/ingress-nginx" },
			});
		if (args[1] === "configmap")
			return JSON.stringify({
				kind: "ConfigMap",
				metadata: {
					name: "controller-cfg",
					namespace: "ingress-namespace",
					uid: "controller-config",
					resourceVersion: "1",
				},
			});
		assert.equal(args[0], "logs");
		assert.ok(args.includes("--limit-bytes=524289"));
		assert.ok(args.includes("--since-time=2026-12-14T11:59:00.000Z"));
		return `2026-12-14T11:59:59.000Z controller active\n${controllerLogs}`;
	};
	const operator = (await input(requests, controllerLogs)).operator.initiations;
	const reconcile = () =>
		reconcileProtectedPreviewSourceRun({
			slot: "p2",
			run: target.run,
			attempt: target.attempt,
			logParts: 1,
			pod: "controller-1",
			now: new Date("2026-12-14T12:00:02.000Z"),
			kube,
			operator,
		});
	const receipt = reconcile();
	assert.equal(
		receipt.observations.find((entry) => entry.kind === "sandbox").address,
		"192.0.2.2/32",
	);
	assert.equal(receipt.runnerPlacement.state, "unconfirmed");
	assert.deepEqual(requestArgs.filter((args) => args[0] === "logs").length, 1);
	aliased = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_ROUTE_INVALID/u);
	aliased = false;
	endpointAddress = "10.5.0.2";
	assert.throws(reconcile, /PREVIEW_SOURCE_ROUTE_INVALID/u);
	endpointAddress = "10.5.0.1";
	controllerLogs = nginxLogs().replace("10.5.0.1:8080", "10.25.0.1:8080");
	assert.throws(reconcile, /PREVIEW_SOURCE_ROUTE_INVALID/u);
	controllerLogs =
		nginxLogs() + row("192.0.2.9", requests[0].requestPath, "other-route");
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_MATCH_INVALID/u);
});

test("matches only controller request lines and returns exact source addresses", async () => {
	const requests = samples();
	const addresses = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"];
	assert.equal(new Set(requests.map((request) => request.token)).size, 4);
	const other = JSON.stringify({
		host: "preview.example.test",
		request: "GET /favicon.ico HTTP/1.1",
		referer: requests[2].requestPath,
	});
	const receipt = reconcilePreviewSourceSamples(
		await input(requests, log(requests, addresses) + other + "\n"),
	);
	assert.deepEqual(receipt.sandboxCidrs, ["192.0.2.2/32"]);
	assert.deepEqual(receipt.operatorCidrs, ["192.0.2.1/32", "192.0.2.3/32"]);
});

test("rejects duplicate, shared SNAT, truncated and misattributed operator observations", async () => {
	const requests = samples();
	const bytes = log(requests, [
		"192.0.2.1",
		"192.0.2.2",
		"192.0.2.3",
		"192.0.2.4",
	]);
	const duplicate = await input(requests, bytes + bytes);
	assert.throws(
		() => reconcilePreviewSourceSamples(duplicate),
		/PREVIEW_SOURCE_LOG_MATCH_INVALID/u,
	);
	const shared = await input(
		requests,
		log(requests, ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.2"]),
	);
	assert.throws(
		() => reconcilePreviewSourceSamples(shared),
		/PREVIEW_SOURCE_SHARED_ADDRESS/u,
	);
	const truncated = await input(requests, bytes);
	truncated.controller.truncated = true;
	assert.throws(
		() => reconcilePreviewSourceSamples(truncated),
		/PREVIEW_SOURCE_LOG_INVALID/u,
	);
	const delegated = await input(requests, bytes);
	delegated.operator.initiations[0].subject = "delegate";
	assert.throws(
		() => reconcilePreviewSourceSamples(delegated),
		/PREVIEW_SOURCE_OPERATOR_INVALID/u,
	);
	const wrongTime = await input(requests, bytes);
	wrongTime.operator.initiations[0].requestedAt = "2026-12-14T12:00:01.020Z";
	assert.throws(
		() => reconcilePreviewSourceSamples(wrongTime),
		/PREVIEW_SOURCE_OPERATOR_INVALID/u,
	);
});

test("the health probe uses the real TLS and hostname checks and never follows redirects", async (t) => {
	const tls = await runtimeTlsFixture({ dnsNames: ["preview.example.test"] });
	t.after(tls.cleanup);
	let status = 200;
	const received = [];
	const server = createServer(
		{ key: tls.key, cert: tls.cert },
		(incoming, response) => {
			received.push([
				incoming.method,
				incoming.url,
				incoming.headers.authorization,
			]);
			response.writeHead(
				status,
				status === 302 ? { Location: "https://unapproved.example.test" } : {},
			);
			response.end("body ignored");
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const bound = bindPreviewSourceSample(
		target,
		{ kind: "runner", family: 4 },
		start,
	);
	const input = {
		origin: bound.origin,
		token: bound.token,
		family: 4,
		address: "127.0.0.1",
	};
	const transport = (options, receive) =>
		request({ ...options, port: server.address().port, ca: tls.ca }, receive);
	assert.equal(
		(await probePreviewPlatformHealth(input, transport)).status,
		200,
	);
	assert.deepEqual(received, [["GET", bound.requestPath, undefined]]);
	status = 302;
	await assert.rejects(
		probePreviewPlatformHealth(input, transport),
		/PREVIEW_SOURCE_HTTPS_FAILED/u,
	);
	assert.equal(received.length, 2);
	await assert.rejects(
		probePreviewPlatformHealth(
			{ ...input, origin: "https://wrong.example.test" },
			transport,
		),
	);
	assert.equal(received.length, 2);
});

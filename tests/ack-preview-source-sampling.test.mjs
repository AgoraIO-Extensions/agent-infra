import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createSecureContext } from "node:tls";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	eciPlacementFieldsV1,
	projectNamedWorkerNetworkConfigV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import { browserOperatorKeyIdentity } from "../deploy/ack/preview-browser-operator.ts";
import { deployPreview } from "../deploy/ack/preview-deploy.ts";
import { publishInputs } from "../deploy/ack/preview-deployment-inputs.ts";
import {
	recoverPreviewSourcePlacement,
	renderPreviewSourcePlacement,
	samplePreviewPlacement,
} from "../deploy/ack/preview-source-placement.ts";
import { probePreviewPlatformHealth } from "../deploy/ack/preview-source-probe.ts";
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
import { BrowserCapabilityDeclarationV1Schema } from "../packages/contracts/src/runtime/browser-capability.ts";
import { networkPolicySpecSha256V1 } from "../packages/platform-core/src/workload-network-policy.ts";
import { runtimeTlsFixture } from "./runtime-tls-fixture.ts";
import { publisher } from "./support/preview-input-publisher.mjs";
import {
	digestOf,
	main as executor,
	sha as publishedSource,
	fixture as releaseFixture,
} from "./support/preview-release-fixture.mjs";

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
		if (args[0] === "get") {
			const object = objects.get(kindFor[args[1]]);
			if (object?.metadata.name !== args[2]) return "";
			if (object?.kind !== "Pod") return JSON.stringify(object) ?? "";
			const reordered = structuredClone(object);
			reordered.spec.tolerations = reordered.spec.tolerations.map((entry) =>
				Object.fromEntries(
					Object.entries(entry).sort(([first], [second]) =>
						first.localeCompare(second),
					),
				),
			);
			return JSON.stringify(reordered);
		}
		const pod = objects.get("Pod");
		if (args[0] === "patch") {
			assert.equal(pod.spec.schedulingGates.length, 1);
			const patchFile = args
				.find((arg) => arg.startsWith("--patch-file="))
				.split("=")[1];
			assert.deepEqual(
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"-e",
							'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))',
							patchFile,
						],
						{ input: raw, stdio: ["pipe", "pipe", "pipe"] },
					),
				),
				[
					{ op: "test", path: "/metadata/uid", value: "uid-Pod" },
					{ op: "test", path: "/metadata/resourceVersion", value: "1" },
					{ op: "remove", path: "/spec/schedulingGates/0" },
				],
			);
			if (process.env.PREVIEW_TEST_KUBECTL) {
				const path = join(dirname(patchFile), "fixture-pod.json");
				writeFileSync(path, JSON.stringify(pod));
				const output = execFileSync(
					process.env.PREVIEW_TEST_KUBECTL,
					[
						"patch",
						"--local",
						"-f",
						path,
						"--type=json",
						"--patch-file=" + patchFile,
						"-o",
						"json",
					],
					{ input: raw, stdio: ["pipe", "pipe", "pipe"] },
				);
				assert.deepEqual(JSON.parse(output).spec.schedulingGates, []);
			}
			pod.spec.schedulingGates = [];
			pod.metadata.resourceVersion = "2";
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

test("a failed patch and a drifted release readback both stop candidate sampling", () => {
	for (const drift of ["error-after-write", "unreleased", "replacement"]) {
		const { objects, requests, kube } = fakePlacementKube((args) => {
			if (args[0] !== "patch") return;
			const pod = objects.get("Pod");
			if (drift === "unreleased") return "";
			pod.spec.schedulingGates = [];
			pod.metadata.resourceVersion = "2";
			if (drift === "error-after-write") throw new Error("patch response lost");
			pod.metadata.uid = "replacement";
			return "";
		});
		assert.throws(
			() =>
				samplePreviewPlacement(
					placement,
					{
						origin: target.origin,
						token: "fixture",
						family: 4,
						address: "8.8.4.4",
					},
					{
						run: target.run,
						attempt: "1",
						namespaceUid: "target-uid",
						installationId: "install-uid",
						expiresAt: new Date(Date.now() + 100_000).toISOString(),
					},
					kube,
					() => {},
					() => {},
				),
			/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
		);
		assert.equal(objects.size, 3);
		assert.ok(requests.includes("patch"));
		assert.ok(
			!requests.some((action) => ["wait", "logs", "delete"].includes(action)),
		);
	}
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
	for (const state of [
		"gated",
		"first-read",
		"release-intent",
		"terminal",
		"terminal-drift",
	]) {
		let lookupFailed = false;
		const { objects, requests, kube } = fakePlacementKube((args) => {
			if (
				state === "first-read" &&
				!lookupFailed &&
				args[0] === "get" &&
				args[1] === "pod" &&
				objects.has("Pod")
			) {
				lookupFailed = true;
				throw new Error("transient GET failure");
			}
		});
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
							state === "release-intent" &&
							entry.phase === "placement-release-intent"
						)
							throw new Error("interrupted");
						if (
							state.startsWith("terminal") &&
							entry.phase === "placement-delete-intent"
						) {
							if (state === "terminal") throw new Error("interrupted");
							const policy = objects.get("NetworkPolicy");
							policy.metadata.resourceVersion = "99";
							policy.spec.egress = [];
						}
					},
				),
			/PREVIEW_SOURCE_OPERATION_UNCONFIRMED|interrupted|transient GET failure/u,
		);
		assert.equal(objects.has("NetworkPolicy"), true);
		const recover = (records) =>
			recoverPreviewSourcePlacement({
				resources: [...objects.values()],
				placements: [placement],
				operation: {
					run: operation.run,
					attempt: operation.attempt,
					namespaceUid: operation.namespaceUid,
					installationId: operation.installationId,
				},
				sourceCommit: placement.sourceCommit,
				namespace: placement.namespace,
				kube,
				checkCurrent() {},
				journal() {},
				records,
				probes: new Map([
					[
						records.find((entry) => entry.phase === "placement-starting")?.name,
						probe,
					],
				]),
			});
		assert.throws(() => recover([]), /PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u);
		if (state === "terminal-drift") {
			assert.throws(
				() => recover(recorded),
				/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
			);
			assert.equal(objects.has("NetworkPolicy"), true);
			continue;
		}
		assert.equal(requests.includes("patch"), state === "terminal");
		const pod = objects.get("Pod");
		assert.deepEqual(
			recorded.find((entry) => entry.kind === "Pod"),
			{
				phase: "placement-object",
				name: pod.metadata.name,
				kind: "Pod",
				uid: "uid-Pod",
				resourceVersion: "1",
			},
		);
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

function contradictoryPlacementRecords() {
	const releaseIntent = (rows) =>
		rows.find((row) => row.phase === "placement-release-intent");
	const alternatePlacement = (rows) => {
		const start = rows.find((row) => row.phase === "placement-starting");
		const { namespaceUid, installationId, run, attempt } = start.operation;
		const template = start.template === "claude" ? "opencode" : "claude";
		const digest = createHash("sha256")
			.update(
				JSON.stringify({
					namespaceUid,
					installationId,
					run,
					attempt,
					template,
					family: start.family,
				}),
			)
			.digest("hex");
		return {
			...start,
			template,
			name: `preview-source-${digest.slice(0, 32)}`,
		};
	};
	return [
		[
			"release intent for the same Pod UID and RV under a different valid name",
			(rows) => [
				...rows,
				{ ...releaseIntent(rows), name: alternatePlacement(rows).name },
			],
		],
		[
			"release intent for the same Pod UID and another RV under a different valid name",
			(rows) => [
				...rows,
				{
					...releaseIntent(rows),
					name: alternatePlacement(rows).name,
					resourceVersion: "999",
				},
			],
		],
		[
			"orphaned placement record with an unrelated UID",
			(rows) => [
				...rows,
				{
					phase: "placement-object",
					name: alternatePlacement(rows).name,
					kind: "ConfigMap",
					uid: "orphan-fixture",
					resourceVersion: "1",
				},
			],
		],
		[
			"two valid starts claim one resource UID",
			(rows) => {
				const start = alternatePlacement(rows);
				const prior = rows.find(
					(row) => row.binding?.token === start.token,
				).binding;
				const binding = {
					...prior,
					template: start.template,
					token: "c".repeat(64),
					requestPath: `/healthz?preview_source_probe=${"c".repeat(64)}`,
				};
				return [
					...rows,
					{ phase: "sample-challenge", binding },
					{ ...start, token: binding.token },
					{
						phase: "placement-object",
						name: start.name,
						kind: "ConfigMap",
						uid: releaseIntent(rows).uid,
						resourceVersion: releaseIntent(rows).resourceVersion,
					},
				];
			},
		],
		[
			"repeated release intent under the original name",
			(rows) => [...rows, releaseIntent(rows)],
		],
		[
			"two kinds claim one resource UID under the original name",
			(rows) =>
				rows.map((row) =>
					row.phase === "placement-object" && row.kind === "ConfigMap"
						? { ...row, uid: releaseIntent(rows).uid }
						: row,
				),
		],
	];
}

test("the protected cleanup CLI uses the ended frozen attempt and resumes an interrupted delete", async (t) => {
	const command = "cleanup-browser-source";
	const material = publisher(t, "p2", command);
	const namespace = placement.namespace;
	const registryPrefix = "registry.example.test/preview/p2";
	const worker = {
		metadata: { namespace, uid: "original-worker" },
		spec: {
			template: {
				spec: {
					containers: [{ name: "platform-worker" }],
				},
			},
		},
	};
	const workerNetwork = `export const workloadInput = { policy: ${JSON.stringify(
		{
			workerSelector: { app: "worker" },
			routeNamespace: "ingress-namespace",
			routeSelector: { app: "ingress" },
			nativeEgress: placement.egress.nativeEgress,
		},
	)} };`;
	const projected = projectNamedWorkerNetworkConfigV1(
		workerNetwork,
		{ name: "platform-worker" },
		namespace,
	);
	const candidate = {
		namespace,
		sourceCommit: placement.sourceCommit,
		templateId: "claude",
		imageReference: registryPrefix + "/agent-runtime-claude@" + imageDigest,
		imageDigest,
		imagePullSecret: placement.imagePullSecret,
		resources: placement.resources,
		transport: "paseo-sdk-pod",
		expectedNodePrefix: placement.expectedNodePrefix,
		placement: placement.placement,
		allowedPodTopologyLabelValues: undefined,
		egress: projected.egress,
	};
	const clusterUid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
	const namespaceUid = "12345678-1234-1234-1234-123456789abc";
	const installationId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
	const operation = {
		run: "41",
		attempt: "1",
		namespaceUid,
		installationId,
		expiresAt: new Date(Date.now() + 90_000).toISOString(),
	};
	const historicalExecutor = "d".repeat(40);
	const binding = bindPreviewSourceSample(
		{ ...target, run: operation.run, attempt: operation.attempt },
		{ kind: "sandbox", template: "claude", family: 4 },
		new Date(),
		Date.parse(operation.expiresAt),
		"8.8.4.4",
	);
	const probe = {
		origin: target.origin,
		token: binding.token,
		family: 4,
		address: "8.8.4.4",
	};
	const history = {
		status: "completed",
		conclusion: "failure",
		id: 41,
		run_attempt: 1,
		head_sha: historicalExecutor,
		repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		head_repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		path: ".github/workflows/deploy-preview.yml",
		event: "workflow_dispatch",
		head_branch: "main",
		display_title: "deploy-preview | p2 | sample-browser-source",
	};
	const records = [
		{
			phase: "sampling-binding",
			slot: "p2",
			namespace,
			clusterUid,
			namespaceUid,
			installationId,
			run: operation.run,
			attempt: operation.attempt,
			executor: historicalExecutor,
			sourceSha: placement.sourceCommit,
			origin: target.origin,
			addresses: [{ family: 4, address: probe.address }],
			workerUid: worker.metadata.uid,
			workerNetworkConfigSha256: networkPolicySpecSha256V1(projected),
		},
		{ phase: "sample-challenge", binding },
	];
	const original = fakePlacementKube();
	assert.throws(
		() =>
			samplePreviewPlacement(
				candidate,
				probe,
				operation,
				original.kube,
				() => {},
				(entry) => {
					records.push(entry);
					if (entry.phase === "placement-release-intent")
						throw Error("fixture interruption");
				},
			),
		/fixture interruption/u,
	);

	writeFileSync(
		material.file(".secrets/p2/material/installation.json"),
		JSON.stringify({
			schemaVersion: 1,
			environment: "p2",
			namespace,
			namespaceUid,
			installationId,
		}),
	);
	const lane = material.file("environments/p2/lane.json");
	writeFileSync(
		lane,
		JSON.stringify({
			...JSON.parse(readFileSync(lane)),
			release: "agent-infra",
			images: {
				releasePullPrefix: registryPrefix,
				pullSecret: candidate.imagePullSecret,
			},
		}),
	);
	for (const [name, content] of [
		[
			"environments/p2/template-preflight.json",
			JSON.stringify({
				placement: candidate.placement,
				expectedNodePrefix: candidate.expectedNodePrefix,
			}),
		],
		[
			".secrets/p2/config/worker/session-capacity.json",
			JSON.stringify({ resources: candidate.resources }),
		],
		[".secrets/p2/config/worker/worker-network.mjs", workerNetwork],
	]) {
		const path = material.file(name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	}
	material.commit();
	writeFileSync(
		material.event,
		JSON.stringify({
			inputs: { command, slot: "p2", original_sampling_attempt: "41/1" },
		}),
	);
	const env = {
		...material.env,
		GITHUB_SHA: executor,
		RUNNER_ENVIRONMENT: "self-hosted",
		GH_TOKEN: "fixture",
	};
	const bin = env.PATH.split(":")[0];
	const fixture = join(material.dir, "cleanup-fixture.json");
	const observed = join(material.dir, "cleanup-requests");
	const receipts = join(material.dir, "cleanup-receipts");
	const install = (name, body) =>
		writeFileSync(join(bin, name), "#!" + process.execPath + "\n" + body, {
			mode: 0o700,
		});
	install(
		"gh",
		String.raw`
		const fs = require("node:fs");
		const args = process.argv.slice(2);
		if (args[1] === "repos/AgoraIO-Extensions/agent-infra/git/commits/" + ${JSON.stringify(historicalExecutor)}) {
			return process.stdout.write(JSON.stringify({sha: ${JSON.stringify(historicalExecutor)}, tree: {sha: "e".repeat(40)}}));
		}
		require("node:assert/strict").deepEqual(args, ["api", "--hostname", "github.com",
			"repos/AgoraIO-Extensions/agent-infra/actions/runs/41/attempts/1"]);
		fs.appendFileSync(${JSON.stringify(observed)}, "original-attempt\n");
		process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(fixture)})).history));
	`,
	);
	install("pnpm", "process.exit(0)");
	const publisherGit = readFileSync(join(bin, "git"), "utf8");
	install("publisher-git", publisherGit.slice(publisherGit.indexOf("\n") + 1));
	install(
		"git",
		String.raw`
		const args = process.argv.slice(2);
		if (!process.cwd().endsWith("/original-executor")) {
			const run = require("node:child_process").spawnSync(${JSON.stringify(join(bin, "publisher-git"))}, args, {stdio:"inherit"});
			process.exit(run.status ?? 1);
		}
		if (args[0] === "rev-parse") return process.stdout.write(${JSON.stringify(historicalExecutor)});
		if (args[0] === "checkout") require("node:fs").symlinkSync(${JSON.stringify(join(process.cwd(), "deploy"))}, "deploy");
	`,
	);
	const materialKubectl = readFileSync(join(bin, "kubectl"), "utf8");
	install(
		"material-kubectl",
		materialKubectl.slice(materialKubectl.indexOf("\n") + 1),
	);
	install(
		"kubectl",
		String.raw`
		const fs = require("node:fs"), assert = require("node:assert/strict");
		const filename = ${JSON.stringify(fixture)};
		const args = process.argv.slice(2);
		if (args.includes("p2-input-source") || args.includes("p2-deploy-input")) {
			const run = require("node:child_process").spawnSync(${JSON.stringify(join(bin, "material-kubectl"))}, args, {stdio:"inherit"});
			process.exit(run.status ?? 1);
		}
		const state = JSON.parse(fs.readFileSync(filename));
		const [action, kind, name] = args.slice(3);
		const output = value => process.stdout.write(JSON.stringify(value));
		const note = value => fs.appendFileSync(${JSON.stringify(observed)}, value + "\n");
		note([action, kind, name].join(" "));
		if (action === "auth") return process.stdout.write("yes");
		if (action === "create") {
			const saved = JSON.parse(fs.readFileSync(0));
			assert.equal(saved.kind, "Secret");
			assert.equal(saved.metadata.namespace, ${JSON.stringify(namespace + "-logs")});
			if (saved.metadata.name === "preview-log-41-1-6") {
				note("checkpoint");
				assert.ok(!state.checkpoint);
				state.checkpoint = {...saved, metadata: {...saved.metadata, uid: "checkpoint-log"}};
				fs.writeFileSync(filename, JSON.stringify(state));
			}
			return fs.appendFileSync(${JSON.stringify(receipts)}, JSON.stringify(saved) + "\n");
		}
		if (action === "get") {
			if (state.failPodRead && kind === "pod") process.exit(1);
			if (kind === "namespace" && name === "kube-system") return process.stdout.write(${JSON.stringify(clusterUid)});
			if (kind === "namespace" && name === ${JSON.stringify(namespace)}) return output({metadata: {
				name, uid: ${JSON.stringify(namespaceUid)}, labels: {
					"agent-infra.agora.io/environment": "p2", "agent-infra.agora.io/preview-status": "ready",
					"agent-infra.agora.io/bootstrap-id": ${JSON.stringify(installationId)}
				}}});
			if (kind === "secret") {
				assert.match(name, /^preview-log-41-1-[1-6]$/);
				assert.ok(args.includes(${JSON.stringify(namespace + "-logs")}));
				if (state.log.metadata.name === name) output(state.log);
				if (state.checkpoint?.metadata.name === name) output(state.checkpoint);
				return;
			}
			if (kind === "deployment" && name === "agent-infra-worker") return output(${JSON.stringify(worker)});
			if (kind === "pods,configmaps,networkpolicies") return output({items:Object.values(state.objects)});
			if (kind === "networkpolicy" && name === "-n") return output({items:[state.objects.NetworkPolicy].filter(Boolean)});
			const object = Object.values(state.objects).find(item => item.kind.toLowerCase() === kind && item.metadata.name === name);
			if (object) output(object);
			return;
		}
		assert.equal(action, "delete");
		assert.equal(kind, "--raw");
		const item = {pods:"Pod", configmaps:"ConfigMap", networkpolicies:"NetworkPolicy"}[name.split("/").at(-2)];
		const current = state.objects[item];
		assert.equal(name.split("/").at(-1), current.metadata.name);
		assert.deepEqual(JSON.parse(fs.readFileSync(0)).preconditions, {
			uid: current.metadata.uid, resourceVersion: current.metadata.resourceVersion
		});
		if (item === state.interruptAt) process.exit(1);
		if (item === state.conflictAt) {
			current.metadata.resourceVersion = "999";
			fs.writeFileSync(filename, JSON.stringify(state));
			process.exit(1);
		}
		delete state.objects[item];
		if (item === state.unconfirmedAt) state.failPodRead = true;
		fs.writeFileSync(filename, JSON.stringify(state));
		if (item === state.unconfirmedAt || item === state.loseReplyAt) process.exit(1);
	`,
	);
	const { commit } = publishInputs(env);
	const archive = JSON.parse(readFileSync(material.secretFile)).data[
		"inputs.gz"
	];
	assert.deepEqual(
		Object.keys(JSON.parse(gunzipSync(Buffer.from(archive, "base64")))).sort(),
		[
			".secrets/p2/config/worker/session-capacity.json",
			".secrets/p2/config/worker/worker-network.mjs",
			".secrets/p2/material/installation.json",
			"environments/p2/lane.json",
			"environments/p2/template-preflight.json",
		],
	);
	const run = (attempt) =>
		spawnSync(process.execPath, ["deploy/ack/preview-deploy.ts"], {
			env: { ...env, PREVIEW_PRIVATE_SHA: commit, GITHUB_RUN_ATTEMPT: attempt },
			encoding: "utf8",
		});
	const state = (alterRecords = (rows) => rows) => ({
		objects: Object.fromEntries(structuredClone([...original.objects])),
		history: { ...history },
		log: {
			kind: "Secret",
			immutable: true,
			metadata: {
				name: "preview-log-41-1-1",
				namespace: namespace + "-logs",
				uid: "protected-log",
				labels: { "agent-infra.agora.io/preview-log": "p2" },
			},
			data: {
				"output.log.gz": gzipSync(
					"sample-browser-source p2\n" +
						alterRecords(structuredClone(records))
							.map((row) => JSON.stringify(row))
							.join("\n") +
						"\n",
				).toString("base64"),
			},
		},
	});
	const assertRejected = (name, rejected) => {
		writeFileSync(fixture, JSON.stringify(rejected));
		writeFileSync(observed, "");
		const result = run("2");
		assert.equal(result.status, 1, name + " " + result.stdout);
		assert.doesNotMatch(readFileSync(observed, "utf8"), /^delete /mu, name);
	};
	const active = state();
	active.history.status = "in_progress";
	assertRejected("active original attempt", active);
	const changedExecutor = state();
	changedExecutor.history.head_sha = executor;
	assertRejected("other frozen executor", changedExecutor);
	for (const [label, mutate] of contradictoryPlacementRecords()) {
		assertRejected(label, state(mutate));
	}

	assertRejected(
		"missing placement log",
		state((rows) => rows.filter((row) => row.phase !== "placement-starting")),
	);
	const wrongAddress = (rows) => {
		rows.find((row) => row.phase === "sample-challenge").binding.address =
			"8.8.8.8";
		rows[0].addresses = [{ family: 4, address: "8.8.8.8" }];
		return rows;
	};
	const withoutConfig = state(wrongAddress);
	delete withoutConfig.objects.ConfigMap;
	assertRejected(
		"different challenge address with the original policy still present",
		withoutConfig,
	);
	for (const [label, mutate] of [
		["different challenge address", wrongAddress],
		[
			"challenge recorded after release intent",
			(rows) => [
				...rows.filter((row) => row.phase !== "sample-challenge"),
				rows.find((row) => row.phase === "sample-challenge"),
			],
		],
		[
			"ready with a release intent but no terminal outcome",
			(rows) => [
				...rows,
				{
					phase: "sampling-awaiting-controller-reconciliation",
					run: operation.run,
					attempt: operation.attempt,
				},
			],
		],
	]) {
		assertRejected(label, state(mutate));
	}

	for (const [label, mutate] of [
		[
			"UID",
			(objects) => {
				objects.Pod.metadata.uid = "replacement";
			},
		],
		[
			"RV",
			(objects) => {
				objects.Pod.metadata.resourceVersion = "2";
			},
		],
		[
			"name",
			(objects) => {
				objects.ConfigMap.metadata.name = "preview-source-" + "f".repeat(32);
			},
		],
		[
			"source",
			(objects) => {
				objects.Pod.metadata.annotations[
					"agent-infra.agora.io/source-sample-source"
				] = executor;
			},
		],
		[
			"run",
			(objects) => {
				objects.Pod.metadata.annotations[
					"agent-infra.agora.io/source-sample-run"
				] = "40";
			},
		],
		[
			"attempt",
			(objects) => {
				objects.Pod.metadata.annotations[
					"agent-infra.agora.io/source-sample-attempt"
				] = "2";
			},
		],
		[
			"installation",
			(objects) => {
				objects.Pod.metadata.annotations[
					"agent-infra.agora.io/source-sample-installation-id"
				] = "foreign";
			},
		],
		[
			"namespace",
			(objects) => {
				objects.Pod.metadata.namespace = "foreign";
			},
		],
		[
			"gates",
			(objects) => {
				objects.Pod.spec.schedulingGates = [];
			},
		],
		[
			"node",
			(objects) => {
				objects.Pod.spec.nodeName = "fixture-node";
			},
		],
		[
			"containers",
			(objects) => {
				objects.Pod.status = { initContainerStatuses: [{ name: "injected" }] };
			},
		],
		[
			"policy",
			(objects) => {
				objects.NetworkPolicy.metadata.resourceVersion = "2";
				objects.NetworkPolicy.spec.egress = [];
			},
		],
		[
			"manifest",
			(objects) => {
				objects.ConfigMap.metadata.resourceVersion = "2";
				objects.ConfigMap.data["probe.json"] = "{}";
			},
		],
	]) {
		const rejected = state();
		mutate(rejected.objects);
		assertRejected(label, rejected);
	}
	const releasedState = (expired = true) => {
		const earlier = expired ? new Date(Date.now() - 120_000) : new Date();
		const sample = bindPreviewSourceSample(
			{ ...target, run: operation.run, attempt: operation.attempt },
			{ kind: "sandbox", template: "claude", family: 4 },
			earlier,
			earlier.getTime() + 90_000,
			probe.address,
		);
		const originalOperation = { ...operation, expiresAt: sample.expiresAt };
		const manifest = renderPreviewSourcePlacement(
			candidate,
			{ ...probe, token: sample.token },
			originalOperation,
		);
		const released = state((rows) =>
			rows.map((row) =>
				row.phase === "sample-challenge"
					? { ...row, binding: sample }
					: row.phase === "placement-starting"
						? { ...row, operation: originalOperation, token: sample.token }
						: row.phase === "placement-object" && row.kind === "Pod"
							? { ...row, resourceVersion: "109" }
							: row.phase === "placement-release-intent"
								? { ...row, resourceVersion: "113" }
								: row,
			),
		);
		for (const object of [manifest.config, manifest.policy, manifest.pod]) {
			Object.assign(released.objects[object.kind], object, {
				metadata: {
					...released.objects[object.kind].metadata,
					...object.metadata,
				},
			});
		}
		released.objects.Pod.spec.schedulingGates = [];
		released.objects.Pod.spec.priority = 0;
		released.objects.Pod.spec.serviceAccountName = "default";
		released.objects.Pod.spec.volumes[0].configMap.defaultMode = 420;
		released.objects.Pod.metadata.resourceVersion = "115";
		released.objects.Pod.status = {
			phase: "Pending",
			conditions: [{ type: "PodScheduled", status: "False" }],
		};
		return released;
	};

	const execute = (snapshot, attempt = "2") => {
		writeFileSync(fixture, JSON.stringify(snapshot));
		writeFileSync(observed, "");
		const result = run(attempt);
		const requests = readFileSync(observed, "utf8").split("\n");
		return {
			result,
			remaining: JSON.parse(readFileSync(fixture)),
			checkpoint: requests.includes("checkpoint"),
			deletes: requests
				.filter((line) => line.startsWith("delete "))
				.map((line) => line.split("/").at(-2)),
		};
	};
	await t.test(
		"an expired released Pending Pod is deleted before its policy and probe input",
		() => {
			const { result, deletes } = execute(releasedState());
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.deepEqual(deletes, ["pods", "networkpolicies", "configmaps"]);
		},
	);

	await t.test(
		"released cleanup rejects versions that contradict the original Pod stages",
		() => {
			const original = releasedState();
			original.interruptAt = "Pod";
			const interrupted = execute(original);
			assert.equal(interrupted.result.status, 1);
			assert.equal(interrupted.checkpoint, true);
			const checkpointKey = "output.log.gz";
			const oldCheckpoint = JSON.parse(
				gunzipSync(
					Buffer.from(
						interrupted.remaining.checkpoint.data[checkpointKey],
						"base64",
					),
				),
			);
			for (const resourceVersion of ["109", "113"]) {
				const live = releasedState();
				live.objects.Pod.metadata.resourceVersion = resourceVersion;
				const rejectedLive = execute(live);
				assert.equal(rejectedLive.result.status, 1, resourceVersion);
				assert.equal(rejectedLive.checkpoint, false, resourceVersion);
				assert.deepEqual(rejectedLive.deletes, [], resourceVersion);

				const absent = structuredClone(interrupted.remaining);
				const checkpoint = structuredClone(oldCheckpoint);
				checkpoint.placements[
					absent.objects.Pod.metadata.name
				].resourceVersion = resourceVersion;
				absent.checkpoint.data[checkpointKey] = gzipSync(
					JSON.stringify(checkpoint),
				).toString("base64");
				delete absent.objects.Pod;
				const rejectedResume = execute(absent);
				assert.equal(rejectedResume.result.status, 1, resourceVersion);
				assert.equal(rejectedResume.checkpoint, false, resourceVersion);
				assert.deepEqual(rejectedResume.deletes, [], resourceVersion);
			}
		},
	);

	await t.test(
		"released cleanup rejects additional mounted binary content before writes",
		() => {
			const snapshot = releasedState();
			snapshot.objects.ConfigMap.binaryData = { "unexpected.bin": "AA==" };
			const { result, deletes, checkpoint } = execute(snapshot);
			assert.equal(result.status, 1, result.stdout + result.stderr);
			assert.equal(checkpoint, false);
			assert.deepEqual(deletes, []);
		},
	);

	await t.test(
		"released cleanup refuses unproven layouts before writes",
		() => {
			for (const [label, mutate] of [
				["challenge unexpired", () => releasedState(false)],
				[
					"Pod assigned a node",
					(snapshot) => {
						snapshot.objects.Pod.spec.nodeName = "foreign-node";
					},
				],
				[
					"Pod container evidence",
					(snapshot) => {
						snapshot.objects.Pod.status.containerStatuses = [
							{ name: "source-sample" },
						];
					},
				],
				[
					"API admitted spec drift",
					(snapshot) => {
						snapshot.objects.Pod.spec.priority = 10;
					},
				],
				[
					"image digest drift",
					(snapshot) => {
						snapshot.objects.Pod.spec.containers[0].image =
							candidate.imageReference.replace(/a{64}$/u, "c".repeat(64));
					},
				],
				[
					"command drift",
					(snapshot) => {
						snapshot.objects.Pod.spec.containers[0].command = ["/bin/false"];
					},
				],
				[
					"label drift",
					(snapshot) => {
						snapshot.objects.Pod.metadata.labels.extra = "unexpected";
					},
				],
				[
					"probe program drift",
					(snapshot) => {
						snapshot.objects.ConfigMap.data["probe.ts"] = "fail";
					},
				],
				[
					"policy drift",
					(snapshot) => {
						snapshot.objects.NetworkPolicy.spec.egress = [];
					},
				],
				[
					"Pod disappeared with no checkpoint",
					(snapshot) => {
						delete snapshot.objects.Pod;
					},
				],
			]) {
				let snapshot = releasedState();
				snapshot = mutate(snapshot) ?? snapshot;
				const response = execute(snapshot);
				assert.equal(
					response.result.status,
					1,
					label + " " + response.result.stdout,
				);
				assert.equal(response.checkpoint, false, label);
				assert.deepEqual(response.deletes, [], label);
			}
		},
	);

	await t.test(
		"released cleanup keeps auxiliaries until Pod absence is confirmed and resumes from the same snapshot",
		() => {
			const initial = releasedState();
			initial.interruptAt = "Pod";
			const beforeDelete = execute(initial);
			assert.equal(beforeDelete.result.status, 1);
			assert.equal(beforeDelete.checkpoint, true);
			assert.deepEqual(beforeDelete.deletes, ["pods"]);
			assert.deepEqual(Object.keys(beforeDelete.remaining.objects).sort(), [
				"ConfigMap",
				"NetworkPolicy",
				"Pod",
			]);
			delete beforeDelete.remaining.interruptAt;
			beforeDelete.remaining.unconfirmedAt = "Pod";
			const afterDelete = execute(beforeDelete.remaining);
			assert.equal(afterDelete.result.status, 1);
			assert.equal(afterDelete.checkpoint, false);
			assert.deepEqual(afterDelete.deletes, ["pods"]);
			assert.deepEqual(Object.keys(afterDelete.remaining.objects).sort(), [
				"ConfigMap",
				"NetworkPolicy",
			]);
			delete afterDelete.remaining.failPodRead;
			delete afterDelete.remaining.unconfirmedAt;
			afterDelete.remaining.loseReplyAt = "NetworkPolicy";
			const retry = execute(afterDelete.remaining);
			assert.equal(retry.result.status, 0, retry.result.stderr);
			assert.deepEqual(retry.deletes, ["networkpolicies", "configmaps"]);
			assert.deepEqual(retry.remaining.objects, {});
		},
	);

	await t.test(
		"released cleanup stops on CAS conflicts at each delete boundary",
		() => {
			const order = [
				["Pod", "pods"],
				["NetworkPolicy", "networkpolicies"],
				["ConfigMap", "configmaps"],
			];
			for (const [index, [kind, plural]] of order.entries()) {
				const snapshot = releasedState();
				snapshot.conflictAt = kind;
				const rejected = execute(snapshot);
				assert.equal(rejected.result.status, 1, kind);
				assert.deepEqual(
					rejected.deletes,
					order.slice(0, index + 1).map((entry) => entry[1]),
					plural,
				);
				assert.deepEqual(
					Object.keys(rejected.remaining.objects).sort(),
					order
						.slice(index)
						.map((entry) => entry[0])
						.sort(),
				);
				assert.equal(
					rejected.remaining.objects[kind].metadata.resourceVersion,
					"999",
				);
				const retry = execute(rejected.remaining);
				assert.equal(retry.result.status, 1);
				assert.deepEqual(retry.deletes, []);
			}
		},
	);

	const pending = state();
	pending.interruptAt = "NetworkPolicy";
	writeFileSync(fixture, JSON.stringify(pending));
	writeFileSync(observed, "");
	const first = run("2");
	assert.equal(first.status, 1, first.stdout + first.stderr);
	const remainder = JSON.parse(readFileSync(fixture));
	assert.deepEqual(Object.keys(remainder.objects).sort(), [
		"NetworkPolicy",
		"Pod",
	]);
	delete remainder.interruptAt;
	writeFileSync(fixture, JSON.stringify(remainder));
	const retryEnv = { ...env, GITHUB_RUN_ATTEMPT: "3" };
	publishInputs(retryEnv);
	const retry = run("3");
	assert.equal(retry.status, 0, retry.stdout + retry.stderr);
	assert.deepEqual(JSON.parse(readFileSync(fixture)).objects, {});
	const requests = readFileSync(observed, "utf8");
	assert.match(requests, /original-attempt\nget secret preview-log-41-1-1/u);
	assert.doesNotMatch(requests, /^(patch|wait|logs) |^create (?!-n)/mu);
	const logs = readFileSync(receipts, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const last = gunzipSync(
		Buffer.from(logs.at(-1).data["output.log.gz"], "base64"),
	).toString();
	assert.deepEqual(
		JSON.parse(
			last
				.split("\n")
				.find((line) => line.includes("sampling-cleanup-binding")),
		),
		{
			phase: "sampling-cleanup-binding",
			slot: "p2",
			namespace,
			namespaceUid,
			executor,
			runId: "42",
			attempt: "3",
			originalRun: "41",
			originalAttempt: "1",
			originalExecutor: historicalExecutor,
			sourceSha: placement.sourceCommit,
		},
	);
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
	const source = publishedSource;
	const namespace = placement.namespace;
	const registry = "registry.example.test";
	const branch = "feature/p1";
	const declaration = BrowserCapabilityDeclarationV1Schema.parse({
		schemaVersion: 1,
		capabilityVersion: 1,
		operations: ["navigate"],
		policy: {
			allowedOrigins: [target.origin + "/"],
			maxContexts: 1,
			maxTabs: 1,
			maxPages: 1,
			maxViewportWidth: 640,
			maxViewportHeight: 480,
			maxConcurrentActions: 1,
			maxDownloads: 0,
			maxDownloadBytes: 0,
			maxUploadBytes: 0,
			maxScreenshotBytes: 0,
			maxBrowserDurationMs: 60_000,
			maxRetainedProfileBytes: 0,
			navigationTimeoutMs: 500,
			actionTimeoutMs: 500,
			requireSideEffectConfirmation: true,
			allowUserHandoff: false,
		},
	});
	const declarationSha = createHash("sha256")
		.update(JSON.stringify(declaration))
		.digest("hex");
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
				browser_declaration: JSON.stringify(declaration),
			},
		}),
	);
	const ids = ["codex", "claude", "opencode", "pi"];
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
		imageDigest: digestOf("agent-runtime-" + id),
		configurationRevision: "revision-" + id,
		modelBinding: {
			templateId: id,
			imageDigest: digestOf("agent-runtime-" + id),
			...(id === "opencode" ? { transport: "paseo-sdk-pod" } : {}),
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
		templates: ["claude", "opencode"],
		controllerNamespace: "ingress-namespace",
	});
	const scopePath =
		".secrets/p2/config/worker/browser-conformance-candidate.json";
	const namedTarget = {
		slot: "p2",
		clusterUid,
		namespaceUid: nsUid,
		installationId: installId,
		agentId: "approved-claude",
		configurationRevision: 1,
		templateId: "claude",
		transport: "paseo-sdk-pod",
		imageDigest: digestOf("agent-runtime-claude"),
		browserDeclarationSha256: declarationSha,
	};
	const scope = {
		schemaVersion: 1,
		namespace,
		source,
		validUntil: Date.now() + 300_000,
		releaseRun: 71,
		attempt: 1,
		userIds: [operatorIdentity.subject],
		claudePaseo: namedTarget,
	};
	write(scopePath, scope);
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
					imageDigest: digestOf("agent-runtime-" + id),
					...(id === "opencode" ? { transport: "paseo-sdk-pod" } : {}),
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
	const egress = {
		...placement.egress,
		dnsEgress: [{ ip: "10.40.0.1" }],
		modelEgress: [{ destination: { ip: "192.0.2.100" }, port: 443 }],
	};
	const selectors = {
		routeNamespace: "ingress-namespace",
		routeSelector: { app: "ingress" },
		workerSelector: { app: "worker" },
	};
	write(".secrets/p2/networkpolicy-config.json", { ...selectors, egress });
	write(
		".secrets/p2/config/worker/worker-network.mjs",
		"import sessionCapacity from './session-capacity.json' with { type: 'json' };\n" +
			"export const workloadInput = { policy: { ..." +
			JSON.stringify(selectors) +
			", nativeEgress: " +
			JSON.stringify(egress.nativeEgress) +
			", ...sessionCapacity } };",
	);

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
	const publication = releaseFixture(t);
	writeFileSync(
		publication.env.GITHUB_EVENT_PATH,
		readFileSync(material.event),
	);
	publication.env.GITHUB_RUN_ID = protectedEnv.GITHUB_RUN_ID;
	publication.env.GITHUB_RUN_ATTEMPT = protectedEnv.GITHUB_RUN_ATTEMPT;
	publication.env.PREVIEW_SITE_PRECHECK = protectedEnv.PREVIEW_SITE_PRECHECK;
	publication.prepare.display_title = "preview-images | p2";
	Object.assign(
		publication.files.get(publication.prepareArtifacts[0].id).value,
		{ slot: "p2", previewSlot: "p2", browserDeclarationSha256: declarationSha },
	);
	for (const row of publication.rows) {
		if (
			[
				"agent-runtime-claude",
				"agent-runtime-opencode",
				"agent-runtime-pi",
			].includes(row.name)
		)
			row.browserDeclarationSha256 = declarationSha;
	}
	publication.receipt.previewSlot = "p2";
	await publication.execute();
	assert.deepEqual(publication.dispatches, []);
	const retained = [];
	let placementFailure;
	let originalReplayRecords;
	const fakeBin = protectedEnv.PATH.split(":")[0];
	writeFileSync(join(fakeBin, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(
		join(fakeBin, "gh"),
		`#!${process.execPath}
const address=process.argv.at(-1);
const branch=${JSON.stringify(branch)};
if (address.endsWith("git/ref/heads/" + branch)) process.stdout.write(JSON.stringify({ref:"refs/heads/" + branch, object:{type:"commit",sha:${JSON.stringify(source)}}}));
else if (address.includes("/compare/")) process.stdout.write(JSON.stringify({status:"ahead"}));
else process.exit(1);
`,
		{ mode: 0o700 },
	);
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
	const unexpectedAccess = [];
	const rejectUnexpectedAccess = (tool, args) => {
		unexpectedAccess.push([tool, ...args]);
		throw new Error(`Unexpected ${tool} access during source sampling`);
	};
	const {
		objects,
		kube,
		requests: kubeActions,
	} = fakePlacementKube((args, raw) => {
		const [action, kind, name] = args;
		if (
			action === "get" &&
			kind === "secret" &&
			/^preview-log-4[34]-1-[1-5]$/u.test(name)
		) {
			if (!name.endsWith("-1")) return "";
			const original = retained.find((item) => item.metadata.name === name);
			assert.ok(original);
			const output = originalReplayRecords
				? {
						"output.log.gz": gzipSync(
							"sample-browser-source p2\n" +
								originalReplayRecords
									.map((row) => JSON.stringify(row))
									.join("\n") +
								"\n",
						).toString("base64"),
					}
				: original.data;
			return JSON.stringify({
				...original,
				data: output,
				metadata: { ...original.metadata, uid: "prior-journal" },
			});
		}
		if (action === "patch" && kind === "pod" && placementFailure === "release")
			throw new Error("fixture interruption at release");
		if (
			action === "get" &&
			kind === "pod" &&
			args.includes("--ignore-not-found") &&
			objects.has("Pod") &&
			placementFailure === "layout"
		)
			objects.get("Pod").spec.containers[0].image = "fixture.invalid/foreign";

		if (
			action === "auth" &&
			kind === "can-i" &&
			name === "create" &&
			args[3] === "secrets" &&
			args[5] === namespace + "-logs"
		)
			return "yes";
		if (action === "create" && kind === "-n" && name === namespace + "-logs") {
			retained.push(JSON.parse(raw));
			return "logged";
		}
		if (
			action === "get" &&
			kind === "namespace" &&
			name === "kube-system" &&
			args.includes("jsonpath={.metadata.uid}")
		)
			return clusterUid;
		if (action === "create" && kind === "--dry-run=server")
			throw Object.assign(new Error("denied"), {
				stderr: "P2_SOURCE_SAMPLE_SCOPE",
			});
		if (
			action === "get" &&
			kind === "deployment" &&
			name === "agent-infra-worker" &&
			args[4] === namespace
		)
			return JSON.stringify({
				metadata: {
					namespace,
					uid: "installed-worker-uid",
					resourceVersion: "16",
				},
				spec: {
					template: { spec: { containers: [{ name: "platform-worker" }] } },
				},
			});
		if (
			action === "get" &&
			kind === "namespace" &&
			[namespace, "kube-system"].includes(name)
		)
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
		if (
			action === "get" &&
			kind === "secret" &&
			name === "preview-slot-status" &&
			args[4] === namespace
		)
			return JSON.stringify({
				metadata: { uid: "marker-id", resourceVersion: "50" },
				data: expectedMarker,
			});
		if (action === "get" && kind === "pods,configmaps,networkpolicies")
			return JSON.stringify({ items: [...objects.values()] });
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
		if (
			action === "logs" &&
			kind.startsWith("preview-source-") &&
			args.includes("source-sample")
		) {
			const now = new Date().toISOString();
			return JSON.stringify({
				status: 200,
				requestedAt: now,
				completedAt: now,
			});
		}
		const placementNames = [kind, name].some((value) =>
			value?.startsWith("preview-source-"),
		);
		const placementGet =
			action === "get" &&
			(kind === "nodes" ||
				(kind === "networkpolicy" && name === "-n" && args[3] === namespace) ||
				(["pod", "configmap", "networkpolicy"].includes(kind) &&
					placementNames));
		const placementWrite =
			(action === "create" &&
				kind === "-f" &&
				JSON.parse(raw).metadata?.name?.startsWith("preview-source-")) ||
			(["patch", "wait"].includes(action) &&
				kind === "pod" &&
				placementNames) ||
			(action === "delete" &&
				kind === "--raw" &&
				name.split("/").at(-1).startsWith("preview-source-"));
		if (!placementGet && !placementWrite)
			rejectUnexpectedAccess("kubectl", args);
	});
	const tls = await runtimeTlsFixture({ dnsNames: ["preview.example.test"] });
	t.after(tls.cleanup);
	const requestPaths = [];
	let loseResponse = false;
	let oversizedResponse = false;
	const server = createServer(
		{ cert: tls.cert, key: tls.key },
		(incoming, outgoing) => {
			requestPaths.push(incoming.url);
			if (loseResponse) {
				outgoing.destroy();
				return;
			}
			if (oversizedResponse) {
				outgoing.end(Buffer.alloc(32 * 1024 + 1));
				return;
			}
			outgoing.end("discard this response");
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const writerEnv = {
		...protectedEnv,
		GH_TOKEN: "fixture",
		PREVIEW_RELEASE: readFileSync(publication.output).toString("base64"),
		RUNNER_NAME: "approved-runner",
		RUNNER_ENVIRONMENT: "self-hosted",
	};
	const writerIo = {
		kube,
		checkout(_sha, directory) {
			const ack = join(directory, "deploy/ack");
			mkdirSync(join(ack, "chart"), { recursive: true });
			writeFileSync(join(ack, "chart", "Chart.yaml"), "apiVersion: v2\n");
			symlinkSync(
				join(process.cwd(), "deploy/ack/preview-source-run.ts"),
				join(ack, "preview-source-run.ts"),
			);
		},
		samplingNetwork: {
			execute(tool, args) {
				if (tool === "git") return source;
				if (
					tool === "helm" &&
					args[2] === "list" &&
					args.includes("--all") &&
					args.includes(namespace)
				)
					return JSON.stringify([
						{
							namespace,
							name: "agent-infra",
							revision: "12",
							status: "deployed",
						},
					]);
				if (tool !== "gh") rejectUnexpectedAccess(tool, args);
				const history = /\/actions\/runs\/(41|43|44)\/attempts\/1$/u.exec(
					args.at(-1),
				);
				if (!history) rejectUnexpectedAccess(tool, args);
				const id = Number(history[1]);
				return JSON.stringify({
					status: "completed",
					id,
					head_sha: executor,
					run_attempt: 1,
					repository: { full_name: repository },
					head_repository: { full_name: repository },
					path: ".github/workflows/deploy-preview.yml",
					event: "workflow_dispatch",
					head_branch: "main",
					conclusion: "success",
					display_title:
						id === 41
							? "deploy-preview | p2 | deploy"
							: "deploy-preview | p2 | sample-browser-source",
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
	};
	await deployPreview(writerEnv, writerIo);
	assert.deepEqual(unexpectedAccess, []);
	const readJournal = (args) => {
		assert.equal(args[1], "secret");
		const entry = retained.find((item) => item.metadata.name === args[2]);
		return entry
			? JSON.stringify({
					...entry,
					metadata: { ...entry.metadata, uid: "journal-uid" },
				})
			: "";
	};
	const journal = readPreviewSourceRunRecords("p2", "42", "1", readJournal, 1);
	assert.equal(objects.size, 0);
	assert.deepEqual(requestPaths, [
		journal.find((row) => row.binding?.kind === "runner").binding.requestPath,
	]);
	const terminal = journal.find((row) => row.phase === "placement-terminal");
	assert.deepEqual(
		journal
			.filter((row) => row.phase === "placement-terminal")
			.map((row) => row.template),
		["claude", "opencode"],
	);
	assert.equal(
		journal.find((row) => row.phase === "sampling-binding")
			.candidateBrowserDeclarationSha256,
		declarationSha,
	);
	assert.equal(terminal.status, "Succeeded");
	assert.equal(
		terminal.imageID,
		registry +
			"/project/preview/p2/agent-runtime-claude@" +
			digestOf("agent-runtime-claude"),
	);
	assert.equal(
		journal.at(-1).phase,
		"sampling-awaiting-controller-reconciliation",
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
	let logRows;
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
		"operator",
		now.getTime(),
	);
	const bytes = Buffer.from(JSON.stringify(challenge));
	const digest = createHash("sha256").update(bytes).digest("hex");
	const outsideChallenge = previewSourceChallenges(
		"p2",
		"42",
		"1",
		records,
		"outside",
		now.getTime(),
	);
	assert.ok(
		outsideChallenge.samples.every((sample) => sample.kind === "outside"),
	);
	assert.ok(
		challenge.samples.every(
			(sample) =>
				sample.kind === "operator" &&
				!outsideChallenge.samples.some((other) => other.token === sample.token),
		),
	);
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
		probe: (input, _connect, observe) =>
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
	const actualRequest = (sample) => {
		if (sample.kind === "operator") return operator.requestedAt;
		const result = journal.find(
			(row) => row.token === sample.token && row.phase.endsWith("-terminal"),
		);
		return (
			result?.request?.requestedAt ?? result?.requestedAt ?? sample.issuedAt
		);
	};
	logRows = sampling.map((sample, index) =>
		accessLog(
			sample,
			`192.0.2.${index + 1}`,
			route,
			new Date(actualRequest(sample)),
		),
	);
	const reconcile = (
		clock = () => new Date(),
		initiations = [operator],
		kubeReader = reader,
	) =>
		reconcileProtectedPreviewSourceRun({
			slot: "p2",
			run: "42",
			attempt: "1",
			logParts: 1,
			operator: initiations,
			pod: names[0],
			clock,
			kube: kubeReader,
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
	assert.ok(
		receipt.observations.some(
			(row) => row.kind === "sandbox" && row.template === "opencode",
		),
	);
	assert.equal(
		receipt.observations.find((row) => row.kind === "outside").address,
		"192.0.2.2/32",
	);
	const canonicalLogs = logRows;
	for (const kind of ["runner", "sandbox", "operator"]) {
		logRows = sampling.map((sample, index) =>
			sample.kind === kind
				? accessLog(
						sample,
						`192.0.2.${index + 1}`,
						route,
						new Date(
							Date.parse(actualRequest(sample)) +
								(kind === "operator" ? -1 : 120_000),
						),
					)
				: canonicalLogs[index],
		);
		assert.throws(
			() => reconcile(() => new Date(now.getTime() + 121_000)),
			/PREVIEW_SOURCE_LOG_MATCH_INVALID/u,
		);
	}
	logRows = canonicalLogs;
	let finished = false;
	assert.throws(
		() =>
			reconcile(() => {
				const result = finished ? challenge.scopeExpiresAt : Date.now();
				finished = true;
				return new Date(result);
			}),
		/PREVIEW_SOURCE_LOG_MATCH_INVALID/u,
	);
	const appHome = join(work, "home-fixture");
	loseResponse = true;
	const inbox = join(appHome, ".local/state/agent-infra/private/inbox");
	mkdirSync(inbox, { recursive: true, mode: 0o700 });
	const ca = join(work, "fixture-ca.pem");
	writeFileSync(ca, tls.ca, { mode: 0o600 });
	const network = join(work, "connect.cjs");
	writeFileSync(
		network,
		`const os=require('node:os');
const https=require('node:https');
const fs=require('node:fs');
const request=https.request;
os.homedir=()=>process.env.PREVIEW_FIXTURE_HOME;
https.request=(options, receive)=>request({...options, port:Number(process.env.PREVIEW_FIXTURE_PORT), lookup:(_name,_opts,done)=>done(null,'127.0.0.1',4),
  ca:process.env.PREVIEW_FIXTURE_TLS==='trusted'?fs.readFileSync(process.env.PREVIEW_FIXTURE_CA):undefined}, receive);
require('node:module').syncBuiltinESMExports();
`,
	);
	for (const outcome of ["untrusted", "lost", "oversized"]) {
		const trusted = outcome !== "untrusted";
		loseResponse = outcome === "lost";
		oversizedResponse = outcome === "oversized";
		const directory = join(inbox, outcome);
		mkdirSync(directory, { mode: 0o700 });
		writeFileSync(join(directory, "client-key.pem"), keys.privateKey, {
			mode: 0o600,
		});
		const file = join(directory, "challenge.json");
		writeFileSync(file, bytes, { mode: 0o600 });
		const entry = "deploy/ack/preview-source-sampling.ts";
		const runCli = (command, output) =>
			promisify(execFile)(
				process.execPath,
				[
					"--require",
					network,
					entry,
					command,
					"p2",
					"42",
					"1",
					digest,
					file,
					directory,
					output,
				],
				{
					env: {
						...process.env,
						PREVIEW_FIXTURE_HOME: appHome,
						PREVIEW_FIXTURE_PORT: String(server.address().port),
						PREVIEW_FIXTURE_CA: ca,
						PREVIEW_FIXTURE_TLS: trusted ? "trusted" : "untrusted",
					},
				},
			);
		const before = requestPaths.length;
		const receiptFile = join(directory, "operator-receipt.json");
		const recoveryFile = join(directory, "recovered.json");
		await assert.rejects(
			runCli("operator", receiptFile),
			/PREVIEW_SOURCE_HTTPS_FAILED/u,
		);
		assert.equal(requestPaths.length, before + Number(trusted));
		assert.equal(readFileSync(receiptFile, "utf8"), "");
		if (outcome === "lost") {
			await runCli("recover-operator", recoveryFile);
			const [recovered] = JSON.parse(readFileSync(recoveryFile, "utf8"));
			assert.equal(recovered.response, "unknown");
			assert.equal(recovered.token, challenge.samples[0].token);
			logRows = sampling.map((sample, index) =>
				sample.kind === "operator"
					? accessLog(
							sample,
							`192.0.2.${index + 1}`,
							route,
							new Date(recovered.requestedAt),
						)
					: canonicalLogs[index],
			);
			const responses = {};
			reconcile(
				() => new Date(),
				[recovered],
				(args) => {
					const output = reader(args);
					responses[JSON.stringify(args)] = output;
					return output;
				},
			);
			const readerBin = join(directory, "bin");
			mkdirSync(readerBin, { mode: 0o700 });
			writeFileSync(
				join(readerBin, "readback-requests.json"),
				JSON.stringify(responses),
				{ mode: 0o600 },
			);
			writeFileSync(
				join(readerBin, "kubectl"),
				`#!${process.execPath}
const fs = require("node:fs");
const responses = JSON.parse(fs.readFileSync(${JSON.stringify(join(readerBin, "readback-requests.json"))}, "utf8"));
const key = JSON.stringify(process.argv.slice(5));
if (!Object.hasOwn(responses, key)) process.exit(1);
process.stdout.write(responses[key]);
`,
				{ mode: 0o700 },
			);
			const readerConfig = join(directory, "reader.yaml");
			writeFileSync(readerConfig, "fixture", { mode: 0o600 });
			const output = join(directory, "reconciled.json");
			await promisify(execFile)(
				process.execPath,
				[
					entry,
					"p2",
					"42",
					"1",
					"1",
					readerConfig,
					names[0],
					recoveryFile,
					output,
				],
				{ env: { ...process.env, PATH: `${readerBin}:${protectedEnv.PATH}` } },
			);
			const reconciled = JSON.parse(readFileSync(output, "utf8"));
			assert.equal(
				reconciled.observations.find((entry) => entry.kind === "operator")
					.observedAt,
				recovered.requestedAt,
			);
			logRows = canonicalLogs;
		} else {
			await assert.rejects(
				runCli("recover-operator", recoveryFile),
				/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
			);
		}
		await assert.rejects(
			runCli("operator", join(directory, "different-output.json")),
			/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
		);
		assert.equal(requestPaths.length, before + Number(trusted));
		await assert.rejects(
			runCli("outside", join(directory, "wrong-path.json")),
			/PREVIEW_SOURCE_BINDING_INVALID/u,
		);
	}
	replay = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_MATCH_INVALID/u);
	replay = false;
	missingStart = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_INVALID/u);
	missingStart = false;
	restart = true;
	assert.throws(reconcile, /PREVIEW_SOURCE_LOG_INVALID/u);

	const retryEnvironment = (runId, attempt) => ({
		...writerEnv,
		GITHUB_RUN_ID: runId,
		GITHUB_RUN_ATTEMPT: attempt,
		PREVIEW_SITE_PRECHECK: `${runId}/${attempt}/sample/${commit}/71/1`,
	});
	const assertRetryPreserves = async (env, cause) => {
		const before = kubeActions.filter((action) => action === "delete").length;
		const installed = [...objects.keys()];
		assert.ok(installed.length);
		await assert.rejects(
			deployPreview(env, writerIo),
			/PREVIEW_SOURCE_[A-Z_]+/u,
		);
		assert.equal(
			kubeActions.filter((action) => action === "delete").length,
			before,
			cause,
		);
		assert.deepEqual([...objects.keys()], installed, cause);
	};
	loseResponse = false;
	oversizedResponse = false;
	placementFailure = "release";
	const failedReleaseAttempt = retryEnvironment("43", "1");
	publishInputs(failedReleaseAttempt);
	await assert.rejects(
		deployPreview(failedReleaseAttempt, writerIo),
		/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
	);
	placementFailure = undefined;
	const retry = retryEnvironment("43", "2");
	publishInputs(retry);
	const originalRows = readPreviewSourceRunRecords(
		"p2",
		"43",
		"1",
		readJournal,
		1,
	);
	for (const [label, mutate] of [
		...contradictoryPlacementRecords(),
		[
			"missing run binding",
			(rows) => rows.filter((row) => row.phase !== "sampling-binding"),
		],
		[
			"missing sandbox challenge",
			(rows) => rows.filter((row) => row.binding?.kind !== "sandbox"),
		],
		["duplicate run binding", (rows) => [rows[0], ...rows]],
		[
			"duplicate sandbox challenge",
			(rows) => [...rows, rows.find((row) => row.binding?.kind === "sandbox")],
		],
		[
			"mismatched frozen source",
			(rows) => {
				rows[0].sourceSha = executor;
				return rows;
			},
		],
		[
			"mismatched executor",
			(rows) => {
				rows[0].executor = source;
				return rows;
			},
		],
	]) {
		originalReplayRecords = mutate(structuredClone(originalRows));
		await assertRetryPreserves(retry, label);
	}
	originalReplayRecords = undefined;
	const beforeCleanRetry = requestPaths.length;
	await assert.rejects(
		deployPreview(retry, writerIo),
		/PREVIEW_SOURCE_OPERATION_UNCONFIRMED/u,
	);
	assert.equal(objects.size, 0);
	assert.equal(requestPaths.length, beforeCleanRetry);

	placementFailure = "layout";
	const failedLayoutAttempt = retryEnvironment("44", "1");
	publishInputs(failedLayoutAttempt);
	await assert.rejects(
		deployPreview(failedLayoutAttempt, writerIo),
		/PREVIEW_SOURCE_PLACEMENT_INVALID/u,
	);
	placementFailure = undefined;
	assert.ok(objects.delete("ConfigMap"));
	const layoutRetry = retryEnvironment("44", "2");
	publishInputs(layoutRetry);
	await assertRetryPreserves(
		layoutRetry,
		"missing manifest after a failed layout check before release",
	);
	objects.clear();

	const pendingEvent = readFileSync(material.event);
	const fixedRequests = requestPaths.length;
	const fixedCreates = kubeActions.filter(
		(action) => action === "create",
	).length;
	for (const [field, value] of Object.entries({
		slot: "p3",
		clusterUid: "99999999-9999-9999-9999-999999999999",
		namespaceUid: "99999999-9999-9999-9999-999999999999",
		installationId: "99999999-9999-9999-9999-999999999999",
		browserDeclarationSha256: "f".repeat(64),
	})) {
		write(scopePath, {
			...scope,
			claudePaseo: { ...namedTarget, [field]: value },
		});
		const wrongSource = material.commit();
		const wrongEnv = {
			...writerEnv,
			GITHUB_RUN_ID: "45",
			PREVIEW_PRIVATE_SHA: wrongSource,
			GITHUB_OUTPUT: join(work, `rejected-${field}`),
		};
		assert.throws(
			() =>
				execFileSync(
					process.execPath,
					["deploy/ack/preview-deployment-inputs.ts", "precheck"],
					{ env: wrongEnv, stdio: "pipe" },
				),
			/PREVIEW_INPUT_PUBLICATION_FAILED/u,
		);
	}
	write(scopePath, {
		...scope,
		claudePaseo: { ...namedTarget, imageDigest: `sha256:${"f".repeat(64)}` },
	});
	const wrongDigest = material.commit();
	const wrongImageEnv = {
		...writerEnv,
		GITHUB_RUN_ID: "45",
		PREVIEW_PRIVATE_SHA: wrongDigest,
		GITHUB_OUTPUT: join(work, "wrong-image-precheck"),
	};
	execFileSync(
		process.execPath,
		["deploy/ack/preview-deployment-inputs.ts", "precheck"],
		{ env: wrongImageEnv },
	);
	wrongImageEnv.PREVIEW_SITE_PRECHECK = readFileSync(
		wrongImageEnv.GITHUB_OUTPUT,
		"utf8",
	)
		.trim()
		.slice("site_precheck=".length);
	publishInputs(wrongImageEnv);
	await assert.rejects(
		deployPreview(wrongImageEnv, writerIo),
		/PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID/u,
	);
	assert.equal(requestPaths.length, fixedRequests);
	// The rejected writer can preserve diagnostics, but cannot create a candidate or reach its admission probe.
	assert.equal(
		kubeActions.filter((action) => action === "create").length,
		fixedCreates + 1,
	);
	assert.equal(objects.size, 0);
	write(scopePath, scope);
	writeFileSync(material.event, pendingEvent);
	const capacityFile = material.file(
		".secrets/p2/config/worker/session-capacity.json",
	);
	const capacity = JSON.parse(readFileSync(capacityFile, "utf8"));
	write(".secrets/p2/config/worker/session-capacity.json", {
		...capacity,
		modelEgress: [{ destination: { ip: "8.8.4.4" }, port: 8443 }],
	});
	write("environments/p2/template-preflight.json", {
		...settings,
		approvedRelayOrigin: "https://relay.invalid:8443",
	});
	const badInput = material.commit();
	const badEnv = {
		...writerEnv,
		GITHUB_RUN_ID: "46",
		PREVIEW_PRIVATE_SHA: badInput,
		PREVIEW_SITE_PRECHECK: `46/1/sample/${badInput}/71/1`,
		GITHUB_OUTPUT: join(work, "precheck-rejected"),
	};
	execFileSync(
		process.execPath,
		["deploy/ack/preview-deployment-inputs.ts", "precheck"],
		{ env: badEnv },
	);
	assert.equal(
		readFileSync(badEnv.GITHUB_OUTPUT, "utf8").trim(),
		`site_precheck=${badEnv.PREVIEW_SITE_PRECHECK}`,
	);
	publishInputs(badEnv);
	const count = requestPaths.length;
	await assert.rejects(
		deployPreview(badEnv, writerIo),
		/PREVIEW_SOURCE_EFFECTIVE_EGRESS_UNCONFIRMED/u,
	);
	assert.equal(requestPaths.length, count);
	assert.equal(objects.size, 0);
	write(".secrets/p2/config/worker/session-capacity.json", capacity);
	write("environments/p2/template-preflight.json", settings);
	write(
		".secrets/p2/config/worker/worker-network.mjs",
		`import sessionCapacity from './session-capacity.json' with { type: 'json' };
const nativeEgress = ${JSON.stringify(egress.nativeEgress)};
if ("@@AGENT_INFRA_NAMESPACE@@" === "agent-infra-preview-p2") nativeEgress.protectedNetworks.platformDatabase.push("8.8.4.4/32");
export const workloadInput = { policy: { ...${JSON.stringify(selectors)}, nativeEgress, ...sessionCapacity } };
`,
	);
	const protectedInput = material.commit();
	const protectedWorkerEnv = {
		...writerEnv,
		PREVIEW_PRIVATE_SHA: protectedInput,
		GITHUB_RUN_ID: "47",
		GITHUB_OUTPUT: join(work, "precheck-projected-network"),
	};
	execFileSync(
		process.execPath,
		["deploy/ack/preview-deployment-inputs.ts", "precheck"],
		{ env: protectedWorkerEnv },
	);
	protectedWorkerEnv.PREVIEW_SITE_PRECHECK = readFileSync(
		protectedWorkerEnv.GITHUB_OUTPUT,
		"utf8",
	)
		.trim()
		.slice("site_precheck=".length);
	publishInputs(protectedWorkerEnv);
	await assert.rejects(
		deployPreview(protectedWorkerEnv, writerIo),
		/PREVIEW_SOURCE_EFFECTIVE_EGRESS_UNCONFIRMED/u,
	);
	assert.equal(requestPaths.length, count);
	assert.equal(objects.size, 0);
	assert.deepEqual(unexpectedAccess, []);
});

test("a validated TLS connection cannot send a GET after the bound expiry", async (t) => {
	const tls = await runtimeTlsFixture({ dnsNames: ["preview.example.test"] });
	t.after(tls.cleanup);
	const context = createSecureContext({ cert: tls.cert, key: tls.key });
	const handshakes = [];
	const requests = [];
	const server = createServer(
		{
			SNICallback(_host, complete) {
				setTimeout(() => {
					handshakes.push(Date.now());
					complete(null, context);
				}, 150);
			},
		},
		(incoming, outgoing) => {
			requests.push(incoming.url);
			outgoing.end("ok");
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const expiry = Date.now() + 75;
	await assert.rejects(
		probePreviewPlatformHealth(
			{
				origin: target.origin,
				family: 4,
				address: "8.8.4.4",
				token: "f".repeat(64),
				validUntil: expiry,
			},
			(options, receive) =>
				request(
					{
						...options,
						port: server.address().port,
						ca: tls.ca,
						lookup: (_name, _opts, done) => done(null, "127.0.0.1", 4),
					},
					receive,
				),
		),
		/PREVIEW_SOURCE_HTTPS_FAILED/u,
	);
	assert.equal(handshakes.length, 1);
	assert.ok(handshakes[0] >= expiry);
	assert.deepEqual(requests, []);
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
						completedAt: "2026-12-14T12:00:01.020Z",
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
		{
			phase: "runner-terminal",
			token: requests[0].token,
			status: 200,
			requestedAt: observedAt,
			completedAt: "2026-12-14T12:00:01.020Z",
		},
		{
			phase: "placement-terminal",
			token: requests[1].token,
			status: "Succeeded",
			template: "claude",
			name: "sample",
			request: {
				requestedAt: observedAt,
				completedAt: "2026-12-14T12:00:01.020Z",
			},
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
			clock: () => new Date("2026-12-14T12:00:02.000Z"),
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

import assert from "node:assert/strict";
import { createServer, request } from "node:https";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
	renderPreviewSourcePlacement,
	samplePreviewPlacement,
} from "../deploy/ack/preview-source-placement.ts";
import { probePreviewPlatformHealth } from "../deploy/ack/preview-source-probe.ts";
import {
	bindPreviewSourceSample,
	reconcilePreviewSourceSamples,
	reconcileProtectedPreviewSourceRun,
} from "../deploy/ack/preview-source-sampling.ts";
import { runtimeTlsFixture } from "./runtime-tls-fixture.ts";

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
	placement: {
		nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
	},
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
		),
		bindPreviewSourceSample(target, { kind: "outside", family: 4 }, start),
	];
}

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

function input(samples, bytes) {
	return {
		target,
		samples,
		controller: {
			uid: target.controllerPodUid,
			truncated: false,
			bytes,
		},
		now: new Date(observedAt),
		operator: {
			subject: "approved-tester",
			testAuthorized: true,
			initiations: [
				{
					subject: "approved-tester",
					token: samples[2].token,
					run: target.run,
					attempt: target.attempt,
					origin: target.origin,
					requestPath: samples[2].requestPath,
					requestedAt: observedAt,
				},
			],
		},
	};
}

test("reads immutable original writer and controller evidence through the existing Kubernetes reader", () => {
	const requests = samples();
	const addresses = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"];
	const namespace = "agent-infra-preview-p2";
	const namespaceUid = "actual-namespace-internal-id";
	const protectedReceipt = [
		{
			phase: "sampling-binding",
			...target,
			namespace,
			namespaceUid,
			installationId: "installation-id",
			controllerNamespace: "ingress-namespace",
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
	const controllerLogs = log(requests, addresses);
	const requestArgs = [];
	const kube = (args) => {
		requestArgs.push(args);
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
							restartCount: 0,
						},
					],
				},
			});
		assert.equal(args[0], "logs");
		assert.ok(args.includes("--limit-bytes=524289"));
		assert.ok(args.includes("--since-time=2026-12-14T12:00:00.000Z"));
		return controllerLogs;
	};
	const receipt = reconcileProtectedPreviewSourceRun({
		slot: "p2",
		run: target.run,
		attempt: target.attempt,
		logParts: 1,
		pod: "controller-1",
		now: new Date(observedAt),
		kube,
		operator: input(requests, controllerLogs).operator,
	});
	assert.deepEqual(receipt.sandboxCidrs, ["192.0.2.2/32"]);
	assert.deepEqual(
		requestArgs.map((args) => args[0]),
		["get", "get", "logs", "get"],
	);
});

test("matches only controller request lines and returns exact source addresses", () => {
	const requests = samples();
	const addresses = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"];
	assert.equal(new Set(requests.map((request) => request.token)).size, 4);
	const other = JSON.stringify({
		host: "preview.example.test",
		request: "GET /favicon.ico HTTP/1.1",
		referer: requests[2].requestPath,
	});
	const receipt = reconcilePreviewSourceSamples(
		input(requests, log(requests, addresses) + other + "\n"),
	);
	assert.deepEqual(receipt.sandboxCidrs, ["192.0.2.2/32"]);
	assert.deepEqual(receipt.operatorCidrs, ["192.0.2.1/32", "192.0.2.3/32"]);
});

test("rejects duplicate, shared SNAT, truncated and misattributed operator observations", () => {
	const requests = samples();
	const bytes = log(requests, [
		"192.0.2.1",
		"192.0.2.2",
		"192.0.2.3",
		"192.0.2.4",
	]);
	assert.throws(
		() => reconcilePreviewSourceSamples(input(requests, bytes + bytes)),
		/PREVIEW_SOURCE_LOG_MATCH_INVALID/u,
	);
	assert.throws(
		() =>
			reconcilePreviewSourceSamples(
				input(
					requests,
					log(requests, ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.2"]),
				),
			),
		/PREVIEW_SOURCE_SHARED_ADDRESS/u,
	);
	const truncated = input(requests, bytes);
	truncated.controller.truncated = true;
	assert.throws(
		() => reconcilePreviewSourceSamples(truncated),
		/PREVIEW_SOURCE_LOG_INVALID/u,
	);
	const delegated = input(requests, bytes);
	delegated.operator.initiations[0].subject = "delegate";
	assert.throws(
		() => reconcilePreviewSourceSamples(delegated),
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

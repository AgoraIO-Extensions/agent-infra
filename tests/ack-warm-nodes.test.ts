import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { warmNodes } from "../deploy/ack/warm-nodes.ts";

const image = `registry.example.test/team/web@sha256:${"a".repeat(64)}`;
const target = {
	environment: "test",
	namespace: "workloads",
	release: "platform",
	historyNamespace: "history",
	clusterUid: "cluster-uid",
	namespaceUid: "namespace-uid",
	installationId: "installation-id",
	sourceSha: "b".repeat(40),
	pullSecret: "registry-pull",
	candidateImages: [image],
};

type FixtureOptions = {
	ready?: boolean;
	phase?: string;
	statuses?: Record<string, unknown>[];
	invalidImage?: boolean;
	replaced?: boolean;
	podReplaced?: boolean;
	observedSpecImage?: string;
	clusterUid?: string;
	createFails?: boolean;
	discoveryFails?: boolean;
	saveFails?: boolean | "final" | "after-create";
	abortDuringWait?: boolean;
	cleanupFails?: boolean;
};
function fixture({
	ready = true,
	phase = "Succeeded",
	statuses,
	invalidImage = false,
	replaced = false,
	podReplaced = false,
	observedSpecImage,
	clusterUid = "cluster-uid",
	createFails = false,
	discoveryFails = false,
	saveFails = false,
	abortDuringWait = false,
	cleanupFails = false,
}: FixtureOptions = {}) {
	let time = 0;
	type ObservedPod = {
		spec: { containers: { name: string; image: string }[] };
	};
	let pod: ObservedPod;
	const controller = new AbortController();
	type PodWrite = {
		spec?: { imagePullSecrets?: { name: string }[] };
		preconditions?: { uid: string };
	};
	const calls: { args: string[]; body: PodWrite | null }[] = [];
	const saved: Awaited<ReturnType<typeof warmNodes>>[] = [];
	const node = {
		metadata: {
			name: "ecs-1",
			uid: "node-uid",
			labels: { "kubernetes.io/arch": "amd64" },
		},
		spec: {},
		status: {
			conditions: [{ type: "Ready", status: ready ? "True" : "False" }],
			images: [{ names: [image] }],
		},
	};
	const kubectl = (args: string[], body?: string) => {
		calls.push({ args, body: body ? JSON.parse(body) : null });
		if (args[0] === "create") {
			assert.ok(body);
			pod = JSON.parse(body);
			if (createFails) throw new Error("private kubectl diagnostic");
			return JSON.stringify({ metadata: { uid: "pod-uid" } });
		}
		if (args[0] === "delete") {
			if (cleanupFails) throw new Error("private cleanup diagnostic");
			return "{}";
		}
		let result: unknown;
		if (args.includes("namespace"))
			result = {
				metadata: {
					uid: args[2] === "kube-system" ? clusterUid : target.namespaceUid,
					labels: {
						"agent-infra.agora.io/environment": target.environment,
						"agent-infra.agora.io/bootstrap-id": target.installationId,
					},
				},
			};
		else if (args.includes("imagecaches.eci.alibabacloud.com"))
			result = {
				items: [
					{ spec: { images: [invalidImage ? "example:latest" : image] } },
				],
			};
		else if (args.includes("deployments"))
			result = {
				items: [{ spec: { template: { spec: { containers: [{ image }] } } } }],
			};
		else if (args.includes("nodes")) {
			if (discoveryFails) throw new Error("private node discovery timeout");
			result = { items: [node] };
		} else if (args.includes("node"))
			result = {
				...node,
				metadata: {
					...node.metadata,
					uid: replaced ? "replacement" : "node-uid",
				},
			};
		else if (args.includes("pod"))
			result = {
				metadata: { uid: podReplaced ? "replacement-pod-uid" : "pod-uid" },
				spec: {
					...pod.spec,
					containers: pod.spec.containers.map((c) => ({
						...c,
						image: observedSpecImage ?? c.image,
					})),
				},
				status: {
					phase,
					containerStatuses: statuses ?? [
						{
							name: "image-0",
							image,
							imageID: `docker-pullable://${image}`,
							state: { terminated: { exitCode: 0 } },
						},
					],
				},
			};
		else throw new Error(`unhandled mock command ${args.join(" ")}`);
		return JSON.stringify(result);
	};
	return {
		calls,
		saved,
		run: () =>
			warmNodes(target, {
				kubectl,
				helm: () => '[{"revision":1,"status":"deployed"}]',
				timeoutMs: 20,
				now: () => time,
				signal: controller.signal,
				sleep: async (ms) => {
					if (abortDuringWait) controller.abort();
					else time += ms;
				},
				save: (r) => {
					if (
						saveFails === true ||
						(saveFails === "final" && saved.length > 0) ||
						(saveFails === "after-create" && r.nodes[0]?.cleanup === "pending")
					)
						throw new Error("receipt write failed");
					saved.push(structuredClone(r));
				},
			}),
	};
}

test("a real digest hit records every node/image and does not trust status.images", async () => {
	const f = fixture();
	const receipt = await f.run();
	assert.equal(receipt.status, "complete");
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "DIGEST_CONFIRMED");
	assert.equal(receipt.nodes[0]?.uid, "node-uid");
	assert.equal(f.calls.filter((c) => c.args[0] === "create").length, 1);
	assert.deepEqual(
		f.calls.find((c) => c.args[0] === "create")?.body?.spec?.imagePullSecrets,
		[{ name: "registry-pull" }],
	);
	assert.equal(f.saved[0]?.status, "pending");
	assert.equal(f.saved.at(-1)?.status, "complete");
	assert.deepEqual(
		f.calls.find((c) => c.args[0] === "delete")?.body?.preconditions,
		{ uid: "pod-uid" },
	);
});

test("a config digest in status.image does not hide a confirmed repo manifest digest", async () => {
	const receipt = await fixture({
		statuses: [
			{
				name: "image-0",
				image: `sha256:${"d".repeat(64)}`,
				imageID: `containerd://${image}`,
				state: { terminated: { exitCode: 0 } },
			},
		],
	}).run();
	assert.equal(receipt.status, "complete");
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "DIGEST_CONFIRMED");
});

test("not-ready node is a durable per-image miss and deployment can continue", async () => {
	const f = fixture({ ready: false });
	const receipt = await f.run();
	assert.equal(receipt.status, "incomplete");
	assert.equal(receipt.nodes[0]?.images[0]?.image, image);
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "NODE_NOT_READY");
	assert.equal(f.calls.filter((c) => c.args[0] === "create").length, 0);
	assert.equal(f.saved.at(-1)?.status, "incomplete");
});

test("timeout returns incomplete without throwing and persists timeout plus identity", async () => {
	const f = fixture({ phase: "Pending", statuses: [] });
	const receipt = await f.run();
	assert.equal(receipt.status, "incomplete");
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "TIMEOUT");
	assert.equal(receipt.nodes[0]?.cleanup, "requested");
	assert.ok(receipt.finishedAt);
});

test("node discovery failure persists an explicit gap without resource writes or raw errors", async () => {
	const f = fixture({ discoveryFails: true });
	const receipt = await f.run();
	assert.equal(receipt.status, "incomplete");
	assert.deepEqual(receipt.discovery, {
		status: "unavailable",
		reason: "NODE_DISCOVERY_UNAVAILABLE",
	});
	assert.deepEqual(receipt.nodes, []);
	assert.deepEqual(receipt.images, [image]);
	assert.ok(receipt.finishedAt);
	assert.deepEqual(f.saved.at(-1), receipt);
	assert.equal(
		f.calls.filter((c) => ["create", "delete"].includes(c.args[0] ?? ""))
			.length,
		0,
	);
	assert.ok(
		!JSON.stringify(f.saved).includes("private node discovery timeout"),
	);
});

test("receipt failure remains fatal before discovery and any resource write", async () => {
	const f = fixture({ discoveryFails: true, saveFails: true });
	await assert.rejects(f.run, /receipt write failed/u);
	assert.equal(
		f.calls.filter(
			(c) =>
				c.args.includes("nodes") ||
				["create", "delete"].includes(c.args[0] ?? ""),
		).length,
		0,
	);
});

test("saving a discovery-failure receipt is fatal when final persistence fails", async () => {
	const f = fixture({ discoveryFails: true, saveFails: "final" });
	await assert.rejects(f.run, /receipt write failed/u);
	assert.equal(f.saved.length, 1);
	assert.equal(
		f.calls.filter((c) => ["create", "delete"].includes(c.args[0] ?? ""))
			.length,
		0,
	);
});

test("CRI forms confirm exact repo digests even when status.image is a display alias", async () => {
	for (const imageID of [
		image,
		`docker-pullable://${image}`,
		`containerd://${image}`,
	]) {
		const receipt = await fixture({
			statuses: [
				{ name: "image-0", image: "ghcr.io/example/template:release", imageID },
			],
		}).run();
		assert.equal(receipt.status, "complete");
	}
});

test("wrong repo, wrong manifest and bare imageID digests remain unverified", async () => {
	for (const imageID of [
		`ghcr.io/example/other@sha256:${"a".repeat(64)}`,
		`docker-pullable://ghcr.io/example/template@sha256:${"c".repeat(64)}`,
		`sha256:${"a".repeat(64)}`,
		`containerd://sha256:${"a".repeat(64)}`,
	]) {
		const receipt = await fixture({
			statuses: [{ name: "image-0", image, imageID }],
		}).run();
		assert.equal(receipt.status, "incomplete");
		assert.equal(
			receipt.nodes[0]?.images[0]?.reason,
			"IMAGE_DIGEST_UNVERIFIED",
		);
	}
});

test("a correct imageID cannot cover a different spec image or a same-name replacement Pod", async () => {
	for (const options of [
		{ observedSpecImage: `ghcr.io/example/other@sha256:${"a".repeat(64)}` },
		{ podReplaced: true },
	]) {
		const f = fixture(options);
		const receipt = await f.run();
		assert.equal(receipt.status, "incomplete");
		assert.equal(
			receipt.nodes[0]?.images[0]?.reason,
			options.podReplaced ? "IDENTITY_CHANGED" : "IMAGE_DIGEST_UNVERIFIED",
		);
		assert.deepEqual(
			f.calls.find((c) => c.args[0] === "delete")?.body?.preconditions,
			{ uid: "pod-uid" },
		);
	}
});

test("failed digest evidence retains safe spec, display image, imageID and termination only", async () => {
	const statusImage = `sha256:${"d".repeat(64)}`;
	const imageID = `containerd://ghcr.io/example/other@sha256:${"a".repeat(64)}`;
	const receipt = await fixture({
		statuses: [
			{
				name: "image-0",
				image: statusImage,
				imageID,
				state: {
					terminated: { exitCode: 1, message: "PRIVATE_TERMINATION_MESSAGE" },
				},
			},
		],
	}).run();
	const evidence = receipt.nodes[0]?.images[0];
	assert.ok(evidence);
	assert.equal(evidence.reason, "IMAGE_DIGEST_UNVERIFIED");
	assert.equal(evidence.specImage, image);
	assert.equal(evidence.statusImage, statusImage);
	assert.equal(evidence.imageId, imageID);
	assert.deepEqual(evidence.terminated, { exitCode: 1 });
	assert.ok(!JSON.stringify(receipt).includes("PRIVATE_TERMINATION_MESSAGE"));
});

test("diagnostic image fields reject oversized or non-reference text", async () => {
	const receipt = await fixture({
		observedSpecImage: "PRIVATE_SPEC\nTEXT",
		statuses: [
			{
				name: "image-0",
				image: "PRIVATE_DISPLAY\nTEXT",
				imageID: `ghcr.io/${"x".repeat(600)}`,
				state: { terminated: { exitCode: "PRIVATE_EXIT_CODE" } },
			},
		],
	}).run();
	const evidence = receipt.nodes[0]?.images[0];
	assert.ok(evidence);
	assert.equal(evidence.reason, "IMAGE_DIGEST_UNVERIFIED");
	assert.equal(evidence.specImage, null);
	assert.equal(evidence.statusImage, null);
	assert.equal(evidence.imageId, null);
	assert.deepEqual(evidence.terminated, { exitCode: null });
	assert.ok(!JSON.stringify(receipt).includes("PRIVATE_"));
});

test("image pull failure is non-blocking but termination with a different digest is not a hit", async () => {
	for (const [status, reason] of [
		[
			{ state: { waiting: { reason: "ImagePullBackOff" } } },
			"ImagePullBackOff",
		],
		[
			{
				imageID: `ghcr.io/example/template@sha256:${"c".repeat(64)}`,
				state: { terminated: {} },
			},
			"IMAGE_DIGEST_UNVERIFIED",
		],
	] as const) {
		const receipt = await fixture({
			statuses: [{ name: "image-0", image, ...status }],
		}).run();
		assert.equal(receipt.status, "incomplete");
		assert.equal(receipt.nodes[0]?.images[0]?.reason, reason);
	}
});

test("node identity change and unknown create outcome never become hits or retry writes", async () => {
	const replaced = await fixture({ replaced: true }).run();
	assert.equal(replaced.nodes[0]?.images[0]?.reason, "IDENTITY_CHANGED");
	const f = fixture({ createFails: true });
	const receipt = await f.run();
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "POD_CREATE_UNAVAILABLE");
	assert.equal(receipt.nodes[0]?.cleanup, "unknown-create-result");
	assert.equal(f.calls.filter((c) => c.args[0] === "create").length, 1);
	assert.equal(f.calls.filter((c) => c.args[0] === "delete").length, 0);
	assert.ok(!JSON.stringify(receipt).includes("private kubectl diagnostic"));
});

test("mutable image and stale target remain fatal before any write", async () => {
	for (const options of [
		{ invalidImage: true },
		{ clusterUid: "different-cluster" },
	]) {
		const f = fixture(options);
		await assert.rejects(f.run, /WARM_(IMAGE_DIGEST_INVALID|TARGET_MISMATCH)/u);
		assert.equal(
			f.calls.filter((c) => ["create", "delete"].includes(c.args[0] ?? ""))
				.length,
			0,
		);
	}
});

test("the manual entry loads deployment data and writes a private receipt", (t) => {
	const { root, env, run, receipt, commandLog, lane } = manualFixture(t);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /ECS warm complete: 0 misses/u);
	assert.equal(statSync(receipt).mode & 0o777, 0o600);
	const report = JSON.parse(readFileSync(receipt, "utf8"));
	assert.equal(report.namespace, lane.namespace);
	assert.equal(report.sourceSha, target.sourceSha);
	assert.deepEqual(report.images, [
		`registry.example.test/team/enterprise-directory-sync@sha256:${"c".repeat(64)}`,
		`registry.example.test/team/live-cache@sha256:${"e".repeat(64)}`,
		`registry.example.test/team/live-web@sha256:${"d".repeat(64)}`,
		image,
	]);
	assert.equal(report.nodes[0].cleanup, "requested");
	const calls = readFileSync(commandLog, "utf8");
	assert.match(
		calls,
		/history agent-infra -n agent-infra-helm-history --max 10 -o json/u,
	);
	assert.match(calls, /get deployments agent-infra-web agent-infra-directory/u);
	assert.ok(!readFileSync(receipt, "utf8").includes(root));
	assert.ok(!JSON.stringify(report).includes(env.AGENT_INFRA_KUBECONFIG));
});

function manualFixture(t: TestContext, environment = "prod") {
	const root = mkdtempSync(join(tmpdir(), "warm-nodes-fixture-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const write = (file: string, data: unknown) => {
		const path = join(root, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
	};
	const platformImages = {
		web: {
			repository: "ghcr.io/agoraio-extensions/agent-infra/web",
			digest: `sha256:${"a".repeat(64)}`,
		},
		enterpriseDirectorySync: {
			repository:
				"ghcr.io/agoraio-extensions/agent-infra/enterprise-directory-sync",
			digest: `sha256:${"c".repeat(64)}`,
		},
	};
	const lane = {
		environment,
		namespace: environment === "prod" ? "agent-infra" : target.namespace,
		release: environment === "prod" ? "agent-infra" : target.release,
		helmHistoryNamespace:
			environment === "prod"
				? "agent-infra-helm-history"
				: target.historyNamespace,
		cluster: { kubeSystemUid: target.clusterUid },
		images: {
			pullPrefix: "registry.example.test/team",
			pullSecret: "registry-pull",
		},
		source: { sha: target.sourceSha },
	};
	write(`environments/${environment}/lane.json`, lane);
	write(`.secrets/${environment}/material/installation.json`, {
		namespaceUid: target.namespaceUid,
		installationId: target.installationId,
	});
	for (const name of ["platform-amd64", "templates-amd64", "runtime-host"])
		write(`releases/${name}.json`, {
			commitSha: target.sourceSha,
			platform: "linux/amd64",
			images: name === "platform-amd64" ? platformImages : {},
		});
	const fake = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.WARM_FIXTURE_LOG, args.join(' ') + '\\n');
if (args[0] !== '--kubeconfig' || args[1] !== process.env.AGENT_INFRA_KUBECONFIG) process.exit(2);
const response = (data) => process.stdout.write(JSON.stringify(data));
const target = ${JSON.stringify(target)};
const node = { metadata: { name: 'ecs-1', uid: 'node-uid', labels: { 'kubernetes.io/arch': 'amd64' } }, status: { conditions: [{ type: 'Ready', status: 'True' }] } };
if (args.includes('history')) {
  if (process.env.WARM_FIXTURE_HISTORY === 'unreadable') {
    process.stderr.write('private Helm read failure');
    process.exit(4);
  }
  response([{ revision: 1, status: process.env.WARM_FIXTURE_HISTORY || 'deployed' }]);
}
else if (args.includes('kube-system')) response({ metadata: { uid: target.clusterUid } });
else if (args.includes('namespace')) response({ metadata: { uid: target.namespaceUid, labels: {
  'agent-infra.agora.io/environment': ${JSON.stringify(environment)},
  'agent-infra.agora.io/bootstrap-id': process.env.WARM_FIXTURE_INSTALLATION || target.installationId } } });
else if (args.includes('imagecaches.eci.alibabacloud.com')) response({ items: [{ spec: { images: ['registry.example.test/team/live-cache@sha256:${"e".repeat(64)}'] } }] });
else if (args.includes('deployments')) response({ items: [{ spec: { template: { spec: { containers: [{ image: 'registry.example.test/team/live-web@sha256:${"d".repeat(64)}' }] } } } }] });
else if (args.includes('nodes')) response({ items: process.env.WARM_FIXTURE_NO_NODES ? [] : [node] });
else if (args.includes('node')) response(node);
else if (args.includes('create')) {
  writeFileSync(process.env.WARM_FIXTURE_POD, readFileSync(0));
  response({ metadata: { uid: 'pod-uid' } });
} else if (args.includes('pod')) {
  const { spec } = JSON.parse(readFileSync(process.env.WARM_FIXTURE_POD));
  response({ metadata: { uid: 'pod-uid' }, spec, status: { containerStatuses: spec.containers.map(c => ({ name: c.name, imageID: c.image })) } });
} else if (args.includes('delete')) response({});
else process.exit(3);
`;
	for (const command of ["kubectl", "helm"])
		writeFileSync(join(bin, command), fake, { mode: 0o700 });
	const receipt = join(root, "state", "receipt.json");
	const commandLog = join(root, "commands.log");
	const env = {
		PATH: bin,
		AGENT_INFRA_KUBECONFIG: join(root, "synthetic-kubeconfig"),
		WARM_FIXTURE_LOG: commandLog,
		WARM_FIXTURE_POD: join(root, "pod.json"),
	};
	const run = (extra: Record<string, string> = {}) =>
		spawnSync(
			process.execPath,
			[
				fileURLToPath(
					new URL("../deploy/ack/warm-nodes-cli.ts", import.meta.url),
				),
				"--deployment-root",
				root,
				"--env",
				environment,
				"--receipt",
				receipt,
			],
			{ env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 },
		);
	return { root, env, run, receipt, commandLog, lane, write, platformImages };
}

test("cancellation settles pending images and sends UID-scoped cleanup", async () => {
	const f = fixture({ phase: "Pending", statuses: [], abortDuringWait: true });
	const receipt = await f.run();
	assert.equal(receipt.nodes[0]?.images[0]?.reason, "INTERRUPTED");
	assert.deepEqual(
		f.calls.find((call) => call.args[0] === "delete")?.body?.preconditions,
		{ uid: "pod-uid" },
	);
});

test("failed cleanup is recorded without retaining the diagnostic", async () => {
	const receipt = await fixture({ cleanupFails: true }).run();
	assert.equal(receipt.nodes[0]?.cleanup, "unavailable");
	assert.ok(!JSON.stringify(receipt).includes("private cleanup diagnostic"));
});

test("receipt failure after a confirmed create is fatal and the Pod is still cleaned up", async () => {
	const f = fixture({ saveFails: "after-create" });
	await assert.rejects(f.run, /receipt write failed/u);
	assert.deepEqual(
		f.calls.find((call) => call.args[0] === "delete")?.body?.preconditions,
		{ uid: "pod-uid" },
	);
	assert.equal(f.saved.at(-1)?.nodes[0]?.cleanup, "requested");
});

test("the entry refuses stale installation identity or unreadable migrated history before resource writes", (t) => {
	const f = manualFixture(t);
	for (const [extra, diagnostic] of [
		[{ WARM_FIXTURE_INSTALLATION: "replacement" }, "WARM_TARGET_MISMATCH"],
		[{ WARM_FIXTURE_HISTORY: "failed" }, "WARM_HISTORY_UNREADABLE"],
	] as const) {
		const result = f.run(extra);
		assert.equal(result.status, 1);
		assert.equal(result.stderr.trim(), diagnostic);
	}
	assert.doesNotMatch(readFileSync(f.commandLog, "utf8"), /create|delete/u);
});

test("the entry rejects mixed manifest sources before Kubernetes access", (t) => {
	const f = manualFixture(t);
	f.write("releases/templates-amd64.json", { commitSha: "d".repeat(40) });
	const result = f.run();
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_RELEASE_SOURCE_MISMATCH");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

function scopedPreviewFixture(
	t: TestContext,
	slot: string,
	historyNamespace = `agent-infra-preview-${slot}`,
) {
	const f = manualFixture(t, slot);
	const releasePrefix = `registry.example.test/team/preview/${slot}`;
	f.write(`environments/${slot}/lane.json`, {
		...f.lane,
		namespace: `agent-infra-preview-${slot}`,
		release: "agent-infra",
		helmHistoryNamespace: historyNamespace,
		images: {
			...f.lane.images,
			releasePullPrefix: releasePrefix,
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			repositories: ["team/agent-runtime-codex"],
		},
	});
	const publication = (repository: string) => ({
		repository: `ghcr.io/agoraio-extensions/agent-infra/${repository}`,
		digest: `sha256:${"f".repeat(64)}`,
	});
	const manifest = (images: Record<string, unknown>) => ({
		schemaVersion: 1,
		commitSha: target.sourceSha,
		platform: "linux/amd64",
		images,
	});
	f.write("scoped.json", {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: target.sourceSha,
			previewSlot: slot,
		},
		manifests: {
			"platform-amd64": manifest({
				...f.platformImages,
				platformApi: publication("platform-api"),
				platformWorker: publication("platform-worker"),
			}),
			"runtime-host": manifest({
				runtimeHost: publication("agent-runtime-host"),
				customBase: publication("custom-agent-base"),
			}),
			"templates-amd64": manifest(
				Object.fromEntries(
					["codex", "claude", "opencode", "pi"].map((name) => [
						name,
						publication(`agent-runtime-${name}`),
					]),
				),
			),
		},
	});
	return {
		...f,
		releasePrefix,
		runScoped: () =>
			f.run({
				AGENT_INFRA_RELEASE_FILE: join(f.root, "scoped.json"),
				WARM_FIXTURE_NO_NODES: "yes",
			}),
	};
}

test("each preview slot loads its own scoped publication and registry prefix", async (t) => {
	for (const slot of ["p1", "p2", "p3", "p4", "p5"]) {
		await t.test(slot, (t) => {
			const f = scopedPreviewFixture(t, slot);
			const { releasePrefix } = f;
			const result = f.runScoped();
			assert.equal(result.status, 0, result.stderr);
			const receipt = JSON.parse(readFileSync(f.receipt, "utf8"));
			assert.equal(receipt.namespace, `agent-infra-preview-${slot}`);
			assert.ok(
				receipt.images.includes(
					`${releasePrefix}/web@sha256:${"a".repeat(64)}`,
				),
			);
			assert.ok(
				receipt.images.includes(
					`${releasePrefix}/enterprise-directory-sync@sha256:${"c".repeat(64)}`,
				),
			);
		});
	}
});

test("a legacy installation uses the supplied migrated history location", (t) => {
	const f = manualFixture(t);
	f.write("environments/prod/lane.json", {
		...f.lane,
		helmHistoryNamespace: undefined,
	});
	const result = f.run({
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: "agent-infra-helm-history",
		WARM_FIXTURE_HISTORY: "failed",
	});
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_HISTORY_UNREADABLE");
	const calls = readFileSync(f.commandLog, "utf8");
	assert.match(calls, /history agent-infra -n agent-infra-helm-history/u);
	assert.doesNotMatch(calls, /create|delete/u);
});

test("an unscoped release still rejects a lane that targets another preview namespace", (t) => {
	const f = manualFixture(t, "p2");
	f.write("environments/p2/lane.json", {
		...f.lane,
		namespace: "agent-infra-preview-p1",
		release: "agent-infra",
	});
	const result = f.run({ WARM_FIXTURE_NO_NODES: "yes" });
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_TARGET_INVALID");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

test("conflicting migration history inputs refuse preheating before querying Kubernetes", (t) => {
	const f = manualFixture(t);
	const result = f.run({
		AGENT_INFRA_HELM_HISTORY_NAMESPACE: "conflicting-history",
		WARM_FIXTURE_NO_NODES: "yes",
	});
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_HISTORY_NAMESPACE_CONFLICT");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

test("a failed migrated history read omits raw Helm errors and stops before writes", (t) => {
	const f = manualFixture(t);
	const result = f.run({ WARM_FIXTURE_HISTORY: "unreadable" });
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_HISTORY_UNREADABLE");
	assert.doesNotMatch(readFileSync(f.commandLog, "utf8"), /create|delete/u);
});

test("preview history cannot query another slot", (t) => {
	const f = scopedPreviewFixture(t, "p2", "agent-infra-preview-p3");
	const result = f.runScoped();
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_HISTORY_NAMESPACE_INVALID");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

test("production history cannot query an unrelated namespace", async (t) => {
	for (const input of ["lane", "override"]) {
		await t.test(input, (t) => {
			const f = manualFixture(t, "prod");
			f.write("environments/prod/lane.json", {
				...f.lane,
				namespace: "agent-infra",
				release: "agent-infra",
				helmHistoryNamespace: input === "lane" ? "test-foreign" : undefined,
			});
			const result = f.run({
				WARM_FIXTURE_NO_NODES: "yes",
				...(input === "override"
					? { AGENT_INFRA_HELM_HISTORY_NAMESPACE: "test-foreign" }
					: {}),
			});
			assert.equal(result.status, 1);
			assert.equal(result.stderr.trim(), "WARM_HISTORY_NAMESPACE_INVALID");
			assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
		});
	}
});

test("production accepts history in the verified workload namespace without a separate history query", (t) => {
	const f = manualFixture(t);
	f.write("environments/prod/lane.json", {
		...f.lane,
		helmHistoryNamespace: f.lane.namespace,
	});
	const result = f.run({ WARM_FIXTURE_NO_NODES: "yes" });
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(readFileSync(f.commandLog, "utf8"), / history /u);
});

test("production rejects a different workload namespace even with history at the same location", (t) => {
	const f = manualFixture(t);
	f.write("environments/prod/lane.json", {
		...f.lane,
		namespace: "test-foreign",
		release: "test-foreign",
		helmHistoryNamespace: "test-foreign",
	});
	const result = f.run({ WARM_FIXTURE_NO_NODES: "yes" });
	assert.equal(result.status, 1);
	assert.equal(result.stderr.trim(), "WARM_TARGET_INVALID");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

function unscopedPreviewFixture(t: TestContext, slot: string) {
	const f = manualFixture(t, slot);
	const namespace = `agent-infra-preview-${slot}`;
	f.write(`environments/${slot}/lane.json`, {
		...f.lane,
		environment: slot === "p1" ? undefined : slot,
		namespace,
		release: "agent-infra",
		helmHistoryNamespace: namespace,
	});
	const manifests = Object.fromEntries(
		["platform-amd64", "templates-amd64", "runtime-host"].map((name) => [
			name,
			{
				commitSha: target.sourceSha,
				platform: "linux/amd64",
				images: name === "platform-amd64" ? f.platformImages : {},
			},
		]),
	);
	f.write("legacy-release.json", {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: target.sourceSha,
		},
		manifests,
	});
	return {
		...f,
		runUnscoped: () =>
			f.run({
				AGENT_INFRA_RELEASE_FILE: join(f.root, "legacy-release.json"),
				WARM_FIXTURE_NO_NODES: "yes",
			}),
	};
}

test("p2 through p5 reject a release file with no preview slot before any command", async (t) => {
	for (const slot of ["p2", "p3", "p4", "p5"]) {
		await t.test(slot, (t) => {
			const f = unscopedPreviewFixture(t, slot);
			const result = f.runUnscoped();
			assert.equal(result.status, 1);
			assert.equal(result.stderr.trim(), "WARM_RELEASE_SOURCE_MISMATCH");
			assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
		});
	}
});

test("historical p1 release files still use their configured shared mirror", (t) => {
	const f = unscopedPreviewFixture(t, "p1");
	const result = f.runUnscoped();
	assert.equal(result.status, 0, result.stderr);
	const receipt = JSON.parse(readFileSync(f.receipt, "utf8"));
	assert.equal(receipt.namespace, "agent-infra-preview-p1");
	assert.ok(receipt.images.includes(image));
	assert.doesNotMatch(readFileSync(f.commandLog, "utf8"), / history /u);
});

test("a digest from the wrong published repository cannot substitute for the web candidate", (t) => {
	const f = manualFixture(t);
	f.write("releases/platform-amd64.json", {
		commitSha: target.sourceSha,
		images: {
			...f.platformImages,
			web: f.platformImages.enterpriseDirectorySync,
		},
	});
	const swapped = f.run({ WARM_FIXTURE_NO_NODES: "yes" });
	assert.equal(swapped.status, 1);
	assert.equal(swapped.stderr.trim(), "WARM_IMAGE_REPOSITORY_NOT_PUBLISHED");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });

	f.write("environments/prod/lane.json", { ...f.lane, images: undefined });
	f.write("releases/platform-amd64.json", {
		commitSha: target.sourceSha,
		images: {
			...f.platformImages,
			web: {
				...f.platformImages.web,
				repository: "foreign.example.test/team/web",
			},
		},
	});
	const foreign = f.run({ WARM_FIXTURE_NO_NODES: "yes" });
	assert.equal(foreign.status, 1);
	assert.equal(foreign.stderr.trim(), "WARM_IMAGE_REPOSITORY_NOT_PUBLISHED");
	assert.throws(() => statSync(f.commandLog), { code: "ENOENT" });
});

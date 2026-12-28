import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { mock } from "node:test";
import { parse, stringify } from "yaml";
import {
	cleanup,
	main,
	probeLabelKeysV1,
	probeNodePlanV1,
	recordProbeStepV1,
} from "../../deploy/ack/networkpolicy-probe.mjs";
import {
	decodePreviewConfigurationPackage,
	packageSha256,
} from "../../deploy/ack/preview-configuration-package.ts";
import { initialEvidenceFile } from "../../deploy/ack/preview-initial-evidence.ts";
import { p3Deadline } from "../../deploy/ack/preview-p3-sequence.ts";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { networkPolicyDeploymentConfig } from "./networkpolicy-evidence.mjs";
import { cluster } from "./networkpolicy-probe-cluster.mjs";
import { initialApi } from "./p3-initial-delete.mjs";
import { liveCluster, ordinary } from "./p3-initial-network.mjs";
import { initialImage, initialStatus } from "./p3-initial-probe.mjs";
import { publisher } from "./preview-input-publisher.mjs";

const namespace = "agent-infra-preview-p3";

async function observed(t, interrupt = false) {
	const dir = mkdtempSync(join(tmpdir(), "p3-derived-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const world = cluster();
	const runId = "derived93";
	const { entry, objects, files } = probeNodePlanV1({
		namespace,
		runId,
		index: 0,
		node: world.nodes[0],
		architecture: "amd64",
		config: networkPolicyDeploymentConfig(),
		variant: "internal-only",
		image: initialImage,
		pullSecret: "registry-reader",
		port: 18080,
	});
	const { target, sourceWorker, sourceOther } = objects;
	// This cleanup fixture starts with the generic ECI plan, not the initial renderer.
	for (const pod of [target.spec.template, sourceWorker, sourceOther]) {
		assert.equal(pod.spec.tolerations.length, 1);
		pod.metadata.annotations = { "k8s.aliyun.com/eci-auto-imc": "false" };
		for (const key of [
			"node.kubernetes.io/not-ready",
			"node.kubernetes.io/unreachable",
		])
			pod.spec.tolerations.push({
				key,
				operator: "Exists",
				effect: "NoExecute",
				tolerationSeconds: 300,
			});
	}
	entry.workloadsSha256 = networkPolicySpecSha256V1({
		target,
		sourceWorker,
		sourceOther,
	});
	const run = {
		schemaVersion: 1,
		kind: "agent-infra-networkpolicy-probe-run",
		namespace,
		runId,
		nodes: [entry],
		initialNetwork: { probePullSecret: "registry-reader" },
		initialTarget: {
			clusterUid: world.state.kubeSystemUid,
			namespace: { name: namespace, uid: world.state.namespaceUid },
		},
	};
	writeFileSync(join(dir, "run.json"), JSON.stringify(run));
	const manifests = join(dir, "manifests/n0");
	mkdirSync(manifests, { recursive: true });
	for (const [name, object] of Object.entries(files)) {
		if (object === objects.deny) continue;
		const text = stringify(object);
		writeFileSync(join(manifests, name), text);
		world.apply(parse(text));
	}
	initialStatus(world, entry.names, namespace);
	// Use independent API names, not names inferred from the Deployment.
	const move = (kind, suffix, name) => {
		const key = kind + "/" + entry.names.target + suffix;
		const item = world.objects.get(key);
		world.objects.delete(key);
		item.metadata.name = name;
		world.objects.set(kind + "/" + name, item);
		return item;
	};
	const rs = move("replicaset", "-rs", entry.names.target + "-6bf49bd9d");
	const pod = move("pod", "-pod", rs.metadata.name + "-cz4qn");
	pod.metadata.ownerReferences[0].name = rs.metadata.name;
	const api = initialApi(world);
	const record = recordProbeStepV1({
		dir,
		namespace,
		index: 0,
		step: "allow",
		kubectl: api,
		exec: interrupt
			? () => {
					throw Error("interrupted before first answer");
				}
			: world.exec,
	});
	if (interrupt)
		await assert.rejects(record, /interrupted before first answer/);
	else await record;
	const receipt = join(dir, "cleanup-receipt.json");
	const result = join(dir, "results/n0.json");
	const calls = [];
	const clear = (request = api) =>
		cleanup({
			dir,
			namespace,
			kubectl(args, body) {
				calls.push(args);
				return request(args, body);
			},
		});
	return { api, calls, clear, receipt, result, world, pod, rs, dir, entry };
}

function launch(action, dir, output, digest, env) {
	const child = spawnSync(
		process.execPath,
		[import.meta.filename, "--derived", action, dir, output, digest],
		{
			encoding: "utf8",
			env,
			timeout: 60000,
		},
	);
	assert(child.stdout, child.stderr);
	const result = JSON.parse(child.stdout);
	assert.equal(
		child.status,
		action === "interrupted" ? 86 : result.code ? 1 : 0,
	);
	return { action, exit: child.status, ...result };
}

// Separate executors share just this synthetic run directory and draft.
// The seal process cannot inspect the cleanup process's return value.
async function phase(action, dir, output, digest) {
	const draft = JSON.parse(readFileSync(join(dirname(output), "draft.json")));
	const world = cluster();
	world.nodes.splice(1, 1);
	const { kubectl } = liveCluster(draft, world, "51381248649/1");
	mock.timers.enable({
		apis: ["Date"],
		now: p3Deadline - (action === "prepare" ? 120000 : 60000),
	});
	const counts = { podGet: 0, rsList: 0, deletes: 0, get: 0, exec: 0 };
	const cleanupReads = { GET: 0, LIST: 0 };
	let cleaning = false;
	const competitors = [];
	const io = {
		readChart: () => resolve("deploy/ack/chart"),
		sleep: async () => {},
		exec(request) {
			counts.exec++;
			return world.exec(request);
		},
		kubectl(args, body) {
			const [verb, kind, name] = args;
			if (verb === "delete") counts.deletes++;
			else {
				assert.equal(verb, "get");
				counts.get++;
				if (cleaning)
					cleanupReads[
						name === "-l" || name === "--field-selector" ? "LIST" : "GET"
					]++;
				if (counts.get === 1 && action === "race") {
					// Hold the first read while independent contenders open this run.
					for (const other of ["reuse", "seal"])
						competitors.push(launch(other, dir, output, digest, process.env));
				}
				if (counts.get === 1 && action === "lost") throw Error("lost");
				if (kind === "pod" && name.endsWith("-target-pod")) counts.podGet++;
				if (kind === "replicasets" && name === "--field-selector")
					counts.rsList++;
				if (counts.rsList && action === "interrupted") {
					writeSync(1, JSON.stringify({ counts, cleanupReads }));
					process.exit(86);
				}
			}
			return kubectl(args, body);
		},
	};
	const run = (command, ...args) => {
		cleaning = command === "cleanup";
		return main([command, "--dir", dir, ...args], io);
	};
	try {
		let result;
		if (action === "prepare") {
			await run("render", "--run-id", "derived94");
			const { nodes } = JSON.parse(readFileSync(join(dir, "run.json")));
			assert.equal(nodes.length, 1);
			const apply = (file) =>
				world.apply(
					parse(
						readFileSync(join(dir, "manifests/n0", file + ".yaml"), "utf8"),
					),
				);
			for (const file of [
				"target.deployment",
				"source-worker.pod",
				"source-other.pod",
				"policy-original",
			])
				apply(file);
			initialStatus(world, nodes[0].names, namespace);
			for (const step of ["allow", "nonWorker", "deny", "recovery"]) {
				const args = ["--node", "0", "--step", step];
				if (step === "deny" || step === "recovery") {
					await run("retire-policy", ...args);
					apply(step === "deny" ? "policy-deny" : "policy-original");
				}
				mock.timers.tick(1000);
				await run("probe", ...args);
			}
			result = await run("assemble");
			assert.equal((await run("cleanup")).deleted.length, 4);
		} else if (action === "seal") {
			result = await run("seal", "--out", output, "--evidence-sha256", digest);
		} else {
			const { target } = JSON.parse(readFileSync(join(dir, "results/n0.json")));
			if (action === "recheck") {
				const { name, uid } = target.replicaSet;
				world.objects.set("replicaset/" + name, {
					metadata: { name, uid, namespace, labels: {} },
				});
			}
			result = await run("cleanup");
		}
		console.log(
			JSON.stringify({
				status: result.status,
				digest: result.evidenceSha256,
				fieldAcceptanceSigned: result.fieldAcceptanceSigned,
				counts,
				cleanupReads,
				competitors,
			}),
		);
	} catch (error) {
		if (!error.code) throw error;
		console.log(JSON.stringify({ code: error.code, counts, cleanupReads }));
		process.exitCode = 1;
	}
}

function freshRun(t) {
	const local = publisher(t, "p3", "deploy");
	local.commit();
	const source = JSON.parse(readFileSync(local.sourceFile));
	const value = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	).package;
	const home = realpathSync(local.dir);
	const dir = join(home, "measured");
	const inbox = join(home, ".local/state/agent-infra/private/inbox");
	for (const path of [dir, inbox])
		mkdirSync(path, { recursive: true, mode: 0o700 });
	const draft = join(inbox, "draft.json");
	const output = join(inbox, "sealed.json");
	writeFileSync(
		draft,
		JSON.stringify(ordinary(value, cluster().state.namespaceUid)),
		{ mode: 0o600 },
	);
	const exec = (action, digest = "") => {
		const result = launch(action, dir, output, digest, {
			PATH: process.env.PATH,
			HOME: home,
			ACK_NAMESPACE: namespace,
			ACK_P3_INITIAL_PACKAGE: draft,
			ACK_P3_DRAFT_SHA256: packageSha256(readFileSync(draft)),
			ACK_P3_EXECUTOR_SHA: "a".repeat(40),
			ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
			ACK_CLUSTER_ID: "fixture",
			NP_PROBE_IMAGE: initialImage,
			NP_PROBE_PULL_SECRET: "registry-reader",
		});
		t.diagnostic(JSON.stringify(result));
		return result;
	};
	const first = exec("prepare");
	assert.equal(first.status, "assembled");
	assert.equal(first.counts.deletes, 6);
	assert.equal(first.counts.podGet, 1);
	assert.equal(first.counts.rsList, 1);
	assert.deepEqual(first.cleanupReads, { GET: 15, LIST: 8 });
	return { dir, output, exec: (action) => exec(action, first.digest) };
}

if (process.argv[2] === "--derived") {
	await phase(...process.argv.slice(3));
} else {
	test("independent seal refuses a failed probe even with complete steps and cleanup", (t) => {
		const { dir, output, exec } = freshRun(t);
		const file = join(dir, "results/n0.json");
		const record = JSON.parse(readFileSync(file));
		record.failed = {
			step: "allow",
			code: "PROBE_NOT_RECORDED",
			policyUid: record.steps.allow.policyUid,
		};
		writeFileSync(file, JSON.stringify(record));
		const result = exec("seal");
		assert.equal(result.code, "PROBE_RUNTIME_UNPROVEN");
		assert.equal(result.counts.exec, 0);
		assert.equal(result.counts.deletes, 0);
		assert(!existsSync(output));
		assert.deepEqual(JSON.parse(readFileSync(file)), record);
	});

	test("direct independent seal after measured cleanup adds only the original evidence", (t) => {
		const { dir, output, exec } = freshRun(t);
		const receipt = join(dir, "cleanup-receipt.json");
		const original = readFileSync(receipt);
		const result = exec("seal");
		assert.equal(result.status, "sealed");
		assert.equal(result.fieldAcceptanceSigned, false);
		assert.equal(result.digest, JSON.parse(original).evidenceSha256);
		assert.deepEqual(result.cleanupReads, { GET: 0, LIST: 0 });
		assert.equal(result.counts.get, 14);
		assert.equal(result.counts.deletes, 0);
		const draft = JSON.parse(readFileSync(join(dirname(output), "draft.json")));
		draft.files[initialEvidenceFile] = readFileSync(
			join(dir, "evidence.json"),
			"base64",
		);
		assert.deepEqual(JSON.parse(readFileSync(output)), draft);
		assert.deepEqual(readFileSync(receipt), original);
	});

	for (const action of ["recheck", "lost", "interrupted"]) {
		test("independent seal refuses stale cleaned after " + action, (t) => {
			const { dir, output, exec } = freshRun(t);
			const receipt = join(dir, "cleanup-receipt.json");
			const original = readFileSync(receipt);
			const check = exec(action);
			if (action !== "interrupted")
				assert.equal(
					check.code,
					action === "lost" ? "READ_FAILED" : "CLEANUP_NOT_COMPLETE",
				);
			assert.equal(check.counts.deletes, 0);
			assert.equal(check.counts.get, action === "lost" ? 1 : 15);
			assert.deepEqual(
				check.cleanupReads,
				action === "lost" ? { GET: 1, LIST: 0 } : { GET: 7, LIST: 8 },
			);
			assert.equal(exec("seal").code, "CLEANUP_NOT_COMPLETE");
			const retry = exec("reuse");
			assert.equal(retry.code, "CLEANUP_NOT_COMPLETE");
			assert.equal(retry.counts.get, 0);
			assert.deepEqual(readFileSync(receipt), original);
			assert.equal(existsSync(output), false);
		});
	}

	test("same-run recheck excludes both contenders and permits a later independent seal", (t) => {
		const { dir, output, exec } = freshRun(t);
		const receipt = join(dir, "cleanup-receipt.json");
		const original = readFileSync(receipt);
		const check = exec("race");
		assert.equal(check.status, "cleaned");
		assert.deepEqual(
			check.competitors.map((item) => item.code),
			["CLEANUP_NOT_COMPLETE", "CLEANUP_NOT_COMPLETE"],
		);
		assert.equal(check.competitors[0].counts.get, 0);
		assert.deepEqual(check.cleanupReads, { GET: 7, LIST: 8 });
		assert.deepEqual(check.counts, {
			podGet: 1,
			rsList: 1,
			deletes: 0,
			get: 15,
			exec: 0,
		});
		assert.equal(existsSync(output), false);
		const sealed = exec("seal");
		assert.equal(sealed.status, "sealed");
		assert.deepEqual(sealed.counts, {
			podGet: 0,
			rsList: 0,
			deletes: 0,
			get: 14,
			exec: 0,
		});
		assert.equal(existsSync(output), true);
		assert.deepEqual(readFileSync(receipt), original);
	});

	test("reappearing top-level object cannot acquire a new deletion intent on recheck", async (t) => {
		const { calls, clear, dir, entry, world } = await observed(t);
		const policy = structuredClone(
			world.objects.get("networkpolicy/" + entry.names.original),
		);
		assert.equal(clear().status, "cleaned");
		const intents = () =>
			readdirSync(dir).filter((name) => name.startsWith("delete-"));
		const before = intents();
		policy.metadata.name = entry.names.deny;
		world.apply(policy);
		calls.length = 0;
		assert.throws(() => clear(), /CLEANUP_NOT_COMPLETE/);
		assert.deepEqual(intents(), before);
		assert.equal(calls.filter((a) => a[0] === "delete").length, 0);
		assert(world.objects.has("networkpolicy/" + entry.names.deny));
	});

	test("failed first sample retains the observed pair for abort cleanup", async (t) => {
		const { calls, clear, pod, rs, result } = await observed(t, true);
		const target = JSON.parse(readFileSync(result)).target;
		assert.equal(target.pod, pod.metadata.name);
		assert.deepEqual(target.replicaSet, {
			name: rs.metadata.name,
			uid: rs.metadata.uid,
		});
		assert.equal(clear().deleted.length, 4);
		assert.deepEqual(calls.slice(-2), [
			["get", "pod", pod.metadata.name, "--ignore-not-found", "-o", "json"],
			[
				"get",
				"replicasets",
				"--field-selector",
				"metadata.name=" + rs.metadata.name,
				"--chunk-size=0",
				"-o",
				"json",
			],
		]);
	});

	test("missing or misbound observations never supply cleanup read targets", async (t) => {
		for (const change of [
			(record) => delete record.target.pod,
			(record) => delete record.target.replicaSet,
			(record) => {
				record.target.replicaSet.uid = randomUUID();
			},
			(record) => {
				record.target.replicaSet.name += "-another";
			},
			(record) => {
				record.target.pod += ",metadata.name=elsewhere";
			},
			(record) => {
				record.index = 1;
			},
		]) {
			const { calls, clear, result, receipt } = await observed(t);
			const record = JSON.parse(readFileSync(result));
			change(record);
			writeFileSync(result, JSON.stringify(record));
			assert.throws(() => clear(), /CLEANUP_NOT_COMPLETE/);
			assert(!existsSync(receipt));
			assert(
				!calls.some(
					(args) =>
						args.includes("--field-selector") || args[2]?.includes("-target-"),
				),
			);
		}
	});

	test("unanswered or incomplete child reads cannot issue cleaned", async (t) => {
		for (const response of [
			null,
			"",
			"{}",
			'{"items":[]}',
			'{"apiVersion":"v1","kind":"List","metadata":{"continue":"next"},"items":[]}',
		]) {
			const { api, calls, clear, pod, receipt } = await observed(t);
			assert.throws(
				() =>
					clear((args, body) => {
						if (response === null && args[2] === pod.metadata.name)
							throw Error("synthetic-payload");
						if (args.includes("--field-selector")) return response;
						return api(args, body);
					}),
				{ message: "CLEANUP_NOT_COMPLETE" },
			);
			assert.equal(calls.filter((a) => a[2] === pod.metadata.name).length, 1);
			assert.equal(
				calls.filter((a) => a.includes("--field-selector")).length,
				response === null ? 0 : 1,
			);
			assert(!existsSync(receipt));
		}
	});

	for (const kind of ["pod", "replicaset"]) {
		for (const reuse of [false, true]) {
			test(`initial cleanup refuses a detached ${kind} before ${reuse ? "reusing" : "issuing"} cleaned`, async (t) => {
				const { calls, clear, receipt, world, pod, rs } = await observed(t);
				const item = structuredClone(kind === "pod" ? pod : rs);
				delete item.metadata.labels[probeLabelKeysV1.run];
				delete item.metadata.ownerReferences;
				const key = kind + "/" + item.metadata.name;
				if (reuse) {
					assert.equal(clear().status, "cleaned");
					item.metadata.uid = randomUUID();
					world.objects.set(key, item);
					calls.length = 0;
				} else {
					// The synthetic foreground cascade removes all name-prefixed
					// children. Restore only the one outside that actual owner chain.
					world.state.afterAccept = () => world.objects.set(key, item);
				}
				assert.throws(() => clear(), /CLEANUP_NOT_COMPLETE/);
				assert.equal(
					calls.filter((a) => a[1] === "pod" && a[2] === pod.metadata.name)
						.length,
					1,
				);
				assert.equal(
					calls.filter((a) => a.includes("--field-selector")).length,
					kind === "pod" ? 0 : 1,
				);
				assert.equal(
					calls.filter((a) => a[0] === "delete").length,
					reuse ? 0 : 4,
				);
				assert.equal(existsSync(receipt), reuse);
				assert.equal(world.state.deletes.length, 4);
				assert.equal(world.objects.get(key), item);
			});
		}
	}
}

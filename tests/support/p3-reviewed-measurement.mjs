import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { main as probe } from "../../deploy/ack/networkpolicy-probe.mjs";
import { previewChartDocuments } from "../../deploy/ack/preview-chart.ts";
import {
	configurationArchiveBytes,
	initialRegistryKey,
	initialRegistryOperation,
	previewConfigurationArchivePath,
	previewConfigurationPackageBinding,
	provisionPreviewConfigurationPackage,
} from "../../deploy/ack/preview-configuration-package.ts";
import { projectPreviewDeployMaterials } from "../../deploy/ack/preview-deploy-materials.ts";
import {
	initialInputsSha256,
	initialProbeSource,
} from "../../deploy/ack/preview-initial-evidence.ts";
import { compareMeasurementTrials } from "../../deploy/ack/preview-initial-trial.ts";
import { p3Application } from "../../deploy/ack/preview-p3-sequence.ts";
import { bootstrapPreviewRegistryPull } from "../../deploy/ack/preview-registry-bootstrap.ts";
import {
	prepareReviewedSupply,
	provideReviewedMeasurement,
} from "../../deploy/ack/preview-reviewed-measurement.ts";
import { suppliedInitialRegistry } from "../../deploy/ack/registry-bootstrap.ts";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { cluster, virtualNode } from "./networkpolicy-probe-cluster.mjs";
import { liveCluster, ordinary } from "./p3-initial-network.mjs";
import { initialImage, initialStatus } from "./p3-initial-probe.mjs";
import { reader, trialSource } from "./p3-trial-source.mjs";

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const encode = (object) => b64(JSON.stringify(object));
const decode = (text) => JSON.parse(Buffer.from(text, "base64"));
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const digest = (object) => hash(JSON.stringify(object));
const descriptor = "environments/p3/deploy-materials.json";
function make(path) {
	fs.mkdirSync(path, { recursive: true, mode: 0o700 });
	return path;
}
function save(path, bytes) {
	make(dirname(path));
	fs.writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
	return path;
}

// No original create, plan, failed probe, or first claim is executed. These
// are the distinct records that remain after the creating process has exited.
export function history(t, { f, local, previous }, scenario) {
	const changed = scenario !== "unchanged";
	const root = fs.realpathSync(local.dir);
	const home = process.env.HOME;
	const env = process.env;
	const inbox = make(join(root, ".local/state/agent-infra/private/inbox"));
	const { namespaceUid, clusterUid, installationId } = f;
	const {
		configurationVersion,
		materialVersion,
		start,
		expiresAt,
		installationSha256,
		bindingSha256,
		namespace,
	} = f.record;
	const next = ordinary(
		{ ...structuredClone(previous), version: configurationVersion },
		namespaceUid,
	);
	const trial = decode(
		trialSource().prepare(next, f.now, {
			configurationVersion,
			materialVersion,
			clusterUid,
			namespaceUid,
			installationId,
		}),
	);
	const commonEnd = expiresAt - 180 * 60_000;
	for (const template of trial.templates)
		Object.assign(template, { validFrom: start, expiresAt: commonEnd });
	// Keep the intersection unchanged while one actual grant is too broad.
	if (scenario === "one broader grant") trial.templates[1].expiresAt++;
	const before = structuredClone(trial);
	for (const template of before.templates)
		Object.assign(template, {
			validFrom: f.previous.record.start,
			expiresAt: f.previous.record.expiresAt - 3 * 3600000,
		});
	const r4 = structuredClone(trial);
	if (changed)
		for (const template of r4.templates)
			Object.assign(template, {
				validFrom: f.interrupted.record.start,
				expiresAt: f.interrupted.record.expiresAt - 3 * 3600000,
			});
	const old = structuredClone(next);
	const interrupted = structuredClone(next);
	for (const [pkg, record] of [
		[old, before],
		[interrupted, r4],
		[next, trial],
	]) {
		const spec = decode(pkg.files[descriptor]);
		spec.initialTrialSha256 = digest(record);
		pkg.files[descriptor] = encode(spec);
	}
	assert.notEqual(initialInputsSha256(old), initialInputsSha256(interrupted));
	assert.equal(
		initialInputsSha256(next) === initialInputsSha256(interrupted),
		!changed,
	);
	const previousDraft = save(
		join(inbox, "r4.json"),
		JSON.stringify(interrupted),
	);
	const draft = save(join(inbox, "old.json"), JSON.stringify(old));
	const nextDraft = save(join(inbox, "draft.json"), JSON.stringify(next));
	const config = JSON.parse(fs.readFileSync(local.sourceFile));
	Object.assign(config, { apiVersion: "v1", kind: "Secret" });
	const sourceUid = config.metadata.uid;
	const prepared = decode(config.data["configuration-binding.json"]);
	const previousVersion = prepared.version;
	const reviewId = f.priorReview;
	const executorSha = f.previous.executorSha;
	const operation = initialRegistryOperation(
		old,
		sourceUid,
		reviewId,
		executorSha,
		previousVersion,
	);
	const data = encode({
		auths: { "registry.example": { auth: b64("isolated-node") } },
	});
	const name = "registry-reader";
	const path = "material/node.json";
	const key = ".dockerconfigjson";
	const uid = randomUUID();
	const resourceVersion = "5";
	const identity = digest([
		namespace,
		"agent-infra",
		name,
		uid,
		resourceVersion,
		data,
		false,
	]);
	const receipt = digest(["p3-created", operation, identity]);
	const supplied = suppliedInitialRegistry(
		operation,
		receipt,
		Buffer.from(data, "base64"),
	);
	const encoded = encode({
		reviewId,
		executorSha,
		previousVersion,
		operation,
		receipt,
		supplied,
	});
	config.data[initialRegistryKey] = encoded;
	fs.writeFileSync(local.sourceFile, JSON.stringify(config));
	const inboxFile = save(
		join(inbox, "only.json"),
		JSON.stringify({ [path]: data }),
	);
	const registry = make(join(root, "creation"));
	const started = {
		name,
		operation,
		clusterUid,
		namespaceUid,
		installationId,
		version: materialVersion,
	};
	const created = {
		...started,
		namespace,
		release: "agent-infra",
		type: "kubernetes.io/dockerconfigjson",
		uid,
		resourceVersion,
		identity,
	};
	for (const [suffix, object] of Object.entries({ started, created }))
		save(
			join(registry, "initial-registry." + suffix),
			JSON.stringify(object) + "\n",
		);
	const description = save(join(inbox, "descriptor.json"), "{}\n");
	const plan = (family) => {
		const folder = make(join(root, family));
		const policy = {
			nonce: randomUUID(),
			definitions: hash(family),
			privateSource: digest([sourceUid, prepared]),
			descriptorDigest: hash(fs.readFileSync(description)),
			kubeconfigDigest: hash("synthetic"),
			clusterUid,
			predecessor: null,
			resources: [null, null],
			request: {
				slot: "p3",
				executorSha,
				sourceSha: p3Application,
				privateSha: prepared.sourceSha,
				namespaceUid,
				installationId,
				branch: "main",
				prepareAttempt: "51381248649/1",
				configurationVersion: previousVersion,
				...(family === "agent" ? { admission: "agent" } : {}),
			},
		};
		const bytes = JSON.stringify(policy) + "\n";
		save(join(folder, "session-eci-plan.json"), bytes);
		return [folder, hash(bytes)];
	};
	const [session, sessionPlanSha256] = plan("session");
	const [agent, agentPlanSha256] = plan("agent");
	const { pull } = initialProbeSource(old);
	const binding = {
		operation,
		clusterUid,
		namespace,
		namespaceUid,
		installationId,
		configurationVersion,
		materialVersion,
		sessionPlanSha256,
		agentPlanSha256,
		name,
		path,
		key,
		image: pull.probeImage,
	};
	const stopped = (runId, executorSha, reviewId, value, at) => {
		const folder = make(join(root, runId));
		const json = (file, value) =>
			save(join(folder, file + ".json"), JSON.stringify(value, null, 2) + "\n");
		const inputsSha256 = initialInputsSha256(value);
		const nodes = Array.from({ length: 4 }, (_, index) => {
			const base = "np-probe-" + runId + "-n" + index;
			return {
				index,
				names: {
					base,
					target: base + "-target",
					original: base + "-allow",
					deny: base + "-deny",
					sourceWorker: base + "-src-worker",
					sourceOther: base + "-src-other",
				},
			};
		});
		json("run", {
			schemaVersion: 1,
			kind: "agent-infra-networkpolicy-probe-run",
			createdAt: new Date(at).toISOString(),
			runId,
			namespace,
			reviewId,
			nodes,
			initialTarget: {
				clusterUid,
				namespace: { name: namespace, uid: namespaceUid },
			},
			initialNetwork: {
				...pull,
				executorSha,
				applicationSha: p3Application,
				inputsSha256,
			},
		});
		const names = nodes[0].names;
		const target = {
			pod: names.target + "-rs-pod",
			uid: randomUUID(),
			restartCount: 0,
			replicaSet: { name: names.target + "-rs", uid: randomUUID() },
		};
		const result = {
			index: 0,
			target,
			deploymentUid: randomUUID(),
			sourceWorkerUid: randomUUID(),
			sourceOtherUid: randomUUID(),
			steps: {},
			failed: {
				step: "allow",
				code: "PROBE_NOT_RECORDED",
				policyUid: randomUUID(),
			},
		};
		json("results/n0", result);
		const deleted = [];
		for (const [kind, object, id, api] of [
			["deployment", names.target, result.deploymentUid, "/apis/apps/v1"],
			["pod", names.sourceWorker, result.sourceWorkerUid, "/api/v1"],
			["pod", names.sourceOther, result.sourceOtherUid, "/api/v1"],
			[
				"networkpolicy",
				names.original,
				result.failed.policyUid,
				"/apis/networking.k8s.io/v1",
			],
		]) {
			const preconditions = {
				uid: id,
				resourceVersion: String(101 + deleted.length),
			};
			const plural = kind === "networkpolicy" ? "networkpolicies" : kind + "s";
			save(
				join(folder, "delete-" + object + ".json"),
				JSON.stringify({
					path: api + "/namespaces/" + namespace + "/" + plural + "/" + object,
					preconditions,
				}),
			);
			deleted.push({ status: "absent", kind, name: object, ...preconditions });
		}
		json("cleanup-receipt", { status: "cleaned", runId, deleted });
		return {
			folder,
			facts: {
				runId,
				executorSha,
				reviewId,
				inputsSha256,
				answer: {
					status: "failed",
					scope: "networkpolicy-probe",
					code: "PROBE_POD_CHANGED",
				},
				stopped: true,
				handedOff: false,
				unresolved: [],
			},
		};
	};
	const first = stopped(
		"failed01",
		executorSha,
		reviewId,
		old,
		f.record.creation.mergedAt + 60_000,
	);
	const second = stopped(
		"failed02",
		f.interrupted.executorSha,
		f.interrupted.reviewId,
		interrupted,
		f.record.interruption.mergedAt + 60_000,
	);
	const failed = first.folder;
	const previousFailed = second.folder;
	const previousFence = make(join(dirname(inbox), "p3-6045-measurement"));
	const { dev, ino } = fs.lstatSync(previousFailed);
	const original = (name, object) =>
		save(join(previousFence, name), JSON.stringify(object) + "\n");
	original("group", {
		executorSha: second.facts.executorSha,
		reviewId: second.facts.reviewId,
		run: second.facts.runId,
		path: previousFailed,
		dev,
		ino,
	});
	original("0.start", { step: "render" });
	original("0.done", { step: "render" });
	original("1.start", { step: "probe-0-allow" });
	const files = {
		draft,
		previousDraft,
		previousFailed,
		nextDraft,
		prepared,
		session,
		agent,
		descriptor: description,
		registry,
		failed,
		inboxFile,
		sourceUid,
		encoded,
	};
	const active = { validFrom: start, expiresAt };
	const earlier = f.previous.record.start;
	const pullRevision = "synthetic-revision";
	const taken = {
		state: "taken",
		binding,
		pullRevision,
		challenge: randomUUID(),
		inboxFile,
		itemSha256: hash(Buffer.from(data, "base64")),
		validFrom: earlier,
		expiresAt: start - 1000,
	};
	const continuity = {
		binding,
		pullRevision,
		validFrom: earlier,
		expiresAt,
		current: true,
		pullOnly: true,
		inventory: "local",
		upstream: false,
	};
	const historical = compareMeasurementTrials(
		Buffer.from(JSON.stringify(before)),
		Buffer.from(JSON.stringify(r4)),
		f.interrupted.record.start - 1234,
	);
	const rights = compareMeasurementTrials(
		Buffer.from(JSON.stringify(r4)),
		Buffer.from(JSON.stringify(trial)),
		changed ? start - 1234 : historical.issuedAt,
	);
	assert.equal(historical.trialSha256, rights.originalTrialSha256);
	const usage = trial.templates.map(({ templateId }) => ({
		templateId,
		intents: 0,
		accepted: 0,
		outstanding: 0,
	}));
	const state = {
		issuer: {
			installationSha256,
			...rights,
			originalTrialSha256: historical.originalTrialSha256,
			previousTrialSha256: historical.trialSha256,
			previous: "stopped",
			usage,
		},
		current: {
			...active,
			binding,
			uid,
			resourceVersion,
			identity,
			sourceUid,
			encoded,
			referencesOutsideGroup: [],
			isolation: "enforced",
			owner: "installer",
			failedGroups: [first.facts, second.facts],
			executions: 0,
			handedOff: false,
		},
		publisher: {
			...active,
			installationSha256,
			bindingSha256,
			prepared: { run: 51381248649, attempt: 1 },
			creation: executorSha,
			stoppedExecutors: [executorSha, f.interrupted.executorSha],
			dispatch: "dispatched",
			previous: "stopped",
			deploy: "unreserved",
			workflows: [],
			cancellations: [],
		},
		taken,
		retained: { ...continuity, fullSupply: "absent" },
	};
	const provider = {
		installer: {
			originals: () => files,
			current: ({ executorSha, reviewId, action }) => ({
				executorSha,
				reviewId,
				action,
				...state.current,
			}),
		},
		publisher: (review) => ({ ...review, ...state.publisher }),
		issuer: (review) => ({ ...review, ...state.issuer }),
		supplier: {
			lookup: (id) => {
				assert.equal(id, operation);
				return state.taken;
			},
			retained: ({ operation: id, ...request }) => {
				assert.equal(id, operation);
				assert.equal(request.trialSha256, digest(trial));
				assert.equal(request.inputsSha256, initialInputsSha256(next));
				return { ...request, ...state.retained };
			},
		},
	};
	const account = t.mock.method(os, "userInfo", () => ({ homedir: root }));
	syncBuiltinESMExports();
	process.env.HOME = root;
	process.env = {
		PATH: env.PATH,
		HOME: root,
		ACK_P3_INITIAL_PACKAGE: nextDraft,
		ACK_P3_DRAFT_SHA256: digest(next),
		ACK_P3_EXECUTOR_SHA: f.executorSha,
		ACK_NAMESPACE: namespace,
		ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
		ACK_CLUSTER_ID: "fixture",
		NP_PROBE_IMAGE: initialImage,
		NP_PROBE_PULL_SECRET: name,
	};
	t.after(() => {
		account.mock.restore();
		syncBuiltinESMExports();
		process.env = env;
		process.env.HOME = home;
	});
	const fence = join(dirname(inbox), "p3-6045-next-measurement");
	return {
		root,
		inbox,
		state,
		provider,
		files,
		old,
		next,
		trial,
		before,
		config,
		data,
		uid,
		resourceVersion,
		previousFence,
		fence,
	};
}

export async function measure(t, h) {
	const world = cluster();
	world.nodes.push(
		virtualNode("virtual-kubelet-cn-hangzhou-k", 3),
		virtualNode("virtual-kubelet-cn-hangzhou-l", 4),
	);
	const { kubectl } = liveCluster(h.next, world, "51381248649/1");
	const dir = make(join(h.root, "new-group"));
	const io = {
		kubectl,
		exec: world.exec,
		sleep: async () => {},
		readChart: () => join(process.cwd(), "deploy/ack/chart"),
	};
	const run = (command, ...args) => probe([command, "--dir", dir, ...args], io);
	await run("render", "--run-id", "test2026");
	if (h.state.issuer.previousTrialSha256 === h.state.issuer.trialSha256) {
		// A second caller has a fresh run and directory but competes for the
		// original installation's one slot, even with identical trial bytes.
		const other = make(join(h.root, "second-run"));
		const group = fs.readFileSync(join(h.fence, "group"));
		await assert.rejects(
			probe(["render", "--dir", other, "--run-id", "retry2026"], io),
		);
		assert(!fs.existsSync(join(other, "run.json")));
		assert.deepEqual(fs.readFileSync(join(h.fence, "group")), group);
	}
	assert.equal(world.state.calls.filter(([name]) => name === "exec").length, 0);
	const plan = JSON.parse(fs.readFileSync(join(dir, "run.json")));
	assert.equal(plan.nodes.length, 4);
	for (const { index, names } of plan.nodes) {
		const apply = (file) =>
			world.apply(
				parse(
					fs.readFileSync(
						join(dir, "manifests/n" + index, file + ".yaml"),
						"utf8",
					),
				),
			);
		const step = (name) => {
			t.mock.timers.tick(1000);
			return run("probe", "--node", String(index), "--step", name);
		};
		const retire = (name) =>
			run("retire-policy", "--node", String(index), "--step", name);
		for (const file of [
			"target.deployment",
			"source-worker.pod",
			"source-other.pod",
			"policy-original",
		])
			apply(file);
		initialStatus(world, names, h.next.namespace);
		await step("allow");
		await step("nonWorker");
		await retire("deny");
		apply("policy-deny");
		await step("deny");
		await retire("recovery");
		apply("policy-original");
		await step("recovery");
	}
	assert.equal(
		world.state.calls.filter(([name]) => name === "exec").length,
		32,
	);
	const assembled = await run("assemble", "--valid-hours", "24");
	assert.equal(assembled.gate, "passed");
	const cleanup = await run("cleanup");
	assert.equal(cleanup.status, "cleaned");
	assert.equal(cleanup.deleted.length, 16);
	assert.equal(world.state.deletes.length, 24);
	assert.equal(world.objects.size, 0);
	const sealed = join(h.inbox, "measured.json");
	const answer = await run(
		"seal",
		"--out",
		sealed,
		"--evidence-sha256",
		assembled.evidenceSha256,
	);
	const complete = JSON.parse(fs.readFileSync(sealed));
	assert.equal(
		answer.packageSha256,
		previewConfigurationPackageBinding(complete).packageSha256,
	);
	assert.equal(answer.fieldAcceptanceSigned, false);
	assert(fs.existsSync(join(h.fence, "26.done")));
	assert.equal(initialInputsSha256(complete), initialInputsSha256(h.next));
	return { sealed, complete };
}

// This provider owns the entire private composition. The two calls cannot
// transport the bundle, a reader, or a mutable capability from the installer.
export function delivery(h, batch) {
	const { f, local } = batch;
	const { config, data, files, provider, root, inbox, state, next, trial } = h;
	const name = "p3-deploy-material-source";
	let material = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace: "agent-infra-preview-control",
			uid: randomUUID(),
			resourceVersion: "1",
			annotations: {
				"agent-infra.agora.io/preview-deploy-material-source": "p3",
			},
		},
		data: {
			"binding.json": encode({
				schemaVersion: 1,
				slot: "p3",
				namespace: next.namespace,
				version: files.prepared.version,
				clusterUid: f.clusterUid,
				installationId: f.installationId,
			}),
			"material.json": encode({}),
		},
	};
	const delivery = join(inbox, "supply.json");
	let request;
	let compiled;
	const calls = [];
	const sent = [];
	const writes = [];
	let source = config;
	const kube = ([verb, kind, id], payload) => {
		calls.push([verb, kind, id]);
		if (verb === "replace") {
			const updated = JSON.parse(payload);
			const target = updated.metadata.name;
			const current = target === name ? material : source;
			assert.equal(current.metadata.uid, updated.metadata.uid);
			assert.equal(
				current.metadata.resourceVersion,
				updated.metadata.resourceVersion,
			);
			updated.metadata.resourceVersion = String(
				Number(current.metadata.resourceVersion) + 1,
			);
			assert(!writes.includes(target));
			writes.push(target);
			if (target === name) material = updated;
			else {
				assert.equal(target, "p3-input-source");
				source = updated;
				fs.writeFileSync(local.sourceFile, JSON.stringify(source));
			}
			if (h.lose === target) throw Error("lost");
			return "secret/" + target;
		}
		assert.equal(verb, "get");
		if (kind === "namespace")
			return id === "kube-system" ? f.clusterUid : f.namespaceUid;
		if (kind !== "secret") return JSON.stringify(reader(kind));
		if (id === name) return JSON.stringify(material);
		assert.equal(id, "p3-input-source");
		return JSON.stringify(source);
	};
	const absent = (args) => {
		assert(Object.isFrozen(args));
		const { operation } = state.taken.binding;
		assert.deepEqual(args, {
			operation,
			executorSha: f.executorSha,
			reviewId: state.reviewId,
			action: "materials",
			inputsSha256: initialInputsSha256(next),
			trialSha256: digest(trial),
		});
		assert.equal(state.retained.fullSupply, "absent");
		assert(!fs.existsSync(delivery));
		assert.deepEqual(writes, ["p3-input-source"]);
	};
	provider.supplier.compileDelivery = (args) => {
		absent(args);
		assert(!request);
		sent.push("compile");
		request = args;
		const pem = b64("-----BEGIN FIXTURE-----\nAA\n-----END FIXTURE-----");
		const inputs = {
			"material/relay-key": b64("synthetic-relay-credential-0123456789012345"),
			"material/oidc-client-secret": b64("synthetic-client"),
			"material/file-signing.pem": pem,
			"material/skill-signer.pem": pem,
			"material/node.json": data,
			"material/app.json": encode({ synthetic: "application" }),
		};
		compiled = Buffer.from(
			JSON.stringify({ files: inputs, initialTrial: encode(trial) }),
		);
		h.onCompile?.(source);
	};
	provider.supplier.deliverExclusive = (args) => {
		assert.equal(args, request);
		absent(args);
		assert(compiled);
		sent.push("deliver");
		save(delivery, compiled);
		assert.deepEqual(fs.readFileSync(delivery), compiled);
		state.retained = {
			...state.retained,
			fullSupply: "thisDelivery",
			inboxFile: delivery,
			deliverySha256: hash(compiled),
		};
		compiled = undefined;
		h.onDelivery?.();
	};
	const configure = (value) =>
		provisionPreviewConfigurationPackage(value, kube, {
			version: files.prepared.version,
			resourceVersion: config.metadata.resourceVersion,
		});
	const prepare = (file) => prepareReviewedSupply(file, kube);
	const lane = make(join(root, "configuration"));
	const cli = (configuration, args) => {
		const prefix = configuration
			? "PREVIEW_CONFIGURATION_PACKAGE"
			: "PREVIEW_DEPLOY_MATERIAL";
		const script = configuration
			? "preview-configuration-package.ts"
			: "preview-deploy-materials.ts";
		const result = child.spawnSync(
			process.execPath,
			[
				"--import",
				new URL("./p3-reviewed-consumer.mjs", import.meta.url).href,
				"deploy/ack/" + script,
				"provision",
				"p3",
				...args,
			],
			{
				input: JSON.stringify({
					state,
					files,
					source,
					material,
					readers: { role: reader("role"), rolebinding: reader("rolebinding") },
					lose: h.lose,
					now: Date.now(),
				}),
				env: {
					PATH: process.env.PATH,
					HOME: root,
					AGENT_INFRA_KUBECONFIG: join(root, "fixture"),
				},
				stdio: ["pipe", "pipe", "pipe", "pipe"],
				encoding: "utf8",
				timeout: 30000,
			},
		);
		assert(result.output?.[3], result.stderr);
		const output = JSON.parse(result.output[3]);
		if (configuration) {
			source = output.current;
			fs.writeFileSync(local.sourceFile, JSON.stringify(source));
		} else material = output.current;
		writes.push(...output.writes);
		// The original configuration writer always reconciles once. The
		// material writer stops at a missing original reply, without a GET.
		if (output.writes.length)
			assert.equal(output.readBack, !configuration && h.lose === name ? 0 : 1);
		if (result.status === 1) {
			assert.equal(result.stdout, "");
			assert.equal(result.stderr, prefix + "_UNAVAILABLE\n");
			throw new Error(prefix + "_UNAVAILABLE");
		}
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stderr, "");
		assert.equal(result.stdout, prefix + "_PROVISIONED\n");
		assert.deepEqual(output.writes, [configuration ? "p3-input-source" : name]);
	};
	const cliConfigure = (file) => {
		cli(true, [file, files.prepared.version, config.metadata.resourceVersion]);
		return decode(source.data["configuration-binding.json"]);
	};
	const provision = async (value) => {
		if (value) {
			for (const [file, text] of Object.entries(value.files))
				save(join(lane, file), Buffer.from(text, "base64"));
			save(
				join(lane, previewConfigurationArchivePath),
				configurationArchiveBytes(value),
			);
		}
		cli(false, [lane, next.sourceSha, delivery]);
	};
	const verify = () => {
		assert.deepEqual(writes, ["p3-input-source", name]);
		assert.deepEqual(sent, ["compile", "deliver"]);
		assert.deepEqual(
			Object.keys(source.data).sort(),
			Object.keys(config.data).sort(),
		);
		assert.equal(source.data[initialRegistryKey], files.encoded);
		const observed = decode(material.data["binding.json"]);
		assert.deepEqual(observed.initialRegistry, {
			source: {
				uid: source.metadata.uid,
				resourceVersion: source.metadata.resourceVersion,
			},
			encoded: files.encoded,
		});
		assert.deepEqual(decode(observed.initialTrial), trial);
		assert.deepEqual(Object.keys(material.data).sort(), [
			"binding.json",
			"material.json",
		]);
		for (const object of [observed, source.data])
			assert(!JSON.stringify(object).includes("initialInputsSha256"));
	};
	return {
		get source() {
			return source;
		},
		get material() {
			return material;
		},
		writes,
		calls,
		sent,
		kube,
		prepare,
		configure,
		cliConfigure,
		provision,
		verify,
	};
}

export async function writer(h, batch, io, laneRoot, window) {
	const { f, env } = batch;
	const { namespace, namespaceUid, installationId } = h.next;
	const { clusterUid } = f;
	const name = "registry-reader";
	const release = "agent-infra";
	const materials = await projectPreviewDeployMaterials(
		{ id: "p3", laneRoot },
		env,
		io.kube,
		window,
	);
	const supplied = fs
		.readFileSync(join(laneRoot, ".secrets/p3/material/node.json"))
		.toString("base64");
	assert.equal(supplied, h.data);
	const item = {
		type: "kubernetes.io/dockerconfigjson",
		data: { ".dockerconfigjson": supplied },
	};
	const manifest = child.execFileSync(
		"helm",
		[
			"template",
			release,
			"deploy/ack/chart",
			"--namespace",
			namespace,
			"--show-only",
			"templates/chart-secrets.yaml",
			"-f",
			"-",
		],
		{
			input: JSON.stringify({
				chartSecrets: { enabled: true, items: { [name]: item } },
			}),
			encoding: "utf8",
			stdio: "pipe",
		},
	);
	const documents = previewChartDocuments(manifest, namespace);
	const actual = structuredClone(documents[0]);
	assert.equal(actual.metadata.annotations["helm.sh/resource-policy"], "keep");
	Object.assign(actual.metadata, {
		namespace,
		uid: h.uid,
		resourceVersion: h.resourceVersion,
	});
	Object.assign(actual.metadata.annotations, {
		"meta.helm.sh/release-name": release,
		"meta.helm.sh/release-namespace": namespace,
	});
	let reads = 0;
	const bound = {
		materials,
		runId: env.GITHUB_RUN_ID,
		attempt: "1",
		installationSha256: networkPolicySpecSha256V1({
			sourceCommit: p3Application,
			namespace,
			namespaceUid,
			clusterUid,
			installationId,
		}),
	};
	const compare = (phase, first) =>
		bootstrapPreviewRegistryPull(
			{ name, namespace, release },
			documents,
			(args, input) => {
				assert.deepEqual(args, [
					"get",
					"secret",
					name,
					"-n",
					namespace,
					"-o",
					"json",
				]);
				assert.equal(input, undefined);
				reads++;
				return JSON.stringify(actual);
			},
			{ ...bound, phase, first },
		);
	const first = compare("pending");
	compare("final", first);
	assert.equal(reads, 2);
	assert.throws(() => compare("final", first));
	assert.equal(reads, 2);
}

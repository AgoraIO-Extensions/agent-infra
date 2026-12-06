import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createTemplatePublicationServiceTransportV1,
	createTemplatePublicationServiceVerifierV1,
} from "@agent-infra/platform-core";
import { stringify } from "yaml";
import {
	executeForwardBatch,
	forwardCandidate,
	forwardDeclaration,
	forwardTargets,
	reconcileForwardReadback,
	requireForwardLiveDiff,
	requireForwardManifest,
	requireForwardReadback,
} from "../deploy/ack/production-publication-forward.ts";
import {
	publicationPhaseRequest,
	publicationPlan,
} from "../deploy/ack/template-publication-deploy.ts";

const refs = ["a", "b", "c", "d", "e"].map(
	(value) => "template-" + value.repeat(64),
);
const initial = (publicationId, validationRef, finished = false) => ({
	publicationId,
	validationRef,
	bindingSha256: "a".repeat(64),
	requestDigest: "b".repeat(64),
	catalogId: finished
		? publicationId
		: publicationId.replace("22", "20").replace("-r2", ""),
	catalogRevision: finished ? "6" : "5",
	workerReady: !publicationId.endsWith("-r2"),
	status: finished ? "completed" : "prepared",
	activations: Number(finished),
	outbox: Number(finished),
	preparations: 1,
});
const originals = [
	initial("v0-1-22-claude", refs[0], true),
	initial("v0-1-22-codex", refs[1]),
	initial("v0-1-22-opencode", refs[2]),
	initial("v0-1-22-pi", refs[3]),
];
const replacement = initial("v0-1-22-codex-r2", refs[4]);
const preparation = { originals, newPublication: replacement, apiReplicas: 2 };
const live = {
	originals: originals.map((row, index) => ({
		...row,
		revocations: 0,
		counts: {
			applied: index === 0 ? 35 : 0,
			rejected: 0,
			pending: 0,
			unknown: 0,
		},
		operationId: index === 0 ? "publication-" + row.publicationId : null,
		operationStatus: index === 0 ? "succeeded" : null,
	})),
	candidate: {
		...replacement,
		revocations: 0,
		counts: { applied: 0, rejected: 0, pending: 0, unknown: 0 },
		operationId: null,
		operationStatus: null,
	},
	candidateExists: true,
	authoritySha256: "c".repeat(64),
	otherAuthoritySha256: "d".repeat(64),
	authorityFileSha256: "e".repeat(64),
	references: [
		{ actual: refs[0] },
		{ actual: refs[4], omittedTransport: refs[1], transport: "paseo-sdk-pod" },
		{ actual: refs[2] },
		{ actual: refs[3] },
	],
};

test("the whole prepared batch agrees across the expected API replicas and uses the real v20 predecessor", () => {
	const batch = requireForwardReadback(
		[live, structuredClone(live)],
		preparation,
		false,
	);
	assert.equal(batch.candidate.catalogId, "v0-1-20-codex");
	assert.equal(batch.originals[1].status, "prepared");
	assert.equal(batch.originals[0].counts.applied, 35);
	for (const mutation of [
		(copy) => {
			copy.candidate.catalogId = "v0-1-22-codex";
		},
		(copy) => {
			copy.originals[1].status = "revoked";
		},
		(copy) => {
			copy.originals[1].outbox = 1;
		},
		(copy) => {
			copy.originals[2].requestDigest = "f".repeat(64);
		},
		(copy) => {
			copy.candidate.validationRef = refs[1];
		},
		(copy) => {
			copy.references[1].transport = "native";
		},
	]) {
		const invalid = structuredClone(live);
		mutation(invalid);
		assert.throws(() =>
			requireForwardReadback([invalid, invalid], preparation, false),
		);
	}
	assert.throws(() => requireForwardReadback([live], preparation, false));
	assert.throws(() =>
		requireForwardReadback(
			[live, { ...live, authorityFileSha256: "f".repeat(64) }],
			preparation,
			false,
		),
	);
});

test("post-write replica sampling only waits on the verified original processing operation", async () => {
	const previous = structuredClone(live);
	previous.candidate.workerReady = true;
	const processing = structuredClone(previous);
	const id = replacement.publicationId;
	Object.assign(processing.candidate, {
		status: "active",
		catalogId: id,
		catalogRevision: "6",
		activations: 1,
		outbox: 1,
		operationId: `publication-${id}`,
		operationStatus: "processing",
		counts: { applied: 0, rejected: 0, pending: 0, unknown: 1 },
	});
	Object.assign(processing.originals[1], {
		catalogId: id,
		catalogRevision: "6",
	});
	const finished = structuredClone(processing);
	Object.assign(finished.candidate, {
		status: "completed",
		operationStatus: "succeeded",
		counts: { applied: 1, rejected: 0, pending: 0, unknown: 0 },
	});
	const mismatches = [];
	const postWrite = {
		previous,
		activation: id,
		revocationAllowed: false,
		differences: (fields) => mismatches.push(...fields),
	};
	let reads = 0;
	const final = await reconcileForwardReadback(
		() => (++reads === 1 ? [processing, finished] : [finished, finished]),
		preparation,
		postWrite,
	);
	assert.equal(reads, 2);
	assert.deepEqual(final, finished);
	assert.ok(mismatches.includes("codex.counts.unknown"));

	reads = 0;
	await assert.rejects(
		reconcileForwardReadback(
			() => {
				reads++;
				return [processing, processing];
			},
			preparation,
			postWrite,
		),
		/original publication target outcomes or their outbox remain unconfirmed/u,
	);
	assert.equal(reads, 3);

	const drift = structuredClone(processing);
	drift.candidate.validationRef = "template-" + "0".repeat(64);
	reads = 0;
	await assert.rejects(
		reconcileForwardReadback(
			() => {
				reads++;
				return [processing, drift];
			},
			preparation,
			postWrite,
		),
		/stored authorization or request digest changed/u,
	);
	assert.equal(reads, 1);
	assert.ok(mismatches.includes("codex.validationRef"));
	assert.ok(!mismatches.includes(drift.candidate.validationRef));
});

const templateIds = ["claude", "codex", "opencode", "pi"];
const imageDigest = `sha256:${"e".repeat(64)}`;
const declaration = forwardDeclaration(
	JSON.stringify({
		schemaVersion: 1,
		preparationRunAttempt: "47514878250/1",
		expectedDeployedRevision: 166,
		appSourceSha: "a".repeat(40),
		sdkDigest: imageDigest,
		oldCodexId: "v0-1-22-codex",
		newCodexId: "v0-1-22-codex-r2",
	}),
);
const payload = (value) =>
	Buffer.from(JSON.stringify(value)).toString("base64");
const settings = () => ({
	publicOrigin: "https://admin.example.test",
	ingress: {
		enabled: true,
		host: "admin.example.test",
		className: "private-nginx",
		tlsSecret: "ingress-tls",
	},
	configuration: {
		enabled: true,
		api: {
			"configuration.mjs": Buffer.from("export const apiInput = 1;").toString(
				"base64",
			),
			...Object.fromEntries(
				templateIds.map((templateId) => [
					`template-validation-${templateId}.json`,
					payload({
						schemaVersion: 2,
						candidate: {
							templateId,
							imageDigest,
							configurationRevision: "v22",
						},
						adoption: { target: { installationId: "production" } },
					}),
				]),
			),
		},
		worker: {
			"configuration.mjs": Buffer.from(
				"export const workerInput = 1;",
			).toString("base64"),
			"template-publication.mjs": Buffer.from(
				"export const companion = 1;",
			).toString("base64"),
		},
	},
	automaticTemplatePublication: {
		enabled: true,
		origin: "https://agent-infra-template-publication.agent-infra.svc",
		secretRef: { name: "authority", key: "publications.json" },
		publicationIds: Object.fromEntries(
			templateIds.map((key, index) => [key, originals[index].publicationId]),
		),
	},
	publicationAdminIngress: {
		publicationIds: [
			originals[1].publicationId,
			replacement.publicationId,
			originals[2].publicationId,
			originals[3].publicationId,
		],
		sourceNetwork: { address: "192.0.2.0", prefixLength: 24 },
	},
});
const approved = () => {
	const baseline = settings();
	const privateBefore = structuredClone(baseline);
	privateBefore.publicationAdminIngress.publicationIds[1] =
		originals[0].publicationId;
	const privateAfter = structuredClone(baseline);
	privateAfter.automaticTemplatePublication.publicationIds.codex =
		replacement.publicationId;
	return {
		baseline,
		privateBefore,
		privateAfter,
		candidate: forwardCandidate(
			baseline,
			stringify(privateBefore),
			stringify(privateAfter),
			declaration,
		),
	};
};
const render = (values) =>
	execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			new URL("../deploy/ack/chart", import.meta.url).pathname,
			"-n",
			"agent-infra",
			"--is-upgrade",
			"--no-hooks",
			"--kube-version",
			"1.36.1",
			"-f",
			"-",
		],
		{
			encoding: "utf8",
			input: JSON.stringify(values),
			maxBuffer: 16 * 1024 * 1024,
		},
	);

test("the real Helm chart changes only the approved Codex slot, including API/controller projections", () => {
	const { baseline, privateBefore, privateAfter, candidate } = approved();
	const oldManifest = render(baseline);
	const manifest = render(candidate);
	const scope = requireForwardManifest(
		oldManifest,
		manifest,
		declaration,
		candidate,
	);
	assert.deepEqual(
		scope.writes.map(({ kind, verb }) => [kind, verb]),
		[
			["Secret", "create"],
			["Deployment", "patch"],
			["Secret", "delete"],
			["Secret", "create"],
			["Deployment", "patch"],
			["Secret", "delete"],
		],
	);
	assert.deepEqual(
		scope.writes.filter(({ verb }) => verb === "patch").map(({ name }) => name),
		["agent-infra-api", "agent-infra-worker"],
	);
	assert.deepEqual(
		candidate.publicationAdminIngress,
		baseline.publicationAdminIngress,
	);
	const secretDrift = structuredClone(candidate);
	secretDrift.configuration.worker["configuration.mjs"] = Buffer.from(
		"export const workerInput = 2;",
	).toString("base64");
	assert.throws(
		() =>
			requireForwardManifest(
				oldManifest,
				render(secretDrift),
				declaration,
				candidate,
			),
		/unrelated immutable configuration/u,
	);
	const rolloutDrift = structuredClone(candidate);
	rolloutDrift.replicas = { api: 3 };
	assert.throws(
		() =>
			requireForwardManifest(
				oldManifest,
				render(rolloutDrift),
				declaration,
				candidate,
			),
		/unrelated configuration/u,
	);
	privateAfter.publicationAdminIngress.publicationIds[0] = "another-old-id";
	assert.throws(
		() =>
			forwardCandidate(
				baseline,
				stringify(privateBefore),
				stringify(privateAfter),
				declaration,
			),
		/changes more/u,
	);
});

test("the adopted batch uses its original operation IDs across signed activation, lost responses and repeated Apply", async () => {
	const { candidate } = approved();
	const targets = forwardTargets(
		candidate,
		publicationPlan(candidate, candidate),
		preparation,
		live,
	);
	assert.deepEqual(
		targets.map((item) => [
			item.publicationId,
			item.expectedPreviousPublicationId,
		]),
		[
			["v0-1-22-claude", undefined],
			["v0-1-22-codex-r2", "v0-1-20-codex"],
			["v0-1-22-opencode", "v0-1-20-opencode"],
			["v0-1-22-pi", "v0-1-20-pi"],
		],
	);
	const batch = structuredClone(live);
	batch.candidate.workerReady = true;
	const rows = [
		batch.originals[0],
		batch.candidate,
		batch.originals[2],
		batch.originals[3],
	];
	const writes = [];
	const observations = [];
	const keys = new Map(
		targets.map((target, index) => [
			target.publicationId,
			{
				key: Buffer.alloc(32, index + 1),
				principalRef: "synthetic-publisher",
				issuer: "synthetic-issuer",
				keyVersion: "synthetic-v1",
				publicationId: target.publicationId,
				deploymentRef: target.deploymentRef,
			},
		]),
	);
	const request = publicationPhaseRequest({
		config: {
			loadBinding: async (id) => {
				const target = targets.find((item) => item.publicationId === id);
				return {
					...target,
					targetImageDigest: imageDigest,
					expiresAt: "2099-01-01T00:00:00.000Z",
				};
			},
			serviceAuthentication: {
				currentKey: async (id) => keys.get(id),
			},
		},
		createTransport: createTemplatePublicationServiceTransportV1,
		publicationFetch: async () => async (request) => {
			assert.equal(request.method, "POST");
			const route =
				/^\/internal\/ops\/standard-template-releases\/([^/]+)\/activate-automatic$/u.exec(
					new URL(request.url).pathname,
				);
			assert.ok(route);
			const [, publicationId] = route;
			const verifier = createTemplatePublicationServiceVerifierV1({
				currentKey: async () => keys.get(publicationId),
				consumeNonce: async () => true,
			});
			const identity = await verifier.resolveService(request.clone());
			assert.equal(identity?.purpose, "activate");
			assert.equal(identity?.publicationId, publicationId);
			assert.deepEqual(await request.json(), { schemaVersion: 1 });
			const index = rows.findIndex(
				(row) => row.publicationId === publicationId,
			);
			const row = rows[index];
			assert.equal(row.status, "prepared");
			assert.equal(row.catalogId, targets[index].expectedPreviousPublicationId);
			writes.push(publicationId);
			row.status = ["completed", "active", "partial", "completed"][index];
			Object.assign(row, {
				catalogId: publicationId,
				catalogRevision: "6",
				activations: 1,
				outbox: 1,
				operationId: `publication-${publicationId}`,
				operationStatus: index === 3 ? "succeeded" : "processing",
			});
			if (index === 1) {
				batch.originals[1].catalogId = row.catalogId;
				batch.originals[1].catalogRevision = row.catalogRevision;
				throw new Error("response lost after commit");
			}
			return Response.json(row, { status: 202 });
		},
		parseStatus: (value) => value,
	});
	const read = async () =>
		requireForwardReadback([batch, structuredClone(batch)], preparation, true);
	await executeForwardBatch(targets, read, request, (event) =>
		observations.push(event),
	);
	assert.deepEqual(writes, [
		"v0-1-22-codex-r2",
		"v0-1-22-opencode",
		"v0-1-22-pi",
	]);
	assert.equal(rows[2].status, "partial");
	assert.deepEqual(batch.originals[0], live.originals[0]);
	assert.ok(
		observations.some(
			(item) =>
				item.publicationId === replacement.publicationId &&
				item.action === "confirmed",
		),
	);
	observations.length = 0;
	await executeForwardBatch(targets, read, request, (event) =>
		observations.push(event),
	);
	assert.equal(writes.length, 3);
	assert.ok(observations.every((item) => item.action === "observed"));
});

test("the batch refuses any next activation after the original Worker claims an unknown target", async () => {
	const before = structuredClone(live);
	const activate = (row, operationStatus) =>
		Object.assign(row, {
			status: operationStatus === "succeeded" ? "completed" : "active",
			workerReady: true,
			catalogId: row.publicationId,
			catalogRevision: "6",
			activations: 1,
			outbox: 1,
			operationId: `publication-${row.publicationId}`,
			operationStatus,
		});
	activate(before.candidate, "succeeded");
	Object.assign(before.originals[1], {
		catalogId: before.candidate.catalogId,
		catalogRevision: before.candidate.catalogRevision,
	});
	activate(before.originals[2], "pending");
	const current = structuredClone(before);
	current.originals[2].operationStatus = "processing";
	current.originals[2].counts.unknown = 1;
	const trusted = (state) =>
		requireForwardReadback([state, structuredClone(state)], preparation, true);
	assert.deepEqual(trusted(before).originals[2].counts.unknown, 0);
	const targets = [
		before.originals[0],
		before.candidate,
		before.originals[2],
		before.originals[3],
	];
	const posts = [];
	await assert.rejects(
		executeForwardBatch(
			targets,
			async () => trusted(current),
			async (_phase, target) => {
				posts.push(target.publicationId);
				activate(current.originals[3], "pending");
				return current.originals[3];
			},
			() => {},
		),
		/an original publication has unknown target outcomes/u,
	);
	assert.deepEqual(posts, []);
});

test("the pinned Helm diff plugin reports exactly both Secret rotations and Deployment patches", (t) => {
	const version = spawnSync("helm", ["diff", "version"], { encoding: "utf8" });
	if (version.status !== 0 || version.stdout.trim() !== "3.15.15")
		return t.skip("pinned Helm diff plugin is optional locally");
	const { baseline, candidate } = approved();
	const before = render(baseline);
	const after = render(candidate);
	const root = mkdtempSync(join(tmpdir(), "forward-helm-diff-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const charts = [before, after].map((manifest, index) => {
		const directory = join(root, String(index));
		mkdirSync(join(directory, "templates"), { recursive: true });
		writeFileSync(
			join(directory, "Chart.yaml"),
			"apiVersion: v2\nname: forward-fixture\nversion: 1.0.0\n",
		);
		writeFileSync(join(directory, "templates", "release.yaml"), manifest);
		return directory;
	});
	const native = execFileSync(
		"helm",
		[
			"diff",
			"local",
			...charts,
			"--namespace",
			"agent-infra",
			"--release",
			"agent-infra",
			"--output",
			"structured",
			"--show-secrets",
			"--no-color",
		],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
	);
	const scope = requireForwardManifest(before, after, declaration, candidate);
	assert.doesNotThrow(() => requireForwardLiveDiff(native, scope));
	const drift = JSON.parse(native);
	drift.find((item) => item.changeType === "MODIFY").changes[0].newValue =
		"unexpected";
	assert.throws(
		() => requireForwardLiveDiff(JSON.stringify(drift), scope),
		/unrelated deployment field/u,
	);
});

test("a committed publication with an unsettled original outbox cannot authorize revocation", async () => {
	const { forwardCompletion } = await import(
		"../deploy/ack/production-publication-forward.ts"
	);
	const original = {
		...live.candidate,
		status: "completed",
		operationId: `publication-${replacement.publicationId}`,
		operationStatus: "retry_scheduled",
	};
	assert.equal(forwardCompletion([original]), "unconfirmed");
	assert.equal(
		forwardCompletion([{ ...original, operationStatus: "processing" }]),
		"pending",
	);
	assert.equal(
		forwardCompletion([{ ...original, operationStatus: "succeeded" }]),
		"complete",
	);
});

test("the prewrite signed response must describe the same authorized ID and durable status", async () => {
	const { requireForwardSignedReadback } = await import(
		"../deploy/ack/production-publication-forward.ts"
	);
	const item = { publicationId: replacement.publicationId };
	const calls = [];
	const signedStatus = async (command, target) => {
		calls.push([command, target.publicationId]);
		return {
			publicationId: live.candidate.publicationId,
			status: live.candidate.status,
			counts: live.candidate.counts,
		};
	};
	await requireForwardSignedReadback([item], [live.candidate], signedStatus);
	assert.deepEqual(calls, [["status", replacement.publicationId]]);
	await assert.rejects(
		requireForwardSignedReadback([item], [live.candidate], async () => ({
			publicationId: replacement.publicationId,
			status: "completed",
			counts: live.candidate.counts,
		})),
		/signed publication status differs/u,
	);
});

test("Helm upgrade effects include hook delete and create while rollback hooks remain empty", async () => {
	const { forwardHookEffects } = await import(
		"../deploy/ack/production-publication-forward.ts"
	);
	const declaration = {
		name: "agent-infra-platform-migration",
		events: ["pre-install", "pre-upgrade"],
		manifest: stringify({
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: {
				name: "agent-infra-platform-migration",
				annotations: {
					"helm.sh/hook": "pre-install,pre-upgrade",
					"helm.sh/hook-delete-policy": "before-hook-creation",
				},
			},
		}),
	};
	assert.deepEqual(
		forwardHookEffects([declaration]).writes.map((item) => [
			item.verb,
			item.kind,
			item.phase,
		]),
		[
			["delete", "Job", "before-hook-creation"],
			["create", "Job", "pre-upgrade"],
		],
	);
	assert.deepEqual(forwardHookEffects([declaration]).rollbackWrites, []);
	assert.throws(
		() => forwardHookEffects([{ ...declaration, events: ["pre-rollback"] }]),
		/unapproved hook/u,
	);
});

test("the Job inventory rejects a Pod with its real owner reference and a different controller label", async () => {
	const { readForwardHookJobs } = await import(
		"../deploy/ack/production-publication-forward.ts"
	);
	const name = "agent-infra-directory-migration";
	const uid = "test-job-uid";
	const label = "batch.kubernetes.io/controller-uid";
	const event = "pre-upgrade";
	const declared = {
		apiVersion: "batch/v1",
		kind: "Job",
		metadata: { name },
		spec: { template: { spec: { containers: [{ name: "migrate" }] } } },
	};
	const live = structuredClone(declared);
	Object.assign(live.metadata, {
		uid,
		namespace: "agent-infra",
		resourceVersion: "12",
		creationTimestamp: "2026-01-01T00:00:00Z",
	});
	live.spec.selector = { matchLabels: { [label]: uid } };
	live.spec.template.metadata = { labels: { [label]: uid } };
	live.status = { conditions: [{ type: "Complete", status: "True" }] };
	const pods = [
		{
			metadata: {
				name: "migration-pod",
				uid: "pod-uid",
				namespace: "agent-infra",
				ownerReferences: [{ kind: "Job", name, uid, controller: true }],
				labels: { [label]: "incorrect-uid" },
			},
			status: { phase: "Succeeded" },
		},
	];
	const kubectl = (args) =>
		args.includes("job")
			? JSON.stringify(live)
			: JSON.stringify({ items: args.includes("-l") ? [] : pods });
	assert.throws(
		() =>
			readForwardHookJobs(
				[{ name, events: [event], manifest: stringify(declared) }],
				"agent-infra",
				kubectl,
			),
		/Helm Hook Job dependents changed/u,
	);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installedNamespaceUid } from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	readInstallation,
	receiverPullIsolation,
	statusUsesHistoricalDeclaration,
	verifyRuntimeForOperation,
} from "../deploy/ack/external-service-acceptance/executor.ts";
import {
	existingPullConsumer,
	pullQuota,
} from "../deploy/ack/external-service-acceptance/materials.ts";
import {
	digest as declarationDigest,
	declaredObjects,
	namespace,
	runtimePullSecret,
	sha256,
	tlsName,
} from "../deploy/ack/external-service-acceptance/objects.ts";
import {
	collectPullReviews,
	pullIsolationCheckpoint,
	pullReviewDeclarations,
	verifyPullIsolation,
} from "../deploy/ack/external-service-acceptance/pull-isolation.ts";
import {
	readHarborSource,
	stagePullMaterial,
} from "../deploy/ack/external-service-acceptance/pull-material.ts";
import { receiverRuntime } from "../deploy/ack/external-service-acceptance/runtime.ts";

const sourceSha = "a".repeat(40);
const prefix = "registry.example.test/protected";
const digest = "sha256:" + "b".repeat(64);
const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
const name = "ack-4438-receiver";
const publication = ".github/workflows/publish-images.yml";
const mirror = ".github/workflows/mirror-images.yml";

function fixture() {
	const binding = {
		sourceSha,
		digest,
		publicationRun: "3",
		publicationAttempt: "1",
		mirrorRun: "4",
		mirrorAttempt: "2",
	};
	const env = {
		ACK_4438_RUNTIME: JSON.stringify(binding),
		ACK_4438_RUNTIME_PREFIX: prefix,
	};
	const run = {
		head_branch: "main",
		status: "completed",
		conclusion: "success",
		event: "workflow_dispatch",
		repository,
		head_repository: repository,
	};
	const results: Record<string, unknown> = {
		"actions/workflows/publish-images.yml": { path: publication, id: 11 },
		"actions/workflows/mirror-images.yml": { path: mirror, id: 12 },
		"actions/runs/3/attempts/1": {
			...run,
			id: 3,
			run_attempt: 1,
			path: publication,
			workflow_id: 11,
			display_title: `workflow_dispatch | publish-images | main | ${sourceSha}`,
		},
		"actions/runs/4/attempts/2": {
			...run,
			id: 4,
			run_attempt: 2,
			path: mirror,
			workflow_id: 12,
			display_title: "workflow_dispatch | mirror-images | main | 3 | 1",
		},
		[`compare/${sourceSha}...${sourceSha}?per_page=1`]: { status: "identical" },
	};
	const indexDigest = "sha256:" + "c".repeat(64);
	const rows = [
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
		"agents-anywhere-adapter",
		name,
	]
		.map((entry) =>
			JSON.stringify({
				commitSha: sourceSha,
				reference: `ghcr.io/agoraio-extensions/agent-infra/${entry}:release-${sourceSha}`,
				indexDigest,
				digest: indexDigest,
				platformDigests: { "linux/amd64": digest },
			}),
		)
		.join("\n");
	const receipt = {
		schemaVersion: 1,
		status: "passed",
		sourceSha,
		receiverRuntime: {
			publication: { run: "3", attempt: "1" },
			prefixSha256: sha256(prefix),
			platform: "linux/amd64",
		},
		images: [{ name, status: "copied", digest }],
	};
	const reader = {
		json: (path: string) => results[path],
		read: (id: number, artifact: string, member: string) =>
			id === 3 &&
			artifact === `published-indexes-${sourceSha}-1` &&
			member === "published-indexes.jsonl"
				? rows
				: id === 4 &&
						artifact === "mirror-receipt-2" &&
						member === "mirror-receipt.json"
					? JSON.stringify(receipt)
					: undefined,
	};
	return { env, reader, receipt, results, rows };
}

test("the two receiver Deployment declarations use the same verified architecture digest", () => {
	const { env, reader } = fixture();
	const runtime = receiverRuntime(env, sourceSha, reader);
	assert.equal(
		runtime.publicImage,
		`ghcr.io/agoraio-extensions/agent-infra/${name}@${digest}`,
	);
	const before = declaredObjects();
	const after = declaredObjects(undefined, runtime.image);
	assert.notEqual(before.declarationDigest, after.declarationDigest);
	const fields = after.objects.filter(({ kind }) => kind === "Deployment");
	assert.equal(fields.length, 2);
	for (const field of fields)
		assert.match(JSON.stringify(field), new RegExp(runtime.image));
	assert.deepEqual(
		after.objects.filter(({ kind }) => kind !== "Deployment"),
		before.objects.filter(({ kind }) => kind !== "Deployment"),
	);
});

test("missing, wrong-platform, mismatched and unsynced receiver receipts fail closed", () => {
	const rejects = (
		mutate: (state: ReturnType<typeof fixture>) => void,
		result: string,
	) => {
		const state = fixture();
		mutate(state);
		assert.throws(
			() => receiverRuntime(state.env, sourceSha, state.reader),
			new RegExp(result),
		);
	};
	rejects(({ receipt }) => {
		receipt.receiverRuntime.platform = "linux/arm64";
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.images[0].digest = "sha256:" + "d".repeat(64);
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.images[0].status = "failed";
	}, "MIRROR_MISMATCH");
	rejects(({ receipt }) => {
		receipt.receiverRuntime.publication.attempt = "2";
	}, "MIRROR_MISMATCH");
	rejects(({ env }) => {
		env.ACK_4438_RUNTIME_PREFIX = prefix + "/other";
	}, "MIRROR_MISMATCH");
	rejects(({ reader }) => {
		reader.read = () => undefined;
	}, "PUBLICATION_MISSING");
	rejects(
		({ reader }) => {
			reader.read = () => {
				throw new Error("timeout " + prefix);
			};
		},
		/^Error: ACK_4438_RUNTIME_PUBLICATION_RECEIPT_UNVERIFIED$/u.source,
	);
});

const operation = {
	operation: "restore" as const,
	run: { runId: "10", attempt: "2" },
	source: { sha: sourceSha, tree: "b".repeat(40) },
};

test("executor uses the default GH artifact reader and records both verified phases", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "receiver-default-reader-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { env, results, rows, receipt } = fixture();
	for (const [run, id, name, member, text] of [
		[
			3,
			101,
			`published-indexes-${sourceSha}-1`,
			"published-indexes.jsonl",
			rows,
		],
		[
			4,
			102,
			"mirror-receipt-2",
			"mirror-receipt.json",
			JSON.stringify(receipt),
		],
	] as const) {
		writeFileSync(join(dir, member), text);
		execFileSync("zip", ["-q", `${id}.zip`, member], { cwd: dir });
		const bytes = readFileSync(join(dir, `${id}.zip`));
		results[`actions/runs/${run}/artifacts?name=${name}&per_page=2`] = {
			total_count: 1,
			artifacts: [
				{
					id,
					name,
					expired: false,
					size_in_bytes: bytes.length,
					digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
					workflow_run: { id: run },
				},
			],
		};
	}
	writeFileSync(join(dir, "results.json"), JSON.stringify(results));
	writeFileSync(
		join(dir, "gh"),
		`#!${process.execPath}
	const { readFileSync } = require("node:fs");
	const path = process.argv.at(-1).replace("repos/AgoraIO-Extensions/agent-infra/", "");
	const artifact = new RegExp("^actions/artifacts/([0-9]+)/zip$").exec(path);
	if (artifact) process.stdout.write(readFileSync(__dirname + "/" + artifact[1] + ".zip"));
	else process.stdout.write(JSON.stringify(JSON.parse(readFileSync(__dirname + "/results.json", "utf8"))[path]));
	`,
		{ mode: 0o700 },
	);
	const output = join(dir, "receipt", "runtime.json");
	const runtime = verifyRuntimeForOperation(
		{
			...env,
			PATH: `${dir}:${process.env.PATH}`,
			RUNNER_TEMP: dir,
			GITHUB_TOKEN: "synthetic-token",
		},
		operation,
		output,
	);
	const written = readFileSync(output, "utf8");
	assert.deepEqual(JSON.parse(written), {
		schemaVersion: 1,
		...operation,
		status: "passed",
		publication: "passed",
		mirror: "passed",
		runtimeImage: runtime.publicImage,
	});
	assert.ok(!written.includes(prefix));
});

test("executor persists separately redacted publication and mirror timeouts", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "receiver-runtime-timeout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [id, phase, publicationStatus, mirrorStatus] of [
		[3, "publication", "failed", "pending"],
		[4, "mirror", "passed", "failed"],
	] as const) {
		const { env, reader } = fixture();
		const read = reader.read;
		reader.read = (run, artifact, member) => {
			if (run === id)
				throw Object.assign(new Error(`timed out at ${prefix}`), {
					code: "ETIMEDOUT",
				});
			return read(run, artifact, member);
		};
		const output = join(dir, phase, "runtime.json");
		const result = `ACK_4438_RUNTIME_${phase.toUpperCase()}_TIMEOUT`;
		assert.throws(
			() => verifyRuntimeForOperation(env, operation, output, reader),
			{ message: result },
		);
		const written = readFileSync(output, "utf8");
		assert.deepEqual(JSON.parse(written), {
			schemaVersion: 1,
			...operation,
			status: "failed",
			phase,
			result,
			publication: publicationStatus,
			mirror: mirrorStatus,
		});
		assert.ok(!written.includes(prefix));
	}
});

test("restoration consumes only the fixed pull receipt with its mirrored image", () => {
	const { env, reader } = fixture();
	const runtime = receiverRuntime(env, sourceSha, reader);
	const digest = (byte: string) => byte.repeat(64);
	const prior = declaredObjects(undefined, runtime.image);
	const candidate = declaredObjects(undefined, runtime.image, true);
	const binding = {
		namespaceUid: installedNamespaceUid,
		declarationDigest: candidate.declarationDigest,
		accessReceiptSha256: digest("a"),
		networkReceiptSha256: digest("b"),
		networkControllerDigest: digest("c"),
		materialReceiptSha256: digest("d"),
		pullMaterial: {
			name: runtimePullSecret,
			namespaceUid: installedNamespaceUid,
			uid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81",
			resourceVersion: "5",
			runtime: declarationDigest(runtime.image),
			mirrorReceiptSha256: runtime.mirrorReceiptSha256,
			isolation: digest("e"),
		},
	};
	const install = (
		state: object,
		operation: "restore" | "status" = "restore",
	) =>
		readInstallation(
			{ ACK_4438_INSTALLATION: JSON.stringify(state) },
			operation,
			undefined,
			runtime,
		);
	assert.deepEqual(install(binding).candidate.objects, candidate.objects);
	assert.equal(
		install(
			{
				...binding,
				pullMaterial: undefined,
				declarationDigest: prior.declarationDigest,
			},
			"status",
		).candidate.declarationDigest,
		prior.declarationDigest,
	);
	assert.throws(
		() =>
			install({
				...binding,
				pullMaterial: undefined,
				declarationDigest: prior.declarationDigest,
			}),
		/PULL_MATERIAL_RECEIPT_REQUIRED/u,
	);
	for (const changed of [
		{ name: "unexpected" },
		{ namespaceUid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81" },
		{ runtime: digest("f") },
		{ mirrorReceiptSha256: digest("a") },
		{ extra: "anything" },
	])
		assert.throws(
			() =>
				install({
					...binding,
					pullMaterial: { ...binding.pullMaterial, ...changed },
				}),
			/PULL_MATERIAL_RECEIPT_REQUIRED/u,
		);
});

test("pull supply checks isolation and synthetic creation before reading the protected source", async () => {
	const { env, reader } = fixture();
	const runtime = receiverRuntime(env, sourceSha, reader);
	const trace: string[] = [];
	const auth = Buffer.from("synthetic:review").toString("base64");
	const secret = JSON.stringify({
		auths: { "registry.example.test": { auth } },
	});
	let live: ReturnType<typeof create> | undefined;
	let blocked = false;
	let drift = false;
	let checkpoint = "a";
	function create(
		object: object,
		dryRun: boolean,
	): ReturnType<Parameters<typeof stagePullMaterial>[2]["create"]> {
		trace.push(dryRun ? "synthetic" : "create");
		const { stringData, ...request } = object as ReturnType<
			Parameters<typeof stagePullMaterial>[2]["create"]
		> & { stringData: Record<string, string> };
		const response = {
			...request,
			metadata: {
				...request.metadata,
				resourceVersion: "31",
				uid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81",
			},
			data: {
				".dockerconfigjson": Buffer.from(
					stringData[".dockerconfigjson"],
				).toString("base64"),
			},
		};
		if (!dryRun) live = response;
		return response;
	}
	const io = {
		protect() {
			trace.push("isolation");
			if (blocked) throw new Error("blocked");
			return (drift && trace.includes("registry") ? "b" : checkpoint).repeat(
				64,
			);
		},
		quota() {
			trace.push("quota");
		},
		read() {
			trace.push("read");
			return live;
		},
		source() {
			trace.push("source");
			return secret;
		},
		registry: async (image: string, actual: string) => {
			assert.equal(image, runtime.image);
			assert.equal(actual, auth);
			trace.push("registry");
		},
		create,
	};
	blocked = true;
	await assert.rejects(
		stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, io),
		/blocked/u,
	);
	assert.deepEqual(trace.splice(0), ["isolation"]);
	blocked = false;
	drift = true;
	await assert.rejects(
		stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, io),
		/ISOLATION_DRIFT/u,
	);
	assert.deepEqual(trace.splice(0), [
		"isolation",
		"read",
		"quota",
		"synthetic",
		"source",
		"registry",
		"isolation",
	]);
	drift = false;
	const receipt = await stagePullMaterial(
		runtime.image,
		runtime.mirrorReceiptSha256,
		io,
	);
	assert.deepEqual(trace.splice(0), [
		"isolation",
		"read",
		"quota",
		"synthetic",
		"source",
		"registry",
		"isolation",
		"quota",
		"create",
		"read",
	]);
	assert.equal(receipt.name, runtimePullSecret);
	assert.equal(JSON.stringify(receipt).includes(auth), false);
	assert.deepEqual(
		JSON.parse(
			Buffer.from(live!.data[".dockerconfigjson"], "base64").toString("utf8"),
		),
		{
			auths: { [prefix + "/" + name]: { auth } },
		},
	);
	assert.deepEqual(
		await stagePullMaterial(
			runtime.image,
			runtime.mirrorReceiptSha256,
			io,
			receipt,
		),
		receipt,
	);
	trace.splice(0);
	checkpoint = "c";
	const renewed = await stagePullMaterial(
		runtime.image,
		runtime.mirrorReceiptSha256,
		io,
		receipt,
	);
	assert.deepEqual(renewed, { ...receipt, isolation: checkpoint.repeat(64) });
	assert.equal(receipt.isolation, "a".repeat(64));
	assert.deepEqual(trace.splice(0), [
		"isolation",
		"read",
		"quota",
		"source",
		"registry",
		"isolation",
		"read",
	]);
	blocked = true;
	await assert.rejects(
		stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, io, receipt),
		/blocked/u,
	);
	blocked = false;
	const originalUid = live!.metadata.uid;
	live!.metadata.uid = installedNamespaceUid;
	await assert.rejects(
		stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, io, receipt),
		/OWNERSHIP_MISMATCH/u,
	);
	live!.metadata.uid = originalUid;

	await assert.rejects(
		stagePullMaterial(runtime.image, runtime.mirrorReceiptSha256, io),
		/OWNERSHIP_MISMATCH/u,
	);
});

test("installer material isolation binds live revisions and all native authorization targets", () => {
	const guard = "a".repeat(64);
	const auth = "b".repeat(64);
	const actors = { first: "receiver", second: "production" };
	const proof = {
		namespaceUid: installedNamespaceUid,
		guardSha256: guard,
		authorizationSha256: auth,
		actors: Object.fromEntries(
			Object.entries(actors).map(([role, username]) => [
				role,
				{
					checkpoint: pullIsolationCheckpoint(guard, auth),
					identity: {
						apiVersion: "authentication.k8s.io/v1",
						kind: "SelfSubjectReview",
						status: { userInfo: { username } },
					},
					reviews: pullReviewDeclarations().map((request) => ({
						...request,
						status: { allowed: false },
					})),
				},
			]),
		),
	};
	assert.match(
		verifyPullIsolation(proof, guard, auth, actors),
		/^[0-9a-f]{64}$/u,
	);
	assert.throws(
		() => verifyPullIsolation(proof, auth, auth, actors),
		/UNVERIFIED/u,
	);
	assert.throws(
		() => verifyPullIsolation(proof, guard, guard, actors),
		/UNVERIFIED/u,
	);
	const changed = structuredClone(proof);
	delete changed.actors.first.reviews[3].spec.resourceAttributes.fieldSelector;
	assert.throws(
		() => verifyPullIsolation(changed, guard, auth, actors),
		/UNVERIFIED/u,
	);
});

test("status uses the original declaration even with the configured synchronized image", () => {
	const { env } = fixture();
	const historical = {
		namespaceUid: installedNamespaceUid,
		declarationDigest: declaredObjects().declarationDigest,
	};
	const setting = (binding: object) => ({
		...env,
		ACK_4438_INSTALLATION: JSON.stringify(binding),
	});
	assert.equal(
		statusUsesHistoricalDeclaration(setting(historical), "status"),
		true,
	);
	assert.equal(
		statusUsesHistoricalDeclaration(setting(historical), "restore"),
		false,
	);
	assert.equal(
		statusUsesHistoricalDeclaration(
			setting({ ...historical, runtimePolicy: {} }),
			"status",
		),
		false,
	);
	assert.equal(
		readInstallation(setting(historical), "status", undefined).candidate
			.declarationDigest,
		historical.declarationDigest,
	);
});

test("native pull authorization checks the same API actor before and after preserving responses", async () => {
	const identity = {
		apiVersion: "authentication.k8s.io/v1",
		kind: "SelfSubjectReview",
		status: { userInfo: { username: "real" } },
	};
	let identities = 0;
	let reviews = 0;
	const request: Parameters<typeof collectPullReviews>[1] = async (
		declaration,
	) => {
		if (declaration.kind === "SelfSubjectReview") {
			identities++;
			return identity;
		}
		reviews++;
		return {
			...declaration,
			status: { allowed: false, denied: true, reason: "internal-only" },
		};
	};
	assert.equal(await collectPullReviews("other", request), undefined);
	assert.equal(reviews, 0);
	const expected = await collectPullReviews("real", request);
	assert.equal(identities, 3);
	assert.equal(reviews, 10);
	assert.equal(expected?.reviews?.[0].status?.denied, true);
	assert.equal(JSON.stringify(expected).includes("internal-only"), false);
	assert.equal(
		await collectPullReviews("real", async (declaration) => {
			const response = await request(declaration);
			return declaration.kind === "SelfSubjectReview" && reviews === 20
				? { ...identity, status: { userInfo: { username: "changed" } } }
				: response;
		}),
		undefined,
	);
});

test("the original Helm layout permits read-only source consumption without moving the file", (t) => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "pull-source-")));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const parent = join(directory, "agent-infra", ".secrets", "prod", "external");
	const path = join(parent, "harbor-dockerconfig.json");
	mkdirSync(parent, { recursive: true, mode: 0o755 });
	const data = JSON.stringify({ auths: {} });
	writeFileSync(path, data, { mode: 0o644 });
	assert.equal(readHarborSource(path), data);
	const original = join(parent, "original.json");
	writeFileSync(original, data);
	rmSync(path);
	symlinkSync(original, path);
	assert.throws(() => readHarborSource(path), /SOURCE_MISMATCH/u);
});

test("pull quota reserves only the original certificate's missing temporary material", () => {
	const certificate = {
		apiVersion: "cert-manager.io/v1",
		kind: "Certificate",
		metadata: { namespace, name: tlsName, uid: installedNamespaceUid },
		spec: { secretName: tlsName },
		status: { nextPrivateKeySecretName: "certificate-next" },
	};
	const temporary = {
		namespace,
		name: "certificate-next",
		uid: "71324d7e-76f3-48bf-b6ec-0450fd9e0c81",
		labels: { "cert-manager.io/next-private-key": "true" },
		ownerReferences: [
			{
				apiVersion: certificate.apiVersion,
				kind: certificate.kind,
				name: tlsName,
				uid: certificate.metadata.uid,
				controller: true,
			},
		],
	};
	let present = true;
	const io = (args: string[]) => {
		switch (args[1]) {
			case "namespace":
				return installedNamespaceUid;
			case "resourcequota":
				return JSON.stringify({
					metadata: { resourceVersion: "10" },
					status: {
						hard: { "count/secrets": "80" },
						used: { "count/secrets": "79" },
					},
					spec: { hard: { "count/secrets": "80" } },
				});
			case "certificate.cert-manager.io":
				return JSON.stringify(certificate);
			case "secret":
				if (args[2] === temporary.name)
					return present ? JSON.stringify(temporary) : "";
				return args[2] === runtimePullSecret ? "" : "secret/" + args[2];
			default:
				throw new Error("unexpected");
		}
	};
	assert.equal(pullQuota(installedNamespaceUid, io).requestedHard, 80);
	present = false;
	assert.equal(pullQuota(installedNamespaceUid, io).requestedHard, 81);
	present = true;
	temporary.ownerReferences[0].uid = temporary.uid;
	assert.throws(
		() => pullQuota(installedNamespaceUid, io),
		/TLS_OWNERSHIP_MISMATCH/u,
	);
	assert.equal(
		existingPullConsumer({
			template: { spec: { imagePullSecrets: [{ name: runtimePullSecret }] } },
		}),
		true,
	);
	assert.equal(
		existingPullConsumer({ imagePullSecrets: [{ name: "other" }] }),
		false,
	);
});

test("the receiver submits fixed reviews without permission to list CRDs", async () => {
	const identityPath = "/apis/authentication.k8s.io/v1/selfsubjectreviews";
	const accessPath = "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews";
	const calls: Array<{ args: string[]; body: object }> = [];
	const identity = {
		apiVersion: "authentication.k8s.io/v1",
		kind: "SelfSubjectReview",
	};
	const writer = "receiver";
	const review = await receiverPullIsolation(writer, (args, body) => {
		calls.push({ args, body });
		const [operation, mode, path, from, stdin] = args;
		if (
			operation !== "create" ||
			mode !== "--raw" ||
			from !== "-f" ||
			stdin !== "-"
		)
			return {
				status: 1,
				stdout: "",
				stderr: "discovery: cannot list customresourcedefinitions",
			};
		if (path === identityPath)
			return {
				status: 0,
				stdout: JSON.stringify({
					...body,
					status: { userInfo: { username: writer } },
				}),
			};
		assert.equal(path, accessPath);
		return {
			status: 0,
			stdout: JSON.stringify({
				...body,
				status: { allowed: false, denied: true },
			}),
		};
	});
	assert.deepEqual(
		calls.map(({ args }) => args),
		[
			["create", "--raw", identityPath, "-f", "-"],
			...Array.from({ length: 10 }, () => [
				"create",
				"--raw",
				accessPath,
				"-f",
				"-",
			]),
			["create", "--raw", identityPath, "-f", "-"],
		],
	);
	assert.deepEqual(
		calls.map(({ body }) => body),
		[identity, ...pullReviewDeclarations(), identity],
	);
	assert.equal(review?.identity?.status?.userInfo?.username, writer);
	assert.equal(review?.reviews?.length, 10);
	assert.equal(review?.reviews?.[0].status?.denied, true);
});

test("a failed or mismatched fixed review cannot produce receiver isolation evidence", async (t) => {
	const writer = "receiver";
	const identityPath = "/apis/authentication.k8s.io/v1/selfsubjectreviews";
	const localDetail = "private diagnostic detail";
	const reply = (body: object) => ({ status: 0, stdout: JSON.stringify(body) });
	for (const [label, change] of [
		["allowed", (body: object) => ({ ...body, status: { allowed: true } })],
		[
			"evaluation error",
			(body: object) => ({
				...body,
				status: { allowed: false, evaluationError: localDetail },
			}),
		],
		[
			"target",
			(body: object) => ({
				...body,
				spec: { resourceAttributes: { namespace: "other" } },
				status: { allowed: false },
			}),
		],
		[
			"selector",
			(body: object) => ({
				...body,
				spec: {
					resourceAttributes: {
						...(body as ReturnType<typeof pullReviewDeclarations>[number]).spec
							.resourceAttributes,
						fieldSelector: "invalid",
					},
				},
				status: { allowed: false },
			}),
		],
	] as const) {
		await t.test(label, async () => {
			const result = await receiverPullIsolation(writer, (args, body) =>
				args[2] === identityPath
					? reply({ ...body, status: { userInfo: { username: writer } } })
					: reply(change(body)),
			);
			assert.equal(result, undefined);
		});
	}
	let calls = 0;
	assert.equal(
		await receiverPullIsolation(writer, (_args, body) => {
			calls++;
			return reply({ ...body, status: { userInfo: { username: "another" } } });
		}),
		undefined,
	);
	assert.equal(calls, 1);
	for (const [result, reason] of [
		[{ status: 1, stdout: localDetail }, "ACK_4438_KUBERNETES_REQUEST_FAILED"],
		[
			{ status: null, stdout: localDetail },
			"ACK_4438_KUBERNETES_REQUEST_FAILED",
		],
		[
			{ status: 0, stdout: localDetail },
			"ACK_4438_PULL_REVIEW_RESPONSE_INVALID",
		],
	] as const) {
		await assert.rejects(
			receiverPullIsolation(writer, () => result),
			{ message: reason },
		);
	}
});

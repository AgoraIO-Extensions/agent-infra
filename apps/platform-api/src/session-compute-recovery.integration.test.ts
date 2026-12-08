import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	type SessionRecoveryInstallationV1,
	SessionRecoveryPlanV1Schema,
	SessionRecoveryProjectionV1Schema,
	type SessionRecoveryRequestV1,
	SessionRecoveryRequestV1Schema,
	type SessionRecoveryWriterReadbackV1,
	SessionRecoveryWriterReadbackV1Schema,
	sessionComputeRecoveryAudienceV1,
	sessionComputeRecoveryPathV1,
	sessionRecoveryFinalPlanEntryV1,
	sessionRecoveryMaximumPlanBytesV1,
	sessionRecoveryMaximumRequestBytesV1,
	sessionRecoveryWriterArtifactNameV1,
} from "@agent-infra/contracts/pilot";
import { sessionRecoveryEffectiveConfigurationSha256V1 } from "@agent-infra/platform-core";
import {
	migratePlatformDatabase,
	PostgresConversationExecutionTransactionV1,
} from "@agent-infra/platform-store";
import { getRequestListener, serve } from "@hono/node-server";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ZipFile } from "yazl";
import {
	readSessionComputeRecoveryV1,
	sessionRecoveryPlanArtifactV1,
} from "../../../deploy/ack/session-compute-projection.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { startSessionRecoveryWriterObservationV1 } from "../../../packages/platform-store/src/session-recovery-writer-observations.js";
import {
	createSessionComputeRecoveryAppV1,
	type SessionComputeRecoveryDeploymentV1,
} from "./session-compute-recovery.js";
import { readSessionRecoveryPlanArchive } from "./session-compute-recovery-archive.js";
import { bindSessionComputeRecoveryDeploymentV1 } from "./session-compute-recovery-deployment.js";

const hash = (text: string | Buffer) =>
	createHash("sha256").update(text).digest("hex");
const repository = "AgoraIO-Extensions/agent-infra";
const subject =
	"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const executor = "1".repeat(40);
const binding = {
	sourceSha: "2".repeat(40),
	resourceConfigurationHash: "3".repeat(64),
	imageDigest: `sha256:${"4".repeat(64)}`,
	compute: "acs" as const,
};
const plan = SessionRecoveryPlanV1Schema.parse({
	run: "101",
	attempt: "1",
	executorSha: executor,
	deploymentIdentity:
		"system:serviceaccount:agent-infra-deployer:production-deployer",
	clusterUid: randomUUID(),
	namespaceUid: randomUUID(),
	command: "rollback",
	deployed: {
		revision: 11,
		sourceSha: "5".repeat(40),
		receiptSha256: "6".repeat(64),
	},
	target: {
		revision: 9,
		sourceSha: "7".repeat(40),
		receiptSha256: "8".repeat(64),
	},
	bindings: [binding],
	approvalReasons: ["rollback"],
});
const planSha256 = hash(JSON.stringify(plan));
const request = SessionRecoveryRequestV1Schema.parse({
	schemaVersion: 1,
	phase: "plan",
	plan,
	planSha256,
});

it("round trips the maximum approved Plan, even as a stored ZIP64 member", async () => {
	const bindings = Array.from({ length: 24 }, (_, index) => ({
		...binding,
		resourceConfigurationHash: hash(`resource-${index}`),
		imageDigest: `sha256:${hash(`image-${index}`)}`,
		sourceSha: hash(`source-${index}`).slice(0, 40),
	}));
	const writer = (index: number) => ({
		component:
			index === 0 || index === 48 || index === 50
				? ("platform-api" as const)
				: ("platform-worker" as const),
		sha256: hash(`writer-${index}`),
		complete: false as const,
	});
	const observedAt = new Date().toISOString();
	const deployed = { ...plan.deployed, revision: Number.MAX_SAFE_INTEGER };
	const maximalPlan = SessionRecoveryPlanV1Schema.parse({
		...plan,
		command: "deploy",
		run: "9".repeat(20),
		attempt: "8".repeat(20),
		deployed,
		target: { ...plan.target, revision: Number.MAX_SAFE_INTEGER },
		bindings,
		approvalReasons: Array.from({ length: 32 }, (_, index) =>
			`reason-${index}`.padEnd(128, "a"),
		),
	});
	const query = SessionRecoveryRequestV1Schema.parse({
		...request,
		plan: maximalPlan,
		planSha256: hash(JSON.stringify(maximalPlan)),
		writerReadback: {
			observedAt,
			boundarySha256: hash("boundary"),
			clusterUid: plan.clusterUid,
			namespaceUid: plan.namespaceUid,
			deployed,
			live: Array.from({ length: 48 }, (_, index) => writer(index)),
			pods: Array.from({ length: 48 }, (_, index) => ({
				...writer(index),
				uid: randomUUID(),
				adoptedReplicaSetUid: randomUUID(),
			})),
			adoption: {
				capabilityObservedThrough: observedAt,
				replicaSets: Array.from({ length: 24 }, (_, index) => ({
					component: writer(index).component,
					uid: randomUUID(),
				})),
			},
			target: [writer(48), writer(49)],
			atomicPeer: [writer(50), writer(51)],
		},
	});
	const projection = SessionRecoveryProjectionV1Schema.parse({
		schemaVersion: 1,
		requestSha256: hash(JSON.stringify(query)),
		observationSha256: hash("observation"),
		configurationSha256: hash("configuration"),
		observedAt,
		bindings: bindings.map((entry) => ({
			...entry,
			allocation: "unknown",
			writer: "unknown",
		})),
	});
	const final = sessionRecoveryPlanArtifactV1(query, projection);
	expect(Buffer.byteLength(final.body)).toBeGreaterThan(16_384);
	const zip = new ZipFile();
	const output = buffer(zip.outputStream);
	zip.addReadStream(Readable.from([Buffer.from(final.body)]), final.entry, {
		compress: false,
		forceZip64Format: true,
	});
	zip.end({ comment: "", forceZip64Format: true });
	const archive = await output;
	expect(await readSessionRecoveryPlanArchive(archive)).toEqual({
		schemaVersion: 1,
		query,
		projection,
	});
	const apply = SessionRecoveryRequestV1Schema.parse({
		...query,
		phase: "apply",
		finalPlanSha256: hash(archive),
		finalPlanArchive: archive.toString("base64"),
	});
	expect(Buffer.byteLength(JSON.stringify(apply))).toBeGreaterThan(32_768);
	expect(Buffer.byteLength(JSON.stringify(apply))).toBeLessThan(
		sessionRecoveryMaximumRequestBytesV1,
	);
});
const historical = () => ({
	...binding,
	releaseReceiptSha256: "b".repeat(64),
	capacityEvidenceSha256: "c".repeat(64),
	templateAdoptionSha256: "e".repeat(64),
});
const baseReadback = () =>
	({
		deploymentIdentity: plan.deploymentIdentity,
		clusterUid: plan.clusterUid,
		namespaceUid: plan.namespaceUid,
		deployed: plan.deployed,
		scopes: [
			{
				command: plan.command,
				target: plan.target,
				bindings: plan.bindings,
				approvalReasons: plan.approvalReasons,
			},
		],
		observedAt: new Date().toISOString(),
		configurationSha256: "a".repeat(64),
		historyComplete: true,
		history: [historical()],
	}) satisfies SessionRecoveryInstallationV1;
let db: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
let directory: string;
let location: string;
let key: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let close: (() => Promise<void>) | undefined;
let deployedReader: SessionComputeRecoveryDeploymentV1 | undefined;
let recoveryListener: ReturnType<typeof getRequestListener>;
const workflowOverrides = new Map<string, Buffer>();

beforeAll(async () => {
	db = await startPostgresTestDatabase("session-recovery-http");
	await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
	sql = postgres(db.databaseUrl);
	directory = await mkdtemp(join(tmpdir(), "session-recovery-readback-"));
	const keys = await generateKeyPair("RS256");
	key = keys.privateKey;
	const transaction = new PostgresConversationExecutionTransactionV1({
		databaseUrl: db.databaseUrl,
	});
	const mounted = createSessionComputeRecoveryAppV1(
		transaction.sessionComputeRecovery!,
		{
			readInstallation: (signal) =>
				deployedReader
					? deployedReader.readInstallation(signal)
					: readFile(join(directory, "installed.json"), "utf8").then(
							JSON.parse,
						),
		},
		createLocalJWKSet({ keys: [await exportJWK(keys.publicKey)] }),
		async (input) => {
			const url = new URL(String(input));
			const workflowPath = url.pathname.match(
				/^\/repos\/AgoraIO-Extensions\/agent-infra\/contents\/(\.github\/workflows\/(?:deploy-production|release-admission)\.yml)$/u,
			)?.[1];
			if (
				url.origin === "https://api.github.com" &&
				workflowPath &&
				url.searchParams.get("ref") === executor
			) {
				const contents =
					workflowOverrides.get(workflowPath) ??
					(await readFile(
						new URL(`../../../${workflowPath}`, import.meta.url),
					));
				return Response.json({
					path: workflowPath,
					type: "file",
					encoding: "base64",
					sha: createHash("sha1")
						.update(`blob ${contents.length}\0`)
						.update(contents)
						.digest("hex"),
					size: contents.length,
					content: contents.toString("base64"),
				});
			}
			const filename = {
				"/repos/AgoraIO-Extensions/agent-infra/actions/runs/101/attempts/1":
					"run",
				"/repos/AgoraIO-Extensions/agent-infra/actions/runs/101/attempts/1/jobs":
					"jobs",
				"/repos/AgoraIO-Extensions/agent-infra/actions/runs/101/artifacts":
					"artifacts",
			}[url.pathname];
			if (url.origin !== "https://api.github.com" || !filename)
				return new Response(null, { status: 404 });
			return new Response(
				await readFile(join(directory, `${filename}.json`), "utf8"),
			);
		},
	);
	const listening = Promise.withResolvers<number>();
	recoveryListener = getRequestListener(mounted.app.fetch);
	const listener = serve(
		{ fetch: mounted.app.fetch, port: 0, hostname: "127.0.0.1" },
		({ port }) => listening.resolve(port),
	);
	listener.once("error", listening.reject);
	close = async () => {
		await new Promise<void>((resolve, reject) =>
			listener.close((error) => (error ? reject(error) : resolve())),
		);
		await transaction.close();
	};
	location = `http://127.0.0.1:${await listening.promise}${sessionComputeRecoveryPathV1}`;
}, 60_000);

beforeEach(async () => {
	await nativeEvidence("plan");
});

afterAll(async () => {
	await close?.();
	await sql?.end();
	await db?.stop();
	if (directory) await rm(directory, { recursive: true, force: true });
});

function writeNativeCollection(
	kind: "jobs" | "artifacts",
	rows: readonly unknown[],
) {
	return writeFile(
		join(directory, `${kind}.json`),
		JSON.stringify({ total_count: rows.length, [kind]: rows }),
	);
}

async function nativeEvidence(
	phase: "plan" | "apply",
	approved = false,
	registeredPlanSha256 = planSha256,
	writerReadback?: SessionRecoveryWriterReadbackV1,
	finalPlanArchive?: string,
	registeredQuery: SessionRecoveryRequestV1 = writerReadback
		? { ...request, writerReadback }
		: request,
	handoff?: {
		readonly applyStarted: string;
		readonly planCompleted: string;
		readonly ranCandidate?: boolean;
	},
) {
	const now = Date.now();
	const instant = (offset: number) => new Date(now + offset).toISOString();
	const repo = { id: 1316991471, full_name: repository };
	const run = {
		id: 101,
		run_attempt: 1,
		head_sha: executor,
		path: ".github/workflows/deploy-production.yml",
		head_branch: "main",
		workflow_id: 430114487,
		status: "in_progress",
		event: "workflow_dispatch",
		display_title: `workflow_dispatch | deploy-production | ${registeredQuery.plan.command}`,
		repository: repo,
		head_repository: repo,
	};
	const job = (
		id: number,
		name: string,
		status: string,
		conclusion: string | null,
	) => ({
		id,
		name,
		status,
		conclusion,
		run_id: 101,
		run_attempt: 1,
		head_sha: executor,
		started_at: instant(
			name === "Plan" ? -60_000 : name === "Apply" ? 1_000 : 600,
		),
		completed_at:
			status === "completed" ? instant(name === "Plan" ? 500 : 800) : null,
		steps: name === "Approve" ? [{ name: "Record approval", conclusion }] : [],
	});
	const jobs =
		phase === "plan"
			? [job(211, "Plan", "in_progress", null)]
			: [
					{
						...job(211, "Plan", "completed", "success"),
						completed_at: handoff?.planCompleted ?? instant(500),
					},
					{
						...job(212, "Apply", "in_progress", null),
						started_at: handoff?.applyStarted ?? instant(1_000),
					},
					{
						...job(
							213,
							"Approve",
							"completed",
							approved ? "success" : "skipped",
						),
						...(handoff && {
							started_at: handoff.applyStarted,
							completed_at: handoff.applyStarted,
						}),
					},
					...(handoff
						? [
								{
									...job(
										214,
										handoff.ranCandidate
											? "candidate / candidate"
											: "candidate",
										"completed",
										handoff.ranCandidate ? "success" : "skipped",
									),
									started_at: handoff.applyStarted,
									completed_at: handoff.applyStarted,
								},
							]
						: []),
				];
	const artifact = {
		id: 201,
		name: `session-recovery-query-1-${registeredPlanSha256}`,
		digest: `sha256:${hash(JSON.stringify(registeredQuery))}`,
		expired: false,
		created_at: instant(-30_000),
		workflow_run: {
			id: 101,
			repository_id: 1316991471,
			head_repository_id: 1316991471,
			head_branch: "main",
			head_sha: executor,
		},
	};
	const artifacts = [artifact];
	if (writerReadback)
		artifacts.push({
			...artifact,
			id: 203,
			name: sessionRecoveryWriterArtifactNameV1(
				phase,
				"1",
				registeredPlanSha256,
				hash(JSON.stringify(writerReadback)),
			),
			created_at: new Date().toISOString(),
		});
	if (phase === "apply")
		artifacts.push({
			...artifact,
			id: 202,
			name: `session-recovery-plan-1-${registeredPlanSha256}`,
			digest: `sha256:${hash(Buffer.from(finalPlanArchive ?? "", "base64"))}`,
			created_at: handoff?.planCompleted ?? instant(0),
		});
	await Promise.all([
		writeFile(join(directory, "run.json"), JSON.stringify(run)),
		writeNativeCollection("jobs", jobs),
		writeNativeCollection("artifacts", artifacts),
	]);
	return { jobs, artifacts };
}

async function install(overrides: Partial<SessionRecoveryInstallationV1> = {}) {
	await writeFile(
		join(directory, "installed.json"),
		JSON.stringify({ ...baseReadback(), ...overrides }),
	);
}

async function call(
	query: unknown = request,
	claims: Record<string, string | undefined> = {},
	tokenBody?: string,
) {
	const body = JSON.stringify(query);
	const token = await signRecoveryToken(
		sessionComputeRecoveryAudienceV1(hash(tokenBody ?? body)),
		claims,
	);
	return fetch(location, {
		method: "POST",
		body,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
	});
}

function signRecoveryToken(
	audience: string,
	claims?: Record<string, string | undefined>,
) {
	return new SignJWT({
		repository,
		repository_id: "1316991471",
		repository_owner_id: "110235789",
		environment: "production",
		ref: "refs/heads/main",
		ref_type: "branch",
		event_name: "workflow_dispatch",
		runner_environment: "self-hosted",
		sha: executor,
		workflow_ref: `${repository}/.github/workflows/deploy-production.yml@refs/heads/main`,
		workflow_sha: executor,
		run_id: "101",
		run_attempt: "1",
		check_run_id: "211",
		aud: audience,
		sub: subject,
		...claims,
	})
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer("https://token.actions.githubusercontent.com")
		.setIssuedAt()
		.setNotBefore("0s")
		.setExpirationTime("60s")
		.sign(key);
}

async function readRecoveryOverTls(
	query: SessionRecoveryRequestV1,
	uid: string,
	writerReadback: SessionRecoveryWriterReadbackV1,
) {
	const name = "agent-infra-template-publication.agent-infra.svc";
	const keyPath = join(directory, "recovery-test-tls.key");
	const certPath = join(directory, "recovery-test-tls.crt");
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
			`/CN=${name}`,
			"-addext",
			`subjectAltName=DNS:${name}`,
			"-keyout",
			keyPath,
			"-out",
			certPath,
		],
		{ stdio: "ignore" },
	);
	const cert = await readFile(certPath, "utf8");
	const https = createServer(
		{ key: await readFile(keyPath, "utf8"), cert },
		recoveryListener,
	);
	try {
		await new Promise<void>((resolve, reject) => {
			https.once("error", reject);
			https.listen(8444, "127.0.0.1", resolve);
		});
		return await readSessionComputeRecoveryV1({
			query,
			ca: cert,
			readReadyApis: () => [{ uid, podIP: "127.0.0.1" }],
			readWriterReadback: async () => ({
				...writerReadback,
				observedAt: new Date().toISOString(),
			}),
			getOidcToken: (audience) =>
				signRecoveryToken(audience, {
					check_run_id: query.phase === "apply" ? "212" : "211",
				}),
		});
	} finally {
		await new Promise<void>((resolve) => https.close(() => resolve()));
	}
}

async function states(query: SessionRecoveryRequestV1 = request) {
	const response = await call(query);
	expect(response.status).toBe(200);
	const value = SessionRecoveryProjectionV1Schema.parse(await response.json());
	expect(Object.keys(value).sort()).toEqual([
		"bindings",
		"configurationSha256",
		"observationSha256",
		"observedAt",
		"requestSha256",
		"schemaVersion",
		...(value.writerObservedFrom
			? ["writerObservedFrom", "writerObservedThrough"]
			: []),
	]);
	if (value.writerObservedFrom)
		expect(Date.parse(value.writerObservedFrom)).toBeLessThan(
			Date.parse(value.writerObservedThrough!),
		);
	if (value.writerObservedThrough)
		expect(Date.parse(value.writerObservedThrough)).toBeLessThanOrEqual(
			Date.parse(value.observedAt),
		);
	expect(value.bindings).toHaveLength(1);
	const [result] = value.bindings;
	if (!result) throw new Error("Missing recovery result");
	expect(Object.keys(result).sort()).toEqual([
		"allocation",
		"compute",
		"imageDigest",
		"resourceConfigurationHash",
		"sourceSha",
		"writer",
	]);
	return [result.allocation, result.writer];
}

it("binds the signed request to the installed scope and native Plan/Apply evidence", async () => {
	await install();
	expect(await states()).toEqual(["absent", "unknown"]);
	for (const claims of [
		{ sub: "another-subject" },
		{ aud: "kubernetes" },
		{ run_attempt: "2" },
		{ workflow_sha: "0".repeat(40) },
		{ ref: "refs/heads/other" },
	])
		expect((await call(request, claims)).status).toBe(403);
	expect((await call(request, {}, "another request")).status).toBe(403);
	expect(
		(await call({ ...request, userId: "session-enumeration" })).status,
	).toBe(403);
	expect((await call({ ...request, planSha256: "0".repeat(64) })).status).toBe(
		403,
	);
	for (const altered of [
		{ ...plan, namespaceUid: randomUUID() },
		{ ...plan, target: { ...plan.target, sourceSha: "0".repeat(40) } },
		{ ...plan, bindings: [{ ...binding, sourceSha: executor }] },
		{
			...plan,
			bindings: [{ ...binding, resourceConfigurationHash: "0".repeat(64) }],
		},
	])
		expect(
			(
				await call({
					...request,
					plan: altered,
					planSha256: hash(JSON.stringify(altered)),
				})
			).status,
		).toBe(403);
	await install({ clusterUid: randomUUID() });
	expect((await call()).status).toBe(403);
});

it("checks the original final ZIP64 Plan, approval scope and projection against current facts", async () => {
	await install();
	const projected = await call();
	expect(projected.status).toBe(200);
	const final = {
		schemaVersion: 1,
		query: request,
		projection: SessionRecoveryProjectionV1Schema.parse(await projected.json()),
	};
	const asApply = async (
		data: unknown,
		name = sessionRecoveryFinalPlanEntryV1,
		duplicate = false,
	) => {
		const archive = new ZipFile();
		const content = buffer(archive.outputStream);
		archive.addReadStream(
			Readable.from([Buffer.from(JSON.stringify(data))]),
			name,
			{ forceZip64Format: true },
		);
		if (duplicate) archive.addBuffer(Buffer.from("{}"), "another.json");
		archive.end({ comment: "", forceZip64Format: true });
		const bytes = await content;
		expect(bytes.readUInt16LE(6) & 8).toBe(8);
		expect(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true);
		return {
			...request,
			phase: "apply" as const,
			finalPlanArchive: bytes.toString("base64"),
			finalPlanSha256: hash(bytes),
		};
	};
	const apply = await asApply(final);
	expect((await call(apply)).status).toBe(403);
	await nativeEvidence(
		"apply",
		false,
		planSha256,
		undefined,
		apply.finalPlanArchive,
	);
	expect((await call(apply, { check_run_id: "212" })).status).toBe(403);
	const ordered = await nativeEvidence(
		"apply",
		true,
		planSha256,
		undefined,
		apply.finalPlanArchive,
	);
	expect((await call(apply, { check_run_id: "212" })).status).toBe(200);
	const approveCompleted = ordered.jobs.find(
		({ name }) => name === "Approve",
	)?.completed_at;
	if (!approveCompleted) throw new Error("Missing approval completion fixture");
	await writeNativeCollection(
		"jobs",
		ordered.jobs.map((row) =>
			row.name === "Plan" ? { ...row, completed_at: approveCompleted } : row,
		),
	);
	expect(
		(await call(apply, { check_run_id: "212" })).status,
		"Approve ran before Plan completed, after the final registration",
	).toBe(403);
	const handoffAt = new Date(Math.floor(Date.now() / 1_000) * 1_000)
		.toISOString()
		.replace(".000Z", "Z");
	const atHandoff = await nativeEvidence(
		"apply",
		true,
		planSha256,
		undefined,
		apply.finalPlanArchive,
		request,
		{ applyStarted: handoffAt, planCompleted: handoffAt },
	);
	expect(
		(await call(apply, { check_run_id: "212" })).status,
		"final Plan registered in the same recorded second as Apply",
	).toBe(200);
	await writeNativeCollection(
		"artifacts",
		atHandoff.artifacts.map((artifact) => ({
			...artifact,
			created_at: handoffAt,
		})),
	);
	expect(
		(await call(apply, { check_run_id: "212" })).status,
		"query and final Plan registered in the same recorded second as Apply",
	).toBe(200);
	const workflow = ".github/workflows/deploy-production.yml";
	const trustedWorkflow = await readFile(
		new URL(`../../../${workflow}`, import.meta.url),
		"utf8",
	);
	const independentApproval = trustedWorkflow.replace(
		"    needs: [plan, candidate]",
		"    needs: []",
	);
	expect(independentApproval).not.toBe(trustedWorkflow);
	workflowOverrides.set(workflow, Buffer.from(independentApproval));
	try {
		expect((await call(apply, { check_run_id: "212" })).status).toBe(403);
	} finally {
		workflowOverrides.delete(workflow);
	}
	const earlier = new Date(Date.parse(handoffAt) - 1_000).toISOString();
	const candidate = atHandoff.jobs.find(({ name }) => name === "candidate");
	if (!candidate) throw new Error("Missing skipped candidate fixture");
	const skippedStartedEarlier = atHandoff.jobs.map((row) =>
		row.id === candidate.id ? { ...row, started_at: earlier } : row,
	);
	await writeNativeCollection("jobs", skippedStartedEarlier);
	expect(
		(await call(apply, { check_run_id: "212" })).status,
		"a completed skipped candidate did not execute at its recorded start",
	).toBe(200);
	for (const jobs of [
		atHandoff.jobs.map((row) =>
			row.name === "Approve" ? { ...row, started_at: earlier } : row,
		),
		atHandoff.jobs.map((row) =>
			row.name === "Plan" ? { ...row, completed_at: earlier } : row,
		),
		skippedStartedEarlier.map((row) =>
			row.id === candidate.id ? { ...row, completed_at: earlier } : row,
		),
		[
			...atHandoff.jobs,
			{
				...candidate,
				id: 999,
				name: "Unrelated active job",
				status: "in_progress",
				conclusion: null,
				started_at: null,
				completed_at: null,
			},
		],
	]) {
		await writeNativeCollection("jobs", jobs);
		expect((await call(apply, { check_run_id: "212" })).status).toBe(403);
	}
	await writeNativeCollection("jobs", atHandoff.jobs);
	const later = new Date(Date.parse(handoffAt) + 1_000).toISOString();
	await writeNativeCollection(
		"artifacts",
		atHandoff.artifacts.map((artifact) => ({
			...artifact,
			created_at: artifact.id === 201 ? later : handoffAt,
		})),
	);
	expect(
		(await call(apply, { check_run_id: "212" })).status,
		"query registered after final Plan",
	).toBe(403);
	await writeNativeCollection("artifacts", atHandoff.artifacts);
	expect(
		(
			await call(
				{ ...apply, finalPlanSha256: "0".repeat(64) },
				{ check_run_id: "212" },
			)
		).status,
	).toBe(403);
	for (const altered of [
		{
			...final,
			query: {
				...request,
				plan: { ...plan, approvalReasons: ["another-approval"] },
			},
		},
		{ ...final, query: { ...request, planSha256: "f".repeat(64) } },
		{
			...final,
			projection: { ...final.projection, requestSha256: "c".repeat(64) },
		},
	]) {
		const wrong = await asApply(altered);
		await nativeEvidence(
			"apply",
			true,
			planSha256,
			undefined,
			wrong.finalPlanArchive,
		);
		expect((await call(wrong, { check_run_id: "212" })).status).toBe(403);
	}
	for (const wrong of await Promise.all([
		asApply(final, "different.json"),
		asApply(final, undefined, true),
		asApply({ ...final, extra: "x".repeat(sessionRecoveryMaximumPlanBytesV1) }),
	])) {
		await nativeEvidence(
			"apply",
			true,
			planSha256,
			undefined,
			wrong.finalPlanArchive,
		);
		expect((await call(wrong, { check_run_id: "212" })).status).toBe(403);
	}
	const changedConclusion = await asApply({
		...final,
		projection: {
			...final.projection,
			bindings: [{ ...binding, allocation: "present", writer: "unknown" }],
		},
	});
	await nativeEvidence(
		"apply",
		true,
		planSha256,
		undefined,
		changedConclusion.finalPlanArchive,
	);
	expect((await call(changedConclusion, { check_run_id: "212" })).status).toBe(
		503,
	);
}, 15_000);

it("rejects a natively registered and signed plan outside the installed target or approval scope", async () => {
	await install();
	for (const altered of [
		{ ...plan, target: { ...plan.target, sourceSha: "0".repeat(40) } },
		{ ...plan, approvalReasons: ["rollback", "unrelated-approval"] },
	]) {
		const registered = hash(JSON.stringify(altered));
		const registeredQuery = {
			...request,
			plan: altered,
			planSha256: registered,
		};
		await nativeEvidence(
			"plan",
			false,
			registered,
			undefined,
			undefined,
			registeredQuery,
		);
		expect((await call(registeredQuery)).status).toBe(403);
	}
});

it("reads the deployment-pinned installation material and leaves writer unknown without a live fence", async () => {
	const {
		observedAt: _observedAt,
		configurationSha256: _configurationSha256,
		...installation
	} = baseReadback();
	const material = JSON.stringify({ schemaVersion: 1, ...installation });
	const writerFenceSha256 = "d".repeat(64);
	const file = join(directory, "session-compute-recovery.json");
	const configurationModule = pathToFileURL(
		join(directory, "configuration.mjs"),
	).href;
	deployedReader = bindSessionComputeRecoveryDeploymentV1(configurationModule, {
		installationSha256: hash(material),
	});
	try {
		await rm(file, { force: true });
		expect((await call()).status).toBe(503);
		await writeFile(file, material);
		expect(await states()).toEqual(["absent", "unknown"]);
		await writeFile(
			file,
			JSON.stringify({ ...JSON.parse(material), writerFenceSha256 }),
		);
		expect((await call()).status).toBe(503);

		const forgedMaterial = JSON.stringify({
			...JSON.parse(material),
			writerFenceSha256,
		});
		deployedReader = bindSessionComputeRecoveryDeploymentV1(
			configurationModule,
			{
				installationSha256: hash(forgedMaterial),
			},
		);
		expect((await call()).status).toBe(503);
	} finally {
		deployedReader = undefined;
	}
});

async function applyAtNativeHandoff(
	query: SessionRecoveryRequestV1,
	projection: ReturnType<typeof SessionRecoveryProjectionV1Schema.parse>,
	freshReadback: () => SessionRecoveryWriterReadbackV1,
	ranCandidate = false,
) {
	const planned = sessionRecoveryPlanArtifactV1(query, projection);
	const archive = new ZipFile();
	const content = buffer(archive.outputStream);
	archive.addBuffer(Buffer.from(planned.body), planned.entry);
	archive.end();
	const bytes = await content;
	const planCompletedAt =
		Math.floor(Date.parse(projection.observedAt) / 1_000) * 1_000;
	const planCompleted = new Date(planCompletedAt).toISOString();
	const applyStart = planCompletedAt + 1_000;
	const signal = AbortSignal.timeout(2_000);
	let writerReadback: SessionRecoveryWriterReadbackV1;
	// A timer can fire before the recorded Apply second. Check the sample itself.
	for (;;) {
		writerReadback = freshReadback();
		const remaining = applyStart - Date.parse(writerReadback.observedAt);
		if (remaining <= 0) break;
		await delay(remaining, undefined, { signal });
	}
	const finalPlanArchive = bytes.toString("base64");
	const apply = SessionRecoveryRequestV1Schema.parse({
		...query,
		phase: "apply",
		writerReadback,
		finalPlanSha256: hash(bytes),
		finalPlanArchive,
	});
	const native = await nativeEvidence(
		"apply",
		query.plan.approvalReasons.length > 0,
		query.planSha256,
		writerReadback,
		finalPlanArchive,
		query,
		{
			applyStarted: new Date(applyStart).toISOString().replace(".000Z", "Z"),
			planCompleted,
			ranCandidate,
		},
	);
	return { apply, writerReadback, ...native };
}

it("uses native current and rolling writer readback with an independently installed configuration catalogue", async () => {
	const api = { component: "platform-api" as const, sha256: "a".repeat(64) };
	const worker = {
		component: "platform-worker" as const,
		sha256: "b".repeat(64),
	};
	const rollingWorker = {
		component: "platform-worker" as const,
		sha256: "c".repeat(64),
	};
	const apiConfig = sessionRecoveryEffectiveConfigurationSha256V1({
		component: "platform-api",
		reserveSha256: null,
	});
	const workerConfig = sessionRecoveryEffectiveConfigurationSha256V1({
		component: "platform-worker",
		reserveSha256: null,
		selectedResourceHash: "a".repeat(64),
		agentCompute: "eci",
		profiles: [],
		templateBindings: [],
	});
	const rollingConfig = sessionRecoveryEffectiveConfigurationSha256V1({
		component: "platform-worker",
		reserveSha256: null,
		selectedResourceHash: binding.resourceConfigurationHash,
		agentCompute: "eci",
		profiles: [],
		templateBindings: [],
	});
	const proof = {
		capabilityObservedThrough: "2026-01-01T00:00:00.000Z",
		replicaSets: [api, worker, rollingWorker].map(({ component }) => ({
			component,
			uid: randomUUID(),
		})),
	};
	const pods = [api, worker, rollingWorker].map((entry, index) => ({
		...entry,
		uid: randomUUID(),
		adoptedReplicaSetUid: proof.replicaSets[index]!.uid,
	}));
	const accepting = () => ({ accepting: true, continuing: true });
	let apiRequestInFlight = false;
	const start = (index: number, configurationSha256: string) => {
		const pod = pods[index]!;
		const source = { podUid: pod.uid, configurationSha256 };
		return startSessionRecoveryWriterObservationV1(
			sql,
			pod.component === "platform-api"
				? { ...source, component: pod.component }
				: { ...source, component: pod.component, leaseOwner: randomUUID() },
			pod.component === "platform-api"
				? () => ({ accepting: true, continuing: apiRequestInFlight })
				: accepting,
		);
	};
	const expected = {
		adoption: proof,
		target: [api, worker],
		atomicPeer: [api, worker],
		configurations: [
			{
				...api,
				admissions: [],
				possibleAdmissions: [],
				processConfigurationSha256: apiConfig,
			},
			{
				...worker,
				admissions: [],
				possibleAdmissions: [],
				processConfigurationSha256: workerConfig,
			},
			{
				...rollingWorker,
				admissions: [binding],
				possibleAdmissions: [binding],
				processConfigurationSha256: rollingConfig,
			},
		],
	};
	const installWriters = () =>
		install({
			scopes: baseReadback().scopes.map((scope) => ({
				...scope,
				writers: expected,
			})),
		});
	await installWriters();
	const readback = (
		live: SessionRecoveryWriterReadbackV1["live"],
		observedAt = new Date().toISOString(),
	): SessionRecoveryWriterReadbackV1 =>
		SessionRecoveryWriterReadbackV1Schema.parse({
			observedAt,
			boundarySha256: "f".repeat(64),
			clusterUid: plan.clusterUid,
			namespaceUid: plan.namespaceUid,
			deployed: plan.deployed,
			live,
			adoption: proof,
			pods: live.map((entry) => ({
				...pods.find((pod) => pod.sha256 === entry.sha256)!,
				...entry,
			})),
			target: expected.target,
			atomicPeer: expected.atomicPeer,
		});
	const observers = [start(0, apiConfig), start(1, workerConfig)];
	try {
		let writerReadback = readback([api, worker]);
		expect((await call({ ...request, writerReadback })).status).toBe(403);
		const planQuery = SessionRecoveryRequestV1Schema.parse({
			...request,
			writerReadback,
		});
		const nativePlan = await nativeEvidence(
			"plan",
			false,
			planSha256,
			writerReadback,
			undefined,
			planQuery,
		);
		const first = await call(planQuery);
		expect(first.status).toBe(200);
		const idle = SessionRecoveryProjectionV1Schema.parse(await first.json());
		expect(idle.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "absent",
		});
		const [planJob] = nativePlan.jobs;
		if (!planJob) throw new Error("Missing Plan phase job");
		await writeNativeCollection("jobs", [
			...nativePlan.jobs,
			{
				...planJob,
				id: 999,
				name: "Concurrent with Plan",
				started_at: writerReadback.observedAt,
			},
		]);
		expect((await call(planQuery)).status).toBe(403);

		const lastMillisecondOfPlan = new Date(idle.observedAt);
		lastMillisecondOfPlan.setUTCMilliseconds(999);
		// Simulate the first writer sample arriving a millisecond before Apply.
		let earlyObservation: string | undefined =
			lastMillisecondOfPlan.toISOString();
		const sameSecond = await applyAtNativeHandoff(planQuery, idle, () => {
			const value = readback([api, worker], earlyObservation);
			earlyObservation = undefined;
			return value;
		});
		const applyClaims = { check_run_id: "212" };
		const applied = await call(sameSecond.apply, applyClaims);
		expect(applied.status, await applied.text()).toBe(200);
		const handoffAt = sameSecond.jobs.find(
			({ name }) => name === "Apply",
		)?.started_at;
		if (!handoffAt) throw new Error("Missing Apply handoff fixture");
		await writeNativeCollection(
			"jobs",
			sameSecond.jobs.map((row) =>
				row.name === "Plan" ? { ...row, completed_at: handoffAt } : row,
			),
		);
		for (const atHandoff of [[202], [201, 202]]) {
			await writeNativeCollection(
				"artifacts",
				sameSecond.artifacts.map((artifact) =>
					atHandoff.includes(artifact.id)
						? { ...artifact, created_at: handoffAt }
						: artifact,
				),
			);
			expect(
				(await call(sameSecond.apply, applyClaims)).status,
				"Plan registrations at the approved writer readback handoff",
			).toBe(200);
		}
		await writeNativeCollection("artifacts", sameSecond.artifacts);
		const candidate = sameSecond.jobs.find(({ name }) => name === "candidate");
		if (!candidate || !candidate.completed_at)
			throw new Error("Missing candidate handoff fixture");
		const previousSecond = (at: string) =>
			new Date(Date.parse(at) - 1_000).toISOString().replace(".000Z", "Z");
		const skippedCandidate = {
			...candidate,
			completed_at: previousSecond(candidate.completed_at),
		};
		await writeNativeCollection(
			"jobs",
			sameSecond.jobs.map((row) =>
				row.id === candidate.id ? skippedCandidate : row,
			),
		);
		const afterSkippedCandidate = await call(sameSecond.apply, applyClaims);
		expect(afterSkippedCandidate.status, "Skipped candidate before Apply").toBe(
			200,
		);
		const late = new Date(
			Date.parse(candidate.completed_at) + 1_000,
		).toISOString();
		for (const jobs of [
			[...sameSecond.jobs, { ...candidate, id: 999, name: "Unrelated job" }],
			[
				...sameSecond.jobs,
				{ ...skippedCandidate, id: 999, name: "Unrelated skipped job" },
			],
			sameSecond.jobs.map((row) =>
				row.name === "Approve"
					? { ...row, completed_at: skippedCandidate.completed_at }
					: row,
			),
			[
				...sameSecond.jobs,
				{
					...candidate,
					id: 999,
					name: "Concurrent job",
					status: "in_progress",
					conclusion: null,
					completed_at: null,
				},
			],
			[
				...sameSecond.jobs,
				{
					...candidate,
					id: 999,
					name: "Concurrent job without a start time",
					status: "in_progress",
					conclusion: null,
					started_at: null,
					completed_at: null,
				},
			],
			sameSecond.jobs.map((row) =>
				row.id === candidate.id ? { ...row, completed_at: late } : row,
			),
			sameSecond.jobs.map((row) =>
				row.id === candidate.id ? { ...row, run_attempt: 2 } : row,
			),
		]) {
			await writeNativeCollection("jobs", jobs);
			expect((await call(sameSecond.apply, applyClaims)).status).toBe(403);
		}
		await writeNativeCollection("jobs", sameSecond.jobs);
		const workflow = ".github/workflows/deploy-production.yml";
		const trustedWorkflow = await readFile(
			new URL(`../../../${workflow}`, import.meta.url),
			"utf8",
		);
		const withoutCandidate = trustedWorkflow.replace(
			"needs: [plan, candidate, approve]",
			"needs: [plan, approve]",
		);
		expect(withoutCandidate).not.toBe(trustedWorkflow);
		workflowOverrides.set(workflow, Buffer.from(withoutCandidate));
		try {
			expect((await call(sameSecond.apply, applyClaims)).status).toBe(403);
		} finally {
			workflowOverrides.delete(workflow);
		}
		for (const artifacts of [
			sameSecond.artifacts.map((artifact) =>
				artifact.id === 203
					? { ...artifact, workflow_run: { ...artifact.workflow_run, id: 999 } }
					: artifact,
			),
			sameSecond.artifacts.map((artifact) =>
				artifact.id === 203
					? {
							...artifact,
							name: artifact.name.replace("-writer-apply-", "-writer-plan-"),
						}
					: artifact,
			),
			sameSecond.artifacts.map((artifact) =>
				artifact.id === 202
					? { ...artifact, workflow_run: { ...artifact.workflow_run, id: 999 } }
					: artifact,
			),
		]) {
			await writeNativeCollection("artifacts", artifacts);
			expect((await call(sameSecond.apply, applyClaims)).status).toBe(403);
		}

		const deployPlan = SessionRecoveryPlanV1Schema.parse({
			...plan,
			command: "deploy",
			approvalReasons: [],
		});
		await install({
			scopes: [
				...baseReadback().scopes.map((scope) => ({
					...scope,
					writers: expected,
				})),
				{
					command: deployPlan.command,
					target: deployPlan.target,
					bindings: deployPlan.bindings,
					approvalReasons: deployPlan.approvalReasons,
					writers: expected,
				},
			],
		});
		const deployReadback = readback([api, worker]);
		const deployQuery = SessionRecoveryRequestV1Schema.parse({
			...request,
			plan: deployPlan,
			planSha256: hash(JSON.stringify(deployPlan)),
			writerReadback: deployReadback,
		});
		await nativeEvidence(
			"plan",
			false,
			deployQuery.planSha256,
			deployReadback,
			undefined,
			deployQuery,
		);
		const deployProjection = await call(deployQuery);
		expect(deployProjection.status).toBe(200);
		const deployment = await applyAtNativeHandoff(
			deployQuery,
			SessionRecoveryProjectionV1Schema.parse(await deployProjection.json()),
			() => readback([api, worker]),
			true,
		);
		const approve = deployment.jobs.find(({ name }) => name === "Approve");
		if (!approve?.completed_at || approve.conclusion !== "skipped")
			throw new Error("Missing skipped approval fixture");
		const skippedApprovalAt = previousSecond(approve.completed_at);
		await writeNativeCollection(
			"jobs",
			deployment.jobs.map((row) => {
				if (row.id === approve.id)
					return { ...row, completed_at: skippedApprovalAt };
				if (row.name === "candidate / candidate")
					return {
						...row,
						started_at: skippedApprovalAt,
						completed_at: skippedApprovalAt,
					};
				return row;
			}),
		);
		const throughTls = await readRecoveryOverTls(
			deployment.apply,
			pods[0]!.uid,
			deployment.writerReadback,
		);
		expect(throughTls.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "absent",
		});
		const reusableWorkflow = ".github/workflows/release-admission.yml";
		const reusable = await readFile(
			new URL(`../../../${reusableWorkflow}`, import.meta.url),
			"utf8",
		);
		const unrelatedLeaf = reusable.replace("  candidate:", "  unrelated:");
		expect(unrelatedLeaf).not.toBe(reusable);
		workflowOverrides.set(reusableWorkflow, Buffer.from(unrelatedLeaf));
		try {
			expect((await call(deployment.apply, applyClaims)).status).toBe(403);
		} finally {
			workflowOverrides.delete(reusableWorkflow);
		}
		await installWriters();
		writerReadback = readback([api, worker]);
		await nativeEvidence("plan", false, planSha256, writerReadback);
		apiRequestInFlight = true;
		const withRequest = await readRecoveryOverTls(
			{ ...request, writerReadback },
			pods[0]!.uid,
			writerReadback,
		);
		expect(withRequest.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "absent",
		});
		expect(withRequest.observationSha256).toBe(idle.observationSha256);
		const reserve = randomUUID();
		await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision)
			values ('controlled-reserve-agent', 1, 'controlled-auth')`;
		await sql`insert into platform.session_sandbox_reserves
			(sandbox_id, session_id, agent_id, namespace, profile_digest, profile, status, operations, expires_at, created_at, updated_at)
			values (${reserve}, 'controlled-reserve-session', 'controlled-reserve-agent', 'agent-infra',
				${"8".repeat(64)}, ${sql.json({
					policy: {
						namespace: "agent-infra",
						resourceConfigurationHash: binding.resourceConfigurationHash,
						imageDigest: binding.imageDigest,
					},
				})}, 'retiring', ${sql.json([{ operation: "create", writeCompletion: "pending" }])},
				now() - interval '1 minute', now(), now())`;
		expect(await states({ ...request, writerReadback })).toEqual([
			"absent",
			"unknown",
		]);
		await sql`update platform.session_sandbox_reserves set retired_at = now() where sandbox_id = ${reserve}`;
		expect(await states({ ...request, writerReadback })).toEqual([
			"absent",
			"absent",
		]);
		observers.push(start(2, rollingConfig));
		const rolled = readback([api, worker, rollingWorker]);
		await installWriters();
		await nativeEvidence("plan", false, planSha256, rolled);
		expect(await states({ ...request, writerReadback: rolled })).toEqual([
			"absent",
			"unknown",
		]);
		const unresolved = readback([
			api,
			worker,
			{ ...rollingWorker, complete: false },
		]);
		await nativeEvidence("plan", false, planSha256, unresolved);
		expect(await states({ ...request, writerReadback: unresolved })).toEqual([
			"absent",
			"unknown",
		]);
		await installWriters();
		const timeoutReadback = readback([api, worker, rollingWorker]);
		await nativeEvidence("plan", false, planSha256, timeoutReadback);
		const locked = Promise.withResolvers<void>();
		const releaseLock = Promise.withResolvers<void>();
		const locker = sql.begin(async (tx) => {
			await tx`lock table platform.session_recovery_writer_observations in access exclusive mode`;
			locked.resolve();
			await releaseLock.promise;
		});
		await locked.promise;
		try {
			const started = performance.now();
			expect(
				(await call({ ...request, writerReadback: timeoutReadback })).status,
			).toBe(503);
			expect(performance.now() - started).toBeLessThan(10_000);
		} finally {
			releaseLock.resolve();
			await locker;
		}
	} finally {
		await Promise.all(observers.map((stop) => stop()));
	}
}, 45_000);

it("reads recoverable and reclaimed allocations and treats claims without writer authority as unknown", async () => {
	await install();
	const id = "controlled-stopped-session";
	const sandbox = randomUUID();
	const policy = {
		namespace: "agent-infra",
		resourceConfigurationHash: binding.resourceConfigurationHash,
		imageDigest: binding.imageDigest,
		configurationRevision: 1,
		workloadRevision: 1,
		managementFence: 1,
	};
	await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision)
		values ('controlled-agent', 1, 'controlled-auth')`;
	await sql`insert into platform.conversations (id, agent_id, actor_id, principal_type, channel_id,
		status, session_generation, authorization_revision, last_conversation_cursor, created_at, updated_at)
		values (${id}, 'controlled-agent', 'controlled-actor', 'user', 'web', 'ready', 1, 'controlled-auth', 0, now(), now())`;
	await sql`insert into platform.session_sandbox_allocations (sandbox_id, conversation_id, agent_id,
		actor_id, principal_type, channel_id, session_generation, resource_name, workspace_scope, status,
		created_at, updated_at, resource_fence, desired_state, resource_policy)
		values (${sandbox}, ${id}, 'controlled-agent', 'controlled-actor', 'user', 'web', 1,
		${`sandbox-${sandbox}`}, ${sandbox}, 'stopped', now(), now(), 3, 'stopped', ${sql.json(policy)})`;
	expect(await states()).toEqual(["present", "unknown"]);
	const item = "controlled-prepare";
	await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
		values (${item}, 'conversation', ${id}, 'conversation.sandbox.reconcile.v1',
		'{"sessionGeneration":1}', 'controlled-trace', 'controlled-request')`;
	expect(await states()).toEqual(["present", "unknown"]);
	await sql`update platform.outbox_items set status = 'processing', lease_owner = 'old-worker',
		lease_expires_at = now() + interval '1 minute', delivery_fence = 1 where id = ${item}`;
	expect(await states()).toEqual(["present", "unknown"]);
	await sql`update platform.outbox_items set payload = ${sql.json({
		schemaVersion: 1,
		conversationId: id,
		sessionGeneration: 1,
	})} where id = ${item}`;
	expect(await states()).toEqual(["present", "unknown"]);
	await install({
		history: [
			...baseReadback().history,
			{ ...historical(), sourceSha: plan.deployed.sourceSha },
		],
	});
	expect(await states()).toEqual(["unknown", "unknown"]);
	await install();
	await sql`update platform.session_sandbox_allocations set resource_policy = null where sandbox_id = ${sandbox}`;
	expect(await states()).toEqual(["unknown", "unknown"]);
	await sql`update platform.session_sandbox_allocations set session_generation = 2,
		resource_fence = 4, resource_policy = ${sql.json({
			...policy,
			resourceConfigurationHash: "a".repeat(64),
		})} where sandbox_id = ${sandbox}`;
	await sql`update platform.outbox_items set status = 'failed', lease_owner = null,
		lease_expires_at = null, payload = ${sql.json({
			sessionGeneration: 1,
			sourceSnapshot: {
				sandbox: { sandboxId: sandbox, sessionId: id, generation: 1 },
				resourceFence: 3,
				policy,
			},
		})} where id = ${item}`;
	expect(await states()).toEqual(["present", "unknown"]);
	await sql`update platform.conversations set status = 'unavailable', session_generation = 2 where id = ${id}`;
	await sql`update platform.session_sandbox_allocations set status = 'unavailable' where sandbox_id = ${sandbox}`;
	expect(await states()).toEqual(["present", "unknown"]);
	const details = {
		sessionId: id,
		sandboxId: sandbox,
		agentId: "controlled-agent",
		sessionGeneration: 2,
		resourceFence: 4,
		namespace: "agent-infra",
		name: `sandbox-${sandbox}`,
		uid: randomUUID(),
		resourceVersion: "15",
		deploymentOwner: "controlled-owner",
		chargeApplicable: false,
	};
	for (const phase of ["started", "completed"]) {
		await sql`insert into platform.audit_events
			(id, target_id, target_type, agent_id, actor_id, actor_type, outcome, action, trace_id, request_id, occurred_at, details)
			values (${randomUUID()}, ${id}, 'conversation', 'controlled-agent', 'controlled-owner', 'system',
				'succeeded', ${`conversation.workspace.reclamation.${phase}`}, 'reclaim', 'reclaim', now(), ${sql.json(details)})`;
	}
	expect(await states()).toEqual(["absent", "unknown"]);
	await install({ observedAt: "2020-01-01T00:00:00.000Z" });
	expect((await call()).status).toBe(503);
});

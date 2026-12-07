import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type SessionRecoveryInstallationV1,
	SessionRecoveryPlanV1Schema,
	SessionRecoveryProjectionV1Schema,
	type SessionRecoveryRequestV1,
	type SessionRecoveryWriterReadbackV1,
	sessionComputeRecoveryAudienceV1,
	sessionComputeRecoveryPathV1,
	sessionRecoveryWriterArtifactNameV1,
} from "@agent-infra/contracts/pilot";
import { migratePlatformDatabase } from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import {
	createSessionComputeRecoveryAppV1,
	type SessionComputeRecoveryDeploymentV1,
} from "./session-compute-recovery.js";
import { bindSessionComputeRecoveryDeploymentV1 } from "./session-compute-recovery-deployment.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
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
const request: SessionRecoveryRequestV1 = {
	schemaVersion: 1,
	phase: "plan",
	plan,
	planSha256,
};
const finalPlanSha256 = "9".repeat(64);
const apply: SessionRecoveryRequestV1 = {
	...request,
	phase: "apply",
	finalPlanSha256,
};
const future = () => new Date(Date.now() + 60_000).toISOString();
const historical = () => ({
	...binding,
	releaseReceiptSha256: "b".repeat(64),
	capacityEvidenceSha256: "c".repeat(64),
	capacityExpiresAt: future(),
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

beforeAll(async () => {
	db = await startPostgresTestDatabase("session-recovery-http");
	await migratePlatformDatabase({ databaseUrl: db.databaseUrl });
	sql = postgres(db.databaseUrl);
	directory = await mkdtemp(join(tmpdir(), "session-recovery-readback-"));
	const keys = await generateKeyPair("RS256");
	key = keys.privateKey;
	const mounted = createSessionComputeRecoveryAppV1(
		db.databaseUrl,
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
	const listener = serve(
		{ fetch: mounted.app.fetch, port: 0, hostname: "127.0.0.1" },
		({ port }) => listening.resolve(port),
	);
	listener.once("error", listening.reject);
	close = async () => {
		await new Promise<void>((resolve, reject) =>
			listener.close((error) => (error ? reject(error) : resolve())),
		);
		await mounted.close();
	};
	location = `http://127.0.0.1:${await listening.promise}${sessionComputeRecoveryPathV1}`;
	await nativeEvidence("plan");
}, 60_000);

afterAll(async () => {
	await close?.();
	await sql?.end();
	await db?.stop();
	if (directory) await rm(directory, { recursive: true, force: true });
});

async function nativeEvidence(
	phase: "plan" | "apply",
	approved = false,
	registeredPlanSha256 = planSha256,
	writerReadback?: SessionRecoveryWriterReadbackV1,
) {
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
		display_title: "workflow_dispatch | deploy-production | rollback",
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
		started_at:
			name === "Plan" ? "2026-01-02T00:00:00Z" : "2026-01-02T00:01:00Z",
		completed_at: status === "completed" ? "2026-01-02T00:00:30Z" : null,
		steps: name === "Approve" ? [{ name: "Record approval", conclusion }] : [],
	});
	const jobs =
		phase === "plan"
			? [job(211, "Plan", "in_progress", null)]
			: [
					job(211, "Plan", "completed", "success"),
					job(212, "Apply", "in_progress", null),
					job(213, "Approve", "completed", approved ? "success" : "skipped"),
				];
	const artifact = {
		id: 201,
		name: `session-recovery-query-1-${registeredPlanSha256}`,
		digest: `sha256:${finalPlanSha256}`,
		expired: false,
		created_at: "2026-01-02T00:00:20Z",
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
			created_at: "2026-01-02T00:00:29Z",
		});
	await Promise.all([
		writeFile(join(directory, "run.json"), JSON.stringify(run)),
		writeFile(
			join(directory, "jobs.json"),
			JSON.stringify({ total_count: jobs.length, jobs }),
		),
		writeFile(
			join(directory, "artifacts.json"),
			JSON.stringify({ total_count: artifacts.length, artifacts }),
		),
	]);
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
	const token = await new SignJWT({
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
		aud: sessionComputeRecoveryAudienceV1(hash(tokenBody ?? body)),
		sub: subject,
		...claims,
	})
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer("https://token.actions.githubusercontent.com")
		.setIssuedAt()
		.setNotBefore("0s")
		.setExpirationTime("60s")
		.sign(key);
	return fetch(location, {
		method: "POST",
		body,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
	});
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
	]);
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
	expect((await call(apply)).status).toBe(403);
	await nativeEvidence("apply");
	expect((await call(apply, { check_run_id: "212" })).status).toBe(403);
	await nativeEvidence("apply", true);
	expect((await call(apply, { check_run_id: "212" })).status).toBe(200);
	expect(
		(
			await call(
				{ ...apply, finalPlanSha256: "0".repeat(64) },
				{ check_run_id: "212" },
			)
		).status,
	).toBe(403);
	await nativeEvidence("plan");
	await install({ clusterUid: randomUUID() });
	expect((await call()).status).toBe(403);
});

it("rejects a natively registered and signed plan outside the installed target or approval scope", async () => {
	await install();
	for (const altered of [
		{ ...plan, target: { ...plan.target, sourceSha: "0".repeat(40) } },
		{ ...plan, approvalReasons: ["rollback", "unrelated-approval"] },
	]) {
		const registered = hash(JSON.stringify(altered));
		await nativeEvidence("plan", false, registered);
		expect(
			(await call({ ...request, plan: altered, planSha256: registered }))
				.status,
		).toBe(403);
	}
	await nativeEvidence("plan");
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
	const expected = {
		target: [api, worker],
		atomicPeer: [api, worker],
		configurations: [
			{ ...api, admissions: [] },
			{ ...worker, admissions: [] },
			{ ...rollingWorker, admissions: [binding] },
		],
	};
	await install({
		scopes: baseReadback().scopes.map((scope) => ({
			...scope,
			writers: expected,
		})),
	});
	const readback = (
		live: SessionRecoveryWriterReadbackV1["live"],
	): SessionRecoveryWriterReadbackV1 => ({
		observedAt: new Date().toISOString(),
		boundarySha256: "f".repeat(64),
		clusterUid: plan.clusterUid,
		namespaceUid: plan.namespaceUid,
		deployed: plan.deployed,
		live,
		target: expected.target,
		atomicPeer: expected.atomicPeer,
	});
	const writerReadback = readback([api, worker]);
	expect((await call({ ...request, writerReadback })).status).toBe(403);
	await nativeEvidence("plan", false, planSha256, writerReadback);
	expect(await states({ ...request, writerReadback })).toEqual([
		"absent",
		"absent",
	]);
	const rolled = readback([api, worker, rollingWorker]);
	await nativeEvidence("plan", false, planSha256, rolled);
	expect(await states({ ...request, writerReadback: rolled })).toEqual([
		"absent",
		"present",
	]);
	const unresolved = readback([
		api,
		worker,
		{ ...rollingWorker, sha256: "0".repeat(64) },
	]);
	await nativeEvidence("plan", false, planSha256, unresolved);
	expect(await states({ ...request, writerReadback: unresolved })).toEqual([
		"absent",
		"unknown",
	]);
	await nativeEvidence("plan");
});

it("reads stopped allocations and live fences from PostgreSQL and resolves only their original source", async () => {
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
	expect(await states()).toEqual(["present", "present"]);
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
	await install({ observedAt: "2020-01-01T00:00:00.000Z" });
	expect((await call()).status).toBe(503);
});

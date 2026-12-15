import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	networkMountsPlanProcessPrefixV1,
	ordinaryReadbackPlanNameV1,
	ordinaryReadbackScopeNameV1,
} from "@agent-infra/contracts/pilot";
import { serve } from "@hono/node-server";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createOrdinaryProductionReadbackApp,
	ordinaryProductionReadbackPath,
} from "./ordinary-production-readback.js";
import { verifyOrdinaryNativeBinding } from "./ordinary-production-readback-github.js";

it.each(["lightweight", "annotated"])(
	"binds a %s published tag to the native running production job",
	async (kind) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const dispatchSha = "a".repeat(40);
		const selected = "b".repeat(40);
		const firstTag = "e".repeat(40);
		const secondTag = "f".repeat(40);
		let annotatedTarget = { type: "commit", sha: selected };
		const start = new Date(Date.now() - 20_000).toISOString();
		const finishedPlan = new Date(Date.now() - 10_000).toISOString();
		let activePhase: "plan" | "apply" = "plan";
		const scope = {
			run: "4001",
			attempt: "1",
			phase: "plan" as const,
			purpose: "gate" as const,
			dispatchSha,
			registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			target: {
				namespace: "agent-infra",
				release: "agent-infra",
				namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
				revision: 12,
				manifestRevision: 10,
				sourceSha: "c".repeat(40),
			},
			candidate: {
				version: "v1.2.3",
				sourceSha: selected,
				renderSha256: "f".repeat(64),
			},
		};
		const repo = { id: 1316991471 };
		const nativeArtifact = (name: string, createdAt: string) => ({
			id: 5432,
			name,
			created_at: createdAt,
			expired: false,
			size_in_bytes: 234,
			digest: `sha256:${"1".repeat(64)}`,
			workflow_run: {
				id: 4001,
				head_sha: dispatchSha,
				head_branch: "main",
				repository_id: repo.id,
				head_repository_id: repo.id,
			},
		});
		const currentPlan = nativeArtifact(
			await ordinaryReadbackScopeNameV1(scope),
			new Date().toISOString(),
		);
		const originalSelection = nativeArtifact(
			await ordinaryReadbackPlanNameV1(scope),
			start,
		);
		let artifacts = [currentPlan, originalSelection];
		let artifactOverride: typeof fetch | undefined;
		let unlistedJobs = 0;
		const metadata = vi.fn<typeof fetch>(async (input, init) => {
			const url = new URL(String(input));
			const resource = url.pathname.split("/agent-infra/")[1];
			switch (resource) {
				case "actions/runs/4001/attempts/1":
					return Response.json({
						id: 4001,
						run_attempt: 1,
						head_sha: dispatchSha,
						head_branch: "main",
						path: ".github/workflows/deploy-production.yml",
						repository: repo,
						head_repository: repo,
						status: "in_progress",
						event: "workflow_dispatch",
						display_title: "workflow_dispatch | deploy-production | deploy",
					});
				case "actions/runs/4001/attempts/1/jobs": {
					const current = {
						id: 8002,
						run_id: 4001,
						run_attempt: 1,
						head_sha: dispatchSha,
						status: "in_progress",
						name: activePhase === "plan" ? "Plan" : "Apply",
						started_at: activePhase === "plan" ? start : finishedPlan,
						completed_at: null,
						conclusion: null,
					};
					const jobs =
						activePhase === "plan"
							? [current]
							: [
									current,
									{
										id: 8001,
										run_id: 4001,
										run_attempt: 1,
										head_sha: dispatchSha,
										status: "completed",
										name: "Plan",
										started_at: start,
										completed_at: finishedPlan,
										conclusion: "success",
									},
								];
					return Response.json({
						total_count: jobs.length + unlistedJobs,
						jobs,
					});
				}
				case "actions/runs/4001/artifacts":
					if (artifactOverride) return artifactOverride(input, init);
					return Response.json({ total_count: artifacts.length, artifacts });
				case "git/ref/tags/v1.2.3":
					return Response.json({
						ref: "refs/tags/v1.2.3",
						object:
							kind === "lightweight"
								? { type: "commit", sha: selected }
								: { type: "tag", sha: firstTag },
					});
				case `git/tags/${firstTag}`:
					return Response.json({
						sha: firstTag,
						object: { type: "tag", sha: secondTag },
					});
				case `git/tags/${secondTag}`:
					return Response.json({ sha: secondTag, object: annotatedTarget });
				case "actions/workflows/publish-images.yml/runs":
					return Response.json({
						workflow_runs: [
							{
								head_sha: selected,
								head_branch: "v1.2.3",
								event: "push",
								conclusion: "success",
								head_repository: repo,
							},
						],
					});
				default:
					return new Response(null, { status: 404 });
			}
		});
		const check = (
			binding: Omit<typeof scope, "phase"> & { phase: "plan" | "apply" },
			job = "8002",
		) =>
			verifyOrdinaryNativeBinding(
				binding,
				job,
				AbortSignal.timeout(5_000),
				metadata,
			);
		await expect(check(scope)).resolves.toBe(true);
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, renderSha256: "9".repeat(64) },
			}),
		).resolves.toEqual({ reason: "native_scope_mismatch" });
		await expect(
			check({ ...scope, target: { ...scope.target, revision: 13 } }),
		).resolves.toEqual({ reason: "native_scope_mismatch" });
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, sourceSha: scope.target.sourceSha },
			}),
		).resolves.toEqual({ reason: "native_scope_mismatch" });
		await expect(
			check({
				...scope,
				candidate: { ...scope.candidate, sourceSha: "d".repeat(40) },
			}),
		).resolves.toEqual({ reason: "native_scope_mismatch" });
		await expect(check(scope, "8003")).resolves.toEqual({
			reason: "native_run_job_mismatch",
		});
		if (kind === "annotated") {
			annotatedTarget = { type: "tag", sha: firstTag };
			await expect(check(scope)).resolves.toEqual({
				reason: "native_candidate_mismatch",
			});
			annotatedTarget = { type: "commit", sha: dispatchSha };
			await expect(check(scope)).resolves.toEqual({
				reason: "native_candidate_mismatch",
			});
			annotatedTarget = { type: "commit", sha: selected };
		}
		activePhase = "apply";
		const apply = {
			...scope,
			phase: "apply" as const,
			registration: randomUUID(),
		};
		const currentApply = nativeArtifact(
			await ordinaryReadbackScopeNameV1(apply),
			new Date().toISOString(),
		);
		artifacts = [currentApply, originalSelection];
		await expect(check(apply)).resolves.toBe(true);
		artifacts = [currentApply];
		await expect(check(apply)).resolves.toEqual({
			reason: "native_plan_mismatch",
		});
		artifacts = [
			currentApply,
			nativeArtifact(
				await ordinaryReadbackPlanNameV1(scope),
				new Date().toISOString(),
			),
		];
		await expect(check(apply)).resolves.toEqual({
			reason: "native_plan_mismatch",
		});
		if (kind === "annotated") return;

		// Two independent API processes behind the fixed TLS service share native
		// metadata and signing keys while keeping separate replay/challenge state.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => {
			warn.mockRestore();
		});
		const { privateKey, publicKey } = await generateKeyPair("RS256");
		const {
			revision: _revision,
			manifestRevision: _manifestRevision,
			...installation
		} = scope.target;
		const apiUids: string[] = [randomUUID(), randomUUID()];
		const createReplica = (apiPodUid: string) =>
			createOrdinaryProductionReadbackApp(
				() => ({ ...installation, apiPodUid, workerReplicas: 1 }),
				{
					keys: async () => publicKey,
					verifyNativeBinding: (binding, job, signal) =>
						verifyOrdinaryNativeBinding(binding, job, signal, metadata),
					readPlatform: async () => ({
						migrationTime: 10,
						activeExecutions: 0,
					}),
					readDirectory: async () => 20,
					readWorkers: async () => [],
				},
			);
		const replicas = apiUids.map(createReplica);
		onTestFinished(async () => {
			await Promise.all(replicas.map((replica) => replica.close()));
		});
		const directory = await mkdtemp(join(tmpdir(), "ordinary-native-tls-"));
		onTestFinished(() => rm(directory, { recursive: true, force: true }));
		const keyPath = join(directory, "key.pem");
		const certPath = join(directory, "cert.pem");
		const domain = "agent-infra-template-publication.agent-infra.svc";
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
				`/CN=${domain}`,
				"-addext",
				`subjectAltName=DNS:${domain}`,
				"-keyout",
				keyPath,
				"-out",
				certPath,
			],
			{ stdio: "ignore" },
		);
		const [key, cert] = await Promise.all([
			readFile(keyPath),
			readFile(certPath, "utf8"),
		]);
		let discoveries = 0;
		const wrongReplicaServed = new Set<string>();
		// DISCOVER hits both processes; send each first redemption to the other one.
		const server = serve({
			createServer,
			serverOptions: { key, cert },
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (request) => {
				const incoming = new URL(request.url);
				if (incoming.pathname !== "/internal/ops/session-compute-recovery")
					return new Response(null, { status: 404 });
				incoming.pathname = ordinaryProductionReadbackPath;
				const { challenge } = (await request.clone().json()) as {
					challenge?: { apiPodUid: string; nonce: string };
				};
				let index: number;
				if (!challenge) index = discoveries++ % replicas.length;
				else {
					index = apiUids.indexOf(challenge.apiPodUid);
					if (!wrongReplicaServed.has(challenge.nonce)) {
						wrongReplicaServed.add(challenge.nonce);
						index = (index + 1) % replicas.length;
					}
				}
				const replica = replicas[index];
				if (!replica) throw new Error("Missing fixture replica");
				return replica.app.fetch(new Request(incoming, request));
			},
		});
		onTestFinished(() => {
			return new Promise<void>((resolve) => server.close(() => resolve()));
		});
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const { port } = server.address() as AddressInfo;
		type TlsRequest = (
			ca: string,
			body: string,
			token: string,
			signal: AbortSignal,
		) => Promise<string>;
		// The standalone executor TypeScript entry runs under Node's strip-types.
		// Import it at runtime to keep its source out of the App typecheck project.
		const { readOrdinaryProductionReplicas, readOrdinaryProductionTls } =
			await vi.importActual<{
				readOrdinaryProductionReplicas: (
					scope: object,
					uids: readonly string[],
					ca: string,
					signal: AbortSignal,
					tokenFor: (audience: string) => Promise<string>,
					send: TlsRequest,
				) => Promise<Array<{ apiPodUid: string; gate: unknown }>>;
				readOrdinaryProductionTls: (
					...args: [
						...Parameters<TlsRequest>,
						{ port: number; lookup: LookupFunction },
					]
				) => Promise<string>;
			}>("../../../deploy/ack/ordinary-production-readback.ts");
		const send: TlsRequest = (ca, body, token, signal) =>
			readOrdinaryProductionTls(ca, body, token, signal, {
				port,
				lookup(_hostname, options, callback) {
					if (options.all)
						callback(null, [{ address: "127.0.0.1", family: 4 }], 4);
					else callback(null, "127.0.0.1", 4);
				},
			});
		const sentinel = "PRIVATE_5709_SYNTHETIC";
		const tokenFor = (audience: string) =>
			new SignJWT({
				repository: "AgoraIO-Extensions/agent-infra",
				repository_id: "1316991471",
				repository_owner_id: "110235789",
				environment: "production",
				ref: "refs/heads/main",
				ref_type: "branch",
				event_name: "workflow_dispatch",
				runner_environment: "self-hosted",
				workflow_ref:
					"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
				workflow_sha: dispatchSha,
				sha: dispatchSha,
				run_id: scope.run,
				run_attempt: scope.attempt,
				check_run_id: "8002",
				synthetic: sentinel,
			})
				.setProtectedHeader({ alg: "RS256" })
				.setIssuer("https://token.actions.githubusercontent.com")
				.setSubject(
					"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
				)
				.setAudience(audience)
				.setJti(randomUUID())
				.setIssuedAt()
				.setNotBefore("0s")
				.setExpirationTime("2m")
				.sign(privateKey);
		const readGate = (binding: typeof apply | typeof scope, uids = apiUids) =>
			readOrdinaryProductionReplicas(
				{ schemaVersion: 1, ...binding },
				uids,
				cert,
				AbortSignal.timeout(5_000),
				tokenFor,
				send,
			);
		activePhase = "plan";
		artifacts = [currentPlan, originalSelection];
		const nested = { ...apply, registration: randomUUID() };
		for (const binding of [scope, apply, nested]) {
			activePhase = binding.phase;
			const artifact = nativeArtifact(
				await ordinaryReadbackScopeNameV1(binding),
				new Date().toISOString(),
			);
			if (binding.phase === "apply") artifacts.push(artifact);
			const results = await readGate(binding);
			expect(results.map(({ apiPodUid }) => apiPodUid).sort()).toEqual(
				[...apiUids].sort(),
			);
			for (const result of results) {
				expect(result.gate).toEqual({
					platformMigrationTime: 10,
					directoryMigrationTime: 20,
					activeExecutions: 0,
				});
			}
		}
		// Two concurrent replica rejections could produce duplicate log lines.
		// Restrict the fault checks to one replica through the same TLS client.
		const oneReplica = apiUids.slice(0, 1);
		const rejectAtRedeem = async (reason: string, httpStatus?: number) => {
			discoveries = 0;
			warn.mockClear();
			metadata.mockClear();
			await expect(readGate(nested, oneReplica)).rejects.toMatchObject({
				message: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
				stage: "REDEEM_HTTP",
				httpStatus: 403,
			});
			expect(warn.mock.calls).toEqual([
				[
					"ordinary-production-readback rejected",
					{ reason, ...(httpStatus ? { httpStatus } : {}) },
				],
			]);
			expect(metadata).toHaveBeenCalledTimes(3);
		};
		artifactOverride = async () => new Response(sentinel, { status: 403 });
		await rejectAtRedeem("native_metadata_http", 403);
		artifactOverride = async () => new Response(sentinel, { status: 429 });
		await rejectAtRedeem("native_metadata_http", 429);
		artifactOverride = async () =>
			Response.json({
				total_count: artifacts.length + 1,
				artifacts,
				unused: sentinel,
			});
		await rejectAtRedeem("native_metadata_incomplete");
		artifactOverride = undefined;
		unlistedJobs = 1;
		await rejectAtRedeem("native_metadata_incomplete");
		unlistedJobs = 0;
		artifactOverride = async () => Response.json({ total_count: sentinel });
		await rejectAtRedeem("native_metadata_invalid");
		artifactOverride = async () => {
			throw Object.assign(new Error(sentinel), {
				status: 418,
				url: `https://example.test/${sentinel}`,
			});
		};
		await rejectAtRedeem("unknown");

		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const clock = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((delay) => timeout(delay === 4_000 ? 10 : delay));
		try {
			artifactOverride = async (_url, init) =>
				new Promise((_, reject) => {
					const signal = init?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				});
			await rejectAtRedeem("native_metadata_timeout");
		} finally {
			clock.mockRestore();
		}
	},
);

it("authorizes the fixed rollback scope only for its approved native Apply and exact Plan", async () => {
	const repo = { id: 1316991471 };
	const scope = {
		purpose: "network-mounts",
		command: "rollback",
		direction: "rollback",
		dispatchSha: "a".repeat(40),
		executorTree: "b".repeat(40),
		deploymentCommit: "c".repeat(40),
		run: "4001",
		attempt: "1",
		phase: "apply",
		registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
		target: {
			namespace: "agent-infra",
			release: "agent-infra",
			namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			revision: 12,
			manifestRevision: 10,
			sourceSha: "d".repeat(40),
		},
		history: { revision: 13, sha256: "e".repeat(64) },
		recovery: { revision: 9, sha256: "a".repeat(64) },
		liveManifestSha256: "b".repeat(64),
		inventorySha256: "c".repeat(64),
		workerSetSha256: "d".repeat(64),
	} as const;
	const time = (millisecondsAgo: number) =>
		new Date(Date.now() - millisecondsAgo).toISOString();
	const jobs = [
		{
			id: 1,
			name: "Plan",
			status: "completed",
			conclusion: "success",
			started_at: time(30_000),
			completed_at: time(25_000),
		},
		{
			id: 2,
			name: "Approve",
			status: "completed",
			conclusion: "success",
			started_at: time(24_000),
			completed_at: time(23_000),
		},
		{
			id: 3,
			name: "Apply",
			status: "in_progress",
			conclusion: null,
			started_at: time(22_000),
			completed_at: null,
		},
	].map((job) => ({
		...job,
		run_id: 4001,
		run_attempt: 1,
		head_sha: scope.dispatchSha,
	}));
	const artifact = (name: string, createdAt: string) => ({
		name,
		created_at: createdAt,
		expired: false,
		size_in_bytes: 234,
		digest: `sha256:${"1".repeat(64)}`,
		workflow_run: {
			id: 4001,
			head_sha: scope.dispatchSha,
			head_branch: "main",
			repository_id: repo.id,
			head_repository_id: repo.id,
		},
	});
	const plan = artifact(await ordinaryReadbackPlanNameV1(scope), time(28_000));
	const processesSha256 = "f".repeat(64);
	const processPlan = artifact(
		(await networkMountsPlanProcessPrefixV1(scope)) + processesSha256,
		time(27_000),
	);
	let registration = artifact(
		await ordinaryReadbackScopeNameV1(scope),
		time(5_000),
	);
	let command = "rollback";
	const read = vi.fn<typeof fetch>(async (input) => {
		const resource = new URL(String(input)).pathname.split("/agent-infra/")[1];
		if (resource === "actions/runs/4001/attempts/1") {
			return Response.json({
				id: 4001,
				run_attempt: 1,
				head_sha: scope.dispatchSha,
				head_branch: "main",
				path: ".github/workflows/deploy-production.yml",
				repository: repo,
				head_repository: repo,
				status: "in_progress",
				event: "workflow_dispatch",
				display_title: `workflow_dispatch | deploy-production | ${command}`,
			});
		}
		if (resource === "actions/runs/4001/attempts/1/jobs")
			return Response.json({ total_count: jobs.length, jobs });
		if (resource === "actions/runs/4001/artifacts")
			return Response.json({
				total_count: 3,
				artifacts: [plan, processPlan, registration],
			});
		throw new Error("unexpected URL");
	});
	const check = (
		request: Parameters<typeof verifyOrdinaryNativeBinding>[0] = scope,
	) =>
		verifyOrdinaryNativeBinding(request, "3", AbortSignal.timeout(3_000), read);
	await expect(check()).resolves.toEqual({ processesSha256 });
	jobs[1]!.conclusion = "failure";
	await expect(check()).resolves.toEqual({ reason: "native_plan_mismatch" });
	jobs[1]!.conclusion = "success";
	command = "deploy";
	await expect(check()).resolves.toEqual({ reason: "native_run_job_mismatch" });
	command = "rollback";
	const anotherTarget = {
		...scope,
		recovery: { ...scope.recovery, revision: 8 },
	};
	registration = artifact(
		await ordinaryReadbackScopeNameV1(anotherTarget),
		time(5_000),
	);
	await expect(check(anotherTarget)).resolves.toEqual({
		reason: "native_plan_mismatch",
	});
});

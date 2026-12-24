import { timingSafeEqual } from "node:crypto";
import { statfs } from "node:fs/promises";
import {
	discoverRuntimeBrowserCapabilityV1,
	type P3PreflightHostV1,
	type RuntimeBrowserCapabilityAssemblyV1,
	type RuntimeHost,
	RuntimeHostError,
	registeredSessionPodToken,
	runtimeControlRejectionReasonV1,
	runtimeHostErrorDiagnostic,
} from "@agent-infra/agent-runtime";
import {
	workspaceCheckpointHostControlPathV1,
	workspaceCheckpointHostResponseLimitBytesV1,
} from "@agent-infra/contracts/files";
import {
	type ExecutionGrantV1,
	type ExecutorInstanceAdoptionReadV2,
	ExecutorInstanceAdoptionReadV2Schema,
	type ExecutorInstanceAdoptionV2,
	ExecutorInstanceAdoptionV2Schema,
	RuntimeAuthorizationRenewRequestV3Schema,
	RuntimeBrowserHandoffRequestV3Schema,
	RuntimeBrowserSideEffectConfirmationRequestV3Schema,
	RuntimeCapabilitiesRequestV1Schema,
	type RuntimeCapacityEvidenceV1,
	RuntimeEventAckRequestV3Schema,
	RuntimeEventAckRequestV4Schema,
	RuntimeEventPersistRequestV3Schema,
	RuntimeEventReadRequestV4Schema,
	type RuntimeExecutionGrantV2,
	RuntimeGenerationCancelRequestV1Schema,
	RuntimeGenerationCancelRequestV3Schema,
	RuntimeModelDirectoryRequestV1Schema,
	RuntimeNativeCapabilityRequestV3Schema,
	RuntimeNativeCapabilityTransportV4Schema,
	RuntimeNativeCapabilityTransportV5Schema,
	RuntimeNativeCapabilityTransportV6Schema,
	RuntimeNativeMetadataReadRequestV1Schema,
	RuntimeNativeMetadataReadResultV1Schema,
	RuntimeReplayRequestV1Schema,
	RuntimeRestoreExecutionKeyTransportV4Schema,
	RuntimeRestoreExecutionKeyTransportV5Schema,
	RuntimeSkillDirectoryRequestV1Schema,
	RuntimeSkillResourceReadRequestV1Schema,
	RuntimeStatusRequestV1Schema,
	RuntimeStatusRequestV2Schema,
	RuntimeStatusRequestV3Schema,
	RuntimeStopRequestV1Schema,
	type RuntimeStopRequestV3,
	RuntimeStopRequestV3Schema,
	RuntimeSubmitTurnRequestV1Schema,
	RuntimeSubmitTurnRequestV2Schema,
	RuntimeSubmitTurnRequestV3Schema,
	RuntimeSubmitTurnTransportV4Schema,
	RuntimeSupplementRequestV1Schema,
	RuntimeSupplementRequestV3Schema,
	RuntimeSupplementTransportV4Schema,
	runtimeNativeCommandRefusalHeader,
	runtimeNativeCommandRefusalReasonHeader,
	runtimeSkillEvidenceNegotiationPath,
	runtimeSkillEvidenceVersion,
	SessionInstanceEvidenceV1Schema,
	sessionVolumeMountPath,
	sessionVolumePodUidHeader,
	sessionVolumeUsagePath,
	type VerifiedExecutionGrantV1,
	type VerifiedRuntimeExecutionGrantV2,
	WorkloadReadinessRequestV1Schema,
	WorkloadReadinessRequestV2Schema,
	workloadReadinessV2Path,
} from "@agent-infra/contracts/runtime";
import {
	P3PreflightCheckPullRequestV1Schema,
	P3PreflightNonceRequestV1Schema,
	parseP3PreflightJsonV1,
} from "@agent-infra/contracts/runtime/p3-preflight-v1";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
	assertRuntimeConnectionConsumerHeader,
	type RuntimeConnectionConsumerProfile,
} from "./connection-consumer-profile.js";
import { registerRuntimeSafetyEvidenceRoutesV1 } from "./safety-evidence.js";
import { readSessionInstanceBodyV1 } from "./session-instance.js";

export const runtimeHostService = "agent-runtime-host";
const readinessPath = "/internal/runtime/v1/readiness";
const readinessTraceId =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Dedicated preflight V1 entry; only mounted for the p3 preflight Host. */
export const p3PreflightPathsV1 = {
	nonce: "/internal/runtime/p3-preflight/v1/nonce",
	turns: "/internal/runtime/p3-preflight/v1/turns",
	checksNext: "/internal/runtime/p3-preflight/v1/checks/next",
	checksResult: "/internal/runtime/p3-preflight/v1/checks/result",
	records: "/internal/runtime/p3-preflight/v1/records",
} as const;
const p3PreflightBodyLimitV1 = 1_048_576;

/**
 * Read a preflight body incrementally. Raw bytes are counted as they arrive;
 * the stream is cancelled as soon as the count exceeds `limit`, without
 * reading the rest. Decoding happens once over the whole body, so a UTF-8
 * sequence split across chunks is accepted and invalid UTF-8 is refused.
 */
export async function readP3PreflightBodyV1(
	body: ReadableStream<Uint8Array> | null,
	limit: number,
) {
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new Error("P3_PREFLIGHT_BODY_TOO_LARGE");
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(
		Buffer.concat(chunks),
	);
}

interface RuntimeHostAppOptions {
	/** Dedicated #5810 p3 preflight entry (Spec §10.4.1). */
	p3PreflightV1?: P3PreflightHostV1;
	validationPurpose?: "agent-revision" | "template-model";
	capacityEvidence?: RuntimeCapacityEvidenceV1;
	sessionVolumeStatfs?: (
		path: string,
		options: { bigint: true },
	) => Promise<import("node:fs").BigIntStatsFs>;
	sessionInstanceRead?: (
		request: import("@agent-infra/contracts/runtime").SessionInstanceReadRequestV1,
		signal?: AbortSignal,
	) => Promise<
		import("@agent-infra/contracts/runtime").SessionInstanceEvidenceV1
	>;
	executorInstanceRead?: (
		request: ExecutorInstanceAdoptionReadV2,
	) => Promise<ExecutorInstanceAdoptionV2>;
	/** Admitted manifest plus local probe evidence; never selected by a caller. */
	browserCapability?:
		| RuntimeBrowserCapabilityAssemblyV1
		| (() => RuntimeBrowserCapabilityAssemblyV1 | undefined);
	/** Local approved deployment snapshot; transport headers cannot select it. */
	connectionConsumer?: RuntimeConnectionConsumerProfile;
	/** Identity authenticated by this deployment's service token. Never a caller field. */
	runtimeWorkerId?: string;
	verifyGrantV2?: (
		grant: RuntimeExecutionGrantV2,
	) =>
		| VerifiedRuntimeExecutionGrantV2
		| Promise<VerifiedRuntimeExecutionGrantV2>;
	verifyGrantV4?: (request: unknown) => Promise<{
		request: import("@agent-infra/contracts/runtime").RuntimeBusinessRequestV4;
		claims: import("@agent-infra/contracts/runtime").RuntimeBusinessGrantClaimsV4;
	}>;
	verifyRecoveryGrantV4?: (request: unknown) => Promise<{
		request: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyRequestV4;
		claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV4;
	}>;
	verifyGrantV5?: (request: unknown) => Promise<{
		request: import("@agent-infra/contracts/runtime").RuntimeNativeCapabilityRequestV5;
		claims: import("@agent-infra/contracts/runtime").RuntimeBusinessGrantClaimsV4;
	}>;
	verifyGrantV6?: (request: unknown) => Promise<{
		request: import("@agent-infra/contracts/runtime").RuntimeNativeCapabilityRequestV6;
		claims: import("@agent-infra/contracts/runtime").RuntimeBusinessGrantClaimsV6;
	}>;
	verifyRecoveryGrantV5?: (request: unknown) => Promise<{
		request: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyRequestV5;
		claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV5;
	}>;
	/** The transport token authenticates this deployment-provisioned Worker identity. */
	readinessWorkerId?: string;
	readinessWorkerIdV2?: string;
	host: RuntimeHost;
	checkpoint?: Awaited<
		ReturnType<
			typeof import("./workspace-checkpoint.js").openRuntimeWorkspaceCheckpoint
		>
	>;
	/**
	 * Receives one structured line per authorization denial (#1888): its fixed
	 * reason, the route and the trace id, never a Grant, claim or body value.
	 */
	logDiagnostic?: (entry: Record<string, string>) => void;
	serviceToken: string;
	registeredPodUid?: string;
	/**
	 * Safety evidence log of an enabled acceptance window (Spec §18.5.1); absent by default,
	 * in which case no evidence route exists.
	 */
	safetyEvidence?: Pick<
		import("@agent-infra/agent-runtime").RuntimeSafetyEvidenceLogV1,
		"read" | "acknowledge"
	>;
	/**
	 * #4358 I3: deployment-enabled read-only original admission check; absent
	 * by default, in which case its route does not exist.
	 */
	originalAdmissionCheck?: {
		check(input: unknown): Promise<unknown>;
	};
	/** Deployment-owned native metadata proof verification and Driver read. */
	nativeMetadataRead?: (
		request: import("@agent-infra/contracts/runtime").RuntimeNativeMetadataReadRequestV1,
		signal: AbortSignal,
	) => Promise<unknown>;
	verifyGrant: (
		grant: ExecutionGrantV1,
	) => VerifiedExecutionGrantV1 | Promise<VerifiedExecutionGrantV1>;
}

interface Parser<T> {
	safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function parseBody<T>(request: Request, parser: Parser<T>) {
	const value = await request.json().catch(() => undefined);
	const parsed = parser.safeParse(value);
	if (!parsed.success) {
		throw new RuntimeHostError(
			"RUNTIME_REQUEST_INVALID",
			"Runtime request is invalid",
			400,
		);
	}
	return parsed.data;
}

function authorized(header: string | undefined, expectedToken: string) {
	if (!header?.startsWith("Bearer ")) return false;
	const supplied = Buffer.from(header.slice("Bearer ".length));
	const expected = Buffer.from(expectedToken);
	return (
		supplied.length === expected.length && timingSafeEqual(supplied, expected)
	);
}

export function runtimeServiceVerifier(
	options: Pick<RuntimeHostAppOptions, "registeredPodUid" | "serviceToken">,
) {
	const token =
		options.registeredPodUid === undefined
			? options.serviceToken
			: registeredSessionPodToken(
					options.serviceToken,
					options.registeredPodUid,
				);
	return (header: string | undefined) => authorized(header, token);
}

export function createRuntimeHostApp(options: RuntimeHostAppOptions) {
	const app = new Hono();
	const logDiagnostic =
		options.logDiagnostic ?? ((entry) => console.error(JSON.stringify(entry)));
	function logReadinessRejection(
		reason:
			| "service_authentication"
			| "grant"
			| "signature"
			| "validity"
			| "binding",
		traceId: string | undefined,
	) {
		try {
			logDiagnostic({
				service: runtimeHostService,
				code: "RUNTIME_READINESS_AUTHORIZATION_DENIED",
				path: readinessPath,
				reason,
				...(traceId && readinessTraceId.test(traceId) ? { traceId } : {}),
			});
		} catch {
			// Diagnostics are observational and must not change the response.
		}
	}
	const p3Preflight = options.p3PreflightV1;
	if (options.validationPurpose || p3Preflight) {
		// The p3 preflight entry never admits a bare V4 submit (Spec §10.4.1).
		const paths = p3Preflight
			? [
					...Object.values(p3PreflightPathsV1),
					"/internal/runtime/v4/events/read",
					"/internal/runtime/v3/authorizations/renew",
				]
			: options.validationPurpose === "agent-revision"
				? [readinessPath]
				: [
						"/internal/runtime/v4/turns",
						"/internal/runtime/v4/events/read",
						"/internal/runtime/v3/authorizations/renew",
					];
		app.use("*", async (context, next) => {
			if (
				(context.req.method === "GET" && context.req.path === "/healthz") ||
				(context.req.method === "POST" && paths.includes(context.req.path))
			)
				return next();
			return context.body(null, 403);
		});
	}
	const connectionConsumer = options.connectionConsumer
		? structuredClone(options.connectionConsumer)
		: undefined;

	app.all("/internal/runtime/oauth/*", (context) =>
		context.json(
			{
				schemaVersion: 1,
				code: "CONNECTION_OAUTH_UNAVAILABLE",
				message:
					"Connection authorization requires its protected HTTPS receiver",
				retryable: false,
				traceId: crypto.randomUUID(),
			},
			503,
		),
	);

	app.get("/healthz", (context) =>
		context.json({ service: runtimeHostService, status: "ok" }),
	);

	const acceptsServiceCredential = runtimeServiceVerifier(options);
	app.use("/internal/runtime/*", async (context, next) => {
		if (!acceptsServiceCredential(context.req.header("authorization"))) {
			if (context.req.method === "POST" && context.req.path === readinessPath)
				logReadinessRejection(
					"service_authentication",
					context.req.header("x-trace-id"),
				);
			return context.json(
				{
					schemaVersion: 1,
					code: "RUNTIME_SERVICE_UNAUTHORIZED",
					message: "Runtime service authentication failed",
					retryable: false,
					traceId: context.req.header("x-trace-id") ?? crypto.randomUUID(),
				},
				401,
			);
		}
		await next();
	});
	app.use("/internal/runtime/*", async (context, next) => {
		// Gate new business only. Stop, event reads and original-operation recovery
		// must remain usable when a deployment profile changes or disappears.
		if (
			context.req.method === "POST" &&
			/^\/internal\/runtime\/v(?:[1-4]\/turns|[134]\/instructions|3\/native-capability|4\/native-capability|5\/native-capability|6\/native-capability)$/.test(
				context.req.path,
			)
		) {
			assertRuntimeConnectionConsumerHeader(
				context.req.header("x-agent-infra-connection-consumer"),
				connectionConsumer,
			);
		}
		await next();
	});

	const checkpoint = options.checkpoint;
	if (checkpoint) {
		app.post(workspaceCheckpointHostControlPathV1, async (context) => {
			const body = context.req.raw.body;
			if (!body) return context.body(null, 400);
			let length = 0;
			const chunks: Uint8Array[] = [];
			for await (const chunk of body) {
				length += chunk.byteLength;
				if (length > workspaceCheckpointHostResponseLimitBytesV1)
					return context.body(null, 413);
				chunks.push(chunk);
			}
			const json = Buffer.concat(chunks).toString("utf8");
			try {
				return context.json(await checkpoint.handle(JSON.parse(json)));
			} catch (error) {
				if (error instanceof RuntimeHostError) throw error;
				return context.body(null, 400);
			}
		});
		app.use("/internal/runtime/*", async (context, next) => {
			// Only the keyed Pi protocol can admit a checkpoint-backed Turn.
			if (
				/^\/internal\/runtime\/v(?:[1-3]\/(?:turns|instructions|native-capability|events\/[^/]+)|[12]\/status)$/.test(
					context.req.path,
				)
			)
				return context.body(null, 404);
			await checkpoint.guard(next);
		});
	}
	const sessionPodUid = options.registeredPodUid;
	if (sessionPodUid) {
		const sample = options.sessionVolumeStatfs ?? statfs;
		app.get(sessionVolumeUsagePath, async (context) => {
			context.header("cache-control", "no-store");
			if (context.req.header(sessionVolumePodUidHeader) !== sessionPodUid)
				return context.body(null, 409);
			try {
				const { bsize, blocks, bfree, files, ffree } = await sample(
					sessionVolumeMountPath,
					{ bigint: true },
				);
				const usedBytes = Number(bsize * (blocks - bfree));
				const usedInodes = Number(files - ffree);
				if (
					bsize <= 0n ||
					blocks <= 0n ||
					bfree < 0n ||
					files <= 0n ||
					ffree < 0n ||
					!Number.isSafeInteger(usedBytes) ||
					usedBytes < 0 ||
					!Number.isSafeInteger(usedInodes) ||
					usedInodes < 0
				)
					return context.body(null, 503);
				return context.json({ schemaVersion: 1, usedBytes, usedInodes });
			} catch {
				return context.body(null, 503);
			}
		});
	}

	if (options.capacityEvidence) {
		const evidence = options.capacityEvidence;
		app.get("/internal/runtime/v1/capacity-evidence", (context) => {
			context.header("cache-control", "no-store");
			return context.json(evidence);
		});
	}

	if (options.safetyEvidence)
		registerRuntimeSafetyEvidenceRoutesV1(app, options.safetyEvidence);

	if (options.sessionInstanceRead) {
		const read = options.sessionInstanceRead;
		app.post("/internal/runtime/v1/session-instance/read", async (context) => {
			const request = await readSessionInstanceBodyV1(context.req.raw);
			try {
				return context.json(
					SessionInstanceEvidenceV1Schema.parse(
						await read(request, context.req.raw.signal),
					),
				);
			} catch (error) {
				if (error instanceof RuntimeHostError) throw error;
				throw new RuntimeHostError(
					"RUNTIME_SESSION_INSTANCE_UNAVAILABLE",
					"Session instance evidence is unavailable",
					503,
					true,
				);
			}
		});
	}

	app.post("/internal/runtime/v2/executor-startup/read", async (context) => {
		if (!options.executorInstanceRead)
			throw new RuntimeHostError(
				"RUNTIME_SESSION_UNAVAILABLE",
				"Executor instance proof is unavailable",
				503,
				true,
			);
		const request = await parseBody(
			context.req.raw,
			ExecutorInstanceAdoptionReadV2Schema,
		);
		try {
			return context.json(
				ExecutorInstanceAdoptionV2Schema.parse(
					await options.executorInstanceRead(request),
				),
			);
		} catch {
			throw new RuntimeHostError(
				"RUNTIME_SESSION_UNAVAILABLE",
				"Executor instance proof is unavailable",
				503,
				true,
			);
		}
	});

	app.get("/internal/runtime/v1/browser-capability", (context) => {
		const parameters = new URL(context.req.url).searchParams;
		const query = Object.fromEntries(
			[...new Set(parameters.keys())].map((key) => {
				const values = parameters.getAll(key);
				return [
					key,
					values.length === 1
						? /^\d+$/.test(values[0] ?? "")
							? Number(values[0])
							: values[0]
						: values,
				];
			}),
		);
		const result = discoverRuntimeBrowserCapabilityV1(
			query,
			typeof options.browserCapability === "function"
				? options.browserCapability()
				: options.browserCapability,
		);
		if ("code" in result)
			return context.json(
				result,
				result.code === "BROWSER_CAPABILITY_VERSION_UNSUPPORTED" ? 409 : 400,
			);
		return context.json(result);
	});

	app.post("/internal/runtime/v1/turns", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSubmitTurnRequestV1Schema,
		);
		return context.json(
			await options.host.submitTurn(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post(readinessPath, async (context) => {
		if (!options.readinessWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_READINESS_UNAVAILABLE",
				"Workload readiness is not configured",
				503,
				true,
			);
		const request = await parseBody(
			context.req.raw,
			WorkloadReadinessRequestV1Schema,
		);
		return context.json(
			await options.host.readiness(
				request,
				options.readinessWorkerId,
				context.req.raw.signal,
			),
		);
	});
	app.post(workloadReadinessV2Path, async (context) => {
		if (!options.readinessWorkerIdV2)
			throw new RuntimeHostError(
				"RUNTIME_READINESS_UNAVAILABLE",
				"Workload readiness is not configured",
				503,
				true,
			);
		const request = await parseBody(
			context.req.raw,
			WorkloadReadinessRequestV2Schema,
		);
		return context.json(
			options.host.readOnlyReadiness(
				request,
				options.readinessWorkerIdV2,
				context.req.raw.signal,
			),
		);
	});
	app.post("/internal/runtime/v2/turns", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSubmitTurnRequestV2Schema,
		);
		return context.json(
			await options.host.submitTurnV2(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/instructions", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSupplementRequestV1Schema,
		);
		return context.json(
			await options.host.supplement(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/stops", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeStopRequestV1Schema,
		);
		return context.json(
			await options.host.stop(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/status", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeStatusRequestV1Schema,
		);
		return context.json(
			await options.host.status(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v2/status", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeStatusRequestV2Schema,
		);
		return context.json(
			await options.host.recoverStatusV2(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/capabilities", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeCapabilitiesRequestV1Schema,
		);
		return context.json(
			await options.host.capabilities(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/skills", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSkillDirectoryRequestV1Schema,
		);
		return context.json(
			await options.host.skillDirectory(
				request,
				await options.verifyGrant(request.grant),
				context.req.raw.signal,
			),
		);
	});
	app.post("/internal/runtime/v1/skills/resources", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSkillResourceReadRequestV1Schema,
		);
		return context.json(
			await options.host.readSkillResource(
				request,
				await options.verifyGrant(request.grant),
				context.req.raw.signal,
			),
		);
	});
	app.post("/internal/runtime/v1/model-directory", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeModelDirectoryRequestV1Schema,
		);
		return context.json(
			await options.host.modelDirectory(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});
	app.post("/internal/runtime/v1/native-metadata", async (context) => {
		if (!options.nativeMetadataRead)
			throw new RuntimeHostError(
				"RUNTIME_NATIVE_METADATA_UNAVAILABLE",
				"Runtime native metadata is not configured",
				503,
				true,
			);
		const request = await parseBody(
			context.req.raw,
			RuntimeNativeMetadataReadRequestV1Schema,
		);
		const response = RuntimeNativeMetadataReadResultV1Schema.parse(
			await options.nativeMetadataRead(request, context.req.raw.signal),
		);
		return context.json(response);
	});
	app.post("/internal/runtime/v1/events/replay", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeReplayRequestV1Schema,
		);
		const replay = await options.host.replay(
			request,
			await options.verifyGrant(request.grant),
		);
		return streamSSE(context, async (stream) => {
			for (const event of replay.events) {
				await stream.writeSSE({
					id: event.cursor,
					event: event.type,
					data: JSON.stringify(event),
				});
			}
		});
	});
	app.post("/internal/runtime/v1/events/stream", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeReplayRequestV1Schema,
		);
		const events = await options.host.streamEvents(
			request,
			await options.verifyGrant(request.grant),
			context.req.raw.signal,
		);
		return streamSSE(context, async (stream) => {
			for await (const event of events) {
				await stream.writeSSE({
					id: event.cursor,
					event: event.type,
					data: JSON.stringify(event),
				});
			}
		});
	});
	app.post("/internal/runtime/v1/generations/cancel", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeGenerationCancelRequestV1Schema,
		);
		return context.json(
			await options.host.cancelGeneration(
				request,
				await options.verifyGrant(request.grant),
			),
		);
	});

	async function verifyV2(grant: RuntimeExecutionGrantV2) {
		if (!options.verifyGrantV2 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
				false,
				undefined,
				"grant-v2-unconfigured",
			);
		const verified = await options.verifyGrantV2(grant);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
				false,
				undefined,
				"grant-v2-worker-mismatch",
			);
		return verified;
	}
	function v3Route<T extends { grant: RuntimeExecutionGrantV2 }>(
		path: string,
		parser: Parser<T>,
		invoke: (
			request: T,
			verification: VerifiedRuntimeExecutionGrantV2,
			signal: AbortSignal,
			headers: Headers,
		) => Promise<{ schemaVersion: 3 }>,
	) {
		app.post(`/internal/runtime/v3/${path}`, async (context) => {
			const request = await parseBody(context.req.raw, parser);
			return context.json(
				await invoke(
					request,
					await verifyV2(request.grant),
					context.req.raw.signal,
					context.req.raw.headers,
				),
			);
		});
	}
	v3Route("turns", RuntimeSubmitTurnRequestV3Schema, (request, verification) =>
		options.host.submitTurnV3(request, verification),
	);
	v3Route(
		"native-capability",
		RuntimeNativeCapabilityRequestV3Schema,
		(request, verification, signal) =>
			options.host.nativeCapabilityV3(request, verification, signal),
	);
	v3Route(
		"instructions",
		RuntimeSupplementRequestV3Schema,
		(request, verification) => options.host.supplementV3(request, verification),
	);
	async function verifyV4(request: unknown) {
		if (!options.verifyGrantV4 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
			);
		const verified = await options.verifyGrantV4(request);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
			);
		return verified;
	}
	async function verifyRecoveryV4(request: unknown) {
		if (!options.verifyRecoveryGrantV4 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
			);
		const verified = await options.verifyRecoveryGrantV4(request);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
			);
		return verified;
	}
	async function verifyV5(request: unknown) {
		if (!options.verifyGrantV5 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
			);
		const verified = await options.verifyGrantV5(request);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
			);
		return verified;
	}
	async function verifyV6(request: unknown) {
		if (!options.verifyGrantV6 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
			);
		const verified = await options.verifyGrantV6(request);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
			);
		return verified;
	}
	async function verifyRecoveryV5(request: unknown) {
		if (!options.verifyRecoveryGrantV5 || !options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization is not configured",
				403,
			);
		const verified = await options.verifyRecoveryGrantV5(request);
		if (verified.claims.workerId !== options.runtimeWorkerId)
			throw new RuntimeHostError(
				"RUNTIME_GRANT_INVALID",
				"Runtime authorization does not match this deployment",
				403,
			);
		return verified;
	}
	if (p3Preflight) {
		const rejected = () =>
			new RuntimeHostError(
				"RUNTIME_AUTHORIZATION_DENIED",
				"Runtime authorization was denied",
				403,
			);
		const text = async (request: Request) => {
			const length = Number(request.headers.get("content-length") ?? "0");
			if (!Number.isSafeInteger(length) || length > p3PreflightBodyLimitV1)
				throw rejected();
			try {
				return await readP3PreflightBodyV1(
					request.body,
					p3PreflightBodyLimitV1,
				);
			} catch {
				throw rejected();
			}
		};
		// Every preflight body goes through the duplicate-key-rejecting parser.
		const strict = async <T>(
			request: Request,
			schema: { safeParse(value: unknown): { success: boolean; data?: T } },
		) => {
			let value: unknown;
			try {
				value = parseP3PreflightJsonV1(await text(request));
			} catch {
				throw rejected();
			}
			const parsed = schema.safeParse(value);
			if (!parsed.success) throw rejected();
			return parsed.data as T;
		};
		const handoffSha256 = async (request: Request) =>
			(
				await strict<{ handoffSha256: string }>(
					request,
					P3PreflightCheckPullRequestV1Schema,
				)
			).handoffSha256;
		app.post(p3PreflightPathsV1.nonce, async (context) => {
			await strict(context.req.raw, P3PreflightNonceRequestV1Schema);
			return context.json({ v: 1, hostNonce: p3Preflight.hostNonce });
		});
		app.post(p3PreflightPathsV1.turns, async (context) => {
			let handoff: ReturnType<P3PreflightHostV1["parse"]>;
			try {
				handoff = p3Preflight.parse(await text(context.req.raw));
			} catch {
				throw rejected();
			}
			const verified = await verifyV4(handoff.submit.businessRequest);
			try {
				p3Preflight.admit(handoff, verified.claims);
			} catch {
				throw rejected();
			}
			return context.json(await options.host.submitTurnV4(handoff.submit));
		});
		app.post(p3PreflightPathsV1.checksNext, async (context) => {
			const sha256 = await handoffSha256(context.req.raw);
			try {
				const request = await p3Preflight.next(sha256, context.req.raw.signal);
				return context.json({ v: 1, request });
			} catch {
				throw rejected();
			}
		});
		app.post(p3PreflightPathsV1.checksResult, async (context) => {
			try {
				p3Preflight.result(await text(context.req.raw));
			} catch {
				throw rejected();
			}
			return context.json({ v: 1 });
		});
		app.post(p3PreflightPathsV1.records, async (context) => {
			const sha256 = await handoffSha256(context.req.raw);
			try {
				return context.json({ v: 1, records: p3Preflight.readback(sha256) });
			} catch {
				throw rejected();
			}
		});
	}
	app.post("/internal/runtime/v4/turns", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSubmitTurnTransportV4Schema,
		);
		await verifyV4(request.businessRequest);
		return context.json(await options.host.submitTurnV4(request));
	});
	app.post("/internal/runtime/v4/instructions", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeSupplementTransportV4Schema,
		);
		await verifyV4(request.businessRequest);
		return context.json(await options.host.supplementV4(request));
	});
	app.post("/internal/runtime/v4/native-capability", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeNativeCapabilityTransportV4Schema,
		);
		await verifyV4(request.businessRequest);
		return context.json(await options.host.nativeCapabilityV4(request));
	});
	app.post("/internal/runtime/v4/execution-key/restore", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeRestoreExecutionKeyTransportV4Schema,
		);
		await verifyRecoveryV4(request.recoveryRequest);
		return context.json(await options.host.restoreExecutionKeyV4(request));
	});
	app.post("/internal/runtime/v5/native-capability", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeNativeCapabilityTransportV5Schema,
		);
		await verifyV5(request.businessRequest);
		return context.json(await options.host.nativeCapabilityV5(request));
	});
	app.post("/internal/runtime/v6/native-capability", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeNativeCapabilityTransportV6Schema,
		);
		await verifyV6(request.businessRequest);
		return context.json(await options.host.nativeCapabilityV6(request));
	});
	app.post("/internal/runtime/v5/execution-key/restore", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeRestoreExecutionKeyTransportV5Schema,
		);
		await verifyRecoveryV5(request.recoveryRequest);
		return context.json(await options.host.restoreExecutionKeyV5(request));
	});
	app.get(runtimeSkillEvidenceNegotiationPath, (context) => {
		context.header("Cache-Control", "no-store");
		return context.json({ skillEvidenceVersion: runtimeSkillEvidenceVersion });
	});
	app.post("/internal/runtime/v4/events/read", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeEventReadRequestV4Schema,
		);
		return context.json(
			await options.host.readEventsV4(request, await verifyV2(request.grant)),
		);
	});
	if (options.originalAdmissionCheck) {
		const admission = options.originalAdmissionCheck;
		app.post(
			"/internal/runtime/v1/evidence/original-admission/check",
			async (context) =>
				context.json(
					await admission.check(
						await context.req.raw.json().catch(() => undefined),
					),
				),
		);
	}
	app.post("/internal/runtime/v4/events/ack", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeEventAckRequestV4Schema,
		);
		return context.json(
			await options.host.acknowledgeEventsV4(
				request,
				await verifyV2(request.grant),
			),
		);
	});
	// #4358 I2: the stop handler entry is the `control_received` instant; an
	// unparsable or unverifiable request is recorded only as a fixed rejection.
	app.post("/internal/runtime/v3/stops", async (context) => {
		const observer = options.host.controlObserver;
		const received = observer?.mark();
		let request: RuntimeStopRequestV3;
		let verification: VerifiedRuntimeExecutionGrantV2;
		try {
			request = await parseBody(context.req.raw, RuntimeStopRequestV3Schema);
			verification = await verifyV2(request.grant);
		} catch (error) {
			observer?.emit({
				stage: "control_received",
				outcome: "rejected",
				reason: runtimeControlRejectionReasonV1(error),
				...(received ? { mark: received, atMark: true } : {}),
			});
			throw error;
		}
		return context.json(
			await options.host.stopV3(request, verification, received),
		);
	});
	v3Route(
		"status",
		RuntimeStatusRequestV3Schema,
		(request, verification, signal, headers) =>
			options.host.recoverStatusV3(
				request,
				verification,
				signal,
				headers.get(runtimeNativeCommandRefusalHeader.name) ===
					runtimeNativeCommandRefusalHeader.value,
			),
	);
	v3Route(
		"original-binding",
		RuntimeStatusRequestV3Schema,
		(request, verification) =>
			options.host.readOriginalBinding(request, verification),
	);
	v3Route(
		"generations/cancel",
		RuntimeGenerationCancelRequestV3Schema,
		(request, verification) =>
			options.host.cancelGenerationV3(request, verification),
	);
	v3Route(
		"browser/handoff",
		RuntimeBrowserHandoffRequestV3Schema,
		(request, verification, signal) =>
			options.host.browserHandoff(request, verification, signal),
	);
	v3Route(
		"browser/side-effect",
		RuntimeBrowserSideEffectConfirmationRequestV3Schema,
		(request, verification, signal) =>
			options.host.browserSideEffect(request, verification, signal),
	);
	v3Route(
		"authorizations/renew",
		RuntimeAuthorizationRenewRequestV3Schema,
		(request, verification) =>
			options.host.renewAuthorizationV3(request, verification),
	);
	v3Route(
		"events/ack",
		RuntimeEventAckRequestV3Schema,
		(request, verification) =>
			options.host.acknowledgeEventsV3(request, verification),
	);
	app.post("/internal/runtime/v3/events/stream", async (context) => {
		const request = await parseBody(
			context.req.raw,
			RuntimeEventPersistRequestV3Schema,
		);
		const abort = new AbortController();
		const signal = AbortSignal.any([context.req.raw.signal, abort.signal]);
		const events = await options.host.streamEventsV3(
			request,
			await verifyV2(request.grant),
			signal,
		);
		return streamSSE(
			context,
			async (stream) => {
				stream.onAbort(() => abort.abort());
				try {
					for await (const event of events) {
						await stream.writeSSE({
							id: event.cursor,
							event: event.type,
							data: JSON.stringify(event),
						});
					}
				} finally {
					abort.abort();
				}
			},
			async () => {
				abort.abort();
			},
		);
	});

	app.onError((error, context) => {
		const readinessRequest = context.req.path === readinessPath;
		const runtimeError =
			error instanceof RuntimeHostError
				? error
				: readinessRequest && context.req.raw.signal.aborted
					? new RuntimeHostError(
							"RUNTIME_READINESS_UNAVAILABLE",
							"Runtime request was interrupted",
							503,
							true,
						)
					: new RuntimeHostError(
							"RUNTIME_INTERNAL_ERROR",
							"Runtime request failed",
							500,
							true,
						);
		const traceId = context.req.header("x-trace-id") ?? crypto.randomUUID();
		// Older Workers close an unrecognized terminal error and treat found/unknown
		// as an acceptance receipt. A transient error leaves the original claim recoverable.
		if (
			runtimeError.code === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" &&
			context.req.header(runtimeNativeCommandRefusalHeader.name) !==
				runtimeNativeCommandRefusalHeader.value
		)
			return context.json(
				{
					schemaVersion: 1,
					code: "RUNTIME_ACCEPTANCE_UNKNOWN",
					message: "Runtime command acceptance could not be confirmed",
					retryable: true,
					traceId,
				},
				503,
			);
		if (
			runtimeError.code === "RUNTIME_NATIVE_COMMAND_NOT_SUBMITTED" &&
			runtimeError.diagnostic === "authorization_expired"
		)
			context.header(
				runtimeNativeCommandRefusalReasonHeader,
				runtimeError.diagnostic,
			);
		if (
			readinessRequest &&
			runtimeError.code === "RUNTIME_READINESS_GRANT_INVALID"
		) {
			const reason = runtimeError.diagnostic;
			logReadinessRejection(
				reason === "signature" || reason === "validity" || reason === "binding"
					? reason
					: "grant",
				context.req.header("x-trace-id"),
			);
		}
		if (runtimeError.code === "RUNTIME_GRANT_INVALID")
			logDiagnostic({
				service: runtimeHostService,
				code: "RUNTIME_AUTHORIZATION_DENIED",
				reason: runtimeHostErrorDiagnostic(runtimeError),
				path: context.req.path,
				traceId,
			});
		// #3017：记录 RUNTIME_SESSION_UNAVAILABLE 的有界诊断，不进入 HTTP 响应
		if (
			runtimeError.code === "RUNTIME_SESSION_UNAVAILABLE" &&
			runtimeError.diagnostic
		)
			logDiagnostic({
				service: runtimeHostService,
				code: "RUNTIME_SESSION_UNAVAILABLE",
				diagnostic: runtimeError.diagnostic,
				path: context.req.path,
				traceId,
			});
		return context.json(
			{
				schemaVersion: 1,
				code: runtimeError.code,
				message: runtimeError.message,
				retryable: runtimeError.retryable,
				traceId,
			},
			runtimeError.httpStatus as ContentfulStatusCode,
		);
	});

	return app;
}

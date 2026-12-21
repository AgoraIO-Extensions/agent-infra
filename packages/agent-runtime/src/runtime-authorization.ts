import {
	type RuntimeExecutionGrantClaimsV2,
	type RuntimePrincipalV1,
	RuntimePrincipalV1Schema,
} from "@agent-infra/contracts/runtime";

import { RuntimeHostError } from "./errors.js";

const storedAuthorityTextPattern = /^[A-Za-z0-9._:-]{1,1024}$/;

export interface RuntimeSessionAuthority {
	principal: RuntimePrincipalV1;
	channelId: string;
	migrationId?: string;
}

/** Deployment-only lookup constraints supplied by the original native socket owner. */
export interface RuntimeOriginalExecutionRef {
	agentId: string;
	conversationId: string;
	sessionGeneration: number;
	executionId: string;
	nativeSessionRef?: string;
}

export interface RuntimeExecutionAuthority {
	workerId: string;
	executionDeliveryFence: number;
	/** The latest operation fence that installed a control authority. */
	controlDeliveryFence?: number;
	authorizationRecordId?: string;
	issuedAt: number;
	expiresAt: number;
	/** A read-only query authority has no business lease or expiry. */
	queryOnly?: true;
	stopped?: true;
	control?: {
		controlRecordId: string;
		/** Bound only by an authenticated turn.stop delivery. */
		stop?: { operationId: string; expiresAt: number };
		reason:
			| "stop"
			| "authorization_revoked"
			| "recovery"
			| "generation_isolation"
			| "browser_handoff"
			| "browser_side_effect";
	};
	skillEvidenceVersion?: 1;
	confirmedCursor?: string;
	deliveredCursors: string[];
	acknowledgedCursors?: string[];
	evidenceQuery?: { requestId: string; issuedAt: number };
}

/**
 * #4358 I3: the one Execution fence regression rule, shared by business
 * admission and the read-only original admission check.
 */
export function isExecutionDeliveryFenceRegressed(
	claimedFence: number,
	current: Pick<RuntimeExecutionAuthority, "executionDeliveryFence">,
) {
	return claimedFence < current.executionDeliveryFence;
}

/**
 * Uniform denial. `reason` is a fixed internal diagnostic (#1888); callers
 * still only see the same code, message and status.
 */
export function runtimeAuthorizationDenied(reason?: string): never {
	throw new RuntimeHostError(
		"RUNTIME_GRANT_INVALID",
		"Runtime authorization is unavailable or does not authorize this operation",
		403,
		false,
		undefined,
		reason,
	);
}

/** Whether a thrown value is already a Runtime authorization denial. */
export function isRuntimeAuthorizationDenial(
	error: unknown,
): error is RuntimeHostError {
	return (
		error instanceof RuntimeHostError && error.code === "RUNTIME_GRANT_INVALID"
	);
}

/**
 * The fixed reason a contract validator put in `cause`; anything else, such
 * as a schema error, is reported only as "invalid" (#1888).
 */
export function runtimeAccessDenialCause(error: unknown) {
	const cause = error instanceof Error ? error.cause : undefined;
	return typeof cause === "string" && /^[a-z0-9:-]{1,80}$/.test(cause)
		? cause
		: "invalid";
}

export function assertSessionAuthority(
	authority: RuntimeSessionAuthority | undefined,
	binding: { principal?: RuntimePrincipalV1; channelId?: string },
) {
	if (!authority) runtimeAuthorizationDenied("session-authority-missing");
	if (
		!binding.principal ||
		authority.principal.kind !== binding.principal.kind ||
		authority.principal.id !== binding.principal.id
	)
		runtimeAuthorizationDenied("session-principal-mismatch");
	if (authority.channelId !== binding.channelId)
		runtimeAuthorizationDenied("session-channel-mismatch");
}

export function validStoredAuthority(authority: RuntimeSessionAuthority) {
	const isRecord =
		!!authority && typeof authority === "object" && !Array.isArray(authority);
	const migrationId = isRecord ? authority.migrationId : undefined;
	const keys = isRecord ? Object.keys(authority).sort().join(",") : "";
	const expectedKeys = [
		"principal",
		"channelId",
		...(migrationId === undefined ? [] : ["migrationId"]),
	]
		.sort()
		.join(",");
	return (
		isRecord &&
		keys === expectedKeys &&
		RuntimePrincipalV1Schema.safeParse(authority.principal).success &&
		typeof authority.channelId === "string" &&
		storedAuthorityTextPattern.test(authority.channelId) &&
		(migrationId === undefined ||
			(typeof migrationId === "string" &&
				storedAuthorityTextPattern.test(migrationId)))
	);
}

export function validStoredExecutionAuthority(
	authority: RuntimeExecutionAuthority,
) {
	const keys =
		authority && typeof authority === "object" && !Array.isArray(authority)
			? Object.keys(authority).sort().join(",")
			: "";
	const expectedKeys = [
		"workerId",
		"executionDeliveryFence",
		"issuedAt",
		"expiresAt",
		"deliveredCursors",
		...(authority?.controlDeliveryFence === undefined
			? []
			: ["controlDeliveryFence"]),
		...(authority?.authorizationRecordId === undefined
			? []
			: ["authorizationRecordId"]),
		...(authority?.queryOnly === undefined ? [] : ["queryOnly"]),
		...(authority?.control === undefined ? [] : ["control"]),
		...(authority?.stopped === undefined ? [] : ["stopped"]),
		...(authority?.skillEvidenceVersion === undefined
			? []
			: ["skillEvidenceVersion"]),
		...(authority?.confirmedCursor === undefined ? [] : ["confirmedCursor"]),
		...(authority?.acknowledgedCursors === undefined
			? []
			: ["acknowledgedCursors"]),
		...(authority?.evidenceQuery === undefined ? [] : ["evidenceQuery"]),
	]
		.sort()
		.join(",");
	return (
		!!authority &&
		typeof authority === "object" &&
		!Array.isArray(authority) &&
		keys === expectedKeys &&
		typeof authority.workerId === "string" &&
		authority.workerId.length > 0 &&
		Number.isSafeInteger(authority.executionDeliveryFence) &&
		authority.executionDeliveryFence > 0 &&
		(authority.controlDeliveryFence === undefined ||
			(Number.isSafeInteger(authority.controlDeliveryFence) &&
				authority.controlDeliveryFence > 0)) &&
		Number.isSafeInteger(authority.issuedAt) &&
		authority.issuedAt >= 0 &&
		Number.isSafeInteger(authority.expiresAt) &&
		authority.expiresAt >= 0 &&
		(authority.expiresAt === 0
			? authority.stopped === true ||
				authority.control?.reason === "recovery" ||
				(authority.queryOnly === true && authority.issuedAt === 0)
			: authority.expiresAt > authority.issuedAt) &&
		(authority.queryOnly === undefined || authority.queryOnly === true) &&
		(authority.authorizationRecordId === undefined ||
			(typeof authority.authorizationRecordId === "string" &&
				authority.authorizationRecordId.length > 0)) &&
		(authority.stopped === undefined || authority.stopped === true) &&
		(authority.skillEvidenceVersion === undefined ||
			authority.skillEvidenceVersion === 1) &&
		(authority.confirmedCursor === undefined ||
			(typeof authority.confirmedCursor === "string" &&
				authority.confirmedCursor.length > 0)) &&
		Array.isArray(authority.deliveredCursors) &&
		authority.deliveredCursors.every(
			(cursor) => typeof cursor === "string" && cursor.length > 0,
		) &&
		(authority.acknowledgedCursors === undefined ||
			(Array.isArray(authority.acknowledgedCursors) &&
				authority.acknowledgedCursors.every(
					(cursor) => typeof cursor === "string" && cursor.length > 0,
				))) &&
		(authority.evidenceQuery === undefined ||
			(!!authority.evidenceQuery &&
				typeof authority.evidenceQuery === "object" &&
				Object.keys(authority.evidenceQuery).sort().join(",") ===
					"issuedAt,requestId" &&
				typeof authority.evidenceQuery.requestId === "string" &&
				authority.evidenceQuery.requestId.length > 0 &&
				Number.isSafeInteger(authority.evidenceQuery.issuedAt) &&
				authority.evidenceQuery.issuedAt >= 0)) &&
		(authority.control === undefined ||
			(!!authority.control &&
				typeof authority.control === "object" &&
				Object.keys(authority.control).sort().join(",") ===
					(authority.control.stop === undefined
						? "controlRecordId,reason"
						: "controlRecordId,reason,stop") &&
				typeof authority.control.controlRecordId === "string" &&
				authority.control.controlRecordId.length > 0 &&
				(authority.control.stop === undefined ||
					(!!authority.control.stop &&
						typeof authority.control.stop === "object" &&
						Object.keys(authority.control.stop).sort().join(",") ===
							"expiresAt,operationId" &&
						typeof authority.control.stop.operationId === "string" &&
						authority.control.stop.operationId.length > 0 &&
						Number.isSafeInteger(authority.control.stop.expiresAt) &&
						authority.control.stop.expiresAt > 0 &&
						(authority.control.reason === "stop" ||
							authority.control.reason === "authorization_revoked"))) &&
				[
					"stop",
					"authorization_revoked",
					"recovery",
					"generation_isolation",
					"browser_handoff",
					"browser_side_effect",
				].includes(authority.control.reason)))
	);
}

export function isBrowserControlGrant(claims: RuntimeExecutionGrantClaimsV2) {
	return (
		claims.purpose === "control" &&
		(claims.reason === "browser_handoff" ||
			claims.reason === "browser_side_effect")
	);
}

// A user decision is scoped to its signed RPC. It must leave the original Turn's business or recovery authority intact.
export function assertBrowserControlAuthority(
	current: RuntimeExecutionAuthority | undefined,
	claims: RuntimeExecutionGrantClaimsV2,
): asserts current is RuntimeExecutionAuthority {
	if (claims.purpose !== "control") runtimeAuthorizationDenied();
	const command =
		claims.reason === "browser_handoff"
			? "browser.handoff"
			: "browser.side_effect";
	if (
		claims.allowedCommands.length !== 1 ||
		claims.allowedCommands[0] !== command ||
		!current ||
		current.stopped ||
		current.executionDeliveryFence !==
			claims.operation.executionDeliveryFence ||
		!current.authorizationRecordId ||
		(current.control &&
			(current.control.reason !== "recovery" ||
				current.control.controlRecordId !== claims.controlRecordId))
	)
		runtimeAuthorizationDenied("browser-control-unavailable");
}

export function applyRuntimeAuthority(
	authorities: Record<string, RuntimeExecutionAuthority>,
	claims: RuntimeExecutionGrantClaimsV2,
	mode: "prepare" | "query" | "renew",
	now = Date.now(),
) {
	if (!Number.isSafeInteger(now))
		runtimeAuthorizationDenied("host-clock-invalid");
	if (claims.issuedAt > now)
		runtimeAuthorizationDenied("grant-issued-in-future");
	if (claims.expiresAt <= now) runtimeAuthorizationDenied("grant-expired");
	const current = authorities[claims.executionId];
	if (current && current.workerId !== claims.workerId)
		runtimeAuthorizationDenied("authority-worker-mismatch");
	if (
		current &&
		isExecutionDeliveryFenceRegressed(
			claims.operation.executionDeliveryFence,
			current,
		)
	)
		runtimeAuthorizationDenied("authority-fence-regressed");
	if (
		current &&
		claims.purpose === "control" &&
		current.controlDeliveryFence !== undefined &&
		claims.operation.executionDeliveryFence ===
			current.executionDeliveryFence &&
		claims.operation.deliveryFence <=
			(current.controlDeliveryFence ?? current.executionDeliveryFence) &&
		current.control?.controlRecordId !== claims.controlRecordId
	)
		runtimeAuthorizationDenied("control-fence-stale");
	if (isBrowserControlGrant(claims)) {
		if (mode !== "query")
			runtimeAuthorizationDenied("browser-control-query-required");
		assertBrowserControlAuthority(current, claims);
		return current;
	}
	if (claims.purpose === "business") {
		if (current?.stopped && claims.allowedCommands[0] !== "turn.stop")
			runtimeAuthorizationDenied("business-authority-stopped");
		if (
			current?.control &&
			(current.control.reason !== "recovery" ||
				(current.authorizationRecordId === claims.authorizationRecordId &&
					mode !== "renew"))
		)
			runtimeAuthorizationDenied(
				current.control.reason === "recovery"
					? "business-recovery-latched"
					: "business-control-latched",
			);
		if (
			current?.authorizationRecordId &&
			current.authorizationRecordId !== claims.authorizationRecordId &&
			current.control?.reason !== "recovery"
		)
			runtimeAuthorizationDenied("authorization-record-mismatch");
		if (mode === "renew" && !current?.authorizationRecordId)
			runtimeAuthorizationDenied("renew-without-authority");
		if (
			mode === "renew" &&
			claims.operation.executionDeliveryFence !==
				current?.executionDeliveryFence
		)
			runtimeAuthorizationDenied("renew-fence-mismatch");
	}
	const authority: RuntimeExecutionAuthority =
		mode === "query" && current
			? structuredClone(current)
			: (current ?? {
					workerId: claims.workerId,
					executionDeliveryFence: claims.operation.executionDeliveryFence,
					issuedAt: 0,
					expiresAt: 0,
					...(mode === "query" ? { queryOnly: true as const } : {}),
					deliveredCursors: [],
				});
	if (claims.purpose === "control") {
		delete authority.queryOnly;
		if (
			authority.control?.controlRecordId === claims.controlRecordId &&
			authority.control.reason !== claims.reason
		)
			runtimeAuthorizationDenied("control-reason-changed");
		const scopedStop =
			claims.operation.kind === "stop" &&
			(claims.reason === "stop" || claims.reason === "authorization_revoked") &&
			claims.allowedCommands[0] === "turn.stop";
		const stop = scopedStop
			? { operationId: claims.operation.id, expiresAt: claims.expiresAt }
			: authority.control?.controlRecordId === claims.controlRecordId &&
					authority.executionDeliveryFence ===
						claims.operation.executionDeliveryFence &&
					authority.controlDeliveryFence === claims.operation.deliveryFence
				? authority.control.stop
				: undefined;
		authority.control = {
			controlRecordId: claims.controlRecordId,
			reason: claims.reason,
			...(stop && { stop }),
		};
		authority.controlDeliveryFence = claims.operation.deliveryFence;
		if (
			claims.reason === "recovery" &&
			claims.allowedCommands[0] !== "turn.stop"
		) {
			delete authority.stopped;
			authority.issuedAt = claims.issuedAt;
			authority.expiresAt = claims.expiresAt;
		} else {
			authority.stopped = true;
			authority.expiresAt = 0;
		}
	} else {
		if (mode === "query") authority.queryOnly = true;
		if (
			current?.control?.reason === "recovery" &&
			(current.authorizationRecordId !== claims.authorizationRecordId ||
				mode === "renew")
		) {
			delete authority.control;
		}
		authority.authorizationRecordId ??= claims.authorizationRecordId;
		if (claims.allowedCommands[0] === "turn.stop") authority.stopped = true;
		if (mode !== "query") {
			delete authority.queryOnly;
			if (claims.issuedAt < authority.issuedAt)
				runtimeAuthorizationDenied("grant-older-than-authority");
			authority.authorizationRecordId = claims.authorizationRecordId;
			authority.issuedAt = claims.issuedAt;
			authority.expiresAt = claims.expiresAt;
		}
	}
	if (mode !== "query" || claims.purpose === "control") {
		authority.executionDeliveryFence = claims.operation.executionDeliveryFence;
		authorities[claims.executionId] = authority;
	}
	return authority;
}

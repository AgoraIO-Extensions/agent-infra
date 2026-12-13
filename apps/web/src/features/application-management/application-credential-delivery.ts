import {
	ApplicationCredentialMaterialMetadataV1Schema,
	ApplicationCredentialMaterialResponseV1Schema,
} from "@agent-infra/contracts/pilot";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import {
	confirmApplicationCredentialMaterialV2,
	lookupApplicationCredentialMaterialIntentV2,
	prepareApplicationCredentialMaterialV2,
	readApplicationCredentialMaterialV2,
	receiveApplicationCredentialMaterialV2,
} from "../../pilot/generated-v2/sdk.gen.js";
import type {
	PrepareApplicationCredentialMaterialV2Data,
	ReadApplicationCredentialMaterialV2Response,
} from "../../pilot/generated-v2/types.gen.js";

export type DeliveryMetadata = ReadApplicationCredentialMaterialV2Response;
export type DeliveryIntent =
	| Omit<
			Extract<
				PrepareApplicationCredentialMaterialV2Data["body"],
				{ operation: "issue" }
			>,
			"schemaVersion"
	  >
	| Omit<
			Extract<
				PrepareApplicationCredentialMaterialV2Data["body"],
				{ operation: "rotate" }
			>,
			"schemaVersion"
	  >;
export type DeliveryReference = Pick<
	DeliveryMetadata,
	"applicationId" | "attemptId"
>;

export const deliveryLabels: Record<DeliveryMetadata["status"], string> = {
	delivery_pending: "等待接收",
	delivery_in_flight: "交付进行中",
	accepted: "接收者已确认",
	failed: "交付失败",
	unknown: "交付结果未知",
};

export type DeliveryWindow = {
	monotonicDeadline: number;
	localDeadline: number;
};

export type DeliveryRegistration = {
	applicationId: string;
	body: DeliveryIntent;
	idempotencyKey: string;
	lookupOnly?: boolean;
};

const requestOptions = {
	cache: "no-store",
	credentials: "same-origin",
	mode: "same-origin",
	redirect: "error",
	referrerPolicy: "no-referrer",
	responseStyle: "fields",
	throwOnError: false,
} as const;

export function deliveryDeadline(metadata: DeliveryMetadata) {
	return Date.parse(metadata.expiresAt);
}

function asMetadata(data: unknown) {
	const parsed = ApplicationCredentialMaterialMetadataV1Schema.safeParse(data);
	if (!parsed.success) return undefined;
	const created = Date.parse(parsed.data.createdAt);
	const deadline = deliveryDeadline(parsed.data);
	const credentialExpiry =
		parsed.data.credentialExpiresAt === null
			? null
			: Date.parse(parsed.data.credentialExpiresAt);
	if (
		!Number.isFinite(created) ||
		!Number.isFinite(deadline) ||
		deadline <= created ||
		deadline > created + 30_000 ||
		(credentialExpiry !== null &&
			(!Number.isFinite(credentialExpiry) || deadline > credentialExpiry))
	)
		return undefined;
	return parsed.data;
}

function matchesReference(
	metadata: DeliveryMetadata,
	reference: DeliveryReference,
) {
	return (
		metadata.applicationId === reference.applicationId &&
		metadata.attemptId === reference.attemptId
	);
}

function matchesRecipient(
	left: DeliveryMetadata["recipient"],
	right: DeliveryMetadata["recipient"],
) {
	return (
		left.principalType === right.principalType &&
		left.principalId === right.principalId
	);
}

function matchesScopes(
	left: DeliveryMetadata["scopes"],
	right: DeliveryMetadata["scopes"],
) {
	return (
		left.length === right.length && left.every((scope) => right.includes(scope))
	);
}

function matchesIntent(metadata: DeliveryMetadata, intent: DeliveryMetadata) {
	return (
		matchesReference(metadata, intent) &&
		metadata.credentialId === intent.credentialId &&
		matchesRecipient(metadata.recipient, intent.recipient) &&
		metadata.grantRevision === intent.grantRevision &&
		matchesScopes(metadata.scopes, intent.scopes) &&
		metadata.credentialExpiresAt === intent.credentialExpiresAt &&
		metadata.createdAt === intent.createdAt &&
		metadata.expiresAt === intent.expiresAt
	);
}

function fail(status?: number): never {
	if (status === 401)
		throw new Error("登录已失效。重新登录后只读核对原交付记录。");
	if (status === 403 || status === 404)
		throw new Error("当前账号无法执行该操作。请核对应用、交付记录及材料授权。");
	throw new Error("无法核实本次操作。请只读核对原交付记录及凭证状态。");
}

export async function prepareCredentialDelivery(
	{ applicationId, body, idempotencyKey, lookupOnly }: DeliveryRegistration,
	client?: Client,
) {
	const post = lookupOnly
		? lookupApplicationCredentialMaterialIntentV2
		: prepareApplicationCredentialMaterialV2;
	const result = await post({
		...requestOptions,
		client,
		path: { applicationId },
		body: { ...body, schemaVersion: 1 },
		headers: { "Idempotency-Key": idempotencyKey },
	});
	const status = result.response?.status;
	const metadata = asMetadata(result.data);
	if (
		(status !== 200 && (lookupOnly || status !== 201)) ||
		(lookupOnly && !metadata?.replayed) ||
		!metadata ||
		metadata.applicationId !== applicationId ||
		!matchesRecipient(metadata.recipient, body.recipient) ||
		!matchesScopes(metadata.scopes, body.scopes) ||
		metadata.credentialExpiresAt !== body.expiresAt ||
		(body.operation === "rotate" && metadata.credentialId === body.credentialId)
	)
		fail(status);
	return metadata;
}

export async function readCredentialDelivery(
	{ applicationId, attemptId }: DeliveryReference,
	signal: AbortSignal,
	expected?: DeliveryMetadata,
) {
	const path = { applicationId, attemptId };
	const started = performance.now();
	const localStarted = Date.now();
	const result = await readApplicationCredentialMaterialV2({
		...requestOptions,
		path,
		signal,
	});
	const status = result.response?.status;
	const metadata = asMetadata(result.data);
	if (
		status !== 200 ||
		!metadata ||
		!matchesReference(metadata, path) ||
		(expected && !matchesIntent(metadata, expected))
	)
		fail(status);
	const serverDate = Date.parse(result.response?.headers.get("Date") ?? "");
	// The HTTP date has second precision. Start the budget before the request so
	// transport latency and the remaining fraction of that second cannot extend it.
	const serverRemaining = deliveryDeadline(metadata) - serverDate - 999;
	const budget = Number.isFinite(serverRemaining)
		? Math.min(serverRemaining, 30_000)
		: 0;
	return {
		metadata,
		window: {
			monotonicDeadline: started + budget,
			localDeadline: localStarted + budget,
		},
	};
}

export async function receiveCredentialDelivery(
	intent: DeliveryMetadata,
	signal: AbortSignal,
) {
	const result = await receiveApplicationCredentialMaterialV2({
		...requestOptions,
		signal,
		path: { applicationId: intent.applicationId, attemptId: intent.attemptId },
		body: { schemaVersion: 1 },
	});
	const status = result.response?.status;
	const parsed = ApplicationCredentialMaterialResponseV1Schema.safeParse(
		result.data,
	);
	if (
		status !== 200 ||
		!parsed.success ||
		!matchesIntent(parsed.data.delivery, intent)
	)
		fail(status);
	const { delivery } = parsed.data;
	if (parsed.data.kind === "metadata") return parsed.data;
	if (
		delivery.status !== "delivery_in_flight" ||
		delivery.phase !== "generated" ||
		!delivery.fence ||
		delivery.replayed ||
		signal.aborted ||
		deliveryDeadline(intent) <= Date.now()
	)
		fail();
	return parsed.data;
}

export async function confirmCredentialDelivery(
	delivery: DeliveryMetadata,
	signal: AbortSignal,
	hasTime: () => boolean,
) {
	const { credentialId, fence } = delivery;
	if (!fence || signal.aborted || !hasTime()) fail();
	const result = await confirmApplicationCredentialMaterialV2({
		...requestOptions,
		signal,
		path: {
			applicationId: delivery.applicationId,
			attemptId: delivery.attemptId,
		},
		body: { schemaVersion: 1, credentialId, fence },
	});
	const status = result.response?.status;
	const confirmation = asMetadata(result.data);
	if (
		status !== 200 ||
		!confirmation ||
		!isAccepted(confirmation) ||
		!hasTime()
	)
		fail(status);
	const { metadata: readback } = await readCredentialDelivery(delivery, signal);
	if (!isAccepted(readback) || signal.aborted || !hasTime()) fail();
	return readback;

	function isAccepted(metadata: DeliveryMetadata) {
		return (
			matchesIntent(metadata, delivery) &&
			metadata.fence === fence &&
			metadata.status === "accepted" &&
			metadata.phase === "accepted"
		);
	}
}

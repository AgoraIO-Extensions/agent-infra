import {
	AgentDefaultRelayKeyDisplayCandidatesV2Schema,
	AgentDefaultRelayKeySavedDisplayCandidatesV2Schema,
} from "@agent-infra/contracts/pilot";
import type { BrowserSessionProjectionV1 } from "../../pilot/generated/types.gen.js";
import type {
	Client,
	RequestResult,
} from "../../pilot/generated-v2/client/index.js";
import {
	commandAgentLifecycleV2,
	getAgentAvailabilityV1,
	getAgentDefaultRelayKeyDisplayCandidatesV2,
	getAgentDefaultRelayKeySavedDisplayCandidatesV2,
	getAgentDefaultRelayKeyV2,
	replaceAgentDefaultRelayKeyV2,
	updateAgentConfigurationV2 as requestUpdateAgentConfiguration,
	revokeAgentDefaultRelayKeyV2,
	updateAgentSavedModelConfigurationV2,
} from "../../pilot/generated-v2/sdk.gen.js";
import type {
	AgentApiLifecycleAcceptedResponseV1,
	AgentAvailabilityProjectionV1,
	AgentConfigurationUpdateRequestV2Writable,
	AgentConfigurationUpdateRequestV5Writable,
	AgentProjectionV2,
	CommandAgentLifecycleV2Errors,
	CommandAgentLifecycleV2Responses,
	GetAgentAvailabilityV1Errors,
	GetAgentAvailabilityV1Responses,
	GetAgentDefaultRelayKeyDisplayCandidatesV2Errors,
	GetAgentDefaultRelayKeyDisplayCandidatesV2Responses,
	GetAgentDefaultRelayKeySavedDisplayCandidatesV2Errors,
	GetAgentDefaultRelayKeySavedDisplayCandidatesV2Responses,
	GetAgentDefaultRelayKeyV2Errors,
	GetAgentDefaultRelayKeyV2Responses,
	ReplaceAgentDefaultRelayKeyV2Errors,
	ReplaceAgentDefaultRelayKeyV2Responses,
	RevokeAgentDefaultRelayKeyV2Data,
	UpdateAgentConfigurationV2Errors,
	UpdateAgentConfigurationV2Responses,
	UpdateAgentSavedModelConfigurationV2Data,
	UpdateAgentSavedModelConfigurationV2Errors,
	UpdateAgentSavedModelConfigurationV2Responses,
} from "../../pilot/generated-v2/types.gen.js";

export function isAgentConfigurationOwner(
	agent: {
		readonly configuration: {
			readonly owners: readonly { readonly userId: string }[];
		};
	},
	session: BrowserSessionProjectionV1,
) {
	return agent.configuration.owners.some(
		(owner) => owner.userId === session.user.userId,
	);
}

export type AgentDefaultRelayKeyState = GetAgentDefaultRelayKeyV2Responses[200];
export type AgentDefaultRelayKeyCandidates =
	GetAgentDefaultRelayKeyDisplayCandidatesV2Responses[200];
export type AgentDefaultRelayKeySavedCandidates =
	GetAgentDefaultRelayKeySavedDisplayCandidatesV2Responses[200];
/** 候选模型，连同检查时看到的 Key 版本；保存时与 `configurationRevision` 一起作为 expected 值。 */
export type AgentDefaultRelayKeyCheck = AgentDefaultRelayKeyCandidates & {
	keyVersion: number | null;
};
export type AgentSavedModelConfigurationUpdate =
	UpdateAgentSavedModelConfigurationV2Data["body"];

/**
 * Owner 读取完整可用范围（含独立应用，Spec §9.2.2）。Agent 投影 V2 只含人员条目，
 * 页面只有读到这里的应用条目后才发送带应用条目的 V5 保存请求。
 */
export async function loadAgentAvailability(
	agentId: string,
	client?: Client,
): Promise<AgentAvailabilityProjectionV1> {
	const result: Awaited<
		RequestResult<
			GetAgentAvailabilityV1Responses,
			GetAgentAvailabilityV1Errors,
			false
		>
	> = await getAgentAvailabilityV1<false>({
		client,
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	if (result.data.agentId !== agentId) throw requestError(false);
	return result.data;
}

export async function loadAgentDefaultRelayKey(
	agentId: string,
	client?: Client,
): Promise<AgentDefaultRelayKeyState> {
	const result: Awaited<
		RequestResult<
			GetAgentDefaultRelayKeyV2Responses,
			GetAgentDefaultRelayKeyV2Errors,
			false
		>
	> = await getAgentDefaultRelayKeyV2<false>({
		client,
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	return result.data;
}

export async function previewAgentDefaultRelayKeyCandidates(
	agentId: string,
	body: { configurationRevision: number; keyValue: string },
	client?: Client,
): Promise<AgentDefaultRelayKeyCandidates> {
	const result: Awaited<
		RequestResult<
			GetAgentDefaultRelayKeyDisplayCandidatesV2Responses,
			GetAgentDefaultRelayKeyDisplayCandidatesV2Errors,
			false
		>
	> = await getAgentDefaultRelayKeyDisplayCandidatesV2<false>({
		body,
		client,
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	const projection = AgentDefaultRelayKeyDisplayCandidatesV2Schema.safeParse(
		result.data,
	);
	if (!projection.success) throw requestError(false, result.response?.status);
	return projection.data;
}

/**
 * Read the metadata projection for the already persisted Agent default Relay Key.
 * The generated endpoint is GET-only here: the browser never sends or receives
 * Key material, and the Worker decrypts the saved value transiently.
 */
export async function loadAgentDefaultRelayKeySavedCandidates(
	agentId: string,
	client?: Client,
): Promise<AgentDefaultRelayKeySavedCandidates> {
	const result: Awaited<
		RequestResult<
			GetAgentDefaultRelayKeySavedDisplayCandidatesV2Responses,
			GetAgentDefaultRelayKeySavedDisplayCandidatesV2Errors,
			false
		>
	> = await getAgentDefaultRelayKeySavedDisplayCandidatesV2<false>({
		client,
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	const projection =
		AgentDefaultRelayKeySavedDisplayCandidatesV2Schema.safeParse(result.data);
	if (!projection.success) throw requestError(false, result.response?.status);
	return projection.data;
}

/**
 * 读取当前配置修订与 Key 版本后检查 Key 可见的模型。返回的修订和版本就是保存时作为
 * expected 值带回的那一组：检查之后任何一方变化，服务端都会拒绝（#2421）。
 */
export async function checkAgentDefaultRelayKey(
	agentId: string,
	keyValue: string,
	client?: Client,
): Promise<AgentDefaultRelayKeyCheck> {
	const state = await loadAgentDefaultRelayKey(agentId, client);
	const candidates = await previewAgentDefaultRelayKeyCandidates(
		agentId,
		{ configurationRevision: state.configurationRevision, keyValue },
		client,
	);
	return { ...candidates, keyVersion: state.isSet ? state.keyVersion : null };
}

export async function replaceAgentDefaultRelayKey(
	agentId: string,
	body: {
		configurationRevision: number;
		expectedVersion: number | null;
		keyValue: string;
	},
	client?: Client,
): Promise<AgentDefaultRelayKeyState> {
	const result: Awaited<
		RequestResult<
			ReplaceAgentDefaultRelayKeyV2Responses,
			ReplaceAgentDefaultRelayKeyV2Errors,
			false
		>
	> = await replaceAgentDefaultRelayKeyV2<false>({
		body,
		client,
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	return result.data;
}

export type AgentDefaultRelayKeyClear =
	RevokeAgentDefaultRelayKeyV2Data["body"];

export async function revokeAgentDefaultRelayKey(
	agentId: string,
	body: AgentDefaultRelayKeyClear,
): Promise<AgentDefaultRelayKeyState> {
	const result = await revokeAgentDefaultRelayKeyV2({
		path: { agentId },
		body,
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	return result.data;
}

/** 配置相关请求失败：页面按 `retryable` 与 HTTP 状态码区分可重试与冲突（RK2-06、RK2-09）。 */
export type AgentConfigurationRequestError = Error & {
	readonly retryable: boolean;
	readonly status?: number;
};

/** 权限、找不到与冲突都不可重试：页面不给「重新读取」，改为提示刷新（RK2-06、RK2-09）。 */
export function isRetryableConfigurationError(
	error: AgentConfigurationRequestError | null,
) {
	return (
		error !== null &&
		error.retryable !== false &&
		![401, 403, 404, 409].includes(error.status ?? 0)
	);
}

function requestError(
	retryable: boolean,
	status?: number,
): AgentConfigurationRequestError {
	return Object.assign(
		new Error("Agent configuration is temporarily unavailable"),
		{
			retryable,
			...(status === undefined ? {} : { status }),
		},
	);
}

export async function updateAgentConfiguration(
	agentId: string,
	body:
		| AgentConfigurationUpdateRequestV2Writable
		| AgentConfigurationUpdateRequestV5Writable,
	idempotencyKey: string,
	client?: Client,
): Promise<AgentProjectionV2> {
	const result: Awaited<
		RequestResult<
			UpdateAgentConfigurationV2Responses,
			UpdateAgentConfigurationV2Errors,
			false
		>
	> = await requestUpdateAgentConfiguration<false>({
		body,
		client,
		headers: { "Idempotency-Key": idempotencyKey },
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	if (result.data.agentId !== agentId) throw requestError(false);

	return result.data;
}

export async function updateAgentSavedModelConfiguration(
	agentId: string,
	body: AgentSavedModelConfigurationUpdate,
	idempotencyKey: string,
	client?: Client,
): Promise<AgentProjectionV2> {
	const result: Awaited<
		RequestResult<
			UpdateAgentSavedModelConfigurationV2Responses,
			UpdateAgentSavedModelConfigurationV2Errors,
			false
		>
	> = await updateAgentSavedModelConfigurationV2<false>({
		body,
		client,
		headers: { "Idempotency-Key": idempotencyKey },
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	if (result.data.agentId !== agentId) throw requestError(false);
	return result.data;
}

export async function upgradeAgentCustomImage(
	agentId: string,
	imageReference: string,
	idempotencyKey: string,
	client?: Client,
): Promise<AgentProjectionV2 | AgentApiLifecycleAcceptedResponseV1> {
	const result: Awaited<
		RequestResult<
			CommandAgentLifecycleV2Responses,
			CommandAgentLifecycleV2Errors,
			false
		>
	> = await commandAgentLifecycleV2<false>({
		body: {
			schemaVersion: 1,
			command: "upgrade_custom_image",
			imageReference,
		},
		client,
		headers: { "Idempotency-Key": idempotencyKey },
		path: { agentId },
		responseStyle: "fields",
		throwOnError: false,
	});
	if (!result.data)
		throw requestError(
			result.error?.retryable !== false,
			result.response?.status,
		);
	if (result.data.agentId !== agentId) throw requestError(false);

	return result.data;
}

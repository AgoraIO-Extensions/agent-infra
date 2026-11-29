import {
	DeploymentConfigurationProjectionV2Schema,
	DeploymentConfigurationProjectionV3Schema,
	PilotProtocolErrorV1Schema,
} from "@agent-infra/contracts/pilot";
import type { Client } from "../../pilot/generated-v2/client/index.js";
import {
	getDeploymentConfigurationV2,
	getDeploymentConfigurationV3,
} from "../../pilot/generated-v2/sdk.gen.js";
import type {
	DeploymentConfigurationProjectionV2,
	DeploymentConfigurationProjectionV3,
	DeploymentTemplateBrowserV1,
} from "../../pilot/generated-v2/types.gen.js";
import {
	browserOperationLabels,
	browserStatusLabels,
} from "../agent-discovery/browser-capability-status.js";

export type DeploymentConfiguration =
	| DeploymentConfigurationProjectionV2
	| DeploymentConfigurationProjectionV3;

export type DeploymentConfigurationState =
	| {
			kind: "ready";
			configuration: DeploymentConfiguration;
			browserRefreshAt?: number;
	  }
	| {
			kind: "unavailable";
			retryable: boolean;
	  };

export function isRetryableDeploymentConfigurationError(
	error: unknown,
): boolean {
	return (
		error instanceof Error &&
		(!("retryable" in error) || error.retryable === true)
	);
}

function unavailable(error: { retryable?: boolean } | undefined) {
	return {
		kind: "unavailable" as const,
		retryable: error?.retryable !== false,
	};
}

export const unavailableDeploymentConfiguration: DeploymentConfigurationProjectionV2 =
	{
		modelCatalog: {
			endpoints: [],
			revision: null,
			status: "unavailable",
		},
		schemaVersion: 2,
		status: "unavailable",
		templates: [],
	};

function httpDate(value: string | null) {
	const date = Date.parse(value ?? "");
	return Number.isFinite(date) && new Date(date).toUTCString() === value
		? date
		: Number.NaN;
}

function currentBrowserConfiguration(
	state: Extract<DeploymentConfigurationState, { kind: "ready" }>,
): DeploymentConfiguration {
	const configuration = state.configuration;
	if (
		configuration.schemaVersion !== 3 ||
		(state.browserRefreshAt ?? 0) > Date.now()
	)
		return configuration;
	return {
		...configuration,
		templates: configuration.templates.map((row) =>
			row.browser.status === "available"
				? {
						...row,
						browser: { status: "unavailable", reason: "unknown" } as const,
					}
				: row,
		),
	};
}

export function projectDeploymentConfiguration(
	state: DeploymentConfigurationState | undefined,
	error?: unknown,
	isError = false,
) {
	return {
		configuration:
			!isError && state?.kind === "ready"
				? currentBrowserConfiguration(state)
				: unavailableDeploymentConfiguration,
		retryable: isError
			? isRetryableDeploymentConfigurationError(error)
			: state?.kind === "ready"
				? state.configuration.status !== "unavailable" &&
					state.configuration.modelCatalog.status !== "unavailable"
				: state?.kind === "unavailable" && state.retryable,
	};
}

/**
 * 默认 Key 新建申请从独立候选接口读取模型，只要求部署配置 populated；凭证式与旧编辑流程仍要求
 * 部署配置与模型目录的 status 都是 populated（不是读取失败 unavailable、
 * 过期 stale 或 empty）。否则申请页顶部的部署状态说明「部署选项需要刷新后才能提交标准模板申请。」（或请
 * 联系管理员），创建与修改标准模板申请都按它拦下、不发请求（#3389 N13-09）。status 为 populated 而模板为空
 * 时不在这里判断：创建申请按「部署没有标准模板」、修改申请按「已移除模板」拦下，下一步是联系管理员或新建
 * 申请，不显示部署状态说明。
 */
export function deploymentConfigurationUsable(
	configuration: DeploymentConfiguration,
	keyCandidates = false,
) {
	return (
		configuration.status === "populated" &&
		(keyCandidates || configuration.modelCatalog.status === "populated")
	);
}

export async function loadDeploymentConfiguration(
	client?: Client,
	version: 2 | 3 = 3,
): Promise<DeploymentConfigurationState> {
	const options = {
		client,
		responseStyle: "fields" as const,
		throwOnError: false as const,
	};
	const startedAt = Date.now();
	let result =
		version === 3
			? await getDeploymentConfigurationV3(options)
			: await getDeploymentConfigurationV2(options);
	const legacyFallback =
		version === 3 &&
		result.response?.status === 404 &&
		!PilotProtocolErrorV1Schema.safeParse(result.error).success;
	if (legacyFallback) result = await getDeploymentConfigurationV2(options);
	const status = result.response?.status;
	if (status === 401 || status === 403)
		return unavailable({ retryable: false });
	if (status !== 200) return unavailable(result.error);
	const schema =
		version === 3 && !legacyFallback
			? DeploymentConfigurationProjectionV3Schema
			: DeploymentConfigurationProjectionV2Schema;
	const parsed = schema.safeParse(result.data);
	if (!parsed.success) return unavailable({ retryable: false });
	const configuration = parsed.data;
	if (
		configuration.schemaVersion === 3 &&
		configuration.templates.some((row) => row.browser.status === "available") &&
		result.response
	) {
		const ttl =
			httpDate(result.response.headers.get("Expires")) -
			httpDate(result.response.headers.get("Date"));
		if (Number.isFinite(ttl))
			return {
				kind: "ready",
				configuration,
				browserRefreshAt: startedAt + Math.max(0, ttl),
			};
	}
	return { kind: "ready", configuration };
}

/**
 * 模板就绪原因（PRD §4、§16「未就绪项展示原因」）：就绪列表、所选模板提示与「标准模板」字段错误共用。
 * 验证过期（验证证据与当前登记不符或超出有效期）刷新后仍是过期，要等平台重新验证，只说明原因、不引导
 * 刷新；只有这次没能读到验证结果时刷新即可确认（#3351 N11-01）。
 */
export const templateReadinessMessages = {
	ready: "可申请",
	unregistered: "尚未登记，请联系平台管理员。",
	unverified: "尚未完成真实运行与模型验证。",
	failed: "验证失败，暂不可申请。",
	disabled: "模板已停用。",
	stale: "模板验证已过期，需等待平台重新验证。",
	unavailable: "暂时无法读取验证结果，请刷新后重试。",
} as const;

const browserReasonLabels = {
	unregistered: "模板尚未登记",
	missing_receipt: "尚无验收回执",
	unreadable: "无法读取验收回执",
	binding_mismatch: "验收回执与当前发布或配置不符",
	expired: "验收回执已过期",
	failed: "验收失败",
	blocked: "验收受阻",
	unknown: "验收结果待核实",
};

const browserCheckLabels = {
	navigation: browserOperationLabels.navigate,
	observation: browserOperationLabels.observe,
	interaction: browserOperationLabels.interact,
	approval: "外部操作确认",
	files: browserOperationLabels.files,
	handoff: browserOperationLabels.handoff,
	isolation: "会话隔离",
	recovery: "恢复",
	securityNegative: "越权拒绝",
};

export function templateBrowserMessage(browser: DeploymentTemplateBrowserV1) {
	const label = `浏览器${browserStatusLabels[browser.status]}`;
	if (browser.status === "available") {
		const operations = browser.operations.map(
			(operation) => browserOperationLabels[operation],
		);
		return `${label} · ${operations.join("、")}`;
	}
	const check = browser.check ? `（${browserCheckLabels[browser.check]}）` : "";
	return `${label} · ${browserReasonLabels[browser.reason]}${check}`;
}

/**
 * 部署选项读取失败（部署配置不可用）时就绪列表每一项的原因：读不到就绪状态，不按「尚未登记」说明；下一步
 * 与同页的部署状态说明一致——可重试时重新加载部署选项，不可重试时联系管理员（PRD §4、§16「未就绪项展示
 * 原因」，#3389 N13-08）。
 */
export function unreadableTemplateReadinessMessage(retryable: boolean) {
	return retryable
		? "暂时无法读取就绪状态，请重新加载部署选项。"
		: "暂时无法读取就绪状态，请联系管理员。";
}

/**
 * 部署尚未登记任何标准模板时，就绪列表仍列出 M1 首发的四个模板并说明原因（PRD §4、§16
 * 「未就绪项显示原因」）；显示名按 PRD 模板名，不外露模板 ID（#3291 N9-2-01）。部署选项读取失败时同样
 * 列出这四项（原因见 unreadableTemplateReadinessMessage），已选模板的下拉也按这里的显示名显示（#3389 N13-08）。
 */
const fallbackStandardTemplates = [
	{ templateId: "codex", displayName: "Codex" },
	{ templateId: "claude", displayName: "Claude" },
	{ templateId: "opencode", displayName: "OpenCode" },
	{ templateId: "pi", displayName: "Pi" },
] as const;

export function applicationTemplateChoices(
	configuration: DeploymentConfiguration,
): (DeploymentConfigurationProjectionV2["templates"][number] & {
	browser?: DeploymentTemplateBrowserV1;
})[] {
	return configuration.templates.length > 0
		? configuration.templates
		: fallbackStandardTemplates.map(({ templateId, displayName }) => ({
				templateId,
				displayName,
				connectionEnabled: false,
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				readiness: { state: "unregistered" as const, revision: null },
			}));
}

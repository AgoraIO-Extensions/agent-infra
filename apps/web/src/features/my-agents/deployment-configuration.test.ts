import { afterEach, describe, expect, it, vi } from "vitest";

import { createClient } from "../../pilot/generated-v2/client/index.js";
import {
	applicationTemplateChoices,
	type DeploymentConfigurationState,
	deploymentConfigurationUsable,
	loadDeploymentConfiguration,
	projectDeploymentConfiguration,
	templateReadinessMessages,
	unavailableDeploymentConfiguration,
	unreadableTemplateReadinessMessage,
} from "./deployment-configuration.js";
import { deploymentConfiguration } from "./test-fixtures.js";

describe("loadDeploymentConfiguration", () => {
	afterEach(() => vi.useRealTimers());
	const legacyPath = "/api/v2/deployment/configuration";
	const path = "/api/v3/deployment/configuration";
	function readDirectory(respond: (path: string) => Response) {
		return loadDeploymentConfiguration(
			createClient({
				baseUrl: "https://platform.example.test",
				fetch: async (input) =>
					respond(new URL((input as Request).url).pathname),
			}),
		);
	}

	const current = {
		...deploymentConfiguration,
		schemaVersion: 3,
		templates: deploymentConfiguration.templates.map((template) => ({
			...template,
			browser: { status: "available", operations: ["observe", "files"] },
		})),
	};
	const serverTime = Date.UTC(2026, 1, 2);
	const headers = {
		Date: new Date(serverTime).toUTCString(),
		Expires: new Date(serverTime + 10_000).toUTCString(),
	};

	it("expires browser evidence from request start even with delayed delivery and different clocks", async () => {
		const localStart = Date.UTC(2042, 4, 6);
		vi.useFakeTimers({ now: localStart });
		expect(
			await readDirectory((url) => {
				vi.advanceTimersByTime(3500);
				return Response.json(url === path ? current : deploymentConfiguration, {
					headers,
				});
			}),
		).toEqual({
			kind: "ready",
			configuration: current,
			browserRefreshAt: localStart + 10_000,
		});
	});

	it.each([
		{},
		{ ...headers, Date: "0" },
		{ ...headers, Expires: "bad date" },
		{ ...headers, Expires: headers.Date },
	])(
		"withholds positive rows without a usable evidence lifetime",
		async (invalid) => {
			vi.useFakeTimers({ now: Date.UTC(2042, 4, 6) });
			const state = await readDirectory(() =>
				Response.json(current, { headers: invalid as HeadersInit }),
			);
			const result = projectDeploymentConfiguration(
				state,
				undefined,
				false,
			).configuration;
			expect(result.status).toBe("populated");
			expect(result.modelCatalog).toEqual(current.modelCatalog);
			expect(result.templates[0]).toMatchObject({
				templateId: "codex",
				browser: { status: "unavailable", reason: "unknown" },
			});
		},
	);

	it("uses the legacy directory when the V3 route is absent", async () => {
		const requests: string[] = [];
		const result = await readDirectory((url) => {
			requests.push(url);
			return url === legacyPath
				? Response.json(deploymentConfiguration)
				: new Response("404 Not Found", { status: 404 });
		});
		expect(requests).toEqual([path, legacyPath]);
		expect(result).toEqual({
			kind: "ready",
			configuration: deploymentConfiguration,
		});
	});

	it.each([401, 403, 503, 200])(
		"keeps a failed or invalid V3 read unavailable (HTTP %i)",
		async (status) => {
			const requests: string[] = [];
			const result = await readDirectory((url) => {
				requests.push(url);
				if (url === legacyPath || status === 200)
					return Response.json(deploymentConfiguration);
				return Response.json({ retryable: status === 503 }, { status });
			});
			expect(result).toEqual({
				kind: "unavailable",
				retryable: status === 503,
			});
			expect(requests).toEqual([path]);
		},
	);
	it("keeps an explicit resource denial on the current route", async () => {
		const result = await readDirectory((url) =>
			url === path
				? Response.json(
						{
							schemaVersion: 1,
							code: "RESOURCE_UNAVAILABLE",
							message: "Unavailable",
							traceId: "directory-denied",
							retryable: false,
						},
						{ status: 404 },
					)
				: Response.json(deploymentConfiguration),
		);
		expect(result).toEqual({ kind: "unavailable", retryable: false });
	});
});

describe("applicationTemplateChoices", () => {
	// #3291 N9-2-01：部署没有登记标准模板时，就绪列表仍列出四个首发模板，显示名按 PRD §4，不外露模板 ID。
	it("names the four fallback standard templates without exposing their IDs", () => {
		const choices = applicationTemplateChoices({
			...deploymentConfiguration,
			templates: [],
		});
		expect(
			choices.map(({ templateId, displayName }) => [templateId, displayName]),
		).toEqual([
			["codex", "Codex"],
			["claude", "Claude"],
			["opencode", "OpenCode"],
			["pi", "Pi"],
		]);
		expect(
			choices.every(({ readiness }) => readiness?.state === "unregistered"),
		).toBe(true);
		expect(
			applicationTemplateChoices(unavailableDeploymentConfiguration).map(
				({ displayName }) => displayName,
			),
		).toEqual(["Codex", "Claude", "OpenCode", "Pi"]);
	});

	it("keeps the deployment's registered templates as they are", () => {
		expect(applicationTemplateChoices(deploymentConfiguration)).toBe(
			deploymentConfiguration.templates,
		);
	});
});

describe("templateReadinessMessages", () => {
	// #3351 N11-01：只有暂时读不到验证结果时刷新能解决；验证过期（证据与当前登记不符或超出有效期）
	// 刷新后仍是过期，与验证失败、停用、未验证、未登记一样只说明原因，不引导刷新。
	it("only suggests a refresh when the verification result could not be read", () => {
		expect(templateReadinessMessages.stale).toBe(
			"模板验证已过期，需等待平台重新验证。",
		);
		expect(
			Object.entries(templateReadinessMessages)
				.filter(([, message]) => message.includes("刷新"))
				.map(([state]) => state),
		).toEqual(["unavailable"]);
	});

	// #3389 N13-08：部署选项读取失败时读不到就绪状态，不按「尚未登记」说明；下一步与部署状态说明一致。
	it("explains an unreadable deployment with the same next step as the deployment status", () => {
		expect(unreadableTemplateReadinessMessage(true)).toBe(
			"暂时无法读取就绪状态，请重新加载部署选项。",
		);
		expect(unreadableTemplateReadinessMessage(false)).toBe(
			"暂时无法读取就绪状态，请联系管理员。",
		);
		for (const retryable of [true, false])
			expect(unreadableTemplateReadinessMessage(retryable)).not.toContain(
				"登记",
			);
	});
});

describe("deploymentConfigurationUsable", () => {
	// #3389 N13-09：部署状态说明「部署选项需要刷新后才能提交标准模板申请。」出现的条件，创建与修改
	// 标准模板申请都按它拦下。
	it("needs both the deployment and its model catalog to be populated", () => {
		expect(deploymentConfigurationUsable(deploymentConfiguration)).toBe(true);
		expect(
			deploymentConfigurationUsable(unavailableDeploymentConfiguration),
		).toBe(false);
		for (const status of ["empty", "stale", "unavailable"] as const) {
			expect(
				deploymentConfigurationUsable({ ...deploymentConfiguration, status }),
			).toBe(false);
			expect(
				deploymentConfigurationUsable({
					...deploymentConfiguration,
					modelCatalog: { ...deploymentConfiguration.modelCatalog, status },
				}),
			).toBe(false);
		}
	});
});

describe("projectDeploymentConfiguration", () => {
	it("drops cached ready data when the current read fails", () => {
		const state: DeploymentConfigurationState = {
			kind: "ready",
			configuration: deploymentConfiguration,
		};
		const result = projectDeploymentConfiguration(
			state,
			Object.assign(new Error("temporarily unavailable"), { retryable: true }),
			true,
		);

		expect(result.configuration.status).toBe("unavailable");
		expect(result.configuration.modelCatalog.endpoints).toEqual([]);
		expect(result.retryable).toBe(true);
	});

	it("keeps successful projections and their retry classification", () => {
		const state: DeploymentConfigurationState = {
			kind: "ready",
			configuration: deploymentConfiguration,
		};

		expect(projectDeploymentConfiguration(state, undefined, false)).toEqual({
			configuration: deploymentConfiguration,
			retryable: true,
		});
	});

	it("does not invent retryability for an unavailable projection", () => {
		const state: DeploymentConfigurationState = {
			kind: "ready",
			configuration: {
				...deploymentConfiguration,
				status: "unavailable",
				modelCatalog: {
					...deploymentConfiguration.modelCatalog,
					status: "unavailable",
				},
			},
		};

		expect(projectDeploymentConfiguration(state, undefined, false)).toEqual({
			configuration: state.configuration,
			retryable: false,
		});
	});
});

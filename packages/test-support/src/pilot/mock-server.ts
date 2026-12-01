import {
	agentCreationFailureOpenApiPathsV1,
	agentDetailOpenApiPathsV1,
	pilotBrowserHttpOpenApiPathsV1,
	pilotBrowserHttpOpenApiPathsV2,
} from "@agent-infra/contracts/pilot";
import { pilotAgentDetailFromV2 } from "./agent-detail.ts";

export type PilotAgentMockResponseV1 = {
	readonly status: number;
	readonly body: unknown;
};

type PilotAgentMockResponderV1<TArgs extends readonly unknown[]> =
	| PilotAgentMockResponseV1
	| ((...args: TArgs) => PilotAgentMockResponseV1);

export type PilotAgentMockServerScenarioV1 = {
	readonly getCurrentSession?: PilotAgentMockResponderV1<[Request]>;
	readonly listMyWorkspaceSnapshots?: PilotAgentMockResponderV1<[Request]>;
	readonly getDeploymentConfiguration?: PilotAgentMockResponderV1<[Request]>;
	readonly listAgents: PilotAgentMockResponderV1<[Request]>;
	readonly getAgent: PilotAgentMockResponderV1<[Request, string]>;
	/**
	 * GET /api/v2/agents/{agentId}/detail（#2910）。未提供时由 getAgent 的 V2 响应派生，
	 * Owner 均为 active；错误响应原样返回。
	 */
	readonly getAgentDetail?: PilotAgentMockResponderV1<[Request, string]>;
	/** 创建失败类别（#3034）；未提供时按不可读处理（404），页面不展示原因。 */
	readonly getAgentCreationFailure?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	readonly getAgentDefaultRelayKey?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	/**
	 * Owner 完整可用范围（#4283）。未提供时由 getAgent 的 V2 响应派生，只含人员条目，
	 * 管理修订取投影的 managementRevision（没有时为 0）；getAgent 不是 200 时按不可读处理（404）。
	 */
	readonly getAgentAvailability?: PilotAgentMockResponderV1<[Request, string]>;
	readonly listAgentApplications?: PilotAgentMockResponderV1<[Request]>;
	readonly createAgentApplication?: PilotAgentMockResponderV1<[Request]>;
	readonly getAgentApplication?: PilotAgentMockResponderV1<[Request, string]>;
	readonly updateAgentConfiguration?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	readonly updateAgentApplication?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	readonly withdrawAgentApplication?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	readonly listPendingAgentApplications?: PilotAgentMockResponderV1<[Request]>;
	readonly decideAgentApplication?: PilotAgentMockResponderV1<
		[Request, string]
	>;
	readonly commandAgentLifecycle?: PilotAgentMockResponderV1<[Request, string]>;
};

export type PilotAgentMockServerV1 = {
	readonly fetch: typeof fetch;
	readonly requests: readonly Request[];
};

type Schema = { parse(input: unknown): unknown };
type JsonRequestBody = {
	readonly content: {
		readonly "application/json": { readonly schema: Schema };
	};
};
type Operation = {
	readonly requestParams: {
		readonly path?: Schema;
		readonly query?: Schema;
		readonly header?: Schema;
	};
	readonly requestBody?: JsonRequestBody;
	readonly responses: Record<
		string,
		{
			readonly content: {
				readonly "application/json": { readonly schema: Schema };
			};
		}
	>;
};

function validateResponse(
	operation: Operation,
	response: PilotAgentMockResponseV1,
) {
	if (!Number.isInteger(response.status)) {
		throw new TypeError("Pilot Agent Mock Server response status is invalid");
	}
	const schema =
		operation.responses[String(response.status)]?.content["application/json"]
			?.schema;
	if (!schema) {
		throw new TypeError("Pilot Agent Mock Server response is not declared");
	}
	schema.parse(response.body);
}

function validateStaticResponse<TArgs extends readonly unknown[]>(
	responder: PilotAgentMockResponderV1<TArgs> | undefined,
	operation: Operation,
) {
	if (responder !== undefined && typeof responder !== "function") {
		validateResponse(operation, responder);
	}
}

async function validateJsonRequestBody(operation: Operation, request: Request) {
	const schema = operation.requestBody?.content["application/json"].schema;
	if (!schema) {
		throw new TypeError("Pilot Agent Mock Server request body is not declared");
	}
	schema.parse(await request.clone().json());
}

function jsonResponse(response: PilotAgentMockResponseV1) {
	return new Response(JSON.stringify(response.body), {
		status: response.status,
		headers: { "Content-Type": "application/json" },
	});
}

function resolveResponse<TArgs extends readonly unknown[]>(
	responder: PilotAgentMockResponderV1<TArgs>,
	...args: TArgs
) {
	return typeof responder === "function" ? responder(...args) : responder;
}

export function createPilotAgentMockServerV1(
	scenario: PilotAgentMockServerScenarioV1,
): PilotAgentMockServerV1 {
	return createPilotAgentMockServer(scenario, 1);
}

export function createPilotAgentMockServerV2(
	scenario: PilotAgentMockServerScenarioV1,
): PilotAgentMockServerV1 {
	return createPilotAgentMockServer(scenario, 2);
}

function createPilotAgentMockServer(
	scenario: PilotAgentMockServerScenarioV1,
	version: 1 | 2,
): PilotAgentMockServerV1 {
	function operation(path: string, method: string): Operation {
		const paths =
			version === 1 || path === "/api/v1/session"
				? pilotBrowserHttpOpenApiPathsV1
				: pilotBrowserHttpOpenApiPathsV2;
		const key =
			version === 2 && path !== "/api/v1/session"
				? path.replace("/api/v1/", "/api/v2/")
				: path;
		const found = (
			paths as unknown as Record<string, Record<string, Operation>>
		)[key]?.[method];
		if (!found)
			throw new TypeError("Pilot Agent Mock Server operation is missing");
		return found;
	}
	const listAgentsOperation = operation("/api/v1/agents", "get");
	const getCurrentSessionOperation = operation("/api/v1/session", "get");
	const listMyWorkspaceSnapshotsOperation =
		version === 2
			? operation("/api/v2/me/workspace-snapshots", "get")
			: undefined;
	const getDeploymentConfigurationOperation =
		version === 2
			? operation("/api/v2/deployment/configuration", "get")
			: undefined;
	const getAgentOperation = operation("/api/v1/agents/{agentId}", "get");
	const getAgentDetailOperation =
		version === 2
			? (agentDetailOpenApiPathsV1["/api/v2/agents/{agentId}/detail"]
					.get as unknown as Operation)
			: undefined;
	const getAgentDefaultRelayKeyOperation =
		version === 2
			? operation("/api/v2/agents/{agentId}/default-relay-key", "get")
			: undefined;
	const getAgentAvailabilityOperation =
		version === 2
			? operation("/api/v2/agents/{agentId}/configuration/availability", "get")
			: undefined;
	const getAgentConnectionAssociationOperation =
		version === 2
			? operation("/api/v2/agents/{agentId}/connection-association", "get")
			: undefined;
	const getAgentCreationFailureOperation =
		version === 2
			? (agentCreationFailureOpenApiPathsV1[
					"/api/v2/agents/{agentId}/creation-failure"
				].get as unknown as Operation)
			: undefined;
	const updateAgentConfigurationOperation = operation(
		"/api/v1/agents/{agentId}/configuration",
		"put",
	);
	const listAgentApplicationsOperation = operation(
		"/api/v1/agent-applications",
		"get",
	);
	const createAgentApplicationOperation = operation(
		"/api/v1/agent-applications",
		"post",
	);
	const getAgentApplicationOperation = operation(
		"/api/v1/agent-applications/{applicationId}",
		"get",
	);
	const updateAgentApplicationOperation = operation(
		"/api/v1/agent-applications/{applicationId}",
		"put",
	);
	const withdrawAgentApplicationOperation = operation(
		"/api/v1/agent-applications/{applicationId}/withdraw",
		"post",
	);
	const listPendingAgentApplicationsOperation = operation(
		"/api/v1/admin/agent-applications",
		"get",
	);
	const decideAgentApplicationOperation = operation(
		"/api/v1/admin/agent-applications/{applicationId}/decision",
		"post",
	);
	const commandAgentLifecycleOperation = operation(
		"/api/v1/agents/{agentId}/lifecycle",
		"post",
	);

	validateStaticResponse(
		scenario.getCurrentSession,
		getCurrentSessionOperation,
	);
	if (getDeploymentConfigurationOperation) {
		validateStaticResponse(
			scenario.getDeploymentConfiguration,
			getDeploymentConfigurationOperation,
		);
	}
	validateStaticResponse(scenario.listAgents, listAgentsOperation);
	if (listMyWorkspaceSnapshotsOperation)
		validateStaticResponse(
			scenario.listMyWorkspaceSnapshots,
			listMyWorkspaceSnapshotsOperation,
		);
	validateStaticResponse(scenario.getAgent, getAgentOperation);
	if (getAgentDetailOperation) {
		validateStaticResponse(scenario.getAgentDetail, getAgentDetailOperation);
	}
	if (getAgentDefaultRelayKeyOperation) {
		validateStaticResponse(
			scenario.getAgentDefaultRelayKey,
			getAgentDefaultRelayKeyOperation,
		);
	}
	if (getAgentCreationFailureOperation) {
		validateStaticResponse(
			scenario.getAgentCreationFailure,
			getAgentCreationFailureOperation,
		);
	}
	validateStaticResponse(
		scenario.updateAgentConfiguration,
		updateAgentConfigurationOperation,
	);
	validateStaticResponse(
		scenario.listAgentApplications,
		listAgentApplicationsOperation,
	);
	validateStaticResponse(
		scenario.createAgentApplication,
		createAgentApplicationOperation,
	);
	validateStaticResponse(
		scenario.getAgentApplication,
		getAgentApplicationOperation,
	);
	validateStaticResponse(
		scenario.updateAgentApplication,
		updateAgentApplicationOperation,
	);
	validateStaticResponse(
		scenario.withdrawAgentApplication,
		withdrawAgentApplicationOperation,
	);
	validateStaticResponse(
		scenario.listPendingAgentApplications,
		listPendingAgentApplicationsOperation,
	);
	validateStaticResponse(
		scenario.decideAgentApplication,
		decideAgentApplicationOperation,
	);
	validateStaticResponse(
		scenario.commandAgentLifecycle,
		commandAgentLifecycleOperation,
	);

	const requests: Request[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);
		const url = new URL(request.url);
		const routingPath =
			version === 1 || url.pathname === "/api/v1/session"
				? url.pathname
				: url.pathname.startsWith("/api/v2/")
					? url.pathname.replace("/api/v2/", "/api/v1/")
					: "/unsupported-version";

		if (
			request.method === "GET" &&
			routingPath === "/api/v1/session" &&
			scenario.getCurrentSession !== undefined
		) {
			const responder = scenario.getCurrentSession;
			const response =
				typeof responder === "function" ? responder(request) : responder;
			validateResponse(getCurrentSessionOperation, response);
			return jsonResponse(response);
		}
		if (
			request.method === "GET" &&
			url.pathname === "/api/v2/me/workspace-snapshots" &&
			listMyWorkspaceSnapshotsOperation
		) {
			const response = scenario.listMyWorkspaceSnapshots
				? resolveResponse(scenario.listMyWorkspaceSnapshots, request)
				: {
						status: 200,
						body: [],
					};
			validateResponse(listMyWorkspaceSnapshotsOperation, response);
			return jsonResponse(response);
		}

		if (
			request.method === "GET" &&
			url.pathname ===
				(version === 2
					? "/api/v2/deployment/configuration"
					: "/api/v1/deployment/configuration") &&
			getDeploymentConfigurationOperation &&
			scenario.getDeploymentConfiguration !== undefined
		) {
			const responder = scenario.getDeploymentConfiguration;
			const response =
				typeof responder === "function" ? responder(request) : responder;
			validateResponse(getDeploymentConfigurationOperation, response);
			return jsonResponse(response);
		}

		if (request.method === "GET" && routingPath === "/api/v1/agents") {
			listAgentsOperation.requestParams.query?.parse(
				Object.fromEntries(url.searchParams),
			);
			const response =
				typeof scenario.listAgents === "function"
					? scenario.listAgents(request)
					: scenario.listAgents;
			validateResponse(listAgentsOperation, response);
			return jsonResponse(response);
		}

		if (
			request.method === "POST" &&
			routingPath === "/api/v1/agent-applications" &&
			scenario.createAgentApplication !== undefined
		) {
			createAgentApplicationOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			await validateJsonRequestBody(createAgentApplicationOperation, request);
			const responder = scenario.createAgentApplication;
			const response =
				typeof responder === "function" ? responder(request) : responder;
			validateResponse(createAgentApplicationOperation, response);
			return jsonResponse(response);
		}

		const configurationAgentId =
			/^\/api\/v1\/agents\/([^/]+)\/configuration$/.exec(routingPath)?.[1];
		if (
			request.method === "PUT" &&
			configurationAgentId !== undefined &&
			scenario.updateAgentConfiguration !== undefined
		) {
			const agentId = decodeURIComponent(configurationAgentId);
			updateAgentConfigurationOperation.requestParams.path?.parse({ agentId });
			updateAgentConfigurationOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			await validateJsonRequestBody(updateAgentConfigurationOperation, request);
			const responder = scenario.updateAgentConfiguration;
			const response =
				typeof responder === "function"
					? responder(request, agentId)
					: responder;
			validateResponse(updateAgentConfigurationOperation, response);
			return jsonResponse(response);
		}

		if (
			request.method === "GET" &&
			routingPath === "/api/v1/admin/agent-applications" &&
			scenario.listPendingAgentApplications !== undefined
		) {
			listPendingAgentApplicationsOperation.requestParams.query?.parse(
				Object.fromEntries(url.searchParams),
			);
			const responder = scenario.listPendingAgentApplications;
			const response =
				typeof responder === "function" ? responder(request) : responder;
			validateResponse(listPendingAgentApplicationsOperation, response);
			return jsonResponse(response);
		}

		const decisionApplicationId =
			/^\/api\/v1\/admin\/agent-applications\/([^/]+)\/decision$/.exec(
				routingPath,
			)?.[1];
		if (
			request.method === "POST" &&
			decisionApplicationId !== undefined &&
			scenario.decideAgentApplication !== undefined
		) {
			const applicationId = decodeURIComponent(decisionApplicationId);
			decideAgentApplicationOperation.requestParams.path?.parse({
				applicationId,
			});
			decideAgentApplicationOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			await validateJsonRequestBody(decideAgentApplicationOperation, request);
			const responder = scenario.decideAgentApplication;
			const response =
				typeof responder === "function"
					? responder(request, applicationId)
					: responder;
			validateResponse(decideAgentApplicationOperation, response);
			return jsonResponse(response);
		}

		const lifecycleAgentId = /^\/api\/v1\/agents\/([^/]+)\/lifecycle$/.exec(
			routingPath,
		)?.[1];
		if (
			request.method === "POST" &&
			lifecycleAgentId !== undefined &&
			scenario.commandAgentLifecycle !== undefined
		) {
			const agentId = decodeURIComponent(lifecycleAgentId);
			commandAgentLifecycleOperation.requestParams.path?.parse({ agentId });
			commandAgentLifecycleOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			await validateJsonRequestBody(commandAgentLifecycleOperation, request);
			const responder = scenario.commandAgentLifecycle;
			const response =
				typeof responder === "function"
					? responder(request, agentId)
					: responder;
			validateResponse(commandAgentLifecycleOperation, response);
			return jsonResponse(response);
		}

		if (
			request.method === "GET" &&
			routingPath === "/api/v1/agent-applications" &&
			scenario.listAgentApplications !== undefined
		) {
			listAgentApplicationsOperation.requestParams.query?.parse(
				Object.fromEntries(url.searchParams),
			);
			const responder = scenario.listAgentApplications;
			const response =
				typeof responder === "function" ? responder(request) : responder;
			validateResponse(listAgentApplicationsOperation, response);
			return jsonResponse(response);
		}

		const withdrawalApplicationId =
			/^\/api\/v1\/agent-applications\/([^/]+)\/withdraw$/.exec(
				routingPath,
			)?.[1];
		if (
			request.method === "POST" &&
			withdrawalApplicationId !== undefined &&
			scenario.withdrawAgentApplication !== undefined
		) {
			const applicationId = decodeURIComponent(withdrawalApplicationId);
			withdrawAgentApplicationOperation.requestParams.path?.parse({
				applicationId,
			});
			withdrawAgentApplicationOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			const responder = scenario.withdrawAgentApplication;
			const response =
				typeof responder === "function"
					? responder(request, applicationId)
					: responder;
			validateResponse(withdrawAgentApplicationOperation, response);
			return jsonResponse(response);
		}

		const applicationIdPath = /^\/api\/v1\/agent-applications\/([^/]+)$/.exec(
			routingPath,
		)?.[1];
		if (
			request.method === "PUT" &&
			applicationIdPath !== undefined &&
			scenario.updateAgentApplication !== undefined
		) {
			const applicationId = decodeURIComponent(applicationIdPath);
			updateAgentApplicationOperation.requestParams.path?.parse({
				applicationId,
			});
			updateAgentApplicationOperation.requestParams.header?.parse({
				"Idempotency-Key": request.headers.get("Idempotency-Key"),
			});
			await validateJsonRequestBody(updateAgentApplicationOperation, request);
			const responder = scenario.updateAgentApplication;
			const response =
				typeof responder === "function"
					? responder(request, applicationId)
					: responder;
			validateResponse(updateAgentApplicationOperation, response);
			return jsonResponse(response);
		}
		if (
			request.method === "GET" &&
			applicationIdPath !== undefined &&
			scenario.getAgentApplication !== undefined
		) {
			const applicationId = decodeURIComponent(applicationIdPath);
			getAgentApplicationOperation.requestParams.path?.parse({ applicationId });
			const responder = scenario.getAgentApplication;
			const response =
				typeof responder === "function"
					? responder(request, applicationId)
					: responder;
			validateResponse(getAgentApplicationOperation, response);
			return jsonResponse(response);
		}

		const agentIdPath = /^\/api\/v1\/agents\/([^/]+)$/.exec(routingPath)?.[1];
		const detailAgentIdPath = /^\/api\/v1\/agents\/([^/]+)\/detail$/.exec(
			routingPath,
		)?.[1];
		if (
			request.method === "GET" &&
			detailAgentIdPath !== undefined &&
			getAgentDetailOperation !== undefined
		) {
			const agentId = decodeURIComponent(detailAgentIdPath);
			getAgentDetailOperation.requestParams.path?.parse({ agentId });
			let response: PilotAgentMockResponseV1;
			if (scenario.getAgentDetail) {
				response = resolveResponse(scenario.getAgentDetail, request, agentId);
			} else {
				// 由 V2 详情派生：responder 看到的是对应的 V2 详情请求。
				const agentUrl = new URL(request.url);
				agentUrl.pathname = agentUrl.pathname.replace(/\/detail$/, "");
				const agent = resolveResponse(
					scenario.getAgent,
					new Request(agentUrl, request),
					agentId,
				);
				validateResponse(getAgentOperation, agent);
				response =
					agent.status === 200
						? {
								status: 200,
								body: pilotAgentDetailFromV2(
									agent.body as Parameters<typeof pilotAgentDetailFromV2>[0],
								),
							}
						: agent;
			}
			validateResponse(getAgentDetailOperation, response);
			return jsonResponse(response);
		}
		if (
			version === 2 &&
			request.method === "GET" &&
			/^\/api\/v2\/agents\/[^/]+\/maintenance-terminal\/access$/.test(
				url.pathname,
			)
		) {
			return jsonResponse({
				status: 403,
				body: {
					schemaVersion: 1,
					code: "FORBIDDEN",
					message: "Forbidden.",
					retryable: false,
					traceId: "trace-mock-maintenance-terminal",
				},
			});
		}
		if (
			version === 2 &&
			request.method === "GET" &&
			/^\/api\/v2\/agents\/[^/]+\/personal-runtime$/.test(url.pathname)
		) {
			const response = {
				status: 200,
				body: { revision: 0, target: null, services: [] },
			};
			validateResponse(
				operation("/api/v2/agents/{agentId}/personal-runtime", "get"),
				response,
			);
			return jsonResponse(response);
		}
		if (
			version === 2 &&
			request.method === "GET" &&
			/^\/api\/v2\/agents\/[^/]+\/relay-authorization-services$/.test(
				url.pathname,
			)
		) {
			const response = { status: 200, body: { services: [] } };
			validateResponse(
				operation(
					"/api/v2/agents/{agentId}/relay-authorization-services",
					"get",
				),
				response,
			);
			return jsonResponse(response);
		}
		const defaultRelayKeyAgentIdPath =
			/^\/api\/v1\/agents\/([^/]+)\/default-relay-key$/.exec(routingPath)?.[1];
		if (
			version === 2 &&
			request.method === "GET" &&
			defaultRelayKeyAgentIdPath !== undefined &&
			getAgentDefaultRelayKeyOperation !== undefined
		) {
			getAgentDefaultRelayKeyOperation.requestParams.path?.parse({
				agentId: decodeURIComponent(defaultRelayKeyAgentIdPath),
			});
			const response = scenario.getAgentDefaultRelayKey
				? await resolveResponse(
						scenario.getAgentDefaultRelayKey,
						request,
						decodeURIComponent(defaultRelayKeyAgentIdPath),
					)
				: {
						status: 200,
						body: {
							schemaVersion: 1,
							isSet: false,
							keyVersion: null,
							configurationRevision: 1,
						},
					};
			validateResponse(getAgentDefaultRelayKeyOperation, response);
			return jsonResponse(response);
		}
		const availabilityAgentIdPath =
			/^\/api\/v1\/agents\/([^/]+)\/configuration\/availability$/.exec(
				routingPath,
			)?.[1];
		if (
			request.method === "GET" &&
			availabilityAgentIdPath !== undefined &&
			getAgentAvailabilityOperation !== undefined
		) {
			const agentId = decodeURIComponent(availabilityAgentIdPath);
			getAgentAvailabilityOperation.requestParams.path?.parse({ agentId });
			let response: PilotAgentMockResponseV1;
			if (scenario.getAgentAvailability) {
				response = await resolveResponse(
					scenario.getAgentAvailability,
					request,
					agentId,
				);
			} else {
				const agentUrl = new URL(request.url);
				agentUrl.pathname = agentUrl.pathname.replace(
					/\/configuration\/availability$/,
					"",
				);
				const agent = resolveResponse(
					scenario.getAgent,
					new Request(agentUrl, request),
					agentId,
				);
				validateResponse(getAgentOperation, agent);
				const body = agent.body as {
					configuration?: { availability?: unknown };
					managementRevision?: number;
				};
				response =
					agent.status === 200
						? {
								status: 200,
								body: {
									schemaVersion: 1,
									agentId,
									managementRevision: body.managementRevision ?? 0,
									availability: body.configuration?.availability ?? [],
								},
							}
						: {
								status: 404,
								body: {
									schemaVersion: 1,
									code: "RESOURCE_UNAVAILABLE",
									message: "Resource is unavailable.",
									retryable: false,
									traceId: "trace-mock-availability",
								},
							};
			}
			validateResponse(getAgentAvailabilityOperation, response);
			return jsonResponse(response);
		}
		// #4157：Agent 设置的 Connection 分区默认读到「未启用」，不关联任何外部 Consumer。
		const connectionAssociationAgentIdPath =
			/^\/api\/v1\/agents\/([^/]+)\/connection-association$/.exec(
				routingPath,
			)?.[1];
		if (
			request.method === "GET" &&
			connectionAssociationAgentIdPath !== undefined &&
			getAgentConnectionAssociationOperation !== undefined
		) {
			getAgentConnectionAssociationOperation.requestParams.path?.parse({
				agentId: decodeURIComponent(connectionAssociationAgentIdPath),
			});
			const response = {
				status: 200,
				body: {
					schemaVersion: 1,
					status: "not_enabled",
					source: null,
					associationRevision: null,
					automaticRegistrationAvailable: false,
				},
			};
			validateResponse(getAgentConnectionAssociationOperation, response);
			return jsonResponse(response);
		}
		const creationFailureAgentIdPath =
			/^\/api\/v1\/agents\/([^/]+)\/creation-failure$/.exec(routingPath)?.[1];
		if (
			request.method === "GET" &&
			creationFailureAgentIdPath !== undefined &&
			getAgentCreationFailureOperation !== undefined
		) {
			const agentId = decodeURIComponent(creationFailureAgentIdPath);
			getAgentCreationFailureOperation.requestParams.path?.parse({ agentId });
			const response = scenario.getAgentCreationFailure
				? resolveResponse(scenario.getAgentCreationFailure, request, agentId)
				: {
						status: 404,
						body: {
							schemaVersion: 1,
							code: "RESOURCE_UNAVAILABLE",
							message: "Resource is unavailable.",
							retryable: false,
							traceId: "trace-mock-creation-failure",
						},
					};
			validateResponse(getAgentCreationFailureOperation, response);
			return jsonResponse(response);
		}
		if (request.method === "GET" && agentIdPath !== undefined) {
			const agentId = decodeURIComponent(agentIdPath);
			getAgentOperation.requestParams.path?.parse({ agentId });
			const response =
				typeof scenario.getAgent === "function"
					? scenario.getAgent(request, agentId)
					: scenario.getAgent;
			validateResponse(getAgentOperation, response);
			return jsonResponse(response);
		}

		throw new Error(
			`Pilot Agent Mock Server does not handle ${request.method} ${routingPath}`,
		);
	};

	return { fetch, requests };
}

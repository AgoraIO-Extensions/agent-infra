import { createHmac, timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
	CODEX_SESSION_EXECUTOR_ATTESTATION_ENV,
	CODEX_SESSION_EXECUTOR_BINDING_ENV,
	type CodexRuntimeModelOption,
	validateCodexModelAccess,
	verifyCodexContainerBoundaryAdmissionV1,
	verifyCodexSessionExecutorBindingV1,
} from "@agent-infra/agent-runtime";
import {
	RuntimeModelConfigurationV3Schema,
	type RuntimeModelConfigurationV4,
	RuntimeModelConfigurationV4Schema,
	WorkloadReadinessBindingV1Schema,
} from "@agent-infra/contracts/runtime";

import { isRuntimeFileExchangeOriginV1 } from "./runtime-file-exchange.js";

export { readCodexInstalledSkillDeployment } from "./installed-skill.js";

function readWorkloadBinding(
	environment: NodeJS.ProcessEnv,
	key:
		| "AGENT_INFRA_RUNTIME_READINESS_BINDING"
		| "AGENT_INFRA_RUNTIME_ARCHIVE_READINESS_BINDING",
) {
	const raw = environment[key];
	if (raw === undefined) return undefined;
	try {
		const binding = WorkloadReadinessBindingV1Schema.parse(JSON.parse(raw));
		if (binding.agentId !== environment.AGENT_INFRA_RUNTIME_AGENT_ID)
			runtimeConfigurationInvalid();
		return binding;
	} catch {
		runtimeConfigurationInvalid();
	}
}

export function readWorkloadReadinessBindingV1(environment: NodeJS.ProcessEnv) {
	return readWorkloadBinding(
		environment,
		"AGENT_INFRA_RUNTIME_READINESS_BINDING",
	);
}

export function readWorkloadReadinessBindingV2(environment: NodeJS.ProcessEnv) {
	return readWorkloadBinding(
		environment,
		"AGENT_INFRA_RUNTIME_ARCHIVE_READINESS_BINDING",
	);
}

export const CODEX_PILOT_CONFIGURATION_VERSION = 2;

/** Worker-owned native isolation boundary. Linux Codex requires an explicit mode. */
export function readCodexIsolationMode(
	environment: NodeJS.ProcessEnv,
	serviceToken?: string,
) {
	const value = environment.AGENT_INFRA_RUNTIME_ISOLATION_MODE;
	if (value === "session-executor")
		return {
			mode: "session-executor" as const,
			sessionExecutorBinding: readCodexSessionExecutorBindingV1(
				environment,
				serviceToken,
			),
		};
	if (
		value !== "container-boundary" ||
		environment[CODEX_SESSION_EXECUTOR_BINDING_ENV] !== undefined ||
		environment[CODEX_SESSION_EXECUTOR_ATTESTATION_ENV] !== undefined ||
		environment.AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED !== "worker-v1"
	)
		runtimeConfigurationInvalid();
	try {
		return {
			mode: "container-boundary" as const,
			containerBoundary: verifyCodexContainerBoundaryAdmissionV1({
				agentId: environment.AGENT_INFRA_RUNTIME_AGENT_ID ?? "",
				scope: environment.AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE ?? "",
				attestation:
					environment.AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION ?? "",
				serviceToken: serviceToken ?? "",
			}),
		};
	} catch {
		runtimeConfigurationInvalid();
	}
}

/**
 * Provider workspace-write does not protect same-UID Host credential files.
 * Existing material stays on its original volume, and no native process starts
 * while that volume or mounted Connection secrets would be visible to tools.
 */
export async function assertCodexContainerBoundaryCredentialFilesAbsent(
	dataDirectory: string,
	environment: NodeJS.ProcessEnv,
) {
	if (
		Object.entries(environment).some(
			([key, value]) =>
				value !== undefined &&
				(key.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_") ||
					(key.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_") &&
						key !== "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_PUBLICATION") ||
					key === "AGENT_INFRA_RUNTIME_CONNECTION_PAT_BINDING_SECRET_FILE"),
		)
	)
		runtimeConfigurationInvalid();
	const retiredInput = await lstat(
		join(dataDirectory, "independent-client-input"),
	).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		return runtimeConfigurationInvalid();
	});
	if (retiredInput) runtimeConfigurationInvalid();
	const stateRoot = join(dataDirectory, "codex-driver.json.native");
	const conversations = join(stateRoot, "conversations");
	for (const directory of [dataDirectory, stateRoot, conversations]) {
		const entry = await lstat(directory).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				return runtimeConfigurationInvalid();
			},
		);
		if (!entry) return;
		if (!entry.isDirectory()) runtimeConfigurationInvalid();
	}
	for (const name of [
		"standard-mcp-input",
		"standard-mcp-oauth",
		"standard-mcp-export",
	]) {
		const entry = await lstat(join(conversations, name)).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				return runtimeConfigurationInvalid();
			},
		);
		if (entry) runtimeConfigurationInvalid();
	}
}

/**
 * Worker-issued Session scope for a non-Codex Session Pod (Claude, OpenCode,
 * Pi). Returns the verified `agentId:sessionId` scope, or undefined when the Pod
 * carries none. A partial, malformed or forged input is a configuration error,
 * never a silently weaker scope.
 */
export function readSessionScopeAttestationV1(
	environment: NodeJS.ProcessEnv,
	serviceToken?: string,
) {
	const scope = environment.AGENT_INFRA_RUNTIME_SESSION_SCOPE;
	const actual = environment.AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION;
	if (scope === undefined && actual === undefined) return undefined;
	if (
		scope === undefined ||
		actual === undefined ||
		!serviceToken ||
		(environment.AGENT_INFRA_RUNTIME_DRIVER === "codex" &&
			environment.AGENT_INFRA_RUNTIME_TRANSPORT !== "paseo-sdk-pod") ||
		!/^[\x21-\x7e]{1,256}$/.test(scope) ||
		!/^[A-Za-z0-9_-]{43}$/.test(actual)
	)
		runtimeConfigurationInvalid();
	const expected = createHmac("sha256", serviceToken as string)
		.update(`agent-infra-session-scope-v1\0${scope}`)
		.digest("base64url");
	if (!timingSafeEqual(Buffer.from(expected), Buffer.from(actual)))
		runtimeConfigurationInvalid();
	return scope;
}

export function readCodexSessionExecutorBindingV1(
	environment: NodeJS.ProcessEnv,
	serviceToken?: string,
) {
	try {
		if (
			environment.AGENT_INFRA_RUNTIME_DRIVER !== "codex" ||
			environment.AGENT_INFRA_RUNTIME_ISOLATION_MODE !== "session-executor" ||
			!serviceToken ||
			!environment.AGENT_INFRA_RUNTIME_POD_UID ||
			environment.AGENT_INFRA_RUNTIME_POD_UID.length > 256 ||
			environment.AGENT_INFRA_RUNTIME_CONNECTION_PROFILE !== undefined ||
			environment.CODEX_EXEC_SERVER_URL !== undefined ||
			environment.CODEX_HOME !== undefined ||
			Object.keys(environment).some(
				(key) =>
					key.startsWith("AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_") &&
					environment[key] !== undefined,
			)
		)
			runtimeConfigurationInvalid();
		const configuration = RuntimeModelConfigurationV4Schema.parse(
			JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG ?? ""),
		);
		if (
			configuration.modelOptions.some(
				(option) => option.protocol !== "openai-responses-v1",
			)
		)
			runtimeConfigurationInvalid();
		const binding = verifyCodexSessionExecutorBindingV1(
			JSON.parse(environment[CODEX_SESSION_EXECUTOR_BINDING_ENV] ?? ""),
			environment[CODEX_SESSION_EXECUTOR_ATTESTATION_ENV] ?? "",
			serviceToken,
		);
		if (
			binding.agentId !== environment.AGENT_INFRA_RUNTIME_AGENT_ID ||
			binding.podName !== environment.AGENT_INFRA_RUNTIME_POD_NAME ||
			binding.namespace !== environment.AGENT_INFRA_RUNTIME_NAMESPACE
		)
			runtimeConfigurationInvalid();
		return binding;
	} catch {
		runtimeConfigurationInvalid();
	}
}

const FILE_EXCHANGE_TOKEN = /^[\x21-\x7e]{32,4096}$/;

export function readRuntimeFileExchangeOptions(environment: NodeJS.ProcessEnv) {
	const origin = environment.AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN;
	const serviceToken =
		environment.AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN;
	if (origin === undefined && serviceToken === undefined) return undefined;
	if (
		!origin ||
		!serviceToken ||
		!isRuntimeFileExchangeOriginV1(origin) ||
		!FILE_EXCHANGE_TOKEN.test(serviceToken)
	)
		runtimeConfigurationInvalid();
	return { origin, serviceToken };
}

export function readRuntimeModelConfigurationV3(
	environment: NodeJS.ProcessEnv,
	driver: "codex" | "claude" | "acp" | "pi",
) {
	try {
		const value = RuntimeModelConfigurationV3Schema.parse(
			JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG ?? ""),
		);
		const protocol =
			driver === "codex" ? "openai-responses-v1" : "anthropic-messages-v1";
		const modelOptions = value.modelOptions.map(
			({ credentialEnvironmentVariable, ...option }) => {
				if (option.protocol !== protocol) runtimeConfigurationInvalid();
				const access = validateCodexModelAccess({
					endpoint: option.endpoint,
					credential: environment[credentialEnvironmentVariable],
				});
				if (!access) runtimeConfigurationInvalid();
				return { ...option, ...access };
			},
		);
		return {
			schemaVersion: 3 as const,
			configVersion: value.configVersion,
			defaultModelOptionId: value.defaultModelOptionId,
			defaultReasoningLevel: value.defaultReasoningLevel,
			modelOptions,
		};
	} catch {
		runtimeConfigurationInvalid();
	}
}

export function readRuntimeModelConfigurationV4(
	environment: NodeJS.ProcessEnv,
	driver: "codex" | "claude" | "acp" | "pi" = "codex",
): CodexPilotConfiguration {
	try {
		const value = RuntimeModelConfigurationV4Schema.parse(
			JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG ?? ""),
		);
		const modelOptions = value.modelOptions.map((option) => {
			const expectedProtocol =
				driver === "codex" ? "openai-responses-v1" : "anthropic-messages-v1";
			if (option.protocol !== expectedProtocol) runtimeConfigurationInvalid();
			return {
				modelOptionId: option.modelOptionId,
				endpoint: option.endpoint,
				model: option.model,
				reasoningLevels: option.reasoningLevels,
				authentication: option.authentication,
			};
		});
		return {
			schemaVersion: 4 as const,
			...(value.paseoStdioCandidate && {
				paseoStdioCandidate: value.paseoStdioCandidate,
			}),
			configVersion: value.configVersion,
			defaultModelOptionId: value.defaultModelOptionId,
			defaultReasoningLevel: value.defaultReasoningLevel,
			modelOptions,
		};
	} catch {
		runtimeConfigurationInvalid();
	}
}

export interface CodexPilotConfiguration {
	readonly schemaVersion: 2 | 3 | 4;
	readonly paseoStdioCandidate?: RuntimeModelConfigurationV4["paseoStdioCandidate"];
	readonly configVersion: string;
	readonly defaultModelOptionId: string;
	readonly defaultReasoningLevel: string;
	readonly modelOptions: readonly CodexRuntimeModelOption[];
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const reasoning = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const credentialEnvironmentVariable =
	/^AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_[A-Z0-9_]{1,96}$/;

export function runtimeConfigurationInvalid(): never {
	throw new Error("RUNTIME_CONFIGURATION_INVALID");
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, expected: readonly string[]) {
	return (
		Object.keys(value).length === expected.length &&
		Object.keys(value).every((key) => expected.includes(key))
	);
}

export function readCodexPilotConfiguration(
	environment: NodeJS.ProcessEnv,
): CodexPilotConfiguration {
	let value: unknown;
	try {
		value = JSON.parse(environment.AGENT_INFRA_RUNTIME_MODEL_CONFIG ?? "");
	} catch {
		runtimeConfigurationInvalid();
	}
	if (record(value) && value.schemaVersion === 3)
		return readRuntimeModelConfigurationV3(environment, "codex");
	if (record(value) && value.schemaVersion === 4)
		return readRuntimeModelConfigurationV4(environment);
	if (
		!record(value) ||
		!keys(value, [
			"schemaVersion",
			"configVersion",
			"defaultModelOptionId",
			"defaultReasoningLevel",
			"modelOptions",
		]) ||
		value.schemaVersion !== CODEX_PILOT_CONFIGURATION_VERSION ||
		typeof value.configVersion !== "string" ||
		!identifier.test(value.configVersion) ||
		typeof value.defaultModelOptionId !== "string" ||
		!identifier.test(value.defaultModelOptionId) ||
		typeof value.defaultReasoningLevel !== "string" ||
		!reasoning.test(value.defaultReasoningLevel) ||
		!Array.isArray(value.modelOptions) ||
		value.modelOptions.length === 0 ||
		value.modelOptions.length > 128
	) {
		runtimeConfigurationInvalid();
	}
	const seen = new Set<string>();
	const modelOptions = value.modelOptions.map((option) => {
		if (
			!record(option) ||
			!keys(option, [
				"modelOptionId",
				"endpoint",
				"model",
				"reasoningLevels",
				"credentialEnvironmentVariable",
			]) ||
			typeof option.modelOptionId !== "string" ||
			!identifier.test(option.modelOptionId) ||
			seen.has(option.modelOptionId) ||
			typeof option.endpoint !== "string" ||
			option.endpoint.length > 2048 ||
			typeof option.model !== "string" ||
			!identifier.test(option.model) ||
			!Array.isArray(option.reasoningLevels) ||
			option.reasoningLevels.length === 0 ||
			option.reasoningLevels.some(
				(level) => typeof level !== "string" || !reasoning.test(level),
			) ||
			new Set(option.reasoningLevels).size !== option.reasoningLevels.length ||
			typeof option.credentialEnvironmentVariable !== "string" ||
			!credentialEnvironmentVariable.test(option.credentialEnvironmentVariable)
		) {
			runtimeConfigurationInvalid();
		}
		const credential = environment[option.credentialEnvironmentVariable];
		let access: ReturnType<typeof validateCodexModelAccess>;
		try {
			access = validateCodexModelAccess({
				endpoint: option.endpoint,
				credential,
			});
		} catch {
			runtimeConfigurationInvalid();
		}
		if (!access) runtimeConfigurationInvalid();
		seen.add(option.modelOptionId);
		return {
			modelOptionId: option.modelOptionId,
			endpoint: access.endpoint,
			credential: access.credential,
			model: option.model,
			reasoningLevels: option.reasoningLevels as string[],
		};
	});
	if (
		!modelOptions.some(
			(option) =>
				option.modelOptionId === value.defaultModelOptionId &&
				option.reasoningLevels.includes(value.defaultReasoningLevel as string),
		)
	) {
		runtimeConfigurationInvalid();
	}
	return {
		schemaVersion: 2 as const,
		configVersion: value.configVersion,
		defaultModelOptionId: value.defaultModelOptionId,
		defaultReasoningLevel: value.defaultReasoningLevel,
		modelOptions,
	};
}

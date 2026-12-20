// Fixed diagnostic vocabulary shared by the host and normal Worker loader.
export const inventoryStages: readonly string[] = [
	"ENTRY", "DATABASE_URL", "CONFIGURATION_FILES", "CONFIGURATION_IMPORT", "DEPLOYMENT_IMPORT",
	"RESERVE_POLICY", "CONFIGURATION_AUTHORITY", "NATIVE_PROJECTORS", "STORE_OPEN", "RESOURCE_POLICY",
	"CATALOG", "MANAGEMENT_LIST", "MANAGEMENT_GET", "CONFIGURATION_READ", "STATE_READ", "PARENT_CAS",
	"PARENT_VERSION", "SNAPSHOT_PROJECT", "PARENT_PROJECT", "PARENT_BIND", "CATALOG_COVERAGE",
	"SESSION_READ", "SESSION_BINDINGS", "SESSION_PROJECT", "SESSION_BIND", "RESERVE_READ",
	"RESERVE_SOURCE", "RESERVE_PROJECT", "RESERVE_BIND", "FINAL_CONFIGURATION", "RESULT",
];
export const diagnosticTypes: readonly string[] = [
	"Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "AggregateError",
	"PostgresError", "ZodError", "WorkloadKubernetesError", "AgentConfigurationError",
	"AgentConfigurationStoreError", "ModelConfigurationErrorV1", "StaleAgentConfigurationCommit",
];
export const diagnosticCodeFormat = /^(?:[0-9A-Z]{5}|(?:ERR_|CACHE_NORMAL_)[A-Z0-9_]{1,64}|ECONNREFUSED|ETIMEDOUT|ENOENT|EACCES|ENOTDIR|ENOTFOUND|MODULE_NOT_FOUND|CONNECT_TIMEOUT|CONNECTION_CLOSED)$/u;

// The Worker loader embeds these functions with the vocabulary above. Read each accessor once.
export function snapshotInventoryError(error: unknown, includeType = true) {
	try {
		const value = error as { code?: unknown; message?: unknown; constructor?: { name?: unknown } } | null | undefined;
		const code = value?.code;
		const message = value?.message;
		const constructor = includeType ? value?.constructor : undefined;
		const name = constructor?.name;
		return { code, message, name };
	} catch {
		return { code: undefined, message: undefined, name: undefined };
	}
}

export function safeInventoryDetail(stage: string, error: unknown, snapshot = snapshotInventoryError(error)) {
	const { name, code } = snapshot;
	return {
		stage: inventoryStages.includes(stage) ? stage : "ENTRY",
		errorType: typeof name === "string" && diagnosticTypes.includes(name) ? name : "OTHER",
		code: typeof code === "string" && diagnosticCodeFormat.test(code) ? code : "UNRECOGNIZED",
	};
}

export function parseInventoryDetail(line: string) {
	const prefix = "CACHE_NORMAL_DETAIL ";
	if (!line.startsWith(prefix)) return null;
	try {
		const value = JSON.parse(line.slice(prefix.length)) as Record<string, unknown>;
		if (Object.keys(value).sort().join(",") !== "code,errorType,stage" ||
			typeof value.stage !== "string" || !inventoryStages.includes(value.stage) ||
			typeof value.errorType !== "string" || ![...diagnosticTypes, "OTHER"].includes(value.errorType) ||
			!(value.code === "UNRECOGNIZED" || typeof value.code === "string" && diagnosticCodeFormat.test(value.code))) return null;
		return prefix + JSON.stringify(value);
	} catch { return null; }
}

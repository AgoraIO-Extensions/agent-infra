import { parseArgs } from "node:util";
import { readProtectedProductionTemplatePreflight } from "./production-template-preflight-inputs.ts";
import { runProductionCurrentPreflight } from "./template-preflight-current-run.ts";
import { productionTemplatePreflightFailureCodes } from "./template-preflight-failure-codes.mjs";

const inputInvalid = "TEMPLATE_PREFLIGHT_INPUT_INVALID";
const fixed = new Set([
	inputInvalid, "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE", "TEMPLATE_PREFLIGHT_RENDER_INVALID",
	"TEMPLATE_PREFLIGHT_CACHE_READ_FAILED", "TEMPLATE_PREFLIGHT_CACHE_POLICY_INVALID", "TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING",
	"TEMPLATE_PREFLIGHT_CACHE_NOT_READY", "TEMPLATE_PREFLIGHT_CACHE_OWNER_MISMATCH", "TEMPLATE_PREFLIGHT_CACHE_GROUP_MISSING",
	"TEMPLATE_PREFLIGHT_CACHE_GROUP_AMBIGUOUS", "PREFLIGHT_PROTECTED_READ_FAILED",
	"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED", "PREFLIGHT_ATTEMPT_ALREADY_RECORDED",
	"PREFLIGHT_PROTECTED_APP_DRIFT", "PREFLIGHT_PROTECTED_TOOL_DRIFT", "PREFLIGHT_PROTECTED_PLAN_DRIFT",
	"PREFLIGHT_SOURCE_INVALID", "PREFLIGHT_CAPACITY_POLICY_DRIFT", "PREFLIGHT_NAMESPACE_MISMATCH",
	"PREFLIGHT_CLUSTER_MISMATCH", "PREFLIGHT_NAMESPACE_READ_FAILED", "PREFLIGHT_KUBECONFIG_INVALID",
	"PREFLIGHT_RELAY_FILE_INVALID", "PREFLIGHT_TEMPLATE_SETTINGS_INVALID", "PREFLIGHT_WORKER_POLICY_INVALID",
	"PREFLIGHT_INSTALLATION_INVALID", "PREFLIGHT_RELEASE_SOURCE_MISMATCH", "PREFLIGHT_CAPACITY_DECLARATION_INVALID",
	"PREFLIGHT_TEMPLATE_BINDING_INVALID", "PREFLIGHT_API_TEMPLATE_BINDING_INVALID", "PREFLIGHT_APP_CAPACITY_UNSUPPORTED",
	"PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED", "PREFLIGHT_ATTEMPT_STORE_INVALID",
	"PREFLIGHT_ADOPTION_ARCHIVE_RECOVERY_REQUIRED", "PREFLIGHT_ADOPTION_ARCHIVE_FAILED",
	"PREFLIGHT_ADOPTION_EVIDENCE_FAILED", "PREFLIGHT_ADOPTION_HANDOFF_MISMATCH",
	"PREFLIGHT_PROFILE_STORE_FAILED", "PREFLIGHT_PROFILE_STORE_CHANGED", "PREFLIGHT_RESULT_FILE_INVALID",
	"PREFLIGHT_RUN_INITIALIZATION_FAILED", "PREFLIGHT_RUN_CLEANUP_FAILED", "PREFLIGHT_RUN_INSIDE_WORKTREE",
	"PREFLIGHT_RUN_INPUT_INVALID", "PREFLIGHT_RUN_EXISTS", "CAPACITY_EVIDENCE_CONFLICT",
	"TEMPLATE_PREPARATION_REJECTED", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH", "TEMPLATE_VALIDATION_REJECTED", "TEMPLATE_VALIDATION_ADOPTION_EXPIRED",
	"RETAINED_SDK_CAPACITY_INPUT_DRIFT", "RETAINED_SDK_CAPACITY_AMBIGUOUS", "SESSION_RECOVERY_EXECUTOR_UNAVAILABLE",
	"RELEASE_TEMPLATE_PREFLIGHT_FAILED", "ACK_TEMPLATE_PREFLIGHT_FAILED",
]);

function selection(args: string[]) {
	try {
		const { tokens, values } = parseArgs({ args, tokens: true, strict: true, options: {
			"deployment-root": { type: "string" }, env: { type: "string" }, rendered: { type: "string" },
		} });
		const root = values["deployment-root"];
		if (tokens.length !== 3 || values.env !== "prod" || !root || !values.rendered) throw new Error();
		return { deploymentRoot: root, environment: values.env, renderedFile: values.rendered } as const;
	} catch { throw new Error(inputInvalid); }
}

export async function productionTemplatePreflightCommand(args: string[]) {
	try {
		const inputs = await readProtectedProductionTemplatePreflight(selection(args));
		await inputs.authorizeMeasurements(inputs.plan.current);
		const result = await runProductionCurrentPreflight(inputs);
		if (result.status !== "adopted") throw new Error(inputInvalid);
		return { exitCode: 0, stdout: JSON.stringify(result) + "\n", stderr: "" };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		const known = fixed.has(code) || productionTemplatePreflightFailureCodes.has(code) ||
			/^ACK_TEMPLATE_PREFLIGHT_[A-Z_]+_(?:NOT_FOUND|PERMISSION_DENIED|ALREADY_EXISTS|NO_SPACE|TIMEOUT|CONNECTION_ERROR|ABORTED|RENEWAL_TIMEOUT)$/u.test(code);
		return { exitCode: 2, stderr: (known ? code : "PREFLIGHT_CURRENT_RUN_FAILED") + "\n", stdout: "" };
	}
}

if (import.meta.main) {
	const result = await productionTemplatePreflightCommand(process.argv.slice(2));
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.exitCode;
}

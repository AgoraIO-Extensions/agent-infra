import { parseArgs } from "node:util";
import { readProtectedProductionTemplatePreflight } from "./production-template-preflight-inputs.ts";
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
	"PREFLIGHT_ATTEMPT_LIMIT_REACHED", "PREFLIGHT_RETAINED_LAYOUT_DRIFT", "PREFLIGHT_TARGET_INVALID",
	"PREFLIGHT_OUTPUT_NOT_PRIVATE", "PREFLIGHT_RUN_FAILED", "RETAINED_CAPACITY_BATCH_INVALID",
	"RETAINED_CAPACITY_ATTEMPTS_INVALID", "RETAINED_CAPACITY_CONCURRENCY_INVALID", "RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED",
	"RETAINED_CAPACITY_JOB_INVALID", "RETAINED_SDK_TRANSPORT_UNSUPPORTED", "RETAINED_CAPACITY_INCOMPLETE",
	"RETAINED_CAPACITY_RECEIPT_WRITE_FAILED", "CAPACITY_PROFILES_INVALID", "DEPLOYMENT_JSON_INVALID",
]);

function selection(args: string[]) {
	try {
		const { tokens, values } = parseArgs({ args, tokens: true, strict: true, options: {
			"deployment-root": { type: "string" }, env: { type: "string" }, rendered: { type: "string" },
			retained: { type: "boolean" }, force: { type: "boolean" },
		} });
		const root = values["deployment-root"];
		if (tokens.length !== new Set(tokens.map(token => token.kind === "option" && token.name)).size ||
			values.env !== "prod" || !root || !values.rendered || (values.force && !values.retained)) throw new Error();
		return { deploymentRoot: root, environment: values.env, renderedFile: values.rendered,
			retained: values.retained === true, force: values.force === true } as const;
	} catch { throw new Error(inputInvalid); }
}

export async function productionTemplatePreflightCommand(args: string[]) {
	let retained = false;
	try {
		const selected = selection(args);
		retained = selected.retained;
		const inputs = await readProtectedProductionTemplatePreflight(selected);
		if (retained) {
			const { runProductionRetainedPreflight } = await import("./production-template-preflight-retained.ts")
				.catch(() => { throw new Error("PREFLIGHT_PROTECTED_TOOL_DRIFT"); });
			const result = await runProductionRetainedPreflight(inputs, selected);
			if (!result.ok) throw new Error(result.code ?? "RETAINED_CAPACITY_INCOMPLETE");
			return { exitCode: 0, stdout: JSON.stringify({ status: "completed", receipts: result.writtenReceipts.length }) + "\n", stderr: "" };
		}
		await inputs.authorizeMeasurements(inputs.plan.current);
		const { runProductionCurrentPreflight } = await import("./template-preflight-current-run.ts")
			.catch(() => { throw new Error("PREFLIGHT_PROTECTED_TOOL_DRIFT"); });
		const result = await runProductionCurrentPreflight(inputs);
		if (result.status !== "adopted") throw new Error(inputInvalid);
		return { exitCode: 0, stdout: JSON.stringify(result) + "\n", stderr: "" };
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		const known = fixed.has(code) || productionTemplatePreflightFailureCodes.has(code) ||
			/^ACK_TEMPLATE_PREFLIGHT_[A-Z_]+_(?:NOT_FOUND|PERMISSION_DENIED|ALREADY_EXISTS|NO_SPACE|TIMEOUT|CONNECTION_ERROR|ABORTED|RENEWAL_TIMEOUT)$/u.test(code);
		return { exitCode: 2, stderr: (known ? code : retained ? "RETAINED_CAPACITY_PREFLIGHT_FAILED" : "PREFLIGHT_CURRENT_RUN_FAILED") + "\n", stdout: "" };
	}
}

if (import.meta.main) {
	const result = await productionTemplatePreflightCommand(process.argv.slice(2));
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exitCode = result.exitCode;
}

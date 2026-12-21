import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const previewSourceCheckCommand = "check-input-source";

const optionalEmpty = ["original_sampling_attempt", "pi_checkpoint_sample_sha256", "browser_declaration", "confirm_slot", "recovery_target"];
const allowed = new Set(["command", "slot", "branch", "source_sha", "check_access", "replace", ...optionalEmpty]);

// Bind the existing source admission to this dispatch and first attempt.
// The value is only passed between jobs. Its inputs are public dispatch metadata.
export function previewSourceCheckBinding(inputs: Record<string, unknown>, env: NodeJS.ProcessEnv) {
	const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: executor } = env;
	assert(inputs?.command === previewSourceCheckCommand && inputs.slot === "p3" &&
		typeof inputs.branch === "string" && inputs.branch.length > 0 &&
		typeof inputs.source_sha === "string" && /^[a-f0-9]{40}$/u.test(inputs.source_sha) &&
		Object.keys(inputs).every(key => allowed.has(key)) &&
		optionalEmpty.every(key => inputs[key] === undefined || inputs[key] === "") &&
		[inputs.check_access, inputs.replace].every(value => value === undefined || value === false || value === "false") &&
		/^[1-9]\d{0,15}$/u.test(run ?? "") && attempt === "1" && /^[a-f0-9]{40}$/u.test(executor ?? ""),
		"PREVIEW_INPUT_SOURCE_CHECK_DISPATCH_INVALID");
	return createHash("sha256")
		.update(JSON.stringify([run, attempt, executor, inputs.command, inputs.slot, inputs.branch, inputs.source_sha]))
		.digest("hex");
}

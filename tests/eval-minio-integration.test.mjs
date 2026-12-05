import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Node runs this meta test outside Turbo.
const context = process.env.PLATFORM_LOCAL_DOCKER_CONTEXT;

test("Eval provisioning and IAM use the pinned MinIO image in the declared Docker context", {
	skip: !context && "PLATFORM_LOCAL_DOCKER_CONTEXT is required",
	timeout: 90_000,
}, async () => {
	const result = await exec(
		"pnpm",
		[
			"--filter",
			"@agent-infra/object-storage",
			"exec",
			"vitest",
			"run",
			"src/evaluation-minio-bootstrap.test.ts",
		],
		{ timeout: 80_000, env: { ...process.env, FORCE_COLOR: "0" } },
	).catch(() => {
		throw new Error(
			"Eval MinIO integration failed in the declared test context",
		);
	});
	assert.match(
		result.stdout,
		/Tests\s+1 passed\b/,
		"expected the real MinIO test to run",
	);
});

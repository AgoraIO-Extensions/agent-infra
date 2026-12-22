import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Node runs this meta test outside Turbo.
const context = process.env.PLATFORM_LOCAL_DOCKER_CONTEXT;

test("Eval provisioning and IAM use the pinned MinIO image in the declared Docker context", {
	skip: !context && "PLATFORM_LOCAL_DOCKER_CONTEXT is required",
	timeout: 90_000,
}, async () => {
	const directory = await mkdtemp(join(tmpdir(), "eval-minio-report-"));
	const reportFile = join(directory, "result.json");
	try {
		await exec(
			"pnpm",
			[
				"--filter",
				"@agent-infra/object-storage",
				"exec",
				"vitest",
				"run",
				"src/evaluation-minio-bootstrap.test.ts",
				"--reporter=json",
				"--outputFile",
				reportFile,
			],
			{ timeout: 80_000 },
		).catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			const stderr =
				error && typeof error === "object" && "stderr" in error
					? String(error.stderr).trim()
					: "";
			throw new Error(
				[
					"Eval MinIO integration failed in the declared test context",
					message,
					stderr,
				]
					.filter(Boolean)
					.join("\n"),
				{ cause: error },
			);
		});
		const report = await readFile(reportFile, "utf8")
			.then(JSON.parse)
			.catch(() => null);
		assert.ok(
			report?.success === true &&
				report.numTotalTests === 1 &&
				report.numPassedTests === 1 &&
				report.numPendingTests === 0 &&
				report.numFailedTests === 0,
			"expected the real MinIO test to run and pass exactly once",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

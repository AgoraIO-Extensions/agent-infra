import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const integration = fileURLToPath(
	new URL("./eval-minio-integration.test.mjs", import.meta.url),
);

test("the Eval MinIO meta test requires one completed test", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "eval-minio-wrapper-"));
	try {
		await writeFile(
			join(directory, "pnpm"),
			`#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const output = args.indexOf("--outputFile");
const skipped = process.env.EVAL_MINIO_REPORT_FIXTURE === "skipped";
if (output !== -1 && args.includes("--reporter=json")) {
	writeFileSync(args[output + 1], JSON.stringify({
		success: true,
		numTotalTests: 1,
		numPassedTests: skipped ? 0 : 1,
		numPendingTests: skipped ? 1 : 0,
		numFailedTests: 0,
	}));
}
process.stdout.write(skipped ? " Tests  1 passed (1)\\n"
  : " Tests  \\x1b[32m1 passed\\x1b[39m (1)\\n");
`,
			{ mode: 0o700 },
		);
		const env = {
			...process.env,
			PATH: `${directory}${delimiter}${process.env.PATH}`,
			PLATFORM_LOCAL_DOCKER_CONTEXT: "eval-minio-reporter-test",
		};
		delete env.NODE_TEST_CONTEXT;

		await t.test("accepts a completed test with a colored summary", () => {
			const result = spawnSync(process.execPath, ["--test", integration], {
				encoding: "utf8",
				env: { ...env, EVAL_MINIO_REPORT_FIXTURE: "passed" },
			});
			assert.equal(result.status, 0, result.stdout);
		});
		await t.test("rejects a skipped test even if the text says passed", () => {
			const result = spawnSync(process.execPath, ["--test", integration], {
				encoding: "utf8",
				env: { ...env, EVAL_MINIO_REPORT_FIXTURE: "skipped" },
			});
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stdout, /expected the real MinIO test to run/);
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [cold, file] = process.argv.slice(2);
const fromTree = (name) =>
	import(pathToFileURL(join(cold, "deploy/ack", `${name}.ts`)).href);
const [{ recordProtectedLegacyCutover }, { createPreflightAttemptStore }] =
	await Promise.all([
		fromTree("production-preflight-cutover"),
		fromTree("preflight-attempts"),
	]);
const {
	cutoverInput,
	artifacts,
	measured,
	stored,
	candidateTool,
	oldTool,
	appDirectory,
	log,
} = JSON.parse(readFileSync(file, "utf8"));
const nativeRun = {
	id: 123,
	head_sha: oldTool,
	head_branch: "main",
	repository_id: 1,
	head_repository_id: 1,
	run_attempt: 1,
	workflow_id: 10,
	event: "workflow_dispatch",
	status: "completed",
};
const native = {
	readVerified(run, name) {
		assert.equal(run, nativeRun.id);
		assert.ok(artifacts[name]);
		return { ...artifacts[name], run: nativeRun };
	},
	json(path) {
		if (path === "actions/workflows/deploy-production.yml")
			return { id: 10, path: ".github/workflows/deploy-production.yml" };
		if (path.includes("/runs?"))
			return [{ total_count: 1, workflow_runs: [nativeRun] }];
		if (path === "actions/runs/123/attempts/1/jobs")
			return { total_count: 1, jobs: [{ status: "completed" }] };
		assert.equal(path, "actions/runs/123/attempts/1");
		return nativeRun;
	},
};
const store = createPreflightAttemptStore((args) => {
	assert.deepEqual(args, [
		"get",
		"secret",
		"production-preflight-results",
		"-o",
		"json",
	]);
	return JSON.stringify(stored);
});
globalThis.fetch = () =>
	assert.fail("Plan attempted an HTTP request outside native reads");
const proof = await recordProtectedLegacyCutover(
	cutoverInput,
	candidateTool,
	[measured],
	native,
	store,
	() => JSON.stringify({ kind: "List", items: [] }),
	(source) => source === oldTool,
	{ sourcePublishedAt: "2026-12-01T00:00:00Z", currentRun: 200 },
	{
		phase: "plan",
		appDirectory,
		readReceiver: () => assert.fail("unexpected validation resource"),
		readLegacyLog(namespace, name) {
			assert.equal(name, "deploy-log-123-1-apply");
			return JSON.stringify({
				metadata: { namespace, name, uid: "original-log" },
				data: { "output.log.gz": log },
			});
		},
	},
);
assert.equal((await store.read(measured)).status, "legacy-unverified");
process.stdout.write(`${proof}\n`);

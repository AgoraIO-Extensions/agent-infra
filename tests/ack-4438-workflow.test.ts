import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
	bootstrapObjects,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import { workflowInput } from "../deploy/ack/external-service-acceptance/executor.ts";
import {
	declaredObjects,
	repository,
	workflowPath,
} from "../deploy/ack/external-service-acceptance/objects.ts";

const trusted = {
	GITHUB_REPOSITORY: repository,
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_REF: "refs/heads/main",
	GITHUB_REF_PROTECTED: "true",
	GITHUB_WORKFLOW_REF: `${repository}/${workflowPath}@refs/heads/main`,
	GITHUB_SHA: "a".repeat(40),
	GITHUB_WORKFLOW_SHA: "a".repeat(40),
	ACK_4438_SOURCE_TREE: "b".repeat(40),
	GITHUB_RUN_ID: "10",
	GITHUB_RUN_ATTEMPT: "2",
	ACK_4438_OPERATION: "restore",
};

test("executor rejects unprotected, non-main and foreign workflow sources before cluster access", () => {
	assert.equal(workflowInput(trusted).operation, "restore");
	for (const changes of [
		{ GITHUB_REF: "refs/pull/10/merge" },
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_EVENT_NAME: "pull_request_target" },
		{ GITHUB_REPOSITORY: "someone/agent-infra" },
		{
			GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main`,
		},
		{ GITHUB_WORKFLOW_SHA: "b".repeat(40) },
	]) {
		assert.throws(
			() => workflowInput({ ...trusted, ...changes }),
			/UNTRUSTED_SOURCE/,
		);
	}
	assert.throws(
		() => workflowInput({ ...trusted, ACK_4438_OPERATION: "cleanup" }),
		/ORIGINAL_RUN_INVALID/,
	);
	assert.throws(
		() =>
			workflowInput({
				...trusted,
				ACK_4438_ORIGINAL_RUN: "10",
				ACK_4438_ORIGINAL_ATTEMPT: "2",
			}),
		/ORIGINAL_RUN_INVALID/,
	);
	assert.throws(
		() =>
			workflowInput({
				...trusted,
				ACK_4438_ORIGINAL_RUN: "8&&kubectl",
				ACK_4438_ORIGINAL_ATTEMPT: "1",
			}),
		/ORIGINAL_RUN_INVALID/,
	);
});

test("installer render binds only non-secret writer operations and the fixed candidate", () => {
	const writer = writerIdentity("10", "20");
	const uid = "12345678-1234-1234-1234-123456789abc";
	const bundle = bootstrapObjects(uid, writer);
	const declaration = declaredObjects();
	assert.equal(declaration.objects.length, 9);
	assert.equal(
		bundle.filter(({ kind }) => kind === "ValidatingAdmissionPolicy").length,
		6,
	);
	for (const object of bundle) {
		if ("rules" in object) {
			for (const rule of object.rules ?? []) {
				assert.ok(!rule.resources.includes("secrets"));
				assert.ok(!rule.resources.includes("*"));
				assert.ok(!rule.verbs.includes("patch"));
				assert.ok(!rule.verbs.includes("update"));
			}
		}
		if (object.kind === "ValidatingAdmissionPolicy" && "spec" in object) {
			const spec = JSON.stringify(object.spec);
			assert.match(spec, /Receiver namespace UID/);
			assert.ok(spec.includes(uid));
			assert.ok(spec.includes(writer));
		}
	}
	const workflow = parse(
		readFileSync(new URL(`../${workflowPath}`, import.meta.url), "utf8"),
	);
	assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), [
		"operation",
		"original-attempt",
		"original-run-id",
	]);
	assert.equal(workflow.jobs.receiver.environment, "ack-4438-receivers");
	assert.equal(workflow.jobs.receiver["runs-on"], "agent-infra-deploy");
	assert.match(workflow.jobs.receiver.if, /github\.ref_protected/);
	assert.match(
		workflow.concurrency.group,
		/inputs\.operation != 'status' && 'ack-4438-receivers-write'/,
	);
	assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

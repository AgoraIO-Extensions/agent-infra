import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { validAssemblyWorkflow } from "../.github/scripts/ack-publication-assembly-policy.mjs";

test("assembly workflow accepts the fixed plan reference and rejects added input, privilege and routing", () => {
	const workflow = parse(
		readFileSync(
			new URL(
				"../.github/workflows/assemble-ack-4405-publication.yml",
				import.meta.url,
			),
			"utf8",
		),
	);
	const setup = workflow.jobs.assemble.steps.slice(0, 2);
	assert.equal(validAssemblyWorkflow(workflow, setup), true);

	for (const change of [
		(candidate) => {
			candidate.on.workflow_dispatch.inputs.plan_url = { type: "string" };
		},
		(candidate) => {
			candidate.on.workflow_dispatch.inputs.plan_run.type = "boolean";
		},
		(candidate) => {
			candidate.jobs.assemble.permissions.actions = "write";
		},
		(candidate) => {
			candidate.jobs.assemble.permissions.deployments = "read";
		},
		(candidate) => {
			candidate.jobs.assemble.environment = "other";
		},
		(candidate) => {
			candidate.concurrency.group = "other";
		},
		(candidate) => {
			const step = candidate.jobs.assemble.steps.at(-1);
			step.env.ACK_4405_PUBLICATION_PLAN_RUN =
				step.env.ACK_4405_PUBLICATION_PLAN;
		},
		(candidate) => {
			const step = candidate.jobs.assemble.steps.at(-1);
			step.run += ` ${step.env.ACK_4405_PUBLICATION_PLAN_RUN}`;
		},
	]) {
		const candidate = structuredClone(workflow);
		change(candidate);
		assert.equal(validAssemblyWorkflow(candidate, setup), false);
	}
});

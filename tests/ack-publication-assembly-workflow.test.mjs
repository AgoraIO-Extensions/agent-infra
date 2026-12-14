import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { assemblyWorkflow } from "../.github/scripts/ack-publication-assembly-policy.mjs";
import { validateWorkflowDocuments } from "../.github/scripts/verify-workflow-policy.mjs";

const workflows = new URL("../.github/workflows/", import.meta.url);
const read = (name) => parse(readFileSync(new URL(name, workflows), "utf8"));
test("the publication writer allows only the fixed workflow and its dedicated identity", () => {
	const documents = Object.fromEntries(
		readdirSync(workflows)
			.filter((name) => name.endsWith(".yml"))
			.map((name) => [name, read(name)]),
	);
	assert.deepEqual(validateWorkflowDocuments(documents), []);
	for (const change of [
		(w) => {
			w.jobs.assemble.environment = "production";
		},
		(w) => {
			delete w.jobs.assemble.if;
		},
		(w) => {
			w.jobs.assemble.steps.at(-1).run += " && bash";
		},
		(w) => {
			w.on.workflow_dispatch.inputs.namespace = { type: "string" };
		},
		(w) => {
			w.concurrency["cancel-in-progress"] = true;
		},
		(w) => {
			w.jobs.assemble.steps[0] =
				documents["maintain-ack-4405.yml"].jobs.maintain.steps[0];
		},
	]) {
		const workflow = structuredClone(documents[assemblyWorkflow]);
		change(workflow);
		assert.ok(
			validateWorkflowDocuments({
				...documents,
				[assemblyWorkflow]: workflow,
			}).some((error) => error.startsWith("Isolated ACK publication assembly")),
		);
	}
});

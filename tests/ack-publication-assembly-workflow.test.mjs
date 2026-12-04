import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
	assemblyWorkflow,
	validAssemblyWorkflow,
} from "../.github/scripts/ack-publication-assembly-policy.mjs";

const workflows = new URL("../.github/workflows/", import.meta.url);
const read = (name) => parse(readFileSync(new URL(name, workflows), "utf8"));
const setup = read("maintain-ack-4405.yml").jobs.maintain.steps.slice(0, 2);

test("the publication writer allows only the fixed workflow and its dedicated identity", () => {
	assert.ok(validAssemblyWorkflow(read(assemblyWorkflow), setup));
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
	]) {
		const workflow = read(assemblyWorkflow);
		change(workflow);
		assert.equal(validAssemblyWorkflow(workflow, setup), false);
	}
});

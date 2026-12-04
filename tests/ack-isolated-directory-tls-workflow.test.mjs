import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { validateWorkflowDocuments } from "../.github/scripts/verify-workflow-policy.mjs";
import { evaluate } from "../scripts/dev-agents/guard.mjs";

const name = "renew-ack-4405-directory-tls.yml";
const directory = new URL("../.github/workflows/", import.meta.url);
const workflows = Object.fromEntries(
	readdirSync(directory)
		.filter((file) => file.endsWith(".yml"))
		.map((file) => [
			file,
			YAML.parse(readFileSync(new URL(file, directory), "utf8")),
		]),
);

test("Directory TLS uses one protected executor and cannot accept caller code or a different target", () => {
	assert.deepEqual(validateWorkflowDocuments(workflows), []);
	for (const change of [
		(workflow) => {
			workflow.on.workflow_dispatch.inputs = { namespace: { type: "string" } };
		},
		(workflow) => {
			workflow.concurrency.group = "some-other-queue";
		},
		(workflow) => {
			workflow.jobs.renew.if = "github.ref == 'refs/heads/main'";
		},
		(workflow) => {
			workflow.jobs.renew.environment = "preview";
		},
		(workflow) => {
			workflow.jobs.renew.permissions.contents = "write";
		},
		(workflow) => {
			workflow.jobs.renew.steps[0].run = "git checkout main";
		},
		(workflow) => {
			workflow.jobs.renew.steps.at(-1).run = "kubectl apply -f user-input";
		},
	]) {
		const candidate = structuredClone(workflows);
		change(candidate[name]);
		assert.ok(
			validateWorkflowDocuments(candidate).some((message) =>
				message.includes("Directory TLS renewal"),
			),
		);
	}
});

test("repository hook reserves Directory TLS dispatch for the releaser", async () => {
	for (const command of [
		`gh workflow run ${name} --ref main`,
		'gh workflow run "Renew isolated ACK Directory TLS" --ref main',
		`gh api -X POST repos/AgoraIO-Extensions/agent-infra/actions/workflows/${name}/dispatches -f ref=main`,
	]) {
		const bash = (agent) => ({
			tool_name: "Bash",
			tool_input: { command },
			agent_type: agent,
		});
		assert.match(await evaluate(bash("implementer")), /releaser/);
		assert.equal(await evaluate(bash("releaser")), null);
	}
});

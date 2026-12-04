import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAllDocuments, stringify } from "yaml";
import {
	readPlatformAgentAdmissionV1,
	renderedCodexAcsPlacementV1,
	renderedWorkloadPlacementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";

// #4351 MUST-A: the chart is the only source of the Worker's Agent placement.
const render = (...args) =>
	spawnSync(
		"helm",
		[
			"template",
			"ack-placement-test",
			"deploy/ack/chart",
			"--namespace",
			"tenant-workloads",
			"--kube-version",
			"1.36.0",
			...args,
		],
		{ encoding: "utf8" },
	);
const workerEnv = (stdout) =>
	parseAllDocuments(stdout)
		.map((document) => document.toJSON())
		.find(
			(item) =>
				item?.kind === "Deployment" &&
				item.spec.template.metadata.labels["app.kubernetes.io/component"] ===
					"platform-worker",
		)
		.spec.template.spec.containers.find((c) => c.name === "platform-worker")
		.env.filter(
			(entry) => entry.name === "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
		);

test("the chart renders no Agent placement by default", () => {
	const result = render();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(workerEnv(result.stdout), []);
});

test("an enabled value renders the exact Worker env the preflight binds", () => {
	const result = render(
		"--set",
		"agentWorkloadScheduling.enabled=true",
		"--set",
		"agentWorkloadScheduling.architecture=arm64",
		"--set",
		"agentWorkloadScheduling.legacyUnplaced=reject",
		"--set",
		"sessionRuntimeScheduling.enabled=true",
	);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(workerEnv(result.stdout), [
		{
			name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
			value: '{"architecture":"arm64","legacyUnplaced":"reject"}',
		},
	]);
	assert.deepEqual(
		renderedWorkloadPlacementV1(result.stdout, "tenant-workloads").placement,
		{
			architecture: "arm64",
			legacyUnplaced: "reject",
		},
	);
	// Round 2 MUST-1: Session admission keeps its own default architecture
	// (amd64); the gate reads it and rejects arm64-only evidence for this pair.
	assert.equal(
		renderedWorkloadPlacementV1(result.stdout, "tenant-workloads")
			.sessionArchitecture,
		"amd64",
	);
});

test("p1 generic chart with generated runtime inputs leaves Agent admission to the platform", (t) => {
	const namespace = "agent-infra-preview-p1";
	const name = namespace + "-agent-workload-eci";
	const temp = mkdtempSync(join(tmpdir(), "p1-agent-admission-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const values = (file, content) => {
		const path = join(temp, file);
		writeFileSync(path, JSON.stringify(content));
		return path;
	};
	const lane = values("lane.yaml", {
		agentWorkloadScheduling: { enabled: true },
		sessionRuntimeScheduling: { enabled: true },
	});
	const generic = values("generic.yaml", {
		agentWorkloadScheduling: { manageAdmissionPolicy: false },
		sessionRuntimeScheduling: { manageAdmissionPolicy: false },
	});
	const module = {
		"configuration.mjs": Buffer.from("export default {};").toString("base64"),
	};
	const inputs = values("runtime-inputs.json", {
		configuration: { enabled: true, api: module, worker: module },
	});
	const read = (result) => {
		assert.equal(result.status, 0, result.stderr);
		return parseAllDocuments(result.stdout)
			.map((doc) => doc.toJSON())
			.filter(Boolean);
	};
	const args = [
		"--namespace",
		namespace,
		"-f",
		lane,
		"-f",
		generic,
		"-f",
		inputs,
	];
	const application = read(render(...args));
	const platform = read(
		render(
			...args,
			"--set",
			"agentWorkloadScheduling.manageAdmissionPolicy=true",
		),
	);
	const policies = platform.filter((doc) => doc.metadata?.name === name);
	assert.deepEqual(
		policies.map(({ kind }) => kind),
		["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"],
	);
	assert.deepEqual(
		application,
		platform.filter((doc) => doc.metadata?.name !== name),
	);
	const production = read(
		render("--namespace", "agent-infra", "-f", lane, "-f", inputs),
	);
	const productionPolicies = production.filter(
		(doc) => doc.metadata?.name === "agent-infra-agent-workload-eci",
	);
	assert.deepEqual(
		productionPolicies.map(({ kind }) => kind),
		policies.map(({ kind }) => kind),
	);
	assert.deepEqual(
		productionPolicies.map(({ spec }) =>
			spec.validations?.map(({ expression }) => expression),
		),
		policies.map(({ spec }) =>
			spec.validations?.map(({ expression }) => expression),
		),
	);
});

test("p1 preflight rejects application-owned Agent admission objects", async (t) => {
	const namespace = "agent-infra-preview-p1";
	const name = `${namespace}-agent-workload-eci`;
	const enabled = ["--set", "agentWorkloadScheduling.enabled=true"];
	const result = render("--namespace", namespace, ...enabled);
	assert.equal(result.status, 0, result.stderr);
	const documents = parseAllDocuments(result.stdout)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
	const [policy, binding] = documents.filter(
		(doc) => doc.metadata?.name === name,
	);
	const application = documents.filter((doc) => doc.metadata?.name !== name);
	const renamedBinding = structuredClone(binding);
	renamedBinding.metadata.name = `${name}-extra`;
	const kubectl = () =>
		assert.fail("preflight must reject the render before any cluster read");
	for (const [description, reserved] of [
		["VAP only", [policy]],
		["Binding only", [binding]],
		["VAP and Binding", [policy, binding]],
		["alternate Binding referencing the reserved VAP", [renamedBinding]],
	]) {
		await t.test(description, () => {
			const manifest = [...application, ...reserved]
				.map((doc) => stringify(doc))
				.join("---\n");
			assert.throws(
				() => readPlatformAgentAdmissionV1(manifest, namespace, kubectl),
				{
					code: "AGENT_ADMISSION_UNPROVEN",
				},
			);
		});
	}
});

test("Agent admission preflight leaves production, p1 bootstrap, and p1 without placement on their existing paths", () => {
	const p1 = "agent-infra-preview-p1";
	const kubectl = () =>
		assert.fail("no external Agent admission reads required");
	for (const [namespace, ...values] of [
		["agent-infra", "agentWorkloadScheduling.enabled=true"],
		[
			p1,
			"agentWorkloadScheduling.enabled=true",
			"bootstrap.databaseOnly=true",
			"postgres.enabled=true",
		],
		[p1],
	]) {
		const result = render(
			"--namespace",
			namespace,
			...values.flatMap((value) => ["--set", value]),
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			readPlatformAgentAdmissionV1(result.stdout, namespace, kubectl),
			undefined,
		);
	}
});

test("the chart schema rejects unsupported placement values", () => {
	for (const value of [
		"agentWorkloadScheduling.architecture=s390x",
		"agentWorkloadScheduling.legacyUnplaced=ignore",
		"agentWorkloadScheduling.runtimeClassName=runv",
	]) {
		const result = render("--set", value);
		assert.notEqual(result.status, 0, value);
	}
});

test("Helm selects ACS for Agent workloads without changing Session placement", () => {
	const result = render(
		"--set",
		"agentWorkloadScheduling.enabled=true",
		"--set",
		"agentWorkloadScheduling.compute=acs",
		"--set",
		"sessionRuntimeScheduling.enabled=true",
	);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(workerEnv(result.stdout)[0].value), {
		architecture: "amd64",
		compute: "acs",
		legacyUnplaced: "retain-until-lifecycle",
	});
	assert.deepEqual(
		renderedWorkloadPlacementV1(result.stdout, "tenant-workloads").computes,
		{
			agent: "acs",
			session: "eci",
		},
	);
});

test("each of the four compute pairs survives Helm rendering and enforcement parsing", () => {
	for (const agent of ["eci", "acs"])
		for (const session of ["eci", "acs"]) {
			const result = render(
				"--set",
				"agentWorkloadScheduling.enabled=true",
				"--set",
				`agentWorkloadScheduling.compute=${agent}`,
				"--set",
				"sessionRuntimeScheduling.enabled=true",
				"--set",
				`sessionRuntimeScheduling.compute=${session}`,
			);
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(
				renderedWorkloadPlacementV1(result.stdout, "tenant-workloads").computes,
				{ agent, session },
			);
		}
});

test("Helm binds independent maintenance compute without selecting the Codex ACS release", () => {
	const values = [
		"agentWorkloadScheduling.enabled=true",
		"sessionRuntimeScheduling.enabled=true",
		"worker.nativeMetadataGateway.enabled=true",
		"maintenanceTerminal.enabled=true",
		"maintenanceTerminal.image=example.test/runtime@sha256:" + "b".repeat(64),
		"maintenanceTerminal.consumerImage=example.test/consumer@sha256:" +
			"a".repeat(64),
		"maintenanceTerminal.storageClass=nas",
		"maintenanceTerminal.publicOrigin=https://maintenance.example.test",
		"maintenanceTerminal.tokenSecretName=maintenance-token",
		"maintenanceTerminal.sshHost=maintenance.example.test",
		"maintenanceTerminal.sshHostKeySecretName=maintenance-ssh-key",
	];
	for (const compute of ["", "acs"]) {
		const result = render(
			...[...values, `maintenanceTerminal.compute=${compute}`].flatMap(
				(value) => ["--set", value],
			),
		);
		assert.equal(result.status, 0, result.stderr);
		const placement = renderedWorkloadPlacementV1(
			result.stdout,
			"tenant-workloads",
		);
		assert.deepEqual(placement.computes, { agent: "eci", session: "eci" });
		assert.equal(
			placement.maintenancePlacement.compute ?? "eci",
			compute || "eci",
		);
		assert.deepEqual(
			placement.requiredComputes,
			compute ? ["eci", "acs"] : ["eci"],
		);
		assert.equal(
			renderedCodexAcsPlacementV1(result.stdout, "tenant-workloads"),
			undefined,
		);
	}
});

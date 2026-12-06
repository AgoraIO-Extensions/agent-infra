import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const kubeconfig = process.env.AGENT_INFRA_SESSION_ROLLBACK_KUBECONFIG;
const context = "kind-agent-infra-5192";

test("native Helm rollback and atomic recovery keep the target's original Session CREATE admission", {
	skip: !kubeconfig && "requires the isolated agent-infra-5192 kind cluster",
}, async (t) => {
	const namespace = `session-rollback-${randomUUID().slice(0, 8)}`;
	const release = "session-compute";
	const chart = mkdtempSync(join(tmpdir(), "session-rollback-"));
	const args = ["--kubeconfig", kubeconfig, "--context", context];
	const call = (binary, args, options) =>
		spawnSync(binary, args, { ...options, encoding: "utf8", timeout: 20_000 });
	const output = (result) => {
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const kubectl = (argv, options) =>
		call("kubectl", [...args, "-n", namespace, ...argv], options);
	const helm = (...argv) =>
		call("helm", [
			"--kubeconfig",
			kubeconfig,
			"--kube-context",
			context,
			"-n",
			namespace,
			...argv,
		]);
	const config = output(kubectl(["config", "current-context"])).trim();
	assert.equal(config, context);
	output(kubectl(["create", "namespace", namespace]));
	t.after(() => {
		helm("uninstall", release, "--ignore-not-found");
		kubectl([
			"delete",
			"namespace",
			namespace,
			"--ignore-not-found",
			"--wait=false",
		]);
		rmSync(chart, { recursive: true, force: true });
	});
	const templates = join(chart, "templates");
	mkdirSync(templates);
	writeFileSync(
		join(chart, "Chart.yaml"),
		"apiVersion: v2\nname: session-rollback\nversion: 0.0.1\n",
	);
	const render = (compute, retainBoth) => {
		const policy = output(
			call("helm", [
				"template",
				release,
				"deploy/ack/chart",
				"--namespace",
				namespace,
				"--kube-version",
				"1.36.0",
				"--show-only",
				"templates/session-networkpolicy-compute.yaml",
				"--set",
				`agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.compute=${compute},sessionRuntimeScheduling.retainBothComputes=${retainBoth}`,
			]),
		);
		writeFileSync(join(templates, "session-admission.yaml"), policy);
	};
	const attemptSession = (compute) =>
		kubectl(["create", "--dry-run=server", "-f", "-"], {
			input: JSON.stringify({
				apiVersion: "v1",
				kind: "Pod",
				metadata: {
					name: `original-${compute}`,
					labels: {
						"agent-infra.agora.io/sandbox-id": `original-${compute}`,
						...(compute === "acs" && { "alibabacloud.com/acs": "true" }),
					},
				},
				spec: {
					containers: [
						{ name: "runtime", image: "registry.k8s.io/pause:3.10" },
					],
				},
			}),
		});
	const settleAdmission = async () => {
		const resource = [
			"get",
			"validatingadmissionpolicy",
			`${namespace}-session-network-compute`,
		];
		const generation = output(
			kubectl([...resource, "-o", "jsonpath={.metadata.generation}"]),
		).trim();
		output(
			kubectl([
				"wait",
				"--timeout=15s",
				`--for=jsonpath={.status.observedGeneration}=${generation}`,
				"validatingadmissionpolicy",
				`${namespace}-session-network-compute`,
			]),
		);
		// Wait for CREATE admission's informer to observe the updated binding.
		await delay(1_000);
	};

	render("eci", false);
	output(helm("install", release, chart));
	render("acs", true);
	output(helm("upgrade", release, chart));
	await settleAdmission();
	output(attemptSession("acs"));
	output(helm("rollback", release, "1"));
	await settleAdmission();
	assert.match(
		attemptSession("acs").stderr,
		/denied request: Session compute requires NetworkPolicy evidence/,
	);
	output(attemptSession("eci"));

	render("eci", true);
	output(helm("upgrade", release, chart));
	render("acs", true);
	output(helm("upgrade", release, chart));
	output(helm("rollback", release, "4"));
	await settleAdmission();
	output(attemptSession("acs"));
	output(attemptSession("eci"));

	writeFileSync(
		join(templates, "unready.yaml"),
		JSON.stringify({
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name: "deliberately-unready" },
			spec: {
				replicas: 1,
				selector: { matchLabels: { app: "deliberately-unready" } },
				template: {
					metadata: { labels: { app: "deliberately-unready" } },
					spec: {
						nodeSelector: { "test.invalid/never": "present" },
						containers: [
							{ name: "pause", image: "registry.k8s.io/pause:3.10" },
						],
					},
				},
			},
		}),
	);
	const failed = helm(
		"upgrade",
		release,
		chart,
		"--atomic",
		"--wait",
		"--timeout",
		"5s",
	);
	assert.notEqual(failed.status, 0);
	assert.match(failed.stderr, /rolled back due to atomic being set/);
	const latest = JSON.parse(output(helm("history", release, "-o", "json"))).at(
		-1,
	);
	assert.equal(latest.status, "deployed");
	assert.equal(latest.description, "Rollback to 6");
	output(attemptSession("acs"));
	output(attemptSession("eci"));
});

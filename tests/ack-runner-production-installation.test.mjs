import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { protectedSource } from "../deploy/ack/runners/history-install-client.ts";
import { installProductionFromDeployment } from "../deploy/ack/runners/production-installation.ts";
import {
	client,
	fail,
	fixture,
	history,
	namespace,
	ok,
	options,
	settings,
	write,
} from "./support/ack-runner-production-entry-fixture.mjs";

test("an unselected production action cannot reach the bound commands", async () => {
	const unavailable = () =>
		assert.fail("command did not belong to the selected action");
	await assert.rejects(
		installProductionFromDeployment(
			"apply",
			{},
			{
				signal: new AbortController().signal,
				protectedSource: unavailable,
				requireUnchanged: unavailable,
				kubectl: unavailable,
				bindHelm: unavailable,
			},
		),
		{ message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID" },
	);
});

const savedOverrides = Object.fromEntries(
	Object.entries(process.env).filter(([key]) =>
		/^(?:HELM_KUBE|KUBE_|KUBECTL_|KUBERNETES_|KUBECONFIG$|(?:HTTP|HTTPS|ALL|NO)_PROXY$|SSL_CERT_(?:FILE|DIR)$|AGENT_INFRA_HELM_HISTORY_NAMESPACE$)/iu.test(
			key,
		),
	),
);
test.before(() => {
	for (const key of Object.keys(savedOverrides)) delete process.env[key];
	process.env.KUBECTL_KUBERC = "false";
});
test.after(() => {
	delete process.env.KUBECTL_KUBERC;
	Object.assign(process.env, savedOverrides);
});

const hasHelm = (() => {
	try {
		execFileSync("helm", ["version", "--short"], options);
		return true;
	} catch {
		return false;
	}
})();
const nativeEnvironment = process.env.PATH;
for (const [action, layout, laneHistory, override] of [
	["production-caches", "default", namespace],
	["production-caches", "same namespace", namespace],
	["production-caches", "dedicated history", history],
	["production-caches", "dedicated history override", namespace, history],
	["production-caches", "same namespace override", history, namespace],
	["production-workloads", "dedicated history", history],
	["production-secrets", "dedicated history", history],
]) {
	test(`${action} uses the selected renderer and authorizes after real Helm and original evidence (${layout})`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t, laneHistory);
		if (layout === "default") {
			delete testcase.lane.helmHistoryNamespace;
			write(testcase.lanePath, testcase.lane);
		}
		if (override) {
			testcase.selection.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = override;
			testcase.historyNamespace = override;
		}

		const target = client(testcase, action);
		const scratch = join(testcase.directory, "scratch");
		mkdirSync(scratch, { mode: 0o700 });
		const temporary = process.env.TMPDIR;
		process.env.TMPDIR = scratch;
		t.after(() => {
			if (temporary === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = temporary;
		});
		const result = await installProductionFromDeployment(
			action,
			testcase.selection,
			target.io,
		);
		assert.equal(target.writes.at(-1), "grant");
		assert.equal(target.writes.filter((write) => write === "grant").length, 1);
		assert.equal(process.env.PATH, nativeEnvironment);
		assert.deepEqual(readdirSync(scratch), []);
		assert.equal(
			target.helmBindings.length,
			action === "production-workloads" ? 0 : 1,
		);
		if (action === "production-caches") {
			assert.deepEqual(result.revisions, [3, 2]);
			assert.deepEqual(target.helmCalls, [
				"history",
				"get",
				"get",
				"history",
				"history",
				"history",
			]);
		}
		if (action === "production-workloads")
			assert.deepEqual(target.helmAttempts, []);
		if (action === "production-secrets") {
			assert.equal(result.registryRead, "approved-registry");
			assert.equal(result.chartSecrets.length, 4);
			assert.deepEqual(target.helmCalls, [
				"template",
				"list",
				"history",
				"get",
				"get",
				"get",
				"get",
				"list",
				"history",
				"list",
				"history",
			]);
		}
		assert.doesNotMatch(
			JSON.stringify(result) ?? "",
			/synthetic-configuration-content/u,
		);
	});
}

test("the original Chart cannot authorize a template using the staged Chart", {
	skip: !hasHelm,
}, async (t) => {
	const testcase = settings(t);
	const action = "production-secrets";
	const target = client(testcase, action, "original-chart");
	await assert.rejects(
		installProductionFromDeployment(action, testcase.selection, target.io),
		{
			message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
		},
	);
	assert.deepEqual(target.helmAttempts, ["template"]);
	assert.deepEqual(target.helmCalls, []);
	assert.deepEqual(target.writes, []);
});

test("the Helm handoff rejects a replaced staged file before executing a command", async (t) => {
	const testcase = settings(t);
	const action = "production-secrets";
	const target = client(testcase, action);
	const bind = target.io.bindHelm;
	target.io.bindHelm = (selected) => {
		const helm = bind(selected);
		const file = join(selected.selectedChart(), "templates/objects.yaml");
		rmSync(file);
		write(file, "kind: SyntheticReplacement");
		assert.throws(selected.selectedChart, {
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		});
		return helm;
	};
	await assert.rejects(
		installProductionFromDeployment(action, testcase.selection, target.io),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		},
	);
	assert.equal(target.helmBindings.length, 1);
	assert.deepEqual(target.helmAttempts, []);
	assert.deepEqual(target.writes, []);
});

for (const [reason, expected] of [
	["unknown", "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED"],
	["nonzero", "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED"],
	["cancel", "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED"],
]) {
	test(`production release stops after the first bound Helm ${reason} result`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const action = "production-secrets";
		const target = client(testcase, action);
		const bind = target.io.bindHelm;
		const controller = new AbortController();
		target.io.signal = controller.signal;
		let attempts = 0;
		target.io.bindHelm = (selected) => {
			const helm = bind(selected);
			return async (...request) => {
				attempts++;
				assert.equal(request[0][0], "template");
				if (reason === "unknown") throw Error(fixture);
				if (reason === "nonzero") return fail(fixture);
				const result = await helm(...request);
				controller.abort(Error(fixture));
				return result;
			};
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, target.io),
			{
				message: expected,
			},
		);
		assert.equal(attempts, 1);
		assert.deepEqual(target.helmCalls, reason === "cancel" ? ["template"] : []);
		assert.deepEqual(target.writes, []);
	});
}

test("rejects unselected release, wrong lane and redirected native history before writes", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-workloads");
	await assert.rejects(
		installProductionFromDeployment(
			"production-workloads",
			{ ...testcase.selection, kubeSystemUid: "other" },
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID",
		},
	);
	const releasePath = testcase.releasePath;
	write(releasePath, {
		...testcase.release,
		source: { ...testcase.release.source, sha: "1".repeat(40) },
	});
	await assert.rejects(
		installProductionFromDeployment(
			"production-caches",
			testcase.selection,
			target.io,
		),
	);
	write(releasePath, testcase.release);
	const previous = process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
	process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = "another-namespace";
	try {
		await assert.rejects(
			installProductionFromDeployment(
				"production-workloads",
				testcase.selection,
				target.io,
			),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID",
			},
		);
	} finally {
		if (previous === undefined)
			delete process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE;
		else process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE = previous;
	}
	assert.deepEqual(target.commands, []);
});

for (const action of [
	"production-caches",
	"production-workloads",
	"production-secrets",
]) {
	for (const mode of ["after-grant-drift", "unknown"]) {
		test(`${action} ${mode} retracts this attempt with the original preconditions`, {
			skip: !hasHelm,
		}, async (t) => {
			const testcase = settings(t);
			const target = client(testcase, action, mode);
			await assert.rejects(
				installProductionFromDeployment(action, testcase.selection, target.io),
				(error) => {
					assert.doesNotMatch(
						error.message,
						/synthetic-configuration-content/u,
					);
					if (mode === "after-grant-drift")
						assert.equal(
							error.message,
							"RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
						);
					return true;
				},
			);
			assert.deepEqual(target.writes.slice(-2), ["grant", "retract"]);
			assert.equal(target.writes.filter((step) => step === "grant").length, 1);
			assert.equal(target.fresh(), undefined);
		});
	}
}

test("bound target failure stays fatal after a transient check error", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-caches", "target-drift");
	await assert.rejects(
		installProductionFromDeployment(
			"production-caches",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_TARGET_CHANGED",
		},
	);
	assert.equal(target.commands.length, 1);
	assert.deepEqual(target.writes, []);
});

for (const [action, fault, expectedError] of [
	["production-caches", "source", "SOURCE_CHANGED"],
	["production-workloads", "source", "SOURCE_CHANGED"],
	["production-secrets", "source", "SOURCE_CHANGED"],
	["production-secrets", "material", "SOURCE_CHANGED"],
	["production-caches", "automatic-material", "SOURCE_CHANGED"],
	["production-workloads", "automatic-material", "SOURCE_CHANGED"],
	["production-secrets", "automatic-material", "SOURCE_CHANGED"],
	["production-secrets", "foreign-attempt", "SOURCE_CHANGED"],
	["production-workloads", "target", "TARGET_CHANGED"],
	["production-caches", "cancel", "INTERRUPTED"],
]) {
	test(`${action} checks recovery evidence with ${fault} change on confirmation`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const target = client(testcase, action, "unknown");
		const controller = new AbortController();
		target.io.signal = controller.signal;
		const call = target.io.kubectl;
		const material = join(
			testcase.selection.deploymentRoot,
			".secrets/prod/material/fixture.txt",
		);
		if (fault === "material") {
			const source = protectedSource(material, "synthetic fixture error");
			target.io.requireDeploymentUnchanged = source.requireUnchanged;
		}
		let confirmation;
		target.io.kubectl = async (args, input) => {
			const result = await call(args, input);
			if (
				target.fresh() &&
				args.includes("get") &&
				args.some((value) => /rolebinding$/iu.test(value))
			) {
				assert.equal(result.status, 0);
				confirmation = target.commands.length;
				if (fault === "target") {
					target.io.requireTargetUnchanged = () => {
						throw Error(fixture);
					};
				} else if (fault === "cancel") {
					controller.abort(Error(fixture));
				} else {
					write(
						fault === "material" || fault === "automatic-material"
							? material
							: testcase.valuesPath,
						{
							changed: true,
						},
					);
					if (fault === "foreign-attempt") {
						const live = target.fresh();
						const [key] = Object.keys(live.metadata.annotations);
						live.metadata.annotations[key] = "different-attempt";
						return ok(live);
					}
				}
			}
			return result;
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, target.io),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_" + expectedError,
			},
		);
		assert.equal(target.checks.recovery, 1);
		assert.equal(target.writes.filter((step) => step === "grant").length, 1);
		assert(target.commands[confirmation - 1].includes("get"));
		const withdraw = ["source", "material", "automatic-material"].includes(
			fault,
		);
		assert.deepEqual(
			target.commands.slice(confirmation).map((args) => args[0]),
			withdraw ? ["delete"] : [],
		);
		assert.equal(target.writes.includes("retract"), withdraw);
		assert.equal(target.fresh() === undefined, withdraw);
	});
}

test("production-secrets retracts this grant when a tool dependency changes during final readback", {
	skip: !hasHelm,
}, async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	const call = target.io.kubectl;
	let changedAt;
	target.io.kubectl = async (args, input) => {
		const result = await call(args, input);
		if (
			target.fresh() &&
			args.includes("get") &&
			args.includes("ValidatingAdmissionPolicy")
		) {
			assert.equal(result.status, 0);
			changedAt = target.commands.length;
			write(join(testcase.tools, "node_modules/yaml/package.json"), {});
		}
		return result;
	};
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
		},
	);
	assert.equal(target.writes.filter((step) => step === "grant").length, 1);
	assert.deepEqual(
		target.commands.slice(changedAt).map((args) => args[0]),
		["delete"],
	);
	assert.equal(target.writes.at(-1), "retract");
	assert.equal(target.fresh(), undefined);
});

test("cancellation before installation runs no bound command and emits a fixed error", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	target.io.signal = AbortSignal.abort(new Error(fixture));
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED",
		},
	);
	assert.deepEqual(target.commands, []);
});

test("cancellation during a bound read suppresses the response and stops the remaining commands", async (t) => {
	const testcase = settings(t);
	const target = client(testcase, "production-secrets");
	const controller = new AbortController();
	const kubectl = target.io.kubectl;
	target.io.signal = controller.signal;
	target.io.kubectl = async (args, input) => {
		const result = await kubectl(args, input);
		controller.abort(new Error(fixture));
		return result;
	};
	await assert.rejects(
		installProductionFromDeployment(
			"production-secrets",
			testcase.selection,
			target.io,
		),
		{
			message: "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED",
		},
	);
	assert.equal(target.commands.length, 1);
	assert.deepEqual(target.writes, []);
});

for (const action of [
	"production-caches",
	"production-workloads",
	"production-secrets",
]) {
	test(`${action} stops after the first command when manifest-referenced material changes`, {
		skip: !hasHelm,
	}, async (t) => {
		const testcase = settings(t);
		const { io, commands, writes } = client(testcase, action);
		const original = io.kubectl;
		io.kubectl = async (args, input) => {
			const reply = await original(args, input);
			if (commands.length === 1)
				write(
					join(
						testcase.selection.deploymentRoot,
						".secrets/prod/material/fixture.txt",
					),
					"changed fixture",
				);
			return reply;
		};
		await assert.rejects(
			installProductionFromDeployment(action, testcase.selection, io),
			{
				message: "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED",
			},
		);
		assert.equal(commands.length, 1);
		assert.deepEqual(writes, []);
	});
}

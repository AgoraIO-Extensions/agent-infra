import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcileSingleAgentRelease } from "../deploy/ack/single-agent-release-deploy.ts";

const sourceSha = "a".repeat(40);
const record = {
	sourceSha,
	binding: {
		schemaVersion: 1,
		revision: "approval-v1",
		operatorIds: ["01234567-8901-2345-6789-012345678901"],
		target: {
			schemaVersion: 1,
			releaseId: "test-release",
			agentId: "test-agent",
			templateId: "codex",
			expectedConfigurationRevision: 1,
			expectedImageDigest: `sha256:${"b".repeat(64)}`,
			targetImageDigest: `sha256:${"c".repeat(64)}`,
		},
	},
};
const database = {
	service: "agent-infra-postgres",
	applicationRole: "agent_infra_platform",
	administratorRole: "agent_infra_admin",
	name: "agent_infra_platform",
};
const databaseUrl = (host = database.service, query = "") =>
	Buffer.from(
		"postgresql://" +
			database.applicationRole +
			"@" +
			host +
			":5432/" +
			database.name +
			query,
	).toString("base64");
const key = "standard-template-target.json";
const deploymentRelease = {
	source: { repository: "AgoraIO-Extensions/agent-infra", sha: sourceSha },
	manifests: {},
};
const plain = { configuration: { enabled: true, api: {} }, deploymentRelease };
const managed = {
	...plain,
	configuration: {
		enabled: true,
		api: {
			[key]: Buffer.from(JSON.stringify(record.binding.target)).toString(
				"base64",
			),
		},
	},
	postgres: { enabled: true },
	chartSecrets: {
		enabled: true,
		items: { db: { data: { url: databaseUrl() } } },
	},
	secrets: { database: "db" },
};
const rendered = [
	"kind: StatefulSet\nmetadata:\n  name: agent-infra-postgres",
	"kind: Deployment\nmetadata:\n  name: agent-infra-api",
	"kind: Secret\nmetadata:\n  name: db",
].join("\n---\n");
const deployment = {
	spec: {
		template: {
			spec: {
				containers: [
					{
						name: "platform-api",
						env: [
							{
								name: "PLATFORM_DATABASE_URL",
								valueFrom: { secretKeyRef: { name: "db", key: "url" } },
							},
						],
					},
				],
			},
		},
	},
};
const defaultHistory = [
	{ revision: 1, status: "superseded" },
	{ revision: 2, status: "deployed" },
];

function fixture(t, options = {}) {
	const work = mkdtempSync(join(tmpdir(), "single-agent-release-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const target = {
		namespace: "test-workload",
		release: "test-release",
		helmHistoryNamespace: options.split ? "test-history" : undefined,
		database,
	};
	const save = (name, value) =>
		writeFileSync(join(work, name), JSON.stringify(value));
	save("values.json", options.values ?? managed);
	save("current-values.json", options.first ? null : {});
	writeFileSync(join(work, "rendered.yaml"), options.rendered ?? rendered);
	const planPath = join(work, "single-agent-release-plan.json");
	const plan = () => JSON.parse(readFileSync(planPath, "utf8"));
	const data = {
		history: options.history ?? defaultHistory,
		installed: { 1: plain, 2: managed, current: managed, ...options.installed },
		databaseUrl: options.databaseUrl ?? databaseUrl(),
		deployment,
		failures: options.failures ?? [],
	};
	const approval = Object.hasOwn(options, "approval")
		? options.approval
		: record;
	const calls = [];
	const client = (command, args, input) => {
		const { name, value, failure } = commandResponse(
			command,
			args,
			input,
			data,
		);
		calls.push({ name, args, data: input });
		if (failure) throw new Error("private command output must not escape");
		return JSON.stringify(value);
	};
	const io = {
		readReleaseInput: () => ({ sourceSha, approval }),
		helm: (args, input) => client("helm", args, input),
		kubectl: (args, input) => client("kubectl", args, input),
	};
	return {
		run: (phase, revision = work) =>
			reconcileSingleAgentRelease(target, phase, revision, io),
		work,
		save,
		plan,
		planPath,
		calls,
		target,
		data,
		approval,
	};
}

function commandResponse(command, args, input, data) {
	if (command === "helm") {
		if (args[0] === "history")
			return {
				name: "history",
				value: data.history,
				failure: data.failures.includes("history"),
			};
		const revision = args.includes("--revision")
			? args[args.indexOf("--revision") + 1]
			: "current";
		return {
			name: "values",
			value: data.installed[revision],
			failure: data.failures.includes("values"),
		};
	}
	if (args[0] === "patch") {
		const name = input.includes("kind: Secret") ? "secret" : "deployment";
		return {
			name,
			value:
				name === "secret"
					? { data: { url: data.databaseUrl } }
					: data.deployment,
			failure: data.failures.includes(name),
		};
	}
	const value = JSON.parse(
		args
			.find((arg) => arg.startsWith("release_record="))
			.slice("release_record=".length),
	);
	const name = value === null ? "revoke" : "grant";
	return { name, value, failure: data.failures.includes(name) };
}

test("check converts only the API and its Secret without a database write", (t) => {
	const f = fixture(t);
	f.run("check");
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["deployment", "secret"],
	);
});

test("first install prepares revision two with no prior read or revoke", (t) => {
	const f = fixture(t, { first: true });
	f.run("prepare");
	assert.deepEqual(f.plan(), { revision: 2, sourceSha, record });
	assert.deepEqual(f.calls, []);
});

test("failed upgrade uses the last successful managed database and split Helm history", (t) => {
	const f = fixture(t, {
		split: true,
		history: [...defaultHistory, { revision: 3, status: "failed" }],
	});
	f.run("prepare");
	assert.deepEqual(f.plan(), { revision: 4, sourceSha, record });
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["history", "values", "revoke"],
	);
	assert.equal(f.calls[1].args[f.calls[1].args.indexOf("--revision") + 1], "2");
	assert.equal(
		f.calls[1].args[f.calls[1].args.indexOf("-n") + 1],
		"test-history",
	);
	assert.equal(
		f.calls[2].args[f.calls[2].args.indexOf("-n") + 1],
		"test-workload",
	);
});

test("publish validates the stored plan and live provenance before granting", (t) => {
	const f = fixture(t, { first: true });
	f.run("prepare");
	f.run("publish");
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["history", "values", "grant"],
	);
	f.save("single-agent-release-plan.json", { revision: 3, sourceSha, record });
	assert.throws(() => f.run("publish"), /SINGLE_AGENT_RELEASE_PLAN_DRIFT/);
	assert.equal(f.calls.at(-1).name, "history");
});

test("unknown grant triggers one cleanup revoke and never retries the grant", (t) => {
	const f = fixture(t, { first: true, failures: ["grant"] });
	f.run("prepare");
	assert.throws(() => f.run("publish"), {
		message: "SINGLE_AGENT_RELEASE_KUBECTL_FAILED",
	});
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["history", "values", "grant", "revoke"],
	);
});

test("rollback check and rollback follow dropped authority back to the successful revision", (t) => {
	const f = fixture(t, {
		history: [
			{ revision: 1, status: "superseded" },
			{ revision: 2, status: "failed" },
		],
		installed: { 1: managed, 2: plain, 3: plain },
	});
	f.run("rollback-check", "3");
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["values", "history", "values", "values"],
	);
	f.calls.length = 0;
	f.run("rollback", "3");
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["values", "history", "values", "values", "revoke"],
	);
});

test("alternative PostgreSQL targets and retained file-backed authority fail before writes", (t) => {
	const f = fixture(t, {
		databaseUrl: databaseUrl(database.service, "?host=elsewhere"),
		installed: {
			1: {
				configuration: { api: { "standard-template-release.json": "fixture" } },
			},
		},
	});
	assert.throws(
		() => f.run("check"),
		/SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED/,
	);
	assert.throws(
		() => f.run("rollback", "1"),
		/SINGLE_AGENT_RELEASE_LEGACY_BINDING/,
	);
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["deployment", "secret", "values"],
	);
});

test("binding uses the protected lane database and refuses a different installed role", (t) => {
	const name = "slot_platform";
	const applicationRole = "slot_reader";
	const administratorRole = "slot_writer";
	const f = fixture(t, {
		first: true,
		installed: {
			2: {
				...managed,
				chartSecrets: {
					enabled: true,
					items: {
						db: {
							data: {
								url: Buffer.from(
									"postgresql://slot_reader@slot-db.test-workload.svc/slot_platform",
								).toString("base64"),
							},
						},
					},
				},
			},
		},
	});
	f.target.database = {
		service: "slot-db",
		name,
		applicationRole,
		administratorRole,
	};
	f.run("prepare");
	f.run("publish");
	const write = f.calls.at(-1);
	assert.equal(write.name, "grant");
	assert.ok(write.args.includes("slot-db-0"));
	assert.equal(write.args[write.args.indexOf("-d") + 1], name);
	assert.equal(write.args[write.args.indexOf("-U") + 1], administratorRole);
	assert.ok(write.args.includes(`application_role=${applicationRole}`));
	f.target.database = { ...f.target.database, applicationRole: "other_reader" };
	assert.throws(() => f.run("publish"), {
		message: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.equal(f.calls.at(-1).name, "values");
});

test("database URLs use the native PostgreSQL format and refuse ambiguous authorities", (t) => {
	const f = fixture(t, {
		databaseUrl: databaseUrl(`${database.service}%2Cexternal.invalid`),
	});
	assert.throws(() => f.run("check"), {
		message: "SINGLE_AGENT_RELEASE_DATABASE_UNSUPPORTED",
	});
	assert.deepEqual(
		f.calls.map((call) => call.name),
		["deployment", "secret"],
	);
});

const noApproval = { approval: undefined, values: plain };
const first = { first: true };
const failed = {
	history: [...defaultHistory, { revision: 3, status: "failed" }],
	installed: { 3: plain },
};
const failedExternal = { ...failed, installed: { 3: plain, 2: plain } };
const external = {
	...managed,
	chartSecrets: {
		enabled: true,
		items: { db: { data: { url: databaseUrl("external.invalid") } } },
	},
};
const unscoped = {
	configuration: { api: { "standard-template-release.json": "fixture" } },
};
const pending = [...defaultHistory, { revision: 3, status: "pending-upgrade" }];
const currentPlan = { revision: 2, sourceSha, record };
const scenarios = [
	{
		title: "check with a valid rendered database",
		phase: "check",
		calls: ["deployment", "secret"],
	},
	{
		title: "check without an approval",
		phase: "check",
		options: noApproval,
		calls: [],
	},
	{
		title: "check ignores an approval for another source",
		phase: "check",
		options: {
			...noApproval,
			approval: { ...record, sourceSha: "d".repeat(40), binding: "unused" },
		},
		calls: [],
	},
	{
		title: "check rejects file-backed authority",
		phase: "check",
		options: { ...noApproval, values: unscoped },
		error: "UNSCOPED",
		calls: [],
	},
	{
		title: "check rejects missing target projection",
		phase: "check",
		options: { values: plain },
		error: "TARGET_DRIFT",
		calls: [],
	},
	{
		title: "check rejects a malformed active approval",
		phase: "check",
		options: { approval: { ...record, binding: null } },
		error: "TARGET_INVALID",
		calls: [],
	},
	{
		title: "check rejects a present null approval",
		phase: "check",
		options: { approval: null },
		error: "BINDING_INVALID",
		calls: [],
	},
	{
		title: "check rejects a missing StatefulSet before invoking kubectl",
		phase: "check",
		options: { rendered: rendered.slice(rendered.indexOf("---") + 3) },
		error: "DATABASE_UNSUPPORTED",
		calls: [],
	},
	{
		title: "check rejects an alternate host",
		phase: "check",
		options: { databaseUrl: databaseUrl("external.invalid") },
		error: "DATABASE_UNSUPPORTED",
		calls: ["deployment", "secret"],
	},
	{
		title: "check rejects a URL query overriding the database",
		phase: "check",
		options: { databaseUrl: databaseUrl(database.service, "?dbname=other") },
		error: "DATABASE_UNSUPPORTED",
		calls: ["deployment", "secret"],
	},
	{
		title: "prepare first install",
		phase: "prepare",
		options: first,
		calls: [],
		planAfter: currentPlan,
	},
	{
		title: "prepare existing managed release",
		phase: "prepare",
		options: { split: true },
		calls: ["history", "values", "revoke"],
		planAfter: { ...currentPlan, revision: 3 },
	},
	{
		title: "prepare uses the successful predecessor after a failed release",
		phase: "prepare",
		options: failed,
		calls: ["history", "values", "revoke"],
		planAfter: { ...currentPlan, revision: 4 },
	},
	{
		title: "prepare repairs an external release with no binding",
		phase: "prepare",
		options: { ...noApproval, ...failedExternal },
		calls: ["history", "values"],
		planAfter: null,
	},
	{
		title: "prepare rejects a pending revision before revoking",
		phase: "prepare",
		options: { history: pending },
		error: "REVISION_INVALID",
		calls: ["history", "values"],
	},
	{
		title: "prepare stops on a failed revoke before saving a plan",
		phase: "prepare",
		options: { failures: ["revoke"] },
		error: "KUBECTL_FAILED",
		calls: ["history", "values", "revoke"],
	},
	{
		title: "publish verifies live values before granting",
		phase: "publish",
		planBefore: currentPlan,
		calls: ["history", "values", "grant"],
	},
	{
		title: "publish with no new approval still checks current values",
		phase: "publish",
		options: { ...noApproval, installed: { current: plain } },
		planBefore: null,
		calls: ["values"],
	},
	{
		title: "publish rejects a changed approval under the same revision",
		phase: "publish",
		planBefore: {
			...currentPlan,
			record: {
				...record,
				binding: { ...record.binding, expiresAt: "2027-01-01T00:00:00Z" },
			},
		},
		error: "PLAN_DRIFT",
		calls: ["history"],
	},
	{
		title: "publish rejects live source drift",
		phase: "publish",
		planBefore: currentPlan,
		options: {
			installed: {
				2: {
					...managed,
					deploymentRelease: {
						...deploymentRelease,
						source: { sha: "d".repeat(40) },
					},
				},
			},
		},
		error: "DEPLOYMENT_DRIFT",
		calls: ["history", "values"],
	},
	{
		title: "publish rejects a missing target in live values",
		phase: "publish",
		planBefore: currentPlan,
		options: { installed: { 2: plain } },
		error: "TARGET_DRIFT",
		calls: ["history", "values"],
	},
	{
		title: "publish cleans up an unknown grant without replay",
		phase: "publish",
		planBefore: currentPlan,
		options: { failures: ["grant"] },
		error: "KUBECTL_FAILED",
		calls: ["history", "values", "grant", "revoke"],
	},
	{
		title: "publish stops if both the grant and cleanup replies are lost",
		phase: "publish",
		planBefore: currentPlan,
		options: { failures: ["grant", "revoke"] },
		error: "KUBECTL_FAILED",
		calls: ["history", "values", "grant", "revoke"],
	},
	{
		title: "rollback check reads the predecessor without revoking",
		phase: "rollback-check",
		revision: "1",
		options: failed,
		calls: ["values", "history", "values", "values"],
	},
	{
		title: "rollback revokes even when the failed revision dropped its target",
		phase: "rollback",
		revision: "1",
		options: { ...failed, split: true },
		calls: ["values", "history", "values", "values", "revoke"],
	},
	{
		title:
			"rollback rejects an unsafe predecessor even if the current target is managed",
		phase: "rollback",
		revision: "1",
		options: { ...failed, installed: { 2: external, 3: managed } },
		error: "DATABASE_UNSUPPORTED",
		calls: ["values", "history", "values", "values"],
	},
	{
		title: "rollback needs no database when there is no bound history",
		phase: "rollback",
		revision: "1",
		options: failedExternal,
		calls: ["values", "history", "values", "values"],
	},
	{
		title: "rollback rejects a failed origin without a successful predecessor",
		phase: "rollback",
		revision: "1",
		options: {
			history: [{ revision: 2, status: "failed" }],
			installed: { 2: plain },
		},
		error: "REVISION_INVALID",
		calls: ["values", "history", "values"],
	},
	{
		title:
			"rollback rejects historical embedded authority without reading current values",
		phase: "rollback",
		revision: "1",
		options: { installed: { 1: unscoped } },
		error: "LEGACY_BINDING",
		calls: ["values"],
	},
	{
		title:
			"rollback rejects string revisions in history before trying to revoke",
		phase: "rollback",
		revision: "1",
		options: { history: [{ revision: "2", status: "deployed" }] },
		error: "REVISION_INVALID",
		calls: ["values", "history"],
	},
	{
		title: "rollback rejects an illegal target before reading Helm",
		phase: "rollback",
		revision: "01",
		error: "REVISION_INVALID",
		calls: [],
	},
];

function loadPlan(f, scenario, value) {
	if (Object.hasOwn(scenario, "planBefore"))
		f.save("single-agent-release-plan.json", value);
}

function actualPlan(f) {
	return existsSync(f.planPath) ? f.plan() : undefined;
}

for (const scenario of scenarios) {
	test(scenario.title, (t) => {
		const f = fixture(t, scenario.options);
		loadPlan(f, scenario, scenario.planBefore);
		if (scenario.error)
			assert.throws(() => f.run(scenario.phase, scenario.revision), {
				message: `SINGLE_AGENT_RELEASE_${scenario.error}`,
			});
		else f.run(scenario.phase, scenario.revision);
		assert.deepEqual(
			f.calls.map((call) => call.name),
			scenario.calls,
		);
		assert.deepEqual(
			actualPlan(f),
			Object.hasOwn(scenario, "planAfter")
				? scenario.planAfter
				: scenario.planBefore,
		);
	});
}

// biome-ignore lint/suspicious/noUndeclaredEnvVars: This direct Node test is outside Turbo.
const legacyFixture = process.env.AGENT_INFRA_SINGLE_AGENT_LEGACY_FIXTURE;
const legacyDigests = {
	"deploy-gate.mjs":
		"420d02822be452d782a668d859733a67b4c08d3c861fba450ff5964d2abb761e",
	"deployment-release.mjs":
		"5ced9cf79d6ce0b330f77db7ab516cd2ae21220a534c59bce37c303adb5c0da2",
	"single-agent-release-deploy.mjs":
		"d60f4f5f2f067c9a7ab31e6f8ce16e5b79ebcfa9729cbe7c0733319f82e5e6a2",
	"single-agent-release.sql":
		"2e574061278ac6e83c961fe6e83b00d8aac223c97ecef974cb95b4a794382cdf",
};
test("the five TypeScript phases match the fixed legacy commands", {
	skip: !legacyFixture,
}, async (t) => {
	const scriptsAtPinnedSource = Object.entries(legacyDigests).map(
		([name, digest]) => {
			const bytes = readFileSync(join(legacyFixture, name));
			assert.equal(
				createHash("sha256").update(bytes).digest("hex"),
				digest,
				name,
			);
			return { name, bytes };
		},
	);
	for (const scenario of scenarios) {
		await t.test(scenario.title, (tt) => {
			const f = fixture(tt, scenario.options);
			const lane = join(f.work, "environments", "prod");
			const scripts = join(f.work, "scripts");
			const split = Boolean(f.target.helmHistoryNamespace);
			// The old script permits a history namespace override only for its production lane.
			f.target.namespace = "agent-infra";
			f.target.release = "agent-infra";
			if (split) f.target.helmHistoryNamespace = "agent-infra-helm-history";
			mkdirSync(join(lane, "operator"), { recursive: true });
			mkdirSync(scripts);
			for (const { name, bytes } of scriptsAtPinnedSource)
				writeFileSync(join(scripts, name), bytes);
			f.save("environments/prod/lane.json", {
				namespace: f.target.namespace,
				release: f.target.release,
				source: { sha: "e".repeat(40) },
			});
			if (f.approval !== undefined)
				f.save(
					"environments/prod/operator/single-agent-template-release.json",
					f.approval,
				);
			f.save("release.json", deploymentRelease);
			f.save("command-data.json", f.data);
			writeFileSync(
				join(f.work, "fake-command"),
				`#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const respond = ${commandResponse};
const [flag, kubeconfig, ...args] = process.argv.slice(2);
if (flag !== "--kubeconfig" || kubeconfig !== "synthetic-kubeconfig") process.exit(80);
const command = basename(process.argv[1]);
const input = command === "kubectl" ? readFileSync(0, "utf8") : undefined;
const data = JSON.parse(readFileSync(join(process.cwd(), "command-data.json"), "utf8"));
const response = respond(command, args, input, data);
appendFileSync("legacy-calls.jsonl", JSON.stringify({ name: response.name, args, data: input }) + "\\n");
if (response.failure) { console.error("private fixture output"); process.exit(1); }
console.log(JSON.stringify(response.value));
`,
				{ mode: 0o700 },
			);
			for (const command of ["helm", "kubectl"])
				symlinkSync("fake-command", join(f.work, command));
			loadPlan(f, scenario, scenario.planBefore);
			const old = spawnSync(
				process.execPath,
				[
					join(scripts, "single-agent-release-deploy.mjs"),
					"prod",
					scenario.phase,
					scenario.revision ?? f.work,
				],
				{
					cwd: f.work,
					env: {
						PATH: f.work,
						AGENT_INFRA_KUBECONFIG: "synthetic-kubeconfig",
						AGENT_INFRA_RELEASE_FILE: join(f.work, "release.json"),
						...(split
							? {
									AGENT_INFRA_HELM_HISTORY_NAMESPACE:
										f.target.helmHistoryNamespace,
								}
							: {}),
					},
					encoding: "utf8",
				},
			);
			assert.equal(old.status, scenario.error ? 1 : 0, old.stderr);
			assert.equal(
				old.stderr.trim(),
				(scenario.error && `SINGLE_AGENT_RELEASE_${scenario.error}`) || "",
			);
			const oldPlan = actualPlan(f);
			const callsPath = join(f.work, "legacy-calls.jsonl");
			const oldCalls = existsSync(callsPath)
				? readFileSync(callsPath, "utf8")
						.trimEnd()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [];
			rmSync(f.planPath, { force: true });
			loadPlan(f, scenario, scenario.planBefore);
			if (scenario.error)
				assert.throws(() => f.run(scenario.phase, scenario.revision), {
					message: old.stderr.trim(),
				});
			else f.run(scenario.phase, scenario.revision);
			assert.deepEqual(actualPlan(f), oldPlan);

			const compared = f.calls.map(({ name, args, data }) => {
				if (name === "grant" || name === "revoke") {
					const positions = args.slice(-8);
					assert.deepEqual(positions, [
						"-v",
						`database_name=${database.name}`,
						"-v",
						`application_role=${database.applicationRole}`,
						"-v",
						`administrator_role=${database.administratorRole}`,
						"-f",
						"-",
					]);
					assert.match(
						data,
						/set_config\('deployment_ops\.application_role', :'application_role', true\)/u,
					);
					return { name, args: [...args.slice(0, -8), "-f", "-"] };
				}
				return { name, args, ...(data === undefined ? {} : { data }) };
			});
			assert.deepEqual(
				compared,
				oldCalls.map((call) => {
					if (call.name !== "grant" && call.name !== "revoke") return call;
					assert.ok(call.data.includes("pg_advisory_xact_lock"));
					return { name: call.name, args: call.args };
				}),
			);
		});
	}
});

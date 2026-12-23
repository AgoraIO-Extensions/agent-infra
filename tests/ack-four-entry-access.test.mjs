import assert from "node:assert/strict";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
	pilotDigest,
	pilotNamespace,
	pilotOidcUser,
} from "../deploy/ack/pilot-version.ts";
import { reply, selectCustodian } from "./support/pilot-custodian.mjs";

const { fourEntryAccess, fourEntryRules } = await import(
	"../deploy/ack/runners/four-entry-access.ts"
);

function fixture(t) {
	const recordDirectory = realpathSync(
		mkdtempSync(join(tmpdir(), "four-entry-")),
	);
	t.after(() => rmSync(recordDirectory, { recursive: true, force: true }));
	const rbac = "rbac.authorization.k8s.io";
	const role = {
		apiVersion: rbac + "/v1",
		kind: "Role",
		metadata: {
			namespace: pilotNamespace,
			name: "fixture-role",
			uid: "role",
			resourceVersion: "10",
		},
		rules: [
			{
				apiGroups: [""],
				resources: ["secrets"],
				verbs: ["get", "list", "watch", "patch", "create", "delete"],
			},
		],
	};
	const binding = {
		metadata: {
			namespace: pilotNamespace,
			name: "fixture-binding",
			uid: "binding",
			resourceVersion: "11",
		},
		roleRef: { apiGroup: rbac, kind: "Role", name: role.metadata.name },
		subjects: [{ apiGroup: rbac, kind: "User", name: pilotOidcUser }],
	};
	const plan = {
		operation: "11111111-1111-4111-8111-111111111111",
		witness: { sequence: 1, sha256: "b".repeat(64) },
		installer: "installation-owner",
		clusterUid: "cluster",
		materialUid: "material-uid",
		businessUid: "prod-uid",
		logUid: "log-uid",
		version: "pv1-" + "a".repeat(32),
		role: {
			name: role.metadata.name,
			uid: "role",
			resourceVersion: "10",
			rulesSha256: pilotDigest(JSON.stringify(role.rules)),
		},
		binding: {
			name: binding.metadata.name,
			uid: "binding",
			resourceVersion: "11",
		},
		legacyLogs: ["deploy-log-42-1-apply"],
		notBefore: Date.now() - 60000,
		expires: Date.now() + 60000,
	};
	const state = {
		plan,
		role,
		binding,
		requests: [],
		writes: 0,
		mode: "normal",
	};
	const authorized = structuredClone(plan);
	selectCustodian((request) => {
		if (state.mode === "no-owner") return [];
		if (
			![
				"four-entry-install",
				"four-entry-check",
				"four-entry-verify",
				"four-entry-reconcile",
			].includes(request.action) ||
			authorized.operation !== request.operation
		)
			return [];
		return [
			reply(
				request,
				authorized.version,
				authorized.witness,
				{
					plan: pilotDigest(
						JSON.stringify({ ...authorized, action: request.action }),
					),
				},
				{ decision: state.mode === "revoked" ? "revoked" : "approved" },
			),
		];
	});
	const ok = (body) => ({ status: 0, stdout: JSON.stringify(body) });
	const io = {
		async kubectl(args, body) {
			if (args[0] === "get") {
				if (args[1] === "namespace") {
					const name = args[2];
					const uid = {
						"agent-infra": "prod-uid",
						"agent-infra-deployer": "material-uid",
						"agent-infra-deploy-logs": "log-uid",
					}[name];
					return ok({
						metadata: {
							name,
							uid,
							labels: {
								"agent-infra.agora.io/role": "deploy-executor-logs",
								"agent-infra.agora.io/log-owner": "production-deployer",
							},
						},
					});
				}
				if (args[1] === "rolebindings")
					return ok({
						kind: "RoleBindingList",
						metadata: {},
						items: state.mode === "shared" ? [binding, binding] : [binding],
					});
				assert.equal(args[1], "role");
				return ok(state.role);
			}
			if (args[0] === "create") {
				const review = JSON.parse(body);
				const { user, resourceAttributes: a } = review.spec;
				state.requests.push(review.spec);
				assert.notEqual(user, plan.installer);
				assert.equal(review.kind, "SubjectAccessReview");
				let allowed = user === pilotOidcUser;
				if (a.namespace === pilotNamespace) {
					allowed =
						allowed &&
						a.resource === "secrets" &&
						state.role.rules.some(
							(r) =>
								r.verbs.includes(a.verb) &&
								(!r.resourceNames || r.resourceNames.includes(a.name)),
						);
					if (
						state.mode === "other-job" &&
						user.endsWith(":preview-inputs") &&
						a.resource === "secrets" &&
						a.verb === "get"
					)
						allowed = true;
					if (state.mode === "indirect" && a.resource === "pods")
						allowed = true;
					if (state.mode === "residual" && state.writes > 0 && a.verb === "get")
						allowed = true;
				}
				if (a.verb === "impersonate")
					allowed =
						state.mode === "proxy" && user.endsWith(":ack-4438-receivers");
				if (
					state.mode === "history" &&
					a.namespace === "agent-infra" &&
					a.verb === "list"
				)
					allowed = false;
				if (state.mode === "exec" && a.subresource === "exec") allowed = false;
				if (state.mode === "log" && a.namespace === "agent-infra-deploy-logs")
					allowed = false;
				return ok({
					...review,
					status: {
						allowed,
						...(state.mode === "uncertain" && {
							evaluationError: "synthetic-private",
						}),
					},
				});
			}
			assert.equal(args[0], "replace");
			const replacement = JSON.parse(body);
			assert.deepEqual(replacement.metadata, role.metadata);
			assert.deepEqual(replacement.rules, fourEntryRules(plan.legacyLogs));
			if (args.includes("--dry-run=server")) return ok(replacement);
			state.writes++;
			if (state.mode === "race")
				return { status: 1, stderr: "synthetic-private" };
			state.role = {
				...replacement,
				metadata: { ...replacement.metadata, resourceVersion: "12" },
			};
			if (state.mode === "lost") throw Error("synthetic-private");
			return ok(state.role);
		},
	};
	const run = (action) =>
		fourEntryAccess(
			"four-entry-" + action,
			{
				username: "installation-owner",
				clusterUid: "cluster",
				recordDirectory,
				readApproval: () => ({
					...structuredClone(plan),
					action: "four-entry-" + action,
				}),
			},
			io,
		);
	return { run, state };
}

test("a pre-approved named replacement narrows only the selected material Role and keeps the original history, backup and operational permissions", async (t) => {
	const { run, state } = fixture(t);
	await run("check");
	assert.equal(state.writes, 0);
	await run("install");
	await run("verify");
	assert.equal(state.writes, 1);
	const requests = state.requests.map((s) => s.resourceAttributes);
	assert.ok(
		requests.some(
			(a) =>
				a.resource === "pods" &&
				a.subresource === "exec" &&
				a.name === "agent-infra-postgres-0",
		),
	);
	assert.ok(
		requests.some(
			(a) =>
				a.namespace === "agent-infra" &&
				a.verb === "list" &&
				a.resource === "secrets",
		),
	);
	assert.ok(
		requests.some(
			(a) =>
				a.resource === "secrets" &&
				a.verb === "get" &&
				a.name === "deploy-log-42-1-apply",
		),
	);
	assert.ok(!JSON.stringify(state.role).includes("pilot-input-"));
	assert.deepEqual(
		state.role.rules.flatMap((row) => row.verbs),
		["get", "patch"],
	);
});
test("unexpected actors, shared or replaced roles and loss of existing duties stop before any change", async (t) => {
	for (const change of [
		"history",
		"exec",
		"log",
		"uncertain",
		"shared",
		"indirect",
		"subject",
		"stale",
		"wildcard",
		"expired",
		"forged-log",
		"revoked",
		"no-owner",
		"other-job",
		"proxy",
	]) {
		const { run, state } = fixture(t);
		state.mode = change;
		if (change === "subject") state.binding.subjects[0].name = "other";
		if (change === "stale") state.role.metadata.resourceVersion = "13";
		if (change === "wildcard") state.role.rules[0].resources = ["*"];
		if (change === "expired") state.plan.expires = 0;
		if (change === "forged-log") state.plan.legacyLogs = ["pilot-input-fake"];
		await assert.rejects(run("install"), /FOUR_ENTRY_REJECTED/, change);
		assert.equal(state.writes, 0);
	}
});

test("a lost response is reconciled by readback only, replacement or residual reads never restore the wide role", async (t) => {
	for (const mode of ["lost", "race", "residual"]) {
		const { run, state } = fixture(t);
		state.mode = mode;
		await assert.rejects(run("install"), /RESULT_UNKNOWN/);
		if (mode === "lost")
			assert.equal(await run("reconcile"), "RUNNER_FOUR_ENTRY_VERIFIED\n");
		else await assert.rejects(run("reconcile"), /RESULT_UNKNOWN/);
		await assert.rejects(run("install"));
		state.role.metadata.uid = "replacement";
		await assert.rejects(run("reconcile"), /RESULT_UNKNOWN/);
		assert.equal(state.writes, 1);
	}
});

// Reviewed at f41a1fa31cdfe548958325aad3b4d237307a067c. Check the entry,
// audience and permission boundary, without pinning unrelated workflow text.
const sharedJobs = [
	[
		"assemble-ack-4405-publication",
		"assemble",
		"ack-4405-publication-assembly",
		"isolated-publication-assembly",
	],
	["deploy-preview", "status", "preview", "preview-status"],
	[
		"deploy-preview",
		"precheck_browser_site",
		"preview-inputs",
		"preview-deployment-inputs",
	],
	[
		"maintain-ack-4405",
		"maintain",
		"ack-4405-maintenance",
		"isolated-maintenance",
	],
	[
		"prepare-preview-images",
		"registry_target",
		"preview-inputs",
		"preview-registry-target",
	],
	[
		"preview-writer",
		"publish_inputs",
		"preview-inputs",
		"preview-deployment-inputs",
	],
	["preview-writer", "apply", "preview", "preview-deploy"],
	[
		"renew-ack-4405-directory-tls",
		"renew",
		"ack-4405-maintenance",
		"isolated-directory-tls",
	],
	[
		"restore-ack-4438-receivers",
		"receiver",
		"ack-4438-receivers",
		"external-service-acceptance/executor",
	],
];
test("all nine other pool jobs keep their own programs and are checked only for denied access", async (t) => {
	const { run, state } = fixture(t);
	await run("check");
	assert.equal(state.writes, 0);
	const workflows = ".github/workflows";
	const actual = [];
	for (const path of readdirSync(workflows).filter((p) => p.endsWith(".yml"))) {
		const file = path.slice(0, -4);
		if (
			[
				"deploy-pilot",
				"deploy-production",
				"production-ops",
				"maintain-agent-volumes",
			].includes(file)
		)
			continue;
		const { jobs } = parse(readFileSync(join(workflows, path), "utf8"));
		for (const [id, job] of Object.entries(jobs)) {
			if (job["runs-on"] !== "agent-infra-deploy") continue;
			actual.push([file, id]);
			const [, , audience, program] = sharedJobs.find(
				([name, key]) => name === file && key === id,
			);
			assert.equal(job.environment, audience);
			assert.equal(job.permissions["id-token"], "write");
			assert.ok(
				job.steps.some((s) => s.run?.includes(`node deploy/ack/${program}.ts`)),
			);
			assert.doesNotMatch(
				JSON.stringify(job),
				/pilot-input-|pilot-reader|PILOT_AUTHORITY|pilot-deploy\.ts|pilot-bootstrap|four-entry-/,
			);
			const actor = pilotOidcUser.replace(/:production$/u, `:${audience}`);
			const probes = state.requests
				.filter((req) => req.user === actor)
				.map((req) => req.resourceAttributes);
			for (const [resource, verb] of [
				["secrets", "get"],
				["secrets", "list"],
				["secrets", "watch"],
				["pods", "create"],
				["serviceaccounts", "create"],
				["rolebindings", "create"],
				["users", "impersonate"],
			]) {
				assert.ok(
					probes.some((a) => a.resource === resource && a.verb === verb),
				);
			}
			t.diagnostic(`${file}/${id} ${program} synthetic denials verified`);
		}
	}
	assert.deepEqual(
		actual.sort(),
		sharedJobs.map(([file, id]) => [file, id]).sort(),
	);
});

test("the same four production workflows retain six production jobs and only five consult deployment identity", async () => {
	const entries = [
		"deploy-pilot",
		"deploy-production",
		"production-ops",
		"maintain-agent-volumes",
	];
	const jobs = [];
	for (const file of entries) {
		const workflow = parse(
			readFileSync(`.github/workflows/${file}.yml`, "utf8"),
		);
		for (const [name, job] of Object.entries(workflow.jobs)) {
			if (job.environment !== "production") continue;
			if (name === "apply") {
				assert.ok(job.needs.includes("plan"));
				assert.match(job.if, /needs\.plan\.result == 'success'/);
				assert.match(workflow.jobs.plan.if, /ref_protected/);
			} else assert.match(job.if, /ref_protected/);
			assert.equal(job.permissions["id-token"], "write");
			const consults = job.steps.some(
				(step) => step.env?.PRODUCTION_DEPLOY_IDENTITY,
			);
			jobs.push([file, name, consults]);
			assert.doesNotMatch(
				JSON.stringify(job),
				/pilot-input-|pilot-reader|PILOT_INPUT_PLAN/,
			);
		}
		const inputs = workflow.on.workflow_dispatch.inputs;
		if (file === "deploy-production")
			for (const cmd of ["deploy", "accept", "rollback"])
				assert.ok(inputs.command.options.includes(cmd));
		if (file === "maintain-agent-volumes")
			assert.deepEqual(inputs.command.options, [
				"agent-volume-status",
				"agent-volume-plan",
				"agent-volume-apply",
			]);
		if (file === "production-ops")
			for (const task of ["publication-identity", "read-log", "diagnose"])
				assert.ok(inputs.task.options.includes(task));
	}
	assert.deepEqual(jobs, [
		["deploy-pilot", "deploy", true],
		["deploy-production", "plan", true],
		["deploy-production", "apply", true],
		["production-ops", "ops", false],
		["maintain-agent-volumes", "plan", true],
		["maintain-agent-volumes", "apply", true],
	]);
});

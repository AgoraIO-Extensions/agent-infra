import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { reviewPreviewAccess } from "../deploy/ack/preview-access.ts";

const identities = {
	preview:
		"github:repo:AgoraIO-Extensions@111/agent-infra@222:environment:preview",
	production:
		"github:repo:AgoraIO-Extensions@111/agent-infra@222:environment:production",
};
function fixture(t, scenario = "correct", slot = "p1") {
	const dir = mkdtempSync(join(tmpdir(), "preview-access-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const trace = join(dir, "trace");
	writeFileSync(trace, "");
	const binary = join(dir, "kubectl");
	writeFileSync(
		binary,
		`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (!args.includes("--kubeconfig") || args.includes("--as")) process.exit(1);
const fail = process.env.SCENARIO;
if (args.includes("get")) {
	if (args.slice(args.indexOf("get")).join(" ") !== "get namespace agent-infra-preview-${slot} -o jsonpath={.metadata.uid}") process.exit(1);
	const reread = fs.readFileSync(process.env.TRACE, "utf8").includes('"kind":"NamespaceRead"');
	fs.appendFileSync(process.env.TRACE, JSON.stringify({kind:"NamespaceRead"}) + "\\n");
	if (["empty","empty-grant","appeared","disabled","disabled-grant","disabled-update","disabled-delete"].includes(fail) && !(fail === "appeared" && reread)) {
		console.error('Error from server (NotFound): namespaces "agent-infra-preview-${slot}" not found'); process.exit(1);
	}
	if (fail === "read-denied") {console.error("DO_NOT_PRINT");process.exit(1);}
	if (fail === "unexpected-empty") process.exit(0);
	console.log(fail === "replaced" && reread ? "replacement" : "fixture-uid"); process.exit(0);
}
const rule = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(process.env.TRACE, JSON.stringify(rule) + "\\n");
if (rule.kind === "SelfSubjectReview") {
	if (!args.includes("/apis/authentication.k8s.io/v1/selfsubjectreviews")) process.exit(1);
	console.log(JSON.stringify({...rule, status:{userInfo:{username:process.env.IDENTITY,extra:{private:["DO_NOT_PRINT"]}}}}));
} else {
	if (rule.kind !== "SelfSubjectAccessReview" || !args.includes("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")) process.exit(1);
	const a = rule.spec.resourceAttributes;
	let allowed = (a.namespace === "agent-infra-preview-${slot}" && !["empty","appeared"].includes(fail)) ||
		(a.resource === "namespaces" && a.name === "agent-infra-preview-${slot}" && a.verb === "get") ||
		(a.namespace === "agent-infra-preview-control" && a.name === "${slot}-deploy-input" && a.verb === "get") ||
		(a.namespace === "agent-infra-preview-control" && a.name === "${slot}-certificate-backup" && ["get","update"].includes(a.verb));
	if (["disabled","disabled-grant","disabled-update","disabled-delete"].includes(fail))
		allowed = a.resource === "namespaces" && a.verb === "get" && a.name === "agent-infra-preview-${slot}" ||
			(fail === "disabled-grant" && a.name === "${slot}-certificate-backup" && a.verb === "update") ||
			(fail === "disabled-" + a.verb && a.resource === "deployments" && a.name === "agent-infra-api" && a.namespace === "agent-infra-preview-${slot}");
	if (a.namespace === "agent-infra" && a.name === "agent-infra-directory" && fail === "production-" + a.verb) allowed = true;
	if (fail === "slot-denied" && a.namespace === "agent-infra-preview-${slot}" && a.name === "agent-infra-worker") allowed = false;
	if (fail === "transport" && a.resource === "clusterrolebindings") { console.error("DO_NOT_PRINT");process.exit(1); }
	const status = {allowed, reason:"DO_NOT_PRINT"};
	if (fail === "evaluation-error" && a.resource === "clusterrolebindings") status.evaluationError = "DO_NOT_PRINT";
	console.log(JSON.stringify({...rule,status}));
}`,
	);
	chmodSync(binary, 0o700);
	const env = {
		...process.env,
		PATH: dir + ":" + process.env.PATH,
		TRACE: trace,
		RUNNER_TEMP: dir,
		KUBERNETES_OIDC_AUDIENCE: "test-audience",
		GITHUB_STEP_SUMMARY: join(dir, "summary"),
		SCENARIO: scenario,
		IDENTITY: identities.preview,
		GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
		GITHUB_REPOSITORY_OWNER_ID: "111",
		GITHUB_REPOSITORY_ID: "222",
		GITHUB_SHA: "a".repeat(40),
		GITHUB_RUN_ID: "34",
		GITHUB_RUN_ATTEMPT: "2",
	};
	return {
		run: () => reviewPreviewAccess(join(dir, "config"), env, slot),
		env,
		trace: () =>
			readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
	};
}

test("the preview identity checks workload rights against the same present namespace", (t) => {
	const f = fixture(t);
	const evidence = f.run();
	assert.equal(evidence.passed, true);
	assert.equal(evidence.slotState, "present");
	assert.equal(evidence.runId, "34");
	assert.equal(evidence.attempt, "2");
	assert.equal(evidence.executorSha, "a".repeat(40));
	const requests = f.trace();
	const reviews = requests
		.filter((x) => x.kind === "SelfSubjectAccessReview")
		.map((x) => x.spec.resourceAttributes);
	assert.equal(requests[0].kind, "SelfSubjectReview");
	assert.equal(requests[1].kind, "NamespaceRead");
	assert.equal(requests.at(-1).kind, "NamespaceRead");
	for (const [resource, name] of [
		["deployments", "agent-infra-api"],
		["deployments", "agent-infra-worker"],
		["deployments", "agent-infra-web"],
		["deployments", "agent-infra-directory"],
		["statefulsets", "agent-infra-postgres"],
	]) {
		for (const [namespace, verbs] of [
			["agent-infra-preview-p1", ["patch"]],
			["agent-infra", ["patch", "update", "delete"]],
			["kube-system", ["patch", "update", "delete"]],
		])
			for (const verb of verbs)
				assert(
					reviews.some(
						(r) =>
							r.group === "apps" &&
							r.resource === resource &&
							r.name === name &&
							r.namespace === namespace &&
							r.verb === verb,
					),
				);
	}
	assert(
		reviews.some(
			(r) =>
				r.resource === "clusterrolebindings" &&
				r.verb === "create" &&
				!r.namespace,
		),
	);
	assert(
		reviews.some(
			(r) =>
				r.resource === "secrets" &&
				r.namespace === "agent-infra-deployer" &&
				r.name === "production-deployer" &&
				r.verb === "get",
		),
	);
	assert(
		reviews.some(
			(r) =>
				r.resource === "serviceaccounts" &&
				r.verb === "impersonate" &&
				r.name === "production-deployer",
		),
	);
	assert(!JSON.stringify(evidence).includes("DO_NOT_PRINT"));
});

test("an inactive slot requires its named namespace read and denies its workload and control grants", (t) => {
	const f = fixture(t, "disabled", "p2");
	const evidence = f.run();
	assert.equal(evidence.slot, "p2");
	assert.equal(evidence.slotState, "empty");
	assert.equal(evidence.passed, true);
	assert.equal(evidence.writeAccess, false);
	assert.deepEqual(
		evidence.checks
			.filter((row) => row.expected === "allowed")
			.map((row) => [row.verb, row.resource, row.name]),
		[["get", "namespaces", "agent-infra-preview-p2"]],
	);
	for (const scenario of [
		"disabled-grant",
		"disabled-update",
		"disabled-delete",
	])
		assert.equal(fixture(t, scenario, "p2").run().passed, false, scenario);
	const requests = f
		.trace()
		.filter((r) => r.kind === "SelfSubjectAccessReview")
		.map((r) => r.spec.resourceAttributes);
	assert(
		requests.some(
			(r) =>
				r.namespace === "agent-infra-preview-p2" &&
				r.name === "agent-infra-api",
		),
	);
	for (const name of [
		"p2-deploy-input",
		"p2-input-source",
		"p2-certificate-backup",
	])
		assert(requests.some((r) => r.name === name));
	assert(
		!requests.some(
			(r) =>
				r.name?.startsWith("p1-") || r.namespace === "agent-infra-preview-p1",
		),
	);
});

test("configured p2 and p5 status reviews confirm the selected write grants", (t) => {
	for (const slot of ["p2", "p5"]) {
		const probe = fixture(t, "correct", slot);
		const evidence = probe.run();
		assert.equal(evidence.slot, slot);
		assert.equal(evidence.slotState, "present");
		assert.equal(evidence.passed, true);
		assert.equal(evidence.writeAccess, true);
		assert(
			evidence.checks.every(
				(row) => row.scope !== "production" || row.outcome === "denied",
			),
		);
		assert.equal(fixture(t, "slot-denied", slot).run().writeAccess, false);
	}
});
test("an empty slot retains its named control rights and must lack workload writes", (t) => {
	for (const scenario of ["empty", "empty-grant"]) {
		const evidence = fixture(t, scenario).run();
		assert.equal(evidence.slotState, "empty");
		assert.equal(evidence.passed, scenario === "empty");
		const work = evidence.checks.filter(
			(row) => row.scope === "slot" && row.verb === "patch",
		);
		assert.equal(work.length, 5);
		assert(work.every((row) => row.expected === "denied"));
		assert.equal(
			evidence.checks.filter(
				(row) => row.expected === "allowed" && row.outcome === "allowed",
			).length,
			4,
		);
	}
});

test("an unreadable, ambiguous or replaced namespace cannot certify slot access", (t) => {
	for (const scenario of [
		"read-denied",
		"unexpected-empty",
		"appeared",
		"replaced",
	]) {
		assert.throws(
			fixture(t, scenario).run,
			/PREVIEW_ACCESS_SLOT_(UNAVAILABLE|CHANGED)/,
			scenario,
		);
	}
});

test("an identity mismatch stops before any authorization check", (t) => {
	const f = fixture(t);
	f.env.IDENTITY = identities.production;
	assert.throws(f.run, /PREVIEW_ACCESS_IDENTITY_UNVERIFIED/);
	assert.deepEqual(
		f.trace().map((r) => r.kind),
		["SelfSubjectReview"],
	);
});

test("a grant, a missing slot grant, an evaluation error or a failed review cannot sign acceptance", (t) => {
	for (const [scenario, scope, resource, name, outcome] of [
		[
			"production-patch",
			"production",
			"deployments",
			"agent-infra-directory",
			"allowed",
		],
		[
			"production-update",
			"production",
			"deployments",
			"agent-infra-directory",
			"allowed",
		],
		[
			"production-delete",
			"production",
			"deployments",
			"agent-infra-directory",
			"allowed",
		],
		["slot-denied", "slot", "deployments", "agent-infra-worker", "denied"],
		["evaluation-error", "cluster", "clusterrolebindings", undefined, "error"],
		["transport", "cluster", "clusterrolebindings", undefined, "error"],
	]) {
		const f = fixture(t, scenario);
		const evidence = f.run();
		assert.equal(evidence.passed, false, scenario);
		assert.deepEqual(
			evidence.checks
				.filter((check) => check.outcome !== check.expected)
				.map((check) => [
					check.scope,
					check.resource,
					check.name,
					check.outcome,
				]),
			[[scope, resource, name, outcome]],
			scenario,
		);
		assert(!JSON.stringify(evidence).includes("DO_NOT_PRINT"));
	}
});

test("the protected status CLI writes a bound receipt and exits nonzero when a slot grant is missing", (t) => {
	for (const scenario of ["correct", "slot-denied"]) {
		const f = fixture(t, scenario);
		const result = spawnSync(
			process.execPath,
			[
				fileURLToPath(
					new URL("../deploy/ack/preview-status.ts", import.meta.url),
				),
				"access",
			],
			{ env: f.env, encoding: "utf8" },
		);
		assert.equal(result.status, scenario === "correct" ? 0 : 1, result.stderr);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.passed, scenario === "correct");
		assert.equal(receipt.executorSha, f.env.GITHUB_SHA);
		assert.match(readFileSync(f.env.GITHUB_STEP_SUMMARY, "utf8"), /"checks"/);
		assert.doesNotMatch(result.stdout + result.stderr, /DO_NOT_PRINT/);
	}
});

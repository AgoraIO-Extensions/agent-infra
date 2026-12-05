import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	readPlatformSessionAdmissionV1,
	renderedWorkloadPlacementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	main,
	renderSessionAdmission,
} from "../deploy/ack/preview-session-admission.ts";

const approved = {
	agentWorkloadScheduling: {
		enabled: true,
		compute: "eci",
		architecture: "amd64",
		legacyUnplaced: "reject",
	},
	sessionRuntimeScheduling: {
		enabled: true,
		compute: "eci",
		architecture: "amd64",
		manageAdmissionPolicy: false,
	},
};
const helm = (args) =>
	execFileSync("helm", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
function chart(t, slot, overrides = {}) {
	const work = mkdtempSync(tmpdir() + "/preview-session-admission-");
	t.after(() => rmSync(work, { recursive: true, force: true }));
	return renderSessionAdmission(slot, [approved, overrides], work, helm);
}

test("the CLI isolates canonical Git reads and redacts raw command failures", (t) => {
	const work = realpathSync(mkdtempSync(join(tmpdir(), "preview-git-source-")));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const kubeconfig = join(work, "installer.config");
	const approval = join(work, "approval.json");
	const observed = join(work, "observed");
	writeFileSync(kubeconfig, "", { mode: 0o600 });
	writeFileSync(
		approval,
		JSON.stringify({
			slot: "p2",
			executorSha: "a".repeat(40),
			sourceSha: "b".repeat(40),
			privateSha: "c".repeat(40),
			namespaceUid: randomUUID(),
			installationId: randomUUID(),
			installer: "approved-installer",
			branch: "approved-candidate",
			prepareAttempt: "6174177/1",
		}),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(work, "git"),
		`#!/bin/sh
printf '%s\\n' "$@" "${"$"}{GIT_DIR:-unset}" "${"$"}{GIT_CONFIG_COUNT:-unset}" "${"$"}{GIT_CONFIG_GLOBAL:-unset}" > "$SOURCE_TEST_OBSERVED"
printf '%s\\n' 'private upstream failure' >&2
exit 1
`,
		{ mode: 0o700 },
	);
	const result = spawnSync(
		process.execPath,
		[
			fileURLToPath(
				new URL("../deploy/ack/preview-session-admission.ts", import.meta.url),
			),
			"plan",
			approval,
			work,
		],
		{
			encoding: "utf8",
			env: {
				PATH: work + ":/usr/bin:/bin",
				GIT_DIR: "/untrusted-git-directory",
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "url.file:///untrusted.insteadOf",
				GIT_CONFIG_VALUE_0: "https://github.com/",
				SOURCE_TEST_OBSERVED: observed,
				AGENT_INFRA_KUBECONFIG: kubeconfig,
				AGENT_INFRA_HELM_ROOT: work,
			},
		},
	);
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, "SESSION_ECI_COMMAND_FAILED\n");
	assert.deepEqual(readFileSync(observed, "utf8").trimEnd().split("\n"), [
		"--no-replace-objects",
		"-C",
		"/",
		"ls-remote",
		"--exit-code",
		"https://github.com/AgoraIO-Extensions/agent-infra.git",
		"refs/heads/main",
		"unset",
		"unset",
		"/dev/null",
	]);
});

test("approved placement produces only the two named objects accepted by the network probe", (t) => {
	for (const slot of ["p2", "p5"]) {
		const namespace = "agent-infra-preview-" + slot;
		const { worker, objects } = chart(t, slot);
		assert.deepEqual(
			objects.map(({ apiVersion, kind, metadata }) => [
				apiVersion,
				kind,
				metadata.name,
				metadata.namespace,
			]),
			[
				[
					"admissionregistration.k8s.io/v1",
					"MutatingAdmissionPolicy",
					namespace + "-session-eci",
					undefined,
				],
				[
					"admissionregistration.k8s.io/v1",
					"MutatingAdmissionPolicyBinding",
					namespace + "-session-eci",
					undefined,
				],
			],
		);
		const pair = readPlatformSessionAdmissionV1(
			worker,
			namespace,
			([verb, resource, name]) => {
				assert.equal(verb, "get");
				assert.equal(name, namespace + "-session-eci");
				return JSON.stringify(
					objects[resource === "mutatingadmissionpolicies" ? 0 : 1],
				);
			},
		);
		assert.equal(
			renderedWorkloadPlacementV1(worker, namespace, pair).sessionArchitecture,
			"amd64",
		);
	}
});

test("missing or contradictory Agent/Session placement and unknown fields stop the render", (t) => {
	for (const override of [
		{ agentWorkloadScheduling: { enabled: false } },
		{ agentWorkloadScheduling: { compute: "acs" } },
		{ sessionRuntimeScheduling: { manageAdmissionPolicy: true } },
		{ sessionRuntimeScheduling: { architecture: "arm64" } },
		{ sessionRuntimeScheduling: { runtimeClassName: "runv" } },
		{ sessionRuntimeScheduling: { unexpected: "no" } },
		{ workloadNamespace: "agent-infra-preview-p1" },
	]) {
		assert.throws(() => chart(t, "p2", override));
	}
});

const key = "agent-infra.agora.io/";
const group = "admissionregistration.k8s.io";
const resources = [
	"mutatingadmissionpolicies",
	"mutatingadmissionpolicybindings",
];

function installation(t, slot = "p2", scenario = {}) {
	const work = realpathSync(
		mkdtempSync(join(tmpdir(), "preview-session-install-")),
	);
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const out = join(work, "plan");
	mkdirSync(out, { mode: 0o700 });
	const approval = join(work, "approval.json");
	const kubeconfig = join(work, "installer.config");
	writeFileSync(kubeconfig, "", { mode: 0o600 });
	const env = {
		AGENT_INFRA_KUBECONFIG: kubeconfig,
		AGENT_INFRA_HELM_ROOT: work,
	};
	const request = {
		slot,
		executorSha: "a".repeat(40),
		sourceSha: "b".repeat(40),
		privateSha: "c".repeat(40),
		namespaceUid: randomUUID(),
		installationId: randomUUID(),
		installer: "approved-installer",
		branch: "reviewed-candidate",
		prepareAttempt: "6174177/1",
		...scenario.request,
	};
	writeFileSync(
		approval,
		JSON.stringify({ ...request, ...scenario.approval }),
		{ mode: 0o600 },
	);
	const namespace = "agent-infra-preview-" + slot;
	const name = namespace + "-session-eci";
	const clusterUid = randomUUID();
	const state = {
		identity: request.installer,
		remote: request.privateSha,
		cluster: clusterUid,
		writes: [],
		namespace: {
			apiVersion: "v1",
			kind: "Namespace",
			metadata: {
				name: namespace,
				uid: request.namespaceUid,
				resourceVersion: "10",
				finalizers: [key + slot + "-bootstrap"],
				labels: {
					"kubernetes.io/metadata.name": namespace,
					[key + "environment"]: slot,
					[key + "bootstrap-id"]: request.installationId,
					[key + "preview-status"]: "initializing",
				},
				annotations: {
					[key + slot + "-created-attempt"]: request.prepareAttempt,
					[key + slot + "-prepared-source"]: request.sourceSha,
					[key + slot + "-created-branch-sha256"]: createHash("sha256")
						.update(request.branch)
						.digest("hex"),
					[key + slot + "-previous-uid"]: "",
				},
			},
		},
		objects: new Map(),
		approvedValues: approved,
	};
	const files = {
		[`agent-infra/environments/${slot}/lane.json`]: () => ({
			environment: slot,
			namespace,
			release: "agent-infra",
			cluster: { kubeSystemUid: clusterUid },
		}),
		[`agent-infra/.secrets/${slot}/material/installation.json`]: () => ({
			schemaVersion: 1,
			environment: slot,
			namespace,
			installationId: request.installationId,
		}),
		[`agent-infra/values-${slot}.yaml`]: () => state.approvedValues,
		[`agent-infra/values-generic-chart-${slot}.yaml`]: () => ({
			secretFixture: "never print this input",
		}),
	};
	function run(program, args, input) {
		if (program === "helm") return helm(args);
		if (program === "git") {
			const [replace, cd, root, op, ...rest] = args;
			assert.deepEqual([replace, cd], ["--no-replace-objects", "-C"]);
			switch (op) {
				case "ls-remote":
					assert.equal(root, "/");
					assert.equal(rest[0], "--exit-code");
					assert.equal(rest[2], "refs/heads/main");
					if (
						rest[1] === "https://github.com/AgoraIO-Extensions/agent-infra.git"
					) {
						return "d".repeat(40) + "\trefs/heads/main\n";
					}
					assert.equal(rest[1], "ssh://git@git.agoralab.co/ai/helm.git");
					return state.remote + "\trefs/heads/main\n";
				case "rev-parse":
					return rest[0] === "HEAD" ? request.executorSha : realpathSync(root);
				case "status":
					return state.dirty ? " M some-file" : "";
				case "merge-base":
					assert.deepEqual(
						rest,
						rest[1] === request.executorSha
							? ["--is-ancestor", request.executorSha, "d".repeat(40)]
							: ["--is-ancestor", request.sourceSha, request.executorSha],
					);
					return "";
				case "check-ref-format":
					assert.deepEqual(rest, ["refs/heads/" + request.branch]);
					return "";
				case "ls-tree":
					assert.equal(rest[0], request.privateSha);
					assert(files[rest[2]]);
					return "100644 blob " + "d".repeat(40) + "\t" + rest[2] + "\n";
				case "show":
					assert.equal(rest[0].split(":")[0], request.privateSha);
					return JSON.stringify(files[rest[0].split(":")[1]]());
				default:
					assert.fail("Unexpected Git command");
			}
		}
		assert.equal(program, "kubectl");
		assert.deepEqual(args.slice(0, 3), [
			"--kubeconfig",
			kubeconfig,
			"--request-timeout=30s",
		]);
		const [verb, resource, objectName] = args.slice(3);
		if (verb === "version") {
			assert.deepEqual(args.slice(4), ["-o", "json"]);
			return JSON.stringify({
				serverVersion: { gitVersion: "v1.36.1-aliyun.1" },
			});
		}
		if (verb === "get") {
			if (resource === "namespace") {
				if (objectName === "kube-system") return state.cluster;
				assert.equal(objectName, namespace);
				assert(state.namespace, "NotFound");
				return JSON.stringify(state.namespace);
			}
			assert(resources.map((value) => value + "." + group).includes(resource));
			assert.equal(objectName, name);
			const object = state.objects.get(resource.split(".")[0]);
			return object ? JSON.stringify(object) : "";
		}
		const object = JSON.parse(input);
		if (resource === "--raw") {
			assert.equal(verb, "create");
			if (object.kind === "SelfSubjectReview")
				return JSON.stringify({
					...object,
					status: { userInfo: { username: state.identity } },
				});
			assert.equal(object.kind, "SelfSubjectAccessReview");
			const attr = object.spec.resourceAttributes;
			assert.equal(attr.group, group);
			assert(resources.includes(attr.resource));
			assert.equal(attr.name, attr.verb === "update" ? name : undefined);
			return JSON.stringify({
				...object,
				status: { allowed: attr.resource !== state.denied },
			});
		}
		assert.deepEqual(args.slice(4), [
			"--field-manager=agent-infra-preview-installer",
			"-f",
			"-",
			"-o",
			"json",
		]);
		assert.equal(object.apiVersion, group + "/v1");
		assert.equal(object.metadata.name, name);
		assert.equal(object.metadata.namespace, undefined);
		const kind =
			object.kind === "MutatingAdmissionPolicy" ? resources[0] : resources[1];
		if (state.fail === kind) throw new Error("write did not commit");
		if (verb === "replace") {
			const previous = state.objects.get(kind);
			assert.equal(object.metadata.uid, previous.metadata.uid);
			assert.equal(
				object.metadata.resourceVersion,
				previous.metadata.resourceVersion,
			);
		} else {
			assert.equal(verb, "create");
			assert(!state.objects.has(kind));
			object.metadata.uid = randomUUID();
		}
		object.metadata.resourceVersion = String(100 + state.writes.length);
		state.writes.push([verb, kind]);
		state.objects.set(kind, object);
		if (state.lose === kind)
			throw new Error(
				"write committed but caller did not receive acknowledgment",
			);
		return JSON.stringify(object);
	}
	let planDigest;
	return {
		state,
		request,
		plan() {
			const planned = main(
				["plan", approval, out],
				{ ...env, ...scenario.env },
				run,
			);
			planDigest = planned.planSha256;
			return planned;
		},
		install(explicitDigest = planDigest) {
			return main(["install", out, explicitDigest], env, run);
		},
	};
}

test("installs only the named pair and reads back the same plan without another write", (t) => {
	for (const slot of ["p2", "p5"]) {
		const { plan, install, state } = installation(t, slot);
		const prepared = plan();
		assert.equal(prepared.state, "planned");
		assert.deepEqual(state.writes, []);
		assert.deepEqual(install(), { ...prepared, state: "supplied" });
		assert.deepEqual(install(), { ...prepared, state: "supplied" });
		assert.deepEqual(
			state.writes,
			resources.map((resource) => ["create", resource]),
		);
	}
});

test("retries a partial install with a lost policy reply and a failed binding", (t) => {
	const { plan, install, state } = installation(t);
	const approvedPlan = plan();
	state.lose = resources[0];
	assert.throws(install, /did not receive acknowledgment/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
	delete state.lose;
	state.fail = resources[1];
	assert.throws(install, /write did not commit/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
	delete state.fail;
	assert.deepEqual(install(), { ...approvedPlan, state: "supplied" });
	assert.deepEqual(
		state.writes,
		resources.map((resource) => ["create", resource]),
	);
});

test("rejects both writes when either object is unavailable to the installer", (t) => {
	const { plan, install, state } = installation(t);
	plan();
	assert.throws(() => install("0".repeat(64)), /SESSION_ECI_PLAN_CHANGED/u);
	state.denied = resources[1];
	assert.throws(install, /SESSION_ECI_INSTALLER_DENIED/u);
	assert.deepEqual(state.writes, []);
});

test("rejects wrong source, production, unknown request fields, unauthorized identity and unknown namespace before writes", (t) => {
	for (const [scenario, change, error] of [
		[{ approval: { executorSha: "0".repeat(40) } }, {}, /SOURCE_UNVERIFIED/u],
		[{ approval: { slot: "production" } }, {}, /INPUT_INVALID/u],
		[{ approval: { manifest: {} } }, {}, /INPUT_INVALID/u],
		[{ env: { GITHUB_ACTIONS: "true" } }, {}, /INSTALLER_UNVERIFIED/u],
		[{}, { remote: "f".repeat(40) }, /SOURCE_UNVERIFIED/u],
		[{}, { identity: "github:preview" }, /INSTALLER_UNVERIFIED/u],
		[{}, { cluster: randomUUID() }, /CLUSTER_MISMATCH/u],
		[{}, { namespace: undefined }, /NotFound/u],
		[{}, { dirty: true }, /SOURCE_UNVERIFIED/u],
	]) {
		const { plan, state } = installation(t, "p2", scenario);
		Object.assign(state, change);
		assert.throws(plan, error);
		assert.deepEqual(state.writes, []);
	}
	const { plan, install, state } = installation(t);
	plan();
	state.namespace.metadata.uid = randomUUID();
	assert.throws(install, /NAMESPACE_UNVERIFIED/u);
	assert.deepEqual(state.writes, []);
});

test("an approved plan cannot follow a changed namespace predecessor", (t) => {
	const { plan, install, state } = installation(t);
	plan();
	state.namespace.metadata.annotations[`${key}p2-previous-uid`] = randomUUID();
	assert.throws(install, /SESSION_ECI_PLAN_CHANGED/u);
	assert.deepEqual(state.writes, []);
});

test("does not write when the named binding is foreign or an installed resource was recreated", (t) => {
	const { plan, install, state } = installation(t);
	plan();
	install();
	const policy = state.objects.get(resources[0]);
	policy.metadata.uid = randomUUID();
	assert.throws(install, /OBJECT_CHANGED/u);
	assert.equal(state.writes.length, 2);
	const binding = state.objects.get(resources[1]);
	binding.metadata.annotations[key + "p2-platform"] = "p1";
	assert.throws(install, /OBJECT_UNOWNED/u);
	assert.equal(state.writes.length, 2);
});

test("rejects a same-slot binding with drifted admission rules before creating a missing policy", (t) => {
	const { plan, state } = installation(t);
	const [{ metadata }, binding] = chart(t, "p2").objects;
	binding.metadata.uid = randomUUID();
	binding.metadata.resourceVersion = "31";
	Object.assign(binding.metadata.annotations, {
		[key + "namespace-uid"]: state.namespace.metadata.uid,
		[key + "bootstrap-id"]:
			state.namespace.metadata.labels[key + "bootstrap-id"],
		[key + "session-eci-plan"]: "f".repeat(64),
	});
	binding.spec.matchResources.objectSelector.matchLabels[key + "managed"] =
		"unexpected-policy";
	assert.equal(binding.spec.policyName, metadata.name);
	state.objects.set(resources[1], binding);
	assert.throws(plan, /SESSION_PLACEMENT_UNPROVEN/u);
	assert.deepEqual(state.writes, []);
});

test("a prepared replacement rebinds only the approved predecessor objects at their exact revision", (t) => {
	const original = installation(t);
	original.plan();
	original.install();
	const replacement = installation(t, "p2", {
		request: {
			installationId: original.request.installationId,
			prepareAttempt: "6180127/1",
		},
	});
	replacement.state.objects = structuredClone(original.state.objects);
	replacement.state.namespace.metadata.annotations[key + "p2-previous-uid"] =
		original.request.namespaceUid;
	const approvedPlan = replacement.plan();

	const originalVersion = replacement.state.objects.get(resources[1]).metadata
		.resourceVersion;
	replacement.state.objects.get(resources[1]).metadata.resourceVersion = "8308";
	assert.throws(replacement.install, /SESSION_ECI_OBJECT_CHANGED/u);
	assert.deepEqual(replacement.state.writes, []);
	replacement.state.objects.get(resources[1]).metadata.resourceVersion =
		originalVersion;

	assert.deepEqual(replacement.install(), {
		...approvedPlan,
		state: "supplied",
	});
	assert.deepEqual(
		replacement.state.writes,
		resources.map((resource) => ["replace", resource]),
	);
	for (const [resource, object] of replacement.state.objects) {
		assert.equal(
			object.metadata.uid,
			original.state.objects.get(resource).metadata.uid,
		);
		assert.equal(
			object.metadata.annotations[key + "namespace-uid"],
			replacement.request.namespaceUid,
		);
	}
});

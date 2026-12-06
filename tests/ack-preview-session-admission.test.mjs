import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

function protectedInstallation(home) {
	const state = join(home, ".local/state/agent-infra");
	const ack = join(state, "ack");
	const deployer = join(state, "deployer");
	const helm = join(home, "helm");
	mkdirSync(ack, { recursive: true, mode: 0o700 });
	mkdirSync(deployer, { mode: 0o700 });
	mkdirSync(join(helm, ".git"), { recursive: true, mode: 0o700 });
	const kubeconfig = join(ack, "test-installer.config");
	const gitConfig = join(helm, ".git/config");
	const knownHosts = join(deployer, "known_hosts");
	writeFileSync(kubeconfig, "fixture config", { mode: 0o600 });
	writeFileSync(
		gitConfig,
		'[remote "origin"]\nurl = git@deployment.example.invalid:team/helm.git\n',
		{ mode: 0o600 },
	);
	writeFileSync(knownHosts, "fixture host trust", { mode: 0o600 });
	writeFileSync(join(deployer, "helm-deploy-key"), "fixture key", {
		mode: 0o600,
	});
	return { ack, kubeconfig, helm, gitConfig, knownHosts };
}

test("the CLI isolates canonical Git reads and redacts raw command failures", (t) => {
	const work = realpathSync(mkdtempSync(join(tmpdir(), "preview-git-source-")));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const protectedFiles = protectedInstallation(work);
	const { kubeconfig } = protectedFiles;
	const approval = join(work, "approval.json");
	const observed = join(work, "observed");
	writeFileSync(
		approval,
		JSON.stringify({
			slot: "p2",
			executorSha: "a".repeat(40),
			sourceSha: "b".repeat(40),
			privateSha: "c".repeat(40),
			namespaceUid: randomUUID(),
			installationId: randomUUID(),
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
			"--input-type=module",
			"-e",
			`import { main } from ${JSON.stringify(new URL("../deploy/ack/preview-session-admission.ts", import.meta.url).href)};
			try { main(["plan", process.argv[1], process.argv[2]], process.env, undefined, process.argv[2]); }
			catch (error) { console.error(error.message); process.exitCode = 1; }`,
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
				AGENT_INFRA_HELM_ROOT: protectedFiles.helm,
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
		const { worker, objects } = chart(t, slot, {
			configuration: { enabled: true },
		});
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

test("the approved operations overlay cannot hide ACS maintenance from the Session parser", (t) => {
	assert.throws(
		() =>
			chart(t, "p2", {
				worker: { nativeMetadataGateway: { enabled: true } },
				maintenanceTerminal: {
					enabled: true,
					compute: "acs",
					image: "example.invalid/maintenance@sha256:" + "1".repeat(64),
					storageClass: "rwx",
					tokenSecretName: "maintenance",
					consumerImage: "example.invalid/maintenance@sha256:" + "1".repeat(64),
					publicOrigin: "https://maintenance.example.invalid",
					sshHost: "maintenance.example.invalid",
					sshHostKeySecretName: "maintenance-ssh",
				},
			}),
		/SESSION_PLACEMENT_UNPROVEN/u,
	);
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
	const protectedFiles = protectedInstallation(work);
	const { kubeconfig } = protectedFiles;
	const env = {
		AGENT_INFRA_KUBECONFIG: kubeconfig,
		AGENT_INFRA_HELM_ROOT: protectedFiles.helm,
	};
	const request = {
		slot,
		executorSha: "a".repeat(40),
		sourceSha: "b".repeat(40),
		privateSha: "c".repeat(40),
		namespaceUid: randomUUID(),
		installationId: randomUUID(),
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
		identity: "approved-installer",
		access: [],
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
		[`agent-infra/values-generic-chart-${slot}.yaml`]: () => ({}),
		[`agent-infra/environments/${slot}/certificate.json`]: () =>
			state.certificate ?? {},
	};
	function run(program, args, input) {
		if (program === "helm") return helm(args);
		if (program === "gh") {
			const [runId, attempt] = request.prepareAttempt.split("/");
			assert.deepEqual(args, [
				"api",
				"--hostname",
				"github.com",
				`repos/AgoraIO-Extensions/agent-infra/actions/runs/${runId}/attempts/${attempt}`,
			]);
			const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
			return JSON.stringify({
				status: "completed",
				conclusion: state.prepareConclusion ?? "success",
				id: Number(runId),
				run_attempt: Number(attempt),
				repository,
				head_repository: repository,
				path: ".github/workflows/deploy-preview.yml",
				event: "workflow_dispatch",
				head_branch: "main",
				display_title: `deploy-preview | ${slot} | deploy`,
			});
		}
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
					assert.equal(
						rest[1],
						"ssh://git@deployment.example.invalid/team/helm.git",
					);
					return state.remote + "\trefs/heads/main\n";
				case "config":
					assert.deepEqual(rest, [
						"--no-includes",
						"--file",
						protectedFiles.gitConfig,
						"--get-all",
						"remote.origin.url",
					]);
					return (
						state.origin ?? "git@deployment.example.invalid:team/helm.git\n"
					);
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
			if (resource === "secret") {
				assert.equal(objectName, slot + "-certificate-backup");
				assert.deepEqual(args.slice(6, 9), [
					"-n",
					"agent-infra-preview-control",
					"-o",
				]);
				assert.match(args[9], /^go-template=/u);
				return [
					"Secret",
					"Opaque",
					clusterUid,
					"8",
					"",
					slot,
					state.replacement ? JSON.stringify(state.replacement) : "",
				].join("|");
			}
			if (state.readUnavailable && state.writes.length)
				throw new Error("readback unavailable");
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
			state.access.push(attr);
			return JSON.stringify({
				...object,
				status: {
					allowed:
						attr.resource !== state.denied &&
						!(state.denyCreate && attr.verb === "create"),
				},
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
		protectedFiles,
		out,
		plan() {
			const planned = main(
				["plan", approval, out],
				{ ...env, ...scenario.env },
				run,
				work,
			);
			planDigest = planned.planSha256;
			return planned;
		},
		install(explicitDigest = planDigest) {
			return main(["install", out, explicitDigest], env, run, work);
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
		state.denyCreate = true;
		state.access.length = 0;
		assert.deepEqual(install(), { ...prepared, state: "supplied" });
		assert.deepEqual(state.access, []);
		assert.deepEqual(
			state.writes,
			resources.map((resource) => ["create", resource]),
		);
	}
});

test("resumes from an acknowledged policy after a read failure before binding", (t) => {
	const { plan, install, state } = installation(t);
	const approvedPlan = plan();
	state.readUnavailable = true;
	assert.throws(install, /readback unavailable/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
	delete state.readUnavailable;
	assert.deepEqual(install(), { ...approvedPlan, state: "supplied" });
	assert.deepEqual(
		state.writes,
		resources.map((resource) => ["create", resource]),
	);
});

test("an unconfirmed first create is never adopted or retried", (t) => {
	for (const discovered of ["recreated", "missing"]) {
		const { plan, install, state } = installation(t);
		plan();
		state.lose = resources[0];
		assert.throws(install, /SESSION_ECI_CREATE_UNKNOWN/u);
		delete state.lose;
		if (discovered === "recreated") {
			state.objects.get(resources[0]).metadata.uid = randomUUID();
		} else {
			state.objects.delete(resources[0]);
		}
		assert.throws(install, /SESSION_ECI_CREATE_UNKNOWN/u);
		assert.deepEqual(state.writes, [["create", resources[0]]]);
	}
});

test("an interrupted local publisher leaves a complete UID receipt or no receipt", (t) => {
	for (const published of [false, true]) {
		const { plan, install, out, state } = installation(t);
		const approvedPlan = plan();
		const target = join(out, resources[0] + ".uid");
		const stagedLink = join(out, "interrupted-stage");
		const original = fs.linkSync;
		const interruption = new Error("local publisher interrupted");
		const mock = t.mock.method(fs, "linkSync", (staged, destination) => {
			if (destination !== target) return original(staged, destination);
			assert.deepEqual(JSON.parse(readFileSync(staged, "utf8")), {
				planId: approvedPlan.planSha256,
				uid: state.objects.get(resources[0]).metadata.uid,
			});
			assert.equal(fs.existsSync(target), false);
			if (published) {
				original(staged, target);
				original(staged, stagedLink);
			}
			throw interruption;
		});
		syncBuiltinESMExports();
		try {
			assert.throws(
				install,
				published ? interruption : /SESSION_ECI_CREATE_UNKNOWN/u,
			);
		} finally {
			mock.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(fs.existsSync(target), published);
		assert.deepEqual(state.writes, [["create", resources[0]]]);
		if (published) {
			assert.deepEqual(install(), { ...approvedPlan, state: "supplied" });
		} else {
			assert.throws(install, /SESSION_ECI_CREATE_UNKNOWN/u);
			assert.deepEqual(state.writes, [["create", resources[0]]]);
		}
	}
});

test("the approved plan binds installer identity, kubeconfig and SSH trust on replay", (t) => {
	for (const field of ["identity", "kubeconfig", "knownHosts", "ambiguous"]) {
		const { plan, install, state, protectedFiles } = installation(t);
		plan();
		if (field === "identity") state.identity = "different-privileged-installer";
		else if (field === "ambiguous")
			writeFileSync(join(protectedFiles.ack, "another.config"), "", {
				mode: 0o600,
			});
		else writeFileSync(protectedFiles[field], "changed input");
		assert.throws(
			install,
			field === "knownHosts"
				? /SESSION_ECI_SOURCE_UNVERIFIED/u
				: /SESSION_ECI_INSTALLER_UNVERIFIED/u,
		);
		assert.deepEqual(state.writes, []);
	}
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
		[
			{ approval: { installer: "unapproved-but-privileged" } },
			{ identity: "unapproved-but-privileged" },
			/INPUT_INVALID/u,
		],
		[
			{ env: { AGENT_INFRA_KUBECONFIG: "/different/installer.config" } },
			{},
			/INSTALLER_UNVERIFIED/u,
		],
		[
			{},
			{ origin: "https://unapproved.example.invalid/helm.git" },
			/SOURCE_UNVERIFIED/u,
		],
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
	assert.throws(install, /SESSION_ECI_REPLACEMENT_UNVERIFIED/u);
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

test("a replacement namespace with no bound successor proof cannot authorize either write", (t) => {
	const { plan, state } = installation(t);
	state.namespace.metadata.annotations[key + "p2-previous-uid"] = randomUUID();
	assert.throws(plan, /SESSION_ECI_REPLACEMENT_UNVERIFIED/u);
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
	const { request, state } = replacement;
	const [runId, attempt] = request.prepareAttempt.split("/");
	state.replacement = {
		slot: "p2",
		namespace: state.namespace.metadata.name,
		oldUid: original.request.namespaceUid,
		installationId: request.installationId,
		sourceSha: request.sourceSha,
		branchSha256: createHash("sha256").update(request.branch).digest("hex"),
		runId,
		attempt,
	};
	assert.throws(replacement.plan, /SESSION_ECI_REPLACEMENT_UNVERIFIED/u);
	state.replacement.newUid = request.namespaceUid;
	state.prepareConclusion = "failure";
	assert.throws(replacement.plan, /SESSION_ECI_REPLACEMENT_UNVERIFIED/u);
	delete state.prepareConclusion;
	state.denyCreate = true;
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

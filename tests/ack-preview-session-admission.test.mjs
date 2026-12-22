import assert from "node:assert/strict";
import childProcess, {
	execFile,
	execFileSync,
	spawnSync,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	readPlatformSessionAdmissionV1,
	renderedWorkloadPlacementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	encodePreviewConfigurationPackage,
	previewConfigurationPackageBinding,
} from "../deploy/ack/preview-configuration-package.ts";
import { marker } from "../deploy/ack/preview-input-guards.ts";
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

const approvedIdentity = "approved-installer";
const approvedGroups = ["system:authenticated", "installation-owner"];
const fixtureKey = Buffer.from("test public key");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
function protectedInstallation(home, input = {}) {
	const state = join(home, ".local/state/agent-infra");
	const ack = join(state, "ack");
	const inbox = join(state, "private/inbox");
	const helm = join(home, "helm");
	mkdirSync(ack, { recursive: true, mode: 0o700 });
	mkdirSync(inbox, { recursive: true, mode: 0o700 });
	mkdirSync(join(helm, ".git"), { recursive: true, mode: 0o700 });
	const kubeconfig = join(ack, "test-installer.config");
	const gitConfig = join(helm, ".git/config");
	const knownHosts = join(inbox, "known_hosts");
	const keyFile = join(inbox, "read-only-key");
	const descriptor = join(inbox, "approved-input.json");
	const controlUid = randomUUID();
	const legacyUid = randomUUID();
	writeFileSync(kubeconfig, "fixture config", { mode: 0o600 });
	writeFileSync(
		gitConfig,
		'[remote "origin"]\nurl = git@deployment.example.invalid:ai/helm.git\n',
		{ mode: 0o600 },
	);
	writeFileSync(knownHosts, "fixture host trust", { mode: 0o600 });
	writeFileSync(keyFile, "fixture key", { mode: 0o600 });
	writeFileSync(
		descriptor,
		JSON.stringify({
			slot: "p2",
			privateSource: "c".repeat(40),
			repository: "ssh://git@deployment.example.invalid/ai/helm.git",
			installerSha256: sha256(approvedIdentity),
			installerGroupsSha256: sha256(JSON.stringify([...approvedGroups].sort())),
			controlUid,
			legacyUid,
			keyFile,
			knownHostsFile: knownHosts,
			keyFingerprint:
				"SHA256:" +
				createHash("sha256")
					.update(fixtureKey)
					.digest("base64")
					.replace(/=+$/u, ""),
			storageClass: "rwx",
			...input,
		}),
		{ mode: 0o600 },
	);
	return {
		ack,
		kubeconfig,
		helm,
		gitConfig,
		knownHosts,
		keyFile,
		descriptor,
		controlUid,
		legacyUid,
	};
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
			try { main(["plan", process.argv[1], process.argv[2], process.argv[3]], process.env, undefined, process.argv[2]); }
			catch (error) { console.error(error.message); process.exitCode = 1; }`,
			approval,
			work,
			protectedFiles.descriptor,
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
	for (const slot of ["p2", "p3", "p5"]) {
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
	const protectedFiles = protectedInstallation(work, {
		slot,
		...scenario.descriptor,
	});
	let packagePath;
	let packageValue;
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
	const agent = request.admission === "agent";
	const name = namespace + (agent ? "-agent-workload-eci" : "-session-eci");
	const pairResources = agent
		? ["validatingadmissionpolicies", "validatingadmissionpolicybindings"]
		: resources;
	const clusterUid = randomUUID();
	const state = {
		identity: approvedIdentity,
		groups: [...approvedGroups],
		access: [],
		remote: request.privateSha,
		cluster: clusterUid,
		writes: [],
		requests: [],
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
		approvedValues: agent
			? {
					agentWorkloadScheduling: {
						...(slot === "p3" ? { compute: "eci" } : {}),
						enabled: true,
						architecture: "amd64",
						manageAdmissionPolicy: false,
					},
				}
			: approved,
	};
	const files = {
		[`agent-infra/environments/${slot}/lane.json`]: () => ({
			environment: slot,
			namespace,
			release: "agent-infra",
			cluster: { kubeSystemUid: clusterUid },
			previewCertificateBackup: {
				namespace: "agent-infra-preview-control",
				name: slot + "-certificate-backup",
			},
			...scenario.lane,
		}),
		[`agent-infra/.secrets/${slot}/material/installation.json`]: () => ({
			schemaVersion: 1,
			environment: slot,
			namespace,
			installationId: request.installationId,
		}),
		[`agent-infra/.secrets/${slot}/secrets.json`]: () => ({ items: {} }),
		[`agent-infra/values-${slot}.yaml`]: () => state.approvedValues,
		[`agent-infra/values-generic-chart-${slot}.yaml`]: () =>
			state.genericValues ?? {},
		[`agent-infra/environments/${slot}/certificate.json`]: () =>
			state.certificate ?? {},
	};
	if (slot === "p3") {
		packagePath = join(
			work,
			".local/state/agent-infra/private/inbox/p3-configuration-package.json",
		);
		packageValue = {
			schemaVersion: 1,
			slot: "p3",
			version: randomUUID(),
			sourceSha: request.privateSha,
			namespace,
			installationId: request.installationId,
			files: Object.fromEntries(
				Object.entries(files).map(([path, read]) => [
					path.replace(/^agent-infra\//u, ""),
					Buffer.from(JSON.stringify(read())).toString("base64"),
				]),
			),
		};
		writeFileSync(packagePath, JSON.stringify(packageValue), { mode: 0o600 });
		env.AGENT_INFRA_PREVIEW_CONFIGURATION_PACKAGE = packagePath;
		request.configurationVersion = packageValue.version;
		writeFileSync(
			approval,
			JSON.stringify({ ...request, ...scenario.approval }),
			{ mode: 0o600 },
		);
	}
	function run(program, args, input) {
		if (program === "helm") return helm(args);
		if (program === "ssh-keygen") {
			assert.deepEqual(args, ["-y", "-P", "", "-f", protectedFiles.keyFile]);
			return "ssh-ed25519 " + fixtureKey.toString("base64") + "\n";
		}
		if (program === "gh") {
			const [runId, attempt] = request.prepareAttempt.split("/");
			const runApi = `repos/AgoraIO-Extensions/agent-infra/actions/runs/${runId}`;
			const currentAttempt =
				state.completedRetry || state.retryInProgress
					? Number(attempt) + 1
					: Number(attempt);
			assert.deepEqual(args.slice(0, 3), ["api", "--hostname", "github.com"]);
			const path = args[3];
			assert(
				[
					runApi,
					`${runApi}/attempts/${attempt}`,
					`${runApi}/attempts/${currentAttempt}`,
				].includes(path),
			);
			const newer =
				currentAttempt !== Number(attempt) &&
				path !== `${runApi}/attempts/${attempt}`;
			const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
			return JSON.stringify({
				status: newer && state.retryInProgress ? "in_progress" : "completed",
				conclusion: newer ? "success" : (state.prepareConclusion ?? "success"),
				id: Number(runId),
				run_attempt: newer ? currentAttempt : Number(attempt),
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
						state.expectedOrigin ??
							"ssh://git@deployment.example.invalid/ai/helm.git",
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
					return state.origin ?? "git@deployment.example.invalid:ai/helm.git\n";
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
				if (objectName === "agent-infra-preview-control")
					return JSON.stringify({
						apiVersion: "v1",
						kind: "Namespace",
						metadata: {
							name: objectName,
							uid: state.controlUid ?? protectedFiles.controlUid,
						},
					});
				assert.equal(objectName, namespace);
				assert(state.namespace, "NotFound");
				return JSON.stringify(state.namespace);
			}
			if (
				resource === "validatingadmissionpolicies." + group &&
				objectName === "agent-infra-preview-p1-deploy-scope"
			)
				return JSON.stringify({
					apiVersion: group + "/v1",
					kind: "ValidatingAdmissionPolicy",
					metadata: {
						name: "agent-infra-preview-p1-deploy-scope",
						uid: state.legacyUid ?? protectedFiles.legacyUid,
					},
				});
			if (
				resource === "secret" &&
				slot === "p3" &&
				objectName === "p3-input-source"
			) {
				const selected = JSON.parse(readFileSync(packagePath, "utf8"));
				if (state.reselected) selected.version = randomUUID();
				const bytes = encodePreviewConfigurationPackage(selected);
				return JSON.stringify({
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name: objectName,
						namespace: "agent-infra-preview-control",
						uid: clusterUid,
						resourceVersion: "8",
						annotations: { [marker]: selected.installationId },
					},
					data: {
						"configuration-package": bytes.toString("base64"),
						"configuration-binding.json": Buffer.from(
							JSON.stringify(
								previewConfigurationPackageBinding(selected, bytes),
							),
						).toString("base64"),
					},
				});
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
			assert(
				pairResources.map((value) => value + "." + group).includes(resource),
			);
			assert.equal(objectName, name);
			const object = state.objects.get(resource.split(".")[0]);
			return object ? JSON.stringify(object) : "";
		}
		const object = JSON.parse(input);
		if (
			resource === "--raw" &&
			!objectName.startsWith("/apis/" + group + "/")
		) {
			assert.equal(verb, "create");
			if (object.kind === "SelfSubjectReview")
				return JSON.stringify({
					...object,
					status: {
						userInfo: { username: state.identity, groups: state.groups },
					},
				});
			assert.equal(object.kind, "SelfSubjectAccessReview");
			const attr = object.spec.resourceAttributes;
			assert.equal(attr.group, group);
			assert(pairResources.includes(attr.resource));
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
		assert.equal(object.apiVersion, group + "/v1");
		assert.equal(object.metadata.name, name);
		assert.equal(object.metadata.namespace, undefined);
		const kind =
			object.kind ===
			(agent ? "ValidatingAdmissionPolicy" : "MutatingAdmissionPolicy")
				? pairResources[0]
				: pairResources[1];
		if (verb === "replace") {
			assert.deepEqual(args.slice(4), [
				"--raw",
				"/apis/" +
					group +
					"/v1/" +
					kind +
					"/" +
					name +
					"?fieldManager=agent-infra-preview-installer",
				"-f",
				"-",
				"--v=10",
			]);
			const previous = state.objects.get(kind);
			assert.equal(object.metadata.uid, previous.metadata.uid);
			assert.equal(
				object.metadata.resourceVersion,
				previous.metadata.resourceVersion,
			);
		} else {
			assert.equal(verb, "create");
			assert(!state.objects.has(kind));
			assert.deepEqual(args.slice(4), [
				"--raw",
				"/apis/" +
					group +
					"/v1/" +
					kind +
					"?fieldManager=agent-infra-preview-installer",
				"-f",
				"-",
				"--v=10",
			]);
			if (state.rejection?.resource === kind) throw state.rejection.error;
			object.metadata.uid = randomUUID();
		}
		state.requests.push([verb, kind]);
		if (state.loseBefore === kind)
			throw new Error("request outcome unknown before a visible commit");
		if (verb === "replace" && state.rejection?.resource === kind)
			throw state.rejection.error;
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
			if (slot === "p3") {
				writeFileSync(
					packagePath,
					JSON.stringify({
						...packageValue,
						sourceSha: state.remote,
						files: Object.fromEntries(
							Object.entries(files).map(([path, read]) => [
								path.replace(/^agent-infra\//u, ""),
								Buffer.from(JSON.stringify(read())).toString("base64"),
							]),
						),
					}),
					{ mode: 0o600 },
				);
			}
			const planned = main(
				[
					"plan",
					approval,
					out,
					scenario.descriptorPath ?? protectedFiles.descriptor,
				],
				{ ...env, ...scenario.env },
				scenario.realCommands ? undefined : run,
				work,
			);
			planDigest = planned.planSha256;
			return planned;
		},
		install(explicitDigest = planDigest) {
			return main(
				["install", out, explicitDigest, protectedFiles.descriptor],
				env,
				scenario.realCommands ? undefined : run,
				work,
			);
		},
		run,
	};
}

test("installs only the named pair and reads back the same plan without another write", (t) => {
	for (const slot of ["p2", "p3", "p5"]) {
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

async function nativeCreateFailure(
	t,
	httpCode,
	bodyCode = httpCode,
	reason = "Forbidden",
	message = "fixture API rejected create",
	trailingLf = true,
	resource = resources[1],
	name = "",
) {
	const action = name ? "replace" : "create";
	const endpoint =
		"/apis/" +
		group +
		"/v1/" +
		resource +
		(name ? "/" + name : "") +
		"?fieldManager=agent-infra-preview-installer";
	const server = createServer((req, res) => {
		assert.equal(req.method, action === "create" ? "POST" : "PUT");
		assert.equal(req.url, endpoint + "&timeout=3s");
		req.resume();
		req.on("end", () => {
			res.writeHead(httpCode, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					apiVersion: "v1",
					kind: "Status",
					status: "Failure",
					...(reason === null ? {} : { reason }),
					code: bodyCode,
					message,
				}) + (trailingLf ? "\n" : ""),
			);
		});
	});
	server.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const work = mkdtempSync(join(tmpdir(), "preview-native-kube-status-"));
	t.after(() => rmSync(work, { recursive: true, force: true }));
	const config = join(work, "fixture.config");
	writeFileSync(
		config,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Config",
			"current-context": "fixture",
			clusters: [
				{
					name: "fixture",
					cluster: { server: "http://127.0.0.1:" + server.address().port },
				},
			],
			contexts: [
				{ name: "fixture", context: { cluster: "fixture", user: "fixture" } },
			],
			users: [{ name: "fixture", user: {} }],
		}),
	);
	try {
		return await new Promise((resolve, reject) => {
			const child = execFile(
				"kubectl",
				[
					"--kubeconfig",
					config,
					"--request-timeout=3s",
					action,
					"--raw",
					endpoint,
					"-f",
					"-",
					"--v=10",
				],
				(error, stdout, stderr) => {
					if (!error || error.code !== 1)
						reject(new Error("fixture must receive an API rejection"));
					else
						resolve(
							new Error("SESSION_ECI_COMMAND_FAILED", {
								cause: { status: error.code, stderr },
							}),
						);
				},
			);
			child.stdin.end("{}");
		});
	} finally {
		server.close();
	}
}

async function assertBindingResumable(t, code, reason, message, trailingLf) {
	const failure = await nativeCreateFailure(
		t,
		code,
		code,
		reason,
		message,
		trailingLf,
	);
	const { plan, install, state, out } = installation(t);
	const approvedPlan = plan();
	state.rejection = { resource: resources[1], error: failure };
	assert.throws(install, /SESSION_ECI_CREATE_REJECTED/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
	assert.deepEqual(
		JSON.parse(
			readFileSync(join(out, resources[1] + ".create-1.rejected"), "utf8"),
		),
		{
			planId: approvedPlan.planSha256,
			rejected: code,
		},
	);
	delete state.rejection;
	assert.deepEqual(install(), { ...approvedPlan, state: "supplied" });
	assert.deepEqual(
		state.writes,
		resources.map((resource) => ["create", resource]),
	);
}
test("an API-confirmed binding rejection leaves the same installation plan resumable", async (t) => {
	await assertBindingResumable(t, 403);
});

test("a compact quoted API failure body remains resumable", async (t) => {
	await assertBindingResumable(t, 403, "Forbidden", "compact fixture", false);
});

test("an admission HTTP 400 without optional reason leaves the same plan resumable", async (t) => {
	await assertBindingResumable(t, 400, null);
});

test("an intact long API 403 response leaves the same plan resumable", async (t) => {
	await assertBindingResumable(
		t,
		403,
		"Forbidden",
		"controlled diagnosis ".repeat(700),
	);
});

test("a verified AlreadyExists response never adopts a same-name foreign binding", async (t) => {
	const failure = await nativeCreateFailure(t, 409, 409, "AlreadyExists");
	const { plan, install, state } = installation(t);
	plan();
	state.rejection = { resource: resources[1], error: failure };
	assert.throws(install, /SESSION_ECI_CREATE_REJECTED/u);
	delete state.rejection;
	state.objects.set(resources[1], chart(t, "p2").objects[1]);
	assert.throws(install, /SESSION_ECI_OBJECT_UNOWNED/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
});

async function assertBindingRemainsUnknown(t, httpCode, bodyCode) {
	const failure = await nativeCreateFailure(t, httpCode, bodyCode, null);
	const { plan, install, state, out } = installation(t);
	plan();
	state.rejection = { resource: resources[1], error: failure };
	assert.throws(install, /SESSION_ECI_CREATE_UNKNOWN/u);
	assert.equal(
		fs.existsSync(join(out, resources[1] + ".create-1.rejected")),
		false,
	);
	delete state.rejection;
	assert.throws(install, /SESSION_ECI_CREATE_UNKNOWN/u);
	assert.deepEqual(state.writes, [["create", resources[0]]]);
}

test("an ineligible HTTP 502 cannot clear an unknown create", async (t) => {
	await assertBindingRemainsUnknown(t, 502, 403);
});

test("an eligible HTTP 403 with Kubernetes Status 400 cannot clear an unknown create", async (t) => {
	await assertBindingRemainsUnknown(t, 403, 400);
});

test("a replacement kubeconfig and its privileged identity cannot authorize a first plan", (t) => {
	const { plan, protectedFiles, state } = installation(t);
	writeFileSync(protectedFiles.kubeconfig, "other privileged kubeconfig");
	state.identity = "different-privileged-installer";
	assert.throws(plan, /SESSION_ECI_INSTALLER_UNVERIFIED/u);
	assert.deepEqual(state.writes, []);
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

test("both installation entries reject the same noncanonical input descriptor", (t) => {
	for (const defect of [
		{ storageClass: "dedicated-" },
		{ repository: "ssh://git@deployment.example.invalid./ai/helm.git" },
		{ repository: "ssh://git@deployment.example.invalid-/ai/helm.git" },
	]) {
		const { plan, protectedFiles, state, request } = installation(t, "p2", {
			descriptor: defect,
		});
		if (defect.repository) {
			state.origin = defect.repository;
			state.expectedOrigin = defect.repository;
		}
		const home = dirname(protectedFiles.helm);
		const called = join(home, "fixture-calls");
		const toolPath = join(home, "bin");
		mkdirSync(toolPath);
		const fixture = String.raw`#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");
const args = process.argv.slice(2);
const name = basename(process.argv[1]);
const trace = ${JSON.stringify(called)};
const source = ${JSON.stringify(request.executorSha)};
const log = value => appendFileSync(trace, value + "\n");
if (name === "git" && args.includes("HEAD")) process.stdout.write(source);
else if (name === "git" && args.includes("status")) process.stdout.write("");
else if (name === "git" && args[0] === "ls-remote" && process.env.GIT_CONFIG_VALUE_0.startsWith("https://github.com/")) {
	log("checked public main");
	process.stdout.write(source + "\trefs/heads/main");
} else {
	log("unexpected " + name);
	process.exit(1);
}
`;
		for (const tool of ["git", "ssh-keygen", "kubectl"])
			writeFileSync(join(toolPath, tool), fixture, { mode: 0o700 });
		const input = spawnSync(
			process.execPath,
			[
				fileURLToPath(
					new URL(
						"../deploy/ack/preview-input-installation.ts",
						import.meta.url,
					),
				),
				"plan",
				"p2",
				join(protectedFiles.helm, "agent-infra"),
				request.executorSha,
				protectedFiles.descriptor,
				join(dirname(protectedFiles.descriptor), "input-plan"),
			],
			{
				encoding: "utf8",
				env: {
					HOME: home,
					PATH: toolPath + ":/usr/bin:/bin",
					AGENT_INFRA_KUBECONFIG: protectedFiles.kubeconfig,
				},
			},
		);
		assert.equal(input.status, 1);
		assert.equal(input.stderr, "PREVIEW_INPUT_INSTALLATION_SOURCE_INVALID\n");
		assert.equal(readFileSync(called, "utf8"), "checked public main\n");
		assert.throws(plan, /SESSION_ECI_DESCRIPTOR_UNVERIFIED/u);
		assert.deepEqual(state.writes, []);
	}
});

test("the original input descriptor binds slot, private source, control UID and effective groups", (t) => {
	for (const [scenario, changed] of [
		[{ descriptor: { slot: "p5" } }, {}],
		[{ descriptor: { privateSource: "0".repeat(40) } }, {}],
		[{}, { controlUid: randomUUID() }],
		[{}, { legacyUid: randomUUID() }],
		[{}, { groups: [...approvedGroups, "a-different-group"] }],
	]) {
		const { plan, state } = installation(t, "p2", scenario);
		Object.assign(state, changed);
		assert.throws(plan, /SESSION_ECI_(DESCRIPTOR|INSTALLER)_UNVERIFIED/u);
		assert.deepEqual(state.writes, []);
	}
	const { plan, state, install, protectedFiles } = installation(t);
	state.groups.reverse();
	plan();
	const descriptor = JSON.parse(
		readFileSync(protectedFiles.descriptor, "utf8"),
	);
	writeFileSync(
		protectedFiles.descriptor,
		JSON.stringify({ ...descriptor, storageClass: "another" }),
	);
	assert.throws(install, /SESSION_ECI_DESCRIPTOR_UNVERIFIED/u);
	assert.deepEqual(state.writes, []);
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
	state.retryInProgress = true;
	assert.throws(replacement.plan, /SESSION_ECI_REPLACEMENT_UNVERIFIED/u);
	delete state.retryInProgress;
	state.completedRetry = true;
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

for (const slot of ["p2", "p3"]) {
	test(`the limited installer supplies only the explicit ${slot} Agent pair`, (t) => {
		verifyAgentInstall(t, slot);
	});
}

function verifyAgentInstall(t, slot) {
	const { plan, install, state, request } = installation(t, slot, {
		request: { admission: "agent" },
	});
	if (slot === "p2") {
		state.namespace.metadata.labels[key + "preview-status"] = "ready";
		state.namespace.metadata.finalizers = [];
		delete state.namespace.metadata.annotations[key + "p2-prepared-source"];
	}
	assert.equal(plan().state, "planned");
	assert.equal(install().state, "supplied");
	assert.deepEqual(state.writes, [
		["create", "validatingadmissionpolicies"],
		["create", "validatingadmissionpolicybindings"],
	]);
	const policy = state.objects.get("validatingadmissionpolicies");
	const binding = state.objects.get("validatingadmissionpolicybindings");
	assert.equal(
		policy.metadata.annotations[key + "namespace-uid"],
		request.namespaceUid,
	);
	assert.equal(
		policy.metadata.annotations[key + "bootstrap-id"],
		request.installationId,
	);
	assert.equal(
		binding.spec.policyName,
		`agent-infra-preview-${slot}-agent-workload-eci`,
	);
	assert.deepEqual(binding.spec.validationActions, ["Deny"]);
	assert.equal(install().state, "supplied");
	assert.equal(state.writes.length, 2);
}

test("p2 Agent installation validates placement before deployment generates Operations material", async (t) => {
	for (const enabled of [false, true]) {
		for (const architecture of ["arm64", "amd65"]) {
			await t.test(
				`Operations ${enabled} and architecture ${architecture}`,
				(t) => {
					const f = installation(t, "p2", { request: { admission: "agent" } });
					f.state.approvedValues.configuration = { enabled: true };
					f.state.genericValues = {
						operations: { enabled },
						agentWorkloadScheduling: { architecture },
					};
					f.state.certificate = { ingress: { host: "p2.example.test" } };
					if (architecture === "amd65") {
						assert.throws(f.plan, /agentWorkloadScheduling.architecture/u);
						assert.deepEqual(f.state.writes, []);
						assert.equal(
							fs.existsSync(join(f.out, "session-eci-plan.json")),
							false,
						);
					} else {
						assert.equal(f.plan().state, "planned");
						assert.equal(f.install().state, "supplied");
						assert.equal(f.state.writes.length, 2);
						assert.match(
							f.state.objects.get("validatingadmissionpolicies").spec
								.validations[0].expression,
							/"arm64"/u,
						);
					}
				},
			);
		}
	}
});

test("the Agent installer rejects unsupported slots", async (t) => {
	for (const slot of ["p1", "p4", "p5", "prod"])
		await t.test(slot, (t) => {
			const f = installation(t, slot, { request: { admission: "agent" } });
			assert.throws(
				f.plan,
				/SESSION_ECI_(INPUT|DESCRIPTOR)_INVALID|SESSION_ECI_DESCRIPTOR_UNVERIFIED/,
			);
			assert.deepEqual(f.state.writes, []);
		});
});

test("p3 Agent installation requires explicit ECI and a matching approval and descriptor", (t) => {
	for (const scenario of [
		{ compute: undefined },
		{ compute: "acs" },
		{ descriptor: { slot: "p2" } },
		{ approval: { slot: "p2" } },
	]) {
		const f = installation(t, "p3", {
			request: { admission: "agent" },
			...scenario,
		});
		if ("compute" in scenario)
			f.state.approvedValues.agentWorkloadScheduling.compute = scenario.compute;
		assert.throws(
			f.plan,
			/SESSION_ECI_(PLACEMENT_INVALID|DESCRIPTOR_UNVERIFIED)/u,
		);
		assert.deepEqual(f.state.requests, []);
	}
});

for (const slot of ["p2", "p3"]) {
	test(`the ${slot} Agent installer fails closed on approval, identity, scope and readback drift`, (t) =>
		verifyAgentGuards(t, slot));
}

async function verifyAgentGuards(t, slot) {
	for (const [name, change, error] of [
		[
			"implicit ownership",
			(f) =>
				delete f.state.approvedValues.agentWorkloadScheduling
					.manageAdmissionPolicy,
			/SESSION_ECI_PLACEMENT_INVALID/,
		],
		[
			"invalid architecture",
			(f) => {
				f.state.approvedValues.agentWorkloadScheduling.architecture = "amd65";
			},
			/SESSION_ECI_(PLACEMENT_INVALID|COMMAND_FAILED)|values don't meet the specifications/u,
		],
		[
			"wrong namespace overlay",
			(f) => {
				f.state.certificate = { workloadNamespace: "agent-infra-preview-p1" };
			},
			/SESSION_ECI_PLACEMENT_INVALID/,
		],
		["extra approval field", () => {}, /SESSION_ECI_INPUT_INVALID/],
		[
			"wrong installer",
			(f) => {
				f.state.identity = "different-owner";
			},
			/SESSION_ECI_INSTALLER_UNVERIFIED/,
		],
		[
			"wrong source",
			(f) => {
				f.state.remote = "a".repeat(40);
			},
			/SESSION_ECI_SOURCE_UNVERIFIED/,
		],
		[
			"wrong target",
			(f) => {
				f.state.namespace.metadata.uid = randomUUID();
			},
			/SESSION_ECI_NAMESPACE_UNVERIFIED/,
		],
	]) {
		await t.test(name, (t) => {
			const f = installation(t, slot, {
				request: { admission: "agent" },
				...(name === "extra approval field"
					? { approval: { resource: "secrets" } }
					: {}),
			});
			change(f);
			assert.throws(f.plan, error);
			assert.deepEqual(f.state.writes, []);
		});
	}
	for (const [name, change, error] of [
		[
			"stranger",
			(object) => delete object.metadata.annotations[key + "agent-eci-plan"],
			/SESSION_ECI_OBJECT_UNOWNED/,
		],
		[
			"UID drift",
			(object) => {
				object.metadata.uid = randomUUID();
			},
			/SESSION_ECI_OBJECT_CHANGED/,
		],
		[
			"resourceVersion drift",
			(object) => {
				object.metadata.resourceVersion = "1234";
			},
			/SESSION_ECI_OBJECT_CHANGED/,
		],
		[
			"wrong policyRef",
			(object) => {
				object.spec.policyName = "foreign";
			},
			/SESSION_ECI_OBJECT_UNOWNED/,
		],
	]) {
		await t.test(name, (t) => {
			const original = installation(t, slot, {
				request: { admission: "agent" },
			});
			original.plan();
			original.install();
			const f = installation(t, slot, {
				request: {
					admission: "agent",
					namespaceUid: original.request.namespaceUid,
					installationId: original.request.installationId,
				},
			});
			f.state.objects = original.state.objects;
			f.plan();
			change(f.state.objects.get("validatingadmissionpolicybindings"));
			assert.throws(f.install, error);
			assert.deepEqual(f.state.writes, []);
		});
	}
	for (const [name, change, error, writes] of [
		[
			"denied",
			(f) => {
				f.state.denyCreate = true;
			},
			/SESSION_ECI_INSTALLER_DENIED/,
			[],
		],
		[
			"unknown create",
			(f) => {
				f.state.lose = "validatingadmissionpolicies";
			},
			/SESSION_ECI_CREATE_UNKNOWN/,
			[["create", "validatingadmissionpolicies"]],
		],
	]) {
		await t.test(name, (t) => {
			const f = installation(t, slot, { request: { admission: "agent" } });
			f.plan();
			change(f);
			assert.throws(f.install, error);
			assert.throws(f.install, error);
			assert.deepEqual(f.state.writes, writes);
		});
	}
}

function agentReplacement(t, options = {}, slot = "p2") {
	const original = installation(t, slot, { request: { admission: "agent" } });
	original.plan();
	original.install();
	const f = installation(t, slot, {
		...options,
		request: {
			admission: "agent",
			installationId: original.request.installationId,
		},
	});
	f.state.objects = structuredClone(original.state.objects);
	f.state.namespace.metadata.annotations[key + slot + "-previous-uid"] =
		original.request.namespaceUid;
	const [runId, attempt] = f.request.prepareAttempt.split("/");
	f.state.replacement = {
		slot,
		namespace: f.state.namespace.metadata.name,
		oldUid: original.request.namespaceUid,
		newUid: f.request.namespaceUid,
		installationId: f.request.installationId,
		sourceSha: f.request.sourceSha,
		branchSha256: sha256(f.request.branch),
		runId,
		attempt,
	};
	return f;
}

test("an unknown p2 Agent replacement never resends the write against the original UID and revision", (t) => {
	const f = agentReplacement(t);
	f.plan();
	f.state.loseBefore = "validatingadmissionpolicies";
	assert.throws(f.install, /SESSION_ECI_REPLACE_UNKNOWN/u);
	delete f.state.loseBefore;
	assert.throws(f.install, /SESSION_ECI_REPLACE_UNKNOWN/u);
	assert.deepEqual(f.state.requests, [
		["replace", "validatingadmissionpolicies"],
	]);
	assert.deepEqual(f.state.writes, []);
});

test("an unknown p2 Agent replacement recovers the same UID when its write becomes visible", (t) => {
	const f = agentReplacement(t);
	const originalUid = f.state.objects.get("validatingadmissionpolicies")
		.metadata.uid;
	const plan = f.plan();
	f.state.lose = "validatingadmissionpolicies";
	assert.throws(f.install, /SESSION_ECI_REPLACE_UNKNOWN/u);
	delete f.state.lose;
	assert.deepEqual(f.install(), { ...plan, state: "supplied" });
	assert.equal(
		f.state.objects.get("validatingadmissionpolicies").metadata.uid,
		originalUid,
	);
	assert.deepEqual(f.state.requests, [
		["replace", "validatingadmissionpolicies"],
		["replace", "validatingadmissionpolicybindings"],
	]);
});

for (const slot of ["p2", "p3"]) {
	test(`the actual installer command adapter distinguishes ${slot} API refusal from unknown responses`, (t) =>
		verifyAgentResponses(t, slot));
}

async function verifyAgentResponses(t, slot) {
	const policy = "validatingadmissionpolicies";
	const binding = "validatingadmissionpolicybindings";
	const name = `agent-infra-preview-${slot}-agent-workload-eci`;
	for (const [action, resource, httpCode, errorCode] of [
		["create", policy, 403, "CREATE_REJECTED"],
		["create", binding, 403, "CREATE_REJECTED"],
		["create", binding, 502, "CREATE_UNKNOWN"],
		["replace", binding, 403, "REPLACE_REJECTED"],
	]) {
		await t.test(action + " " + resource + " " + httpCode, async (t) => {
			const failure = await nativeCreateFailure(
				t,
				httpCode,
				httpCode,
				httpCode === 403 ? "Forbidden" : "Unavailable",
				"fixture refusal",
				true,
				resource,
				action === "replace" ? name : undefined,
			);
			const f =
				action === "replace"
					? agentReplacement(t, { realCommands: true }, slot)
					: installation(t, slot, {
							realCommands: true,
							request: { admission: "agent" },
						});
			const original = childProcess.spawnSync;
			const mock = t.mock.method(
				childProcess,
				"spawnSync",
				(program, args, options) => {
					try {
						return {
							status: 0,
							stdout: f.run(program, args, options.input),
							stderr: "",
						};
					} catch (error) {
						if (error !== failure) throw error;
						return {
							status: failure.cause.status,
							stderr: failure.cause.stderr,
						};
					}
				},
			);
			syncBuiltinESMExports();
			try {
				f.plan();
				f.state.rejection = { resource, error: failure };
				assert.throws(f.install, new Error("SESSION_ECI_" + errorCode));
				delete f.state.rejection;
				if (httpCode === 403) assert.equal(f.install().state, "supplied");
				else assert.throws(f.install, /SESSION_ECI_CREATE_UNKNOWN/u);
			} finally {
				mock.mock.restore();
				syncBuiltinESMExports();
			}
			assert.equal(childProcess.spawnSync, original);
		});
	}
}

test("p3 ECI refuses a different protected version before writing admission", (t) => {
	const f = installation(t, "p3");
	f.plan();
	f.state.reselected = true;
	assert.throws(() => f.install());
	assert.equal(f.state.writes.length, 0);
});

for (const [name, previewCertificateBackup] of [
	["missing", undefined],
	[
		"other namespace",
		{ namespace: "agent-infra-preview-p3", name: "p3-certificate-backup" },
	],
	[
		"other slot",
		{ namespace: "agent-infra-preview-control", name: "p2-certificate-backup" },
	],
]) {
	test(
		"p3 ECI rejects a certificate backup with " + name + " before planning",
		(t) => {
			const f = installation(t, "p3", { lane: { previewCertificateBackup } });
			assert.throws(() => f.plan(), /SESSION_ECI_SOURCE_TARGET_MISMATCH/);
			assert.equal(f.state.writes.length, 0);
			assert.equal(fs.existsSync(join(f.out, "session-eci-plan.json")), false);
		},
	);
}

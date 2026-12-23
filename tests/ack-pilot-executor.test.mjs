import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mount } from "./support/pilot-control-boundary.mjs";
import { fixture } from "./support/pilot-control-fixture.mjs";
import { pilotPublication } from "./support/pilot-publication.mjs";
import { testRequest } from "./support/pilot-test-csr.mjs";

const { resolvePilotRelease } = await import("../deploy/ack/pilot-release.ts");
const { verifyPilotExecution } = await import(
	"../deploy/ack/pilot-execution.ts"
);
const { projectPilotCredential } = await import(
	"../deploy/ack/pilot-projection.ts"
);
const { pilotReaderSubject } = await import("../deploy/ack/pilot-access.ts");
const { pilotExecutor } = await import(
	"../deploy/ack/runners/pilot-executor.ts"
);
const { capacity } = await import(
	"../deploy/ack/runners/pilot-install-check.ts"
);
const { pilotDigest, pilotNamespace } = await import(
	"../deploy/ack/pilot-version.ts"
);
const { approvalName, journalName, pilotPool, runnerNamespace } = await import(
	"../deploy/ack/runners/pilot-control.ts"
);
const { pilotScaleSet, bridgeRules, csrAccess, exactReader } = await import(
	"../deploy/ack/runners/pilot-runtime.ts"
);
const { sessionKey, sessionName, sessionApi } = await import(
	"../deploy/ack/runners/pilot-session.ts"
);
const { dispatchFrame } = await import("../deploy/ack/pilot-handoff.ts");
const hash = (x) => pilotDigest(JSON.stringify(x));
const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
const quotas = { kind: "ResourceQuotaList", items: [] };
const available = { slots: [{ cpu: "3250m", memory: "6400Mi", pods: "2" }] };

function simulation(t, projection = false) {
	const { state, objects, control, approval, journal } = fixture(t);
	state.role = "installer";
	const jobName = "agent-infra-pilot-x-runner-123";
	const source = "1".repeat(40);
	const head = "2".repeat(40);
	const tag = "v1.2.3";
	const version = `pv1-${"9".repeat(32)}`;
	const original = "77777777-1111-4111-8111-111111111111";
	const operation = "88888888-1111-4111-8111-111111111111";
	const runtime = {
		image: `images.invalid/runner@sha256:${"1".repeat(64)}`,
		imageOperation: "aaaaaaaa-0000-4000-8000-111111111111",
		workerImage: `images.invalid/pilot-execution@sha256:${"2".repeat(64)}`,
		programSha256: pilotDigest(readFileSync("deploy/ack/pilot-deploy.ts")),
		runnerUid: "runner-namespace",
		group: pilotPool,
		account: "pilot-execution-observer",
		observerGid: 1002,
		controlAudience: "test",
	};
	control.subjects.observer = `system:serviceaccount:${runnerNamespace}:${runtime.account}`;
	mount("control.json", control);
	const evidence = {
		clusterUid: control.clusterUid,
		runnerUid: runtime.runnerUid,
		observedAt: Date.now() - 5000,
		expires: Date.now() + 300000,
		controller: {
			name: "arc",
			uid: "arc-controller",
			image: `images.invalid/arc@sha256:${"a".repeat(64)}`,
			observedSetUid: "existing",
		},
		app: {
			installationId: 12,
			appId: 13,
			secretUid: "app",
			namespace: runnerNamespace,
			secretName: "arc-github-app",
			repository: "AgoraIO-Extensions/agent-infra",
		},
		available,
	};
	mount("arc-evidence.json", evidence);
	const item = {
		version,
		operation: original,
		notBefore: Date.now() - 60000,
		expires: Date.now() + (projection ? 100000000 : 3600000),
		state: "approved",
		permissions: [],
		content: {
			sha256: "c".repeat(64),
			scopeSha256: "d".repeat(64),
			planSha256: "e".repeat(64),
			scope: { sourceSha: source },
			installer: "maintainer",
		},
	};
	const request = {
		operation,
		original,
		run: "101",
		attempt: "1",
		tag,
		runtime,
		notBefore: Date.now() - 5000,
		expires: Date.now() + (projection ? 95000000 : 1800000),
		directory: process.env.HOME,
		binding: {
			version,
			installationId: control.installation,
			namespaceUid: "prod",
			clusterUid: control.clusterUid,
			helmCommit: "3".repeat(40),
			repositorySha256: "f".repeat(64),
		},
		leaseUid: "execution-uid",
		approvalHash: hash(item),
	};
	objects[approvalName].data.record = encode({
		...approval,
		approvals: [item],
	});
	const owner = { version, operation: original };
	const intent = "0".repeat(64);
	for (const event of [
		{ ...owner, state: "reserved" },
		{ ...owner, state: "submitted", intent },
		{ ...owner, state: "observed", intent, uid: "object" },
		{ ...owner, state: "confirmed", intent, uid: "object" },
	]) {
		const text = JSON.stringify({
			sequence: ++journal.sequence,
			sha256: journal.sha256,
			event,
		});
		journal.events.push(text);
		journal.sha256 = pilotDigest(text);
	}
	objects[journalName].data.record = encode(journal);
	const existing = "99999999-1111-4111-8111-111111111111";
	let lease = {
		apiVersion: sessionApi,
		kind: "Lease",
		metadata: {
			name: sessionName,
			namespace: pilotNamespace,
			uid: request.leaseUid,
			resourceVersion: "10",
			annotations: {
				[sessionKey]: JSON.stringify({
					operation: existing,
					installation: "install",
					issuer: "executor",
					state: "clean",
					previous: [],
				}),
			},
		},
		spec: { holderIdentity: existing },
	};
	const current = () => JSON.parse(lease.metadata.annotations[sessionKey]);
	const { api: published } = pilotPublication(source, head, tag);
	const imageRecord = {
		publisher: control.subjects.writer,
		notBefore: item.notBefore,
		expires: item.expires,
		artifact: {
			purpose: "pilot-execution-v1",
			platform: "linux/amd64",
			base: `images.invalid/base@sha256:${"9".repeat(64)}`,
			workerImage: runtime.workerImage,
			programSha256: runtime.programSha256,
			inputsSha256: "a".repeat(64),
			configDigest: `sha256:${"b".repeat(64)}`,
			source: {
				operation: runtime.imageOperation,
				original,
				installation: control.installation,
				workflowSha: head,
				sourceSha: source,
				tag,
				releaseSha256: hash(resolvePilotRelease(tag, head, published)),
				version,
				sha256: item.content.sha256,
			},
		},
	};
	mount(`pilot-image-${runtime.imageOperation}.verified.json`, imageRecord);
	const status = {
		queued: true,
		finished: false,
		blocked: "",
		writes: [],
		registered: false,
	};
	const job = {
		name: "deploy",
		head_sha: head,
		run_id: 101,
		run_attempt: 1,
		id: 42,
		labels: [pilotPool],
	};
	const api = {
		read: published.read,
		json(path) {
			if (path === "branches/main")
				return {
					name: "main",
					protected: status.blocked !== "unprotected",
					commit: { sha: head },
				};
			if (path === "installation")
				return {
					id: 12,
					app_id: 13,
					suspended_at: null,
					account: { login: "AgoraIO-Extensions" },
					permissions: {
						administration: status.blocked === "app" ? "read" : "write",
					},
				};
			if (path === "actions/runners?per_page=100")
				return {
					total_count: status.registered ? 1 : 0,
					runners: status.registered
						? [{ name: jobName, id: 52, labels: [{ name: pilotPool }] }]
						: [],
				};
			if (path === "actions/runs/101/attempts/1")
				return {
					id: 101,
					run_attempt: 1,
					head_sha: head,
					head_branch: "main",
					event: "workflow_dispatch",
					path: ".github/workflows/deploy-pilot.yml",
					display_title: `workflow_dispatch | deploy-pilot | ${tag}`,
					repository: { full_name: "AgoraIO-Extensions/agent-infra" },
					head_repository: { full_name: "AgoraIO-Extensions/agent-infra" },
					status: status.finished ? "completed" : "in_progress",
					conclusion: "cancelled",
				};
			if (path.endsWith("/jobs?per_page=100"))
				return {
					total_count: status.blocked === "partial" ? 2 : 1,
					jobs: [
						status.queued
							? { ...job, status: "queued" }
							: {
									...job,
									status: "in_progress",
									runner_id: 52,
									runner_name: jobName,
								},
					],
				};
			if (path.startsWith("contents/")) {
				const selection = { version, sha256: item.content.sha256 };
				return {
					type: "file",
					path: "deploy/ack/pilot-selection.json",
					encoding: "base64",
					size: JSON.stringify(selection).length,
					content: encode(selection),
				};
			}
			if (path === `compare/${head}...${head}`) return { status: "identical" };
			return published.json(path);
		},
	};
	let scale;
	let bound;
	let credential;
	const rights = new Map();
	const instance = (kind, name, parent) => ({
		kind,
		metadata: {
			name,
			namespace: runnerNamespace,
			uid: `${name}-${kind}`,
			resourceVersion: "1",
			ownerReferences: [
				{
					name: parent.metadata.name,
					kind: parent.kind,
					uid: parent.metadata.uid,
					controller: true,
				},
			],
		},
	});
	let csr;
	const probe = {
		program: "deploy/ack/pilot-deploy.ts",
		programSha256: runtime.programSha256,
		processId: "1-22",
		pid: 1,
		readerGid: 1002,
		credentialReaders: ["1-22"],
		materialReaders: ["1-22"],
		sharedMounts: [],
		csr: { uid: "csr", resourceVersion: "1", sha256: "" },
	};
	const write = (name, value) => {
		status.writes.push(name);
		return value;
	};
	state.override = (cmd, resource, key, _args, input) => {
		const kind = cmd === "get" ? resource.toLowerCase() : resource;
		if (cmd === "get" && kind === "namespace" && key === runnerNamespace)
			return { metadata: { name: key, uid: runtime.runnerUid } };
		if (cmd === "get" && kind === "lease") {
			if (status.pending && state.role === "observer") {
				status.pending = false;
				state.role = "installer";
				const uid = process.getuid;
				process.getuid = status.originalUid;
				try {
					run("issue");
				} finally {
					state.role = "observer";
					process.getuid = uid;
				}
			}
			return lease;
		}
		if (cmd === "get" && kind === "deployment")
			return {
				kind: "Deployment",
				metadata: { uid: "arc-controller", generation: 1 },
				status: { availableReplicas: 1, observedGeneration: 1 },
				spec: {
					template: {
						spec: {
							containers: [
								{
									name: "manager",
									image: evidence.controller.image,
									args: [
										"--watch-single-namespace=" +
											(status.blocked === "controller"
												? "other"
												: runnerNamespace),
									],
								},
							],
						},
					},
				},
			};
		if (
			cmd === "get" &&
			kind === "autoscalingrunnerset" &&
			key === "agent-infra-deploy"
		)
			return {
				metadata: { namespace: runnerNamespace, uid: "existing" },
				status: { currentRunners: 0 },
				spec: {
					githubConfigSecret: "arc-github-app",
					githubConfigUrl: "https://github.com/AgoraIO-Extensions/agent-infra",
				},
			};
		if (cmd === "get" && kind === "resourcequotas") return quotas;
		if (cmd === "replace" && kind === "-f") {
			const next = JSON.parse(input);
			assert.deepEqual(
				next.metadata.resourceVersion,
				lease.metadata.resourceVersion,
			);
			next.metadata.resourceVersion = String(
				Number(lease.metadata.resourceVersion) + 1,
			);
			lease = next;
			write(`lease-${current().state}`, null);
			if (status.blocked === "lost-lease") throw Error("lost");
			return next;
		}
		if (cmd === "create" && kind === "--dry-run=server")
			return JSON.parse(input);
		if (cmd === "create" && kind === "-f") {
			const obj = JSON.parse(input);
			if (obj.kind === "CertificateSigningRequest") {
				assert.equal(state.role, "observer");
				csr = Buffer.from(obj.spec.request, "base64");
				assert.ok(
					csr.toString().startsWith("-----BEGIN CERTIFICATE REQUEST-----"),
				);
				probe.csr.sha256 = pilotDigest(csr);
				obj.spec.username = control.subjects.observer;
				obj.metadata.uid = probe.csr.uid;
				obj.metadata.resourceVersion = probe.csr.resourceVersion;
				status.pending = true;
				return write("request", obj);
			}
			obj.metadata.uid = `uid-${obj.kind}`;
			obj.metadata.resourceVersion = "17";
			if (
				obj.apiVersion === "rbac.authorization.k8s.io/v1" &&
				!(
					obj.kind === "RoleBinding" &&
					obj.metadata.name.startsWith("pilot-read-")
				)
			) {
				rights.set(`${obj.kind.toLowerCase()}/${obj.metadata.name}`, obj);
				return write("scoped-role", obj);
			}
			if (obj.kind === "AutoscalingRunnerSet") scale = obj;
			if (obj.kind === "RoleBinding") bound = obj;
			if (obj.kind === "Secret") credential = obj;
			write(obj.kind, null);
			if (status.blocked === "lost-create") throw Error("lost");
			return obj;
		}
		if (cmd === "get" && kind === "autoscalingrunnerset") return scale ?? "";
		if (cmd === "get" && kind === "autoscalinglisteners")
			return { items: status.blocked === "listener" ? [{}] : [] };
		if (cmd === "get" && kind === "secret" && key.startsWith("pilot-bridge-"))
			return credential ?? "";
		if (
			cmd === "get" &&
			["pod", "ephemeralrunner", "ephemeralrunnerset"].includes(kind)
		) {
			if (!scale) return "";
			const set = instance("EphemeralRunnerSet", "set", scale);
			const runner = {
				...instance("EphemeralRunner", jobName, set),
				status: { runnerId: 52 },
			};
			if (kind === "ephemeralrunner") return runner;
			if (kind === "ephemeralrunnerset") return set;
			const spec = structuredClone(scale.spec.template.spec);
			if (status.blocked === "shared")
				spec.containers[0].volumeMounts.push(
					spec.containers[1].volumeMounts[0],
				);
			return {
				...instance("Pod", jobName, runner),
				spec,
				status: {
					phase: "Running",
					containerStatuses: spec.containers.map((c) => ({
						name: c.name,
						ready: true,
						restartCount: 0,
						state: { running: {} },
						imageID: c.image,
						containerID: `containerd://${"a".repeat(64)}`,
					})),
				},
			};
		}
		if (
			cmd === "get" &&
			kind.toLowerCase() === "rolebinding" &&
			key.startsWith("pilot-read-")
		)
			return bound ?? "";
		if (cmd === "get" && kind === "certificatesigningrequest") {
			const issued =
				state.role === "observer" && status.work
					? testRequest(status.work, pilotReaderSubject(current().grant), {
							key: join(status.work, "tls.key"),
							certificate: true,
						})
					: undefined;
			return {
				...(issued
					? {
							status: {
								conditions: [{ type: "Approved" }],
								certificate: issued.toString("base64"),
							},
						}
					: {}),
				kind: "CertificateSigningRequest",
				apiVersion: "certificates.k8s.io/v1",
				metadata: { name: key, uid: "csr", resourceVersion: "1" },
				spec: {
					username: control.subjects.observer,
					request: csr.toString("base64"),
					signerName: "kubernetes.io/kube-apiserver-client",
					expirationSeconds: 600,
					usages: ["client auth"],
				},
			};
		}
		if (cmd === "exec" && !csr) {
			csr = testRequest(process.env.HOME, pilotReaderSubject(current().grant));
			probe.csr.sha256 = pilotDigest(csr);
		}
		if (cmd === "exec")
			return status.blocked === "other-process"
				? { ...probe, credentialReaders: ["other"] }
				: probe;
		if (cmd === "create" && kind === "--raw" && key.endsWith("/token"))
			return write("project", {
				status: {
					expirationTimestamp: new Date(Date.now() + 599000).toISOString(),
					token: "synthetic-private",
				},
			});
		if (
			cmd === "create" &&
			kind === "--raw" &&
			key.endsWith("/subjectaccessreviews")
		)
			return { ...JSON.parse(input), status: { allowed: !!bound } };
		if (
			cmd === "create" &&
			kind === "--raw" &&
			key.endsWith("/selfsubjectaccessreviews")
		) {
			const review = JSON.parse(input);
			const a = review.spec.resourceAttributes;
			if (a.resource === "certificatesigningrequests")
				return {
					...review,
					status: {
						allowed:
							a.name ===
							exactReader(current().grant, "material").binding.metadata.name,
					},
				};
		}
		if (cmd === "replace" && key.endsWith("/approval")) {
			const approval = JSON.parse(input);
			const annotations = lease.metadata.annotations;
			assert.equal(current().state, "issuing");
			assert.equal(
				annotations["agent-infra.agora.io/pilot-csr-pem"],
				Buffer.from(approval.spec.request, "base64").toString(),
			);
			assert.equal(
				annotations["agent-infra.agora.io/pilot-csr-uid"],
				approval.metadata.uid,
			);
			assert.equal(
				annotations["agent-infra.agora.io/pilot-csr-rv"],
				approval.metadata.resourceVersion,
			);
			return write("approve", approval);
		}
		if (cmd === "delete" && kind === "--raw") {
			const id = key.split("/").slice(-2);
			const ref = `${id[0].slice(0, -1)}/${id[1]}`;
			if (rights.has(ref)) {
				assert.equal(
					JSON.parse(input).preconditions.uid,
					rights.get(ref).metadata.uid,
				);
				rights.delete(ref);
				return write("remove-right", {});
			}
			const target = key.includes("rolebindings")
				? bound
				: key.includes("/secrets/")
					? credential
					: scale;
			assert.deepEqual(JSON.parse(input).preconditions, {
				uid: target.metadata.uid,
				resourceVersion: target.metadata.resourceVersion,
			});
			if (target === bound) bound = undefined;
			else if (target === credential) credential = undefined;
			else scale = undefined;
			return write(`remove-${target.kind}`, {});
		}
		if (cmd === "get" && !["secret", "namespace"].includes(kind)) {
			if (
				["role", "rolebinding", "clusterrole", "clusterrolebinding"].includes(
					kind,
				)
			)
				return rights.get(`${kind}/${key}`) ?? "";
			const grant = current().grant;
			const found = [
				...bridgeRules(`pilot-bridge-${operation}`, jobName),
				...csrAccess(grant, control),
			].find((r) => r.kind.toLowerCase() === kind && r.metadata.name === key);
			if (found)
				return {
					...found,
					metadata: {
						...found.metadata,
						uid: "fixed",
						resourceVersion: "1",
						generation: 1,
					},
					status: { observedGeneration: 1, typeChecking: {} },
				};
		}
	};
	const run = (action) => pilotExecutor(action, request, api);
	return {
		state,
		run,
		status,
		probe,
		current,
		evidence,
		request,
		api,
		imageRecord,
		changeRequest(value) {
			csr = value;
			probe.csr.sha256 = pilotDigest(csr);
		},
		lease: () => lease,
		approval(value) {
			objects[approvalName].data.record = encode({
				...approval,
				approvals: [{ ...item, ...value }],
			});
		},
	};
}

test("capacity needs both an independent live inventory and headroom for the listener and the isolated two-container pod", () => {
	assert.equal(capacity(quotas, available), true);
	assert.equal(
		capacity(quotas, { slots: [{ ...available.slots[0], cpu: "3249m" }] }),
		false,
	);
	assert.throws(() => capacity(quotas, {}));
	assert.equal(
		capacity(
			{
				...quotas,
				items: [
					{
						spec: { hard: { pods: "4" } },
						status: { hard: { pods: "4" }, used: { pods: "3" } },
					},
				],
			},
			available,
		),
		false,
	);
	assert.throws(() =>
		capacity({ ...quotas, metadata: { continue: "missing" } }, available),
	);
});

test("controller and App scope, remote protection, quotas and job completeness stop before installation", (t) => {
	const { run, status, evidence, request } = simulation(t);
	run("check");
	for (const issue of ["controller", "app", "partial", "unprotected"]) {
		status.blocked = issue;
		assert.throws(
			() => run("check"),
			issue === "controller"
				? /CONTROLLER_INSUFFICIENT/
				: issue === "app"
					? /REGISTRATION_INSUFFICIENT/
					: undefined,
		);
	}
	status.blocked = "";
	mount("arc-evidence.json", { ...evidence, available: {} });
	assert.throws(() => run("start"), /CAPACITY_UNKNOWN/);
	mount("arc-evidence.json", {
		...evidence,
		available: { slots: [{ cpu: "2", memory: "6Gi", pods: "1" }] },
	});
	assert.throws(() => run("start"), /CAPACITY_INSUFFICIENT/);
	assert.throws(() =>
		pilotScaleSet(
			{ ...request.runtime, workerImage: request.runtime.image },
			request.operation,
		),
	);
	assert.deepEqual(status.writes, []);
});

test("installer scopes one attempt and verifies withdrawal, cancellation, independent deregistration and cleanup", async (t) => {
	const { run, status, probe, current, state } = simulation(t);
	status.blocked = "lost-lease";
	run("start");
	status.queued = false;
	status.blocked = "shared";
	assert.throws(() => run("bridge"));
	status.blocked = "";
	run("permissions");
	run("install-rights");
	run("bridge");
	status.blocked = "other-process";
	assert.throws(() => run("issue"));
	assert.equal(status.writes.includes("approve"), false);
	status.blocked = "";
	run("issue");
	assert.throws(() => run("issue"));
	// Change only the OS process view and native client identity. The production
	// query resolves both protected records and the externally written lease.
	const pid = Object.getOwnPropertyDescriptor(process, "pid");
	Object.defineProperty(process, "pid", { ...pid, value: 1 });
	t.after(() => Object.defineProperty(process, "pid", pid));
	const grant = current().grant;
	assert.throws(() => verifyPilotExecution(grant, "launch"));
	state.role = "observer";
	const unit = verifyPilotExecution(grant, "launch");
	assert.equal(verifyPilotExecution(grant, "receive", unit), unit);
	assert.throws(() => verifyPilotExecution(grant, "closed", unit));
	assert.throws(() =>
		verifyPilotExecution(
			{ ...grant, execution: { ...grant.execution, attempt: "2" } },
			"launch",
		),
	);
	state.role = "installer";
	probe.credentialReaders = [];
	await run("monitor");
	assert.equal(current().usage, "withdrawn");
	state.role = "observer";
	assert.equal(verifyPilotExecution(grant, "closed", unit), unit);
	assert.throws(() => verifyPilotExecution(grant, "receive", unit));
	state.role = "installer";
	status.finished = true;
	status.registered = true;
	assert.throws(() => run("finish"));
	status.registered = false;
	status.blocked = "listener";
	assert.throws(() => run("finish"));
	status.blocked = "";
	run("finish");
	run("reconcile");
	assert.equal(current().state, "clean");
	assert.throws(() => run("start"));
	for (const event of [
		"approve",
		"RoleBinding",
		"remove-RoleBinding",
		"remove-AutoscalingRunnerSet",
		"remove-Secret",
	])
		assert.equal(status.writes.filter((x) => x === event).length, 1);
});

test("a lost scale-set create remains unknown, never repeated and blocks the next attempt", (t) => {
	const { run, status, current } = simulation(t);
	status.blocked = "lost-create";
	assert.throws(() => run("start"));
	assert.equal(current().state, "starting");
	assert.throws(() => run("reconcile"));
	assert.throws(() => run("start"));
	assert.equal(
		status.writes.filter((x) => x === "AutoscalingRunnerSet").length,
		1,
	);
});

test("handoff accepts only the fixed dispatch fields and unmodified publication bytes", () => {
	const text = "synthetic-publication";
	const env = {
		PILOT_PUBLICATION_SHA256: pilotDigest(text),
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://id.actions.githubusercontent.com/a",
		NODE_OPTIONS: "injected",
		PILOT_INPUT_PLAN: "synthetic-private",
	};
	const frame = dispatchFrame(env, text);
	assert.equal(
		JSON.parse(
			dispatchFrame(
				{ ...env, PRODUCTION_DEPLOY_IDENTITY: "service-account" },
				text,
			),
		).dispatch.PRODUCTION_DEPLOY_IDENTITY,
		"service-account",
	);
	assert.throws(() =>
		dispatchFrame({ ...env, PRODUCTION_DEPLOY_IDENTITY: "pilot-reader" }, text),
	);
	assert.doesNotMatch(frame, /synthetic-private|NODE_OPTIONS/);
	assert.throws(() => dispatchFrame(env, `${text}x`));
	assert.throws(() =>
		dispatchFrame(
			{ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "https://other.invalid" },
			text,
		),
	);
});

test("the confined process requests one client identity, consumes the native grant and drops its private files on withdrawal", async (t) => {
	const { run, status, current, state, probe } = simulation(t, true);
	run("start");
	status.queued = false;
	run("permissions");
	run("install-rights");
	run("bridge");
	const pid = Object.getOwnPropertyDescriptor(process, "pid");
	status.originalUid = process.getuid;
	Object.defineProperty(process, "pid", { ...pid, value: 1 });
	process.getuid = () => 1002;
	t.after(() => {
		process.getuid = status.originalUid;
		Object.defineProperty(process, "pid", pid);
	});
	status.work = mkdtempSync(join(process.env.HOME, "private-"));
	state.role = "observer";
	const projection = projectPilotCredential(
		status.work,
		current().grant.execution,
	);
	const unit = verifyPilotExecution(projection.grant, "launch");
	verifyPilotExecution(projection.grant, "receive", unit);
	state.role = "installer";
	process.getuid = status.originalUid;
	probe.credentialReaders = [];
	await run("monitor");
	state.role = "observer";
	process.getuid = () => 1002;
	projection.received();
	assert.throws(projection.received);
	verifyPilotExecution(projection.grant, "closed", unit);
	projection.close();
	assert.ok(
		!existsSync(projection.fileKey) && !existsSync(projection.fileCert),
	);
	assert.equal(status.writes.filter((x) => x === "request").length, 1);
});

test("cancellation before receipt revokes the original grant but cannot authorize consumption", async (t) => {
	const { run, status, current } = simulation(t);
	run("start");
	status.queued = false;
	run("permissions");
	run("install-rights");
	run("bridge");
	run("issue");
	status.finished = true;
	await assert.rejects(run("monitor"));
	assert.equal(current().usage, "withdrawn");
	assert.equal(current().observed.state, "revoked");
	assert.equal(
		status.writes.filter((v) => v === "remove-RoleBinding").length,
		1,
	);
	run("finish");
	assert.equal(current().state, "clean");
});

test("executor refuses an image selected only by the caller, a different publication or an expired receipt before starting ARC", (t) => {
	const { run, status, request, imageRecord } = simulation(t);
	const path = `pilot-image-${request.runtime.imageOperation}.verified.json`;
	const image = imageRecord.artifact;
	for (const change of [
		{ platform: "linux/arm64" },
		{ workerImage: request.runtime.image },
		{ programSha256: "7".repeat(64) },
		{ source: { ...image.source, sourceSha: "b".repeat(40) } },
		{ source: { ...image.source, releaseSha256: "f".repeat(64) } },
	]) {
		mount(path, { ...imageRecord, artifact: { ...image, ...change } });
		assert.throws(() => run("start"));
	}
	mount(path, { ...imageRecord, expires: 1 });
	assert.throws(() => run("start"));
	request.runtime.imageOperation = "bbbbbbbb-0000-4000-8000-111111111111";
	assert.throws(() => run("start"));
	assert.deepEqual(status.writes, []);
});

test("approval rejects even probe-matched wrong CN, extra organization, extensions, broken signature and appended requests", (t) => {
	const { run, status, current, changeRequest, lease, state } = simulation(t);
	run("start");
	status.queued = false;
	run("permissions");
	run("install-rights");
	run("bridge");
	const grant = current().grant;
	const name = pilotReaderSubject(grant);
	const generate = (subject, options) =>
		testRequest(process.env.HOME, subject, options);
	const good = generate(name);
	const damaged = Buffer.from(good);
	damaged[damaged.length - 50] = damaged[damaged.length - 50] === 65 ? 66 : 65;
	const count = status.writes.length;
	for (const bad of [
		generate("other"),
		generate(name + "/O=synthetic"),
		generate(name + "/OU=synthetic"),
		generate(name, { attributes: true }),
		damaged,
		Buffer.concat([good, good]),
	]) {
		changeRequest(bad);
		assert.throws(() => run("issue"));
		assert.equal(status.writes.length, count);
	}
	const policy = csrAccess(grant, state.control).find(
		(r) => r.kind === "ValidatingAdmissionPolicy",
	);
	const scope = policy.spec.validations[0].expression;
	for (const part of [
		"pilot-csr-uid",
		"pilot-csr-rv",
		"pilot-csr-pem",
		"oldObject.spec.request",
		"object.spec.username",
		"'client auth'",
	])
		assert.ok(scope.includes(part));
	changeRequest(good);
	run("issue");
	assert.equal(status.writes.filter((w) => w === "approve").length, 1);
	assert.equal(
		lease().metadata.annotations["agent-infra.agora.io/pilot-csr-pem"],
		"",
	);
});

test("lease verification needs current approval, original binding, native attempt and live unclaimed process; expired and revoked rights still clean up", async (t) => {
	const { run, status, current, approval, lease, request } = simulation(t);
	const { controlClient } = await import(
		"../deploy/ack/runners/pilot-control.ts"
	);
	const { pilotReaderLease } = await import(
		"../deploy/ack/runners/pilot-reader-access.ts"
	);
	run("start");
	status.queued = false;
	run("permissions");
	run("install-rights");
	run("bridge");
	run("issue");
	const io = controlClient("installer");
	const { grant, receipt } = current();
	const check = () =>
		pilotReaderLease("verify", grant, receipt, request.directory, {
			kubectl: async (args, input) => ({
				status: 0,
				stdout: io.call(args, input),
			}),
		});
	assert.equal(await check(), "PILOT_READER_BOUND");
	const count = status.writes.length;
	const meta = lease().metadata;
	const saved = meta.annotations[sessionKey];
	for (const replace of [
		(x) => {
			x.usage = "withdrawn";
		},
		(x) => {
			x.observed.leaseState = "withdrawn";
		},
		(x) => {
			x.observed.state = "revoked";
		},
		(x) => {
			x.instance.podUid = "other";
		},
		(x) => {
			x.rights = [];
		},
		(x) => {
			x.receipt.owner = "other";
		},
		(x) => {
			x.nativeAttempt.jobs = [];
		},
		(x) => {
			delete x.observed.credentialReaders;
		},
	]) {
		const record = JSON.parse(saved);
		replace(record);
		meta.annotations[sessionKey] = JSON.stringify(record);
		await assert.rejects(check(), /UNCONFIRMED/);
	}
	meta.annotations[sessionKey] = saved;
	for (const change of [
		{ state: "revoked" },
		{ state: "superseded" },
		{ expires: Date.now() - 1 },
	]) {
		approval(change);
		await assert.rejects(check(), /UNCONFIRMED/);
	}
	approval({});
	lease().spec.renewTime = new Date(Date.now() - 61000).toISOString();
	await assert.rejects(check(), /UNCONFIRMED/);
	assert.equal(status.writes.length, count);
	approval({ state: "revoked" });
	await run("withdraw");
	assert.equal(current().usage, "withdrawn");
	await assert.rejects(check(), /UNCONFIRMED/);
	assert.equal(
		status.writes.filter((w) => w === "remove-RoleBinding").length,
		1,
	);
});

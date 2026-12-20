import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { installPreviewDeploy } from "../deploy/ack/runners/install-preview-deploy.ts";

const uid = "fixture-uid";
const ns = "agent-infra-preview-p1";
const scope = `${ns}-resource-scope`;
const probeKey = "agent-infra.agora.io/p1-access-probe";
const kinds = [
	"ClusterRole",
	"ClusterRoleBinding",
	"MutatingAdmissionPolicy",
	"MutatingAdmissionPolicyBinding",
	"ValidatingAdmissionPolicy",
	"ValidatingAdmissionPolicyBinding",
];
const steps = [
	"uid",
	"admission",
	"namespace",
	"creator",
	"clusterIP",
	"nodePort",
	"receipt",
	"platform",
	"roles",
	"binding",
];
const manager = "--field-manager=agent-infra-preview-installer";
const sensitive = "SYNTHETIC_RUNNER_PREVIEW_INSTALL_DIAGNOSTIC";
const response = (stdout = "", stderr = "", status = 0) => ({
	stdout,
	stderr,
	status,
});
function denial(object, policy, reason, name = object.metadata.name) {
	const resource = {
		Namespace: "namespaces",
		Service: "services",
		Secret: "secrets",
	}[object.kind];
	return `The ${resource} "${name ?? "agent-infra-preview-access-probe-8qzw6"}" is invalid: : ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${reason}\n`;
}
const policies = {
	namespace: [`${ns}-deploy-scope`, "P1_NAMESPACE_SCOPE"],
	creator: [`${ns}-creator`, "P1_NAMESPACE_CREATOR_REQUIRED"],
	nodePort: [scope, "P1_SERVICE_SCOPE"],
	receipt: [scope, "P1_ACCEPT_RECEIPT_WRITER"],
};
function fixture(t, mode = "normal", caseStep = null) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-preview-deploy-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const chart = join(root, "deploy/ack/chart");
	mkdirSync(chart, { recursive: true });
	const chartFile = join(chart, "Chart.yaml");
	cpSync(new URL("../deploy/ack/chart", import.meta.url), chart, {
		recursive: true,
	});
	const laneRoot = join(root, "selected-deployment");
	const work = join(root, "private-work");
	mkdirSync(laneRoot);
	mkdirSync(work, { mode: 0o700 });
	const layer = join(laneRoot, "values-p1.yaml");
	writeFileSync(
		layer,
		JSON.stringify({
			operations: {
				enabled: true,
				clusterReads: false,
				namespacePrefixedRoleName: true,
			},
			sessionRuntimeScheduling: { enabled: true, manageAdmissionPolicy: false },
			agentWorkloadScheduling: { enabled: true, manageAdmissionPolicy: false },
		}),
	);
	writeFileSync(join(laneRoot, "values-generic-chart-p1.yaml"), "{}\n");
	git("init", "-q");
	git("add", "deploy/ack/chart");
	git(
		"-c",
		"user.name=Synthetic",
		"-c",
		"user.email=synthetic@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"chart fixture",
	);
	const input = {
		kubeSystemUid: uid,
		chart,
		platform: { laneRoot, work, env: { PATH: process.env.PATH } },
		sourceSha: git("rev-parse", "HEAD"),
		admission: {
			slot: "p1",
			host: "p1.example.invalid",
			imagePrefix: "registry.example.invalid/agent-infra",
			storageClass: "alicloud-disk-essd",
			issuer: "synthetic-issuer",
		},
	};
	const calls = [];
	const bodies = [];
	const platformCalls = [];
	const rendered = new Map();
	const stored = new Map();
	const controller = new AbortController();
	let targetChanged = false;
	if (mode === "dirty") writeFileSync(chartFile, "changed");
	if (mode === "untracked") writeFileSync(join(chart, "untracked"), "changed");
	if (mode === "dirty-hidden") {
		git("update-index", "--assume-unchanged", "deploy/ack/chart/Chart.yaml");
		writeFileSync(chartFile, "changed");
	}
	if (mode === "wrongPath") {
		const wrong = join(root, "elsewhere");
		mkdirSync(wrong);
		symlinkSync(chart, join(wrong, "chart"));
		input.chart = join(wrong, "chart");
	}
	if (mode === "wrongSha") input.sourceSha = "4".repeat(40);
	if (mode === "shortSha") input.sourceSha = input.sourceSha.slice(0, 12);
	if (mode === "wrongLaneRoot") input.platform.laneRoot = join(root, "absent");
	if (mode === "wrongWork") chmodSync(work, 0o750);
	if (mode === "wrongSlot") input.admission.slot = "p2";
	if (mode === "badInput")
		input.admission.imagePrefix = "registry.example.invalid/not a project";
	const io = {
		signal: controller.signal,
		requireUnchanged() {
			if (targetChanged) throw new Error(sensitive);
		},
		async kubectl(args, body) {
			assert.equal(args[0], "--request-timeout=30s");
			await new Promise((resolve) => setImmediate(resolve));
			const [operation, resource] = args.slice(1);
			if (resource === "--dry-run=client") {
				const object = parse(body);
				if (!calls.includes("platform")) calls.push("platform");
				if (mode === "platform") throw Error(sensitive);
				assert.deepEqual(args.slice(1), [
					"create",
					"--dry-run=client",
					"--validate=false",
					"-f",
					"-",
					"-o",
					"json",
				]);
				rendered.set(object.kind, object);
				if (mode === "platform-foreign" && object.kind === kinds[0])
					stored.set(object.kind, {
						...object,
						metadata: { ...object.metadata, uid: "foreign" },
					});
				if (mode === "platform-current" && kinds.includes(object.kind))
					stored.set(object.kind, {
						...object,
						metadata: {
							...object.metadata,
							uid: "fixture-" + object.kind,
							resourceVersion: "42",
							labels: {
								...object.metadata.labels,
								"app.kubernetes.io/managed-by": "agent-infra-preview-installer",
							},
							annotations: { "agent-infra.agora.io/p1-platform": "p1" },
						},
					});
				return response(JSON.stringify(object));
			}
			if (operation === "get" && resource !== "namespace") {
				const kind = resource.split(".")[0];
				assert.ok(kinds.includes(kind));
				assert.equal(args[3], rendered.get(kind).metadata.name);
				platformCalls.push("get " + kind);
				if (stored.has(kind)) return response(JSON.stringify(stored.get(kind)));
				return response();
			}
			if (operation === "create" && resource === manager) {
				const object = JSON.parse(body);
				const kind = object.kind;
				platformCalls.push("create " + kind);
				assert.ok(!stored.has(kind));
				assert.equal(
					object.metadata.labels["app.kubernetes.io/managed-by"],
					"agent-infra-preview-installer",
				);
				assert.deepEqual(object.metadata.annotations, {
					"agent-infra.agora.io/p1-platform": "p1",
				});
				stored.set(kind, {
					...object,
					metadata: {
						...object.metadata,
						uid: "fixture-" + kind,
						resourceVersion: "42",
					},
				});
				if (mode === "platform-lost") throw Error(sensitive);
				if (mode === "material-drift") writeFileSync(layer, "{}");
				if (mode === "platform-chart-drift")
					writeFileSync(chartFile, "changed");
				if (mode === "target-drift") targetChanged = true;
				if (mode === "cancel") controller.abort(Error(sensitive));
				return response();
			}
			if (operation === "get") {
				calls.push("uid");
				assert.deepEqual(args.slice(2), [
					"namespace",
					"kube-system",
					"-o",
					"jsonpath={.metadata.uid}",
				]);
				assert.equal(body, undefined);
				return response(mode === "uid" ? "wrong-cluster" : uid + "\n");
			}
			const data = JSON.parse(body);
			if (operation === "apply") {
				const first = data.items[0];
				const phase =
					first.kind === "ValidatingAdmissionPolicy"
						? "admission"
						: first.kind === "ClusterRole"
							? "roles"
							: "binding";
				calls.push(phase);
				bodies.push(data.items);
				assert.deepEqual(args.slice(2), ["--server-side", manager, "-f", "-"]);
				if (mode === phase) return response(sensitive, sensitive, 1);
				if (mode === "unknown-" + phase) throw Error(sensitive);
				return response();
			}
			assert.deepEqual(args.slice(1), [
				"create",
				"--dry-run=server",
				"-f",
				"-",
			]);
			const { kind, metadata, spec } = data;
			assert.equal(data.apiVersion, "v1");
			const phase =
				kind === "Namespace"
					? metadata.name === ns
						? "creator"
						: "namespace"
					: kind === "Secret"
						? "receipt"
						: spec.type === "ClusterIP"
							? "clusterIP"
							: "nodePort";
			calls.push(phase);
			if (phase === "creator") {
				assert.deepEqual(metadata, {
					name: ns,
					annotations: { "agent-infra.agora.io/p1-created-attempt": "1/1" },
				});
			} else {
				assert.deepEqual(metadata.annotations, { [probeKey]: "true" });
			}
			if (phase === "namespace")
				assert.equal(metadata.name, "agent-infra-preview-access-probe");
			if (phase === "receipt") {
				assert.equal(metadata.namespace, "default");
				assert.match(metadata.name, /^preview-accept-1[0-9]+-started$/u);
				assert.equal(data.type, "Opaque");
				assert.equal(data.data, undefined);
			}
			if (kind === "Service") {
				assert.equal(metadata.namespace, "default");
				assert.equal(
					metadata.generateName,
					"agent-infra-preview-access-probe-",
				);
				assert.deepEqual(spec, {
					type: phase === "clusterIP" ? "ClusterIP" : "NodePort",
					ports: [{ port: 80 }],
				});
			}
			if (phase === "clusterIP")
				return mode === "negative-control"
					? response("", sensitive, 1)
					: response();
			if (
				mode === "transient" &&
				phase === "namespace" &&
				!calls.includes("sleep")
			)
				return response();
			const [policy, reason] = policies[phase];
			if (mode === "changed-source" && phase === "receipt")
				writeFileSync(chartFile, "changed");
			if (phase === caseStep) {
				if (mode === "substring")
					return response("", denial(data, policy, `OTHER_${reason}_OFF`), 1);
				if (mode === "wrong-policy")
					return response("", denial(data, policy + "-other", reason), 1);
				if (mode === "warning")
					return response(
						"",
						"Warning: " +
							denial(data, policy, reason) +
							denial(data, "other", reason),
						1,
					);
				if (mode === "wrong-object")
					return response("", denial(data, policy, reason, "unrelated"), 1);
				if (mode === "permission")
					return response(
						"",
						`Error from server (Forbidden): ${sensitive} ${reason}\n`,
						1,
					);
				if (mode === "network") throw Error(sensitive);
				if (mode === "allowed") return response();
			}
			return response(
				"",
				"Warning: synthetic informational message\n" +
					denial(data, policy, reason),
				1,
			);
		},
		async delay(ms) {
			assert.equal(ms, 1000);
			calls.push("sleep");
		},
	};
	return { bodies, calls, input, io, platformCalls, stored, work };
}

test("uses the original p1 probes, configured admission policies and exact grants, in order", async (t) => {
	const h = fixture(t);
	assert.equal(lstatSync(h.work).mode & 0o777, 0o700);
	await installPreviewDeploy(h.input, h.io);
	assert.deepEqual(h.calls, steps);
	assert.deepEqual(
		h.platformCalls,
		kinds.flatMap((kind) => ["get " + kind, "create " + kind, "get " + kind]),
	);
	assert.equal(h.stored.size, 6);
	assert.deepEqual(readdirSync(h.work), []);
	const [admission, roles, binding] = h.bodies;
	assert.deepEqual(
		admission.map(({ metadata }) => metadata.name),
		[
			`${ns}-deploy-scope`,
			`${ns}-deploy-scope`,
			`${ns}-creator`,
			`${ns}-creator`,
			scope,
			scope,
		],
	);
	assert.match(JSON.stringify(admission), /p1\.example\.invalid/u);
	assert.match(
		JSON.stringify(admission),
		/registry\.example\.invalid\/agent-infra/u,
	);
	assert.deepEqual(
		roles.map(({ metadata }) => metadata.name),
		[`${ns}-bootstrap`, `${ns}-deployer`],
	);
	assert.deepEqual(
		binding.map(({ metadata }) => metadata.name),
		[`${ns}-bootstrap`],
	);
	assert.equal(
		createHash("sha256")
			.update(JSON.stringify([roles, binding]))
			.digest("hex"),
		"03b12a8b53f11cb41f01a2a0682acd4be3ebf2b8ff7d5581b1f2a7a854d317ce",
	);
});

test("checks every approval and file before applying admission", async (t) => {
	for (const mode of [
		"dirty",
		"untracked",
		"dirty-hidden",
		"wrongPath",
		"wrongSha",
		"shortSha",
		"wrongLaneRoot",
		"wrongWork",
		"wrongSlot",
		"badInput",
		"uid",
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			if (mode === "wrongWork") {
				const work = lstatSync(h.input.platform.work);
				assert(work.isDirectory());
				assert.equal(work.uid, process.getuid());
				assert.equal(work.mode & 0o777, 0o750);
			}
			await assert.rejects(installPreviewDeploy(h.input, h.io), {
				message:
					mode === "wrongWork"
						? "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID"
						: /^RUNNER_PREVIEW_DEPLOY_(SOURCE_INVALID|INPUT_INVALID|CLUSTER_UID_INVALID)$/u,
			});
			assert.ok(h.calls.every((step) => step === "uid"));
			if (mode === "wrongWork") {
				assert.deepEqual(h.calls, []);
				assert.deepEqual(h.bodies, []);
				assert.deepEqual(h.platformCalls, []);
				assert.equal(h.stored.size, 0);
				assert.deepEqual(readdirSync(h.input.platform.work), []);
			}
		});
	}
});

test("retries observation only and never advances on incomplete evidence", async (t) => {
	const h = fixture(t, "transient");
	await installPreviewDeploy(h.input, h.io);
	assert.deepEqual(h.calls, [
		"uid",
		"admission",
		"namespace",
		"sleep",
		...steps.slice(2),
	]);
	for (const [mode, step] of [
		...Object.keys(policies).map((step) => ["substring", step]),
		["wrong-policy", "namespace"],
		["warning", "creator"],
		["wrong-object", "nodePort"],
		["allowed", "receipt"],
		["permission", "nodePort"],
		["network", "namespace"],
		["negative-control", "clusterIP"],
	]) {
		await t.test(`${step} ${mode}`, async (t) => {
			const h = fixture(t, mode, step);
			await assert.rejects(installPreviewDeploy(h.input, h.io), {
				message: "RUNNER_PREVIEW_DEPLOY_ADMISSION_UNCONFIRMED",
			});
			const attempted = steps.slice(2, steps.indexOf(step) + 1);
			assert.deepEqual(h.calls, [
				"uid",
				"admission",
				...Array.from({ length: 30 }, () => [...attempted, "sleep"]).flat(),
			]);
		});
	}
});

test("stops immediately after write failure, unknown result or source change", async (t) => {
	for (const phase of ["admission", "platform", "roles", "binding"]) {
		for (const mode of phase === "platform"
			? [phase]
			: [phase, "unknown-" + phase]) {
			await t.test(mode, async (t) => {
				const h = fixture(t, mode);
				await assert.rejects(installPreviewDeploy(h.input, h.io), {
					message: `RUNNER_PREVIEW_DEPLOY_${phase.toUpperCase()}_FAILED`,
				});
				assert.deepEqual(h.calls, steps.slice(0, steps.indexOf(phase) + 1));
			});
		}
	}
	const changed = fixture(t, "changed-source");
	await assert.rejects(installPreviewDeploy(changed.input, changed.io), {
		message: "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID",
	});
	assert.deepEqual(changed.calls, steps.slice(0, steps.indexOf("platform")));
});

test("bound platform conflicts, unknown results, drift and cancellation prevent later grants", async (t) => {
	for (const [mode, error, wrote] of [
		["platform-foreign", "PLATFORM_FAILED", false],
		["platform-lost", "PLATFORM_FAILED", true],
		["material-drift", "SOURCE_INVALID", true],
		["platform-chart-drift", "SOURCE_INVALID", true],
		["target-drift", "SOURCE_INVALID", true],
		["cancel", "INTERRUPTED", true],
	]) {
		await t.test(mode, async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(installPreviewDeploy(h.input, h.io), {
				message: "RUNNER_PREVIEW_DEPLOY_" + error,
			});
			assert.deepEqual(h.calls, steps.slice(0, steps.indexOf("roles")));
			assert.deepEqual(h.platformCalls, [
				"get ClusterRole",
				...(wrote ? ["create ClusterRole"] : []),
			]);
			assert.ok(h.stored.has("ClusterRole"));
			assert.deepEqual(readdirSync(h.work), []);
		});
	}
});

test("already matching platform objects are read back without writes before granting access", async (t) => {
	const h = fixture(t, "platform-current");
	await installPreviewDeploy(h.input, h.io);
	assert.deepEqual(h.calls, steps);
	assert.deepEqual(
		h.platformCalls,
		kinds.flatMap((kind) => ["get " + kind, "get " + kind]),
	);
});

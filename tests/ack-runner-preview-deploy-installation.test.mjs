import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { protectedSource } from "../deploy/ack/runners/history-install-client.ts";
import { installPreviewDeployFromDeployment } from "../deploy/ack/runners/preview-deploy-installation.ts";

test("invalid deployment selection stops before any bound installation call", async () => {
	const fail = () => assert.fail("unexpected call");
	await assert.rejects(
		installPreviewDeployFromDeployment(
			{ deploymentRoot: "relative" },
			{
				signal: new AbortController().signal,
				protectedSource: fail,
				requireUnchanged: fail,
				kubectl: fail,
			},
		),
		{ message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID" },
	);
});

const uid = "fixture-cluster";
const ns = "agent-infra-preview-p1";
const host = "p1.preview.fixture.invalid";
const registry = "images.fixture.invalid/agent-infra";
const storageClassName = "fixture-workload-storage";
const issuer = "fixture-preview-issuer";
const secret = "synthetic-private-diagnostic";
const nameOfCapacity = ".secrets/p1/config/worker/session-capacity.json";
const paths = [
	"environments/prod/lane.json",
	"environments/p1/lane.json",
	"environments/p1/certificate.json",
	nameOfCapacity,
	"values-p1.yaml",
	"values-generic-chart-p1.yaml",
];
const lanes = {
	prod: {
		environment: "prod",
		namespace: "agent-infra",
		release: "agent-infra",
		cluster: { kubeSystemUid: uid },
	},
	p1: {
		environment: "p1",
		namespace: ns,
		release: "agent-infra",
		cluster: { kubeSystemUid: uid },
		productionHosts: ["production.fixture.invalid"],
		images: {
			pullPrefix: registry,
			releasePullPrefix: registry + "/preview/p1",
		},
	},
};
const certificate = {
	ingress: { host, tlsSecret: "p1-tls" },
	publicOrigin: "https://" + host,
	certificates: [
		{
			name: "p1-tls",
			secretName: "p1-tls",
			dnsNames: [host],
			clusterIssuer: issuer,
		},
	],
	previewCertificateBackup: {
		name: "p1-certificate-backup",
		namespace: "agent-infra-preview-control",
	},
};
const kindNames = [
	"ClusterRole",
	"ClusterRoleBinding",
	"MutatingAdmissionPolicy",
	"MutatingAdmissionPolicyBinding",
	"ValidatingAdmissionPolicy",
	"ValidatingAdmissionPolicyBinding",
];
const approvedValues = {
	operations: {
		enabled: true,
		clusterReads: false,
		namespacePrefixedRoleName: true,
	},
	sessionRuntimeScheduling: { enabled: true, manageAdmissionPolicy: false },
	agentWorkloadScheduling: { enabled: true, manageAdmissionPolicy: false },
};

function write(path, data) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), {
		mode: 0o600,
	});
}

function fixture(t, fault = "") {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-preview-assembly-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "public-app");
	const chart = join(app, "deploy/ack/chart");
	mkdirSync(chart, { recursive: true });
	cpSync(new URL("../deploy/ack/chart", import.meta.url), chart, {
		recursive: true,
	});
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-C",
				app,
				"-c",
				"user.name=Synthetic",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
	git("init", "-q");
	git("add", "deploy/ack/chart");
	git("commit", "-qm", "fixture chart");
	const deploymentRoot = join(root, "deployment");
	const put = (name, value) => write(join(deploymentRoot, name), value);
	const slot = structuredClone(lanes.p1);
	const prod = structuredClone(lanes.prod);
	const overlay = structuredClone(certificate);
	const capacity = { storageClassName };
	put(paths[0], prod);
	put(paths[1], slot);
	put(paths[2], overlay);
	put(paths[3], capacity);
	put(paths[4], approvedValues);
	put(paths[5], "{}\n");

	const env = {
		PATH: process.env.PATH,
		AGENT_INFRA_CHART_DIR: chart,
		AGENT_INFRA_PREVIEW_EXECUTOR_SHA: git("rev-parse", "HEAD"),
		KUBECONFIG: "/synthetic-ambient-kubeconfig",
		HELM_KUBEAPISERVER: "https://ambient.invalid",
	};
	const signal = new AbortController();
	const trace = [];
	const chosen = [];
	const applied = [];
	const rendered = new Map();
	const stored = new Map();
	let lostTarget = false;
	const response = (stdout = "", stderr = "", status = 0) => ({
		stdout,
		stderr,
		status,
	});
	const io = {
		signal: signal.signal,
		protectedSource(path, error) {
			chosen.push(path);
			return protectedSource(path, error);
		},
		requireUnchanged() {
			if (lostTarget) {
				lostTarget = false;
				throw Error(secret);
			}
		},
		async delay() {
			trace.push("delay");
		},
		async kubectl(args, body) {
			assert.equal(args[0], "--request-timeout=30s");
			assert.equal(
				args.filter((arg) => arg.startsWith("--request-timeout")).length,
				1,
			);
			const [, operation, resource, name] = args;
			if (operation === "get" && resource === "namespace") {
				trace.push("uid");
				assert.equal(name, "kube-system");
				return response(fault === "wrong-live-uid" ? "wrong" : uid + "\n");
			}
			if (operation === "get") {
				const kind = resource.split(".")[0];
				trace.push("get:" + kind);
				assert.equal(rendered.get(kind).metadata.name, name);
				return response(
					stored.has(kind) ? JSON.stringify(stored.get(kind)) : "",
				);
			}
			if (operation === "apply") {
				const { items } = JSON.parse(body);
				applied.push(items);
				const step =
					items[0].kind === "ValidatingAdmissionPolicy"
						? "admission"
						: items[0].kind === "ClusterRole"
							? "roles"
							: "binding";
				trace.push(step);
				if (fault === "swap-values" && step === "admission") {
					const original = join(deploymentRoot, paths[4]);
					renameSync(original, original + ".previous");
					put(paths[4], approvedValues);
				}
				return response();
			}
			if (resource === "--dry-run=client") {
				const object = parse(body);
				trace.push("render:" + object.kind);
				rendered.set(object.kind, object);
				return response(JSON.stringify(object));
			}
			const object = JSON.parse(body);
			if (resource === "--field-manager=agent-infra-preview-installer") {
				trace.push("create:" + object.kind);
				assert(!stored.has(object.kind));
				stored.set(object.kind, {
					...object,
					metadata: {
						...object.metadata,
						uid: "uid-" + object.kind,
						resourceVersion: "5",
					},
				});
				if (fault === "unknown-platform") throw Error(secret);
				if (fault === "failed-platform") return response(secret, secret, 1);
				if (fault === "cancel-platform") signal.abort(Error(secret));
				if (fault === "target-drift") lostTarget = true;
				if (fault === "capacity-drift")
					put(nameOfCapacity, { storageClassName: "replaced" });
				return response();
			}
			assert.deepEqual(args.slice(1), [
				"create",
				"--dry-run=server",
				"-f",
				"-",
			]);
			const { kind, metadata, spec } = object;
			if (kind === "Service" && spec.type === "ClusterIP") {
				trace.push("clusterIP");
				return response();
			}
			const [step, resourceName, policy, reason] =
				kind === "Namespace"
					? metadata.name === ns
						? [
								"creator",
								"namespaces",
								ns + "-creator",
								"P1_NAMESPACE_CREATOR_REQUIRED",
							]
						: [
								"namespace",
								"namespaces",
								ns + "-deploy-scope",
								"P1_NAMESPACE_SCOPE",
							]
					: kind === "Secret"
						? [
								"receipt",
								"secrets",
								ns + "-resource-scope",
								"P1_ACCEPT_RECEIPT_WRITER",
							]
						: [
								"nodePort",
								"services",
								ns + "-resource-scope",
								"P1_SERVICE_SCOPE",
							];
			trace.push(step);
			const probe = metadata.name ?? "agent-infra-preview-access-probe-8qzw6";
			return response(
				"",
				`The ${resourceName} "${probe}" is invalid: : ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${reason}`,
				1,
			);
		},
	};
	return {
		root,
		selection: { deploymentRoot, env },
		io,
		trace,
		chosen,
		applied,
		stored,
		put,
		slot,
		prod,
		overlay,
		capacity,
	};
}

test("the selected p1 materials reach both policies, five probes, six Helm objects and final grants", async (t) => {
	const h = fixture(t);
	const temporary = process.env.TMPDIR;
	const scratch = join(h.root, "installer-tmp");
	mkdirSync(scratch, { mode: 0o700 });
	process.env.TMPDIR = scratch;
	t.after(() => {
		if (temporary === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = temporary;
	});
	await installPreviewDeployFromDeployment(h.selection, h.io);
	assert.deepEqual(readdirSync(scratch), []);
	assert.deepEqual(
		h.chosen,
		paths.map((path) => join(h.selection.deploymentRoot, path)),
	);
	assert.deepEqual(h.trace.slice(0, 7), [
		"uid",
		"admission",
		"namespace",
		"creator",
		"clusterIP",
		"nodePort",
		"receipt",
	]);
	assert.deepEqual(h.trace.slice(-2), ["roles", "binding"]);
	assert.deepEqual(
		h.trace
			.filter((step) => step.startsWith("create:"))
			.map((step) => step.slice(7))
			.sort(),
		[...kindNames].sort(),
	);
	for (const kind of kindNames) {
		const create = h.trace.indexOf("create:" + kind);
		assert.equal(h.trace[create - 1], "get:" + kind);
		assert.equal(h.trace[create + 1], "get:" + kind);
	}
	const [admission] = h.applied;
	const rendered = JSON.stringify(admission);
	for (const value of [host, registry, issuer, storageClassName])
		assert(rendered.includes(value));
	assert(!rendered.includes("production.fixture.invalid"));
	assert.deepEqual(
		h.applied.slice(1).map((items) => items.map((item) => item.kind)),
		[["ClusterRole", "ClusterRole"], ["ClusterRoleBinding"]],
	);
});

for (const [label, index, change] of [
	[
		"p1 belongs to a different cluster",
		1,
		(h) => {
			h.slot.cluster.kubeSystemUid = "other";
			return h.slot;
		},
	],
	[
		"lane names another slot",
		1,
		(h) => {
			h.slot.namespace = "agent-infra-preview-p2";
			return h.slot;
		},
	],
	[
		"certificate declares a production host",
		1,
		(h) => {
			h.slot.productionHosts.push(host);
			return h.slot;
		},
	],
	[
		"URL differs from the p1 certificate",
		2,
		(h) => {
			h.overlay.publicOrigin = "https://other.invalid";
			return h.overlay;
		},
	],
	[
		"certificate covers another lane",
		2,
		(h) => {
			h.overlay.certificates[0].dnsNames = ["p2.preview.fixture.invalid"];
			return h.overlay;
		},
	],
	[
		"certificate names disagree",
		2,
		(h) => {
			h.overlay.certificates[0].secretName = "another-name";
			return h.overlay;
		},
	],
	[
		"registry prefix is scoped to a different slot",
		1,
		(h) => {
			h.slot.images.releasePullPrefix = registry + "/preview/p2";
			return h.slot;
		},
	],
	[
		"registry is the public publication source",
		1,
		(h) => {
			h.slot.images = { pullPrefix: "ghcr.io/agoraio-extensions/agent-infra" };
			return h.slot;
		},
	],
	["no worker storage class is configured", 3, () => ({})],
	[
		"worker storage class is malformed",
		3,
		() => ({ storageClassName: "not a class" }),
	],
]) {
	test(label + " fails before the first cluster request", async (t) => {
		const h = fixture(t);
		h.put(paths[index], change(h));
		await assert.rejects(
			installPreviewDeployFromDeployment(h.selection, h.io),
			{
				message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID",
			},
		);
		assert.deepEqual(h.trace, []);
	});
}

test("required p1 files and the explicitly approved chart cannot be replaced by symlink or another commit", async (t) => {
	const h = fixture(t);
	const path = join(h.selection.deploymentRoot, paths[2]);
	const renamed = path + ".other";
	renameSync(path, renamed);
	symlinkSync(renamed, path);
	await assert.rejects(installPreviewDeployFromDeployment(h.selection, h.io), {
		message: "RUNNER_PREVIEW_DEPLOY_INSTALLATION_INPUT_INVALID",
	});
	rmSync(path);
	renameSync(renamed, path);
	h.selection.env.AGENT_INFRA_PREVIEW_EXECUTOR_SHA = "a".repeat(40);
	await assert.rejects(installPreviewDeployFromDeployment(h.selection, h.io), {
		message: "RUNNER_PREVIEW_DEPLOY_SOURCE_INVALID",
	});
	assert.deepEqual(h.trace, []);
});

for (const [mode, error] of [
	["wrong-live-uid", "CLUSTER_UID_INVALID"],
	["swap-values", "SOURCE_INVALID"],
	["capacity-drift", "SOURCE_INVALID"],
	["target-drift", "SOURCE_INVALID"],
	["unknown-platform", "PLATFORM_FAILED"],
	["failed-platform", "PLATFORM_FAILED"],
	["cancel-platform", "INTERRUPTED"],
]) {
	test(
		mode + " stops at the failing step without replay or raw diagnostics",
		async (t) => {
			const h = fixture(t, mode);
			await assert.rejects(
				installPreviewDeployFromDeployment(h.selection, h.io),
				{ message: "RUNNER_PREVIEW_DEPLOY_" + error },
			);
			if (mode === "wrong-live-uid") assert.deepEqual(h.trace, ["uid"]);
			else if (mode === "swap-values")
				assert.deepEqual(h.trace, ["uid", "admission"]);
			else {
				assert.equal(
					h.trace.filter((step) => step.startsWith("create:")).length,
					1,
				);
				assert.equal(h.stored.size, 1);
				assert(h.trace.at(-1).startsWith("create:"));
			}
			assert(!h.trace.includes("roles") && !h.trace.includes("binding"));
		},
	);
}

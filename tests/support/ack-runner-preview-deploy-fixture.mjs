import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { protectedSource } from "../../deploy/ack/runners/history-install-client.ts";

export const uid = "fixture-cluster";
const ns = "agent-infra-preview-p1";
export const host = "p1.preview.fixture.invalid";
export const registry = "images.fixture.invalid/agent-infra";
export const storageClassName = "fixture-workload-storage";
export const issuer = "fixture-preview-issuer";
export const secret = "synthetic-private-diagnostic";
const nameOfCapacity = ".secrets/p1/config/worker/session-capacity.json";
export const paths = [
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
export const kindNames = [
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

export function write(path, data) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), {
		mode: 0o600,
	});
}

export function previewDeployFixture(t, fault = "") {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "runner-preview-assembly-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, "public-app");
	const chart = join(app, "deploy/ack/chart");
	mkdirSync(chart, { recursive: true });
	cpSync(new URL("../../deploy/ack/chart", import.meta.url), chart, {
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
		kubectl: (args, body) =>
			previewDeployKubectl(
				{
					fault,
					put,
					deploymentRoot,
					trace,
					applied,
					rendered,
					stored,
					cancel: () => signal.abort(Error(secret)),
					loseTarget: () => {
						lostTarget = true;
					},
				},
				args,
				body,
			),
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

export async function previewDeployKubectl(
	{
		fault,
		put,
		deploymentRoot,
		trace,
		applied,
		rendered,
		stored,
		cancel,
		loseTarget,
	},
	args,
	body,
) {
	const response = (stdout = "", stderr = "", status = 0) => ({
		stdout,
		stderr,
		status,
	});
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
		return response(stored.has(kind) ? JSON.stringify(stored.get(kind)) : "");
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
		if (fault === "cancel-platform") cancel();
		if (fault === "target-drift") loseTarget();
		if (fault === "capacity-drift")
			put(nameOfCapacity, { storageClassName: "replaced" });
		return response();
	}
	assert.deepEqual(args.slice(1), ["create", "--dry-run=server", "-f", "-"]);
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
				: ["nodePort", "services", ns + "-resource-scope", "P1_SERVICE_SCOPE"];
	trace.push(step);
	const probe = metadata.name ?? "agent-infra-preview-access-probe-8qzw6";
	return response(
		"",
		`The ${resourceName} "${probe}" is invalid: : ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${reason}`,
		1,
	);
}

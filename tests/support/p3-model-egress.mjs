import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	p3Application,
	p3Deadline,
} from "../../deploy/ack/preview-p3-sequence.ts";
import { initialRelayBinding } from "../../deploy/ack/template-model-egress.ts";

// The selected App may be staged separately from the dispatch workspace.
export const p3AppSource = resolve(import.meta.dirname, "../..");

// Keep the fixed App scripts separate from the dispatch executor.
// Never fetch from a shallow checkout or silently fall back to HEAD.
export async function fixedP3App(directory) {
	const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
	if (
		spawnSync("git", ["cat-file", "-e", p3Application], { env }).status !== 0
	) {
		assert.equal(
			execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
				encoding: "utf8",
				env,
			}).trim(),
			"true",
		);
		return;
	}
	const app = join(directory, "fixed-app");
	await mkdir(app, { mode: 0o700 });
	execFileSync("tar", ["-xf", "-", "-C", app], {
		input: execFileSync(
			"git",
			[
				"archive",
				p3Application,
				"deploy/ack",
				"deploy/release",
				"package.json",
			],
			{ env, maxBuffer: 16 * 1024 * 1024 },
		),
	});
	for (const dependency of ["packages", "apps", "node_modules"])
		await symlink(join(p3AppSource, dependency), join(app, dependency));
	return app;
}

export const p3Run = {
	GITHUB_RUN_ID: "421",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_SHA: "c".repeat(40),
};
export const addresses = ["192.0.2.10", "2001:db8::1", "192.0.2.11"];
export const resolvers = ["192.0.2.2", "192.0.2.3"];
export const origin = "https://relay.example.test";
export const validationContext = {
	sourceCommit: p3Application,
	namespace: "agent-infra-preview-p3",
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "fixture-installation",
};
export function initialTarget(
	deadline = p3Deadline,
	dnsEgress = resolvers.map((ip) => ({ ip })),
) {
	const target = {
		approvedRelayOrigin: origin,
		modelEgress: addresses.map((ip) => ({ destination: { ip }, port: 443 })),
		dnsEgress,
		validationContext,
	};
	return {
		...target,
		namespace: validationContext.namespace,
		sourceCommit: p3Application,
		initialRelay: {
			...initialRelayBinding(
				target,
				p3Run,
				"a".repeat(64),
				"b".repeat(64),
				deadline,
			),
			pendingAt: deadline - 30_000,
		},
	};
}

// Supply only synthetic deployment inputs. The production writer derives the
// four jobs, order, batch key, measurement ID, runner job and intent itself.
export async function initialPreviewInputs(directory, job, transports = {}) {
	const { candidateReleaseManifests } = await import(
		"./preview-candidate-archive.mjs"
	);
	const {
		namespace,
		sourceCommit,
		validationContext: target,
		initialRelay,
	} = job;
	const ids = ["codex", "claude", "opencode", "pi"];
	const prefix = "registry.example.test/project/agent-infra";
	const releasePullPrefix = prefix + "/preview/p3";
	const bindings = ids.map((templateId, index) => ({
		templateId,
		imageRepository: releasePullPrefix + "/agent-runtime-" + templateId,
		imageDigest: index ? "sha256:" + String(index).repeat(64) : job.imageDigest,
		transport:
			transports[templateId] ??
			(templateId === "claude" ? undefined : job.transport),
	}));
	const save = async (name, value) => {
		const file = join(directory, name);
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600, flag: "wx" },
		);
	};
	await save("synthetic-cluster", {});
	await save("environments/p3/lane.json", {
		namespace,
		environment: "p3",
		release: "agent-infra",
		cluster: { kubeSystemUid: target.clusterUid },
		images: {
			pullPrefix: prefix,
			releasePullPrefix,
			pullSecret: "fixture-pull",
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			repositories: ids.map((id) => "project/agent-infra/agent-runtime-" + id),
		},
	});
	const {
		modelId,
		modelOptionId,
		reasoningLevel,
		configurationRevision,
		runtimeConfigVersion,
	} = job;
	await save("environments/p3/template-preflight.json", {
		schemaVersion: 1,
		attempts: 2,
		approvedRelayOrigin: job.approvedRelayOrigin,
		placement: job.placement,
		templates: Object.fromEntries(
			ids.map((id) => [
				id,
				{
					modelId,
					modelOptionId,
					reasoningLevel,
					configurationRevision,
					runtimeConfigVersion,
				},
			]),
		),
	});
	await save(".secrets/p3/material/installation.json", target);
	await save(
		".secrets/p3/material/relay-key",
		"synthetic-relay-credential-0123456789012345",
	);
	const {
		resourceProfileRef,
		storageSize,
		storageClassName,
		modelEgress,
		dnsEgress,
	} = job;
	await save(".secrets/p3/config/worker/session-capacity.json", {
		schemaVersion: 1,
		resourceProfileRef,
		storageSize,
		storageClassName,
		modelEgress,
		dnsEgress,
		codexSessionExecutor: job.codexSessionExecutor,
		resources: {
			requests: { cpu: "100m", memory: "128Mi" },
			limits: job.expectedResourceLimits,
		},
	});
	const config = (source) => ({
		"configuration.mjs": Buffer.from(source).toString("base64"),
	});
	const templates = bindings.map((modelBinding) => ({
		...modelBinding,
		configurationRevision,
		modelBinding,
	}));
	const worker = {
		kind: "Deployment",
		metadata: { name: "agent-infra-worker", namespace },
		spec: { template: { spec: { containers: [{ name: "platform-worker" }] } } },
	};
	return {
		work: directory,
		slot: { id: "p3", laneRoot: directory, kubeconfig: job.kubeconfig },
		release: {
			source: {
				repository: "AgoraIO-Extensions/agent-infra",
				sha: sourceCommit,
				previewSlot: "p3",
			},
			manifests: candidateReleaseManifests(
				sourceCommit,
				Object.fromEntries(
					bindings.map((row) => [row.templateId, row.imageDigest]),
				),
			),
		},
		chart: {
			manifest: JSON.stringify(worker),
			documents: [worker],
			values: {
				values: {
					configuration: {
						api: config(
							"export const apiInput=" + JSON.stringify({ templates }) + ";",
						),
						worker: config(
							"const templateModelBindings=" + JSON.stringify(bindings) + ";",
						),
					},
				},
			},
		},
		kube([method, resource, name]) {
			assert.equal(method, "get");
			if (resource === "validatingadmissionpolicy") return "";
			assert.equal(resource, "namespace");
			if (name === "kube-system") return target.clusterUid;
			assert.equal(name, namespace);
			return JSON.stringify({
				metadata: {
					name,
					uid: target.namespaceUid,
					labels: {
						"agent-infra.agora.io/environment": "p3",
						"agent-infra.agora.io/bootstrap-id": target.installationId,
					},
				},
			});
		},
		initialRelay,
		initialDeadline: p3Deadline,
	};
}

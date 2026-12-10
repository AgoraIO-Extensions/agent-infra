import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const revision = 30;
const {
	GITHUB_SHA: source,
	ASSEMBLY_TARGET: assemblyTarget,
	RUNNER_TEMP: directory,
} = process.env;
const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const candidateDigest = `sha256:${"1".repeat(64)}`;
const runtimeDigest = `sha256:${"2".repeat(64)}`;
const activeDigest = `sha256:${"3".repeat(64)}`;
const previousDigest = `sha256:${"4".repeat(64)}`;
const appPublication = { run: "9001", attempt: "1", source };
const target = {
	namespace,
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "fixture-installation",
};
const deploymentNames = {
	web: "web",
	api: "platform-api",
	worker: "platform-worker",
	directory: "enterprise-directory-sync",
};
const image = (name, digest = activeDigest) => ({
	name,
	digest,
	source: `${ghcr}/${name}@${digest}`,
});
const images = [
	...Object.values(deploymentNames).map((name) => image(name)),
	image("agent-runtime-codex"),
	image("agent-runtime-host", runtimeDigest),
];
const encode = (value) => Buffer.from(value).toString("base64");
const hash = (value) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
const setupConfig = `if (runtimeDigest!=="${runtimeDigest}") throw Error();`;
const releaseSecret = (version) => `sh.helm.release.v1.${release}.v${version}`;
const metadata = (name, extra = {}) => ({
	name,
	namespace,
	uid: name,
	resourceVersion: "1",
	...extra,
});
const ownership = {
	"agent-infra.agora.io/bootstrap-id": target.installationId,
};
const secret = (name, fields) => ({
	kind: "Secret",
	type: "Opaque",
	metadata: metadata(name),
	data: Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [key, encode(value)]),
	),
});

const deployments = Object.entries(deploymentNames).map(
	([name, container]) => ({
		kind: "Deployment",
		metadata: metadata(`agent-infra-${name}`, {
			annotations: {
				"meta.helm.sh/release-name": release,
				"meta.helm.sh/release-namespace": namespace,
			},
		}),
		spec: {
			template: {
				spec: {
					containers: [
						{
							name: name === "directory" ? "directory" : container,
							image: image(container).source,
						},
					],
				},
			},
		},
	}),
);
const worker = deployments.find(({ metadata }) =>
	metadata.name.endsWith("-worker"),
).spec.template.spec;
Object.assign(worker.containers[0], {
	env: Object.entries({
		AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY: `${ghcr}/agent-runtime-host`,
		AGENT_INFRA_RUNTIME_IMAGE_DIGEST: runtimeDigest,
		AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE: image("agent-runtime-codex").source,
		PLATFORM_WORKER_DEPLOYMENT_MODULE: "file:///app/config/deployment.mjs",
	}).map(([name, value]) => ({ name, value })),
	volumeMounts: [{ name: "config", mountPath: "/app/config", readOnly: true }],
});
worker.volumes = [{ name: "config", secret: { secretName: "worker-config" } }];
const encodedRelease = encode(
	gzipSync(
		JSON.stringify({
			name: release,
			namespace,
			version: revision,
			info: { status: "deployed" },
			config: {
				configuration: { enabled: true },
				images: { runtimeHost: { digest: runtimeDigest } },
				automaticTemplatePublication: { enabled: true },
				isolatedPublicationAdminId: "fixture",
				sigCoreSdkTrialImage: image("agent-runtime-codex").source,
			},
			manifest: deployments.map((item) => JSON.stringify(item)).join("\n---\n"),
		}),
	).toString("base64"),
);

const secretName = "ack4405-maintenance";
const objects = {
	"kube-system": {
		kind: "Namespace",
		metadata: metadata("kube-system", { uid: target.clusterUid }),
	},
	[namespace]: {
		kind: "Namespace",
		metadata: metadata(namespace, {
			uid: target.namespaceUid,
			labels: ownership,
		}),
	},
	[secretName]: secret(secretName, {
		"maintenance.json": JSON.stringify({
			schemaVersion: 1,
			release,
			target,
			app: appPublication,
			codex: appPublication,
			workerConfiguration: { name: "worker-config", sha256: hash(setupConfig) },
			repair: {
				revision,
				helmHistoryRetained: true,
				releaseSha256: hash(encodedRelease),
				previousDigest,
				runtimeHostDigest: runtimeDigest,
			},
		}),
		"codex-recovery-adoption.json": JSON.stringify({
			schemaVersion: 1,
			executorSource: source,
			candidateOperation: "9002/1",
			publicationId: "fixture",
			capacity: { schemaVersion: 1 },
			pvc: { name: "fixture-pvc", uid: "fixture-pvc-uid" },
		}),
		"core-drain.json": "{}",
	}),
	"worker-config": secret("worker-config", {
		"configuration.mjs": setupConfig,
	}),
	[releaseSecret(revision)]: {
		type: "helm.sh/release.v1",
		metadata: metadata(releaseSecret(revision), {
			labels: {
				owner: "helm",
				name: release,
				version: "30",
				status: "deployed",
			},
		}),
		data: { release: encodedRelease },
	},
	"ack4405-codex-candidate-receipt": {
		...secret("ack4405-codex-candidate-receipt", {}),
		metadata: metadata("ack4405-codex-candidate-receipt", {
			labels: ownership,
		}),
	},
	"ack4405-publication-assembly": secret("ack4405-publication-assembly", {
		"assembly.json": JSON.stringify({
			schemaVersion: 1,
			release,
			appSource: "822f676d592daec87c3e6613468d32023e972353",
			baselineRevision: 29,
			releaseSha256:
				"7baaeb3d67845414f5da57b38500a8cddda18855d9fec51eb6b131cf56ddcd6f",
			target: {
				...target,
				installationId:
					assemblyTarget === "mismatch" ? "other" : target.installationId,
			},
		}),
	}),
	...Object.fromEntries(deployments.map((item) => [item.metadata.name, item])),
};

function record(command, args) {
	fs.appendFileSync(
		join(directory, "calls"),
		`${JSON.stringify([command, ...args])}\n`,
	);
}

function kube(args) {
	const verb = args.slice(5);
	record("kubectl", verb);
	const [operation, kind, name, output, format] = verb;
	assert.equal(operation, "get");
	assert.equal(output, "-o");
	if (kind === "secret") {
		if (
			name === releaseSecret(revision) &&
			process.env.FIXTURE_HISTORY === "denied"
		)
			return { status: 1, stderr: "Error from server (Forbidden)\n" };
		if (name === releaseSecret(revision + 1)) {
			if (process.env.FIXTURE_HISTORY === "successor-denied")
				return { status: 1, stderr: "Error from server (Forbidden)\n" };
			if (process.env.FIXTURE_HISTORY === "successor-present")
				return { status: 0, stdout: `secret/${name}\n` };
		}
	}
	if (
		(kind === "secret" &&
			name === releaseSecret(revision + 1) &&
			format === "name") ||
		(kind === "secret" &&
			name === "ack4405-publication-authority" &&
			format === "json")
	) {
		return {
			status: 1,
			stderr: `Error from server (NotFound): secrets "${name}" not found\n`,
		};
	}
	assert.equal(format, "json");
	assert.ok(Object.hasOwn(objects, name));
	if (
		name === "kube-system" &&
		process.env.FIXTURE_QUALIFICATION_INPUT === "malformed"
	)
		return {
			status: 0,
			stdout: "private-marker: synthetic namespace body",
			stderr: "",
		};
	return { status: 0, stdout: JSON.stringify(objects[name]), stderr: "" };
}

childProcess.execFileSync = (command, args) => {
	if (command === "kubectl") {
		const result = kube(args);
		if (result.status !== 0)
			throw Object.assign(new Error("fixture not found"), result);
		return result.stdout;
	}
	record(command, args);
	if (command === "git" && args.at(-1) === "write-tree")
		return `${"e".repeat(40)}\n`;
	if (command === "gh" && args[0] === "api") return JSON.stringify({ source });
	throw new Error("unexpected command");
};
childProcess.spawnSync = (command, args) => {
	if (command === "kubectl") return kube(args);
	record(command, args);
	throw new Error("unexpected command");
};
const { existsSync } = fs;
fs.existsSync = (path) =>
	path === "/etc/agent-infra/kube-ca/ca.crt" || existsSync(path);
syncBuiltinESMExports();

// Fixture answers for the two independent preconditions of recovery. Keep the CLI,
// both dynamically loaded operations and the assembly dependency graph intact.
const publications = {
	[appPublication.run]: { sourceSha: source, images },
	46897568586: {
		sourceSha: "d07e8894b2f382596522ef9e6877326ba3320381",
		images: [image("agent-runtime-codex", candidateDigest)],
	},
};
const fixtureModules = {
	"../release/image-mirror.ts": `
		const publications = ${JSON.stringify(publications)};
		export const validatePublicationRun = (_run, id) => publications[id].sourceSha;
		export const planFromRun = async id => ({ status: "planned", ...publications[id] });
		export const targetReference = () => { throw Error("unexpected mirror"); };
	`,
	"./networkpolicy-enforcement.mjs": `
		export const deriveNetworkPolicyDeploymentConfigV1 = async () => ({ projected: {} });
		export const assertCodexTrialNetworkConfiguration = () => {};
		export const assertCodexTrialNetworkScope = () => {};
	`,
};
registerHooks({
	resolve(specifier, context, next) {
		if (
			context.parentURL?.endsWith("/deploy/ack/isolated-maintenance.ts") &&
			Object.hasOwn(fixtureModules, specifier)
		) {
			return next(
				`data:text/javascript,${encodeURIComponent(fixtureModules[specifier])}`,
				context,
			);
		}
		return next(specifier, context);
	},
});

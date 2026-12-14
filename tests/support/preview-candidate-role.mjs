import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile as readOriginal } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Execute the Pod's actual inspection command against its projected files.
const mount = process.env.FIXTURE_ROLE_MOUNT;
if (process.env.FIXTURE_ROLE_CLOCK) {
	const clock = Number(process.env.FIXTURE_ROLE_CLOCK);
	assert(Number.isSafeInteger(clock) && clock > 0);
	Date.now = () => clock;
}
const spawnRole = spawnSync;
const configuration =
	mount && pathToFileURL(join(mount, "configuration.mjs")).href;
const workloadEntry = new URL(
	"../../apps/platform-worker/dist/deployment.mjs",
	import.meta.url,
);
const absoluteMount = "/var/run/agent-infra/deployment/";
if (mount)
	registerHooks({
		resolve(specifier, context, next) {
			if (specifier === "postgres")
				return {
					url: new URL("#fixture-database", import.meta.url).href,
					shortCircuit: true,
				};
			if (specifier === new URL("./configuration.mjs", workloadEntry).href)
				return next(configuration, context);
			if (
				specifier === "node:fs/promises" &&
				!context.parentURL?.startsWith(import.meta.url)
			)
				return {
					url: new URL("#fixture-mount", import.meta.url).href,
					shortCircuit: true,
				};
			if (
				specifier === "@agent-infra/model-catalog" &&
				(context.parentURL?.includes("[eval") || !context.parentURL)
			)
				return next(
					new URL(
						"../../packages/model-catalog/dist/index.mjs",
						import.meta.url,
					).href,
					context,
				);
			return next(specifier, context);
		},
		load(url, context, next) {
			if (url === new URL("#fixture-database", import.meta.url).href)
				return {
					format: "module",
					shortCircuit: true,
					source: `export { fixturePostgres as default } from ${JSON.stringify(import.meta.url)};`,
				};
			if (url !== new URL("#fixture-mount", import.meta.url).href)
				return next(url, context);
			return {
				format: "module",
				shortCircuit: true,
				source: `export * from 'node:fs/promises'; export { readFile } from ${JSON.stringify(import.meta.url)};`,
			};
		},
	});

export function readFile(path, ...options) {
	const filename = path instanceof URL ? fileURLToPath(path) : path;
	return readOriginal(
		typeof filename === "string" && filename.startsWith(absoluteMount)
			? join(mount, filename.slice(absoluteMount.length))
			: path,
		...options,
	);
}

export function fixturePostgres() {
	const query = async (sql) => {
		assert.match(
			sql.join("?"),
			/from platform\.template_publication_targets t join platform\.template_publications p/u,
		);
		return [];
	};
	query.options = { parsers: {}, serializers: {} };
	return query;
}

export function writeRoleMount(mount, configuration) {
	mkdirSync(mount);
	for (const [name, bytes] of Object.entries(configuration))
		writeFileSync(join(mount, name), Buffer.from(bytes, "base64"), {
			mode: 0o600,
		});
}

export function inspectRoleProcess({
	mount,
	namespace,
	installationUid,
	clock,
	script,
	args,
}) {
	const token = join(mount, "claude-paseo-adoption-token");
	const target = readFileSync(
		join(mount, "claude-paseo-adoption-target"),
		"utf8",
	);
	return spawnRole(
		process.execPath,
		[
			"--import",
			fileURLToPath(import.meta.url),
			"--input-type=module",
			"-e",
			script,
			...args,
		],
		{
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				FIXTURE_ROLE_MOUNT: mount,
				FIXTURE_ROLE_CLOCK: String(clock),
				PLATFORM_API_CONFIGURATION_MODULE: pathToFileURL(
					join(mount, "configuration.mjs"),
				).href,
				PLATFORM_API_DEPLOYMENT_MODULE: new URL(
					"../../apps/platform-api/dist/deployment.mjs",
					import.meta.url,
				).href,
				PLATFORM_WORKER_DEPLOYMENT_MODULE: workloadEntry.href,
				PLATFORM_API_PROXY_TOKEN_FILE: token,
				PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN:
					"http://platform-worker-native-metadata",
				PLATFORM_API_NATIVE_METADATA_WORKER_SERVICE_TOKEN_FILE: token,
				PLATFORM_WORKER_NAMESPACE: namespace,
				PLATFORM_DATABASE_URL:
					"postgresql://fixture:fixture@127.0.0.1:1/platform",
				PLATFORM_API_NATIVE_METADATA_INSTANCE_UID: installationUid,
				PLATFORM_WORKER_CANDIDATE_INSTANCE_UID: installationUid,
				PLATFORM_API_CLAUDE_PASEO_TARGET: target,
				PLATFORM_WORKER_CLAUDE_PASEO_TARGET: target,
			},
			timeout: 25_000,
		},
	);
}

// The API resolver consumes the same policy directory the startup assembly just validated.
const inspectActiveBinding = `
import assert from "node:assert/strict";
import { resolveClaudePaseoCandidateModelBindingV1 } from "@agent-infra/model-catalog";
const [role, actorId, agentId, revision, imageDigest] = process.argv.slice(1);
let candidate;
let directory;
if (role === "api") {
	const deployment = await import(process.env.PLATFORM_API_DEPLOYMENT_MODULE);
	const assembly = deployment.createPlatformApiAssemblyInput();
	assert.equal(assembly.candidateAgentId, agentId);
	assert.equal(typeof assembly.candidateAdmission, "function");
	assert.equal(deployment.readPlatformClaudePaseoCoordinatorV1(), true);
	candidate = deployment.readPlatformClaudePaseoCandidateV1();
	const { apiInput } = await import(process.env.PLATFORM_API_CONFIGURATION_MODULE);
	const context = apiInput.templates.find(template => template.templateId === "claude").validationContext;
	assert.deepEqual(context, {
		sourceCommit: candidate.scope.source, clusterUid: candidate.target.clusterUid, namespace: candidate.scope.namespace,
		namespaceUid: candidate.target.namespaceUid, installationId: candidate.target.installationId,
	});
	directory = apiInput.agentDefaultRelayKeyPolicy.templateBindings;
} else {
	const deployment = await import(process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE);
	const workload = await deployment.createPlatformWorkloadWorkerOptionsV1(AbortSignal.timeout(20_000));
	assert.ok(workload.candidateAdoption);
	assert.ok(workload.candidateDecisionApp);
	candidate = workload.claudePaseoCandidate;
	directory = workload.templateModelBindings;
}
assert.equal(candidate.target.agentId, agentId);
assert.equal(candidate.target.configurationRevision, Number(revision));
const binding = resolveClaudePaseoCandidateModelBindingV1(candidate, directory, {
	agentId, revision: Number(revision), userId: actorId, source: { templateId: "claude", imageDigest },
});
assert.equal(binding.imageDigest, imageDigest);
assert.equal(binding.transport, "paseo-sdk-pod");
console.log(JSON.stringify({ agentId, revision: Number(revision), binding }));
process.exit(0);
`;

export function readActiveRoleBinding({
	mount,
	namespace,
	installationUid,
	clock,
	role,
	actorId,
	target,
}) {
	const probe = inspectRoleProcess({
		mount,
		namespace,
		installationUid,
		clock,
		script: inspectActiveBinding,
		args: [
			role,
			actorId,
			target.agentId,
			String(target.configurationRevision),
			target.imageDigest,
		],
	});
	assert.equal(probe.status, 0, probe.stderr || String(probe.error));
	return JSON.parse(probe.stdout);
}

export function workerConfiguration({ policy, modelBindings, kubeconfig }) {
	const signing = generateKeyPairSync("ed25519");
	const wrapping = generateKeyPairSync("rsa", { modulusLength: 3072 });
	const runtimeAuth = {
		workerId: "worker-a",
		grantKeyId: "fixture-probe",
		grantIssuer: "fixture-platform",
		grantPublicKey: signing.publicKey
			.export({ format: "pem", type: "spki" })
			.toString(),
		serviceTokenSecret: { name: "runtime-transport", key: "token" },
	};
	return `
import { createPrivateKey } from "node:crypto";
export const signing = {
  workerId: "worker-a", keyId: "fixture-probe", issuer: "fixture-platform",
  privateKey: createPrivateKey(${JSON.stringify(signing.privateKey.export({ format: "pem", type: "pkcs8" }).toString())}),
};
export const serviceToken = "synthetic-role-proof";
const templateModelBindings=${JSON.stringify(modelBindings)};
const registry = {
  endpoint: "https://registry.example", imageReferencePrefix: "registry.example",
  policy: { authorize: async () => ({ status: "rejected" }) },
};
export const workloadInput = {
  databaseUrl: "postgresql://fixture:fixture@127.0.0.1:1/platform",
  policy: ${JSON.stringify({ ...policy, runtimeAuth })},
  templateModelBindings, registry,
  kubernetes: { mode: "kubeconfig", path: ${JSON.stringify(kubeconfig)}, context: "fixture", expectedServer: "http://127.0.0.1:1" },
  keyring: { keys: [${JSON.stringify({
		keyVersion: "key-a",
		privateKeyPkcs8DerBase64: wrapping.privateKey
			.export({ format: "der", type: "pkcs8" })
			.toString("base64"),
	})}] },
  modelCatalog: { load: async () => { throw new Error("Unexpected catalog I/O"); } },
  admissionPolicyRef: "fixture-policy", registrySubjectRef: "fixture-worker",
};
`;
}

export const apiConfiguration = `
export const oidc = { issuer: "https://issuer.example.test/", clientId: "fixture", clientSecret: "fixture-only", allowEmailLink: false };
export const directorySnapshot = { endpoint: "https://directory.example.test/snapshot", token: "s".repeat(32), organizationIdForDepartment: d => String(d.id) };
export const publicOrigin = "https://localhost:3001";
export const directorySearch = async () => [];
`;

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFile as readOriginal } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Execute the Pod's actual inspection command against its projected files.
const mount = process.env.FIXTURE_ROLE_MOUNT;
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
export const agentDefaultRelayKeyPolicy = {
  templateBindings: [], relayEndpointId: "fixture-endpoint", relayBaseUrl: "https://relay.example.test/v1"
};
export const personalRelayKeyValidation = {
  profile: "sub2api-key-billing-v1", billingUrl: "https://billing.example.test/v1/sub2api/billing"
};
`;

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const namespace = "agent-infra";
const runtimeSecretName = "agent-infra-evaluation-storage";
const field = "evaluation-storage-runtime-v1";
const runtimeKey = "runtime.json";
const bindingFile = "evaluation-storage-binding";
const runtimeFile = "evaluation-storage-runtime.json";
const maxRuntimeBytes = 1024;
const maxEncodedBytes = 4 * Math.ceil(maxRuntimeBytes / 3);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export type ProductionEvaluationReference = {
	namespace: typeof namespace;
	runtimeSecretName: typeof runtimeSecretName;
	bindingId: string;
	enabled: boolean;
	sha256: string;
};
export type ProductionEvaluationReceipt = ProductionEvaluationReference & { sourceUid: string };

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The protected records have only string/number fields. Reject duplicate members
// before reading any bound value, even when JSON.parse would collapse them.
function flatJson(text: string, fields: number) {
	const value: unknown = JSON.parse(text);
	if (!object(value) || Object.keys(value).length !== fields ||
		[...text.matchAll(/"(?:[^"\\]|\\.)*"\s*:/gu)].length !== fields) throw new Error();
	return value;
}

export function productionEvaluationReference(manifest: unknown): ProductionEvaluationReference | undefined {
	if (!object(manifest) || !Object.hasOwn(manifest, "evaluationStorageInput")) return;
	const value = manifest.evaluationStorageInput;
	if (!object(value) || Object.keys(value).length !== 5 ||
		value.namespace !== namespace || value.runtimeSecretName !== runtimeSecretName ||
		typeof value.bindingId !== "string" || !uuid.test(value.bindingId) ||
		typeof value.enabled !== "boolean" ||
		typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.sha256) ||
		!object(manifest.items) || Object.hasOwn(manifest.items, runtimeSecretName))
		throw new Error("DEPLOY_EVALUATION_REFERENCE_INVALID");
	return { namespace, runtimeSecretName, bindingId: value.bindingId, enabled: value.enabled, sha256: value.sha256 };
}

export const legacyProductionEvaluationMaterial = "DEPLOY_EVALUATION_LEGACY_MATERIAL";

function parseRuntime(bytes: Buffer) {
	if (bytes.length > maxRuntimeBytes) throw new Error();
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	const runtime = flatJson(text, 5);
	if (runtime.schemaVersion !== 1 ||
		typeof runtime.namespace !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(runtime.namespace) ||
		typeof runtime.bindingId !== "string" || !uuid.test(runtime.bindingId) ||
		typeof runtime.accessKeyId !== "string" || !/^eval-[a-f0-9]{32}$/u.test(runtime.accessKeyId) ||
		typeof runtime.secretAccessKey !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(runtime.secretAccessKey) ||
		Buffer.from(runtime.secretAccessKey, "base64url").toString("base64url") !== runtime.secretAccessKey)
		throw new Error();
	return {
		text, namespace: runtime.namespace, bindingId: runtime.bindingId,
		accessKeyId: runtime.accessKeyId, secretAccessKey: runtime.secretAccessKey,
	};
}

export function isLegacyProductionEvaluationRuntime(name: string, encoded: unknown) {
	if (name === runtimeSecretName) return true;
	if (typeof encoded !== "string" || !encoded || encoded.length > maxEncodedBytes) return false;
	try {
		parseRuntime(Buffer.from(encoded, "base64"));
		return true;
	} catch {
		return false;
	}
}

function hasUnapprovedEvaluationValues(values: Record<string, unknown>) {
	const evaluation = values.evaluationStorage;
	if (evaluation !== undefined && (!object(evaluation) ||
		Object.entries(evaluation).some(([key, value]) => key !== "enabled" || value !== false))) return true;
	const items = object(values.chartSecrets) && values.chartSecrets.items;
	const roles = object(values.configuration) ? [values.configuration.api, values.configuration.worker] : [];
	return (object(items) && Object.entries(items).some(([name, item]) =>
		isLegacyProductionEvaluationRuntime(name, object(item) && object(item.data) && item.data[runtimeKey]))) ||
		roles.some(role => object(role) && (Object.hasOwn(role, bindingFile) || Object.hasOwn(role, runtimeFile)));
}

/** The generated values are the only Helm layer allowed to supply a production Eval binding. */
export function requireProductionEvaluationEnvironmentValues(root: string) {
	try {
		const { parseDocument }: typeof import("yaml") = createRequire(import.meta.url)("yaml");
		for (const file of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) {
			const doc = parseDocument(readFileSync(join(root, file), "utf8"), { version: "1.1", merge: true, logLevel: "silent" });
			if (doc.errors.length) throw new Error();
			const values: unknown = doc.toJS();
			if (values === null) continue;
			if (!object(values) || hasUnapprovedEvaluationValues(values)) throw new Error();
		}
	} catch {
		throw new Error("DEPLOY_EVALUATION_ENVIRONMENT_INVALID");
	}
}

function verifyInput(reference: ProductionEvaluationReference, encoded: string) {
	if (!encoded) throw new Error("DEPLOY_EVALUATION_INPUT_MISSING");
	try {
		if (encoded.length > maxEncodedBytes) throw new Error();
		const bytes = Buffer.from(encoded, "base64");
		if (bytes.toString("base64") !== encoded || digest(bytes) !== reference.sha256) throw new Error();
		const material = parseRuntime(bytes);
		if (material.namespace !== reference.namespace || material.bindingId !== reference.bindingId) throw new Error();
		return { runtime: encoded, sensitive: [encoded, material.text, material.accessKeyId, material.secretAccessKey] };
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_INVALID");
	}
}

type Kubectl = (args: string[], maxBuffer: number) => string;

export function readProductionEvaluationInput(reference: ProductionEvaluationReference, kubectl: Kubectl) {
	let output: string;
	try {
		// Kubernetes grants GET on the existing object. JSONPath only limits the
		// output passed to the executor.
		output = kubectl([
			"--request-timeout=30s", "-n", "agent-infra-deployer", "get", "secret", "production-deployer",
			"-o", `jsonpath={.metadata.uid}{"\\n"}{.data.${field}}`,
		], maxEncodedBytes + 37);
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_UNAVAILABLE");
	}
	const [sourceUid, encoded, ...extra] = output.split("\n");
	if (encoded === undefined || extra.length || !sourceUid || !uuid.test(sourceUid))
		throw new Error("DEPLOY_EVALUATION_SOURCE_INVALID");
	return { ...verifyInput(reference, encoded), receipt: { ...reference, sourceUid } };
}

function readExecutorInput() {
	try {
		const buffer = Buffer.alloc(maxEncodedBytes + 1);
		let length = 0;
		while (length < buffer.length) {
			const count = readSync(0, buffer, length, buffer.length - length, null);
			if (!count) break;
			length += count;
		}
		return buffer.subarray(0, length).toString("utf8");
	} catch {
		throw new Error("DEPLOY_EVALUATION_INPUT_UNAVAILABLE");
	}
}

type RenderValues = {
	evaluationStorage?: { enabled: boolean; bindingId: string; runtimeSecretName: string };
	chartSecrets: { items: Record<string, { type?: string; keep?: boolean; data: Record<string, string> }> };
	configuration: { api: Record<string, string>; worker: Record<string, string> };
};

/** Called by the protected deployment and workload admission values renderer. */
export function renderProductionEvaluationStorage(values: RenderValues, manifest: unknown, laneNamespace: string,
	source: { executorStdin: true } | { kubeconfig: string }) {
	if (hasUnapprovedEvaluationValues(values)) throw new Error(legacyProductionEvaluationMaterial);
	const reference = productionEvaluationReference(manifest);
	if (!reference) return;
	if (laneNamespace !== namespace) throw new Error("DEPLOY_EVALUATION_REFERENCE_INVALID");

	const { runtime } = "executorStdin" in source ? verifyInput(reference, readExecutorInput()) :
		readProductionEvaluationInput(reference, (args, maxBuffer) => {
			const result = spawnSync("kubectl", ["--kubeconfig", source.kubeconfig, ...args], {
				encoding: "utf8", timeout: 35_000, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
			});
			if (result.status !== 0 || result.error) throw new Error();
			return result.stdout;
		});
	values.evaluationStorage = { enabled: reference.enabled, bindingId: reference.bindingId, runtimeSecretName };
	values.chartSecrets.items[runtimeSecretName] = { type: "Opaque", keep: true, data: { [runtimeKey]: runtime } };
	if (reference.enabled) {
		for (const role of [values.configuration.api, values.configuration.worker]) {
			role[bindingFile] = Buffer.from(reference.bindingId).toString("base64");
			role[runtimeFile] = runtime;
		}
	}
}

export function requireStagedProductionEvaluation(input: ReturnType<typeof readProductionEvaluationInput>, deployed: Partial<RenderValues> | undefined) {
	if (!input.receipt.enabled) return;
	const staged = deployed?.chartSecrets?.items?.[runtimeSecretName];
	if (deployed?.evaluationStorage?.bindingId !== input.receipt.bindingId ||
		deployed.evaluationStorage.runtimeSecretName !== runtimeSecretName || staged?.type !== "Opaque" ||
		staged.keep !== true || Object.keys(staged.data ?? {}).length !== 1 || staged.data[runtimeKey] !== input.runtime)
		throw new Error("DEPLOY_EVALUATION_STAGING_MISMATCH");
}

function productionEvalRenderedSecrets(manifest: string, releaseNamespace: string) {
	const { parseAllDocuments }: typeof import("yaml") = createRequire(import.meta.url)("yaml");
	return parseAllDocuments(manifest, { logLevel: "silent" }).flatMap(doc => {
		if (doc.errors.length) throw new Error();
		const resource = doc.toJS();
		return resource?.kind === "Secret" && (resource.metadata?.namespace ?? releaseNamespace) === namespace ? [resource] : [];
	});
}

/** Preserve the private Helm consumer's manifest and redact the executor's evidence copy. */
export function redactProductionEvaluationManifest(manifest: string, releaseNamespace: string) {
	try {
		for (const secret of productionEvalRenderedSecrets(manifest, releaseNamespace)) {
			const runtime = secret.data?.[secret.metadata.name === runtimeSecretName ? runtimeKey : runtimeFile];
			if (typeof runtime === "string" && runtime) manifest = manifest.replaceAll(runtime, "[redacted]");
		}
		return manifest;
	} catch {
		throw new Error("DEPLOY_EVALUATION_RENDER_INVALID");
	}
}

export function requireProductionEvaluationRender(input: ReturnType<typeof readProductionEvaluationInput>, manifest: string, releaseNamespace: string) {
	try {
		const secrets = productionEvalRenderedSecrets(manifest, releaseNamespace);
		const staged = secrets.filter(secret => secret.metadata.name === runtimeSecretName);
		if (staged.length !== 1 || staged[0].type !== "Opaque" || staged[0].metadata.annotations?.["helm.sh/resource-policy"] !== "keep" ||
			Object.keys(staged[0].data).length !== 1 || staged[0].data[runtimeKey] !== input.runtime) throw new Error();
		const roles = secrets.filter(secret => Object.hasOwn(secret.data ?? {}, runtimeFile) || Object.hasOwn(secret.data ?? {}, bindingFile));
		if (!input.receipt.enabled && roles.length !== 0) throw new Error();
		if (input.receipt.enabled && (roles.length !== 2 || !["platform-api", "platform-worker"].every(role =>
			roles.some(secret => secret.metadata.labels?.["app.kubernetes.io/component"] === role &&
				secret.data[bindingFile] === Buffer.from(input.receipt.bindingId).toString("base64") &&
				secret.data[runtimeFile] === input.runtime)))) throw new Error();
	} catch {
		throw new Error("DEPLOY_EVALUATION_RENDER_INVALID");
	}
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { selectDeploymentReleaseInputs } from "./deployment-release-inputs.ts";
import { resolveProductionPreflightSource, verifyProductionPreflightApp } from "./production-preflight-source.ts";
import type { validateStandardTemplateRegistryDeploymentV1 } from "./standard-template-registry-preflight.ts";

type Gate = typeof validateStandardTemplateRegistryDeploymentV1;
type Inputs = Omit<Parameters<Gate>[0], "documents" | "namespace"> & { lane: { namespace: string; source: { sha: string } } };

const failure = {
	status: "failed", failureCode: "STANDARD_TEMPLATE_REGISTRY_INPUT_INVALID", consumer: "shared", businessVerified: false,
} as const;
const consumers = new Set(["shared", "api", "worker", "secret-isolation"]);
const environmentName = /^[a-z][a-z0-9-]{0,30}$/u;
const importFile = <T>(path: string): Promise<T> => import(pathToFileURL(path).href);

function readManifest(file: string, packageFile: string) {
	const before = lstatSync(file, { bigint: true });
	assert(before.isFile());
	const { parseAllDocuments }: typeof import("yaml") = createRequire(packageFile)("yaml");
	const documents = parseAllDocuments(readFileSync(file, "utf8"), { logLevel: "silent" }).map(document => {
		assert(document.errors.length === 0);
		return document.toJSON();
	}).filter(Boolean);
	const confirm = () => {
		const entry = lstatSync(file, { bigint: true });
		assert(entry.isFile() && entry.dev === before.dev && entry.ino === before.ino &&
			entry.ctimeNs === before.ctimeNs && entry.size === before.size);
	};
	confirm();
	return { documents, confirm };
}

/** Run the protected dispatch's gate against the complete selected App render. */
export async function productionTemplateRegistryGate(root: string, env: string, rendered: string, kubeconfig?: string) {
	assert(isAbsolute(root) && environmentName.test(env) && rendered);
	root = realpathSync(root);
	const deployment = selectDeploymentReleaseInputs({
		root, environment: env, publishedPrefix: "ghcr.io/agoraio-extensions/agent-infra", allowLegacy: true,
	});
	const lane = deployment.environmentLane();
	const manifest = lane.standardTemplateRegistry === undefined ? undefined : deployment.releaseManifest("templates-amd64");
	const { registryAdmissionInputs } = await importFile<{ registryAdmissionInputs(root: string, env: string): Inputs | undefined }>(
		join(root, "scripts/standard-template-registry-gate.mjs"));
	deployment.confirm();
	const input = registryAdmissionInputs(root, env);
	deployment.confirm();
	if (!input) return { status: "skipped", reason: "standard-template Registry not configured" } as const;

	const sourceSha = input.lane.source.sha;
	const namespace = input.lane.namespace;
	assert(sourceSha === lane.source.sha && namespace === lane.namespace && manifest);
	for (const [id, image] of Object.entries(manifest.images))
		assert(input.currentTemplates[id]?.digest === image.digest);
	const path = resolveProductionPreflightSource();
	const { worktree, toolsSha } = deployment.deploymentTools();
	const app = verifyProductionPreflightApp(worktree, toolsSha);
	const { documents, confirm: confirmManifest } = readManifest(rendered, app);
	const confirm = () => { deployment.confirm(); confirmManifest(); };
	confirm();
	const { name, key } = input.binding.credentialsSecretRef;
	assert(/^[a-z0-9][a-z0-9.-]*$/u.test(name) && typeof key === "string" && key.length > 0);

	if (!documents.some(document => document.kind === "Secret" && document.metadata?.name === name)) {
		assert(kubeconfig && !/[\r\n\0]/u.test(kubeconfig));
		const keys = execFileSync("kubectl", ["--kubeconfig", kubeconfig, "-n", namespace, "get", "secret", name,
			"-o", 'go-template={{range $key, $value := .data}}{{println $key}}{{end}}'], {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000,
		}).trim().split("\n");
		assert(keys.includes(key));
		documents.push({ kind: "Secret", metadata: { name }, data: { [key]: "" } });
	}

	confirm();
	assert(resolveProductionPreflightSource() === path);
	const { validateStandardTemplateRegistryDeploymentV1: validate } =
		await importFile<{ validateStandardTemplateRegistryDeploymentV1: Gate }>(path);
	assert(typeof validate === "function");
	confirm();
	const receipt = validate({ ...input, documents, namespace });
	confirm();
	if (receipt.status === "passed") {
		assert(Number.isSafeInteger(receipt.templateBindings) && receipt.templateBindings >= 0);
		return { status: "passed", templateBindings: receipt.templateBindings, businessVerified: false, sourceSha } as const;
	}
	assert(receipt.status === "failed" && receipt.failureCode === "STANDARD_TEMPLATE_REGISTRY_BINDING_INVALID" && consumers.has(receipt.consumer));
	return { status: "failed", failureCode: receipt.failureCode, consumer: receipt.consumer, businessVerified: false, sourceSha } as const;
}

export async function productionTemplateRegistryCommand(argv: string[]) {
	try {
		const { positionals, values } = parseArgs({
			args: argv, allowPositionals: true, options: { "deployment-root": { type: "string", multiple: true } },
		});
		const roots = values["deployment-root"] ?? [];
		const [env, rendered, kubeconfig] = positionals;
		assert(roots.length === 1 && (positionals.length === 2 || positionals.length === 3) && env && rendered);
		const receipt = await productionTemplateRegistryGate(roots[0]!, env, rendered, kubeconfig);
		process.stdout.write(JSON.stringify(receipt) + "\n");
		return receipt.status === "failed" ? 1 : 0;
	} catch {
		process.stdout.write(JSON.stringify(failure) + "\n");
		return 1;
	}
}

if (import.meta.main) process.exitCode = await productionTemplateRegistryCommand(process.argv.slice(2));

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { planFromRun, validatePublicationRun } from "../release/image-mirror.ts";
import { configurationMount } from "./configuration-source-preflight.ts";
import { oidcKubeconfig } from "./github-oidc-credential.ts";
import { decodeHelmRelease } from "./copy-helm-history.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const inputSecret = "ack4405-maintenance";
const workflowRef = repository + "/.github/workflows/maintain-ack-4405.yml@refs/heads/main";
const ca = "/etc/agent-infra/kube-ca/ca.crt";
const ghcr = "ghcr.io/agoraio-extensions/agent-infra";
const mirror = "hub.agoralab.co/server/eep/agent-infra";
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const numberPattern = /^[1-9][0-9]*$/u;
const runtimeDigestEnv = "AGENT_INFRA_RUNTIME_IMAGE_DIGEST";
const runtimeRepositoryEnv = "AGENT_INFRA_RUNTIME_IMAGE_REPOSITORY";
const codexImageEnv = "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE";
const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("../..", import.meta.url));
const deployments = {
	web: ["agent-infra-web", "web"],
	"platform-api": ["agent-infra-api", "platform-api"],
	"platform-worker": ["agent-infra-worker", "platform-worker"],
	"enterprise-directory-sync": ["agent-infra-directory", "directory"],
} as const;

type Publication = { run: string; attempt: string; source: string };
type Target = { namespace: string; namespaceUid: string; clusterUid: string; installationId: string };
type Inputs = {
	schemaVersion: 1;
	release: string;
	target: Target;
	app: Publication;
	codex: Publication;
	workerConfiguration: { name: string; sha256: string };
	repair: {
		revision: number;
		releaseSha256: string;
		previousDigest: string;
		runtimeHostDigest: string;
	};
};
type Image = { name: string; digest: string; source: string };
type RecordValue = Record<string, any>;
type ReadKubernetes = (...args: string[]) => RecordValue;

class MaintenanceError extends Error {}
function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new MaintenanceError("ACK_4405_" + code);
}

export function assertMaintenanceSource(env: NodeJS.ProcessEnv) {
	requireValue(
		env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true" &&
		env.GITHUB_WORKFLOW_REF === workflowRef && sourcePattern.test(env.GITHUB_SHA ?? ""),
		"UNTRUSTED_SOURCE",
	);
}

function sha256(bytes: string | Buffer) {
	return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function command(file: string, args: string[], options: {
	input?: string; env?: NodeJS.ProcessEnv; timeout?: number; cwd?: string;
} = {}) {
	// Child stderr and exceptions can include Helm values, credential paths or response bodies.
	return execFileSync(file, args, {
		encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
		...options, timeout: options.timeout ?? 90_000,
	});
}

function documents(manifest: string): RecordValue[] {
	return parseAllDocuments(manifest).map((document) => {
		requireValue(document.errors.length === 0, "MANIFEST_INVALID");
		return document.toJSON();
	}).filter(Boolean);
}

function deployment(manifest: RecordValue[], name: string) {
	const matches = manifest.filter((entry) => entry.kind === "Deployment" && entry.metadata?.name === name);
	requireValue(matches.length === 1, "MANIFEST_INVALID");
	return matches[0]!;
}

function container(resource: RecordValue, name: string) {
	const containers = resource.spec?.template?.spec?.containers?.filter((item: RecordValue) => item.name === name);
	requireValue(containers?.length === 1, "DEPLOYMENT_BINDING");
	return containers[0] as RecordValue;
}

function variable(worker: RecordValue, name: string) {
	const values = worker.env?.filter((item: RecordValue) => item.name === name);
	requireValue(!worker.envFrom?.length && values?.length === 1 && typeof values[0].value === "string" && !values[0].valueFrom, "DEPLOYMENT_BINDING");
	return values[0] as { value: string };
}

export function assertSingleFieldRender(current: string, proposed: string, oldDigest: string, newDigest: string) {
	const before = documents(current);
	const worker = container(deployment(before, "agent-infra-worker"), "platform-worker");
	const binding = variable(worker, runtimeDigestEnv);
	requireValue(binding.value === oldDigest, "STALE_REPAIR");
	binding.value = newDigest;
	requireValue(isDeepStrictEqual(before, documents(proposed)), "RENDER_DRIFT");
}

function parseInputs(bytes: Buffer): Inputs {
	const value = JSON.parse(bytes.toString("utf8"));
	const validPublication = (publication: Publication) => publication &&
		numberPattern.test(publication.run) && numberPattern.test(publication.attempt) && sourcePattern.test(publication.source);
	requireValue(value?.schemaVersion === 1 && value.release === release && value.target?.namespace === namespace &&
		validPublication(value.app) && validPublication(value.codex) &&
		/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(value.workerConfiguration?.name) &&
		digestPattern.test(value.workerConfiguration?.sha256) &&
		Number.isSafeInteger(value.repair?.revision) && value.repair.revision > 0 &&
		[value.repair?.releaseSha256, value.repair?.previousDigest, value.repair?.runtimeHostDigest].every((v) => digestPattern.test(v)) &&
		value.repair.previousDigest !== value.repair.runtimeHostDigest, "INPUT_INVALID");
	return value;
}

async function officialPublication(reference: Publication, directory: string) {
	try {
		const api = (path: string, paginate = false) => JSON.parse(command("gh", [
			"api", ...(paginate ? ["--paginate", "--slurp"] : []), "repos/" + repository + "/" + path,
		]));
		const run = api(`actions/runs/${reference.run}/attempts/${reference.attempt}`);
		requireValue(validatePublicationRun(run, reference.run, reference.attempt) === reference.source, "PUBLICATION_MISMATCH");
		const plan = await planFromRun(reference.run, reference.attempt, api, async (name, file) => {
			const destination = join(directory, name);
			command("gh", ["run", "download", reference.run, "--repo", repository, "--name", name, "--dir", destination]);
			return readFileSync(join(destination, file), "utf8");
		});
		requireValue(plan.status === "planned" && plan.sourceSha === reference.source, "PUBLICATION_MISMATCH");
		return new Map(plan.images.map((image) => [image.name, image]));
	} catch {
		throw new MaintenanceError("ACK_4405_PUBLICATION_MISMATCH");
	}
}

export function assertMaintenanceImages(inputs: Inputs, app: Map<string, Image>, codex: Map<string, Image>, manifest: RecordValue[], live: RecordValue[]) {
	for (const [imageName, [deploymentName, containerName]] of Object.entries(deployments)) {
		const image = app.get(imageName);
		const declared = container(deployment(manifest, deploymentName), containerName).image;
		requireValue(image && (declared === image.source || declared === `${mirror}/${imageName}@${image.digest}`) &&
			container(deployment(live, deploymentName), containerName).image === declared, "APP_IMAGE_MISMATCH");
	}
	const worker = container(deployment(manifest, "agent-infra-worker"), "platform-worker");
	const running = container(deployment(live, "agent-infra-worker"), "platform-worker");
	const runtime = app.get("agent-runtime-host");
	const runtimeDigest = variable(worker, runtimeDigestEnv).value;
	const runtimeRepository = variable(worker, runtimeRepositoryEnv).value;
	const codexImage = codex.get("agent-runtime-codex");
	requireValue(runtime?.digest === inputs.repair.runtimeHostDigest &&
		runtime.source === `${runtimeRepository}@${runtime.digest}` &&
		variable(running, runtimeRepositoryEnv).value === runtimeRepository &&
		variable(running, runtimeDigestEnv).value === runtimeDigest, "RUNTIME_IMAGE_MISMATCH");
	requireValue(codexImage && variable(worker, codexImageEnv).value === codexImage.source &&
		variable(running, codexImageEnv).value === codexImage.source, "CODEX_IMAGE_MISMATCH");
	return { worker, runtimeDigest, codexImage };
}

export function writeStoredChart(chart: RecordValue, directory: string) {
	requireValue(chart?.metadata?.name === "agent-infra-ack" && chart.metadata.apiVersion === "v2" &&
		!chart.metadata.dependencies?.length && !chart.dependencies?.length && !chart.lock &&
		chart.values && Array.isArray(chart.templates) && Array.isArray(chart.files), "ORIGINAL_CHART_INVALID");
	const write = (name: string, contents: string | Buffer) => {
		const path = join(directory, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, contents, { mode: 0o600, flag: "wx" });
	};
	write("Chart.yaml", JSON.stringify(chart.metadata));
	write("values.yaml", JSON.stringify(chart.values));
	if (chart.schema) write("values.schema.json", Buffer.from(chart.schema, "base64"));
	for (const file of [...chart.templates, ...chart.files]) {
		requireValue(typeof file.name === "string" && /^(?:templates|files)\/(?:[\w-]+\/)*[\w.-]+$/u.test(file.name) &&
			!file.name.split("/").some((segment: string) => segment === "." || segment === "..") &&
			typeof file.data === "string", "ORIGINAL_CHART_INVALID");
		write(file.name, Buffer.from(file.data, "base64"));
	}
}

function resourceStamp(resource: RecordValue) {
	const meta = resource.metadata;
	requireValue(meta?.uid && meta.resourceVersion && !meta.deletionTimestamp, "RESOURCE_IDENTITY");
	return [meta.uid, meta.resourceVersion];
}

export function assertTarget(target: Target, sourceCommit: string, cluster: RecordValue, installed: RecordValue) {
	const labels = installed.metadata?.labels;
	requireValue(target.namespace === namespace && installed.metadata?.name === namespace &&
		typeof target.namespaceUid === "string" && target.namespaceUid !== "" && target.namespaceUid === installed.metadata.uid &&
		typeof target.clusterUid === "string" && target.clusterUid !== "" && target.clusterUid === cluster.metadata?.uid &&
		typeof target.installationId === "string" && target.installationId !== "" &&
		target.installationId === labels?.["agent-infra.agora.io/bootstrap-id"] &&
		!cluster.metadata.deletionTimestamp && !installed.metadata.deletionTimestamp, "TARGET_MISMATCH");
	return { namespace, namespaceUid: target.namespaceUid, clusterUid: target.clusterUid, installationId: target.installationId, sourceCommit };
}

function readInstallation(inputs: Inputs, get: ReadKubernetes, helm: (args: string[]) => string, app: Map<string, Image>, codex: Map<string, Image>) {
	const cluster = get("namespace", "kube-system");
	const installed = get("namespace", namespace);
	const target = assertTarget(inputs.target, inputs.codex.source, cluster, installed);
	const history = JSON.parse(helm(["history", release, "--max", "1", "-o", "json"]));
	const revision = Number(history?.[0]?.revision);
	requireValue(history?.length === 1 && history[0].status === "deployed" && Number.isSafeInteger(revision) && revision > 0, "RELEASE_UNSETTLED");
	const stored = get("secret", `sh.helm.release.v1.${release}.v${revision}`);
	requireValue(stored.type === "helm.sh/release.v1" && stored.metadata?.namespace === namespace &&
		stored.metadata?.labels?.name === release && stored.metadata.labels.status === "deployed", "RELEASE_OWNER");
	const values = helm(["get", "values", release, "--revision", String(revision), "-o", "json"]);
	const manifest = helm(["get", "manifest", release, "--revision", String(revision)]);
	const encoded = stored.data?.release;
	requireValue(typeof encoded === "string" && encoded.length > 0, "RELEASE_OWNER");
	const storedRelease = decodeHelmRelease(encoded);
	requireValue(storedRelease?.name === release && storedRelease.namespace === namespace && storedRelease.version === revision &&
		storedRelease.info?.status === "deployed" && storedRelease.manifest.trim() === manifest.trim(), "RELEASE_OWNER");
	const releaseSha256 = sha256(encoded);
	const declared = documents(manifest);
	const live = Object.values(deployments).map(([name]) => get("deployment", name));
	for (const resource of live) {
		const meta = resource.metadata;
		requireValue(meta.namespace === namespace && meta.annotations?.["meta.helm.sh/release-name"] === release &&
			meta.annotations?.["meta.helm.sh/release-namespace"] === namespace, "RELEASE_OWNER");
	}
	const binding = assertMaintenanceImages(inputs, app, codex, declared, live);
	requireValue(JSON.parse(values).images?.runtimeHost?.digest === binding.runtimeDigest, "RUNTIME_IMAGE_MISMATCH");
	const worker = deployment(live, "agent-infra-worker");
	const workerSpec = worker.spec.template.spec;
	const source = configurationMount(workerSpec, "worker");
	requireValue(source.name === inputs.workerConfiguration.name &&
		isDeepStrictEqual(source, configurationMount(deployment(declared, "agent-infra-worker").spec.template.spec, "worker")), "CONFIGURATION_BINDING");
	const secret = get("secret", source.name);
	requireValue(secret.metadata?.namespace === namespace && secret.metadata.name === source.name, "CONFIGURATION_BINDING");
	const configuration = secretBytes(secret, "configuration.mjs");
	requireValue(sha256(configuration) === inputs.workerConfiguration.sha256 &&
		configuration.includes(`runtimeDigest!=="${inputs.repair.runtimeHostDigest}"`), "CONFIGURATION_BINDING");
	return {
		target, revision, releaseSha256, manifest, chart: storedRelease.chart, liveWorker: worker, ...binding,
		stamp: JSON.stringify([revision, releaseSha256, ...[cluster, installed, stored, ...live, secret].map(resourceStamp)]),
	};
}

function secretBytes(secret: RecordValue, key: string) {
	const value = secret.data?.[key];
	requireValue(typeof value === "string" && value.length > 0, "PRIVATE_INPUT_UNAVAILABLE");
	return Buffer.from(value, "base64");
}

function safeReceipt(env: NodeJS.ProcessEnv, selected: string, input: Inputs, state: ReturnType<typeof readInstallation>, qualification?: { modelOperationCount: number; durationMs: number }) {
	const replicas = state.liveWorker.spec.replicas ?? 1;
	const status = state.liveWorker.status;
	const workerReady = replicas > 0 && status?.observedGeneration === state.liveWorker.metadata.generation &&
		status.readyReplicas === replicas && status.updatedReplicas === replicas && status.availableReplicas === replicas;
	console.log(JSON.stringify({
		kind: "ack-4405-maintenance", command: selected, namespace, namespaceUid: state.target.namespaceUid, release,
		run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, executorSource: env.GITHUB_SHA,
		appSource: input.app.source, codexSource: input.codex.source, codexDigest: state.codexImage.digest,
		revision: state.revision, releaseSha256: state.releaseSha256, runtimeHostDigest: state.runtimeDigest,
		workerConfigurationSha256: input.workerConfiguration.sha256, workerReady,
		templateQualified: qualification !== undefined, qualification,
		networkDataplaneVerified: false, businessVerified: false,
	}));
}

async function execute(env: NodeJS.ProcessEnv) {
	assertMaintenanceSource(env);
	const selected = env.ACK_4405_COMMAND ?? "";
	requireValue(["status", "repair-runtime-host", "qualify-codex"].includes(selected), "COMMAND_INVALID");
	requireValue(/^[\w.:-]{1,128}$/u.test(env.KUBERNETES_OIDC_AUDIENCE ?? "") && existsSync(ca) && env.RUNNER_TEMP, "EXECUTOR_CONFIGURATION");
	const directory = mkdtempSync(join(env.RUNNER_TEMP, "ack-4405-"));
	const privateFile = (name: string, contents: string | Buffer) => {
		const path = join(directory, name);
		writeFileSync(path, contents, { mode: 0o600, flag: "wx" });
		return path;
	};
	try {
		const kubeconfig = privateFile("kubeconfig", oidcKubeconfig(
			env.KUBERNETES_OIDC_AUDIENCE!, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)), ca,
		));
		const kube = (args: string[], timeout?: number) => command("kubectl", [
			"--kubeconfig", kubeconfig, "--namespace", namespace, "--request-timeout=30s", ...args,
		], { timeout });
		const get = (...args: string[]) => JSON.parse(kube(["get", ...args, "-o", "json"]));
		const helm = (args: string[], timeout?: number) => command("helm", ["--kubeconfig", kubeconfig, "--namespace", namespace, ...args], {
			timeout, env: { ...env, HELM_DRIVER: "secret" },
		});
		const secret = get("secret", inputSecret);
		requireValue(secret.metadata?.namespace === namespace && secret.metadata.name === inputSecret, "PRIVATE_INPUT_UNAVAILABLE");
		const inputs = parseInputs(secretBytes(secret, "maintenance.json"));
		assertTarget(inputs.target, inputs.codex.source, get("namespace", "kube-system"), get("namespace", namespace));
		const app = await officialPublication(inputs.app, directory);
		const codex = isDeepStrictEqual(inputs.app, inputs.codex) ? app : await officialPublication(inputs.codex, directory);
		const read = () => readInstallation(inputs, get, helm, app, codex);
		const initial = read();
		const assertCurrent = () => {
			requireValue(read().stamp === initial.stamp &&
				isDeepStrictEqual(resourceStamp(get("secret", inputSecret)), resourceStamp(secret)), "RESOURCE_CHANGED");
		};
		if (selected === "status") {
			safeReceipt(env, selected, inputs, initial);
			return;
		}
		if (selected === "repair-runtime-host") {
			const repair = inputs.repair;
			requireValue(initial.revision === repair.revision && initial.releaseSha256 === repair.releaseSha256 &&
				initial.runtimeDigest === repair.previousDigest, "STALE_REPAIR");
			const chart = join(directory, "original-chart");
			writeStoredChart(initial.chart, chart);
			// Helm selects the base release before invoking this guard. The same guard
			// checks the actual server-side render again on both dry-run and apply.
			const guard = privateFile("post-renderer", '#!/usr/bin/env bash\nexec "$ACK_4405_NODE" "$ACK_4405_SCRIPT"\n');
			const guardInput = privateFile("guard.json", JSON.stringify({
				kubeconfig, stamp: initial.stamp, inputStamp: resourceStamp(secret), inputs, app: [...app], codex: [...codex],
			}));
			chmodSync(guard, 0o700);
			const upgrade = (extra: string[], timeout: number) => command("helm", [
				"--kubeconfig", kubeconfig, "--namespace", namespace, "upgrade", release, chart,
				"--reuse-values", "--set-string", `images.runtimeHost.digest=${repair.runtimeHostDigest}`, "--no-hooks",
				"--skip-crds", "--history-max", "0", "--post-renderer", guard, ...extra,
			], { timeout, env: { ...env, HELM_DRIVER: "secret", ACK_4405_POST_RENDER: guardInput, ACK_4405_NODE: process.execPath, ACK_4405_SCRIPT: script } });
			upgrade(["--dry-run=server"], 200_000);
			assertCurrent();
			upgrade([], 200_000);
			kube(["rollout", "status", "deployment/agent-infra-worker", "--timeout=10m"], 620_000);
			const result = read();
			requireValue(result.revision === repair.revision + 1 && result.runtimeDigest === repair.runtimeHostDigest, "REPAIR_READBACK");
			assertSingleFieldRender(initial.manifest, result.manifest, repair.previousDigest, repair.runtimeHostDigest);
			safeReceipt(env, selected, inputs, result);
			return;
		}
		requireValue(initial.runtimeDigest === inputs.repair.runtimeHostDigest, "RUNTIME_REPAIR_REQUIRED");
		const targetFile = privateFile("target.json", JSON.stringify(initial.target));
		const templateManifest = privateFile("templates.json", JSON.stringify({
			schemaVersion: 1, commitSha: inputs.codex.source, platform: "linux/amd64",
			images: { codex: { repository: ghcr + "/agent-runtime-codex", digest: initial.codexImage.digest } },
		}));
		const jobPath = privateFile("codex-job.json", JSON.stringify({
			...JSON.parse(secretBytes(secret, "codex-job.json").toString("utf8")), kubeconfig,
			worktree: root, outputDirectory: directory,
			grantPrivateKeyFile: privateFile("grant-key", secretBytes(secret, "grant-key")),
			runtimeServiceTokenFile: privateFile("service-token", secretBytes(secret, "service-token")),
			relayKeyFile: privateFile("relay-key", secretBytes(secret, "relay-key")),
		}));
		const list = privateFile("template-jobs.json", JSON.stringify({ schemaVersion: 1, jobs: [jobPath] }));
		const { prepareTemplatePreflight } = await import("./prepare-template-preflight.ts");
		const { assertCodexTrialNetworkScope } = await import("./networkpolicy-enforcement.mjs");
		const [job] = await prepareTemplatePreflight(list, templateManifest, directory, root, inputs.codex.source,
			kubeconfig, namespace, targetFile, { trustedTrialTarget: targetFile }, initial.manifest);
		requireValue(job, "QUALIFICATION_INPUT");
		assertCodexTrialNetworkScope({
			namespace, source: inputs.codex.source, target: initial.target, bootstrap: initial.target,
			image: initial.codexImage.source, workerImage: initial.worker.image, renderedManifest: initial.manifest, get,
		});
		assertCurrent();
		command(process.execPath, [fileURLToPath(new URL("./template-model-preflight.mjs", import.meta.url)), job, "--codex-trial"], {
			timeout: 2_400_000,
			env: { ...env, ACK_SOURCE_SHA: inputs.codex.source, ACK_TRUSTED_TRIAL_TARGET_FILE: targetFile, ACK_TEMPLATE_IMAGE_MANIFEST: templateManifest },
		});
		const result = read();
		requireValue(result.revision === initial.revision && result.releaseSha256 === initial.releaseSha256 &&
			result.target.namespaceUid === initial.target.namespaceUid, "QUALIFICATION_READBACK");
		const output = JSON.parse(readFileSync(job, "utf8")).outputDirectory;
		const measurement = JSON.parse(readFileSync(join(output, "runtime-capacity.receipt.json"), "utf8"));
		requireValue(measurement?.sourceCommit === inputs.codex.source && measurement.imageDigest === result.codexImage.digest &&
			measurement.transport === "paseo-sdk-pod" && measurement.terminalStatus === "completed" && measurement.replyMatched === true &&
			Number.isSafeInteger(measurement.modelOperationCount) && measurement.modelOperationCount > 0 &&
			Number.isSafeInteger(measurement.completedAt) && Number.isSafeInteger(measurement.submittedAt) &&
			measurement.completedAt >= measurement.submittedAt, "QUALIFICATION_READBACK");
		safeReceipt(env, selected, inputs, result, {
			modelOperationCount: measurement.modelOperationCount, durationMs: measurement.completedAt - measurement.submittedAt,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function postRender(file: string) {
	const { kubeconfig, stamp, inputStamp, inputs, app, codex } = JSON.parse(readFileSync(file, "utf8"));
	const args = ["--kubeconfig", kubeconfig, "--namespace", namespace];
	const get = (...tail: string[]) => JSON.parse(command("kubectl", [...args, "--request-timeout=30s", "get", ...tail, "-o", "json"]));
	const helm = (tail: string[]) => command("helm", [...args, ...tail]);
	const state = readInstallation(inputs, get, helm, new Map(app), new Map(codex));
	requireValue(state.stamp === stamp && isDeepStrictEqual(resourceStamp(get("secret", inputSecret)), inputStamp), "RESOURCE_CHANGED");
	const candidate = readFileSync(0, "utf8");
	assertSingleFieldRender(state.manifest, candidate, inputs.repair.previousDigest, inputs.repair.runtimeHostDigest);
	process.stdout.write(candidate);
}

if (process.argv[1] === script) {
	try {
		assertMaintenanceSource(process.env);
		if (process.env.ACK_4405_POST_RENDER) postRender(process.env.ACK_4405_POST_RENDER);
		else await execute(process.env);
	} catch (error) {
		// Rendered manifests, tool output and arbitrary parser errors can contain secrets.
		console.error(error instanceof MaintenanceError ? error.message : "ACK_4405_MAINTENANCE_FAILED");
		process.exitCode = 1;
	}
}

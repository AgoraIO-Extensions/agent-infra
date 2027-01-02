import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inClusterKubernetesServer, kubernetesRunnerCaFile, oidcKubeconfig } from "./github-oidc-credential.ts";
import {
	bootstrapPilot,
	PILOT_HELM_READ_TIMEOUT_MS,
	PilotFailure,
	pilotIdentity,
} from "./pilot-bootstrap.ts";
import { backupPilotMigrations, pilotMigrationTargets } from "./pilot-database.ts";
import { requirePilotDispatch } from "./pilot-dispatch.ts";
import { checkPilotImages, pilotCodexConfiguration, pilotSkillFile as skillFile } from "./pilot-images.ts";
import { pilotDigest } from "./pilot-version.ts";
import type { PilotRelease } from "./pilot-release.ts";

type Target = { sourceCommit: string; namespace: string; namespaceUid: string; clusterUid: string; installationId: string };
type Deployment = {
	app: string; chart: string; work: string; attempt: string; prefix: string;
	context: Target; release: PilotRelease;
	codex: { modelId: string; configurationRevision: string }; evaluationRuntime?: string;
	run: (command: string, args: string[], input?: string) => string;
};
const name = "agent-infra";
const renderer = fileURLToPath(new URL("./pilot-images.ts", import.meta.url));
const timeout = ["--timeout", "15m"];

// The protected publisher selects one source commit. The same package can appear in many publications.
function workspaceSummaryApproval(input: Deployment, validation: string) {
	const { app, context, release, codex, prefix, run } = input;
	const { sha, releaseRun, attempt } = release.source;
	const manifest = release.manifests["templates-amd64"];
	const read = (path: string) => run("git", ["--no-replace-objects", "-C", app, "cat-file", "blob", `${sha}:deploy/runtime/skills/${path}`]);
	try {
		assert(context.namespace === name && context.sourceCommit === sha && /^[a-f0-9]{40}$/u.test(sha) &&
			release.source.repository === "AgoraIO-Extensions/agent-infra" && manifest?.commitSha === sha &&
			manifest.platform === "linux/amd64" && manifest.images.codex?.repository.endsWith("/agent-runtime-codex"));
		const bytes = read("workspace-summary.manifest.json");
		const descriptor = JSON.parse(bytes);
		const entry = read("workspace-summary/SKILL.md");
		const file = { path: "SKILL.md", sizeBytes: Buffer.byteLength(entry), sha256: pilotDigest(entry) };
		const packageDigest = pilotDigest(JSON.stringify({ domain: "agent-infra.skill-package.v1", files: [[file.path, file.sizeBytes, file.sha256]] }) + "\n");
		assert(descriptor.schemaVersion === 1 && descriptor.name === "workspace-summary" &&
			descriptor.source.repository === release.source.repository && descriptor.source.path === "deploy/runtime/skills/workspace-summary" &&
			descriptor.version === "0.1.0-candidate.1" && descriptor.runtime.kind === "codex" &&
			descriptor.entryPath === "/opt/codex/agent-infra-skills/workspace-summary/SKILL.md" &&
			descriptor.packageDigest.algorithm === "sha256-json-file-inventory-v1" && descriptor.packageDigest.sha256 === packageDigest);
		assert.deepEqual(descriptor.files, [file]);
		return Buffer.from(JSON.stringify({
			schemaVersion: 1, target: context, publication: { tag: release.version, run: releaseRun, attempt },
			binding: { driver: "codex", imageDigest: manifest.images.codex.digest, imageRepository: `${prefix}/agent-runtime-codex`,
				protocol: "openai-responses-v1", templateId: "codex", transport: "paseo-sdk-pod" },
			configurationRevision: codex.configurationRevision, validationSha256: pilotDigest(Buffer.from(validation, "base64")),
			skill: { name: descriptor.name, purpose: "workspace.read_text_file", version: descriptor.version,
				packageDigest, manifestDigest: pilotDigest(bytes) },
		})).toString("base64");
	} catch { throw new Error("PILOT_CODEX_SKILL_INVALID"); }
}

export async function deployPilot(input: Deployment) {
	const { app, chart, work, attempt, prefix, context, release, codex, evaluationRuntime, run } = input;
	const helm = (...args: string[]) => run("helm", [...args, "--namespace", context.namespace]);
	const kubectl = (args: string[]) => run("kubectl", ["-n", context.namespace, ...args]);
	const scripts = join(chart, "scripts");
	const selection = ["--env", "prod", "--template", "codex"];
	const rows = JSON.parse(helm("list", "--all", "--filter", "^agent-infra$", "--output", "json"));
	assert(Array.isArray(rows) && rows.length === 1 && rows[0].name === name && rows[0].status === "deployed" &&
		/^[1-9]\d*$/u.test(rows[0].revision), "PILOT_RELEASE_NOT_DEPLOYED");
	const previous = String(rows[0].revision);
	// The chart selects admission resources by server version. Helm's offline
	// default may predate their GA even when the target cluster supports them.
	const server = JSON.parse(run("kubectl", ["version", "-o", "json"])).serverVersion.gitVersion;
	const version = /^v\d+\.\d+\.\d+/u.exec(server)?.[0];
	assert(version, "PILOT_CLUSTER_VERSION_INVALID");
	const template = (...args: string[]) => checkPilotImages(
		helm("template", name, chart, "--kube-version", version, ...args), release, prefix);
	const valuesFile = join(work, "generated.json");
	const layers = ["--values", join(chart, "values-prod.yaml"), "--values", valuesFile,
		"--set", "smokeTest.enabled=true,migrations.enabled=true,chartSecrets.enabled=true,configuration.enabled=true"];
	const guarded = ["--atomic", "--wait", ...timeout, "--post-renderer", renderer];
	const render = (pending: boolean) => {
		const text = run("node", [join(scripts, "render-values.mjs"), ...selection,
			...(pending ? ["--preflight-pending"] : [])], evaluationRuntime);
		const values = JSON.parse(text);
		const { api, worker } = values.configuration;
		assert(!Object.hasOwn(api, skillFile) && !Object.hasOwn(worker, skillFile), "PILOT_CODEX_SKILL_INVALID");
		// Add the same approval before Helm computes both immutable configuration names.
		const validation = api["template-validation-codex.json"];
		const approval = pending ? undefined : workspaceSummaryApproval(input, validation);
		if (approval) {
			api[skillFile] = approval;
			worker[skillFile] = approval;
		}
		writeFileSync(valuesFile, JSON.stringify(values), { mode: 0o600 });
		const docs = template("--is-upgrade", ...layers);
		assert(docs.some(item => item.metadata?.annotations?.["helm.sh/hook"] === "test"), "PILOT_SMOKE_MISSING");
		const configuration = pilotCodexConfiguration(docs, release, prefix);
		assert(configuration.api[skillFile] === approval && configuration.worker[skillFile] === approval &&
			configuration.api["template-validation-codex.json"] === validation, "PILOT_CODEX_SKILL_INVALID");
		assert(configuration.configurationRevision === codex.configurationRevision, "PILOT_CODEX_BINDING_INVALID");
		const records = Object.keys(configuration.api).filter(file => file.startsWith("template-validation-"));
		if (pending) {
			assert(!records.length && !Object.hasOwn(configuration.worker, "execution-capacity-profiles.json"), "PILOT_PREVIOUS_ADOPTION");
		} else {
			assert(records.length === 1 && records[0] === "template-validation-codex.json", "PILOT_ADOPTION_INVALID");
		}
		for (const check of pilotMigrationTargets(docs, context.namespace)) check(kubectl);
		return configuration;
	};
	const upgrade = (mountedDigest: string) => helm("upgrade", "--install", ...guarded,
		"--post-renderer-args", mountedDigest, name, chart, ...layers);

	// Only upgrade the existing release. Database or namespace recovery is a separate operation.
	const pending = render(true);
	backupPilotMigrations(app, attempt, kubectl);

	console.info("PILOT_UPGRADE_STARTED");
	upgrade(pending.mountedDigest);
	// --atomic covers the first upgrade itself. Once it succeeds, a test or
	// publication failure must restore the original catalog, not the pending one.
	try {
		const started = Date.now();
		run("node", [join(scripts, "template-preflight.mjs"), ...selection]);
		const configuration = render(false);
		assert(configuration.bindings.releaseBindingSha256 === pending.bindings.releaseBindingSha256 &&
			configuration.bindings.workerBindingSha256 === pending.bindings.workerBindingSha256, "PILOT_CODEX_BINDING_INVALID");
		const decode = (data: string) => JSON.parse(Buffer.from(data, "base64").toString("utf8"));
		const { parseAdoptedTemplateValidationV2 } = await import(pathToFileURL(join(app, "packages/model-catalog/dist/index.mjs")).href);
		const validation = decode(configuration.api["template-validation-codex.json"]);
		const { candidate } = parseAdoptedTemplateValidationV2(validation, context, Date.now());
		const capacity = decode(configuration.worker["execution-capacity-profiles.json"]);
		assert(candidate.templateId === "codex" && candidate.driver === "codex" &&
			candidate.status === "passed" && candidate.evidenceKind === "real-runtime-model" &&
			candidate.validatedAt >= started && candidate.modelId === codex.modelId && candidate.configurationRevision === codex.configurationRevision &&
			candidate.imageDigest === release.manifests["templates-amd64"]!.images.codex!.digest &&
			capacity.sourceSha === context.sourceCommit && Array.isArray(capacity.profiles) && capacity.profiles.length &&
			capacity.profiles.every((profile: { imageDigest: string }) => profile.imageDigest === candidate.imageDigest), "PILOT_ADOPTION_INVALID");
		// Publishing the content-addressed API and Worker Secrets rolls the catalog out.
		upgrade(configuration.mountedDigest);
		helm("test", name, ...timeout);
		return configuration.bindings;
	} catch (error) {
		console.error("PILOT_RESTORE_STARTED");
		helm("rollback", name, previous, "--wait", ...timeout);
		throw error;
	}
}

async function runPilot() {
	const env = process.env;
	if (process.pid === 1) {
		const { receiveDispatch } = await import("./pilot-handoff.ts");
		await receiveDispatch();
	}
	const audience = await requirePilotDispatch();
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "pilot-"));
	try {
		const app = join(env.GITHUB_WORKSPACE!, "app");
		const releaseFile = join(env.RUNNER_TEMP!, "pilot-release.json");
		const text = readFileSync(releaseFile, "utf8");
		const release: PilotRelease = JSON.parse(text);
		const job = env.PILOT_JOB_ID ?? "";
		const releaseSha256 = pilotDigest(text);
		assert(/^[1-9]\d*$/u.test(job) && releaseSha256 === env.PILOT_PUBLICATION_SHA256 &&
			release.source.repository === "AgoraIO-Extensions/agent-infra" && release.version === env.PILOT_TAG, "PILOT_RELEASE_INVALID");
		const execution = { workflowSha: env.GITHUB_WORKFLOW_SHA!, run: env.GITHUB_RUN_ID!, attempt: env.GITHUB_RUN_ATTEMPT!,
			job, tag: release.version, sourceSha: release.source.sha, releaseSha256 };
		const attempt = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
		const kubeconfig = join(work, "kubeconfig");
		const credential = fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url));
		const identity = pilotIdentity(env.PRODUCTION_DEPLOY_IDENTITY ?? "");
		writeFileSync(kubeconfig, oidcKubeconfig(audience, credential, kubernetesRunnerCaFile, process.execPath, identity), { mode: 0o600 });
		const clientEnv: NodeJS.ProcessEnv = {
			PATH: env.PATH, HOME: env.HOME, RUNNER_TEMP: env.RUNNER_TEMP,
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
			ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL,
			GITHUB_EVENT_NAME: env.GITHUB_EVENT_NAME, GITHUB_REPOSITORY: env.GITHUB_REPOSITORY,
			GITHUB_REF: env.GITHUB_REF, GITHUB_REF_PROTECTED: env.GITHUB_REF_PROTECTED,
			GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF, GITHUB_WORKFLOW_SHA: env.GITHUB_WORKFLOW_SHA,
			GITHUB_JOB: env.GITHUB_JOB, GITHUB_SHA: env.GITHUB_SHA,
			GITHUB_RUN_ID: env.GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT: env.GITHUB_RUN_ATTEMPT,
			GITHUB_WORKSPACE: env.GITHUB_WORKSPACE, KUBERNETES_OIDC_AUDIENCE: audience,
			AGENT_INFRA_PILOT_PREFLIGHT_ENTRY: fileURLToPath(new URL("./pilot-preflight.mjs", import.meta.url)),
			KUBECONFIG: kubeconfig, AGENT_INFRA_KUBECONFIG: kubeconfig,
			AGENT_INFRA_EVALUATION_RENDERER_MODULE: fileURLToPath(new URL("./production-evaluation-input.ts", import.meta.url)),
			AGENT_INFRA_RELEASE_FILE: releaseFile, AGENT_INFRA_SOURCE_WORKTREE: app, AGENT_INFRA_STATE_DIR: work,
		};
		const readerConfig = join(work, "pilot-reader");
		const run = (command: string, args: string[], input?: string, timeoutMs?: number) => {
			try {
				return execFileSync(command, args, {
					input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
					timeout: timeoutMs,
					env: command === "git" ? { PATH: env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null", GIT_TERMINAL_PROMPT: "0" } :
						command === "kubectl" && args[1] === readerConfig ?
						{ PATH: env.PATH, HOME: env.HOME, KUBECTL_KUBERC: "false" } : clientEnv,
				});
			} catch (error) {
				// Helm, kubectl and private scripts may include Secret values in diagnostics.
				const step = command === "node" ? basename(args[0]!) : command === "helm" ? args[0] : command;
				console.error(`Pilot step failed: ${step}`);
				if (command === "kubectl" && timeoutMs !== undefined) throw error;
				throw new Error("PILOT_COMMAND_FAILED");
			}
		};
		// The release authority must provision a short-lived client for this
		// single isolated process. Never inherit an arbitrary kubeconfig or
		// derive reader authority from the shared GitHub OIDC bearer.
		const projection = (await import("./pilot-projection.ts")).projectPilotCredential(work, execution);
		const approval = projection.grant;
		writeFileSync(readerConfig, JSON.stringify({
			apiVersion: "v1", kind: "Config", "current-context": "pilot",
			clusters: [{ name: "ack", cluster: { server: inClusterKubernetesServer, "certificate-authority": kubernetesRunnerCaFile } }],
			contexts: [{ name: "pilot", context: { cluster: "ack", user: "reader" } }],
			users: [{ name: "reader", user: { "client-certificate": projection.fileCert, "client-key": projection.fileKey } }],
		}), { mode: 0o600, flag: "wx" });
		const client = (config: string) => (args: string[], timeoutMs = PILOT_HELM_READ_TIMEOUT_MS, input?: string) =>
			run("kubectl", ["--kubeconfig", config, ...args], input, timeoutMs);
		let consumed = false;
		const once = (args:string[], timeoutMs?:number, input?:string) => {
			const get = args[0] === "get";
			if (get) {
				assert(!consumed);
				consumed = true;
			}
			const output = client(readerConfig)(args,timeoutMs,input);
			if (get) projection.received();
			return output;
		};
		const { chart, relayFile, inputs } = bootstrapPilot(work, app, release, execution, identity, client(kubeconfig), once, approval);
		projection.close();
		rmSync(readerConfig);
		console.info("PILOT_INPUT_VERIFIED");
		clientEnv.AGENT_INFRA_RELAY_KEY_FILE = relayFile;
		clientEnv.PILOT_REGISTRY = inputs.prefix;
		const bindings = await deployPilot({ app, chart, work, attempt, release, run, ...inputs });
		console.info("PILOT_CODEX_BINDINGS_VERIFIED", JSON.stringify(bindings));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.umask(0o077);
	runPilot().catch(error => {
		console.error(error instanceof PilotFailure || error instanceof Error && /^PILOT_[A-Z_]+$/u.test(error.message) ? error.message : "PILOT_DEPLOY_FAILED");
		process.exitCode = 1;
	});
}

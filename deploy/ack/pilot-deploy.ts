import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kubernetesRunnerCaFile, oidcKubeconfig } from "./github-oidc-credential.ts";
import {
	bootstrapPilot,
	checkoutPilotChart,
	PILOT_HELM_READ_TIMEOUT_MS,
	PilotFailure,
	pilotFailureCategory,
	pilotIdentity,
	preparePilot,
	verifyPilotSource,
} from "./pilot-bootstrap.ts";
import { backupPilotMigrations, pilotMigrationTargets } from "./pilot-database.ts";
import { requirePilotDispatch } from "./pilot-dispatch.ts";
import { checkPilotImages } from "./pilot-images.ts";
import type { PilotDelivery } from "./pilot-input.ts";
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

export async function deployPilot({ app, chart, work, attempt, prefix, context, release, codex, evaluationRuntime, run }: Deployment) {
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
		writeFileSync(valuesFile, text, { mode: 0o600 });
		const docs = template("--is-upgrade", ...layers);
		assert(docs.some(item => item.metadata?.annotations?.["helm.sh/hook"] === "test"), "PILOT_SMOKE_MISSING");
		const { configuration } = JSON.parse(text);
		const records = Object.keys(configuration.api).filter(file => file.startsWith("template-validation-"));
		if (pending) {
			assert(!records.length && !Object.hasOwn(configuration.worker, "execution-capacity-profiles.json"), "PILOT_PREVIOUS_ADOPTION");
		} else {
			assert(records.length === 1 && records[0] === "template-validation-codex.json", "PILOT_ADOPTION_INVALID");
		}
		for (const check of pilotMigrationTargets(docs, context.namespace)) check(kubectl);
		return configuration;
	};
	const upgrade = () => helm("upgrade", "--install", ...guarded, name, chart, ...layers);

	// Only upgrade the existing release. Database or namespace recovery is a separate operation.
	render(true);
	backupPilotMigrations(app, attempt, kubectl);

	console.info(`Deploying ${release.version} from revision ${previous}`);
	upgrade();
	// --atomic covers the first upgrade itself. Once it succeeds, a test or
	// publication failure must restore the original catalog, not the pending one.
	try {
		const started = Date.now();
		run("node", [join(scripts, "template-preflight.mjs"), ...selection]);
		const configuration = render(false);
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
		upgrade();
		helm("test", name, ...timeout);
	} catch (error) {
		console.error(`Restoring prod revision ${previous}`);
		helm("rollback", name, previous, "--wait", ...timeout);
		throw error;
	}
}

// The CLI retains the existing Git flow. An offline delivery has no live
// adapter or dispatch switch and cannot silently change its source.
export async function runPilot(source: "git" | PilotDelivery) {
	const env = process.env;
	const audience = await requirePilotDispatch();
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "pilot-"));
	try {
		const app = join(env.GITHUB_WORKSPACE!, "app");
		const releaseFile = join(env.RUNNER_TEMP!, "pilot-release.json");
		const release: PilotRelease = JSON.parse(readFileSync(releaseFile, "utf8"));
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
		const run = (command: string, args: string[], input?: string, ssh?: string, timeoutMs?: number) => {
			try {
				return execFileSync(command, args, {
					input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
					timeout: timeoutMs,
					env: command === "git" ? {
						PATH: env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: ssh,
					} : clientEnv,
				});
			} catch (error) {
				// Helm, kubectl and private scripts may include Secret values in diagnostics.
				const step = command === "node" ? basename(args[0]!) : command === "helm" ? args[0] : command;
				console.error(`Pilot step failed: ${step}`);
				if (command === "kubectl" && timeoutMs !== undefined) throw error;
				throw new Error("PILOT_COMMAND_FAILED");
			}
		};
		const runGit = (args: string[], ssh: string | undefined, timeoutMs = PILOT_HELM_READ_TIMEOUT_MS, input?: string) => execFileSync("git", args, {
			input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
			env: { PATH: env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: ssh },
			timeout: timeoutMs,
		});
		const readHead = () => runGit(["-C", app, "rev-parse", "HEAD"], undefined, PILOT_HELM_READ_TIMEOUT_MS);
		const kubectl = (args: string[], timeoutMs = PILOT_HELM_READ_TIMEOUT_MS) => run("kubectl", ["--kubeconfig", kubeconfig, ...args], undefined, undefined, timeoutMs);
		const commit = env.PILOT_HELM_COMMIT ?? "";
		const fromGit = () => {
			verifyPilotSource(release.source.sha, readHead);
			const { chart, relayFile } = checkoutPilotChart(work, commit, kubectl, runGit);
			try {
				return { chart, relayFile, inputs: preparePilot(chart, release, kubectl) };
			} catch (error) {
				if (error instanceof PilotFailure) throw error;
				const value = error as { code?: unknown } | undefined;
				throw new PilotFailure("PILOT_HELM_INPUTS_INVALID", "helm-input-validation",
					value?.code === "ENOENT" ? "missing-path" : pilotFailureCategory(error, 0, PILOT_HELM_READ_TIMEOUT_MS));
			}
		};
		if (source !== "git") {
			assert(source?.dispatch?.workflowSha === env.GITHUB_WORKFLOW_SHA && source.dispatch.runId === env.GITHUB_RUN_ID &&
				source.dispatch.attempt === env.GITHUB_RUN_ATTEMPT, "PILOT_INPUT_AUTHORIZATION_REQUIRED");
		}
		const { chart, relayFile, inputs } = source === "git" ? fromGit() :
			bootstrapPilot(work, release, commit, source, identity, readHead, kubectl);
		console.info(`Pilot app ${release.source.sha}, chart ${env.PILOT_HELM_COMMIT}`);
		clientEnv.AGENT_INFRA_RELAY_KEY_FILE = relayFile;
		clientEnv.PILOT_REGISTRY = inputs.prefix;
		await deployPilot({ app, chart, work, attempt, release, run, ...inputs });
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.umask(0o077);
	runPilot("git").catch(error => {
		console.error(error instanceof PilotFailure || error instanceof Error && /^PILOT_[A-Z_]+(?:\s|$)/u.test(error.message) ? error.message : "PILOT_DEPLOY_FAILED");
		process.exitCode = 1;
	});
}

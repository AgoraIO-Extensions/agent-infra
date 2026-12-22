import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kubernetesRunnerCaFile, oidcKubeconfig } from "./github-oidc-credential.ts";
import { checkoutPilotChart, pilotIdentity, preparePilot } from "./pilot-bootstrap.ts";
import { backupPilotMigrations, pilotMigrationTargets } from "./pilot-database.ts";
import { checkPilotImages } from "./pilot-images.ts";
import type { PilotRelease } from "./pilot-release.ts";

type Target = { sourceCommit: string; namespace: string; namespaceUid: string; clusterUid: string; installationId: string };
type Deployment = {
	app: string; chart: string; work: string; attempt: string; prefix: string;
	context: Target; release: PilotRelease;
	run: (command: string, args: string[]) => string;
};
const name = "agent-infra";
const renderer = fileURLToPath(new URL("./pilot-images.ts", import.meta.url));
const timeout = ["--timeout", "15m"];

export async function deployPilot({ app, chart, work, attempt, prefix, context, release, run }: Deployment) {
	const helm = (...args: string[]) => run("helm", [...args, "--namespace", context.namespace]);
	const script = (file: string, ...args: string[]) => run("node", [join(chart, "scripts", file), ...args]);
	const kubectl = (args: string[]) => run("kubectl", ["-n", context.namespace, ...args]);
	// The chart selects admission resources by server version. Helm's offline
	// default may predate their GA even when the target cluster supports them.
	const server = JSON.parse(run("kubectl", ["version", "-o", "json"])).serverVersion.gitVersion;
	const version = /^v\d+\.\d+\.\d+/u.exec(server)?.[0];
	assert(version, "PILOT_CLUSTER_VERSION_INVALID");
	const template = (...args: string[]) => checkPilotImages(
		helm("template", name, chart, "--kube-version", version, ...args), release, prefix);
	const revision = () => {
		const rows = JSON.parse(helm("list", "--all", "--filter", "^agent-infra$", "--output", "json"));
		assert(Array.isArray(rows) && rows.length <= 1, "PILOT_RELEASE_INVALID");
		if (!rows.length) return;
		assert(rows[0].name === name && rows[0].status === "deployed" && /^[1-9]\d*$/u.test(rows[0].revision), "PILOT_RELEASE_NOT_DEPLOYED");
		return String(rows[0].revision);
	};
	const valuesFile = join(work, "generated.json");
	const layers = ["--values", join(chart, "values-pilot.yaml"), "--values", valuesFile,
		"--set", "smokeTest.enabled=true,migrations.enabled=true,chartSecrets.enabled=true,configuration.enabled=true"];
	const guarded = ["--atomic", "--wait", ...timeout, "--post-renderer", renderer];
	const render = (pending: boolean) => {
		const text = script("render-values.mjs", "--env", "pilot", ...(pending ? ["--preflight-pending"] : []));
		writeFileSync(valuesFile, text, { mode: 0o600 });
		const docs = template("--is-upgrade", ...layers);
		assert(docs.some(item => item.metadata?.annotations?.["helm.sh/hook"] === "test"), "PILOT_SMOKE_MISSING");
		return { configuration: JSON.parse(text).configuration, targets: pilotMigrationTargets(docs, context.namespace) };
	};
	const upgrade = () => helm("upgrade", "--install", ...guarded, name, chart, ...layers);

	// The migration hooks need an existing PostgreSQL server and its Secrets. Install
	// the chart's DB-only revision once. Never upgrade an existing DB before backup.
	const pending = render(true);
	assert(!pending.configuration.api["template-validation-codex.json"], "PILOT_PREVIOUS_ADOPTION");
	let previous = revision();
	if (!previous) {
		const db = [...layers, "--set", "bootstrap.databaseOnly=true"];
		template(...db);
		helm("install", name, chart, ...guarded, ...db);
		previous = revision();
		assert(previous, "PILOT_DATABASE_INSTALL_FAILED");
	}
	for (const check of pending.targets) check(kubectl);
	backupPilotMigrations(app, attempt, kubectl);

	console.info(`Deploying ${release.version} from revision ${previous}`);
	upgrade();
	// --atomic covers the first upgrade itself. Once it succeeds, a test or
	// publication failure must restore the original catalog, not the pending one.
	try {
		helm("test", name, ...timeout);
		const rendered = join(work, "deployed.yaml");
		writeFileSync(rendered, helm("get", "manifest", name), { mode: 0o600 });
		// This existing selector rejects the four-template path before any model call.
		script("template-placement.mjs", rendered, context.namespace);
		script("template-preflight.mjs", "--env", "pilot", "--rendered", rendered);
		const { configuration, targets } = render(false);
		for (const check of targets) check(kubectl);
		const decode = (data: string) => JSON.parse(Buffer.from(data, "base64").toString("utf8"));
		const { parseAdoptedTemplateValidationV2 } = await import(pathToFileURL(join(app, "packages/model-catalog/dist/index.mjs")).href);
		const validation = decode(configuration.api["template-validation-codex.json"]);
		const { candidate } = parseAdoptedTemplateValidationV2(validation, context, Date.now());
		assert(candidate.templateId === "codex" && candidate.status === "passed" && candidate.evidenceKind === "real-runtime-model" &&
			candidate.imageDigest === release.manifests["templates-amd64"]!.images.codex!.digest &&
			decode(configuration.worker["execution-capacity-profiles.json"]).sourceSha === context.sourceCommit, "PILOT_ADOPTION_INVALID");
		// Publishing the content-addressed API and Worker Secrets rolls the catalog out.
		upgrade();
		helm("test", name, ...timeout);
	} catch (error) {
		console.error(`Restoring pilot revision ${previous}`);
		helm("rollback", name, previous, "--wait", ...timeout);
		throw error;
	}
}

async function main() {
	const env = process.env;
	assert(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REPOSITORY === "AgoraIO-Extensions/agent-infra" &&
		env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REF_PROTECTED === "true", "PILOT_DISPATCH_REQUIRED");
	const audience = env.KUBERNETES_OIDC_AUDIENCE ?? "";
	assert(/^[\w.:-]{1,128}$/u.test(audience), "PILOT_OIDC_REQUIRED");
	const work = mkdtempSync(join(env.RUNNER_TEMP!, "pilot-"));
	try {
		const app = join(env.GITHUB_WORKSPACE!, "app");
		const releaseFile = join(env.RUNNER_TEMP!, "pilot-release.json");
		const release: PilotRelease = JSON.parse(readFileSync(releaseFile, "utf8"));
		const attempt = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
		const kubeconfig = join(work, "kubeconfig");
		const credential = fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url));
		const identity = (as?: string) => writeFileSync(kubeconfig,
			oidcKubeconfig(audience, credential, kubernetesRunnerCaFile, process.execPath, as), { mode: 0o600 });
		const clientEnv: NodeJS.ProcessEnv = {
			PATH: env.PATH, HOME: env.HOME, RUNNER_TEMP: env.RUNNER_TEMP,
			ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
			ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL,
			KUBECONFIG: kubeconfig, AGENT_INFRA_KUBECONFIG: kubeconfig,
			AGENT_INFRA_RELEASE_FILE: releaseFile, AGENT_INFRA_SOURCE_WORKTREE: app, AGENT_INFRA_STATE_DIR: work,
		};
		const run = (command: string, args: string[], input?: string, ssh?: string) => {
			try {
				return execFileSync(command, args, {
					input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
					env: command === "git" ? {
						PATH: env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: ssh,
					} : clientEnv,
				});
			} catch {
				// Helm, kubectl and private scripts may include Secret values in diagnostics.
				const step = command === "node" ? basename(args[0]!) : command === "helm" ? args[0] : command;
				console.error(`Pilot step failed: ${step}`);
				throw new Error("PILOT_COMMAND_FAILED");
			}
		};
		assert(run("git", ["-C", app, "rev-parse", "HEAD"]).trim() === release.source.sha, "PILOT_SOURCE_MISMATCH");
		identity();
		const kubectl = (args: string[], input?: string) => run("kubectl", ["--kubeconfig", kubeconfig, ...args], input);
		const chart = checkoutPilotChart(work, env.PILOT_HELM_COMMIT ?? "", kubectl,
			(args, ssh) => run("git", args, undefined, ssh));
		const { context, prefix } = preparePilot(chart, release, kubectl);
		console.info(`Pilot app ${release.source.sha}, chart ${env.PILOT_HELM_COMMIT}`);
		identity(pilotIdentity);
		clientEnv.AGENT_INFRA_RELAY_KEY_FILE = join(chart, ".secrets/pilot/material/relay-key");
		clientEnv.PILOT_REGISTRY = prefix;
		await deployPilot({ app, chart, work, attempt, prefix, context, release, run });
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.umask(0o077);
	main().catch(error => {
		console.error(error instanceof Error && /^PILOT_[A-Z_]+$/u.test(error.message) ? error.message : "PILOT_DEPLOY_FAILED");
		process.exitCode = 1;
	});
}

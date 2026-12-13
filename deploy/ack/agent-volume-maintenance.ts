import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../release/preview-artifact.ts";
import { openDatabasePortForward } from "./database-port-forward.ts";
import { kubernetesRunnerCaFile, oidcKubeconfig } from "./github-oidc-credential.ts";
import { agentVolumeCliSource, agentVolumeDigest, agentVolumeMaterialKey, agentVolumePlanArtifact, agentVolumePublicReceipt,
	agentVolumeReceiptFile, agentVolumeSummary, agentVolumeWorkflowPath, applyApprovedAgentVolumes, approvedAgentVolumeBatch,
	dispatchOnProtectedMain, inspectApprovedAgentVolumes, readAgentVolumeInstallation, readAgentVolumeMaterial, requireAgentVolumeExecutor,
	requireAgentVolumeOutcome, requireAgentVolumePlan, type AgentVolumeCli, type AgentVolumeReclamation } from "./production-agent-volume-reclamation.ts";
import { productionDeployServiceAccount } from "./production-receiver-permissions.ts";

// Approved Agent volume batch maintenance (workflow Spec §10.3.5), dispatched only from maintain-agent-volumes.yml on protected main.
// Plan and Status are read-only; Apply runs after production-approval in the shared deploy-production queue. The entry reads no
// Helm deployment repository and loads no module from an App source: it assembles the original Worker CLI from the reviewed source.
// Public outputs carry only the stage, digests and counts; command output never reaches the public log.
//
//   node deploy/ack/agent-volume-maintenance.ts <plan|apply>

export const agentVolumeCommands = ["agent-volume-status", "agent-volume-plan", "agent-volume-apply"] as const;
type Command = (typeof agentVolumeCommands)[number];
type PlanReference = { run: number; attempt: number; artifact: number; digest: string };
export type AgentVolumeInputs = { command: Command; plan?: PlanReference };
const secretNamespace = "agent-infra-deployer";
const secretName = "production-deployer";
const productionNamespace = "agent-infra";

/** Workflow inputs arrive as untrusted strings: only the approved batch, or for Apply its confirmed native Plan, is accepted. */
export function parseAgentVolumeInputs(env: NodeJS.ProcessEnv): AgentVolumeInputs {
	const command = env.AGENT_VOLUME_COMMAND ?? "";
	const reference = env.AGENT_VOLUME_REFERENCE ?? "";
	const plan = /^4985\/([1-9]\d{0,14})\/([1-9]\d{0,5})\/([1-9]\d{0,14})\/([a-f0-9]{64})$/u.exec(reference);
	if (!(agentVolumeCommands as readonly string[]).includes(command) || (command === "agent-volume-apply"
		? !plan
		: reference !== `${approvedAgentVolumeBatch.reference}/${approvedAgentVolumeBatch.sha256}`))
		throw new Error("AGENT_VOLUME_INPUT_INVALID");
	return {
		command: command as Command,
		...(plan && {
			plan: { run: Number(plan[1]), attempt: Number(plan[2]), artifact: Number(plan[3]), digest: `sha256:${plan[4]}` },
		}),
	};
}

/** Runs a command without echoing its output: stdout is returned, stderr and failures stay out of the public log. */
function run(command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; timeout?: number }): string {
	const result = spawnSync(command, args, {
		env: options.env, cwd: options.cwd, encoding: "utf8", timeout: options.timeout, maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	// A timed-out child that exits 0 on SIGTERM still reports error.code ETIMEDOUT.
	if (result.error || result.status !== 0) throw new Error("command failed");
	return result.stdout;
}

function output(env: NodeJS.ProcessEnv, name: string, value: string): void {
	if (!/^[\w.,:-]*$/u.test(value)) throw new Error(`output ${name} has unexpected characters`);
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function reclaim(phase: "plan" | "apply", inputs: AgentVolumeInputs, env: NodeJS.ProcessEnv, work: string,
	state: { reclamation?: AgentVolumeReclamation }): Promise<void> {
	const { executorSha, run: runId, repositoryId, ownerId } = requireAgentVolumeExecutor(env);
	if (phase === "apply") {
		if (inputs.command !== "agent-volume-apply" || !inputs.plan) throw new Error("AGENT_VOLUME_PLAN_UNVERIFIED");
		if (env.APPROVAL_RESULT !== "success") throw new Error("AGENT_VOLUME_APPROVAL_REQUIRED");
		if (env.PLANNED_EXECUTOR_SHA !== executorSha) throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	}
	// The same production identity as the deploy executor (workflow Spec §10.3 「凭据」).
	const mode = env.PRODUCTION_DEPLOY_IDENTITY ?? "";
	if (mode !== "" && mode !== "service-account") throw new Error("unknown production deploy identity");
	const identity = mode || "direct-oidc";
	if (phase === "apply" && env.PLANNED_DEPLOY_IDENTITY !== identity) throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	const audience = env.KUBERNETES_OIDC_AUDIENCE ?? "";
	if (!/^[\w.:-]{1,128}$/u.test(audience)) throw new Error("KUBERNETES_OIDC_AUDIENCE is not set");
	const ca = env.KUBERNETES_CA_FILE || kubernetesRunnerCaFile;
	if (!existsSync(ca)) throw new Error("the cluster CA is not mounted");
	const kubeconfigFile = join(work, "kubeconfig");
	writeFileSync(kubeconfigFile, oidcKubeconfig(audience, fileURLToPath(new URL("./github-oidc-credential.ts", import.meta.url)), ca,
		process.execPath, mode === "service-account" ? productionDeployServiceAccount : undefined), { mode: 0o600 });
	if (phase === "plan") {
		output(env, "deploy_identity", identity);
		output(env, "executor_sha", executorSha);
	}

	const kubeEnv = { ...env, KUBECONFIG: kubeconfigFile };
	const kube = (args: string[]) => run("kubectl", ["--request-timeout=30s", ...args], { env: kubeEnv });
	const reader = previewArtifactReader(env, env.GH_TOKEN, work);
	const workflow = reader.json("actions/workflows/maintain-agent-volumes.yml");
	if (!Number.isSafeInteger(workflow?.id) || workflow.path !== agentVolumeWorkflowPath)
		throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
	const expectedActor = identity === "service-account"
		? productionDeployServiceAccount
		: `github:repo:AgoraIO-Extensions@${ownerId}/agent-infra@${repositoryId}:environment:production`;
	const readVerifiedActor = () => {
		const actor: unknown = JSON.parse(kube(["auth", "whoami", "-o", "json"])).status?.userInfo?.username;
		if (actor !== expectedActor || !dispatchOnProtectedMain(reader, executorSha)) throw new Error("AGENT_VOLUME_EXECUTOR_UNCONFIRMED");
		return actor;
	};
	const readMaterial = () => Buffer.from(kube(["-n", secretNamespace, "get", "secret", secretName, "-o",
		`jsonpath={.data.${agentVolumeMaterialKey.replaceAll(".", "\\.")}}`,
	]), "base64").toString("utf8");
	const actor = readVerifiedActor();
	const material = readAgentVolumeMaterial(readMaterial());
	const { approvedSha256, policySha256 } = material;
	const installed = readAgentVolumeInstallation(kube, material.namespaceUid);
	const planSha256 = agentVolumeDigest(JSON.stringify([
		executorSha, repositoryId, workflow.id, actor, agentVolumeCliSource, approvedSha256, policySha256, installed.binding,
	]));
	const reference = inputs.plan;
	if (reference) {
		if (reference.run === Number(runId)) throw new Error("AGENT_VOLUME_PLAN_UNVERIFIED");
		requireAgentVolumePlan(reference,
			reader.json(`actions/runs/${reference.run}/attempts/${reference.attempt}`),
			reader.readVerified(reference.run, agentVolumePlanArtifact(reference.attempt), agentVolumeReceiptFile),
			{ workflowId: workflow.id, repositoryId, executorSha, policySha256, planSha256 });
	}

	// Build the pinned Worker CLI in the existing runner with its frozen dependencies.
	const source = join(work, "source");
	const buildEnv = { PATH: env.PATH, HOME: env.HOME, pnpm_config_registry: "https://registry.npmmirror.com" };
	run(process.execPath, [fileURLToPath(new URL("./source-checkout.ts", import.meta.url)), agentVolumeCliSource, source],
		{ env: { ...buildEnv, GH_TOKEN: env.GH_TOKEN } });
	const executor = env.GITHUB_WORKSPACE!;
	for (const [cwd, filter] of [
		[source, "@agent-infra/platform-worker..."],
		// The protected executor supplies the original store adapter with explicit transport and silent notices.
		[executor, "@agent-infra/platform-store..."],
	]) for (const args of [
		["install", "--frozen-lockfile", "--ignore-scripts", "--filter", filter],
		["--filter", filter, "build"],
	]) run("pnpm", args, { cwd, env: buildEnv, timeout: 10 * 60 * 1000 });
	const app = join(source, "apps", "platform-worker");
	const workerRequire = createRequire(join(app, "package.json"));
	const { KubeConfig } = await import(pathToFileURL(workerRequire.resolve("@kubernetes/client-node")).href);
	const { PostgresAgentVolumeReclamationStoreV1 } = await import(pathToFileURL(join(executor, "packages", "platform-store", "dist", "index.mjs")).href);
	const { runAgentVolumeReclamationV1 } = await import(pathToFileURL(join(app, "dist", "agentVolumeReclamation.mjs")).href);
	const config = new KubeConfig();
	config.loadFromFile(kubeconfigFile);
	const { tunnel, port, closed } = openDatabasePortForward(
		kubeconfigFile, productionNamespace, installed.postgresPod,
		{ PATH: env.PATH, HOME: env.HOME, ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
			ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL },
		"AGENT_VOLUME_DATABASE_TUNNEL_UNAVAILABLE",
	);
	try {
		const database = new URL(installed.databaseUrl);
		database.hostname = "127.0.0.1";
		database.port = String(await port);
		database.search = "";
		const store = new PostgresAgentVolumeReclamationStoreV1(database.href, material.policy.namespaceRef,
			"production-agent-volume-reclamation", installed.ssl);
		try {
			const checkBeforeWrite = () => {
				const currentActor = readVerifiedActor();
				const currentMaterial = readAgentVolumeMaterial(readMaterial());
				if (currentActor !== actor || currentMaterial.approvedSha256 !== approvedSha256 ||
					currentMaterial.policySha256 !== policySha256 ||
					!isDeepStrictEqual(readAgentVolumeInstallation(kube, currentMaterial.namespaceUid).binding, installed.binding))
					throw new Error("AGENT_VOLUME_INSTALLATION_CHANGED");
			};
			const cli: AgentVolumeCli = (cliMode, input) => runAgentVolumeReclamationV1(cliMode, material.policy, input, config, store);
			const counts = phase === "apply"
				? await applyApprovedAgentVolumes(material.targets, cli, checkBeforeWrite)
				: await inspectApprovedAgentVolumes(material.targets, cli);
			state.reclamation = { approvedSha256, policySha256, planSha256, counts };
			requireAgentVolumeOutcome(inputs.command, phase, counts);
		} finally {
			await store.close();
		}
	} finally {
		tunnel.kill();
		await closed;
	}
	if (phase === "plan") output(env, "apply", String(inputs.command === "agent-volume-apply"));
}

export async function main(phase: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
	const temp = env.RUNNER_TEMP ?? "";
	if (phase !== "plan" && phase !== "apply") throw new Error("usage: agent-volume-maintenance.ts <plan|apply>");
	if (!temp.startsWith("/")) throw new Error("RUNNER_TEMP must be an absolute path");
	const work = resolve(temp, "agent-volume-executor");
	mkdirSync(work, { recursive: true, mode: 0o700 });
	const command = env.AGENT_VOLUME_COMMAND ?? "";
	const state: { reclamation?: AgentVolumeReclamation } = {};
	let passed = false;
	try {
		await reclaim(phase, parseAgentVolumeInputs(env), env, work, state);
		passed = true;
	} catch (error) {
		console.error(error instanceof Error && /^AGENT_VOLUME_[A-Z_]+$/u.test(error.message) ? error.message : "AGENT_VOLUME_OPERATION_FAILED");
	} finally {
		const receipt = agentVolumePublicReceipt(command, phase, passed, state.reclamation);
		writeFileSync(join(temp, agentVolumeReceiptFile), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
		if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, agentVolumeSummary(receipt));
	}
	return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		process.exitCode = await main(process.argv[2] ?? "");
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

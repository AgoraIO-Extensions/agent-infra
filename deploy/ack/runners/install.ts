import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { historyInstallClient, protectedSource } from "./history-install-client.ts";
import { installProductionRead, installPreviewCertificate, installPreviewLogs, installPreviewStatus } from "./install-access.ts";
import { installProductionHelmHistory } from "./install-storage.ts";
import type { installPreviewInputs } from "./provision-preview-inputs.ts";

const invalidArguments = "RUNNER_INSTALL_ARGUMENTS_INVALID";
const invalidLane = "RUNNER_INSTALL_PRODUCTION_LANE_INVALID";
const invalidTarget = "RUNNER_INSTALL_CLUSTER_UNVERIFIED";
const invalidIdentity = "RUNNER_INSTALL_IDENTITY_UNVERIFIED";
const invalidKubeconfig = "RUNNER_INSTALL_KUBECONFIG_INVALID";
const sourceChanged = "RUNNER_INSTALL_SOURCE_CHANGED";
const previewInputFailure = "PREVIEW_INPUT_PROVISION_FAILED";
const accessCommands = new Map([
	["production-read", installProductionRead],
	["preview-status", installPreviewStatus],
	["preview-logs", installPreviewLogs],
	["preview-certificate", installPreviewCertificate],
]);

function object(text: string, error: string) {
	try { return JSON.parse(text) as unknown; } catch { throw new Error(error); }
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function atom(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function previewInputAction(env: NodeJS.ProcessEnv): Parameters<typeof installPreviewInputs>[1] {
	const file = env.P1_PI_CHECKPOINT_READONLY_FILE;
	const clear = env.P1_PI_CHECKPOINT_READONLY_CLEAR;
	assert((!clear || clear === "1") && !(file && clear), invalidArguments);
	if (file) return { kind: "observer-update", file };
	return { kind: clear ? "observer-clear" : "repository" };
}

async function approvedRepository(root: string) {
	const { installationRepository } = await import("./installation-repository.ts");
	return installationRepository(root);
}

async function install(args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
	const [command, ...options] = args;
	const lease = command === "pilot-reader-verify" || command === "pilot-reader-withdraw" || command === "pilot-reader-reconcile";
	const pilot = command === "pilot-policy" || command === "pilot-prepare" || command === "pilot-intent" || command === "pilot-submit" ||
		command === "pilot-observe" || command === "pilot-confirm" || command === "pilot-status" || command === "pilot-revoked";
	if (pilot) assert(env.PILOT_INPUT_PLAN, "RUNNER_INSTALL_PILOT_PLAN_REQUIRED");
	const fourEntry = command === "four-entry-check" || command === "four-entry-install" ||
		command === "four-entry-verify" || command === "four-entry-reconcile";
	const access = accessCommands.get(command ?? "");
	const arcAction = command === "apply" || command === "ci-runners";
	const production = command === "production-caches" || command === "production-workloads" || command === "production-secrets";
	assert(command === "production-history" || command === "status" || command === "preview-deploy" ||
		command === "preview-inputs" || command === "secrets" || pilot || production || arcAction || fourEntry || lease || access, invalidArguments);
	let root: string;
	try {
		const { values } = parseArgs({ args: options, options: { "deployment-root": { type: "string" } } });
		assert(values["deployment-root"] && options.filter(option => option === "--deployment-root" ||
			option.startsWith("--deployment-root=")).length === 1);
		root = realpathSync(resolve(values["deployment-root"]));
	} catch {
		throw new Error(invalidArguments);
	}
	const path = join(root, "environments/prod/lane.json");
	const lane = protectedSource(path, invalidLane);
	assert(lane.path === path, invalidLane);
	const declared = object(lane.text, invalidLane);
	assert(record(declared) && (declared.environment === undefined || declared.environment === "prod") &&
		(declared.namespace === undefined || declared.namespace === "agent-infra") &&
		(declared.release === undefined || declared.release === "agent-infra") && record(declared.cluster) &&
		atom(declared.cluster.kubeSystemUid), invalidLane);
	const clusterUid = declared.cluster.kubeSystemUid;

	assert(env.AGENT_INFRA_KUBECONFIG, "RUNNER_INSTALL_KUBECONFIG_REQUIRED");
	const config = resolve(env.AGENT_INFRA_KUBECONFIG);
	const kubeconfig = protectedSource(config, invalidKubeconfig);
	const previewInput = command === "preview-inputs" ? previewInputAction(env) : undefined;
	const repository = pilot || command === "secrets" || previewInput?.kind === "repository"
		? await approvedRepository(root) : undefined;
	let productionSelected = false;
	const requireUnchanged = () => {
		if (!productionSelected) lane.requireUnchanged();
		kubeconfig.requireUnchanged();
		repository?.requireUnchanged();
	};
	const arc = arcAction ? (await import("./scale-set-installation.ts"))
		.prepareRunnerScaleSetsFromDeployment(command, root, { protectedSource, requireUnchanged, signal }) : undefined;
	if (arc) assert(arc.kubeSystemUid === clusterUid, invalidLane);
	const io = await historyInstallClient(config, env, signal, arc?.requireUnchanged ?? requireUnchanged);
	const kubectl = ([timeout, ...args]: string[], input?: string) => {
		// The bound client supplies the declared timeout.
		assert(timeout === "--request-timeout=30s", invalidArguments);
		return io.kubectl(args, input);
	};
	let report: string | undefined;
	try {
		const uid = await io.kubectl(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]);
		assert(uid.status === 0 && uid.stdout.replace(/\r?\n$/u, "") === clusterUid, invalidTarget);
		const response = await io.kubectl(["auth", "whoami", "-o", "json"]);
		assert(response.status === 0, invalidIdentity);
		const identity = object(response.stdout, invalidIdentity);
		assert(record(identity) && identity.kind === "SelfSubjectReview" &&
			typeof identity.apiVersion === "string" && /^authentication\.k8s\.io\/v1(?:beta1|alpha1)?$/u.test(identity.apiVersion) &&
			record(identity.status) && record(identity.status.userInfo) &&
			atom(identity.status.userInfo.username) && identity.status.userInfo.username !== "system:anonymous" &&
			(identity.status.userInfo.groups === undefined || (Array.isArray(identity.status.userInfo.groups) &&
				identity.status.userInfo.groups.every(atom) && !identity.status.userInfo.groups.includes("system:unauthenticated"))),
		invalidIdentity);
		if (pilot) {
			assert(repository, "RUNNER_INSTALL_REPOSITORY_INVALID");
			const { installPilotInput } = await import("./pilot-input-installation.ts");
			const {controlRoot}=await import("./pilot-control.ts");
			const { readPilotAuthority } = await import("../pilot-authority.ts");
			report = await installPilotInput({
				action: command, root, clusterUid, username: identity.status.userInfo.username,
				repository: repository.repository, planPath: env.PILOT_INPUT_PLAN!, app: env.AGENT_INFRA_SOURCE_WORKTREE,
			}, { kubectl: io.kubectl, readAuthority: key => readPilotAuthority(key,
				key==="control.json" || key.endsWith(".creation.json") ? controlRoot : undefined) });
		} else if (lease) {
			const { pilotReaderLease } = await import("./pilot-reader-access.ts");
			const { readPilotAuthority } = await import("../pilot-authority.ts");
			const { grant, receipt } = readPilotAuthority(command + ".json");
			assert(grant.binding.clusterUid === clusterUid && receipt.owner === identity.status.userInfo.username &&
				Array.isArray(identity.status.userInfo.groups) && !identity.status.userInfo.groups.includes("system:masters") &&
				env.PILOT_WITHDRAWAL_DIRECTORY, invalidIdentity);
			const response = await io.kubectl(["get", "namespace", "agent-infra-deployer", "-o", "json"]);
			assert(response.status === 0, invalidTarget);
			const ns = JSON.parse(response.stdout).metadata;
			assert(ns.name === "agent-infra-deployer" && ns.uid === grant.namespaceUid && !ns.deletionTimestamp, invalidTarget);
			const action = command === "pilot-reader-verify" ? "verify" : command === "pilot-reader-withdraw" ? "withdraw" : "reconcile";
			report = await pilotReaderLease(action, grant, receipt, env.PILOT_WITHDRAWAL_DIRECTORY, io) + "\n";
		} else if (fourEntry) {
			const { fourEntryAccess } = await import("./four-entry-access.ts");
			const { readPilotAuthority } = await import("../pilot-authority.ts");
			assert(env.FOUR_ENTRY_RECORD_DIRECTORY, invalidArguments);
			report = await fourEntryAccess(command, {
				username: identity.status.userInfo.username, clusterUid, recordDirectory: env.FOUR_ENTRY_RECORD_DIRECTORY,
				readApproval: () => readPilotAuthority(command + ".json"),
			}, io);
		} else if (production) {
			const { installProductionFromDeployment } = await import("./production-installation.ts");
			requireUnchanged();
			// After identification the lane is a deployment input. Only the original
			// target remains usable for the client's named grant recovery.
			productionSelected = true;
			const requireDeploymentUnchanged = lane.requireUnchanged;
			let bound = command === "production-workloads" ? io.installation({ action: command }, requireDeploymentUnchanged) : undefined;
			await installProductionFromDeployment(command, { deploymentRoot: root, kubeconfig: config, kubeSystemUid: clusterUid, env }, {
				signal,
				protectedSource,
				requireDeploymentUnchanged,
				requireTargetUnchanged: kubeconfig.requireUnchanged,
				bindHelm(selection) {
					assert(!bound && selection.action === command, invalidArguments);
					const selected = io.installation(selection, requireDeploymentUnchanged);
					bound = selected;
					return selected.helm;
				},
				kubectl(args, input) {
					assert(bound, invalidArguments);
					return bound.kubectl(args, input);
				},
			});
		} else if (command === "status") {
			const { releases, objects, secrets } = await io.readStatus(clusterUid);
			const tables = [...releases, ...objects].map(({ output }) => output);
			const keys = secrets.map(secret => {
				const detail = secret.state === "present" ? secret.keys.join(" ") : secret.state;
				return `${secret.namespace}/${secret.name}: ${detail}\n`;
			});
			report = [...tables, ...keys].join("");
		} else if (previewInput) {
			await io.installPreviewInputs({ slot: "p1", kubeSystemUid: clusterUid, repository: repository?.repository }, previewInput);
		} else if (command === "secrets") {
			assert(repository, "RUNNER_INSTALL_REPOSITORY_INVALID");
			const { installRunnerSecretsFromDeployment } = await import("./secret-installation.ts");
			let clientSourceChanged = false;
			const bound = async <T>(request: () => Promise<T>) => {
				try { return await request(); }
				catch (error) {
					if (error instanceof Error && (error.message === sourceChanged || error.message === invalidKubeconfig))
						clientSourceChanged = true;
					throw error;
				}
			};
			await installRunnerSecretsFromDeployment({
				deploymentRoot: root,
				repository: repository.repository,
				githubAppJson: env.ARC_GITHUB_APP_JSON ?? "",
				githubAppKey: env.ARC_GITHUB_APP_KEY ?? "",
				deployerKey: env.DEPLOYER_DEPLOY_KEY ?? "",
				knownHosts: env.DEPLOYER_KNOWN_HOSTS ?? "",
				...(env.DEPLOYER_ACCEPTANCE_JSON && { acceptanceJson: env.DEPLOYER_ACCEPTANCE_JSON }),
			}, {
				signal,
				protectedSource,
				requireUnchanged() {
					assert(!clientSourceChanged, sourceChanged);
					requireUnchanged();
				},
				kubectl: (args, input) => bound(() => kubectl(args, input)),
				request: input => bound(() => io.logStorage.request(input)),
			});
		} else if (command === "preview-deploy") {
			const { installPreviewDeployFromDeployment } = await import("./preview-deploy-installation.ts");
			let clientSourceChanged = false;
			await installPreviewDeployFromDeployment({ deploymentRoot: root, env }, {
				signal,
				protectedSource,
				requireUnchanged() {
					assert(!clientSourceChanged, sourceChanged);
					requireUnchanged();
				},
				async kubectl(args, input) {
					try {
						return await kubectl(args, input);
					} catch (error) {
						// Referenced CA and credential files are verified inside the bound client.
						if (error instanceof Error && (error.message === sourceChanged || error.message === invalidKubeconfig))
							clientSourceChanged = true;
						throw error;
					}
				},
			});
		} else if (access) {
			await access({ cluster: { kubeSystemUid: clusterUid } }, { kubectl });
		} else if (arc) {
			await arc.install(io.installation);
		} else await installProductionHelmHistory(io);
	} finally {
		await io.close();
	}
	signal.throwIfAborted();
	return report;
}

if (import.meta.main) {
	const controller = new AbortController();
	const abort = () => controller.abort(new Error("RUNNER_INSTALL_INTERRUPTED"));
	const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
	for (const name of signals) process.on(name, abort);
	let failure: string | undefined;
	let report: string | undefined;
	try {
		report = await install(process.argv.slice(2), process.env, controller.signal);
	} catch (error) {
		failure = error instanceof Error && (error.message === "RUNNER_CLUSTER_UID_INVALID" || error.message === previewInputFailure ||
			/^RUNNER_(?:ARC|INSTALL|PRODUCTION_INSTALLATION|WORKLOAD|CACHE|RELEASE_SECRET|HISTORY|STORAGE|ACCESS|STATUS|PREVIEW_DEPLOY|SECRET)_[A-Z_]+$/u.test(error.message))
			? error.message : "RUNNER_INSTALL_FAILED";
	} finally {
		// Keep signal handlers active while events queued during synchronous cleanup are delivered.
		await setImmediate();
		if (controller.signal.aborted) failure = "RUNNER_INSTALL_INTERRUPTED";
		if (failure) {
			console.error(failure);
			process.exitCode = 1;
		} else if (report !== undefined) {
			process.stdout.write(report);
		}
		for (const name of signals) process.removeListener(name, abort);
	}
}

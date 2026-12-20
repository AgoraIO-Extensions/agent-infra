import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { realpathSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { historyInstallClient, protectedSource } from "./history-install-client.ts";
import { installProductionRead, installPreviewCertificate, installPreviewLogs, installPreviewStatus } from "./install-access.ts";
import { installProductionHelmHistory } from "./install-storage.ts";

const invalidArguments = "RUNNER_INSTALL_ARGUMENTS_INVALID";
const invalidLane = "RUNNER_INSTALL_PRODUCTION_LANE_INVALID";
const invalidTarget = "RUNNER_INSTALL_CLUSTER_UNVERIFIED";
const invalidIdentity = "RUNNER_INSTALL_IDENTITY_UNVERIFIED";
const invalidKubeconfig = "RUNNER_INSTALL_KUBECONFIG_INVALID";
const sourceChanged = "RUNNER_INSTALL_SOURCE_CHANGED";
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

async function install(args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
	const [command, ...options] = args;
	const access = accessCommands.get(command ?? "");
	assert(command === "production-history" || command === "status" || command === "preview-deploy" || access, invalidArguments);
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
	const requireUnchanged = () => {
		lane.requireUnchanged();
		kubeconfig.requireUnchanged();
	};
	const io = await historyInstallClient(config, env, signal, requireUnchanged);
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
		if (command === "status") {
			const { releases, objects, secrets } = await io.readStatus(clusterUid);
			const tables = [...releases, ...objects].map(({ output }) => output);
			const keys = secrets.map(secret => {
				const detail = secret.state === "present" ? secret.keys.join(" ") : secret.state;
				return `${secret.namespace}/${secret.name}: ${detail}\n`;
			});
			report = [...tables, ...keys].join("");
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
		failure = error instanceof Error && (error.message === "RUNNER_CLUSTER_UID_INVALID" ||
			/^RUNNER_(?:INSTALL|HISTORY|STORAGE|ACCESS|STATUS|PREVIEW_DEPLOY)_[A-Z_]+$/u.test(error.message))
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

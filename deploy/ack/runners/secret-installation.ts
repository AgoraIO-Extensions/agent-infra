import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { installRunnerSecrets } from "./install-runner-secrets.ts";
import { applyRunnerClusterManifest } from "./install-scale-sets.ts";
import { installRunnerLogStorage } from "./install-storage.ts";

const invalid = "RUNNER_SECRET_INSTALLATION_INPUT_INVALID";
const changed = "RUNNER_SECRET_INSTALLATION_SOURCE_CHANGED";
const interrupted = "RUNNER_SECRET_INSTALLATION_INTERRUPTED";
const timeout = "--request-timeout=30s";

type Credentials = Parameters<typeof installRunnerSecrets>[0];
type SelectedDeployment = Omit<Credentials, "kubeSystemUid"> & { deploymentRoot: string };
type ProtectedFile = { path: string; text: string; requireUnchanged(): void };
type Installer = Parameters<typeof installRunnerLogStorage>[0] & {
	/** Recheck the selected deployment, repository and the verified cluster and installer identity. */
	requireUnchanged(): void;
	protectedSource(path: string, error: string): ProtectedFile;
	signal: AbortSignal;
};

function deploymentUid(text: string) {
	const lane = JSON.parse(text);
	const uid: unknown = lane?.cluster?.kubeSystemUid;
	assert((lane?.environment === undefined || lane.environment === "prod") &&
		(lane?.namespace === undefined || lane.namespace === "agent-infra") &&
		(lane?.release === undefined || lane.release === "agent-infra") &&
		typeof uid === "string" && uid && !/[\s\u0000-\u001f\u007f]/u.test(uid));
	return uid;
}

function materialIdentity(path: string) {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat) return;
	// The existing credential reader validates modes, owner, content and safe filesystem aliases.
	// Retain the identity without a second read of the credential bytes.
	return [realpathSync(path), stat.dev, stat.ino, stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].join("\0");
}

/** Prepare runner credentials and storage using the same already verified installer. */
export async function installRunnerSecretsFromDeployment(
	{ deploymentRoot, ...credentials }: SelectedDeployment,
	io: Installer,
): Promise<void> {
	const { signal } = io;
	const sources: ProtectedFile[] = [];
	const materials: Array<[string, string | undefined]> = [];
	let sourceChanged = false;
	const checkSignal = () => { if (signal.aborted) throw new Error(interrupted); };
	const requireCurrent = () => {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		try {
			assert(realpathSync(deploymentRoot) === deploymentRoot);
			io.requireUnchanged();
			for (const source of sources) source.requireUnchanged();
			for (const [path, identity] of materials) assert(materialIdentity(path) === identity);
		} catch {
			sourceChanged = true;
			throw new Error(changed);
		}
		checkSignal();
	};
	const read = (relativePath: string) => {
		const path = join(deploymentRoot, relativePath);
		const source = io.protectedSource(path, invalid);
		assert(source.path === path && !/[\u0000\ufffd]/u.test(source.text));
		sources.push(source);
		return source.text;
	};
	async function guarded<T>(execute: () => Promise<T>) {
		await setImmediate();
		requireCurrent();
		try { return await execute(); } finally {
			await setImmediate();
			requireCurrent();
		}
	}
	checkSignal();
	try {
		assert(isAbsolute(deploymentRoot) && realpathSync(deploymentRoot) === deploymentRoot);
	} catch {
		throw new Error(invalid);
	}
	requireCurrent();
	let cluster: Parameters<typeof applyRunnerClusterManifest>[0];
	try {
		cluster = {
			kubeSystemUid: deploymentUid(read("environments/prod/lane.json")),
			clusterManifest: read("runners/cluster.yaml"),
		};
	} catch {
		checkSignal();
		throw new Error(invalid);
	}
	try {
		const { githubAppJson, githubAppKey, deployerKey, knownHosts, acceptanceJson } = credentials;
		for (const path of [githubAppJson, githubAppKey, deployerKey, knownHosts, acceptanceJson]) {
			if (typeof path === "string" && isAbsolute(path) && !path.split("/").includes(".."))
				materials.push([path, materialIdentity(path)]);
		}
	} catch {
		checkSignal();
		throw new Error("RUNNER_SECRET_MATERIAL_INVALID");
	}
	const commands: Parameters<typeof installRunnerLogStorage>[0] = {
		kubectl: (args, input) => guarded(() => {
			const command = args[0] === timeout ? args.slice(1) : args;
			assert(command.every(arg => !/^--request-timeout(?:=|$)/u.test(arg)), invalid);
			return io.kubectl([timeout, ...command], input);
		}),
		request: input => guarded(() => io.request(input)),
		delay: ms => guarded(() => io.delay ? io.delay(ms) : setTimeout(ms, undefined, { signal })),
	};
	try {
		await installRunnerSecrets({ ...credentials, kubeSystemUid: cluster.kubeSystemUid }, {
			kubectl: commands.kubectl,
			prepareClusterManifest: () => applyRunnerClusterManifest(cluster, commands),
			prepareLogStorage: () => installRunnerLogStorage(commands),
		});
	} catch (error) {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		if (error instanceof Error && /^(?:RUNNER_CLUSTER_UID_INVALID|RUNNER_SECRET_[A-Z_]+)$/u.test(error.message))
			throw new Error(error.message);
		throw new Error("RUNNER_SECRET_INSTALLATION_FAILED");
	}
}

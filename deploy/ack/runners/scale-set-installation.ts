import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { installCiRunners, installRunnerScaleSets } from "./install-scale-sets.ts";
import type { installationHelm } from "./installation-helm.ts";

const invalid = "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID";
const changed = "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED";
const interrupted = "RUNNER_ARC_INSTALL_INTERRUPTED";
const failed = "RUNNER_ARC_INSTALL_FAILED";
const repositoryPath = "runners/arc-chart-repository.txt";
// OCI repository components as accepted by Helm's ORAS reference parser.
const repositoryComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/u;

type HelmSelection = Parameters<typeof installationHelm>[0];
type Installer = Parameters<typeof installRunnerScaleSets>[1];
type BindInstallation = (selection: Readonly<HelmSelection>, requireUnchanged: () => void) => Installer;
type ProtectedFile = {
	path: string;
	text: string;
	requireUnchanged(): void;
};
type Source = {
	/** The same protected file reader used by the bound installation entry point. */
	protectedSource(path: string, error: string): ProtectedFile;
	/** Rechecks the caller's deployment root and any already selected target inputs. */
	requireUnchanged(): void;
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

function chartRepository(text: string) {
	assert(text.endsWith("\n"));
	const address = text.slice(0, -1);
	assert(!/\s/u.test(address) && /^oci:\/\/[a-z0-9.-]+(?::[1-9][0-9]*)?(?:\/[a-z0-9._-]+)+$/u.test(address));
	const url = new URL(address);
	assert(url.href === address && url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)));
	assert(url.pathname.slice(1).split("/").every(component => repositoryComponent.test(component)));
	return address;
}

function directoryIdentity(path: string) {
	assert(realpathSync(path) === path);
	const stat = lstatSync(path, { bigint: true });
	assert(stat.isDirectory());
	return `${stat.dev}:${stat.ino}`;
}

function repositoryIdentity(path: string) {
	const stat = lstatSync(path, { bigint: true });
	assert(stat.isFile() && stat.nlink === 1n);
	return `${stat.dev}:${stat.ino}`;
}

/** Select the ARC inputs before binding the verified target and one installation action. */
export function prepareRunnerScaleSetsFromDeployment(
	action: HelmSelection["action"],
	deploymentRoot: string,
	source: Source,
) {
	const { signal } = source;
	const checkSignal = () => {
		if (signal.aborted) throw new Error(interrupted);
	};
	const checks: Array<() => void> = [];
	let sourceChanged = false;
	const requireCurrent = () => {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		try {
			source.requireUnchanged();
			for (const check of checks) check();
		} catch {
			checkSignal();
			sourceChanged = true;
			throw new Error(changed);
		}
		checkSignal();
	};
	const text = (relativePath: string) => {
		checkSignal();
		const path = join(deploymentRoot, relativePath);
		const file = source.protectedSource(path, invalid);
		assert(file.path === path && typeof file.text === "string" && !/[\u0000\ufffd]/u.test(file.text));
		checks.push(() => file.requireUnchanged());
		return file.text;
	};
	const read = () => {
		checkSignal();
		try {
			assert(action === "apply" || action === "ci-runners");
			assert(isAbsolute(deploymentRoot));
			for (const path of [deploymentRoot, join(deploymentRoot, "runners"), join(deploymentRoot, "environments/prod")]) {
				const identity = directoryIdentity(path);
				checks.push(() => assert(directoryIdentity(path) === identity));
			}
		} catch {
			throw new Error(invalid);
		}
		requireCurrent();
		try {
			const kubeSystemUid = deploymentUid(text("environments/prod/lane.json"));
			const path = join(deploymentRoot, repositoryPath);
			const identity = repositoryIdentity(path);
			checks.push(() => assert(repositoryIdentity(path) === identity));
			const repository = chartRepository(text(repositoryPath));
			const common = {
				kubeSystemUid,
				clusterManifest: text("runners/cluster.yaml"),
			};
			const ciValues = text("runners/values-ci-runner.yaml");
			const ciCacheManifest = text("runners/ci-runner-image-cache.yaml");
			const helm = { chartRepository: repository, ciValues };
			const selection: HelmSelection = action === "ci-runners" ? { action, ...helm } : {
				action, ...helm,
				controllerValues: text("runners/values-controller.yaml"),
				runnerValues: text("runners/values-runner.yaml"),
				deployRunnerImage: text("runners/deploy-runner-image.txt").replace(/\n+$/u, ""),
			};
			return { input: { ...common, ciCacheManifest }, selection: Object.freeze(selection) };
		} catch {
			checkSignal();
			throw new Error(invalid);
		}
	};
	const { input, selection } = read();
	requireCurrent();

	async function guarded<T>(execute: () => Promise<T>): Promise<T> {
		requireCurrent();
		try {
			return await execute();
		} finally {
			requireCurrent();
		}
	}
	let started = false;
	return Object.freeze({
		kubeSystemUid: input.kubeSystemUid,
		requireUnchanged: requireCurrent,
		async install(bind: BindInstallation) {
			requireCurrent();
			assert(!started, failed);
			started = true;
			try {
				const io = bind(selection, requireCurrent);
				const kubectl = io.kubectl.bind(io);
				const helm = io.helm.bind(io);
				const request = io.request.bind(io);
				const delay = io.delay?.bind(io);
				const client: Installer = {
					kubectl: (args, body) => guarded(() => kubectl(args, body)),
					helm: (args, body) => guarded(() => helm(args, body)),
					request: input => guarded(() => request(input)),
					delay: delay && (ms => guarded(() => delay(ms))),
				};
				if (selection.action === "ci-runners") await installCiRunners({ ...input, ...selection }, client);
				else await installRunnerScaleSets({ ...input, ...selection }, client);
				requireCurrent();
			} catch (error) {
				// The ARC steps normalize command failures, so report a latched source change first.
				checkSignal();
				if (sourceChanged) throw new Error(changed);
				if (error instanceof Error && /^RUNNER_ARC_[A-Z_]+$/u.test(error.message)) throw new Error(error.message);
				throw new Error(failed);
			}
		},
	});
}

/** Use an already verified installation client when no separate selection phase is needed. */
export async function installRunnerScaleSetsFromDeployment(
	action: HelmSelection["action"],
	{ deploymentRoot }: { deploymentRoot: string },
	io: Source & { installation: BindInstallation },
) {
	const selected = prepareRunnerScaleSetsFromDeployment(action, deploymentRoot, io);
	await selected.install(io.installation.bind(io));
}

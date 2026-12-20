import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { installCiRunners, installRunnerScaleSets } from "./install-scale-sets.ts";

const invalid = "RUNNER_ARC_DEPLOYMENT_INPUT_INVALID";
const changed = "RUNNER_ARC_DEPLOYMENT_INPUT_CHANGED";
const interrupted = "RUNNER_ARC_INSTALL_INTERRUPTED";

type SelectedDeployment = {
	deploymentRoot: string;
	chartRepository: string;
};
type ProtectedFile = {
	path: string;
	text: string;
	requireUnchanged(): void;
};
type Installer = Parameters<typeof installRunnerScaleSets>[1] & {
	/** The same protected file reader used by the bound installation entry point. */
	protectedSource(path: string, error: string): ProtectedFile;
	/** Rechecks the approved deployment selection, chart repository and installer target. */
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

/** Load ARC inputs for an already selected deployment and use its bound installation client. */
export async function installRunnerScaleSetsFromDeployment(
	action: "apply" | "ci-runners",
	{ deploymentRoot, chartRepository }: SelectedDeployment,
	io: Installer,
) {
	const { signal } = io;
	const checkSignal = () => {
		if (signal.aborted) throw new Error(interrupted);
	};
	const sources: ProtectedFile[] = [];
	let sourceChanged = false;
	const requireCurrent = () => {
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		try {
			assert(realpathSync(deploymentRoot) === deploymentRoot);
			io.requireUnchanged();
			for (const source of sources) source.requireUnchanged();
		} catch {
			sourceChanged = true;
			throw new Error(changed);
		}
		checkSignal();
	};
	const text = (relativePath: string) => {
		checkSignal();
		const path = join(deploymentRoot, relativePath);
		const source = io.protectedSource(path, invalid);
		// The reader returns the canonical path and decoded UTF-8. Refuse redirected or lossy input.
		assert(source.path === path && typeof source.text === "string" && !/[\u0000\ufffd]/u.test(source.text));
		sources.push(source);
		return source.text;
	};
	const prepare = () => {
		checkSignal();
		try {
			assert(action === "apply" || action === "ci-runners");
			assert(isAbsolute(deploymentRoot) && realpathSync(deploymentRoot) === deploymentRoot);
		} catch {
			throw new Error(invalid);
		}
		requireCurrent();
		try {
			const input = {
				kubeSystemUid: deploymentUid(text("environments/prod/lane.json")),
				chartRepository,
				clusterManifest: text("runners/cluster.yaml"),
				ciValues: text("runners/values-ci-runner.yaml"),
				ciCacheManifest: text("runners/ci-runner-image-cache.yaml"),
			};
			if (action === "ci-runners") return { action, input } as const;
			return {
				action, input: {
					...input,
					controllerValues: text("runners/values-controller.yaml"),
					runnerValues: text("runners/values-runner.yaml"),
					deployRunnerImage: text("runners/deploy-runner-image.txt").replace(/\n+$/u, ""),
				},
			} as const;
		} catch {
			checkSignal();
			throw new Error(invalid);
		}
	};

	async function guarded<T>(execute: () => Promise<T>): Promise<T> {
		requireCurrent();
		try {
			return await execute();
		} finally {
			requireCurrent();
		}
	}
	const prepared = prepare();
	const kubectl = io.kubectl.bind(io);
	const helm = io.helm.bind(io);
	const request = io.request.bind(io);
	const delay = io.delay?.bind(io);
	const client: Parameters<typeof installRunnerScaleSets>[1] = {
		kubectl: (args, body) => guarded(() => kubectl(args, body)),
		helm: (args, body) => guarded(() => helm(args, body)),
		request: input => guarded(() => request(input)),
		delay: delay && (ms => guarded(() => delay(ms))),
	};
	try {
		if (prepared.action === "ci-runners") await installCiRunners(prepared.input, client);
		else await installRunnerScaleSets(prepared.input, client);
		requireCurrent();
	} catch (error) {
		// ARC translates command failures into fixed errors, so keep guard failures separately.
		checkSignal();
		if (sourceChanged) throw new Error(changed);
		if (error instanceof Error && /^RUNNER_ARC_[A-Z_]+$/u.test(error.message)) throw new Error(error.message);
		throw new Error("RUNNER_ARC_INSTALL_FAILED");
	}
}

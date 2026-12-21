import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { privateBytesSync } from "../private-input.ts";
import { installProductionImageCacheAccess } from "./install-production-caches.ts";
import { installProductionReleaseSecrets } from "./install-production-release-secrets.ts";
import { installProductionWorkloads } from "./install-production-workloads.ts";
import { roleName as cacheGrant } from "./production-cache-access.ts";
import { productionInstallationInputs } from "./production-installation-inputs.ts";
import { loadProductionEvaluationInstaller } from "./production-installer-source.ts";
import { name as secretGrant } from "./production-release-secret-policy.ts";

const invalid = "RUNNER_PRODUCTION_INSTALLATION_INPUT_INVALID";
const changed = "RUNNER_PRODUCTION_INSTALLATION_SOURCE_CHANGED";
const interrupted = "RUNNER_PRODUCTION_INSTALLATION_INTERRUPTED";
const targetChanged = "RUNNER_PRODUCTION_INSTALLATION_TARGET_CHANGED";
const release = "agent-infra";
const dedicatedHistory = "agent-infra-helm-history";
const repository = "AgoraIO-Extensions/agent-infra";
const publishedPrefix = "ghcr.io/" + repository.toLowerCase();
const atom = (value: unknown): value is string => typeof value === "string" && !!value && !/[\s\u0000-\u001f\u007f]/u.test(value);
const fullSha = /^[0-9a-f]{40}$/u;
const overrides = /^(?:HELM_KUBE|KUBE_|KUBECTL_|KUBERNETES_|KUBECONFIG$|(?:HTTP|HTTPS|ALL|NO)_PROXY$|SSL_CERT_(?:FILE|DIR)$)/iu;
const grants = {
	"production-caches": ["ClusterRoleBinding", cacheGrant],
	"production-workloads": ["RoleBinding", "production-deployer-release-workloads"],
	"production-secrets": ["RoleBinding", secretGrant],
} as const;

type Action = keyof typeof grants;
type SecretIO = Parameters<typeof installProductionReleaseSecrets>[1];
type ProtectedFile = { path: string; text: string; requireUnchanged(): void };
export type ProductionHelmSelection = Readonly<
	{ action: "production-caches"; historyNamespace: typeof release | typeof dedicatedHistory } |
	{ action: "production-secrets"; deploymentRoot: string; selectedChart(): string }
>;
type Installer = Omit<SecretIO, "prepare" | "helm"> & {
	signal: AbortSignal;
	/** Bind one verified source selection to Helm on the already selected installer target. */
	bindHelm(selection: ProductionHelmSelection): SecretIO["helm"];
	protectedSource(path: string, error: string): ProtectedFile;
	/** Recheck the approved deployment checkout, including imports and material used by the renderer. */
	requireDeploymentUnchanged(): void;
	/** Recheck the bound kubeconfig, dependencies and selected installer target. */
	requireTargetUnchanged(): void;
};
type Selection = {
	deploymentRoot: string;
	/** Canonical kubeconfig for the same context and endpoint as the bound commands. */
	kubeconfig: string;
	kubeSystemUid: string;
	env: NodeJS.ProcessEnv;
};

function canonical(path: string) {
	assert(isAbsolute(path) && realpathSync(path) === path);
	return path;
}

function json(source: string) {
	assert(!/[\u0000\ufffd]/u.test(source));
	return JSON.parse(source);
}

function selectedLane(text: string, uid: string, historyOverride?: string) {
	const lane = json(text);
	assert((lane?.environment === undefined || lane.environment === "prod") && lane?.release === release &&
		lane.namespace === release && atom(uid) && lane.cluster?.kubeSystemUid === uid);
	const history = historyOverride ?? lane.helmHistoryNamespace ?? release;
	assert(history === release || history === dedicatedHistory);
	return {
		lane: { release, namespace: release, helmHistoryNamespace: history, cluster: { kubeSystemUid: uid } } as const,
		explicitHistory: historyOverride !== undefined || lane.helmHistoryNamespace !== undefined,
		registryRead: lane.standardTemplateRegistry?.credentialsSecretRef?.name as unknown,
	};
}

function recovery(action: Action, args: string[], input: string | undefined, attempted: boolean) {
	if (!attempted) return false;
	const [kind, name] = grants[action];
	const scope = kind === "RoleBinding" ? ["-n", release] : [];
	const reads = [kind, kind.toLowerCase()].map(resource =>
		[...scope, "get", resource, name, "--ignore-not-found", "-o", "json"].join("\0"));
	const route = "/apis/rbac.authorization.k8s.io/v1/" + (scope.length ? "namespaces/" + release + "/rolebindings/" : "clusterrolebindings/") + name;
	if (reads.includes(args.join("\0")) && input === undefined) return true;
	if (input === undefined || args.join("\0") !== ["delete", "--raw", route, "-f", "-"].join("\0")) return false;
	const deletion = json(input);
	return deletion?.apiVersion === "v1" && deletion.kind === "DeleteOptions" &&
		atom(deletion.preconditions?.uid) && atom(deletion.preconditions?.resourceVersion);
}

function grantAttempt(action: Action, args: string[], input?: string) {
	if (args.join("\0") !== ["create", "-f", "-", "-o", "json"].join("\0") || input === undefined) return false;
	const value = json(input);
	const [kind, name] = grants[action];
	return value?.kind === kind && value.metadata?.name === name;
}

/** Assemble a production installation after the caller has verified cluster UID and installer identity. */
export async function installProductionFromDeployment(
	action: Action,
	{ deploymentRoot, kubeconfig, kubeSystemUid, env }: Selection,
	io: Installer,
) {
	const { signal } = io;
	const files: ProtectedFile[] = [];
	let installer: Awaited<ReturnType<typeof loadProductionEvaluationInstaller>>["installer"] | undefined;
	let requireMaterialsUnchanged: (() => void) | undefined;
	let sourceChanged = false;
	let lostTarget = false;
	let attempted = false;
	const checkSignal = () => { if (signal.aborted) throw new Error(interrupted); };
	const checkTarget = () => {
		checkSignal();
		if (lostTarget) throw new Error(targetChanged);
		try { io.requireTargetUnchanged(); } catch {
			lostTarget = true;
			throw new Error(targetChanged);
		}
		checkSignal();
	};
	const read = (path: string) => {
		checkSignal();
		const source = io.protectedSource(path, invalid);
		assert(source.path === path);
		files.push(source);
		return source.text;
	};
	const requireCurrent = (tools = false) => {
		checkTarget();
		if (sourceChanged) throw new Error(changed);
		try {
			canonical(deploymentRoot);
			io.requireDeploymentUnchanged();
			for (const file of files) file.requireUnchanged();
			requireMaterialsUnchanged?.();
			if (tools) installer?.requireUnchanged();
		} catch {
			sourceChanged = true;
			throw new Error(changed);
		}
		checkSignal();
	};
	const prepare = () => {
		try {
			canonical(deploymentRoot);
			canonical(kubeconfig);
			assert(env.AGENT_INFRA_KUBECONFIG === undefined || env.AGENT_INFRA_KUBECONFIG === kubeconfig);
			return selectedLane(read(join(deploymentRoot, "environments/prod/lane.json")), kubeSystemUid, env.AGENT_INFRA_HELM_HISTORY_NAMESPACE);
		} catch {
			checkSignal();
			throw new Error(invalid);
		}
	};
	assert(Object.hasOwn(grants, action), invalid);
	requireCurrent();
	const { lane, explicitHistory, registryRead } = prepare();
	requireCurrent();
	const sourceEnv = { ...env };
	let approvedManifest: unknown;
	try {
		const releasePath = canonical(sourceEnv.AGENT_INFRA_RELEASE_FILE ?? "");
		const app = canonical(sourceEnv.AGENT_INFRA_SOURCE_WORKTREE ?? "");
		const chart = canonical(sourceEnv.AGENT_INFRA_CHART_DIR ?? "");
		assert(fullSha.test(sourceEnv.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA ?? ""));
		const releaseText = read(releasePath);
		assert(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(privateBytesSync(releasePath)) === releaseText);
		const selected = json(releaseText);
		assert(selected?.source?.repository === repository && fullSha.test(selected.source.sha) &&
			!Object.hasOwn(selected.source, "previewSlot") && !Object.hasOwn(selected.source, "branchSha256"));
		for (const name of ["values-prod.yaml", "values-generic-chart-prod.yaml"]) read(join(deploymentRoot, name));
		if (action === "production-secrets") {
			assert((!explicitHistory || lane.helmHistoryNamespace === dedicatedHistory) && atom(registryRead));
			approvedManifest = json(read(join(deploymentRoot, ".secrets/prod/secrets.json")));
		}
		requireMaterialsUnchanged = productionInstallationInputs(deploymentRoot, selected.source.sha, {
			pending: action !== "production-secrets",
		});
		const expectedHistory = lane.helmHistoryNamespace;
		const nativePath = process.env.PATH;
		const configuredHistory = selectedLane(files[0]!.text, kubeSystemUid).lane.helmHistoryNamespace;
		const requireNativeTarget = () => {
			if (action !== "production-workloads") return;
			assert(process.env.PATH === nativePath &&
				process.env.KUBECTL_KUBERC === "false" &&
				(process.env.AGENT_INFRA_HELM_HISTORY_NAMESPACE ?? configuredHistory) === expectedHistory &&
				Object.entries(process.env).every(([key, value]) => !value || key === "KUBECTL_KUBERC" || !overrides.test(key)));
		};
		requireNativeTarget();
		const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !overrides.test(key)));
		const loaderEnv = {
			...childEnv, AGENT_INFRA_CHART_DIR: chart,
			AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: sourceEnv.AGENT_INFRA_PRODUCTION_EXECUTOR_SHA,
			AGENT_INFRA_EVALUATION_RENDERER_MODULE: sourceEnv.AGENT_INFRA_EVALUATION_RENDERER_MODULE,
			AGENT_INFRA_KUBECONFIG: kubeconfig, KUBECTL_KUBERC: "false",
			AGENT_INFRA_SOURCE_WORKTREE: app, AGENT_INFRA_RELEASE_FILE: releasePath,
		};
		const work = mkdtempSync(join(realpathSync(tmpdir()), "runner-production-"));
		try {
			await setImmediate();
			requireCurrent();
			const guarded = async <T>(execute: () => Promise<T>, verify = requireCurrent) => {
				await setImmediate();
				verify();
				try { return await execute(); } finally {
					await setImmediate();
					verify();
				}
			};
			const verifyRecovery = () => {
				try {
					requireCurrent(action === "production-secrets");
				} catch (error) {
					if (!(error instanceof Error && error.message === changed)) throw error;
					// Source drift still fails the install. Preserve the named response so the
					// installer can verify this attempt and withdraw it on the same target.
					checkTarget();
				}
			};
			const kubectl: SecretIO["kubectl"] = async (args, input) => {
				const command = args[0]?.startsWith("--request-timeout=") ? args.slice(1) : args;
				if (recovery(action, command, input, attempted))
					return guarded(() => io.kubectl(args, input), verifyRecovery);
				const granting = grantAttempt(action, command, input);
				return guarded(() => {
					attempted ||= granting;
					return io.kubectl(args, input);
				}, () => requireCurrent(granting || (attempted && action === "production-secrets")));
			};
			const commands = {
				kubectl,
				delay: (ms: number) => guarded(() => io.delay ? io.delay(ms) : setTimeout(ms, undefined, { signal })),
			};
			const bindHelm = (selected: ProductionHelmSelection): SecretIO["helm"] => {
				const verify = () => requireCurrent(true);
				verify();
				const helm = io.bindHelm(Object.freeze(selected));
				verify();
				return (args, options, input) => guarded(() => helm(args, options, input), verify);
			};
			const selection = { publishedPrefix };
			if (action === "production-secrets") {
				assert(atom(registryRead));
				const loaded = await guarded(() => loadProductionEvaluationInstaller(work, { env: loaderEnv }));
				installer = loaded.installer;
				return await installProductionReleaseSecrets({ ...lane, helmHistoryNamespace: dedicatedHistory }, {
					...commands,
					helm: bindHelm({
						action, deploymentRoot,
						selectedChart() {
							requireCurrent(true);
							return loaded.installer.chart;
						},
					}),
					prepare: async () => ({
						app: deploymentRoot, selection, approvedManifest, registryRead,
						installer: loaded.installer, requireEnvironmentUnchanged: () => requireCurrent(true),
					}),
				});
			}
			const loaded = await guarded(() => loadProductionEvaluationInstaller(work, { env: loaderEnv, workloadAdoption: true }));
			installer = loaded.installer;
			const shared = { app: deploymentRoot, selection, work, kubeconfig, installer: loaded.installer };
			if (action === "production-caches") {
				return await installProductionImageCacheAccess(lane, {
					...commands,
					helm: bindHelm({ action, historyNamespace: lane.helmHistoryNamespace }),
					prepare: async () => ({
						...shared, workload: {
							renderSelectedProductionWorkloadCandidate: input =>
								guarded(() => loaded.workload.renderSelectedProductionWorkloadCandidate(input)),
						},
					}),
				});
			}
			return await installProductionWorkloads({
				...commands,
				prepare: async () => ({
					...shared, workload: {
						async prepareSelectedProductionWorkloadAdoption(input) {
							const candidate = await guarded(() => {
								requireNativeTarget();
								return loaded.workload.prepareSelectedProductionWorkloadAdoption(input);
							});
							return {
								...candidate,
								requireUnchanged() {
									requireCurrent(true);
									requireNativeTarget();
									candidate.requireUnchanged();
									requireCurrent(true);
								},
							};
						},
					},
				}),
			});
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	} catch (error) {
		checkTarget();
		if (sourceChanged) throw new Error(changed);
		if (error instanceof Error && /^(?:RUNNER_(?:CACHE|WORKLOAD|RELEASE_SECRET|PRODUCTION_INSTALLATION)_[A-Z_]+|DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID)$/u.test(error.message))
			throw new Error(error.message);
		throw new Error(invalid);
	}
}

import { execFileSync } from "node:child_process";
import { linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseAllDocuments } from "yaml";
import { preflightCapacityInputSha256, profileKey } from "./preflight-results.ts";
import { cacheResultReader, parseCacheJson, readCacheInputs, type CacheInputs } from "./template-preflight-cache-inputs.ts";
import { cacheSdkAuthority, readCacheLedger } from "./template-preflight-cache-ledger.ts";
import { verifyTemplatePreflightLive } from "./template-preflight-live.ts";
import type { verifyTemplatePreflightMount } from "./template-preflight-mount.ts";
import { checkTemplatePreflightTarget } from "./template-preflight-target.ts";

type Live = Parameters<typeof verifyTemplatePreflightLive>[0];
type WorkerReadback = NonNullable<Live["workerReadback"]>;
type Placement = Pick<WorkerReadback, "codexAcsPlacementV1">;
type Selected = { worktree: string; toolsSha: string };
type Mount = Parameters<typeof verifyTemplatePreflightMount>[0];
type MountSelection = Extract<Mount, { kind: "sdk" }>;
type Mode = "mount" | "live";

const mountInvalid = "PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID";
const inputInvalid = "TEMPLATE_PREFLIGHT_INPUT_INVALID";
const sourceInvalid = "PREFLIGHT_SOURCE_INVALID";
const toolDrift = "PREFLIGHT_PROTECTED_TOOL_DRIFT";
const kubeconfigInvalid = "PREFLIGHT_KUBECONFIG_INVALID";
const ordinaryUnavailable = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";
const publicFailures = new Set([
	inputInvalid, mountInvalid, sourceInvalid, kubeconfigInvalid, ordinaryUnavailable,
	"PREFLIGHT_CAPACITY_DECLARATION_INVALID", "PREFLIGHT_INSTALLATION_INVALID", "PREFLIGHT_RELEASE_SOURCE_MISMATCH",
	"PREFLIGHT_NAMESPACE_READ_FAILED", "PREFLIGHT_CLUSTER_MISMATCH", "PREFLIGHT_NAMESPACE_MISMATCH",
	"PREFLIGHT_APP_CAPACITY_UNSUPPORTED", toolDrift,
	"SESSION_RECOVERY_EXECUTOR_UNAVAILABLE", "SESSION_RECOVERY_MEASUREMENT_UNAVAILABLE",
	"RETAINED_SDK_CAPACITY_INPUT_DRIFT", "RETAINED_SDK_CAPACITY_MISSING",
	"RETAINED_SDK_CAPACITY_MOUNT_DRIFT", "RETAINED_SDK_CAPACITY_AMBIGUOUS",
	"PREFLIGHT_LIVE_PROFILES_UNAVAILABLE", "PREFLIGHT_LIVE_CURRENT_CAPACITY_MISSING",
	"PREFLIGHT_LIVE_WORKER_UNAVAILABLE", "PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT", "CAPACITY_WORKER_COMPUTE_DRIFT",
]);
const sdkFailures = /^RETAINED_SDK_CAPACITY_(?:INPUT_DRIFT|MISSING|MOUNT_DRIFT|AMBIGUOUS)$/u;
const sourcePattern = /^[a-f0-9]{40}$/u;

function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function snapshot(path: string) {
	const before = lstatSync(path, { bigint: true });
	requireValue(before.isFile(), inputInvalid);
	const contents = readFileSync(path, "utf8");
	const check = () => {
		const current = lstatSync(path, { bigint: true });
		requireValue(current.isFile() && before.dev === current.dev && before.ino === current.ino &&
			before.ctimeNs === current.ctimeNs && before.size === current.size, inputInvalid);
	};
	check();
	return { contents, check };
}

async function verifyAppSource(root: string, environment: string, inputs: CacheInputs) {
	const { verifyCapacitySource } = inputs;
	if (verifyCapacitySource) return { worktree: inputs.worktree, check(source: string) {
		requireValue(source === inputs.sourceSha, sourceInvalid);
		verifyCapacitySource();
	} };
	const { deploymentTools }: { deploymentTools(env: string, source: string): Selected } =
		await import(pathToFileURL(join(root, "scripts", "deployment-release.mjs")).href);
	const { worktree, toolsSha } = deploymentTools(environment, inputs.sourceSha);
	const check = (source: string) => {
		requireValue(source === inputs.sourceSha && isAbsolute(worktree) && sourcePattern.test(toolsSha), sourceInvalid);
		const current = deploymentTools(environment, source);
		requireValue(current.worktree === worktree && current.toolsSha === toolsSha, sourceInvalid);
		const git = (...args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", worktree, ...args],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();
		requireValue(git("rev-parse", "HEAD") === toolsSha && !git("status", "--porcelain", "--untracked-files=all") &&
			lstatSync(join(worktree, "packages/model-catalog/dist/index.mjs")).isFile(), sourceInvalid);
	};
	return { worktree, async check(source: string) {
		try {
			check(source);
			// The earlier cache selection must have opened the very same App module.
			const selected = await import(pathToFileURL(join(worktree, "deploy/ack/workload-capacity.ts")).href);
			requireValue(selected === inputs.capacityTools, sourceInvalid);
			check(source);
		} catch { throw new Error(sourceInvalid); }
	} };
}

function checkedKubeconfig() {
	const file = process.env.AGENT_INFRA_KUBECONFIG ?? "";
	try {
		requireValue(isAbsolute(file) && !/[\r\n\0]/u.test(file) && realpathSync(file) === file, kubeconfigInvalid);
		const entry = lstatSync(file);
		requireValue(entry.isFile() && entry.uid === process.getuid?.() && (entry.mode & 0o077) === 0, kubeconfigInvalid);
		return file;
	} catch { throw new Error(kubeconfigInvalid); }
}

function readOnlyKubectl(kubeconfig: string) {
	return (...args: string[]) => execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], {
		encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024, timeout: 35_000,
	});
}

function renderedIngressClass(manifest: string | undefined, namespace: string) {
	if (manifest === undefined) return;
	const ingresses = parseAllDocuments(manifest).map(document => {
		requireValue(document.errors.length === 0, inputInvalid);
		return document.toJSON();
	}).filter(object => object?.kind === "Ingress" && object.metadata?.name === "agent-infra-web" &&
		(object.metadata.namespace ?? namespace) === namespace);
	if (!ingresses.length) return;
	const name = ingresses[0]?.spec?.ingressClassName;
	requireValue(ingresses.length === 1 && typeof name === "string" && name.trim(), inputInvalid);
	return name;
}

function results(inputs: CacheInputs) {
	const read = cacheResultReader(inputs.secrets);
	const profilesFile = join(inputs.imageDirectory ?? join(inputs.secrets, "config"), profileKey);
	let profiles: Buffer | undefined;
	return {
		read, readProfiles() {
			const current = read(profilesFile);
			requireValue(!profiles || profiles.equals(current), mountInvalid);
			return profiles ??= current;
		},
		readCapacity(hash: string) {
			requireValue(/^[a-f0-9]{64}$/u.test(hash), mountInvalid);
			return read(join(inputs.secrets, "evidence", "capacity", `${hash}.json`));
		},
	};
}

async function verifyMount(inputs: CacheInputs, mode: Mode, manifest: string | undefined, selected: ReturnType<typeof results>) {
	if (!inputs.sdkPlan) return;
	try {
		requireValue(manifest !== undefined && inputs.executorFile, mountInvalid);
		const proofFile = process.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
		const protectedApply = proofFile !== undefined;
		if (protectedApply) requireValue(isAbsolute(proofFile), mountInvalid);
		if (protectedApply || process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE !== undefined) checkedKubeconfig();
		const ledger = await readCacheLedger(inputs, { requireAdoption: true });
		inputs.verifyCapacitySource?.();
		requireValue(!protectedApply || ledger, mountInvalid);
		const protection: MountSelection["protection"] = protectedApply && ledger
			? { kind: "protected-apply", sourceSha: inputs.sourceSha, ledger }
			: { kind: "unprotected" };
		const selectedMode: MountSelection["mode"] = mode === "mount" ? {
			kind: "archive", archiveFile: process.env.AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE ?? "",
			capacityInputSha256: preflightCapacityInputSha256(inputs.capacityBytes, inputs.compute),
		} : { kind: "live" };
		const moduleFile = inputs.executorFile("deploy/ack/template-preflight-mount.ts");
		requireValue(moduleFile, mountInvalid);
		const implementation: { verifyTemplatePreflightMount: typeof verifyTemplatePreflightMount } =
			await import(pathToFileURL(moduleFile).href);
		inputs.verifyCapacitySource?.();
		requireValue(typeof implementation.verifyTemplatePreflightMount === "function", mountInvalid);
		implementation.verifyTemplatePreflightMount({
			kind: "sdk", sourceSha: inputs.sourceSha, plan: inputs.sdkPlan, manifest, protection, mode: selectedMode,
			results: { ...selected, authority: process.env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE === undefined
				? { kind: "same-source" }
				: { kind: "originals", read: () => {
					const authority = cacheSdkAuthority(inputs, ledger, selected.read, () => {});
					requireValue(authority, "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
					return authority;
				} } },
		});
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		throw new Error(sdkFailures.test(code) || code === sourceInvalid || code === toolDrift ? code : mountInvalid);
	}
}

async function runVerification(root: string, environment: string, mode: Mode, rendered: string | undefined, output: string | undefined) {
	const render = rendered === undefined ? undefined : snapshot(rendered);
	const inputs = await readCacheInputs(root, environment, rendered);
	render?.check();
	if (mode === "mount" && !inputs.sdkPlan) return;
	const source = await verifyAppSource(root, environment, inputs);
	const selected = results(inputs);
	if (mode === "mount") {
		await source.check(inputs.sourceSha);
		render?.check();
		await verifyMount(inputs, mode, render?.contents, selected);
		inputs.verifyCapacitySource?.();
		return;
	}

	const kubeconfig = checkedKubeconfig();
	const kubectl = readOnlyKubectl(kubeconfig);
	const context = await checkTemplatePreflightTarget({
		context: inputs.context, capacity: inputs.capacity, templatesManifest: inputs.templatesManifest, kubeconfig,
		readNamespace: name => {
			inputs.verifyCapacitySource?.();
			return JSON.parse(kubectl("get", "namespace", name, "-o", "json"));
		},
		verifySource: source.check,
	}).catch(error => {
		inputs.verifyCapacitySource?.();
		throw error;
	});
	const required = environment === "prod" && (process.env.AGENT_INFRA_PRODUCTION_IDENTITY === "service-account" ||
		Boolean(process.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY));
	const resources = await inputs.upstream<typeof import("../../packages/platform-core/src/workload-resource-configuration.ts")>(
		"packages/platform-core/src/workload-resource-configuration.ts");
	const { workloadResourceConfigurationHashV1 } = resources;
	const plan = { current: inputs.current, retained: inputs.retained, resourceConfigurationHash: workloadResourceConfigurationHashV1(inputs.policy) };
	let workerReadback: WorkerReadback | undefined;
	if (output === undefined && !required) {
		const { templatePlacement }: { templatePlacement(worktree: string): Promise<Placement> } =
			await import(pathToFileURL(join(root, "scripts", "template-placement.mjs")).href);
		const placement = await templatePlacement(source.worktree);
		requireValue(typeof placement?.codexAcsPlacementV1 === "function", "PREFLIGHT_LIVE_WORKER_UNAVAILABLE");
		workerReadback = { kubectl: (...args) => {
			inputs.verifyCapacitySource?.();
			return kubectl(...args);
		}, workloadResourceConfigurationHashV1, compute: inputs.compute,
			codexAcsPlacementV1: placement.codexAcsPlacementV1 };
	}

	const verify = (declaration: string | undefined, report: (line: string) => void) => verifyTemplatePreflightLive({
		namespace: context.namespace, capacity: inputs.capacity as Live["capacity"],
		sessionRuntimePlacement: inputs.policy.sessionRuntimePlacement, plan,
		verifyMount: async () => {
			render?.check();
			await verifyMount(inputs, mode, render?.contents, selected);
			if (workerReadback && environment !== "prod") {
				workerReadback.ingressClassName = renderedIngressClass(render?.contents, context.namespace);
			}
		},
		readProfiles: () => {
			const file = parseCacheJson(selected.readProfiles());
			requireValue(file.schemaVersion === 1 && Array.isArray(file.profiles), "PREFLIGHT_LIVE_PROFILES_UNAVAILABLE");
			return file.profiles;
		},
		ordinaryReadback: { required, output: declaration, manifest: render?.contents },
		workerReadback, report,
	});
	if (!inputs.verifyCapacitySource) return verify(output, console.log);

	// Publish the declaration and diagnostics only after the last source check.
	const reports: string[] = [];
	let directory: string | undefined;
	try {
		let pending: string | undefined;
		if (output !== undefined) {
			try {
				requireValue(!/[\r\n\0]/u.test(output), ordinaryUnavailable);
				directory = mkdtempSync(join(dirname(output), ".preflight-verify-"));
				pending = join(directory, "declaration.json");
			} catch { throw new Error(ordinaryUnavailable); }
		}
		inputs.verifyCapacitySource();
		try { await verify(pending, line => { reports.push(line); }); }
		catch (error) {
			inputs.verifyCapacitySource();
			throw error;
		}
		inputs.verifyCapacitySource();
		render?.check();
		if (pending !== undefined && output !== undefined) {
			try { linkSync(pending, output); }
			catch { throw new Error(ordinaryUnavailable); }
		}
		for (const line of reports) console.log(line);
	} finally {
		if (directory) rmSync(directory, { recursive: true, force: true });
	}
}

/** Read-only subcommands also accept a deployment root chosen by the protected caller. */
export async function templatePreflightVerifyCommand(argv: string[], selectedRoot?: string) {
	try {
		const { values, tokens } = parseArgs({ args: argv, tokens: true, options: {
			"deployment-root": { type: "string" }, env: { type: "string" }, rendered: { type: "string" },
			"verify-live": { type: "boolean" }, "verify-capacity-mount": { type: "boolean" },
			"ordinary-readback-input": { type: "string" }, retained: { type: "boolean" },
			"cache-status": { type: "boolean" }, force: { type: "boolean" }, "recover-cleanup": { type: "string" },
		} });
		const names = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
		requireValue(new Set(names).size === names.length, inputInvalid);
		const live = values["verify-live"] === true;
		const mount = values["verify-capacity-mount"] === true;
		const rendered = values.rendered;
		const output = values["ordinary-readback-input"];
		const environment = values.env;
		if (mount && (environment !== "prod" || !isAbsolute(rendered ?? "") || live || values.retained ||
			values["cache-status"] || values.force || values["recover-cleanup"] !== undefined)) {
			process.stderr.write(mountInvalid + "\n");
			return 2;
		}
		if (live && values.retained) {
			process.stderr.write("--verify-live and --retained are separate runs\n");
			return 2;
		}
		requireValue((mount || live) && !values["cache-status"] && values["recover-cleanup"] === undefined &&
			environment && /^[a-z][a-z0-9-]{0,30}$/u.test(environment), inputInvalid);
		if (output !== undefined) requireValue(live && environment === "prod" && isAbsolute(output) &&
			isAbsolute(rendered ?? "") && isAbsolute(process.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY ?? ""), ordinaryUnavailable);
		const root = values["deployment-root"] ?? selectedRoot;
		requireValue(root && isAbsolute(root) && (!selectedRoot || realpathSync(root) === realpathSync(selectedRoot)), inputInvalid);
		await runVerification(realpathSync(root), environment, mount ? "mount" : "live", rendered, output);
		return 0;
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		process.stderr.write(`template-preflight: ${publicFailures.has(code) ? code : inputInvalid}\n`);
		return 2;
	}
}

if (import.meta.main) process.exitCode = await templatePreflightVerifyCommand(process.argv.slice(2));

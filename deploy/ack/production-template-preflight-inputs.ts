import assert from "node:assert/strict";
import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadAppSourceModule } from "./app-executor.ts";
import { createPreflightAttemptStore, measurementTupleKey, preflightResultSecret, productionMeasurementAuthorizationRevision } from "./preflight-attempts.ts";
import { readProductionPreflightProtection } from "./production-template-measurement.ts";
import { cacheResultReader, readCacheInputs, type CapacityTarget } from "./template-preflight-cache-inputs.ts";
import { cacheMeasurementTuples, cacheSdkAuthority, readCacheLedger } from "./template-preflight-cache-ledger.ts";
import type { runProductionCurrentPreflight } from "./template-preflight-current-run.ts";

type Selected = Extract<Parameters<typeof runProductionCurrentPreflight>[0], { selected: true }>;
type Proof = Awaited<ReturnType<typeof readProductionPreflightProtection>>["proof"];
type Selection = { deploymentRoot: string; environment: "prod"; renderedFile: string };
type App = Selected["app"];

const inputInvalid = "TEMPLATE_PREFLIGHT_INPUT_INVALID";
const planDrift = "PREFLIGHT_PROTECTED_PLAN_DRIFT";
const sourceDrift = "PREFLIGHT_SOURCE_INVALID";
const toolDrift = "PREFLIGHT_PROTECTED_TOOL_DRIFT";
const appUnsupported = "PREFLIGHT_APP_SOURCE_UNSUPPORTED";
const dispatch = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const bytesLimit = 64 * 1024 * 1024;
type Settings = ReturnType<Selected["readCheckedSettings"]> & { attempts?: number; retainedConcurrency?: number };

function pin(path: string, kind: "directory" | "file" | "private", code: string) {
	const read = () => {
		try {
			assert(isAbsolute(path) && !/[\r\n\0]/u.test(path) && realpathSync(path) === path);
			const entry = lstatSync(path, { bigint: true });
			assert(kind === "directory" ? entry.isDirectory() : entry.isFile() && entry.size <= bytesLimit);
			assert(kind !== "private" || (entry.nlink === 1n && entry.uid === BigInt(process.getuid?.() ?? -1) &&
				(entry.mode & 0o077n) === 0n));
			return entry;
		} catch { throw new Error(code); }
	};
	const initial = read();
	return () => {
		const entry = read();
		assert(initial.dev === entry.dev && initial.ino === entry.ino &&
			(kind === "directory" || initial.ctimeNs === entry.ctimeNs), code);
	};
}

function below(root: string, file: string) {
	const path = relative(root, file);
	return path.length > 0 && !path.startsWith("..") && !isAbsolute(path);
}

function checkGit(root: string, args: string[], code: string) {
	try {
		return execFileSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", root, ...args], {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer: bytesLimit,
			env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
		}).trim();
	} catch { throw new Error(code); }
}

function checkDispatch(proof: Proof) {
	const { treeSha } = proof.tool;
	const check = (...args: string[]) => checkGit(dispatch, args, toolDrift);
	assert(check("rev-parse", "--show-toplevel") === dispatch &&
		!check("diff-index", "--cached", "--name-only", "--ignore-submodules=none", treeSha, "--") &&
		!check("diff-files", "--name-only", "--ignore-submodules=none", "--") &&
		!check("ls-files", "--others", "--exclude-standard") &&
		check("ls-files", "-v", "-z").split("\0").filter(Boolean).every(item => item.startsWith("H ")), toolDrift);
}

function checkApp(worktree: string, sha: string) {
	const check = (...args: string[]) => checkGit(worktree, args, sourceDrift);
	assert(check("rev-parse", "--show-toplevel") === worktree && check("rev-parse", "HEAD") === sha &&
		!check("status", "--porcelain", "--untracked-files=all") &&
		check("ls-files", "-v", "-z").split("\0").filter(Boolean).every(item => item.startsWith("H ")), sourceDrift);
}

function kubectlRead(kubeconfig: string, confirm: () => void) {
	return (...args: string[]) => {
		confirm();
		let output: string;
		try {
			output = execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=30s", ...args], {
				encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000, maxBuffer: 16 * 1024 * 1024,
			});
		} catch { throw new Error("PREFLIGHT_PROTECTED_READ_FAILED"); }
		confirm();
		return output;
	};
}

async function selectedApp(worktree: string, inputs: Awaited<ReturnType<typeof readCacheInputs>>) {
	const [jobs, validation, catalog, prepare, placement, resources] = await Promise.all([
		loadAppSourceModule(worktree, "deploy/ack/template-model-preflight.mjs", [
			"validateTemplatePreflightJob", "prepareDeployedTemplatePreflightJob",
			"projectTemplatePreflightWorkerPolicy", "templatePreflightJobCapacityPolicy",
		], appUnsupported),
		loadAppSourceModule(worktree, "deploy/ack/template-validation.mjs", [
			"assertTemplateCapacityExecution", "assertTemplateCapacityReceipt", "readSingleAgentTemplateValidationInput",
			"readTemplateValidationAdoptionInputs", "validateTemplateValidationExpectations",
		], appUnsupported),
		loadAppSourceModule(worktree, "packages/model-catalog/dist/index.mjs", [
			"adoptTemplateValidationV2", "templateValidationWindowCoversV1",
		], appUnsupported),
		inputs.upstream<Pick<App, "prepareTemplatePreflight">>("deploy/ack/prepare-template-preflight.ts"),
		inputs.upstream<Pick<App, "renderedCodexAcsPlacementV1">>("deploy/ack/networkpolicy-enforcement.mjs"),
		inputs.upstream<Pick<App, "workloadResourceConfigurationHashV1">>("packages/platform-core/src/workload-resource-configuration.ts"),
	]);
	assert(typeof prepare.prepareTemplatePreflight === "function" && typeof placement.renderedCodexAcsPlacementV1 === "function" &&
		typeof resources.workloadResourceConfigurationHashV1 === "function" &&
		typeof catalog.templateValidationCandidateV1Schema?.safeParse === "function" &&
		typeof catalog.templateValidationContextV1Schema?.safeParse === "function", appUnsupported);
	return {
		...jobs, ...validation, ...catalog, ...prepare, ...placement, ...resources,
		validateCapacityBindings: inputs.validateCapacityBindings,
		parseTarget: (value: unknown) => catalog.templateValidationContextV1Schema.safeParse(value),
	} as unknown as App;
}

/** Read inputs under an existing protected production Apply. The caller already owns the deployment lease. */
export async function readProtectedProductionTemplatePreflight(
	{ deploymentRoot, environment, renderedFile }: Selection, start = spawn,
) {
	const env = { ...process.env };
	const { AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proofFile, AGENT_INFRA_SOURCE_WORKTREE: worktree,
		AGENT_INFRA_KUBECONFIG: kubeconfig, AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile } = env;
	assert(env.AGENT_INFRA_PRODUCTION_PHASE === "apply" && env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc" && proofFile,
		"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED");
	const proofPin = pin(proofFile, "private", planDrift);
	const work = dirname(proofFile);
	const { proof, appDirectory } = await readProductionPreflightProtection();
	proofPin();
	assert(environment === "prod" && deploymentRoot === join(work, "helm", "agent-infra") &&
		below(work, renderedFile) && realpathSync(env.GITHUB_WORKSPACE ?? "") === dispatch, inputInvalid);
	assert(worktree === appDirectory && kubeconfig && kubeconfig === env.KUBECONFIG && relayKeyFile, "PREFLIGHT_PROTECTED_APP_DRIFT");
	const secrets = join(deploymentRoot, ".secrets", environment);
	const settingsPath = join(deploymentRoot, "environments", environment, "template-preflight.json");
	const releaseFile = env.AGENT_INFRA_RELEASE_FILE ?? join(deploymentRoot, "releases", "templates-amd64.json");
	assert(env.AGENT_INFRA_RELEASE_FILE === undefined || releaseFile === join(work, "release.json"), inputInvalid);
	const originalsFile = env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE;
	assert(originalsFile === undefined || below(work, originalsFile), "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	const pins = [
		proofPin, pin(work, "directory", inputInvalid), pin(deploymentRoot, "directory", inputInvalid), pin(secrets, "directory", inputInvalid),
		pin(renderedFile, "private", "TEMPLATE_PREFLIGHT_RENDER_INVALID"),
		pin(worktree, "directory", sourceDrift), pin(kubeconfig, "private", "PREFLIGHT_KUBECONFIG_INVALID"),
		pin(relayKeyFile, "private", "PREFLIGHT_RELAY_FILE_INVALID"),
		pin(releaseFile, "file", "PREFLIGHT_RELEASE_SOURCE_MISMATCH"), pin(settingsPath, "file", inputInvalid),
		...(originalsFile ? [pin(originalsFile, "private", "RETAINED_SDK_CAPACITY_INPUT_DRIFT")] : []),
		...[
			join(deploymentRoot, "scripts/deployment-release.mjs"),
			join(deploymentRoot, "scripts/image-registry.mjs"),
			join(deploymentRoot, "scripts/template-placement.mjs"),
			join(deploymentRoot, "environments", environment, "lane.json"),
			join(secrets, "config/worker/session-capacity.json"),
			join(secrets, "material/installation.json"),
		].map(path => pin(path, "file", inputInvalid)),
	];
	const confirm = () => { for (const verify of pins) verify(); };
	const verifySource = (source: string) => {
		confirm();
		assert(source === proof.sourceCommit, "PREFLIGHT_RELEASE_SOURCE_MISMATCH");
		checkDispatch(proof);
		checkApp(worktree, source);
	};
	verifySource(proof.sourceCommit);
	const rendered = readFileSync(renderedFile, "utf8");
	assert(rendered.trim(), "TEMPLATE_PREFLIGHT_RENDER_INVALID");

	const inputs = await readCacheInputs(deploymentRoot, environment, renderedFile, { requireDispatch: true });
	assert(inputs.sourceSha === proof.sourceCommit && inputs.secrets === secrets &&
		inputs.context.namespace === "agent-infra" && inputs.tool && inputs.executorFile, planDrift);
	for (const entry of ["production-template-preflight.ts", "production-template-preflight-inputs.ts",
		"production-template-preflight-retained.ts", "template-preflight-current-run.ts", "preflight-attempts.ts"])
		inputs.executorFile("deploy/ack/" + entry);
	if (inputs.imageDirectory) {
		assert(inputs.imageDirectory === join(secrets, "release-config", inputs.sourceSha), inputInvalid);
		pins.push(pin(inputs.imageDirectory, "directory", inputInvalid));
	}
	const deployment = await import(pathToFileURL(join(deploymentRoot, "scripts/deployment-release.mjs")).href);
	const registry = await import(pathToFileURL(join(deploymentRoot, "scripts/image-registry.mjs")).href);
	const lane = deployment.environmentLane(deploymentRoot, environment);
	assert(lane.source.sha === inputs.sourceSha && lane.namespace === inputs.context.namespace &&
		lane.cluster.kubeSystemUid === inputs.context.clusterUid && typeof registry.templatePreflightPull === "function", inputInvalid);
	const app = await selectedApp(worktree, inputs);
	assert(isDeepStrictEqual(app.renderedCodexAcsPlacementV1(rendered, inputs.context.namespace), inputs.compute), "PREFLIGHT_CAPACITY_POLICY_DRIFT");
	const settings = inputs.settings(true) as Settings;
	const planInputs = ({
		context, templatesManifest, capacityBytes, policy, compute, workerBindings, current, retained, imageDirectory,
	}: Awaited<ReturnType<typeof readCacheInputs>>) =>
		({ context, templatesManifest, capacityBytes, policy, compute, workerBindings, current, retained, imageDirectory });
	const initial = planInputs(inputs);
	const verifyMeasuredSource = async (source: string) => {
		verifySource(source);
		const observed = await readCacheInputs(deploymentRoot, environment, renderedFile, { requireDispatch: true });
		assert(isDeepStrictEqual(planInputs(observed), initial) &&
			isDeepStrictEqual(observed.settings(true), settings), "PREFLIGHT_CAPACITY_POLICY_DRIFT");
		verifySource(source);
	};
	verifySource(inputs.sourceSha);
	const kubectl = kubectlRead(kubeconfig, confirm);
	const readNamespace = (name: string) => JSON.parse(kubectl("get", "namespace", name, "-o", "json"));
	const identity = JSON.parse(kubectl("auth", "whoami", "-o", "json")).status?.userInfo;
	assert(typeof identity?.username === "string" && identity.username &&
		productionMeasurementAuthorizationRevision(identity.username, identity.groups ?? []) === proof.authorizationRevision,
		"PREFLIGHT_PRODUCTION_IDENTITY_UNSUPPORTED");
	const ledger = createPreflightAttemptStore(args => {
		assert(isDeepStrictEqual(args, ["get", "secret", preflightResultSecret, "-o", "json"]), planDrift);
		return kubectl("-n", "agent-infra-deployer", ...args);
	});
	const authorize = async (targets: CapacityTarget[], retainedBatch = false) => {
		await verifyMeasuredSource(inputs.sourceSha);
		const tuples = cacheMeasurementTuples(inputs, targets);
		const authorized = new Set(proof.measurementKeys);
		const keys = tuples.map(measurementTupleKey);
		assert(keys.length > 0 && keys.length === new Set(keys).size && keys.every(key => authorized.has(key)), planDrift);
		const admission = await ledger.admission(tuples);
		assert(admission.limited.length === 0, "PREFLIGHT_ATTEMPT_LIMIT_REACHED");
		const replayScope = retainedBatch ? cacheMeasurementTuples(inputs, inputs.retained)
			.filter(tuple => authorized.has(measurementTupleKey(tuple))) : tuples;
		const recorded = await ledger.readForTuples(replayScope);
		assert(![...recorded.values()].some(attempts => attempts.some(row =>
			row.origin.run === proof.run && row.origin.attempt === proof.attempt)), "PREFLIGHT_ATTEMPT_ALREADY_RECORDED");
	};
	const authorizeMeasurements = (targets: CapacityTarget[]) => authorize(targets);
	const authorizeRetainedMeasurements = async (targets: CapacityTarget[]) => {
		await authorize(targets, true);
		verifySource(inputs.sourceSha);
		const dir = lstatSync(work);
		assert(dir.isDirectory() && dir.uid === process.getuid?.() && (dir.mode & 0o022) === 0 && realpathSync(work) === work, inputInvalid);
		// Two invocations can both observe an empty ledger before either launches its first job.
		// This protected Apply's private directory keeps that batch single-use even then.
		const round = createHash("sha256").update(JSON.stringify([proof.run, proof.attempt])).digest("hex");
		try { writeFileSync(join(work, `retained-preflight-${round}`), "", { flag: "wx", mode: 0o600 }); }
		catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error("PREFLIGHT_ATTEMPT_ALREADY_RECORDED");
			throw new Error(planDrift);
		}
	};
	assert(!originalsFile || inputs.sdkPlan, "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	const readRetainedSdkAuthority = async () => {
		confirm();
		const selectedLedger = await readCacheLedger(inputs);
		const authority = cacheSdkAuthority(inputs, selectedLedger, cacheResultReader(secrets), () => {});
		if (!authority) return;
		const originals = authority.originals.map(row => {
			assert("receipt" in row && typeof row.receipt === "string", "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
			return { ...row, receipt: row.receipt };
		});
		return { ...authority, originals };
	};
	// Check the protected retained inputs before measurement as well as when capacity is saved.
	if (inputs.sdkPlan) await readRetainedSdkAuthority();
	verifySource(inputs.sourceSha);

	const measurementEnv: NodeJS.ProcessEnv = { ...env, ACK_RENDERED_MANIFEST_FILE: renderedFile };
	return {
		selected: true, environment, worktree, lane, kubeconfig, relayKeyFile, rendered, archiveRoot: secrets,
		context: inputs.context, capacity: inputs.capacity, policy: inputs.policy, releaseScoped: Boolean(inputs.imageDirectory),
		templatesManifest: inputs.templatesManifest, readNamespace, verifySource: verifyMeasuredSource, app,
		readCheckedSettings: () => { confirm(); return settings; },
		plan: { current: inputs.current, workerBindings: inputs.workerBindings, compute: inputs.compute, sdkCapacity: Boolean(inputs.sdkPlan) },
		pull: registry.templatePreflightPull, stateRoot: env.AGENT_INFRA_STATE_DIR,
		env: measurementEnv,
		caches: {
			strictRequested: env.ACK_IMAGE_CACHE_REQUIRED === "true",
			readActivePolicy: name => kubectl("get", "validatingadmissionpolicy", name, "--ignore-not-found", "-o", "json"),
			readCaches: () => JSON.parse(kubectl("get", "imagecaches.eci.alibabacloud.com", "-o", "json")).items,
		},
		readRetainedSdkAuthority,
		retainedTargets: inputs.retained, authorizeMeasurements,
		retained: {
			inputs, proof, attempts: ledger, authorizeMeasurements: authorizeRetainedMeasurements,
			readRenderedManifest: () => { confirm(); return readFileSync(renderedFile, "utf8"); },
			readCheckedSettings: () => {
				confirm();
				const { attempts } = settings;
				assert(typeof attempts === "number", "RETAINED_CAPACITY_ATTEMPTS_INVALID");
				return { ...settings, attempts };
			},
		},
		start: ((program: string, args: readonly string[], options: SpawnOptions) => {
			verifySource(inputs.sourceSha);
			return start(program, args, options);
		}) as typeof spawn,
	} satisfies Selected & {
		retainedTargets: CapacityTarget[];
		authorizeMeasurements(targets: CapacityTarget[]): Promise<void>;
		retained: object;
	};
}

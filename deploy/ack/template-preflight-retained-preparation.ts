import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { reusableLegacyCapacity, selectRetainedCapacityMeasurements } from "./retained-capacity.ts";
import { retainedConcurrency } from "./retained-preflight-scheduler.ts";
import { admitTemplatePreflightImages, type TemplatePreflightCacheReads } from "./template-preflight-cache.ts";
import type { CapacityTarget, SdkTarget } from "./template-preflight-cache-inputs.ts";
import { prepareProductionMeasurement } from "./template-preflight-measurement.ts";
import { runRetainedPreflight } from "./template-preflight-retained.ts";
import { prepareRetainedPreflightStorage } from "./template-preflight-retained-storage.ts";
import { withTemplatePreflightRun } from "./template-preflight-run.ts";
import { checkTemplatePreflightTarget, prepareTemplatePreflightTarget } from "./template-preflight-target.ts";

type JobInput = Parameters<typeof prepareProductionMeasurement>[0];
type TargetInput = Parameters<typeof prepareTemplatePreflightTarget<Settings>>[0];
type Schedule = Parameters<typeof runRetainedPreflight>[0];
type Run = Parameters<Parameters<typeof withTemplatePreflightRun>[1]>[0];
type Settings = JobInput["settings"] & { attempts: number; retainedConcurrency?: number };
type Storage = Parameters<typeof prepareRetainedPreflightStorage>[0];
type Selection = Omit<Parameters<typeof selectRetainedCapacityMeasurements>[0], "targets" | "selectedSource"> & {
	targets: readonly CapacityTarget[];
};
type Options = Omit<TargetInput, "app" | "templatesManifest"> &
	Pick<Schedule, "env" | "start" | "now"> & Pick<JobInput, "lane" | "workerBindings"> & {
	app: Schedule["app"] & { preflightLocalPort?: unknown };
	templatesManifest: TargetInput["templatesManifest"] & { images: JobInput["publishedImages"] };
	selection: Selection;
	/** Whether the selected render has a retained SDK plan, including one with no retained targets. */
	sdkPlan?: boolean;
	/** Bytes used to construct the selected target plan and a read of that same selected source. */
	renderedManifest?: string;
	readRenderedManifest(): string | undefined;
	caches: TemplatePreflightCacheReads;
	pull: Parameters<typeof prepareProductionMeasurement>[2];
	worktree: string;
	environment: "prod";
	stateRoot?: string;
} & ({
	store(measurement: Parameters<Schedule["store"]>[0] & { target: CapacityTarget },
		result: Parameters<Schedule["store"]>[1], run: Run): ReturnType<Schedule["store"]>;
	writeReceipt(output: Parameters<Schedule["writeReceipt"]>[0], run: Run): ReturnType<Schedule["writeReceipt"]>;
} | {
	app: Storage["app"];
	storage: Omit<Storage, "app" | "context" | "env" | "measurements" | "run" | "sameInstallation" | "forceLegacy">;
	authorizeMeasurements(targets: CapacityTarget[]): Promise<void>;
});

const batchInvalid = "RETAINED_CAPACITY_BATCH_INVALID";
const layoutDrift = "PREFLIGHT_RETAINED_LAYOUT_DRIFT";
const planDrift = "PREFLIGHT_PROTECTED_PLAN_DRIFT";
const attemptsPerSlot = 8;
const portRange = 1000;
const preparationCodes = new Set([
	"PREFLIGHT_CAPACITY_POLICY_DRIFT", "PREFLIGHT_TEMPLATE_BINDING_INVALID",
	"PREFLIGHT_TARGET_INVALID", "RETAINED_SDK_TRANSPORT_UNSUPPORTED",
]);

function selectTargets({ targets, results, sameInstallation, forceLegacy, sdkAuthority, ledger }: Selection,
	selectedSource: string, validate: Options["app"]["validateCapacityBindings"]) {
	assert(typeof sameInstallation === "boolean" && typeof validate === "function", batchInvalid);
	assert(targets.every(({ sourceSha, policy }) => (sourceSha === undefined || sourceSha === selectedSource) &&
		(!("sourceSha" in policy) || policy.sourceSha === selectedSource)), batchInvalid);
	const sdkTargets = targets.filter((target): target is SdkTarget => target.sourceSha !== undefined);
	const sdkNeeded = new Set(selectRetainedCapacityMeasurements({
		targets: sdkTargets, results, sameInstallation, sdkAuthority, ledger, selectedSource,
	}));
	return targets.filter(target => target.sourceSha === undefined
		? !sameInstallation || forceLegacy || !reusableLegacyCapacity(target, selectedSource, results, validate)
		: sdkNeeded.has(target));
}

function checkLayout(expected: string | undefined, read: Options["readRenderedManifest"]) {
	try {
		assert(read() === expected);
	} catch { throw new Error(layoutDrift); }
}

function pinPath(path: string, kind: "directory" | "privateDirectory" | "file", code: string) {
	const check = () => {
		try {
			assert(isAbsolute(path) && realpathSync(path) === path);
			const entry = lstatSync(path, { bigint: true });
			assert(kind === "file" ? entry.isFile() : entry.isDirectory());
			assert(kind === "directory" || (entry.uid === BigInt(process.getuid?.() ?? -1) && (entry.mode & 0o077n) === 0n));
			return entry;
		} catch { throw new Error(code); }
	};
	const initial = check();
	return () => {
		const current = check();
		assert(initial.dev === current.dev && initial.ino === current.ino &&
			(kind !== "file" || initial.ctimeNs === current.ctimeNs), code);
	};
}

/** Select a production retained batch and run it inside one private material lifetime. */
export async function runPreparedRetainedPreflight(options: Options) {
	const {
		app, pull, worktree, kubeconfig, relayKeyFile, environment, stateRoot, now,
		readRenderedManifest, renderedManifest, caches, start,
	} = options;
	assert(environment === "prod", "PREFLIGHT_TARGET_INVALID");
	const { templatesManifest, lane, workerBindings, context, capacity, policy, compute } = structuredClone({
		templatesManifest: options.templatesManifest, lane: options.lane, workerBindings: options.workerBindings,
		context: options.context, capacity: options.capacity, policy: options.policy, compute: options.compute,
	});
	const selection = { ...options.selection, targets: structuredClone(options.selection.targets) };
	const sdkPlan = options.sdkPlan || selection.targets.some(target => target.sourceSha !== undefined);
	const sdkCapacity = options.sdkCapacity || sdkPlan;
	const env = { ...options.env };
	const proof = env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE;
	const pins = [
		pinPath(worktree, "directory", "PREFLIGHT_SOURCE_INVALID"),
		pinPath(kubeconfig, "file", "PREFLIGHT_KUBECONFIG_INVALID"),
		pinPath(relayKeyFile, "file", "PREFLIGHT_RELAY_FILE_INVALID"),
		...(proof ? [pinPath(proof, "file", planDrift)] : []),
	];
	checkLayout(renderedManifest, readRenderedManifest);
	const targetInput = { ...options, templatesManifest, context, capacity, policy, compute, sdkCapacity };
	const checked = await prepareTemplatePreflightTarget(targetInput);
	checkLayout(renderedManifest, readRenderedManifest);
	for (const verify of pins) verify();
	if (sdkPlan) {
		assert((!proof || selection.ledger?.protectedApply === true) &&
			(!env.AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE || (selection.ledger && selection.sdkAuthority)), planDrift);
		const { sourceCommit: _source, ...installation } = checked.context;
		assert(!selection.sdkAuthority || isDeepStrictEqual(selection.sdkAuthority.installation, installation),
			"RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	}
	const settings = structuredClone(checked.settings);
	const { attempts, retainedConcurrency: requestedConcurrency } = settings;
	assert(requestedConcurrency === undefined || (Number.isSafeInteger(requestedConcurrency) &&
		requestedConcurrency >= 1 && requestedConcurrency <= 4), "RETAINED_CAPACITY_CONCURRENCY_INVALID");
	const targets = selectTargets(selection, checked.context.sourceCommit, app.validateCapacityBindings);
	if (!targets.length) return { ok: true, code: null, receipts: [], writtenReceipts: [] };
	assert(Number.isSafeInteger(attempts) && attempts >= 1 && attempts <= attemptsPerSlot, "RETAINED_CAPACITY_ATTEMPTS_INVALID");
	const { preflightLocalPort } = app;
	const concurrency = retainedConcurrency(requestedConcurrency, preflightLocalPort);
	assert(concurrency === 1 || targets.length * attemptsPerSlot <= portRange, "RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED");

	assert(proof && env.AGENT_INFRA_PRODUCTION_PHASE === "apply" && env.AGENT_INFRA_PRODUCTION_IDENTITY === "direct-oidc" &&
		env.AGENT_INFRA_SOURCE_WORKTREE === worktree && env.KUBECONFIG === kubeconfig &&
		env.AGENT_INFRA_RELAY_KEY_FILE === relayKeyFile, "PREFLIGHT_PROTECTED_APP_DRIFT");
	const material = { worktree, kubeconfig, relayKeyFile };
	const trustedPolicy = checked.trustedPolicy ?? { ...policy, ...checked.networkPolicy };
	const groups = new Set<string>();
	const byImage = new Map<string, number>();
	for (const { binding, resourceConfigurationHash } of targets) {
		const groupKey = `${resourceConfigurationHash}/${binding.imageDigest}`;
		assert(!groups.has(groupKey), batchInvalid);
		groups.add(groupKey);
		const key = `${binding.templateId}/${binding.imageDigest}`;
		byImage.set(key, (byImage.get(key) ?? 0) + 1);
	}
	const prepareBatch = (files: Omit<JobInput["material"], keyof typeof material>, output: (target: CapacityTarget) => string) =>
		targets.map(target => {
			try {
				const prepared = prepareProductionMeasurement({
					lane, target, workerBindings, publishedImages: templatesManifest.images, settings, context: checked.context,
					policy: trustedPolicy, compute, material: { ...material, ...files },
					outputDirectory: output(target), mode: "retained",
				}, app, pull);
				return { ...prepared, target };
			} catch (error) {
				throw new Error(error instanceof Error && preparationCodes.has(error.message) ?
					error.message : "RETAINED_CAPACITY_JOB_INVALID");
			}
		});
	const dryBatch = prepareBatch({
		stamp: "check", grantPrivateKeyFile: "/check/grant.pem", runtimeServiceTokenFile: "/check/service-token",
	}, () => "/check");
	const images = dryBatch.map(({ job }) => job.imageReference);
	admitTemplatePreflightImages({ ...caches, namespace: checked.context.namespace, renderedManifest, images });

	let drift: Error | undefined;
	function checkPinned() {
		if (drift) throw drift;
		try {
			checkLayout(renderedManifest, readRenderedManifest);
			for (const verify of pins) verify();
		} catch (error) {
			drift ??= error instanceof Error ? error : new Error(layoutDrift);
			throw drift;
		}
	}
	async function recheck() {
		checkPinned();
		try { await checkTemplatePreflightTarget(targetInput); }
		catch (error) { drift ??= error instanceof Error ? error : new Error(layoutDrift); throw drift; }
		checkPinned();
	}
	await recheck();
	if ("storage" in options) await options.authorizeMeasurements(targets);
	const runPrepared = async (run: Run) => {
		const privateOutput = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
		const runPaths = [
			pinPath(run.runDirectory, "privateDirectory", privateOutput),
			pinPath(run.inputDirectory, "privateDirectory", privateOutput),
			pinPath(run.evidenceDirectory, "privateDirectory", privateOutput),
			pinPath(run.grantPrivateKeyFile, "file", privateOutput),
			pinPath(run.runtimeServiceTokenFile, "file", privateOutput),
		];
		const confirmRun = () => { for (const verify of runPaths) verify(); };
		const measurements = prepareBatch({
			stamp: run.stamp, grantPrivateKeyFile: run.grantPrivateKeyFile, runtimeServiceTokenFile: run.runtimeServiceTokenFile,
		}, ({ binding: { templateId, imageDigest }, resourceConfigurationHash, sourceSha }) => {
			const needsSuffix = sourceSha !== undefined || (byImage.get(`${templateId}/${imageDigest}`) ?? 0) > 1;
			const suffix = needsSuffix ? `-${resourceConfigurationHash}` : "";
			return join(run.evidenceDirectory, `${templateId}-${imageDigest.slice(7)}${suffix}`);
		});
		assert(isDeepStrictEqual(measurements.map(({ job }) => job.imageReference), images), planDrift);
		const output = "storage" in options ? prepareRetainedPreflightStorage({
			...options.storage, app: options.app, context: checked.context, env, measurements, run,
			sameInstallation: selection.sameInstallation, forceLegacy: selection.forceLegacy,
		}) : {
			store: (measurement: Parameters<Schedule["store"]>[0] & { target: CapacityTarget },
				result: Parameters<Schedule["store"]>[1]) => options.store(measurement, result, run),
			writeReceipt: (receipt: Parameters<Schedule["writeReceipt"]>[0]) => options.writeReceipt(receipt, run),
		};
		return runRetainedPreflight({
			measurements, context: checked.context, app, env, now, requestedConcurrency, preflightLocalPort,
			resourceProfileRef: policy.resourceProfileRef, networkPolicy: checked.networkPolicy,
			evidenceDirectory: run.evidenceDirectory, start,
			launchChecks: {
				verify: recheck,
				confirm() {
					checkPinned();
					confirmRun();
				},
			},
			async store(measurement, result) {
				await recheck();
				confirmRun();
				return output.store(measurement, result);
			},
			writeReceipt(receipt) {
				confirmRun();
				return output.writeReceipt(receipt);
			},
		});
	};
	let fixedFailure: string | undefined;
	try {
		return await withTemplatePreflightRun({ stateRoot, environment, now, mode: "retained" }, async run => {
			try { return await runPrepared(run); }
			catch (error) {
				if (error instanceof Error && (preparationCodes.has(error.message) ||
					[batchInvalid, planDrift, "PREFLIGHT_OUTPUT_NOT_PRIVATE", "RETAINED_SDK_CAPACITY_INPUT_DRIFT"].includes(error.message))) {
					fixedFailure = error.message;
				}
				throw error;
			}
		});
	} catch (error) {
		if (fixedFailure && error instanceof Error && error.message === "PREFLIGHT_RUN_FAILED") {
			throw new Error(fixedFailure, { cause: error.cause });
		}
		throw error;
	}
}

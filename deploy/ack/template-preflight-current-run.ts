import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resourceQuantityEqualsV1, workloadControlResourcesEqualV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { unknownReleaseFailureCode } from "./retained-capacity.ts";
import { adoptCurrentTemplatePreflight } from "./template-preflight-adoption.ts";
import { admitTemplatePreflightImages, type TemplatePreflightCacheReads } from "./template-preflight-cache.ts";
import { runCurrentTemplatePreflight } from "./template-preflight-current.ts";
import { productionTemplatePreflightFailureCodes } from "./template-preflight-failure-codes.mjs";
import { prepareProductionMeasurement, selectMeasurementImage } from "./template-preflight-measurement.ts";
import { storeTemplatePreflightProfiles } from "./template-preflight-profile-store.ts";
import { withTemplatePreflightRun } from "./template-preflight-run.ts";
import { checkTemplatePreflightTarget, prepareTemplatePreflightTarget } from "./template-preflight-target.ts";

type Checks = Parameters<typeof prepareTemplatePreflightTarget>[0];
type Batch = Parameters<typeof runCurrentTemplatePreflight>[0];
type Job = Parameters<typeof prepareProductionMeasurement>[0];
type Adoption = Parameters<typeof adoptCurrentTemplatePreflight>[0];
type Store = Parameters<typeof storeTemplatePreflightProfiles>[0];
type App = Batch["app"] & Adoption["app"] & Store["app"];
type Run = Parameters<typeof withTemplatePreflightRun>[0];
type Measured = Awaited<ReturnType<typeof adoptCurrentTemplatePreflight>>;

type Selected = Omit<Checks, "app" | "compute" | "templatesManifest" | "sdkCapacity"> &
	Pick<Run, "environment" | "stateRoot" | "now"> &
	Pick<Adoption, "archiveRoot" | "releaseScoped" | "rendered"> &
	Pick<Batch, "caches" | "env" | "start"> & {
		selected: true;
		worktree: string;
		lane: Job["lane"];
		templatesManifest: Checks["templatesManifest"] & { images: Job["publishedImages"] };
		plan: { current: readonly Job["target"][]; workerBindings: Job["workerBindings"]; compute?: Job["compute"]; sdkCapacity?: boolean };
		/** All App capabilities have already been loaded from the selected App checkout. */
		app: App & { prepareTemplatePreflight: Batch["prepare"] };
		pull: Parameters<typeof prepareProductionMeasurement>[2];
		/** Read the authority from this run's protected retained plan and ledger, when present. */
		readRetainedSdkAuthority?: () => Store["authority"] | Promise<Store["authority"]>;
	};

const cleanupFailed = "PREFLIGHT_RUN_CLEANUP_FAILED";
const orchestrationErrors = new Set([
	unknownReleaseFailureCode, "ACK_TEMPLATE_PREFLIGHT_FAILED", "CAPACITY_EVIDENCE_CONFLICT", "CAPACITY_EVIDENCE_HASH_INVALID",
	"CAPACITY_PROFILES_INVALID", "DEPLOYMENT_JSON_INVALID", "PREFLIGHT_ADOPTION_ARCHIVE_FAILED",
	"PREFLIGHT_ADOPTION_ARCHIVE_RECOVERY_REQUIRED", "PREFLIGHT_ADOPTION_EVIDENCE_FAILED", "PREFLIGHT_ADOPTION_HANDOFF_MISMATCH",
	"PREFLIGHT_CANDIDATE_JOB_DRIFT", "PREFLIGHT_CAPACITY_DECLARATION_INVALID", "PREFLIGHT_CAPACITY_POLICY_DRIFT",
	"PREFLIGHT_CLUSTER_MISMATCH", "PREFLIGHT_INSTALLATION_INVALID", "PREFLIGHT_KUBECONFIG_INVALID", "PREFLIGHT_NAMESPACE_MISMATCH",
	"PREFLIGHT_NAMESPACE_READ_FAILED", "PREFLIGHT_OUTPUT_INSIDE_WORKTREE", "PREFLIGHT_OUTPUT_NOT_PRIVATE",
	"PREFLIGHT_PROFILE_BATCH_INVALID", "PREFLIGHT_PROFILE_STORE_CHANGED", "PREFLIGHT_PROFILE_STORE_FAILED",
	"PREFLIGHT_PROTECTED_APP_DRIFT", "PREFLIGHT_RELEASE_SOURCE_MISMATCH", "PREFLIGHT_RESULT_FILE_INVALID", "PREFLIGHT_SOURCE_INVALID",
	"PREFLIGHT_TARGET_INVALID", "PREFLIGHT_TEMPLATE_BINDING_INVALID", "RETAINED_SDK_CAPACITY_AMBIGUOUS",
	"RETAINED_SDK_CAPACITY_INPUT_DRIFT", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH", "TEMPLATE_PREPARATION_REJECTED",
	"TEMPLATE_VALIDATION_ADOPTION_EXPIRED", "TEMPLATE_VALIDATION_REJECTED",
]);

function primaryFailure(error: unknown) {
	if (error instanceof Error && (orchestrationErrors.has(error.message) || productionTemplatePreflightFailureCodes.has(error.message) ||
		/^ACK_TEMPLATE_PREFLIGHT_[A-Z_]+_(?:NOT_FOUND|PERMISSION_DENIED|ALREADY_EXISTS|NO_SPACE|TIMEOUT|CONNECTION_ERROR|ABORTED|RENEWAL_TIMEOUT)$/u.test(error.message)))
		return error;
	return new Error("PREFLIGHT_CURRENT_RUN_FAILED");
}

type Policy = Job["policy"];
type Declaration = Pick<Policy, "resourceProfileRef" | "resources" | "storageSize" |
	"storageClassName" | "codexSessionExecutor" | "workspaceSnapshotEgress">;

function matchesCapacity(policy: Policy, declaration: Declaration, session?: "eci" | "acs") {
	const { storageSize } = declaration;
	const placement = session === "acs" ? { architecture: "amd64", compute: "acs" } : undefined;
	return policy.resourceProfileRef === declaration.resourceProfileRef &&
		workloadControlResourcesEqualV1(policy.resources, declaration.resources) &&
		(policy.storageSize === undefined && storageSize === undefined || resourceQuantityEqualsV1(policy.storageSize, storageSize)) &&
		policy.storageClassName === declaration.storageClassName &&
		isDeepStrictEqual(policy.codexSessionExecutor, declaration.codexSessionExecutor) &&
		isDeepStrictEqual(policy.workspaceSnapshotEgress, declaration.workspaceSnapshotEgress) &&
		isDeepStrictEqual(policy.sessionRuntimePlacement, placement);
}

function confirmDeclaredCapacity(input: Selected, capacity: Declaration, plan: Selected["plan"], policy: Policy, namespace: string) {
	try {
		const compute = input.app.renderedCodexAcsPlacementV1(input.rendered, namespace);
		if (isDeepStrictEqual(compute, plan.compute) &&
			matchesCapacity(input.policy, capacity, compute?.session) && matchesCapacity(policy, capacity, compute?.session) &&
			plan.current.every(target => matchesCapacity(target.policy, capacity, (target.compute ?? compute)?.session))) return;
	} catch { /* Selected App errors stay private at the capacity binding boundary. */ }
	throw new Error("PREFLIGHT_CAPACITY_POLICY_DRIFT");
}

/** Run the ordinary measurement selected by the existing policy and protected execution lease. */
export async function runProductionCurrentPreflight(input: { selected: false } | Selected) {
	if (!input.selected) return { status: "skipped" as const };
	const { app, worktree, lane, templatesManifest, rendered, archiveRoot, releaseScoped } = input;
	const env = { ...input.env };
	const sdkCapacity = input.plan?.sdkCapacity === true || input.plan?.current?.some(target => target.compute !== undefined);
	const checked = await prepareTemplatePreflightTarget({ ...input, app, compute: input.plan?.compute, sdkCapacity });
	if (env.AGENT_INFRA_PRODUCTION_PHASE !== "apply" || env.AGENT_INFRA_PRODUCTION_IDENTITY !== "direct-oidc" ||
		!isAbsolute(env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE ?? "") || !isAbsolute(worktree) ||
		env.AGENT_INFRA_SOURCE_WORKTREE !== worktree || env.KUBECONFIG !== input.kubeconfig ||
		env.AGENT_INFRA_RELAY_KEY_FILE !== checked.relayKeyFile)
		throw new Error("PREFLIGHT_PROTECTED_APP_DRIFT");

	if (!input.plan?.current?.length) throw new Error("PREFLIGHT_TEMPLATE_BINDING_INVALID");
	const plan = structuredClone(input.plan);
	// The target checker has validated the shape of the declaration. Its network fields are bound independently.
	const capacity = structuredClone(input.capacity) as Declaration;
	const initialPolicy = structuredClone(input.policy);
	const policy = structuredClone(checked.trustedPolicy ?? input.policy);
	const { context } = checked;
	confirmDeclaredCapacity(input, capacity, plan, policy, context.namespace);
	const settings = structuredClone(checked.settings);
	const pull: Selected["pull"] = (...args) => {
		try { return input.pull(...args); }
		catch { throw new Error("PREFLIGHT_TEMPLATE_BINDING_INVALID"); }
	};
	const images = plan.current.map(target => selectMeasurementImage({ lane, target, publishedImages: templatesManifest.images,
		publishedPullSecret: settings.imagePullSecret, codexExecutor: policy.codexSessionExecutor !== undefined }, pull));
	let active: string | undefined;
	let inventory: ReturnType<TemplatePreflightCacheReads["readCaches"]> | undefined;
	const caches: TemplatePreflightCacheReads = {
		...input.caches,
		now: input.caches.now ?? Date.now(),
		readActivePolicy: name => active ??= input.caches.readActivePolicy(name),
		readCaches: () => inventory ??= structuredClone(input.caches.readCaches()),
	};
	admitTemplatePreflightImages({ ...caches, namespace: context.namespace, renderedManifest: rendered,
		images: images.map(({ imageReference }) => imageReference) });

	let targetFailure: Error | undefined;
	const verifyTarget = async () => {
		try {
			const current = await checkTemplatePreflightTarget(input);
			if (!isDeepStrictEqual(current, context)) throw new Error("PREFLIGHT_INSTALLATION_INVALID");
			if (!isDeepStrictEqual(input.capacity, capacity) || !isDeepStrictEqual(input.policy, initialPolicy) ||
				!isDeepStrictEqual(input.plan, plan)) throw new Error("PREFLIGHT_CAPACITY_POLICY_DRIFT");
		} catch (error) { targetFailure = primaryFailure(error); throw targetFailure; }
	};
	let failure: Error | undefined;
	let adopted: Measured | undefined;
	try {
		await withTemplatePreflightRun({ environment: input.environment, stateRoot: input.stateRoot, now: input.now, mode: "current" }, async run => {
			try {
				const material = { stamp: run.stamp, worktree, kubeconfig: input.kubeconfig, relayKeyFile: checked.relayKeyFile,
					grantPrivateKeyFile: run.grantPrivateKeyFile, runtimeServiceTokenFile: run.runtimeServiceTokenFile };
				const measurements = plan.current.map((target, index) => {
					const prepared = prepareProductionMeasurement({ mode: "current", material, context, policy, settings,
						lane, publishedImages: templatesManifest.images, workerBindings: plan.workerBindings, target, compute: plan.compute,
						outputDirectory: join(run.evidenceDirectory, target.binding.templateId) }, app, pull);
					const { imageReference, imagePullSecret } = prepared.job;
					if (!isDeepStrictEqual({ imageReference, imagePullSecret }, images[index]))
						throw new Error("PREFLIGHT_TEMPLATE_BINDING_INVALID");
					return prepared;
				});
				const results = await runCurrentTemplatePreflight({ measurements, context, networkPolicy: checked.networkPolicy,
					caches, renderedManifest: rendered, inputDirectory: run.inputDirectory, evidenceDirectory: run.evidenceDirectory, app, env,
					start: input.start, prepare: async (...args) => {
						await verifyTarget();
						const files = await app.prepareTemplatePreflight(...args);
						await verifyTarget();
						return files;
					} });
				await verifyTarget();
				adopted = await adoptCurrentTemplatePreflight({ measurements: results, rendered, context, archiveRoot,
					evidenceDirectory: run.evidenceDirectory, releaseScoped, app,
					storeCapacity: async batch => {
						const authority = sdkCapacity ? await input.readRetainedSdkAuthority?.() : undefined;
						await verifyTarget();
						return storeTemplatePreflightProfiles({ ...batch, app, authority });
					} });
			} catch (error) {
				// Let the run settle and clean up before propagating the first failure.
				const reported = primaryFailure(error);
				failure = targetFailure && reported.cause !== undefined
					? new Error(targetFailure.message, { cause: reported.cause }) : targetFailure ?? reported;
			}
		});
	} catch (error) {
		if (failure) throw new Error(failure.message, { cause: failure.cause === undefined ? error : new AggregateError([failure.cause, error]) });
		if (!adopted || !(error instanceof Error) || error.message !== cleanupFailed) throw error;
		return { status: "adopted" as const, ...adopted, cleanupWarnings: [...(adopted.cleanupWarnings || []), cleanupFailed] };
	}
	if (failure) throw failure;
	if (!adopted) throw new Error("PREFLIGHT_CURRENT_RUN_FAILED");
	return { status: "adopted" as const, ...adopted };
}

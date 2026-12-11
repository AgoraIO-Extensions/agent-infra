import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { codexTrialImageDigest, codexTrialRepository } from "./active-codex-trial.ts";
import { configurationMount, rebindRecoveryConfiguration } from "./configuration-source-preflight.ts";
import {
	candidateReceiptName, readRecoveryCandidate, readRecoveryCandidateEvidence, recoveryAdoptionAttemptKey, recoveryAdoptionPreparationKey, recoveryNamespace, recoveryPublication,
	type RecoveryQualificationIntent,
} from "./isolated-recovery-candidate.ts";
import { restoreInstalledChart } from "./installed-ack-chart.ts";
import { verifyManagedReleaseObjects } from "./isolated-publication-drift.ts";
import { renderedHash } from "./isolated-publication-assembly.ts";
import { runRecoveryCatalogPhase } from "./isolated-recovery-release.ts";
import { publishRuntimeInputs } from "./runtime-inputs.ts";

const release = "ack4519-d215";
const baselineRevision = 30;
const validationKey = "template-validation-codex.json";
const capacityKey = "execution-capacity-profiles.json";
const components = ["api", "worker"] as const;
type Component = typeof components[number];
type Resource = Record<string, any>;
type Inventory = { record: Resource; secret: Resource };
type SuccessorObservation = { successorState: "present" | "not-found" | "unavailable"; installed?: Inventory };
type Target = Parameters<typeof readRecoveryCandidate>[1];
type Get = (...args: string[]) => Resource;
type AdoptionRequest = {
	schemaVersion: 1;
	executorSource: string;
	candidateOperation: string;
	publicationId: string;
	capacity: Resource;
	pvc: { name: string; uid: string };
};

const objects = (manifest: string): Resource[] => parseAllDocuments(manifest).map(document => {
	assert.equal(document.errors.length, 0);
	return document.toJSON();
}).filter(Boolean);
const nameOf = (object: Resource) => JSON.stringify([object.apiVersion, object.kind, object.metadata.namespace ?? recoveryNamespace, object.metadata.name]);
const stamp = (object: Resource) => [object.metadata.uid, object.metadata.resourceVersion];
const sourceShaPattern = /^[a-f0-9]{40}$/u;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const readDocument = (inventory: Resource[], kind: string, name: string) => {
	const matches = inventory.filter(object => object.kind === kind && object.metadata.name === name);
	assert.equal(matches.length, 1);
	return matches[0]!;
};
const configName = (inventory: Resource[], component: Component) =>
	configurationMount(readDocument(inventory, "Deployment", `agent-infra-${component}`).spec.template.spec, component).name;

const runIdPattern = /^[1-9][0-9]*$/u;
type WorkflowRun = { run: string; attempt: string };
export type RecoveryPreparationProof = WorkflowRun & {
	schemaVersion: 1;
	kind: "ack-4405-recovery-adoption-preparation-proof";
	preparationFormat?: 2;
	executorSource: string;
	candidateOperation: string;
	preparationSha256: string;
	requestBytesSha256?: string;
	valuesSha256: string;
	configurationSecrets: Record<Component, string>;
};

export type RecoveryPlanProof = WorkflowRun & {
	schemaVersion: 1;
	kind: "ack-4405-recovery-adoption-plan-proof";
	executorSource: string;
	candidateOperation: string;
	planSha256: string;
};
type VerifyProof = (proof: RecoveryPreparationProof | RecoveryPlanProof) => Promise<void>;

function preparationProof(record: Resource, encoded: string): RecoveryPreparationProof {
	const { preparationRun: run, preparationAttempt: attempt, executorSource, operation: candidateOperation,
		valuesSha256, configurationSecrets, requestBytesSha256 } = record;
	assert(typeof run === "string" && typeof attempt === "string" && runIdPattern.test(run) && runIdPattern.test(attempt),
		"ACK_4405_ADOPTION_PREPARATION_UNVERIFIED");
	if (record.preparationFormat === 2)
		assert(typeof requestBytesSha256 === "string" && /^[a-f0-9]{64}$/u.test(requestBytesSha256), "ACK_4405_ADOPTION_PREPARATION_UNVERIFIED");
	return { schemaVersion: 1, kind: "ack-4405-recovery-adoption-preparation-proof",
		...(record.preparationFormat === 2 && { preparationFormat: 2 }), run, attempt, executorSource, candidateOperation,
		preparationSha256: digest(encoded), ...(requestBytesSha256 && { requestBytesSha256 }), valuesSha256, configurationSecrets };
}

function readPreparation(slot: Resource, operation: string) {
	const raw = slot.data?.[recoveryAdoptionPreparationKey(operation)];
	if (raw === undefined) return undefined;
	const record = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
	assert(record?.schemaVersion === 1 && record.operation === operation &&
		typeof record.validation === "string" && /^[0-9a-f]{64}$/u.test(record.valuesSha256) &&
		/^template-[a-f0-9]{64}$/u.test(record.validationRef) &&
		Object.keys(record.configurationSecrets ?? {}).length === components.length &&
		components.every(component => typeof record.configurationSecrets[component] === "string" &&
			/^[a-z0-9][-a-z0-9.]{0,252}$/u.test(record.configurationSecrets[component])) &&
		record.configurationSecrets.api !== record.configurationSecrets.worker &&
		(record.preparationFormat === undefined
			? record.requestBytesSha256 === undefined
			: record.preparationFormat === 2 && typeof record.requestBytesSha256 === "string" && /^[a-f0-9]{64}$/u.test(record.requestBytesSha256)),
		"ACK_4405_ADOPTION_PREPARATION_DRIFT");
	return record;
}

function assertPreparationIdentity(record: Resource, expected: Resource) {
	assert(Object.entries(expected).every(([key, value]) => isDeepStrictEqual(record[key], value)),
		"ACK_4405_ADOPTION_PREPARATION_DRIFT");
}

export function readRecoveryAdoptionRequest(raw: Buffer) {
	const request: AdoptionRequest = JSON.parse(raw.toString("utf8"));
	assert(request.schemaVersion === 1 && sourceShaPattern.test(request.executorSource) &&
		/^[1-9][0-9]*\/[1-9][0-9]*$/u.test(request.candidateOperation) &&
		/^[A-Za-z0-9_-]{1,128}$/u.test(request.publicationId) &&
		request.capacity?.schemaVersion === 1 && Object.keys(request.capacity).every(key =>
			["schemaVersion", "resourceProfileRef", "resources", "storageSize", "storageClassName", "workspaceSnapshotEgress", "sessionRuntimePlacement"].includes(key)) &&
		/^[a-z0-9][-a-z0-9.]{0,252}$/u.test(request.pvc?.name) &&
		typeof request.pvc.uid === "string" && request.pvc.uid.length > 0);
	return { value: request, bytesSha256: digest(raw) };
}

function assertRequestBytes(record: Resource, bytesSha256: string, error: string) {
	if (record.preparationFormat === 2 || record.schemaVersion === 2)
		assert(record.requestBytesSha256 === bytesSha256, error);
	else assert(record.requestBytesSha256 === undefined || record.requestBytesSha256 === bytesSha256, error);
}

function planProof(record: Resource): RecoveryPlanProof {
	const { state: _state, adoptionExecutorSource: _adoptionSource, ...plan } = record;
	const { planRun: run, planAttempt: attempt, planExecutorSource: executorSource, candidateOperation } = plan;
	assert(plan.schemaVersion === 2 && typeof executorSource === "string" && sourceShaPattern.test(executorSource) &&
		typeof run === "string" && runIdPattern.test(run) && typeof attempt === "string" && runIdPattern.test(attempt) &&
		typeof plan.preparationSha256 === "string" && /^[a-f0-9]{64}$/u.test(plan.preparationSha256) &&
		typeof plan.requestBytesSha256 === "string" && /^[a-f0-9]{64}$/u.test(plan.requestBytesSha256),
		"ACK_4405_ADOPTION_PLAN_DRIFT");
	return { schemaVersion: 1, kind: "ack-4405-recovery-adoption-plan-proof",
		run, attempt, executorSource, candidateOperation, planSha256: digest(JSON.stringify(plan)) };
}

function planCandidateOperation(record: Resource) {
	return record.schemaVersion === 1 ? record.operation : record.candidateOperation;
}

function assertLegacyPlanEvidence(record: Resource, slot: Resource, verifyUnpreparedSource?: (source: string) => void) {
	assert(["candidateOperation", "planExecutorSource", "planRun", "planAttempt", "requestBytesSha256"]
		.every(key => !Object.hasOwn(record, key)), "ACK_4405_ADOPTION_PLAN_DRIFT");
	assert(typeof record.operation === "string", "ACK_4405_ADOPTION_PLAN_DRIFT");
	const encoded = slot.data?.[recoveryAdoptionPreparationKey(record.operation)];
	if (record.preparationSha256 === undefined) {
		assert(encoded === undefined, "ACK_4405_ADOPTION_PLAN_DRIFT");
		// Only status can accept the format written before preparation existed.
		assert(verifyUnpreparedSource, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
		verifyUnpreparedSource(record.executorSource);
		return;
	}
	assert(typeof encoded === "string" && digest(encoded) === record.preparationSha256,
		"ACK_4405_ADOPTION_PREPARATION_DRIFT");
	const preparation = readPreparation(slot, record.operation);
	assert(!Object.hasOwn(preparation, "requestBytesSha256"), "ACK_4405_ADOPTION_PLAN_DRIFT");
}

async function verifiedPlanSource(record: Resource, verifyProof: VerifyProof | undefined, slot: Resource, verifyUnpreparedSource?: (source: string) => void): Promise<string> {
	if (record.schemaVersion === 1) {
		assertLegacyPlanEvidence(record, slot, verifyUnpreparedSource);
		return record.executorSource;
	}
	const proof = planProof(record);
	assert(verifyProof, "ACK_4405_ADOPTION_PLAN_UNVERIFIED");
	await verifyProof(proof);
	return proof.executorSource;
}

function assertHelmOwner(value: Resource, name: string) {
	assert(value.metadata.name === name && value.metadata.namespace === recoveryNamespace &&
		value.metadata.uid && value.metadata.resourceVersion && !value.metadata.deletionTimestamp &&
		value.metadata.annotations?.["meta.helm.sh/release-name"] === release &&
		value.metadata.annotations?.["meta.helm.sh/release-namespace"] === recoveryNamespace &&
		value.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm");
}

function configPair(inventory: Resource[]) {
	return Object.fromEntries(components.map(component => {
		const secret = readDocument(inventory, "Secret", configName(inventory, component));
		assert(secret.immutable === true && secret.type === "Opaque" &&
			secret.data["configuration.mjs"] && secret.data[validationKey]);
		return [component, secret];
	})) as Record<Component, Resource>;
}

/** Helm may replace only these two immutable configurations and their consumers. */
export function assertRecoverySuccessorManifest(previous: string, next: string, image: string, records: Record<Component, Record<string, string>>) {
	const old = objects(previous);
	const proposed = objects(next);
	const before = configPair(old);
	const after = configPair(proposed);
	function stable(inventory: Resource[], pair: typeof before, target: boolean) {
		return inventory.filter(object => !components.some(component => object === pair[component])).map(original => {
			const object = structuredClone(original);
			if (object.kind !== "Deployment") return object;
			const component = components.find(value => object.metadata.name === `agent-infra-${value}`);
			if (!component) return object;
			const volumes = object.spec.template.spec.volumes.filter((volume: Resource) =>
				volume.secret?.secretName === pair[component].metadata.name);
			assert.equal(volumes.length, 1);
			volumes[0].secret.secretName = "configuration";
			// Publication annotation is read from the real manifest again by check and activation.
			if (component === "api") delete object.metadata.annotations?.["agent-infra.agora.io/template-publication-config"];
			if (component === "worker") {
				const worker = object.spec.template.spec.containers.find((item: Resource) => item.name === "platform-worker");
				const trial = worker?.env.filter((item: Resource) => item.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE");
				assert(trial?.length === 1 && codexTrialImageDigest(trial[0].value) && !trial[0].valueFrom);
				if (target) assert.equal(trial[0].value, image);
				trial[0].value = "codex";
			}
			return object;
		}).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
	}
	assert.deepEqual(stable(old, before, false), stable(proposed, after, true));
	for (const component of components) {
		assert.notEqual(after[component].metadata.name, before[component].metadata.name);
		const { "configuration.mjs": _newModule, ...newFiles } = after[component].data;
		const { "configuration.mjs": _oldModule, ...expectedFiles } = records[component];
		assert.deepEqual(newFiles, expectedFiles);
	}
	return after;
}

export async function recoverOriginalCodex({
	operation, executorSource, request: input, directory, target, imageDigest, approvedIntent, activeImage, previous, get, kubectl, helm, render, workflowRun, reportProof, verifyProof, verifyTransition, beforeWrite, readRelease, claim, afterWrite,
}: {
	operation: "plan" | "adopt";
	executorSource: string;
	request: ReturnType<typeof readRecoveryAdoptionRequest>;
	directory: string;
	target: Target;
	imageDigest: string;
	approvedIntent?: RecoveryQualificationIntent;
	activeImage: string;
	previous: Inventory;
	get: Get;
	kubectl: Parameters<typeof publishRuntimeInputs>[3];
	helm: (dryRun: boolean, chart: string, values: string, expectedHash?: string) => Resource | Promise<Resource>;
	render: (chart: string, values: string) => string;
	workflowRun: WorkflowRun;
	reportProof: (proof: RecoveryPreparationProof | RecoveryPlanProof) => void;
	verifyProof: VerifyProof;
	verifyTransition: (manifest: string, candidateImage: string) => void;
	beforeWrite: () => void;
	readRelease: (revision: number) => Inventory;
	claim: (current: Resource, bytes: string, key: typeof recoveryAdoptionAttemptKey | ReturnType<typeof recoveryAdoptionPreparationKey>) => void;
	afterWrite: (phase: "claim" | "helm" | "consumer-readback" | "activate") => void;
}) {
	const { value: request, bytesSha256 } = input;
	// The workflow has already verified the source of this run.
	assert(sourceShaPattern.test(executorSource), "ACK_4405_ADOPTION_EXECUTOR_SOURCE_INVALID");
	assert(previous.record.version === baselineRevision && previous.record.info.status === "deployed" &&
		previous.record.config.configuration?.enabled && previous.record.config.isolatedPublicationAdminId === request.publicationId &&
		previous.record.config.automaticTemplatePublication?.enabled &&
		Object.keys(previous.record.config.automaticTemplatePublication.publicationIds ?? {}).length === 0 &&
		previous.record.config.sigCoreSdkTrialImage === activeImage);
	const getSlot = () => get("secret", candidateReceiptName);
	const initialSlot = getSlot();
	const marker = initialSlot.data?.[recoveryAdoptionAttemptKey];
	const planned = marker === undefined ? undefined : JSON.parse(Buffer.from(marker, "base64").toString("utf8"));
	const preparationKey = recoveryAdoptionPreparationKey(request.candidateOperation);
	if (operation === "plan") {
		assert(marker === undefined, "ACK_4405_ADOPTION_ALREADY_PLANNED");
		assert(initialSlot.data?.[preparationKey] !== undefined || request.executorSource === executorSource,
			"ACK_4405_ADOPTION_EXECUTOR_SOURCE_INVALID");
	} else {
		assert(planned?.state !== "attempted", "ACK_4405_ADOPTION_ALREADY_ATTEMPTED");
		assert(planned?.state === "planned", "ACK_4405_ADOPTION_PLAN_REQUIRED");
	}
	const approvalContext = {
		executorSource: request.executorSource, baselineRevision, publicationId: request.publicationId, imageDigest, target,
		baselineSha256: digest(previous.record.manifest), requestSha256: digest(JSON.stringify(request)),
		receiptUid: initialSlot.metadata.uid,
	};
	if (planned) {
		assert(planCandidateOperation(planned) === request.candidateOperation &&
			Object.entries(approvalContext).every(([key, value]) => isDeepStrictEqual(planned[key], value)) &&
			typeof planned.receiptVersion === "string" && /^template-[a-f0-9]{64}$/u.test(planned.validationRef) &&
			typeof planned.validation === "string", "ACK_4405_ADOPTION_PLAN_DRIFT");
		assertRequestBytes(planned, bytesSha256, "ACK_4405_ADOPTION_PLAN_DRIFT");
	}
	const planExecutorSource = planned ? await verifiedPlanSource(planned, verifyProof, initialSlot) : executorSource;
	if (planned)
		assert(planned.schemaVersion === 2, "ACK_4405_ADOPTION_PLAN_DRIFT");
	const evidence = readRecoveryCandidateEvidence(() => initialSlot, target, request.candidateOperation, { intent: approvedIntent });
	assert(evidence?.value.status === "passed", "ACK_4405_CANDIDATE_UNAVAILABLE");
	const approvalIdentity = { ...approvalContext, receiptSha256: evidence.receiptSha256 };
	if (planned) assert.equal(planned.receiptSha256, evidence.receiptSha256, "ACK_4405_ADOPTION_PLAN_DRIFT");
	const frozen = readPreparation(initialSlot, request.candidateOperation);
	const preparationSha256 = frozen && digest(initialSlot.data[preparationKey]);
	if (planned?.preparationSha256 !== undefined)
		assert.equal(preparationSha256, planned.preparationSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
	const freezing = operation === "plan" && !frozen;
	const pinned = planned ?? frozen;
	if (frozen) {
		assertPreparationIdentity(frozen, { ...approvalIdentity, validUntil: evidence.value.validUntil });
		assertRequestBytes(frozen, bytesSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
		await verifyProof(preparationProof(frozen, initialSlot.data[preparationKey]));
		if (planned) assert.equal(frozen.validation, planned.validation, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
	}
	const old = objects(previous.record.manifest);
	const baseline = configPair(old);
	const currentStamps = () => verifyManagedReleaseObjects(old, names => {
		const observed = JSON.parse(kubectl(["-n", recoveryNamespace, "get", ...names, "-o", "json"]));
		return observed.items ?? [observed];
	}).map(stamp);
	const baselineStamps = currentStamps();
	const assertBaseline = () => {
		beforeWrite();
		assert.deepEqual(currentStamps(), baselineStamps, "ACK_4405_BASELINE_OBJECT_DRIFT");
	};
	const currentConsumers = Object.fromEntries(components.map(component => {
		const name = `agent-infra-${component}`;
		const current = get("deployment", name);
		assertHelmOwner(current, name);
		assert.equal(configurationMount(current.spec.template.spec, component).name, baseline[component].metadata.name);
		return [component, current];
	})) as Record<Component, Resource>;
	const candidateDirectory = join(directory, "candidate");
	await mkdir(candidateDirectory, { mode: 0o700 });
	const candidate = await readRecoveryCandidate(getSlot, target, request.candidateOperation, imageDigest, candidateDirectory);
	assert.equal(candidate.receiptSha256, approvalIdentity.receiptSha256, "ACK_4405_ADOPTION_PLAN_DRIFT");
	assert.equal(candidate.binding.activeImage, activeImage);
	const revision = candidate.expected.templates[0]!.configurationRevision;
	const previousDigest = codexTrialImageDigest(activeImage)!;
	const candidateImage = candidate.binding.imageReference;
	const put = async (name: string, value: Buffer | string) => {
		const path = join(directory, name);
		await writeFile(path, value, { mode: 0o600, flag: "wx" });
		return path;
	};
	const json = (name: string, value: unknown) => put(name, JSON.stringify(value));
	const baseFiles = {
		codexTrial: true,
		trustedTrialTarget: await json("adoption-target.json", target),
		templates: await json("adoption-templates.json", candidate.expected),
		templateImages: await json("adoption-images.json", {
			schemaVersion: 1, platform: "linux/amd64", commitSha: target.sourceCommit,
			images: { codex: { repository: codexTrialRepository, digest: imageDigest } },
		}),
		recoveryOperation: request.candidateOperation,
		requests: await json("adoption-requests.json", {
			schemaVersion: 1, origin: previous.record.config.publicOrigin,
			requests: [{ bodyFile: await json("adoption-request.json", { source: { kind: "standard", templateId: "codex" } }) }],
		}),
	};
	const catalogApproval = {
		schemaVersion: 1, executorSource, operation: request.candidateOperation,
		installationId: target.installationId, namespaceUid: target.namespaceUid, sourceCommit: target.sourceCommit,
		targetImageDigest: imageDigest, publicationId: request.publicationId, catalogRevision: revision,
	};
	const stage = async (name: string, pair: typeof baseline) => {
		const entries = [];
		let profilesFile;
		for (const component of components) {
			const expected = pair[component];
			const live = get("secret", expected.metadata.name);
			assertHelmOwner(live, expected.metadata.name);
			assert(live.immutable === true && live.type === expected.type && isDeepStrictEqual(live.data, expected.data));
			const files: Record<string, string> = {};
			for (const [key, encoded] of Object.entries(live.data)) {
				assert(/^[-._A-Za-z0-9]+$/u.test(key) && typeof encoded === "string");
				files[key] = await put(`${name}-${component}-${key}`, Buffer.from(encoded, "base64"));
			}
			if (component === "worker") profilesFile = files[capacityKey];
			entries.push({ kind: "Secret", name: live.metadata.name, files });
		}
		assert(profilesFile);
		return {
			...baseFiles,
			bootstrap: await json(`${name}-bootstrap.json`, {
				schemaVersion: 1, clusterUid: target.clusterUid, namespace: target.namespace,
				installationId: target.installationId, objects: entries,
			}),
			capacity: await json(`${name}-capacity.json`, {
				...request.capacity, sourceSha: target.sourceCommit, profilesFile, evidence: [],
				workerSecretRef: { name: pair.worker.metadata.name, key: capacityKey },
			}),
		};
	};
	const plan = await publishRuntimeInputs(await stage("baseline", baseline), previous.record.manifest,
		target.sourceCommit, kubectl, false, undefined, {
			successor: true,
			recoveryPlannedValidation: pinned && Buffer.from(pinned.validation, "base64"),
		});
	assert(plan.successor?.secrets.length === 2);
	const values = structuredClone(previous.record.config);
	values.automaticTemplatePublication.publicationIds = { codex: request.publicationId };
	values.sigCoreSdkTrialImage = candidateImage;
	const expected = {} as Record<Component, Record<string, string>>;
	const plans = plan.successor.secrets;
	for (const component of components) {
		const entry = plans.find(item => item.components.length === 1 && item.components[0] === component);
		assert(entry && entry.name === baseline[component].metadata.name &&
			entry.changedKeys.includes(validationKey) && entry.changedKeys.every(key => key === validationKey ||
				(component === "worker" && key === capacityKey)));
		expected[component] = entry.data;
		const base = values.configuration[component];
		for (const key of entry.changedKeys) base[key] = entry.data[key];
		const source = Buffer.from(base["configuration.mjs"], "base64").toString("utf8");
		const installed = Buffer.from(baseline[component].data["configuration.mjs"], "base64").toString("utf8");
		assert(installed.startsWith(source + "\n"));
		base["configuration.mjs"] = Buffer.from(rebindRecoveryConfiguration(source, component, {
			previousDigest, imageDigest, sourceCommit: target.sourceCommit, configurationRevision: revision,
		})).toString("base64");
		if (component === "worker") base["template-publication.mjs"] = baseline.worker.data["template-publication.mjs"];
	}
	const validation = expected.api[validationKey]!;
	assert.equal(validation, expected.worker[validationKey]);
	if (planned) assert.equal(validation, planned.validation, "ACK_4405_ADOPTION_PLAN_DRIFT");
	const encoded = JSON.stringify(values);
	const valuesSha256 = digest(encoded);
	if (frozen) assert(frozen.validation === validation && frozen.valuesSha256 === valuesSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
	const checkManifest = (manifest: string) => {
		const proposed = assertRecoverySuccessorManifest(previous.record.manifest, manifest, candidateImage, expected);
		for (const component of components) {
			const effective = Buffer.from(proposed[component].data["configuration.mjs"], "base64").toString("utf8");
			const base = Buffer.from(values.configuration[component]["configuration.mjs"], "base64").toString("utf8");
			assert(effective.startsWith(base + "\n"));
		}
		return proposed;
	};
	const configurationNames = (proposed: typeof baseline) => ({
		api: proposed.api.metadata.name,
		worker: proposed.worker.metadata.name,
	});
	const assertPredecessors = () => {
		for (const item of plans) {
			const current = get("secret", item.name);
			assertHelmOwner(current, item.name);
			assert.deepEqual(stamp(current), [item.uid, item.resourceVersion]);
		}
	};
	const validUntil = evidence.value.validUntil as number;
	const assertValidity = () => assert(validUntil > Date.now() + candidate.expected.minValidityMs, "ACK_4405_CANDIDATE_BINDING_INVALID");
	const persist = (record: Resource, key: typeof recoveryAdoptionAttemptKey | ReturnType<typeof recoveryAdoptionPreparationKey>) => {
		candidate.assertCurrent();
		assertBaseline();
		assertPredecessors();
		const latest = getSlot();
		assert.deepEqual(stamp(latest), stamp(initialSlot));
		assert.deepEqual(latest.data, initialSlot.data, "ACK_4405_ADOPTION_PLAN_DRIFT");
		assertValidity();
		const encoded = Buffer.from(JSON.stringify(record)).toString("base64");
		const data = { ...latest.data, [key]: encoded };
		if (key === preparationKey) reportProof(preparationProof(record, encoded));
		else if (record.state === "planned") reportProof(planProof(record));
		afterWrite("claim");
		claim(latest, encoded, key);
		const confirmed = getSlot();
		assert(confirmed.metadata.uid === latest.metadata.uid &&
			confirmed.metadata.resourceVersion !== latest.metadata.resourceVersion &&
			isDeepStrictEqual(confirmed.data, data), "ACK_4405_ADOPTION_CLAIM_UNKNOWN");
		return { confirmed, data };
	};

	const probe = await readFile(new URL("./trial-consumer-readback.mjs", import.meta.url), "utf8");
	const validationRef = kubectl(["-n", recoveryNamespace, "exec", "-i", "deployment/agent-infra-api", "-c", "platform-api",
		"--", "node", "--input-type=module", "-", "candidate-reference", JSON.stringify({
			record: JSON.parse(Buffer.from(validation, "base64").toString("utf8")), previousDigest,
		})], probe);
	assert(/^template-[a-f0-9]{64}$/u.test(validationRef), "ACK_4405_VALIDATION_REF_INVALID");
	if (planned) assert.equal(validationRef, planned.validationRef, "ACK_4405_ADOPTION_PLAN_DRIFT");
	if (frozen) assert.equal(validationRef, frozen.validationRef, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
	const readBoundPvc = () => {
		const pvc = get("pvc", request.pvc.name);
		assert(pvc.metadata.uid === request.pvc.uid && pvc.status.phase === "Bound");
		return pvc;
	};
	assertValidity();
	const chart = join(await mkdtemp(join(directory, "chart-")), "r30");
	restoreInstalledChart(previous.record.chart, chart, "ACK_4405_ADOPTION_STORED_CHART_INVALID");
	if (freezing || (operation === "plan" && frozen)) {
		const manifest = render(chart, encoded);
		const configurationSecrets = configurationNames(checkManifest(manifest));
		if (frozen) assert.deepEqual(configurationSecrets, frozen.configurationSecrets, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
		else {
			verifyTransition(manifest, candidateImage);
			readBoundPvc();
			persist({ schemaVersion: 1, preparationFormat: 2, operation: request.candidateOperation, ...approvalIdentity, requestBytesSha256: bytesSha256,
				validation, validationRef, valuesSha256, validUntil, configurationSecrets,
				preparationRun: workflowRun.run, preparationAttempt: workflowRun.attempt }, preparationKey);
			return { kind: "ack-4405-recovery-adoption-preparation", status: "frozen",
				publicationId: request.publicationId, candidateOperation: request.candidateOperation, configurationSecrets,
				valuesSha256, validUntil, preparationExecutorSource: request.executorSource, businessVerified: false };
		}
	}
	const publicationFile = await json("adoption-catalog.json", { ...catalogApproval, validationRef });
	const catalog = (phase: "check" | "activate", manifest: string, readCandidate?: typeof getSlot) => runRecoveryCatalogPhase({
		phase, run: kubectl, manifest, candidateSource: target.sourceCommit, operation: request.candidateOperation,
		publicationFile, targetFile: baseFiles.trustedTrialTarget, templateImages: baseFiles.templateImages,
		assertExecutor: approved => assert.equal(approved, executorSource), readCandidate,
	});
	const prepared = await helm(true, chart, encoded);
	assert(prepared.name === release && prepared.namespace === recoveryNamespace && prepared.version === baselineRevision + 1);
	const proposed = checkManifest(prepared.manifest);
	if (frozen) assert.deepEqual(configurationNames(proposed), frozen.configurationSecrets, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
	verifyTransition(prepared.manifest, candidateImage);
	const manifestSha256 = renderedHash(prepared.manifest);
	if (planned) {
		assert.equal(manifestSha256, planned.manifestSha256, "ACK_4405_ADOPTION_PLAN_DRIFT");
		await catalog("check", prepared.manifest);
	}
	const pvc = readBoundPvc();
	if (planned) assert.equal(validUntil, planned.validUntil, "ACK_4405_ADOPTION_PLAN_DRIFT");
	const record = planned
		? { ...planned, state: "attempted", adoptionExecutorSource: executorSource }
		: { schemaVersion: 2, candidateOperation: request.candidateOperation, ...approvalIdentity,
			requestBytesSha256: bytesSha256, manifestSha256, validation, validationRef,
			validUntil, receiptVersion: initialSlot.metadata.resourceVersion, preparationSha256, state: "planned",
			planExecutorSource, planRun: workflowRun.run, planAttempt: workflowRun.attempt };
	const { confirmed, data: attemptedData } = persist(record, recoveryAdoptionAttemptKey);
	if (!planned) return { kind: "ack-4405-recovery-adoption-plan", status: "planned",
		publicationId: request.publicationId, candidateOperation: request.candidateOperation, validationRef,
		configurationSecrets: configurationNames(proposed), preparationExecutorSource: request.executorSource,
		planExecutorSource, businessVerified: false };
	// The attempt CAS changed the resource version while preserving the approved candidate bytes.
	const attemptedStamp = stamp(confirmed);
	const readAdoptionCandidate = () => {
		const slot = getSlot();
		assert(isDeepStrictEqual(stamp(slot), attemptedStamp) && isDeepStrictEqual(slot.data, attemptedData),
			"ACK_4405_ADOPTION_RECEIPT_DRIFT");
		assertValidity();
		return slot;
	};
	await catalog("check", prepared.manifest, readAdoptionCandidate);
	assertBaseline();
	assertPredecessors();
	readAdoptionCandidate();
	afterWrite("helm");
	await helm(false, chart, encoded, manifestSha256);
	const installed = readRelease(baselineRevision + 1).record;
	assert(installed.version === baselineRevision + 1 && installed.info.status === "deployed" &&
		isDeepStrictEqual(installed.config, values) && renderedHash(installed.manifest) === manifestSha256);
	afterWrite("consumer-readback");
	readAdoptionCandidate();
	for (const component of components) {
		const name = `agent-infra-${component}`;
		const current = get("deployment", name);
		assertHelmOwner(current, name);
		assert.equal(current.metadata.uid, currentConsumers[component].metadata.uid);
		assert.equal(configurationMount(current.spec.template.spec, component).name, proposed[component].metadata.name);
	}
	const candidateReadArgs = ["-n", recoveryNamespace, "get", "secret", candidateReceiptName, "-o", "json"];
	await publishRuntimeInputs(await stage("successor", proposed), installed.manifest, target.sourceCommit,
		(args, input) => isDeepStrictEqual(args, candidateReadArgs) ? JSON.stringify(readAdoptionCandidate()) : kubectl(args, input),
		false, undefined, { successor: true, recoverySuccessorReadback: true, recoveryValidationRef: validationRef });
	const endPvc = get("pvc", request.pvc.name);
	assert(endPvc.metadata.uid === pvc.metadata.uid && endPvc.status.phase === "Bound");
	afterWrite("activate");
	const activated = await catalog("activate", installed.manifest, readAdoptionCandidate);
	readAdoptionCandidate();
	return { ...activated, candidateOperation: request.candidateOperation, observedRevision: installed.version,
		...(frozen && { preparationExecutorSource: request.executorSource }),
		planExecutorSource, adoptionExecutorSource: executorSource };
}

export async function originalCodexRecoveryStatus({
	request: input, executorSource, target, directory, approvedIntent, officialCandidateDigest, verifyProof, observeSuccessor, get, kubectl, verifyUnpreparedSource,
}: {
	request: ReturnType<typeof readRecoveryAdoptionRequest>;
	executorSource: string;
	target: Target;
	directory: string;
	approvedIntent?: RecoveryQualificationIntent;
	officialCandidateDigest?: () => Promise<string>;
	verifyProof?: VerifyProof;
	verifyUnpreparedSource?: (source: string) => void;
	observeSuccessor: () => SuccessorObservation;
	get: Get;
	kubectl: Parameters<typeof publishRuntimeInputs>[3];
}) {
	assert(sourceShaPattern.test(executorSource), "ACK_4405_ADOPTION_EXECUTOR_SOURCE_INVALID");
	const { value: request, bytesSha256 } = input;
	const slot = get("secret", candidateReceiptName);
	const evidence = readRecoveryCandidateEvidence(() => slot, target, request.candidateOperation, { intent: approvedIntent });
	const identity = { kind: "ack-4405-recovery-adoption-status", candidateOperation: request.candidateOperation,
		publicationId: request.publicationId, statusExecutorSource: executorSource, businessVerified: false };
	const raw = slot.data?.[recoveryAdoptionAttemptKey];
	if (evidence?.value.status === "claimed") {
		assert(raw === undefined || evidence.originalOnly, "ACK_4405_ADOPTION_PLAN_DRIFT");
		return { ...identity, status: "not-attempted", candidateStatus: "claimed", submission: "unknown" };
	}
	if (evidence?.historical && evidence.value.status === "passed")
		return { ...identity, status: "not-attempted", candidateStatus: "expired",
			validUntil: evidence.value.validUntil, receiptSha256: evidence.receiptSha256 };
	const frozen = raw === undefined && evidence?.value.status === "passed" ? readPreparation(slot, request.candidateOperation) : undefined;
	if (evidence?.binding.intent || frozen) {
		assert(evidence?.value.status === "passed", "ACK_4405_CANDIDATE_UNAVAILABLE");
		const approvedDigest = await officialCandidateDigest?.();
		assert(approvedDigest && approvedDigest === evidence.binding.imageDigest, "ACK_4405_CANDIDATE_BINDING_INVALID");
		if (raw === undefined) {
			const validUntil = evidence.value.validUntil as number;
			if (validUntil <= Date.now()) return { ...identity, status: "not-attempted", candidateStatus: "expired", validUntil, receiptSha256: evidence.receiptSha256 };
			const candidateDirectory = join(directory, "status-candidate");
			await mkdir(candidateDirectory, { mode: 0o700 });
			const candidate = await readRecoveryCandidate(() => get("secret", candidateReceiptName),
				target, request.candidateOperation, approvedDigest, candidateDirectory);
			assert.equal(candidate.receiptSha256, evidence.receiptSha256, "ACK_4405_CANDIDATE_SLOT_CHANGED");
			candidate.assertCurrent();
			if (frozen) {
				assertPreparationIdentity(frozen, {
					executorSource: request.executorSource, receiptUid: slot.metadata.uid, receiptSha256: evidence.receiptSha256,
					requestSha256: digest(JSON.stringify(request)), publicationId: request.publicationId,
					imageDigest: approvedDigest, target, validUntil,
				});
				assertRequestBytes(frozen, bytesSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
				assert(verifyProof, "ACK_4405_ADOPTION_PREPARATION_UNVERIFIED");
				await verifyProof(preparationProof(frozen, slot.data[recoveryAdoptionPreparationKey(request.candidateOperation)]));
				candidate.assertCurrent();
			}
			return { ...identity, status: "not-attempted", candidateStatus: "passed", validUntil, receiptSha256: evidence.receiptSha256,
				...(frozen && { preparation: { configurationSecrets: frozen.configurationSecrets,
					valuesSha256: frozen.valuesSha256, preparationExecutorSource: frozen.executorSource } }) };
		}
	}
	const { successorState, installed } = observeSuccessor();
	const report = { ...identity, successorState };
	if (raw === undefined) return { ...report, status: "not-attempted" };
	assert(evidence?.value.status === "passed");
	const attempt = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
	assert(planCandidateOperation(attempt) === request.candidateOperation &&
		attempt.executorSource === request.executorSource && attempt.publicationId === request.publicationId &&
		attempt.requestSha256 === digest(JSON.stringify(request)) && attempt.baselineRevision === baselineRevision &&
		/^sha256:[0-9a-f]{64}$/u.test(attempt.imageDigest), "ACK_4405_ADOPTION_PLAN_DRIFT");
	assert(/^template-[a-f0-9]{64}$/u.test(attempt.validationRef) && isDeepStrictEqual(attempt.target, target) &&
		attempt.receiptUid === slot.metadata.uid && attempt.receiptSha256 === evidence.receiptSha256 &&
		attempt.imageDigest === evidence.binding.imageDigest && attempt.validUntil === evidence.value.validUntil &&
		Number.isSafeInteger(attempt.validUntil));
	assertRequestBytes(attempt, bytesSha256, "ACK_4405_ADOPTION_PLAN_DRIFT");
	const planExecutorSource = await verifiedPlanSource(attempt, verifyProof, slot, verifyUnpreparedSource);
	if (attempt.preparationSha256 !== undefined) {
		const preparationKey = recoveryAdoptionPreparationKey(request.candidateOperation);
		const encoded = slot.data[preparationKey];
		assert(typeof encoded === "string" && digest(encoded) === attempt.preparationSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
		if (attempt.schemaVersion === 2) {
			const preparation = readPreparation(slot, request.candidateOperation)!;
			assertPreparationIdentity(preparation, {
				executorSource: request.executorSource, receiptUid: slot.metadata.uid, receiptSha256: attempt.receiptSha256,
				requestSha256: attempt.requestSha256, publicationId: request.publicationId, imageDigest: attempt.imageDigest,
				target, validUntil: attempt.validUntil, baselineSha256: attempt.baselineSha256,
				validation: attempt.validation, validationRef: attempt.validationRef,
			});
			assertRequestBytes(preparation, bytesSha256, "ACK_4405_ADOPTION_PREPARATION_DRIFT");
		}
	}
	const planSources = { ...(attempt.preparationSha256 && { preparationExecutorSource: request.executorSource }), planExecutorSource };
	if (attempt.state === "planned") return { ...report, ...planSources,
		status: attempt.validUntil > Date.now() ? "planned" : "expired", validationRef: attempt.validationRef };
	assert(attempt.state === "attempted");
	// Before sources were split, a recorded attempt necessarily ran on the plan commit.
	const adoptionExecutorSource = attempt.schemaVersion === 1
		? attempt.adoptionExecutorSource ?? planExecutorSource : attempt.adoptionExecutorSource;
	assert(typeof adoptionExecutorSource === "string" && sourceShaPattern.test(adoptionExecutorSource));
	const sources = { ...planSources, adoptionExecutorSource };
	const current = installed?.record;
	if (!current || current.info.status !== "deployed")
		return { ...report, ...sources, status: "helm-unconfirmed", releaseStatus: current?.info.status ?? "unknown" };
	assert(current.version === baselineRevision + 1 && renderedHash(current.manifest) === attempt.manifestSha256);
	const candidate = JSON.parse(Buffer.from(configPair(objects(current.manifest)).api.data[validationKey], "base64").toString("utf8")).candidate;
	assert(candidate.imageDigest === attempt.imageDigest && candidate.templateId === "codex");
	const json = async (name: string, value: unknown) => {
		const path = join(directory, name);
		await writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
		return path;
	};
	const publication = await runRecoveryCatalogPhase({
		phase: "status", run: kubectl, manifest: current.manifest, candidateSource: target.sourceCommit,
		operation: request.candidateOperation, assertExecutor: approved => assert.equal(approved, executorSource),
		targetFile: await json("status-target.json", target),
		templateImages: await json("status-image.json", {
			schemaVersion: 1, platform: "linux/amd64", commitSha: recoveryPublication.source,
			images: { codex: { repository: codexTrialRepository, digest: candidate.imageDigest } },
		}),
		publicationFile: await json("status-publication.json", {
			schemaVersion: 1, executorSource, operation: request.candidateOperation,
			installationId: target.installationId, namespaceUid: target.namespaceUid, sourceCommit: target.sourceCommit,
			targetImageDigest: attempt.imageDigest, publicationId: request.publicationId, catalogRevision: candidate.configurationRevision, validationRef: attempt.validationRef,
		}),
	});
	return { ...report, ...sources, observedRevision: current.version, status: publication.status };
}

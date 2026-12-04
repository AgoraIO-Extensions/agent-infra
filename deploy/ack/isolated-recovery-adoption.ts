import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { codexTrialImageDigest, codexTrialRepository } from "./active-codex-trial.ts";
import { configurationMount, rebindRecoveryConfiguration } from "./configuration-source-preflight.ts";
import { candidateReceiptName, readRecoveryCandidate, recoveryAdoptionAttemptKey, recoveryNamespace, recoveryPublication } from "./isolated-recovery-candidate.ts";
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
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const readDocument = (inventory: Resource[], kind: string, name: string) => {
	const matches = inventory.filter(object => object.kind === kind && object.metadata.name === name);
	assert.equal(matches.length, 1);
	return matches[0]!;
};
const configName = (inventory: Resource[], component: Component) =>
	configurationMount(readDocument(inventory, "Deployment", `agent-infra-${component}`).spec.template.spec, component).name;

export function readRecoveryAdoptionRequest(raw: Buffer, executorSource?: string) {
	const request: AdoptionRequest = JSON.parse(raw.toString("utf8"));
	assert(request.schemaVersion === 1 && /^[a-f0-9]{40}$/u.test(request.executorSource) &&
		(executorSource === undefined || request.executorSource === executorSource) &&
		/^[1-9][0-9]*\/[1-9][0-9]*$/u.test(request.candidateOperation) &&
		/^[A-Za-z0-9_-]{1,128}$/u.test(request.publicationId) &&
		request.capacity?.schemaVersion === 1 && Object.keys(request.capacity).every(key =>
			["schemaVersion", "resourceProfileRef", "resources", "storageSize", "storageClassName", "workspaceSnapshotEgress", "sessionRuntimePlacement"].includes(key)) &&
		/^[a-z0-9][-a-z0-9.]{0,252}$/u.test(request.pvc?.name) &&
		typeof request.pvc.uid === "string" && request.pvc.uid.length > 0);
	return request;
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
	request, directory, target, imageDigest, activeImage, previous, get, kubectl, helm, verifyTransition, beforeWrite, readRelease, claim, afterWrite,
}: {
	request: AdoptionRequest;
	directory: string;
	target: Target;
	imageDigest: string;
	activeImage: string;
	previous: Inventory;
	get: Get;
	kubectl: Parameters<typeof publishRuntimeInputs>[3];
	helm: (dryRun: boolean, values: string) => Resource;
	verifyTransition: (manifest: string, candidateImage: string) => void;
	beforeWrite: () => void;
	readRelease: (revision: number) => Inventory;
	claim: (current: Resource, bytes: string) => void;
	afterWrite: (phase: "claim" | "helm" | "consumer-readback" | "activate") => void;
}) {
	assert(previous.record.version === baselineRevision && previous.record.info.status === "deployed" &&
		previous.record.config.configuration?.enabled && previous.record.config.isolatedPublicationAdminId === request.publicationId &&
		previous.record.config.automaticTemplatePublication?.enabled &&
		Object.keys(previous.record.config.automaticTemplatePublication.publicationIds ?? {}).length === 0 &&
		previous.record.config.sigCoreSdkTrialImage === activeImage);
	const getSlot = () => get("secret", candidateReceiptName);
	const initialSlot = getSlot();
	assert(!Object.hasOwn(initialSlot.data, recoveryAdoptionAttemptKey), "ACK_4405_ADOPTION_ALREADY_ATTEMPTED");
	const old = objects(previous.record.manifest);
	const baseline = configPair(old);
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
	const publicationFile = await json("adoption-catalog.json", {
		schemaVersion: 1, executorSource: request.executorSource, operation: request.candidateOperation,
		installationId: target.installationId, namespaceUid: target.namespaceUid, sourceCommit: target.sourceCommit,
		targetImageDigest: imageDigest, publicationId: request.publicationId, catalogRevision: revision,
	});
	const catalog = (phase: "check" | "activate", manifest: string) => runRecoveryCatalogPhase({
		phase, run: kubectl, manifest, candidateSource: target.sourceCommit, operation: request.candidateOperation,
		publicationFile, targetFile: baseFiles.trustedTrialTarget, templateImages: baseFiles.templateImages,
		assertExecutor: approved => assert.equal(approved, request.executorSource),
	});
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
		target.sourceCommit, kubectl, false, undefined, { successor: true });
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
	assert.deepEqual(expected.api[validationKey], expected.worker[validationKey]);
	const encoded = JSON.stringify(values);
	const prepared = helm(true, encoded);
	assert(prepared.name === release && prepared.namespace === recoveryNamespace && prepared.version === baselineRevision + 1);
	const proposed = assertRecoverySuccessorManifest(previous.record.manifest, prepared.manifest, candidateImage, expected);
	for (const component of components) {
		const effective = Buffer.from(proposed[component].data["configuration.mjs"], "base64").toString("utf8");
		const base = Buffer.from(values.configuration[component]["configuration.mjs"], "base64").toString("utf8");
		assert(effective.startsWith(base + "\n"));
	}
	verifyTransition(prepared.manifest, candidateImage);
	await catalog("check", prepared.manifest);
	const pvc = get("pvc", request.pvc.name);
	assert(pvc.metadata.uid === request.pvc.uid && pvc.status.phase === "Bound");
	candidate.assertCurrent();
	beforeWrite();
	const assertPredecessors = () => {
		for (const item of plans) {
			const current = get("secret", item.name);
			assertHelmOwner(current, item.name);
			assert.deepEqual(stamp(current), [item.uid, item.resourceVersion]);
		}
	};
	assertPredecessors();
	const latest = getSlot();
	assert.deepEqual(stamp(latest), stamp(initialSlot));
	const record = Buffer.from(JSON.stringify({
		schemaVersion: 1, operation: request.candidateOperation, executorSource: request.executorSource,
		baselineRevision, publicationId: request.publicationId, imageDigest, manifestSha256: digest(prepared.manifest),
	})).toString("base64");
	afterWrite("claim");
	claim(latest, record);
	const confirmed = getSlot();
	assert(confirmed.metadata.uid === latest.metadata.uid &&
		isDeepStrictEqual(confirmed.data, { ...latest.data, [recoveryAdoptionAttemptKey]: record }), "ACK_4405_ADOPTION_CLAIM_UNKNOWN");
	await catalog("check", prepared.manifest);
	beforeWrite();
	const validation = JSON.parse(await readFile(candidate.expected.templates[0]!.validationFile, "utf8"));
	assert(validation.validUntil > Date.now() + candidate.expected.minValidityMs);
	assertPredecessors();
	assert.deepEqual(stamp(getSlot()), stamp(confirmed));
	afterWrite("helm");
	helm(false, encoded);
	const installed = readRelease(baselineRevision + 1).record;
	assert(installed.version === baselineRevision + 1 && installed.info.status === "deployed" &&
		isDeepStrictEqual(installed.config, values) && digest(installed.manifest) === digest(prepared.manifest));
	afterWrite("consumer-readback");
	for (const component of components) {
		const name = `agent-infra-${component}`;
		const current = get("deployment", name);
		assertHelmOwner(current, name);
		assert.equal(current.metadata.uid, currentConsumers[component].metadata.uid);
		assert.equal(configurationMount(current.spec.template.spec, component).name, proposed[component].metadata.name);
	}
	await publishRuntimeInputs(await stage("successor", proposed), installed.manifest, target.sourceCommit,
		kubectl, false, undefined, { successor: true, recoverySuccessorReadback: true });
	const endPvc = get("pvc", request.pvc.name);
	assert(endPvc.metadata.uid === pvc.metadata.uid && endPvc.status.phase === "Bound");
	afterWrite("activate");
	const activated = await catalog("activate", installed.manifest);
	return { ...activated, candidateOperation: request.candidateOperation, observedRevision: installed.version };
}

export async function originalCodexRecoveryStatus({
	request, target, directory, successorState, installed, get, kubectl,
}: {
	request: AdoptionRequest;
	target: Target;
	directory: string;
	successorState: "present" | "not-found" | "unavailable";
	installed?: Inventory;
	get: Get;
	kubectl: Parameters<typeof publishRuntimeInputs>[3];
}) {
	const slot = get("secret", candidateReceiptName);
	assert(slot.kind === "Secret" && slot.metadata.name === candidateReceiptName && slot.metadata.namespace === target.namespace &&
		slot.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === target.installationId &&
		!slot.metadata.deletionTimestamp);
	const report = { kind: "ack-4405-recovery-adoption-status", candidateOperation: request.candidateOperation,
		publicationId: request.publicationId, successorState, businessVerified: false };
	const raw = slot.data?.[recoveryAdoptionAttemptKey];
	if (raw === undefined) return { ...report, status: "not-attempted" };
	const attempt = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
	assert(attempt.schemaVersion === 1 && attempt.operation === request.candidateOperation &&
		attempt.executorSource === request.executorSource && attempt.publicationId === request.publicationId &&
		attempt.baselineRevision === baselineRevision && /^sha256:[0-9a-f]{64}$/u.test(attempt.imageDigest));
	const current = installed?.record;
	if (!current || current.info.status !== "deployed")
		return { ...report, status: "helm-unconfirmed", releaseStatus: current?.info.status ?? "unknown" };
	assert(current.version === baselineRevision + 1 && digest(current.manifest) === attempt.manifestSha256);
	const candidate = JSON.parse(Buffer.from(configPair(objects(current.manifest)).api.data[validationKey], "base64").toString("utf8")).candidate;
	assert(candidate.imageDigest === attempt.imageDigest && candidate.templateId === "codex");
	const json = async (name: string, value: unknown) => {
		const path = join(directory, name);
		await writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
		return path;
	};
	const publication = await runRecoveryCatalogPhase({
		phase: "status", run: kubectl, manifest: current.manifest, candidateSource: target.sourceCommit,
		operation: request.candidateOperation, assertExecutor: approved => assert.equal(approved, request.executorSource),
		targetFile: await json("status-target.json", target),
		templateImages: await json("status-image.json", {
			schemaVersion: 1, platform: "linux/amd64", commitSha: recoveryPublication.source,
			images: { codex: { repository: codexTrialRepository, digest: candidate.imageDigest } },
		}),
		publicationFile: await json("status-publication.json", {
			schemaVersion: 1, executorSource: request.executorSource, operation: request.candidateOperation,
			installationId: target.installationId, namespaceUid: target.namespaceUid, sourceCommit: target.sourceCommit,
			targetImageDigest: attempt.imageDigest, publicationId: request.publicationId, catalogRevision: candidate.configurationRevision,
		}),
	});
	return { ...report, observedRevision: current.version, status: publication.status };
}

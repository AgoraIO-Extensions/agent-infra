import {
	createdObjectAuditKey,
	namespaceUidPattern,
	positiveInteger,
} from "./bootstrap.ts";
import {
	type Declaration,
	type Descriptor,
	declaredObjects,
	digest,
	image,
	namespace,
	resourceId,
	restPath,
} from "./objects.ts";

export type Operation = "restore" | "status" | "cleanup";
export type Run = { runId: string; attempt: string };
export type Source = { sha: string; tree: string };
export type Version = { uid: string; resourceVersion: string };
export type AuditedCreation = Descriptor & {
	uid: string;
	auditId: string;
};
export const createFieldManager = ({ runId, attempt }: Run) =>
	`ack4438-${runId}-${attempt}`;
export type LiveObject = Omit<Declaration, "metadata"> & {
	metadata: Declaration["metadata"] &
		Version & { deletionTimestamp?: string; generation?: number };
	status?: Record<string, unknown>;
};
type Boundary = {
	namespaceUid: string;
	installationDigest: string;
	sharedRouteDigest: string;
};
type Observation = Descriptor &
	Version & {
		ready: boolean | null;
		terminating: boolean;
		stateDigest: string;
	};
type ResourceReceipt = Descriptor & {
	created: Version & Run & { source: Source; stateDigest: string };
	observed?: Observation | null;
};
export type RestoreReceipt = {
	schemaVersion: 1;
	operation: Operation;
	run: Run;
	source: Source;
	namespaceUid: string;
	installationDigest: string;
	declarationDigest: string;
	codeDigest: string;
	runtimeImage: string;
	originalRun?: Run;
	plan: (Descriptor & { live: Observation | null })[];
	resources: ResourceReceipt[];
	observations: (Descriptor & { live: Observation | null })[];
	sharedRouteDigest: string;
	pendingCreate?: Descriptor & { intentDigest: string };
	auditedCreation?: AuditedCreation;
	complete: boolean;
};

type Input = {
	operation: Operation;
	run: Run;
	source: Source;
	namespaceUid: string;
	installationDigest: string;
	declarationDigest: string;
	codeDigest: string;
	objects: Declaration[];
	runtimeImage?: string;
	original?: RestoreReceipt;
	auditedCreation?: AuditedCreation;
};
type Kubernetes = {
	readBoundary: () => Boundary;
	get: (resource: Descriptor) => LiveObject | null;
	previewCreate: (object: Declaration) => LiveObject;
	create: (object: Declaration) => LiveObject;
	delete: (resource: Descriptor, version: Version) => void;
};

export class ReceiptError extends Error {}

function requireValue(value: unknown, error: string): asserts value {
	if (!value) throw new ReceiptError(error);
}

function ready(object: LiveObject): boolean | null {
	if (object.metadata.deletionTimestamp) return false;
	switch (object.kind) {
		case "Deployment":
			return (
				object.metadata.generation === object.status?.observedGeneration &&
				object.status?.updatedReplicas === 1 &&
				object.status?.availableReplicas === 1
			);
		case "Service":
			return (
				typeof object.spec?.clusterIP === "string" &&
				object.spec.clusterIP !== "" &&
				object.spec.clusterIP !== "None"
			);
		case "Ingress": {
			const loadBalancer = object.status?.loadBalancer as
				| { ingress?: unknown[] }
				| undefined;
			return (loadBalancer?.ingress?.length ?? 0) > 0;
		}
		case "Certificate":
			return (
				Array.isArray(object.status?.conditions) &&
				object.status.conditions.some(
					(condition) =>
						condition.type === "Ready" &&
						condition.status === "True" &&
						condition.observedGeneration === object.metadata.generation,
				)
			);
		default:
			return null;
	}
}

function observe(
	object: LiveObject | null,
	expected: Descriptor,
): Observation | null {
	if (!object) return null;
	const {
		metadata: {
			name,
			uid,
			resourceVersion,
			labels,
			annotations,
			deletionTimestamp,
		},
		kind,
		spec,
		data,
		immutable,
	} = object;
	requireValue(
		kind === expected.kind &&
			name === expected.name &&
			typeof uid === "string" &&
			uid &&
			typeof resourceVersion === "string" &&
			resourceVersion,
		"ACK_4438_RESOURCE_RESPONSE_INVALID",
	);
	const recordedAnnotations = { ...annotations };
	delete recordedAnnotations["deployment.kubernetes.io/revision"];
	return {
		kind,
		name,
		uid,
		resourceVersion,
		ready: ready(object),
		terminating: Boolean(deletionTimestamp),
		stateDigest: digest({
			labels,
			annotations: recordedAnnotations,
			spec,
			data,
			immutable,
		}),
	};
}

function creationIntentDigest(object: LiveObject, target: Descriptor) {
	requireValue(
		object?.kind === target.kind &&
			object.metadata?.name === target.name &&
			object.metadata.namespace === namespace,
		"ACK_4438_RESOURCE_RESPONSE_INVALID",
	);
	const { metadata, status: _status, spec, ...fields } = object;
	const stableMetadata: Record<string, unknown> = { ...metadata };
	for (const field of ["uid", "resourceVersion", "creationTimestamp", "managedFields"])
		delete stableMetadata[field];
	const annotations = { ...metadata.annotations };
	delete annotations["deployment.kubernetes.io/revision"];
	const stableSpec = { ...spec };
	if (object.kind === "Service") {
		// Dry-run addresses are predictions. Retain the approved IP family and Service settings.
		delete stableSpec.clusterIP;
		delete stableSpec.clusterIPs;
	}
	return digest({
		...fields,
		metadata: { ...stableMetadata, annotations },
		spec: stableSpec,
	});
}

function confirmCreationIntent(
	current: LiveObject,
	pending: NonNullable<RestoreReceipt["pendingCreate"]>,
) {
	requireValue(
		/^[a-f0-9]{64}$/u.test(pending.intentDigest) &&
			creationIntentDigest(current, pending) === pending.intentDigest,
		"ACK_4438_CREATE_INTENT_DRIFT",
	);
}

export function auditedCreationFromEvent(
	event: {
		level?: string;
		verb?: string;
		stage?: string;
		requestURI?: string;
		auditID?: string;
		user?: { username?: string };
		impersonatedUser?: unknown;
		responseStatus?: { code?: number };
		annotations?: Record<string, unknown>;
	},
	original: RestoreReceipt,
	writer: string,
	readLive: (target: Descriptor) => LiveObject | null,
): AuditedCreation {
	const target = original.pendingCreate;
	requireValue(
		target &&
			original.operation === "restore" &&
			!original.complete &&
			declaredObjects().objects.some(
				({ kind, metadata }) =>
					kind === target.kind && metadata.name === target.name,
			) &&
			positiveInteger.test(original.run.runId) &&
			positiveInteger.test(original.run.attempt) &&
			["Metadata", "Request", "RequestResponse"].includes(event.level ?? "") &&
			event.verb === "create" &&
			event.stage === "ResponseComplete" &&
			event.user?.username === writer &&
			!event.impersonatedUser &&
			event.responseStatus?.code === 201 &&
			typeof event.auditID === "string" &&
			namespaceUidPattern.test(event.auditID) &&
			typeof event.requestURI === "string",
		"ACK_4438_AUDIT_EVENT_MISMATCH",
	);
	const api = "https://kubernetes.default.svc";
	const request = new URL(event.requestURI, api);
	const path = restPath(target);
	const [manager, ...extraManagers] =
		request.searchParams.getAll("fieldManager");
	const created = event.annotations?.[createdObjectAuditKey(target.kind)];
	const prefix = `${target.name}:`;
	const uid =
		typeof created === "string" && created.startsWith(prefix)
			? created.slice(prefix.length)
			: "";
	requireValue(
		event.requestURI.startsWith("/") &&
			request.origin === api &&
			request.pathname === path.slice(0, path.lastIndexOf("/")) &&
			manager === createFieldManager(original.run) &&
			extraManagers.length === 0 &&
			!request.searchParams.has("dryRun") &&
			namespaceUidPattern.test(uid),
		"ACK_4438_AUDIT_EVENT_MISMATCH",
	);
	const current = readLive(target);
	requireValue(
		current?.metadata.namespace === namespace && current.metadata.uid === uid,
		"ACK_4438_AUDIT_OWNERSHIP_MISMATCH",
	);
	confirmCreationIntent(current, target);
	return { kind: target.kind, name: target.name, uid, auditId: event.auditID };
}

function confirmedReceipt(input: Input, keys: Set<string>) {
	const { original } = input;
	if (!original) return new Map<string, ResourceReceipt>();
	requireValue(
		original.schemaVersion === 1 &&
			original.operation === "restore" &&
			original.namespaceUid === input.namespaceUid &&
			original.declarationDigest === input.declarationDigest &&
			original.codeDigest === input.codeDigest &&
			original.runtimeImage === (input.runtimeImage ?? image) &&
			(original.run.runId !== input.run.runId ||
				Number(original.run.attempt) < Number(input.run.attempt)) &&
			Array.isArray(original.resources),
		"ACK_4438_ORIGINAL_RECEIPT_MISMATCH",
	);
	const resources = new Map<string, ResourceReceipt>();
	for (const entry of original.resources) {
		const id = resourceId(entry);
		requireValue(
			keys.has(id) &&
				!resources.has(id) &&
				typeof entry.created?.uid === "string" &&
				entry.created.uid &&
				/^[1-9][0-9]*$/u.test(entry.created.resourceVersion) &&
				/^[a-f0-9]{64}$/u.test(entry.created.stateDigest) &&
				/^[1-9][0-9]*$/u.test(entry.created.runId) &&
				/^[1-9][0-9]*$/u.test(entry.created.attempt) &&
				/^[a-f0-9]{40}$/u.test(entry.created.source?.sha) &&
				/^[a-f0-9]{40}$/u.test(entry.created.source?.tree),
			"ACK_4438_ORIGINAL_RECEIPT_MISMATCH",
		);
		resources.set(id, {
			kind: entry.kind,
			name: entry.name,
			created: entry.created,
		});
	}
	return resources;
}

export function runOperation(
	input: Input,
	kube: Kubernetes,
	persist: (receipt: RestoreReceipt) => void,
) {
	const {
		operation,
		run,
		source,
		namespaceUid,
		installationDigest,
		declarationDigest,
		codeDigest,
		objects,
	} = input;
	const targets = objects.map(({ kind, metadata: { name } }) => ({
		kind,
		name,
	}));
	const boundary = kube.readBoundary();
	requireValue(
		boundary.namespaceUid === namespaceUid &&
			boundary.installationDigest === installationDigest,
		"ACK_4438_BOUNDARY_MISMATCH",
	);
	const report: RestoreReceipt = {
		schemaVersion: 1,
		operation,
		run,
		source,
		namespaceUid,
		installationDigest,
		declarationDigest,
		codeDigest,
		...(input.original ? { originalRun: input.original.run } : {}),
		runtimeImage: input.runtimeImage ?? image,
		plan: [],
		resources: [],
		observations: [],
		sharedRouteDigest: boundary.sharedRouteDigest,
		complete: false,
	};
	const snapshot = () =>
		targets.map((target) => ({
			...target,
			live: observe(kube.get(target), target),
		}));
	const before = snapshot();
	report.plan = before;
	report.observations = before;
	const recorded = confirmedReceipt(input, new Set(targets.map(resourceId)));
	if (input.original && operation !== "status") {
		requireValue(
			input.original.installationDigest === boundary.installationDigest &&
				input.original.sharedRouteDigest === boundary.sharedRouteDigest,
			"ACK_4438_ORIGINAL_BOUNDARY_DRIFT",
		);
	}
	if (operation === "status") {
		for (const target of before) {
			const entry = recorded.get(resourceId(target));
			if (!entry) continue;
			requireValue(
				entry.created.uid === target.live?.uid &&
					entry.created.stateDigest === target.live.stateDigest,
				"ACK_4438_RESOURCE_OWNERSHIP",
			);
			report.resources.push({ ...entry, observed: target.live });
		}
		report.complete = true;
		persist(report);
		return report;
	}
	requireValue(
		operation !== "cleanup" || input.original,
		"ACK_4438_ORIGINAL_RECEIPT_REQUIRED",
	);
	const audit = input.auditedCreation;
	const auditedTarget =
		audit && before.find((target) => resourceId(target) === resourceId(audit));
	if (audit) {
		const pending = input.original?.pendingCreate;
		requireValue(
			operation === "cleanup" &&
				pending &&
				!input.original?.complete &&
				auditedTarget &&
				resourceId(pending) === resourceId(audit) &&
				!recorded.has(resourceId(audit)) &&
				input.original?.plan.some(
					(target) => resourceId(target) === resourceId(audit) && !target.live,
				) &&
				(!auditedTarget.live || auditedTarget.live.uid === audit.uid),
			"ACK_4438_AUDIT_OWNERSHIP_MISMATCH",
		);
		requireValue(
			/^[a-f0-9]{64}$/u.test(pending.intentDigest),
			"ACK_4438_CREATE_INTENT_DRIFT",
		);
		if (auditedTarget.live) {
			const current = kube.get(audit);
			requireValue(
				current?.metadata.uid === audit.uid &&
					current.metadata.resourceVersion === auditedTarget.live.resourceVersion,
				"ACK_4438_RESOURCE_DRIFT",
			);
			confirmCreationIntent(current, pending);
		}
		report.auditedCreation = {
			kind: audit.kind,
			name: audit.name,
			uid: audit.uid,
			auditId: audit.auditId,
		};
	}
	report.resources = [...recorded.values()];
	persist(report);

	for (const target of before) {
		if (target === auditedTarget) continue;
		const owned = recorded.get(resourceId(target));
		requireValue(
			target.live
				? (operation === "cleanup" || !target.live.terminating) &&
						owned?.created.uid === target.live.uid &&
						owned.created.stateDigest === target.live.stateDigest
				: operation === "cleanup" || !owned,
			"ACK_4438_RESOURCE_OWNERSHIP",
		);
	}
	const assertBoundary = () =>
		requireValue(
			digest(kube.readBoundary()) === digest(boundary),
			"ACK_4438_BOUNDARY_DRIFT",
		);
	assertBoundary();
	const recheck = snapshot();
	requireValue(digest(recheck) === digest(before), "ACK_4438_RESOURCE_DRIFT");
	const work = operation === "cleanup" ? before.toReversed() : before;
	for (const target of work) {
		if (operation === "cleanup" ? !target.live : target.live) continue;
		assertBoundary();
		requireValue(
			digest(observe(kube.get(target), target)) === digest(target.live),
			"ACK_4438_RESOURCE_DRIFT",
		);
		if (operation === "cleanup" && target.live) {
			kube.delete(target, target.live);
		} else if (operation === "restore") {
			const declaration = objects.find(
				(object) =>
					object.kind === target.kind && object.metadata.name === target.name,
			);
			requireValue(declaration, "ACK_4438_RESOURCE_DECLARATION");
			report.pendingCreate = {
				kind: target.kind,
				name: target.name,
				intentDigest: creationIntentDigest(kube.previewCreate(declaration), target),
			};
			persist(report);
			assertBoundary();
			const created = kube.create(declaration);
			confirmCreationIntent(created, report.pendingCreate);
			const live = observe(created, target);
			requireValue(live, "ACK_4438_RESOURCE_RESPONSE_INVALID");
			const { uid, resourceVersion, stateDigest } = live;
			const entry = {
				kind: target.kind,
				name: target.name,
				created: { ...run, source, uid, resourceVersion, stateDigest },
			};
			recorded.set(resourceId(target), entry);
			report.resources.push(entry);
			delete report.pendingCreate;
			persist(report);
		}
	}
	assertBoundary();
	report.observations = snapshot();
	for (const target of report.observations) {
		const entry = recorded.get(resourceId(target));
		if (operation === "restore") {
			requireValue(
				target.live &&
					entry?.created.uid === target.live.uid &&
					entry.created.stateDigest === target.live.stateDigest,
				"ACK_4438_RESOURCE_DRIFT",
			);
		} else {
			requireValue(!target.live, "ACK_4438_CLEANUP_UNCONFIRMED");
		}
		if (entry) entry.observed = target.live;
	}
	report.complete = true;
	persist(report);
	return report;
}

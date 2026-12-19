import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stagingRefreshApproval } from "../../deploy/ack/production-baseline-staging-history.ts";

const source = "agent-infra";
const target = "agent-infra-helm-history";
const targetUid = "d28818e2-7626-4846-87f0-0d3235f4c532";
const reserveMark = "agent-infra.agora.io/helm-history-copy";
const refreshMark = "agent-infra.agora.io/helm-history-refresh";
const resourceName = (revision) =>
	`sh.helm.release.v1.agent-infra.v${revision}`;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const systemActor = "synthetic-staging-administrator";
const approvalReason = "synthetic exact plan authorization";

function nativeSecret(
	revision,
	namespace,
	uid,
	resourceVersion,
	status,
	replicas,
	description,
) {
	const manifest = `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: agent-infra-api\n  namespace: ${source}\nspec:\n  replicas: ${replicas}\n`;
	const release = JSON.stringify({
		version: revision,
		info: { status, description },
		manifest,
		config: {},
	});
	return {
		apiVersion: "v1",
		kind: "Secret",
		type: "helm.sh/release.v1",
		metadata: {
			name: resourceName(revision),
			namespace,
			uid,
			resourceVersion,
			labels: { status },
		},
		data: {
			release: Buffer.from(Buffer.from(release).toString("base64")).toString(
				"base64",
			),
		},
	};
}

function stamp(object) {
	return {
		status: object.metadata.labels.status,
		uid: object.metadata.uid,
		resourceVersion: object.metadata.resourceVersion,
		payloadSha256: digest(object.data.release),
		labelsSha256: digest(
			JSON.stringify(Object.entries(object.metadata.labels)),
		),
	};
}

export function stagingFixture(
	snapshot,
	workload = {
		resource: "deployments.apps",
		namespace: source,
		name: "agent-infra-api",
	},
	{ replicas = 1, rollbackTo } = {},
) {
	const targetNamespace = {
		release: "agent-infra",
		workloadNamespace: source,
		historyNamespace: target,
	};
	const rows = Array.from({ length: 16 }, (_, index) => {
		const revision = 161 + index;
		const action =
			index < 6
				? "retire"
				: index < 9
					? "keep"
					: index === 9
						? "replace"
						: "create";
		const status =
			revision === 176
				? "deployed"
				: revision >= 171 && revision <= 174
					? "failed"
					: "superseded";
		const sourceUid =
			revision === 176
				? snapshot.helm.uid
				: `e7d76008-312b-43cf-b2b3-2922e9790${revision}`;
		const targetObjectUid = `d06f0858-1f59-40f0-8f71-70c541f97${revision}`;
		const authority =
			action === "retire"
				? undefined
				: nativeSecret(
						revision,
						source,
						sourceUid,
						revision === 176 ? snapshot.helm.version : `1${revision}`,
						status,
						replicas,
						revision === 176 && rollbackTo
							? `Rollback to ${rollbackTo}`
							: undefined,
					);
		const old =
			action === "create"
				? undefined
				: nativeSecret(
						revision,
						target,
						targetObjectUid,
						`2${revision}`,
						action === "replace" ? "deployed" : status,
						replicas,
					);
		const current =
			action === "retire"
				? undefined
				: action === "keep"
					? old
					: nativeSecret(
							revision,
							target,
							targetObjectUid,
							`4${revision}`,
							status,
							replicas,
						);
		return {
			revision,
			authority,
			old,
			current,
			plan: {
				revision,
				action,
				status,
				...(old && { previous: stamp(old) }),
				...(authority && {
					desired: {
						sourceUid,
						sourceResourceVersion: authority.metadata.resourceVersion,
						sourcePayloadSha256: digest(authority.data.release),
						payloadSha256: digest(current.data.release),
					},
				}),
			},
		};
	});
	const plan = {
		target: targetNamespace,
		originalPlanSha256: "a".repeat(64),
		sourcePlanSha256: "b".repeat(64),
		targetUid,
		actions: rows.map((row) => row.plan),
		objects: [{ ...workload, activeManifest: true }],
	};
	const planFile = `${JSON.stringify(plan)}\n`;
	const approval = {
		plan: digest(JSON.stringify(plan)),
		file: digest(planFile),
		targetUid,
		beforeWrites: "2026-12-15T05:00:00Z",
		retiredBy: "2026-12-15T05:01:08Z",
		refreshedBy: "2026-12-15T05:04:59Z",
	};
	const records = {
		planFile,
		readbacks: [],
		authoritativeNamespace: { deploy: source, rollback: source },
		workloadsBefore: [
			{
				...workload,
				readAt: "2026-12-15T05:00:03Z",
				metadata: {
					uid: snapshot.historyNamespaceUid,
					resourceVersion: "5",
					labels: { "app.kubernetes.io/managed-by": "Helm" },
					annotations: {
						"meta.helm.sh/release-name": "agent-infra",
						"meta.helm.sh/release-namespace": source,
					},
				},
			},
		],
	};
	records.workloadsAfter = structuredClone(records.workloadsBefore);
	records.workloadsAfter[0].readAt = "2026-12-15T05:04:00Z";
	const events = [];
	const start = Date.parse("2026-12-15T05:00:00Z");
	const time = (seconds) => new Date(start + seconds * 1000).toISOString();
	function emit(
		id,
		objectRef,
		verb,
		path,
		at,
		code,
		requestObject,
		responseObject,
	) {
		const event = {
			auditID: id,
			stage: "ResponseComplete",
			verb,
			requestURI: path,
			objectRef,
			requestReceivedTimestamp: time(at),
			stageTimestamp: time(at + 0.05),
			user: { username: systemActor },
			responseStatus: { code },
			requestObject: structuredClone(requestObject),
			responseObject: structuredClone(responseObject),
		};
		events.push(event);
		if (verb !== "get" && verb !== "list") {
			event.annotations = {
				"authorization.k8s.io/decision": "allow",
				"authorization.k8s.io/reason": approvalReason,
			};
		}
		if (verb === "create")
			event.objectRef = {
				resource: objectRef.resource,
				namespace: objectRef.namespace,
			};
		return id;
	}
	function namespaceRead(name, uid, at) {
		return emit(
			`staging-namespace-${name}-${at}`,
			{ resource: "namespaces", name },
			"get",
			`/api/v1/namespaces/${name}`,
			at,
			200,
			undefined,
			{ apiVersion: "v1", kind: "Namespace", metadata: { name, uid } },
		);
	}
	records.namespaces = {
		source: [
			namespaceRead(source, snapshot.historyNamespaceUid, 1),
			namespaceRead(source, snapshot.historyNamespaceUid, 250),
		],
		target: [
			namespaceRead(target, targetUid, 2),
			namespaceRead(target, targetUid, 251),
		],
	};
	const route = (ns, revision) =>
		`/api/v1/namespaces/${ns}/secrets${revision ? "/" + resourceName(revision) : ""}`;
	function list(ns, at, objects) {
		return emit(
			`staging-inventory-${ns}-${at}`,
			{ resource: "secrets", namespace: ns },
			"list",
			route(ns),
			at,
			200,
			undefined,
			{
				apiVersion: "v1",
				kind: "SecretList",
				metadata: { resourceVersion: String(at) },
				items: objects
					.filter(Boolean)
					.map((object) => ({ metadata: object.metadata })),
			},
		);
	}
	records.inventories = {
		source: [
			list(
				source,
				2.1,
				rows.map((row) => row.authority),
			),
			list(
				source,
				190,
				rows.map((row) => row.authority),
			),
		],
		target: [
			list(
				target,
				2.2,
				rows.map((row) => row.old),
			),
			list(
				target,
				191,
				rows.map((row) => row.current),
			),
		],
	};
	function mark(object, key) {
		return {
			...object,
			metadata: { ...object.metadata, annotations: { [key]: approval.plan } },
		};
	}
	for (const { revision, old, current, authority, plan: step } of rows) {
		const name = resourceName(revision);
		const base = 3 + (revision - 161) * 2;
		const nsRef = (ns) => ({ resource: "secrets", name, namespace: ns });
		const currentCopy =
			current &&
			(step.action === "keep" ? current : mark(current, refreshMark));
		const read = (phase, ns, at, secret) =>
			secret &&
			emit(
				`staging-${revision}-${phase}`,
				nsRef(ns),
				"get",
				route(ns, revision),
				at,
				200,
				undefined,
				secret,
			);
		records.readbacks.push({
			revision,
			sourceBefore: read("source-before", source, base, authority),
			sourceAfter: read("source-after", source, base + 195, authority),
			targetBefore: read("target-before", target, base + 1, old),
			targetAfter: read("target-after", target, base + 196, currentCopy),
		});
		const at = 40 + (revision - 161) * 5;
		if (step.action === "retire")
			emit(
				`staging-${revision}-delete`,
				{ ...nsRef(target), uid: old.metadata.uid },
				"delete",
				route(target, revision),
				at,
				200,
				{
					preconditions: {
						uid: old.metadata.uid,
						resourceVersion: old.metadata.resourceVersion,
					},
				},
			);
		if (step.action === "keep" || step.action === "retire") continue;
		let previousVersion = old?.metadata.resourceVersion;
		if (step.action === "create") {
			const reserve = mark(
				{
					apiVersion: "v1",
					kind: "Secret",
					type: "helm.sh/release.v1",
					metadata: { name, namespace: target },
				},
				reserveMark,
			);
			previousVersion = `3${revision}`;
			emit(
				`staging-${revision}-create`,
				nsRef(target),
				"create",
				route(target),
				at,
				201,
				reserve,
				{
					...reserve,
					metadata: {
						...reserve.metadata,
						uid: current.metadata.uid,
						resourceVersion: previousVersion,
					},
				},
			);
		}
		emit(
			`staging-${revision}-update`,
			nsRef(target),
			"update",
			route(target, revision),
			at + 1,
			200,
			{
				...currentCopy,
				metadata: { ...currentCopy.metadata, resourceVersion: previousVersion },
			},
			currentCopy,
		);
	}
	return { approval, records, events };
}

export function pinStagingFixture(approval) {
	Object.assign(stagingRefreshApproval, approval);
}

export function cliStagingFixture(events) {
	const name = resourceName(176);
	const helm = events.find(
		(event) =>
			event.verb === "patch" &&
			event.objectRef?.namespace === source &&
			event.objectRef.name === name,
	)?.objectRef;
	const sourceNamespace = events.find(
		(event) =>
			event.verb === "get" &&
			event.objectRef?.resource === "namespaces" &&
			event.objectRef.name === source,
	)?.objectRef;
	assert(helm?.resourceVersion && sourceNamespace?.uid);
	return stagingFixture({
		historyNamespaceUid: sourceNamespace.uid,
		helm: { uid: helm.uid, version: helm.resourceVersion },
	});
}

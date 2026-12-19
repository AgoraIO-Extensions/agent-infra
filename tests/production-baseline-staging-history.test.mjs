import assert from "node:assert/strict";
import test from "node:test";
import { parseProductionBaselineAuditEvent } from "../deploy/ack/production-baseline-audit.ts";
import { proveHistoricalBaseline } from "../deploy/ack/production-baseline-confirmation.ts";
import { stagingRefreshApproval } from "../deploy/ack/production-baseline-staging-history.ts";
import {
	evidence,
	gateBounds,
	planWindows,
	snapshot,
	sources,
} from "./support/production-baseline-evidence.mjs";
import {
	pinStagingFixture,
	stagingFixture,
} from "./support/production-baseline-staging-fixture.mjs";

const verifyStarted = "2026-12-17T06:00:00Z";
const stage = (fixture, replicaBudgets) =>
	proveHistoricalBaseline(
		[...evidence(), ...fixture.events.map(parseProductionBaselineAuditEvent)],
		snapshot,
		sources,
		gateBounds,
		planWindows,
		undefined,
		undefined,
		{ records: fixture.records, verifiedBefore: verifyStarted, replicaBudgets },
	);

const event = (fixture, id) => fixture.events.find((row) => row.auditID === id);
const remove = (fixture, id) => {
	fixture.events = fixture.events.filter((row) => row.auditID !== id);
};

function appendRead(fixture, id, after, body) {
	const read = structuredClone(event(fixture, id));
	read.auditID += "-independent";
	read.objectRef = undefined;
	read.requestReceivedTimestamp = after;
	read.stageTimestamp = after;
	if (body === undefined) read.responseStatus = { code: 404 };
	read.responseObject = body;
	fixture.events.push(read);
	return read;
}

test("metadata-only Helm GET corroborates the named object without replacing its full readback", async (t) => {
	const previous = { ...stagingRefreshApproval };
	try {
		const original = stagingFixture(snapshot);
		pinStagingFixture(original.approval);
		const baseline = stage(original);
		const timestamp = "2026-12-17T06:18:16Z";
		const authorityId = "staging-176-source-after";
		const response = (fixture, id = authorityId) => ({
			apiVersion: "meta.k8s.io/v1",
			kind: "PartialObjectMetadata",
			metadata: structuredClone(event(fixture, id).responseObject.metadata),
		});
		await t.test("same UID and resource version", () => {
			const fixture = structuredClone(original);
			const targetId = "staging-176-target-after";
			appendRead(fixture, authorityId, timestamp, response(fixture));
			appendRead(fixture, targetId, timestamp, response(fixture, targetId));
			assert.equal(stage(fixture), baseline);
		});
		await t.test("different UID or resource version", () => {
			for (const identity of [
				{ uid: "71e513ae-6108-4d9a-ab8f-fdeca16f5ad5" },
				{ resourceVersion: "701" },
			]) {
				const fixture = structuredClone(original);
				const body = response(fixture);
				Object.assign(body.metadata, identity);
				appendRead(fixture, authorityId, timestamp, body);
				assert.throws(
					() => stage(fixture),
					/object conflicts with its native readback/u,
				);
			}
		});
		await t.test(
			"different mark on the same staged UID and resource version",
			() => {
				const fixture = structuredClone(original);
				const id = "staging-176-target-after";
				const body = response(fixture, id);
				body.metadata.annotations["agent-infra.agora.io/helm-history-refresh"] =
					"e".repeat(64);
				appendRead(fixture, id, timestamp, body);
				assert.throws(
					() => stage(fixture),
					/contradicts the same object version/u,
				);
			},
		);
		await t.test(
			"keeps the approved full GET required and the audit ID unique",
			() => {
				const replaced = structuredClone(original);
				event(replaced, authorityId).responseObject = response(replaced);
				assert.throws(() => stage(replaced), /native observation unavailable/u);
				const duplicate = structuredClone(original);
				appendRead(
					duplicate,
					authorityId,
					timestamp,
					response(duplicate),
				).auditID = authorityId;
				assert.throws(
					() => stage(duplicate),
					/native observation unavailable/u,
				);
			},
		);
	} finally {
		pinStagingFixture(previous);
	}
});

test("native Helm inventory and replies corroborate presence, version, payload and completed deletion", async (t) => {
	const previous = { ...stagingRefreshApproval };
	try {
		const valid = stagingFixture(snapshot);
		pinStagingFixture(valid.approval);
		const authority = (fixture) =>
			event(fixture, "staging-176-source-after").responseObject;
		const target = (fixture) =>
			event(fixture, "staging-176-target-after").responseObject;
		const targetList = (fixture) =>
			event(fixture, fixture.records.inventories.target[1]).responseObject;
		const retired = (fixture) => event(fixture, "staging-161-delete");
		const after = "2026-12-17T06:18:16Z";
		const corruptions = [
			[
				"authoritative absence",
				(fixture) => appendRead(fixture, "staging-176-source-after", after),
			],
			[
				"authoritative identity change",
				(fixture) => {
					const body = structuredClone(authority(fixture));
					body.metadata.resourceVersion = "701";
					appendRead(fixture, "staging-176-source-after", after, body);
				},
			],
			[
				"staged reservation after committed update",
				(fixture) =>
					appendRead(
						fixture,
						"staging-176-target-after",
						after,
						event(fixture, "staging-176-create").responseObject,
					),
			],
			[
				"retired object observed after deletion",
				(fixture) =>
					appendRead(
						fixture,
						"staging-161-target-before",
						after,
						event(fixture, "staging-161-target-before").responseObject,
					),
			],
			[
				"list payload on the same version",
				(fixture) => {
					const entry = structuredClone(target(fixture));
					entry.data.release = Buffer.from("different retained value").toString(
						"base64",
					);
					targetList(fixture).items.splice(-1, 1, entry);
				},
			],
			[
				"list annotation on the same version",
				(fixture) => {
					const entry = targetList(fixture).items.at(-1);
					entry.metadata.annotations = {
						"agent-infra.agora.io/helm-history-refresh": "e".repeat(64),
					};
				},
			],
			[
				"delete status for a different object",
				(fixture) => {
					retired(fixture).responseObject = {
						kind: "Status",
						status: "Success",
						code: 200,
						details: { kind: "secrets", name: "different-secret" },
					};
				},
			],
			[
				"delete status contradicts HTTP success",
				(fixture) => {
					retired(fixture).responseObject = {
						kind: "Status",
						status: "Failure",
						code: 409,
					};
				},
			],
		];
		for (const [name, vary] of corruptions)
			await t.test(name, () => {
				const fixture = structuredClone(valid);
				vary(fixture);
				assert.throws(() => stage(fixture), /staging history/u);
			});
		appendRead(
			valid,
			"staging-176-source-after",
			after,
			authority(valid),
		).impersonatedUser = {
			username: "synthetic-read-only-observer",
		};
		appendRead(valid, "staging-176-target-after", "2026-12-15T05:01:54Z");
		appendRead(valid, "staging-161-target-before", after);
		targetList(valid).items.splice(-1, 1, target(valid));
		for (const response of [
			{ kind: "Status", status: "Success", code: 200 },
			{
				kind: "Status",
				status: "Success",
				details: { kind: "secrets", name: retired(valid).objectRef.name },
			},
			event(valid, "staging-161-target-before").responseObject,
		]) {
			retired(valid).responseObject = response;
			assert.match(stage(valid), /^[a-f0-9]{64}$/u);
		}
	} finally {
		pinStagingFixture(previous);
	}
});

test("replica budgets use the approved installed manifest and distinct discovery count", () => {
	const previous = { ...stagingRefreshApproval };
	try {
		const fixture = stagingFixture(snapshot, undefined, { replicas: 2 });
		pinStagingFixture(fixture.approval);
		const completed = {
			manifestRevision: 176,
			discoveries: 16,
			mostRedemptions: 16,
			discoveredPods: 2,
			lastNewDiscovery: 16,
			collected: true,
		};
		assert.match(stage(fixture, [completed]), /^[a-f0-9]{64}$/u);
		assert.match(
			stage(fixture, [
				{
					...completed,
					collected: false,
					discoveredPods: 1,
					lastNewDiscovery: 1,
				},
			]),
			/^[a-f0-9]{64}$/u,
		);
		for (const variation of [
			{ discoveries: 17, lastNewDiscovery: 17 },
			{ mostRedemptions: 17 },
			{ discoveredPods: 1 },
			{ lastNewDiscovery: 15 },
			{ manifestRevision: 175 },
		])
			assert.throws(
				() => stage(fixture, [{ ...completed, ...variation }]),
				/frozen manifest or request budget/u,
			);
		const rollback = stagingFixture(snapshot, undefined, {
			replicas: 2,
			rollbackTo: 175,
		});
		pinStagingFixture(rollback.approval);
		assert.match(
			stage(rollback, [{ ...completed, manifestRevision: 175 }]),
			/^[a-f0-9]{64}$/u,
		);
		assert.throws(
			() => stage(rollback, [completed]),
			/frozen manifest or request budget/u,
		);
	} finally {
		pinStagingFixture(previous);
	}
});

const cases = [
	[
		"empty batch proof",
		(fixture) => {
			fixture.records = [];
		},
		/native batch and kept records unavailable/u,
	],
	[
		"foreign Secret in target inventory",
		(fixture) => {
			const list = event(fixture, fixture.records.inventories.target[0]);
			const metadata = list.responseObject.items[0].metadata;
			list.responseObject.items.push({
				metadata: {
					...metadata,
					name: "unexpected",
					uid: "eeca0847-c0eb-4d96-b36e-c97afd273639",
				},
			});
		},
		/complete Secret inventory/u,
	],
	[
		"entire native batch missing",
		(fixture) => {
			fixture.events = [];
		},
		/operation set/u,
	],
	[
		"v161 deletion missing",
		(fixture) => remove(fixture, "staging-161-delete"),
		/operation set/u,
	],
	[
		"v170 replacement missing",
		(fixture) => remove(fixture, "staging-170-update"),
		/operation set/u,
	],
	[
		"v175 reservation missing",
		(fixture) => remove(fixture, "staging-175-create"),
		/operation set/u,
	],
	[
		"v176 replacement missing",
		(fixture) => remove(fixture, "staging-176-update"),
		/operation set/u,
	],
	[
		"v167 keep read missing",
		(fixture) => remove(fixture, "staging-167-target-after"),
		/native observation/u,
	],
	[
		"v168 keep replaced",
		(fixture) => {
			event(
				fixture,
				"staging-168-target-after",
			).responseObject.metadata.resourceVersion = "789";
			event(
				fixture,
				fixture.records.inventories.target[1],
			).responseObject.items.find((item) =>
				item.metadata.name.endsWith(".v168"),
			).metadata.resourceVersion = "789";
		},
		/kept object changed/u,
	],
	[
		"v169 keep target moved",
		(fixture) => {
			event(
				fixture,
				"staging-169-target-after",
			).responseObject.metadata.namespace = "agent-infra";
		},
		/object identity/u,
	],
	[
		"wrong authoritative UID",
		(fixture) => {
			event(fixture, "staging-176-source-before").responseObject.metadata.uid =
				fixture.approval.targetUid;
			event(
				fixture,
				fixture.records.inventories.source[0],
			).responseObject.items.find((item) =>
				item.metadata.name.endsWith(".v176"),
			).metadata.uid = fixture.approval.targetUid;
		},
		/source or prior target continuity/u,
	],
	[
		"filtered target inventory",
		(fixture) => {
			event(fixture, fixture.records.inventories.target[0]).requestURI +=
				"?fieldSelector=metadata.name%3Dunrelated";
		},
		/complete Secret inventory/u,
	],
	[
		"unfinished source inventory",
		(fixture) => {
			event(
				fixture,
				fixture.records.inventories.source[0],
			).responseObject.metadata.continue = "next-page";
		},
		/complete Secret inventory/u,
	],
	[
		"wrong target namespace UID",
		(fixture) => {
			event(
				fixture,
				"staging-namespace-agent-infra-helm-history-251",
			).responseObject.metadata.uid = snapshot.historyNamespaceUid;
		},
		/namespace identity/u,
	],
	[
		"wrong reservation UID",
		(fixture) => {
			event(fixture, "staging-176-create").responseObject.metadata.uid =
				fixture.approval.targetUid;
		},
		/replacement is not bound/u,
	],
	[
		"wrong reservation marker",
		(fixture) => {
			event(fixture, "staging-176-create").responseObject.metadata.annotations[
				"agent-infra.agora.io/helm-history-copy"
			] = "b".repeat(64);
		},
		/reservation is not bound/u,
	],
	[
		"premature release bytes",
		(fixture) => {
			event(fixture, "staging-176-create").responseObject.data = {
				release: "YQ==",
			};
		},
		/reservation is not bound/u,
	],
	[
		"wrong request version",
		(fixture) => {
			event(
				fixture,
				"staging-176-update",
			).requestObject.metadata.resourceVersion = "1900";
		},
		/replacement is not bound/u,
	],
	[
		"wrong replacement marker",
		(fixture) => {
			event(fixture, "staging-176-update").requestObject.metadata.annotations[
				"agent-infra.agora.io/helm-history-refresh"
			] = "b".repeat(64);
		},
		/replacement is not bound/u,
	],
	[
		"wrong target payload",
		(fixture) => {
			event(fixture, "staging-176-update").responseObject.data.release = "YQ==";
		},
		/replacement is not bound/u,
	],
	[
		"wrong delete precondition",
		(fixture) => {
			event(
				fixture,
				"staging-161-delete",
			).requestObject.preconditions.resourceVersion = "412";
		},
		/deleted object identity/u,
	],
	[
		"wrong approval digest",
		(fixture) => {
			fixture.records.planFile += " ";
		},
		/approved plan unavailable/u,
	],
	[
		"mutation after original retirement report",
		(fixture) => {
			const request = event(fixture, "staging-166-delete");
			request.requestReceivedTimestamp = "2026-12-15T05:01:09.000Z";
			request.stageTimestamp = "2026-12-15T05:01:09.050Z";
		},
		/authorization unproven/u,
	],
	[
		"native authorization denied",
		(fixture) => {
			event(fixture, "staging-176-update").annotations[
				"authorization.k8s.io/decision"
			] = "forbid";
		},
		/authorization unproven/u,
	],
	[
		"authority changed",
		(fixture) => {
			fixture.records.authoritativeNamespace.rollback =
				"agent-infra-helm-history";
		},
		/adoption exclusion unproven/u,
	],
	[
		"impersonated accepted writer",
		(fixture) => {
			event(fixture, "staging-176-update").impersonatedUser = {
				username: "different",
			};
		},
		/native observation/u,
	],
	[
		"v176 replace preceded its reservation",
		(fixture) => {
			const reserved = event(fixture, "staging-176-create");
			const replaced = event(fixture, "staging-176-update");
			for (const field of ["requestReceivedTimestamp", "stageTimestamp"])
				[reserved[field], replaced[field]] = [replaced[field], reserved[field]];
		},
		/reservation is not bound/u,
	],
	[
		"v171 reserve and replace preceded v170",
		(fixture) => {
			const old = event(fixture, "staging-170-update");
			for (const field of ["requestReceivedTimestamp", "stageTimestamp"]) {
				const time = (id) => Date.parse(event(fixture, id)[field]);
				old[field] = new Date(time("staging-171-update") + 1000).toISOString();
			}
		},
		/refresh order/u,
	],
	[
		"same approved writer made an extra change",
		(fixture) => {
			fixture.events.push({
				...structuredClone(event(fixture, "staging-176-update")),
				auditID: "extra-staged-update",
			});
		},
		/operation set/u,
	],
	[
		"tracked workload changed ownership and was restored",
		(fixture) => {
			const base = event(fixture, "staging-176-update");
			for (const [index, owner] of [
				"agent-infra-helm-history",
				"agent-infra",
			].entries())
				fixture.events.push({
					...base,
					auditID: `ownership-${index}`,
					verb: "patch",
					objectRef: undefined,
					requestURI:
						"/apis/apps/v1/namespaces/agent-infra/deployments/agent-infra-api",
					requestObject: {
						metadata: {
							annotations: { "meta.helm.sh/release-namespace": owner },
						},
					},
				});
		},
		/workload ownership continuity/u,
	],
];

test("#5785 proves the complete #4630 native batch including reservations and keeps", async (t) => {
	const previous = { ...stagingRefreshApproval };
	try {
		const baseline = stagingFixture(snapshot);
		pinStagingFixture(baseline.approval);
		assert.match(stage(baseline), /^[a-f0-9]{64}$/u);
		for (const [name, vary, error] of cases) {
			await t.test(name, () => {
				const fixture = structuredClone(baseline);
				vary(fixture);
				assert.throws(() => stage(fixture), error);
			});
		}
	} finally {
		pinStagingFixture(previous);
	}
});

test("#5785 requires continuity for covered cluster-scoped Helm objects", () => {
	const previous = { ...stagingRefreshApproval };
	try {
		const fixture = stagingFixture(snapshot, {
			resource: "clusterroles.rbac.authorization.k8s.io",
			name: "managed-role",
		});
		pinStagingFixture(fixture.approval);
		assert.match(stage(fixture), /^[a-f0-9]{64}$/u);
		for (const verb of ["create", "deletecollection"]) {
			const changed = structuredClone(fixture);
			const captured = event(changed, "staging-176-update");
			changed.events.push({
				...captured,
				auditID: `cluster-collection-${verb}`,
				requestURI: "/apis/rbac.authorization.k8s.io/v1/clusterroles",
				verb,
				objectRef: undefined,
			});
			assert.throws(() => stage(changed), /workload ownership continuity/u);
		}
		const uncovered = stagingFixture(snapshot, {
			resource: "clusterthings.fixture.test",
			name: "managed",
		});
		pinStagingFixture(uncovered.approval);
		assert.throws(
			() => stage(uncovered),
			/workload audit coverage unavailable/u,
		);
	} finally {
		pinStagingFixture(previous);
	}
});

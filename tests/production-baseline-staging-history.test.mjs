import assert from "node:assert/strict";
import test from "node:test";
import { parseProductionBaselineAuditEvent } from "../deploy/ack/production-baseline-audit.ts";
import { proveHistoricalBaseline } from "../deploy/ack/production-baseline-confirmation.ts";
import {
	audit,
	evidence,
	gateBounds,
	planWindows,
	snapshot,
	sources,
} from "./support/production-baseline-evidence.mjs";

test("#5785 staging history mutations are independently classified by operation", async (t) => {
	for (const [revision, verb, code] of [
		[161, "delete", 200],
		[170, "update", 200],
		[176, "create", 201],
	]) {
		await t.test(`r${revision} ${verb}`, () => {
			const stage = audit(
				79325066018,
				578500 + revision,
				`sh.helm.release.v1.agent-infra.v${revision}`,
				"agent-infra-helm-history",
				"2026-12-17T05:10:00Z",
				{ verb, code },
			);
			stage.user = { username: "synthetic-staging-administrator" };
			stage.objectRef.uid = "8aaef8f4-4b3e-4cfc-8538-4db954749a40";
			const run = () =>
				proveHistoricalBaseline(
					[...evidence(), stage],
					snapshot,
					sources,
					gateBounds,
					planWindows,
				);
			assert.throws(run, /staging history .* unproven/u);
		});
	}
});

test("#5785 approved staging 161 delete, 170 update and 176 create bind their own raw records", async (t) => {
	const { createHash } = await import("node:crypto");
	const { stagingRefreshApproval, verifyStagingHistoryChange } = await import(
		"../deploy/ack/production-baseline-staging-history.ts"
	);
	const hash = (text) => createHash("sha256").update(text).digest("hex");
	const sourceUid = snapshot.historyNamespaceUid;
	const targetUid = "aaac0000-0000-4000-8000-000000000002";
	const source = "agent-infra";
	const target = "agent-infra-helm-history";
	for (const [revision, action, verb] of [
		[161, "retire", "delete"],
		[170, "replace", "update"],
		[176, "create", "create"],
	]) {
		await t.test(verb, () => {
			const name = `sh.helm.release.v1.agent-infra.v${revision}`;
			const make = (namespace, uid, resourceVersion, status, bytes) => ({
				type: "helm.sh/release.v1",
				metadata: { namespace, name, uid, resourceVersion, labels: { status } },
				data: { release: bytes },
			});
			const authoritative = make(
				source,
				revision === 176
					? snapshot.helm.uid
					: "aaac0000-0000-4000-8000-000000000003",
				revision === 176 ? snapshot.helm.version : "30",
				revision === 176 ? "deployed" : "superseded",
				"authority",
			);
			const prior = make(
				target,
				"aaac0000-0000-4000-8000-000000000004",
				"10",
				"deployed",
				"staged-old",
			);
			const next = make(
				target,
				prior.metadata.uid,
				"11",
				authoritative.metadata.labels.status,
				"staged-new",
			);
			const object = {
				namespace: source,
				name: "agent-infra-api",
				resource: "deployments.apps",
			};
			const workload = {
				resource: object.resource,
				metadata: {
					...object,
					uid: sourceUid,
					resourceVersion: "3",
					annotations: { "meta.helm.sh/release-namespace": source },
				},
			};
			const plan = {
				target: {
					release: "agent-infra",
					workloadNamespace: source,
					historyNamespace: target,
				},
				targetUid,
				actions: [
					{
						revision,
						action,
						status:
							action === "retire"
								? "deployed"
								: authoritative.metadata.labels.status,
						...(action !== "create" && {
							previous: {
								uid: prior.metadata.uid,
								resourceVersion: "10",
								status: "deployed",
								labelsSha256: hash('[["status","deployed"]]'),
								payloadSha256: hash("staged-old"),
							},
						}),
						...(action !== "retire" && {
							desired: {
								sourceUid: authoritative.metadata.uid,
								sourceResourceVersion: authoritative.metadata.resourceVersion,
								sourcePayloadSha256: hash("authority"),
								payloadSha256: hash("staged-new"),
							},
						}),
					},
				],
				objects: [object],
			};
			const planFile = JSON.stringify(plan) + "\n";
			const approved = {
				plan: hash(JSON.stringify(plan)),
				file: hash(planFile),
				targetUid,
			};
			const input = {
				planFile,
				authorization: {
					planSha256: approved.plan,
					auditId: `event-staging-${revision}`,
					actor: "synthetic-staging-administrator",
					namespaceUid: targetUid,
					resourceName: name,
					verb,
					reason: "RBAC: synthetic approved staging writer",
					approvedAt: "2026-12-15T05:07:00Z",
					expiresAt: "2026-12-15T05:09:00Z",
				},
				revision,
				sourceNamespace: { metadata: { name: source, uid: sourceUid } },
				targetNamespace: { metadata: { name: target, uid: targetUid } },
				authoritativeNamespace: { deploy: source, rollback: source },
				sourceBefore: action !== "retire" ? authoritative : undefined,
				sourceAfter:
					action !== "retire" ? structuredClone(authoritative) : undefined,
				stagedBefore: action !== "create" ? prior : undefined,
				stagedAfter: action !== "retire" ? next : undefined,
				workloadsBefore: [workload],
				workloadsAfter: [structuredClone(workload)],
				audit: {
					verb,
					stage: "ResponseComplete",
					responseStatus: { code: verb === "create" ? 201 : 200 },
					requestURI: `/api/v1/namespaces/${target}/secrets${verb === "create" ? "" : "/" + name}`,
					objectRef: {
						namespace: target,
						name,
						uid: next.metadata.uid,
						resourceVersion: "11",
					},
					requestObject: {
						preconditions: { uid: prior.metadata.uid, resourceVersion: "10" },
					},
					responseObject:
						action !== "retire" ? structuredClone(next) : undefined,
				},
			};
			assert.doesNotThrow(() =>
				verifyStagingHistoryChange(input, sourceUid, approved),
			);
			const observed = audit(
				79325066018,
				`staging-${revision}`,
				name,
				target,
				"2026-12-15T05:08:00Z",
				{ verb, code: input.audit.responseStatus.code },
			);
			observed.user = { username: "synthetic-staging-administrator" };
			observed.requestURI = input.audit.requestURI;
			Object.assign(observed.objectRef, input.audit.objectRef);
			const native = parseProductionBaselineAuditEvent({
				...observed,
				annotations: {
					"authorization.k8s.io/decision": "allow",
					"authorization.k8s.io/reason": input.authorization.reason,
				},
				requestObject: input.audit.requestObject,
				responseObject: input.audit.responseObject,
			});
			const prove = (records, event = native, extra = []) =>
				proveHistoricalBaseline(
					[...evidence(), event, ...extra],
					snapshot,
					sources,
					gateBounds,
					planWindows,
					undefined,
					undefined,
					[{ auditId: native.auditID, records }],
				);
			const saved = { ...stagingRefreshApproval };
			try {
				// Use the same verifier with an approved digest for the synthetic plan.
				Object.assign(stagingRefreshApproval, approved);
				assert.match(prove(input), /^[a-f0-9]{64}$/u);
				const changed = audit(
					79325066018,
					"owner-away",
					"agent-infra-api",
					source,
					"2026-12-15T05:08:01Z",
					{ verb: "patch" },
				);
				changed.requestURI =
					"/apis/apps/v1/namespaces/agent-infra/deployments/agent-infra-api";
				changed.user = { username: input.authorization.actor };
				changed.objectRef = undefined;
				const restored = {
					...changed,
					auditID: "owner-restored",
					requestReceivedTimestamp: "2026-12-15T05:08:02Z",
					stageTimestamp: "2026-12-15T05:08:02Z",
				};
				assert.throws(
					() => prove(input, native, [changed, restored]),
					/staging workload ownership continuity/u,
				);
				const replaced = structuredClone(input);
				replaced.audit.objectRef.resourceVersion = "999";
				assert.throws(
					() => prove(replaced),
					/approval, source continuity and adoption exclusion/u,
				);
				assert.throws(
					() =>
						prove(input, { ...native, user: { username: "unrelated-actor" } }),
					/staging history/u,
				);
				assert.throws(
					() =>
						prove(input, {
							...native,
							impersonatedUser: { username: native.user.username },
						}),
					/staging history/u,
				);
				const multiActionPlan = structuredClone(plan);
				multiActionPlan.actions.push({
					...multiActionPlan.actions[0],
					revision: revision === 176 ? 175 : 169,
				});
				const multiActionFile = JSON.stringify(multiActionPlan) + "\n";
				const multiActionDigest = hash(JSON.stringify(multiActionPlan));
				Object.assign(stagingRefreshApproval, {
					plan: multiActionDigest,
					file: hash(multiActionFile),
				});
				assert.throws(
					() =>
						prove({
							...input,
							planFile: multiActionFile,
							authorization: {
								...input.authorization,
								planSha256: multiActionDigest,
							},
						}),
					/staging history operation set/u,
				);
				Object.assign(stagingRefreshApproval, approved);
				if (revision === 176)
					assert.throws(
						() =>
							prove({
								...input,
								sourceBefore: make(
									source,
									targetUid,
									"30",
									"superseded",
									"authority",
								),
							}),
						/authoritative r176/u,
					);
			} finally {
				Object.assign(stagingRefreshApproval, saved);
			}
			for (const alter of [
				(value) => {
					value.planFile += " ";
				},
				(value) => {
					value.targetNamespace.metadata.uid = sourceUid;
				},
				(value) => {
					value.authoritativeNamespace.rollback = target;
				},
				(value) => {
					value.workloadsAfter[0].metadata.annotations[
						"meta.helm.sh/release-namespace"
					] = target;
				},
				(value) => {
					value.audit.objectRef.uid = sourceUid;
				},
				(value) => {
					if (value.stagedAfter) value.stagedAfter.data.release = "tampered";
					else value.stagedBefore.data.release = "tampered";
				},
				(value) => {
					if (value.sourceAfter)
						value.sourceAfter.metadata.resourceVersion = "31";
					else value.sourceAfter = authoritative;
				},
			]) {
				const invalid = structuredClone(input);
				alter(invalid);
				assert.throws(
					() => verifyStagingHistoryChange(invalid, sourceUid, approved),
					/staging history/u,
				);
			}
		});
	}
});

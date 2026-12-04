import { describe, expect, it } from "vitest";
import { createSessionSandboxBindingV1 } from "./session-sandbox.js";
import {
	canDrainSessionSandboxComputeV1,
	canPrepareSessionSandboxReplacementV1,
	canReclaimIdleSessionSandboxV1,
	decideSessionSandboxDrainObservationV1,
	planSessionSandboxIdleReclaimTransitionV1,
	planSessionSandboxLostPodRecoveryTransitionV1,
	planSessionSandboxUpgradeTransitionV1,
	type SessionSandboxLifecycleV1,
	type SessionSandboxStopReceiptV1,
	shouldContinueSessionSandboxPreparationV1,
} from "./session-sandbox-lifecycle.js";
import {
	decideSessionSandboxObservationV1,
	type SessionSandboxObservationV1,
} from "./session-sandbox-reconciliation.js";

function requirePVC<T>(value: T | null): T {
	if (!value) throw new Error("Expected a retained PVC");
	return value;
}

function fixture() {
	const sandbox = createSessionSandboxBindingV1(
		{
			schemaVersion: 1,
			actorId: "user",
			agentId: "agent",
			channelId: "web",
			authorizationRevision: "agent-1",
			supportsSupplementaryInstruction: false,
		},
		"session",
	);
	const resources = (
		[
			"Pod",
			"Service",
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"Secret",
		] as const
	).map((kind) => ({
		kind,
		namespace: "sandbox-tests",
		name: sandbox.resourceName,
		uid: `uid-${kind}`,
		resourceVersion: "1",
	}));
	const lifecycle: SessionSandboxLifecycleV1 = {
		schemaVersion: 1,
		authority: {
			kind: "management",
			applicationId: "application",
			managementRevision: 2,
			managementFence: 2,
			workloadRevision: 2,
			targetDesiredState: "stopped",
		},
		source: {
			sandbox,
			resourceFence: 3,
			policy: {
				namespace: "sandbox-tests",
				resourceConfigurationHash: "policy",
				configurationRevision: 1,
				workloadRevision: 1,
				managementFence: 1,
				imageDigest: "sha256:source",
			},
			observation: { status: "ready", resources },
		},
		stopReceipt: null,
	};
	const retainedPVC = resources.find(
		(resource) => resource.kind === "PersistentVolumeClaim",
	)!;
	const receipt: SessionSandboxStopReceiptV1 = {
		schemaVersion: 1,
		sandboxId: sandbox.sandboxId,
		sessionId: sandbox.sessionId,
		sourceGeneration: 1,
		sourceResourceFence: 3,
		targetGeneration: 1,
		targetResourceFence: 4,
		removed: resources
			.filter((resource) => resource.kind !== "PersistentVolumeClaim")
			.map((resource) => ({
				resource: { ...resource, resourceVersion: "2" },
				preconditions: { uid: resource.uid, resourceVersion: "2" },
				absence: {
					kind: resource.kind,
					namespace: resource.namespace,
					name: resource.name,
				},
			})),
		retainedPVC,
	};
	const observation: SessionSandboxObservationV1 = {
		status: "stopped",
		resources: [retainedPVC],
		sourceStop: receipt,
	};
	return {
		sandbox,
		lifecycle: {
			...lifecycle,
			deletionProgress: receipt.removed.map((proof) => ({
				...proof,
				schemaVersion: 1 as const,
				state: "absent" as const,
				deleteAttemptId: `attempt-${proof.resource.kind}`,
				deleteAttempted: true,
				deleteCallResult: "unknown" as const,
				sourceGeneration: 1,
				resourceFence: 3,
				managementFence: 2,
			})),
		},
		resourceFence: 4,
		observation,
	};
}

describe("original source stop proof", () => {
	it("binds a Pi stop receipt to the original checkpoint deletion evidence", () => {
		const input = fixture();
		const source = input.lifecycle.source;
		if (!source.policy || !source.observation || !input.observation.sourceStop)
			throw new Error("Expected fixture stop evidence");
		const checkpoint = {
			outcome: "saved" as const,
			sequence: 4,
			podUid: "uid-Pod",
			intentId: "original-freeze",
			operationId: "original-save",
		};
		const lifecycle = {
			...input.lifecycle,
			checkpointDeletion: checkpoint,
			source: {
				...source,
				policy: {
					...source.policy,
					workspaceCheckpoint: {
						namespace: source.policy.namespace,
						templateImage: "fixture",
						initImage: "fixture",
						volumeBytes: 1,
						ephemeralStorageBytes: 2,
					},
				},
				observation: {
					...source.observation,
					resources: source.observation.resources.filter(
						({ kind }) => kind !== "PersistentVolumeClaim",
					),
					workspaceCheckpointRestore: {
						schemaVersion: 1 as const,
						podUid: "uid-Pod",
						sequence: 0 as const,
					},
				},
			},
		};
		const receipt = { ...input.observation.sourceStop, retainedPVC: null };
		const check = (proof?: typeof checkpoint) =>
			decideSessionSandboxDrainObservationV1({
				...input,
				lifecycle,
				observation: {
					status: "stopped",
					resources: [],
					sourceStop: { ...receipt, checkpoint: proof },
				},
			}).finished;
		expect(check()).toBe(false);
		expect(check({ ...checkpoint, sequence: 3 })).toBe(false);
		expect(check({ ...checkpoint, operationId: "other-save" })).toBe(false);
		expect(check(checkpoint)).toBe(true);
	});

	it("requires an explicit never-prepared witness and consumes it before any authorized creation", () => {
		const input = fixture();
		const lifecycle: SessionSandboxLifecycleV1 = {
			...input.lifecycle,
			sourceState: "never-prepared",
			authority: {
				...input.lifecycle.authority,
				targetDesiredState: "running",
			},
			source: {
				...input.lifecycle.source,
				resourceFence: 0,
				policy: null,
				observation: null,
				deployment: null,
			},
		};
		const request = {
			...input,
			lifecycle,
			observation: null,
			executions: [],
			generationBarrierPending: false,
		};
		expect(canPrepareSessionSandboxReplacementV1(request)).toBe(true);
		for (const source of [
			{ ...lifecycle.source, resourceFence: 1 },
			{ ...lifecycle.source, policy: input.lifecycle.source.policy },
			{
				...lifecycle.source,
				observation: { status: "unknown" as const, resources: [] },
			},
			{ ...lifecycle.source, deployment: undefined },
		])
			expect(
				canPrepareSessionSandboxReplacementV1({
					...request,
					lifecycle: { ...lifecycle, source },
				}),
			).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...request,
				lifecycle: { ...lifecycle, sourceState: undefined },
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...request,
				generationBarrierPending: true,
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...request,
				executions: [{ status: "unknown" }],
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...request,
				lifecycle: {
					...lifecycle,
					preparation: { generation: 1, resourceFence: 99 },
				},
			}),
		).toBe(false);
	});

	it.each(["missing", "partial", "changed-uid", "incomplete"] as const)(
		"refines %s source observations without authorizing readiness",
		(mode) => {
			const input = fixture();
			const full = input.lifecycle.source.observation!;
			const prior =
				mode === "missing"
					? null
					: {
							status: "unknown" as const,
							resources: full.resources.slice(0, 2),
						};
			const observation: SessionSandboxObservationV1 = {
				status: "observed",
				resources:
					mode === "incomplete"
						? full.resources.slice(0, 3)
						: full.resources.map((r, i) =>
								mode === "changed-uid" && i === 0
									? { ...r, uid: "another-pod" }
									: { ...r, resourceVersion: "2" },
							),
			};
			const decision = decideSessionSandboxDrainObservationV1({
				...input,
				lifecycle: {
					...input.lifecycle,
					source: { ...input.lifecycle.source, observation: prior },
				},
				observation,
			});
			expect(decision).toMatchObject({
				status: "unknown",
				finished: false,
				stopReceipt: null,
			});
			expect(decision.observation).toEqual(
				mode === "changed-uid" ? prior : observation,
			);
		},
	);

	it.each([
		"grow",
		"shrink",
		"pvc-swap",
		"controller-late",
		"controller-conflict",
		"controller-change",
		"wrong-namespace",
		"duplicate",
		"empty",
	] as const)(
		"retains partial source facts without granting stop or replacement (%s)",
		(mode) => {
			const input = fixture();
			const full = input.lifecycle.source.observation!;
			const pod = { ...full.resources[0]!, controllerUid: "controller-uid" };
			const pvc = full.resources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			)!;
			const prior: SessionSandboxObservationV1 = {
				status: "observed",
				resources: [pod, pvc],
			};
			let resources = [...prior.resources];
			if (mode === "grow") resources.push(full.resources[1]!);
			if (mode === "shrink") resources = [pod];
			if (mode === "pvc-swap")
				resources = [pod, { ...pvc, uid: "foreign-pvc" }];
			if (mode === "controller-late" || mode === "controller-conflict")
				resources.push({
					kind: "StatefulSet",
					namespace: pod.namespace,
					name: pod.name,
					uid:
						mode === "controller-late"
							? "controller-uid"
							: "foreign-controller",
					resourceVersion: "2",
				});
			if (mode === "controller-change")
				resources = [{ ...pod, controllerUid: "foreign-controller" }, pvc];
			if (mode === "wrong-namespace")
				resources.push({ ...full.resources[1]!, namespace: "foreign" });
			if (mode === "duplicate") resources.push(pvc);
			if (mode === "empty") resources = [];
			const observation: SessionSandboxObservationV1 = {
				status: "observed",
				resources,
			};
			const lifecycle = {
				...input.lifecycle,
				source: { ...input.lifecycle.source, observation: prior },
			};
			const decision = decideSessionSandboxDrainObservationV1({
				...input,
				lifecycle,
				observation,
			});
			expect(decision).toMatchObject({
				status: "unknown",
				finished: false,
				stopReceipt: null,
			});
			expect(decision.observation).toEqual(
				mode === "grow" || mode === "controller-late" ? observation : prior,
			);
			expect(
				canPrepareSessionSandboxReplacementV1({
					...input,
					lifecycle: {
						...lifecycle,
						authority: {
							...lifecycle.authority,
							targetDesiredState: "running",
						},
					},
					observation: decision.observation,
					executions: [],
					generationBarrierPending: false,
				}),
			).toBe(false);
		},
	);

	it("accepts latest per-object delete versions, actual absence of the Service route and the same PVC", () => {
		const input = fixture();
		expect(decideSessionSandboxDrainObservationV1(input)).toEqual({
			status: "stopped",
			observation: input.observation,
			finished: true,
			stopReceipt: input.observation.sourceStop,
		});
	});
	it("requires persisted absence for every resource even with a complete stop receipt", () => {
		const input = fixture();
		for (const deletionProgress of [
			undefined,
			[],
			input.lifecycle.deletionProgress.slice(1),
			input.lifecycle.deletionProgress.map((entry) => ({
				...entry,
				state: "unknown" as const,
				absence: undefined,
			})),
		]) {
			expect(
				decideSessionSandboxDrainObservationV1({
					...input,
					lifecycle: { ...input.lifecycle, deletionProgress },
				}),
			).toMatchObject({ status: "unknown", finished: false });
		}
	});

	it("rejects observation callbacks as a way to inject deletion progress", () => {
		const input = fixture();
		const service = input.lifecycle.source.observation!.resources.find(
			(resource) => resource.kind === "Service",
		)!;
		const progress = {
			schemaVersion: 1 as const,
			state: "delete-requested" as const,
			deleteAttemptId: "attempt-service",
			deleteAttempted: false,
			deleteCallResult: "not-attempted" as const,
			sourceGeneration: input.lifecycle.source.sandbox.generation,
			resourceFence: input.lifecycle.source.resourceFence,
			managementFence: input.lifecycle.authority.managementFence,
			resource: service,
			preconditions: {
				uid: service.uid,
				resourceVersion: service.resourceVersion,
			},
		};
		const observation = {
			status: "unknown" as const,
			resources: input.lifecycle.source.observation!.resources,
			deletionProgress: [progress],
		};
		expect(
			decideSessionSandboxDrainObservationV1({ ...input, observation }),
		).toMatchObject({ observation: input.lifecycle.source.observation });
		expect(
			decideSessionSandboxDrainObservationV1({
				...input,
				observation: {
					...observation,
					deletionProgress: [
						{ ...progress, resource: { ...service, uid: "new" } },
					],
				},
			}),
		).toMatchObject({ observation: input.lifecycle.source.observation });
	});
	for (const field of [
		"sandboxId",
		"sessionId",
		"sourceGeneration",
		"sourceResourceFence",
		"targetGeneration",
		"targetResourceFence",
	] as const) {
		it(`retains source identities for a mismatched ${field}`, () => {
			const input = fixture();
			const receipt = input.observation.sourceStop!;
			const value = receipt[field];
			const observation = {
				...input.observation,
				sourceStop: {
					...receipt,
					[field]: typeof value === "number" ? value + 1 : `${value}-other`,
				},
			};
			expect(
				decideSessionSandboxDrainObservationV1({ ...input, observation }),
			).toMatchObject({
				status: "unknown",
				observation: input.lifecycle.source.observation,
				finished: false,
				stopReceipt: null,
			});
		});
	}
	it.each([
		"uid",
		"version",
		"absence-name",
		"absence-namespace",
		"missing-route",
		"missing-kind",
		"duplicate-kind",
		"pvc-swap",
		"missing-proof",
	])("rejects %s without forgetting the old source", (tamper) => {
		const input = fixture();
		const receipt = structuredClone(input.observation.sourceStop!);
		const first = receipt.removed[0]!;
		const removed = [...receipt.removed];
		let proof: SessionSandboxStopReceiptV1 | undefined = receipt;
		switch (tamper) {
			case "uid":
				removed[0] = {
					...first,
					preconditions: { ...first.preconditions, uid: "foreign" },
				};
				break;
			case "version":
				removed[0] = {
					...first,
					preconditions: { ...first.preconditions, resourceVersion: "old" },
				};
				break;
			case "absence-name":
				removed[0] = {
					...first,
					absence: { ...first.absence, name: "another-pod" },
				};
				break;
			case "absence-namespace":
				removed[0] = {
					...first,
					absence: { ...first.absence, namespace: "another-namespace" },
				};
				break;
			case "missing-route":
				removed.splice(
					removed.findIndex((item) => item.resource.kind === "Service"),
					1,
				);
				break;
			case "missing-kind":
				removed.pop();
				break;
			case "duplicate-kind":
				removed[1] = first;
				break;
			case "pvc-swap":
				proof = {
					...receipt,
					retainedPVC: {
						...requirePVC(receipt.retainedPVC),
						uid: "new-volume",
					},
				};
				break;
			case "missing-proof":
				proof = undefined;
				break;
		}
		const observation = {
			...input.observation,
			sourceStop: proof && { ...proof, removed },
		};
		expect(
			decideSessionSandboxDrainObservationV1({ ...input, observation }),
		).toMatchObject({
			status: "unknown",
			observation: input.lifecycle.source.observation,
			finished: false,
		});
	});
	it("does not treat partial creation or an unproved optional controller as absence", () => {
		const input = fixture();
		const original = input.lifecycle.source.observation!;
		for (const resources of [
			original.resources.slice(1),
			[
				...original.resources,
				{
					...original.resources[0]!,
					kind: "StatefulSet" as const,
					uid: "controller",
				},
			],
		]) {
			const lifecycle = {
				...input.lifecycle,
				source: {
					...input.lifecycle.source,
					observation: { ...original, resources },
				},
			};
			expect(
				decideSessionSandboxDrainObservationV1({ ...input, lifecycle }),
			).toMatchObject({ status: "unknown", finished: false });
		}
	});
});

// #2885：#1481（按 Sandbox 投影 Runtime 输入）之前准备的来源有 deployment、没有模型投影，
// 当时也不创建 Runtime Secret；它记录的 5 种资源就是完整来源。
describe("stop proof of a source prepared before per-Sandbox Runtime inputs (#2885)", () => {
	function withoutSecret(
		source: Partial<SessionSandboxLifecycleV1["source"]> = {},
		status: "observed" | "ready" = "observed",
	) {
		const input = fixture();
		const receipt = input.observation.sourceStop;
		const observation = input.lifecycle.source.observation;
		if (!receipt || !observation) throw new Error("Missing stop proof fixture");
		return {
			...input,
			lifecycle: {
				...input.lifecycle,
				source: {
					...input.lifecycle.source,
					observation: {
						status,
						resources: observation.resources.filter(
							(resource) => resource.kind !== "Secret",
						),
					},
					deployment: { schemaVersion: 1 },
					modelProjection: null,
					...source,
				},
				deletionProgress: (input.lifecycle.deletionProgress ?? []).filter(
					(entry) => entry.resource.kind !== "Secret",
				),
			},
			observation: {
				...input.observation,
				sourceStop: {
					...receipt,
					removed: receipt.removed.filter(
						(proof) => proof.resource.kind !== "Secret",
					),
				},
			},
		};
	}

	it("accepts the per-object stop proof of the five resources it created", () => {
		expect(
			decideSessionSandboxDrainObservationV1(withoutSecret()),
		).toMatchObject({ status: "stopped", finished: true });
	});

	it("still requires the Secret when the source was prepared with a model projection or never recorded a preparation", () => {
		// 就绪（完整）的来源必须记录全部资源；未就绪的部分来源另按 #2918 的规则判定。
		for (const source of [
			{ modelProjection: { schemaVersion: 4 } },
			{ deployment: null },
			{ deployment: undefined },
		])
			expect(
				decideSessionSandboxDrainObservationV1(withoutSecret(source, "ready")),
			).toMatchObject({ status: "unknown", finished: false });
	});

	it("still requires a proof for every resource the source recorded", () => {
		const input = withoutSecret();
		const receipt = input.observation.sourceStop;
		expect(
			decideSessionSandboxDrainObservationV1({
				...input,
				observation: {
					...input.observation,
					sourceStop: {
						...receipt,
						removed: receipt.removed.filter(
							(proof) => proof.resource.kind !== "Service",
						),
					},
				},
			}),
		).toMatchObject({ status: "unknown", finished: false });
	});
});

// #2917：上一轮排空已完成、只剩 PVC 的沙箱被管理转换重新当作来源时，没有需要删除的资源；
// 停止证明只需证明保留的仍是同一 PVC。
describe("stop proof of a source that was already stopped (#2917)", () => {
	function stoppedSource() {
		const input = fixture();
		const receipt = input.observation.sourceStop;
		const source = input.lifecycle.source.observation;
		const pvc = source?.resources.find(
			(resource) => resource.kind === "PersistentVolumeClaim",
		);
		if (!receipt || !pvc) throw new Error("Missing stop proof fixture");
		const retainedPVC = { ...pvc, resourceVersion: "7" };
		return {
			...input,
			full: source?.resources ?? [],
			proofs: receipt.removed,
			lifecycle: {
				...input.lifecycle,
				source: {
					...input.lifecycle.source,
					observation: { status: "stopped" as const, resources: [pvc] },
				},
				deletionProgress: [],
			},
			observation: {
				status: "stopped" as const,
				resources: [retainedPVC],
				sourceStop: { ...receipt, removed: [], retainedPVC },
			},
		};
	}

	it("accepts an empty removal set with the same retained PVC", () => {
		const { full: _full, proofs: _proofs, ...input } = stoppedSource();
		expect(decideSessionSandboxDrainObservationV1(input)).toMatchObject({
			status: "stopped",
			finished: true,
		});
	});

	it("rejects removals, another PVC, a source with other resources or a different readback", () => {
		const { full, proofs, ...input } = stoppedSource();
		const receipt = input.observation.sourceStop;
		const pvc = receipt.retainedPVC;
		const proof = proofs[0];
		const pod = full.find((resource) => resource.kind === "Pod");
		if (!proof || !pod) throw new Error("Missing removal proof");
		const variants = [
			{
				...input,
				observation: {
					...input.observation,
					sourceStop: { ...receipt, removed: [proof] },
				},
			},
			{
				...input,
				observation: {
					...input.observation,
					resources: [{ ...pvc, uid: "other-pvc" }],
					sourceStop: { ...receipt, retainedPVC: { ...pvc, uid: "other-pvc" } },
				},
			},
			{
				...input,
				lifecycle: {
					...input.lifecycle,
					source: {
						...input.lifecycle.source,
						observation: {
							status: "stopped" as const,
							resources: [pvc, pod],
						},
					},
				},
			},
			{ ...input, observation: { ...input.observation, resources: [] } },
			{
				...input,
				observation: {
					...input.observation,
					sourceStop: { ...receipt, sourceResourceFence: 99 },
				},
			},
		];
		for (const variant of variants)
			expect(decideSessionSandboxDrainObservationV1(variant)).toMatchObject({
				status: "unknown",
				finished: false,
			});
	});

	it("lets the same Sandbox be prepared again from that proof", () => {
		const { full: _full, proofs: _proofs, ...input } = stoppedSource();
		const receipt = input.observation.sourceStop;
		const lifecycle: SessionSandboxLifecycleV1 = {
			...input.lifecycle,
			authority: {
				...input.lifecycle.authority,
				targetDesiredState: "running",
			},
			stopReceipt: receipt,
		};
		expect(
			canPrepareSessionSandboxReplacementV1({
				sandbox: input.sandbox,
				resourceFence: receipt.targetResourceFence,
				lifecycle,
				observation: input.observation,
				executions: [],
				generationBarrierPending: false,
			}),
		).toBe(true);
	});
});

// #2918：准备中断时来源只记录了部分资源（observation 为 unknown / observed）。只需逐个证明删除
// 了记录过的资源；从未记录 PVC 时回执不保留 PVC，之后按新建准备。
describe("stop proof of a partially prepared source (#2918)", () => {
	function partialSource(
		kinds: readonly string[],
		status: "unknown" | "observed" | "ready" = "unknown",
	) {
		const input = fixture();
		const receipt = input.observation.sourceStop;
		const full = input.lifecycle.source.observation?.resources ?? [];
		if (!receipt) throw new Error("Missing stop proof fixture");
		const recorded = full.filter((resource) => kinds.includes(resource.kind));
		const pvc = recorded.find(
			(resource) => resource.kind === "PersistentVolumeClaim",
		);
		const retainedPVC = pvc ? { ...pvc, resourceVersion: "7" } : null;
		const removed = receipt.removed.filter((proof) =>
			kinds.includes(proof.resource.kind),
		);
		return {
			...input,
			lifecycle: {
				...input.lifecycle,
				source: {
					...input.lifecycle.source,
					observation: { status, resources: recorded },
				},
				deletionProgress: (input.lifecycle.deletionProgress ?? []).filter(
					(entry) => kinds.includes(entry.resource.kind),
				),
			},
			observation: {
				status: "stopped" as const,
				resources: retainedPVC ? [retainedPVC] : [],
				sourceStop: { ...receipt, removed, retainedPVC },
			},
		};
	}

	it("accepts the removal of every recorded resource without a retained PVC", () => {
		expect(
			decideSessionSandboxDrainObservationV1(partialSource(["ServiceAccount"])),
		).toMatchObject({
			status: "stopped",
			finished: true,
		});
		expect(
			decideSessionSandboxDrainObservationV1(partialSource([])),
		).toMatchObject({
			status: "stopped",
			finished: true,
		});
	});

	it("keeps the recorded PVC when the partial source has one", () => {
		expect(
			decideSessionSandboxDrainObservationV1(
				partialSource(["ServiceAccount", "PersistentVolumeClaim"], "observed"),
			),
		).toMatchObject({ status: "stopped", finished: true });
	});

	it("rejects an incomplete ready source, a dropped or invented PVC and a missing removal", () => {
		const base = partialSource(
			["ServiceAccount", "PersistentVolumeClaim"],
			"observed",
		);
		const receipt = base.observation.sourceStop;
		const withoutPVC = partialSource(["ServiceAccount"]);
		const variants = [
			partialSource(["ServiceAccount", "PersistentVolumeClaim"], "ready"),
			{
				...base,
				observation: {
					...base.observation,
					resources: [],
					sourceStop: { ...receipt, retainedPVC: null },
				},
			},
			{
				...withoutPVC,
				observation: {
					...withoutPVC.observation,
					resources: [requirePVC(receipt.retainedPVC)],
					sourceStop: {
						...withoutPVC.observation.sourceStop,
						retainedPVC: receipt.retainedPVC,
					},
				},
			},
			{
				...withoutPVC,
				observation: {
					...withoutPVC.observation,
					sourceStop: { ...withoutPVC.observation.sourceStop, removed: [] },
				},
			},
			{
				...withoutPVC,
				observation: {
					...withoutPVC.observation,
					resources: [requirePVC(receipt.retainedPVC)],
				},
			},
		];
		for (const variant of variants)
			expect(decideSessionSandboxDrainObservationV1(variant)).toMatchObject({
				status: "unknown",
				finished: false,
			});
	});

	it("permits preparing again without a retained PVC only while no PVC is observed", () => {
		const input = partialSource(["ServiceAccount"]);
		const receipt = input.observation.sourceStop;
		const lifecycle: SessionSandboxLifecycleV1 = {
			...input.lifecycle,
			authority: {
				...input.lifecycle.authority,
				targetDesiredState: "running",
			},
			stopReceipt: receipt,
		};
		const request = {
			sandbox: input.sandbox,
			resourceFence: receipt.targetResourceFence,
			lifecycle,
			observation: { status: "stopped" as const, resources: [] },
			executions: [],
			generationBarrierPending: false,
		};
		expect(canPrepareSessionSandboxReplacementV1(request)).toBe(true);
		const pvc = requirePVC(
			partialSource(["PersistentVolumeClaim"]).observation.sourceStop
				.retainedPVC,
		);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...request,
				observation: { status: "stopped", resources: [pvc] },
			}),
		).toBe(false);
	});
});

describe("original Execution drain eligibility", () => {
	it.each(["eventsPending", "executorDrainPending"] as const)(
		"retains terminal compute while %s remains unconfirmed (#4266)",
		(pending) => {
			expect(
				canDrainSessionSandboxComputeV1(["completed"], {
					eventsPending: pending === "eventsPending",
					executorDrainPending: pending === "executorDrainPending",
				}),
			).toBe(false);
		},
	);

	it.each(["processing", "unknown", "invalid"])(
		"does not release %s occupancy",
		(status) => {
			expect(canDrainSessionSandboxComputeV1(["completed", status])).toBe(
				false,
			);
		},
	);
	it("permits compute cleanup once no execution can have reached the Runtime", () => {
		expect(canDrainSessionSandboxComputeV1([])).toBe(true);
		expect(
			canDrainSessionSandboxComputeV1(["completed", "failed", "cancelled"]),
		).toBe(true);
		// A claimed Turn waiting for this drain never wrote `unknown` (ADR 0023).
		expect(
			canDrainSessionSandboxComputeV1(["completed", "submitted", "waiting"]),
		).toBe(true);
	});
});

function replacementFixture() {
	const input = fixture();
	return {
		...input,
		lifecycle: {
			...input.lifecycle,
			authority: {
				...input.lifecycle.authority,
				targetDesiredState: "running" as const,
			},
			stopReceipt: input.observation.sourceStop!,
		},
		executions: [] as { status: string }[],
		generationBarrierPending: false,
	};
}

describe("same Sandbox replacement permission", () => {
	it("allows only the proved source and retained PVC while preserving work never sent to the Runtime", () => {
		const input = replacementFixture();
		expect(canPrepareSessionSandboxReplacementV1(input)).toBe(true);
		// Claims advance the delivery fence before the Sandbox check, so a
		// waiting Turn is not "never dispatched"; only its status matters.
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				executions: [{ status: "waiting" }, { status: "submitted" }],
			}),
		).toBe(true);
	});
	it.each(["processing", "unknown", "invalid"])(
		"blocks occupied %s work",
		(status) => {
			expect(
				canPrepareSessionSandboxReplacementV1({
					...replacementFixture(),
					executions: [{ status }],
				}),
			).toBe(false);
		},
	);
	it("requires the original generation barrier and an immutable accepted stop proof", () => {
		const input = replacementFixture();
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				generationBarrierPending: true,
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				lifecycle: { ...input.lifecycle, stopReceipt: null },
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				lifecycle: {
					...input.lifecycle,
					preparation: { generation: 1, resourceFence: 999 },
				},
			}),
		).toBe(false);
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				lifecycle: {
					...input.lifecycle,
					stopReceipt: {
						...input.lifecycle.stopReceipt,
						targetResourceFence: 999,
					},
				},
			}),
		).toBe(false);
	});
	it("rejects a swapped PVC and an old deleted compute UID", () => {
		const input = replacementFixture();
		expect(
			canPrepareSessionSandboxReplacementV1({
				...input,
				observation: {
					...input.observation,
					resources: [
						{ ...input.observation.resources[0]!, uid: "another-volume" },
					],
				},
			}),
		).toBe(false);
		const source = input.lifecycle.source;
		const decision = decideSessionSandboxObservationV1(
			{
				sandbox: input.sandbox,
				policy: source.policy!,
				desiredState: "running",
				lifecycle: input.lifecycle,
			},
			input.observation,
			{ status: "ready", resources: source.observation!.resources },
		);
		expect(decision).toMatchObject({
			status: "unknown",
			finished: false,
			observation: input.observation,
		});
	});
});

describe("idle Sandbox upgrade plan (ADR 0023)", () => {
	function upgradeFixture() {
		const { lifecycle } = fixture();
		return {
			management: {
				applicationId: "application",
				agentId: "agent",
				status: "available" as const,
				revision: 5,
				fence: 2,
				workloadRevision: 2,
				desiredState: "running" as const,
			},
			current: {
				...lifecycle.source,
				deployment: { agentId: "agent", configRevision: 1 },
				modelProjection: null,
			},
			allocation: { status: "ready", desiredState: "running" },
			intent: { status: "succeeded" },
			policyCurrent: false,
			executionStatuses: ["completed", "submitted"],
			generationBarrierPending: false,
		};
	}

	it("drains a stale idle Sandbox under the current management authority and keeps it running", () => {
		const input = upgradeFixture();
		expect(planSessionSandboxUpgradeTransitionV1(input)).toEqual({
			resourceFence: 4,
			status: "unavailable",
			desiredState: "stopped",
			lifecycle: {
				schemaVersion: 1,
				reason: "upgrade",
				authority: {
					kind: "management",
					applicationId: "application",
					managementRevision: 5,
					managementFence: 2,
					workloadRevision: 2,
					targetDesiredState: "running",
				},
				source: input.current,
				stopReceipt: null,
			},
		});
	});

	it.each([
		["a current policy", { policyCurrent: true }],
		["a processing execution", { executionStatuses: ["processing"] }],
		["an unknown execution", { executionStatuses: ["unknown"] }],
		["a pending generation barrier", { generationBarrierPending: true }],
		["an unfinished lifecycle", { intent: { status: "retry_scheduled" } }],
		["a missing intent", { intent: null }],
		[
			"a Sandbox that is not ready",
			{ allocation: { status: "unknown", desiredState: "running" } },
		],
		[
			"a Sandbox already draining",
			{ allocation: { status: "ready", desiredState: "stopped" } },
		],
	] as const)("leaves the Sandbox alone with %s", (_, override) => {
		expect(
			planSessionSandboxUpgradeTransitionV1({
				...upgradeFixture(),
				...override,
			}),
		).toBeNull();
	});

	it("never upgrades without complete source evidence or under another management state", () => {
		const input = upgradeFixture();
		for (const current of [
			{ ...input.current, deployment: null },
			{ ...input.current, policy: null },
			{ ...input.current, observation: null },
			{ ...input.current, resourceFence: 0 },
		])
			expect(
				planSessionSandboxUpgradeTransitionV1({ ...input, current }),
			).toBeNull();
		for (const management of [
			{ ...input.management, status: "stopped" as const },
			{ ...input.management, desiredState: "stopped" as const },
			{ ...input.management, agentId: "another-agent" },
		])
			expect(
				planSessionSandboxUpgradeTransitionV1({ ...input, management }),
			).toBeNull();
	});

	it("reclaims only a current Sandbox whose executions are all terminal", () => {
		const input = {
			...upgradeFixture(),
			policyCurrent: true,
			executionStatuses: ["completed", "failed", "cancelled"],
		};
		expect(canReclaimIdleSessionSandboxV1(input.executionStatuses)).toBe(true);
		expect(planSessionSandboxIdleReclaimTransitionV1(input)).toMatchObject({
			resourceFence: 4,
			status: "unavailable",
			desiredState: "stopped",
			lifecycle: {
				reason: "idle_reclaim",
				resumeRequested: false,
				stopReceipt: null,
			},
		});
		for (const status of ["submitted", "waiting", "processing", "unknown"])
			expect(
				planSessionSandboxIdleReclaimTransitionV1({
					...input,
					executionStatuses: [status],
				}),
			).toBeNull();
	});

	it("reclaims an idle settled Sandbox even when its policy is stale (#2239)", () => {
		const { policyCurrent: _ignored, ...base } = {
			...upgradeFixture(),
			policyCurrent: false,
		};
		const input = {
			...base,
			executionStatuses: ["completed"],
		};
		// 与 Magic 对齐：空闲回收只看 Sandbox 自身，过期 policy 在恢复时按当前部署重新准备。
		expect(planSessionSandboxIdleReclaimTransitionV1(input)).toMatchObject({
			resourceFence: 4,
			desiredState: "stopped",
			lifecycle: { reason: "idle_reclaim", resumeRequested: false },
		});
		for (const management of [
			{ ...input.management, status: "stopped" as const },
			{ ...input.management, desiredState: "stopped" as const },
		])
			expect(
				planSessionSandboxIdleReclaimTransitionV1({ ...input, management }),
			).toBeNull();
		expect(
			planSessionSandboxIdleReclaimTransitionV1({
				...input,
				generationBarrierPending: true,
			}),
		).toBeNull();
	});

	it("drains a Sandbox whose Pod was lost and asks to resume it at once (#3985)", () => {
		const { current, management } = upgradeFixture();
		const input = {
			management,
			current,
			allocationDesiredState: "running",
			// The Turn that found the route gone was returned to its pre-delivery state.
			executionStatuses: ["completed", "submitted"],
			generationBarrierPending: false,
		};
		expect(planSessionSandboxLostPodRecoveryTransitionV1(input)).toEqual({
			resourceFence: 4,
			status: "unavailable",
			desiredState: "stopped",
			lifecycle: {
				schemaVersion: 1,
				reason: "idle_reclaim",
				authority: {
					kind: "management",
					applicationId: "application",
					managementRevision: 5,
					managementFence: 2,
					workloadRevision: 2,
					targetDesiredState: "running",
				},
				source: current,
				stopReceipt: null,
				resumeRequested: true,
			},
		});
		const resumed = planSessionSandboxLostPodRecoveryTransitionV1(input);
		if (!resumed) throw new Error("Expected a recovery plan");
		// The drain then continues into the retained-PVC replacement preparation.
		expect(shouldContinueSessionSandboxPreparationV1(resumed.lifecycle)).toBe(
			true,
		);
	});

	it.each([
		["a processing execution", { executionStatuses: ["processing"] }],
		["an unknown execution", { executionStatuses: ["unknown"] }],
		["a pending generation barrier", { generationBarrierPending: true }],
		["a Sandbox already stopping", { allocationDesiredState: "stopped" }],
	] as const)("does not drain a lost-Pod Sandbox with %s", (_, override) => {
		const { current, management } = upgradeFixture();
		expect(
			planSessionSandboxLostPodRecoveryTransitionV1({
				management,
				current,
				allocationDesiredState: "running",
				executionStatuses: ["completed"],
				generationBarrierPending: false,
				...override,
			}),
		).toBeNull();
	});

	it("needs a complete ready source with a recorded Pod and a running Agent (#3985)", () => {
		const { current, management } = upgradeFixture();
		const base = {
			management,
			current,
			allocationDesiredState: "running",
			executionStatuses: ["completed"],
			generationBarrierPending: false,
		};
		const observation = current.observation;
		if (!observation) throw new Error("Expected a source observation");
		for (const changed of [
			{ ...current, observation: null },
			{
				...current,
				observation: { ...observation, status: "unknown" as const },
			},
			{
				...current,
				observation: {
					...observation,
					resources: observation.resources.filter(
						(resource) => resource.kind !== "Pod",
					),
				},
			},
			{ ...current, policy: null },
			{ ...current, deployment: null },
			{ ...current, resourceFence: 0 },
		])
			expect(
				planSessionSandboxLostPodRecoveryTransitionV1({
					...base,
					current: changed,
				}),
			).toBeNull();
		for (const changed of [
			{ ...management, status: "stopped" as const },
			{ ...management, desiredState: "stopped" as const },
			{ ...management, agentId: "another-agent" },
		])
			expect(
				planSessionSandboxLostPodRecoveryTransitionV1({
					...base,
					management: changed,
				}),
			).toBeNull();
	});

	it("keeps existing management lifecycles preparing while idle reclaim waits for resume", () => {
		const fixtureLifecycle = fixture().lifecycle;
		const lifecycle = {
			...fixtureLifecycle,
			authority: {
				...fixtureLifecycle.authority,
				targetDesiredState: "running" as const,
			},
		};
		expect(shouldContinueSessionSandboxPreparationV1(lifecycle)).toBe(true);
		expect(
			shouldContinueSessionSandboxPreparationV1({
				...lifecycle,
				reason: "upgrade",
			}),
		).toBe(true);
		expect(
			shouldContinueSessionSandboxPreparationV1({
				...lifecycle,
				reason: "idle_reclaim",
				resumeRequested: false,
			}),
		).toBe(false);
		expect(
			shouldContinueSessionSandboxPreparationV1({
				...lifecycle,
				reason: "idle_reclaim",
				resumeRequested: true,
			}),
		).toBe(true);
	});
});

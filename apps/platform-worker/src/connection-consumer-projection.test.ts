import { connectionConsumerProfileFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import type {
	V1PersistentVolumeClaim,
	V1Pod,
	V1StatefulSet,
} from "@kubernetes/client-node";
import { describe, expect, it, vi } from "vitest";
import {
	createRuntimeConnectionConsumerSnapshotV1,
	createRuntimeConnectionInstallationRevisionV1,
	runtimeConnectionAcpMcpBridgeEnvironment,
	runtimeConnectionConsumerAnnotation,
	runtimeConnectionConsumerFileEnvironment,
	runtimeConnectionConsumerProjectionV1,
	runtimeConnectionConsumerRevisionEnvironment,
	runtimeConnectionConsumerSnapshotForAgentV1,
	runtimeConnectionInstallationOAuthPublicationForAgentV1,
	runtimeConnectionInstallationRevisionEnvironment,
	runtimeConnectionOAuthPublicationEnvironment,
	runtimeConnectionPiMcpBridgeEnvironment,
} from "./connection-consumer-projection.js";
import {
	fakeKubernetesApi,
	workloadDesiredFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { createKubernetesRuntimeAdapterV1 } from "./kubernetes-runtime-adapter.js";
import {
	sessionSandboxModelProjectionFixture,
	sessionSandboxRuntimeAuthFixture,
} from "./test-support/session-sandbox-v4.js";

function source() {
	const profile = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		consumerId: "platform-consumer",
		audience: "connection-resource",
		egressProfile: { ref: "approved-egress", revision: "r1" },
	};
	return {
		profile,
		approval: {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "approved-deployment", revision: "r1" },
		},
	};
}

it("selects an approved snapshot per Agent and fails closed for an unmapped Agent", () => {
	const shared = snapshot();
	const agentB = JSON.stringify({
		profile: { ...source().profile, consumerId: "consumer-b" },
		approval: {
			...source().approval,
			configFingerprint: connectionConsumerProfileFingerprintV1({
				...source().profile,
				consumerId: "consumer-b",
			}),
		},
	});
	const byAgent = { "agent-a": shared, "agent-b": agentB };
	expect(
		runtimeConnectionConsumerSnapshotForAgentV1(undefined, byAgent, "agent-a"),
	).toBe(shared);
	expect(
		runtimeConnectionConsumerSnapshotForAgentV1(undefined, byAgent, "agent-b"),
	).toBe(agentB);
	expect(
		runtimeConnectionConsumerSnapshotForAgentV1(undefined, byAgent, "agent-c"),
	).toBeNull();
});

function snapshot() {
	const input = source();
	const result = createRuntimeConnectionConsumerSnapshotV1(
		input.profile,
		input.approval,
	);
	if (!result) throw new Error("Missing fixture snapshot");
	return result;
}

describe("runtime Connection snapshot projection", () => {
	it("delivers the rendered file bytes to the actual merged Host receiver", async () => {
		const bytes = snapshot();
		const projection = runtimeConnectionConsumerProjectionV1(bytes);
		const revision = projection.env.find(
			(entry) => entry.name === runtimeConnectionConsumerRevisionEnvironment,
		)?.value;
		if (!revision) throw new Error("Missing revision projection");
		const file = projection.volumes[0]?.downwardAPI?.items?.[0];
		if (!file?.fieldRef || !file.path)
			throw new Error("Missing file projection");
		expect(file.fieldRef.fieldPath).toBe(
			`metadata.annotations['${runtimeConnectionConsumerAnnotation}']`,
		);
		const directory = await mkdtemp(
			join(tmpdir(), "consumer-projection-host-"),
		);
		try {
			const path = join(directory, file.path);
			await writeFile(
				path,
				projection.annotations[runtimeConnectionConsumerAnnotation] ?? "",
			);
			const consumed = await readRuntimeConnectionConsumerProfile(
				path,
				revision,
			);
			expect(consumed).toMatchObject({
				status: "available",
				profile: source().profile,
				configFingerprint: source().approval.configFingerprint,
				source: source().approval.source,
			});
			// The annotation can update while the old PodSpec assertion stays fixed.
			const changed = source();
			changed.approval.source.revision = "r2";
			await writeFile(path, JSON.stringify(changed));
			expect(
				await readRuntimeConnectionConsumerProfile(path, revision),
			).toMatchObject({
				status: "unavailable",
			});
			await writeFile(
				path,
				JSON.stringify({
					...source(),
					approval: { ...source().approval, egressEnforced: false },
				}),
			);
			expect(
				await readRuntimeConnectionConsumerProfile(path, revision),
			).toMatchObject({
				status: "unavailable",
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	it("captures the complete approved source and keeps unconfigured delivery empty", () => {
		const input = source();
		const captured = createRuntimeConnectionConsumerSnapshotV1(
			input.profile,
			input.approval,
		);
		expect(JSON.parse(captured ?? "")).toEqual(input);
		input.profile.consumerId = "another-consumer";
		input.approval.source.revision = "r2";
		expect(JSON.parse(captured ?? "").profile.consumerId).toBe(
			"platform-consumer",
		);
		expect(
			createRuntimeConnectionConsumerSnapshotV1(undefined, undefined),
		).toBeUndefined();
		expect(runtimeConnectionConsumerProjectionV1()).toEqual({
			annotations: {},
			env: [],
			volumeMounts: [],
			volumes: [],
		});
	});
	it("carries an opaque persisted OAuth client binding through the Host projection", async () => {
		const input = source();
		const captured = createRuntimeConnectionConsumerSnapshotV1(
			input.profile,
			input.approval,
			{
				clientId: "opaque/client:id",
				profileFingerprint: input.approval.configFingerprint,
				source: { revision: "r1", ref: "approved-deployment" },
			},
		);
		if (!captured) throw new Error("Missing binding snapshot");
		const projection = runtimeConnectionConsumerProjectionV1(captured);
		const revision = projection.env.find(
			(entry) => entry.name === runtimeConnectionConsumerRevisionEnvironment,
		)?.value;
		const file = projection.volumes[0]?.downwardAPI?.items?.[0];
		if (!revision || !file?.fieldRef || !file.path)
			throw new Error("Missing binding projection");
		const directory = await mkdtemp(join(tmpdir(), "consumer-binding-host-"));
		try {
			const path = join(directory, file.path);
			await writeFile(
				path,
				projection.annotations[runtimeConnectionConsumerAnnotation] ?? "",
			);
			expect(
				await readRuntimeConnectionConsumerProfile(path, revision),
			).toMatchObject({
				status: "available",
				oauthClientId: "opaque/client:id",
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
	it.each([
		[undefined, source().approval],
		[source().profile, undefined],
		[{ ...source().profile, token: "input-sentinel" }, source().approval],
		[source().profile, { ...source().approval, egressEnforced: false }],
		[
			source().profile,
			{ ...source().approval, configFingerprint: "0".repeat(64) },
		],
	])(
		"rejects unavailable or altered approval without exposing input",
		(profile, approval) => {
			expect(
				createRuntimeConnectionConsumerSnapshotV1(profile, approval),
			).toBeNull();
		},
	);
	it("rejects unknown wrapper fields and uses a bounded readonly native projection", () => {
		expect(() =>
			runtimeConnectionConsumerProjectionV1(
				JSON.stringify({ ...source(), token: "sentinel" }),
			),
		).toThrow();
		expect(() =>
			runtimeConnectionConsumerProjectionV1(" ".repeat(8193)),
		).toThrow();
		const projection = runtimeConnectionConsumerProjectionV1(snapshot());
		expect(projection.env).toEqual([
			{
				name: runtimeConnectionConsumerFileEnvironment,
				value: "/var/run/agent-infra/connection-consumer/snapshot.json",
			},
			{
				name: runtimeConnectionConsumerRevisionEnvironment,
				value: JSON.stringify([
					source().approval.configFingerprint,
					"approved-deployment",
					"r1",
				]),
			},
		]);
		expect(projection.volumeMounts[0]?.readOnly).toBe(true);
		expect(projection.volumes[0]?.downwardAPI).toEqual({
			defaultMode: 0o444,
			items: [
				{
					path: "snapshot.json",
					fieldRef: {
						apiVersion: "v1",
						fieldPath: `metadata.annotations['${runtimeConnectionConsumerAnnotation}']`,
					},
				},
			],
		});
	});
	it("projects the protected ACP bridge only for an approved OpenCode installation", () => {
		const revision = createRuntimeConnectionInstallationRevisionV1(
			{ ref: "approved-installation", revision: "r1" },
			snapshot(),
		);
		if (!revision) throw new Error("Missing installation revision");
		const bridge = {
			name: runtimeConnectionAcpMcpBridgeEnvironment,
			value: "verified-v1",
		};
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), revision, {
				driver: "acp",
				templateId: "opencode",
			}).env,
		).toContainEqual(bridge);
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), revision, {
				driver: "acp",
				templateId: "custom-acp",
			}).env,
		).not.toContainEqual(bridge);
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), undefined, {
				driver: "acp",
				templateId: "opencode",
			}).env,
		).not.toContainEqual(bridge);
	});
	it("projects OAuth publication only for an explicitly approved OAuth installation", () => {
		const revision = createRuntimeConnectionInstallationRevisionV1(
			{ ref: "approved-installation", revision: "r1" },
			snapshot(),
		);
		if (!revision) throw new Error("Missing installation revision");
		const publication = {
			name: runtimeConnectionOAuthPublicationEnvironment,
			value: "true",
		};
		expect(
			runtimeConnectionConsumerProjectionV1(
				snapshot(),
				revision,
				undefined,
				true,
			).env,
		).toContainEqual(publication);
		expect(
			runtimeConnectionConsumerProjectionV1(
				snapshot(),
				revision,
				undefined,
				false,
			).env,
		).not.toContainEqual(publication);
	});
	it("observes the approved publication flag and rejects live StatefulSet flag drift", async () => {
		const api = fakeKubernetesApi();
		const desired = workloadDesiredFixture();
		const adapter = createKubernetesRuntimeAdapterV1({
			client: api.client,
			policy: {
				...workloadTestPolicy,
				connectionConsumerSnapshot: snapshot(),
				connectionInstallationRevision: '["approved-supply","r1"]',
				connectionInstallationOAuthPublication: true,
			},
			probe: async () => true,
		});
		const identity = await adapter.apply(desired);
		if (!identity || identity === "pending") throw Error("Missing workload");
		const workload = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			desired.service.name,
		);
		const publication = workload?.spec?.template.spec?.containers[0]?.env?.find(
			(x) => x.name === runtimeConnectionOAuthPublicationEnvironment,
		);
		expect(publication?.value).toBe("true");
		expect(await adapter.observe(desired, identity)).toBe("healthy");
		if (!publication) throw Error("Missing publication flag");
		publication.value = "false";
		if (!workload) throw Error("Missing workload");
		await api.client.replace(workload);
		expect(await adapter.observe(desired, identity)).not.toBe("healthy");
	});

	it("projects each Agent's complete StatefulSet delivery from the default per-Agent policy", async () => {
		const api = fakeKubernetesApi();
		const profile = source();
		const anotherProfile = {
			...profile.profile,
			consumerId: "other-agent-consumer",
		};
		const anotherSnapshot = createRuntimeConnectionConsumerSnapshotV1(
			anotherProfile,
			{
				...profile.approval,
				configFingerprint:
					connectionConsumerProfileFingerprintV1(anotherProfile),
			},
		);
		const adapter = createKubernetesRuntimeAdapterV1({
			client: api.client,
			policy: {
				...workloadTestPolicy,
				connectionConsumerSnapshotsByAgent: {
					"agent-a": snapshot(),
					"agent-b": anotherSnapshot ?? null,
				},
				connectionInstallationRevisionsByAgent: {
					"agent-a": '["supply-a","r1"]',
					"agent-b": '["supply-b","r2"]',
				},
				connectionInstallationOAuthPublicationsByAgent: {
					"agent-a": true,
					"agent-b": false,
				},
			},
			connectionUnconfiguredCurrent: async (agentId) => agentId === "agent-c",
			probe: async () => true,
		});
		for (const agent of ["agent-a", "agent-b"]) {
			const desired = workloadDesiredFixture(1, agent);
			const identity = await adapter.apply(desired);
			if (!identity || identity === "pending") throw Error("Missing workload");
			const workload = await api.client.read<V1StatefulSet>(
				"StatefulSet",
				desired.service.name,
			);
			expect(
				workload?.spec?.template.metadata?.annotations?.[
					runtimeConnectionConsumerAnnotation
				],
			).toBe(agent === "agent-a" ? snapshot() : anotherSnapshot);
			expect(
				workload?.spec?.template.spec?.containers[0]?.volumeMounts?.find(
					(x) => x.name === "connection-consumer",
				)?.readOnly,
			).toBe(true);
			expect(
				workload?.spec?.template.spec?.volumes?.find(
					(x) => x.name === "connection-consumer",
				),
			).toBeDefined();
			expect(
				workload?.spec?.template.spec?.containers[0]?.env?.some(
					(x) => x.name === runtimeConnectionOAuthPublicationEnvironment,
				),
			).toBe(agent === "agent-a");
			expect(await adapter.observe(desired, identity)).toBe("healthy");
		}
		const unconfigured = workloadDesiredFixture(1, "agent-c");
		await adapter.apply(unconfigured);
		const plain = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			unconfigured.service.name,
		);
		expect(
			plain?.spec?.template.metadata?.annotations?.[
				runtimeConnectionConsumerAnnotation
			],
		).toBeUndefined();
	});

	it.each(
		["unconfigured", "manual"].flatMap((route) =>
			[snapshot(), undefined].map((shared) => ({ route, shared })),
		),
	)(
		"starts a $route Host after an empty registration read without borrowing a shared binding ($shared)",
		async ({ route, shared }) => {
			const api = fakeKubernetesApi();
			const adapter = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy: {
					...workloadTestPolicy,
					connectionConsumerSnapshot: shared,
					connectionInstallationRevision:
						shared === undefined ? undefined : '["shared-supply","r1"]',
					connectionConsumerSnapshotsByAgent: {},
					connectionInstallationRevisionsByAgent: {},
				},
				connectionUnconfiguredCurrent: async () => route === "unconfigured",
				connectionManualCurrent: async () => route === "manual",
				probe: async () => true,
			});
			const desired = workloadDesiredFixture();
			const identity = await adapter.apply(desired);
			if (!identity || identity === "pending") throw Error("Missing workload");
			const workload = await api.client.read<V1StatefulSet>(
				"StatefulSet",
				desired.service.name,
			);
			expect(
				workload?.spec?.template.metadata?.annotations?.[
					runtimeConnectionConsumerAnnotation
				],
			).toBeUndefined();
			expect(
				workload?.spec?.template.spec?.containers[0]?.env?.filter((entry) =>
					entry.name.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_"),
				),
			).toEqual([]);
			expect(
				workload?.spec?.template.spec?.volumes?.some(
					(volume) => volume.name === "connection-consumer",
				),
			).toBe(false);
			expect(await adapter.observe(desired, identity)).toBe("healthy");
		},
	);

	it.each(["missing", "selected", "unavailable", "invalid-shared"] as const)(
		"rejects empty maps when the current source is %s before any write",
		async (source) => {
			const api = fakeKubernetesApi();
			const create = vi.spyOn(api.client, "create");
			const replace = vi.spyOn(api.client, "replace");
			const remove = vi.spyOn(api.client, "delete");
			const adapter = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy: {
					...workloadTestPolicy,
					connectionConsumerSnapshot:
						source === "invalid-shared" ? null : undefined,
					connectionInstallationRevision:
						source === "invalid-shared" ? null : undefined,
					connectionConsumerSnapshotsByAgent: {},
					connectionInstallationRevisionsByAgent: {},
				},
				...(source === "missing"
					? {}
					: {
							connectionUnconfiguredCurrent: async () => {
								if (source === "unavailable")
									throw new Error("controlled source unavailable");
								return source === "invalid-shared";
							},
						}),
				probe: async () => true,
			});
			await expect(adapter.apply(workloadDesiredFixture())).rejects.toThrow();
			expect(create).not.toHaveBeenCalled();
			expect(replace).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		},
	);

	it("normally restarts a retained Claude Host into ECI with the same PVC and no Connection registration", async () => {
		const api = fakeKubernetesApi();
		const original = workloadDesiredFixture(1, "agent-a", "internal-only");
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: original.agentId,
			configurationRevision: original.configRevision,
			imageDigest: original.imageDigest,
			driver: "claude",
		});
		const options = {
			client: api.client,
			policy: {
				...workloadTestPolicy,
				runtimeAuth: sessionSandboxRuntimeAuthFixture,
			},
			modelProjection,
			probe: async () => true,
		};
		const initial =
			await createKubernetesRuntimeAdapterV1(options).apply(original);
		if (!initial || initial === "pending") throw Error("Missing original Host");
		const pvc = await api.client.read<V1PersistentVolumeClaim>(
			"PersistentVolumeClaim",
			original.persistentVolume.name,
		);
		const adapter = createKubernetesRuntimeAdapterV1({
			...options,
			policy: {
				...options.policy,
				agentWorkloadPlacement: {
					compute: "eci",
					architecture: "amd64",
					legacyUnplaced: "retain-until-lifecycle",
				},
				connectionConsumerSnapshotsByAgent: {},
				connectionInstallationRevisionsByAgent: {},
			},
			connectionUnconfiguredCurrent: async () => true,
		});
		const restart = {
			...original,
			workloadRevision: 2,
			fence: 2,
			expectedWorkload: {
				state: "present",
				workloadUid: initial.uid,
				workloadGeneration: initial.generation,
			},
		};
		expect(await adapter.apply(restart)).toBe("pending");
		const identity = await adapter.apply(restart);
		if (!identity || identity === "pending") throw Error("Restart incomplete");
		expect(identity.uid).toBe(initial.uid);
		expect(identity.generation).toBeGreaterThan(initial.generation);
		const current = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			original.service.name,
		);
		expect(current?.spec?.template.spec?.nodeSelector).toMatchObject({
			"kubernetes.io/arch": "amd64",
			type: "virtual-kubelet",
		});
		expect(
			current?.spec?.template.spec?.containers[0]?.env?.filter((entry) =>
				entry.name.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_"),
			),
		).toEqual([]);
		expect(
			(
				await api.client.read<V1PersistentVolumeClaim>(
					"PersistentVolumeClaim",
					original.persistentVolume.name,
				)
			)?.metadata?.uid,
		).toBe(pvc?.metadata?.uid);
	});

	it.each<{
		name: string;
		snapshots: Readonly<Record<string, string | null>> | undefined;
		installations: Readonly<Record<string, string | null>> | undefined;
		shared?: string | null;
		publication?: boolean;
	}>([
		{
			name: "explicitly invalid registration",
			snapshots: { "agent-a": null },
			installations: { "agent-a": null },
		},
		{
			name: "missing installation",
			snapshots: { "agent-a": snapshot() },
			installations: {},
		},
		{
			name: "missing Consumer",
			snapshots: {},
			installations: { "agent-a": '["supply-a","r1"]' },
		},
		{
			name: "failed source read",
			snapshots: undefined,
			installations: undefined,
			shared: null,
		},
		{
			name: "only one authoritative source",
			snapshots: {},
			installations: undefined,
		},
		{
			name: "OAuth publication without registration",
			snapshots: {},
			installations: {},
			publication: true,
		},
	])(
		"rejects $name before creating a Host or any Connection material",
		async ({ snapshots, installations, shared, publication }) => {
			const api = fakeKubernetesApi();
			const create = vi.spyOn(api.client, "create");
			const replace = vi.spyOn(api.client, "replace");
			const remove = vi.spyOn(api.client, "delete");
			await expect(async () => {
				const adapter = createKubernetesRuntimeAdapterV1({
					client: api.client,
					policy: {
						...workloadTestPolicy,
						connectionConsumerSnapshot: shared,
						connectionConsumerSnapshotsByAgent: snapshots,
						connectionInstallationRevisionsByAgent: installations,
						connectionInstallationOAuthPublication: publication,
					},
					connectionManualCurrent: async () => true,
					probe: async () => true,
				});
				await adapter.apply(workloadDesiredFixture());
			}).rejects.toThrow();
			expect(create).not.toHaveBeenCalled();
			expect(replace).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		},
	);

	it("preserves an invalid or persistently selected binding and removes only a confirmed unconfigured projection", async () => {
		const api = fakeKubernetesApi();
		const desired = workloadDesiredFixture();
		const configured = {
			...workloadTestPolicy,
			connectionConsumerSnapshotsByAgent: { "agent-a": snapshot() },
			connectionInstallationRevisionsByAgent: {
				"agent-a": '["supply-a","r1"]',
			},
		};
		const create = (policy: typeof workloadTestPolicy, unconfigured = true) =>
			createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy,
				connectionUnconfiguredCurrent: async () => unconfigured,
				probe: async () => true,
			});
		const initial = await create(configured).apply(desired);
		if (!initial || initial === "pending") throw Error("Missing original Host");
		const original = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			desired.service.name,
		);
		expect(
			original?.spec?.template.metadata?.annotations?.[
				runtimeConnectionConsumerAnnotation
			],
		).toBe(snapshot());
		const replace = vi.spyOn(api.client, "replace");
		await expect(
			create({
				...configured,
				connectionConsumerSnapshotsByAgent: { "agent-a": null },
			}).apply(desired),
		).rejects.toThrow();
		expect(replace).not.toHaveBeenCalled();
		await expect(
			create(
				{
					...configured,
					connectionConsumerSnapshotsByAgent: {},
					connectionInstallationRevisionsByAgent: {},
				},
				false,
			).apply({ ...desired, workloadRevision: 2, fence: 2 }),
		).rejects.toThrow();
		expect(replace).not.toHaveBeenCalled();
		expect(
			await api.client.read<V1StatefulSet>("StatefulSet", desired.service.name),
		).toEqual(original);
		const empty = create({
			...configured,
			connectionConsumerSnapshotsByAgent: {},
			connectionInstallationRevisionsByAgent: {},
		});
		const restart = { ...desired, workloadRevision: 2, fence: 2 };
		expect(await empty.apply(restart)).toBe("pending");
		await empty.apply(restart);
		const current = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			desired.service.name,
		);
		expect(current?.metadata?.uid).toBe(initial.uid);
		expect(
			current?.spec?.template.metadata?.annotations?.[
				runtimeConnectionConsumerAnnotation
			],
		).toBeUndefined();
		expect(
			current?.spec?.template.spec?.containers[0]?.env?.some((entry) =>
				entry.name.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_"),
			),
		).toBe(false);
		expect(
			current?.spec?.template.spec?.volumes?.some(
				(volume) => volume.name === "connection-consumer",
			),
		).toBe(false);
		expect(
			current?.spec?.template.spec?.containers[0]?.volumeMounts?.some(
				(mount) => mount.name === "connection-consumer",
			),
		).toBe(false);
	});

	it("requires a complete installation for explicit publication and does not inherit missing per-Agent approval", () => {
		expect(() =>
			runtimeConnectionConsumerProjectionV1(
				snapshot(),
				undefined,
				undefined,
				true,
			),
		).toThrow();
		expect(
			runtimeConnectionInstallationOAuthPublicationForAgentV1(
				true,
				{},
				"other-agent",
			),
		).toBeUndefined();
		expect(
			runtimeConnectionInstallationOAuthPublicationForAgentV1(
				true,
				{ "agent-a": false },
				"agent-a",
			),
		).toBe(false);
	});

	it("projects the protected Pi bridge only for the pinned Pi template", () => {
		const revision = createRuntimeConnectionInstallationRevisionV1(
			{ ref: "approved-installation", revision: "r1" },
			snapshot(),
		);
		if (!revision) throw new Error("Missing installation revision");
		const bridge = {
			name: runtimeConnectionPiMcpBridgeEnvironment,
			value: "verified-v1",
		};
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), revision, {
				driver: "pi",
				templateId: "pi",
			}).env,
		).toContainEqual(bridge);
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), revision, {
				driver: "pi",
				templateId: "other-pi",
			}).env,
		).not.toContainEqual(bridge);
	});
	it("projects through the actual StatefulSet adapter and validates its observed resources", async () => {
		const api = fakeKubernetesApi();
		const desired = workloadDesiredFixture();
		const data = snapshot();
		const adapter = createKubernetesRuntimeAdapterV1({
			client: api.client,
			policy: { ...workloadTestPolicy, connectionConsumerSnapshot: data },
			probe: async () => true,
		});
		const identity = await adapter.apply(desired);
		if (!identity || identity === "pending")
			throw new Error("Missing fixture workload");
		const workload = await api.client.read<V1StatefulSet>(
			"StatefulSet",
			desired.service.name,
		);
		expect(
			workload?.spec?.template.metadata?.annotations?.[
				runtimeConnectionConsumerAnnotation
			],
		).toBe(data);
		expect(workload?.spec?.template.spec?.containers[0]?.env).toContainEqual(
			runtimeConnectionConsumerProjectionV1(data).env[0],
		);
		expect(await adapter.observe(desired, identity)).toBe("healthy");
	});
	it.each(["snapshot", "mount", "file"] as const)(
		"rejects %s drift before readiness",
		async (field) => {
			const api = fakeKubernetesApi();
			const desired = workloadDesiredFixture();
			const probe = vi.fn(async () => true);
			const adapter = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy: {
					...workloadTestPolicy,
					connectionConsumerSnapshot: snapshot(),
				},
				probe,
			});
			const identity = await adapter.apply(desired);
			if (!identity || identity === "pending")
				throw new Error("Missing fixture workload");
			const pod = await api.client.read<V1Pod>(
				"Pod",
				`${desired.service.name}-0`,
			);
			if (!pod?.spec || !pod.metadata) throw new Error("Missing fixture Pod");
			if (field === "snapshot")
				pod.metadata.annotations = {
					[runtimeConnectionConsumerAnnotation]: "{}",
				};
			if (field === "mount") {
				const mount = pod.spec.containers[0]?.volumeMounts?.find(
					(item) => item.name === "connection-consumer",
				);
				if (!mount) throw new Error("Missing fixture mount");
				mount.readOnly = false;
			}
			if (field === "file") {
				const variable = pod.spec.containers[0]?.env?.find(
					(item) => item.name === runtimeConnectionConsumerFileEnvironment,
				);
				if (!variable) throw new Error("Missing fixture env");
				variable.value = "/caller-chosen-file";
			}
			await api.client.replace(pod);
			probe.mockClear();
			expect(await adapter.observe(desired, identity)).not.toBe("healthy");
			expect(probe).not.toHaveBeenCalled();
		},
	);
	it("rejects an Agent environment override before creating resources", async () => {
		const api = fakeKubernetesApi();
		const desired = workloadDesiredFixture();
		const create = vi.spyOn(api.client, "create");
		const adapter = createKubernetesRuntimeAdapterV1({
			client: api.client,
			policy: { ...workloadTestPolicy, connectionConsumerSnapshot: snapshot() },
			probe: async () => true,
		});
		await expect(
			adapter.apply({
				...desired,
				env: {
					...desired.env,
					[runtimeConnectionConsumerFileEnvironment]: "/attacker",
				},
			}),
		).rejects.toThrow();
		expect(create).not.toHaveBeenCalled();
	});
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRuntimeConnectionConsumerProfile } from "../../agent-runtime-host/src/connection-consumer-profile.js";

describe("protected installation supply projection", () => {
	const selected = JSON.stringify(["private-runtime-supply", "delivery-r7"]);
	it("captures a separate immutable nonsecret source with the Host tuple format", () => {
		const input = { ref: "private-runtime-supply", revision: "delivery-r7" };
		const revision = createRuntimeConnectionInstallationRevisionV1(
			input,
			snapshot(),
		);
		input.ref = "mutated";
		expect(revision).toBe(selected);
		expect(
			runtimeConnectionConsumerProjectionV1(snapshot(), revision).env,
		).toContainEqual({
			name: runtimeConnectionInstallationRevisionEnvironment,
			value: selected,
		});
		expect(
			createRuntimeConnectionInstallationRevisionV1(undefined, snapshot()),
		).toBeUndefined();
	});
	it.each([
		null,
		{},
		{ ref: "supply" },
		{ ref: "supply", revision: "" },
		{ ref: "/outside", revision: "r1" },
		{ ref: "supply", revision: "a".repeat(129) },
		{ ref: "supply", revision: "r1", token: "input-sentinel" },
		{ ref: "supply", revision: "r1", path: "/caller" },
		{ ref: "supply", revision: 1 },
	])("keeps invalid supply selected but unavailable (%#)", (input) => {
		expect(
			createRuntimeConnectionInstallationRevisionV1(input, snapshot()),
		).toBeNull();
	});
	it.each([undefined, null])(
		"requires an approved Consumer (%#)",
		(consumer) => {
			expect(
				createRuntimeConnectionInstallationRevisionV1(
					{ ref: "supply", revision: "r1" },
					consumer,
				),
			).toBeNull();
			expect(() =>
				runtimeConnectionConsumerProjectionV1(consumer, selected),
			).toThrow();
		},
	);
	it.each([
		'["supply","r1","extra"]',
		'["supply", "r1"]',
		"[]",
		'"r1"',
		"x".repeat(513),
	])("rejects malformed captured tuples before rendering (%#)", (revision) => {
		expect(() =>
			runtimeConnectionConsumerProjectionV1(snapshot(), revision),
		).toThrow();
	});
	it.each(["ref", "revision", "missing"] as const)(
		"rejects observed Pod supply %s drift before probing",
		async (field) => {
			const api = fakeKubernetesApi();
			const desired = workloadDesiredFixture();
			const probe = vi.fn(async () => true);
			const policy = {
				...workloadTestPolicy,
				connectionConsumerSnapshot: snapshot(),
				connectionInstallationRevision: selected,
			};
			const adapter = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy,
				probe,
			});
			const identity = await adapter.apply(desired);
			if (!identity || identity === "pending")
				throw new Error("Missing fixture workload");
			const workload = await api.client.read<V1StatefulSet>(
				"StatefulSet",
				desired.service.name,
			);
			expect(workload?.spec?.template.spec?.containers[0]?.env).toContainEqual({
				name: runtimeConnectionInstallationRevisionEnvironment,
				value: selected,
			});
			expect(await adapter.observe(desired, identity)).toBe("healthy");
			const pod = await api.client.read<V1Pod>(
				"Pod",
				`${desired.service.name}-0`,
			);
			const container = pod?.spec?.containers[0];
			const variable = container?.env?.find(
				(entry) =>
					entry.name === runtimeConnectionInstallationRevisionEnvironment,
			);
			if (!pod || !container || !variable)
				throw new Error("Missing fixture selector");
			if (field === "missing")
				container.env = container.env?.filter((entry) => entry !== variable);
			else
				variable.value = JSON.stringify(
					field === "ref"
						? ["other-supply", "delivery-r7"]
						: ["private-runtime-supply", "delivery-r8"],
				);
			await api.client.replace(pod);
			probe.mockClear();
			expect(await adapter.observe(desired, identity)).not.toBe("healthy");
			expect(probe).not.toHaveBeenCalled();
			// Original control still checks identity and the retained non-delivery spec.
			const control = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy: { ...policy, connectionInstallationRevision: null },
				connectionConsumerControl: true,
				probe,
			});
			expect(await control.observe(desired, identity)).toBe("healthy");
		},
	);
	it("rejects caller installation env and unavailable supply before any create", async () => {
		for (const unavailable of [false, true]) {
			const api = fakeKubernetesApi();
			const create = vi.spyOn(api.client, "create");
			const adapter = createKubernetesRuntimeAdapterV1({
				client: api.client,
				policy: {
					...workloadTestPolicy,
					connectionConsumerSnapshot: snapshot(),
					connectionInstallationRevision: unavailable ? null : selected,
				},
				probe: async () => true,
			});
			const desired = workloadDesiredFixture();
			await expect(
				adapter.apply(
					unavailable
						? desired
						: {
								...desired,
								env: {
									[runtimeConnectionInstallationRevisionEnvironment]: selected,
								},
							},
				),
			).rejects.toThrow();
			expect(create).not.toHaveBeenCalled();
		}
	});
});

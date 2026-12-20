// Bundled from the exact release's existing pure projectors; executed in an isolated Worker process.
import {
	classifyPlacement,
	type SchedulingNode,
	type SchedulingSpec,
} from "./consumption-scheduling.ts";
import { sessionSandboxReserveDigestV1 } from "@agent-infra/platform-core";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import { validateRuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import { createRequire } from "node:module";
import { planHash as hash } from "./consumption-hash.ts";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	PostgresAgentManagementQueryV1,
	PostgresAgentConfigurationQueryV1,
	openPostgresWorkloadStateReaderV1,
	openPostgresSessionSandboxImageReaderV1,
	openPostgresWorkspaceSnapshotMaterializationReaderV1,
} from "@agent-infra/platform-store";
import { parentWorkloadImageProjectionV1 } from "../../apps/platform-worker/src/parent-workload-image-projection.ts";
import {
	readOnlySessionImageDatabaseUrlV1,
	type projectSessionDemandImagesV1 as NativeSessionProjector,
} from "../../apps/platform-worker/src/session-demand-images.ts";
import {
	createSessionSandboxReserveResourceInputV1,
	type SessionSandboxReserveObservationV1,
} from "../../apps/platform-worker/src/session-reserve-adapter.ts";
import {
	sessionSandboxReserveResourcesV1,
	hasSessionSandboxIdentityV1,
} from "../../apps/platform-worker/src/session-workload-adapter.ts";
import { workloadResourceConfigurationHashV1 } from "../../apps/platform-worker/src/workload-runtime.ts";

import type { projectWorkspaceSnapshotDemandImagesV1 as NativeSnapshotProjector } from "../../apps/platform-worker/src/workspace-snapshot-demand-images.ts";
import type { readPlatformSessionReserveDeploymentV1 } from "../../apps/platform-worker/src/deployment-entry.ts";
import type { ConsumptionRow } from "./consumption-plan.ts";

function ensure(value: unknown, code = "CACHE_NORMAL_ENUMERATION_UNAVAILABLE"): asserts value {
	if (!value) throw new Error(code);
}
type DemandImage = { name: string; image: string; kind: string };
type PodMetadata = Pick<
	NonNullable<NonNullable<Parameters<typeof hasSessionSandboxIdentityV1>[0]>["metadata"]>,
	"namespace" | "labels" | "annotations" | "ownerReferences"
>;
type CatalogRow = {
	id: string;
	runtime_revision: string | number | null;
	revision: string | number | null;
	workload_revision: string | number | null;
	fence: string | number | null;
};
type ReserveRecord = {
	sandbox_id: string;
	session_id: string;
	agent_id: string;
	namespace: string;
	profile_digest: string;
	profile: SessionSandboxReserveObservationV1["profile"];
	status: SessionSandboxReserveObservationV1["status"];
	operations: SessionSandboxReserveObservationV1["operations"];
	expires_at: SessionSandboxReserveObservationV1["expiresAt"];
	created_at: unknown;
	delivery_fence: unknown;
};
type MetadataTransaction = <Row = unknown>(
	strings: TemplateStringsArray,
	...values: unknown[]
) => Promise<Row[]>;
type MetadataStore = {
	begin<Row>(mode: string, query: (transaction: MetadataTransaction) => Promise<Row[]>): Promise<Row[]>;
	end(options: { timeout: number }): Promise<void>;
};
type Resource = {
	kind: string;
	name: string;
	uid: string;
	rv: string;
	metadata: PodMetadata;
	owners?: string[];
	pod: SchedulingSpec & {
		containers: { name: string; image: string }[];
		initContainers?: { name: string; image: string }[];
	};
};
type InventoryRequest = {
	context: { namespace: string; sourceSha: string; configHash: string };
	workerConfigurationHash: string;
	controllers: Resource[];
	livePods?: Resource[];
	nodes: SchedulingNode[];
	sessionPlacement?: { mode: string; evidenceHash: string } | null;
};
type Mark = (stage: string) => void;

function projectionClient(namespace: string) {
	// The native constructor only has a namespace, even if a future version tries a Kubernetes call.
	const unavailable = () => {
		throw new Error("CACHE_NORMAL_RESERVE_PROJECTION_UNAVAILABLE");
	};
	return {
		namespace,
		read: unavailable,
		list: unavailable,
		create: unavailable,
		replace: unavailable,
		delete: unavailable,
	};
}

function pod(images: readonly DemandImage[]) {
	return {
		containers: images.filter((c) => c.kind !== "init").map(({ name, image }) => ({ name, image })),
		initContainers: images.filter((c) => c.kind === "init").map(({ name, image }) => ({ name, image })),
	};
}

async function loadNativeConfiguration(request: InventoryRequest, mark: Mark) {
	mark("CONFIGURATION_FILES");
	const { workerConfigurationHash } = request;
	const deployment = process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE;
	ensure(deployment);
	const moduleUrl = new URL("./configuration.mjs", deployment);
	const configDir = "/var/run/agent-infra/deployment";
	const readFiles = () =>
		Object.fromEntries(
			readdirSync(configDir)
				.filter((n) => !n.startsWith("."))
				.sort()
				.map((name) => [name, readFileSync(join(configDir, name)).toString("base64")]),
		);
	const configFiles = readFiles();
	ensure(
		hash(configFiles) === workerConfigurationHash &&
			readFileSync(fileURLToPath(moduleUrl)).toString("base64") === configFiles["configuration.mjs"],
	);
	mark("CONFIGURATION_IMPORT");
	const configuration = (await import(moduleUrl.href)) as {
		workloadInput: Parameters<typeof NativeSessionProjector>[0]["authorities"][number]["workload"];
		serviceToken: string;
		connectionOAuthProvisioning?: Parameters<
			typeof NativeSessionProjector
		>[0]["authorities"][number]["oauthProvisioning"];
	};
	mark("DEPLOYMENT_IMPORT");
	const native = (await import(deployment)) as {
		readPlatformSessionReserveDeploymentV1: typeof readPlatformSessionReserveDeploymentV1;
	};
	mark("RESERVE_POLICY");
	const reserveDeployment = native.readPlatformSessionReserveDeploymentV1();
	return { configuration, reserveDeployment, currentHash: () => hash(readFiles()) };
}

type LoadConfiguration = (
	request: InventoryRequest,
	mark: Mark,
) => Promise<Awaited<ReturnType<typeof loadNativeConfiguration>> & { storeModulePath?: string }>;

export async function readNormalInventory(
	request: InventoryRequest,
	load: LoadConfiguration = loadNativeConfiguration,
	mark: Mark = () => {},
) {
	mark("ENTRY");
	const {
		context,
		workerConfigurationHash,
		controllers,
		livePods = [],
		nodes,
		sessionPlacement,
	} = request;
	ensure(
		context?.sourceSha && workerConfigurationHash && Array.isArray(controllers) && Array.isArray(nodes),
	);
	mark("DATABASE_URL");
	const databaseUrl = readOnlySessionImageDatabaseUrlV1(process.env.PLATFORM_DATABASE_URL);
	process.env.PLATFORM_DATABASE_URL = databaseUrl;
	const {
		configuration,
		reserveDeployment,
		currentHash,
		storeModulePath = "/app/node_modules/@agent-infra/platform-store/package.json",
	} = await load(request, mark);
	mark("CONFIGURATION_AUTHORITY");
	ensure(reserveDeployment.sourceSha === context.sourceSha && currentHash() === workerConfigurationHash);
	const workload = configuration.workloadInput;
	ensure(
		workload?.policy.namespace === context.namespace &&
			process.env.PLATFORM_WORKER_NAMESPACE === context.namespace,
	);
	// Use the native compiled Session/Snapshot module so its resolver policy WeakMap is the
	// same one the mounted configuration used; a second bundled copy would lose that authority.
	mark("NATIVE_PROJECTORS");
	const deployment = process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE;
	ensure(deployment);
	const nativeDist = dirname(fileURLToPath(deployment));
	const chunks = readdirSync(nativeDist).filter((n) =>
		/^session-demand-images-[A-Za-z0-9_-]+\.mjs$/u.test(n),
	);
	ensure(chunks.length === 1 && chunks[0]);
	const nativeProjection = await import(pathToFileURL(join(nativeDist, chunks[0])).href);
	const projectSessionDemandImagesV1 = Object.values(nativeProjection).find(
		(v) => typeof v === "function" && v.name === "projectSessionDemandImagesV1",
	) as typeof NativeSessionProjector | undefined;
	const projectWorkspaceSnapshotDemandImagesV1 = Object.values(nativeProjection).find(
		(v) => typeof v === "function" && v.name === "projectWorkspaceSnapshotDemandImagesV1",
	) as typeof NativeSnapshotProjector | undefined;
	ensure(projectSessionDemandImagesV1 && projectWorkspaceSnapshotDemandImagesV1);
	mark("STORE_OPEN");
	const options = { databaseUrl };
	// pnpm deploy links the Store package; resolve its own dependency context first.
	const postgres = createRequire(realpathSync(storeModulePath))("postgres");
	const metadata: MetadataStore = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
	const management = new PostgresAgentManagementQueryV1(options);
	const configurations = new PostgresAgentConfigurationQueryV1(options);
	const states = openPostgresWorkloadStateReaderV1(options);
	const sessions = openPostgresSessionSandboxImageReaderV1(options);
	const snapshots = openPostgresWorkspaceSnapshotMaterializationReaderV1(databaseUrl);
	const parentStates = new Map<string, Awaited<ReturnType<typeof states.readCurrentState>>>();
	const consumers: ConsumptionRow[] = [];
	const storeCas: { key: string; hash: string }[] = [];
	const seen = new Set<string>();
	const controllerUids = new Set<string>();
	const podUids = new Set<string>();
	const contextHash = hash(context),
		authorityHash = hash({ workerConfigurationHash, sourceSha: context.sourceSha, contextHash });
	const parentProjections: { kind: string; name: string }[] = [];
	mark("RESOURCE_POLICY");
	const resourceHash = workloadResourceConfigurationHashV1(workload.policy);
	const placement = (spec: SchedulingSpec, metadata: PodMetadata) =>
		classifyPlacement(spec, metadata, nodes);
	const sessionNodePlacement = (
		spec: Omit<SchedulingSpec, "runtimeClassName"> & { runtimeClassName?: string | null },
		metadata: PodMetadata,
	) =>
		sessionPlacement?.mode === "eci" && !spec.runtimeClassName && !spec.nodeName
			? "eci"
			: placement({ ...spec, runtimeClassName: spec.runtimeClassName ?? undefined }, metadata);
	const add = (
		key: string,
		scope: string,
		images: readonly DemandImage[],
		identity: { placement: "eci" | "ecs" | "unknown" },
		cas: unknown,
		evidence: unknown,
	) => {
		ensure(consumers.length < 10000 && !consumers.some((c) => c.key === key));
		const template = pod(images);
		const row = {
			key,
			scope,
			namespace: context.namespace,
			placement: identity.placement,
			sourceSha: context.sourceSha,
			configHash: context.configHash,
			authorityHash,
			casHash: hash(cas),
			templateHash: hash(template),
			pod: template,
			imageAuthorities: Object.fromEntries(
				images.map((i) => [
					i.image,
					{
						kind: scope === "custom" ? "custom" : scope === "snapshot" ? "snapshot" : "retained",
						sourceSha: context.sourceSha,
						configHash: context.configHash,
						evidenceHash: hash(evidence),
					},
				]),
			),
		};
		ensure(row.placement !== "unknown");
		consumers.push(row);
	};
	try {
		mark("CATALOG");
		const catalog = await metadata.begin("isolation level repeatable read read only", async (tx) => {
			await tx`set local statement_timeout = '5000ms'`;
			return tx<CatalogRow>`select a.id, r.runtime_revision, r.revision, m.workload_revision, m.fence
			 from platform.agents a join platform.agent_applications m on m.agent_id=a.id
			 left join platform.agent_configuration_revisions r on r.agent_id=a.id and r.revision=a.current_configuration_revision
			 where m.status in ('creating','available','stopped','creation_failed','disabled') order by a.id limit 10001`;
		});
		ensure(catalog.length <= 10000 && new Set(catalog.map((r) => r.id)).size === catalog.length);
		const current = new Map(catalog.map((r) => [r.id, r]));
		let afterId: string | null | undefined;
		let pages = 0;
		do {
			ensure(++pages <= 1000);
			mark("MANAGEMENT_LIST");
			const page: Awaited<ReturnType<typeof management.listAgents>> = await management.listAgents(
				{ kind: "administrator" },
				{ limit: 100, ...(afterId ? { afterId } : {}) },
			);
			ensure(Array.isArray(page.items) && page.items.length <= 100);
			for (const listed of page.items) {
				const id = listed.agentId;
				ensure(!seen.has(id) && seen.size < 10000);
				seen.add(id);
				mark("MANAGEMENT_GET");
				const agent = await management.getAgent({ kind: "administrator" }, id);
				mark("CONFIGURATION_READ");
				const config = await configurations.read({
					agentId: id,
					actorId: "platform-worker-cache-plan",
					isAdministrator: true,
					organizationIds: [],
					intent: "discover",
				});
				mark("STATE_READ");
				const state = await states.readCurrentState(id);
				parentStates.set(id, state);
				ensure(agent && config.outcome === "found");
				const cas = { management: agent.management, configuration: config.configuration, state };
				storeCas.push({ key: `agent:${id}`, hash: hash(cas) });
				mark("PARENT_CAS");
				const expected = current.get(id);
				ensure(
					expected &&
						state &&
						(state.candidate || state.verified) &&
						Number(expected.runtime_revision) === state.sourceConfigurationRevision &&
						Number(expected.revision) === config.configuration.revision &&
						Number(expected.workload_revision) === state.sourceLifecycleRevision &&
						Number(expected.fence) === state.fence,
				);
				for (const version of ["candidate", "verified"] as const) {
					mark("PARENT_VERSION");
					const value = state?.[version];
					if (!value) continue;
					const desired = value.deployment as
						| {
								agentId?: unknown;
								configRevision?: unknown;
								imageDigest?: unknown;
						  }
						| undefined;
					ensure(
						desired &&
							value.configuration &&
							desired.agentId === id &&
							desired.configRevision === value.configuration.revision &&
							desired.imageDigest === value.configuration.source.imageDigest &&
							(version !== "candidate" ||
								value.configuration.revision === state.sourceConfigurationRevision),
					);
					const source = value.configuration.source;
					ensure(source.kind === "standard" || source.kind === "custom");
					mark("SNAPSHOT_PROJECT");
					const snapshot = await projectWorkspaceSnapshotDemandImagesV1({
						desired,
						contextHash,
						casHash: hash(cas),
						workloadRevision: state.revision,
						fence: state.fence,
						authority: {
							sourceSha: context.sourceSha,
							configurationHash: workerConfigurationHash,
							contextHash,
							resolver: workload.workspaceSnapshotResolver,
						},
						snapshots,
					});
					ensure(snapshot.status !== "UNKNOWN", "CACHE_NORMAL_SNAPSHOT_UNAVAILABLE");
					const policy = { ...workload.policy };

					mark("PARENT_PROJECT");
					const groups = parentWorkloadImageProjectionV1({
						desired,
						sourceKind: source.kind,
						policy,
						modelProjection: value.modelProjection,
						...(snapshot.projection ? { workspaceSnapshotProjection: snapshot.projection() } : {}),
					});
					mark("PARENT_BIND");
					for (const group of groups) {
						const matches = controllers.filter(
							(c) => c.kind === group.resourceKind && c.name === group.resourceName,
						);
						ensure(matches.length <= 1, "CACHE_NORMAL_CONTROLLER_UNAVAILABLE");
						const actual = matches[0];
						const images = pod(group.images);
						parentProjections.push({ kind: group.resourceKind, name: group.resourceName });
						const materialized =
							actual &&
							hash(images) ===
								hash({
									containers: actual.pod.containers,
									initContainers: actual.pod.initContainers ?? [],
								});
						if (materialized) controllerUids.add(actual.uid);
						// Pure parent constructors in this frozen App have ordinary-node scheduling;
						// a projected version is not an observation of the current controller.
						add(
							`parent:${id}:${version}:${group.resourceName}`,
							source.kind === "custom" ? "custom" : "retained",
							group.images,
							{ placement: materialized ? placement(actual.pod, actual.metadata) : placement({}, {}) },
							{
								cas,
								version,
								resourceKind: group.resourceKind,
								resourceName: group.resourceName,
								...(materialized ? { uid: actual.uid, rv: actual.rv } : {}),
							},
							{ desired, snapshot: snapshot.provenance },
						);
					}
				}
			}
			ensure(page.nextAfterId === null || (page.items.length && page.nextAfterId !== afterId));
			afterId = page.nextAfterId;
		} while (afterId !== null);
		mark("CATALOG_COVERAGE");
		for (const actual of controllers.filter((c) =>
			parentProjections.some((p) => p.kind === c.kind && p.name === c.name),
		))
			ensure(controllerUids.has(actual.uid), "CACHE_NORMAL_CONTROLLER_TEMPLATE_UNBOUND");
		ensure(seen.size === current.size && [...current.keys()].every((id) => seen.has(id)));
		mark("SESSION_READ");
		const allocations = await sessions.read(context.namespace);
		ensure(allocations.enumerationComplete);
		mark("SESSION_BINDINGS");
		const bindings = allocations.items.flatMap((item) =>
			item.workerProjectionInputs().map((i) => ({
				casHash: item.metadata.casHash,
				inputHash: i.inputHash,
				authorityId: "worker-deployment",
			})),
		);
		mark("SESSION_PROJECT");
		const projected = await projectSessionDemandImagesV1({
			readback: allocations,
			contextHash,
			authorities: [
				{
					id: "worker-deployment",
					sourceSha: context.sourceSha,
					configurationHash: workerConfigurationHash,
					contextHash,
					workload,
					serviceToken: configuration.serviceToken,
					oauthProvisioning: configuration.connectionOAuthProvisioning,
				},
			],
			bindings,
			snapshots,
		});
		mark("SESSION_BIND");
		for (const row of projected.rows) {
			ensure(!row.missing?.length && row.groups.length);
			storeCas.push({ key: `session:${row.binding.sandboxId}`, hash: row.casHash });
			for (const group of row.groups) {
				ensure(
					group.status === "PROJECTED_IMAGES" && !group.missing.length && group.podIdentity,
					"CACHE_NORMAL_SESSION_UNAVAILABLE",
				);
				const item = allocations.items.find(
					(i) => i.metadata.binding.sandboxId === row.binding.sandboxId,
				);
				ensure(item);
				const input = item.workerProjectionInputs().find((i) => i.inputHash === group.inputHash);
				ensure(input);
				const matching = livePods.filter(
					(r) =>
						hasSessionSandboxIdentityV1({ kind: "Pod", metadata: r.metadata }, input.binding) &&
						r.metadata.annotations?.["agent-infra.agora.io/fence"] === String(input.resourceFence),
				);
				for (const current of matching) {
					ensure(
						hash(pod(group.images)) ===
							hash({
								containers: current.pod.containers,
								initContainers: current.pod.initContainers ?? [],
							}),
					);
					podUids.add(current.uid);
					storeCas.push({ key: `pod:${current.uid}`, hash: hash({ uid: current.uid, rv: current.rv }) });
					add(
						`live-session:${current.uid}`,
						"session",
						group.images,
						{ placement: placement(current.pod, current.metadata) },
						{ row, uid: current.uid, rv: current.rv },
						group.workerConfigurationAuthority,
					);
				}
				add(
					`session:${row.binding.sandboxId}:${group.inputHash}`,
					"session",
					group.images,
					{ placement: sessionNodePlacement(group.podIdentity, {}) },
					row,
					group.workerConfigurationAuthority,
				);
			}
		}
		const reservePolicy = reserveDeployment.configuration;
		// The normal store's inspect() takes FOR SHARE locks. For image inventory, read the same
		// immutable reserve facts in a read-only MVCC snapshot; never claim eligibility or a lease.
		mark("RESERVE_READ");
		const reserveRows = await metadata.begin("isolation level repeatable read read only", async (tx) => {
			await tx`set local statement_timeout = '5000ms'`;
			return tx<ReserveRecord>`select sandbox_id,session_id,agent_id,namespace,profile_digest,profile,status,operations,expires_at,created_at,delivery_fence
			 from platform.session_sandbox_reserves where namespace=${context.namespace} and status<>'claimed' and retired_at is null order by sandbox_id limit 10001`;
		});
		ensure(reserveRows.length <= 10000 && (reserveRows.length === 0 || reservePolicy));
		mark("RESERVE_SOURCE");
		for (const stored of reserveRows) {
			// Expiry refresh is not an image input or a claimability assertion; preserve identity/write fences.
			const { expires_at: expiry, ...reserveCas } = stored;
			ensure(
				stored.profile?.schemaVersion === 1 &&
					stored.profile.agentId === stored.agent_id &&
					stored.profile.digest === stored.profile_digest,
			);
			const state = parentStates.get(stored.agent_id);
			ensure(state);
			const candidates = [state.candidate, state.verified]
				.filter((v) => v !== null)
				.filter((v) => v.modelProjection && v.configuration.source.kind === "standard")
				.map((v) => ({
					...v,
					deployment: validateAgentWorkloadDesiredV1(v.deployment),
					modelProjection: validateRuntimeModelProjectionV4(v.modelProjection, v.configuration),
				}))
				.filter(
					(v) =>
						sessionSandboxReserveDigestV1(v.deployment) === stored.profile.deploymentDigest &&
						sessionSandboxReserveDigestV1(v.modelProjection) === stored.profile.modelProjectionDigest,
				);
			const source = candidates[0];
			ensure(source, "CACHE_NORMAL_RESERVE_SOURCE_UNAVAILABLE");
			const row: SessionSandboxReserveObservationV1 = {
				sandboxId: stored.sandbox_id,
				sessionId: stored.session_id,
				agentId: stored.agent_id,
				generation: 1,
				resourceFence: 1,
				status: stored.status,
				profile: stored.profile,
				operations: stored.operations,
				expiresAt: stored.expires_at,
				deployment: source.deployment,
				modelProjection: source.modelProjection,
			};
			ensure(row.profile.policy.resourceConfigurationHash === resourceHash);
			mark("RESERVE_PROJECT");
			let input;
			try {
				input = createSessionSandboxReserveResourceInputV1(
					{
						workload: { ...workload, client: projectionClient(context.namespace) },
						serviceToken: configuration.serviceToken,
					},
					row,
				);
			} catch {
				throw new Error("CACHE_NORMAL_RESERVE_PROJECTION_UNAVAILABLE");
			}
			const resources = sessionSandboxReserveResourcesV1(input);
			const resource = resources.length === 6 ? resources[5] : resources[4];
			const observedMetadata = resource.metadata;
			ensure(resource.kind === "Pod" && resource.spec && observedMetadata);
			const images = [
				...resource.spec.containers.map((c, i) => ({
					name: c.name,
					image: c.image ?? "",
					kind: i ? "sidecar" : "main",
				})),
				...(resource.spec.initContainers ?? []).map((c) => ({
					name: c.name,
					image: c.image ?? "",
					kind: "init",
				})),
			];
			ensure(images.every((container) => container.image));
			mark("RESERVE_BIND");
			const matches = livePods.filter((r) => r.name === observedMetadata.name);
			for (const current of matches) {
				ensure(
					hash(pod(images)) ===
						hash({
							containers: current.pod.containers,
							initContainers: current.pod.initContainers ?? [],
						}),
				);
				const original = stored.operations.filter(
					(o) =>
						o.kind === "Pod" &&
						o.operation === "create" &&
						o.status === "confirmed" &&
						o.writeCompletion === "response",
				);
				const created = original[0]?.resource;
				ensure(
					original.length === 1 &&
						created?.kind === "Pod" &&
						created.uid === current.uid &&
						created.name === current.name &&
						created.namespace === context.namespace,
					"CACHE_RESERVE_UID_UNBOUND",
				);
				ensure(
					current.metadata.namespace === context.namespace &&
						hasSessionSandboxIdentityV1(
							{ kind: "Pod", metadata: current.metadata },
							{
								agentId: row.agentId,
								sessionId: row.sessionId,
								sandboxId: row.sandboxId,
								generation: 1,
							},
						) &&
						current.metadata.annotations?.["agent-infra.agora.io/fence"] === "1" &&
						Object.entries(observedMetadata.labels ?? {}).every(
							([k, v]) => current.metadata.labels?.[k] === v,
						) &&
						hash(current.metadata.ownerReferences ?? []) ===
							hash(observedMetadata.ownerReferences ?? []) &&
						!(current.owners ?? []).length,
					"CACHE_RESERVE_IDENTITY_MISMATCH",
				);
				podUids.add(current.uid);
				storeCas.push({ key: `pod:${current.uid}`, hash: hash({ uid: current.uid, rv: current.rv }) });
				add(
					`live-reserve:${current.uid}`,
					"reserve",
					images,
					{ placement: placement(current.pod, current.metadata) },
					{ reserveCas, uid: current.uid, rv: current.rv },
					{ profile: row.profile },
				);
			}
			add(
				`reserve:${row.sandboxId}`,
				"reserve",
				images,
				{ placement: sessionNodePlacement(resource.spec, observedMetadata) },
				{ reserveCas, state },
				{ profile: row.profile, sourceSha: context.sourceSha },
			);
			storeCas.push({ key: `reserve:${row.sandboxId}`, hash: hash(reserveCas) });
		}
		mark("FINAL_CONFIGURATION");
		ensure(currentHash() === workerConfigurationHash);
		mark("RESULT");
		const scope = ["session", "custom", "snapshot", "reserve", "retained"].map((kind) => {
			const enabled =
				kind === "snapshot"
					? workload.workspaceSnapshotResolver !== undefined
					: kind === "reserve"
						? reservePolicy?.enabled === true
						: true;
			const count = consumers.filter((c) => c.scope === kind).length;
			return {
				kind,
				status: !enabled && count === 0 ? "disabled" : "enumerated",
				enabled,
				consumerCount: count,
				evidenceHash: hash({ kind, storeCas, authorityHash, enabled, reservePolicy }),
			};
		});
		return {
			kind: "normal-consumption-inventory-v1",
			status: "complete",
			enumerationComplete: true,
			truncated: false,
			context,
			workerConfigurationHash,
			coverage: { controllerUids: [...controllerUids].sort(), podUids: [...podUids].sort() },
			consumers: consumers.sort((a, b) => a.key.localeCompare(b.key)),
			scope,
			storeCas: storeCas.sort((a, b) => a.key.localeCompare(b.key)),
		};
	} finally {
		await Promise.allSettled([
			management.close(),
			configurations.close(),
			states.close(),
			sessions.close(),
			snapshots.close(),
			metadata.end({ timeout: 5 }),
		]);
	}
}

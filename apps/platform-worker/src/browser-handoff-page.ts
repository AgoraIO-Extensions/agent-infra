import { isDeepStrictEqual } from "node:util";
import {
	type BrowserHandoffPageDispatchV1,
	BrowserHandoffPageResponseV1Schema,
	RuntimeBrowserHandoffRuntimeSnapshotV1Schema,
} from "@agent-infra/contracts/runtime";
import { resolveCurrentTaskUserV1 } from "@agent-infra/identity";
import {
	isPlatformConversationChannelCurrentV1,
	isTaskAuthorizationCurrentV1,
} from "@agent-infra/platform-core";
import type {
	NativeMetadataRuntimeTargetScopeRequestV1,
	PostgresConversationQueryV1,
	PostgresTaskAuthorizationStoreV1,
} from "@agent-infra/platform-store";
import type { ConversationRuntimeOptionsV2 } from "./conversation-runtime.js";
import { createWorkerRuntimeGrantSignerV2 } from "./runtime-grant-signer.js";
import { createWorkerRuntimeHostClientV3 } from "./runtime-host-client.js";

async function readTogether<const Reads extends readonly unknown[]>(
	reads: Reads,
) {
	try {
		return await Promise.all(reads);
	} catch (error) {
		// Keep directory reads in the HTTP handler's lifetime even if a sibling fails.
		await Promise.allSettled(reads);
		throw error;
	}
}

export function createBrowserHandoffPageReader(options: {
	query: Pick<
		PostgresConversationQueryV1,
		"readBrowserHandoffPageBinding" | "readNativeMetadataRuntimeTargetScopeV1"
	>;
	authorizations: Pick<PostgresTaskAuthorizationStoreV1, "readExecution">;
	sandboxPolicy: NativeMetadataRuntimeTargetScopeRequestV1["sandboxPolicy"];
	directory: ConversationRuntimeOptionsV2["directory"];
	resolveRuntimeHost: ConversationRuntimeOptionsV2["resolveRuntimeHost"];
	holdCandidateDecision?: ConversationRuntimeOptionsV2["holdCandidateDecision"];
	signing: ConversationRuntimeOptionsV2["signing"];
	fetch?: typeof fetch;
}) {
	const sign = createWorkerRuntimeGrantSignerV2(options.signing);
	return async (input: BrowserHandoffPageDispatchV1, signal: AbortSignal) => {
		const scope = {
			actorId: input.actorId,
			channelId: "web",
			principal: { kind: "user" as const, id: input.actorId },
		};
		const readBinding = () =>
			options.query.readBrowserHandoffPageBinding(input);
		const readTarget = () =>
			options.query.readNativeMetadataRuntimeTargetScopeV1({
				scope,
				agentId: input.agentId,
				conversationId: input.conversationId,
				executionId: input.executionId,
				sandboxPolicy: options.sandboxPolicy,
				signal,
			});
		const readAuthority = async () => {
			const [record, user] = await readTogether([
				options.authorizations.readExecution(input.executionId),
				resolveCurrentTaskUserV1(options.directory, input.actorId),
			]);
			signal.throwIfAborted();
			if (
				!record ||
				!user ||
				record.revokedAt ||
				user.accountStatus !== "active" ||
				record.boundary.principal.kind !== "user" ||
				record.boundary.principal.id !== input.actorId ||
				record.boundary.agentId !== input.agentId ||
				record.boundary.channelId !== "web" ||
				record.agent.desiredState !== "running" ||
				record.agent.status !== "available" ||
				!isPlatformConversationChannelCurrentV1(record) ||
				!isTaskAuthorizationCurrentV1({
					boundary: record.boundary,
					user,
					agent: record.agent,
				})
			)
				return undefined;
			return record;
		};
		const [current, target, authority] = await readTogether([
			readBinding(),
			readTarget(),
			readAuthority(),
		]);
		if (
			!current ||
			!authority ||
			!target?.sandboxResource ||
			current.hostSessionRef !== target.originalHostScopeRef ||
			current.authorizationRevision !== target.authorizationRevision ||
			current.authorizationRevision !==
				authority.boundary.agentAuthorizationRevision ||
			current.authorizationRecordId !== authority.authorizationRecordId ||
			current.event.binding.sessionGeneration !== target.sessionGeneration ||
			current.event.binding.resourceFence !==
				target.sandboxResource.resourceFence
		)
			return undefined;

		const { binding, type: _type, ...record } = current.event;
		if (
			record.handoffId !== input.handoffId ||
			(record.operatorId !== undefined && record.operatorId !== input.actorId)
		)
			return undefined;
		const canQueryHost = (event: typeof record) =>
			event.handoffId === input.handoffId &&
			((event.status === "requested" && event.operatorId === undefined) ||
				(event.status === "active" && event.operatorId === input.actorId));
		if (!canQueryHost(record) || !current.controlRecordId) {
			if (input.command.kind !== "view" || record.status === "active")
				return undefined;
			return BrowserHandoffPageResponseV1Schema.parse({ record });
		}
		const live = await options.resolveRuntimeHost({
			agentId: input.agentId,
			conversationId: input.conversationId,
			actorId: input.actorId,
			channelId: "web",
			principal: scope.principal,
			sessionGeneration: target.sessionGeneration,
			deliveryFence: current.deliveryFence,
			purpose: "control",
			command: "browser.handoff",
			workload: target.workloadState,
			sandboxResource: target.sandboxResource,
			...(target.registeredRuntime
				? { registeredRuntime: target.registeredRuntime }
				: {}),
			requireSandboxObservation: true,
			signal,
		});
		if (live.workerId !== options.signing.workerId) return undefined;
		const stillAuthorized = async () => {
			const [latest, remaining] = await readTogether([
				readBinding(),
				readAuthority(),
			]);
			return (
				latest &&
				remaining &&
				latest.controlRecordId === current.controlRecordId &&
				latest.authorizationRecordId === current.authorizationRecordId &&
				latest.authorizationRecordId === remaining.authorizationRecordId &&
				latest.hostSessionRef === current.hostSessionRef &&
				latest.deliveryFence === current.deliveryFence &&
				latest.authorizationRevision === current.authorizationRevision &&
				latest.authorizationRevision ===
					remaining.boundary.agentAuthorizationRevision &&
				canQueryHost(latest.event) &&
				isDeepStrictEqual(latest.event.binding, binding) &&
				(input.command.kind === "view" ||
					Date.parse(latest.event.expiresAt) > Date.now())
			);
		};
		if (!(await stillAuthorized())) return undefined;

		const runtime = RuntimeBrowserHandoffRuntimeSnapshotV1Schema.parse({
			browserAlive: true,
			authorized: true,
			subjectId: binding.subjectId,
			agentId: binding.agentId,
			conversationId: binding.conversationId,
			executionId: binding.executionId,
			sessionGeneration: binding.sessionGeneration,
			resourceFence: binding.resourceFence,
			workloadRevision: binding.workloadRevision,
			imageDigest: binding.imageDigest,
			capabilityVersion: binding.capabilityVersion,
			pageRevision: binding.pageRevision,
		});
		const wire = {
			schemaVersion: 3 as const,
			requestId: input.requestId,
			traceId: input.traceId,
			principal: scope.principal,
			channelId: "web",
			agentId: input.agentId,
			conversationId: input.conversationId,
			executionId: input.executionId,
			turnId: current.turnId,
			sessionGeneration: binding.sessionGeneration,
			hostSessionRef: current.hostSessionRef,
			operation: {
				kind: "execution" as const,
				id: input.executionId,
				deliveryFence: current.deliveryFence,
				executionDeliveryFence: current.deliveryFence,
			},
			handoff: {
				kind: "page" as const,
				handoffId: input.handoffId,
				operatorId: input.actorId,
				runtime,
				command: input.command,
			},
		};
		const release =
			input.command.kind === "view"
				? undefined
				: await options.holdCandidateDecision?.({
						agentId: input.agentId,
						actorId: input.actorId,
						principalKind: "user",
						operation: "browser.handoff.page",
						session: target.sandboxResource ?? undefined,
					});
		try {
			release?.assertCurrent();
		} catch (error) {
			await release?.();
			throw error;
		}
		const grant = sign(
			wire,
			{
				purpose: "control",
				reason: "browser_handoff",
				controlRecordId: current.controlRecordId,
			},
			"browser.handoff",
		);
		let sent = false;
		const result = await createWorkerRuntimeHostClientV3({
			...live,
			fetch: release
				? (request, init) => {
						release.assertCurrent();
						sent = true;
						return (options.fetch ?? fetch)(request, init);
					}
				: options.fetch,
		})
			.browserHandoff({ ...wire, grant }, signal)
			.catch(async (error: unknown) => {
				if (!sent) await release?.().catch(() => {});
				throw error;
			});
		await release?.().catch(() => {});
		if (
			result.hostSessionRef !== wire.hostSessionRef ||
			result.executionId !== input.executionId ||
			result.record?.handoffId !== input.handoffId ||
			(result.record.operatorId !== undefined &&
				result.record.operatorId !== input.actorId)
		)
			return undefined;
		if (
			(result.record.status === "active" &&
				(result.record.operatorId !== input.actorId ||
					Date.parse(record.expiresAt) <= Date.now() ||
					Date.parse(result.record.expiresAt) <= Date.now())) ||
			(result.view &&
				(result.record.status !== "active" || !(await stillAuthorized())))
		)
			return undefined;
		return BrowserHandoffPageResponseV1Schema.parse({
			record: result.record,
			...(result.view ? { view: result.view } : {}),
		});
	};
}

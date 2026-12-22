import { randomBytes, randomUUID } from "node:crypto";
import { resolveApprovedConnectionSystemAccessV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	type ConnectionInstallCommandResponseV1,
	type ConnectionInstallConfirmBindingReadbackResponseV1,
	type ConnectionInstallConfirmExchangeResponseV1,
	type ConnectionRegistrationTemplateV1,
	connectionHostDeploymentIdentityV1,
	connectionManualConfirmContractV1,
	type RuntimeOAuthAuthorizedRequestV1,
	type RuntimeOAuthResponseV1,
} from "@agent-infra/contracts/runtime";
import {
	buildConnectionRegistrationTemplateV1,
	connectionInstallCommandDigestV1,
	connectionInstallFirstBeginBodyDigestV1,
	connectionInstallRequestDigestV1,
} from "@agent-infra/contracts/runtime/connection-install-node";
import { connectionServiceCredentialSecretNameV1 } from "@agent-infra/platform-core";
import type {
	ConnectionManualInstallationClaimV1,
	PostgresConnectionManualInstallationStoreV1,
} from "@agent-infra/platform-store";
import type { SecretKeyringDecryptorV1 } from "@agent-infra/secret-store/worker";
import type { ConnectionInstallHostClientV1 } from "./connection-install-host-client.js";
import type { CandidateDecisionHoldV1 } from "./conversation-runtime.js";

type CandidateReceiver = Extract<
	NonNullable<ConnectionManualInstallationClaimV1["receiver"]>,
	{ kind: "p3-stdio" }
>;

type DeliveryPhase = "supply" | "prepare" | "begin" | "confirm";
type CandidateDelivery = {
	readonly hold: CandidateDecisionHoldV1;
	readonly commandId: string;
	readonly authorizationId: string;
	readonly validUntil: number;
	phase?: DeliveryPhase;
};

type ExchangeInput = Parameters<
	ConnectionInstallHostClientV1["confirmExchange"]
>[0];

type Store = Pick<
	PostgresConnectionManualInstallationStoreV1,
	| "listPending"
	| "claim"
	| "rejectUndelivered"
	| "fixSupply"
	| "settleSupply"
	| "recoverSupply"
	| "commitDelivery"
	| "settleRegistration"
	| "settleRevoke"
	| "firstBeginContext"
	| "settleBegin"
	| "openConfirmPhase"
	| "commitConfirmPin"
	| "settleConfirmPhase"
	| "commitPermit"
	| "endConfirmWithoutPermit"
>;

export interface ConnectionManualInstallationDrainOptionsV1 {
	readonly store: Store;
	/** Worker-only ADR 0002 keyring; decrypts only while materializing the Host supply. */
	readonly decryptor: SecretKeyringDecryptorV1;
	readonly host: ConnectionInstallHostClientV1;
	/** Approved one-time system access and fixed EP-1060 client name (§13.5.7). */
	readonly systemAccess: unknown;
	readonly approval: unknown;
	readonly clientName: string;
	/** Session Sandbox namespace and install listener port from the Worker policy. */
	readonly namespace: string;
	readonly receiverPort: number;
	/** Runtime grant signing Worker id; also names the deployment identity. */
	readonly deploymentWorkerId: string;
	/** Original outbox claim owner of this Worker process. */
	readonly attemptOwner: string;
	/** Candidate selection and registration belong to this Worker's deployment. */
	readonly candidateAgentId?: string;
	readonly holdCandidateDecision?: (
		claim: ConnectionManualInstallationClaimV1,
		receiver: CandidateReceiver,
	) => Promise<CandidateDecisionHoldV1>;
}

function credentialRecordMatches(
	ciphertext: unknown,
	binding: { agentId: string; ownerId: string; associationRevision: number },
) {
	if (!ciphertext || typeof ciphertext !== "object") return false;
	const record = ciphertext as Record<string, unknown>;
	return (
		record.ownerType === "platform" &&
		record.agentId === binding.agentId &&
		record.ownerId === binding.ownerId &&
		record.name === connectionServiceCredentialSecretNameV1 &&
		record.secretVersion === binding.associationRevision &&
		record.configRevision === binding.associationRevision &&
		record.secretId ===
			`${connectionServiceCredentialSecretNameV1}:${binding.agentId}:${binding.associationRevision}`
	);
}

/**
 * Drains the manual EP-1060 install commands of live Sessions
 * (§13.5.5–§13.5.7), inside the existing installation tick. Every command is a
 * persisted `sending` attempt before any byte is sent; any failure after that
 * is recorded unknown and never retried, replayed or moved to another claim.
 */
export function createConnectionManualInstallationDrainV1(
	options: ConnectionManualInstallationDrainOptionsV1,
) {
	const access = resolveApprovedConnectionSystemAccessV1(
		structuredClone(options.systemAccess),
		structuredClone(options.approval),
	);
	if (
		access.status !== "available" ||
		!Number.isSafeInteger(options.receiverPort) ||
		options.receiverPort < 1024 ||
		options.receiverPort > 65_535 ||
		!options.attemptOwner
	)
		throw new Error("CONNECTION_MANUAL_INSTALLATION_UNAVAILABLE");
	const deploymentIdentity = connectionHostDeploymentIdentityV1({
		namespace: options.namespace,
		workerId: options.deploymentWorkerId,
	});
	const { store, host } = options;
	const owner = options.attemptOwner;
	// The coordinator keeps the original registration if its process is lost.
	// A recovery response can only release this process's own handoff.
	const uncertain = new Map<string, CandidateDelivery>();

	function canSend(
		decision: CandidateDelivery | undefined,
		signal: AbortSignal,
	) {
		if (!decision) return true;
		try {
			signal.throwIfAborted();
			decision.hold.assertCurrent();
			return true;
		} catch {
			return false;
		}
	}

	function sending(
		decision: CandidateDelivery | undefined,
		phase: DeliveryPhase,
	) {
		if (!decision) return;
		decision.phase = phase;
		uncertain.set(decision.authorizationId, decision);
	}

	function delivered(decision: CandidateDelivery | undefined) {
		if (!decision) return;
		decision.phase = undefined;
		if (uncertain.get(decision.authorizationId) === decision)
			uncertain.delete(decision.authorizationId);
	}

	async function releaseRecovered(
		authorizationId: string,
		phase: DeliveryPhase,
		commandId?: string,
	) {
		const decision = uncertain.get(authorizationId);
		if (
			decision?.phase !== phase ||
			(commandId && decision.commandId !== commandId)
		)
			return;
		await decision.hold();
		delivered(decision);
	}

	async function acquireCandidate(claim: ConnectionManualInstallationClaimV1) {
		const receiver = claim.receiver;
		if (receiver?.kind === "p3-stdio") {
			if (
				options.namespace !== "agent-infra-preview-p3" ||
				receiver.candidate.validUntil <= Date.now() ||
				!options.holdCandidateDecision
			)
				throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			return options.holdCandidateDecision(claim, receiver);
		}
		if (
			receiver?.kind === "denied" ||
			(receiver?.kind === "other-candidate" &&
				options.namespace === "agent-infra-preview-p3") ||
			(receiver?.kind !== "ordinary" &&
				claim.authorization.reference.agentId === options.candidateAgentId)
		)
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		return undefined;
	}

	async function rejectBeforeDispatch(
		claim: ConnectionManualInstallationClaimV1,
		kind: "prepare" | "begin" | "confirm",
	) {
		const { commandId, attemptId } = claim.command;
		const attempt = {
			commandId,
			attemptId,
			attemptOwner: owner,
			authorizationId: claim.authorization.authorizationId,
		};
		if (kind === "prepare")
			return store.settleRegistration({
				...attempt,
				command: kind,
				response: { schemaVersion: 1, commandId, outcome: "rejected" },
			});
		return store.rejectUndelivered({ ...attempt, command: kind });
	}

	/** One delivery. Losing confirmation is a separate recovery state. */
	async function supply(
		claimed: ConnectionManualInstallationClaimV1,
		template: ConnectionRegistrationTemplateV1,
		registrationKey: string,
		supplyAttemptId: string,
		signal: AbortSignal,
		decision?: CandidateDelivery,
	): Promise<"confirmed" | "unknown" | "not_sent"> {
		const attempt = {
			commandId: claimed.command.commandId,
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
		};
		const fixed = await store.fixSupply({
			...attempt,
			command: "prepare",
			template,
			registrationKey,
			supplyAttemptId,
		});
		if (
			!fixed ||
			!credentialRecordMatches(fixed.ciphertext, fixed.binding) ||
			!canSend(decision, signal)
		)
			return "not_sent";
		let credential: Uint8Array | undefined;
		let deliveryStarted = false;
		let acknowledged = false;
		try {
			const decrypted = await options.decryptor.decrypt({
				encryptedRecord: fixed.ciphertext,
				traceId: randomUUID(),
			});
			if (decrypted.outcome !== "decrypted") return "not_sent";
			credential = decrypted.plaintext;
			if (!canSend(decision, signal)) return "not_sent";
			const { runtimeOrigin: _origin, ...target } = template.target;
			deliveryStarted = true;
			sending(decision, "supply");
			await host.supply(
				{ template, attemptId: supplyAttemptId, credential, target },
				signal,
			);
			acknowledged = true;
		} catch {
			acknowledged = false;
			// Fixed code only: the cause may quote TLS, request or credential data.
			console.warn(
				JSON.stringify({
					service: "platform-worker",
					code: "CONNECTION_MANUAL_SUPPLY_FAILED",
				}),
			);
		} finally {
			credential?.fill(0);
		}
		if (!deliveryStarted) return "not_sent";
		const settled = await store.settleSupply({
			...attempt,
			command: "prepare",
			authorizationId: claimed.authorization.authorizationId,
			supplyAttemptId,
			outcome: acknowledged ? "confirmed" : "unknown",
		});
		if (!settled || !acknowledged) return "unknown";
		delivered(decision);
		return "confirmed";
	}

	async function prepare(
		claimed: ConnectionManualInstallationClaimV1,
		signal: AbortSignal,
		decision?: CandidateDelivery,
	) {
		const attempt = {
			commandId: claimed.command.commandId,
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
		};
		const { current, authorization } = claimed;
		const registrationKey =
			claimed.installation.registrationKey ??
			`mi-${randomBytes(32).toString("base64url")}`;
		const supplyAttemptId =
			claimed.installation.supplyAttemptId ?? randomUUID();
		const template =
			claimed.installation.template ??
			buildConnectionRegistrationTemplateV1({
				access: access as Extract<typeof access, { status: "available" }>,
				clientName: options.clientName,
				principal: authorization.principal,
				reference: authorization.reference,
				authorizationId: authorization.authorizationId,
				confirmationRevision: authorization.confirmationRevision,
				expiresAt: authorization.expiresAt,
				association: current.preparation.association,
				claim: current.claim,
				target: {
					deploymentIdentity,
					hostRef: current.preparation.hostRef,
					sandboxId: current.preparation.sandboxId,
					podUid: current.preparation.podUid,
					sessionGeneration: current.preparation.sessionGeneration,
					resourceFence: current.preparation.resourceFence,
					runtimeOrigin: `https://${current.preparation.resourceName}.${options.namespace}.svc:${options.receiverPort}/`,
				},
				registrationKey,
			});
		const rejected = () =>
			store.settleRegistration({
				...attempt,
				command: "prepare",
				authorizationId: authorization.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "rejected",
					commandId: attempt.commandId,
				},
			});
		if (claimed.installation.supplyState === "pending") {
			const supplied = await supply(
				claimed,
				template,
				registrationKey,
				supplyAttemptId,
				signal,
				decision,
			);
			if (supplied === "unknown") return;
			if (supplied !== "confirmed") return rejected();
		} else if (
			claimed.installation.supplyState !== "confirmed" ||
			!claimed.installation.template ||
			!claimed.installation.registrationKey ||
			!claimed.installation.supplyAttemptId
		)
			return rejected();
		const deliveryDigest = connectionInstallCommandDigestV1({
			schemaVersion: 1,
			command: "prepare",
			...attempt,
			template,
			supplyAttemptId,
			registrationKey,
		});
		if (
			!canSend(decision, signal) ||
			!(await store.commitDelivery({
				...attempt,
				command: "prepare",
				authorizationId: authorization.authorizationId,
				deliveryDigest,
			})) ||
			!canSend(decision, signal)
		)
			return rejected();
		let response: ConnectionInstallCommandResponseV1 | undefined;
		try {
			sending(decision, "prepare");
			response = await host.command(
				{
					authorizationExpiresAt: claimed.authorization.expiresAt,
					command: "prepare",
					...attempt,
					template,
					supplyAttemptId,
					registrationKey,
				},
				signal,
			);
		} catch {
			response = undefined;
		}
		const settled = await store.settleRegistration({
			...attempt,
			command: "prepare",
			authorizationId: authorization.authorizationId,
			...(response ? { response } : {}),
		});
		if (settled !== "unknown" && settled !== "stale") delivered(decision);
		return settled;
	}

	async function command(
		claimed: ConnectionManualInstallationClaimV1,
		kind: "status" | "revoke",
		signal: AbortSignal,
	) {
		const attempt = {
			commandId: claimed.command.commandId,
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
		};
		const { template, registrationKey, supplyAttemptId, receipt } =
			claimed.installation;
		const settle = (response?: ConnectionInstallCommandResponseV1) =>
			kind === "status"
				? store.settleRegistration({
						...attempt,
						command: "status",
						authorizationId: claimed.authorization.authorizationId,
						...(response ? { response } : {}),
					})
				: store.settleRevoke({
						...attempt,
						authorizationId: claimed.authorization.authorizationId,
						...(response ? { response } : {}),
					});
		const rejected = {
			schemaVersion: 1 as const,
			outcome: "rejected" as const,
			commandId: attempt.commandId,
		};
		if (
			!template ||
			!registrationKey ||
			!supplyAttemptId ||
			(kind === "revoke" && !receipt)
		)
			return settle(rejected);
		const originalSupplyUnknown =
			kind === "status" &&
			claimed.installation.supplyState === "unknown" &&
			claimed.installation.registrationState === "pending";
		const wireCommand = originalSupplyUnknown ? "supply_status" : kind;
		const expected =
			kind === "revoke" && receipt
				? {
						consumerId: receipt.consumerId,
						clientId: receipt.clientId,
						instanceId: receipt.instanceId,
					}
				: undefined;
		const deliveryDigest = connectionInstallCommandDigestV1({
			schemaVersion: 1,
			command: wireCommand,
			...attempt,
			template,
			supplyAttemptId,
			registrationKey,
			...(expected ? { expected } : {}),
		});
		if (
			!(await store.commitDelivery({
				...attempt,
				command: kind,
				authorizationId: claimed.authorization.authorizationId,
				deliveryDigest,
			}))
		)
			return settle(rejected);
		let response: ConnectionInstallCommandResponseV1 | undefined;
		try {
			response = await host.command(
				{
					authorizationExpiresAt: claimed.authorization.expiresAt,
					command: wireCommand,
					...attempt,
					template,
					supplyAttemptId,
					registrationKey,
					...(expected ? { expected } : {}),
				},
				signal,
			);
		} catch {
			response = undefined;
		}
		if (originalSupplyUnknown) {
			const originalId = await store.recoverSupply({
				...attempt,
				authorizationId: claimed.authorization.authorizationId,
				supplyAttemptId,
				confirmed: response?.outcome === "supply_confirmed",
			});
			if (originalId)
				await releaseRecovered(
					claimed.authorization.authorizationId,
					"supply",
					originalId,
				);
			return;
		}
		const settled = await settle(response);
		if (kind === "status" && settled === "registered")
			await releaseRecovered(claimed.authorization.authorizationId, "prepare");
		return settled;
	}

	/**
	 * §13.5.6 exception confirm, phase 1: under the logical confirm's attempt the
	 * Worker commits the phase's sending before it signs and sends, then commits
	 * the first pin in the Store from this command's own candidate. A pinned
	 * confirm continues into phase 2 under the same attempt.
	 */
	async function confirm(
		claimed: ConnectionManualInstallationClaimV1,
		signal: AbortSignal,
		decision?: CandidateDelivery,
	) {
		const authorizationId = claimed.authorization.authorizationId;
		const attempt = {
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
			authorizationId,
		};
		const context = await store.firstBeginContext({
			...attempt,
			commandId: claimed.command.commandId,
			command: "confirm",
		});
		if (!context) return;
		const phase = await store.openConfirmPhase({
			...attempt,
			confirmCommandId: claimed.command.commandId,
			phase: "confirm_binding_readback",
		});
		if (!phase) return;
		const request = {
			confirmCommandId: claimed.command.commandId,
			commandId: phase.phaseCommandId,
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
			template: context.template,
			supplyAttemptId: context.supplyAttemptId,
			registrationKey: context.registrationKey,
			descriptor: context.descriptor,
		};
		const settle = (outcome: "rejected" | "unknown") =>
			store.settleConfirmPhase({
				...attempt,
				confirmCommandId: claimed.command.commandId,
				phaseCommandId: phase.phaseCommandId,
				outcome,
			});
		if (
			!(await store.commitDelivery({
				...attempt,
				commandId: phase.phaseCommandId,
				command: "confirm_binding_readback",
				deliveryDigest: connectionInstallRequestDigestV1({
					schemaVersion: 1,
					contract: connectionManualConfirmContractV1,
					phase: "binding_readback",
					...request,
				}),
			}))
		)
			return;
		if (!canSend(decision, signal)) return settle("rejected");
		let response: ConnectionInstallConfirmBindingReadbackResponseV1 | undefined;
		try {
			response = await host.confirmBindingReadback(
				{ ...request, authorizationExpiresAt: claimed.authorization.expiresAt },
				signal,
			);
		} catch {
			response = undefined;
		}
		if (response?.outcome === "candidate") {
			if (!canSend(decision, signal)) return settle("rejected");
			const pinned = await store.commitConfirmPin({
				...attempt,
				confirmCommandId: claimed.command.commandId,
				phaseCommandId: phase.phaseCommandId,
				candidate: response.candidate,
				...(decision && { candidateValidUntil: decision.validUntil }),
			});
			if (pinned.outcome !== "pinned") return;
			const { commandId: _phase1, ...fixedInput } = request;
			return exchange(
				fixedInput,
				attempt,
				pinned.receipt,
				response.candidate,
				claimed.authorization.expiresAt,
				signal,
				decision,
			);
		}
		return settle(response?.outcome === "rejected" ? "rejected" : "unknown");
	}

	/**
	 * §13.5.6 exception confirm, phase 2: only while the same attempt still holds
	 * and this confirm's first-pin receipt is committed. The phase is opened
	 * with that receipt, its sending is committed before it is signed and sent,
	 * and its result is settled under the same final predicate. A lost answer
	 * stays unknown; nothing is resent.
	 */
	async function exchange(
		fixedInput: Omit<
			ExchangeInput,
			"commandId" | "pinReceipt" | "candidate" | "authorizationExpiresAt"
		>,
		attempt: {
			readonly attemptId: string;
			readonly attemptOwner: string;
			readonly authorizationId: string;
		},
		committed: { readonly id: string; readonly candidateDigest: string },
		candidate: ExchangeInput["candidate"],
		authorizationExpiresAt: number,
		signal: AbortSignal,
		decision?: CandidateDelivery,
	) {
		const phase = await store.openConfirmPhase({
			...attempt,
			confirmCommandId: fixedInput.confirmCommandId,
			phase: "confirm_exchange",
		});
		if (
			!phase?.receipt ||
			phase.receipt.id !== committed.id ||
			phase.receipt.candidateDigest !== committed.candidateDigest
		)
			return;
		const request: Omit<ExchangeInput, "authorizationExpiresAt"> = {
			...fixedInput,
			commandId: phase.phaseCommandId,
			pinReceipt: phase.receipt,
			candidate,
		};
		if (
			!(await store.commitDelivery({
				...attempt,
				commandId: phase.phaseCommandId,
				command: "confirm_exchange",
				deliveryDigest: connectionInstallRequestDigestV1({
					schemaVersion: 1,
					contract: connectionManualConfirmContractV1,
					phase: "exchange",
					...request,
				}),
			}))
		)
			return;
		if (!canSend(decision, signal))
			return store.settleConfirmPhase({
				...attempt,
				confirmCommandId: fixedInput.confirmCommandId,
				phaseCommandId: phase.phaseCommandId,
				phase: "confirm_exchange",
				outcome: "unknown",
			});
		let response: ConnectionInstallConfirmExchangeResponseV1 | undefined;
		try {
			sending(decision, "confirm");
			response = await host.confirmExchange(
				{ ...request, authorizationExpiresAt },
				signal,
			);
		} catch {
			response = undefined;
		}
		const settled = await store.settleConfirmPhase({
			...attempt,
			confirmCommandId: fixedInput.confirmCommandId,
			phaseCommandId: phase.phaseCommandId,
			phase: "confirm_exchange",
			outcome:
				response?.outcome === "exchanged" || response?.outcome === "rejected"
					? response.outcome
					: "unknown",
		});
		// §13.5.6 启用许可: only this exchange's own committed publication
		// evidence, while the same attempt and installation Session binding still hold.
		if (settled === "rejected") delivered(decision);
		if (settled !== "exchanged") return settled;
		const source = {
			...attempt,
			confirmCommandId: fixedInput.confirmCommandId,
			exchangeCommandId: phase.phaseCommandId,
		};
		if (response?.publication && canSend(decision, signal)) {
			const permitted = await store
				.commitPermit({
					...source,
					publication: response.publication,
					...(decision && { candidateValidUntil: decision.validUntil }),
				})
				.catch(() => undefined);
			if (permitted === "permitted") {
				delivered(decision);
				return permitted;
			}
		}
		// Only this attempt may write the permit and nothing is re-exchanged, so
		// without one now none can follow: end the confirm at once so the
		// original key is revoked while the installation Session binding still holds.
		if ((await store.endConfirmWithoutPermit(source)) === "unknown")
			delivered(decision);
		return settled;
	}

	async function begin(
		claimed: ConnectionManualInstallationClaimV1,
		kind: "begin" | "begin_status",
		signal: AbortSignal,
		decision?: CandidateDelivery,
	) {
		const attempt = {
			commandId: claimed.command.commandId,
			attemptId: claimed.command.attemptId,
			attemptOwner: owner,
		};
		const authorizationId = claimed.authorization.authorizationId;
		const context = await store.firstBeginContext({
			...attempt,
			authorizationId,
			command: kind,
		});
		const unknown = () =>
			store.settleBegin({ ...attempt, command: kind, authorizationId });
		if (!context) return unknown();
		const { template, configuration, receipt, supplyAttemptId, descriptor } =
			context;
		let result: RuntimeOAuthResponseV1 | undefined;
		if (kind === "begin") {
			const request: Omit<RuntimeOAuthAuthorizedRequestV1, "grant"> = {
				schemaVersion: 1,
				agentId: template.reference.agentId,
				sandboxId: template.target.sandboxId,
				podUid: template.target.podUid,
				sessionGeneration: template.target.sessionGeneration,
				configFingerprint: configuration.configFingerprint,
				source: configuration.source,
				oauthConfiguration: {
					ref: configuration.ref,
					revision: configuration.revision,
				},
				reference: template.reference,
				authorizationId,
				confirmationRevision: template.confirmationRevision,
				command: "begin",
			};
			const deliveryDigest = connectionInstallFirstBeginBodyDigestV1({
				schemaVersion: 1,
				...attempt,
				template,
				supplyAttemptId,
				receipt,
				configuration,
				descriptor,
				request,
			});
			if (
				!canSend(decision, signal) ||
				!(await store.commitDelivery({
					...attempt,
					command: "begin",
					authorizationId,
					deliveryDigest,
				})) ||
				!canSend(decision, signal)
			)
				return unknown();
			try {
				sending(decision, "begin");
				result = await host.firstBegin(
					{
						authorizationExpiresAt: claimed.authorization.expiresAt,
						...attempt,
						template,
						supplyAttemptId,
						receipt,
						configuration,
						descriptor,
						request,
						principal: template.principal,
					},
					signal,
				);
			} catch {
				result = undefined;
			}
		} else {
			if (!context.beginCommandId) return unknown();
			const deliveryDigest = connectionInstallRequestDigestV1({
				schemaVersion: 1,
				...attempt,
				beginCommandId: context.beginCommandId,
				template,
				supplyAttemptId,
				registrationKey: context.registrationKey,
			});
			if (
				!(await store.commitDelivery({
					...attempt,
					command: "begin_status",
					authorizationId,
					deliveryDigest,
				}))
			)
				return unknown();
			try {
				result = await host.beginStatus(
					{
						authorizationExpiresAt: claimed.authorization.expiresAt,
						...attempt,
						beginCommandId: context.beginCommandId,
						template,
						supplyAttemptId,
						registrationKey: context.registrationKey,
						configuration,
					},
					signal,
				);
			} catch {
				result = undefined;
			}
		}
		const settled = await store.settleBegin({
			...attempt,
			command: kind,
			authorizationId,
			...(result ? { result } : {}),
		});
		if (settled === "mapped") {
			delivered(decision);
			if (kind === "begin_status" && context.beginCommandId)
				await releaseRecovered(
					authorizationId,
					"begin",
					context.beginCommandId,
				);
		}
		return settled;
	}

	return {
		/** One bounded pass over Session commands, independent of active Turn claims. */
		async drain(
			executionIds: readonly string[],
			signal: AbortSignal,
		): Promise<number> {
			if (signal.aborted) return 0;
			// The listing's recovery pass is bounded and yields to the same signal.
			const pending = await store.listPending(32, executionIds, signal);
			let drained = 0;
			for (const item of pending) {
				if (signal.aborted) break;
				if (executionIds.length > 0 && !executionIds.includes(item.executionId))
					continue;
				const claimed = await store.claim({
					commandId: item.commandId,
					attemptId: randomUUID(),
					attemptOwner: owner,
				});
				if (!claimed) continue;
				const bounded = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
				try {
					const kind = claimed.command.command;
					switch (kind) {
						case "prepare":
						case "begin":
						case "confirm": {
							let hold: CandidateDecisionHoldV1 | undefined;
							try {
								hold = await acquireCandidate(claimed);
							} catch {
								await rejectBeforeDispatch(claimed, kind);
								break;
							}
							const decision: CandidateDelivery | undefined =
								hold && claimed.receiver?.kind === "p3-stdio"
									? {
											hold,
											commandId: claimed.command.commandId,
											authorizationId: claimed.authorization.authorizationId,
											validUntil: claimed.receiver.candidate.validUntil,
										}
									: undefined;
							if (!canSend(decision, bounded))
								await rejectBeforeDispatch(claimed, kind);
							else if (kind === "prepare")
								await prepare(claimed, bounded, decision);
							else if (kind === "begin")
								await begin(claimed, kind, bounded, decision);
							else await confirm(claimed, bounded, decision);
							if (decision && !decision.phase) await decision.hold();
							break;
						}
						case "status":
						case "revoke":
							await command(claimed, kind, bounded);
							break;
						case "begin_status":
							await begin(claimed, kind, bounded);
							break;
					}
					drained++;
				} catch {
					// A storage failure leaves the attempt to expire into unknown.
				}
			}
			return drained;
		},
	};
}

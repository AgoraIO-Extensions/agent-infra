import type {
	NativeMetadataCommandsProjectionV2,
	NativeMetadataProjectionV1,
	NativeMetadataProjectionV1OrV2,
	NativeMetadataSelectorV1,
	RuntimeCapabilitiesV1,
	RuntimeDriverCommandV1,
	RuntimeDriverNativeCommandOperationRecordV2,
	RuntimeDriverNativeCommandV1,
	RuntimeDriverNativeCommandV2,
	RuntimeDriverOperationRecordV1,
	RuntimeDriverSubmitTurnCommandV2,
	RuntimeDriverSubmitTurnOperationRecordV2,
	RuntimeEvent,
	RuntimeJournalEvent,
	RuntimeOperationFactV2,
	RuntimePrincipalV1,
	RuntimeStatusV1,
} from "@agent-infra/contracts/runtime";
import type {
	BrowserHandoffControllerV1,
	BrowserHandoffReasonV1,
	BrowserHandoffRecordV1,
	BrowserHandoffRuntimeSnapshotV1,
} from "./browser-handoff.js";
import type { BrowserSessionFilesV1 } from "./browser-session-files.js";
import type { P3ModelEgressV1 } from "./p3-model-egress.js";
import type {
	RuntimeFileBridgePortV1,
	RuntimeFileResultReceiptV1,
} from "./runtime-file-bridge.js";

/** Request-local authority for a mounted Skill metadata/resource read. */
export type RuntimeNativeSkillReadContextV1 = {
	readonly nativeSessionRef: string;
	readonly signal: AbortSignal;
	readonly expiresAt: number;
	assertCurrent(): void;
	revalidate(): Promise<unknown>;
};

/** Optional RuntimeHost consumer seam implemented by Drivers with mounted Skills. */
export interface RuntimeNativeSkillReaderV1 {
	discoverNativeSkills(read: RuntimeNativeSkillReadContextV1): Promise<unknown>;
	readNativeSkill(
		read: RuntimeNativeSkillReadContextV1,
		name: string,
		relativePath: string,
	): Promise<Uint8Array>;
}

/** Request-local native Skill execution; the mounted directory remains Host-owned. */
export type RuntimeNativeSkillCommandV1 = Readonly<{
	schemaVersion: 1;
	kind: "native-capability";
	operationId: string;
	agentId: string;
	conversationId: string;
	executionId: string;
	turnId: string;
	sessionGeneration: number;
	nativeSessionRef: string;
	capabilityId: string;
	directoryRevision: string;
	packageDigest?: string;
	manifestDigest?: string;
	parameters: string;
	parametersDigest: string;
	capabilityName: string;
	capabilitySourceVersion: string;
}>;

export type RuntimeNativeSkillBindingRequestV1 = Readonly<{
	readonly nativeSessionRef: string;
	readonly capabilityName: string;
	readonly capabilitySourceVersion: string;
	readonly directoryRevision: string;
}>;

export type RuntimeNativeSkillBindingV1 = Readonly<{
	readonly packageDigest: string;
	readonly manifestDigest: string;
}>;

/** Request-local execution of one verified native command directory entry. */
export type RuntimeNativeCommandCommandV1 = RuntimeDriverNativeCommandV1;
export type RuntimeNativeCommandCommandV2 = RuntimeDriverNativeCommandV2;

/** Request-local authority for one authenticated native metadata read. */
export interface RuntimeNativeMetadataReadContextV1 {
	readonly nativeSessionRef: string;
	readonly signal: AbortSignal;
	readonly expiresAt: number;
	assertCurrent(): RuntimeOriginalEvidenceBinding;
	/** Reconfirm the Host current/proof binding after each Driver await. */
	revalidate(): Promise<RuntimeOriginalEvidenceBinding>;
	/** V4 admitted native plans may create their durable operation after metadata. */
	readonly allowUnboundExecution?: boolean;
	/** Only the Host's verified V6 business invocation may resume a stored SDK directory. */
	readonly resumeForInvocation?: true;
}

export interface RuntimeNativeInvocationAuthorityV1
	extends RuntimeNativeMetadataReadContextV1 {
	/** A durable, scoped Stop can only defer settlement of the original observation. */
	hasPreparedStop?(): boolean;
}

/** Optional RuntimeHost consumer seam for the authenticated native metadata V1 read. */
export interface RuntimeNativeMetadataReaderV1 {
	readNativeMetadataV1(
		selector: NativeMetadataSelectorV1,
		read: RuntimeNativeMetadataReadContextV1,
	): Promise<NativeMetadataProjectionV1OrV2>;
}

/** Optional command-directory seam for versioned effects and parameters. */
export interface RuntimeNativeMetadataReaderV2 {
	readNativeMetadataV2(
		selector: "commands",
		read: RuntimeNativeMetadataReadContextV1,
	): Promise<NativeMetadataCommandsProjectionV2>;
}

/** Verified Browser binding supplied only for one Runtime execution. */
export interface RuntimeBrowserExecutionContextV1 {
	readonly capabilityVersion: number;
	/** Recheck the admitted release before starting a Browser operation. */
	readonly assertReleaseCurrent?: () => void;
	/** Verified Runtime principal for this request; never durable Browser state. */
	readonly principal?: RuntimePrincipalV1;
	readonly binding: {
		readonly agentId: string;
		readonly conversationId: string;
		readonly sessionGeneration: number;
		readonly resourceFence: number;
		readonly workloadRevision: number;
		readonly imageDigest: string;
	};
	readonly executeTool?: (
		request: RuntimeBrowserToolExecutionRequestV1,
		signal: AbortSignal,
		revalidate?: () => void,
		files?: BrowserSessionFilesV1,
	) => Promise<RuntimeBrowserToolExecutionResultV1>;
	readonly executeSideEffect?: (
		request: RuntimeBrowserSideEffectConfirmationRequestV1,
		signal: AbortSignal,
	) => Promise<RuntimeBrowserSideEffectConfirmationResultV1>;
	readonly verifyFormReceipt?: (
		receipt: import("./browser-form-submission.js").BrowserFormReceipt,
		signal: AbortSignal,
	) => Promise<boolean>;
	readonly handoff?: RuntimeBrowserHandoffContextV1;
	/** Recheck the exact live Session binding after a signed readiness refresh. */
	readonly isCurrent?: () => boolean;
	/** Classify the original observed element without accessing the page. */
	readonly observedSideEffect?: (
		request: RuntimeBrowserToolExecutionRequestV1,
	) => boolean;
	/** Release this execution's Chromium context after its last native tool call. */
	readonly close?: () => Promise<void>;
}

export interface RuntimeBrowserToolExecutionRequestV1 {
	readonly tool: string;
	readonly arguments: Readonly<Record<string, unknown>>;
	readonly actionId: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly binding: Pick<
		RuntimeBrowserExecutionContextV1["binding"],
		| "agentId"
		| "conversationId"
		| "sessionGeneration"
		| "resourceFence"
		| "workloadRevision"
		| "imageDigest"
	> & {
		readonly executionId: string;
		readonly capabilityVersion: number;
		readonly pageRevision: number;
	};
}

export interface RuntimeBrowserToolExecutionResultV1 {
	/** Response identity must echo the admitted request before it can resolve. */
	readonly actionId: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly binding: RuntimeBrowserToolExecutionRequestV1["binding"];
	readonly phase: "completed" | "failed" | "unknown";
	readonly confirmation?: Extract<
		import("@agent-infra/contracts/runtime").RuntimeBrowserRequestV2,
		{ type: "browser.side_effect" }
	>["payload"];
	readonly contentItems: readonly {
		readonly type: "inputText";
		readonly text: string;
	}[];
	readonly success: boolean;
	readonly failureCode?: string;
}

export interface RuntimeBrowserSideEffectConfirmationRequestV1 {
	readonly command: "confirm" | "reject" | "cancel";
	readonly observeFileSelection?: () => Promise<void>;
	readonly revalidate?: () => void;
	readonly observeReceipt?: (
		receipt: import("./browser-form-submission.js").BrowserFormReceipt,
	) => Promise<void>;
	readonly binding: {
		readonly actionId: string;
		readonly confirmationId: string;
		readonly operationRef: string;
		readonly attemptRef: string;
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly capabilityVersion: number;
		readonly pageRevision: number;
		readonly sessionGeneration: number;
		readonly resourceFence: number;
		readonly workloadRevision: number;
		readonly imageDigest: string;
	};
}

export interface RuntimeBrowserSideEffectConfirmationResultV1 {
	readonly actionId: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly phase: "completed" | "failed" | "unknown";
	readonly failureCode?: string;
}

export interface RuntimeBrowserHandoffContextV1 {
	readonly controller: BrowserHandoffControllerV1;
	readonly currentPage?: () =>
		| import("./browser-observe.js").BrowserPageReferenceV1
		| undefined;
	readonly runtime?: () => BrowserHandoffRuntimeSnapshotV1;
	readonly page?: (
		command: import("@agent-infra/contracts/runtime").BrowserHandoffPageInputV1,
		revalidate: () => void,
	) => Promise<
		import("@agent-infra/contracts/runtime").BrowserHandoffPageViewV1
	>;
	readonly clearFrame?: () => void;
}

export type RuntimeBrowserHandoffRequestV1 =
	| {
			readonly kind: "request";
			readonly reason: BrowserHandoffReasonV1;
			readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	  }
	| {
			readonly kind: "take-over";
			readonly handoffId: string;
			readonly operatorId: string;
			readonly subjectId: string;
			readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	  }
	| {
			readonly kind: "return-to-agent";
			readonly handoffId: string;
			readonly operatorId: string;
			readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	  }
	| {
			readonly kind: "revoke";
			readonly handoffId?: string;
			readonly runtime: BrowserHandoffRuntimeSnapshotV1;
			readonly reason?:
				| "BROWSER_HANDOFF_REVOKED"
				| "BROWSER_HANDOFF_AUTHORIZATION_REVOKED"
				| "BROWSER_HANDOFF_OPERATOR_CHANGED";
	  }
	| {
			readonly kind: "browser-crashed";
			readonly runtime: BrowserHandoffRuntimeSnapshotV1;
	  };

export interface RuntimeModelDirectoryOption {
	readonly modelOptionId: string;
	readonly modelId: string;
	readonly displayName: string;
	readonly reasoningLevels: readonly string[];
}

export interface RuntimeModelDirectory {
	readonly options: readonly RuntimeModelDirectoryOption[];
	readonly current: {
		readonly modelOptionId: string;
		readonly reasoningLevel: string;
	};
}

export type RuntimeDriverCommand =
	| RuntimeDriverCommandV1
	| RuntimeDriverNativeCommandV2
	| RuntimeDriverSubmitTurnCommandV2;

/** Request-local execution dependencies; never part of a durable command. */
export interface RuntimeDriverExecutionContextV1 {
	/** Fence of the original control operation, taken from the Host-owned record. */
	readonly executorStopAuthorization?: {
		readonly fence: number;
		readonly expiresAt: number;
	};
	readonly fileBridge?: RuntimeFileBridgePortV1;
	/** Current Host authority for one native command execution. */
	readonly nativeCommand?: RuntimeNativeInvocationAuthorityV1;
	readonly nativeSkill?: RuntimeNativeInvocationAuthorityV1 & {
		readonly skillEvidenceVersion?: 1;
		/** The original held execution can outlive the request that observed its native admission. */
		assertOperationCurrent(): void;
	};
	/** Deployment-owned Browser context; absent means Browser execution is unavailable. */
	readonly browser?: RuntimeBrowserExecutionContextV1;
}

/** Durable, metadata-only operation fact seam for non-Codex Drivers. */
export type RuntimeOperationFactInputV1 = Readonly<{
	readonly nativeSessionRef: string;
	readonly executionId: string;
	readonly fact: RuntimeOperationFactV2;
}>;
export type RuntimeDriverOperationRecord =
	| RuntimeDriverOperationRecordV1
	| RuntimeDriverNativeCommandOperationRecordV2
	| RuntimeDriverSubmitTurnOperationRecordV2;
export type RuntimeDriverLookup =
	| { state: "found"; record: RuntimeDriverOperationRecord }
	| { state: "missing" }
	| { state: "unknown" };

export interface RuntimeExternalActionAuthorization {
	readonly nativeSessionRef: string;
	readonly executionId: string;
	/** The original Driver submit command, distinct from the actual action UUID. */
	readonly runtimeOperationId: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly kind: "model" | "tool";
	/** Driver-owned tool identity, checked against the durable operation fact. */
	readonly toolId?: string;
	/** Source reservation/binding may arrive after its parent operation has a terminal outcome. */
	readonly purpose?: "source-reserve" | "source-bind";
}

/** Host authority and credential are request-local; never part of durable commands. */
export interface RuntimeExternalActionAuthorizationResult {
	readonly relayKey?: string;
	readonly revalidate?: () => void;
	/**
	 * #5810 p3 initial-installation preflight only (Spec §10.4.1): the one
	 * constrained sender for this model operation/attempt.
	 */
	readonly modelEgress?: P3ModelEgressV1;
}

/** A credential, plus the constrained sender when the Host bound one. */
export interface RuntimeModelAccessV1 {
	readonly credential: string;
	readonly modelEgress: P3ModelEgressV1;
}

export type RuntimeModelCredentialResolver = () => Promise<
	string | RuntimeModelAccessV1
>;

/** Keep the original string credential unless the Host bound a sender. */
export function runtimeModelAccessV1(
	authorized: RuntimeExternalActionAuthorizationResult & { relayKey: string },
): string | RuntimeModelAccessV1 {
	return authorized.modelEgress
		? { credential: authorized.relayKey, modelEgress: authorized.modelEgress }
		: authorized.relayKey;
}

export type RuntimeExternalActionAuthorizer = (
	action: RuntimeExternalActionAuthorization,
) =>
	| Promise<void>
	| Promise<RuntimeExternalActionAuthorizationResult | undefined>;

export interface RuntimeOriginalEvidenceBinding {
	readonly principal: RuntimePrincipalV1;
	readonly scope: {
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly sessionGeneration: number;
	};
}

export interface RuntimeOriginalEvidenceRecoveryRef {
	readonly nativeSessionRef: string;
	readonly executionId: string;
	readonly recoveryRequestId: string;
}

/** Host-owned authority for one bounded query; never serialized or a business permit. */
export interface RuntimeOriginalEvidenceReadContext {
	readonly signal: AbortSignal;
	readonly expiresAt: number;
	assertCurrent(): RuntimeOriginalEvidenceBinding;
	/** Acquire Host ordering before the Driver's durable-file queue. */
	commit<T>(write: () => Promise<T>): Promise<T>;
}

export interface RuntimeDriver {
	quiesceWorkspaceCheckpoint?(): Promise<void>;
	/** Read one request-local native metadata projection; no business activity. */
	readNativeMetadataV1?(
		selector: NativeMetadataSelectorV1,
		read: RuntimeNativeMetadataReadContextV1,
	): Promise<NativeMetadataProjectionV1>;
	/** Read the versioned command directory; absence keeps legacy V1 semantics. */
	readNativeMetadataV2?(
		selector: "commands",
		read: RuntimeNativeMetadataReadContextV1,
	): Promise<NativeMetadataCommandsProjectionV2>;
	/** Build the durable Driver command for one verified native Skill invocation. */
	createNativeSkillCommand?(
		command: RuntimeNativeSkillCommandV1,
	): Extract<RuntimeDriverCommand, { kind: "submit-turn" }>;
	/** Resolve the immutable mounted Skill digests before creating a durable command. */
	resolveNativeSkillBinding?(
		input: RuntimeNativeSkillBindingRequestV1,
	): RuntimeNativeSkillBindingV1;
	/** Build a durable native command operation without ordinary text fallback. */
	createNativeCommandCommand?(
		command: RuntimeNativeCommandCommandV1,
	): Extract<RuntimeDriverCommand, { kind: "native-command" }>;
	/** Build a durable state-changing native command; never downgrade to V1. */
	createNativeCommandCommandV2?(
		command: RuntimeNativeCommandCommandV2,
	): Extract<RuntimeDriverCommand, { kind: "native-command" }>;
	executeBrowserHandoff?(
		nativeSessionRef: string,
		executionId: string,
		request: RuntimeBrowserHandoffRequestV1,
		context: RuntimeDriverExecutionContextV1,
	): Promise<BrowserHandoffRecordV1 | undefined>;
	executeBrowserTool?(
		nativeSessionRef: string,
		executionId: string,
		request: {
			readonly tool: string;
			readonly arguments: Readonly<Record<string, unknown>>;
			readonly pageRevision: number;
			readonly actionId?: string;
		},
		context: RuntimeDriverExecutionContextV1,
		signal?: AbortSignal,
	): Promise<RuntimeBrowserToolExecutionResultV1>;
	queryBrowserSideEffect?(
		nativeSessionRef: string,
		executionId: string,
		request: RuntimeBrowserSideEffectConfirmationRequestV1,
		context: RuntimeDriverExecutionContextV1,
		signal: AbortSignal,
	): Promise<RuntimeBrowserSideEffectConfirmationResultV1>;
	executeBrowserSideEffect?(
		nativeSessionRef: string,
		executionId: string,
		request: RuntimeBrowserSideEffectConfirmationRequestV1,
		context: RuntimeDriverExecutionContextV1,
		signal?: AbortSignal,
	): Promise<RuntimeBrowserSideEffectConfirmationResultV1>;
	/** Validate the action refs against the Driver's durable operation journal. */
	validateExternalAction?(
		action: RuntimeExternalActionAuthorization,
	): Promise<void>;
	/** Append one acknowledged model/tool operation fact to the Driver journal. */
	recordOperationFact?(input: RuntimeOperationFactInputV1): Promise<void>;
	recoverOriginalEvidence?(
		reference: RuntimeOriginalEvidenceRecoveryRef,
		read: RuntimeOriginalEvidenceReadContext,
	): Promise<void>;
	/** Bounded native protocol handshake only; no business Session/Turn or model call. */
	probeReadiness?(signal: AbortSignal): Promise<RuntimeCapabilitiesV1>;
	execute(
		command: RuntimeDriverCommand,
		context?: RuntimeDriverExecutionContextV1,
	): Promise<RuntimeDriverOperationRecord>;
	/** Journal a newly prepared command rejected by the Host before Driver execution. */
	recordExpiredNativeCommand?(
		command: RuntimeNativeCommandCommandV2,
	): Promise<RuntimeDriverOperationRecord | undefined>;
	lookupOperation(
		command: RuntimeDriverCommand,
		context?: RuntimeDriverExecutionContextV1,
	): Promise<RuntimeDriverLookup>;
	getStatus(
		nativeSessionRef: string,
		executionId: string,
	): Promise<RuntimeStatusV1>;
	getCapabilities(): Promise<RuntimeCapabilitiesV1>;
	/** Read-only model choices for an existing native Session; never opens or mutates one. */
	getModelDirectory(nativeSessionRef: string): Promise<RuntimeModelDirectory>;
	replayEvents(
		nativeSessionRef: string,
		executionId: string,
		afterCursor?: string,
	): Promise<RuntimeEvent[]>;
	/** Full journal after an independent Skill evidence compatibility negotiation. */
	replayJournalEvents?(
		nativeSessionRef: string,
		executionId: string,
		afterCursor?: string,
	): Promise<RuntimeJournalEvent[]>;
	/** Confirm only events committed by the platform transaction; retain until then. */
	acknowledgeEvents?(
		nativeSessionRef: string,
		executionId: string,
		throughCursor: string,
	): Promise<void>;
	/** Persist metadata only after a request-local bridge has confirmed a result file. */
	recordResultFile?(
		command: RuntimeDriverCommand,
		result: RuntimeFileResultReceiptV1,
	): Promise<void>;
	subscribeEvents(
		nativeSessionRef: string,
		executionId: string,
		afterCursor?: string,
		signal?: AbortSignal,
	): Promise<AsyncIterable<RuntimeEvent>>;
}

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
	RuntimeDriverCommandV1,
	RuntimeDriverSubmitTurnCommandV2,
	RuntimeEventV2,
	RuntimeGenerationCancelRequestV1,
	RuntimeOperationFactV2,
	RuntimeStopRequestV1,
	RuntimeSubmitTurnRequestV1,
	RuntimeSubmitTurnRequestV2,
	RuntimeSupplementRequestV1,
} from "@agent-infra/contracts/runtime";
import {
	RuntimeBusinessGrantClaimsV4Schema,
	type RuntimeBusinessRequestV4,
	RuntimeEventSchema,
	RuntimeNativeCapabilityRequestV4Schema,
	RuntimeSubmitTurnRequestV4Schema,
	runtimeRequestSigningPayloadV4,
} from "@agent-infra/contracts/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executorDriverDrainFixture } from "../../../apps/agent-runtime-host/src/executor-driver-drain.test-support.js";

const executorFilesystem = vi.hoisted(() => ({
	deploymentRoot: undefined as string | undefined,
	root: undefined as string | undefined,
}));
vi.mock("node:process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:process")>()),
	platform: "linux",
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const mapped = <T>(path: T): T => {
		if (
			typeof path === "string" &&
			executorFilesystem.deploymentRoot &&
			path.startsWith("/opt/agent/deployment-view/")
		)
			return path.replace(
				"/opt/agent/deployment-view",
				executorFilesystem.deploymentRoot,
			) as T;
		return executorFilesystem.root &&
			typeof path === "string" &&
			(path === "/workspace" || path.startsWith("/workspace/"))
			? (path.replace("/workspace", executorFilesystem.root) as T)
			: path;
	};
	const calls = Object.fromEntries(
		(
			[
				"mkdir",
				"open",
				"readFile",
				"rm",
				"rmdir",
				"lstat",
				"mkdtemp",
				"writeFile",
				"readdir",
			] as const
		).map((name) => [
			name,
			(...args: unknown[]) =>
				Reflect.apply(actual[name], actual, [
					mapped(args[0]),
					...args.slice(1),
				]),
		]),
	);
	return {
		...actual,
		...calls,
		rename: (source: string, target: string) =>
			actual.rename(mapped(source), mapped(target)),
		symlink: (
			source: string,
			target: string,
			type?: Parameters<typeof actual.symlink>[2],
		) => actual.symlink(mapped(source), mapped(target), type),
		realpath: async (path: string) => {
			const result = await actual.realpath(mapped(path));
			return mapped(path) === path ? result : path;
		},
	};
});

import nativeBarrierManifest from "../../../deploy/runtime/vendor/codex/native-barrier-v1.json" with {
	type: "json",
};
import {
	type BrowserHandoffRuntimeSnapshotV1,
	createBrowserHandoffControllerV1,
} from "./browser-handoff.js";
import {
	CODEX_APP_SERVER_V2_PROVENANCE,
	CODEX_OFFICIAL_LANE_CONFIG,
	CodexAppServerBridge,
	type CodexAppServerBridgeOptions,
	type CodexAppServerFrame,
	type CodexModelAccess,
	codexConversationKey,
} from "./codex-app-server-bridge.js";
import { syntheticCodexContainerBoundary } from "./codex-container-boundary.test-support.js";
import {
	type CodexArchivedJournalV1,
	codexJournalArchiveRoot,
	codexJournalDigest,
	readCodexJournalArchive,
	writeCodexJournalArchive,
} from "./codex-journal-archive.js";
import type {
	CodexModelTurn,
	CodexModelTurnAdmission,
	CodexNativeTurn,
} from "./codex-model-transport.js";
import * as codexModelTransport from "./codex-model-transport.js";
import { seedNativeCommandState } from "./codex-native-command.test-support.js";
import codexRelease from "./codex-release.json" with { type: "json" };
import {
	type CodexInstalledSkillDescriptorV1,
	type CodexNativeCommandReadContext,
	CodexRuntimeDriver,
	type CodexRuntimeDriverOptions,
	createCodexNativeSkillInputV1,
} from "./codex-runtime-driver.js";
import { openCodexRuntimeDriverForTest } from "./codex-runtime-driver.test-support.js";
import {
	type CodexSessionExecutorAdmissionV1,
	codexSessionExecutorBindingDigestV1,
	createCodexSessionExecutorBindingV1,
	initializeCodexSessionExecutorWorkspaceV1,
} from "./codex-session-executor.js";
import {
	type CodexSkillLaunchProvenance,
	codexSkillLaunch,
} from "./codex-skill-launch.internal.js";
import type {
	RuntimeBrowserToolExecutionRequestV1,
	RuntimeBrowserToolExecutionResultV1,
	RuntimeNativeSkillCommandV1,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { RuntimeHostError } from "./errors.js";
import { FileRuntimeStore } from "./file-runtime-store.js";
import {
	ingressVerifiedRuntimeHost,
	runtimeGrantFixture,
} from "./grant-fixture.test-support.js";
import { createRuntimeExecutionGrantValidatorV4 } from "./grant-v4.js";
import {
	createRuntimeControlObserverV1,
	type RuntimeControlBindingV1,
	withRuntimeControlObservationV1,
} from "./runtime-control-observation.js";
import {
	createRuntimeFileBridgeV1,
	createRuntimeFileResultReceiptV1,
	type RuntimeFileBridgePortV1,
	RuntimeFileInputRejectedError,
} from "./runtime-file-bridge.js";
import { RuntimeHost } from "./runtime-host.js";
import { SANDBOX_FILE_INSTRUCTIONS_V1 } from "./sandbox-file-instructions.js";
import {
	createFilesystemRuntimeSkillDirectoryV1,
	type RuntimeFilesystemSkillDirectoryV1,
} from "./skill-hub-directory.js";
import { standardMcpDigest } from "./standard-mcp-client.js";

type CancelTurnTestHook = (
	turn: CodexNativeTurn,
	cancel: () => Promise<void>,
) => Promise<void>;

type RegisterTurnTestHook = (
	turn: CodexNativeTurn,
	deadline: number | undefined,
	register: () => boolean,
) => boolean;
type WaitForModelRequestTestHook = (
	turn: CodexModelTurn,
	deadline: number,
) => Promise<boolean>;

class ObservableCleanupPromise extends Promise<void> {
	static override get [Symbol.species]() {
		return Promise;
	}

	constructor(
		executor: (
			resolve: (value?: void | PromiseLike<void>) => void,
			reject: (reason?: unknown) => void,
		) => void,
		private readonly onConsumed: () => void,
	) {
		super(executor);
	}

	// biome-ignore lint/suspicious/noThenProperty: Await consumption is the behavior under test.
	override then<TResult1 = void, TResult2 = never>(
		// biome-ignore lint/suspicious/noConfusingVoidType: This overrides the native Promise signature.
		onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
		onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		this.onConsumed();
		return super.then(onfulfilled, onrejected);
	}
}

const modelTransportTestHooks = vi.hoisted(() => ({
	cancelTurn: undefined as CancelTurnTestHook | undefined,
	registerTurn: undefined as RegisterTurnTestHook | undefined,
	waitForInitialModelRequest: false,
	waitForModelRequest: undefined as WaitForModelRequestTestHook | undefined,
}));

vi.mock("./codex-model-transport.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("./codex-model-transport.js")>();
	return {
		...actual,
		openCodexModelTransport: async (
			...args: Parameters<typeof actual.openCodexModelTransport>
		) => {
			const transport = await actual.openCodexModelTransport(...args);
			const deadlines = new WeakMap<CodexModelTurnAdmission, number>();
			return {
				...transport,
				waitForModelRequest:
					modelTransportTestHooks.waitForModelRequest ??
					(modelTransportTestHooks.waitForInitialModelRequest
						? transport.waitForModelRequest
						: undefined),
				beginTurnAdmission: (
					...args: Parameters<typeof transport.beginTurnAdmission>
				) => {
					const [deadline] = args;
					const admission = transport.beginTurnAdmission(...args);
					deadlines.set(admission, deadline);
					return admission;
				},
				registerTurn: (
					admission: CodexModelTurnAdmission,
					turn: CodexModelTurn,
				) =>
					modelTransportTestHooks.registerTurn?.(
						turn,
						deadlines.get(admission),
						() => transport.registerTurn(admission, turn),
					) ?? transport.registerTurn(admission, turn),
				cancelTurn: (turn: CodexModelTurn) =>
					modelTransportTestHooks.cancelTurn?.(
						{ threadId: turn.threadId, turnId: turn.turnId },
						() => transport.cancelTurn(turn),
					) ?? transport.cancelTurn(turn),
			};
		},
	};
});

const directories: string[] = [];
const blockedInputDirectories: string[] = [];
const drivers: CodexRuntimeDriver[] = [];
const servers: Server[] = [];

type CodexTurnStatus = "inProgress" | "completed" | "failed" | "interrupted";

interface TestItemsListPage {
	data: {
		turnId: string;
		item: {
			id: string;
			type: string;
			text?: string;
			clientId?: string | null;
			content?: unknown[];
		};
	}[];
	nextCursor?: string | null;
}

interface StoredEventJournal {
	events: Record<string, unknown>[];
	acknowledgedCursor?: string;
	externalActionsBlocked?: true;
	nativeCompletionStatus?: "completed" | "failed" | "cancelled";
	nativeTurnId?: string;
	connectionRecoveryCursor?: string;
	resultPublication?: { schemaVersion: 1; entries: []; settled?: true };
	standardMcpCalls?: Record<string, Record<string, unknown>>;
}

interface StoredCodexExecution {
	status?: unknown;
	nativeTurnId?: string;
}

interface StoredCodexOperation {
	internalModel?: string;
	reasoningLevel?: string;
	state?: unknown;
	nativeSessionRef?: string;
	configVersion?: unknown;
	admissionPending?: unknown;
	admissionRecoveryPending?: unknown;
	record?: {
		result?: { outcome?: unknown; status?: unknown };
	};
}

interface StoredCodexSession {
	requiredRuntime?: StoredRuntimeRequirements;
	acceptanceUncertainOperationKey?: string;
	eventSequence?: number;
	journals?: Record<string, StoredEventJournal>;
	archivedJournals?: Record<string, CodexArchivedJournalV1>;
	executions?: Record<string, StoredCodexExecution>;
}

interface StoredCodexDriverState {
	sessions: Record<string, StoredCodexSession>;
	operations: Record<string, StoredCodexOperation>;
}

async function persistedExecutionStatus(
	path: string,
	nativeSessionRef: string,
	executionId: string,
) {
	const state = JSON.parse(
		await readFile(path, "utf8"),
	) as StoredCodexDriverState;
	return state.sessions[nativeSessionRef]?.executions?.[executionId]?.status;
}

// Narrow fixtures copied from the generated schema pinned by the Bridge provenance.
const pinnedV2EventRecoveryFrames = {
	threadStarted: {
		method: "turn/started",
		params: {
			threadId: "codex-native-thread-private",
			turn: {
				id: "codex-native-turn-private",
				status: "inProgress",
				items: [],
			},
		},
	},
	agentMessageDelta: {
		method: "item/agentMessage/delta",
		params: {
			threadId: "codex-native-thread-private",
			turnId: "codex-native-turn-private",
			itemId: "codex-native-item-private",
			delta: "schema-delta",
		},
	},
	turnCompleted: {
		method: "turn/completed",
		params: {
			threadId: "codex-native-thread-private",
			turn: {
				id: "codex-native-turn-private",
				status: "completed",
				items: [],
			},
		},
	},
	threadItemsListRequest: {
		threadId: "codex-native-thread-private",
		turnId: "codex-native-turn-private",
		limit: 100,
		sortDirection: "asc",
	},
	threadItemsListResponse: {
		data: [
			{
				turnId: "codex-native-turn-private",
				item: {
					id: "codex-native-item-private",
					type: "agentMessage",
					text: "schema-history",
				},
			},
		],
		nextCursor: null,
	},
};

async function runtimeDirectory() {
	const directory = await mkdtemp(
		join(tmpdir(), "agent-runtime-codex-driver-"),
	);
	directories.push(directory);
	return directory;
}

/**

 * Names of live input materializations whose first image carries exactly these
 * bytes, so materializations owned by other tests are never matched.
 */
async function materializedInputDirectories(
	firstImage: Uint8Array,
): Promise<string[]> {
	const expected = Buffer.from(firstImage).toString("hex");
	const directories: string[] = [];
	for (const name of await readdir(tmpdir())) {
		if (!name.startsWith("agent-infra-codex-input-")) continue;
		const root = join(tmpdir(), name);
		for (const entry of await readdir(root).catch(() => [])) {
			const directory = join(root, entry);
			try {
				const image = await readFile(join(directory, "00.input"));
				if (image.toString("hex") === expected) directories.push(directory);
			} catch {}
		}
	}
	return directories;
}

/**
 * Makes the driver's current input materialization unremovable and returns the
 * blocked path.
 */
async function blockMaterializedInputDirectory(
	firstImage: Uint8Array,
): Promise<string | undefined> {
	const candidates = await Promise.all(
		(await materializedInputDirectories(firstImage)).map(async (directory) => ({
			directory,
			modified: (await stat(directory)).mtimeMs,
		})),
	);
	const newest = candidates.sort((a, b) => b.modified - a.modified)[0];
	if (!newest) return undefined;
	const blocked = join(newest.directory, "blocked");
	await mkdir(blocked, { recursive: true });
	await writeFile(join(blocked, "keep"), "x");
	await chmod(blocked, 0o500);
	blockedInputDirectories.push(blocked);
	return blocked;
}

/** True for the filesystem errors a blocked materialization raises. */
function isPermissionError(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	return code === "EACCES" || code === "EPERM";
}

function submitRequest(): RuntimeSubmitTurnRequestV1 {
	const binding = {
		agentId: "agent-codex",
		actorId: "actor-codex",
		channelId: "web",
		conversationId: "conversation-codex",
		executionId: "execution-codex",
		turnId: "turn-codex",
		sessionGeneration: 1,
		traceId: "trace-codex",
	};
	return {
		schemaVersion: 1,
		requestId: "request-codex",
		...binding,
		deliveryFence: 1,
		grant: runtimeGrantFixture(binding, ["turn.submit"]),
		input: { text: "synthetic-input", attachments: [] },
	};
}

function submitRequestV2(
	overrides: Partial<RuntimeSubmitTurnRequestV2> = {},
): RuntimeSubmitTurnRequestV2 {
	return {
		...submitRequest(),
		schemaVersion: 2,
		selection: {
			schemaVersion: 1,
			modelOptionId: "model-option-primary",
			reasoningLevel: "high",
		},
		...overrides,
	};
}

function submitCommand(
	overrides: Partial<
		Extract<RuntimeDriverCommandV1, { kind: "submit-turn" }>
	> = {},
): Extract<RuntimeDriverCommandV1, { kind: "submit-turn" }> {
	return {
		schemaVersion: 1,
		kind: "submit-turn",
		operationId: "execution-codex",
		agentId: "agent-codex",
		conversationId: "conversation-codex",
		executionId: "execution-codex",
		turnId: "turn-codex",
		sessionGeneration: 1,
		input: { text: "synthetic-input", attachments: [] },
		...overrides,
	};
}

/**
 * #3225：附件物化到 Conversation 工作区。生产中工作区由原生进程启动时创建；脚本化测试桥
 * 不启动进程，这里按同一路径预先创建。
 */
async function codexAttachmentWorkspace(
	path: string,
	command: Pick<
		Extract<RuntimeDriverCommandV1, { kind: "submit-turn" }>,
		"agentId" | "conversationId" | "sessionGeneration"
	> = submitCommand(),
) {
	const workspace = join(
		`${path}.native`,
		"conversations",
		codexConversationKey({
			agentId: command.agentId,
			conversationId: command.conversationId,
			sessionGeneration: command.sessionGeneration,
		}),
		"workspace",
	);
	await mkdir(workspace, { recursive: true, mode: 0o700 });
	return realpath(workspace);
}

const codexAttachmentRef = (fileId: string) =>
	createHash("sha256").update(fileId).digest("hex").slice(0, 16);

const codexAttachments: Record<
	string,
	{ name: string; mediaType: string; bytes: Buffer }
> = {
	"file-pdf": {
		name: "report.pdf",
		mediaType: "application/pdf",
		bytes: Buffer.from("%PDF-1.4\n%codex-attachment-pdf\n"),
	},
	"file-csv": {
		name: "table.csv",
		mediaType: "text/csv",
		bytes: Buffer.from("name,value\ncodex-attachment-csv,1\n"),
	},
	"file-txt": {
		name: "notes.txt",
		mediaType: "text/plain",
		bytes: Buffer.from("codex-attachment-text\n"),
	},
	"file-png": {
		name: "screen.png",
		mediaType: "image/png",
		bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
	},
	"file-svg": {
		name: "vector.svg",
		mediaType: "image/svg+xml",
		bytes: Buffer.from("<svg></svg>"),
	},
};

function codexAttachmentBridge(reads: string[] = []) {
	return {
		readInput: async (fileId: string) => {
			reads.push(fileId);
			const fixture = codexAttachments[fileId];
			if (!fixture) throw new Error("RUNTIME_FILE_INPUT_NOT_AUTHORIZED");
			return {
				fileId,
				descriptor: {
					name: fixture.name,
					mediaType: fixture.mediaType,
					sizeBytes: fixture.bytes.byteLength,
					sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array(fixture.bytes));
						controller.close();
					},
				}),
			};
		},
		revalidate: () => {},
		writeResult: async () => {
			throw new Error("unused");
		},
	};
}

function codexManifest(fileIds: readonly string[]) {
	return [
		"Attachments (saved in your workspace; paths are relative to your workspace root):",
		...fileIds.map((fileId) => {
			const fixture = codexAttachments[fileId];
			if (!fixture) throw new Error();
			return `- name: "${fixture.name}", media type: ${fixture.mediaType}, size: ${fixture.bytes.byteLength} bytes, path: ".agent-infra/attachments/${codexAttachmentRef(fileId)}/${fixture.name}"`;
		}),
	].join("\n");
}

function submitCommandV2(
	overrides: Partial<RuntimeDriverSubmitTurnCommandV2> = {},
): RuntimeDriverSubmitTurnCommandV2 {
	return {
		...submitCommand(),
		schemaVersion: 2,
		selection: {
			schemaVersion: 1,
			modelOptionId: "model-option-primary",
			reasoningLevel: "high",
		},
		...overrides,
	};
}

function stopCommand(
	nativeSessionRef: string,
): Extract<RuntimeDriverCommandV1, { kind: "stop" }> {
	return {
		schemaVersion: 1,
		kind: "stop",
		operationId: "stop-codex",
		agentId: "agent-codex",
		conversationId: "conversation-codex",
		executionId: "execution-codex",
		turnId: "turn-codex",
		sessionGeneration: 1,
		nativeSessionRef,
	};
}

function generationCancelCommand(
	nativeSessionRef: string,
): Extract<RuntimeDriverCommandV1, { kind: "generation-cancel" }> {
	return {
		...stopCommand(nativeSessionRef),
		kind: "generation-cancel",
		operationId: "generation-cancel-codex",
	};
}

function stopRequest(
	request: RuntimeSubmitTurnRequestV1,
	hostSessionRef: string,
	overrides: Partial<RuntimeStopRequestV1> = {},
): RuntimeStopRequestV1 {
	const binding = {
		agentId: request.agentId,
		actorId: request.actorId,
		channelId: request.channelId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		traceId: request.traceId,
	};
	return {
		schemaVersion: 1,
		requestId: "request-codex-stop",
		...binding,
		deliveryFence: 1,
		executionDeliveryFence: 1,
		hostSessionRef,
		stopRequestId: "stop-codex",
		grant: runtimeGrantFixture(binding, ["turn.stop"]),
		...overrides,
	};
}

/** #3375：绑定 submitCommand 原 Execution/Turn 的补充指令；operationId 即平台 messageId。 */
function supplementCommand(
	nativeSessionRef: string,
	overrides: Partial<
		Extract<RuntimeDriverCommandV1, { kind: "supplement" }>
	> = {},
): Extract<RuntimeDriverCommandV1, { kind: "supplement" }> {
	return {
		schemaVersion: 1,
		kind: "supplement",
		operationId: "message-codex",
		agentId: "agent-codex",
		conversationId: "conversation-codex",
		executionId: "execution-codex",
		turnId: "turn-codex",
		sessionGeneration: 1,
		nativeSessionRef,
		input: { text: "synthetic-supplement", attachments: [] },
		...overrides,
	};
}

function supplementRequest(
	request: RuntimeSubmitTurnRequestV1,
	hostSessionRef: string,
	overrides: Partial<RuntimeSupplementRequestV1> = {},
): RuntimeSupplementRequestV1 {
	const binding = {
		agentId: request.agentId,
		actorId: request.actorId,
		channelId: request.channelId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		traceId: request.traceId,
	};
	return {
		schemaVersion: 1,
		requestId: "request-codex-supplement",
		...binding,
		deliveryFence: 1,
		executionDeliveryFence: 1,
		hostSessionRef,
		messageId: "message-codex",
		grant: runtimeGrantFixture(binding, ["turn.supplement"]),
		input: { text: "synthetic-supplement", attachments: [] },
		...overrides,
	};
}

function generationCancelRequest(
	request: RuntimeSubmitTurnRequestV1,
	hostSessionRef: string,
	overrides: Partial<RuntimeGenerationCancelRequestV1> = {},
): RuntimeGenerationCancelRequestV1 {
	const binding = {
		agentId: request.agentId,
		actorId: request.actorId,
		channelId: request.channelId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		traceId: request.traceId,
	};
	return {
		schemaVersion: 1,
		requestId: "request-codex-generation-cancel",
		...binding,
		deliveryFence: 1,
		hostSessionRef,
		tombstoneId: "generation-codex",
		grant: runtimeGrantFixture(binding, ["generation.cancel"]),
		...overrides,
	};
}

function driverOptions(
	path: string,
	configVersion = "synthetic-config-1",
	installedSkill?: CodexInstalledSkillDescriptorV1,
) {
	return {
		path,
		configVersion,
		defaultModelOptionId: "model-option-primary",
		defaultReasoningLevel: "high",
		modelOptions: [
			{
				modelOptionId: "model-option-primary",
				model: "gpt-5.3-codex",
				reasoningLevels: ["high"],
			},
			{
				modelOptionId: "model-option-alternate",
				model: "gpt-5.2-codex",
				reasoningLevels: ["low"],
			},
		],
		...(installedSkill ? { installedSkill } : {}),
	};
}

function productionDriverOptions(path: string) {
	const options = driverOptions(path);
	return {
		...options,
		isolationMode: "container-boundary" as const,
		containerBoundary: syntheticCodexContainerBoundary(
			"agent-codex",
			"conversation-codex",
		),
		authorizeExternalAction: async () => {},
		modelOptions: options.modelOptions.map((option) => ({
			...option,
			...upstreamModelAccess,
		})),
	};
}

function installedSkillDescriptor(configVersion = "synthetic-config-1") {
	return {
		schemaVersion: 1,
		manifestSha256:
			"9bbef33672b700f43a6e700263a51fef1a0d534d44bf9d4940af84006f37c2d0",
		manifest: {
			schemaVersion: 1,
			name: "workspace-summary",
			version: "0.1.0-candidate.1",
			source: {
				repository: "AgoraIO-Extensions/agent-infra",
				path: "deploy/runtime/skills/workspace-summary",
			},
			runtime: {
				kind: "codex",
				version: "0.153.0",
				upstreamCommit: "41e22fee981a63b3698df7ed36bad393cda24715",
			},
			extraRoot: "/opt/codex/agent-infra-skills",
			packageRoot: "/opt/codex/agent-infra-skills/workspace-summary",
			entryPath: "/opt/codex/agent-infra-skills/workspace-summary/SKILL.md",
			files: [
				{
					path: "SKILL.md",
					sizeBytes: 1373,
					sha256:
						"af9ba615c92dcf53c6d5742b3d6043e4452b4499e0cdb561f4748033881472b2",
				},
			],
			packageDigest: {
				algorithm: "sha256-json-file-inventory-v1",
				sha256:
					"1ab20d81137fec09e015d9eadf953b37f4514c3b2cc02ead0dd879e7c2a86889",
			},
		},
		deployment: {
			configVersion,
			// A real main commit is a fixture value, not proof of an installed image.
			imageSourceRevision: "c3703372198d7b7de5d6d52aec90f7de45507d9e",
		},
	} satisfies CodexInstalledSkillDescriptorV1;
}

function internalModel(modelOptionId: string, model: string) {
	return `${createHash("sha256").update(modelOptionId).digest("hex")}/${model}`;
}

function openDriver(
	path: string,
	bridge: TestCodexBridge,
	onOpen?: (options: CodexAppServerBridgeOptions) => void,
	configVersion?: string,
	installedSkill?: CodexInstalledSkillDescriptorV1,
) {
	return openCodexRuntimeDriverForTest(
		driverOptions(path, configVersion, installedSkill),
		async (options) => {
			onOpen?.(options);
			return bridge;
		},
	);
}

function configReadResult(
	overrides: {
		config?: Record<string, unknown>;
		origins?: Record<string, unknown>;
	} = {},
) {
	return {
		config: {
			model: "gpt-5.3-codex",
			model_reasoning_effort: "high",
			mcp_servers: {},
			plugins: {},
			marketplaces: {},
			features: { plugins: false },
			...overrides.config,
		},
		origins: {
			model: { name: { type: "sessionFlags" }, version: "1" },
			model_reasoning_effort: { name: { type: "sessionFlags" }, version: "1" },
			"features.plugins": {
				name: { type: "sessionFlags" },
				version: "1",
			},
			...overrides.origins,
		},
	};
}

const upstreamModelAccess = {
	endpoint: "http://127.0.0.1:8080/approved/v1",
	credential: "synthetic-active-credential",
};

function sessionFlagOrigin() {
	return { name: { type: "sessionFlags" }, version: "1" };
}

function modelAccessConfigReadResult(
	modelAccess: CodexModelAccess,
	model = internalModel("model-option-primary", "gpt-5.3-codex"),
	reasoningEffort = "high",
) {
	const configuredProvider = {
		name: "Agent Infra Active Model",
		base_url: modelAccess.endpoint,
		env_key: "AGENT_INFRA_CODEX_MODEL_CREDENTIAL",
		wire_api: "responses",
		requires_openai_auth: false,
		supports_websockets: false,
		request_max_retries: 0,
		stream_max_retries: 0,
	};
	const provider = {
		...configuredProvider,
		env_key_instructions: null,
		experimental_bearer_token: null,
		auth: null,
		aws: null,
		query_params: null,
		http_headers: null,
		env_http_headers: null,
		stream_idle_timeout_ms: null,
		websocket_connect_timeout_ms: null,
		supports_standalone_web_search: false,
	};
	return configReadResult({
		config: {
			model,
			model_reasoning_effort: reasoningEffort,
			model_provider: "agent_infra",
			model_providers: { agent_infra: provider },
		},
		origins: {
			model_provider: sessionFlagOrigin(),
			...Object.fromEntries(
				Object.keys(configuredProvider).map((key) => [
					`model_providers.agent_infra.${key}`,
					sessionFlagOrigin(),
				]),
			),
		},
	});
}

/** 按固定 Codex 的 config/read 形状写入官方 lane 配置：嵌套对象，数组按元素记录来源。 */
function applyOfficialLaneConfig(result: {
	config: Record<string, unknown>;
	origins: Record<string, unknown>;
}) {
	for (const [key, value] of Object.entries(CODEX_OFFICIAL_LANE_CONFIG)) {
		const parts = key.split(".");
		let target = result.config;
		for (const part of parts.slice(0, -1)) {
			target[part] ??= {};
			target = target[part] as Record<string, unknown>;
		}
		target[parts.at(-1) as string] = structuredClone(value);
		if (Array.isArray(value))
			for (const index of value.keys())
				result.origins[`${key}.${index}`] = sessionFlagOrigin();
		else result.origins[key] = sessionFlagOrigin();
	}
	return result;
}

function openOfficialLaneDriver(path: string, bridge: TestCodexBridge) {
	return openCodexRuntimeDriverForTest(
		{
			...driverOptions(path),
			nativeLane: "official-model-only",
			authorizeExternalAction: async () => ({ revalidate: () => {} }),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing loopback access");
			bridge.setConfigReadResult(
				applyOfficialLaneConfig(
					modelAccessConfigReadResult(options.modelAccess) as {
						config: Record<string, unknown>;
						origins: Record<string, unknown>;
					},
				),
			);
			return bridge;
		},
	);
}

function openDriverWithModelAccess(
	path: string,
	bridge: TestCodexBridge,
	onOpen?: (options: CodexAppServerBridgeOptions) => void,
) {
	return openCodexRuntimeDriverForTest(
		{
			...driverOptions(path),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing loopback access");
			bridge.setConfigReadResult(
				modelAccessConfigReadResult(options.modelAccess),
			);
			onOpen?.(options);
			return bridge;
		},
	);
}

function openDriverWithModelEndpoint(
	path: string,
	bridge: TestCodexBridge,
	endpoint: string,
	onOpen?: (options: CodexAppServerBridgeOptions) => void,
	configVersion?: string,
	credential: string | null = upstreamModelAccess.credential,
	authorizeExternalAction?: CodexRuntimeDriverOptions["authorizeExternalAction"],
	waitForInitialModelRequest = false,
	observeModelTransportFailure?: CodexRuntimeDriverOptions["observeModelTransportFailure"],
) {
	modelTransportTestHooks.waitForInitialModelRequest =
		waitForInitialModelRequest;
	return openCodexRuntimeDriverForTest(
		{
			...driverOptions(path, configVersion),
			...(authorizeExternalAction ? { authorizeExternalAction } : {}),
			...(observeModelTransportFailure ? { observeModelTransportFailure } : {}),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				endpoint,
				credential: credential ?? undefined,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing loopback access");
			bridge.setConfigReadResult(
				modelAccessConfigReadResult(options.modelAccess),
			);
			onOpen?.(options);
			return bridge;
		},
	);
}

async function listen(server: Server) {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("missing address");
	return `http://127.0.0.1:${address.port}/v1`;
}

function modelRequest(
	modelAccess: CodexModelAccess,
	bridge: TestCodexBridge,
	nativeTurnId = bridge.nativeTurnId,
	model = internalModel("model-option-primary", "gpt-5.3-codex"),
) {
	return fetch(`${modelAccess.endpoint}/responses`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${modelAccess.credential}`,
			"x-client-request-id": bridge.nativeThreadId,
			"x-codex-turn-metadata": JSON.stringify({
				thread_id: bridge.nativeThreadId,
				turn_id: nativeTurnId,
			}),
		},
		body: JSON.stringify({
			model,
			stream: true,
		}),
	});
}

function completedEvent() {
	return `data: ${JSON.stringify({
		type: "response.completed",
		response: { id: "response-synthetic", status: "completed" },
	})}\n\n`;
}

/**
 * 固定 Codex 0.153.0 app-server v2 `UserInput` 的全部变体名（`TurnStartParams.input`）。
 * 测试 bridge 用它像真实 app-server 一样拒绝未知变体（#3349）。
 */
const codexUserInputTypesV2: ReadonlySet<string> = new Set([
	"text",
	"image",
	"localImage",
	"audio",
	"localAudio",
	"skill",
	"mention",
]);

class TestCodexBridge {
	readonly requests: { method: string; params: unknown }[] = [];
	readonly responses: CodexAppServerFrame[] = [];
	beforeInterrupt?: () => Promise<void>;
	interruptError?: { code: number; message: string };
	resumeError?: { code: number; message: string };
	environmentStatus = "ready";
	holdEnvironmentStatus = false;

	private readonly queuedFrames: CodexAppServerFrame[] = [];
	private readonly processingReceipts = new Map<
		CodexAppServerFrame,
		{ resolve: () => void; reject: (error: Error) => void }
	>();
	private readonly heldTurnsListRequestIds: number[] = [];
	private readonly heldTurnStartRequestIds: number[] = [];
	private wake?: () => void;
	private notificationRead?: () => void;
	private closed = false;
	private turnStatus: CodexTurnStatus = "inProgress";
	private holdTurnStartResponses = false;
	private holdTurnsListResponses = false;
	private turnsListHeld?: () => void;
	private holdTurnsListSend = false;
	private turnsListResult?: unknown;
	private turnsListError?: { code: number; message: string };
	private nextTurnsListError?: { code: number; message: string };
	private itemsListPages?: TestItemsListPage[];
	modelListPages?: Record<string, unknown>[];
	private turnStartCount = 0;
	private duplicateNextNativeTurnId = false;
	private dropThreadStartResponse = false;
	private holdThreadStartResponses = false;
	private dropThreadResumeResponse = false;
	private terminalStatusOnThreadResume?: Exclude<CodexTurnStatus, "inProgress">;
	private dropInterruptResponse = false;
	private nextTurnStartError?: { code: number; message: string };
	/** #3375：最近一次 turn/start 返回的原生 Turn；重开的 bridge 沿用构造时的 Turn。 */
	private activeNativeTurnId: string;
	private nextSteerError?: { code: number; message: string; data?: unknown };
	private dropSteerResponse = false;
	private holdSteerResponses = false;
	private readonly heldSteerRequestIds: number[] = [];
	private interruptTerminalStatus?: Exclude<CodexTurnStatus, "inProgress">;
	private configReadResult: Record<string, unknown> = configReadResult();

	constructor(
		readonly nativeThreadId = "codex-native-thread-private",
		readonly nativeTurnId = "codex-native-turn-private",
		private readonly closeOnTurnStart = false,
	) {
		this.activeNativeTurnId = nativeTurnId;
	}

	async send(frame: CodexAppServerFrame) {
		const { id, method, params } = frame;
		if (
			(typeof id === "string" ||
				(typeof id === "number" && Number.isSafeInteger(id))) &&
			!("method" in frame) &&
			("error" in frame || "result" in frame)
		) {
			this.responses.push(frame);
			return;
		}
		if (
			typeof id !== "number" ||
			!Number.isSafeInteger(id) ||
			typeof method !== "string"
		) {
			throw new Error("Expected a Codex JSON-RPC request");
		}
		this.requests.push({ method, params });
		if (method === "initialize") {
			this.respond(id, {});
			return;
		}
		if (method === "config/read") {
			this.respond(id, this.configReadResult);
			return;
		}
		if (method === "environment/info" || method === "environment/status") {
			if (method === "environment/status" && this.holdEnvironmentStatus) return;
			this.respond(
				id,
				method === "environment/info" ? {} : { status: this.environmentStatus },
			);
			return;
		}
		if (method === "model/list") {
			if (this.modelListPages) {
				this.respond(id, this.modelListPages.shift());
				return;
			}
			this.respond(id, {
				data: [
					{
						model: "gpt-5.3",
						supportedReasoningEfforts: [
							{ reasoningEffort: "high", description: "Synthetic high" },
							{ reasoningEffort: "ultra", description: "Synthetic ultra" },
						],
					},
					{
						model: "gpt-5.3-codex",
						supportedReasoningEfforts: [
							{ reasoningEffort: "high", description: "Synthetic high" },
						],
					},
					{
						model: "gpt-5.2-codex",
						supportedReasoningEfforts: [
							{ reasoningEffort: "low", description: "Synthetic low" },
						],
					},
				],
				nextCursor: null,
			});
			return;
		}
		if (method === "thread/start") {
			// 不响应：模拟原生会话启动仍在等待（同进程在途，或进程在此期间被杀）。
			if (this.holdThreadStartResponses) return;
			if (this.dropThreadStartResponse) {
				await this.close();
				return;
			}
			this.respond(id, { thread: { id: this.nativeThreadId } });
			return;
		}
		if (method === "thread/resume") {
			if (this.resumeError) {
				this.push({ id, error: this.resumeError });
				return;
			}
			if (this.dropThreadResumeResponse) {
				await this.close();
				return;
			}
			if (this.terminalStatusOnThreadResume) {
				const status = this.terminalStatusOnThreadResume;
				this.terminalStatusOnThreadResume = undefined;
				this.push({
					method: "turn/completed",
					params: {
						threadId: this.nativeThreadId,
						turn: { id: this.nativeTurnId, status, items: [] },
					},
				});
			}
			this.respond(id, { thread: { id: this.nativeThreadId } });
			return;
		}
		if (method === "thread/turns/list") {
			if (this.holdTurnsListSend) return new Promise<void>(() => {});
			if (this.holdTurnsListResponses) {
				this.heldTurnsListRequestIds.push(id);
				this.turnsListHeld?.();
				this.turnsListHeld = undefined;
				return;
			}
			this.respondTurnsList(id);
			return;
		}
		if (method === "thread/items/list") {
			this.respondItemsList(id);
			return;
		}
		if (method === "turn/start") {
			// #3349：与固定 Codex app-server 一致，未知的 UserInput 变体按 -32600 拒绝。
			const unknownInput = (
				(params as { input?: unknown } | undefined)?.input as
					| { type?: unknown }[]
					| undefined
			)?.find(
				(item) =>
					typeof item?.type !== "string" ||
					!codexUserInputTypesV2.has(item.type),
			);
			if (unknownInput) {
				this.push({
					id,
					error: {
						code: -32_600,
						message: `Invalid request: unknown variant \`${String(unknownInput.type)}\``,
					},
				});
				return;
			}
			if (this.nextTurnStartError) {
				const error = this.nextTurnStartError;
				this.nextTurnStartError = undefined;
				this.push({
					id,
					error,
				});
				return;
			}
			if (this.closeOnTurnStart) {
				await this.close();
				return;
			}
			if (this.holdTurnStartResponses) {
				this.heldTurnStartRequestIds.push(id);
				return;
			}
			const nativeTurnId = this.nextNativeTurnId();
			this.activeNativeTurnId = nativeTurnId;
			this.respond(id, {
				turn: { id: nativeTurnId, status: "inProgress" },
			});
			this.push({
				method: "turn/started",
				params: {
					threadId: this.nativeThreadId,
					turn: { id: nativeTurnId, status: "inProgress", items: [] },
				},
			});
			return;
		}
		if (method === "turn/steer") {
			// #3375：与固定 Codex 0.153.0 app-server 的 turn_steer 一致：未知 UserInput 变体、
			// 无活跃 Turn 或 expectedTurnId 不符都以 invalid request 拒绝；接受时返回活跃 Turn。
			const steer = params as
				| { expectedTurnId?: unknown; input?: { type?: unknown }[] }
				| undefined;
			const unknownInput = steer?.input?.find(
				(item) =>
					typeof item?.type !== "string" ||
					!codexUserInputTypesV2.has(item.type),
			);
			if (unknownInput) {
				this.push({
					id,
					error: {
						code: -32_600,
						message: `Invalid request: unknown variant \`${String(unknownInput.type)}\``,
					},
				});
				return;
			}
			if (this.nextSteerError) {
				const error = this.nextSteerError;
				this.nextSteerError = undefined;
				this.push({ id, error });
				return;
			}
			if (this.dropSteerResponse) {
				this.dropSteerResponse = false;
				await this.close();
				return;
			}
			if (this.holdSteerResponses) {
				this.heldSteerRequestIds.push(id);
				return;
			}
			if (this.turnStatus !== "inProgress") {
				this.push({
					id,
					error: { code: -32_600, message: "no active turn to steer" },
				});
				return;
			}
			if (steer?.expectedTurnId !== this.activeNativeTurnId) {
				this.push({
					id,
					error: {
						code: -32_600,
						message: `expected active turn id \`${String(steer?.expectedTurnId)}\` but found \`${this.activeNativeTurnId}\``,
					},
				});
				return;
			}
			this.respond(id, { turnId: this.activeNativeTurnId });
			return;
		}
		if (method === "turn/interrupt") {
			await this.beforeInterrupt?.();
			if (this.interruptError) {
				this.push({ id, error: this.interruptError });
				return;
			}
			if (this.interruptTerminalStatus) {
				this.turnStatus = this.interruptTerminalStatus;
			}
			if (this.dropInterruptResponse) {
				this.dropInterruptResponse = false;
				await this.close();
				return;
			}
			this.respond(id, {});
			return;
		}
		throw new Error(`Unexpected Codex JSON-RPC method: ${method}`);
	}

	setTurnStatus(status: CodexTurnStatus) {
		this.turnStatus = status;
	}

	setTurnsListResult(result: unknown) {
		this.turnsListResult = structuredClone(result);
		this.turnsListError = undefined;
	}

	setTurnsListError(error: { code: number; message: string }) {
		this.turnsListError = { ...error };
		this.turnsListResult = undefined;
	}

	rejectNextTurnsList(error: { code: number; message: string }) {
		this.nextTurnsListError = { ...error };
	}

	setConfigReadResult(result: Record<string, unknown>) {
		this.configReadResult = structuredClone(result);
	}

	setItemsListPages(pages: TestItemsListPage[]) {
		this.itemsListPages = structuredClone(pages);
	}

	duplicateNextTurnResponse() {
		this.duplicateNextNativeTurnId = true;
	}

	continueAfterPersistedTurn() {
		this.turnStartCount = 1;
	}

	dropNextThreadStartResponse() {
		this.dropThreadStartResponse = true;
	}

	holdThreadStart() {
		this.holdThreadStartResponses = true;
	}

	dropNextThreadResumeResponse() {
		this.dropThreadResumeResponse = true;
	}

	completeOnThreadResume(status: Exclude<CodexTurnStatus, "inProgress">) {
		this.terminalStatusOnThreadResume = status;
	}

	dropNextInterruptResponse() {
		this.dropInterruptResponse = true;
	}

	/** #3375：下一次 turn/steer 返回给定的 JSON-RPC 错误。 */
	rejectNextSteer(error: { code: number; message: string; data?: unknown }) {
		this.nextSteerError = structuredClone(error);
	}

	/** #3375：下一次 turn/steer 已写出但响应丢失（传输断开）。 */
	dropNextSteerResponse() {
		this.dropSteerResponse = true;
	}

	/** #3375：turn/steer 一直不响应，用于触发 Driver 的请求超时。 */
	holdSteer() {
		this.holdSteerResponses = true;
	}

	pendingSteerCount() {
		return this.heldSteerRequestIds.length;
	}

	steerRequests() {
		return this.requests.filter(({ method }) => method === "turn/steer");
	}

	rejectNextSelectedTurn(
		error = {
			code: -32_600,
			message: "invalid thread settings override: synthetic selection",
		},
	) {
		this.nextTurnStartError = error;
	}

	completeOnInterrupt(status: Exclude<CodexTurnStatus, "inProgress">) {
		this.interruptTerminalStatus = status;
	}

	holdTurnsList() {
		this.holdTurnsListResponses = true;
		return new Promise<void>((resolve) => {
			this.turnsListHeld = resolve;
		});
	}

	holdTurnStart() {
		this.holdTurnStartResponses = true;
	}

	pendingTurnStartCount() {
		return this.heldTurnStartRequestIds.length;
	}

	respondToHeldTurnStart(status: CodexTurnStatus = "inProgress") {
		const id = this.heldTurnStartRequestIds.shift();
		if (id === undefined) throw new Error("No held turn-start request");
		this.respond(id, {
			turn: { id: this.nextNativeTurnId(), status },
		});
	}

	holdTurnsListRequestSend() {
		this.holdTurnsListSend = true;
	}

	pendingTurnsListCount() {
		return this.heldTurnsListRequestIds.length;
	}

	isClosed() {
		return this.closed;
	}

	respondToHeldTurnsList(kind: "error" | "missing-result") {
		const id = this.heldTurnsListRequestIds.shift();
		if (id === undefined) throw new Error("No held thread/turns/list request");
		if (kind === "error") {
			this.push({
				id,
				error: { code: -32_000, message: "synthetic protocol error" },
			});
			return;
		}
		this.push({ id });
	}

	respondToHeldTurnsListWithError(
		error: { code: number; message: string },
		index = 0,
	) {
		const id = this.heldTurnsListRequestIds.splice(index, 1)[0];
		if (id === undefined) throw new Error("No held thread/turns/list request");
		this.push({ id, error: { ...error } });
	}

	respondToHeldTurnsListWithStatus(status: CodexTurnStatus, index = 0) {
		const id = this.heldTurnsListRequestIds.splice(index, 1)[0];
		if (id === undefined) throw new Error("No held thread/turns/list request");
		this.respond(id, {
			data: [{ id: this.nativeTurnId, status, items: [] }],
		});
	}

	respondToHeldTurnsListWithInvalidData(index = 0) {
		const id = this.heldTurnsListRequestIds.splice(index, 1)[0];
		if (id === undefined) throw new Error("No held thread/turns/list request");
		this.respond(id, { data: "invalid" });
	}

	emitNotification(status: CodexTurnStatus = "inProgress") {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push({
				method: "turn/started",
				params: {
					threadId: this.nativeThreadId,
					turn: {
						id: this.nativeTurnId,
						status,
						items: [],
					},
				},
			});
		});
	}

	emitServerRequest(method: string, params: Record<string, unknown>) {
		this.push({
			id: "native-tool-request-private",
			method,
			params,
		});
	}

	emitAgentMessageDelta(delta: string) {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push({
				method: "item/agentMessage/delta",
				params: {
					threadId: this.nativeThreadId,
					turnId: this.nativeTurnId,
					itemId: "codex-native-item-private",
					delta,
				},
			});
		});
	}

	emitTurnCompleted(status: Exclude<CodexTurnStatus, "inProgress">) {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push({
				method: "turn/completed",
				params: {
					threadId: this.nativeThreadId,
					turn: {
						id: this.nativeTurnId,
						status,
						items: [],
					},
				},
			});
		});
	}

	emitAgentMessageCompleted(
		text: string,
		itemId = "codex-native-item-private",
	) {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push({
				method: "item/completed",
				params: {
					threadId: this.nativeThreadId,
					turnId: this.nativeTurnId,
					completedAtMs: 1,
					item: { type: "agentMessage", id: itemId, text },
				},
			});
		});
	}

	/** #2980：固定 0.153.0 schema 的思考过程增量帧。 */
	emitReasoningDelta(
		kind: "raw" | "summary",
		delta: string,
		{ itemId = "codex-native-reasoning-private", index = 0 } = {},
	) {
		return this.emitFrame({
			method:
				kind === "raw"
					? "item/reasoning/textDelta"
					: "item/reasoning/summaryTextDelta",
			params: {
				threadId: this.nativeThreadId,
				turnId: this.nativeTurnId,
				itemId,
				delta,
				[kind === "raw" ? "contentIndex" : "summaryIndex"]: index,
			},
		});
	}

	emitReasoningSummaryPartAdded(
		summaryIndex: number,
		itemId = "codex-native-reasoning-private",
	) {
		return this.emitFrame({
			method: "item/reasoning/summaryPartAdded",
			params: {
				threadId: this.nativeThreadId,
				turnId: this.nativeTurnId,
				itemId,
				summaryIndex,
			},
		});
	}

	emitReasoningCompleted(
		parts: { summary?: unknown; content?: unknown },
		itemId = "codex-native-reasoning-private",
	) {
		return this.emitFrame({
			method: "item/completed",
			params: {
				threadId: this.nativeThreadId,
				turnId: this.nativeTurnId,
				completedAtMs: 1,
				item: { type: "reasoning", id: itemId, ...parts },
			},
		});
	}

	emitFileChangeCompleted(path: string) {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push({
				method: "item/completed",
				params: {
					threadId: this.nativeThreadId,
					turnId: this.nativeTurnId,
					item: {
						type: "fileChange",
						id: "codex-native-file-change-private",
						// 固定 0.153.0 schema 的 PatchChangeKind 是对象。
						changes: [
							{ path, kind: { type: "update", move_path: null }, diff: "@@" },
						],
						status: "completed",
					},
				},
			});
		});
	}

	emitFrame(frame: CodexAppServerFrame) {
		return new Promise<void>((resolve) => {
			this.notificationRead = resolve;
			this.push(frame);
		});
	}

	/** #3201：固定 0.153.0 schema 的 item 生命周期通知。 */
	emitNativeItem(
		method: "item/started" | "item/completed",
		item: Record<string, unknown>,
	) {
		return this.emitFrame({
			method,
			params: {
				threadId: this.nativeThreadId,
				turnId: this.nativeTurnId,
				...(method === "item/started"
					? { startedAtMs: 1_000 }
					: { completedAtMs: 1_250 }),
				item,
			},
		});
	}

	emitFrameAndWaitForProcessing(frame: CodexAppServerFrame) {
		return new Promise<void>((resolve, reject) => {
			if (this.closed) {
				reject(new Error("Bridge closed before frame processing completed"));
				return;
			}
			this.processingReceipts.set(frame, { resolve, reject });
			this.push(frame);
		});
	}

	frames(): AsyncGenerator<CodexAppServerFrame> {
		const bridge = this;
		const frames = (async function* () {
			try {
				while (true) {
					const frame = await bridge.nextFrame();
					if (!frame) return;
					yield frame;
					// CodexRpc requests another frame only after receive/onNotification.
					const receipt = bridge.processingReceipts.get(frame);
					bridge.processingReceipts.delete(frame);
					receipt?.resolve();
				}
			} finally {
				bridge.rejectProcessingReceipts();
			}
		})();
		const finish = frames.return.bind(frames);
		frames.return = (value) => {
			// Returning before the first next() does not enter the generator's finally.
			bridge.rejectProcessingReceipts();
			return finish(value);
		};
		return frames;
	}

	async close() {
		this.closed = true;
		this.rejectProcessingReceipts();
		const wake = this.wake;
		this.wake = undefined;
		wake?.();
	}

	private rejectProcessingReceipts() {
		for (const receipt of this.processingReceipts.values()) {
			receipt.reject(
				new Error("Stream ended before frame processing completed"),
			);
		}
		this.processingReceipts.clear();
	}

	private respond(id: number, result: unknown) {
		this.push({ id, result });
	}

	private respondTurnsList(id: number) {
		if (this.nextTurnsListError) {
			const error = this.nextTurnsListError;
			this.nextTurnsListError = undefined;
			this.push({ id, error });
			return;
		}
		if (this.turnsListError) {
			this.push({ id, error: this.turnsListError });
			return;
		}
		this.respond(
			id,
			this.turnsListResult ?? {
				data: [{ id: this.nativeTurnId, status: this.turnStatus, items: [] }],
			},
		);
	}

	private respondItemsList(id: number) {
		const page = this.itemsListPages?.shift() ?? { data: [] };
		this.respond(id, {
			data: page.data.map((entry) => structuredClone(entry)),
			...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
		});
	}

	private nextNativeTurnId() {
		const nativeTurnId = this.duplicateNextNativeTurnId
			? this.nativeTurnId
			: this.turnStartCount === 0
				? this.nativeTurnId
				: `${this.nativeTurnId}-${this.turnStartCount + 1}`;
		this.duplicateNextNativeTurnId = false;
		this.turnStartCount += 1;
		return nativeTurnId;
	}

	private push(frame: CodexAppServerFrame) {
		this.queuedFrames.push(frame);
		const wake = this.wake;
		this.wake = undefined;
		wake?.();
	}

	private async nextFrame() {
		while (true) {
			const frame = this.queuedFrames.shift();
			if (frame) {
				const notificationRead = this.notificationRead;
				this.notificationRead = undefined;
				notificationRead?.();
				return frame;
			}
			if (this.closed) return undefined;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
	}
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	modelTransportTestHooks.cancelTurn = undefined;
	modelTransportTestHooks.registerTurn = undefined;
	modelTransportTestHooks.waitForInitialModelRequest = false;
	modelTransportTestHooks.waitForModelRequest = undefined;
	await Promise.all(drivers.splice(0).map((driver) => driver.close()));
	executorFilesystem.root = undefined;
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
	await Promise.all(
		directories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true })),
	);
	// A blocked materialization makes its own removal fail; restore and drop it so
	// a failed assertion cannot leave restricted private bytes behind.
	await Promise.all(
		blockedInputDirectories.splice(0).map(async (blocked) => {
			await chmod(blocked, 0o700).catch(() => {});
			await rm(join(blocked, ".."), { recursive: true, force: true }).catch(
				() => {},
			);
		}),
	);
});

describe("Codex installed Skill descriptor receipt", () => {
	it("publishes verified installed Skill metadata in runtime capabilities", async () => {
		const descriptor = installedSkillDescriptor();
		const path = join(await runtimeDirectory(), "driver.json");
		const driver = await RuntimeBindingDriver.openBound(
			driverOptions(path, descriptor.deployment.configVersion, descriptor),
			async () => {
				throw new Error("Capability reads do not launch Codex");
			},
		);
		drivers.push(driver);
		expect(await driver.getCapabilities()).toMatchObject({
			skills: [
				{
					name: "workspace-summary",
					version: "0.1.0-candidate.1",
					manifestSha256: descriptor.manifestSha256,
					packageDigest: descriptor.manifest.packageDigest.sha256,
					readOnly: true,
				},
			],
		});
	});
	it.each([false, true])(
		"preserves original lazy admission and bridge configuration (installed=%s)",
		async (installed) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const descriptor = installedSkillDescriptor();
			const bridge = new SkillDiscoveryBridge();
			const factory = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
				if (launch.disableBundledSkills) {
					bridge.launch = Object.freeze({
						transport: bridge,
						processId: "synthetic-skill-process",
						conversationKey: launch.conversationKey,
						cwd: join(dirname(path), "workspace"),
						bundledSkillsDisabled: true,
					});
					bridge.setConfigReadResult(
						configReadResult({
							config: { skills: { bundled: { enabled: false } } },
							origins: { "skills.bundled.enabled": sessionFlagOrigin() },
						}),
					);
				}
				return bridge;
			});
			const driver = await RuntimeBindingDriver.openBound(
				{
					...driverOptions(path),
					...(installed ? { installedSkill: descriptor } : {}),
				},
				factory,
			);
			drivers.push(driver);
			expect(factory).not.toHaveBeenCalled();
			expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
				schemaVersion: 2,
				sessions: {},
				operations: {},
			});
			// Accepted input is not frozen in place or retained as mutable configuration.
			descriptor.manifest.files[0].sizeBytes = 8192;
			descriptor.deployment.configVersion = "caller-after-receipt";
			await expect(driver.execute(submitCommand())).resolves.toMatchObject({
				result: { outcome: "accepted" },
			});
			expect(factory).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					dataDirectory: `${path}.native`,
					model: "gpt-5.3-codex",
					reasoningEffort: "high",
					provenance: CODEX_APP_SERVER_V2_PROVENANCE,
					nativeBarrierRequired: false,
				}),
			);
			expect(
				bridge.requests.some(({ method }) => method.startsWith("skills/")),
			).toBe(installed);
			const state = await readFile(path, "utf8");
			expect(state).toContain("synthetic-config-1");
			expect(state).not.toContain("caller-after-receipt");
			expect(state).not.toContain("workspace-summary");
		},
	);

	it.each([
		["root schema", ["schemaVersion"], 2],
		["manifest digest type", ["manifestSha256"], 1],
		["manifest digest encoding", ["manifestSha256"], "A".repeat(64)],
		["manifest schema", ["manifest", "schemaVersion"], "1"],
		["name", ["manifest", "name"], "foreign-skill"],
		["version", ["manifest", "version"], "unknown"],
		["repository", ["manifest", "source", "repository"], "foreign/repo"],
		["source path", ["manifest", "source", "path"], "/private/secret-skill"],
		["runtime kind", ["manifest", "runtime", "kind"], "pi"],
		["runtime version", ["manifest", "runtime", "version"], "0.154.0"],
		[
			"runtime commit",
			["manifest", "runtime", "upstreamCommit"],
			"a".repeat(40),
		],
		["extra root", ["manifest", "extraRoot"], "/private/secret-skill"],
		["package root", ["manifest", "packageRoot"], "/private/secret-skill"],
		["entry path", ["manifest", "entryPath"], "/private/secret-skill"],
		["inventory type", ["manifest", "files"], {}],
		["empty inventory", ["manifest", "files"], []],
		["extra inventory", ["manifest", "files"], [{}, {}]],
		["inventory entry type", ["manifest", "files", "0"], null],
		["file path", ["manifest", "files", "0", "path"], "../SKILL.md"],
		["size type", ["manifest", "files", "0", "sizeBytes"], "1373"],
		["empty file", ["manifest", "files", "0", "sizeBytes"], 0],
		["oversize file", ["manifest", "files", "0", "sizeBytes"], 8193],
		["fractional size", ["manifest", "files", "0", "sizeBytes"], 1.5],
		["nonfinite size", ["manifest", "files", "0", "sizeBytes"], Number.NaN],
		["file digest", ["manifest", "files", "0", "sha256"], "unknown"],
		["digest algorithm", ["manifest", "packageDigest", "algorithm"], "sha256"],
		["package digest", ["manifest", "packageDigest", "sha256"], "a".repeat(65)],
		["config binding", ["deployment", "configVersion"], "another-config"],
		["source revision type", ["deployment", "imageSourceRevision"], null],
		[
			"unknown source revision",
			["deployment", "imageSourceRevision"],
			"unknown",
		],
		[
			"source revision case",
			["deployment", "imageSourceRevision"],
			"A".repeat(40),
		],
		[
			"source revision placeholder",
			["deployment", "imageSourceRevision"],
			"0".repeat(40),
		],
	] satisfies [string, string[], unknown][])(
		"rejects invalid %s before journal, transport or bridge effects",
		async (_name, keys, value) => {
			const descriptor = installedSkillDescriptor();
			let parent: object = descriptor;
			for (const key of keys.slice(0, -1)) parent = Reflect.get(parent, key);
			const key = keys.at(-1);
			if (!key) throw new Error("missing fixture property");
			Reflect.set(parent, key, value);
			await rejectsBeforeEffects(descriptor);
		},
	);

	it.each([
		{ value: null },
		{ value: 1 },
		{ value: "private-secret-body" },
		{ value: [] },
		{ value: {} },
	])("rejects malformed root %j before effects", async ({ value }) =>
		rejectsBeforeEffects(value),
	);

	it.each([
		{ keys: [] },
		{ keys: ["manifest"] },
		{ keys: ["manifest", "source"] },
		{ keys: ["manifest", "runtime"] },
		{ keys: ["manifest", "packageDigest"] },
		{ keys: ["manifest", "files", "0"] },
		{ keys: ["deployment"] },
	])("rejects missing or extra fields at %j", async ({ keys }) => {
		const descriptor = installedSkillDescriptor();
		let record: object = descriptor;
		for (const key of keys) record = Reflect.get(record, key);
		const missing = structuredClone(descriptor);
		let incomplete: object = missing;
		for (const key of keys) incomplete = Reflect.get(incomplete, key);
		Reflect.deleteProperty(incomplete, Object.keys(incomplete)[0] ?? "");
		await rejectsBeforeEffects(missing);
		Object.defineProperty(record, "unexpected", {
			value: "private-secret-body",
		});
		await rejectsBeforeEffects(descriptor);
	});

	it("rejects accessor, symbol and array properties without evaluating input code", async () => {
		const descriptor = installedSkillDescriptor();
		const getter = vi.fn(() => "private-secret-body");
		Object.defineProperty(descriptor.manifest.source, "path", { get: getter });
		await rejectsBeforeEffects(descriptor);
		expect(getter).not.toHaveBeenCalled();
		const symbolInput = installedSkillDescriptor();
		Reflect.set(symbolInput, Symbol("extra"), true);
		await rejectsBeforeEffects(symbolInput);
		const arrayInput = installedSkillDescriptor();
		Reflect.set(arrayInput.manifest.files, "extra", true);
		await rejectsBeforeEffects(arrayInput);
	});

	it.each([
		"nested value",
		"nested identity",
		"root identity",
		"original config",
		"matching changed config",
	])(
		"rejects %s changed during state open and closes only this open",
		async (mutation) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const descriptor = installedSkillDescriptor();
			const options = { ...driverOptions(path), installedSkill: descriptor };
			const factory = vi.fn(async () => new TestCodexBridge());
			const originalUpdate = DurableJsonFile.prototype.update;
			let acquired: DurableJsonFile<unknown> | undefined;
			vi.spyOn(DurableJsonFile.prototype, "update").mockImplementationOnce(
				function (this: DurableJsonFile<unknown>, change) {
					acquired = this;
					return originalUpdate.call(this, change).then((result) => {
						if (mutation === "nested value")
							descriptor.manifest.files[0].sizeBytes += 1;
						if (mutation === "nested identity")
							descriptor.manifest.files = [...descriptor.manifest.files];
						if (mutation === "root identity")
							options.installedSkill = structuredClone(descriptor);
						if (mutation.includes("config"))
							options.configVersion = "changed-config";
						if (mutation === "matching changed config")
							descriptor.deployment.configVersion = options.configVersion;
						return result;
					});
				},
			);
			const close = vi.spyOn(DurableJsonFile.prototype, "close");
			const transport = vi.spyOn(
				codexModelTransport,
				"openCodexModelTransport",
			);
			await expect(
				RuntimeBindingDriver.openBound(options, factory),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			});
			expect(factory).not.toHaveBeenCalled();
			expect(transport).not.toHaveBeenCalled();
			expect(close.mock.contexts).toEqual([acquired]);
			expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
				schemaVersion: 2,
				sessions: {},
				operations: {},
			});
		},
	);

	it("closes the acquired model transport and journal on post-transport input change", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const descriptor = installedSkillDescriptor();
		const options = {
			...driverOptions(path),
			installedSkill: descriptor,
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		};
		const factory = vi.fn(async () => new TestCodexBridge());
		const originalOpen = codexModelTransport.openCodexModelTransport;
		const listen = vi.spyOn(Server.prototype, "listen");
		const closed = Promise.withResolvers<void>();
		const releaseClose = Promise.withResolvers<void>();
		let acquiredTransport: Awaited<ReturnType<typeof originalOpen>> | undefined;
		let acquiredServer: Server | undefined;
		let acquiredClose: (() => Promise<void>) | undefined;
		let serverClosed = false;
		let realCloseCompleted = false;
		let transportClosed = 0;
		vi.spyOn(
			codexModelTransport,
			"openCodexModelTransport",
		).mockImplementationOnce(async (...args) => {
			const transport = await originalOpen(...args);
			acquiredTransport = transport;
			const close = transport.close;
			acquiredClose = close;
			const port = Number(new URL(transport.endpoint).port);
			acquiredServer = listen.mock.contexts.find((server): server is Server => {
				if (!(server instanceof Server)) return false;
				const address = server.address();
				return (
					address !== null &&
					typeof address !== "string" &&
					address.port === port
				);
			});
			if (!acquiredServer) throw new Error("missing acquired transport Server");
			acquiredServer.once("close", () => {
				serverClosed = true;
			});
			transport.close = async () => {
				transportClosed += 1;
				await close();
				realCloseCompleted = true;
				closed.resolve();
				await releaseClose.promise;
			};
			descriptor.manifest.files[0].sha256 = "a".repeat(64);
			return transport;
		});
		const journalClose = vi.spyOn(DurableJsonFile.prototype, "close");
		const opening = RuntimeBindingDriver.openBound(options, factory);
		let settled = false;
		const settlement = opening.then(
			(driver) => {
				settled = true;
				drivers.push(driver);
			},
			() => {
				settled = true;
			},
		);
		try {
			await Promise.race([closed.promise, settlement]);
			expect(realCloseCompleted).toBe(true);
			expect(serverClosed).toBe(true);
			expect(acquiredServer?.listening).toBe(false);
			expect(acquiredServer?.address()).toBeNull();
			expect(settled).toBe(false);
			expect(journalClose).not.toHaveBeenCalled();
		} finally {
			releaseClose.resolve();
			await settlement;
			await acquiredClose?.();
		}
		await expect(opening).rejects.toMatchObject({
			code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
		});
		expect(factory).not.toHaveBeenCalled();
		expect(acquiredTransport).toBeDefined();
		expect(transportClosed).toBe(1);
		expect(journalClose).toHaveBeenCalledTimes(1);
	});

	it("rejects input changed while awaiting recovery and closes the constructed Driver", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const descriptor = installedSkillDescriptor();
		const factory = vi.fn(async () => new TestCodexBridge());
		const originalRead = DurableJsonFile.prototype.read;
		vi.spyOn(DurableJsonFile.prototype, "read").mockImplementationOnce(
			function (this: DurableJsonFile<unknown>) {
				const state = originalRead.call(this);
				queueMicrotask(() => {
					descriptor.deployment.imageSourceRevision = "a".repeat(40);
				});
				return state;
			},
		);
		const driverClose = vi.spyOn(CodexRuntimeDriver.prototype, "close");
		const journalClose = vi.spyOn(DurableJsonFile.prototype, "close");
		await expect(
			RuntimeBindingDriver.openBound(
				{ ...driverOptions(path), installedSkill: descriptor },
				factory,
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_CONFIGURATION_INVALID" });
		expect(factory).not.toHaveBeenCalled();
		expect(driverClose).toHaveBeenCalledTimes(1);
		expect(journalClose).toHaveBeenCalledTimes(1);
	});

	async function rejectsBeforeEffects(value: unknown) {
		const path = join(await runtimeDirectory(), "driver.json");
		const options = driverOptions(path);
		Reflect.set(options, "installedSkill", value);
		const factory = vi.fn(async () => new TestCodexBridge());
		const update = vi.spyOn(DurableJsonFile.prototype, "update");
		const transport = vi.spyOn(codexModelTransport, "openCodexModelTransport");
		await expect(
			RuntimeBindingDriver.openBound(options, factory),
		).rejects.toMatchObject({
			code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			message: "Codex Runtime configuration is unavailable",
		});
		expect(factory).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
		await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
		update.mockRestore();
		transport.mockRestore();
	}
});

describe("TestCodexBridge processing receipt", () => {
	it("joins the exact frame only when the consumer advances after processing", async () => {
		const bridge = new TestCodexBridge();
		const unrelated = { method: "turn/started" };
		const terminal = { method: "turn/completed" };
		const unrelatedRead = bridge.emitFrame(unrelated);
		let processed = false;
		const processing = bridge
			.emitFrameAndWaitForProcessing(terminal)
			.then(() => {
				processed = true;
			});
		const frames = bridge.frames();
		try {
			expect((await frames.next()).value).toBe(unrelated);
			await unrelatedRead;
			expect(processed).toBe(false);
			expect((await frames.next()).value).toBe(terminal);
			expect(processed).toBe(false);
			const next = frames.next();
			await processing;
			expect(processed).toBe(true);
			await bridge.close();
			expect(await next).toEqual({ done: true, value: undefined });
		} finally {
			await bridge.close();
			await frames.return(undefined);
		}
	});

	it.each([
		"return before yield",
		"return after yield",
		"close before yield",
		"close after yield",
	] as const)("rejects an unprocessed exact frame on %s", async (ending) => {
		const bridge = new TestCodexBridge();
		const processing = bridge.emitFrameAndWaitForProcessing({
			method: "turn/completed",
		});
		const rejection = expect(processing).rejects.toThrow(
			"before frame processing completed",
		);
		const frames = bridge.frames();
		try {
			if (ending.endsWith("after yield")) await frames.next();
			if (ending.startsWith("return")) await frames.return(undefined);
			else await bridge.close();
			await rejection;
		} finally {
			await bridge.close();
			await frames.return(undefined);
		}
	});
});

describe("Codex Runtime Driver", () => {
	it("reads empty preparation without native business launch and never certifies persisted business work", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const bridge = new TestCodexBridge();
		class EmptyDriver extends CodexRuntimeDriver {
			static openEmpty() {
				return EmptyDriver.openWithBridge(
					{ ...driverOptions(path), authorizeExternalAction: async () => {} },
					async () => bridge,
				);
			}
		}
		const driver = await EmptyDriver.openEmpty();
		drivers.push(driver);
		const original = await readFile(path, "utf8");
		expect(driver.isBusinessStateEmpty()).toBe(true);
		expect(bridge.requests).toEqual([]);
		expect(await readFile(path, "utf8")).toBe(original);
		const executing = driver.execute(submitCommandV2());
		await vi.waitFor(() => expect(driver.isBusinessStateEmpty()).toBe(false));
		await executing;
		expect(driver.isBusinessStateEmpty()).toBe(false);
		await driver.close();
		expect(driver.isBusinessStateEmpty()).toBe(false);
	});

	it.each(["capture", "throw", "reject"] as const)(
		"correlates safe transport diagnostics without changing persisted unknown facts when telemetry %s",
		async (sink) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const endpointServer = createServer();
			const endpoint = await listen(endpointServer);
			await new Promise<void>((resolve) =>
				endpointServer.close(() => resolve()),
			);
			const canary = "PRIVATE_MODEL_KEY_BODY_ERROR_CANARY";
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const observed: unknown[] = [];
			const observer: NonNullable<
				CodexRuntimeDriverOptions["observeModelTransportFailure"]
			> = (event) => {
				observed.push(event);
				if (sink === "throw") throw new Error(canary);
				if (sink === "reject") return Promise.reject(new Error(canary));
			};
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
				undefined,
				`synthetic-credential-${canary}`,
				undefined,
				false,
				observer,
			);
			drivers.push(driver);
			const command = submitCommandV2();
			const accepted = await driver.execute(command);
			if (!loopback) throw new Error("missing model access");
			expect((await modelRequest(loopback, bridge)).status).toBe(502);
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const facts = events
				.filter((event) => event.type === "operation")
				.map((event) => event.payload as RuntimeOperationFactV2);
			expect(facts.map((fact) => fact.phase)).toEqual([
				"intent",
				"started",
				"unknown",
			]);
			const fact = facts.at(-1);
			expect(fact).toMatchObject({ failureCode: "dependency_unavailable" });
			expect(fact).not.toHaveProperty("durationMs");
			expect(fact).not.toHaveProperty("finishedAt");
			expect(observed).toEqual([
				{
					stage: "response_headers",
					errorClass: "connect_refused",
					elapsedMs: expect.any(Number),
					agentId: command.agentId,
					conversationId: command.conversationId,
					executionId: command.executionId,
					operationRef: fact?.operationRef,
					attemptRef: fact?.attemptRef,
				},
			]);
			const persisted = await readFile(path, "utf8");
			expect(persisted).not.toContain(canary);
			expect(persisted).not.toContain("connect_refused");
			expect(JSON.stringify(observed)).not.toContain(canary);
			// A diagnostic is not permission to resend the failed Turn.
			expect((await modelRequest(loopback, bridge)).status).toBe(409);
			expect(observed).toHaveLength(1);
		},
	);

	it("persists actual model intent before HTTP, preserves facts across ack/restart, and rejects foreign cursors", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		let endpointFacts: RuntimeOperationFactV2[] = [];
		const readFacts = async () => {
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			return Object.values(state.sessions).flatMap((session) =>
				Object.values(session.journals ?? {}).flatMap((journal) =>
					journal.events
						.filter((event) => event.type === "operation")
						.map((event) => event.payload as RuntimeOperationFactV2),
				),
			);
		};
		const endpoint = await listen(
			createServer(async (_request, response) => {
				endpointFacts = await readFacts();
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					`data: ${JSON.stringify({
						type: "response.completed",
						response: {
							id: "response-fact",
							status: "completed",
							usage: {
								input_tokens: 7,
								output_tokens: 3,
								total_tokens: 10,
								input_tokens_details: { cached_tokens: 2 },
							},
						},
					})}\n\n`,
				);
			}),
		);
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const guard = vi.fn(async () => {
			expect((await readFacts()).map((fact) => fact.phase)).toEqual(["intent"]);
		});
		const driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
			undefined,
			upstreamModelAccess.credential,
			guard,
		);
		drivers.push(driver);
		const accepted = await driver.execute(submitCommandV2());
		if (!loopback) throw new Error("missing model access");
		expect(await (await modelRequest(loopback, bridge)).text()).toContain(
			"response.completed",
		);
		expect(endpointFacts.some((fact) => fact.phase === "intent")).toBe(true);
		const facts = await readFacts();
		expect(facts.map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(new Set(facts.map((fact) => fact.operationRef)).size).toBe(1);
		expect(new Set(facts.map((fact) => fact.attemptRef)).size).toBe(1);
		expect(facts[2]).toMatchObject({
			kind: "model",
			model: {
				modelOptionId: "model-option-primary",
				modelId: "gpt-5.3-codex",
				reasoningLevel: "high",
			},
			usage: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 2 },
			durationMs: expect.any(Number),
		});
		expect(guard).toHaveBeenCalledWith(
			expect.objectContaining({
				nativeSessionRef: accepted.nativeSessionRef,
				executionId: "execution-codex",
				runtimeOperationId: "execution-codex",
				operationRef: facts[0]?.operationRef,
			}),
		);
		bridge.setTurnStatus("completed");
		await driver.getStatus(accepted.nativeSessionRef, "execution-codex");
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			"execution-codex",
		);
		const cursor = events.at(-1)?.cursor;
		if (!cursor || !events[0]) throw new Error("missing journal");
		await driver.acknowledgeEvents(
			accepted.nativeSessionRef,
			"execution-codex",
			cursor,
		);
		await driver.acknowledgeEvents(
			accepted.nativeSessionRef,
			"execution-codex",
			events[0].cursor,
		);
		await expect(
			driver.acknowledgeEvents(
				accepted.nativeSessionRef,
				"execution-codex",
				"foreign-cursor",
			),
		).rejects.toThrow();
		await expect(
			driver.acknowledgeEvents(
				accepted.nativeSessionRef,
				"other-execution",
				cursor,
			),
		).rejects.toThrow();
		expect(JSON.stringify(facts)).not.toContain(upstreamModelAccess.credential);
		expect(JSON.stringify(facts)).not.toContain(endpoint);
		await driver.close();
		const recovered = await openDriverWithModelEndpoint(
			path,
			new TestCodexBridge(),
			endpoint,
		);
		drivers.push(recovered);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				"execution-codex",
			),
		).toEqual(events);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				"execution-codex",
				cursor,
			),
		).toEqual([]);
		const stored = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		// Confirmed through its terminal event, the journal moved to its own file
		// with the acknowledgement it had (#1705).
		const session = stored.sessions[accepted.nativeSessionRef];
		expect(session?.journals?.[bridge.nativeTurnId]).toBeUndefined();
		const entry = session?.archivedJournals?.[bridge.nativeTurnId];
		if (!entry) throw new Error("missing archived journal");
		expect(
			(
				(await readCodexJournalArchive(
					codexJournalArchiveRoot(path),
					accepted.nativeSessionRef,
					bridge.nativeTurnId,
					entry,
				)) as StoredEventJournal & { acknowledgedCursor?: string }
			).acknowledgedCursor,
		).toBe(cursor);
	});

	it.each(["before-intent", "after-intent", "before-result"] as const)(
		"blocks blind resend across a %s persistence fault and restart",
		async (fault) => {
			const path = join(await runtimeDirectory(), "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommandV2());
			let injected = false;
			const originalUpdate = DurableJsonFile.prototype.update;
			const failure = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementation(function (this: DurableJsonFile<unknown>, change) {
					let rejectAfter = false;
					return originalUpdate
						.call(this, async (draft) => {
							const result = await change(draft);
							const state = draft as StoredCodexDriverState;
							const journal =
								state.sessions?.[accepted.nativeSessionRef]?.journals?.[
									bridge.nativeTurnId
								];
							const phase = (
								journal?.events.at(-1)?.payload as
									| RuntimeOperationFactV2
									| undefined
							)?.phase;
							if (
								!injected &&
								phase === (fault === "before-result" ? "completed" : "intent")
							) {
								injected = true;
								if (fault === "after-intent") rejectAfter = true;
								else throw new Error("synthetic durable fault");
							}
							return result;
						})
						.then((result) => {
							if (rejectAfter)
								throw new Error("synthetic process loss after commit");
							return result;
						});
				});
			if (!loopback) throw new Error("missing model access");
			const response = await modelRequest(loopback, bridge);
			expect(await response.text()).not.toContain("response.completed");
			expect(injected).toBe(true);
			expect(upstreamCalls).toBe(fault === "before-result" ? 1 : 0);
			failure.mockRestore();
			expect((await modelRequest(loopback, bridge)).status).toBe(409);
			await driver.close();
			const recoveredBridge = new TestCodexBridge();
			const recovered = await openDriverWithModelEndpoint(
				path,
				recoveredBridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(recovered);
			const facts = (
				await recovered.replayEvents(
					accepted.nativeSessionRef,
					"execution-codex",
				)
			).filter((event) => event.type === "operation");
			if (fault === "before-intent") expect(facts).toEqual([]);
			else {
				expect(facts.at(-1)?.payload).toMatchObject({
					phase: "unknown",
					failureCode:
						fault === "before-result"
							? "dependency_unavailable"
							: "recovery_unconfirmed",
				});
				expect(
					new Set(facts.map((event) => event.payload.operationRef)).size,
				).toBe(1);
				await recovered.getStatus(accepted.nativeSessionRef, "execution-codex");
				const blocked = await modelRequest(loopback, recoveredBridge);
				expect(blocked.status).not.toBe(200);
			}
			expect(upstreamCalls).toBe(fault === "before-result" ? 1 : 0);
		},
	);

	it.each(["denied", "unavailable"] as const)(
		"checks current Host authorization after durable intent and sends no model request when %s",
		async (failure) => {
			const path = join(await runtimeDirectory(), "driver.json");
			let calls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					calls += 1;
					response.end();
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const guard = vi.fn(async () => {
				if (failure === "denied")
					throw new RuntimeHostError(
						"RUNTIME_GRANT_INVALID",
						"synthetic expired lease",
						403,
					);
				throw new Error("synthetic authority storage failure");
			});
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
				undefined,
				upstreamModelAccess.credential,
				guard,
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommandV2());
			if (!loopback) throw new Error("missing model access");
			expect((await modelRequest(loopback, bridge)).status).not.toBe(200);
			expect(calls).toBe(0);
			expect(guard).toHaveBeenCalledTimes(1);
			const facts = (
				await driver.replayEvents(accepted.nativeSessionRef, "execution-codex")
			).filter((event) => event.type === "operation");
			expect(facts.map((event) => event.payload.phase)).toEqual([
				"intent",
				"failed",
			]);
			expect(facts.at(-1)?.payload.failureCode).toBe(
				`authorization_${failure}`,
			);
		},
	);

	it("rejects readiness without external action authorization before probing native capabilities", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const factory = vi.fn(async () => new TestCodexBridge());
		const driver = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			factory,
		);
		drivers.push(driver);
		const before = await readFile(path, "utf8");
		await expect(
			driver.probeReadiness(new AbortController().signal),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(factory).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe(before);
	});

	it("performs readiness initialize/config handshake in disposable storage without a business session or turn", async () => {
		class ProbeDriver extends CodexRuntimeDriver {
			static openProbe(
				options: CodexRuntimeDriverOptions,
				factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
			) {
				return ProbeDriver.openWithBridge(options, factory);
			}
		}
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const opened: CodexAppServerBridgeOptions[] = [];
		const bridges: TestCodexBridge[] = [];
		const authorize = vi.fn(async () => {});
		const driver = await ProbeDriver.openProbe(
			{ ...driverOptions(path), authorizeExternalAction: authorize },
			async (options) => {
				opened.push(options);
				const bridge = new TestCodexBridge();
				bridges.push(bridge);
				vi.spyOn(bridge, "close");
				return bridge;
			},
		);
		drivers.push(driver);
		expect(driver.isBusinessStateEmpty()).toBe(true);
		const before = await readFile(path, "utf8");
		for (let index = 0; index < 2; index++)
			expect(
				await driver.probeReadiness(new AbortController().signal),
			).toMatchObject({ modelSelection: true });
		expect(driver.isBusinessStateEmpty()).toBe(true);
		expect(opened).toHaveLength(2);
		expect(opened[0]?.dataDirectory).not.toBe(opened[1]?.dataDirectory);
		for (const [index, options] of opened.entries()) {
			expect(options.dataDirectory).not.toBe(`${path}.native`);
			await expect(readFile(options.dataDirectory)).rejects.toMatchObject({
				code: "ENOENT",
			});
			expect(bridges[index]?.requests.map((request) => request.method)).toEqual(
				["initialize", "config/read"],
			);
			expect(bridges[index]?.close).toHaveBeenCalled();
		}
		expect(authorize).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe(before);
		await expect(readFile(`${path}.native`)).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
	it.each(["config", "abort", "startup"])(
		"cleans native readiness storage/process on %s failure",
		async (failure) => {
			class ProbeDriver extends CodexRuntimeDriver {
				static openProbe(
					options: CodexRuntimeDriverOptions,
					factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
				) {
					return ProbeDriver.openWithBridge(options, factory);
				}
			}
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const controller = new AbortController();
			let probeDirectory = "";
			const bridge = new TestCodexBridge();
			const closed = vi.spyOn(bridge, "close");
			const authorize = vi.fn(async () => {});
			if (failure === "config")
				bridge.setConfigReadResult(
					configReadResult({ config: { model: "forbidden" } }),
				);
			const driver = await ProbeDriver.openProbe(
				{ ...driverOptions(path), authorizeExternalAction: authorize },
				async (options) => {
					probeDirectory = options.dataDirectory;
					if (failure === "startup")
						throw new Error("Synthetic startup failure");
					if (failure === "abort") controller.abort();
					return bridge;
				},
			);
			drivers.push(driver);
			const before = await readFile(path, "utf8");
			await expect(driver.probeReadiness(controller.signal)).rejects.toThrow();
			await expect(readFile(probeDirectory)).rejects.toMatchObject({
				code: "ENOENT",
			});
			if (failure !== "startup") expect(closed).toHaveBeenCalled();
			expect(authorize).not.toHaveBeenCalled();
			expect(
				bridge.requests.every((request) =>
					["initialize", "config/read"].includes(request.method),
				),
			).toBe(true);
			expect(await readFile(path, "utf8")).toBe(before);
		},
	);
	it("passes a deployment launch PATH only when configured without changing the process PATH", async () => {
		const directory = await runtimeDirectory();
		const processPath = process.env.PATH;
		const launchPath = "/opt/codex/bin:/usr/local/bin:/usr/bin:/bin";
		for (const configuredPath of [launchPath, undefined]) {
			let received: CodexAppServerBridgeOptions | undefined;
			const bridge = new TestCodexBridge();
			const driver = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(
						join(directory, configuredPath ? "explicit.json" : "default.json"),
					),
					...(configuredPath === undefined
						? {}
						: { launchPath: configuredPath }),
				},
				async (options) => {
					received = options;
					expect(process.env.PATH).toBe(processPath);
					return bridge;
				},
			);
			drivers.push(driver);
			expect(process.env.PATH).toBe(processPath);
			if (configuredPath === undefined)
				expect(received).not.toHaveProperty("launchPath");
			else expect(received).toHaveProperty("launchPath", launchPath);
		}
	});

	it("replaces upstream access with loopback access and revokes it on Driver close", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelAccess(path, bridge, (options) => {
			loopback = options.modelAccess;
		});
		if (!loopback) throw new Error("missing loopback access");
		expect(loopback.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(loopback.credential).not.toBe(upstreamModelAccess.credential);
		expect(await readFile(path, "utf8")).not.toContain(
			upstreamModelAccess.credential,
		);
		expect(await readFile(path, "utf8")).not.toContain(loopback.credential);
		const beforeClose = await fetch(`${loopback.endpoint}/arbitrary`, {
			method: "POST",
			headers: { authorization: `Bearer ${loopback.credential}` },
			body: "{}",
		});
		expect(beforeClose.status).toBe(404);
		await driver.close();
		await expect(
			fetch(`${loopback.endpoint}/responses`, {
				method: "POST",
				headers: { authorization: `Bearer ${loopback.credential}` },
				body: "{}",
			}),
		).rejects.toThrow();
	});

	it("fails closed when Codex reports a different model provider configuration", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		await expect(
			openDriverWithModelAccess(
				join(directory, "driver.json"),
				bridge,
				(options) => {
					if (!options.modelAccess) throw new Error("missing loopback access");
					loopback = options.modelAccess;
					const result = modelAccessConfigReadResult(options.modelAccess);
					const providers = (
						result.config as typeof result.config & {
							model_providers: Record<string, Record<string, unknown>>;
						}
					).model_providers;
					const provider = providers.agent_infra as
						| Record<string, unknown>
						| undefined;
					if (!provider) throw new Error("missing model provider fixture");
					provider.base_url = "http://127.0.0.1:1";
					bridge.setConfigReadResult(result);
				},
			),
		).rejects.toMatchObject({
			code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
		});
		if (!loopback) throw new Error("missing captured loopback access");
		await expect(
			fetch(`${loopback.endpoint}/responses`, {
				method: "POST",
				headers: { authorization: `Bearer ${loopback.credential}` },
				body: "{}",
			}),
		).rejects.toThrow();
	});

	// ADR-0029：模型与档位由保存时的真实请求判定，Driver 不再按 `model/list` 准入；
	// 未内置的模型使用 Codex 默认回退元数据。
	it.each([
		["a model outside the pinned catalog", "unverified-model", "high"],
		["an unrelated prefix extension", "gpt-5.3x", "high"],
		["a numeric prefix extension", "gpt-5.30", "high"],
		["a reasoning level the catalog does not list", "gpt-5.3-codex", "ultra"],
		["an exact built-in model", "gpt-5.3-codex", "high"],
		["a hyphen-separated built-in model", "gpt-5.3-codex-2026-01-01", "high"],
	] as const)(
		"admits routed configuration with %s without model/list",
		async (_name, model, reasoningLevel) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openCodexRuntimeDriverForTest(
				{
					path: join(directory, "driver.json"),
					configVersion: "synthetic-config-1",
					defaultModelOptionId: "model-option-primary",
					defaultReasoningLevel: reasoningLevel,
					modelOptions: [
						{
							modelOptionId: "model-option-primary",
							model,
							reasoningLevels: [reasoningLevel],
							...upstreamModelAccess,
						},
					],
				},
				async (options) => {
					if (!options.modelAccess) throw new Error("missing loopback access");
					bridge.setConfigReadResult(
						modelAccessConfigReadResult(
							options.modelAccess,
							internalModel("model-option-primary", model),
							reasoningLevel,
						),
					);
					return bridge;
				},
			);
			drivers.push(driver);
			await driver.execute(
				submitCommandV2({
					selection: {
						schemaVersion: 1,
						modelOptionId: "model-option-primary",
						reasoningLevel,
					},
				}),
			);
			expect(
				bridge.requests.some(({ method }) => method === "model/list"),
			).toBe(false);
			expect(
				bridge.requests.find(({ method }) => method === "turn/start")?.params,
			).toMatchObject({
				model: internalModel("model-option-primary", model),
				effort: reasoningLevel,
			});
		},
	);

	it("keeps duplicate real models distinct when one conversation changes option", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const options: CodexRuntimeDriverOptions = {
			path: join(directory, "driver.json"),
			configVersion: "synthetic-config-1",
			defaultModelOptionId: "model-option-primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "model-option-primary",
					model: "gpt-5.3-codex",
					reasoningLevels: ["high"],
					endpoint: "http://127.0.0.1:8080/one/v1",
					credential: "synthetic-credential-one",
				},
				{
					modelOptionId: "model-option-alternate",
					model: "gpt-5.3-codex",
					reasoningLevels: ["high"],
					endpoint: "http://127.0.0.1:8080/two/v1",
					credential: "synthetic-credential-two",
				},
			],
		};
		const driver = await openCodexRuntimeDriverForTest(
			options,
			async (bridgeOptions) => {
				if (!bridgeOptions.modelAccess)
					throw new Error("missing loopback access");
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(bridgeOptions.modelAccess),
				);
				return bridge;
			},
		);
		drivers.push(driver);
		const first = await driver.execute(submitCommandV2());
		bridge.setTurnStatus("completed");
		await driver.getStatus(first.nativeSessionRef, "execution-codex");

		await driver.execute(
			submitCommandV2({
				operationId: "execution-codex-alternate",
				executionId: "execution-codex-alternate",
				turnId: "turn-codex-alternate",
				nativeSessionRef: first.nativeSessionRef,
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-alternate",
					reasoningLevel: "high",
				},
			}),
		);

		expect(
			bridge.requests
				.filter(({ method }) => method === "turn/start")
				.map(({ params }) => (params as { model?: unknown }).model),
		).toEqual([
			internalModel("model-option-primary", "gpt-5.3-codex"),
			internalModel("model-option-alternate", "gpt-5.3-codex"),
		]);
	});

	it("consumes the V4 bearer authentication field without routing it to native", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const opened = await openCodexRuntimeDriverForTest(
			{
				path: join(directory, "driver.json"),
				configVersion: "synthetic-config-1",
				defaultModelOptionId: "model-option-primary",
				defaultReasoningLevel: "high",
				modelOptions: [
					{
						modelOptionId: "model-option-primary",
						model: "gpt-5.3-codex",
						reasoningLevels: ["high"],
						endpoint: "https://model.invalid/v1",
						authentication: "bearer",
					},
				],
			},
			async (options) => {
				if (!options.modelAccess) throw new Error("missing loopback access");
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(options.modelAccess),
				);
				return bridge;
			},
		);
		drivers.push(opened);
		await opened.execute(submitCommandV2());
		expect(
			bridge.requests.find(({ method }) => method === "turn/start")?.params,
		).toMatchObject({
			model: internalModel("model-option-primary", "gpt-5.3-codex"),
		});
	});

	it.each([undefined, null, 123])(
		"redacts an invalid deployment path %s before launch",
		async (path) => {
			await expect(
				CodexRuntimeDriver.open(driverOptions(path as unknown as string)),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_STATE_INVALID",
				message: "Codex Runtime session state is unavailable",
			});
		},
	);

	it.each([
		["missing options", undefined],
		["empty options", []],
		[
			"missing default model",
			[
				{
					modelOptionId: "model-option-alternate",
					model: "gpt-5.2-codex",
					reasoningLevels: ["low"],
				},
			],
		],
		[
			"missing default reasoning",
			[
				{
					modelOptionId: "model-option-primary",
					model: "gpt-5.3-codex",
					reasoningLevels: ["low"],
				},
			],
		],
	] as const)(
		"rejects %s before opening Codex",
		async (_name, modelOptions) => {
			const directory = await runtimeDirectory();
			const options = {
				...driverOptions(join(directory, "driver.json")),
				modelOptions,
			} as unknown as CodexRuntimeDriverOptions;
			let opened = false;

			await expect(
				openCodexRuntimeDriverForTest(options, async () => {
					opened = true;
					return new TestCodexBridge();
				}),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
				message: "Codex Runtime configuration is unavailable",
			});
			expect(opened).toBe(false);
		},
	);

	it("initializes one bounded Codex Session and Turn without leaking native references", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		let openedWith: CodexAppServerBridgeOptions | undefined;
		const driver = await openDriver(
			join(directory, "driver.json"),
			bridge,
			(options) => {
				openedWith = options;
			},
		);
		drivers.push(driver);
		const runtimeHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequest();

		const response = await runtimeHost.submitTurn(request);

		expect(openedWith).toEqual({
			isolationMode: undefined,
			officialLane: false,
			model: "gpt-5.3-codex",
			reasoningEffort: "high",
			provenance: CODEX_APP_SERVER_V2_PROVENANCE,
			nativeBarrierRequired: false,
			dataDirectory: `${join(directory, "driver.json")}.native`,
			// Native storage is selected by the server-resolved binding only.
			conversationKey: codexConversationKey({
				agentId: "agent-codex",
				conversationId: "conversation-codex",
				sessionGeneration: 1,
			}),
		});
		expect(bridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
			"thread/start",
			"turn/start",
			"thread/turns/list",
		]);
		expect(bridge.requests[1]?.params).toEqual({ includeLayers: false });
		// 平台文件交换说明只随 thread/start 的 developer 指令进入新线程（#3226）。
		expect(bridge.requests[2]?.params).toEqual({
			historyMode: "paginated",
			developerInstructions: SANDBOX_FILE_INSTRUCTIONS_V1,
		});
		expect(bridge.requests[4]?.params).toEqual({
			threadId: bridge.nativeThreadId,
			itemsView: "notLoaded",
			limit: 100,
		});
		expect(response).toMatchObject({
			operationId: request.executionId,
			result: { outcome: "accepted", status: "running" },
		});
		expect(response.hostSessionRef).not.toBe(bridge.nativeThreadId);
		expect(JSON.stringify(response)).not.toContain(bridge.nativeThreadId);
		expect(JSON.stringify(response)).not.toContain(bridge.nativeTurnId);
		expect(await driver.getCapabilities()).toMatchObject({
			modelSelection: true,
			connection: false,
		});
	});

	it("maps V2 selection at turn/start while preserving opaque Host output", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const runtimeHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequestV2();

		const response = await runtimeHost.submitTurnV2(request);

		expect(
			bridge.requests.find(({ method }) => method === "turn/start")?.params,
		).toEqual({
			threadId: bridge.nativeThreadId,
			clientUserMessageId: request.executionId,
			input: [{ type: "text", text: "synthetic-input" }],
			model: "gpt-5.3-codex",
			effort: "high",
		});
		expect(response).toMatchObject({
			schemaVersion: 2,
			result: { outcome: "accepted" },
		});
		expect(JSON.stringify(response)).not.toMatch(
			/native|provider|credential|protocol/i,
		);
	});

	it("materializes PDF, CSV, TXT and PNG into the Conversation workspace and submits the image as localImage (#3225, #3349)", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);
		const fileIds = ["file-pdf", "file-csv", "file-txt", "file-png"];
		const reads: string[] = [];

		const result = await driver.execute(
			submitCommand({
				input: { text: "describe these files", attachments: fileIds },
			}),
			{ fileBridge: codexAttachmentBridge(reads) },
		);
		expect(result.result).toMatchObject({ outcome: "accepted" });
		expect(reads).toEqual(fileIds);
		const start = bridge.requests.find(({ method }) => method === "turn/start");
		const png = join(
			workspace,
			".agent-infra/attachments",
			codexAttachmentRef("file-png"),
			"screen.png",
		);
		// 用户消息之后追加清单；图片走 app-server v2 的 localImage，指向工作区内物化后的文件。
		expect((start?.params as { input?: unknown[] } | undefined)?.input).toEqual(
			[
				{
					type: "text",
					text: `describe these files\n\n${codexManifest(fileIds)}`,
				},
				{ type: "localImage", path: png },
			],
		);
		for (const fileId of fileIds) {
			const fixture = codexAttachments[fileId];
			if (!fixture) throw new Error();
			const copy = join(
				workspace,
				".agent-infra/attachments",
				codexAttachmentRef(fileId),
				fixture.name,
			);
			expect(
				createHash("sha256")
					.update(await readFile(copy))
					.digest("hex"),
			).toBe(createHash("sha256").update(fixture.bytes).digest("hex"));
			expect((await stat(copy)).mode & 0o777).toBe(0o400);
		}
		const pngBytes = codexAttachments["file-png"]?.bytes ?? Buffer.alloc(0);
		expect(await materializedInputDirectories(pngBytes)).toEqual([]);
		await bridge.emitTurnCompleted("completed");
		// 终态后只清理 Host 自己的临时副本；工作区内的附件保留到会话结束。
		await vi.waitFor(async () => {
			const roots = (await readdir(tmpdir())).filter((name) =>
				name.startsWith("agent-infra-codex-input-"),
			);
			for (const root of roots)
				for (const entry of await readdir(join(tmpdir(), root)).catch(() => []))
					await expect(
						readFile(join(tmpdir(), root, entry, "03.input")),
					).rejects.toThrow();
		});
		await expect(readFile(png)).resolves.toEqual(pngBytes);
		// Driver 持久状态与事件不含工作区路径、Host 临时路径与附件内容。
		const persisted = [
			await readFile(path, "utf8"),
			JSON.stringify(
				await driver.replayEvents(result.nativeSessionRef, "execution-codex"),
			),
		].join("\n");
		for (const forbidden of [
			workspace,
			".agent-infra/attachments",
			"agent-infra-codex-input",
			"codex-attachment-text",
		])
			expect(persisted).not.toContain(forbidden);
	});

	it("submits an attachment-only message as the manifest without localImage for a non-native image type (#3225)", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);

		const result = await driver.execute(
			submitCommand({ input: { attachments: ["file-svg"] } }),
			{ fileBridge: codexAttachmentBridge() },
		);
		expect(result.result).toMatchObject({ outcome: "accepted" });
		const start = bridge.requests.find(({ method }) => method === "turn/start");
		expect((start?.params as { input?: unknown[] } | undefined)?.input).toEqual(
			[{ type: "text", text: codexManifest(["file-svg"]) }],
		);
		await expect(
			readFile(
				join(
					workspace,
					".agent-infra/attachments",
					codexAttachmentRef("file-svg"),
					"vector.svg",
				),
			),
		).resolves.toEqual(codexAttachments["file-svg"]?.bytes);
	});

	it("reuses and restores workspace copies on regenerate and rejects planted links before native submission (#3225)", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);
		const fileIds = ["file-pdf", "file-txt"];
		const first = await driver.execute(
			submitCommand({ input: { text: "first", attachments: fileIds } }),
			{ fileBridge: codexAttachmentBridge() },
		);
		expect(first.result).toMatchObject({ outcome: "accepted" });
		await bridge.emitTurnCompleted("completed");
		const pdf = join(
			workspace,
			".agent-infra/attachments",
			codexAttachmentRef("file-pdf"),
			"report.pdf",
		);
		const txt = join(
			workspace,
			".agent-infra/attachments",
			codexAttachmentRef("file-txt"),
			"notes.txt",
		);
		const unchanged = await lstat(pdf);
		await chmod(txt, 0o600);
		await writeFile(txt, "rewritten by the agent");
		await vi.waitFor(async () =>
			expect(
				await persistedExecutionStatus(
					path,
					first.nativeSessionRef,
					"execution-codex",
				),
			).toBe("completed"),
		);

		// 重新生成：同一路径；内容一致不重复写入，被改写的副本恢复为原内容。
		const second = await driver.execute(
			submitCommand({
				operationId: "execution-codex-2",
				executionId: "execution-codex-2",
				turnId: "turn-codex-2",
				input: { text: "second", attachments: fileIds },
			}),
			{ fileBridge: codexAttachmentBridge() },
		);
		expect(second.result).toMatchObject({ outcome: "accepted" });
		expect((await lstat(pdf)).ino).toBe(unchanged.ino);
		expect(await readFile(txt)).toEqual(codexAttachments["file-txt"]?.bytes);
		const starts = bridge.requests.filter(
			({ method }) => method === "turn/start",
		);
		expect(
			(starts.at(-1)?.params as { input?: unknown[] } | undefined)?.input,
		).toEqual([{ type: "text", text: `second\n\n${codexManifest(fileIds)}` }]);
		await bridge.emitFrame({
			method: "turn/completed",
			params: {
				threadId: bridge.nativeThreadId,
				turn: {
					id: `${bridge.nativeTurnId}-2`,
					status: "completed",
					items: [],
				},
			},
		});
		await vi.waitFor(async () =>
			expect(
				await persistedExecutionStatus(
					path,
					first.nativeSessionRef,
					"execution-codex-2",
				),
			).toBe("completed"),
		);

		// 平台目录中预先放置的符号链接导致拒绝，平台目录之外的文件不受影响。
		const outside = join(directory, "outside");
		await mkdir(outside, { mode: 0o700 });
		await writeFile(join(outside, "keep.txt"), "outside");
		await rm(join(workspace, ".agent-infra"), { recursive: true, force: true });
		await symlink(outside, join(workspace, ".agent-infra"));
		await expect(
			driver.execute(
				submitCommand({
					operationId: "execution-codex-3",
					executionId: "execution-codex-3",
					turnId: "turn-codex-3",
					input: { text: "third", attachments: ["file-txt"] },
				}),
				{ fileBridge: codexAttachmentBridge() },
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(2);
		expect(await readdir(outside)).toEqual(["keep.txt"]);
		expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("outside");
	});

	it("rejects more than 32 attachments and a fileId outside the Grant before native submission (#3225)", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);
		const reads: string[] = [];
		await expect(
			driver.execute(
				submitCommand({
					input: {
						text: "too many",
						attachments: Array.from({ length: 33 }, (_, i) => `file-${i}`),
					},
				}),
				{ fileBridge: codexAttachmentBridge(reads) },
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(reads).toEqual([]);
		// 另一会话或另一执行的附件不在本次 Grant 中：FileBridge 拒绝，不落盘。
		const fileBridge = createRuntimeFileBridgeV1({
			binding: {
				actorId: "actor-codex",
				channelId: "web",
				agentId: "agent-codex",
				conversationId: "conversation-codex",
				executionId: "execution-codex",
				sessionGeneration: 1,
				grantId: "grant-codex",
				expiresAt: Date.now() + 60_000,
				inputFileIds: ["file-txt"],
			},
			readInput: async (context) =>
				codexAttachmentBridge().readInput(context.fileId),
			writeResult: async () => {
				throw new Error("unused");
			},
			isRevoked: () => false,
			isCurrent: () => true,
		});
		await expect(
			driver.execute(
				submitCommand({
					input: { text: "foreign", attachments: ["file-pdf"] },
				}),
				{ fileBridge },
			),
		).rejects.toThrow("RUNTIME_FILE_INPUT_NOT_AUTHORIZED");
		expect(bridge.requests.some(({ method }) => method === "turn/start")).toBe(
			false,
		);
		await expect(readdir(join(workspace, ".agent-infra"))).rejects.toThrow();
	});

	it("declares a platform refusal of an attachment before any native call and keeps the Conversation usable (#3314)", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);
		const refused = submitCommand({
			input: { text: "refused", attachments: ["file-txt"] },
		});
		const refusing = {
			...codexAttachmentBridge(),
			readInput: async () => {
				throw new RuntimeFileInputRejectedError();
			},
		};
		const requestsBefore = bridge.requests.length;
		await expect(
			driver.execute(refused, { fileBridge: refusing }),
		).rejects.toMatchObject({
			code: "RUNTIME_FILE_INPUT_REJECTED",
			retryable: false,
			driverFailureKind: "file_input_rejected",
		});
		// 物化发生在 prepare 与任何原生调用之前：没有原生请求，也没有本操作的 Driver 记录。
		expect(bridge.requests).toHaveLength(requestsBefore);
		expect(await driver.lookupOperation(refused)).toEqual({ state: "missing" });
		await expect(readdir(join(workspace, ".agent-infra"))).rejects.toThrow();

		// 超时、断连等无法确认的读取失败不转换，保持原有的不确定语义。
		const uncertain = submitCommand({
			operationId: "execution-uncertain",
			executionId: "execution-uncertain",
			turnId: "turn-uncertain",
			input: { text: "uncertain", attachments: ["file-txt"] },
		});
		const unavailable = await driver
			.execute(uncertain, {
				fileBridge: {
					...codexAttachmentBridge(),
					readInput: async () => {
						throw new Error("RUNTIME_FILE_EXCHANGE_UNAVAILABLE");
					},
				},
			})
			.catch((error: unknown) => error);
		expect(unavailable).toMatchObject({
			message: "RUNTIME_FILE_EXCHANGE_UNAVAILABLE",
		});
		expect(unavailable).not.toHaveProperty(
			"driverFailureKind",
			"file_input_rejected",
		);

		// 被拒绝的执行不阻塞同一 Conversation 的下一条消息。
		const next = await driver.execute(
			submitCommand({
				operationId: "execution-next",
				executionId: "execution-next",
				turnId: "turn-next",
				input: { text: "next", attachments: ["file-txt"] },
			}),
			{ fileBridge: codexAttachmentBridge() },
		);
		expect(next.result).toMatchObject({ outcome: "accepted" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("releases the body of an attachment whose descriptor exceeds the byte bound", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		let cancelled = false;
		const fileBridge = {
			readInput: async (fileId: string) => ({
				fileId,
				descriptor: {
					name: "screen.png",
					mediaType: "image/png",
					sizeBytes: 50 * 1024 * 1024 + 1,
					sha256: "b".repeat(64),
				},
				body: new ReadableStream<Uint8Array>({
					cancel() {
						cancelled = true;
					},
				}),
			}),

			revalidate: () => {},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		await expect(
			driver.execute(
				submitCommand({
					input: { text: "describe this image", attachments: ["file-1"] },
				}),
				{ fileBridge },
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(bridge.requests.some(({ method }) => method === "turn/start")).toBe(
			false,
		);
		expect(cancelled).toBe(true);
	});

	it("refuses native submission when the file authority lapses after materialization", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		await codexAttachmentWorkspace(join(directory, "driver.json"));
		const bytes = new TextEncoder().encode(
			"codex-lapsed-authority-probe-image",
		);
		let revalidations = 0;
		const fileBridge = {
			readInput: async (fileId: string) => ({
				fileId,
				descriptor: {
					name: "screen.png",
					mediaType: "image/png",
					sizeBytes: bytes.byteLength,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
			}),
			revalidate() {
				revalidations += 1;
				// The authority lapses after materialization but before the native turn.
				if (revalidations > 1) {
					throw new Error("RUNTIME_FILE_BRIDGE_CONTEXT_STALE");
				}
			},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		await expect(
			driver.execute(
				submitCommand({
					input: { text: "describe this image", attachments: ["file-1"] },
				}),
				{ fileBridge },
			),
		).rejects.toThrow("RUNTIME_FILE_BRIDGE_CONTEXT_STALE");
		// The last check runs at the native submission boundary.
		expect(revalidations).toBe(2);
		expect(bridge.requests.some(({ method }) => method === "turn/start")).toBe(
			false,
		);
		// The refused materialization is removed again.
		expect(await materializedInputDirectories(bytes)).toEqual([]);
	});

	it("rejects an attachment whose bytes do not match the admitted digest", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
		const fileBridge = {
			readInput: async (fileId: string) => ({
				fileId,
				descriptor: {
					name: "screen.png",
					mediaType: "image/png",
					sizeBytes: bytes.byteLength,
					sha256: "a".repeat(64),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
			}),

			revalidate: () => {},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		await expect(
			driver.execute(
				submitCommand({
					input: { text: "describe this image", attachments: ["file-1"] },
				}),
				{ fileBridge },
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(bridge.requests.some(({ method }) => method === "turn/start")).toBe(
			false,
		);
	});

	it("fails closed and cancels a stalled attachment at the transfer deadline", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		let cancelled = false;
		let announced = () => {};
		const transferStarted = new Promise<void>((resolve) => {
			announced = resolve;
		});
		const fileBridge = {
			readInput: async (fileId: string) => ({
				fileId,
				descriptor: {
					name: "screen.png",
					mediaType: "image/png",
					sizeBytes: 8,
					sha256: "b".repeat(64),
				},
				body: new ReadableStream<Uint8Array>({
					pull() {
						announced();
					},
					cancel() {
						cancelled = true;
					},
				}),
			}),

			revalidate: () => {},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const outcome = driver
				.execute(
					submitCommand({
						input: { text: "describe this image", attachments: ["file-1"] },
					}),
					{ fileBridge },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			await transferStarted;
			await vi.advanceTimersByTimeAsync(30_000);

			expect(await outcome).toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(cancelled).toBe(true);
			expect(
				bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds a stalled bridge acquisition and cancels its late body", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		let cancelled = false;
		let announced = () => {};
		const acquisitionStarted = new Promise<void>((resolve) => {
			announced = resolve;
		});
		const lateInput = (fileId: string) => ({
			fileId,
			descriptor: {
				name: "screen.png",
				mediaType: "image/png",
				sizeBytes: 8,
				sha256: "b".repeat(64),
			},
			body: new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true;
				},
			}),
		});
		let resolveLate: (() => void) | undefined;
		const fileBridge = {
			readInput: (fileId: string) => {
				const pending = new Promise<ReturnType<typeof lateInput>>((resolve) => {
					resolveLate = () => resolve(lateInput(fileId));
				});
				announced();
				return pending;
			},

			revalidate: () => {},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const outcome = driver
				.execute(
					submitCommand({
						input: { text: "describe this image", attachments: ["file-1"] },
					}),
					{ fileBridge },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			await acquisitionStarted;
			await vi.advanceTimersByTimeAsync(30_000);

			expect(await outcome).toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(
				bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);

			resolveLate?.();
			for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
			expect(cancelled).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds waiting for a stalled attachment cancellation", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		let announced = () => {};
		const transferStarted = new Promise<void>((resolve) => {
			announced = resolve;
		});
		const fileBridge = {
			readInput: async (fileId: string) => ({
				fileId,
				descriptor: {
					name: "screen.png",
					mediaType: "image/png",
					sizeBytes: 8,
					sha256: "b".repeat(64),
				},
				body: new ReadableStream<Uint8Array>({
					pull(controller) {
						announced();
						// Exceeds the byte bound while the source never ends its cancel.
						controller.enqueue(new Uint8Array(50 * 1024 * 1024 + 1));
					},
					cancel() {
						return new Promise<void>(() => {});
					},
				}),
			}),

			revalidate: () => {},
			writeResult: async () => {
				throw new Error("unused");
			},
		};

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const outcome = driver
				.execute(
					submitCommand({
						input: { text: "describe this image", attachments: ["file-1"] },
					}),
					{ fileBridge },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			await transferStarted;
			await vi.advanceTimersByTimeAsync(1_000);

			expect(await outcome).toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(
				bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps an accepted Turn's input while native work still owns it",
		async () => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			await codexAttachmentWorkspace(join(directory, "driver.json"));

			const bytes = new TextEncoder().encode(
				"codex-cleanup-replay-probe-image",
			);
			let blocked: string | undefined;
			const readInput = vi.fn(async (fileId: string) => {
				if (fileId === "file-2" && !blocked) {
					// The first attachment is already materialized, so its directory is
					// identifiable; make its removal fail after native acceptance.

					blocked = await blockMaterializedInputDirectory(bytes);
				}
				return {
					fileId,
					descriptor: {
						name: "screen.png",
						mediaType: "image/png",
						sizeBytes: bytes.byteLength,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
				};
			});
			const fileBridge = {
				readInput,

				revalidate: () => {},
				writeResult: async () => {
					throw new Error("unused");
				},
			};
			const command = submitCommand({
				input: {
					text: "describe this image",
					attachments: ["file-1", "file-2"],
				},
			});

			const accepted = await driver.execute(command, { fileBridge });
			expect(accepted).toMatchObject({
				result: { outcome: "accepted", status: "running" },
			});
			expect(blocked).toBeDefined();
			// Replaying the accepted Turn must not start another native request.
			await expect(driver.execute(command, { fileBridge })).resolves.toEqual(
				accepted,
			);
			expect(
				bridge.requests.filter(({ method }) => method === "turn/start"),
			).toHaveLength(1);
			if (!blocked) throw new Error("missing blocked materialization");
			const root = dirname(dirname(blocked));
			await chmod(blocked, 0o700);
			await bridge.emitTurnCompleted("completed");
			await vi.waitFor(async () => {
				expect(
					(await readdir(root)).filter((entry) => entry.startsWith("turn-")),
				).toHaveLength(0);
			});
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"retains materialization after a failed attachment and surfaces its cleanup failure",
		async () => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);

			const bytes = new TextEncoder().encode(
				"codex-cleanup-failure-probe-image",
			);
			let blocked: string | undefined;
			const readInput = vi.fn(async (fileId: string) => {
				if (fileId === "file-2" && !blocked) {
					blocked = await blockMaterializedInputDirectory(bytes);
				}
				// #3225：类型不再由 Driver 限制；第二个附件的字节与准入摘要不一致。
				const mismatched = fileId === "file-2";
				return {
					fileId,
					descriptor: {
						name: "screen.png",
						mediaType: "image/png",
						sizeBytes: bytes.byteLength,
						sha256: mismatched
							? "a".repeat(64)
							: createHash("sha256").update(bytes).digest("hex"),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
				};
			});
			const fileBridge = {
				readInput,

				revalidate: () => {},
				writeResult: async () => {
					throw new Error("unused");
				},
			};
			const command = submitCommand({
				input: {
					text: "describe this image",
					attachments: ["file-1", "file-2"],
				},
			});

			// The failed materialization keeps ownership of its temporary bytes.
			const first = await driver.execute(command, { fileBridge }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(isPermissionError(first)).toBe(true);
			expect(blocked).toBeDefined();
			const second = await driver.execute(command, { fileBridge }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(isPermissionError(second)).toBe(true);
			if (!blocked) throw new Error("missing blocked materialization");
			await chmod(blocked, 0o700);
			await expect(
				driver.execute(command, { fileBridge }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reclaims input bytes a previous process could not remove after shutdown",
		async () => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			await codexAttachmentWorkspace(path);
			const bytes = new TextEncoder().encode(
				"codex-restart-reclaim-probe-image",
			);
			let blocked: string | undefined;
			const readInput = vi.fn(async (fileId: string) => {
				if (fileId === "file-2" && !blocked) {
					blocked = await blockMaterializedInputDirectory(bytes);
				}
				return {
					fileId,
					descriptor: {
						name: "screen.png",
						mediaType: "image/png",
						sizeBytes: bytes.byteLength,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
				};
			});
			const fileBridge = {
				readInput,
				revalidate: () => {},
				writeResult: async () => {
					throw new Error("unused");
				},
			};
			const first = await driver.execute(
				submitCommand({
					input: {
						text: "describe this image",
						attachments: ["file-1", "file-2"],
					},
				}),
				{ fileBridge },
			);
			expect(first).toMatchObject({
				result: { outcome: "accepted", status: "running" },
			});
			if (!blocked) throw new Error("missing blocked materialization");
			const root = dirname(dirname(blocked));
			expect(
				(await readdir(root)).filter((entry) => entry.startsWith("turn-")),
			).toHaveLength(1);
			// The cleanup obligation is never written into durable Driver state.
			expect(await readFile(path, "utf8")).not.toContain(
				"agent-infra-codex-input",
			);
			await driver.close();

			// Bytes the previous process could not remove fail the restart instead of
			// being silently forgotten.
			await expect(
				openDriver(path, new TestCodexBridge()),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});

			// Once removal is possible again, the restart reclaims them.
			await chmod(blocked, 0o700);
			const reopened = await openDriver(path, new TestCodexBridge());
			drivers.push(reopened);
			expect(await readdir(root)).toEqual([]);
		},
	);
	it("keeps Codex attachment execution fail-closed without a bridge", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		await expect(
			driver.execute(
				submitCommand({
					input: { text: "no bridge", attachments: ["file-1"] },
				}),
			),
		).rejects.toThrow();
		expect(await driver.getCapabilities()).toMatchObject({
			attachments: true,
			resultFiles: true,
		});
		expect(bridge.requests.some(({ method }) => method === "turn/start")).toBe(
			false,
		);
	});

	// #3226：回答内 sandbox: 引用在 turn/completed 写终态前发布，apply_patch 不再隐式发布。
	const codexPng = Buffer.from(
		"89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
			"1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
		"hex",
	);
	const codexPdf = Buffer.from(
		"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n",
	);
	async function codexReferenceFixture(onWrite?: () => Promise<void>) {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommand();
		const conversationKey = codexConversationKey({
			agentId: command.agentId,
			conversationId: command.conversationId,
			sessionGeneration: command.sessionGeneration,
		});
		const workspace = join(
			`${path}.native`,
			"conversations",
			conversationKey,
			"workspace",
		);
		await mkdir(join(workspace, "out"), { recursive: true, mode: 0o700 });
		// 模拟原生 shell 生成的二进制文件。
		await writeFile(join(workspace, "out", "chart.png"), codexPng);
		await writeFile(join(workspace, "out", "report.pdf"), codexPdf);
		let count = 0;
		const writeResult = vi.fn(
			async (
				descriptor: Parameters<RuntimeFileBridgePortV1["writeResult"]>[0],
				body: Parameters<RuntimeFileBridgePortV1["writeResult"]>[1],
				options?: Parameters<RuntimeFileBridgePortV1["writeResult"]>[2],
			) => {
				for await (const _chunk of body);
				await onWrite?.();
				count += 1;
				return createRuntimeFileResultReceiptV1(
					{
						actorId: "actor-codex",
						channelId: "web",
						agentId: command.agentId,
						conversationId: command.conversationId,
						executionId: command.executionId,
						sessionGeneration: command.sessionGeneration,
						grantId: "grant-codex",
						expiresAt: Date.now() + 60_000,
						inputFileIds: [],
					},
					{
						schemaVersion: 1 as const,
						fileId: `result-file-codex-${count}`,
						kind: "result" as const,
						descriptor,
						status: "available" as const,
						createdAt: new Date().toISOString(),
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
					},
					options,
				);
			},
		);
		const accepted = await driver.execute(command, {
			fileBridge: {
				readInput: async () => {
					throw new Error("unused");
				},
				writeResult,
				revalidate: () => {},
			},
		});
		return { path, bridge, driver, command, workspace, writeResult, accepted };
	}

	it("does not publish a native fileChange as a result file (#3226)", async () => {
		const f = await codexReferenceFixture();
		await f.bridge.emitFileChangeCompleted(
			join(f.workspace, "out", "chart.png"),
		);
		await f.bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () =>
			expect(
				await persistedExecutionStatus(
					f.path,
					f.accepted.nativeSessionRef,
					f.command.executionId,
				),
			).toBe("completed"),
		);
		expect(f.writeResult).not.toHaveBeenCalled();
		await expect(
			f.driver.replayEvents(f.accepted.nativeSessionRef, f.command.executionId),
		).resolves.not.toContainEqual(expect.objectContaining({ type: "file" }));
	});

	it.each([false, true])(
		"publishes sandbox: references from the final agentMessage before turn/completed (#3226, persist held before replay: %s)",
		async (holdTerminalPersist) => {
			const f = await codexReferenceFixture();
			const releaseTerminalPersist = Promise.withResolvers<void>();
			let terminalPersistHeld = false;
			let firstReplay:
				| Awaited<ReturnType<CodexRuntimeDriver["replayEvents"]>>
				| undefined;
			if (holdTerminalPersist) {
				const originalPersist = (
					DurableJsonFile.prototype as unknown as {
						persist: (serialized: string) => Promise<void>;
					}
				).persist;
				vi.spyOn(
					DurableJsonFile.prototype as unknown as {
						persist: (serialized: string) => Promise<void>;
					},
					"persist",
				).mockImplementation(async function (
					this: DurableJsonFile<unknown>,
					serialized,
				) {
					// Disk can expose completed before the committed replay snapshot advances.
					await originalPersist.call(this, serialized);
					const state = JSON.parse(serialized) as StoredCodexDriverState;
					if (
						!terminalPersistHeld &&
						state.sessions?.[f.accepted.nativeSessionRef]?.executions?.[
							f.command.executionId
						]?.status === "completed"
					) {
						terminalPersistHeld = true;
						await releaseTerminalPersist.promise;
					}
				});
				const replay = f.driver.replayEvents.bind(f.driver);
				vi.spyOn(f.driver, "replayEvents").mockImplementation(
					async (...args) => {
						try {
							const events = await replay(...args);
							firstReplay ??= events;
							return events;
						} finally {
							releaseTerminalPersist.resolve();
						}
					},
				);
			}
			try {
				await f.bridge.emitAgentMessageCompleted(
					[
						"Generated with the shell: ![chart](sandbox:out/chart.png)",
						"and [report](sandbox:/out/report.pdf).",
						"",
						"    [indented](sandbox:out/ignored.png)",
						"",
						"Code: [driver.ts](src/driver.ts)",
					].join("\n"),
				);
				await f.bridge.emitTurnCompleted("completed");
				if (holdTerminalPersist)
					await vi.waitFor(() => expect(terminalPersistHeld).toBe(true), {
						timeout: 10_000,
					});
				const events = await vi.waitFor(
					async () => {
						const replayed = await f.driver.replayEvents(
							f.accepted.nativeSessionRef,
							f.command.executionId,
						);
						expect(replayed.at(-1)).toMatchObject({
							type: "completed",
							payload: { status: "completed" },
						});
						return replayed;
					},
					{ timeout: 10_000 },
				);
				expect(
					await persistedExecutionStatus(
						f.path,
						f.accepted.nativeSessionRef,
						f.command.executionId,
					),
				).toBe("completed");
				if (holdTerminalPersist) {
					expect(firstReplay).not.toContainEqual(
						expect.objectContaining({ type: "completed" }),
					);
					expect(firstReplay?.at(-1)).toMatchObject({
						type: "operation",
						payload: {
							kind: "tool",
							toolId: "workspace.publish_result_file",
							phase: "completed",
						},
					});
				}
				expect(
					f.writeResult.mock.calls.map((call) => [
						call[0].mediaType,
						call[0].sha256,
						call[2],
					]),
				).toEqual([
					[
						"image/png",
						createHash("sha256").update(codexPng).digest("hex"),
						{ workspaceReference: "out/chart.png" },
					],
					[
						"application/pdf",
						createHash("sha256").update(codexPdf).digest("hex"),
						{ workspaceReference: "out/report.pdf" },
					],
				]);
				expect(
					events
						.filter((event) => event.type === "file")
						.map((event) => [event.schemaVersion, event.payload]),
				).toEqual([
					[
						2,
						{
							fileId: "result-file-codex-1",
							name: "chart.png",
							mimeType: "image/png",
							sizeBytes: codexPng.byteLength,
							workspaceReference: "out/chart.png",
						},
					],
					[
						2,
						{
							fileId: "result-file-codex-2",
							name: "report.pdf",
							mimeType: "application/pdf",
							sizeBytes: codexPdf.byteLength,
							workspaceReference: "out/report.pdf",
						},
					],
				]);
				const publication = events.flatMap((event) =>
					event.type === "operation" &&
					event.payload.kind === "tool" &&
					event.payload.toolId === "workspace.publish_result_file"
						? [event.payload]
						: [],
				);
				expect(publication.map((fact) => fact.phase)).toEqual([
					"intent",
					"started",
					"completed",
					"intent",
					"started",
					"completed",
				]);
				expect(JSON.stringify(publication)).not.toMatch(/chart|report|out\//);
			} finally {
				releaseTerminalPersist.resolve();
			}
		},
	);

	it("fails references outside the workspace and keeps the Turn completed (#3226)", async () => {
		const f = await codexReferenceFixture();
		const outside = join(dirname(f.path), "outside.png");
		await writeFile(outside, codexPng);
		await symlink(outside, join(f.workspace, "out", "link.png"));
		await f.bridge.emitAgentMessageCompleted(
			"[link](sandbox:out/link.png) [escape](sandbox:../outside.png) [dir](sandbox:out)",
		);
		await f.bridge.emitTurnCompleted("completed");
		await vi.waitFor(
			async () =>
				expect(
					await persistedExecutionStatus(
						f.path,
						f.accepted.nativeSessionRef,
						f.command.executionId,
					),
				).toBe("completed"),
			{ timeout: 10_000 },
		);
		expect(f.writeResult).not.toHaveBeenCalled();
		const failures = (
			await f.driver.replayEvents(
				f.accepted.nativeSessionRef,
				f.command.executionId,
			)
		).flatMap((event) =>
			event.type === "operation" &&
			event.payload.kind === "tool" &&
			event.payload.toolId === "workspace.publish_result_file" &&
			event.payload.phase === "failed"
				? [event.payload.failureCode]
				: [],
		);
		expect(failures).toEqual([
			"request_rejected",
			"request_rejected",
			"request_rejected",
		]);
	});

	it("does not publish references of a failed native Turn (#3226)", async () => {
		const f = await codexReferenceFixture();
		await f.bridge.emitAgentMessageCompleted("![chart](sandbox:out/chart.png)");
		await f.bridge.emitTurnCompleted("failed");
		await vi.waitFor(async () =>
			expect(
				await persistedExecutionStatus(
					f.path,
					f.accepted.nativeSessionRef,
					f.command.executionId,
				),
			).toBe("failed"),
		);
		expect(f.writeResult).not.toHaveBeenCalled();
	});

	it("settles an interrupted Codex publication on restart without republishing (#3226)", async () => {
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const f = await codexReferenceFixture(async () => {
			writing.resolve();
			await release.promise;
		});
		await f.bridge.emitAgentMessageCompleted(
			"![chart](sandbox:out/chart.png) [report](sandbox:out/report.pdf)",
		);
		await f.bridge.emitTurnCompleted("completed");
		await writing.promise;
		// 第一份 writeResult 进行中时关闭 Driver，相当于进程退出。
		await f.driver.close();
		release.resolve();
		const reopened = await openDriver(f.path, new TestCodexBridge());
		drivers.push(reopened);
		expect(
			await persistedExecutionStatus(
				f.path,
				f.accepted.nativeSessionRef,
				f.command.executionId,
			),
		).toBe("completed");
		expect(f.writeResult).toHaveBeenCalledOnce();
		const events = await reopened.replayEvents(
			f.accepted.nativeSessionRef,
			f.command.executionId,
		);
		expect(events.some((event) => event.type === "file")).toBe(false);
		expect(
			events.flatMap((event) =>
				event.type === "operation" &&
				event.payload.kind === "tool" &&
				event.payload.toolId === "workspace.publish_result_file" &&
				!["intent", "started"].includes(event.payload.phase)
					? [[event.payload.phase, event.payload.failureCode]]
					: [],
			),
		).toEqual([
			["unknown", "recovery_unconfirmed"],
			["failed", "dependency_unavailable"],
		]);
	});

	it("records references of a Turn completed after restart as unpublished failures (#3226)", async () => {
		const f = await codexReferenceFixture();
		await f.driver.close();
		const recoveredBridge = new TestCodexBridge(
			f.bridge.nativeThreadId,
			f.bridge.nativeTurnId,
		);
		const reopened = await openDriver(f.path, recoveredBridge);
		drivers.push(reopened);
		// 重启后的进程没有该执行的文件交换上下文：只记录失败事实，不发布、不延迟终态。
		await reopened.getStatus(
			f.accepted.nativeSessionRef,
			f.command.executionId,
		);
		await recoveredBridge.emitAgentMessageCompleted(
			"![chart](sandbox:out/chart.png)",
		);
		await recoveredBridge.emitTurnCompleted("completed");
		await vi.waitFor(async () =>
			expect(
				await persistedExecutionStatus(
					f.path,
					f.accepted.nativeSessionRef,
					f.command.executionId,
				),
			).toBe("completed"),
		);
		expect(f.writeResult).not.toHaveBeenCalled();
		const events = await reopened.replayEvents(
			f.accepted.nativeSessionRef,
			f.command.executionId,
		);
		expect(events.some((event) => event.type === "file")).toBe(false);
		expect(
			events.flatMap((event) =>
				event.type === "operation" &&
				event.payload.kind === "tool" &&
				event.payload.toolId === "workspace.publish_result_file"
					? [[event.payload.phase, event.payload.failureCode]]
					: [],
			),
		).toEqual([
			["intent", undefined],
			["failed", "dependency_unavailable"],
		]);
	});

	// #3201：官方 lane 的原生工具在 Session Sandbox 内执行，Driver 从 item 生命周期记录
	// 工具事实；命令、输出与路径不进入事实，工具失败不使 Turn 失败。
	it("records native tool facts from item lifecycle in the official lane", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openOfficialLaneDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const lifecycle = async (
			item: Record<string, unknown>,
			completed: Record<string, unknown>,
		) => {
			await bridge.emitNativeItem("item/started", {
				...item,
				status: "inProgress",
			});
			await bridge.emitNativeItem("item/completed", { ...item, ...completed });
		};
		await lifecycle(
			{
				type: "commandExecution",
				id: "native-command-ok",
				command: "ls -la private-directory",
				commandActions: [],
				cwd: "/private/conversation/workspace",
			},
			{ status: "completed", exitCode: 0, aggregatedOutput: "private-output" },
		);
		await lifecycle(
			{
				type: "commandExecution",
				id: "native-command-failed",
				command: "false",
				commandActions: [],
				cwd: "/private/conversation/workspace",
			},
			{ status: "failed", exitCode: 1 },
		);
		await lifecycle(
			{
				type: "fileChange",
				id: "native-patch",
				changes: [
					{
						path: "/private/conversation/workspace/a.txt",
						kind: { type: "add" },
						diff: "+a",
					},
					{
						path: "/private/conversation/workspace/b.txt",
						kind: { type: "add" },
						diff: "+b",
					},
				],
			},
			{ status: "completed" },
		);
		await bridge.emitTurnCompleted("completed");
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const facts = events.flatMap((event) =>
			event.type === "operation" && event.payload.kind === "tool"
				? [event.payload]
				: [],
		);
		expect(
			facts.map((fact) => [
				fact.kind === "tool" ? fact.toolId : undefined,
				fact.phase,
				fact.failureCode,
			]),
		).toEqual([
			["codex:commandExecution", "intent", undefined],
			["codex:commandExecution", "started", undefined],
			["codex:commandExecution", "completed", undefined],
			["codex:commandExecution", "intent", undefined],
			["codex:commandExecution", "started", undefined],
			["codex:commandExecution", "failed", "operation_failed"],
			["codex:fileChange", "intent", undefined],
			["codex:fileChange", "started", undefined],
			["codex:fileChange", "completed", undefined],
		]);
		expect(new Set(facts.map((fact) => fact.operationRef)).size).toBe(3);
		const serialized = JSON.stringify(events);
		for (const secret of [
			"private-directory",
			"private-output",
			"/private/conversation",
		])
			expect(serialized).not.toContain(secret);
		expect(bridge.isClosed()).toBe(false);
		await vi.waitFor(async () => {
			expect(
				await persistedExecutionStatus(
					path,
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
		});
	});

	it("records an interrupted native tool as unknown when its Turn ends first", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openOfficialLaneDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		await bridge.emitNativeItem("item/started", {
			type: "commandExecution",
			id: "native-command-open",
			command: "sleep 600",
			commandActions: [],
			cwd: "/private/conversation/workspace",
			status: "inProgress",
		});
		await bridge.emitTurnCompleted("interrupted");
		await vi.waitFor(async () => {
			const facts = (
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			).flatMap((event) =>
				event.type === "operation" && event.payload.kind === "tool"
					? [event.payload]
					: [],
			);
			expect(facts.map((fact) => [fact.phase, fact.failureCode])).toEqual([
				["intent", undefined],
				["started", undefined],
				["unknown", "recovery_unconfirmed"],
			]);
		});
	});

	it("journals a Browser tool through the request-local execution port", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(path),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const received: unknown[] = [];
		const result = await driver.executeBrowserTool(
			accepted.nativeSessionRef,
			command.executionId,
			{
				tool: "browser_observe",
				arguments: { pageId: "page-1", pageRevision: 2 },
				pageRevision: 2,
			},
			{
				browser: {
					capabilityVersion: 3,
					binding: {
						agentId: command.agentId,
						conversationId: command.conversationId,
						sessionGeneration: command.sessionGeneration,
						resourceFence: 7,
						workloadRevision: 4,
						imageDigest: `sha256:${"a".repeat(64)}`,
					},
					executeTool: async (request) => {
						received.push(request);
						return {
							actionId: request.actionId,
							operationRef: request.operationRef,
							attemptRef: request.attemptRef,
							binding: request.binding,
							phase: "completed",
							contentItems: [{ type: "inputText", text: "observed" }],
							success: true,
						};
					},
				},
			},
		);
		expect(result).toMatchObject({ phase: "completed", success: true });
		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			tool: "browser_observe",
			operationRef: expect.any(String),
			attemptRef: expect.any(String),
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				executionId: command.executionId,
				capabilityVersion: 3,
				pageRevision: 2,
				sessionGeneration: 1,
				resourceFence: 7,
			},
		});
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const operation = events.filter(
			(event): event is RuntimeEventV2 =>
				event.type === "operation" && event.payload.kind === "tool",
		);
		expect(operation.map((event) => event.payload.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(operation.at(-1)?.payload).toMatchObject({
			browser: {
				actionId: expect.any(String),
				capabilityVersion: 3,
				pageRevision: 2,
				resourceFence: 7,
			},
		});
	});

	it("runs Browser handoff transitions through the request-local controller", async () => {
		const directory = await runtimeDirectory();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => new TestCodexBridge(),
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const capability = {
			capabilityVersion: 3,
			operations: ["handoff"] as const,
			policy: {} as never,
		} as Parameters<typeof createBrowserHandoffControllerV1>[0]["capability"];
		const binding = {
			subjectId: "subject-codex",
			agentId: command.agentId,
			conversationId: command.conversationId,
			executionId: command.executionId,
			sessionGeneration: command.sessionGeneration,
			resourceFence: 7,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
			capabilityVersion: 3,
			pageRevision: 2,
		};
		const now = Date.parse("2026-01-01T00:00:00.000Z");
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
		});
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			handoff: { controller },
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => ({
				actionId: request.actionId,
				operationRef: request.operationRef,
				attemptRef: request.attemptRef,
				binding: request.binding,
				phase: "completed" as const,
				contentItems: [],
				success: true,
			}),
		};
		const runtime: BrowserHandoffRuntimeSnapshotV1 = {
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
		};
		const requested = await driver.executeBrowserHandoff(
			accepted.nativeSessionRef,
			command.executionId,
			{ kind: "request", reason: "mfa", runtime },
			{ browser },
		);
		expect(requested).toMatchObject({ status: "requested", reason: "mfa" });
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 2 },
				{ browser },
			),
		).resolves.toMatchObject({ phase: "failed", success: false });
		const takenOver = await driver.executeBrowserHandoff(
			accepted.nativeSessionRef,
			command.executionId,
			{
				kind: "take-over",
				handoffId: requested?.handoffId ?? "",
				operatorId: binding.subjectId,
				subjectId: binding.subjectId,
				runtime,
			},
			{ browser },
		);
		expect(takenOver).toMatchObject({ status: "active" });
		const returned = await driver.executeBrowserHandoff(
			accepted.nativeSessionRef,
			command.executionId,
			{
				kind: "return-to-agent",
				handoffId: requested?.handoffId ?? "",
				operatorId: binding.subjectId,
				runtime,
			},
			{ browser },
		);
		expect(returned).toMatchObject({
			status: "completed",
			terminalReason: "BROWSER_HANDOFF_RETURNED",
		});
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{
					tool: "browser_observe",
					arguments: {},
					pageRevision: 2,
					actionId: "browser-after-handoff",
				},
				{ browser },
			),
		).resolves.toMatchObject({ phase: "completed", success: true });
	});

	it("rejects Browser handoff without the exact execution binding", async () => {
		const directory = await runtimeDirectory();
		const driver = await openCodexRuntimeDriverForTest(
			driverOptions(join(directory, "driver.json")),
			async () => new TestCodexBridge(),
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const controller = createBrowserHandoffControllerV1({
			binding: {
				subjectId: "subject-codex",
				agentId: command.agentId,
				conversationId: command.conversationId,
				executionId: command.executionId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
				capabilityVersion: 3,
				pageRevision: 1,
			},
			capability: {
				capabilityVersion: 3,
				operations: ["handoff"],
				policy: {} as never,
			} as Parameters<typeof createBrowserHandoffControllerV1>[0]["capability"],
		});
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			handoff: { controller },
		};
		const runtime: BrowserHandoffRuntimeSnapshotV1 = {
			browserAlive: true,
			authorized: true,
			subjectId: "subject-codex",
			agentId: "foreign-agent",
			conversationId: command.conversationId,
			executionId: command.executionId,
			sessionGeneration: command.sessionGeneration,
			resourceFence: 7,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
			capabilityVersion: 3,
			pageRevision: 1,
		};
		await expect(
			driver.executeBrowserHandoff(
				accepted.nativeSessionRef,
				command.executionId,
				{ kind: "request", reason: "login", runtime },
				{ browser },
			),
		).rejects.toThrow();
		await expect(
			driver.executeBrowserHandoff(
				accepted.nativeSessionRef,
				command.executionId,
				{ kind: "revoke", runtime },
				{
					browser: { ...browser, handoff: undefined },
				},
			),
		).rejects.toThrow();
		const mismatchedRuntime = {
			...runtime,
			agentId: command.agentId,
			subjectId: "subject-foreign",
		};
		await expect(
			driver.executeBrowserHandoff(
				accepted.nativeSessionRef,
				command.executionId,
				{ kind: "browser-crashed", runtime: mismatchedRuntime },
				{ browser },
			),
		).rejects.toThrow();
	});

	it("routes side-effect confirmation through the request-local Browser journal", async () => {
		const directory = await runtimeDirectory();
		const driver = await openCodexRuntimeDriverForTest(
			driverOptions(join(directory, "driver.json")),
			async () => new TestCodexBridge(),
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const executeSideEffect = vi.fn().mockResolvedValue({
			actionId: "action-1",
			operationRef: "operation-1",
			attemptRef: "attempt-1",
			phase: "completed" as const,
		});
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeSideEffect,
		};
		const binding = {
			actionId: "action-1",
			confirmationId: "confirmation-1",
			operationRef: "operation-1",
			attemptRef: "attempt-1",
			agentId: command.agentId,
			conversationId: command.conversationId,
			executionId: command.executionId,
			sessionGeneration: command.sessionGeneration,
			capabilityVersion: 3,
			pageRevision: 2,
			resourceFence: 7,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		};
		await expect(
			driver.executeBrowserSideEffect(
				accepted.nativeSessionRef,
				command.executionId,
				{ command: "confirm", binding },
				{ browser },
			),
		).resolves.toMatchObject({ phase: "completed", actionId: "action-1" });
		expect(executeSideEffect).toHaveBeenCalledWith(
			expect.objectContaining({ command: "confirm", binding }),
			expect.any(AbortSignal),
		);
		await expect(
			driver.executeBrowserSideEffect(
				accepted.nativeSessionRef,
				command.executionId,
				{
					command: "confirm",
					binding: { ...binding, executionId: "foreign-execution" },
				},
				{ browser },
			),
		).rejects.toThrow();
		expect(executeSideEffect).toHaveBeenCalledOnce();
	});

	it("does not execute a Browser action twice when an actionId is replayed", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		let calls = 0;
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => {
				calls += 1;
				return {
					actionId: request.actionId,
					operationRef: request.operationRef,
					attemptRef: request.attemptRef,
					binding: request.binding,
					phase: "completed" as const,
					contentItems: [{ type: "inputText" as const, text: "done" }],
					success: true,
				};
			},
		};
		const request = {
			tool: "browser_click",
			arguments: { selector: "#submit" },
			pageRevision: 1,
			actionId: "browser-action-replay",
		};
		const first = await driver.executeBrowserTool(
			accepted.nativeSessionRef,
			command.executionId,
			request,
			{ browser },
		);
		const replay = await driver.executeBrowserTool(
			accepted.nativeSessionRef,
			command.executionId,
			request,
			{ browser },
		);
		expect(first).toMatchObject({ phase: "completed", success: true });
		expect(replay).toMatchObject({ phase: "completed", success: true });
		expect(calls).toBe(1);
	});

	it.each([
		["workload revision", { workloadRevision: 5 }],
		["image digest", { imageDigest: `sha256:${"b".repeat(64)}` }],
	] as const)(
		"fails closed when a replayed Browser action changes its %s",
		async (_name, drift) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(join(directory, "driver.json")),
					authorizeExternalAction: async () => ({ revalidate: () => {} }),
				},
				async () => bridge,
			);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			let calls = 0;
			const browser = {
				capabilityVersion: 3,
				binding: {
					agentId: command.agentId,
					conversationId: command.conversationId,
					sessionGeneration: command.sessionGeneration,
					resourceFence: 7,
					workloadRevision: 4,
					imageDigest: `sha256:${"a".repeat(64)}`,
				},
				executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => {
					calls += 1;
					return {
						actionId: request.actionId,
						operationRef: request.operationRef,
						attemptRef: request.attemptRef,
						binding: request.binding,
						phase: "completed" as const,
						contentItems: [],
						success: true,
					};
				},
			};
			const request = {
				tool: "browser_click",
				arguments: {},
				pageRevision: 1,
				actionId: "browser-action-workload-replay",
			};
			await expect(
				driver.executeBrowserTool(
					accepted.nativeSessionRef,
					command.executionId,
					request,
					{ browser },
				),
			).resolves.toMatchObject({ phase: "completed", success: true });
			const driftedBrowser = {
				...browser,
				binding: { ...browser.binding, ...drift },
			};
			await expect(
				driver.executeBrowserTool(
					accepted.nativeSessionRef,
					command.executionId,
					request,
					{ browser: driftedBrowser },
				),
			).resolves.toMatchObject({
				phase: "unknown",
				success: false,
				failureCode: "recovery_unconfirmed",
			});
			expect(calls).toBe(1);
		},
	);

	it("fails closed when a legacy Browser fact lacks workload identity", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(path),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		let calls = 0;
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => {
				calls += 1;
				return {
					actionId: request.actionId,
					operationRef: request.operationRef,
					attemptRef: request.attemptRef,
					binding: request.binding,
					phase: "completed" as const,
					contentItems: [],
					success: true,
				};
			},
		};
		const request = {
			tool: "browser_click",
			arguments: {},
			pageRevision: 1,
			actionId: "browser-action-legacy-fact",
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				request,
				{ browser },
			),
		).resolves.toMatchObject({ phase: "completed", success: true });
		const originalUpdate = DurableJsonFile.prototype.update;
		const stripLegacyIdentity = vi
			.spyOn(DurableJsonFile.prototype, "update")
			.mockImplementationOnce(async function <R>(
				this: DurableJsonFile<unknown>,
				change: (draft: unknown) => R | Promise<R>,
			) {
				return originalUpdate.call(this, async (draft) => {
					const state = draft as StoredCodexDriverState;
					for (const session of Object.values(state.sessions))
						for (const journal of Object.values(session.journals ?? {}))
							for (const event of journal.events) {
								const payload = (event as { payload?: unknown }).payload;
								if (
									payload &&
									typeof payload === "object" &&
									"browser" in payload &&
									payload.browser &&
									typeof payload.browser === "object"
								) {
									delete (payload.browser as Record<string, unknown>)
										.workloadRevision;
									delete (payload.browser as Record<string, unknown>)
										.imageDigest;
								}
							}
					return change(draft);
				});
			});
		try {
			await expect(
				driver.executeBrowserTool(
					accepted.nativeSessionRef,
					command.executionId,
					request,
					{ browser },
				),
			).resolves.toMatchObject({
				phase: "unknown",
				success: false,
				failureCode: "recovery_unconfirmed",
			});
			expect(calls).toBe(1);
		} finally {
			stripLegacyIdentity.mockRestore();
		}
	});

	it("records an unknown result when the Browser response identity mismatches", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => ({
				actionId: request.actionId,
				operationRef: "foreign-operation",
				attemptRef: request.attemptRef,
				binding: request.binding,
				phase: "completed" as const,
				contentItems: [],
				success: true,
			}),
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
				{ browser },
			),
		).resolves.toMatchObject({ phase: "unknown", success: false });
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(
			events
				.filter(
					(event): event is RuntimeEventV2 =>
						event.type === "operation" && event.payload.kind === "tool",
				)
				.map((event) => event.payload.phase),
		).toEqual(["intent", "started", "unknown"]);
	});

	it.each(["before-intent", "after-intent", "before-result"] as const)(
		"does not duplicate Browser I/O across a %s durable fault and restart",
		async (fault) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(path),
					authorizeExternalAction: async () => ({ revalidate: () => {} }),
				},
				async () => bridge,
			);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const calls = { value: 0 };
			const externalSideEffect = { count: 0 };
			const browser = {
				capabilityVersion: 3,
				binding: {
					agentId: command.agentId,
					conversationId: command.conversationId,
					sessionGeneration: command.sessionGeneration,
					resourceFence: 7,
					workloadRevision: 4,
					imageDigest: `sha256:${"a".repeat(64)}`,
				},
				executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => {
					calls.value += 1;
					// Model the observable external mutation separately from the
					// controller invocation count. Recovery must never increment it twice.
					externalSideEffect.count += 1;
					return {
						actionId: request.actionId,
						operationRef: request.operationRef,
						attemptRef: request.attemptRef,
						binding: request.binding,
						phase: "completed" as const,
						contentItems: [],
						success: true,
					};
				},
			};
			const request = {
				tool: "browser_click",
				arguments: {},
				pageRevision: 2,
				actionId: `browser-durable-${fault}`,
			};
			let injected = false;
			const originalUpdate = DurableJsonFile.prototype.update;
			const failure = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementation(function (this: DurableJsonFile<unknown>, change) {
					let rejectAfter = false;
					return originalUpdate
						.call(this, async (draft) => {
							const result = await change(draft);
							const state = draft as StoredCodexDriverState;
							const journal =
								state.sessions?.[accepted.nativeSessionRef]?.journals?.[
									bridge.nativeTurnId
								];
							const phase = (
								journal?.events.at(-1)?.payload as
									| RuntimeOperationFactV2
									| undefined
							)?.phase;
							const target = fault === "before-result" ? "completed" : "intent";
							if (!injected && phase === target) {
								injected = true;
								if (fault === "after-intent") rejectAfter = true;
								else throw new Error("synthetic Browser durable fault");
							}
							return result;
						})
						.then((result) => {
							if (rejectAfter)
								throw new Error("synthetic Browser process loss after commit");
							return result;
						});
				});
			if (fault === "before-result") {
				await expect(
					driver.executeBrowserTool(
						accepted.nativeSessionRef,
						command.executionId,
						request,
						{ browser },
					),
				).resolves.toMatchObject({
					phase: "unknown",
					success: false,
				});
			} else {
				await expect(
					driver.executeBrowserTool(
						accepted.nativeSessionRef,
						command.executionId,
						request,
						{ browser },
					),
				).rejects.toThrow();
			}
			failure.mockRestore();
			expect(injected).toBe(true);
			expect(externalSideEffect.count).toBe(fault === "before-result" ? 1 : 0);
			expect(calls.value).toBe(fault === "before-result" ? 1 : 0);
			await driver.close();

			const recoveredBridge = new TestCodexBridge();
			const recovered = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(path),
					authorizeExternalAction: async () => ({ revalidate: () => {} }),
				},
				async () => recoveredBridge,
			);
			drivers.push(recovered);
			const retry = await recovered.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				request,
				{ browser },
			);
			if (fault === "before-intent")
				expect(retry).toMatchObject({ phase: "completed", success: true });
			else expect(retry).toMatchObject({ phase: "unknown", success: false });
			expect(externalSideEffect.count).toBe(
				fault === "before-intent" || fault === "before-result" ? 1 : 0,
			);
			expect(calls.value).toBe(
				fault === "before-intent" ? 1 : fault === "before-result" ? 1 : 0,
			);
			const facts = (
				await recovered.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			).filter(
				(event): event is RuntimeEventV2 =>
					event.type === "operation" && event.payload.kind === "tool",
			);
			expect(
				new Set(facts.map((event) => event.payload.operationRef)).size,
			).toBe(1);
			expect(facts.at(-1)?.payload.phase).toBe(
				fault === "before-intent" ? "completed" : "unknown",
			);
		},
	);

	it.each([
		["completed with success false", "completed", false],
		["failed with success true", "failed", true],
		["unknown with success true", "unknown", true],
	] as const)(
		"records an unknown result for a semantically incoherent Browser response: %s",
		async (_name, phase, success) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(join(directory, "driver.json")),
					authorizeExternalAction: async () => ({ revalidate: () => {} }),
				},
				async () => bridge,
			);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const browser = {
				capabilityVersion: 3,
				binding: {
					agentId: command.agentId,
					conversationId: command.conversationId,
					sessionGeneration: command.sessionGeneration,
					resourceFence: 7,
					workloadRevision: 4,
					imageDigest: `sha256:${"a".repeat(64)}`,
				},
				executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) =>
					({
						actionId: request.actionId,
						operationRef: request.operationRef,
						attemptRef: request.attemptRef,
						binding: request.binding,
						phase,
						contentItems: [],
						success,
					}) as RuntimeBrowserToolExecutionResultV1,
			};
			await expect(
				driver.executeBrowserTool(
					accepted.nativeSessionRef,
					command.executionId,
					{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
					{ browser },
				),
			).resolves.toMatchObject({
				phase: "unknown",
				success: false,
				failureCode: "recovery_unconfirmed",
			});
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(
				events
					.filter(
						(event): event is RuntimeEventV2 =>
							event.type === "operation" && event.payload.kind === "tool",
					)
					.map((event) => event.payload.phase),
			).toEqual(["intent", "started", "unknown"]);
		},
	);

	it("records an unknown result for an invalid Browser content projection", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) =>
				({
					actionId: request.actionId,
					operationRef: request.operationRef,
					attemptRef: request.attemptRef,
					binding: request.binding,
					phase: "completed",
					contentItems: [{ type: "toolResult", text: "unexpected" }],
					success: true,
				}) as unknown as RuntimeBrowserToolExecutionResultV1,
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
				{ browser },
			),
		).resolves.toMatchObject({
			phase: "unknown",
			success: false,
			failureCode: "recovery_unconfirmed",
		});
	});

	it("does not complete a Browser action after cancellation", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const controller = new AbortController();
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => {
				controller.abort();
				return {
					actionId: request.actionId,
					operationRef: request.operationRef,
					attemptRef: request.attemptRef,
					binding: request.binding,
					phase: "completed" as const,
					contentItems: [],
					success: true,
				};
			},
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
				{ browser },
				controller.signal,
			),
		).resolves.toMatchObject({ phase: "unknown", success: false });
	});

	it("records a pre-dispatch authorization failure without unknown recovery", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => {
					throw new Error("authorization denied");
				},
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => ({
				actionId: request.actionId,
				operationRef: request.operationRef,
				attemptRef: request.attemptRef,
				binding: request.binding,
				phase: "completed" as const,
				contentItems: [],
				success: true,
			}),
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
				{ browser },
			),
		).resolves.toMatchObject({
			phase: "failed",
			success: false,
			failureCode: "operation_failed",
		});
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(
			events
				.filter(
					(event): event is RuntimeEventV2 =>
						event.type === "operation" && event.payload.kind === "tool",
				)
				.map((event) => event.payload.phase),
		).toEqual(["intent", "failed"]);
	});

	it.each([
		["missing context", undefined],
		[
			"foreign context",
			{
				capabilityVersion: 3,
				binding: {
					agentId: "agent-foreign",
					conversationId: "conversation-codex",
					sessionGeneration: 1,
					resourceFence: 7,
					workloadRevision: 4,
					imageDigest: `sha256:${"a".repeat(64)}`,
				},
			},
		],
	] as const)("fails closed with %s", async (_name, browser) => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{
					tool: "browser_observe",
					arguments: {},
					pageRevision: 1,
				},
				browser ? { browser } : {},
			),
		).rejects.toThrow();
	});

	it("keeps an uncertain Browser result unknown and blocks the journal", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(join(directory, "driver.json")),
				authorizeExternalAction: async () => ({ revalidate: () => {} }),
			},
			async () => bridge,
		);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const browser = {
			capabilityVersion: 3,
			binding: {
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				resourceFence: 7,
				workloadRevision: 4,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			executeTool: async (request: RuntimeBrowserToolExecutionRequestV1) => ({
				actionId: request.actionId,
				operationRef: request.operationRef,
				attemptRef: request.attemptRef,
				binding: request.binding,
				phase: "unknown" as const,
				contentItems: [],
				success: false,
			}),
		};
		await expect(
			driver.executeBrowserTool(
				accepted.nativeSessionRef,
				command.executionId,
				{ tool: "browser_observe", arguments: {}, pageRevision: 1 },
				{ browser },
			),
		).resolves.toMatchObject({ phase: "unknown", success: false });
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(
			events
				.filter(
					(event): event is RuntimeEventV2 =>
						event.type === "operation" && event.payload.kind === "tool",
				)
				.map((event) => event.payload.phase),
		).toEqual(["intent", "started", "unknown"]);
	});

	it("journals an available result projection once and replays it after restart", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const projection = {
			schemaVersion: 1 as const,
			fileId: "result-file-codex",
			kind: "result" as const,
			descriptor: {
				name: "answer.txt",
				mediaType: "text/plain",
				sizeBytes: 7,
				sha256: "b".repeat(64),
			},
			status: "available" as const,
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		const receiptBridge = createRuntimeFileBridgeV1({
			binding: {
				actorId: "actor-codex",
				channelId: "web",
				agentId: command.agentId,
				conversationId: command.conversationId,
				executionId: command.executionId,
				sessionGeneration: command.sessionGeneration,
				grantId: "grant-codex",
				expiresAt: Date.now() + 60_000,
				inputFileIds: [],
			},
			now: () => Date.now(),
			isRevoked: () => false,
			isCurrent: () => true,
			readInput: async () => {
				throw new Error("unused");
			},
			writeResult: async () => projection,
		});
		const receipt = await receiptBridge.writeResult(
			projection.descriptor,
			new ReadableStream<Uint8Array>(),
		);
		await driver.recordResultFile(command, receipt);
		await driver.recordResultFile(command, receipt);
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(events.filter((event) => event.type === "file")).toEqual([
			expect.objectContaining({
				executionId: command.executionId,
				type: "file",
				payload: {
					fileId: projection.fileId,
					name: projection.descriptor.name,
					mimeType: projection.descriptor.mediaType,
					sizeBytes: projection.descriptor.sizeBytes,
				},
			}),
		]);
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			await expect(
				driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).resolves.toBe("completed");
		});
		const secondCommand = submitCommand({
			operationId: "execution-codex-2",
			executionId: "execution-codex-2",
		});
		await expect(driver.execute(secondCommand)).resolves.toMatchObject({
			result: { outcome: "accepted", status: "running" },
		});
		await expect(
			driver.recordResultFile(secondCommand, receipt),
		).rejects.toThrow();
		await bridge.emitTurnCompleted("completed");
		const finalEvents = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		await driver.close();
		const recovered = await openDriver(path, new TestCodexBridge());
		drivers.push(recovered);
		await expect(
			recovered.replayEvents(accepted.nativeSessionRef, command.executionId),
		).resolves.toEqual(finalEvents);
		await expect(
			recovered.recordResultFile(command, {
				projection: {
					...projection,
					descriptor: { ...projection.descriptor, name: "forged.txt" },
				},
			}),
		).rejects.toThrow();
		await expect(
			recovered.recordResultFile(
				{
					...command,
					executionId: "foreign-execution",
					operationId: command.operationId,
				},
				receipt,
			),
		).rejects.toThrow();
	});

	it("rejects an unsupported V2 selection before starting a native Turn", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);

		const result = await driver.execute(
			submitCommandV2({
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-unsupported",
					reasoningLevel: "high",
				},
			}),
		);

		expect(result.result).toEqual({
			outcome: "rejected",
			code: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
			message: "Runtime model selection is unsupported",
			retryable: false,
		});
		expect(bridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
		]);
		expect(JSON.stringify(result)).not.toContain("gpt-5.3-codex");
	});

	it("replays an unsupported selection after a crash immediately following its first durable write", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommandV2({
			selection: {
				schemaVersion: 1,
				modelOptionId: "model-option-unsupported",
				reasoningLevel: "high",
			},
		});
		const originalUpdate = DurableJsonFile.prototype.update;
		const crash = vi
			.spyOn(DurableJsonFile.prototype, "update")
			.mockImplementationOnce(function (
				this: DurableJsonFile<unknown>,
				change,
			) {
				return originalUpdate.call(this, change).then(() => {
					throw new Error("simulated process loss after persist");
				});
			});
		await expect(driver.execute(command)).rejects.toThrow();
		crash.mockRestore();
		await driver.close();
		const persisted = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		expect(Object.values(persisted.operations)).toEqual([
			expect.objectContaining({
				state: "resolved",
				record: expect.objectContaining({
					result: expect.objectContaining({
						outcome: "rejected",
						code: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
					}),
				}),
			}),
		]);
		expect(bridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
		]);
		const recoveredBridge = new TestCodexBridge();
		const recovered = await openDriver(path, recoveredBridge);
		drivers.push(recovered);
		const before = recoveredBridge.requests.length;
		const replay = await recovered.execute(command);
		expect(replay.result).toMatchObject({
			outcome: "rejected",
			code: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
		});
		expect(await recovered.lookupOperation(command)).toEqual({
			state: "found",
			record: replay,
		});
		expect(recoveredBridge.requests.slice(before)).toEqual([]);
	});

	it("resets a legacy V1 Turn to configured defaults after a V2 override", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const selected = await driver.execute(
			submitCommandV2({
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-alternate",
					reasoningLevel: "low",
				},
			}),
		);
		bridge.setTurnStatus("completed");
		await driver.getStatus(selected.nativeSessionRef, "execution-codex");

		await driver.execute(
			submitCommand({
				operationId: "execution-codex-v1-after-v2",
				executionId: "execution-codex-v1-after-v2",
				turnId: "turn-codex-v1-after-v2",
				nativeSessionRef: selected.nativeSessionRef,
			}),
		);

		expect(
			bridge.requests
				.filter(({ method }) => method === "turn/start")
				.map(({ params }) => params),
		).toEqual([
			{
				threadId: bridge.nativeThreadId,
				clientUserMessageId: "execution-codex",
				input: [{ type: "text", text: "synthetic-input" }],
				model: "gpt-5.2-codex",
				effort: "low",
			},
			{
				threadId: bridge.nativeThreadId,
				clientUserMessageId: "execution-codex-v1-after-v2",
				input: [{ type: "text", text: "synthetic-input" }],
				model: "gpt-5.3-codex",
				effort: "high",
			},
		]);
	});

	it("persists a redacted unsupported result for a native V2 refusal", async () => {
		const directory = await runtimeDirectory();
		const driverPath = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		bridge.rejectNextSelectedTurn();
		const driver = await openDriver(driverPath, bridge);
		drivers.push(driver);
		const runtimeHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequestV2();

		const rejected = await runtimeHost.submitTurnV2(request);
		expect(rejected.result).toEqual({
			outcome: "rejected",
			code: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
			message: "Runtime model selection is unsupported",
			retryable: false,
		});
		expect(
			await runtimeHost.submitTurnV2({
				...request,
				requestId: "request-codex-native-refusal-replay",
			}),
		).toEqual(rejected);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
		const state = await readFile(driverPath, "utf8");
		expect(state).not.toContain("acceptanceUncertainOperationKey");
		expect(JSON.stringify(rejected)).not.toContain(
			"invalid thread settings override",
		);
	});

	it.each([
		[-32_600, "other native request failure"],
		[-32_602, "invalid thread settings override: generic invalid params"],
		[-32_603, "invalid thread settings override: internal failure"],
		[-32_001, "invalid thread settings override: overloaded"],
	] as const)(
		"keeps non-selection JSON-RPC error %i on the uncertain path",
		async (code, message) => {
			const directory = await runtimeDirectory();
			const driverPath = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			bridge.rejectNextSelectedTurn({ code, message });
			const driver = await openDriver(driverPath, bridge);
			drivers.push(driver);

			await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			const state = await readFile(driverPath, "utf8");
			expect(state).toContain("acceptanceUncertainOperationKey");
			expect(state).not.toContain(message);
		},
	);

	it.each(["stop", "generation-cancel"] as const)(
		"keeps %s pending until exact model Turn cleanup completes",
		async (kind) => {
			const directory = await runtimeDirectory();
			const driverPath = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			bridge.completeOnInterrupt("interrupted");
			let releaseCleanup: (() => void) | undefined;
			let cleanupStarted: (() => void) | undefined;
			const cleanupGate = new Promise<void>((resolve) => {
				releaseCleanup = resolve;
			});
			const cleanupStartedPromise = new Promise<void>((resolve) => {
				cleanupStarted = resolve;
			});
			const cleanupCalls: { consumed: boolean; turn: CodexNativeTurn }[] = [];
			modelTransportTestHooks.cancelTurn = (turn, cancel) => {
				const call = { consumed: false, turn };
				cleanupCalls.push(call);
				if (cleanupCalls.length > 1) return cancel();
				const completion = cancel().then(() => {
					cleanupStarted?.();
					return cleanupGate;
				});
				return new ObservableCleanupPromise(
					(resolve, reject) => {
						void completion.then(resolve, reject);
					},
					() => {
						call.consumed = true;
					},
				);
			};
			const driver = await openDriverWithModelAccess(driverPath, bridge);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			const command =
				kind === "stop"
					? stopCommand(submitted.nativeSessionRef)
					: generationCancelCommand(submitted.nativeSessionRef);
			const interruption = driver.execute(command);
			void interruption.catch(() => {});
			let settled = false;
			void interruption.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);

			await cleanupStartedPromise;
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			try {
				expect(settled).toBe(false);
				expect(cleanupCalls).toEqual([
					{
						consumed: true,
						turn: {
							threadId: bridge.nativeThreadId,
							turnId: bridge.nativeTurnId,
						},
					},
				]);
				const pendingState = JSON.parse(
					await readFile(driverPath, "utf8"),
				) as StoredCodexDriverState;
				const operationKey = JSON.stringify([
					command.agentId,
					command.conversationId,
					command.sessionGeneration,
					command.kind,
					command.operationId,
				]);
				expect(pendingState.operations[operationKey]).toMatchObject({
					state: "prepared",
				});
				expect(pendingState.operations[operationKey]?.record).toBeUndefined();
			} finally {
				releaseCleanup?.();
			}

			await expect(interruption).resolves.toMatchObject({
				result: { outcome: "accepted", status: "cancelled" },
			});
			const resolvedState = JSON.parse(
				await readFile(driverPath, "utf8"),
			) as StoredCodexDriverState;
			const operationKey = JSON.stringify([
				command.agentId,
				command.conversationId,
				command.sessionGeneration,
				command.kind,
				command.operationId,
			]);
			expect(resolvedState.operations[operationKey]).toMatchObject({
				state: "resolved",
				record: {
					result: { outcome: "accepted", status: "cancelled" },
				},
			});
		},
	);

	it.each(["stop", "generation-cancel"] as const)(
		"closes the exact silent upstream during bounded %s handling",
		async (kind) => {
			const directory = await runtimeDirectory();
			let upstreamClosed: (() => void) | undefined;
			let upstreamContacted: (() => void) | undefined;
			const upstreamClosedPromise = new Promise<void>((resolve) => {
				upstreamClosed = resolve;
			});
			const upstreamContactedPromise = new Promise<void>((resolve) => {
				upstreamContacted = resolve;
			});
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamContacted?.();
					response.once("close", () => upstreamClosed?.());
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write('data: {"type":"response.created","response":{}}\n\n');
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			if (!loopback) throw new Error("missing loopback access");
			const response = await modelRequest(loopback, bridge);
			await upstreamContactedPromise;
			bridge.completeOnInterrupt("interrupted");

			const command =
				kind === "stop"
					? stopCommand(submitted.nativeSessionRef)
					: generationCancelCommand(submitted.nativeSessionRef);
			await expect(driver.execute(command)).resolves.toMatchObject({
				result: { outcome: "accepted", status: "cancelled" },
			});
			await expect(upstreamClosedPromise).resolves.toBeUndefined();
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toHaveLength(1);
			await response.body?.cancel().catch(() => {});
		},
	);

	it.each(["stop", "generation-cancel"] as const)(
		"requests native interruption before aborting the stream during %s",
		async (kind) => {
			const directory = await runtimeDirectory();
			let upstreamClosed: (() => void) | undefined;
			let upstreamIsClosed = false;
			let upstreamContacted: (() => void) | undefined;
			const upstreamClosedPromise = new Promise<void>((resolve) => {
				upstreamClosed = resolve;
			});
			const upstreamContactedPromise = new Promise<void>((resolve) => {
				upstreamContacted = resolve;
			});
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamContacted?.();
					response.once("close", () => {
						upstreamIsClosed = true;
						upstreamClosed?.();
					});
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write('data: {"type":"response.created","response":{}}\n\n');
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			if (!loopback) throw new Error("missing loopback access");
			const response = await modelRequest(loopback, bridge);
			await upstreamContactedPromise;
			bridge.completeOnInterrupt("interrupted");
			bridge.beforeInterrupt = async () => {
				expect(upstreamIsClosed).toBe(false);
				if (!loopback) throw new Error("missing loopback access");
				const late = await modelRequest(loopback, bridge);
				expect(late.status).toBe(409);
				await late.body?.cancel();
			};
			modelTransportTestHooks.cancelTurn = async (_turn, cancel) => {
				await cancel();
				if (
					!bridge.requests.some(({ method }) => method === "turn/interrupt")
				) {
					bridge.setTurnStatus("failed");
				}
			};

			const command =
				kind === "stop"
					? stopCommand(submitted.nativeSessionRef)
					: generationCancelCommand(submitted.nativeSessionRef);
			await expect(driver.execute(command)).resolves.toMatchObject({
				result: { outcome: "accepted", status: "cancelled" },
			});
			await expect(upstreamClosedPromise).resolves.toBeUndefined();
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toHaveLength(1);
			await response.body?.cancel().catch(() => {});
		},
	);

	it.each(["stop", "generation-cancel"] as const)(
		"keeps concurrent pending %s lookup observational until native interruption",
		async (kind) => {
			const directory = await runtimeDirectory();
			let upstreamClosed: (() => void) | undefined;
			let upstreamIsClosed = false;
			let upstreamContacted: (() => void) | undefined;
			const upstreamClosedPromise = new Promise<void>((resolve) => {
				upstreamClosed = resolve;
			});
			const upstreamContactedPromise = new Promise<void>((resolve) => {
				upstreamContacted = resolve;
			});
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamContacted?.();
					response.once("close", () => {
						upstreamIsClosed = true;
						upstreamClosed?.();
					});
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write('data: {"type":"response.created","response":{}}\n\n');
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			if (!loopback) throw new Error("missing loopback access");
			const response = await modelRequest(loopback, bridge);
			await upstreamContactedPromise;
			bridge.completeOnInterrupt("interrupted");
			let cancelledBeforeInterrupt = false;
			modelTransportTestHooks.cancelTurn = async (_turn, cancel) => {
				if (
					!bridge.requests.some(({ method }) => method === "turn/interrupt")
				) {
					cancelledBeforeInterrupt = true;
				}
				await cancel();
			};

			const command =
				kind === "stop"
					? stopCommand(submitted.nativeSessionRef)
					: generationCancelCommand(submitted.nativeSessionRef);
			bridge.holdTurnsList();
			const execution = driver.execute(command);
			await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(1));
			const lookup = driver.lookupOperation(command);
			await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(2));
			bridge.respondToHeldTurnsListWithStatus("inProgress", 1);
			const lookupResult = await lookup;
			const closedDuringLookup = upstreamIsClosed;
			const interruptsDuringLookup = bridge.requests.filter(
				({ method }) => method === "turn/interrupt",
			).length;
			const late = await modelRequest(loopback, bridge);
			await late.body?.cancel();
			bridge.respondToHeldTurnsListWithStatus("inProgress");
			await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(1));
			bridge.respondToHeldTurnsListWithStatus("interrupted");
			await expect(execution).resolves.toMatchObject({
				result: { outcome: "accepted", status: "cancelled" },
			});
			await expect(upstreamClosedPromise).resolves.toBeUndefined();
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toHaveLength(1);
			await response.body?.cancel().catch(() => {});
			expect(lookupResult).toEqual({ state: "unknown" });
			expect(interruptsDuringLookup).toBe(0);
			expect(late.status).toBe(409);
			expect(closedDuringLookup).toBe(false);
			expect(cancelledBeforeInterrupt).toBe(false);
		},
	);

	it.each(["stop", "generation-cancel"] as const)(
		"drains the stream even when native interruption RPC rejects during %s",
		async (kind) => {
			const directory = await runtimeDirectory();
			let upstreamClosed: (() => void) | undefined;
			let upstreamIsClosed = false;
			let upstreamContacted: (() => void) | undefined;
			const upstreamClosedPromise = new Promise<void>((resolve) => {
				upstreamClosed = resolve;
			});
			const upstreamContactedPromise = new Promise<void>((resolve) => {
				upstreamContacted = resolve;
			});
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamContacted?.();
					response.once("close", () => {
						upstreamIsClosed = true;
						upstreamClosed?.();
					});
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.write('data: {"type":"response.created","response":{}}\n\n');
				}),
			);
			const bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			if (!loopback) throw new Error("missing loopback access");
			const response = await modelRequest(loopback, bridge);
			await upstreamContactedPromise;
			bridge.interruptError = {
				code: -32000,
				message: "synthetic interrupt rejection",
			};
			bridge.beforeInterrupt = async () => {
				expect(upstreamIsClosed).toBe(false);
				if (!loopback) throw new Error("missing loopback access");
				const late = await modelRequest(loopback, bridge);
				expect(late.status).toBe(409);
				await late.body?.cancel();
			};

			const command =
				kind === "stop"
					? stopCommand(submitted.nativeSessionRef)
					: generationCancelCommand(submitted.nativeSessionRef);
			await expect(driver.execute(command)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			await expect(upstreamClosedPromise).resolves.toBeUndefined();
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toHaveLength(1);
			await response.body?.cancel().catch(() => {});
		},
	);

	it("waits for a recognized native Turn then admits its delayed start response", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
			undefined,
			upstreamModelAccess.credential,
			undefined,
			true,
		);
		drivers.push(driver);
		const submission = driver.execute(submitCommand());
		void submission.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		await bridge.emitNotification();
		if (!loopback) throw new Error("missing loopback access");
		let modelSettled = false;
		const pendingModel = modelRequest(loopback, bridge).then((response) => {
			modelSettled = true;
			return response;
		});

		try {
			await new Promise<void>((resolve) => setTimeout(resolve, 2_100));
			expect(modelSettled).toBe(false);
			expect(upstreamCalls).toBe(0);
			bridge.respondToHeldTurnStart();
			const response = await pendingModel;
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(completedEvent());
			expect(upstreamCalls).toBe(1);
		} finally {
			if (bridge.pendingTurnStartCount() > 0) bridge.respondToHeldTurnStart();
			await submission;
		}
	});

	it("keeps a request that already passed model admission when registration races its failure", async () => {
		const directory = await runtimeDirectory();
		const endpoint = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		modelTransportTestHooks.registerTurn = () => false;
		modelTransportTestHooks.waitForModelRequest = async () => true;
		const bridge = new TestCodexBridge();
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			undefined,
			undefined,
			upstreamModelAccess.credential,
			undefined,
			true,
		);
		drivers.push(driver);
		await expect(driver.execute(submitCommand())).resolves.toMatchObject({
			result: { outcome: "accepted" },
		});
		const persisted = JSON.parse(
			await readFile(join(directory, "driver.json"), "utf8"),
		) as { operations?: Record<string, { admissionRecoveryPending?: true }> };
		expect(Object.values(persisted.operations ?? {})).not.toContainEqual(
			expect.objectContaining({ admissionRecoveryPending: true }),
		);
	});

	it("finishes a running execution from a durably recorded model HTTP failure", async () => {
		const directory = await runtimeDirectory();
		const endpoint = await listen(
			createServer((_request, response) => {
				response.writeHead(401, { "content-type": "application/json" });
				response.end(
					JSON.stringify({ error: { message: "synthetic failure" } }),
				);
			}),
		);
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		if (!loopback) throw new Error("missing loopback access");
		const response = await modelRequest(loopback, bridge);
		expect(response.status).toBe(401);
		await response.text();
		expect(
			await driver.getStatus(submitted.nativeSessionRef, "execution-codex"),
		).toBe("failed");
	});

	it("keeps unconfirmed model results readable without claiming terminal timing", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end("data: malformed\n\n");
			}),
		);
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const command = submitCommandV2();
		const accepted = await driver.execute(command);
		if (!loopback) throw new Error("missing loopback access");
		const response = await modelRequest(loopback, bridge);
		await response.text();
		const facts = (
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId)
		).flatMap((event) => (event.type === "operation" ? [event.payload] : []));
		expect(facts.map((fact) => fact.phase)).toEqual([
			"intent",
			"started",
			"unknown",
		]);
		expect(new Set(facts.map((fact) => fact.operationRef)).size).toBe(1);
		expect(new Set(facts.map((fact) => fact.attemptRef)).size).toBe(1);
		const fact = facts.at(-1);
		expect(fact).toMatchObject({
			kind: "model",
			phase: "unknown",
			failureCode: "response_incomplete",
			startedAt: expect.any(String),
		});
		expect(fact).not.toHaveProperty("finishedAt");
		expect(fact).not.toHaveProperty("durationMs");
		const repeated = await modelRequest(loopback, bridge);
		expect(repeated.status).toBe(409);
		await repeated.text();
		expect(upstreamCalls).toBe(1);
	});

	it("keeps a start response without a recognized notification unavailable", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const command = submitCommand();
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const recognition = driver as unknown as {
			waitForNativeTurnStarted(
				threadId: string,
				turnId: string,
				deadline: number,
			): Promise<boolean>;
		};
		const waitForStarted = vi.spyOn(recognition, "waitForNativeTurnStarted");
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const submission = driver.execute(command);
		void submission.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		if (!loopback) throw new Error("missing loopback access");
		const pendingModel = modelRequest(loopback, bridge).then(
			(response) => response.status,
			() => "closed" as const,
		);
		bridge.respondToHeldTurnStart();
		await vi.waitFor(async () => {
			const stored = JSON.parse(await readFile(path, "utf8")) as {
				operations: Record<string, StoredCodexOperation>;
			};
			expect(Object.values(stored.operations)).toContainEqual(
				expect.objectContaining({ admissionPending: true }),
			);
		});
		// Persisting admissionPending precedes registration of the recognition timer.
		await vi.waitFor(() => expect(waitForStarted).toHaveBeenCalledOnce());
		await vi.advanceTimersByTimeAsync(30_000);

		await expect(submission).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(await pendingModel).not.toBe(200);
		expect(upstreamCalls).toBe(0);
		const stored = JSON.parse(await readFile(path, "utf8")) as {
			operations: Record<string, StoredCodexOperation>;
		};
		expect(Object.values(stored.operations)).toContainEqual(
			expect.objectContaining({
				state: "resolved",
				admissionPending: true,
			}),
		);
		expect(await driver.lookupOperation(command)).toEqual({ state: "unknown" });
	});

	it("confirms a terminal result persisted after start recognition but before model registration", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.end();
			}),
		);
		const bridge = new TestCodexBridge();
		const driver = await openDriverWithModelEndpoint(path, bridge, endpoint);
		drivers.push(driver);
		const recognition = driver as unknown as {
			waitForNativeTurnStarted(
				threadId: string,
				turnId: string,
				deadline: number,
			): Promise<boolean>;
		};
		let terminalCancelled = false;
		modelTransportTestHooks.cancelTurn = async (_turn, cancel) => {
			await cancel();
			terminalCancelled = true;
		};
		const waitForStarted = recognition.waitForNativeTurnStarted.bind(driver);
		vi.spyOn(recognition, "waitForNativeTurnStarted").mockImplementationOnce(
			async (...args) => {
				const recognized = await waitForStarted(...args);
				expect(recognized).toBe(true);
				await bridge.emitTurnCompleted("completed");
				await vi.waitFor(() => expect(terminalCancelled).toBe(true));
				return recognized;
			},
		);
		let registered: boolean | undefined;
		modelTransportTestHooks.registerTurn = (_turn, _deadline, register) => {
			registered = register();
			return registered;
		};
		const command = submitCommand();
		const accepted = await driver.execute(command);
		expect(registered).toBe(false);
		expect(accepted.result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		expect(await driver.lookupOperation(command)).toMatchObject({
			state: "found",
		});
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
		expect(
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId),
		).toContainEqual(expect.objectContaining({ type: "completed" }));
		const stored = JSON.parse(await readFile(path, "utf8")) as {
			operations: Record<string, StoredCodexOperation>;
		};
		expect(
			Object.values(stored.operations).every(
				(operation) => operation.admissionPending === undefined,
			),
		).toBe(true);
		expect(upstreamCalls).toBe(0);
		await driver.close();
		const recovered = await openDriverWithModelEndpoint(
			path,
			new TestCodexBridge(),
			endpoint,
		);
		drivers.push(recovered);
		expect((await recovered.execute(command)).result).toEqual(accepted.result);
		expect(
			await recovered.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
	});

	it("keeps an expired durable model admission unavailable after restart", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const now = vi.spyOn(Date, "now");
		let observedDeadline: number | undefined;
		modelTransportTestHooks.registerTurn = (_turn, deadline, register) => {
			if (deadline === undefined) throw new Error("missing admission deadline");
			observedDeadline = deadline;
			now.mockReturnValue(deadline);
			return register();
		};
		const command = submitCommand();
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submission = driver.execute(command);
		void submission.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		await bridge.emitNotification();
		if (!loopback) throw new Error("missing loopback access");
		const pendingModel = modelRequest(loopback, bridge).then(
			(response) => response.status,
			() => "closed" as const,
		);
		bridge.respondToHeldTurnStart();

		await expect(submission).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(observedDeadline).toEqual(expect.any(Number));
		expect(await pendingModel).not.toBe(200);
		expect(upstreamCalls).toBe(0);
		const stored = JSON.parse(await readFile(path, "utf8")) as {
			sessions: Record<string, StoredCodexSession>;
			operations: Record<string, StoredCodexOperation>;
		};
		expect(Object.values(stored.operations)).toContainEqual(
			expect.objectContaining({
				state: "resolved",
				admissionRecoveryPending: true,
			}),
		);
		expect(await driver.lookupOperation(command)).toEqual({ state: "unknown" });
		const nativeSessionRef = Object.keys(stored.sessions)[0];
		if (!nativeSessionRef) throw new Error("missing native Session");
		await expect(
			driver.getStatus(nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });

		await driver.close();
		modelTransportTestHooks.registerTurn = undefined;
		now.mockRestore();
		const recoveredBridge = new TestCodexBridge();
		const recovered = await openDriverWithModelEndpoint(
			path,
			recoveredBridge,
			endpoint,
		);
		drivers.push(recovered);
		const beforeRecovery = recoveredBridge.requests.length;
		await expect(
			recovered.replayEvents(nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		await expect(
			recovered.subscribeEvents(nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(
			recoveredBridge.requests
				.slice(beforeRecovery)
				.filter(({ method }) =>
					["thread/resume", "thread/turns/list", "thread/items/list"].includes(
						method,
					),
				),
		).toHaveLength(0);

		await expect(recovered.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(await recovered.lookupOperation(command)).toEqual({
			state: "unknown",
		});
		await expect(
			recovered.getStatus(nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(upstreamCalls).toBe(0);
	});

	it("keeps a legitimate model request waiting while turn-start persistence takes over two seconds", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const received = Promise.withResolvers<void>();
		const originalEmit = Server.prototype.emit;
		vi.spyOn(Server.prototype, "emit").mockImplementation(function (
			this: Server,
			event: string | symbol,
			...args: unknown[]
		) {
			if (
				event === "request" &&
				(args[0] as IncomingMessage).headers["x-codex-turn-metadata"]
			)
				received.resolve();
			return Reflect.apply(originalEmit, this, [event, ...args]);
		});
		const persisted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		const originalUpdate = DurableJsonFile.prototype.update;
		vi.spyOn(DurableJsonFile.prototype, "update").mockImplementation(function (
			this: DurableJsonFile<unknown>,
			change,
		) {
			return originalUpdate.call(this, change).then(async (result) => {
				if (
					!held &&
					typeof result === "object" &&
					result !== null &&
					"pendingOperationKey" in result &&
					result.pendingOperationKey
				) {
					held = true;
					persisted.resolve();
					await release.promise;
				}
				return result;
			});
		});
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submission = driver.execute(submitCommand());
		void submission.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		if (!loopback) throw new Error("missing loopback access");
		const pendingModel = modelRequest(loopback, bridge);
		await received.promise;
		await bridge.emitNotification();
		await persisted.promise;
		try {
			await new Promise((resolve) => setTimeout(resolve, 2300));
			expect(upstreamCalls).toBe(0);
		} finally {
			release.resolve();
		}
		bridge.respondToHeldTurnStart();
		await expect(submission).resolves.toMatchObject({
			result: { outcome: "accepted", status: "running" },
		});
		const response = await pendingModel;
		const output = await response.text();
		expect(response.status).toBe(200);
		expect(output).toBe(completedEvent());
		expect(upstreamCalls).toBe(1);
	}, 10000);

	it.each([
		"success",
		"deadline",
		"failure",
		"recovery-failure",
		"recovery-ack-failure",
		"recovery-disk-failure",
	] as const)(
		"parks model requests until final durable admission acknowledgement: %s",
		async (outcome) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const command = submitCommand();
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let intercept = true;
			const originalUpdate = DurableJsonFile.prototype.update;
			vi.spyOn(DurableJsonFile.prototype, "update").mockImplementation(
				function (this: DurableJsonFile<unknown>, change) {
					const before = this.read() as {
						operations?: Record<
							string,
							{ admissionPending?: true; admissionRecoveryPending?: true }
						>;
					};
					const wasPending = Object.values(before.operations ?? {}).some(
						(operation) => operation.admissionPending,
					);
					return originalUpdate
						.call(this, async (draft) => {
							const result = await change(draft);
							const after = draft as typeof before;
							if (
								(outcome === "recovery-failure" ||
									outcome === "recovery-disk-failure") &&
								Object.values(before.operations ?? {}).some(
									(operation) => operation.admissionRecoveryPending,
								) &&
								Object.values(after.operations ?? {}).every(
									(operation) => !operation.admissionRecoveryPending,
								)
							) {
								// Per-request durable intent waits until final Turn admission
								// has returned successfully, including its acknowledgement.
								expect(upstreamCalls).toBe(0);
								if (outcome === "recovery-disk-failure") {
									// The replacement file is visible, but fsync failed before in-memory state advanced.
									await writeFile(path, JSON.stringify(draft));
									expect(
										Object.values(
											(this.read() as typeof before).operations ?? {},
										).some((operation) => operation.admissionRecoveryPending),
									).toBe(true);
								}

								throw new Error("recovery confirmation persistence failed");
							}
							return result;
						})
						.then(async (result) => {
							const after = this.read() as typeof before;
							if (
								outcome === "recovery-ack-failure" &&
								Object.values(before.operations ?? {}).some(
									(operation) => operation.admissionRecoveryPending,
								) &&
								Object.values(after.operations ?? {}).every(
									(operation) => !operation.admissionRecoveryPending,
								)
							) {
								expect(upstreamCalls).toBe(0);
								throw new Error("recovery confirmation acknowledgement failed");
							}

							if (
								intercept &&
								wasPending &&
								Object.values(after.operations ?? {}).every(
									(operation) => !operation.admissionPending,
								)
							) {
								intercept = false;
								held.resolve();
								await release.promise;
							}
							return result;
						});
				},
			);
			const bridge = new TestCodexBridge();
			bridge.holdTurnStart();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submission = driver.execute(command);
			void submission.catch(() => {});
			await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
			await bridge.emitNotification();
			if (!loopback) throw new Error("missing loopback access");
			const pendingModel = modelRequest(loopback, bridge).then(
				(response) => response.status,
				() => "closed",
			);
			bridge.respondToHeldTurnStart();
			await held.promise;
			try {
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect(upstreamCalls).toBe(0);
				const stored = JSON.parse(await readFile(path, "utf8")) as {
					sessions: Record<string, unknown>;
					operations: Record<string, StoredCodexOperation>;
				};
				expect(Object.values(stored.operations)).toContainEqual(
					expect.objectContaining({ admissionRecoveryPending: true }),
				);
				const ref = Object.keys(stored.sessions)[0];
				if (!ref) throw new Error("missing Session");
				expect(await driver.lookupOperation(command)).toEqual({
					state: "unknown",
				});
				await expect(
					driver.getStatus(ref, command.executionId),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				const recoveredBridge = new TestCodexBridge();
				const recovered = await openDriverWithModelEndpoint(
					path,
					recoveredBridge,
					endpoint,
				);
				drivers.push(recovered);
				const before = recoveredBridge.requests.length;
				await expect(recovered.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
				await expect(
					recovered.getStatus(ref, command.executionId),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				expect(recoveredBridge.requests.length).toBe(before);
				if (outcome === "deadline")
					vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
				if (outcome === "failure")
					release.reject(new Error("confirmation acknowledgement failed"));
			} finally {
				release.resolve();
			}
			if (outcome === "success") {
				await expect(submission).resolves.toMatchObject({
					result: { outcome: "accepted", status: "running" },
				});
				expect(await pendingModel).toBe(200);
				expect(upstreamCalls).toBe(1);
			} else {
				await expect(submission).rejects.toThrow();
				expect(await pendingModel).not.toBe(200);
				expect(upstreamCalls).toBe(0);
				expect(await driver.lookupOperation(command)).toEqual({
					state: "unknown",
				});
				const stored = JSON.parse(await readFile(path, "utf8")) as {
					operations: Record<string, StoredCodexOperation>;
				};
				expect(Object.values(stored.operations)).toContainEqual(
					expect.objectContaining({ admissionRecoveryPending: true }),
				);
				await driver.close();
				const restartedBridge = new TestCodexBridge();
				const restarted = await openDriverWithModelEndpoint(
					path,
					restartedBridge,
					endpoint,
				);
				drivers.push(restarted);
				const requestsBefore = restartedBridge.requests.length;
				await expect(restarted.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
				expect(await restarted.lookupOperation(command)).toEqual({
					state: "unknown",
				});
				expect(restartedBridge.requests.length).toBe(requestsBefore);
			}
		},
	);

	it("expires model admission while durable update acknowledgement is held", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.end();
			}),
		);
		let releasePersistence: (() => void) | undefined;
		const persistenceReleased = new Promise<void>((resolve) => {
			releasePersistence = resolve;
		});
		let admissionPersisted: (() => void) | undefined;
		const admissionPersistedPromise = new Promise<void>((resolve) => {
			admissionPersisted = resolve;
		});
		let held = false;
		const originalUpdate = DurableJsonFile.prototype.update;
		vi.spyOn(DurableJsonFile.prototype, "update").mockImplementation(function (
			this: DurableJsonFile<unknown>,
			change,
		) {
			return originalUpdate.call(this, change).then(async (result) => {
				const state = this.read() as {
					operations?: Record<string, { admissionPending?: unknown }>;
				};
				if (
					!held &&
					Object.values(state.operations ?? {}).some(
						(operation) => operation.admissionPending === true,
					)
				) {
					held = true;
					admissionPersisted?.();
					await persistenceReleased;
				}
				return result;
			});
		});
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		vi.useFakeTimers();
		const submission = driver.execute(submitCommand());
		void submission.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		await bridge.emitNotification();
		if (!loopback) throw new Error("missing loopback access");
		const pendingModel = modelRequest(loopback, bridge).then(
			(response) => response.status,
			() => "closed" as const,
		);
		bridge.respondToHeldTurnStart();
		await admissionPersistedPromise;

		try {
			await vi.advanceTimersByTimeAsync(30_000);
			expect(await pendingModel).not.toBe(200);
			expect(upstreamCalls).toBe(0);
			let submissionSettled = false;
			void submission.then(
				() => {
					submissionSettled = true;
				},
				() => {
					submissionSettled = true;
				},
			);
			await Promise.resolve();
			expect(submissionSettled).toBe(false);
		} finally {
			releasePersistence?.();
		}
		await expect(submission).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(upstreamCalls).toBe(0);
	});

	it("does not admit a Turn completed before its start response is resolved", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.end();
			}),
		);
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submission = driver.execute(submitCommand());
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		await bridge.emitNotification();
		if (!loopback) throw new Error("missing loopback access");
		const pendingModel = modelRequest(loopback, bridge).then(
			(response) => response.status,
			() => "closed" as const,
		);
		await bridge.emitTurnCompleted("completed");
		bridge.respondToHeldTurnStart();

		await expect(submission).resolves.toMatchObject({
			result: { outcome: "accepted", status: "completed" },
		});
		expect(await pendingModel).not.toBe(200);
		expect(upstreamCalls).toBe(0);
	});

	it.each([
		["terminal status", "codex-native-turn-private", "completed"],
		["conflicting Turn ID", "codex-native-turn-conflicting", "inProgress"],
	] as const)(
		"does not admit a model request from a %s start notification",
		async (_name, notifiedTurnId, status) => {
			const directory = await runtimeDirectory();
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.end();
				}),
			);
			const bridge = new TestCodexBridge();
			bridge.holdTurnStart();
			let loopback: CodexModelAccess | undefined;
			const driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const submission = driver.execute(submitCommand());
			void submission.catch(() => {});
			await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
			if (!loopback) throw new Error("missing loopback access");
			const pendingModel = modelRequest(loopback, bridge, notifiedTurnId).then(
				(response) => response.status,
				() => "closed" as const,
			);
			await bridge.emitFrame({
				method: "turn/started",
				params: {
					threadId: bridge.nativeThreadId,
					turn: { id: notifiedTurnId, status, items: [] },
				},
			});
			if (status === "inProgress") bridge.respondToHeldTurnStart();

			await expect(submission).rejects.toBeDefined();
			expect(await pendingModel).not.toBe(200);
			expect(upstreamCalls).toBe(0);
		},
	);

	it("closes a silent upstream when cancellation finds the native Turn terminal", async () => {
		const directory = await runtimeDirectory();
		let upstreamClosed: (() => void) | undefined;
		const upstreamClosedPromise = new Promise<void>((resolve) => {
			upstreamClosed = resolve;
		});
		const endpoint = await listen(
			createServer((_request, response) => {
				response.once("close", () => upstreamClosed?.());
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write('data: {"type":"response.created","response":{}}\n\n');
			}),
		);
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		if (!loopback) throw new Error("missing loopback access");
		const response = await modelRequest(loopback, bridge);
		bridge.setTurnStatus("interrupted");

		await expect(
			driver.execute(stopCommand(submitted.nativeSessionRef)),
		).resolves.toMatchObject({
			result: { outcome: "accepted", status: "cancelled" },
		});
		await expect(upstreamClosedPromise).resolves.toBeUndefined();
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(0);
		await response.body?.cancel().catch(() => {});
	});

	it("closes a recovered terminal Turn before lookup confirms cancellation", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriverWithModelEndpoint(
			path,
			firstBridge,
			endpoint,
		);
		drivers.push(firstDriver);
		const submitted = await firstDriver.execute(submitCommand());
		const command = stopCommand(submitted.nativeSessionRef);
		firstBridge.dropNextInterruptResponse();
		await expect(firstDriver.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		await firstDriver.close();

		const recoveredBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		recoveredBridge.setTurnStatus("interrupted");
		recoveredBridge.holdTurnsList();
		let loopback: CodexModelAccess | undefined;
		const recoveredDriver = await openDriverWithModelEndpoint(
			path,
			recoveredBridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(recoveredDriver);
		if (!loopback) throw new Error("missing loopback access");
		const responsePromise = modelRequest(loopback, recoveredBridge);
		void responsePromise.catch(() => {});
		const lookup = recoveredDriver.lookupOperation(command);
		await vi.waitFor(() =>
			expect(recoveredBridge.pendingTurnsListCount()).toBe(1),
		);
		const response = await responsePromise;
		// A fresh process has no business thread binding for a stopped Turn.
		expect(response.status).toBe(403);
		expect(upstreamCalls).toBe(0);
		recoveredBridge.respondToHeldTurnsListWithStatus("interrupted");

		await expect(lookup).resolves.toMatchObject({
			state: "found",
			record: { result: { outcome: "accepted", status: "cancelled" } },
		});
		expect(upstreamCalls).toBe(0);
		expect(
			recoveredBridge.requests.filter(
				({ method }) => method === "turn/interrupt",
			),
		).toHaveLength(0);
		await response.body?.cancel().catch(() => {});
	});

	it.each([true, false])(
		"controls the original live Turn after Session restoration is rejected, terminal=%s",
		async (terminal) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const firstBridge = new TestCodexBridge();
			const firstDriver = await openDriver(path, firstBridge);
			drivers.push(firstDriver);
			const first = await firstDriver.execute(submitCommand());
			await firstDriver.close();
			const bridge = new TestCodexBridge(firstBridge.nativeThreadId);
			bridge.resumeError = {
				code: -32603,
				message: "Session history unavailable",
			};
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			if (terminal) {
				bridge.beforeInterrupt = async () => {
					await bridge.emitTurnCompleted("interrupted");
					await vi.waitFor(async () => {
						expect(
							await driver.getStatus(first.nativeSessionRef, "execution-codex"),
						).toBe("cancelled");
					});
				};
			}
			const control = generationCancelCommand(first.nativeSessionRef);
			if (terminal) {
				await expect(driver.execute(control)).resolves.toMatchObject({
					result: { outcome: "accepted", status: "cancelled" },
				});
			} else {
				await expect(driver.execute(control)).rejects.toMatchObject({
					code: "RUNTIME_SESSION_RECOVERY_FAILED",
				});
				await expect(driver.lookupOperation(control)).rejects.toMatchObject({
					code: "RUNTIME_SESSION_RECOVERY_FAILED",
				});
			}
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toEqual([
				{
					method: "turn/interrupt",
					params: {
						threadId: firstBridge.nativeThreadId,
						turnId: firstBridge.nativeTurnId,
					},
				},
			]);
			expect(
				bridge.requests.filter(({ method }) =>
					["thread/start", "turn/start"].includes(method),
				),
			).toHaveLength(0);
			const state = JSON.parse(await readFile(path, "utf8"));
			expect(
				state.sessions[first.nativeSessionRef].executions["execution-codex"]
					.status,
			).toBe(terminal ? "cancelled" : "running");
		},
	);

	it("waits for a durable terminal Turn before confirming generation cancellation", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const runtimeHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(join(directory, "host.json")),
				driver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequest();
		const submitted = await runtimeHost.submitTurn(request);
		const cancellation = generationCancelRequest(
			request,
			submitted.hostSessionRef,
		);

		expect((await runtimeHost.cancelGeneration(cancellation)).result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(1);

		bridge.setTurnStatus("interrupted");
		expect(
			(
				await runtimeHost.cancelGeneration({
					...cancellation,
					requestId: "request-codex-generation-cancel-retry",
					deliveryFence: 2,
				})
			).result,
		).toEqual({ outcome: "accepted", status: "cancelled" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(1);
	});

	it.each([true, false])(
		"drains persisted events after confirmed generation cancellation, initiallyTerminal=%s",
		async (initiallyTerminal) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const submitted = await driver.execute(submitCommand());
			await bridge.emitAgentMessageDelta(
				"synthetic response before cancellation",
			);
			if (initiallyTerminal) bridge.completeOnInterrupt("interrupted");
			await expect(
				driver.execute(generationCancelCommand(submitted.nativeSessionRef)),
			).resolves.toMatchObject({
				result: {
					outcome: "accepted",
					status: initiallyTerminal ? "cancelled" : "running",
				},
			});
			if (!initiallyTerminal) {
				await bridge.emitTurnCompleted("interrupted");
				await vi.waitFor(async () => {
					expect(
						await driver.getStatus(
							submitted.nativeSessionRef,
							"execution-codex",
						),
					).toBe("cancelled");
				});
				await expect(
					driver.lookupOperation(
						generationCancelCommand(submitted.nativeSessionRef),
					),
				).resolves.toMatchObject({
					state: "found",
					record: { result: { outcome: "accepted", status: "cancelled" } },
				});
			}
			const original = await driver.replayEvents(
				submitted.nativeSessionRef,
				"execution-codex",
			);
			expect(original.some((event) => event.type === "completed")).toBe(true);
			await driver.close();
			const recoveredBridge = new TestCodexBridge(bridge.nativeThreadId);
			recoveredBridge.resumeError = {
				code: -32603,
				message: "history is unavailable",
			};
			const recovered = await openDriver(path, recoveredBridge);
			drivers.push(recovered);
			const startupRequests = structuredClone(recoveredBridge.requests);
			const replayed = [];
			for await (const event of await recovered.subscribeEvents(
				submitted.nativeSessionRef,
				"execution-codex",
			)) {
				replayed.push(event);
			}
			expect(replayed).toEqual(original);
			const last = original.at(-1);
			expect(last).toBeDefined();
			const drained = await recovered.subscribeEvents(
				submitted.nativeSessionRef,
				"execution-codex",
				last?.cursor,
			);
			expect(await drained[Symbol.asyncIterator]().next()).toEqual({
				done: true,
				value: undefined,
			});
			expect(recoveredBridge.requests).toEqual(startupRequests);
			expect(
				await recovered.getStatus(
					submitted.nativeSessionRef,
					"execution-codex",
				),
			).toBe("cancelled");
		},
	);

	it("fails closed while keeping a generation barrier active for an invalid cancellation retry", async () => {
		const directory = await runtimeDirectory();
		const hostPath = join(directory, "host.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const runtimeHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(hostPath),
				driver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequest();
		const submitted = await runtimeHost.submitTurn(request);
		const cancellation = generationCancelRequest(
			request,
			submitted.hostSessionRef,
		);

		expect((await runtimeHost.cancelGeneration(cancellation)).result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		const heldTurnsList = bridge.holdTurnsList();
		// Observe rejection from the start, and synchronize on the actual request
		// after the Host's durable writes rather than a one-second polling window.
		const retry = runtimeHost
			.cancelGeneration({
				...cancellation,
				requestId: "request-codex-generation-cancel-retry-failure",
				deliveryFence: 2,
			})
			.then(
				(result) => ({ result }),
				(error: unknown) => ({ error }),
			);
		await Promise.race([
			heldTurnsList,
			retry.then(() => {
				throw new Error("Cancellation retry completed before its held query");
			}),
		]);
		expect(bridge.pendingTurnsListCount()).toBe(1);
		bridge.respondToHeldTurnsList("error");

		expect(await retry).toMatchObject({
			error: { code: "RUNTIME_DRIVER_INVALID" },
		});
		const state = JSON.parse(await readFile(hostPath, "utf8")) as {
			sessions: Record<string, { generationBarrier?: { state: string } }>;
		};
		expect(
			state.sessions[submitted.hostSessionRef]?.generationBarrier?.state,
		).toBe("active");
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(1);
	});

	it("recovers the actual completion after an interrupted stop response without replaying it", async () => {
		const directory = await runtimeDirectory();
		const hostPath = join(directory, "host.json");
		const driverPath = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		firstBridge.completeOnInterrupt("completed");
		firstBridge.dropNextInterruptResponse();
		const firstDriver = await openDriver(driverPath, firstBridge);
		drivers.push(firstDriver);
		const firstHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(hostPath),
				driver: firstDriver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		const request = submitRequest();
		const submitted = await firstHost.submitTurn(request);
		const stop = stopRequest(request, submitted.hostSessionRef);

		expect((await firstHost.stop(stop)).result).toEqual({
			outcome: "unknown",
			code: "RUNTIME_ACCEPTANCE_UNKNOWN",
			message: "Runtime command acceptance could not be confirmed",
		});
		expect(
			firstBridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(1);

		const recoveredBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		const recoveredDriver = await openDriver(driverPath, recoveredBridge);
		drivers.push(recoveredDriver);
		const recoveredHost = ingressVerifiedRuntimeHost(
			await RuntimeHost.open({
				store: await FileRuntimeStore.open(hostPath),
				driver: recoveredDriver,
				grantValidation: {
					expectedIssuer: "agent-platform",
					now: () => "2026-08-28T10:00:00Z",
				},
			}),
		);
		recoveredBridge.setTurnStatus("completed");

		expect(
			(
				await recoveredHost.stop({
					...stop,
					requestId: "request-codex-stop-retry",
					deliveryFence: 2,
				})
			).result,
		).toEqual({ outcome: "accepted", status: "completed" });
		expect(
			recoveredBridge.requests.filter(
				({ method }) => method === "turn/interrupt",
			),
		).toHaveLength(0);
	});

	it("coalesces concurrent stop resolution from execution and lookup", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.completeOnInterrupt("completed");
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		const command = stopCommand(submitted.nativeSessionRef);

		bridge.holdTurnsList();
		const execution = driver.execute(command);
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(1));
		const lookup = driver.lookupOperation(command);
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(2));

		bridge.respondToHeldTurnsListWithStatus("inProgress", 0);
		await vi.waitFor(() =>
			expect(
				bridge.requests.filter(({ method }) => method === "turn/interrupt"),
			).toHaveLength(1),
		);
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(2));

		bridge.respondToHeldTurnsListWithStatus("completed", 0);
		await expect(lookup).resolves.toMatchObject({
			state: "found",
			record: { result: { outcome: "accepted", status: "completed" } },
		});
		bridge.respondToHeldTurnsListWithStatus("completed");
		await expect(execution).resolves.toMatchObject({
			result: { outcome: "accepted", status: "completed" },
		});
	});

	it("accepts the scalar features.plugins session flag origin", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();

		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);

		expect(bridge.isClosed()).toBe(false);
	});

	it.each([
		[
			"MCP server",
			configReadResult({
				config: { mcp_servers: { inherited: { opaque: "private" } } },
				origins: {
					"mcp_servers.inherited": {
						name: { type: "system" },
						version: "1",
					},
				},
			}),
		],
		[
			"plugin",
			configReadResult({
				config: { plugins: { inherited: { opaque: "private" } } },
				origins: {
					"plugins.inherited": {
						name: { type: "enterpriseManaged" },
						version: "1",
					},
				},
			}),
		],
		[
			"plugin marketplace",
			configReadResult({
				config: { marketplaces: { inherited: { opaque: "private" } } },
			}),
		],
		[
			"plugin feature",
			configReadResult({ config: { features: { plugins: true } } }),
		],
		[
			"model override",
			configReadResult({ config: { model: "unapproved-model" } }),
		],
		[
			"non-session origin",
			configReadResult({
				origins: {
					model: { name: { type: "mdm" }, version: "1" },
				},
			}),
		],
	] as const)(
		"fails closed for an inherited %s configuration without persisting it",
		async (_name, configuration) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			bridge.setConfigReadResult(configuration);

			const error = await openDriver(path, bridge).catch(
				(value: unknown) => value,
			);
			expect(error).toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
				message: "Codex Runtime configuration is unavailable",
			});
			expect(JSON.stringify(error)).not.toContain("private");
			expect(bridge.requests).toEqual([
				{
					method: "initialize",
					params: {
						clientInfo: { name: "agent-infra-runtime", version: "1" },
						capabilities: { experimentalApi: true },
					},
				},
				{ method: "config/read", params: { includeLayers: false } },
			]);
			expect(await readFile(path, "utf8")).not.toContain("private");
			expect(bridge.isClosed()).toBe(true);
		},
	);

	it.each(["model", "model_reasoning_effort", "features.plugins"] as const)(
		"fails closed when the required %s configuration origin is absent",
		async (originKey) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const configuration = configReadResult();
			delete configuration.origins[originKey];
			bridge.setConfigReadResult(configuration);

			await expect(
				openDriver(join(directory, "driver.json"), bridge),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			});
			expect(bridge.isClosed()).toBe(true);
		},
	);

	it.each(["model", "model_reasoning_effort", "features.plugins"] as const)(
		"fails closed when the required %s configuration origin is not a session flag",
		async (originKey) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.setConfigReadResult(
				configReadResult({
					origins: {
						[originKey]: { name: { type: "system" }, version: "1" },
					},
				}),
			);

			await expect(
				openDriver(join(directory, "driver.json"), bridge),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			});
			expect(bridge.isClosed()).toBe(true);
		},
	);

	it.each([
		[
			"a catalog path",
			{ model_catalog_json: "/opt/codex/share/models.json" },
			{ model_catalog_json: sessionFlagOrigin() },
		],
		[
			"only a catalog origin",
			{ model_catalog_json: null },
			{ model_catalog_json: sessionFlagOrigin() },
		],
		[
			"a catalog path without origin",
			{ model_catalog_json: "/tmp/models.json" },
			{},
		],
	] as const)(
		"fails closed when the private lane loads a model catalog with %s (#2978)",
		async (_name, config, origins) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.setConfigReadResult(configReadResult({ config, origins }));

			await expect(
				openDriver(join(directory, "driver.json"), bridge),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			});
			expect(bridge.isClosed()).toBe(true);
		},
	);

	it("accepts the pinned null model catalog on the private lane (#2978)", async () => {
		// 固定 Codex 0.153.0 对未设置的目录返回 null 且不记录 origin。
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.setConfigReadResult(
			configReadResult({ config: { model_catalog_json: null } }),
		);

		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);

		expect(bridge.isClosed()).toBe(false);
	});

	it.each([
		["missing config", { origins: {} }, "RUNTIME_CODEX_PROTOCOL_INVALID"],
		[
			"unexpected layers",
			{ ...configReadResult(), layers: [] },
			"RUNTIME_CODEX_PROTOCOL_INVALID",
		],
		[
			"malformed origin",
			configReadResult({
				origins: { model: { name: "invalid", version: "1" } },
			}),
			"RUNTIME_CODEX_PROTOCOL_INVALID",
		],
	] as const)(
		"fails closed for a pinned config/read response with %s",
		async (_name, configuration, code) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.setConfigReadResult(configuration);

			await expect(
				openDriver(join(directory, "driver.json"), bridge),
			).rejects.toMatchObject({ code });
			expect(bridge.isClosed()).toBe(true);
		},
	);

	it("resumes the persisted Codex Session without starting a replacement", async () => {
		const directory = await runtimeDirectory();
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(
			join(directory, "driver.json"),
			firstBridge,
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const firstResult = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		resumedBridge.setTurnStatus("completed");
		const resumedDriver = await openDriver(
			join(directory, "driver.json"),
			resumedBridge,
		);
		drivers.push(resumedDriver);

		expect(
			await resumedDriver.getStatus(
				firstResult.nativeSessionRef,
				command.executionId,
			),
		).toBe("completed");
		expect(resumedBridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
			"thread/resume",
			"thread/turns/list",
		]);
		expect(resumedBridge.requests[2]?.params).toEqual({
			threadId: firstBridge.nativeThreadId,
			excludeTurns: true,
		});
		expect(resumedBridge.requests[3]?.params).toEqual({
			threadId: firstBridge.nativeThreadId,
			itemsView: "notLoaded",
			limit: 100,
		});
		resumedBridge.continueAfterPersistedTurn();
		expect(
			(
				await resumedDriver.execute(
					submitCommand({
						operationId: "execution-codex-after-completion",
						executionId: "execution-codex-after-completion",
						turnId: "turn-codex-after-completion",
						nativeSessionRef: firstResult.nativeSessionRef,
					}),
				)
			).result,
		).toEqual({ outcome: "accepted", status: "running" });
	});

	it("reads an original accepted receipt across configuration changes without allowing submit replay", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(
			path,
			firstBridge,
			undefined,
			"configuration-a",
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const bridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		const recovered = await openDriver(
			path,
			bridge,
			undefined,
			"configuration-b",
		);
		drivers.push(recovered);
		const before = bridge.requests.length;
		await expect(recovered.lookupOperation(command)).resolves.toEqual({
			state: "found",
			record: accepted,
		});
		await expect(recovered.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(bridge.requests.slice(before)).toEqual([]);
		await expect(
			recovered.lookupOperation({
				...command,
				conversationId: "foreign-conversation",
			}),
		).resolves.toEqual({ state: "missing" });
	});

	it("recovers sealed original facts and control across configuration changes without business admission", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const started = Promise.withResolvers<void>();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					'data: {"type":"response.created","response":{"id":"held-response","status":"in_progress"}}\n\n',
				);
				started.resolve();
			}),
		);
		const firstBridge = new TestCodexBridge();
		let modelAccess: CodexModelAccess | undefined;
		const firstDriver = await openDriverWithModelEndpoint(
			path,
			firstBridge,
			endpoint,
			(options) => {
				modelAccess = options.modelAccess;
			},
			"configuration-a",
		);
		drivers.push(firstDriver);
		const command = submitCommandV2();
		const accepted = await firstDriver.execute(command);
		if (!modelAccess) throw new Error("missing model access");
		const request = modelRequest(modelAccess, firstBridge)
			.then((response) => response.text())
			.catch(() => undefined);
		await started.promise;
		await vi.waitFor(async () => {
			expect(
				await firstDriver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toHaveLength(3);
		});
		const original = await firstDriver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(original.map((event) => event.cursor)).toEqual([
			"codex-cursor-1",
			"codex-cursor-2",
			"codex-cursor-3",
		]);
		await firstDriver.acknowledgeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-3",
		);
		await firstDriver.close();
		await request;

		const bridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		let replacementModelAccess: CodexModelAccess | undefined;
		const recovered = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				replacementModelAccess = options.modelAccess;
			},
			"configuration-b",
		);
		drivers.push(recovered);
		const before = bridge.requests.length;
		const events = await recovered.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-3",
		);
		expect(events).toEqual([
			expect.objectContaining({
				cursor: "codex-cursor-4",
				type: "operation",
				payload: expect.objectContaining({
					...original[2]?.payload,
					phase: "unknown",
					failureCode: "interrupted",
				}),
			}),
		]);
		expect(events.some((event) => event.type === "completed")).toBe(false);
		await recovered.acknowledgeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-4",
		);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-3",
			),
		).toEqual(events);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-4",
			),
		).toEqual([]);
		await expect(
			recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"foreign-cursor",
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(bridge.requests.slice(before)).toEqual([]);
		modelTransportTestHooks.registerTurn = () => {
			throw new Error("Sealed recovery must not register model admission");
		};
		await expect(
			recovered.getStatus(accepted.nativeSessionRef, command.executionId),
		).resolves.toBe("running");
		await expect(recovered.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		const beforeForeign = bridge.requests.length;
		await expect(
			recovered.execute({
				...stopCommand(accepted.nativeSessionRef),
				conversationId: "foreign-conversation",
			}),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(bridge.requests.length).toBe(beforeForeign);
		bridge.completeOnInterrupt("interrupted");
		await expect(
			recovered.execute(stopCommand(accepted.nativeSessionRef)),
		).resolves.toMatchObject({
			result: { outcome: "accepted", status: "cancelled" },
		});
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toEqual([]);
		expect(
			bridge.requests.find(({ method }) => method === "turn/interrupt")?.params,
		).toEqual({
			threadId: firstBridge.nativeThreadId,
			turnId: firstBridge.nativeTurnId,
		});
		if (!replacementModelAccess)
			throw new Error("missing replacement model access");
		expect((await modelRequest(replacementModelAccess, bridge)).status).toBe(
			403,
		);
		expect(upstreamCalls).toBe(1);
	});

	it("replays sealed original facts under the same configuration before unavailable native status recovery", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const started = Promise.withResolvers<void>();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					'data: {"type":"response.created","response":{"id":"held-response","status":"in_progress"}}\n\n',
				);
				started.resolve();
			}),
		);
		const firstBridge = new TestCodexBridge();
		let modelAccess: CodexModelAccess | undefined;
		const first = await openDriverWithModelEndpoint(
			path,
			firstBridge,
			endpoint,
			(options) => {
				modelAccess = options.modelAccess;
			},
			"configuration-a",
		);
		drivers.push(first);
		const command = submitCommandV2();
		const accepted = await first.execute(command);
		if (!modelAccess) throw new Error("missing model access");
		const request = modelRequest(modelAccess, firstBridge)
			.then((response) => response.text())
			.catch(() => undefined);
		await started.promise;
		const original = await vi.waitFor(async () => {
			const events = await first.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events).toHaveLength(3);
			return events;
		});
		await first.acknowledgeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-3",
		);
		await first.close();
		await request;

		const bridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		bridge.resumeError = {
			code: -32_000,
			message: "synthetic native recovery unavailable",
		};
		const recovered = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			undefined,
			"configuration-a",
		);
		drivers.push(recovered);
		modelTransportTestHooks.registerTurn = () => {
			throw new Error("Sealed recovery must not register model admission");
		};
		const before = bridge.requests.length;
		const events = await recovered.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-3",
		);
		expect(events).toEqual([
			expect.objectContaining({
				cursor: "codex-cursor-4",
				type: "operation",
				payload: expect.objectContaining({
					...original[2]?.payload,
					phase: "unknown",
					failureCode: "interrupted",
				}),
			}),
		]);
		await recovered.acknowledgeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			"codex-cursor-4",
		);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-3",
			),
		).toEqual(events);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-4",
			),
		).toEqual([]);
		expect(bridge.requests.slice(before)).toEqual([]);
		await expect(
			recovered.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_SESSION_RECOVERY_FAILED" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/resume"),
		).toHaveLength(1);
		expect(
			await recovered.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-3",
			),
		).toEqual(events);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toEqual([]);
		expect(upstreamCalls).toBe(1);
	});

	it.each(["configVersion", "internalModel", "reasoningLevel"] as const)(
		"rejects sealed original native recovery without durable %s provenance",
		async (field) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const firstBridge = new TestCodexBridge();
			const first = await openDriver(
				path,
				firstBridge,
				undefined,
				"configuration-a",
			);
			drivers.push(first);
			const command = submitCommandV2();
			const accepted = await first.execute(command);
			await first.close();
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const operation = Object.values(state.operations)[0];
			const session = Object.values(state.sessions)[0];
			const journal = Object.values(session?.journals ?? {})[0];
			if (!operation || !journal)
				throw new Error("missing original persisted fixture");
			delete operation[field];
			journal.externalActionsBlocked = true;
			await writeFile(path, `${JSON.stringify(state)}\n`);
			const bridge = new TestCodexBridge(
				firstBridge.nativeThreadId,
				firstBridge.nativeTurnId,
			);
			const recovered = await openDriver(
				path,
				bridge,
				undefined,
				"configuration-b",
			);
			drivers.push(recovered);
			const beforeRecovery = bridge.requests.length;
			await expect(recovered.lookupOperation(command)).resolves.toMatchObject({
				state: "found",
				record: accepted,
			});
			await expect(
				recovered.replayEvents(accepted.nativeSessionRef, command.executionId),
			).resolves.toHaveLength(1);
			await expect(
				recovered.getStatus(accepted.nativeSessionRef, command.executionId),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			await expect(
				recovered.execute(stopCommand(accepted.nativeSessionRef)),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(bridge.requests.slice(beforeRecovery)).toEqual([]);
		},
	);

	it("fails closed before recovering a running Turn under a different configuration revision", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let firstUpstreamCalls = 0;
		const firstEndpoint = await listen(
			createServer((_request, response) => {
				firstUpstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		let replacementUpstreamCalls = 0;
		const replacementEndpoint = await listen(
			createServer((_request, response) => {
				replacementUpstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriverWithModelEndpoint(
			path,
			firstBridge,
			firstEndpoint,
			undefined,
			"configuration-a",
			"synthetic-credential-a",
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const recoveredBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		const recoveredDriver = await openDriverWithModelEndpoint(
			path,
			recoveredBridge,
			replacementEndpoint,
			undefined,
			"configuration-b",
			"synthetic-credential-b",
		);
		drivers.push(recoveredDriver);
		const beforeRecovery = recoveredBridge.requests.length;

		await expect(
			recoveredDriver.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		await expect(
			recoveredDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			),
		).resolves.toEqual([
			expect.objectContaining({
				cursor: "codex-cursor-1",
				type: "status",
				payload: { status: "running" },
			}),
		]);
		await expect(
			recoveredDriver.execute(stopCommand(accepted.nativeSessionRef)),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		await expect(
			recoveredDriver.execute(
				submitCommand({
					operationId: "execution-codex-new-config",
					executionId: "execution-codex-new-config",
					turnId: "turn-codex-new-config",
					nativeSessionRef: accepted.nativeSessionRef,
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(recoveredBridge.requests.slice(beforeRecovery)).toEqual([]);
		expect(replacementUpstreamCalls).toBe(0);
		await recoveredDriver.close();

		const independentBridge = new TestCodexBridge(
			"codex-native-thread-new-configuration",
			"codex-native-turn-new-configuration",
		);
		let loopback: CodexModelAccess | undefined;
		const independentDriver = await openDriverWithModelEndpoint(
			path,
			independentBridge,
			replacementEndpoint,
			(options) => {
				loopback = options.modelAccess;
			},
			"configuration-b",
			"synthetic-credential-b",
		);
		drivers.push(independentDriver);
		const independent = await independentDriver.execute(
			submitCommand({
				operationId: "execution-codex-independent",
				executionId: "execution-codex-independent",
				turnId: "turn-codex-independent",
				conversationId: "conversation-codex-independent",
			}),
		);
		expect(independent.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		if (!loopback) throw new Error("missing loopback access");
		expect(await modelRequest(loopback, independentBridge)).toMatchObject({
			status: 200,
		});
		expect(firstUpstreamCalls).toBe(0);
		expect(replacementUpstreamCalls).toBe(1);
	});

	it.each([
		"missing-config",
		"changed-config",
		"missing-model",
		"unconfigured-model",
	] as const)(
		"reads the original receipt but does not reexecute cached running acceptance with %s",
		async (mutation) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const firstBridge = new TestCodexBridge();
			const first = await openDriver(
				path,
				firstBridge,
				undefined,
				"configuration-a",
			);
			drivers.push(first);
			const command = submitCommand();
			await first.execute(command);
			await first.close();
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const operation = Object.values(state.operations)[0];
			if (!operation) throw new Error("missing operation");
			if (mutation === "missing-config") delete operation.configVersion;
			if (mutation === "missing-model") delete operation.internalModel;
			if (mutation === "unconfigured-model")
				operation.internalModel = "unconfigured-model";
			await writeFile(path, `${JSON.stringify(state)}\n`);
			const beforeContents = await readFile(path, "utf8");
			const bridge = new TestCodexBridge(firstBridge.nativeThreadId);
			const recovered = await openDriver(
				path,
				bridge,
				undefined,
				mutation === "changed-config" ? "configuration-b" : "configuration-a",
			);
			drivers.push(recovered);
			const before = bridge.requests.length;
			expect(await recovered.lookupOperation(command)).toMatchObject({
				state: "found",
				record: {
					operationId: command.operationId,
					result: { outcome: "accepted", status: "running" },
				},
			});
			await expect(recovered.execute(command)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(bridge.requests.slice(before)).toEqual([]);
			expect(await readFile(path, "utf8")).toBe(beforeContents);
		},
	);

	it("does not recover or rewrite a legacy running Turn without configuration provenance", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(
			path,
			firstBridge,
			undefined,
			"configuration-a",
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();
		const state = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		const submit = Object.values(state.operations).find(
			(operation) => operation.record?.result?.outcome === "accepted",
		);
		if (!submit) throw new Error("missing submit operation");
		delete submit.configVersion;
		await writeFile(path, `${JSON.stringify(state)}\n`);
		const legacyContents = await readFile(path, "utf8");

		const recoveredBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		const recoveredDriver = await openDriver(
			path,
			recoveredBridge,
			undefined,
			"configuration-a",
		);
		drivers.push(recoveredDriver);
		const beforeRecovery = recoveredBridge.requests.length;
		await expect(
			recoveredDriver.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(recoveredBridge.requests.slice(beforeRecovery)).toEqual([]);
		expect(await readFile(path, "utf8")).toBe(legacyContents);
	});

	it("keeps terminal durable data readable and starts the next Turn under the current revision", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(
			path,
			firstBridge,
			undefined,
			"configuration-a",
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstBridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			expect(
				await persistedExecutionStatus(
					path,
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
		});
		await firstDriver.close();

		const recoveredBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		recoveredBridge.setTurnStatus("completed");
		recoveredBridge.continueAfterPersistedTurn();
		const recoveredDriver = await openDriver(
			path,
			recoveredBridge,
			undefined,
			"configuration-b",
		);
		drivers.push(recoveredDriver);
		const beforeRead = recoveredBridge.requests.length;
		expect((await recoveredDriver.execute(command)).result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		expect(await recoveredDriver.lookupOperation(command)).toMatchObject({
			state: "found",
			record: { result: { outcome: "accepted", status: "completed" } },
		});
		expect(
			await recoveredDriver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			),
		).toBe("completed");
		expect(
			await recoveredDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "completed",
					payload: { status: "completed" },
				}),
			]),
		);
		expect(recoveredBridge.requests.slice(beforeRead)).toEqual([]);

		const next = await recoveredDriver.execute(
			submitCommand({
				operationId: "execution-codex-next-config",
				executionId: "execution-codex-next-config",
				turnId: "turn-codex-next-config",
				nativeSessionRef: accepted.nativeSessionRef,
			}),
		);
		expect(next.result).toEqual({ outcome: "accepted", status: "running" });
		const persisted = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		expect(
			Object.values(persisted.operations)
				.filter((operation) => operation.record?.result?.outcome === "accepted")
				.map((operation) => operation.configVersion),
		).toEqual(["configuration-a", "configuration-b"]);
	});

	it("persists a turn-start notification that races the Turn binding and replays it once", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const submitted = driver.execute(command);

		await vi.waitFor(() => {
			expect(bridge.pendingTurnStartCount()).toBe(1);
		});
		const notification = bridge.emitNotification();
		bridge.respondToHeldTurnStart();
		const accepted = await submitted;
		await notification;

		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(events).toEqual([
			expect.objectContaining({
				executionId: command.executionId,
				type: "status",
				payload: { status: "running" },
			}),
		]);
		expect(JSON.stringify(events)).not.toContain(bridge.nativeThreadId);
		expect(JSON.stringify(events)).not.toContain(bridge.nativeTurnId);
	});

	it("binds a terminal notification that races the Turn response as terminal", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const submitted = driver.execute(command);

		await vi.waitFor(() => {
			expect(bridge.pendingTurnStartCount()).toBe(1);
		});
		const notification = bridge.emitTurnCompleted("completed");
		bridge.respondToHeldTurnStart();
		const accepted = await submitted;
		await notification;

		expect(accepted.result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
		expect(
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId),
		).toEqual([
			expect.objectContaining({
				type: "completed",
				payload: { status: "completed" },
			}),
		]);
	});

	it("preserves started and delta order when a terminal start response races them", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const submitted = driver.execute(command);

		await vi.waitFor(() => {
			expect(bridge.pendingTurnStartCount()).toBe(1);
		});
		await bridge.emitNotification();
		await bridge.emitAgentMessageDelta("before-terminal-response");
		bridge.respondToHeldTurnStart("completed");
		const accepted = await submitted;

		expect(accepted.result).toEqual({
			outcome: "accepted",
			status: "completed",
		});
		expect(
			await driver.replayEvents(accepted.nativeSessionRef, command.executionId),
		).toEqual([
			expect.objectContaining({
				type: "status",
				payload: { status: "running" },
			}),
			expect.objectContaining({
				type: "text",
				payload: { delta: "before-terminal-response" },
			}),
			expect.objectContaining({
				type: "completed",
				payload: { status: "completed" },
			}),
		]);
	});

	it("accepts the pinned v2 event recovery wire shapes", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge, (options) => {
			expect(options.provenance).toEqual(CODEX_APP_SERVER_V2_PROVENANCE);
		});
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await bridge.emitFrame(pinnedV2EventRecoveryFrames.threadStarted);
		await bridge.emitFrame(pinnedV2EventRecoveryFrames.agentMessageDelta);
		await bridge.emitFrame(pinnedV2EventRecoveryFrames.turnCompleted);
		const events = await vi.waitFor(async () => {
			const replayed = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(replayed).toHaveLength(3);
			return replayed;
		});
		expect(events.map((event) => event.type)).toEqual([
			"status",
			"text",
			"completed",
		]);
	});

	it("restores the pinned v2 thread-items-list response", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge();
		resumedBridge.setItemsListPages([
			structuredClone(pinnedV2EventRecoveryFrames.threadItemsListResponse),
		]);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);
		const events = await resumedDriver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(events).toEqual([
			expect.objectContaining({
				type: "status",
				payload: { status: "running" },
			}),
			expect.objectContaining({
				type: "text",
				payload: { delta: "schema-history" },
			}),
		]);
		expect(
			resumedBridge.requests.find(
				({ method }) => method === "thread/items/list",
			),
		).toEqual({
			method: "thread/items/list",
			params: pinnedV2EventRecoveryFrames.threadItemsListRequest,
		});
	});

	it.each(["commentary", null])(
		"keeps Codex commentary distinct when the start phase is %s",
		async (startPhase) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const text = async () =>
				(
					await driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					)
				)
					.filter((event) => event.type === "text")
					.map(({ schemaVersion, payload }) => ({ schemaVersion, payload }));

			await bridge.emitFrame({
				method: "item/started",
				params: {
					threadId: bridge.nativeThreadId,
					turnId: bridge.nativeTurnId,
					item: {
						type: "agentMessage",
						id: "codex-native-item-private",
						text: "",
						phase: startPhase,
					},
				},
			});
			await bridge.emitAgentMessageDelta("interim ");
			await vi.waitFor(async () =>
				expect(await text()).toEqual([
					{
						schemaVersion: 2,
						payload:
							startPhase === null
								? {
										delta: "interim ",
										phase: "pending",
										itemRef: expect.any(String),
									}
								: { delta: "interim ", phase: "commentary" },
					},
				]),
			);
			await bridge.emitFrame({
				method: "item/completed",
				params: {
					threadId: bridge.nativeThreadId,
					turnId: bridge.nativeTurnId,
					item: {
						type: "agentMessage",
						id: "codex-native-item-private",
						text: "interim update",
						phase: "commentary",
					},
				},
			});
			await bridge.emitFrame({
				method: "item/completed",
				params: {
					threadId: bridge.nativeThreadId,
					turnId: bridge.nativeTurnId,
					item: {
						type: "agentMessage",
						id: "completed-answer",
						text: "answer",
						phase: "final_answer",
					},
				},
			});
			await vi.waitFor(async () =>
				expect(await text()).toEqual([
					{
						schemaVersion: 2,
						payload:
							startPhase === null
								? {
										delta: "interim ",
										phase: "pending",
										itemRef: expect.any(String),
									}
								: { delta: "interim ", phase: "commentary" },
					},
					...(startPhase === null
						? [
								{
									schemaVersion: 2,
									payload: {
										delta: "",
										phase: "commentary",
										itemRef: expect.any(String),
									},
								},
							]
						: []),
					{
						schemaVersion: 2,
						payload: { delta: "update", phase: "commentary" },
					},
					{ schemaVersion: 1, payload: { delta: "answer" } },
				]),
			);
		},
	);

	it("records a completed agent message that the native release never streamed", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		// The pinned release only streams deltas on some transports, so the
		// completed item is the canonical replay source.
		await bridge.emitAgentMessageCompleted("completed-only-text");
		const events = await vi.waitFor(async () => {
			const text = (
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			).filter((event) => event.type === "text");
			expect(text).toHaveLength(1);
			return text;
		});
		expect(events[0]).toEqual(
			expect.objectContaining({ payload: { delta: "completed-only-text" } }),
		);

		// A completed item after its own deltas only contributes the remainder.
		await bridge.emitAgentMessageDelta("streamed-");
		await bridge.emitAgentMessageCompleted(
			"streamed-tail",
			"codex-native-item-streamed",
		);
		await bridge.emitAgentMessageCompleted(
			"streamed-tail",
			"codex-native-item-streamed",
		);
		const deltas = await vi.waitFor(async () => {
			const text = (
				await driver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				)
			).filter((event) => event.type === "text");
			expect(text).toHaveLength(3);
			return text.map((event) => event.payload);
		});
		expect(deltas).toEqual([
			{ delta: "completed-only-text" },
			{ delta: "streamed-" },
			{ delta: "streamed-tail" },
		]);

		// A completed item after the Turn ended never reopens the journal.
		await bridge.emitTurnCompleted("completed");
		await bridge.emitAgentMessageCompleted(
			"after-terminal",
			"codex-native-item-late",
		);
		await expect
			.poll(
				async () =>
					(
						await driver.replayEvents(
							accepted.nativeSessionRef,
							command.executionId,
						)
					).filter((event) => event.type === "text").length,
			)
			.toBe(3);
	});

	it("keeps equal native delta occurrences distinct with stable local cursors", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await bridge.emitAgentMessageDelta("same-delta");
		await vi.waitFor(async () => {
			expect(
				(
					await driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					)
				).filter((event) => event.type === "text"),
			).toHaveLength(1);
		});
		await bridge.emitAgentMessageDelta("same-delta");
		const textEvents = await vi.waitFor(async () => {
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const text = events.filter((event) => event.type === "text");
			expect(text).toHaveLength(2);
			return text;
		});

		expect(textEvents).toEqual([
			expect.objectContaining({ payload: { delta: "same-delta" } }),
			expect.objectContaining({ payload: { delta: "same-delta" } }),
		]);
		expect(textEvents[0]?.cursor).not.toBe(textEvents[1]?.cursor);
		expect(textEvents[0]?.adapterEventKey).not.toBe(
			textEvents[1]?.adapterEventKey,
		);
		expect(JSON.stringify(textEvents)).not.toContain(
			"codex-native-item-private",
		);
	});

	describe("text delta persistence (#1637)", () => {
		async function runningTurn() {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const file = (driver as unknown as { file: DurableJsonFile<unknown> })
				.file;
			// Occupy the durable write queue so later writes wait behind it.
			const release = Promise.withResolvers<void>();
			const holding = file.update(() => release.promise);
			const replay = () =>
				driver.replayEvents(accepted.nativeSessionRef, command.executionId);
			const texts = async () =>
				(await replay()).filter((event) => event.type === "text");
			return {
				path,
				bridge,
				driver,
				command,
				accepted,
				release,
				holding,
				replay,
				texts,
			};
		}

		it("keeps reading native deltas during a write and commits them together, in order", async () => {
			const f = await runningTurn();
			const updates = vi.spyOn(DurableJsonFile.prototype, "update");
			const deltas = ["one ", "two ", "three ", "four ", "five"];
			// Each frame is read only after the previous one was handled, so the
			// read loop is not waiting for any delta's persistence.
			for (const delta of deltas) await f.bridge.emitAgentMessageDelta(delta);
			expect(await f.texts()).toEqual([]);
			f.release.resolve();
			await f.holding;
			const text = await vi.waitFor(async () => {
				const events = await f.texts();
				expect(events).toHaveLength(deltas.length);
				return events;
			});
			expect(text.map((event) => event.payload)).toEqual(
				deltas.map((delta) => ({ delta })),
			);
			expect(new Set(text.map((event) => event.cursor)).size).toBe(
				deltas.length,
			);
			// One durable write committed all five native events.
			expect(updates).toHaveBeenCalledTimes(1);
			// The file holds exactly the committed journal for a restart.
			const stored = JSON.parse(await readFile(f.path, "utf8")) as {
				sessions: Record<
					string,
					{ journals: Record<string, { events: { cursor: string }[] }> }
				>;
			};
			const journal = Object.values(
				stored.sessions[f.accepted.nativeSessionRef]?.journals ?? {},
			)[0];
			expect(journal?.events.map((event) => event.cursor)).toEqual(
				(await f.replay()).map((event) => event.cursor),
			);
		});

		it("keeps each batched delta's arrival time rather than the commit time", async () => {
			const f = await runningTurn();
			const sleep = () => new Promise((resolve) => setTimeout(resolve, 20));
			const before = Date.now();
			await f.bridge.emitAgentMessageDelta("early ");
			await sleep();
			const between = Date.now();
			await f.bridge.emitAgentMessageDelta("late");
			await sleep();
			const committed = Date.now();
			f.release.resolve();
			await f.holding;
			const text = await vi.waitFor(async () => {
				const events = await f.texts();
				expect(events).toHaveLength(2);
				return events;
			});
			const [early, late] = text.map((event) => Date.parse(event.occurredAt));
			expect(early).toBeGreaterThanOrEqual(before);
			expect(early).toBeLessThanOrEqual(between);
			expect(late).toBeGreaterThanOrEqual(between);
			expect(late).toBeLessThan(committed);
		});

		it("orders a completion after the deltas received before it", async () => {
			const f = await runningTurn();
			await f.bridge.emitAgentMessageDelta("before ");
			await f.bridge.emitAgentMessageDelta("completion");
			const completed = f.bridge.emitTurnCompleted("completed");
			f.release.resolve();
			await completed;
			const events = await vi.waitFor(async () => {
				const replayed = await f.replay();
				expect(replayed.at(-1)?.type).toBe("completed");
				return replayed;
			});
			expect(events.map((event) => event.type)).toEqual([
				"status",
				"text",
				"text",
				"completed",
			]);
		});

		it("spaces later delta commits so a steady stream shares writes", async () => {
			const f = await runningTurn();
			f.release.resolve();
			await f.holding;
			await f.bridge.emitAgentMessageDelta("first ");
			await vi.waitFor(async () => expect(await f.texts()).toHaveLength(1));
			const updates = vi.spyOn(DurableJsonFile.prototype, "update");
			// 用假时钟冻结 100ms spacing 窗口计时器，确保三个 delta 都在同一批提交，
			// 避免 CI 慢速机器上 emitAgentMessageDelta 耗时超过窗口而拆成多次提交。
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				for (const delta of ["second ", "third ", "fourth"])
					await f.bridge.emitAgentMessageDelta(delta);
				// 推进假时钟，让 spacing 窗口到期，三个 delta 合并为一次提交。
				await vi.advanceTimersByTimeAsync(200);
				await vi.waitFor(async () => expect(await f.texts()).toHaveLength(4));
			} finally {
				vi.useRealTimers();
			}
			// The three deltas inside the spacing window committed together.
			expect(updates).toHaveBeenCalledTimes(1);
		});

		it("spaces commits after a blocked write queue starts the first batch", async () => {
			const f = await runningTurn();
			const originalPersist = (
				DurableJsonFile.prototype as unknown as {
					persist: (serialized: string) => Promise<void>;
				}
			).persist;
			const persistStarts: number[] = [];
			const firstTextPersistStarted = Promise.withResolvers<void>();
			const firstTextPersistRelease = Promise.withResolvers<void>();
			let persistCalls = 0;
			vi.spyOn(
				DurableJsonFile.prototype as unknown as {
					persist: (serialized: string) => Promise<void>;
				},
				"persist",
			).mockImplementation(async function (
				this: DurableJsonFile<unknown>,
				serialized,
			) {
				persistCalls++;
				persistStarts.push(Date.now());
				if (persistCalls === 2) {
					firstTextPersistStarted.resolve();
					await firstTextPersistRelease.promise;
				}
				return originalPersist.call(this, serialized);
			});

			await f.bridge.emitAgentMessageDelta("first ");
			// Keep the first batch queued behind an earlier write for longer than the
			// spacing interval; the second delta arrives while its persist is held.
			await new Promise((resolve) => setTimeout(resolve, 150));
			f.release.resolve();
			await f.holding;
			await firstTextPersistStarted.promise;
			await f.bridge.emitAgentMessageDelta("second");
			firstTextPersistRelease.resolve();

			await vi.waitFor(async () => expect(await f.texts()).toHaveLength(2));
			const firstTextPersist = persistStarts.at(1);
			const secondTextPersist = persistStarts.at(2);
			expect(firstTextPersist).toBeDefined();
			expect(secondTextPersist).toBeDefined();
			if (firstTextPersist === undefined || secondTextPersist === undefined)
				throw new Error("Text persistence timestamps were not recorded");
			expect(secondTextPersist - firstTextPersist).toBeGreaterThanOrEqual(90);
		});

		it("answers a running status from the committed snapshot without a write", async () => {
			const f = await runningTurn();
			f.release.resolve();
			await f.holding;
			const updates = vi.spyOn(DurableJsonFile.prototype, "update");
			await expect(
				f.driver.getStatus(f.accepted.nativeSessionRef, f.command.executionId),
			).resolves.toBe("running");
			expect(updates).not.toHaveBeenCalled();
		});

		it("drains a pending delta before a polled terminal status", async () => {
			const f = await runningTurn();
			f.release.resolve();
			await f.holding;
			await f.bridge.emitAgentMessageDelta("first ");
			await vi.waitFor(async () => expect(await f.texts()).toHaveLength(1));

			// The second batch is inside the 100 ms spacing window when the status
			// poll observes the native terminal.
			await f.bridge.emitAgentMessageDelta("second");
			f.bridge.setTurnStatus("completed");
			expect(
				await f.driver.getStatus(
					f.accepted.nativeSessionRef,
					f.command.executionId,
				),
			).toBe("completed");

			expect((await f.replay()).map((event) => event.type)).toEqual([
				"status",
				"text",
				"text",
				"completed",
			]);
		});

		it("fails the native process and exposes nothing when a batch cannot be persisted", async () => {
			const f = await runningTurn();
			// The batch write fails once the earlier write releases the queue.
			vi.spyOn(DurableJsonFile.prototype, "update").mockImplementationOnce(() =>
				f.holding.then(() => {
					throw new Error("synthetic persistence failure");
				}),
			);
			await f.bridge.emitAgentMessageDelta("lost ");
			await f.bridge.emitAgentMessageDelta("batch");
			f.release.resolve();
			await vi.waitFor(() =>
				expect(Reflect.get(f.bridge, "closed")).toBe(true),
			);
			expect(await f.texts()).toEqual([]);
		});

		it("restarts from the committed journal without losing or repeating a delta (#1637)", async () => {
			const f = await runningTurn();
			await f.bridge.emitAgentMessageDelta("one ");
			await f.bridge.emitAgentMessageDelta("two ");
			f.release.resolve();
			await f.holding;
			const committed = await vi.waitFor(async () => {
				const events = await f.texts();
				expect(events).toHaveLength(2);
				return events;
			});
			// The Pod dies while a later batch still waits behind another write:
			// the disk holds only what was committed.
			const file = (f.driver as unknown as { file: DurableJsonFile<unknown> })
				.file;
			const release = Promise.withResolvers<void>();
			const holding = file.update(() => release.promise);
			await f.bridge.emitAgentMessageDelta("three ");
			await f.bridge.emitAgentMessageDelta("four");
			const restartedPath = join(dirname(f.path), "restarted.json");
			await copyFile(f.path, restartedPath);
			release.resolve();
			await holding;
			const restarted = await openDriver(restartedPath, new TestCodexBridge());
			drivers.push(restarted);
			const replayed = (
				await restarted.replayEvents(
					f.accepted.nativeSessionRef,
					f.command.executionId,
				)
			).filter((event) => event.type === "text");
			expect(
				replayed.map((event) => [
					event.cursor,
					event.payload,
					event.occurredAt,
				]),
			).toEqual(
				committed.map((event) => [
					event.cursor,
					event.payload,
					event.occurredAt,
				]),
			);
			// The surviving Driver commits the later batch exactly once, after them.
			const all = await vi.waitFor(async () => {
				const events = await f.texts();
				expect(events).toHaveLength(4);
				return events;
			});
			expect(all.slice(0, 2).map((event) => event.cursor)).toEqual(
				committed.map((event) => event.cursor),
			);
			expect(new Set(all.map((event) => event.cursor)).size).toBe(4);
		});

		it("replays from the shared committed snapshot instead of a copy per read", async () => {
			const f = await runningTurn();
			await f.bridge.emitAgentMessageDelta("snapshot");
			f.release.resolve();
			await vi.waitFor(async () => expect(await f.texts()).toHaveLength(1));
			const read = vi.spyOn(DurableJsonFile.prototype, "read");
			const snapshot = vi.spyOn(DurableJsonFile.prototype, "snapshot");
			const events = await f.replay();
			await f.replay();
			expect(read).not.toHaveBeenCalled();
			expect(
				new Set(snapshot.mock.results.map((result) => result.value)).size,
			).toBe(1);
			// Callers own the returned events.
			const text = events.find((event) => event.type === "text");
			if (text?.type !== "text") throw new Error("missing text event");
			text.payload.delta = "changed by caller";
			expect((await f.texts())[0]?.payload).toEqual({ delta: "snapshot" });
		});
	});

	describe("reasoning events (#2980)", () => {
		async function reasoningTurn() {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const replay = () =>
				driver.replayEvents(accepted.nativeSessionRef, command.executionId);
			const reasoning = async () =>
				(await replay()).flatMap((event) =>
					event.type === "reasoning" ? [event.payload] : [],
				);
			const answer = async () =>
				(await replay())
					.flatMap((event) =>
						event.type === "text" ? [event.payload.delta] : [],
					)
					.join("");
			/** 占住持久写队列，让之后的提交排在它后面。 */
			const holdWrites = () => {
				const file = (driver as unknown as { file: DurableJsonFile<unknown> })
					.file;
				const release = Promise.withResolvers<void>();
				const holding = file.update(() => release.promise);
				return async () => {
					release.resolve();
					await holding;
				};
			};
			return {
				path,
				bridge,
				driver,
				command,
				accepted,
				replay,
				reasoning,
				answer,
				holdWrites,
			};
		}

		it("emits raw and summary deltas as ordered reasoning events beside the answer", async () => {
			const f = await reasoningTurn();
			await f.bridge.emitReasoningSummaryPartAdded(0);
			await f.bridge.emitReasoningDelta("summary", "Plan ");
			await f.bridge.emitReasoningDelta("summary", "steps");
			await f.bridge.emitReasoningDelta("raw", "think ");
			// 与正文相同，空的原生增量不产生事件。
			await f.bridge.emitReasoningDelta("raw", "");
			await f.bridge.emitReasoningDelta("raw", "hard");
			await f.bridge.emitAgentMessageDelta("answer");
			await f.bridge.emitTurnCompleted("completed");
			const events = await vi.waitFor(async () => {
				const replayed = await f.replay();
				expect(replayed.at(-1)?.type).toBe("completed");
				return replayed;
			});
			expect(events.map((event) => [event.schemaVersion, event.type])).toEqual([
				[1, "status"],
				[2, "reasoning"],
				[2, "reasoning"],
				[2, "reasoning"],
				[2, "reasoning"],
				[1, "text"],
				[1, "completed"],
			]);
			expect(await f.reasoning()).toEqual([
				{ kind: "summary", delta: "Plan " },
				{ kind: "summary", delta: "steps" },
				{ kind: "raw", delta: "think " },
				{ kind: "raw", delta: "hard" },
			]);
			expect(await f.answer()).toBe("answer");
			for (const event of events)
				expect(RuntimeEventSchema.safeParse(event).success).toBe(true);
			expect(new Set(events.map((event) => event.cursor)).size).toBe(
				events.length,
			);
			expect(JSON.stringify(events)).not.toContain(
				"codex-native-reasoning-private",
			);
		});

		it("starts each later part of the same kind as a new paragraph", async () => {
			const f = await reasoningTurn();
			await f.bridge.emitReasoningDelta("raw", "first ", { itemId: "rs-a" });
			await f.bridge.emitReasoningDelta("raw", "item", { itemId: "rs-a" });
			await f.bridge.emitReasoningDelta("summary", "Title", { itemId: "rs-b" });
			await f.bridge.emitReasoningDelta("raw", "second item", {
				itemId: "rs-b",
			});
			await f.bridge.emitReasoningSummaryPartAdded(1, "rs-b");
			await f.bridge.emitReasoningDelta("summary", "Next", {
				itemId: "rs-b",
				index: 1,
			});
			await f.bridge.emitReasoningDelta("raw", " continues", {
				itemId: "rs-b",
			});
			await f.bridge.emitReasoningDelta("raw", "next part", {
				itemId: "rs-b",
				index: 1,
			});
			const reasoning = await vi.waitFor(async () => {
				const events = await f.reasoning();
				expect(events).toHaveLength(7);
				return events;
			});
			expect(reasoning).toEqual([
				{ kind: "raw", delta: "first " },
				{ kind: "raw", delta: "item" },
				{ kind: "summary", delta: "Title" },
				{ kind: "raw", delta: "\n\nsecond item" },
				{ kind: "summary", delta: "\n\nNext" },
				{ kind: "raw", delta: " continues" },
				{ kind: "raw", delta: "\n\nnext part" },
			]);
		});

		it("adds only the reasoning a completed item holds beyond its streamed deltas", async () => {
			const f = await reasoningTurn();
			await f.bridge.emitReasoningDelta("raw", "stre");
			await f.bridge.emitReasoningCompleted({
				summary: ["Short summary"],
				content: ["streamed"],
			});
			// 重复的完成通知没有剩余内容可补。
			await f.bridge.emitReasoningCompleted({
				summary: ["Short summary"],
				content: ["streamed"],
			});
			// 从未流式返回的后续 item 作为新段落；空分段不产生事件。
			await f.bridge.emitReasoningCompleted(
				{ content: ["", "unstreamed"] },
				"rs-later",
			);
			await f.bridge.emitReasoningCompleted({}, "rs-empty");
			await f.bridge.emitAgentMessageCompleted("answer");
			await f.bridge.emitTurnCompleted("completed");
			// Turn 结束后的完成通知不会重新打开 journal。
			await f.bridge.emitReasoningCompleted({ content: ["late"] }, "rs-late");
			await f.bridge.emitAgentMessageDelta("");
			await vi.waitFor(async () =>
				expect((await f.replay()).at(-1)?.type).toBe("completed"),
			);
			expect(await f.reasoning()).toEqual([
				{ kind: "raw", delta: "stre" },
				{ kind: "summary", delta: "Short summary" },
				{ kind: "raw", delta: "amed" },
				{ kind: "raw", delta: "\n\nunstreamed" },
			]);
			expect(await f.answer()).toBe("answer");
			expect(f.bridge.isClosed()).toBe(false);
		});

		it("fails closed when a completed item contradicts its streamed reasoning", async () => {
			const f = await reasoningTurn();
			await f.bridge.emitAgentMessageDelta("kept ");
			await f.bridge.emitReasoningDelta("raw", "streamed");
			await f.bridge.emitReasoningCompleted({ content: ["different"] });
			await vi.waitFor(() => expect(f.bridge.isClosed()).toBe(true));
			expect(await f.reasoning()).toEqual([{ kind: "raw", delta: "streamed" }]);
			expect(await f.answer()).toBe("kept ");
		});

		it("splits a delta beyond the platform bound at code points", async () => {
			const f = await reasoningTurn();
			// 65,537 个 UTF-8 字节，不能放进一条平台事件。
			const delta = `${"😀".repeat(16_384)}x`;
			await f.bridge.emitReasoningDelta("raw", delta);
			// 后续分段的段落分隔也计入上限。
			const later = "😀".repeat(16_384);
			await f.bridge.emitReasoningDelta("raw", later, { itemId: "rs-later" });
			const events = await vi.waitFor(async () => {
				const reasoning = await f.reasoning();
				expect(reasoning).toHaveLength(4);
				return reasoning;
			});
			expect(events.map((event) => Buffer.byteLength(event.delta))).toEqual([
				65_536, 1, 65_534, 4,
			]);
			expect(events.every((event) => event.delta.isWellFormed())).toBe(true);
			expect(events.map((event) => event.delta).join("")).toBe(
				`${delta}\n\n${later}`,
			);
			// 完成通知把拆分后的增量当作完整的原生分段核对，结果一致。
			await f.bridge.emitReasoningCompleted({ content: [delta] });
			await f.bridge.emitReasoningCompleted({ content: [later] }, "rs-later");
			await f.bridge.emitTurnCompleted("completed");
			await vi.waitFor(async () =>
				expect((await f.replay()).at(-1)?.type).toBe("completed"),
			);
			expect(await f.reasoning()).toHaveLength(4);
			expect(f.bridge.isClosed()).toBe(false);
		});

		const ids = { threadId: "codex-native-thread-private" };
		const turn = { ...ids, turnId: "codex-native-turn-private" };
		const item = { ...turn, itemId: "codex-native-reasoning-private" };
		it.each<[string, CodexAppServerFrame]>([
			[
				"an encrypted field",
				{
					method: "item/reasoning/textDelta",
					params: {
						...item,
						delta: "x",
						contentIndex: 0,
						encrypted_content: "opaque",
					},
				},
			],
			[
				"no part index",
				{ method: "item/reasoning/textDelta", params: { ...item, delta: "x" } },
			],
			[
				"a negative part index",
				{
					method: "item/reasoning/textDelta",
					params: { ...item, delta: "x", contentIndex: -1 },
				},
			],
			[
				// schema 校验不依赖该 Turn 是否属于本会话。
				"a negative part index on another thread",
				{
					method: "item/reasoning/textDelta",
					params: {
						...item,
						threadId: "codex-native-thread-other",
						delta: "x",
						contentIndex: -1,
					},
				},
			],
			[
				"a fractional part index",
				{
					method: "item/reasoning/summaryTextDelta",
					params: { ...item, delta: "x", summaryIndex: 0.5 },
				},
			],
			[
				"the other kind's part index",
				{
					method: "item/reasoning/summaryTextDelta",
					params: { ...item, delta: "x", contentIndex: 0 },
				},
			],
			[
				"a structured delta",
				{
					method: "item/reasoning/textDelta",
					params: { ...item, delta: { text: "x" }, contentIndex: 0 },
				},
			],
			[
				"ill-formed text",
				{
					method: "item/reasoning/textDelta",
					params: { ...item, delta: "\ud800", contentIndex: 0 },
				},
			],
			[
				"no item",
				{
					method: "item/reasoning/textDelta",
					params: { ...turn, delta: "x", contentIndex: 0 },
				},
			],
			[
				"an extra summary part field",
				{
					method: "item/reasoning/summaryPartAdded",
					params: { ...item, summaryIndex: 0, delta: "x" },
				},
			],
			[
				"an encrypted completed item",
				{
					method: "item/completed",
					params: {
						...turn,
						completedAtMs: 1,
						item: {
							type: "reasoning",
							id: "rs-encrypted",
							summary: [],
							content: ["x"],
							encrypted_content: "opaque",
						},
					},
				},
			],
			[
				"a structured completed part",
				{
					method: "item/completed",
					params: {
						...turn,
						completedAtMs: 1,
						item: {
							type: "reasoning",
							id: "rs-structured",
							content: [{ type: "reasoning_text", text: "x" }],
						},
					},
				},
			],
		])(
			"fails closed for reasoning with %s and keeps the answer",
			async (_name, frame) => {
				const f = await reasoningTurn();
				await f.bridge.emitAgentMessageDelta("kept");
				await vi.waitFor(async () => expect(await f.answer()).toBe("kept"));
				await f.bridge.emitFrame(frame);
				await vi.waitFor(() => expect(f.bridge.isClosed()).toBe(true));
				expect(await f.reasoning()).toEqual([]);
				expect(await f.answer()).toBe("kept");
			},
		);

		it("commits reasoning and text received during a write together, in order (#1637)", async () => {
			const f = await reasoningTurn();
			const release = f.holdWrites();
			const updates = vi.spyOn(DurableJsonFile.prototype, "update");
			await f.bridge.emitReasoningDelta("raw", "r1 ");
			await f.bridge.emitAgentMessageDelta("t1 ");
			await f.bridge.emitReasoningDelta("summary", "s1");
			await f.bridge.emitReasoningDelta("raw", "r2");
			await f.bridge.emitAgentMessageDelta("t2");
			// 提交之前不可回放。
			expect(await f.reasoning()).toEqual([]);
			await release();
			const events = await vi.waitFor(async () => {
				const replayed = (await f.replay()).filter(
					(event) => event.type === "reasoning" || event.type === "text",
				);
				expect(replayed).toHaveLength(5);
				return replayed;
			});
			expect(events.map((event) => event.payload)).toEqual([
				{ kind: "raw", delta: "r1 " },
				{ delta: "t1 " },
				{ kind: "summary", delta: "s1" },
				{ kind: "raw", delta: "r2" },
				{ delta: "t2" },
			]);
			// 五个原生事件由同一次持久写提交。
			expect(updates).toHaveBeenCalledTimes(1);
		});

		it("holds at most 512 uncommitted deltas, reasoning included (#1637)", async () => {
			const f = await reasoningTurn();
			const release = f.holdWrites();
			for (let index = 0; index < 512; index++) {
				if (index % 2 === 0)
					await f.bridge.emitReasoningDelta("raw", `r${index} `);
				else await f.bridge.emitAgentMessageDelta(`t${index} `);
			}
			// 第 512 条增量让读取循环等待批次提交，写队列被占住时不会读取下一帧。
			let read = false;
			const next = f.bridge
				.emitReasoningDelta("raw", "after")
				.then(() => (read = true));
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(read).toBe(false);
			await release();
			await next;
			const deltas = await vi.waitFor(async () => {
				const replayed = (await f.replay()).flatMap((event) =>
					event.type === "reasoning" || event.type === "text"
						? [event.payload.delta]
						: [],
				);
				expect(replayed).toHaveLength(513);
				return replayed;
			});
			expect(deltas.slice(0, 3)).toEqual(["r0 ", "t1 ", "r2 "]);
			expect(deltas.at(-1)).toBe("after");
		});

		it("fails the native process and exposes no reasoning when its batch cannot be persisted", async () => {
			const f = await reasoningTurn();
			// 两条增量都进入批次之后，批次写入才失败。
			const fail = Promise.withResolvers<void>();
			vi.spyOn(DurableJsonFile.prototype, "update").mockImplementationOnce(() =>
				fail.promise.then(() => {
					throw new Error("synthetic persistence failure");
				}),
			);
			await f.bridge.emitReasoningDelta("raw", "lost ");
			await f.bridge.emitAgentMessageDelta("batch");
			fail.resolve();
			await vi.waitFor(() => expect(f.bridge.isClosed()).toBe(true));
			expect(await f.reasoning()).toEqual([]);
			expect(await f.answer()).toBe("");
		});

		it("restarts from the committed journal with the same reasoning events", async () => {
			const f = await reasoningTurn();
			await f.bridge.emitReasoningDelta("raw", "first", { itemId: "rs-a" });
			await f.bridge.emitReasoningDelta("raw", "second", { itemId: "rs-b" });
			await f.bridge.emitAgentMessageDelta("answer");
			const committed = await vi.waitFor(async () => {
				const events = (await f.replay()).filter(
					(event) => event.type !== "status",
				);
				expect(events).toHaveLength(3);
				return events;
			});
			const restartedPath = join(dirname(f.path), "restarted.json");
			await copyFile(f.path, restartedPath);
			const restarted = await openDriver(restartedPath, new TestCodexBridge());
			drivers.push(restarted);
			const replayed = (
				await restarted.replayEvents(
					f.accepted.nativeSessionRef,
					f.command.executionId,
				)
			).filter((event) => event.type !== "status");
			expect(replayed).toEqual(committed);
			expect(replayed.map((event) => event.payload)).toEqual([
				{ kind: "raw", delta: "first" },
				{ kind: "raw", delta: "\n\nsecond" },
				{ delta: "answer" },
			]);
		});

		it.each<[string, (events: Record<string, unknown>[]) => void]>([
			[
				"a paragraph mark without its break",
				(events) => {
					if (events[0]) events[0].separated = true;
				},
			],
			[
				"a paragraph mark without native text",
				(events) => {
					if (events[1]) events[1].payload = { kind: "raw", delta: "\n\n" };
				},
			],
			[
				"an unknown kind",
				(events) => {
					if (events[0]) events[0].payload = { kind: "encrypted", delta: "x" };
				},
			],
			[
				"an encrypted field",
				(events) => {
					if (events[0]) events[0].encrypted_content = "opaque";
				},
			],
			[
				"a negative part index",
				(events) => {
					if (events[0]) events[0].nativePartIndex = -1;
				},
			],
			[
				"no native item",
				(events) => {
					delete events[0]?.nativeItemId;
				},
			],
		])("refuses a durable reasoning event with %s", async (_name, tamper) => {
			const f = await reasoningTurn();
			await f.bridge.emitReasoningDelta("raw", "first", { itemId: "rs-a" });
			await f.bridge.emitReasoningDelta("raw", "second", { itemId: "rs-b" });
			await vi.waitFor(async () => expect(await f.reasoning()).toHaveLength(2));
			await f.driver.close();
			const state = JSON.parse(await readFile(f.path, "utf8")) as {
				sessions: Record<
					string,
					{
						journals?: Record<string, { events: Record<string, unknown>[] }>;
					}
				>;
			};
			const journal = Object.values(state.sessions)[0]?.journals?.[
				f.bridge.nativeTurnId
			];
			const events = (journal?.events ?? []).filter(
				(event) => event.type === "reasoning",
			);
			expect(events).toHaveLength(2);
			tamper(events);
			await writeFile(f.path, JSON.stringify(state));
			const resumedBridge = new TestCodexBridge();
			await expect(openDriver(f.path, resumedBridge)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_STATE_INVALID",
			});
			expect(resumedBridge.requests).toEqual([]);
		});
	});

	describe("finished Turn journal archive (#1705)", () => {
		type Driver = Awaited<ReturnType<typeof openDriver>>;
		interface FinishedTurn {
			nativeSessionRef: string;
			executionId: string;
			nativeTurnId: string;
			events: Awaited<ReturnType<Driver["replayEvents"]>>;
		}

		const turnCompletedFrame = (
			bridge: TestCodexBridge,
			nativeTurnId: string,
		) => ({
			method: "turn/completed",
			params: {
				threadId: bridge.nativeThreadId,
				turn: { id: nativeTurnId, status: "completed", items: [] },
			},
		});

		/** Runs Turn `index` of one Session through its deltas to completion. */
		async function finishTurn(
			driver: Driver,
			bridge: TestCodexBridge,
			index: number,
			deltas: readonly string[],
			nativeSessionRef?: string,
		): Promise<FinishedTurn> {
			const executionId =
				index === 0 ? "execution-codex" : `execution-codex-${index + 1}`;
			const nativeTurnId =
				index === 0
					? bridge.nativeTurnId
					: `${bridge.nativeTurnId}-${index + 1}`;
			const accepted = await driver.execute(
				submitCommand({
					operationId: executionId,
					executionId,
					turnId: `turn-codex-${index + 1}`,
					...(nativeSessionRef ? { nativeSessionRef } : {}),
				}),
			);
			expect(accepted.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			for (const delta of deltas)
				await bridge.emitFrame({
					method: "item/agentMessage/delta",
					params: {
						threadId: bridge.nativeThreadId,
						turnId: nativeTurnId,
						itemId: `codex-native-item-${index + 1}`,
						delta,
					},
				});
			await bridge.emitFrame(turnCompletedFrame(bridge, nativeTurnId));
			const events = await vi.waitFor(async () => {
				const replayed = await driver.replayEvents(
					accepted.nativeSessionRef,
					executionId,
				);
				expect(replayed.at(-1)?.type).toBe("completed");
				return replayed;
			});
			expect(events.filter((event) => event.type === "text")).toHaveLength(
				deltas.length,
			);
			return {
				nativeSessionRef: accepted.nativeSessionRef,
				executionId,
				nativeTurnId,
				events,
			};
		}

		async function acknowledgeAll(driver: Driver, turn: FinishedTurn) {
			const last = turn.events.at(-1);
			if (!last) throw new Error("missing terminal event");
			await driver.acknowledgeEvents(
				turn.nativeSessionRef,
				turn.executionId,
				last.cursor,
			);
		}

		async function stored(path: string) {
			return JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState & {
				schemaVersion: number;
			};
		}

		async function archiveFile(path: string) {
			const root = codexJournalArchiveRoot(path);
			const names = (await readdir(root)).filter((name) =>
				name.endsWith(".json"),
			);
			expect(names).toHaveLength(1);
			return join(root, names[0] ?? "");
		}

		it("archives a Turn confirmed through its terminal event and replays it unchanged", async () => {
			const path = join(await runtimeDirectory(), "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const turn = await finishTurn(driver, bridge, 0, [
				"archived ",
				"answer ",
				"text",
			]);
			const { nativeSessionRef, executionId, nativeTurnId, events } = turn;
			const middle = events[2]?.cursor;
			if (!middle || !events[0]) throw new Error("missing events");

			// Confirming a prefix keeps the journal hot.
			await driver.acknowledgeEvents(nativeSessionRef, executionId, middle);
			expect(
				(await stored(path)).sessions[nativeSessionRef]?.journals?.[
					nativeTurnId
				],
			).toBeDefined();

			await acknowledgeAll(driver, turn);
			const state = await stored(path);
			const session = state.sessions[nativeSessionRef];
			expect(state.schemaVersion).toBe(2);
			expect(session?.journals?.[nativeTurnId]).toBeUndefined();
			expect(session?.archivedJournals?.[nativeTurnId]).toEqual({
				sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
				bytes: (await readFile(await archiveFile(path))).byteLength,
				eventCount: events.length,
				firstSequence: 1,
				lastSequence: events.length,
				completedStatus: "completed",
			});
			expect(session?.eventSequence).toBe(events.length);
			expect(JSON.stringify(state)).not.toContain("archived ");
			expect(await driver.replayEvents(nativeSessionRef, executionId)).toEqual(
				events,
			);
			expect(
				await driver.replayEvents(nativeSessionRef, executionId, middle),
			).toEqual(events.slice(3));

			// A finished archive takes no further write for any acknowledgement.
			await expect(
				driver.acknowledgeEvents(nativeSessionRef, "other-execution", middle),
			).rejects.toThrow();
			const updates = vi.spyOn(DurableJsonFile.prototype, "update");
			await acknowledgeAll(driver, turn);
			await driver.acknowledgeEvents(
				nativeSessionRef,
				executionId,
				events[0].cursor,
			);
			await expect(
				driver.acknowledgeEvents(
					nativeSessionRef,
					executionId,
					"codex-cursor-999",
				),
			).rejects.toThrow();
			expect(updates).not.toHaveBeenCalled();

			// A late duplicate terminal notification leaves the archived Turn as is.
			await bridge.emitFrameAndWaitForProcessing(
				turnCompletedFrame(bridge, nativeTurnId),
			);
			expect(bridge.isClosed()).toBe(false);
			expect(await driver.getStatus(nativeSessionRef, executionId)).toBe(
				"completed",
			);
			expect(await driver.replayEvents(nativeSessionRef, executionId)).toEqual(
				events,
			);
			expect((await stored(path)).sessions[nativeSessionRef]).toEqual(session);

			await driver.close();
			const restarted = await openDriver(
				path,
				new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
			);
			drivers.push(restarted);
			expect(
				await restarted.replayEvents(nativeSessionRef, executionId),
			).toEqual(events);
			expect(
				await restarted.replayEvents(nativeSessionRef, executionId, middle),
			).toEqual(events.slice(3));
		});

		it("keeps the hot state from growing with the events of finished Turns", async () => {
			const path = join(await runtimeDirectory(), "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const deltas = (index: number, count: number) =>
				Array.from(
					{ length: count },
					(_, delta) => `turn-${index}-delta-${delta}-${"x".repeat(100)} `,
				);
			const sizes: number[] = [];
			let nativeSessionRef: string | undefined;
			for (const [index, count] of [5, 10, 80, 10].entries()) {
				const turn = await finishTurn(
					driver,
					bridge,
					index,
					deltas(index, count),
					nativeSessionRef,
				);
				nativeSessionRef = turn.nativeSessionRef;
				await acknowledgeAll(driver, turn);
				sizes.push((await readFile(path)).byteLength);
			}
			const growth = sizes
				.slice(1)
				.map((size, index) => size - (sizes[index] ?? 0));
			// Each later Turn adds the same fixed-size execution, operation and
			// index entries, whether it streamed 10 or 80 deltas (AC-1).
			expect(Math.max(...growth) - Math.min(...growth)).toBeLessThan(64);
			expect(Math.max(...growth)).toBeLessThan(80 * 100);
			expect(await readFile(path, "utf8")).not.toContain("-delta-");
			const session = (await stored(path)).sessions[nativeSessionRef ?? ""];
			expect(Object.keys(session?.journals ?? {})).toEqual([]);
			expect(Object.keys(session?.archivedJournals ?? {})).toHaveLength(4);
		});

		it("upgrades a version 1 state on open and archives the Turns it finished", async () => {
			const path = join(await runtimeDirectory(), "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const first = await finishTurn(driver, bridge, 0, ["first answer"]);
			const second = await finishTurn(
				driver,
				bridge,
				1,
				["second ", "answer"],
				first.nativeSessionRef,
			);
			await driver.close();
			// Without an acknowledgement both journals are still hot: this is a
			// version 1 state except for its version number.
			const saved = await stored(path);
			expect(saved.sessions[first.nativeSessionRef]?.archivedJournals).toBe(
				undefined,
			);
			await writeFile(path, JSON.stringify({ ...saved, schemaVersion: 1 }));

			const reopened = await openDriver(
				path,
				new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
			);
			drivers.push(reopened);
			const upgraded = await stored(path);
			const session = upgraded.sessions[first.nativeSessionRef];
			expect(upgraded.schemaVersion).toBe(2);
			expect(Object.keys(session?.journals ?? {})).toEqual([]);
			expect(Object.keys(session?.archivedJournals ?? {}).sort()).toEqual(
				[first.nativeTurnId, second.nativeTurnId].sort(),
			);
			expect(session?.eventSequence).toBe(
				first.events.length + second.events.length,
			);
			expect(
				await reopened.replayEvents(first.nativeSessionRef, first.executionId),
			).toEqual(first.events);
			expect(
				await reopened.replayEvents(
					second.nativeSessionRef,
					second.executionId,
				),
			).toEqual(second.events);
		});

		it("keeps a journal hot when its index commit fails and archives it on the next open", async () => {
			const path = join(await runtimeDirectory(), "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const turn = await finishTurn(driver, bridge, 0, ["kept ", "hot"]);
			const original = DurableJsonFile.prototype.update;
			let calls = 0;
			vi.spyOn(DurableJsonFile.prototype, "update").mockImplementation(
				function (this: DurableJsonFile<unknown>, ...args) {
					calls += 1;
					// The acknowledgement commits; the archive index commit that follows
					// its journal file does not.
					if (calls === 2)
						return Promise.reject(new Error("synthetic index commit failure"));
					return original.apply(this, args);
				},
			);
			await acknowledgeAll(driver, turn);
			expect(calls).toBe(2);
			vi.restoreAllMocks();

			const kept = (await stored(path)).sessions[turn.nativeSessionRef];
			expect(kept?.journals?.[turn.nativeTurnId]).toBeDefined();
			expect(kept?.archivedJournals).toBeUndefined();
			// The journal file written before the failed commit is not yet indexed.
			await archiveFile(path);
			expect(
				await driver.replayEvents(turn.nativeSessionRef, turn.executionId),
			).toEqual(turn.events);

			await driver.close();
			const reopened = await openDriver(
				path,
				new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
			);
			drivers.push(reopened);
			const archived = (await stored(path)).sessions[turn.nativeSessionRef];
			expect(archived?.journals?.[turn.nativeTurnId]).toBeUndefined();
			expect(archived?.archivedJournals?.[turn.nativeTurnId]).toBeDefined();
			expect(
				await reopened.replayEvents(turn.nativeSessionRef, turn.executionId),
			).toEqual(turn.events);
		});

		it("keeps journals hot when their archive files cannot be written, during an upgrade or after an ACK", async () => {
			const path = join(await runtimeDirectory(), "driver.json");
			const bridge = new TestCodexBridge();
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const turn = await finishTurn(driver, bridge, 0, ["blocked ", "archive"]);
			await driver.close();
			const saved = await stored(path);
			await writeFile(path, JSON.stringify({ ...saved, schemaVersion: 1 }));
			// A file where the archive directory belongs fails every archive write.
			const root = codexJournalArchiveRoot(path);
			await writeFile(root, "");

			const upgraded = await openDriver(
				path,
				new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
			);
			drivers.push(upgraded);
			await acknowledgeAll(upgraded, turn);
			const hot = await stored(path);
			expect(hot.schemaVersion).toBe(2);
			expect(
				hot.sessions[turn.nativeSessionRef]?.journals?.[turn.nativeTurnId],
			).toBeDefined();
			expect(hot.sessions[turn.nativeSessionRef]?.archivedJournals).toBe(
				undefined,
			);
			expect(
				await upgraded.replayEvents(turn.nativeSessionRef, turn.executionId),
			).toEqual(turn.events);

			await upgraded.close();
			await rm(root);
			const reopened = await openDriver(
				path,
				new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
			);
			drivers.push(reopened);
			const archived = (await stored(path)).sessions[turn.nativeSessionRef];
			expect(archived?.journals?.[turn.nativeTurnId]).toBeUndefined();
			expect(archived?.archivedJournals?.[turn.nativeTurnId]).toBeDefined();
			expect(
				await reopened.replayEvents(turn.nativeSessionRef, turn.executionId),
			).toEqual(turn.events);
		});

		it.each(["changed", "missing"] as const)(
			"fails closed on open when an archived journal file is %s",
			async (damage) => {
				const path = join(await runtimeDirectory(), "driver.json");
				const bridge = new TestCodexBridge();
				const driver = await openDriver(path, bridge);
				drivers.push(driver);
				const turn = await finishTurn(driver, bridge, 0, ["archived"]);
				await acknowledgeAll(driver, turn);
				await driver.close();
				const file = await archiveFile(path);
				if (damage === "missing") await rm(file);
				else
					await writeFile(
						file,
						(await readFile(file, "utf8")).replace("archived", "archivee"),
					);

				await expect(
					openDriver(
						path,
						new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId),
					),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_STATE_INVALID" });
			},
		);
	});

	it("streams existing and later persisted journal events once", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const abort = new AbortController();
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			undefined,
			abort.signal,
		);
		const iterator = stream[Symbol.asyncIterator]();

		expect(await iterator.next()).toMatchObject({
			done: false,
			value: {
				executionId: command.executionId,
				type: "status",
				payload: { status: "running" },
			},
		});
		const next = iterator.next();
		await bridge.emitAgentMessageDelta("later-delta");
		expect(await next).toMatchObject({
			done: false,
			value: {
				executionId: command.executionId,
				type: "text",
				payload: { delta: "later-delta" },
			},
		});
		abort.abort();
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
	});

	it("wakes a live stream when polling persists a terminal status", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const abort = new AbortController();
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			undefined,
			abort.signal,
		);
		const iterator = stream[Symbol.asyncIterator]();

		try {
			await iterator.next();
			const terminal = iterator.next();
			bridge.setTurnStatus("completed");
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("completed");
			expect(
				await Promise.race([
					terminal,
					new Promise((resolve) => {
						setTimeout(() => resolve("timed out"), 100);
					}),
				]),
			).toMatchObject({
				done: false,
				value: { type: "completed", payload: { status: "completed" } },
			});
		} finally {
			abort.abort();
			await iterator.next();
		}
	});

	it("ends a live stream after its terminal event", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const iterator = stream[Symbol.asyncIterator]();

		await iterator.next();
		const terminal = iterator.next();
		await bridge.emitTurnCompleted("completed");
		expect(await terminal).toMatchObject({
			done: false,
			value: { type: "completed", payload: { status: "completed" } },
		});
		expect(
			await Promise.race([
				iterator.next(),
				new Promise((resolve) => {
					setTimeout(() => resolve("timed out"), 100);
				}),
			]),
		).toEqual({ done: true, value: undefined });
	});

	it("ends a recovery stream from its terminal cursor", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		await bridge.emitTurnCompleted("completed");
		const terminal = await vi.waitFor(async () => {
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const completed = events.find((event) => event.type === "completed");
			expect(completed).toBeDefined();
			return completed;
		});
		if (!terminal) throw new Error("expected a terminal event");
		const abort = new AbortController();
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			terminal.cursor,
			abort.signal,
		);
		const iterator = stream[Symbol.asyncIterator]();

		try {
			expect(
				await Promise.race([
					iterator.next(),
					new Promise((resolve) => {
						setTimeout(() => resolve("timed out"), 100);
					}),
				]),
			).toEqual({ done: true, value: undefined });
		} finally {
			abort.abort();
			await iterator.next();
		}
	});

	it("fails closed when a delta follows a terminal event", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const iterator = stream[Symbol.asyncIterator]();

		await iterator.next();
		const terminal = iterator.next();
		await bridge.emitTurnCompleted("completed");
		expect(await terminal).toMatchObject({
			done: false,
			value: { type: "completed", payload: { status: "completed" } },
		});
		await bridge.emitAgentMessageDelta("late-delta");
		await vi.waitFor(() => expect(bridge.isClosed()).toBe(true));
		await expect(
			driver.execute(
				submitCommand({
					operationId: "execution-codex-after-terminal",
					executionId: "execution-codex-after-terminal",
					turnId: "turn-codex-after-terminal",
					nativeSessionRef: accepted.nativeSessionRef,
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
	});

	it("fails closed when a terminal started notification follows a terminal event", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events.filter((event) => event.type === "completed")).toHaveLength(
				1,
			);
		});

		await bridge.emitNotification("completed");
		await vi.waitFor(() => expect(bridge.isClosed()).toBe(true));
		await expect(
			driver.execute(
				submitCommand({
					operationId: "execution-codex-after-terminal-started",
					executionId: "execution-codex-after-terminal-started",
					turnId: "turn-codex-after-terminal-started",
					nativeSessionRef: accepted.nativeSessionRef,
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
	});

	it("fails closed for a terminal started notification", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const accepted = await driver.execute(submitCommand());

		await bridge.emitNotification("completed");
		await vi.waitFor(() => expect(bridge.isClosed()).toBe(true));
		await expect(
			driver.execute(
				submitCommand({
					conversationId: "conversation-codex-after-terminal-start",
					operationId: "execution-codex-after-terminal-start",
					executionId: "execution-codex-after-terminal-start",
					turnId: "turn-codex-after-terminal-start",
					nativeSessionRef: accepted.nativeSessionRef,
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
	});

	it("replays a terminal event persisted after subscription setup", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);

		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			const events = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events.filter((event) => event.type === "completed")).toHaveLength(
				1,
			);
		});
		const iterator = stream[Symbol.asyncIterator]();
		expect(await iterator.next()).toMatchObject({
			done: false,
			value: { type: "status", payload: { status: "running" } },
		});
		expect(await iterator.next()).toMatchObject({
			done: false,
			value: { type: "completed", payload: { status: "completed" } },
		});
	});

	it("replays a terminal event that races the initial live replay", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const replay = driver.replayEvents.bind(driver);
		let replays = 0;
		vi.spyOn(driver, "replayEvents").mockImplementation(async (...args) => {
			const events = await replay(...args);
			replays += 1;
			if (replays === 1) {
				await bridge.emitTurnCompleted("completed");
				await vi.waitFor(async () => {
					const persisted = await replay(...args);
					expect(
						persisted.filter((event) => event.type === "completed"),
					).toHaveLength(1);
				});
			}
			return events;
		});
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const iterator = stream[Symbol.asyncIterator]();

		expect(await iterator.next()).toMatchObject({
			done: false,
			value: { type: "status", payload: { status: "running" } },
		});
		expect(await iterator.next()).toMatchObject({
			done: false,
			value: { type: "completed", payload: { status: "completed" } },
		});
	});

	it("does not yield replayed events after stream abort", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const replay = driver.replayEvents.bind(driver);
		let replays = 0;
		let releaseReplay: (() => void) | undefined;
		vi.spyOn(driver, "replayEvents").mockImplementation(async (...args) => {
			replays += 1;
			if (replays === 2) {
				await new Promise<void>((resolve) => {
					releaseReplay = resolve;
				});
			}
			return replay(...args);
		});
		const abort = new AbortController();
		const stream = await driver.subscribeEvents(
			accepted.nativeSessionRef,
			command.executionId,
			undefined,
			abort.signal,
		);
		const iterator = stream[Symbol.asyncIterator]();

		expect(await iterator.next()).toMatchObject({
			done: false,
			value: { type: "status", payload: { status: "running" } },
		});
		const next = iterator.next();
		await bridge.emitAgentMessageDelta("after-abort");
		await vi.waitFor(() => expect(releaseReplay).toBeTypeOf("function"));
		await vi.waitFor(async () => {
			const events = await replay(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events.filter((event) => event.type === "text")).toHaveLength(1);
		});
		abort.abort();
		releaseReplay?.();
		expect(await next).toEqual({ done: true, value: undefined });
	});

	it("persists a terminal Turn notification and replays it once", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await bridge.emitTurnCompleted("completed");
		const events = await vi.waitFor(async () => {
			const replayed = await driver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(
				replayed.filter((event) => event.type === "completed"),
			).toHaveLength(1);
			return replayed;
		});
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
		expect(events.at(-1)).toMatchObject({
			type: "completed",
			payload: { status: "completed" },
		});
		expect(JSON.stringify(events)).not.toContain(bridge.nativeThreadId);
		expect(JSON.stringify(events)).not.toContain(bridge.nativeTurnId);
	});

	it("recovers persisted Turn status and item history after Driver restart", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		resumedBridge.setTurnStatus("completed");
		resumedBridge.setItemsListPages([
			{
				data: [
					{
						turnId: firstBridge.nativeTurnId,
						item: {
							id: "codex-native-item-private",
							type: "agentMessage",
							text: "persisted answer",
						},
					},
				],
			},
		]);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		const events = await resumedDriver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(events.map((event) => event.cursor)).toEqual([
			"codex-cursor-1",
			"codex-cursor-2",
			"codex-cursor-3",
		]);
		expect(events.map((event) => event.adapterEventKey)).toEqual([
			"codex-event-1",
			"codex-event-2",
			"codex-event-3",
		]);

		expect(events).toEqual([
			expect.objectContaining({
				type: "status",
				payload: { status: "running" },
			}),
			expect.objectContaining({
				type: "text",
				payload: { delta: "persisted answer" },
			}),
			expect.objectContaining({
				type: "completed",
				payload: { status: "completed" },
			}),
		]);
		expect(
			await resumedDriver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			),
		).toBe("completed");
		expect(resumedBridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
			"thread/resume",
			"thread/turns/list",
			"thread/items/list",
		]);
		expect(
			resumedBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
		expect(JSON.stringify(events)).not.toContain(firstBridge.nativeThreadId);
		expect(JSON.stringify(events)).not.toContain(firstBridge.nativeTurnId);
		expect(JSON.stringify(events)).not.toContain("codex-native-item-private");
	});

	it("uses a terminal notification persisted while resuming before recovering history", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		resumedBridge.completeOnThreadResume("completed");
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		const events = await resumedDriver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		expect(events.at(-1)).toMatchObject({
			type: "completed",
			payload: { status: "completed" },
		});
		expect(
			resumedBridge.requests.filter(
				({ method }) => method === "thread/turns/list",
			),
		).toHaveLength(0);
		expect(
			resumedBridge.requests.filter(
				({ method }) => method === "thread/items/list",
			),
		).toHaveLength(1);
		expect(
			resumedBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
	});

	it("fails closed with a redacted error when persisted item recovery is malformed", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		resumedBridge.setItemsListPages([
			{
				data: [
					{
						turnId: firstBridge.nativeTurnId,
						item: {
							id: "codex-native-item-private",
							type: "agentMessage",
						},
					},
				],
			},
		]);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		const failure = await resumedDriver
			.replayEvents(accepted.nativeSessionRef, command.executionId)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(failure).toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			message: "Codex Runtime returned an invalid response",
		});
		expect(JSON.stringify(failure)).not.toContain(firstBridge.nativeThreadId);
		expect(JSON.stringify(failure)).not.toContain(firstBridge.nativeTurnId);
		expect(JSON.stringify(failure)).not.toContain("codex-native-item-private");
	});

	it("keeps the original local cursor when recovery sees an already journaled item", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstBridge.emitAgentMessageDelta("already-persisted");
		const original = await vi.waitFor(async () => {
			const events = await firstDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const event = events.find((candidate) => candidate.type === "text");
			if (!event) throw new Error("expected journaled text event");
			return event;
		});
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		resumedBridge.setItemsListPages([
			{
				data: [
					{
						turnId: firstBridge.nativeTurnId,
						item: {
							id: "codex-native-item-private",
							type: "agentMessage",
							text: "already-persisted",
						},
					},
				],
			},
		]);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		const recovered = (
			await resumedDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			)
		).find((candidate) => candidate.type === "text");
		expect(recovered).toMatchObject({
			cursor: original.cursor,
			adapterEventKey: original.adapterEventKey,
			payload: { delta: "already-persisted" },
		});
	});

	it("rejects new recovered text after a persisted terminal event without rewriting history", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstBridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			const events = await firstDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			);
			expect(events.at(-1)?.type).toBe("completed");
		});
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		resumedBridge.setTurnStatus("completed");
		resumedBridge.setItemsListPages([
			{
				data: [
					{
						turnId: firstBridge.nativeTurnId,
						item: {
							id: "codex-native-item-private",
							type: "agentMessage",
							text: "recovered-after-terminal",
						},
					},
				],
			},
		]);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		const before = await readFile(path, "utf8");
		await expect(
			resumedDriver.replayEvents(
				accepted.nativeSessionRef,
				command.executionId,
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		expect(await readFile(path, "utf8")).toBe(before);
	});

	it("fails closed for duplicate durable journal identities", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await vi.waitFor(async () => {
			expect(
				await firstDriver.replayEvents(
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toHaveLength(1);
		});
		await firstDriver.close();
		const state = JSON.parse(await readFile(path, "utf8")) as {
			sessions: Record<
				string,
				{ journals?: Record<string, { events: unknown[] }> }
			>;
		};
		const journal = Object.values(state.sessions)[0]?.journals?.[
			firstBridge.nativeTurnId
		];
		if (!journal?.events[0]) throw new Error("expected durable journal event");
		journal.events.push(structuredClone(journal.events[0]));
		await writeFile(path, JSON.stringify(state));
		const resumedBridge = new TestCodexBridge();

		await expect(openDriver(path, resumedBridge)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_STATE_INVALID",
			message: "Codex Runtime session state is unavailable",
		});
		expect(resumedBridge.requests).toEqual([]);
	});

	it("fails closed for inconsistent durable terminal journals", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const accepted = await firstDriver.execute(submitCommand());
		await firstBridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			const events = await firstDriver.replayEvents(
				accepted.nativeSessionRef,
				"execution-codex",
			);
			expect(events.at(-1)?.type).toBe("completed");
		});
		await firstDriver.close();
		const state = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;

		for (const corrupt of [
			(journal: StoredEventJournal) => {
				const completed = journal.events.find(
					(event) => event.type === "completed",
				);
				if (!completed) throw new Error("expected completed event");
				journal.events.push({
					...completed,
					cursor: "cursor-duplicate-terminal",
					adapterEventKey: "adapter-event-duplicate-terminal",
				});
			},
			(journal: StoredEventJournal) => {
				journal.events.push({
					cursor: "cursor-after-terminal",
					adapterEventKey: "adapter-event-after-terminal",
					occurredAt: "2026-09-04T00:00:00.000Z",
					nativeItemId: "item-after-terminal",
					type: "text",
					payload: { delta: "late" },
				});
			},
			(journal: StoredEventJournal) => {
				const completed = journal.events.find(
					(event) => event.type === "completed",
				);
				if (!completed) throw new Error("expected completed event");
				completed.payload = { status: "failed" };
			},
			(journal: StoredEventJournal) => {
				journal.events.pop();
			},
		]) {
			const candidate = structuredClone(state);
			const session = Object.values(candidate.sessions)[0];
			const journal = session?.journals?.[firstBridge.nativeTurnId];
			if (!session || !journal) throw new Error("expected durable journal");
			corrupt(journal);
			session.eventSequence = journal.events.length;
			await writeFile(path, JSON.stringify(candidate));
			const resumedBridge = new TestCodexBridge();

			await expect(openDriver(path, resumedBridge)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_STATE_INVALID",
				message: "Codex Runtime session state is unavailable",
			});
			expect(resumedBridge.requests).toEqual([]);
		}
	});

	it("coalesces concurrent persisted Session resumes", async () => {
		const directory = await runtimeDirectory();
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(
			join(directory, "driver.json"),
			firstBridge,
		);
		drivers.push(firstDriver);
		const command = submitCommand();
		const firstResult = await firstDriver.execute(command);
		await firstDriver.close();

		const resumedBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		const resumedDriver = await openDriver(
			join(directory, "driver.json"),
			resumedBridge,
		);
		drivers.push(resumedDriver);

		await expect(
			Promise.all([
				resumedDriver.getStatus(
					firstResult.nativeSessionRef,
					command.executionId,
				),
				resumedDriver.getStatus(
					firstResult.nativeSessionRef,
					command.executionId,
				),
			]),
		).resolves.toEqual(["running", "running"]);
		expect(
			resumedBridge.requests.filter(({ method }) => method === "thread/resume"),
		).toHaveLength(1);
	});

	it("keeps duplicate and busy submit outcomes from starting another native Turn", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		expect(await driver.execute(command)).toEqual(accepted);
		const busy = await driver.execute(
			submitCommand({
				operationId: "execution-codex-next",
				executionId: "execution-codex-next",
				turnId: "turn-codex-next",
				nativeSessionRef: accepted.nativeSessionRef,
			}),
		);

		expect(busy.result).toEqual({ outcome: "busy" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("coalesces concurrent retries for one operation", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();

		const [first, duplicate] = await Promise.all([
			driver.execute(command),
			driver.execute(command),
		]);

		expect(duplicate).toEqual(first);
		expect(first.result).toEqual({ outcome: "accepted", status: "running" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("does not start a second native Turn for concurrent idle-Session submits", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const first = driver.execute(submitCommand());
		const second = driver.execute(
			submitCommand({
				operationId: "execution-codex-concurrent",
				executionId: "execution-codex-concurrent",
				turnId: "turn-codex-concurrent",
			}),
		);
		const [firstResult, secondResult] = await Promise.allSettled([
			first,
			second,
		]);

		expect(firstResult).toMatchObject({
			status: "fulfilled",
			value: { result: { outcome: "accepted", status: "running" } },
		});
		expect(secondResult).toMatchObject({
			status: "rejected",
			reason: { code: "RUNTIME_CODEX_UNAVAILABLE" },
		});
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("rejects a submit whose operation and Execution identities differ", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);

		await expect(
			driver.execute(
				submitCommand({ operationId: "operation-codex-not-an-execution" }),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_STATE_INVALID" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/start"),
		).toHaveLength(0);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
	});

	it("persists a prototype-like Execution identity across Driver restart", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand({
			operationId: "__proto__",
			executionId: "__proto__",
			turnId: "turn-codex-prototype",
		});
		const first = await firstDriver.execute(command);
		await firstDriver.close();
		const resumedBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		const resumedDriver = await openDriver(path, resumedBridge);
		drivers.push(resumedDriver);

		expect(
			await resumedDriver.getStatus(
				first.nativeSessionRef,
				command.executionId,
			),
		).toBe("running");
		expect(resumedBridge.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"config/read",
			"thread/resume",
			"thread/turns/list",
		]);
	});

	it("fails closed for inherited Session and Execution identifiers", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const accepted = await driver.execute(submitCommand());

		await expect(
			driver.getStatus(accepted.nativeSessionRef, "constructor"),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		await expect(
			driver.getStatus("constructor", "execution-codex"),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
	});

	it("rejects a duplicate native thread response across Sessions", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		await driver.execute(submitCommand());

		await expect(
			driver.execute(
				submitCommand({
					conversationId: "conversation-codex-other",
					operationId: "execution-codex-other",
					executionId: "execution-codex-other",
					turnId: "turn-codex-other",
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/start"),
		).toHaveLength(2);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("rejects a duplicate native Turn response in one Session", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const first = await driver.execute(submitCommand());
		bridge.setTurnStatus("completed");
		await driver.getStatus(first.nativeSessionRef, "execution-codex");
		bridge.duplicateNextTurnResponse();

		await expect(
			driver.execute(
				submitCommand({
					operationId: "execution-codex-duplicate-turn",
					executionId: "execution-codex-duplicate-turn",
					turnId: "turn-codex-duplicate-turn",
					nativeSessionRef: first.nativeSessionRef,
				}),
			),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(2);
	});

	it("reuses an active Session for a ref-less submit retry", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		await driver.execute(submitCommand());

		expect(
			(
				await driver.execute(
					submitCommand({
						operationId: "execution-codex-ref-less-retry",
						executionId: "execution-codex-ref-less-retry",
						turnId: "turn-codex-ref-less-retry",
					}),
				)
			).result,
		).toEqual({ outcome: "busy" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/start"),
		).toHaveLength(1);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("fails closed for a ref-less submit with multiple matching Sessions", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		await writeFile(
			path,
			JSON.stringify({
				schemaVersion: 1,
				sessions: {
					"opaque-session-one": {
						nativeSessionRef: "opaque-session-one",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-one",
						executions: {},
					},
					"opaque-session-two": {
						nativeSessionRef: "opaque-session-two",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-two",
						executions: {},
					},
				},
				operations: {},
			}),
		);
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);

		await expect(driver.execute(submitCommand())).rejects.toMatchObject({
			code: "RUNTIME_CODEX_STATE_INVALID",
		});
		expect(
			bridge.requests.filter(({ method }) => method === "thread/start"),
		).toHaveLength(0);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
	});

	it.each([
		["a different configuration revision", false, "configuration-b"],
		["missing legacy configuration provenance", true, "configuration-a"],
	] as const)(
		"keeps an unconfirmed native Turn unknown under %s without retrying it",
		async (_name, removeConfigVersion, recoveredConfigVersion) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const command = submitCommand();
			const interruptedBridge = new TestCodexBridge(
				"codex-native-thread-private",
				"codex-native-turn-private",
				true,
			);
			const interruptedDriver = await openDriver(
				path,
				interruptedBridge,
				undefined,
				"configuration-a",
			);
			drivers.push(interruptedDriver);

			await expect(interruptedDriver.execute(command)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(
				interruptedBridge.requests.filter(
					({ method }) => method === "turn/start",
				),
			).toHaveLength(1);
			if (removeConfigVersion) {
				const state = JSON.parse(
					await readFile(path, "utf8"),
				) as StoredCodexDriverState;
				const prepared = Object.values(state.operations).find(
					(operation) => operation.state === "prepared",
				);
				if (!prepared) throw new Error("missing prepared submit operation");
				delete prepared.configVersion;
				await writeFile(path, `${JSON.stringify(state)}\n`);
			}

			const recoveredBridge = new TestCodexBridge();
			const recoveredDriver = await openDriver(
				path,
				recoveredBridge,
				undefined,
				recoveredConfigVersion,
			);
			drivers.push(recoveredDriver);
			const beforeRecovery = recoveredBridge.requests.length;

			expect(await recoveredDriver.lookupOperation(command)).toEqual({
				state: "unknown",
			});
			const unknown = await recoveredDriver.execute(command);
			expect(unknown.result).toEqual({
				outcome: "unknown",
				code: "RUNTIME_ACCEPTANCE_UNKNOWN",
				message: "Runtime command acceptance could not be confirmed",
			});
			await expect(
				recoveredDriver.execute(
					submitCommand({
						operationId: "execution-codex-after-unknown",
						executionId: "execution-codex-after-unknown",
						turnId: "turn-codex-after-unknown",
						nativeSessionRef: unknown.nativeSessionRef,
					}),
				),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			await expect(
				recoveredDriver.execute(
					submitCommand({
						operationId: "execution-codex-replacement-after-unknown",
						executionId: "execution-codex-replacement-after-unknown",
						turnId: "turn-codex-replacement-after-unknown",
					}),
				),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(
				recoveredBridge.requests.filter(
					({ method }) => method === "turn/start",
				),
			).toHaveLength(0);
			expect(
				recoveredBridge.requests.filter(
					({ method }) => method === "thread/start",
				),
			).toHaveLength(0);
			expect(recoveredBridge.requests.slice(beforeRecovery)).toEqual([]);
		},
	);

	it.each([
		[
			"removed model option",
			driverOptions("unused").modelOptions.filter(
				(option) => option.modelOptionId !== "model-option-alternate",
			),
		],
		[
			"removed reasoning level",
			driverOptions("unused").modelOptions.map((option) =>
				option.modelOptionId === "model-option-alternate"
					? { ...option, reasoningLevels: ["high"] }
					: option,
			),
		],
	] as const)(
		"keeps an uncertain V2 operation unknown after its %s",
		async (_name, modelOptions) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const command = submitCommandV2({
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-alternate",
					reasoningLevel: "low",
				},
			});
			const failedBridge = new TestCodexBridge(
				"codex-native-thread-private",
				"codex-native-turn-private",
				true,
			);
			const failedDriver = await openDriver(
				path,
				failedBridge,
				undefined,
				"configuration-a",
			);
			drivers.push(failedDriver);
			await expect(failedDriver.execute(command)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			const durableBeforeRecovery = await readFile(path, "utf8");
			const durableState = JSON.parse(
				durableBeforeRecovery,
			) as StoredCodexDriverState;
			const [preparedOperationKey, preparedOperation] =
				Object.entries(durableState.operations)[0] ?? [];
			if (!preparedOperationKey || !preparedOperation?.nativeSessionRef) {
				throw new Error("missing prepared submit operation");
			}
			expect(
				durableState.sessions[preparedOperation.nativeSessionRef]
					?.acceptanceUncertainOperationKey,
			).toBe(preparedOperationKey);

			const recoveredBridge = new TestCodexBridge();
			const recoveredDriver = await openCodexRuntimeDriverForTest(
				{
					...driverOptions(path, "configuration-b"),
					modelOptions,
				},
				async () => recoveredBridge,
			);
			drivers.push(recoveredDriver);
			const beforeRecovery = recoveredBridge.requests.length;

			expect(await recoveredDriver.lookupOperation(command)).toEqual({
				state: "unknown",
			});
			expect((await recoveredDriver.execute(command)).result).toMatchObject({
				outcome: "unknown",
				code: "RUNTIME_ACCEPTANCE_UNKNOWN",
			});
			// #3017：受理不明阻塞的原生会话以持久的 RUNTIME_SESSION_BLOCKED 拒绝新 V2
			// Turn；原受理不明的操作与会话标记保持不变，且没有原生请求。
			const blocked = await recoveredDriver.execute(
				submitCommandV2({
					operationId: "execution-codex-after-v2-unknown",
					executionId: "execution-codex-after-v2-unknown",
					turnId: "turn-codex-after-v2-unknown",
					nativeSessionRef: preparedOperation.nativeSessionRef,
					selection: {
						schemaVersion: 1,
						modelOptionId: "model-option-primary",
						reasoningLevel: "high",
					},
				}),
			);
			expect(blocked.result).toEqual({
				outcome: "rejected",
				code: "RUNTIME_SESSION_BLOCKED",
				message: "Runtime session is blocked by an unconfirmed turn",
				retryable: false,
			});
			expect(blocked.nativeSessionRef).toBe(preparedOperation.nativeSessionRef);
			expect(recoveredBridge.requests.slice(beforeRecovery)).toEqual([]);
			const recoveredState = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(recoveredState.sessions).toEqual(durableState.sessions);
			expect(recoveredState.operations[preparedOperationKey]).toEqual(
				preparedOperation,
			);
			expect(Object.keys(recoveredState.operations)).toHaveLength(2);
		},
	);

	it("keeps a command unknown when its native Session start response is lost", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const failedBridge = new TestCodexBridge();
		failedBridge.dropNextThreadStartResponse();
		const failedDriver = await openDriver(path, failedBridge);
		drivers.push(failedDriver);
		const command = submitCommand();

		await expect(failedDriver.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(
			failedBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);

		const recoveredBridge = new TestCodexBridge();
		const recoveredDriver = await openDriver(path, recoveredBridge);
		drivers.push(recoveredDriver);

		expect(await recoveredDriver.lookupOperation(command)).toEqual({
			state: "unknown",
		});
		const unknown = await recoveredDriver.execute(command);

		expect(unknown.result).toEqual({
			outcome: "unknown",
			code: "RUNTIME_ACCEPTANCE_UNKNOWN",
			message: "Runtime command acceptance could not be confirmed",
		});
		expect(
			recoveredBridge.requests.filter(
				({ method }) => method === "thread/start",
			),
		).toHaveLength(0);
		expect(
			recoveredBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
	});

	// #3017：原生会话被受理不明的 Turn 阻塞后，同 Conversation 与 generation 的
	// 新 submit V2 在任何原生副作用前得到持久的 RUNTIME_SESSION_BLOCKED。
	const sessionBlockedResult = {
		outcome: "rejected",
		code: "RUNTIME_SESSION_BLOCKED",
		message: "Runtime session is blocked by an unconfirmed turn",
		retryable: false,
	} as const;
	const nativeSessionRequests = (bridge: TestCodexBridge) =>
		bridge.requests.filter(({ method }) =>
			["thread/start", "thread/resume", "turn/start"].includes(method),
		);
	const nextSubmitCommandV2 = () =>
		submitCommandV2({
			operationId: "execution-codex-next",
			executionId: "execution-codex-next",
			turnId: "turn-codex-next",
		});

	it.each(["start-response-lost", "process-killed-while-prepared"] as const)(
		"durably rejects a later V2 Turn on a native Session blocked after %s",
		async (failure) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const first = submitCommandV2();
			const failedBridge = new TestCodexBridge();
			const failedDriver = await openDriver(path, failedBridge);
			drivers.push(failedDriver);
			if (failure === "start-response-lost") {
				failedBridge.dropNextThreadStartResponse();
				await expect(failedDriver.execute(first)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
			} else {
				// 首条调用停在 thread/start，已准备操作已落盘；之后视为进程被杀，
				// 不再推进该调用，由新的 Driver 实例重开同一份状态文件。
				failedBridge.holdThreadStart();
				void failedDriver.execute(first).catch(() => undefined);
				await vi.waitFor(() =>
					expect(
						failedBridge.requests.some(
							({ method }) => method === "thread/start",
						),
					).toBe(true),
				);
			}
			const durable = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const [firstKey, firstOperation] =
				Object.entries(durable.operations)[0] ?? [];
			if (!firstKey || !firstOperation?.nativeSessionRef)
				throw new Error("missing prepared submit operation");
			const nativeSessionRef = firstOperation.nativeSessionRef;
			expect(Object.keys(durable.operations)).toHaveLength(1);
			expect(firstOperation.state).toBe("prepared");
			expect(
				durable.sessions[nativeSessionRef]?.acceptanceUncertainOperationKey,
			).toBe(failure === "start-response-lost" ? firstKey : undefined);

			const recoveredBridge = new TestCodexBridge();
			const recoveredDriver = await openDriver(path, recoveredBridge);
			drivers.push(recoveredDriver);
			expect(await recoveredDriver.lookupOperation(first)).toEqual({
				state: "unknown",
			});
			const next = nextSubmitCommandV2();
			expect(await recoveredDriver.lookupOperation(next)).toEqual({
				state: "missing",
			});
			const blocked = await recoveredDriver.execute(next);
			expect(blocked).toEqual({
				schemaVersion: 2,
				agentId: next.agentId,
				conversationId: next.conversationId,
				sessionGeneration: next.sessionGeneration,
				kind: "submit-turn",
				operationId: next.operationId,
				nativeSessionRef,
				result: sessionBlockedResult,
			});
			expect(nativeSessionRequests(recoveredBridge)).toEqual([]);
			// 拒绝与该操作原子持久化；原受理不明的操作与会话标记保持不变。
			const persisted = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(persisted.operations[firstKey]).toEqual(firstOperation);
			expect(persisted.sessions[nativeSessionRef]).toEqual(
				durable.sessions[nativeSessionRef],
			);
			expect(Object.keys(persisted.sessions)).toEqual([nativeSessionRef]);
			expect(
				Object.entries(persisted.operations).filter(
					([key]) => key !== firstKey,
				),
			).toEqual([
				[
					expect.any(String),
					expect.objectContaining({
						state: "resolved",
						nativeSessionRef,
						record: expect.objectContaining({ result: sessionBlockedResult }),
					}),
				],
			]);
			await recoveredDriver.close();

			const reopenedBridge = new TestCodexBridge();
			const reopenedDriver = await openDriver(path, reopenedBridge);
			drivers.push(reopenedDriver);
			expect(await reopenedDriver.lookupOperation(next)).toEqual({
				state: "found",
				record: blocked,
			});
			expect(await reopenedDriver.execute(next)).toEqual(blocked);
			// 原 Execution 自身的重放仍为 unknown，不被新拒绝覆盖。
			expect(await reopenedDriver.lookupOperation(first)).toEqual({
				state: "unknown",
			});
			expect((await reopenedDriver.execute(first)).result).toEqual({
				outcome: "unknown",
				code: "RUNTIME_ACCEPTANCE_UNKNOWN",
				message: "Runtime command acceptance could not be confirmed",
			});
			// 显式携带同一原生会话引用的新 V2 命令同样被拒绝。
			expect(
				(
					await reopenedDriver.execute(
						submitCommandV2({
							operationId: "execution-codex-bound-next",
							executionId: "execution-codex-bound-next",
							turnId: "turn-codex-bound-next",
							nativeSessionRef,
						}),
					)
				).result,
			).toEqual(sessionBlockedResult);
			expect(nativeSessionRequests(reopenedBridge)).toEqual([]);
		},
	);

	// #3174：prepare() 先持久化会话与已准备的 submit，Bridge 在启动 app-server 之前才创建
	// 原生持久存储 `${path}.native`。下列用例都经过生产 open() 的原生存储检查，而不是
	// 绕过该检查的 openCodexRuntimeDriverForTest。
	const nativeStorageAbsent = (path: string) =>
		expect(stat(`${path}.native`)).rejects.toMatchObject({ code: "ENOENT" });
	const spyNativeLaunch = () =>
		vi
			.spyOn(CodexAppServerBridge, "open")
			.mockRejectedValue(new Error("unexpected native launch"));
	it("rejects missing and unverified container scope before opening the Native bridge", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const options = productionDriverOptions(path);
		const launch = spyNativeLaunch();
		try {
			for (const containerBoundary of [
				undefined,
				{ agentId: "agent-a", scope: "agent-a:conversation-a" },
			]) {
				await expect(
					CodexRuntimeDriver.open({ ...options, containerBoundary }),
				).rejects.toThrow();
			}
			expect(launch).not.toHaveBeenCalled();
			await nativeStorageAbsent(path);
		} finally {
			launch.mockRestore();
		}
	});

	it.each([
		syntheticCodexContainerBoundary("agent-codex", null),
		syntheticCodexContainerBoundary("agent-codex", "other-conversation"),
	])(
		"rejects a verified incompatible business scope before opening the Bridge",
		async (containerBoundary) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const launch = spyNativeLaunch();
			const driver = await CodexRuntimeDriver.open({
				...productionDriverOptions(path),
				containerBoundary,
			});
			try {
				await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
					code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
				});
				expect(launch).not.toHaveBeenCalled();
				await nativeStorageAbsent(path);
			} finally {
				await driver.close();
				launch.mockRestore();
			}
		},
	);

	/**
	 * 生产 Driver 按需启动原生进程；启动永不完成即模拟 RuntimeHost 在创建 `.native`
	 * 之前被杀，启动被拒绝即模拟原生启动在创建存储之前失败。返回被杀那一刻 PVC 上
	 * 状态文件的副本，原进程之后的写入不可见。
	 */
	const killBeforeNativeStorage = async (
		path: string,
		failure: "killed-while-launching" | "launch-failed-before-storage",
		first: RuntimeDriverSubmitTurnCommandV2,
	) => {
		const launch = Promise.withResolvers<never>();
		let launches = 0;
		const killed = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			() => {
				launches += 1;
				return launch.promise;
			},
		);
		drivers.push(killed);
		const pending = killed.execute(first).catch(() => undefined);
		await vi.waitFor(() => expect(launches).toBe(1));
		if (failure === "launch-failed-before-storage") {
			launch.reject(new Error("synthetic native launch failure"));
			await pending;
		}
		const restartedPath = join(await runtimeDirectory(), "driver.json");
		await copyFile(path, restartedPath);
		launch.reject(new Error("synthetic killed process"));
		await pending;
		await killed.close();
		return restartedPath;
	};

	it.each(["killed-while-launching", "launch-failed-before-storage"] as const)(
		"opens a Driver whose first Turn was %s before native storage existed and blocks later V2 Turns",
		async (failure) => {
			const first = submitCommandV2();
			const path = await killBeforeNativeStorage(
				join(await runtimeDirectory(), "driver.json"),
				failure,
				first,
			);
			const saved = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const [firstKey, firstOperation] =
				Object.entries(saved.operations)[0] ?? [];
			if (!firstKey || !firstOperation?.nativeSessionRef)
				throw new Error("missing prepared submit operation");
			const nativeSessionRef = firstOperation.nativeSessionRef;
			// 与固定环境实测的 PVC 状态一致：会话只有创建时写入的字段（启动失败时另有
			// 受理不明标记），没有原生线程、执行或事件；submit 停在 prepared。
			expect(Object.keys(saved.sessions)).toEqual([nativeSessionRef]);
			expect(
				Object.keys(saved.sessions[nativeSessionRef] ?? {}).sort(),
			).toEqual([
				...(failure === "launch-failed-before-storage"
					? ["acceptanceUncertainOperationKey"]
					: []),
				"agentId",
				"conversationId",
				"executions",
				"nativeSessionRef",
				"requiredRuntime",
				"sessionGeneration",
			]);
			expect(saved.sessions[nativeSessionRef]?.executions).toEqual({});
			expect(Object.keys(saved.operations)).toEqual([firstKey]);
			expect(Object.keys(firstOperation).sort()).toEqual([
				"configVersion",
				"internalModel",
				"modelOptionId",
				"nativeSessionRef",
				"reasoningLevel",
				"schemaVersion",
				"state",
			]);
			expect(firstOperation.state).toBe("prepared");
			await nativeStorageAbsent(path);

			const launch = spyNativeLaunch();
			const restarted = await CodexRuntimeDriver.open(
				productionDriverOptions(path),
			);
			drivers.push(restarted);
			expect(await restarted.lookupOperation(first)).toEqual({
				state: "unknown",
			});
			const next = nextSubmitCommandV2();
			expect(await restarted.lookupOperation(next)).toEqual({
				state: "missing",
			});
			const blocked = await restarted.execute(next);
			expect(blocked).toEqual({
				schemaVersion: 2,
				agentId: next.agentId,
				conversationId: next.conversationId,
				sessionGeneration: next.sessionGeneration,
				kind: "submit-turn",
				operationId: next.operationId,
				nativeSessionRef,
				result: sessionBlockedResult,
			});
			// 拒绝与该操作原子持久化；原会话与原已准备操作不变，也不新建会话。
			const persisted = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(persisted.sessions).toEqual(saved.sessions);
			expect(persisted.operations[firstKey]).toEqual(firstOperation);
			expect(Object.keys(persisted.operations)).toHaveLength(2);
			await restarted.close();

			// 带着持久拒绝再次重启，仍经过同一检查。
			const reopened = await CodexRuntimeDriver.open(
				productionDriverOptions(path),
			);
			drivers.push(reopened);
			expect(await reopened.lookupOperation(next)).toEqual({
				state: "found",
				record: blocked,
			});
			expect(await reopened.execute(next)).toEqual(blocked);
			expect((await reopened.execute(first)).result).toEqual({
				outcome: "unknown",
				code: "RUNTIME_ACCEPTANCE_UNKNOWN",
				message: "Runtime command acceptance could not be confirmed",
			});
			expect(
				(
					await reopened.execute(
						submitCommandV2({
							operationId: "execution-codex-bound-next",
							executionId: "execution-codex-bound-next",
							turnId: "turn-codex-bound-next",
							nativeSessionRef,
						}),
					)
				).result,
			).toEqual(sessionBlockedResult);
			expect(launch).not.toHaveBeenCalled();
			await nativeStorageAbsent(path);
		},
	);

	const acceptNativeTurn = async (
		path: string,
		command: RuntimeDriverSubmitTurnCommandV2,
	) => {
		// 脚本化 Bridge 不创建 `.native`，因此这里留下的就是原生存储丢失后的状态。
		const driver = await openDriver(path, new TestCodexBridge());
		drivers.push(driver);
		expect((await driver.execute(command)).result).toMatchObject({
			outcome: "accepted",
		});
		await driver.close();
	};
	const mutateFirstSession = async (
		path: string,
		mutate: (session: Record<string, unknown>) => void,
	) => {
		const state = JSON.parse(await readFile(path, "utf8")) as {
			sessions: Record<string, Record<string, unknown>>;
		};
		const session = Object.values(state.sessions)[0];
		if (!session) throw new Error("missing session");
		mutate(session);
		await writeFile(path, JSON.stringify(state));
	};

	it.each([
		[
			"a bound native thread",
			async (path: string) => {
				const killed = await killBeforeNativeStorage(
					path,
					"killed-while-launching",
					submitCommandV2(),
				);
				await mutateFirstSession(killed, (session) => {
					session.threadId = "codex-native-thread-lost";
					session.historyMode = "paginated";
				});
				return killed;
			},
		],
		[
			"an event journal record",
			async (path: string) => {
				const killed = await killBeforeNativeStorage(
					path,
					"killed-while-launching",
					submitCommandV2(),
				);
				await mutateFirstSession(killed, (session) => {
					session.journals = {};
				});
				return killed;
			},
		],
		[
			"an accepted native execution",
			async (path: string) => {
				await acceptNativeTurn(path, submitCommandV2());
				return path;
			},
		],
		[
			"another Conversation's native execution",
			async (path: string) => {
				await acceptNativeTurn(
					path,
					submitCommandV2({ conversationId: "conversation-codex-lost" }),
				);
				return killBeforeNativeStorage(
					path,
					"killed-while-launching",
					submitCommandV2(),
				);
			},
		],
	] as const)(
		"keeps Driver open fail-closed when native storage is missing after %s",
		async (_name, seed) => {
			const path = await seed(join(await runtimeDirectory(), "driver.json"));
			const saved = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(Object.keys(saved.sessions).length).toBeGreaterThan(0);
			await nativeStorageAbsent(path);
			const before = await readFile(path);
			const launch = spyNativeLaunch();

			await expect(
				CodexRuntimeDriver.open(productionDriverOptions(path)),
			).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
				httpStatus: 503,
			});
			expect(await readFile(path)).toEqual(before);
			expect(launch).not.toHaveBeenCalled();
			await nativeStorageAbsent(path);
			// 对照：同一份状态在原生存储存在时可以打开，拒绝只来自原生存储缺失。
			await mkdir(`${path}.native`, { mode: 0o700 });
			drivers.push(
				await CodexRuntimeDriver.open(productionDriverOptions(path)),
			);
			expect(launch).not.toHaveBeenCalled();
		},
	);

	it("keeps submit V1 fail-closed on a blocked native Session", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const failedBridge = new TestCodexBridge();
		failedBridge.dropNextThreadStartResponse();
		const failedDriver = await openDriver(path, failedBridge);
		drivers.push(failedDriver);
		await expect(failedDriver.execute(submitCommandV2())).rejects.toMatchObject(
			{ code: "RUNTIME_CODEX_UNAVAILABLE" },
		);
		const recoveredBridge = new TestCodexBridge();
		const recoveredDriver = await openDriver(path, recoveredBridge);
		drivers.push(recoveredDriver);
		const before = await readFile(path, "utf8");
		const v1 = submitCommand({
			operationId: "execution-codex-v1-next",
			executionId: "execution-codex-v1-next",
			turnId: "turn-codex-v1-next",
		});

		await expect(recoveredDriver.execute(v1)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
			retryable: true,
		});
		expect(await recoveredDriver.lookupOperation(v1)).toEqual({
			state: "missing",
		});
		expect(await readFile(path, "utf8")).toBe(before);
		expect(nativeSessionRequests(recoveredBridge)).toEqual([]);
	});

	it("keeps a later V2 Turn retryable while the prepared Turn is still in flight in this process", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		bridge.holdThreadStart();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const first = submitCommandV2();
		const pending = driver.execute(first).catch((error: unknown) => error);
		await vi.waitFor(() =>
			expect(
				bridge.requests.some(({ method }) => method === "thread/start"),
			).toBe(true),
		);
		const before = await readFile(path, "utf8");
		const next = nextSubmitCommandV2();

		await expect(driver.execute(next)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
			retryable: true,
		});
		expect(await driver.lookupOperation(next)).toEqual({ state: "missing" });
		expect(await readFile(path, "utf8")).toBe(before);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/start"),
		).toHaveLength(1);
		expect(
			bridge.requests.filter(({ method }) =>
				["thread/resume", "turn/start"].includes(method),
			),
		).toEqual([]);
		await driver.close();
		await pending;
	});

	it("keeps a later V2 Turn retryable when only a stop is left prepared", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const first = await firstDriver.execute(submitCommandV2());
		await firstDriver.close();
		// stop 等中断类操作可由原请求重放收敛，残留的已准备 stop 不构成永久阻塞。
		const state = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		const stop = stopCommand(first.nativeSessionRef);
		state.operations[
			JSON.stringify([
				stop.agentId,
				stop.conversationId,
				stop.sessionGeneration,
				stop.kind,
				stop.operationId,
			])
		] = {
			schemaVersion: 1,
			state: "prepared",
			nativeSessionRef: first.nativeSessionRef,
			executionId: stop.executionId,
			turnId: stop.turnId,
		} as StoredCodexDriverState["operations"][string];
		await writeFile(path, JSON.stringify(state));
		const recoveredBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		const recoveredDriver = await openDriver(path, recoveredBridge);
		drivers.push(recoveredDriver);
		const next = nextSubmitCommandV2();

		await expect(recoveredDriver.execute(next)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
			retryable: true,
		});
		expect(await recoveredDriver.lookupOperation(next)).toEqual({
			state: "missing",
		});
		expect(
			recoveredBridge.requests.filter(({ method }) => method === "turn/start"),
		).toEqual([]);
	});

	it.each(["rejected", "disconnected"] as const)(
		"distinguishes an acknowledged Session restoration failure from %s transport recovery",
		async (failure) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const firstBridge = new TestCodexBridge();
			const firstDriver = await openDriver(path, firstBridge);
			drivers.push(firstDriver);
			const first = await firstDriver.execute(submitCommand());
			await firstDriver.close();
			const before = JSON.parse(await readFile(path, "utf8"));
			const restoredBridge = new TestCodexBridge(firstBridge.nativeThreadId);
			if (failure === "rejected") {
				restoredBridge.resumeError = {
					code: -32603,
					message: "sensitive synthetic Session storage diagnostic",
				};
			} else {
				restoredBridge.dropNextThreadResumeResponse();
			}
			const restoredDriver = await openDriver(path, restoredBridge);
			drivers.push(restoredDriver);
			await expect(
				restoredDriver.getStatus(first.nativeSessionRef, "execution-codex"),
			).rejects.toMatchObject(
				failure === "rejected"
					? {
							code: "RUNTIME_SESSION_RECOVERY_FAILED",
							message: "Runtime Session recovery failed",
							driverFailureKind: "session_recovery_failed",
							retryable: false,
						}
					: {
							code: "RUNTIME_CODEX_UNAVAILABLE",
							driverFailureKind: "unavailable",
							retryable: true,
						},
			);
			const afterText = await readFile(path, "utf8");
			const after = JSON.parse(afterText);
			expect(after.sessions[first.nativeSessionRef].executions).toEqual(
				before.sessions[first.nativeSessionRef].executions,
			);
			expect(afterText).not.toContain("sensitive synthetic");
			expect(
				restoredBridge.requests.filter(({ method }) =>
					["thread/start", "turn/start"].includes(method),
				),
			).toHaveLength(0);
		},
	);

	it("retries a command after its persisted Session resume fails before Turn start", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const first = await firstDriver.execute(submitCommand());
		firstBridge.setTurnStatus("completed");
		await firstDriver.getStatus(first.nativeSessionRef, "execution-codex");
		await firstDriver.close();
		const command = submitCommand({
			operationId: "execution-codex-after-resume-failure",
			executionId: "execution-codex-after-resume-failure",
			turnId: "turn-codex-after-resume-failure",
			nativeSessionRef: first.nativeSessionRef,
		});
		const failedBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		failedBridge.dropNextThreadResumeResponse();
		const failedDriver = await openDriver(path, failedBridge);
		drivers.push(failedDriver);

		await expect(failedDriver.execute(command)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(
			failedBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);

		const recoveredBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		recoveredBridge.continueAfterPersistedTurn();
		const recoveredDriver = await openDriver(path, recoveredBridge);
		drivers.push(recoveredDriver);

		expect((await recoveredDriver.execute(command)).result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		expect(
			recoveredBridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("resumes the Thread on a replacement native process after its RPC fails", async () => {
		// #3176：原生进程失败后换了新进程，新进程没有加载过原 Thread；
		// 下一次提交必须先在新进程上 thread/resume，不能直接 turn/start 而落入受理不明。
		const path = join(await runtimeDirectory(), "driver.json");
		const firstBridge = new TestCodexBridge();
		const replacementBridge = new TestCodexBridge(firstBridge.nativeThreadId);
		replacementBridge.continueAfterPersistedTurn();
		// 测试替身让同一个进程服务所有 Conversation；原进程失败之后才交出替换进程。
		let nativeFailed = false;
		let replacements = 0;
		const driver = await openCodexRuntimeDriverForTest(
			driverOptions(path),
			async () => {
				if (!nativeFailed) return firstBridge;
				replacements++;
				return replacementBridge;
			},
		);
		drivers.push(driver);
		const first = await driver.execute(submitCommand());
		await firstBridge.emitTurnCompleted("completed");
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(first.nativeSessionRef, "execution-codex"),
			).toBe("completed"),
		);
		const conversationRpcs = Reflect.get(driver, "conversationRpcs") as Map<
			string,
			unknown
		>;
		const failedRpc = [...conversationRpcs.values()][0];
		expect(failedRpc).toBeDefined();
		nativeFailed = true;
		await firstBridge.close();
		// 失败的 RPC 必须先从缓存中退役；之后 Driver 可能已为后台读取换上了新进程。
		await vi.waitFor(() =>
			expect([...conversationRpcs.values()]).not.toContain(failedRpc),
		);

		const next = await driver.execute(
			submitCommand({
				operationId: "execution-codex-after-native-failure",
				executionId: "execution-codex-after-native-failure",
				turnId: "turn-codex-after-native-failure",
				nativeSessionRef: first.nativeSessionRef,
			}),
		);

		expect(next.result).toEqual({ outcome: "accepted", status: "running" });
		expect(replacements).toBeGreaterThan(0);
		const methods = replacementBridge.requests.map(({ method }) => method);
		expect(methods).toContain("thread/resume");
		expect(methods.indexOf("thread/resume")).toBeLessThan(
			methods.indexOf("turn/start"),
		);
	});

	it("keeps different frozen efforts separate across Turns using the same option", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const observed: string[] = [];
		const endpoint = await listen(
			createServer(async (request, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				observed.push(
					JSON.parse(Buffer.concat(chunks).toString()).reasoning.effort,
				);
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const bridge = new TestCodexBridge();
		let access: CodexModelAccess | undefined;
		const driver = await openCodexRuntimeDriverForTest(
			{
				...driverOptions(path),
				modelOptions: [
					{
						modelOptionId: "model-option-primary",
						model: "gpt-5.3",
						reasoningLevels: ["high", "ultra"],
						endpoint,
						credential: upstreamModelAccess.credential,
					},
				],
			},
			async (options) => {
				if (!options.modelAccess) throw new Error("missing model access");
				access = options.modelAccess;
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(
						access,
						options.model,
						options.reasoningEffort,
					),
				);
				return bridge;
			},
		);
		drivers.push(driver);
		let nativeSessionRef: string | undefined;
		for (const effort of ["high", "ultra"]) {
			const command = submitCommandV2({
				operationId: `execution-${effort}`,
				executionId: `execution-${effort}`,
				turnId: `turn-${effort}`,
				...(nativeSessionRef ? { nativeSessionRef } : {}),
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-primary",
					reasoningLevel: effort,
				},
			});
			const accepted = await driver.execute(command);
			nativeSessionRef = accepted.nativeSessionRef;
			if (!access) throw new Error("missing model access");
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const turn =
				state.sessions[accepted.nativeSessionRef]?.executions?.[
					command.executionId
				]?.nativeTurnId;
			if (!turn) throw new Error("missing persisted Turn");
			const response = await modelRequest(
				access,
				bridge,
				turn,
				internalModel("model-option-primary", "gpt-5.3"),
			);
			expect(response.status).toBe(200);
			await response.text();
			if (effort === "high") {
				bridge.setTurnStatus("completed");
				await driver.getStatus(nativeSessionRef, command.executionId);
			}
		}
		expect(observed).toEqual(["high", "ultra"]);
		expect(
			bridge.requests
				.filter(({ method }) => method === "turn/start")
				.map(({ params }) => (params as { effort: string }).effort),
		).toEqual(["high", "ultra"]);
		const stored = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		expect(
			Object.values(stored.operations).map(
				(operation) => operation.reasoningLevel,
			),
		).toEqual(["high", "ultra"]);
	});

	it("persists the alternate model before Turn start and restores only that route after restart", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const upstreamModels: string[] = [];
		const upstreamEfforts: string[] = [];
		const endpoint = await listen(
			createServer(async (request, response) => {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				const body = JSON.parse(Buffer.concat(chunks).toString());
				upstreamModels.push(body.model);
				upstreamEfforts.push(body.reasoning.effort);
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		let bridge = new TestCodexBridge();
		bridge.holdTurnStart();
		let loopback: CodexModelAccess | undefined;
		let driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const command = submitCommandV2({
			selection: {
				schemaVersion: 1,
				modelOptionId: "model-option-alternate",
				reasoningLevel: "low",
			},
		});
		const alternate = internalModel("model-option-alternate", "gpt-5.2-codex");
		const nativeSend = bridge.send.bind(bridge);
		const persistedBeforeNative: string[] = [];
		vi.spyOn(bridge, "send").mockImplementation(async (frame) => {
			if (frame.method === "thread/start" || frame.method === "turn/start") {
				const state = JSON.parse(
					await readFile(path, "utf8"),
				) as StoredCodexDriverState;
				expect(Object.values(state.operations)).toContainEqual(
					expect.objectContaining({
						state: "prepared",
						internalModel: alternate,
						reasoningLevel: "low",
					}),
				);
				persistedBeforeNative.push(frame.method);
			}
			await nativeSend(frame);
		});
		const submitted = driver.execute(command);
		await vi.waitFor(() => expect(bridge.pendingTurnStartCount()).toBe(1));
		const stored = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		expect(Object.values(stored.operations)).toContainEqual(
			expect.objectContaining({
				state: "prepared",
				internalModel: alternate,
				reasoningLevel: "low",
			}),
		);
		await bridge.emitNotification();
		bridge.respondToHeldTurnStart();
		const accepted = await submitted;
		expect(persistedBeforeNative).toEqual(["thread/start", "turn/start"]);
		for (const restart of [false, true]) {
			if (restart) {
				await driver.close();
				bridge = new TestCodexBridge(
					bridge.nativeThreadId,
					bridge.nativeTurnId,
				);
				driver = await openDriverWithModelEndpoint(
					path,
					bridge,
					endpoint,
					(options) => {
						loopback = options.modelAccess;
					},
				);
				drivers.push(driver);
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("running");
			}
			if (!loopback) throw new Error("missing model access");
			const before = upstreamModels.length;
			const rejected = await modelRequest(loopback, bridge);
			expect(rejected.status).toBe(400);
			await rejected.text();
			expect(upstreamModels).toHaveLength(before);
			const allowed = await modelRequest(
				loopback,
				bridge,
				bridge.nativeTurnId,
				alternate,
			);
			expect(allowed.status).toBe(200);
			await allowed.text();
			expect(upstreamModels.slice(before)).toEqual(["gpt-5.2-codex"]);
			expect(upstreamEfforts.slice(before)).toEqual(["low"]);
		}
	});

	it.each([
		["running", "internalModel", undefined],
		["completed", "internalModel", undefined],
		["running", "reasoningLevel", undefined],
		["completed", "reasoningLevel", undefined],
		["running", "reasoningLevel", "ultra"],
		["completed", "reasoningLevel", "ultra"],
	] as const)(
		"keeps %s records with invalid %s=%s fail closed or terminal-readable",
		async (status, field, invalid) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.end();
				}),
			);
			const bridge = new TestCodexBridge();
			const driver = await openDriverWithModelEndpoint(path, bridge, endpoint);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			if (status === "completed") {
				bridge.setTurnStatus("completed");
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("completed");
			}
			await driver.close();
			const stored = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			for (const operation of Object.values(stored.operations)) {
				if (invalid === undefined) delete operation[field];
				else operation[field] = invalid;
			}
			await writeFile(path, JSON.stringify(stored));
			const recoveredBridge = new TestCodexBridge(
				bridge.nativeThreadId,
				bridge.nativeTurnId,
			);
			const recovered = await openDriverWithModelEndpoint(
				path,
				recoveredBridge,
				endpoint,
			);
			drivers.push(recovered);
			const nativeRequests = recoveredBridge.requests.length;
			if (status === "running") {
				await expect(
					recovered.getStatus(accepted.nativeSessionRef, command.executionId),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				await expect(
					recovered.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).resolves.toEqual([
					expect.objectContaining({
						cursor: "codex-cursor-1",
						type: "status",
						payload: { status: "running" },
					}),
				]);
			} else {
				expect(
					await recovered.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("completed");
				expect((await recovered.execute(command)).result).toEqual({
					outcome: "accepted",
					status: "completed",
				});
			}
			expect(recoveredBridge.requests.slice(nativeRequests)).toEqual([]);
			expect(upstreamCalls).toBe(0);
		},
	);

	it.each([false, true])(
		"keeps running status polling authorized after restart=%s",
		async (restart) => {
			const directory = await runtimeDirectory();
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			let bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			let driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommand());
			if (restart) {
				await driver.close();
				bridge = new TestCodexBridge(
					bridge.nativeThreadId,
					bridge.nativeTurnId,
				);
				driver = await openDriverWithModelEndpoint(
					join(directory, "driver.json"),
					bridge,
					endpoint,
					(options) => {
						loopback = options.modelAccess;
					},
				);
				drivers.push(driver);
			}
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
			).toBe("running");
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
			).toBe("running");
			if (!loopback) throw new Error();
			const response = await modelRequest(loopback, bridge);
			expect(response.status).toBe(200);
			await response.text();
			expect(upstreamCalls).toBe(1);
		},
	);

	it.each(["replay", "subscribe"] as const)(
		"restores model admission when %s is the first operation after restart",
		async (entry) => {
			const directory = await runtimeDirectory();
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			let bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			let driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommand());
			await driver.close();
			bridge = new TestCodexBridge(bridge.nativeThreadId, bridge.nativeTurnId);
			driver = await openDriverWithModelEndpoint(
				join(directory, "driver.json"),
				bridge,
				endpoint,
				(options) => {
					loopback = options.modelAccess;
				},
			);
			drivers.push(driver);
			const abort = new AbortController();
			if (entry === "replay") {
				await driver.replayEvents(accepted.nativeSessionRef, "execution-codex");
			} else {
				await driver.subscribeEvents(
					accepted.nativeSessionRef,
					"execution-codex",
					undefined,
					abort.signal,
				);
				abort.abort();
			}
			if (!loopback) throw new Error();
			const response = await modelRequest(loopback, bridge);
			expect(response.status).toBe(200);
			await response.text();
			expect(upstreamCalls).toBe(1);
		},
	);

	it.each([false, true])(
		"does not readmit a resolved stop while native is running, restart=%s",
		async (restart) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls += 1;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			let bridge = new TestCodexBridge();
			let loopback: CodexModelAccess | undefined;
			const capture = (options: CodexAppServerBridgeOptions) => {
				loopback = options.modelAccess;
			};
			let driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				capture,
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommand());
			await expect(
				driver.execute(stopCommand(accepted.nativeSessionRef)),
			).resolves.toMatchObject({
				result: { outcome: "accepted", status: "running" },
			});
			if (restart) {
				await driver.close();
				bridge = new TestCodexBridge(
					bridge.nativeThreadId,
					bridge.nativeTurnId,
				);
				driver = await openDriverWithModelEndpoint(
					path,
					bridge,
					endpoint,
					capture,
				);
				drivers.push(driver);
			}
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
			).toBe("running");
			if (!loopback) throw new Error();
			expect((await modelRequest(loopback, bridge)).status).toBe(
				restart ? 403 : 409,
			);
			expect(upstreamCalls).toBe(0);
		},
	);

	it("cannot restore model access across a prepared stop and held status reads", async () => {
		const directory = await runtimeDirectory();
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls += 1;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const bridge = new TestCodexBridge();
		bridge.completeOnInterrupt("interrupted");
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			join(directory, "driver.json"),
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const accepted = await driver.execute(submitCommand());
		bridge.holdTurnsList();
		const first = driver
			.getStatus(accepted.nativeSessionRef, "execution-codex")
			.catch((error: unknown) => error);
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(1));
		const stopping = driver.execute(stopCommand(accepted.nativeSessionRef));
		void stopping.catch(() => {});
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(2));
		const fresh = driver
			.getStatus(accepted.nativeSessionRef, "execution-codex")
			.catch((error: unknown) => error);
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(3));
		bridge.respondToHeldTurnsListWithStatus("inProgress", 2);
		await fresh;
		bridge.respondToHeldTurnsListWithStatus("inProgress", 0);
		await first;
		if (!loopback) throw new Error();
		expect((await modelRequest(loopback, bridge)).status).toBe(409);
		expect(upstreamCalls).toBe(0);
		bridge.respondToHeldTurnsListWithStatus("inProgress");
		await vi.waitFor(() => expect(bridge.pendingTurnsListCount()).toBe(1));
		bridge.respondToHeldTurnsListWithStatus("interrupted");
		await expect(stopping).resolves.toMatchObject({
			result: { outcome: "accepted", status: "cancelled" },
		});
		expect(upstreamCalls).toBe(0);
	}, 10_000);

	it("fails closed for an out-of-order status that conflicts with a terminal read", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		bridge.holdTurnsList();
		const firstStatus = driver.getStatus(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const secondStatus = driver.getStatus(
			accepted.nativeSessionRef,
			command.executionId,
		);

		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(2);
		});
		bridge.respondToHeldTurnsListWithStatus("completed", 1);
		expect(await secondStatus).toBe("completed");
		bridge.respondToHeldTurnsListWithStatus("inProgress");
		await expect(firstStatus).rejects.toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
		});
		expect(
			(
				await driver.execute(
					submitCommand({
						operationId: "execution-codex-after-terminal",
						executionId: "execution-codex-after-terminal",
						turnId: "turn-codex-after-terminal",
						nativeSessionRef: accepted.nativeSessionRef,
					}),
				)
			).result,
		).toEqual({ outcome: "accepted", status: "running" });
	});

	it("returns a persisted terminal status without rereading native history", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		bridge.setTurnStatus("completed");
		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
		const reads = bridge.requests.filter(
			({ method }) => method === "thread/turns/list",
		).length;

		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("completed");
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(reads);
	});

	it("uses the validated bounded native status page", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.setTurnsListResult({
			data: [
				{
					id: bridge.nativeTurnId,
					status: "inProgress",
					items: [],
				},
			],
		});
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		expect(
			await driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).toBe("running");
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(1);
	});

	it.each([
		[-32_601, "list_turns is not supported yet"],
		[
			-32_600,
			"thread opaque is not materialized yet; thread/turns/list is unavailable before first user message",
		],
	] as const)(
		"retries a bounded native history read after initial paginated history reports %i",
		async (code, message) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.rejectNextTurnsList({
				code,
				message,
			});
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);

			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("running");
			expect(
				bridge.requests.filter(({ method }) => method === "thread/turns/list"),
			).toHaveLength(2);
			expect(
				bridge.requests.filter(({ method }) => method === "thread/read"),
			).toHaveLength(0);
			expect(
				bridge.requests.filter(({ method }) => method === "turn/start"),
			).toHaveLength(1);
		},
	);

	it("fails closed for unrelated native thread/turns/list invalid requests", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.setTurnsListError({
			code: -32_600,
			message: "synthetic unrelated invalid request",
		});
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await expect(
			driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(1);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/read"),
		).toHaveLength(0);
	});

	it.each([
		["a malformed page", { data: "invalid" }, "RUNTIME_CODEX_PROTOCOL_INVALID"],
		[
			"duplicate target Turns",
			{
				data: [
					{
						id: "codex-native-turn-private",
						status: "inProgress",
						items: [],
					},
					{
						id: "codex-native-turn-private",
						status: "completed",
						items: [],
					},
				],
			},
			"RUNTIME_CODEX_PROTOCOL_INVALID",
		],
		[
			"an unknown target status",
			{
				data: [
					{
						id: "codex-native-turn-private",
						status: "unknown",
						items: [],
					},
				],
			},
			"RUNTIME_CODEX_PROTOCOL_INVALID",
		],
		[
			"a malformed target Turn",
			{ data: [{ id: "codex-native-turn-private", status: "inProgress" }] },
			"RUNTIME_CODEX_PROTOCOL_INVALID",
		],
		["a missing target Turn", { data: [] }, "RUNTIME_CODEX_UNAVAILABLE"],
	] as const)(
		"fails closed for %s from the bounded native status page",
		async (_name, result, code) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.setTurnsListResult(result);
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);

			await expect(
				driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).rejects.toMatchObject({ code });
			expect(
				bridge.requests.filter(({ method }) => method === "turn/start"),
			).toHaveLength(1);
		},
	);

	it.each([
		[-32_601, "another native method is not supported"],
		[-32_600, "synthetic unrelated invalid request"],
	] as const)(
		"fails closed without retrying an unrelated native history error %i",
		async (code, message) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.rejectNextTurnsList({ code, message });
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);

			await expect(
				driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
			expect(
				bridge.requests.filter(({ method }) => method === "thread/turns/list"),
			).toHaveLength(1);
			expect(
				bridge.requests.filter(({ method }) => method === "turn/start"),
			).toHaveLength(1);
		},
	);

	it("fails closed when the exact native history error remains after turn/started", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.rejectNextTurnsList({
			code: -32601,
			message: "list_turns is not supported yet",
		});
		bridge.setTurnsListError({
			code: -32601,
			message: "list_turns is not supported yet",
		});
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await expect(
			driver.getStatus(accepted.nativeSessionRef, command.executionId),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(2);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/read"),
		).toHaveLength(0);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("returns a matching persisted terminal notification when the second native history read races it", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		bridge.holdTurnsList();
		const path = join(directory, "driver.json");
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		const status = driver.getStatus(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const exactHistoryError = {
			code: -32_601,
			message: "list_turns is not supported yet",
		};

		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(1);
		});
		bridge.respondToHeldTurnsListWithError(exactHistoryError);
		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(1);
		});
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			expect(
				await persistedExecutionStatus(
					path,
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
		});
		bridge.respondToHeldTurnsListWithError(exactHistoryError);

		expect(await status).toBe("completed");
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(2);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/read"),
		).toHaveLength(0);
	});

	it("recovers matching persisted terminal events when the second native history read races them", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const command = submitCommand();
		const accepted = await firstDriver.execute(command);
		await firstDriver.close();

		const bridge = new TestCodexBridge(firstBridge.nativeThreadId);
		bridge.holdTurnsList();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const replay = driver.replayEvents(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const exactHistoryError = {
			code: -32_601,
			message: "list_turns is not supported yet",
		};

		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(1);
		});
		bridge.respondToHeldTurnsListWithError(exactHistoryError);
		await bridge.emitNotification();
		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(1);
		});
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () => {
			expect(
				await persistedExecutionStatus(
					path,
					accepted.nativeSessionRef,
					command.executionId,
				),
			).toBe("completed");
		});
		bridge.respondToHeldTurnsListWithError(exactHistoryError);

		expect(await replay).toContainEqual(
			expect.objectContaining({
				executionId: command.executionId,
				type: "completed",
				payload: { status: "completed" },
			}),
		);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/turns/list"),
		).toHaveLength(2);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(0);
		expect(
			bridge.requests.filter(({ method }) => method === "thread/read"),
		).toHaveLength(0);
	});

	it.each([
		[
			"a wrong Thread",
			"wrong-native-thread-private",
			"codex-native-turn-private",
		],
		[
			"a wrong Turn",
			"codex-native-thread-private",
			"wrong-native-turn-private",
		],
	] as const)(
		"fails closed when the second native history read follows %s terminal notification",
		async (_name, threadId, nativeTurnId) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.holdTurnsList();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const status = driver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const exactHistoryError = {
				code: -32_601,
				message: "list_turns is not supported yet",
			};

			await vi.waitFor(() => {
				expect(bridge.pendingTurnsListCount()).toBe(1);
			});
			bridge.respondToHeldTurnsListWithError(exactHistoryError);
			await vi.waitFor(() => {
				expect(bridge.pendingTurnsListCount()).toBe(1);
			});
			await bridge.emitFrame({
				method: "turn/completed",
				params: {
					threadId,
					turn: { id: nativeTurnId, status: "completed", items: [] },
				},
			});
			bridge.respondToHeldTurnsListWithError(exactHistoryError);

			await expect(status).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			expect(
				bridge.requests.filter(({ method }) => method === "thread/turns/list"),
			).toHaveLength(2);
			expect(
				bridge.requests.filter(({ method }) => method === "thread/read"),
			).toHaveLength(0);
		},
	);

	it.each(["malformed", "unrelated error"] as const)(
		"fails closed when the second native history read is %s after a terminal notification",
		async (response) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			bridge.holdTurnsList();
			const path = join(directory, "driver.json");
			const driver = await openDriver(path, bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			const status = driver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const exactHistoryError = {
				code: -32_601,
				message: "list_turns is not supported yet",
			};

			await vi.waitFor(() => {
				expect(bridge.pendingTurnsListCount()).toBe(1);
			});
			bridge.respondToHeldTurnsListWithError(exactHistoryError);
			await vi.waitFor(() => {
				expect(bridge.pendingTurnsListCount()).toBe(1);
			});
			await bridge.emitTurnCompleted("completed");
			await vi.waitFor(async () => {
				expect(
					await persistedExecutionStatus(
						path,
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("completed");
			});
			if (response === "malformed") {
				bridge.respondToHeldTurnsListWithInvalidData();
			} else {
				bridge.respondToHeldTurnsListWithError({
					code: -32_600,
					message: "synthetic unrelated invalid request",
				});
			}

			await expect(status).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			expect(
				bridge.requests.filter(({ method }) => method === "thread/turns/list"),
			).toHaveLength(2);
			expect(
				bridge.requests.filter(({ method }) => method === "thread/read"),
			).toHaveLength(0);
		},
	);

	it("keeps polling after a persisted app-server notification", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);

		await bridge.emitNotification();
		await vi.waitFor(async () => {
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("running");
		});
	});

	it.each([
		["dynamic delegated Tool", "item/tool/call"],
		["MCP elicitation", "mcpServer/elicitation/request"],
	] as const)(
		"contains a native %s request without calling a provider or exposing its parameters",
		async (_name, method) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);

			bridge.emitServerRequest(method, {
				connectionCredential: "connection-credential-private",
			});
			await vi.waitFor(() => {
				expect(bridge.responses).toContainEqual({
					id: "native-tool-request-private",
					error: {
						code: -32_001,
						message: "Platform delegated tools are unavailable",
					},
				});
			});

			expect(bridge.isClosed()).toBe(false);
			expect(
				bridge.requests.map(({ method: requestMethod }) => requestMethod),
			).toEqual(["initialize", "config/read"]);
			expect(JSON.stringify(bridge.responses)).not.toContain(
				"connection-credential-private",
			);
			expect(
				await readFile(join(directory, "driver.json"), "utf8"),
			).not.toContain("connection-credential-private");
			expect(await driver.getCapabilities()).toMatchObject({
				connection: false,
			});
		},
	);

	// #3201：官方 lane 固定不发起审批。仍收到的审批只可能是越出 Sandbox 的提权请求，
	// 按固定策略拒绝；进程保持可用，不判为协议错误。
	it.each([
		["item/commandExecution/requestApproval", { decision: "decline" }],
		["item/fileChange/requestApproval", { decision: "decline" }],
		["item/permissions/requestApproval", { permissions: {} }],
		["execCommandApproval", { decision: "denied" }],
		["applyPatchApproval", { decision: "denied" }],
	] as const)(
		"declines a native %s without failing the native process",
		async (method, result) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);

			bridge.emitServerRequest(method, { threadId: "private" });
			await vi.waitFor(() => {
				expect(bridge.responses).toContainEqual({
					id: "native-tool-request-private",
					result,
				});
			});
			expect(bridge.isClosed()).toBe(false);
			expect(
				await driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).toBe("running");
		},
	);

	it("answers a native user input request with an error instead of failing", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		bridge.emitServerRequest("item/tool/requestUserInput", { questions: [] });
		await vi.waitFor(() => {
			expect(bridge.responses).toContainEqual(
				expect.objectContaining({
					id: "native-tool-request-private",
					error: expect.objectContaining({ code: -32_001 }),
				}),
			);
		});
		expect(bridge.isClosed()).toBe(false);
	});

	it.each([
		[
			"schema version",
			{
				schemaVersion: 3,
				sessions: {},
				operations: {},
			},
		],
		[
			"Session shape",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-private",
						executions: [],
					},
				},
				operations: {},
			},
		],
		[
			"execution shape",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-private",
						activeExecutionId: "execution-codex",
						executions: {
							"execution-codex": {
								executionId: "execution-codex",
								turnId: "turn-codex",
								nativeTurnId: "codex-native-turn-private",
								status: "idle",
							},
						},
					},
				},
				operations: {},
			},
		],
		[
			"unbacked active execution",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-private",
						activeExecutionId: "execution-codex",
						executions: {
							"execution-codex": {
								executionId: "execution-codex",
								turnId: "turn-codex",
								nativeTurnId: "codex-native-turn-private",
								status: "running",
							},
						},
					},
				},
				operations: {},
			},
		],
		[
			"execution without a native thread",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						executions: {
							"execution-codex": {
								executionId: "execution-codex",
								turnId: "turn-codex",
								nativeTurnId: "codex-native-turn-private",
								status: "completed",
							},
						},
					},
				},
				operations: {
					'["agent-codex","conversation-codex",1,"submit-turn","execution-codex"]':
						{
							state: "resolved",
							nativeSessionRef: "opaque-session",
							record: {
								schemaVersion: 1,
								agentId: "agent-codex",
								conversationId: "conversation-codex",
								sessionGeneration: 1,
								kind: "submit-turn",
								operationId: "execution-codex",
								nativeSessionRef: "opaque-session",
								result: { outcome: "accepted", status: "completed" },
							},
						},
				},
			},
		],
		[
			"duplicate native thread",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session-one": {
						nativeSessionRef: "opaque-session-one",
						agentId: "agent-codex-one",
						conversationId: "conversation-codex-one",
						sessionGeneration: 1,
						threadId: "codex-native-thread-duplicate",
						executions: {},
					},
					"opaque-session-two": {
						nativeSessionRef: "opaque-session-two",
						agentId: "agent-codex-two",
						conversationId: "conversation-codex-two",
						sessionGeneration: 1,
						threadId: "codex-native-thread-duplicate",
						executions: {},
					},
				},
				operations: {},
			},
		],
		[
			"duplicate native Turn",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						threadId: "codex-native-thread-private",
						activeExecutionId: "execution-codex-running",
						executions: {
							"execution-codex-completed": {
								executionId: "execution-codex-completed",
								turnId: "turn-codex-completed",
								nativeTurnId: "codex-native-turn-duplicate",
								status: "completed",
							},
							"execution-codex-running": {
								executionId: "execution-codex-running",
								turnId: "turn-codex-running",
								nativeTurnId: "codex-native-turn-duplicate",
								status: "running",
							},
						},
					},
				},
				operations: {
					'["agent-codex","conversation-codex",1,"submit-turn","execution-codex-completed"]':
						{
							state: "resolved",
							nativeSessionRef: "opaque-session",
							record: {
								schemaVersion: 1,
								agentId: "agent-codex",
								conversationId: "conversation-codex",
								sessionGeneration: 1,
								kind: "submit-turn",
								operationId: "execution-codex-completed",
								nativeSessionRef: "opaque-session",
								result: { outcome: "accepted", status: "completed" },
							},
						},
					'["agent-codex","conversation-codex",1,"submit-turn","execution-codex-running"]':
						{
							state: "resolved",
							nativeSessionRef: "opaque-session",
							record: {
								schemaVersion: 1,
								agentId: "agent-codex",
								conversationId: "conversation-codex",
								sessionGeneration: 1,
								kind: "submit-turn",
								operationId: "execution-codex-running",
								nativeSessionRef: "opaque-session",
								result: { outcome: "accepted", status: "running" },
							},
						},
				},
			},
		],
		[
			"unbound prepared operation key",
			{
				schemaVersion: 1,
				sessions: {
					"opaque-session": {
						nativeSessionRef: "opaque-session",
						agentId: "agent-codex",
						conversationId: "conversation-codex",
						sessionGeneration: 1,
						executions: {},
					},
				},
				operations: {
					'["agent-other","conversation-other",1,"submit-turn","operation-other"]':
						{
							state: "prepared",
							nativeSessionRef: "opaque-session",
						},
				},
			},
		],
	] as const)(
		"fails closed without replacing corrupted durable %s",
		async (_name, state) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			const contents = JSON.stringify(state);
			await writeFile(path, contents);
			const bridge = new TestCodexBridge();

			await expect(openDriver(path, bridge)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_STATE_INVALID",
			});
			expect(bridge.requests).toEqual([]);
			expect(await readFile(path, "utf8")).toBe(contents);
		},
	);

	it.each(["error", "missing-result"] as const)(
		"fails all pending requests for a malformed thread/turns/list %s response",
		async (kind) => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			bridge.holdTurnsList();
			const first = driver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const second = driver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			);

			await vi.waitFor(() => {
				expect(bridge.pendingTurnsListCount()).toBe(2);
			});
			bridge.respondToHeldTurnsList(kind);
			await expect(first).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			await expect(second).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
		},
	);

	it("fails all pending requests for a structurally invalid thread/turns/list result", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		bridge.holdTurnsList();
		const first = driver.getStatus(
			accepted.nativeSessionRef,
			command.executionId,
		);
		const second = driver.getStatus(
			accepted.nativeSessionRef,
			command.executionId,
		);

		await vi.waitFor(() => {
			expect(bridge.pendingTurnsListCount()).toBe(2);
		});
		bridge.respondToHeldTurnsListWithInvalidData();
		await expect(first).rejects.toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
		});
		await expect(second).rejects.toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
		});
	});

	it("fails all pending requests when a thread/turns/list response times out", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		bridge.holdTurnsList();
		vi.useFakeTimers();
		const failures: unknown[] = [];
		void driver
			.getStatus(accepted.nativeSessionRef, command.executionId)
			.catch((error: unknown) => failures.push(error));
		void driver
			.getStatus(accepted.nativeSessionRef, command.executionId)
			.catch((error: unknown) => failures.push(error));

		await vi.advanceTimersByTimeAsync(30_000);

		expect(failures).toHaveLength(2);
		for (const failure of failures) {
			expect(failure).toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		}
		expect(bridge.isClosed()).toBe(true);
	});

	it("does not leave an unhandled rejection when a request send times out", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const command = submitCommand();
		const accepted = await driver.execute(command);
		bridge.holdTurnsListRequestSend();
		vi.useFakeTimers();
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		try {
			const status = driver.getStatus(
				accepted.nativeSessionRef,
				command.executionId,
			);
			const outcome = status.then(
				() => undefined,
				(error: unknown) => error,
			);
			await vi.advanceTimersByTimeAsync(30_000);

			expect(await outcome).toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			await Promise.resolve();
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

it.each([false, true])(
	"keeps model access and journals bound to production Conversation transports, same native IDs=%s",
	async (sameIds) => {
		class BoundDriver extends CodexRuntimeDriver {
			static openBound(
				options: CodexRuntimeDriverOptions,
				factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
			) {
				return BoundDriver.openWithBridge(options, factory);
			}
		}
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const opened: { bridge: TestCodexBridge; access: CodexModelAccess }[] = [];
		const guard = vi.fn(async () => {});
		const driver = await BoundDriver.openBound(
			{
				...driverOptions(path),
				authorizeExternalAction: guard,
				modelOptions: driverOptions(path).modelOptions.map((option) => ({
					...option,
					endpoint,
					credential: upstreamModelAccess.credential,
				})),
			},
			async (options) => {
				if (!options.modelAccess) throw new Error("missing model access");
				const id = sameIds ? "shared" : String(opened.length);
				const bridge = new TestCodexBridge(`thread-${id}`, `turn-${id}`);
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(options.modelAccess),
				);
				opened.push({ bridge, access: options.modelAccess });
				return bridge;
			},
		);
		drivers.push(driver);
		const first = await driver.execute(submitCommand());
		const secondCommand = submitCommand({
			conversationId: "conversation-second",
			operationId: "execution-second",
			executionId: "execution-second",
			turnId: "turn-second",
		});
		if (sameIds) {
			// The Driver already rejects duplicate native thread identities during
			// durable binding. Preserve that guard as well as HTTP partitioning.
			await expect(driver.execute(secondCommand)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_PROTOCOL_INVALID",
			});
			const [owner, rejected] = opened;
			if (!owner || !rejected) throw new Error("missing processes");
			expect(owner.access.credential).not.toBe(rejected.access.credential);
			const forged = await modelRequest(rejected.access, owner.bridge);
			expect(forged.status).toBe(403);
			await forged.text();
			const legitimate = await modelRequest(owner.access, owner.bridge);
			expect(legitimate.status).toBe(200);
			await legitimate.text();
			expect(upstreamCalls).toBe(1);
			expect(guard).toHaveBeenCalledTimes(1);
			return;
		}
		const second = await driver.execute(secondCommand);
		const [firstProcess, secondProcess] = opened;
		if (!firstProcess || !secondProcess)
			throw new Error("missing independent processes");
		expect(firstProcess.access.credential).not.toBe(
			secondProcess.access.credential,
		);
		if (!sameIds) {
			const forged = await modelRequest(
				firstProcess.access,
				secondProcess.bridge,
			);
			expect(forged.status).toBe(403);
			await forged.text();
			expect(upstreamCalls).toBe(0);
			expect(guard).not.toHaveBeenCalled();
		}
		for (const process of opened) {
			const response = await modelRequest(process.access, process.bridge);
			expect(response.status).toBe(200);
			await response.text();
		}
		const facts = async (sessionRef: string, executionId: string) =>
			(await driver.replayEvents(sessionRef, executionId)).filter(
				(event) => event.type === "operation",
			);
		const firstFacts = await facts(first.nativeSessionRef, "execution-codex");
		const secondFacts = await facts(
			second.nativeSessionRef,
			"execution-second",
		);
		expect(firstFacts.map((event) => event.payload.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(secondFacts.map((event) => event.payload.phase)).toEqual([
			"intent",
			"started",
			"completed",
		]);
		expect(firstFacts[0]?.payload.operationRef).not.toBe(
			secondFacts[0]?.payload.operationRef,
		);
		firstProcess.bridge.setTurnStatus("completed");
		expect(
			await driver.getStatus(first.nativeSessionRef, "execution-codex"),
		).toBe("completed");
		const live = await modelRequest(secondProcess.access, secondProcess.bridge);
		expect(live.status).toBe(200);
		await live.text();
		expect(upstreamCalls).toBe(3);
		expect(guard.mock.calls).toHaveLength(3);
	},
);

it.each(["missing", "pending"] as const)(
	"requires current model authorization and drains %s authorization on shutdown",
	async (mode) => {
		class BoundDriver extends CodexRuntimeDriver {
			static openBound(
				options: CodexRuntimeDriverOptions,
				factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
			) {
				return BoundDriver.openWithBridge(options, factory);
			}
		}
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				upstreamCalls++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let process:
			| { bridge: TestCodexBridge; access: CodexModelAccess }
			| undefined;
		const driver = await BoundDriver.openBound(
			{
				...driverOptions(path),
				...(mode === "pending"
					? {
							authorizeExternalAction: async () => {
								entered.resolve();
								await release.promise;
							},
						}
					: {}),
				modelOptions: driverOptions(path).modelOptions.map((option) => ({
					...option,
					endpoint,
					credential: upstreamModelAccess.credential,
				})),
			},
			async (options) => {
				if (!options.modelAccess) throw new Error("missing model access");
				const bridge = new TestCodexBridge();
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(options.modelAccess),
				);
				process = { bridge, access: options.modelAccess };
				return bridge;
			},
		);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		if (!process) throw new Error("missing process");
		const response = modelRequest(process.access, process.bridge).then(
			async (value) => {
				await value.text();
				return value.status;
			},
			() => undefined,
		);
		if (mode === "missing") {
			expect(await response).toBe(502);
			const facts = (
				await driver.replayEvents(submitted.nativeSessionRef, "execution-codex")
			).filter((event) => event.type === "operation");
			expect(facts.map((event) => event.payload.phase)).toEqual([
				"intent",
				"failed",
			]);
			expect(facts.at(-1)?.payload.failureCode).toBe(
				"authorization_unavailable",
			);
		} else {
			await entered.promise;
			let closed = false;
			const closing = driver.close().then(() => {
				closed = true;
			});
			try {
				await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2000 });
			} finally {
				release.resolve();
				await closing;
			}
			const stoppedBytes = await readFile(path, "utf8");
			await response;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(await readFile(path, "utf8")).toBe(stoppedBytes);
		}
		expect(upstreamCalls).toBe(0);
	},
);

it("revokes a native startup failure token before retrying the same Conversation", async () => {
	class StartupDriver extends CodexRuntimeDriver {
		static openBound(
			options: CodexRuntimeDriverOptions,
			factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
		) {
			return StartupDriver.openWithBridge(
				options,
				factory,
			) as Promise<StartupDriver>;
		}
		openNative(key: string) {
			return this.openConversationRpc(key);
		}
	}
	const path = join(await runtimeDirectory(), "driver.json");
	const captured: CodexModelAccess[] = [];
	const bridge = new TestCodexBridge();
	const driver = await StartupDriver.openBound(
		{
			...driverOptions(path),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing access");
			captured.push(options.modelAccess);
			if (captured.length === 1) throw new Error("synthetic startup failure");
			bridge.setConfigReadResult(
				modelAccessConfigReadResult(options.modelAccess),
			);
			return bridge;
		},
	);
	drivers.push(driver);
	const key = "a".repeat(64);
	await expect(driver.openNative(key)).rejects.toMatchObject({
		code: "RUNTIME_CODEX_UNAVAILABLE",
	});
	const failedAccess = captured[0];
	if (!failedAccess) throw new Error("missing failed access");
	const retired = await modelRequest(failedAccess, bridge);
	expect(retired.status).toBe(401);
	await retired.text();
	await driver.openNative(key);
	const current = captured[1];
	if (!current) throw new Error("missing new access");
	expect(current.credential).not.toBe(failedAccess.credential);
	const stale = await modelRequest(failedAccess, bridge);
	expect(stale.status).toBe(401);
	await stale.text();
	const unbound = await modelRequest(current, bridge);
	expect(unbound.status).toBe(403);
	await unbound.text();
});

it("retires a failed native RPC before retrying the same Conversation", async () => {
	class RetryDriver extends CodexRuntimeDriver {
		static openBound(
			options: CodexRuntimeDriverOptions,
			factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
		) {
			return RetryDriver.openWithBridge(
				options,
				factory,
			) as Promise<RetryDriver>;
		}

		openNative(key: string) {
			return this.openConversationRpc(key);
		}
	}

	const path = join(await runtimeDirectory(), "driver.json");
	const first = new TestCodexBridge();
	const second = new TestCodexBridge();
	const bridges = [first, second];
	let opened = 0;
	const driver = await RetryDriver.openBound(
		{
			...driverOptions(path),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing access");
			const bridge = bridges[opened++];
			if (!bridge) throw new Error("unexpected native reopen");
			bridge.setConfigReadResult(
				modelAccessConfigReadResult(options.modelAccess),
			);
			return bridge;
		},
	);
	drivers.push(driver);

	const key = "b".repeat(64);
	await driver.openNative(key);
	await first.close();
	await vi.waitFor(async () => {
		await expect(driver.openNative(key)).resolves.toBeDefined();
	});
	expect(opened).toBe(2);
});

it("revokes model access for every alias when a shared native RPC fails", async () => {
	class AliasDriver extends CodexRuntimeDriver {
		protected override sharesOneNativeTransport() {
			return true;
		}

		static openBound(
			options: CodexRuntimeDriverOptions,
			factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
		) {
			return AliasDriver.openWithBridge(
				options,
				factory,
			) as Promise<AliasDriver>;
		}

		openNative(key: string) {
			return this.openConversationRpc(key);
		}
	}

	const path = join(await runtimeDirectory(), "driver.json");
	const bridge = new TestCodexBridge();
	const accesses: CodexModelAccess[] = [];
	const driver = await AliasDriver.openBound(
		{
			...driverOptions(path),
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
		},
		async (options) => {
			if (!options.modelAccess) throw new Error("missing access");
			accesses.push(options.modelAccess);
			bridge.setConfigReadResult(
				modelAccessConfigReadResult(options.modelAccess),
			);
			return bridge;
		},
	);
	drivers.push(driver);

	await driver.openNative("c".repeat(64));
	await driver.openNative("d".repeat(64));
	const [first, second] = accesses;
	if (!first || !second) throw new Error("missing aliased access");
	await bridge.close();
	await vi.waitFor(async () => {
		expect((await modelRequest(first, bridge)).status).toBe(401);
		expect((await modelRequest(second, bridge)).status).toBe(401);
	});
});

interface StoredRuntimeRequirements {
	schemaVersion: number;
	provenance: Record<string, string | number>;
	artifacts: Record<string, Record<string, string | number>>;
	lane: string;
	barrier?: Record<string, string | number>;
	sessionExecutorBindingDigest?: string;
	sessionExecutorResourceFence?: number;
}

function expectedRuntimeRequirements(): StoredRuntimeRequirements {
	return structuredClone({
		schemaVersion: 1,
		provenance: CODEX_APP_SERVER_V2_PROVENANCE,
		artifacts: codexRelease.artifacts,
		lane: "official-model-only",
	});
}

function retiredRuntimeRequirements(): StoredRuntimeRequirements {
	return {
		...expectedRuntimeRequirements(),
		lane: "private-callback",
		barrier: structuredClone(nativeBarrierManifest),
	};
}

// Retain production's lazy startup and one process per Conversation; only the
// subprocess transport is scripted, so opening a Store is not a native launch.
class RuntimeBindingDriver extends CodexRuntimeDriver {
	static openBound(
		options: CodexRuntimeDriverOptions,
		factory: Parameters<typeof openCodexRuntimeDriverForTest>[1],
	) {
		return RuntimeBindingDriver.openWithBridge(options, factory);
	}
}

describe("Codex verified Session executor", () => {
	async function fixture(overrides: Partial<CodexRuntimeDriverOptions> = {}) {
		executorFilesystem.root = await runtimeDirectory();
		const path = "/workspace/runtime/codex-driver.json";
		const command = submitCommand();
		const binding = createCodexSessionExecutorBindingV1({
			namespace: "runtime",
			podName: "sandbox-session-one",
			sandboxId: "session-one",
			agentId: command.agentId,
			conversationId: command.conversationId,
			sessionGeneration: command.sessionGeneration,
			resourceFence: 1,
			imageDigest: `ghcr.io/example/runtime@sha256:${"a".repeat(64)}`,
		});
		const listeners = new Set<() => void>();
		let failed = false;
		const admission: CodexSessionExecutorAdmissionV1 = {
			binding,
			epoch: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
			assertCurrent: vi.fn(async () => {
				if (failed) throw new Error("synthetic executor failure");
			}),
			onFailure(listener) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			close: async () => {},
		};
		const bridge = new TestCodexBridge();
		const open = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
			if (!launch.modelAccess) throw new Error("missing model access");
			bridge.setConfigReadResult(
				applyOfficialLaneConfig(
					modelAccessConfigReadResult(launch.modelAccess) as {
						config: Record<string, unknown>;
						origins: Record<string, unknown>;
					},
				),
			);
			return bridge;
		});
		const options: CodexRuntimeDriverOptions = {
			...driverOptions(path),
			isolationMode: "session-executor",
			sessionExecutor: admission,
			nativeLane: "official-model-only",
			modelOptions: driverOptions(path).modelOptions.map((option) => ({
				...option,
				...upstreamModelAccess,
			})),
			authorizeExternalAction: async () => ({ revalidate: () => {} }),
			...overrides,
		};
		return {
			path,
			admission,
			bridge,
			open,
			options,
			async start(override: Partial<CodexRuntimeDriverOptions> = {}) {
				const driver = await RuntimeBindingDriver.openBound(
					{ ...options, ...override },
					open,
				);
				drivers.push(driver);
				return driver;
			},
			poison() {
				failed = true;
				for (const listener of listeners) listener();
			},
		};
	}

	function replacementAdmission(
		previous: CodexSessionExecutorAdmissionV1,
		overrides: Partial<CodexSessionExecutorAdmissionV1["binding"]> = {},
	): CodexSessionExecutorAdmissionV1 {
		return {
			...previous,
			binding: createCodexSessionExecutorBindingV1({
				...previous.binding,
				resourceFence: previous.binding.resourceFence + 1,
				imageDigest: `ghcr.io/example/runtime@sha256:${"b".repeat(64)}`,
				...overrides,
			}),
			epoch: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
		};
	}

	async function settledFixture(
		archived = false,
		initialFence = 1,
		initialGeneration = 1,
	) {
		const f = await fixture();
		const admission =
			initialFence === 1 && initialGeneration === 1
				? f.admission
				: replacementAdmission(f.admission, {
						resourceFence: initialFence,
						sessionGeneration: initialGeneration,
					});
		await initializeCodexSessionExecutorWorkspaceV1(admission.binding);
		const driver = await f.start({ sessionExecutor: admission });
		const accepted = await driver.execute(
			submitCommandV2({ sessionGeneration: initialGeneration }),
		);
		f.bridge.setTurnStatus("completed");
		expect(
			await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
		).toBe("completed");
		const events = await driver.replayEvents(
			accepted.nativeSessionRef,
			"execution-codex",
		);
		if (archived) {
			const cursor = events.at(-1)?.cursor;
			if (!cursor) throw new Error("missing completed cursor");
			await driver.acknowledgeEvents(
				accepted.nativeSessionRef,
				"execution-codex",
				cursor,
			);
		}
		await driver.close();
		return { ...f, accepted, admission, events };
	}

	it("holds a native cancelled terminal until the original executor proves drain", async () => {
		const f = await fixture();
		await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);
		let runnerProved = false;
		let confirmed = false;
		const sealStop = vi.fn(async () => {});
		const reportTerminal = vi.fn();
		const bindNativeTurn = vi.fn(async () => {});
		const driver = await f.start({
			sessionExecutor: {
				...f.admission,
				drain: {
					async arm() {},
					bindNativeTurn,
					endpoint: () => "ws://127.0.0.1:8068/native/synthetic",
					sealStop,
					reportTerminal,
					async confirm() {
						confirmed = runnerProved;
						return confirmed;
					},
					proven: () => confirmed,
				},
			},
		});
		const original = await driver.execute(submitCommandV2());
		expect(bindNativeTurn).toHaveBeenCalledWith(
			"execution-codex",
			expect.any(String),
		);
		const stop = stopCommand(original.nativeSessionRef);
		f.bridge.setTurnStatus("interrupted");
		const authorization = {
			executorStopAuthorization: { fence: 3, expiresAt: Date.now() + 10_000 },
		};
		const pending = await driver.execute(stop, authorization);
		expect(pending.result.outcome).toBe("unknown");
		expect(sealStop).toHaveBeenCalledWith(
			"execution-codex",
			stop.operationId,
			3,
			authorization.executorStopAuthorization.expiresAt,
		);
		expect(
			(
				await driver.replayEvents(original.nativeSessionRef, "execution-codex")
			).some((event) => event.type === "completed"),
		).toBe(false);
		expect(reportTerminal).not.toHaveBeenCalled();
		runnerProved = true;
		expect(await driver.lookupOperation(stop, authorization)).toMatchObject({
			state: "found",
			record: { result: { outcome: "accepted", status: "cancelled" } },
		});
		const terminal = (
			await driver.replayEvents(original.nativeSessionRef, "execution-codex")
		).at(-1);
		expect(terminal).toMatchObject({
			type: "completed",
			payload: { status: "cancelled" },
		});
		expect(reportTerminal).toHaveBeenCalledWith(
			"execution-codex",
			terminal?.occurredAt,
		);
	});

	it.each([
		"late-confirmation",
		"concurrent-launches",
		"repeated-stop",
		"other-execution",
		"stale-stop-fence",
		"disconnect",
		"replacement-generation",
	])(
		"keeps tool launch count stable across unresolved drain recovery: %s",
		async (scenario) => {
			const f = await fixture();
			await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);
			const executor = await executorDriverDrainFixture(f.admission.binding);
			const admission = executor.admission();
			const drain = admission.drain;
			if (!drain) throw Error("missing drain");
			const reportTerminal = vi.fn(drain.reportTerminal?.bind(drain));
			const guarded = {
				...admission,
				close: async () => {},
				drain: { ...drain, reportTerminal },
			};
			let driver = await f.start({ sessionExecutor: guarded });
			try {
				const original = await driver.execute(submitCommandV2());
				if (scenario === "concurrent-launches")
					await Promise.all([
						executor.launch("tool-a"),
						executor.launch("tool-b"),
					]);
				else await executor.launch("tool-a");
				const launches = executor.toolStart.mock.calls.filter(
					([method]) => method === "process/start",
				).length;
				expect(launches).toBe(scenario === "concurrent-launches" ? 2 : 1);
				const stop = stopCommand(original.nativeSessionRef);
				const auth = {
					executorStopAuthorization: {
						fence: 3,
						expiresAt: Date.now() + 20000,
					},
				};
				f.bridge.setTurnStatus("interrupted");
				expect((await driver.execute(stop, auth)).result.outcome).toBe(
					"unknown",
				);
				const readJournal = async () => {
					const files = await readdir(
						join(executor.directory, "executor-drain"),
					);
					if (!files[0]) throw Error("missing original drain journal");
					return JSON.parse(
						await readFile(
							join(executor.directory, "executor-drain", files[0]),
							"utf8",
						),
					);
				};
				const before = await readJournal();
				const originalState = JSON.parse(
					await readFile(f.path, "utf8"),
				) as StoredCodexDriverState;
				const originalExecution =
					originalState.sessions[original.nativeSessionRef]?.executions?.[
						"execution-codex"
					];
				const originalJournal = Object.values(
					originalState.sessions[original.nativeSessionRef]?.journals ?? {},
				).find((j) => j.nativeTurnId === originalExecution?.nativeTurnId);
				expect(originalExecution?.nativeTurnId).toBeTypeOf("string");
				expect(originalJournal).toBeDefined();
				expect(before.confirmed).toBe(false);
				expect(before.attempts).toHaveLength(launches);
				if (scenario === "repeated-stop")
					expect((await driver.execute(stop, auth)).result.outcome).toBe(
						"unknown",
					);
				if (scenario === "other-execution") {
					await executor.foreignCompletion();
					expect(await drain.confirm("execution-codex")).toBe(false);
				}
				if (scenario === "stale-stop-fence")
					await expect(
						drain.sealStop(
							"execution-codex",
							stop.operationId,
							2,
							auth.executorStopAuthorization.expiresAt,
						),
					).rejects.toThrow();
				if (scenario === "disconnect") executor.disconnect();
				if (scenario === "replacement-generation")
					await expect(
						f.start({
							sessionExecutor: replacementAdmission(guarded, {
								sessionGeneration: 2,
							}),
						}),
					).rejects.toThrow();
				const assertPending = async () => {
					expect(
						(
							await driver.replayEvents(
								original.nativeSessionRef,
								"execution-codex",
							)
						).some((e) => e.type === "completed"),
					).toBe(false);
					expect(reportTerminal).not.toHaveBeenCalled();
					await expect(
						driver.execute(
							submitCommandV2({
								nativeSessionRef: original.nativeSessionRef,
								operationId: "next",
								executionId: "execution-next",
								turnId: "turn-next",
							}),
						),
					).rejects.toThrow();
					expect(await driver.lookupOperation(stop, auth)).toMatchObject({
						state: "unknown",
					});
					const after = await readJournal();
					const state = JSON.parse(
						await readFile(f.path, "utf8"),
					) as StoredCodexDriverState;
					expect(
						state.sessions[original.nativeSessionRef]?.executions?.[
							"execution-codex"
						],
					).toMatchObject({ nativeTurnId: originalExecution?.nativeTurnId });
					const journal = Object.values(
						state.sessions[original.nativeSessionRef]?.journals ?? {},
					).find((j) => j.nativeTurnId === originalExecution?.nativeTurnId);
					expect(journal?.events).toEqual(
						expect.arrayContaining(originalJournal?.events ?? []),
					);
					expect(after.scope).toEqual(before.scope);
					expect(after.attempts).toEqual(before.attempts);
					expect(after.confirmed).toBe(false);
					expect(
						executor.toolStart.mock.calls.filter(
							([method]) => method === "process/start",
						),
					).toHaveLength(launches);
				};
				await assertPending();
				await driver.close();
				const fresh = new TestCodexBridge(f.bridge.nativeThreadId);
				fresh.setTurnStatus("interrupted");
				f.open.mockImplementation(async (launch) => {
					if (!launch.modelAccess) throw Error("missing model access");
					fresh.setConfigReadResult(
						applyOfficialLaneConfig(
							modelAccessConfigReadResult(launch.modelAccess) as {
								config: Record<string, unknown>;
								origins: Record<string, unknown>;
							},
						),
					);
					return fresh;
				});
				driver = await f.start({ sessionExecutor: guarded });
				await assertPending();
				executor.prove();
				expect(await driver.lookupOperation(stop, auth)).toMatchObject({
					state: "found",
					record: { result: { outcome: "accepted", status: "cancelled" } },
				});
				expect(
					executor.toolStart.mock.calls.filter(
						([method]) => method === "process/start",
					),
				).toHaveLength(launches);
			} finally {
				await driver.close();
				await executor.close();
			}
		},
	);

	async function failedModelFixture(archived = false) {
		let upstreamCalls = 0;
		const endpoint = await listen(
			createServer((request) => {
				upstreamCalls++;
				request.socket.destroy();
			}),
		);
		const authorizedExecutions: string[] = [];
		const f = await fixture({
			modelOptions: [
				{
					modelOptionId: "model-option-primary",
					model: "gpt-5.3-codex",
					reasoningLevels: ["high"],
					endpoint,
					authentication: "bearer",
				},
			],
			authorizeExternalAction: async (action) => {
				authorizedExecutions.push(action.executionId);
				return {
					relayKey: "synthetic-terminal-model-key",
					revalidate: () => {},
				};
			},
		});
		await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);
		const original = await f.start();
		const accepted = await original.execute(submitCommandV2());
		const access = f.open.mock.calls[0]?.[0].modelAccess;
		if (!access) throw new Error("missing model transport");
		const response = await modelRequest(access, f.bridge);
		expect(response.status).toBe(502);
		await response.text();
		f.bridge.setTurnStatus("failed");
		expect(
			await original.getStatus(accepted.nativeSessionRef, "execution-codex"),
		).toBe("failed");
		const events = await original.replayEvents(
			accepted.nativeSessionRef,
			"execution-codex",
		);
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "operation",
				payload: expect.objectContaining({
					kind: "model",
					phase: "unknown",
					failureCode: "dependency_unavailable",
				}),
			}),
		);
		if (archived) {
			const cursor = events.at(-1)?.cursor;
			if (!cursor) throw new Error("missing failed cursor");
			await original.acknowledgeEvents(
				accepted.nativeSessionRef,
				"execution-codex",
				cursor,
			);
		}
		await original.close();
		const before = JSON.parse(
			await readFile(f.path, "utf8"),
		) as StoredCodexDriverState;
		const archiveBytes = new Map<string, string>();
		if (archived)
			for (const name of await readdir(codexJournalArchiveRoot(f.path))) {
				const path = join(codexJournalArchiveRoot(f.path), name);
				archiveBytes.set(path, await readFile(path, "utf8"));
			}
		return {
			...f,
			accepted,
			events,
			before,
			archiveBytes,
			authorizedExecutions,
			upstreamCalls: () => upstreamCalls,
		};
	}

	it.each([false, true])(
		"rebinds after a sealed failed model attempt without replaying it (archived=%s)",
		async (archived) => {
			const f = await failedModelFixture(archived);
			const { accepted, events, before, authorizedExecutions } = f;
			const next = replacementAdmission(f.admission);
			const bridge = new TestCodexBridge(
				f.bridge.nativeThreadId,
				"replacement-native-turn",
			);
			const factory = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
				if (!launch.modelAccess) throw new Error("missing model access");
				bridge.setConfigReadResult(
					applyOfficialLaneConfig(
						modelAccessConfigReadResult(launch.modelAccess) as {
							config: Record<string, unknown>;
							origins: Record<string, unknown>;
						},
					),
				);
				return bridge;
			});
			const driver = await RuntimeBindingDriver.openBound(
				{ ...f.options, sessionExecutor: next },
				factory,
			).finally(() => {
				expect(factory).not.toHaveBeenCalled();
			});
			drivers.push(driver);
			await expect(driver.getCapabilities()).resolves.toMatchObject({
				modelSelection: true,
			});
			expect(factory).not.toHaveBeenCalled();
			expect(
				await driver.replayEvents(accepted.nativeSessionRef, "execution-codex"),
			).toEqual(events);
			const after = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			expect(after.operations).toEqual(before.operations);
			expect(after.sessions[accepted.nativeSessionRef]?.executions).toEqual(
				before.sessions[accepted.nativeSessionRef]?.executions,
			);
			expect(after.sessions[accepted.nativeSessionRef]?.journals).toEqual(
				before.sessions[accepted.nativeSessionRef]?.journals,
			);
			expect(
				after.sessions[accepted.nativeSessionRef]?.archivedJournals,
			).toEqual(before.sessions[accepted.nativeSessionRef]?.archivedJournals);
			for (const [path, bytes] of f.archiveBytes)
				expect(await readFile(path, "utf8")).toBe(bytes);
			await expect(
				driver.execute(
					submitCommandV2({
						nativeSessionRef: accepted.nativeSessionRef,
						operationId: "replacement-execution",
						executionId: "replacement-execution",
						turnId: "replacement-turn",
					}),
				),
			).resolves.toMatchObject({
				nativeSessionRef: accepted.nativeSessionRef,
				result: { outcome: "accepted" },
			});
			expect(f.upstreamCalls()).toBe(1);
			expect(authorizedExecutions).toEqual(["execution-codex"]);
			expect(
				bridge.requests.filter((request) => request.method === "thread/resume"),
			).toHaveLength(1);
			expect(
				bridge.requests.some((request) => request.method === "thread/start"),
			).toBe(false);
		},
	);

	it.each([
		"unsealed model",
		"unconfirmed native failure",
		"unknown tool",
		"admission pending",
		"admission recovery pending",
		"prepared submit",
		"unsettled result publication",
	] as const)("keeps failed model history fenced with %s", async (guard) => {
		const f = await failedModelFixture();
		const state = f.before;
		const session = state.sessions[f.accepted.nativeSessionRef];
		const journal = Object.values(session?.journals ?? {})[0];
		const operation = Object.values(state.operations)[0];
		if (!session || !journal || !operation?.record?.result)
			throw new Error("missing failed model history");
		if (guard === "unsealed model") delete journal.externalActionsBlocked;
		else if (guard === "unconfirmed native failure")
			delete journal.nativeCompletionStatus;
		else if (guard === "admission pending") operation.admissionPending = true;
		else if (guard === "admission recovery pending")
			operation.admissionRecoveryPending = true;
		else if (guard === "prepared submit") {
			const key = Object.keys(state.operations)[0];
			if (!key) throw new Error("missing original operation key");
			const identity = JSON.parse(key);
			identity[4] = "prepared-replacement-submit";
			const prepared = { ...operation, state: "prepared" };
			delete prepared.record;
			state.operations[JSON.stringify(identity)] = prepared;
		} else if (guard === "unsettled result publication")
			journal.resultPublication = { schemaVersion: 1, entries: [] };
		else {
			const terminal = journal.events.pop();
			if (!terminal) throw new Error("missing failed completion");
			for (const phase of ["intent", "unknown"] as const) {
				const sequence = journal.events.length + 1;
				journal.events.push({
					type: "operation",
					cursor: `codex-cursor-${sequence}`,
					adapterEventKey: `codex-event-${sequence}`,
					occurredAt: new Date().toISOString(),
					payload: {
						kind: "tool",
						toolId: "connection.synthetic",
						operationRef: "unknown-tool-operation",
						attemptRef: "unknown-tool-attempt",
						phase,
					},
				});
			}
			const sequence = journal.events.length + 1;
			journal.events.push({
				...terminal,
				cursor: `codex-cursor-${sequence}`,
				adapterEventKey: `codex-event-${sequence}`,
			});
			session.eventSequence = journal.events.length;
		}
		await writeFile(f.path, `${JSON.stringify(state)}\n`);
		const before = await readFile(f.path, "utf8");
		f.open.mockClear();
		await expect(
			f.start({ sessionExecutor: replacementAdmission(f.admission) }),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(f.open).not.toHaveBeenCalled();
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(f.upstreamCalls()).toBe(1);
	});

	it.each([false, true])(
		"durably rebinds only the boundary for a quiescent Session under a higher trusted Worker fence (archived=%s)",
		async (archived) => {
			const f = await settledFixture(archived);
			const before = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const next = replacementAdmission(f.admission);
			const bridge = new TestCodexBridge(
				f.bridge.nativeThreadId,
				"replacement-native-turn",
			);
			const factory = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
				if (!launch.modelAccess) throw new Error("missing model access");
				bridge.setConfigReadResult(
					applyOfficialLaneConfig(
						modelAccessConfigReadResult(launch.modelAccess) as {
							config: Record<string, unknown>;
							origins: Record<string, unknown>;
						},
					),
				);
				return bridge;
			});
			const driver = await RuntimeBindingDriver.openBound(
				{ ...f.options, sessionExecutor: next },
				factory,
			);
			drivers.push(driver);
			expect(factory).not.toHaveBeenCalled();
			const after = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const requirements =
				before.sessions[f.accepted.nativeSessionRef]?.requiredRuntime;
			if (!requirements) throw new Error("missing original requirements");
			requirements.sessionExecutorBindingDigest =
				codexSessionExecutorBindingDigestV1(next.binding);
			requirements.sessionExecutorResourceFence = 2;
			expect(after).toEqual(before);
			expect(
				await driver.replayEvents(
					f.accepted.nativeSessionRef,
					"execution-codex",
				),
			).toEqual(f.events);
			await expect(
				driver.execute(
					submitCommandV2({
						nativeSessionRef: f.accepted.nativeSessionRef,
						operationId: "replacement-execution",
						executionId: "replacement-execution",
						turnId: "replacement-turn",
					}),
				),
			).resolves.toMatchObject({
				nativeSessionRef: f.accepted.nativeSessionRef,
				result: { outcome: "accepted" },
			});
			expect(
				bridge.requests.filter((request) => request.method === "thread/resume"),
			).toHaveLength(1);
			expect(
				bridge.requests.some((request) => request.method === "thread/start"),
			).toBe(false);
		},
	);

	it.each([
		["same fence", { resourceFence: 2 }],
		["lower fence", { resourceFence: 1 }],
		["foreign Agent", { agentId: "foreign-agent" }],
		["foreign Conversation", { conversationId: "foreign-conversation" }],
	] as const)(
		"rejects a replacement with %s before opening native transport",
		async (_name, override) => {
			const f = await settledFixture(false, 2);
			const next = replacementAdmission(f.admission, {
				imageDigest: `ghcr.io/example/runtime@sha256:${"c".repeat(64)}`,
				...override,
			});
			const before = await readFile(f.path, "utf8");
			f.open.mockClear();
			await expect(f.start({ sessionExecutor: next })).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(f.open).not.toHaveBeenCalled();
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it("retains a settled older executor generation as unchanged history while opening a new native Session", async () => {
		const f = await settledFixture(true);
		const before = await readFile(f.path, "utf8");
		const next = replacementAdmission(f.admission, { sessionGeneration: 2 });
		const oldWorkspace = join(
			f.admission.binding.workspaceRoot,
			"retained-marker",
		);
		const oldHome = join(
			dirname(f.admission.binding.workspaceRoot),
			"home",
			"retained-marker",
		);
		await writeFile(oldWorkspace, "original workspace", { mode: 0o600 });
		await writeFile(oldHome, "original native home", { mode: 0o600 });
		await initializeCodexSessionExecutorWorkspaceV1(next.binding);
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(await readFile(oldWorkspace, "utf8")).toBe("original workspace");
		expect(await readFile(oldHome, "utf8")).toBe("original native home");
		const admitted = await CodexRuntimeDriver.open({
			...f.options,
			sessionExecutor: next,
		});
		drivers.push(admitted);
		await expect(admitted.getCapabilities()).resolves.toMatchObject({
			modelSelection: true,
		});
		await admitted.close();
		const bridge = new TestCodexBridge(
			"generation-2-thread",
			"generation-2-turn",
		);
		const factory = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
			if (!launch.modelAccess) throw new Error("missing model access");
			bridge.setConfigReadResult(
				applyOfficialLaneConfig(
					modelAccessConfigReadResult(launch.modelAccess) as {
						config: Record<string, unknown>;
						origins: Record<string, unknown>;
					},
				),
			);
			return bridge;
		});
		const driver = await RuntimeBindingDriver.openBound(
			{ ...f.options, sessionExecutor: next },
			factory,
		);
		drivers.push(driver);
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(factory).not.toHaveBeenCalled();
		await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		const accepted = await driver.execute(
			submitCommandV2({
				sessionGeneration: 2,
				operationId: "new-generation",
				executionId: "new-generation",
				turnId: "new-generation",
			}),
		);
		expect(accepted.nativeSessionRef).not.toBe(f.accepted.nativeSessionRef);
		expect(
			bridge.requests.some((request) => request.method === "thread/resume"),
		).toBe(false);
		const after = JSON.parse(
			await readFile(f.path, "utf8"),
		) as StoredCodexDriverState;
		const saved = JSON.parse(before) as StoredCodexDriverState;
		expect(after.sessions[f.accepted.nativeSessionRef]).toEqual(
			saved.sessions[f.accepted.nativeSessionRef],
		);
		for (const [key, operation] of Object.entries(saved.operations))
			expect(after.operations[key]).toEqual(operation);
	});

	it("privatizes a retained legacy runtime directory without changing the original Session", async () => {
		const f = await settledFixture();
		if (!executorFilesystem.root) throw new Error("missing workspace root");
		const runtime = join(executorFilesystem.root, "runtime");
		const marker = join(f.admission.binding.workspaceRoot, "retained-marker");
		await writeFile(marker, "original workspace", { mode: 0o600 });
		const before = await readFile(f.path, "utf8");
		await chmod(runtime, 0o755);
		expect((await lstat(runtime)).mode & 0o777).toBe(0o755);

		await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);

		expect((await lstat(runtime)).mode & 0o777).toBe(0o700);
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(await readFile(marker, "utf8")).toBe("original workspace");
	});

	it("initializes a new generation from a retained legacy runtime directory", async () => {
		const f = await settledFixture(true);
		if (!executorFilesystem.root) throw new Error("missing workspace root");
		const runtime = join(executorFilesystem.root, "runtime");
		const before = await readFile(f.path, "utf8");
		const next = replacementAdmission(f.admission, { sessionGeneration: 2 });
		await chmod(runtime, 0o755);

		await initializeCodexSessionExecutorWorkspaceV1(next.binding);

		expect((await lstat(runtime)).mode & 0o777).toBe(0o700);
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect((await lstat(next.binding.workspaceRoot)).isDirectory()).toBe(true);
	});

	it.each([0o750, 0o770, 0o777, 0o1755])(
		"does not migrate an unrecognized runtime directory mode %o",
		async (mode) => {
			const f = await settledFixture();
			if (!executorFilesystem.root) throw new Error("missing workspace root");
			const runtime = join(executorFilesystem.root, "runtime");
			const before = await readFile(f.path, "utf8");
			await chmod(runtime, mode);

			await expect(
				initializeCodexSessionExecutorWorkspaceV1(f.admission.binding),
			).rejects.toThrow("CODEX_SESSION_EXECUTOR_INVALID");

			expect((await lstat(runtime)).mode & 0o7777).toBe(mode);
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it("does not migrate a legacy runtime directory owned by another user", async () => {
		const f = await settledFixture();
		if (!executorFilesystem.root || !process.getuid)
			throw new Error("missing workspace ownership");
		const runtime = join(executorFilesystem.root, "runtime");
		const before = await readFile(f.path, "utf8");
		await chmod(runtime, 0o755);
		const uid = vi
			.spyOn(process, "getuid")
			.mockReturnValue(process.getuid() + 1);
		try {
			await expect(
				initializeCodexSessionExecutorWorkspaceV1(f.admission.binding),
			).rejects.toThrow("CODEX_SESSION_EXECUTOR_INVALID");
		} finally {
			uid.mockRestore();
		}
		expect((await lstat(runtime)).mode & 0o777).toBe(0o755);
		expect(await readFile(f.path, "utf8")).toBe(before);
	});

	it.each([
		"lost mapping",
		"foreign Session",
		"empty mapping",
		"missing workspace",
	] as const)(
		"does not change legacy permissions when rejecting %s",
		async (failure) => {
			const f = await settledFixture();
			if (!executorFilesystem.root) throw new Error("missing workspace root");
			const runtime = join(executorFilesystem.root, "runtime");
			await chmod(runtime, 0o755);
			if (failure === "lost mapping") await rm(f.path);
			else if (failure === "missing workspace")
				await rm(f.admission.binding.workspaceRoot, {
					recursive: true,
					force: true,
				});
			else {
				const saved = JSON.parse(
					await readFile(f.path, "utf8"),
				) as StoredCodexDriverState;
				const session = saved.sessions[f.accepted.nativeSessionRef];
				if (!session) throw new Error("missing retained Session");
				if (failure === "empty mapping") saved.sessions = {};
				else Object.assign(session, { agentId: "foreign-agent" });
				await writeFile(f.path, `${JSON.stringify(saved)}\n`);
			}

			await expect(
				initializeCodexSessionExecutorWorkspaceV1(f.admission.binding),
			).rejects.toThrow();
			expect((await lstat(runtime)).mode & 0o777).toBe(0o755);
			if (failure === "lost mapping")
				await expect(lstat(f.path)).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it.each(["workspace", "home", "retained parent"] as const)(
		"does not recreate a missing %s for retained executor storage",
		async (missing) => {
			const f = await settledFixture();
			const next =
				missing === "retained parent"
					? replacementAdmission(f.admission, { sessionGeneration: 2 })
					: f.admission;
			const path =
				missing === "retained parent"
					? join(`${f.path}.native`, "conversations")
					: missing === "home"
						? join(dirname(f.admission.binding.workspaceRoot), "home")
						: f.admission.binding.workspaceRoot;
			const before = await readFile(f.path, "utf8");
			await rm(path, { recursive: true, force: true });
			await expect(
				initializeCodexSessionExecutorWorkspaceV1(next.binding),
			).rejects.toThrow();
			await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it.each([
		["foreign Agent", { agentId: "foreign-agent" }],
		["foreign Conversation", { conversationId: "foreign-conversation" }],
		["current generation", { sessionGeneration: 2 }],
		["future generation", { sessionGeneration: 3 }],
		["invalid generation", { sessionGeneration: 0 }],
	] as const)(
		"does not initialize a new generation from retained %s metadata",
		async (_name, change) => {
			const f = await settledFixture();
			const saved = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const session = saved.sessions[f.accepted.nativeSessionRef];
			if (!session) throw new Error("missing retained Session");
			Object.assign(session, change);
			const before = `${JSON.stringify(saved)}\n`;
			await writeFile(f.path, before);
			const next = replacementAdmission(f.admission, { sessionGeneration: 2 });
			await expect(
				initializeCodexSessionExecutorWorkspaceV1(next.binding),
			).rejects.toThrow();
			await expect(
				lstat(dirname(next.binding.workspaceRoot)),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it("rejects a new generation's symlink without modifying retained history", async () => {
		const f = await settledFixture();
		const before = await readFile(f.path, "utf8");
		const next = replacementAdmission(f.admission, { sessionGeneration: 2 });
		await symlink(
			dirname(f.admission.binding.workspaceRoot),
			dirname(next.binding.workspaceRoot),
		);
		await expect(
			initializeCodexSessionExecutorWorkspaceV1(next.binding),
		).rejects.toThrow();
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(
			(await lstat(dirname(next.binding.workspaceRoot))).isSymbolicLink(),
		).toBe(true);
	});

	it("rejects restoring an earlier generation over newer saved executor work", async () => {
		const f = await settledFixture(false, 1, 2);
		const before = await readFile(f.path, "utf8");
		f.open.mockClear();
		await expect(
			f.start({
				sessionExecutor: replacementAdmission(f.admission, {
					sessionGeneration: 1,
				}),
			}),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(f.open).not.toHaveBeenCalled();
		expect(await readFile(f.path, "utf8")).toBe(before);
	});

	it.each([1, 2])(
		"holds an active original Execution instead of accepting replacement generation %s",
		async (generation) => {
			const f = await fixture();
			const driver = await f.start();
			await driver.execute(submitCommandV2());
			await driver.close();
			const before = await readFile(f.path, "utf8");
			f.open.mockClear();
			await expect(
				f.start({
					sessionExecutor: replacementAdmission(f.admission, {
						sessionGeneration: generation,
					}),
				}),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(f.open).not.toHaveBeenCalled();
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it.each([
		"hot unknown model",
		"archived unknown model",
		"held completed MCP",
	])("holds %s even with a completed original Turn", async (scenario) => {
		const archived = scenario === "archived unknown model";
		const held = scenario === "held completed MCP";
		const f = await settledFixture();
		const state = JSON.parse(
			await readFile(f.path, "utf8"),
		) as StoredCodexDriverState;
		const session = state.sessions[f.accepted.nativeSessionRef];
		const journal = Object.values(session?.journals ?? {})[0];
		const terminal = journal?.events.pop();
		if (!session || !journal?.nativeTurnId || !terminal || !session.journals)
			throw new Error("missing completed journal");
		const fact: RuntimeOperationFactV2 = held
			? {
					kind: "tool",
					toolId: "connection.synthetic",
					operationRef: "held-tool-operation",
					attemptRef: "held-tool-attempt",
					phase: "intent",
				}
			: {
					kind: "model",
					operationRef: "unknown-model-operation",
					attemptRef: "unknown-model-attempt",
					phase: "intent",
					model: {
						configVersion: f.options.configVersion,
						modelOptionId: "model-option-primary",
						modelId: "gpt-5.3-codex",
						reasoningLevel: "high",
					},
				};
		for (const phase of held
			? (["intent", "started", "completed"] as const)
			: (["intent", "unknown"] as const)) {
			const sequence = journal.events.length + 1;
			journal.events.push({
				type: "operation",
				cursor: `codex-cursor-${sequence}`,
				adapterEventKey: `codex-event-${sequence}`,
				occurredAt: new Date().toISOString(),
				payload: { ...fact, phase },
			});
		}
		const sequence = journal.events.length + 1;
		journal.events.push({
			...terminal,
			cursor: `codex-cursor-${sequence}`,
			adapterEventKey: `codex-event-${sequence}`,
		});
		session.eventSequence = journal.events.length;
		if (held)
			journal.standardMcpCalls = {
				[standardMcpDigest([
					f.bridge.nativeThreadId,
					journal.nativeTurnId,
					"held-call",
				])]: {
					threadId: f.bridge.nativeThreadId,
					turnId: journal.nativeTurnId,
					callId: "held-call",
					toolAlias: "synthetic",
					fingerprint: "a".repeat(64),
					operationRef: fact.operationRef,
					attemptRef: fact.attemptRef,
					phase: "completed",
					held: true,
				},
			};
		if (archived) {
			const bytes = JSON.stringify(journal);
			await writeCodexJournalArchive(
				codexJournalArchiveRoot(f.path),
				f.accepted.nativeSessionRef,
				journal.nativeTurnId,
				bytes,
			);
			session.archivedJournals = {
				[journal.nativeTurnId]: {
					sha256: codexJournalDigest(bytes),
					bytes: Buffer.byteLength(bytes),
					eventCount: journal.events.length,
					firstSequence: 1,
					lastSequence: journal.events.length,
					completedStatus: "completed",
				},
			};
			delete session.journals[journal.nativeTurnId];
		}
		await writeFile(f.path, `${JSON.stringify(state)}\n`);
		const before = await readFile(f.path, "utf8");
		for (const generation of [1, 2]) {
			f.open.mockClear();
			await expect(
				f.start({
					sessionExecutor: replacementAdmission(f.admission, {
						sessionGeneration: generation,
					}),
				}),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(f.open).not.toHaveBeenCalled();
			expect(await readFile(f.path, "utf8")).toBe(before);
		}
	});

	it.each([
		"sessionExecutorBindingDigest",
		"sessionExecutorResourceFence",
	] as const)(
		"rejects an incomplete persisted executor pair missing %s",
		async (field) => {
			const f = await settledFixture();
			const state = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const requirements =
				state.sessions[f.accepted.nativeSessionRef]?.requiredRuntime;
			if (!requirements) throw new Error("missing requirements");
			delete requirements[field];
			await writeFile(f.path, `${JSON.stringify(state)}\n`);
			const before = await readFile(f.path, "utf8");
			f.open.mockClear();
			await expect(
				f.start({ sessionExecutor: replacementAdmission(f.admission) }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_STATE_INVALID" });
			expect(f.open).not.toHaveBeenCalled();
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it.each([
		"prepared",
		"acceptance uncertain",
		"admission pending",
		"admission recovery pending",
		"file publication",
		"Connection recovery",
		"different native release",
	])(
		"holds the original Session with %s instead of adopting a new executor",
		async (pending) => {
			const f = await settledFixture();
			const state = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const session = state.sessions[f.accepted.nativeSessionRef];
			const [key, operation] = Object.entries(state.operations)[0] ?? [];
			const journal = Object.values(session?.journals ?? {})[0];
			if (!session || !key || !operation || !journal)
				throw new Error("missing original state");
			if (pending === "prepared" || pending === "acceptance uncertain") {
				const identity = JSON.parse(key) as string[];
				identity[4] = "pending-operation";
				const preparedKey = JSON.stringify(identity);
				state.operations[preparedKey] = {
					...operation,
					state: "prepared",
					record: undefined,
				};
				if (pending === "acceptance uncertain")
					session.acceptanceUncertainOperationKey = preparedKey;
			} else if (pending === "admission pending")
				operation.admissionPending = true;
			else if (pending === "admission recovery pending")
				operation.admissionRecoveryPending = true;
			else if (pending === "file publication")
				journal.resultPublication = { schemaVersion: 1, entries: [] };
			else if (pending === "Connection recovery")
				journal.connectionRecoveryCursor = "pending-recovery";
			else {
				if (!session.requiredRuntime)
					throw new Error("missing runtime requirements");
				session.requiredRuntime.provenance.codexVersion = "0.0.0";
			}
			await writeFile(f.path, `${JSON.stringify(state)}\n`);
			const before = await readFile(f.path, "utf8");
			f.open.mockClear();
			await expect(
				f.start({ sessionExecutor: replacementAdmission(f.admission) }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(f.open).not.toHaveBeenCalled();
			expect(await readFile(f.path, "utf8")).toBe(before);
		},
	);

	it("accepts only a callable deployment transport observer at the public Session executor startup boundary", async () => {
		const f = await fixture({ observeModelTransportFailure: () => {} });
		await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);
		const driver = await CodexRuntimeDriver.open(f.options);
		drivers.push(driver);
		expect(await driver.getCapabilities()).toMatchObject({
			modelSelection: true,
		});
		await driver.close();
		for (const extra of [
			{ execServerUrl: "ws://127.0.0.1:9999" },
			{ observeModelTransportFailure: "not-a-callback" },
		]) {
			await expect(
				CodexRuntimeDriver.open({
					...f.options,
					...extra,
				} as CodexRuntimeDriverOptions),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_CONFIGURATION_INVALID" });
		}
	});

	it("initializes a fresh executor workspace before the public Driver open without accepting a lost mapping", async () => {
		const f = await fixture();
		await initializeCodexSessionExecutorWorkspaceV1(f.admission.binding);
		const driver = await CodexRuntimeDriver.open(f.options);
		drivers.push(driver);
		expect(await driver.getCapabilities()).toMatchObject({
			modelSelection: true,
		});
		await driver.close();
		await rm(f.path);
		await expect(
			initializeCodexSessionExecutorWorkspaceV1(f.admission.binding),
		).rejects.toThrow();
		await expect(CodexRuntimeDriver.open(f.options)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_STATE_INVALID",
		});
	});

	it("keeps readiness read-only and places externalSandbox only on the verified model Turn", async () => {
		const f = await fixture();
		const driver = await f.start();
		const before = await readFile(f.path, "utf8");
		expect(
			await driver.probeReadiness(new AbortController().signal),
		).toMatchObject({ modelSelection: true });
		expect(f.open).not.toHaveBeenCalled();
		expect(await readFile(f.path, "utf8")).toBe(before);
		await driver.execute(submitCommandV2());
		expect(f.open).toHaveBeenCalledTimes(1);
		expect(f.open.mock.calls[0]?.[0]).toMatchObject({
			isolationMode: "session-executor",
			conversationKey: f.admission.binding.conversationKey,
		});
		expect(
			f.bridge.requests.find((request) => request.method === "thread/start")
				?.params,
		).not.toHaveProperty("sandbox");
		expect(
			f.bridge.requests.find((request) => request.method === "thread/start")
				?.params,
		).not.toHaveProperty("sandboxPolicy");
		expect(
			f.bridge.requests.find((request) => request.method === "turn/start")
				?.params,
		).toMatchObject({
			sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" },
		});
		const previous = f.bridge.requests.length;
		await driver.probeReadiness(new AbortController().signal);
		expect(f.bridge.requests.slice(previous)).toEqual([
			{ method: "environment/status", params: { environmentId: "remote" } },
		]);
		expect(f.open).toHaveBeenCalledTimes(1);
		expect(
			f.bridge.requests.some(
				(request) =>
					request.method === "command/exec" || request.method.startsWith("fs/"),
			),
		).toBe(false);
	});

	it("keeps the default official mode free of the external executor policy", async () => {
		const f = await fixture({
			isolationMode: undefined,
			sessionExecutor: undefined,
		});
		const driver = await f.start();
		await driver.execute(submitCommandV2());
		expect(
			f.bridge.requests.find((request) => request.method === "turn/start")
				?.params,
		).not.toHaveProperty("sandboxPolicy");
		expect(
			f.bridge.requests.some((request) =>
				request.method.startsWith("environment/"),
			),
		).toBe(false);
	});

	it("aborts only the read-only readiness query while the admitted Session keeps running", async () => {
		const f = await fixture();
		const driver = await f.start();
		await driver.execute(submitCommandV2());
		const close = vi.spyOn(f.bridge, "close");
		f.bridge.holdEnvironmentStatus = true;
		const count = f.bridge.requests.length;
		const abort = new AbortController();
		const reading = driver.probeReadiness(abort.signal);
		await vi.waitFor(() => expect(f.bridge.requests.length).toBe(count + 1));
		abort.abort();
		await expect(reading).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(close).not.toHaveBeenCalled();
		f.bridge.holdEnvironmentStatus = false;
		expect(await driver.getCapabilities()).toMatchObject({
			modelSelection: true,
		});
	});

	it("rejects adopting an existing official Session into the executor mode", async () => {
		const f = await fixture({
			isolationMode: undefined,
			sessionExecutor: undefined,
		});
		const driver = await f.start();
		const accepted = await driver.execute(submitCommandV2());
		f.bridge.setTurnStatus("completed");
		await driver.getStatus(accepted.nativeSessionRef, "execution-codex");
		await driver.close();
		const before = await readFile(f.path, "utf8");
		f.open.mockClear();
		await expect(
			f.start({
				isolationMode: "session-executor",
				sessionExecutor: f.admission,
			}),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(f.open).not.toHaveBeenCalled();
		expect(await readFile(f.path, "utf8")).toBe(before);
	});

	it.each([
		{ agentId: "foreign-agent" },
		{ conversationId: "foreign-conversation" },
		{ sessionGeneration: 2 },
	])(
		"rejects foreign Session identity before persisting or opening native state: %j",
		async (foreign) => {
			const f = await fixture();
			const driver = await f.start();
			const before = await readFile(f.path, "utf8");
			await expect(
				driver.execute(submitCommandV2(foreign)),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(await readFile(f.path, "utf8")).toBe(before);
			expect(f.open).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ sessionExecutor: undefined },
		{ nativeLane: "private-callback" as const },
		{ isolationMode: "container-boundary" as const },
		{ path: "/workspace/runtime/another-driver.json" },
		{ execServerUrl: "ws://127.0.0.1:9999" },
	])(
		"requires the exact trusted Session authority and storage path: %j",
		async (override) => {
			const f = await fixture(override);
			await expect(f.start()).rejects.toMatchObject({
				code: "RUNTIME_CODEX_CONFIGURATION_INVALID",
			});
			expect(f.open).not.toHaveBeenCalled();
		},
	);

	it("fails an active native stream and denies capabilities, readiness and new Turns after executor loss", async () => {
		const f = await fixture();
		const driver = await f.start();
		const close = vi.spyOn(f.bridge, "close");
		const accepted = await driver.execute(submitCommandV2());
		const initial = await driver.replayEvents(
			accepted.nativeSessionRef,
			"execution-codex",
		);
		const events = (
			await driver.subscribeEvents(
				accepted.nativeSessionRef,
				"execution-codex",
				initial.at(-1)?.cursor,
			)
		)[Symbol.asyncIterator]();
		const pending = events.next();
		f.poison();
		await expect(pending).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		await expect(driver.getCapabilities()).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		await expect(
			driver.probeReadiness(new AbortController().signal),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(close).toHaveBeenCalled();
		expect(f.open).toHaveBeenCalledTimes(1);
		expect(
			f.bridge.requests.filter((request) => request.method === "turn/start"),
		).toHaveLength(1);
		const saved = JSON.parse(
			await readFile(f.path, "utf8"),
		) as StoredCodexDriverState;
		expect(
			saved.sessions[accepted.nativeSessionRef]?.executions?.["execution-codex"]
				?.status,
		).toBe("running");
	});

	it("terminates an active model request as unknown without replaying it after executor loss", async () => {
		let calls = 0;
		const endpoint = await listen(
			createServer((_request, response) => {
				calls++;
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write('data: {"type":"response.created","response":{}}\n\n');
			}),
		);
		const f = await fixture();
		const driver = await f.start({
			modelOptions: f.options.modelOptions.map((option) => ({
				...option,
				endpoint,
			})),
		});
		const accepted = await driver.execute(submitCommandV2());
		const access = f.open.mock.calls[0]?.[0].modelAccess;
		if (!access) throw new Error("missing model access");
		const response = await modelRequest(access, f.bridge);
		const body = response.text().catch(() => "closed");
		f.poison();
		await body;
		await vi.waitFor(async () => {
			const state = JSON.parse(
				await readFile(f.path, "utf8"),
			) as StoredCodexDriverState;
			const events = Object.values(
				state.sessions[accepted.nativeSessionRef]?.journals ?? {},
			).flatMap((journal) => journal.events);
			expect(
				events.filter((event) => event.type === "operation").at(-1)?.payload,
			).toMatchObject({ phase: "unknown" });
		});
		expect(calls).toBe(1);
		expect((await modelRequest(access, f.bridge)).status).toBe(401);
		expect(calls).toBe(1);
	});

	it("refuses a Turn when the native remote environment is disconnected", async () => {
		const f = await fixture();
		const driver = await f.start();
		f.bridge.environmentStatus = "disconnected";
		await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(
			f.bridge.requests.filter((request) => request.method === "turn/start"),
		).toHaveLength(0);
		expect(
			f.bridge.requests.filter(
				(request) => request.method === "environment/info",
			),
		).toHaveLength(1);
		await expect(driver.execute(submitCommandV2())).rejects.toMatchObject({
			code: "RUNTIME_CODEX_UNAVAILABLE",
		});
		expect(f.open).toHaveBeenCalledTimes(1);
	});
});

type RuntimeRequirementMutation = [
	string,
	(binding: StoredRuntimeRequirements) => StoredRuntimeRequirements | undefined,
];

const runtimeRequirementMutations: RuntimeRequirementMutation[] = [
	["missing legacy binding", () => undefined],
	["schemaVersion", (binding) => ({ ...binding, schemaVersion: 2 })],
	["lane", () => retiredRuntimeRequirements()],
	...Object.keys(CODEX_APP_SERVER_V2_PROVENANCE).map(
		(field): RuntimeRequirementMutation => [
			`provenance.${field}`,
			(binding) => {
				const alternatives: Record<string, string | number> = {
					protocolVersion: 3,
					codexVersion: "0.154.0",
					upstreamTag: "rust-v0.154.0",
					upstreamCommit: "f".repeat(40),
					schemaSha256: `sha256:${"f".repeat(64)}`,
				};
				binding.provenance[field] = alternatives[field] as string | number;
				return binding;
			},
		],
	),
	...Object.entries(codexRelease.artifacts).flatMap(
		([architecture, artifact]) =>
			Object.keys(artifact).map(
				(field): RuntimeRequirementMutation => [
					`artifacts.${architecture}.${field}`,
					(binding) => {
						const current = binding.artifacts[architecture];
						if (!current) throw new Error("missing pinned artifact");
						current[field] =
							field === "name"
								? "codex-other-archive"
								: field === "assetId"
									? Number(current[field]) + 1
									: `sha256:${"f".repeat(64)}`;
						return binding;
					},
				],
			),
	),
	...Object.keys(nativeBarrierManifest).map(
		(field): RuntimeRequirementMutation => [
			`barrier.${field}`,
			(binding) => {
				if (!binding.barrier) throw new Error("missing historical barrier");
				binding.barrier[field] =
					field === "schemaVersion"
						? 2
						: field === "transport"
							? "anonymous-unix-stream-fd4"
							: `sha256:${"f".repeat(64)}`;
				return binding;
			},
		],
	),
];

describe("durable required runtime binding", () => {
	it.each(["running", "unknown"] as const)(
		"does not downgrade a private %s Session to the official lane",
		async (phase) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const command = submitCommand();
			const first = await RuntimeBindingDriver.openBound(
				driverOptions(path),
				async () =>
					new TestCodexBridge(
						"private-thread",
						"private-turn",
						phase === "unknown",
					),
			);
			drivers.push(first);
			if (phase === "unknown")
				await expect(first.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
			else await first.execute(command);
			await first.close();
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const [operation] = Object.values(state.operations);
			if (!operation?.nativeSessionRef)
				throw new Error("missing private Session");
			const ref = operation.nativeSessionRef;
			const session = state.sessions[ref];
			if (!session) throw new Error("missing Session");
			session.requiredRuntime = retiredRuntimeRequirements();
			const before = `${JSON.stringify(state)}\n`;
			await writeFile(path, before);
			const authorize = vi.fn(async () => {});
			const factory = vi.fn(async () => new TestCodexBridge());
			const recovered = await RuntimeBindingDriver.openBound(
				{
					...driverOptions(path),
					nativeLane: "official-model-only",
					authorizeExternalAction: authorize,
					modelOptions: driverOptions(path).modelOptions.map((option) => ({
						...option,
						...upstreamModelAccess,
					})),
				},
				factory,
			);
			drivers.push(recovered);
			if (phase === "unknown")
				expect(await recovered.lookupOperation(command)).toEqual({
					state: "unknown",
				});
			else {
				await expect(
					recovered.getStatus(ref, command.executionId),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				await expect(recovered.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
			}
			await expect(
				recovered.execute(
					submitCommand({
						operationId: "new",
						executionId: "new",
						turnId: "new",
						nativeSessionRef: ref,
					}),
				),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(factory).not.toHaveBeenCalled();
			expect(authorize).not.toHaveBeenCalled();
			expect(await readFile(path, "utf8")).toBe(before);
		},
	);

	it.each(
		(["intent", "started"] as const).flatMap((phase) =>
			(["missing", "lane"] as const).map((mismatch) => ({ phase, mismatch })),
		),
	)(
		"preserves incompatible $mismatch runtime pending $phase facts during startup recovery",
		async ({ phase, mismatch }) => {
			const directory = await runtimeDirectory();
			const path = join(directory, "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls++;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const authorize = vi.fn(async () => {});
			const options = {
				...driverOptions(path),
				authorizeExternalAction: authorize,
				modelOptions: driverOptions(path).modelOptions.map((option) => ({
					...option,
					endpoint,
					credential: upstreamModelAccess.credential,
				})),
			};
			const opened: { bridge: TestCodexBridge; access: CodexModelAccess }[] =
				[];
			const first = await RuntimeBindingDriver.openBound(
				options,
				async (launch) => {
					if (!launch.modelAccess) throw new Error("missing model access");
					const bridge = new TestCodexBridge(
						`pending-thread-${opened.length}`,
						`pending-turn-${opened.length}`,
					);
					bridge.setConfigReadResult(
						modelAccessConfigReadResult(launch.modelAccess),
					);
					opened.push({ bridge, access: launch.modelAccess });
					return bridge;
				},
			);
			drivers.push(first);
			const command = submitCommandV2();
			const incompatible = await first.execute(command);
			const compatible = await first.execute(
				submitCommandV2({
					conversationId: "compatible-recovery",
					operationId: "compatible-recovery",
					executionId: "compatible-recovery",
					turnId: "compatible-recovery",
				}),
			);
			// Real model HTTP produces each fact. Simulate process/storage loss at
			// the selected committed boundary, rejecting later terminal writes.
			const originalUpdate = DurableJsonFile.prototype.update;
			let committedFaults = 0;
			const crash = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementation(function (this: DurableJsonFile<unknown>, change) {
					const before = this.read() as StoredCodexDriverState;
					let failAfterCommit = false;
					return originalUpdate
						.call(this, async (draft) => {
							const result = await change(draft);
							const state = draft as StoredCodexDriverState;
							for (const [ref, session] of Object.entries(state.sessions)) {
								for (const [turn, journal] of Object.entries(
									session.journals ?? {},
								)) {
									const priorLength =
										before.sessions[ref]?.journals?.[turn]?.events.length ?? 0;
									for (const event of journal.events.slice(priorLength)) {
										if (event.type !== "operation") continue;
										const fact = event.payload as RuntimeOperationFactV2;
										if (fact.kind !== "model") continue;
										if (fact.phase === phase) failAfterCommit = true;
										if (fact.phase === "failed" || fact.phase === "unknown")
											throw new Error(
												"simulated unavailable terminal persistence",
											);
									}
								}
							}
							return result;
						})
						.then((result) => {
							if (failAfterCommit) {
								committedFaults++;
								throw new Error("simulated process loss after pending fact");
							}
							return result;
						});
				});
			try {
				for (const process of opened) {
					const outcome = await modelRequest(
						process.access,
						process.bridge,
					).then(
						async (response) => {
							await response.text();
							return response.status;
						},
						() => "closed",
					);
					expect(outcome).not.toBe(200);
				}
				await first.close();
			} finally {
				crash.mockRestore();
			}
			expect(committedFaults).toBe(2);
			expect(upstreamCalls).toBe(0);
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const session = state.sessions[incompatible.nativeSessionRef];
			if (!session?.requiredRuntime)
				throw new Error("missing original binding");
			const originalEvents = Object.values(session.journals ?? {}).flatMap(
				(journal) => journal.events,
			);
			expect(
				originalEvents
					.filter((event) => event.type === "operation")
					.map((event) => (event.payload as RuntimeOperationFactV2).phase),
			).toEqual(phase === "intent" ? ["intent"] : ["intent", "started"]);
			if (mismatch === "missing") delete session.requiredRuntime;
			else session.requiredRuntime = retiredRuntimeRequirements();
			await writeFile(path, `${JSON.stringify(state)}\n`);
			authorize.mockClear();
			const noNative = vi.fn(async () => new TestCodexBridge());
			// First isolate the incompatible original: opening must not rewrite even
			// its file bytes. Then prove a compatible neighbor still recovers.
			const isolatedPath = join(directory, "incompatible-only.json");
			await writeFile(
				isolatedPath,
				`${JSON.stringify({
					...state,
					sessions: { [incompatible.nativeSessionRef]: session },
					operations: Object.fromEntries(
						Object.entries(state.operations).filter(
							([, operation]) =>
								operation.nativeSessionRef === incompatible.nativeSessionRef,
						),
					),
				})}\n`,
			);
			const isolatedBefore = await readFile(isolatedPath, "utf8");
			const isolated = await RuntimeBindingDriver.openBound(
				{ ...options, path: isolatedPath },
				noNative,
			);
			drivers.push(isolated);
			expect.soft(await readFile(isolatedPath, "utf8")).toBe(isolatedBefore);
			const recovered = await RuntimeBindingDriver.openBound(options, noNative);
			drivers.push(recovered);
			const after = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect
				.soft(after.sessions[incompatible.nativeSessionRef])
				.toEqual(session);
			expect
				.soft(
					(
						await recovered.replayEvents(
							incompatible.nativeSessionRef,
							command.executionId,
						)
					).map(({ type, payload }) => ({ type, payload })),
				)
				.toEqual(
					originalEvents.map(({ type, payload }) => ({ type, payload })),
				);
			const recoveredCompatible = after.sessions[compatible.nativeSessionRef];
			const compatibleFacts = Object.values(
				recoveredCompatible?.journals ?? {},
			).flatMap((journal) =>
				journal.events
					.filter((event) => event.type === "operation")
					.map((event) => event.payload as RuntimeOperationFactV2),
			);
			expect(compatibleFacts.map((fact) => fact.phase)).toEqual(
				phase === "intent"
					? ["intent", "unknown"]
					: ["intent", "started", "unknown"],
			);
			expect(compatibleFacts.at(-1)?.failureCode).toBe("recovery_unconfirmed");
			expect(
				new Set(compatibleFacts.map((fact) => fact.operationRef)).size,
			).toBe(1);
			expect(new Set(compatibleFacts.map((fact) => fact.attemptRef)).size).toBe(
				1,
			);
			expect(
				Object.values(recoveredCompatible?.journals ?? {}).every(
					(journal) => journal.externalActionsBlocked === true,
				),
			).toBe(true);
			expect(noNative).not.toHaveBeenCalled();
			expect(authorize).not.toHaveBeenCalled();
			expect(upstreamCalls).toBe(0);
		},
	);

	it("atomically persists the required runtime with the prepared Session before native launch", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const factory = vi.fn(async () => new TestCodexBridge());
		const driver = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			factory,
		);
		drivers.push(driver);
		const originalUpdate = DurableJsonFile.prototype.update;
		const crash = vi
			.spyOn(DurableJsonFile.prototype, "update")
			.mockImplementationOnce(function (
				this: DurableJsonFile<unknown>,
				change,
			) {
				return originalUpdate.call(this, change).then(() => {
					throw new Error("process lost after first prepared write");
				});
			});
		await expect(driver.execute(submitCommand())).rejects.toThrow();
		crash.mockRestore();
		expect(factory).not.toHaveBeenCalled();
		await driver.close();
		const before = await readFile(path, "utf8");
		const state = JSON.parse(before) as StoredCodexDriverState;
		const [operation] = Object.values(state.operations);
		expect(Object.keys(state.sessions)).toHaveLength(1);
		expect(operation).toMatchObject({ state: "prepared" });
		if (!operation?.nativeSessionRef)
			throw new Error("missing prepared Session");
		expect(state.sessions[operation.nativeSessionRef]?.requiredRuntime).toEqual(
			expectedRuntimeRequirements(),
		);
		const recovered = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			factory,
		);
		drivers.push(recovered);
		expect(await recovered.lookupOperation(submitCommand())).toEqual({
			state: "unknown",
		});
		expect(factory).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe(before);
	});

	it("uses the same pinned lane for readiness and business launch and retains it after reopen", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const opened: CodexAppServerBridgeOptions[] = [];
		const factory = async (options: CodexAppServerBridgeOptions) => {
			opened.push(options);
			if (options.dataDirectory === `${path}.native`) {
				const state = JSON.parse(
					await readFile(path, "utf8"),
				) as StoredCodexDriverState;
				const [operation] = Object.values(state.operations);
				expect(operation).toMatchObject({ state: "prepared" });
				if (!operation?.nativeSessionRef)
					throw new Error("missing prepared operation");
				expect(
					state.sessions[operation.nativeSessionRef]?.requiredRuntime,
				).toEqual(expectedRuntimeRequirements());
			}
			return new TestCodexBridge();
		};
		const driver = await RuntimeBindingDriver.openBound(
			{ ...driverOptions(path), authorizeExternalAction: async () => {} },
			factory,
		);
		drivers.push(driver);
		const empty = await readFile(path, "utf8");
		await driver.probeReadiness(new AbortController().signal);
		expect(await readFile(path, "utf8")).toBe(empty);
		const accepted = await driver.execute(submitCommand());
		expect(opened).toHaveLength(2);
		for (const options of opened) {
			expect(options.provenance).toEqual(CODEX_APP_SERVER_V2_PROVENANCE);
			expect(options.nativeBarrierRequired).toBe(false);
		}
		expect(opened[1]).not.toHaveProperty("nativeCallback");
		await driver.close();
		const before = await readFile(path, "utf8");
		const recoveredFactory = vi.fn(async () => new TestCodexBridge());
		const recovered = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			recoveredFactory,
		);
		drivers.push(recovered);
		expect(await recovered.lookupOperation(submitCommand())).toEqual({
			state: "found",
			record: accepted,
		});
		expect(await readFile(path, "utf8")).toBe(before);
		expect(recoveredFactory).not.toHaveBeenCalled();
	});

	it.each(
		(["running", "unknown", "completed"] as const).flatMap((phase) =>
			runtimeRequirementMutations.map(([field, mutate]) => ({
				phase,
				field,
				mutate,
			})),
		),
	)(
		"keeps $phase facts readable but refuses native/model recovery for $field",
		async ({ phase, field, mutate }) => {
			const path = join(await runtimeDirectory(), "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls++;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const options = {
				...driverOptions(path),
				authorizeExternalAction: async () => {},
				modelOptions: driverOptions(path).modelOptions.map((option) => ({
					...option,
					endpoint,
					credential: upstreamModelAccess.credential,
				})),
			};
			const firstBridge = new TestCodexBridge(
				"binding-thread",
				"binding-turn",
				phase === "unknown",
			);
			const first = await RuntimeBindingDriver.openBound(
				options,
				async (launch) => {
					if (!launch.modelAccess) throw new Error("missing model access");
					firstBridge.setConfigReadResult(
						modelAccessConfigReadResult(launch.modelAccess),
					);
					return firstBridge;
				},
			);
			drivers.push(first);
			const command = submitCommand();
			if (phase === "unknown") {
				await expect(first.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_CODEX_UNAVAILABLE",
				});
			} else {
				const accepted = await first.execute(command);
				if (phase === "completed") {
					await firstBridge.emitFrameAndWaitForProcessing({
						method: "turn/completed",
						params: {
							threadId: firstBridge.nativeThreadId,
							turn: {
								id: firstBridge.nativeTurnId,
								status: "completed",
								items: [],
							},
						},
					});
					const completed = JSON.parse(
						await readFile(path, "utf8"),
					) as StoredCodexDriverState;
					const session = completed.sessions[accepted.nativeSessionRef];
					expect(session?.executions?.[command.executionId]).toMatchObject({
						status: "completed",
						nativeTurnId: firstBridge.nativeTurnId,
					});
					expect(
						completed.operations[
							JSON.stringify([
								command.agentId,
								command.conversationId,
								command.sessionGeneration,
								command.kind,
								command.operationId,
							])
						],
					).toMatchObject({
						nativeSessionRef: accepted.nativeSessionRef,
						record: { result: { outcome: "accepted", status: "completed" } },
					});
					expect(
						session?.journals?.[firstBridge.nativeTurnId]?.events,
					).toContainEqual(
						expect.objectContaining({
							type: "completed",
							payload: { status: "completed" },
						}),
					);
				}
			}
			await first.close();
			const state = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			const [operation] = Object.values(state.operations);
			if (!operation?.nativeSessionRef)
				throw new Error("missing original Session");
			const ref = operation.nativeSessionRef;
			const session = state.sessions[ref];
			if (!session) throw new Error("missing original binding");
			const changed = mutate(
				field.startsWith("barrier.")
					? retiredRuntimeRequirements()
					: expectedRuntimeRequirements(),
			);
			if (changed) session.requiredRuntime = changed;
			else delete session.requiredRuntime;
			await writeFile(path, `${JSON.stringify(state)}\n`);
			const before = await readFile(path, "utf8");
			const opened: { bridge: TestCodexBridge; access: CodexModelAccess }[] =
				[];
			const factory = vi.fn(async (launch: CodexAppServerBridgeOptions) => {
				if (!launch.modelAccess) throw new Error("missing model access");
				const bridge = new TestCodexBridge(
					"independent-binding-thread",
					"independent-binding-turn",
				);
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(launch.modelAccess),
				);
				opened.push({ bridge, access: launch.modelAccess });
				return bridge;
			});
			const recovered = await RuntimeBindingDriver.openBound(options, factory);
			drivers.push(recovered);
			if (phase === "unknown") {
				expect(await recovered.lookupOperation(command)).toEqual({
					state: "unknown",
				});
				expect((await recovered.execute(command)).result).toMatchObject({
					outcome: "unknown",
				});
			} else {
				expect(await recovered.lookupOperation(command)).toMatchObject({
					state: "found",
					record: { result: { outcome: "accepted", status: phase } },
				});
				if (phase === "completed") {
					expect(await recovered.getStatus(ref, command.executionId)).toBe(
						"completed",
					);
					expect((await recovered.execute(command)).result).toEqual({
						outcome: "accepted",
						status: "completed",
					});
				} else {
					await expect(
						recovered.getStatus(ref, command.executionId),
					).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
					await expect(recovered.execute(command)).rejects.toMatchObject({
						code: "RUNTIME_CODEX_UNAVAILABLE",
					});
					await expect(
						recovered.execute(stopCommand(ref)),
					).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				}
				const events = await recovered.replayEvents(ref, command.executionId);
				expect(events.map(({ type, payload }) => ({ type, payload }))).toEqual(
					Object.values(session.journals ?? {}).flatMap((journal) =>
						journal.events.map(({ type, payload }) => ({ type, payload })),
					),
				);
			}
			for (const nativeSessionRef of [ref, undefined]) {
				await expect(
					recovered.execute(
						submitCommand({
							operationId: "next-binding-execution",
							executionId: "next-binding-execution",
							turnId: "next-binding-turn",
							...(nativeSessionRef ? { nativeSessionRef } : {}),
						}),
					),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			}
			expect(factory).not.toHaveBeenCalled();
			expect(upstreamCalls).toBe(0);
			expect(await readFile(path, "utf8")).toBe(before);
			const independent = await recovered.execute(
				submitCommand({
					conversationId: "independent-binding-conversation",
					operationId: "independent-binding-execution",
					executionId: "independent-binding-execution",
					turnId: "independent-binding-turn",
				}),
			);
			expect(independent.result).toEqual({
				outcome: "accepted",
				status: "running",
			});
			const process = opened[0];
			if (!process) throw new Error("missing independent process");
			const response = await modelRequest(process.access, process.bridge);
			expect(response.status).toBe(200);
			await response.text();
			expect(upstreamCalls).toBe(1);
			expect(factory).toHaveBeenCalledTimes(1);
			const after = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(after.sessions[ref]).toEqual(session);
			expect(
				after.sessions[independent.nativeSessionRef]?.requiredRuntime,
			).toEqual(expectedRuntimeRequirements());
		},
	);

	it("reads a running generation-cancel receipt without recovering an incompatible native Session", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const bridge = new TestCodexBridge();
		const first = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			async () => bridge,
		);
		drivers.push(first);
		const accepted = await first.execute(submitCommand());
		const command = generationCancelCommand(accepted.nativeSessionRef);
		const cancellation = await first.execute(command);
		expect(cancellation.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		await first.close();
		const state = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		const session = state.sessions[accepted.nativeSessionRef];
		if (!session?.requiredRuntime) throw new Error("missing pinned binding");
		session.requiredRuntime = retiredRuntimeRequirements();
		await writeFile(path, `${JSON.stringify(state)}\n`);
		const before = await readFile(path, "utf8");
		const factory = vi.fn(async () => new TestCodexBridge());
		const recovered = await RuntimeBindingDriver.openBound(
			driverOptions(path),
			factory,
		);
		drivers.push(recovered);
		expect(await recovered.lookupOperation(command)).toEqual({
			state: "found",
			record: cancellation,
		});
		await expect(
			recovered.getStatus(accepted.nativeSessionRef, "execution-codex"),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(factory).not.toHaveBeenCalled();
		expect(await readFile(path, "utf8")).toBe(before);
	});

	it.each([false, true])(
		"guards a cached native RPC and model transport after resume=%s",
		async (resume) => {
			const path = join(await runtimeDirectory(), "driver.json");
			let upstreamCalls = 0;
			const endpoint = await listen(
				createServer((_request, response) => {
					upstreamCalls++;
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			const options = {
				...driverOptions(path),
				authorizeExternalAction: async () => {},
				modelOptions: driverOptions(path).modelOptions.map((option) => ({
					...option,
					endpoint,
					credential: upstreamModelAccess.credential,
				})),
			};
			const opened: { bridge: TestCodexBridge; access: CodexModelAccess }[] =
				[];
			const factory = async (launch: CodexAppServerBridgeOptions) => {
				if (!launch.modelAccess) throw new Error("missing model access");
				const bridge = new TestCodexBridge();
				bridge.setConfigReadResult(
					modelAccessConfigReadResult(launch.modelAccess),
				);
				opened.push({ bridge, access: launch.modelAccess });
				return bridge;
			};
			let driver = await RuntimeBindingDriver.openBound(options, factory);
			drivers.push(driver);
			const command = submitCommand();
			const accepted = await driver.execute(command);
			if (resume) {
				await driver.close();
				driver = await RuntimeBindingDriver.openBound(options, factory);
				drivers.push(driver);
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						command.executionId,
					),
				).toBe("running");
			}
			const process = opened.at(-1);
			if (!process) throw new Error("missing cached process");
			const beforeRequests = process.bridge.requests.length;
			const originalUpdate = DurableJsonFile.prototype.update;
			// Simulate a durable binding that no longer matches the running build,
			// through the Store boundary rather than a private Driver cache field.
			const changeBinding = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementationOnce(function (
					this: DurableJsonFile<unknown>,
					change,
				) {
					return originalUpdate.call(this, async (draft) => {
						const result = await change(draft);
						const session = (draft as StoredCodexDriverState).sessions[
							accepted.nativeSessionRef
						];
						if (!session?.requiredRuntime)
							throw new Error("missing pinned binding");
						session.requiredRuntime = retiredRuntimeRequirements();
						return result;
					});
				});
			await driver.acknowledgeEvents(
				accepted.nativeSessionRef,
				command.executionId,
				"codex-cursor-1",
			);
			changeBinding.mockRestore();
			const before = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			await expect(
				driver.getStatus(accepted.nativeSessionRef, command.executionId),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			await expect(driver.execute(command)).rejects.toMatchObject({
				code: "RUNTIME_CODEX_UNAVAILABLE",
			});
			expect(await driver.lookupOperation(command)).toMatchObject({
				state: "found",
			});
			const response = await modelRequest(process.access, process.bridge);
			expect(response.status).not.toBe(200);
			await response.text();
			expect(upstreamCalls).toBe(0);
			expect(process.bridge.requests.slice(beforeRequests)).toEqual([]);
			const after = JSON.parse(
				await readFile(path, "utf8"),
			) as StoredCodexDriverState;
			expect(
				after.sessions[accepted.nativeSessionRef]?.requiredRuntime,
			).toEqual(before.sessions[accepted.nativeSessionRef]?.requiredRuntime);
			expect(Object.keys(after.sessions)).toEqual(Object.keys(before.sessions));
			expect(Object.keys(after.operations)).toEqual(
				Object.keys(before.operations),
			);
		},
	);
});

describe("original Codex terminal request drain", () => {
	it.each(["completed", "failed"] as const)(
		"holds ordinary event-only %s until the actual original request drains",
		async (status) => {
			const path = join(await runtimeDirectory(), "driver.json");
			const endpoint = await listen(
				createServer((_incoming, response) => {
					response.writeHead(200, { "content-type": "text/event-stream" });
					response.end(completedEvent());
				}),
			);
			let access: CodexModelAccess | undefined;
			const bridge = new TestCodexBridge();
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(launch) => {
					access = launch.modelAccess;
				},
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommand());
			if (!access) throw new Error("missing process model access");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const original = DurableJsonFile.prototype.update;
			let held = false;
			const spy = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementation(async function <R>(
					this: DurableJsonFile<unknown>,
					change: (draft: unknown) => R | Promise<R>,
				) {
					const result = (await original.call(this, change)) as R;
					if (
						!held &&
						JSON.stringify(this.read()).includes('"phase":"completed"')
					) {
						held = true;
						entered.resolve();
						await release.promise;
					}
					return result;
				});
			const pending = modelRequest(access, bridge).then((response) =>
				response.text(),
			);
			try {
				await entered.promise;
				await bridge.emitTurnCompleted(status);
				await new Promise<void>((resolve) => setImmediate(resolve));
				const before = JSON.parse(
					await readFile(path, "utf8"),
				) as StoredCodexDriverState;
				expect(
					before.sessions[accepted.nativeSessionRef]?.executions?.[
						"execution-codex"
					]?.status,
				).toBe("running");
				expect(
					Object.values(
						before.sessions[accepted.nativeSessionRef]?.journals ?? {},
					)
						.flatMap((journal) => journal.events)
						.some((event) => event.type === "completed"),
				).toBe(false);
			} finally {
				release.resolve();
				spy.mockRestore();
			}
			await pending;
			await vi.waitFor(async () => {
				const after = JSON.parse(
					await readFile(path, "utf8"),
				) as StoredCodexDriverState;
				expect(
					after.sessions[accepted.nativeSessionRef]?.executions?.[
						"execution-codex"
					]?.status,
				).toBe(status);
			});
			expect(
				await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
			).toBe(status);
		},
	);

	it("joins actual model cancellation before status recovery publishes terminal", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const endpoint = await listen(
			createServer((_incoming, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(
					`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "safe output" })}\n\n`,
				);
			}),
		);
		let access: CodexModelAccess | undefined;
		const bridge = new TestCodexBridge();
		const driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(launch) => {
				access = launch.modelAccess;
			},
		);
		drivers.push(driver);
		const accepted = await driver.execute(submitCommand());
		if (!access) throw new Error("missing process model access");
		const response = await modelRequest(access, bridge);
		const reading = response.text().catch(() => "closed");
		expect(
			await driver.getStatus(accepted.nativeSessionRef, "execution-codex"),
		).toBe("running");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		modelTransportTestHooks.cancelTurn = async (_turn, cancel) => {
			entered.resolve();
			await release.promise;
			await cancel();
		};
		bridge.setTurnStatus("completed");
		const recovering = driver.getStatus(
			accepted.nativeSessionRef,
			"execution-codex",
		);
		try {
			await entered.promise;
			expect(
				await persistedExecutionStatus(
					path,
					accepted.nativeSessionRef,
					"execution-codex",
				),
			).toBe("running");
		} finally {
			release.resolve();
		}
		expect(await recovering).toBe("completed");
		await reading;
	});
});

describe("Codex model started Driver state guard", () => {
	it.each([
		"configuration change",
		"native terminal",
		"stop",
		"close",
	] as const)(
		"checks original state after started persistence races %s",
		async (mode) => {
			const path = join(await runtimeDirectory(), "driver.json");
			let calls = 0;
			const endpoint = await listen(
				createServer((_incoming, response) => {
					calls++;
					response.end();
				}),
			);
			let access: CodexModelAccess | undefined;
			const bridge = new TestCodexBridge();
			const driver = await openDriverWithModelEndpoint(
				path,
				bridge,
				endpoint,
				(launch) => {
					access = launch.modelAccess;
				},
				undefined,
				upstreamModelAccess.credential,
				async () => {},
			);
			drivers.push(driver);
			const accepted = await driver.execute(submitCommand());
			if (!access) throw new Error("missing process model access");
			const entered = Promise.withResolvers<DurableJsonFile<unknown>>();
			const release = Promise.withResolvers<void>();
			const original = DurableJsonFile.prototype.update;
			let held = false;
			const spy = vi
				.spyOn(DurableJsonFile.prototype, "update")
				.mockImplementation(async function <R>(
					this: DurableJsonFile<unknown>,
					change: (draft: unknown) => R | Promise<R>,
				) {
					const result = (await original.call(this, change)) as R;
					const bytes = JSON.stringify(this.read());
					if (
						!held &&
						bytes.includes('"kind":"model"') &&
						bytes.includes('"phase":"started"')
					) {
						held = true;
						entered.resolve(this);
						await release.promise;
					}
					return result;
				});
			const pending = modelRequest(access, bridge).then(
				async (response) => {
					await response.text();
					return response.status;
				},
				() => 0,
			);
			const file = await entered.promise;
			let control: Promise<unknown> | undefined;
			try {
				if (mode === "stop") {
					control = driver.execute(stopCommand(accepted.nativeSessionRef));
					await vi.waitFor(() => {
						const current = file.read() as StoredCodexDriverState;
						expect(
							Object.keys(current.operations).some((key) =>
								key.includes('"stop"'),
							),
						).toBe(true);
					});
				} else if (mode === "close") control = driver.close();
				else
					await original.call(file, (draft) => {
						const state = draft as StoredCodexDriverState;
						if (mode === "configuration change") {
							for (const operation of Object.values(state.operations)) {
								if (operation.record?.result?.outcome === "accepted")
									operation.configVersion = "changed-after-start";
							}
						} else {
							const session = state.sessions[accepted.nativeSessionRef];
							const journal =
								session && Object.values(session.journals ?? {})[0];
							if (!journal) throw new Error("missing original journal");
							const nativeJournal = journal as StoredEventJournal & {
								nativeCompletionStatus?: string;
							};
							nativeJournal.nativeCompletionStatus = "completed";
						}
					});
			} finally {
				release.resolve();
				spy.mockRestore();
			}
			expect(await pending).not.toBe(200);
			await control;
			expect(calls).toBe(0);
			if (mode === "configuration change" || mode === "native terminal") {
				const state = file.read() as StoredCodexDriverState;
				const journal = Object.values(
					state.sessions[accepted.nativeSessionRef]?.journals ?? {},
				)[0];
				const facts = journal?.events
					.filter((event) => event.type === "operation")
					.map((event) => event.payload as RuntimeOperationFactV2);
				expect(facts?.map((fact) => fact.phase)).toEqual([
					"intent",
					"started",
					"failed",
				]);
				// Preserve the existing projection of transport request_not_started.
				expect(facts?.at(-1)).toMatchObject({
					failureCode: "request_rejected",
				});
				expect(new Set(facts?.map((fact) => fact.operationRef)).size).toBe(1);
				expect(new Set(facts?.map((fact) => fact.attemptRef)).size).toBe(1);
			}
		},
	);
});

describe("Codex structured Skill input", () => {
	it.each([
		"allowed",
		"revoked before read",
		"revoked after read",
		"other Conversation",
	] as const)(
		"keeps the workspace tool under protected current/ACK boundaries: %s",
		async (mode) => {
			const { realpath } = await import("node:fs/promises");
			const workspaceReader = await import("./codex-workspace-read-tool.js");
			const directory = await realpath(await runtimeDirectory());
			const root = join(directory, "workspace");
			await mkdir(root, { mode: 0o700 });
			const text = "controlled-reader-payload-2887";
			await writeFile(join(root, "proof.txt"), text);
			const path = join(directory, "driver.json");
			let authorizations = 0;
			let validatingDriver: CodexRuntimeDriver | undefined;
			const fixture = await skillDiscoveryFixture(
				(bridge) => {
					if (!bridge.launch) throw new Error("missing controlled launch");
					bridge.launch = Object.freeze({ ...bridge.launch, cwd: root });
				},
				{
					path,
					authorizeExternalAction: async (action) => {
						authorizations++;
						expect(action.toolId).toBe("workspace.read_text_file");
						if (!validatingDriver) throw new Error("missing controlled Driver");
						await validatingDriver.validateExternalAction(action);
						await expect(
							validatingDriver.validateExternalAction({
								...action,
								toolId: "mcp:foreign-tool",
							}),
						).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
						if (
							mode === "revoked before read" ||
							(mode === "revoked after read" && authorizations >= 3)
						)
							throw new Error("controlled authorization revoked");
						return { revalidate: () => undefined };
					},
				},
			);
			validatingDriver = fixture.driver;
			const command = submitCommand();
			const accepted = await fixture.driver.execute(command);
			const state = JSON.parse(await readFile(path, "utf8"));
			const execution =
				state.sessions[accepted.nativeSessionRef].executions[
					command.executionId
				];
			const launch = fixture.bridge.launch;
			if (!launch) throw new Error("missing verified controlled launch");
			const read = vi.spyOn(workspaceReader, "readCodexWorkspaceTextFile");
			const invoke = Reflect.get(fixture.driver, "handleStandardMcpTool") as (
				key: string,
				body: unknown,
				signal: AbortSignal,
			) => Promise<{
				success: boolean;
				contentItems: { text: string }[];
				beforeDelivery: () => Promise<() => void>;
			}>;
			const body = {
				threadId: fixture.bridge.nativeThreadId,
				turnId: execution.nativeTurnId,
				callId: "workspace-call-1",
				namespace: "workspace",
				tool: "read_text_file",
				arguments: { path: "proof.txt" },
			};
			let finished = false;
			const ack = (async () => {
				while (!finished) {
					const events = await fixture.driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					);
					const cursor = events.at(-1)?.cursor;
					if (cursor)
						await fixture.driver.acknowledgeEvents(
							accepted.nativeSessionRef,
							command.executionId,
							cursor,
						);
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
			})();
			try {
				const pending = invoke.call(
					fixture.driver,
					mode === "other Conversation"
						? "other-conversation"
						: launch.conversationKey,
					body,
					new AbortController().signal,
				);
				if (mode !== "allowed") {
					await expect(pending).rejects.toMatchObject({
						code: "RUNTIME_CODEX_UNAVAILABLE",
					});
					expect(read).toHaveBeenCalledTimes(
						mode === "revoked after read" ? 1 : 0,
					);
					// #4038：持有原 Execution 时向平台报告 unknown；另一 Conversation 的调用不影响原执行。
					const statuses = (
						await fixture.driver.replayEvents(
							accepted.nativeSessionRef,
							command.executionId,
						)
					).flatMap((event) =>
						event.type === "status" ? [event.payload.status] : [],
					);
					expect(statuses).toEqual(
						mode === "other Conversation"
							? ["running"]
							: ["running", "unknown"],
					);
				} else {
					const result = await pending;
					expect(result.success).toBe(true);
					expect(
						JSON.parse(result.contentItems[0]?.text ?? "null"),
					).toMatchObject({ path: "proof.txt", text, truncated: false });
					(await result.beforeDelivery())();
					const replay = await invoke.call(
						fixture.driver,
						launch.conversationKey,
						body,
						new AbortController().signal,
					);
					expect(replay).toBe(result);
					expect(read).toHaveBeenCalledTimes(1);
					for (let index = 2; index <= 4; index++) {
						const next = await invoke.call(
							fixture.driver,
							launch.conversationKey,
							{ ...body, callId: `workspace-call-${index}` },
							new AbortController().signal,
						);
						expect(next.success).toBe(true);
						(await next.beforeDelivery())();
					}
					// #3196：超过每次执行 4 次读取的上限只是一次失败的工具调用，不读文件，也不断开连接。
					const overLimit = await invoke.call(
						fixture.driver,
						launch.conversationKey,
						{ ...body, callId: "workspace-call-5" },
						new AbortController().signal,
					);
					expect(overLimit.success).toBe(false);
					expect(JSON.parse(overLimit.contentItems[0]?.text ?? "null")).toEqual(
						{ reason: "workspace_read_limit_reached" },
					);
					(await overLimit.beforeDelivery())();
					expect(read).toHaveBeenCalledTimes(4);
					const toolFacts = (
						await fixture.driver.replayEvents(
							accepted.nativeSessionRef,
							command.executionId,
						)
					)
						.filter((event) => event.type === "operation")
						.map((event) => event.payload)
						.filter(
							(fact) =>
								fact.kind === "tool" &&
								(fact.phase === "completed" || fact.phase === "failed"),
						);
					expect(toolFacts.map((fact) => fact.phase)).toEqual([
						"completed",
						"completed",
						"completed",
						"completed",
						"failed",
					]);
					await expect(
						invoke.call(
							fixture.driver,
							launch.conversationKey,
							{ ...body, arguments: { path: "different.txt" } },
							new AbortController().signal,
						),
					).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
				}
			} finally {
				finished = true;
				await ack;
			}
			const durable = await readFile(path, "utf8");
			expect(durable).not.toContain(text);
			expect(durable).not.toContain("proof.txt");
		},
	);

	it.each([
		["current directory", { path: "." }],
		["dot segment", { path: "./proof.txt" }],
		["absolute path", { path: "/etc/passwd" }],
		["parent traversal", { path: "notes/../proof.txt" }],
		["extra argument", { path: "proof.txt", encoding: "utf8" }],
		["non-string path", { path: 7 }],
		["null arguments", null],
		["string arguments", "proof.txt"],
	] as const)(
		"answers a workspace read with rejected model arguments as a tool failure: %s",
		async (_case, args) => {
			// #3176：模型给出的参数不合规只是一次失败的工具调用；不得读取文件，也不得断开 Codex 连接。
			const { realpath } = await import("node:fs/promises");
			const workspaceReader = await import("./codex-workspace-read-tool.js");
			const directory = await realpath(await runtimeDirectory());
			const root = join(directory, "workspace");
			await mkdir(root, { mode: 0o700 });
			await writeFile(
				join(root, "proof.txt"),
				"controlled-reader-payload-3176",
			);
			const path = join(directory, "driver.json");
			const fixture = await skillDiscoveryFixture(
				(bridge) => {
					if (!bridge.launch) throw new Error("missing controlled launch");
					bridge.launch = Object.freeze({ ...bridge.launch, cwd: root });
				},
				{
					path,
					authorizeExternalAction: async () => ({
						revalidate: () => undefined,
					}),
				},
			);
			const command = submitCommand();
			const accepted = await fixture.driver.execute(command);
			const state = JSON.parse(await readFile(path, "utf8"));
			const execution =
				state.sessions[accepted.nativeSessionRef].executions[
					command.executionId
				];
			const launch = fixture.bridge.launch;
			if (!launch) throw new Error("missing verified controlled launch");
			const read = vi.spyOn(workspaceReader, "readCodexWorkspaceTextFile");
			const invoke = Reflect.get(fixture.driver, "handleStandardMcpTool") as (
				key: string,
				body: unknown,
				signal: AbortSignal,
			) => Promise<{
				success: boolean;
				contentItems: { text: string }[];
				beforeDelivery: () => Promise<() => void>;
			}>;
			let finished = false;
			const ack = (async () => {
				while (!finished) {
					const events = await fixture.driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					);
					const cursor = events.at(-1)?.cursor;
					if (cursor)
						await fixture.driver.acknowledgeEvents(
							accepted.nativeSessionRef,
							command.executionId,
							cursor,
						);
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
			})();
			try {
				const body = {
					threadId: fixture.bridge.nativeThreadId,
					turnId: execution.nativeTurnId,
					namespace: "workspace",
					tool: "read_text_file",
				};
				const rejected = await invoke.call(
					fixture.driver,
					launch.conversationKey,
					{ ...body, callId: "workspace-call-invalid", arguments: args },
					new AbortController().signal,
				);
				expect(rejected.success).toBe(false);
				expect(JSON.parse(rejected.contentItems[0]?.text ?? "null")).toEqual({
					reason: "workspace_path_invalid",
				});
				(await rejected.beforeDelivery())();
				expect(read).not.toHaveBeenCalled();
				// 同一 Execution 仍可继续使用工具：说明没有把它当成协议违例。
				const valid = await invoke.call(
					fixture.driver,
					launch.conversationKey,
					{
						...body,
						callId: "workspace-call-valid",
						arguments: { path: "proof.txt" },
					},
					new AbortController().signal,
				);
				expect(valid.success).toBe(true);
				(await valid.beforeDelivery())();
				const facts = (
					await fixture.driver.replayEvents(
						accepted.nativeSessionRef,
						command.executionId,
					)
				)
					.filter((event) => event.type === "operation")
					.map((event) => event.payload);
				expect(facts).toContainEqual(
					expect.objectContaining({
						kind: "tool",
						toolId: "workspace.read_text_file",
						phase: "failed",
						failureCode: "operation_failed",
					}),
				);
			} finally {
				finished = true;
				await ack;
			}
		},
	);

	it("registers the bounded workspace reader on a new verified official Thread", async () => {
		const path = join(await runtimeDirectory(), "fresh-driver.json");
		const fixture = await skillDiscoveryFixture(undefined, { path });
		const accepted = await fixture.driver.execute(submitCommand());
		expect(accepted.result).toMatchObject({ outcome: "accepted" });
		const request = fixture.bridge.requests.find(
			(frame) => frame.method === "thread/start",
		);
		expect(request?.params).toMatchObject({
			dynamicTools: [
				expect.objectContaining({
					name: "workspace",
					tools: [expect.objectContaining({ name: "read_text_file" })],
				}),
			],
		});
		const state = JSON.parse(await readFile(path, "utf8"));
		expect(
			state.sessions[accepted.nativeSessionRef].workspaceReadToolVersion,
		).toBe(1);
	});

	it("preserves a historical Thread without adding a workspace tool snapshot", async () => {
		const fixture = await skillDiscoveryFixture();
		const accepted = await fixture.driver.execute(
			submitCommand({ agentId: "agent-1", conversationId: "conversation-1" }),
		);
		expect(accepted.nativeSessionRef).toBe(fixture.nativeSessionRef);
		expect(
			fixture.bridge.requests.some((frame) => frame.method === "thread/start"),
		).toBe(false);
		const state = JSON.parse(await readFile(fixture.path, "utf8"));
		expect(
			state.sessions[accepted.nativeSessionRef].workspaceReadToolVersion,
		).toBeUndefined();
		const root = Reflect.get(fixture.driver, "workspaceReadRoot") as (
			nativeSessionRef: string,
		) => string;
		expect(() =>
			root.call(fixture.driver, accepted.nativeSessionRef),
		).toThrow();
	});

	function nativeSkillCommand(
		fixture: Awaited<ReturnType<typeof skillDiscoveryFixture>>,
		projection: {
			revision: string;
			capabilities: readonly {
				id: string;
				kind: "skill";
				name: string;
				source: { version: string };
			}[];
		},
		overrides: Partial<RuntimeNativeSkillCommandV1> = {},
	): RuntimeNativeSkillCommandV1 {
		const capability = projection.capabilities.find(
			(entry) => entry.name === "workspace-summary",
		);
		if (!capability) throw new Error("missing fixture Skill capability");
		const parameters = "summarize files";
		return {
			schemaVersion: 1,
			kind: "native-capability",
			operationId: "skill-execution",
			agentId: "agent-1",
			conversationId: "conversation-1",
			executionId: "skill-execution",
			turnId: "skill-turn",
			sessionGeneration: 1,
			nativeSessionRef: fixture.nativeSessionRef,
			capabilityId: capability.id,
			directoryRevision: projection.revision,
			packageDigest: installedSkillDescriptor().manifest.packageDigest.sha256,
			manifestDigest: installedSkillDescriptor().manifestSha256,
			parameters,
			parametersDigest: createHash("sha256").update(parameters).digest("hex"),
			capabilityName: capability.name,
			capabilitySourceVersion: capability.source.version,
			...overrides,
		};
	}

	it("does not cache a Skill result when local authority drifts after the real current query resolves", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.metadata.shortDescription = "next directory";
		const next = await f.driver.discoverNativeSkills(f.read);
		delete f.bridge.metadata.shortDescription;
		const previous = await f.driver.discoverNativeSkills(f.read);
		expect(next.revision).not.toBe(previous.revision);
		f.bridge.metadata.shortDescription = "next directory";
		let projected = false;
		let currentCompleted = false;
		let changed = false;
		let scheduled = false;
		Object.defineProperty(f.bridge.metadata, "description", {
			enumerable: true,
			get() {
				projected = true;
				return "显式选择本 Skill 后，读取当前授权工作区中的指定文本文件并给出有来源依据的摘要。";
			},
		});
		f.read.revalidate = async () => {
			if (projected) currentCompleted = true;
			return f.binding;
		};
		f.read.assertCurrent = () => {
			if (currentCompleted && !scheduled) {
				scheduled = true;
				queueMicrotask(() => {
					changed = true;
				});
			}
			return changed
				? {
						...f.binding,
						principal: { kind: "user" as const, id: "changed-local-reader" },
					}
				: f.binding;
		};
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		expect(changed).toBe(true);
		// A refused read must not replace the last confirmed directory receipt.
		expect(() =>
			f.driver.createNativeSkillCommand(nativeSkillCommand(f, previous)),
		).not.toThrow();
		expect(() =>
			f.driver.createNativeSkillCommand(nativeSkillCommand(f, next)),
		).toThrow();
		expect(
			f.bridge.requests.some((request) => request.method === "turn/start"),
		).toBe(false);
	});

	it("binds the verified mounted entry path and version", () => {
		const root = "/opt/agent-infra-skill-hub";
		const path = `${root}/.agents/skills/workspace-summary/SKILL.md`;
		const directory = {
			generationId: "a".repeat(64),
			nativeRoot: root,
			findSkills: () => [
				{
					schemaVersion: 1 as const,
					name: "workspace-summary",
					version: "1.0.0",
					packageDigest: "b".repeat(64),
					manifestDigest: "c".repeat(64),
					targetPath: ".agents/skills/workspace-summary",
					readOnly: true as const,
				},
			],
			nativeSkillPaths: () => [path],
			readSkill: async () => new Uint8Array(),
		};
		expect(
			createCodexNativeSkillInputV1(directory, {
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				text: "$workspace-summary summarize files",
			}),
		).toEqual([
			{ type: "text", text: "$workspace-summary summarize files" },
			{ type: "skill", name: "workspace-summary", path },
		]);
		expect(() =>
			createCodexNativeSkillInputV1(directory, {
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "d".repeat(64),
				manifestDigest: "c".repeat(64),
				text: "$workspace-summary summarize files",
			}),
		).toThrow();
		const unmounted = {
			...directory,
			nativeSkillPaths: () => [],
		};
		expect(() =>
			createCodexNativeSkillInputV1(unmounted, {
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				text: "$workspace-summary summarize files",
			}),
		).toThrow();
		const replaced = {
			...directory,
			findSkills: () => [
				{
					schemaVersion: 1 as const,
					name: "workspace-summary",
					version: "1.0.0",
					packageDigest: "d".repeat(64),
					manifestDigest: "c".repeat(64),
					targetPath: ".agents/skills/workspace-summary",
					readOnly: true as const,
				},
			],
		};
		expect(() =>
			createCodexNativeSkillInputV1(replaced, {
				name: "workspace-summary",
				version: "1.0.0",
				packageDigest: "b".repeat(64),
				manifestDigest: "c".repeat(64),
				text: "$workspace-summary summarize files",
			}),
		).toThrow();
	});

	it.each([1, 2] as const)(
		"projects V%s native Skill selection into one structured turn/start input",
		async (schemaVersion) => {
			const fixture = await skillDiscoveryFixture();
			const projection = await fixture.driver.discoverNativeSkills(
				fixture.read,
			);
			const native = fixture.driver.createNativeSkillCommand(
				nativeSkillCommand(fixture, projection),
			);
			const command =
				schemaVersion === 1
					? native
					: {
							...native,
							schemaVersion: 2 as const,
							selection: {
								schemaVersion: 1 as const,
								modelOptionId: "model-option-primary",
								reasoningLevel: "high",
							},
						};
			const response = await fixture.driver.execute(command);
			const starts = fixture.bridge.requests.filter(
				(request) => request.method === "turn/start",
			);
			expect(starts).toHaveLength(1);
			expect(starts[0]?.params).toEqual({
				threadId: "codex-native-thread-private",
				clientUserMessageId: "skill-execution",
				input: [
					{ type: "text", text: "$workspace-summary summarize files" },
					{
						type: "skill",
						name: "workspace-summary",
						path: installedSkillDescriptor().manifest.entryPath,
					},
				],
				model: expect.stringMatching(/^[a-f0-9]{64}\/gpt-5\.3-codex$/),
				effort: "high",
			});
			expect(response).toMatchObject({
				result: { outcome: "accepted", status: "running" },
			});
		},
	);

	it("replays one Skill operation and reports an active-turn conflict without a second dispatch", async () => {
		const fixture = await skillDiscoveryFixture();
		const projection = await fixture.driver.discoverNativeSkills(fixture.read);
		const native = fixture.driver.createNativeSkillCommand(
			nativeSkillCommand(fixture, projection),
		);
		const first = await fixture.driver.execute(native);
		const replay = await fixture.driver.execute(native);
		expect(replay).toEqual(first);
		const conflict = fixture.driver.createNativeSkillCommand(
			nativeSkillCommand(fixture, projection, {
				operationId: "second-skill-execution",
				executionId: "second-skill-execution",
				turnId: "second-skill-turn",
			}),
		);
		await expect(fixture.driver.execute(conflict)).resolves.toMatchObject({
			result: { outcome: "busy" },
		});
		expect(
			fixture.bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
	});

	it("keeps a Skill response-loss operation uncertain without leaking the native error", async () => {
		const fixture = await skillDiscoveryFixture();
		const projection = await fixture.driver.discoverNativeSkills(fixture.read);
		const native = fixture.driver.createNativeSkillCommand(
			nativeSkillCommand(fixture, projection),
		);
		fixture.bridge.rejectNextSelectedTurn({
			code: -32_600,
			message: "synthetic native response loss",
		});
		await expect(fixture.driver.execute(native)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
		});
		const state = await readFile(fixture.path, "utf8");
		expect(state).toContain("acceptanceUncertainOperationKey");
		expect(state).not.toContain("synthetic native response loss");
	});

	it.each([
		["revision", { directoryRevision: "f".repeat(64) }],
		["package digest", { packageDigest: "d".repeat(64) }],
		["manifest digest", { manifestDigest: "e".repeat(64) }],
		["same-name replacement", { capabilitySourceVersion: "9.9.9" }],
	] as const)(
		"fails closed before turn/start when the Skill %s binding drifts",
		async (_reason, override) => {
			const fixture = await skillDiscoveryFixture();
			const projection = await fixture.driver.discoverNativeSkills(
				fixture.read,
			);
			const command = nativeSkillCommand(fixture, projection, override);
			let error: unknown;
			try {
				fixture.driver.createNativeSkillCommand(command);
			} catch (caught) {
				error = caught;
			}
			expect(error).toMatchObject({
				code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
			});
			expect(
				fixture.bridge.requests.some(
					(request) => request.method === "turn/start",
				),
			).toBe(false);
		},
	);

	describe("V5 native Skill text inputs (#2887)", () => {
		const encoded = (value: string) => new TextEncoder().encode(value);
		const fact = (
			bytes: Uint8Array,
			overrides: {
				readonly sha256?: string;
				readonly byteLength?: number;
				readonly mediaType?: string;
			} = {},
		) => ({
			bytes,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			byteLength: bytes.byteLength,
			mediaType: "text/plain",
			...overrides,
		});
		const textFileBridge = (inputs: Readonly<Record<string, unknown>>) => {
			const readNativeTextInput = vi.fn(async (attachmentId: string) => {
				const input = inputs[attachmentId];
				if (input === undefined) throw new Error("missing controlled input");
				return input;
			});
			return {
				readNativeTextInput,
				readInput: async () => {
					throw new Error("unexpected image read");
				},
				revalidate: vi.fn(),
				writeResult: async () => {
					throw new Error("unused");
				},
			};
		};
		const nativeTextFixture = async (
			options: {
				readonly workspaceReadToolVersion?: boolean;
				readonly executionId?: string;
				readonly attachments?: readonly string[];
			} = {},
		) => {
			const directory = await runtimeDirectory();
			const workspace = join(directory, "workspace");
			await mkdir(workspace, { mode: 0o700 });
			const fixture = await skillDiscoveryFixture(undefined, {}, false, {
				directory,
				workspaceReadRoot: workspace,
				...(options.workspaceReadToolVersion === false
					? {}
					: {
							session: (session: Record<string, unknown>) => {
								session.workspaceReadToolVersion = 1;
							},
						}),
			});
			const projection = await fixture.driver.discoverNativeSkills(
				fixture.read,
			);
			const executionId = options.executionId ?? "skill-execution";
			const base = fixture.driver.createNativeSkillCommand(
				nativeSkillCommand(
					fixture,
					projection,
					executionId === "skill-execution"
						? {}
						: {
								operationId: executionId,
								executionId,
								turnId: "skill-turn",
							},
				),
			);
			const command = {
				...base,
				input: {
					text: (base.input as { readonly text: string }).text,
					attachments: [...(options.attachments ?? [])],
				},
			};
			return { fixture, workspace, directory, command, projection };
		};

		it("materializes ordered V5 text inputs under the native cwd and exposes only relative paths", async () => {
			const { fixture, workspace, command, projection } =
				await nativeTextFixture({ attachments: ["file-a", "file-b"] });
			const alpha = "controlled-text-alpha-2887";
			const beta = "controlled-text-beta-2887";
			const bridge = textFileBridge({
				"file-a": fact(encoded(alpha)),
				"file-b": fact(encoded(beta)),
			});

			const accepted = await fixture.driver.execute(command, {
				fileBridge: bridge,
			});
			expect(accepted).toMatchObject({
				result: { outcome: "accepted", status: "running" },
			});
			const start = fixture.bridge.requests.find(
				({ method }) => method === "turn/start",
			);
			const input = (
				start?.params as { input?: readonly unknown[] } | undefined
			)?.input;
			expect(input).toHaveLength(3);
			expect(input?.[0]).toEqual({
				type: "text",
				text: "$workspace-summary summarize files",
			});
			expect(input?.[1]).toMatchObject({
				type: "skill",
				name: "workspace-summary",
			});
			const mapping = input?.[2] as { type?: unknown; text?: unknown };
			expect(mapping.type).toBe("text");
			const mappingText = String(mapping.text);
			expect(mappingText).toContain(
				`.agent-infra-inputs/${command.executionId}/00.txt`,
			);
			expect(mappingText).toContain(
				`.agent-infra-inputs/${command.executionId}/01.txt`,
			);
			expect(mappingText).not.toContain(workspace);
			expect(mappingText).not.toContain("file-a");
			expect(mappingText).not.toContain(alpha);
			expect(bridge.readNativeTextInput.mock.calls.map(([id]) => id)).toEqual([
				"file-a",
				"file-b",
			]);
			expect(bridge.revalidate).toHaveBeenCalled();

			const executionDirectory = join(
				workspace,
				".agent-infra-inputs",
				command.executionId,
			);
			const first = join(executionDirectory, "00.txt");
			const second = join(executionDirectory, "01.txt");
			await expect(readFile(first, "utf8")).resolves.toBe(alpha);
			await expect(readFile(second, "utf8")).resolves.toBe(beta);
			expect((await stat(first)).mode & 0o777).toBe(0o600);
			expect((await stat(second)).mode & 0o777).toBe(0o600);
			expect((await stat(executionDirectory)).mode & 0o777).toBe(0o700);
			expect(
				(await stat(join(workspace, ".agent-infra-inputs"))).mode & 0o777,
			).toBe(0o700);
			const durable = await readFile(fixture.path, "utf8");
			expect(durable).not.toContain(alpha);
			expect(durable).not.toContain(".agent-infra-inputs");
			let journaled = "";
			try {
				for (const entry of await readdir(`${fixture.path}.journals`, {
					recursive: true,
					withFileTypes: true,
				})) {
					if (entry.isFile())
						journaled += await readFile(
							join(entry.parentPath, entry.name),
							"utf8",
						);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			expect(journaled).not.toContain(alpha);
			expect(journaled).not.toContain(".agent-infra-inputs");
			expect(journaled).not.toContain("file-a");

			// The original task text and its parameter digest stay untouched.
			expect(input?.[0]).toEqual({
				type: "text",
				text: "$workspace-summary summarize files",
			});
			expect(createHash("sha256").update("summarize files").digest("hex")).toBe(
				nativeSkillCommand(fixture, projection).parametersDigest,
			);

			await fixture.bridge.emitTurnCompleted("completed");
			await vi.waitFor(async () => {
				await expect(readFile(first)).rejects.toThrow();
				await expect(readFile(second)).rejects.toThrow();
				await expect(stat(executionDirectory)).rejects.toThrow();
				await expect(
					stat(join(workspace, ".agent-infra-inputs")),
				).rejects.toThrow();
			});
		});

		it("removes the materialization when current authorization lapses", async () => {
			const { fixture, workspace, command } = await nativeTextFixture({
				attachments: ["file-a"],
			});
			const bridge = textFileBridge({
				"file-a": fact(encoded("revoked")),
			});
			let revalidations = 0;
			bridge.revalidate.mockImplementation(() => {
				revalidations += 1;
				if (revalidations >= 2)
					throw new RuntimeHostError(
						"RUNTIME_GRANT_INVALID",
						"synthetic revoked lease",
						403,
					);
			});
			await expect(
				fixture.driver.execute(command, { fileBridge: bridge }),
			).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
			await expect(
				stat(join(workspace, ".agent-infra-inputs", command.executionId)),
			).rejects.toThrow();
			expect(
				fixture.bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		});

		it.each([
			["sha256", { sha256: "a".repeat(64) }],
			["byteLength", { byteLength: 4 }],
			["mediaType", { mediaType: "text/markdown" }],
		] as const)(
			"rejects a %s fact mismatch before native submission",
			async (_name, overrides) => {
				const { fixture, workspace, command } = await nativeTextFixture({
					attachments: ["file-a"],
				});
				const bridge = textFileBridge({
					"file-a": fact(encoded("abc"), overrides),
				});
				await expect(
					fixture.driver.execute(command, { fileBridge: bridge }),
				).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
				expect(
					fixture.bridge.requests.some(({ method }) => method === "turn/start"),
				).toBe(false);
				await expect(
					stat(join(workspace, ".agent-infra-inputs", command.executionId)),
				).rejects.toThrow();
			},
		);

		it.each([
			["NUL", new Uint8Array([0x61, 0x00, 0x62])],
			["invalid UTF-8", new Uint8Array([0x61, 0xff])],
		])("rejects %s control bytes", async (_name, bytes) => {
			const { fixture, command } = await nativeTextFixture({
				attachments: ["file-a"],
			});
			const bridge = textFileBridge({ "file-a": fact(bytes) });
			await expect(
				fixture.driver.execute(command, { fileBridge: bridge }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(
				fixture.bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		});

		it("rejects more than four text inputs before reading any of them", async () => {
			const { fixture, command } = await nativeTextFixture({
				attachments: ["file-a", "file-b", "file-c", "file-d", "file-e"],
			});
			const bridge = textFileBridge({});
			await expect(
				fixture.driver.execute(command, { fileBridge: bridge }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(bridge.readNativeTextInput).not.toHaveBeenCalled();
			expect(
				fixture.bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		});

		it("fails closed when the V5 text input port is absent", async () => {
			const { fixture, command } = await nativeTextFixture({
				attachments: ["file-a"],
			});
			const fileBridge = {
				readInput: async () => {
					throw new Error("unexpected image read");
				},
				revalidate: () => {},
				writeResult: async () => {
					throw new Error("unused");
				},
			};
			await expect(
				fixture.driver.execute(command, { fileBridge }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(
				fixture.bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		});

		it("fails closed for V5 text inputs on a Thread without the reader snapshot", async () => {
			const { fixture, command } = await nativeTextFixture({
				workspaceReadToolVersion: false,
				attachments: ["file-a"],
			});
			const bridge = textFileBridge({ "file-a": fact(encoded("bounded")) });
			await expect(
				fixture.driver.execute(command, { fileBridge: bridge }),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(bridge.readNativeTextInput).not.toHaveBeenCalled();
		});

		it("never uses an attachment identifier as a path and rejects an unsafe Execution id", async () => {
			const { fixture, workspace, directory, command } =
				await nativeTextFixture({ attachments: ["../../escape"] });
			const bridge = textFileBridge({
				"../../escape": fact(encoded("bounded-path")),
			});
			await expect(
				fixture.driver.execute(command, { fileBridge: bridge }),
			).resolves.toMatchObject({ result: { outcome: "accepted" } });
			await expect(
				readFile(
					join(workspace, ".agent-infra-inputs", command.executionId, "00.txt"),
					"utf8",
				),
			).resolves.toBe("bounded-path");
			await expect(stat(join(directory, "escape"))).rejects.toThrow();
			expect(bridge.readNativeTextInput).toHaveBeenCalledWith(
				"../../escape",
				expect.any(AbortSignal),
			);

			const unsafe = await nativeTextFixture({
				executionId: "../../escape",
				attachments: ["file-a"],
			});
			const unsafeBridge = textFileBridge({
				"file-a": fact(encoded("unbounded")),
			});
			await expect(
				unsafe.fixture.driver.execute(unsafe.command, {
					fileBridge: unsafeBridge,
				}),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(unsafeBridge.readNativeTextInput).not.toHaveBeenCalled();
			await expect(
				stat(join(unsafe.workspace, ".agent-infra-inputs")),
			).rejects.toThrow();
		});

		it("removes the materialization after a confirmed cancel", async () => {
			const { fixture, workspace, command } = await nativeTextFixture({
				attachments: ["file-a"],
			});
			const bridge = textFileBridge({
				"file-a": fact(encoded("cancel-me")),
			});
			const accepted = await fixture.driver.execute(command, {
				fileBridge: bridge,
			});
			const executionDirectory = join(
				workspace,
				".agent-infra-inputs",
				command.executionId,
			);
			await expect(
				readFile(join(executionDirectory, "00.txt"), "utf8"),
			).resolves.toBe("cancel-me");
			fixture.bridge.completeOnInterrupt("interrupted");
			await fixture.driver.execute({
				schemaVersion: 1,
				kind: "stop",
				operationId: "stop-skill-execution",
				agentId: "agent-1",
				conversationId: "conversation-1",
				executionId: command.executionId,
				turnId: "skill-turn",
				sessionGeneration: 1,
				nativeSessionRef: accepted.nativeSessionRef,
			});
			await vi.waitFor(async () => {
				await expect(stat(executionDirectory)).rejects.toThrow();
			});
		});

		it("does not rematerialize a replayed or unknown Execution after restart", async () => {
			const { fixture, workspace, command } = await nativeTextFixture({
				attachments: ["file-a"],
			});
			const firstBridge = textFileBridge({
				"file-a": fact(encoded("restart-me")),
			});
			await expect(
				fixture.driver.execute(command, { fileBridge: firstBridge }),
			).resolves.toMatchObject({ result: { outcome: "accepted" } });
			const executionDirectory = join(
				workspace,
				".agent-infra-inputs",
				command.executionId,
			);
			await expect(
				readFile(join(executionDirectory, "00.txt"), "utf8"),
			).resolves.toBe("restart-me");
			await fixture.driver.close();
			await expect(stat(executionDirectory)).rejects.toThrow();

			const replayed = await fixture.reopen();
			const replayBridge = textFileBridge({
				"file-a": fact(encoded("restart-me")),
			});
			await expect(
				replayed.driver.execute(command, { fileBridge: replayBridge }),
			).resolves.toMatchObject({ result: { outcome: "accepted" } });
			expect(replayBridge.readNativeTextInput).not.toHaveBeenCalled();
			await expect(stat(executionDirectory)).rejects.toThrow();
			await replayed.driver.close();

			// Simulate a crash after the operation was prepared but before submission.
			const state = JSON.parse(await readFile(fixture.path, "utf8")) as {
				sessions: Record<
					string,
					{
						executions: Record<string, unknown>;
						journals?: Record<string, unknown>;
						archivedJournals?: Record<string, unknown>;
						activeExecutionId?: string;
						eventSequence?: number;
					}
				>;
				operations: Record<string, Record<string, unknown>>;
			};
			const session = state.sessions[fixture.nativeSessionRef];
			if (!session) throw new Error("missing Skill session");
			delete session.executions[command.executionId];
			delete session.journals;
			delete session.archivedJournals;
			delete session.activeExecutionId;
			delete session.eventSequence;
			const operation = Object.values(state.operations).find(
				(entry) =>
					(entry.record as { readonly operationId?: unknown } | undefined)
						?.operationId === command.executionId,
			);
			if (!operation) throw new Error("missing accepted operation");
			operation.state = "prepared";
			delete operation.record;
			delete operation.admissionPending;
			delete operation.admissionRecoveryPending;
			await writeFile(fixture.path, JSON.stringify(state));
			const unknown = await fixture.reopen();
			const unknownBridge = textFileBridge({
				"file-a": fact(encoded("restart-me")),
			});
			await expect(
				unknown.driver.execute(command, { fileBridge: unknownBridge }),
			).resolves.toMatchObject({ result: { outcome: "unknown" } });
			expect(unknownBridge.readNativeTextInput).not.toHaveBeenCalled();
			await expect(stat(executionDirectory)).rejects.toThrow();
			await unknown.driver.close();
		});

		it("keeps rejecting text attachments on the non-Skill image path", async () => {
			const directory = await runtimeDirectory();
			const bridge = new TestCodexBridge();
			const driver = await openDriver(join(directory, "driver.json"), bridge);
			drivers.push(driver);
			const bytes = encoded("plain");
			const readNativeTextInput = vi.fn();
			const fileBridge = {
				readNativeTextInput,
				readInput: async (fileId: string) => ({
					fileId,
					descriptor: {
						name: "note.txt",
						mediaType: "text/plain",
						sizeBytes: bytes.byteLength,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(bytes);
							controller.close();
						},
					}),
				}),
				revalidate: () => {},
				writeResult: async () => {
					throw new Error("unused");
				},
			};
			await expect(
				driver.execute(
					submitCommand({
						input: { text: "describe this file", attachments: ["file-a"] },
					}),
					{ fileBridge },
				),
			).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
			expect(readNativeTextInput).not.toHaveBeenCalled();
			expect(
				bridge.requests.some(({ method }) => method === "turn/start"),
			).toBe(false);
		});
	});
});
class SkillDiscoveryBridge extends TestCodexBridge {
	launch?: CodexSkillLaunchProvenance;
	metadata: Record<string, unknown> = {
		name: "workspace-summary",
		description:
			"显式选择本 Skill 后，读取当前授权工作区中的指定文本文件并给出有来源依据的摘要。",
		path: "/opt/codex/agent-infra-skills/workspace-summary/SKILL.md",
		scope: "user",
		enabled: true,
		pluginId: null,
	};
	result?: unknown;
	setResult: unknown = {};
	setError?: number;
	holdSet = false;
	beforeResponse?: (method: string) => void;
	holdList = false;
	held: CodexAppServerFrame[] = [];
	listError?: number;
	listSendFailure?: () => Promise<void>;
	closedCount = 0;

	nativeSkillLaunch() {
		if (!this.launch || this.closedCount) throw new Error("No current launch");
		return this.launch;
	}

	get [codexSkillLaunch]() {
		return this.nativeSkillLaunch();
	}

	override async send(frame: CodexAppServerFrame) {
		const method = frame.method;
		if (
			method !== "skills/extraRoots/set" &&
			method !== "skills/list" &&
			method !== "thread/read"
		) {
			if (typeof method === "string") this.beforeResponse?.(method);
			return super.send(frame);
		}
		this.requests.push({ method, params: frame.params });
		if (method === "skills/extraRoots/set") {
			void this.emitFrame({ method: "skills/changed", params: {} });
			this.beforeResponse?.(method);
			if (!this.holdSet)
				void this.emitFrame(
					this.setError === undefined
						? { id: frame.id, result: this.setResult }
						: {
								id: frame.id,
								error: { code: this.setError, message: "private /secret/root" },
							},
				);
		} else if (method === "skills/list") {
			if (this.listSendFailure) return this.listSendFailure();
			if (this.holdList) this.held.push(frame);
			else this.release(frame);
		} else
			void this.emitFrame({
				id: frame.id,
				result: {
					thread: {
						id: this.nativeThreadId,
						status: { type: "notLoaded" },
						turns: [],
					},
				},
			});
	}

	release(frame = this.held.shift()) {
		if (!frame) throw new Error("Missing held Skill read");
		this.beforeResponse?.("skills/list");
		void this.emitFrame(
			this.listError === undefined
				? {
						id: frame.id,
						result: this.result ?? {
							data: [
								{
									cwd: this.launch?.cwd,
									skills: [this.metadata],
									errors: [],
								},
							],
						},
					}
				: {
						id: frame.id,
						error: { code: this.listError, message: "private /secret/skill" },
					},
		);
	}

	override async close() {
		this.closedCount++;
		await super.close();
	}
}

async function skillDiscoveryFixture(
	configure?: (
		bridge: SkillDiscoveryBridge,
		config: {
			config: Record<string, unknown>;
			origins: Record<string, unknown>;
		},
	) => void,
	optionsOverride: Partial<CodexRuntimeDriverOptions> = {},
	fresh = false,
	seed?: {
		readonly directory?: string;
		readonly workspaceReadRoot?: string;
		readonly session?: (session: Record<string, unknown>) => void;
	},
) {
	const directory = seed?.directory ?? (await runtimeDirectory());
	const seeded = await seedNativeCommandState(
		directory,
		"codex-native-thread-private",
	);
	if (fresh) await rm(seeded.path);
	else if (seed?.session) {
		const state = JSON.parse(await readFile(seeded.path, "utf8")) as {
			sessions: Record<string, Record<string, unknown>>;
		};
		const session = state.sessions[seeded.nativeSessionRef];
		if (!session) throw new Error("missing seeded Skill session");
		seed.session(session);
		await writeFile(seeded.path, JSON.stringify(state));
	}
	const options: CodexRuntimeDriverOptions = {
		...driverOptions(seeded.path),
		nativeLane: "official-model-only",
		configVersion: "config-1",
		installedSkill: installedSkillDescriptor("config-1"),
		modelOptions: driverOptions(seeded.path).modelOptions.map((model) => ({
			...model,
			...upstreamModelAccess,
		})),
		authorizeExternalAction: async () => {
			throw new Error("Unexpected business HTTP");
		},
		...optionsOverride,
	};
	const openWith = async (bridge: SkillDiscoveryBridge) => {
		const driver = await RuntimeBindingDriver.openBound(
			options,
			async (launch) => {
				if (!launch.modelAccess) throw new Error("Missing model access");
				bridge.launch = Object.freeze({
					transport: bridge,
					processId: "controlled-process-1",
					conversationKey: launch.conversationKey,
					cwd:
						seed?.workspaceReadRoot ??
						join(directory, "actual-spawn-workspace"),
					bundledSkillsDisabled: launch.disableBundledSkills === true,
				});
				const result = modelAccessConfigReadResult(launch.modelAccess) as {
					config: Record<string, unknown>;
					origins: Record<string, unknown>;
				};
				const config = result.config as Record<string, unknown>;
				applyOfficialLaneConfig(result);
				if (launch.disableBundledSkills) {
					config.skills = { bundled: { enabled: false } };
					result.origins["skills.bundled.enabled"] = sessionFlagOrigin();
				}
				configure?.(bridge, result);
				bridge.setConfigReadResult(result);
				return bridge;
			},
		);
		drivers.push(driver);
		return driver;
	};
	const bridge = new SkillDiscoveryBridge();
	const driver = await openWith(bridge);
	const abort = new AbortController();
	const read = {
		nativeSessionRef: seeded.nativeSessionRef,
		signal: abort.signal,
		expiresAt: Date.now() + 10_000,
		assertCurrent: () => seeded.binding,
		revalidate: async () => seeded.binding,
	} satisfies CodexNativeCommandReadContext;
	const reopen = async () => {
		const reopenedBridge = new SkillDiscoveryBridge();
		const reopenedDriver = await openWith(reopenedBridge);
		return { driver: reopenedDriver, bridge: reopenedBridge };
	};
	return { ...seeded, driver, bridge, read, abort, directory, reopen };
}

describe("installed Codex Skill complete discovery (controlled behavior only)", () => {
	it("uses one pre-read and one post-projection current query for warm V1 skills", async () => {
		const f = await skillDiscoveryFixture();
		await f.driver.readNativeMetadataV1("skills", f.read);
		const revalidate = vi.fn(f.read.revalidate);
		f.read.revalidate = revalidate;
		await expect(
			f.driver.readNativeMetadataV1("skills", f.read),
		).resolves.toMatchObject({
			selector: "skills",
			capabilities: [{ kind: "skill" }],
		});
		expect(revalidate).toHaveBeenCalledTimes(2);
	});

	it("rejects a same-name mounted and fixed Skill under the original metadata authorization", async () => {
		const f = await skillDiscoveryFixture();
		const root = join(f.directory, "deployment-view");
		const key = codexConversationKey(f.read.assertCurrent().scope);
		const base = join(root, key, ".agents");
		const owner = join(base, "skills", "weekly-format");
		await mkdir(owner, { recursive: true });
		await writeFile(
			join(owner, "SKILL.md"),
			"---\nname: workspace-summary\ndescription: Owner weekly report.\n---\nPrivate fixture.",
		);
		await writeFile(join(base, "sha256"), "c".repeat(64));
		executorFilesystem.deploymentRoot = root;
		try {
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{ code: "RUNTIME_SKILL_SOURCE_CONFLICT" },
			);
			expect(
				f.bridge.requests.filter(
					({ method }) => method === "skills/extraRoots/set",
				),
			).toHaveLength(1);
			expect(
				f.bridge.requests.some(
					({ method }) =>
						method === "skills/config/write" || method === "turn/start",
				),
			).toBe(false);
		} finally {
			executorFilesystem.deploymentRoot = undefined;
		}
	});

	it.each(["command", "skill"] as const)(
		"invokes the discovered %s through Host V4 under a new Execution",
		async (kind) => {
			const f = await skillDiscoveryFixture(undefined, {}, true);
			const keys = generateKeyPairSync("ed25519");
			const store = await FileRuntimeStore.open(join(f.directory, "host.json"));
			const host = await RuntimeHost.open({
				store,
				driver: f.driver,
				grantValidation: { expectedIssuer: "platform-fixture" },
				allowLegacyBusiness: false,
				validateGrantV4: createRuntimeExecutionGrantValidatorV4(
					new Map([["fixture", keys.publicKey]]),
					{
						expectedIssuer: "platform-fixture",
						expectedWorkerId: "worker-fixture",
					},
				),
			});
			const deliver = <T extends RuntimeBusinessRequestV4>(request: T) => {
				const now = Date.now();
				const claims = RuntimeBusinessGrantClaimsV4Schema.parse({
					schemaVersion: 4,
					issuer: "platform-fixture",
					audience: "runtime_host",
					workerId: "worker-fixture",
					issuedAt: now,
					expiresAt: now + 30_000,
					grantId: request.requestId,
					principal: request.principal,
					executionSource: request.executionSource,
					channelId: request.channelId,
					agentId: request.agentId,
					conversationId: request.conversationId,
					executionId: request.executionId,
					turnId: request.turnId,
					sessionGeneration: request.sessionGeneration,
					traceId: request.traceId,
					hostSessionRef: request.hostSessionRef,
					operation: request.operation,
					relayKeyBinding: request.keyBinding,
					requestDigest: createHash("sha256")
						.update(runtimeRequestSigningPayloadV4(request))
						.digest("hex"),
					purpose: "business",
					authorizationRecordId: `authorization:${request.executionId}`,
					allowedCommands: [
						"selection" in request ? "turn.submit" : "native-capability.invoke",
					],
					attachments: [],
				});
				const header = Buffer.from(
					JSON.stringify({
						alg: "EdDSA",
						kid: "fixture",
						typ: "runtime-execution+jws",
					}),
				).toString("base64url");
				const payload = Buffer.from(JSON.stringify(claims)).toString(
					"base64url",
				);
				const token = `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")}`;
				return {
					businessRequest: { ...request, grant: { ...request.grant, token } },
					privateKeyField: {
						schemaVersion: 1 as const,
						context: {
							requestId: request.requestId,
							grantId: claims.grantId,
							requestDigest: claims.requestDigest,
							traceId: request.traceId,
							principal: request.principal,
							executionSource: request.executionSource,
							channelId: request.channelId,
							agentId: request.agentId,
							conversationId: request.conversationId,
							executionId: request.executionId,
							turnId: request.turnId,
							sessionGeneration: request.sessionGeneration,
							hostSessionRef: request.hostSessionRef,
							operation: request.operation,
							keyBinding: request.keyBinding,
						},
						keyDelivery: { relayKey: "synthetic-frozen-key" },
					},
				};
			};
			const original = RuntimeSubmitTurnRequestV4Schema.parse({
				schemaVersion: 4,
				requestId: "ordinary-request",
				traceId: "ordinary-trace",
				principal: f.binding.principal,
				...f.binding.scope,
				executionSource: "web",
				channelId: "web",
				turnId: "platform-turn-1",
				hostSessionRef: null,
				operation: {
					kind: "execution",
					id: f.binding.scope.executionId,
					deliveryFence: 1,
					executionDeliveryFence: 1,
				},
				grant: {
					schemaVersion: 4,
					format: "runtime-execution-jws",
					token: "a.b.c",
				},
				keyBinding: {
					purpose: "personal",
					subjectId: f.binding.principal.id,
					ciphertextRef: "key-1",
					version: 1,
				},
				input: { text: "controlled original", attachments: [] },
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			});
			try {
				const submitted = await host.submitTurnV4(deliver(original));
				expect(submitted.result).toEqual({
					outcome: "accepted",
					status: "running",
				});
				const nativeSessionRef = store.nativeSessionRef(
					submitted.hostSessionRef,
				);
				if (!nativeSessionRef)
					throw new Error("missing accepted native Session");
				f.read.nativeSessionRef = nativeSessionRef;
				f.bridge.setTurnStatus("completed");
				expect(
					await f.driver.getStatus(nativeSessionRef, original.executionId),
				).toBe("completed");
				await store.resolveOperation(
					submitted.hostSessionRef,
					original.executionId,
					{ outcome: "accepted", status: "completed" },
					nativeSessionRef,
				);
				const selector = kind === "command" ? "commands" : "skills";
				const directory = await f.driver.readNativeMetadataV1(selector, f.read);
				if (directory.selector === "status")
					throw new Error("missing directory");
				const capability = directory.capabilities[0];
				if (!capability) throw new Error("missing capability");
				const { input: _input, selection: _selection, ...context } = original;
				const parameters = kind === "command" ? "" : "summarize files";
				const request = RuntimeNativeCapabilityRequestV4Schema.parse({
					...context,
					requestId: `invoke-${kind}`,
					executionId: `new-${kind}-execution`,
					turnId: `new-${kind}-turn`,
					hostSessionRef: submitted.hostSessionRef,
					operation: {
						kind: "execution",
						id: `new-${kind}-execution`,
						deliveryFence: 2,
						executionDeliveryFence: 2,
					},
					capabilityId: capability.id,
					capabilityKind: kind,
					directoryRevision: directory.revision,
					capabilitySourceVersion: capability.source.version,
					parameters,
					parametersDigest: createHash("sha256")
						.update(parameters)
						.digest("hex"),
				});
				if (kind === "skill")
					f.bridge.setTurnsListResult({
						data: [
							{ id: f.bridge.nativeTurnId, status: "completed", items: [] },
							{
								id: `${f.bridge.nativeTurnId}-2`,
								status: "inProgress",
								items: [],
							},
						],
					});
				const accepted = await host.nativeCapabilityV4(deliver(request));
				expect(accepted.result).toMatchObject({ outcome: "accepted" });
				const starts = f.bridge.requests.filter(
					(entry) =>
						entry.method === "turn/start" &&
						(entry.params as { clientUserMessageId?: string })
							?.clientUserMessageId === request.executionId,
				);
				expect(starts).toHaveLength(kind === "skill" ? 1 : 0);
				if (kind === "skill")
					expect(starts[0]?.params).toMatchObject({
						clientUserMessageId: request.executionId,
						input: [
							{ type: "text", text: "$workspace-summary summarize files" },
							{
								type: "skill",
								name: "workspace-summary",
								path: f.bridge.metadata.path,
							},
						],
					});
				if (kind === "command") {
					expect(accepted.result).toMatchObject({ status: "completed" });
					const commandBinding = {
						...f.binding,
						scope: { ...f.binding.scope, executionId: request.executionId },
					};
					const normalRead = {
						...f.read,
						assertCurrent: () => commandBinding,
						revalidate: async () => commandBinding,
					};
					expect(normalRead).not.toHaveProperty("allowUnboundExecution");
					const commandBytes = await readFile(f.path, "utf8");
					const nativeKey = JSON.stringify([
						original.agentId,
						original.conversationId,
						original.sessionGeneration,
						"native-command",
						request.executionId,
					]);
					type CommandState = {
						sessions: Record<
							string,
							{
								activeExecutionId?: string;
								executions: Record<string, { status: string }>;
							}
						>;
						operations: Record<
							string,
							{
								configVersion?: unknown;
								state: string;
								nativeSessionRef: string;
								executionId?: string;
								record?: unknown;
							}
						>;
					};
					const saved = JSON.parse(commandBytes) as CommandState;
					expect(saved.operations[nativeKey]?.configVersion).toBe("config-1");
					expect(
						saved.sessions[nativeSessionRef]?.executions,
					).not.toHaveProperty(request.executionId);
					for (const nextSelector of ["commands", "skills", "status"] as const)
						expect(
							await f.driver.readNativeMetadataV1(nextSelector, normalRead),
						).toMatchObject({ selector: nextSelector });
					const skillDirectory = await f.driver.readNativeMetadataV1(
						"skills",
						normalRead,
					);
					if (skillDirectory.selector === "status")
						throw new Error("missing command-bound Skill directory");
					const skill = skillDirectory.capabilities.find(
						(entry) => entry.kind === "skill",
					);
					if (!skill) throw new Error("missing command-bound Skill");
					expect(await readFile(f.path, "utf8")).toBe(commandBytes);
					const commandOperation = (state: CommandState) => {
						const operation = state.operations[nativeKey];
						if (!operation) throw new Error("missing saved native command");
						return operation;
					};
					const invalidFacts: [string, (state: CommandState) => void][] = [
						[
							"legacy missing configuration",
							(state) => delete commandOperation(state).configVersion,
						],
						[
							"wrong configuration",
							(state) => {
								commandOperation(state).configVersion = "different-config";
							},
						],
						[
							"malformed configuration",
							(state) => {
								commandOperation(state).configVersion = 42;
							},
						],
						[
							"missing accepted record",
							(state) => delete commandOperation(state).record,
						],
						[
							"prepared command",
							(state) => {
								commandOperation(state).state = "prepared";
								delete commandOperation(state).record;
							},
						],
						[
							"another native Session",
							(state) => {
								commandOperation(state).nativeSessionRef =
									"another-native-session";
							},
						],
						[
							"another Execution",
							(state) => {
								commandOperation(state).executionId = "another-execution";
							},
						],
						[
							"missing operation key",
							(state) => {
								delete state.operations[nativeKey];
							},
						],
						[
							"active Turn conflict",
							(state) => {
								const session = state.sessions[nativeSessionRef];
								const execution = session?.executions[original.executionId];
								if (!session || !execution)
									throw new Error("missing original Turn");
								session.activeExecutionId = original.executionId;
								execution.status = "running";
							},
						],
					];
					for (const [label, change] of invalidFacts) {
						const requests = f.bridge.requests.length;
						const read = DurableJsonFile.prototype.read;
						const altered = vi
							.spyOn(DurableJsonFile.prototype, "read")
							.mockImplementation(function (this: DurableJsonFile<unknown>) {
								const state = read.call(this) as CommandState;
								change(state);
								return state;
							});
						try {
							const readSaved = () =>
								(
									f.driver as unknown as { readState(): CommandState }
								).readState();
							if (label === "legacy missing configuration")
								expect(commandOperation(readSaved()).record).toEqual(
									commandOperation(saved).record,
								);
							if (label === "malformed configuration")
								expect(readSaved).toThrow();
							await expect(
								f.driver.readNativeMetadataV1("commands", normalRead),
								label,
							).rejects.toBeInstanceOf(Error);
							expect(f.bridge.requests, label).toHaveLength(requests);
						} finally {
							altered.mockRestore();
						}
						expect(await readFile(f.path, "utf8")).toBe(commandBytes);
					}
					const following = RuntimeNativeCapabilityRequestV4Schema.parse({
						...context,
						requestId: "after-command-skill-request",
						executionId: "after-command-skill-execution",
						turnId: "after-command-skill-turn",
						hostSessionRef: submitted.hostSessionRef,
						operation: {
							kind: "execution",
							id: "after-command-skill-execution",
							deliveryFence: 3,
							executionDeliveryFence: 3,
						},
						capabilityId: skill.id,
						capabilityKind: "skill",
						directoryRevision: skillDirectory.revision,
						capabilitySourceVersion: skill.source.version,
						parameters: "summarize files",
						parametersDigest: createHash("sha256")
							.update("summarize files")
							.digest("hex"),
					});
					f.bridge.setTurnsListResult({
						data: [
							{ id: f.bridge.nativeTurnId, status: "completed", items: [] },
							{
								id: `${f.bridge.nativeTurnId}-2`,
								status: "inProgress",
								items: [],
							},
						],
					});
					expect(
						(await host.nativeCapabilityV4(deliver(following))).result,
					).toMatchObject({ outcome: "accepted" });
					expect(
						f.bridge.requests.filter(
							(entry) =>
								entry.method === "turn/start" &&
								(entry.params as { clientUserMessageId?: string })
									?.clientUserMessageId === following.executionId,
						),
					).toHaveLength(1);
				}
			} finally {
				await host.close();
				await store.close();
			}
		},
	);

	it.each(["commands", "skills"] as const)(
		"keeps the selected %s directory stable for a newly admitted Execution",
		async (selector) => {
			const f = await skillDiscoveryFixture();
			const discovered = await f.driver.readNativeMetadataV1(selector, f.read);
			const binding = {
				...f.binding,
				scope: { ...f.binding.scope, executionId: "new-native-execution" },
			};
			const invoked = await f.driver.readNativeMetadataV1(selector, {
				...f.read,
				allowUnboundExecution: true,
				assertCurrent: () => binding,
				revalidate: async () => binding,
			});
			expect(invoked).toEqual(discovered);
		},
	);

	it("rejects Applied Skill body drift even when Codex reports the same metadata", async () => {
		const directory = await runtimeDirectory();
		const root = await realpath(directory);
		const name = "hub-skill";
		const targetPath = `.agents/skills/${name}`;
		const parent = join(root, targetPath);
		const path = join(parent, "SKILL.md");
		const body = "# Expected Skill\n";
		const packageDigest = "d".repeat(64);
		const skillDirectory = createFilesystemRuntimeSkillDirectoryV1({
			root,
			agentId: "agent-1",
			agentVersion: "version-1",
			generationId: "f".repeat(64),
			projections: [
				{
					schemaVersion: 1,
					agentId: "agent-1",
					agentVersion: "version-1",
					skillVersion: {
						schemaVersion: 1,
						skillId: "skill-1",
						skillVersionId: "skill-version-1",
						provider: "skillhub",
						version: "1.0.0",
						packageObjectVersion: "object-1",
						packageDigest,
						manifestDigest: "e".repeat(64),
						signatureDigest: "a".repeat(64),
					},
					manifest: {
						schemaVersion: 1,
						name,
						version: "1.0.0",
						entryPath: "SKILL.md",
						files: [
							{
								path: "SKILL.md",
								sizeBytes: Buffer.byteLength(body),
								sha256: createHash("sha256").update(body).digest("hex"),
							},
						],
						packageDigest,
					},
					targetPath,
					readOnly: true,
					grant: {
						schemaVersion: 1,
						tools: [],
						connections: [],
						fileRoots: [],
						networkOrigins: [],
						scripts: false,
					},
				},
			],
		});
		const f = await skillDiscoveryFixture(undefined, {
			skillDirectory,
			installedSkill: undefined,
		});
		const folders = [parent, dirname(parent), join(root, ".agents"), root];
		await mkdir(parent, { recursive: true });
		await writeFile(path, body, { mode: 0o444 });
		for (const folder of folders) await chmod(folder, 0o555);
		f.bridge.result = {
			data: [
				{
					cwd: join(f.directory, "actual-spawn-workspace"),
					errors: [],
					skills: [
						{
							name,
							description: "verified hub skill",
							path: `/opt/agent-infra-skill-hub/${targetPath}/SKILL.md`,
							scope: "project",
							enabled: true,
							pluginId: null,
						},
					],
				},
			],
		};
		try {
			await expect(
				f.driver.readNativeMetadataV1("skills", f.read),
			).resolves.toMatchObject({
				capabilities: [{ name }],
			});
			await chmod(path, 0o644);
			await writeFile(path, body.replace("Expected", "Tampered"));
			await chmod(path, 0o444);
			await expect(
				f.driver.readNativeMetadataV1("skills", f.read),
			).rejects.toMatchObject({
				code: "RUNTIME_SKILL_DIRECTORY_UNAVAILABLE",
			});
		} finally {
			for (const folder of folders) await chmod(folder, 0o755);
			await chmod(path, 0o644);
		}
	});

	it("merges fixed and Hub roots and rejects same-name overlap", async () => {
		const hubEntry = {
			schemaVersion: 1 as const,
			name: "hub-skill",
			version: "1.0.0",
			packageDigest: "d".repeat(64),
			manifestDigest: "e".repeat(64),
			targetPath: ".agents/skills/hub-skill",
			readOnly: true as const,
		};
		const directory: RuntimeFilesystemSkillDirectoryV1 = {
			generationId: "f".repeat(64),
			nativeRoot: "/opt/agent-infra-skill-hub",
			findSkills: () => [hubEntry],
			nativeSkillPaths: () => [
				"/opt/agent-infra-skill-hub/.agents/skills/hub-skill/SKILL.md",
			],
			readSkill: async () => new Uint8Array(),
		};
		const f = await skillDiscoveryFixture(undefined, {
			skillDirectory: directory,
		});
		f.bridge.result = {
			data: [
				{
					cwd: join(f.directory, "actual-spawn-workspace"),
					errors: [],
					skills: [
						f.bridge.metadata,
						{
							name: "hub-skill",
							description: "verified hub skill",
							path: "/opt/agent-infra-skill-hub/.agents/skills/hub-skill/SKILL.md",
							scope: "project",
							enabled: true,
							pluginId: null,
						},
					],
				},
			],
		};
		const discovered = await f.driver.discoverNativeSkills(f.read);
		expect(discovered.capabilities.map((entry) => entry.name)).toEqual([
			"workspace-summary",
			"hub-skill",
		]);
		expect(
			f.bridge.requests.find(
				(request) => request.method === "skills/extraRoots/set",
			)?.params,
		).toEqual({
			extraRoots: [
				"/opt/codex/agent-infra-skills",
				"/opt/agent-infra-skill-hub/.agents/skills",
			],
		});

		const overlap = await skillDiscoveryFixture(undefined, {
			skillDirectory: {
				...directory,
				findSkills: () => [{ ...hubEntry, name: "workspace-summary" }],
			},
		});
		overlap.bridge.result = f.bridge.result;
		await expect(
			overlap.driver.discoverNativeSkills(overlap.read),
		).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
		});
	});

	it("uses the default Hub root when the verified directory omits nativeRoot", async () => {
		const hubEntry = {
			schemaVersion: 1 as const,
			name: "hub-skill",
			version: "1.0.0",
			packageDigest: "d".repeat(64),
			manifestDigest: "e".repeat(64),
			targetPath: ".agents/skills/hub-skill",
			readOnly: true as const,
		};
		const f = await skillDiscoveryFixture(undefined, {
			skillDirectory: {
				generationId: "f".repeat(64),
				findSkills: () => [hubEntry],
				nativeSkillPaths: () => [
					"/opt/agent-infra-skill-hub/.agents/skills/hub-skill/SKILL.md",
				],
				readSkill: async () => new Uint8Array(),
			},
		});
		f.bridge.result = {
			data: [
				{
					cwd: join(f.directory, "actual-spawn-workspace"),
					errors: [],
					skills: [
						f.bridge.metadata,
						{
							name: "hub-skill",
							description: "verified hub skill",
							path: "/opt/agent-infra-skill-hub/.agents/skills/hub-skill/SKILL.md",
							scope: "project",
							enabled: true,
							pluginId: null,
						},
					],
				},
			],
		};
		const discovered = await f.driver.discoverNativeSkills(f.read);
		expect(discovered.capabilities.map((entry) => entry.name)).toContain(
			"hub-skill",
		);
		expect(
			f.bridge.requests.find(
				(request) => request.method === "skills/extraRoots/set",
			)?.params,
		).toEqual({
			extraRoots: [
				"/opt/codex/agent-infra-skills",
				"/opt/agent-infra-skill-hub/.agents/skills",
			],
		});
	});

	it.each(["null metadata", "null interface fields"])(
		"admits the official absent %s shape without accepting assets or dependencies",
		async (kind) => {
			const f = await skillDiscoveryFixture();
			Object.assign(f.bridge.metadata, {
				shortDescription: null,
				interface:
					kind === "null metadata"
						? null
						: {
								displayName: null,
								shortDescription: null,
								iconSmall: null,
								iconLarge: null,
								iconSmallUrl: null,
								iconLargeUrl: null,
								brandColor: null,
								defaultPrompt: null,
							},
				dependencies: null,
			});
			await expect(
				f.driver.discoverNativeSkills(f.read),
			).resolves.toMatchObject({
				capabilities: [
					{
						availability: "discovered",
						description:
							"显式选择本 Skill 后，读取当前授权工作区中的指定文本文件并给出有来源依据的摘要。",
					},
				],
			});
		},
	);

	it("rejects a supplier description that does not match the trusted fixed package", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.metadata.description =
			"private conversation body with correct Skill identity";
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
			message: expect.not.stringMatching(/private|conversation|body/),
		});
	});

	it("rejects description approval when the trusted package entry digest is a different package", async () => {
		const descriptor = installedSkillDescriptor("config-1");
		descriptor.manifest.files[0].sha256 = "b".repeat(64);
		const f = await skillDiscoveryFixture(undefined, {
			installedSkill: descriptor,
		});
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
		});
	});

	it.each(
		[
			"initialize",
			"config/read",
			"skills/extraRoots/set",
			"skills/list",
			"projection",
		].flatMap((stage) =>
			["directory", "V1"].map((reader) => ({ stage, reader })),
		),
	)(
		"awaits async current authority after $stage in $reader before admitting the next Skill dependency",
		async ({ stage, reader }) => {
			const f = await skillDiscoveryFixture();
			let projected = false;
			Object.defineProperty(f.bridge.metadata, "description", {
				enumerable: true,
				get: () => {
					projected = true;
					return "显式选择本 Skill 后，读取当前授权工作区中的指定文本文件并给出有来源依据的摘要。";
				},
			});
			const held = Promise.withResolvers<typeof f.binding>();
			let reached = false;
			f.read.revalidate = async () => {
				if (
					stage === "projection"
						? projected
						: f.bridge.requests.at(-1)?.method === stage
				) {
					reached = true;
					return held.promise;
				}
				return f.binding;
			};
			const query =
				reader === "V1"
					? f.driver.readNativeMetadataV1("skills", f.read)
					: f.driver.discoverNativeSkills(f.read);
			const rejected = expect(query).rejects.toMatchObject({
				code: "RUNTIME_GRANT_INVALID",
			});
			await vi.waitFor(() => expect(reached).toBe(true));
			const requests = [...f.bridge.requests];
			held.resolve({
				...f.binding,
				principal: { kind: "user", id: "remote-revoked-reader" },
			});
			await rejected;
			expect(f.bridge.requests).toEqual(requests);
		},
	);

	it.each(["epoch", "process"])(
		"checks the original Skill %s after awaiting current authority at final projection",
		async (kind) => {
			const f = await skillDiscoveryFixture();
			let projected = false;
			Object.defineProperty(f.bridge.metadata, "description", {
				enumerable: true,
				get: () => {
					projected = true;
					return "显式选择本 Skill 后，读取当前授权工作区中的指定文本文件并给出有来源依据的摘要。";
				},
			});
			const held = Promise.withResolvers<typeof f.binding>();
			let reached = false;
			f.read.revalidate = async () => {
				if (projected) {
					reached = true;
					return held.promise;
				}
				return f.binding;
			};
			const query = f.driver.discoverNativeSkills(f.read);
			const rejected = expect(query).rejects.toMatchObject({
				code: "RUNTIME_CODEX_SKILL_DIRECTORY_STALE",
			});
			await vi.waitFor(() => expect(reached).toBe(true));
			if (kind === "epoch")
				await f.bridge.emitFrame({ method: "skills/changed", params: {} });
			else if (f.bridge.launch)
				f.bridge.launch = Object.freeze({
					...f.bridge.launch,
					processId: "foreign-process",
				});
			held.resolve(f.binding);
			await rejected;
			expect(f.bridge.closedCount).toBe(0);
		},
	);

	it("bounds a cached Skill query awaiting current confirmation and preserves its ordinary RPC", async () => {
		const f = await skillDiscoveryFixture();
		await f.driver.discoverNativeSkills(f.read);
		const held = Promise.withResolvers<typeof f.binding>();
		let reached = false;
		f.read.revalidate = async () => {
			if (f.bridge.requests.at(-1)?.method === "skills/list") {
				reached = true;
				return held.promise;
			}
			return f.binding;
		};
		const before = f.bridge.requests.length;
		const query = f.driver.discoverNativeSkills(f.read);
		const rejected = expect(query).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		await vi.waitFor(() => expect(reached).toBe(true));
		f.abort.abort();
		await rejected;
		held.resolve(f.binding);
		f.read.revalidate = async () => f.binding;
		await expect(
			f.driver.discoverNativeCommands({
				...f.read,
				signal: new AbortController().signal,
			}),
		).resolves.toBeDefined();
		expect(
			f.bridge.requests
				.slice(before)
				.filter((request) => request.method === "skills/list"),
		).toEqual([]);
		expect(f.bridge.closedCount).toBe(0);
	});

	it("consumes actual spawn provenance, admits complete directory and sets roots only once", async () => {
		const f = await skillDiscoveryFixture();
		const first = await f.driver.discoverNativeSkills(f.read);
		const second = await f.driver.discoverNativeSkills(f.read);
		expect(second).toEqual(first);
		expect(first.capabilities[0]).toMatchObject({
			name: "workspace-summary",
			kind: "skill",
			availability: "discovered",
			description: f.bridge.metadata.description,
			source: { version: "0.1.0-candidate.1" },
		});
		expect(JSON.stringify(first)).not.toMatch(
			/\/opt\/|actual-spawn|session-private/,
		);
		expect(f.bridge.requests.map((r) => r.method)).toEqual([
			"initialize",
			"config/read",
			"skills/extraRoots/set",
			"skills/list",
			"skills/list",
		]);
		expect(f.bridge.requests[2]?.params).toEqual({
			extraRoots: ["/opt/codex/agent-infra-skills"],
		});
		expect(f.bridge.requests[3]?.params).toEqual({
			cwds: [f.bridge.launch?.cwd],
			forceReload: true,
		});
	});

	it("coexists with the verified Hub root and rejects same-name collisions", async () => {
		const hubEntry = {
			schemaVersion: 1 as const,
			name: "hub-summary",
			version: "2.0.0",
			packageDigest: "d".repeat(64),
			manifestDigest: "e".repeat(64),
			targetPath: ".agents/skills/hub-summary",
			readOnly: true as const,
		};
		const f = await skillDiscoveryFixture(
			(bridge) => {
				bridge.result = {
					data: [
						{
							cwd: bridge.launch?.cwd,
							errors: [],
							skills: [
								bridge.metadata,
								{
									name: "hub-summary",
									description: "Hub summary",
									shortDescription: null,
									interface: null,
									dependencies: null,
									path: "/opt/agent-infra-skill-hub/.agents/skills/hub-summary/SKILL.md",
									scope: "project",
									enabled: true,
									pluginId: null,
								},
							],
						},
					],
				};
			},
			{
				skillDirectory: {
					generationId: "f".repeat(64),
					findSkills: () => [hubEntry],
					nativeSkillPaths: () => [
						"/opt/agent-infra-skill-hub/.agents/skills/hub-summary/SKILL.md",
					],
					readSkill: async () => new Uint8Array(),
				},
			},
		);
		const projection = await f.driver.discoverNativeSkills(f.read);
		expect(projection.capabilities).toHaveLength(2);
		expect(f.bridge.requests).toContainEqual({
			method: "skills/extraRoots/set",
			params: {
				extraRoots: [
					"/opt/codex/agent-infra-skills",
					"/opt/agent-infra-skill-hub/.agents/skills",
				],
			},
		});
		f.bridge.result = {
			data: [
				{
					cwd: f.bridge.launch?.cwd,
					errors: [],
					skills: [f.bridge.metadata, f.bridge.metadata],
				},
			],
		};
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
		});
	});

	it.each([true, undefined, "false", 0])(
		"rejects actual bundled.enabled=%s before set",
		async (value) => {
			const f = await skillDiscoveryFixture((_bridge, config) => {
				(config.config as Record<string, unknown>).skills = {
					bundled: { enabled: value },
				};
			});
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{ code: "RUNTIME_CODEX_CONFIGURATION_INVALID" },
			);
			expect(
				f.bridge.requests.some((r) => r.method.startsWith("skills/")),
			).toBe(false);
		},
	);

	it.each(["missing", "foreign"])("rejects %s bundled origin", async (kind) => {
		const f = await skillDiscoveryFixture((_bridge, config) => {
			if (kind === "missing") delete config.origins["skills.bundled.enabled"];
			else
				config.origins["skills.bundled.enabled"] = {
					name: { type: "user", file: "/personal/config" },
					version: "1",
				};
		});
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toBeDefined();
		expect(
			f.bridge.requests.some((r) => r.method === "skills/extraRoots/set"),
		).toBe(false);
	});

	// #2980：官方 lane 始终请求明文推理摘要。
	it.each([
		["a missing", undefined, true],
		["a null", null, true],
		["a disabled", "none", true],
		["a different", "detailed", true],
		["an origin-less", "auto", false],
	])(
		"rejects %s reasoning summary setting before any Skill call",
		async (_name, value, sessionFlag) => {
			const f = await skillDiscoveryFixture((_bridge, config) => {
				if (value === undefined) delete config.config.model_reasoning_summary;
				else config.config.model_reasoning_summary = value;
				if (!sessionFlag) delete config.origins.model_reasoning_summary;
			});
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{ code: "RUNTIME_CODEX_CONFIGURATION_INVALID" },
			);
			expect(
				f.bridge.requests.some((r) => r.method.startsWith("skills/")),
			).toBe(false);
		},
	);

	const catalogTampering: [
		string,
		(config: {
			config: Record<string, unknown>;
			origins: Record<string, unknown>;
		}) => void,
	][] = [
		[
			"another path",
			(config) => {
				config.config.model_catalog_json = "/opt/codex/share/other.json";
			},
		],
		[
			"no catalog",
			(config) => {
				config.config.model_catalog_json = null;
				delete config.origins.model_catalog_json;
			},
		],
		[
			"a missing origin",
			(config) => {
				delete config.origins.model_catalog_json;
			},
		],
		[
			"a non-session origin",
			(config) => {
				config.origins.model_catalog_json = {
					name: { type: "system" },
					version: "1",
				};
			},
		],
	];
	it.each(catalogTampering)(
		"rejects the official lane with %s for the pinned model catalog (#2978)",
		async (_name, tamper) => {
			const f = await skillDiscoveryFixture((_bridge, config) =>
				tamper(config),
			);
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{ code: "RUNTIME_CODEX_CONFIGURATION_INVALID" },
			);
			expect(
				f.bridge.requests.some((r) => r.method.startsWith("skills/")),
			).toBe(false);
		},
	);

	it.each([
		"missing",
		"foreign transport",
		"foreign Conversation",
		"relative",
		"control character",
		"changed receipt",
	])("rejects %s cwd provenance without fallback", async (kind) => {
		const f = await skillDiscoveryFixture((bridge) => {
			if (kind === "missing") bridge.launch = undefined;
			else if (bridge.launch)
				bridge.launch = Object.freeze({
					...bridge.launch,
					...(kind === "foreign transport" ? { transport: {} } : {}),
					...(kind === "foreign Conversation"
						? { conversationKey: "f".repeat(64) }
						: {}),
					...(kind === "relative" ? { cwd: "caller/path" } : {}),
					...(kind === "control character"
						? { cwd: "/caller/\u0000workspace" }
						: {}),
				});
		});
		if (kind === "changed receipt") {
			await f.driver.discoverNativeSkills(f.read);
			f.bridge.launch = Object.freeze({ ...f.bridge.nativeSkillLaunch() });
		}
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toBeDefined();
		if (kind !== "changed receipt") expect(f.bridge.requests).toEqual([]);
	});

	it.each([
		["missing", {}],
		["wrong name", { name: "other" }],
		["wrong path", { path: "/personal/SKILL.md" }],
		["disabled", { enabled: false }],
		["wrong enabled type", { enabled: "true" }],
		["repo", { scope: "repo" }],
		["system", { scope: "system" }],
		["admin", { scope: "admin" }],
		["plugin", { pluginId: "extra-plugin" }],
		["missing plugin tag", { pluginId: undefined }],
		["description type", { description: {} }],
		["oversized description", { description: "x".repeat(4097) }],
		["extra metadata", { hiddenSource: "personal" }],
		["tool dependency", { dependencies: { tools: [{}] } }],
		[
			"remote icon",
			{
				interface: {
					iconSmallUrl: "https://personal/icon",
					iconLargeUrl: null,
				},
			},
		],
	] as const)(
		"rejects whole directory with %s metadata",
		async (kind, override) => {
			const f = await skillDiscoveryFixture();
			f.bridge.metadata =
				kind === "missing" ? {} : { ...f.bridge.metadata, ...override };
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{ code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID" },
			);
		},
	);

	it.each([
		"empty",
		"extra skill",
		"duplicate skill",
		"errors",
		"foreign cwd",
		"duplicate cwd",
		"wrong shape",
		"extra response",
	])("rejects the complete %s response instead of filtering", async (kind) => {
		const f = await skillDiscoveryFixture();
		await f.driver.discoverNativeSkills(f.read);
		const entry = {
			cwd: f.bridge.launch?.cwd,
			skills: [f.bridge.metadata],
			errors: [] as unknown[],
		};
		if (kind === "empty") entry.skills = [];
		if (kind === "extra skill")
			entry.skills.push({
				...f.bridge.metadata,
				path: "/home/personal/SKILL.md",
			});
		if (kind === "duplicate skill") entry.skills.push(f.bridge.metadata);
		if (kind === "errors")
			entry.errors.push({ path: "/secret", message: "private body" });
		if (kind === "foreign cwd") entry.cwd = "/caller/fallback";
		f.bridge.result =
			kind === "wrong shape"
				? { data: {} }
				: {
						data: kind === "duplicate cwd" ? [entry, entry] : [entry],
						...(kind === "extra response" ? { hidden: "source" } : {}),
					};
		const result = f.driver.discoverNativeSkills(f.read);
		await expect(result).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_INVALID",
		});
	});

	it("binds revision to complete metadata and invalidation epoch without treating changed as a new directory", async () => {
		const f = await skillDiscoveryFixture();
		const first = await f.driver.discoverNativeSkills(f.read);
		f.bridge.metadata = {
			...f.bridge.metadata,
			shortDescription: "unprojected approved metadata",
		};
		const second = await f.driver.discoverNativeSkills(f.read);
		expect(second.revision).not.toBe(first.revision);
		await f.bridge.emitFrame({ method: "skills/changed", params: {} });
		const third = await f.driver.discoverNativeSkills(f.read);
		expect(third.revision).not.toBe(second.revision);
		expect(
			f.bridge.requests.filter((r) => r.method === "skills/extraRoots/set"),
		).toHaveLength(1);
	});

	it.each([
		"initialize",
		"config/read",
		"skills/extraRoots/set",
		"skills/list",
	])("rechecks authority after awaited %s", async (method) => {
		const f = await skillDiscoveryFixture();
		f.bridge.beforeResponse = (at) => {
			if (at === method) f.binding.principal.id = "revoked-reader";
		};
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
		});
		const index = f.bridge.requests.findIndex((r) => r.method === method);
		expect(f.bridge.requests.slice(index + 1)).toEqual([]);
	});

	it.each(["scope", "config", "throw", "deadline", "abort"])(
		"rejects current %s changes during list",
		async (kind) => {
			const f = await skillDiscoveryFixture();
			f.bridge.beforeResponse = (method) => {
				if (method !== "skills/list") return;
				if (kind === "scope") f.binding.scope.executionId = "foreign-execution";
				if (kind === "throw")
					f.read.assertCurrent = () => {
						throw new Error("revoked");
					};
				if (kind === "deadline") f.read.expiresAt = Date.now() - 1;
				if (kind === "abort") f.abort.abort();
				if (kind === "config")
					(f.driver as unknown as { configVersion: string }).configVersion =
						"changed-config";
			};
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toBeDefined();
		},
	);

	it("rejects changed during list and reuses the same process on the next explicit read", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.beforeResponse = (method) => {
			if (method === "skills/list")
				void f.bridge.emitFrame({ method: "skills/changed", params: {} });
		};
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_STALE",
			message: expect.not.stringMatching(/private|secret/),
		});
		f.bridge.beforeResponse = undefined;
		await expect(f.driver.discoverNativeSkills(f.read)).resolves.toBeDefined();
		expect(f.bridge.closedCount).toBe(0);
	});

	it.each(["abort", "timeout"])(
		"abandons a waiting %s read, ignores its late frame and preserves ordinary command reuse",
		async (kind) => {
			const f = await skillDiscoveryFixture();
			await f.driver.discoverNativeSkills(f.read);
			f.bridge.holdList = true;
			if (kind === "timeout") f.read.expiresAt = Date.now() + 100;
			const pending = f.driver.discoverNativeSkills(f.read);
			const assertion = expect(pending).rejects.toBeDefined();
			await vi.waitFor(() => expect(f.bridge.held).toHaveLength(1));
			if (kind === "abort") f.abort.abort();
			await assertion;
			f.bridge.release();
			const read = {
				...f.read,
				signal: new AbortController().signal,
				expiresAt: Date.now() + 10_000,
			};
			await expect(
				f.driver.discoverNativeCommands(read),
			).resolves.toBeDefined();
			expect(f.bridge.closedCount).toBe(0);
		},
	);

	it("rejects original process retirement while list is waiting", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.holdList = true;
		const pending = f.driver.discoverNativeSkills(f.read);
		const assertion = expect(pending).rejects.toBeDefined();
		await vi.waitFor(() => expect(f.bridge.held).toHaveLength(1));
		await f.bridge.close();
		await assertion;
	});

	it("retires on genuine list send failure and never exposes the supplier message", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.listSendFailure = async () => {
			throw new Error("private /secret");
		};
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject({
			code: "RUNTIME_CODEX_SKILL_DIRECTORY_STALE",
		});
		expect(f.bridge.closedCount).toBeGreaterThan(0);
	});

	it.each([-32601, -32600, -32000])(
		"rejects native list error %s locally and preserves ordinary command reuse",
		async (code) => {
			const f = await skillDiscoveryFixture();
			f.bridge.listError = code;
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{
					code:
						code === -32601
							? "RUNTIME_CODEX_COMMAND_UNSUPPORTED"
							: "RUNTIME_CODEX_UNAVAILABLE",
					message: expect.not.stringMatching(/private|secret/),
				},
			);
			await expect(
				f.driver.discoverNativeCommands(f.read),
			).resolves.toBeDefined();
			expect(f.bridge.closedCount).toBe(0);
			f.bridge.listError = undefined;
			await expect(
				f.driver.discoverNativeSkills(f.read),
			).resolves.toBeDefined();
			expect(
				f.bridge.requests.filter((r) => r.method === "skills/extraRoots/set"),
			).toHaveLength(1);
		},
	);

	it.each(["malformed ACK", "native error"])(
		"rejects fixed-root %s before list",
		async (kind) => {
			const f = await skillDiscoveryFixture();
			if (kind === "malformed ACK")
				f.bridge.setResult = { extraRoots: ["/secret/root"] };
			else f.bridge.setError = -32601;
			await expect(f.driver.discoverNativeSkills(f.read)).rejects.toMatchObject(
				{
					code: "RUNTIME_CODEX_PROTOCOL_INVALID",
					message: expect.not.stringMatching(/private|secret/),
				},
			);
			expect(f.bridge.requests.some((r) => r.method === "skills/list")).toBe(
				false,
			);
			expect(f.bridge.closedCount).toBeGreaterThan(0);
		},
	);

	it("does not list after a timed-out fixed-root assembly", async () => {
		const f = await skillDiscoveryFixture();
		f.bridge.holdSet = true;
		vi.useFakeTimers();
		try {
			const pending = f.driver.discoverNativeSkills({
				...f.read,
				expiresAt: Date.now() + 60_000,
			});
			const assertion = expect(pending).rejects.toBeDefined();
			await vi.waitFor(() =>
				expect(
					f.bridge.requests.some((r) => r.method === "skills/extraRoots/set"),
				).toBe(true),
			);
			await vi.advanceTimersByTimeAsync(60_000);
			await assertion;
			expect(f.bridge.requests.some((r) => r.method === "skills/list")).toBe(
				false,
			);
			expect(f.bridge.closedCount).toBeGreaterThan(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not configure roots or advertise Skills without an installed descriptor", async () => {
		const f = await skillDiscoveryFixture(undefined, {
			installedSkill: undefined,
		});
		await expect(f.driver.discoverNativeSkills(f.read)).rejects.toBeDefined();
		await expect(
			f.driver.discoverNativeCommands(f.read),
		).resolves.toBeDefined();
		expect(f.bridge.requests.some((r) => r.method.startsWith("skills/"))).toBe(
			false,
		);
	});
});

// #3373：submit V2 在原生提交点（turn/start）之前失败时，Driver 删除本操作的记录并声明未提交，
// 同一 Execution 以新的 Grant 重提即被受理；原生会话不被残留的已准备操作阻塞。
describe("Codex not-submitted declarations (#3373)", () => {
	const attachmentCommandV2 = (id: string) =>
		submitCommandV2({
			operationId: `execution-${id}`,
			executionId: `execution-${id}`,
			turnId: `turn-${id}`,
			input: { text: id, attachments: ["file-txt"] },
		});
	const turnStarts = (bridge: TestCodexBridge) =>
		bridge.requests.filter(({ method }) => method === "turn/start");

	it("declares an unreachable file exchange before any native call and accepts the resubmission", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		await codexAttachmentWorkspace(path);
		const command = attachmentCommandV2("exchange");
		const requestsBefore = bridge.requests.length;

		await expect(
			driver.execute(command, {
				fileBridge: {
					...codexAttachmentBridge(),
					readInput: async () => {
						throw new Error("RUNTIME_FILE_EXCHANGE_UNAVAILABLE");
					},
				},
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			retryable: true,
			driverFailureKind: "not_submitted",
			reason: "file_input_unavailable",
		});
		expect(bridge.requests).toHaveLength(requestsBefore);
		expect(await driver.lookupOperation(command)).toEqual({ state: "missing" });

		const resubmitted = await driver.execute(command, {
			fileBridge: codexAttachmentBridge(),
		});
		expect(resubmitted.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		expect(turnStarts(bridge)).toHaveLength(1);
	});

	it("releases a failed workspace materialization so the Conversation keeps accepting Turns", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const workspace = await codexAttachmentWorkspace(path);
		const outside = join(directory, "outside");
		await mkdir(outside, { mode: 0o700 });
		await symlink(outside, join(workspace, ".agent-infra"));
		const failed = attachmentCommandV2("materialization");

		// 物化在 thread 建立之后、turn/start 之前失败：已准备的提交操作被删除。
		await expect(
			driver.execute(failed, { fileBridge: codexAttachmentBridge() }),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "session_preparation_failed",
		});
		expect(turnStarts(bridge)).toHaveLength(0);
		expect(await driver.lookupOperation(failed)).toEqual({ state: "missing" });
		expect(await readdir(outside)).toEqual([]);

		// 同一 Conversation 的下一条消息不会被判为 RUNTIME_SESSION_BLOCKED。
		await rm(join(workspace, ".agent-infra"));
		const next = await driver.execute(attachmentCommandV2("after"), {
			fileBridge: codexAttachmentBridge(),
		});
		expect(next.result).toEqual({ outcome: "accepted", status: "running" });
		expect(turnStarts(bridge)).toHaveLength(1);
	});

	it("declares a Grant that lapses before turn/start and accepts the same Execution with a new Grant", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		await codexAttachmentWorkspace(path);
		const command = attachmentCommandV2("grant");
		let revalidations = 0;
		const lapsing = {
			...codexAttachmentBridge(),
			revalidate() {
				revalidations += 1;
				// 第二次复核位于原生提交边界：Grant 在 thread 准备期间过期。
				if (revalidations === 2)
					throw new Error("RUNTIME_FILE_BRIDGE_CONTEXT_EXPIRED");
			},
		};

		await expect(
			driver.execute(command, { fileBridge: lapsing }),
		).rejects.toMatchObject({
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			reason: "session_preparation_failed",
			cause: expect.objectContaining({
				message: "RUNTIME_FILE_BRIDGE_CONTEXT_EXPIRED",
			}),
		});
		expect(revalidations).toBe(2);
		expect(turnStarts(bridge)).toHaveLength(0);
		expect(await driver.lookupOperation(command)).toEqual({ state: "missing" });

		const resubmitted = await driver.execute(command, {
			fileBridge: codexAttachmentBridge(),
		});
		expect(resubmitted.result).toEqual({
			outcome: "accepted",
			status: "running",
		});
		expect(turnStarts(bridge)).toHaveLength(1);
	});

	it.each(["skills/list", "skills/extraRoots/set"] as const)(
		"retries a first Turn after %s fails to discover a Skill saved after prewarm",
		async (method) => {
			const directory = await runtimeDirectory();
			const command = submitCommandV2();
			const key = codexConversationKey(command);
			const root = join(directory, "deployment-view");
			const relativeSkill = join(".agents", "skills", "weekly-report");
			const bridge = new SkillDiscoveryBridge();
			const cwd = join(directory, "workspace");
			bridge.launch = Object.freeze({
				transport: bridge,
				processId: "prewarmed-codex",
				conversationKey: key,
				cwd,
				bundledSkillsDisabled: false,
			});
			bridge.result = { data: [{ cwd, skills: [], errors: [] }] };
			executorFilesystem.deploymentRoot = root;
			try {
				const driver = await openOfficialLaneDriver(
					join(directory, "driver.json"),
					bridge,
				);
				drivers.push(driver);
				const requests = (name: string) =>
					bridge.requests.filter((request) => request.method === name);
				expect(requests("initialize")).toHaveLength(1);
				expect(requests("skills/list")).toHaveLength(0);
				expect(requests("skills/extraRoots/set")).toHaveLength(0);
				const skill = join(root, key, relativeSkill);
				await mkdir(skill, { recursive: true });
				await writeFile(
					join(skill, "SKILL.md"),
					"---\nname: weekly-report\ndescription: Weekly report format\n---\nUse the weekly heading.",
				);
				await writeFile(join(root, key, ".agents/sha256"), "c".repeat(64));

				if (method === "skills/list") bridge.listError = -32000;
				else bridge.setError = -32000;
				await expect(driver.execute(command)).rejects.toMatchObject({
					code: "RUNTIME_TURN_NOT_SUBMITTED",
					reason: "session_preparation_failed",
				});
				expect(requests(method)).toHaveLength(1);
				expect(requests("thread/start")).toHaveLength(0);
				expect(turnStarts(bridge)).toHaveLength(0);
				expect(await driver.lookupOperation(command)).toEqual({
					state: "missing",
				});

				bridge.listError = undefined;
				bridge.setError = undefined;
				const retry = await driver.execute(command);
				expect(retry.result).toEqual({
					outcome: "accepted",
					status: "running",
				});
				expect(requests("skills/extraRoots/set").at(-1)?.params).toEqual({
					extraRoots: [join("/opt/agent/deployment-view", key, relativeSkill)],
				});
				expect(await driver.execute(command)).toEqual(retry);
				expect(requests("thread/start")).toHaveLength(1);
				expect(turnStarts(bridge)).toHaveLength(1);
				await bridge.emitTurnCompleted("completed");
				await vi.waitFor(async () => {
					expect(
						await driver.getStatus(retry.nativeSessionRef, command.executionId),
					).toBe("completed");
				});
				const next = submitCommandV2({
					executionId: "next-report",
					operationId: "next-report",
					turnId: "next-turn",
				});
				expect((await driver.execute(next)).result).toEqual({
					outcome: "accepted",
					status: "running",
				});
				expect(requests("thread/start")).toHaveLength(1);
				expect(turnStarts(bridge)).toHaveLength(2);
			} finally {
				executorFilesystem.deploymentRoot = undefined;
			}
		},
	);

	it("keeps a V2 Turn unknown once the native Session start is uncertain", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		bridge.dropNextThreadStartResponse();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const command = submitCommandV2();

		// 原生调用已经发出、结果无法确认：不声明未提交，保持受理不明。
		const failure = await driver
			.execute(command)
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(failure).not.toHaveProperty("driverFailureKind", "not_submitted");
		expect(await driver.lookupOperation(command)).toEqual({ state: "unknown" });
	});
});

describe("Codex supplementary instructions through turn/steer (#3375)", () => {
	const notActive = {
		outcome: "rejected",
		code: "RUNTIME_TURN_NOT_ACTIVE",
		message: "Runtime turn is no longer active",
		retryable: false,
	} as const;
	const acceptanceUnknown = {
		outcome: "unknown",
		code: "RUNTIME_ACCEPTANCE_UNKNOWN",
		message: "Runtime command acceptance could not be confirmed",
	} as const;

	async function steeringFixture() {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const bridge = new TestCodexBridge();
		const driver = await openDriver(path, bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		const command = supplementCommand(submitted.nativeSessionRef);
		return { path, bridge, driver, submitted, command };
	}

	function supplementRecord(
		nativeSessionRef: string,
		result: Record<string, unknown>,
	) {
		return {
			schemaVersion: 1,
			agentId: "agent-codex",
			conversationId: "conversation-codex",
			sessionGeneration: 1,
			kind: "supplement",
			operationId: "message-codex",
			nativeSessionRef,
			result,
		};
	}

	it("declares the supplementary instruction capability with the steer mapping", async () => {
		const directory = await runtimeDirectory();
		// readiness 在独立的一次性原生进程中握手，每次都需要新的 bridge。
		const driver = await openCodexRuntimeDriverForTest(
			driverOptions(join(directory, "driver.json")),
			async () => new TestCodexBridge(),
		);
		drivers.push(driver);
		expect(await driver.getCapabilities()).toMatchObject({
			supplementaryInstruction: true,
		});
		expect(
			await driver.probeReadiness(new AbortController().signal),
		).toMatchObject({ supplementaryInstruction: true });
	});

	it("steers the original native Turn with expectedTurnId and the platform messageId", async () => {
		const { bridge, driver, submitted, command } = await steeringFixture();

		const accepted = await driver.execute(command);

		expect(accepted).toEqual(
			supplementRecord(submitted.nativeSessionRef, {
				outcome: "accepted",
				status: "running",
			}),
		);
		expect(bridge.steerRequests().map(({ params }) => params)).toEqual([
			{
				threadId: bridge.nativeThreadId,
				expectedTurnId: bridge.nativeTurnId,
				clientUserMessageId: "message-codex",
				input: [{ type: "text", text: "synthetic-supplement" }],
			},
		]);
		// 同一 messageId 重放与查询都返回原结果，不再提交 steer，也不新建 Turn。
		expect(await driver.execute(command)).toEqual(accepted);
		expect(await driver.lookupOperation(command)).toEqual({
			state: "found",
			record: accepted,
		});
		expect(bridge.steerRequests()).toHaveLength(1);
		expect(
			bridge.requests.filter(({ method }) => method === "turn/start"),
		).toHaveLength(1);
		expect(
			await driver.getStatus(submitted.nativeSessionRef, "execution-codex"),
		).toBe("running");
	});

	it.each([
		["no active Turn", { code: -32_600, message: "no active turn to steer" }],
		[
			"an expected Turn mismatch",
			{
				code: -32_600,
				message:
					"expected active turn id `codex-native-turn-private` but found `codex-native-turn-other`",
			},
		],
		[
			"a review Turn",
			{
				code: -32_600,
				message: "cannot steer a review turn",
				data: {
					message: "cannot steer a review turn",
					codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } },
					additionalDetails: null,
				},
			},
		],
		[
			"a manual compaction Turn",
			{
				code: -32_600,
				message: "cannot steer a compact turn",
				data: {
					message: "cannot steer a compact turn",
					codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } },
					additionalDetails: null,
				},
			},
		],
		[
			"a different output schema",
			{ code: -32_600, message: "active turn uses a different output schema" },
		],
	])(
		"persists an explicit app-server refusal for %s as a stable rejection",
		async (_name, error) => {
			const { path, bridge, driver, submitted, command } =
				await steeringFixture();
			bridge.rejectNextSteer(error);

			const rejected = await driver.execute(command);

			expect(rejected).toEqual(
				supplementRecord(submitted.nativeSessionRef, notActive),
			);
			// 明确拒绝不是协议故障：原生进程与原 Turn 保持可用。
			expect(bridge.isClosed()).toBe(false);
			expect(await driver.execute(command)).toEqual(rejected);
			expect(await driver.lookupOperation(command)).toEqual({
				state: "found",
				record: rejected,
			});
			expect(bridge.steerRequests()).toHaveLength(1);
			expect(await readFile(path, "utf8")).not.toContain(error.message);
			expect(
				await driver.getStatus(submitted.nativeSessionRef, "execution-codex"),
			).toBe("running");
		},
	);

	it.each(["disconnected", "unclassified"] as const)(
		"keeps a %s steer unknown and never resubmits it",
		async (failure) => {
			const { bridge, driver, submitted, command } = await steeringFixture();
			if (failure === "disconnected") bridge.dropNextSteerResponse();
			else
				bridge.rejectNextSteer({
					code: -32_603,
					message: "failed to steer turn: synthetic-private-detail",
				});

			const unknown = await driver.execute(command);

			expect(unknown).toEqual(
				supplementRecord(submitted.nativeSessionRef, acceptanceUnknown),
			);
			// 无法判定的 JSON-RPC 错误不终止原生进程；传输断开本身已经结束该进程。
			expect(bridge.isClosed()).toBe(failure === "disconnected");
			expect(await driver.execute(command)).toEqual(unknown);
			expect(await driver.lookupOperation(command)).toEqual({
				state: "unknown",
			});
			expect(bridge.steerRequests()).toHaveLength(1);
		},
	);

	it("confirms an unknown steer only from a native userMessage that echoes the messageId", async () => {
		const { bridge, driver, submitted, command } = await steeringFixture();
		bridge.rejectNextSteer({
			code: -32_603,
			message: "failed to steer turn: synthetic",
		});
		expect((await driver.execute(command)).result).toEqual(acceptanceUnknown);
		bridge.setItemsListPages([
			{
				data: [
					{
						turnId: bridge.nativeTurnId,
						item: {
							id: "item-user-original",
							type: "userMessage",
							clientId: "execution-codex",
							content: [],
						},
					},
					{
						turnId: bridge.nativeTurnId,
						item: {
							id: "item-user-foreign",
							type: "userMessage",
							clientId: "message-other",
							content: [],
						},
					},
				],
			},
		]);
		expect(await driver.lookupOperation(command)).toEqual({ state: "unknown" });

		bridge.setItemsListPages([
			{
				data: [
					{
						turnId: bridge.nativeTurnId,
						item: {
							id: "item-user-original",
							type: "userMessage",
							clientId: "execution-codex",
							content: [],
						},
					},
				],
				nextCursor: "cursor-2",
			},
			{
				data: [
					{
						turnId: bridge.nativeTurnId,
						item: {
							id: "item-user-steer",
							type: "userMessage",
							clientId: "message-codex",
							content: [],
						},
					},
				],
			},
		]);
		const found = await driver.lookupOperation(command);

		const accepted = supplementRecord(submitted.nativeSessionRef, {
			outcome: "accepted",
			status: "running",
		});
		expect(found).toEqual({ state: "found", record: accepted });
		expect(await driver.execute(command)).toEqual(accepted);
		expect(bridge.steerRequests()).toHaveLength(1);
		expect(
			bridge.requests
				.filter(({ method }) => method === "thread/items/list")
				.map(({ params }) => params),
		).toContainEqual(
			expect.objectContaining({
				threadId: bridge.nativeThreadId,
				turnId: bridge.nativeTurnId,
				cursor: "cursor-2",
			}),
		);
	});

	it("rejects locally without a steer once the original Turn has finished", async () => {
		const { bridge, driver, submitted, command } = await steeringFixture();
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(submitted.nativeSessionRef, "execution-codex"),
			).toBe("completed"),
		);

		const rejected = await driver.execute(command);

		expect(rejected).toEqual(
			supplementRecord(submitted.nativeSessionRef, notActive),
		);
		expect(await driver.execute(command)).toEqual(rejected);
		expect(bridge.steerRequests()).toEqual([]);
	});

	it("rejects locally without a steer once a stop for the original Turn is recorded", async () => {
		const directory = await runtimeDirectory();
		const path = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		const firstDriver = await openDriver(path, firstBridge);
		drivers.push(firstDriver);
		const submitted = await firstDriver.execute(submitCommand());
		await firstDriver.close();
		const state = JSON.parse(
			await readFile(path, "utf8"),
		) as StoredCodexDriverState;
		const stop = stopCommand(submitted.nativeSessionRef);
		state.operations[
			JSON.stringify([
				stop.agentId,
				stop.conversationId,
				stop.sessionGeneration,
				stop.kind,
				stop.operationId,
			])
		] = {
			schemaVersion: 1,
			state: "prepared",
			nativeSessionRef: submitted.nativeSessionRef,
			executionId: stop.executionId,
			turnId: stop.turnId,
		} as StoredCodexDriverState["operations"][string];
		await writeFile(path, JSON.stringify(state));
		const bridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		const driver = await openDriver(path, bridge);
		drivers.push(driver);

		const rejected = await driver.execute(
			supplementCommand(submitted.nativeSessionRef),
		);

		expect(rejected.result).toEqual(notActive);
		expect(bridge.steerRequests()).toEqual([]);
	});

	it("steers attachments through workspace materialization and localImage (#3225, #3349)", async () => {
		const { path, bridge, driver, submitted } = await steeringFixture();
		const workspace = await codexAttachmentWorkspace(path);
		const fileIds = ["file-txt", "file-png"];
		const reads: string[] = [];

		const accepted = await driver.execute(
			supplementCommand(submitted.nativeSessionRef, {
				input: { text: "also check these", attachments: fileIds },
			}),
			{ fileBridge: codexAttachmentBridge(reads) },
		);

		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		expect(reads).toEqual(fileIds);
		const png = join(
			workspace,
			".agent-infra/attachments",
			codexAttachmentRef("file-png"),
			"screen.png",
		);
		expect(
			(bridge.steerRequests()[0]?.params as { input?: unknown } | undefined)
				?.input,
		).toEqual([
			{
				type: "text",
				text: `also check these\n\n${codexManifest(fileIds)}`,
			},
			{ type: "localImage", path: png },
		]);
		await expect(readFile(png)).resolves.toEqual(
			codexAttachments["file-png"]?.bytes,
		);
		const pngBytes = codexAttachments["file-png"]?.bytes ?? Buffer.alloc(0);
		expect(await materializedInputDirectories(pngBytes)).toEqual([]);
		const persisted = await readFile(path, "utf8");
		for (const forbidden of [
			workspace,
			".agent-infra/attachments",
			"agent-infra-codex-input",
			"codex-attachment-text",
		])
			expect(persisted).not.toContain(forbidden);
	});

	it("leaves no Driver record when an attachment cannot be read before any steer", async () => {
		const { path, bridge, driver, submitted } = await steeringFixture();
		await codexAttachmentWorkspace(path);
		const command = supplementCommand(submitted.nativeSessionRef, {
			input: { text: "with a missing file", attachments: ["file-missing"] },
		});

		await expect(
			driver.execute(command, { fileBridge: codexAttachmentBridge() }),
		).rejects.toThrow();

		expect(await driver.lookupOperation(command)).toEqual({ state: "missing" });
		expect(bridge.steerRequests()).toEqual([]);
	});

	it("does not let an unconfirmed steer block the next Turn after the original Turn ends", async () => {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommandV2());
		const command = supplementCommand(submitted.nativeSessionRef);
		bridge.rejectNextSteer({
			code: -32_603,
			message: "failed to steer turn: synthetic",
		});
		expect((await driver.execute(command)).result).toEqual(acceptanceUnknown);
		await bridge.emitTurnCompleted("completed");
		await vi.waitFor(async () =>
			expect(
				await driver.getStatus(submitted.nativeSessionRef, "execution-codex"),
			).toBe("completed"),
		);

		// 原 Turn 结束后仍无原生证据：保持 unknown，不推断为 rejected。
		expect(await driver.lookupOperation(command)).toEqual({ state: "unknown" });
		const next = await driver.execute(
			submitCommandV2({
				operationId: "execution-codex-next",
				executionId: "execution-codex-next",
				turnId: "turn-codex-next",
				nativeSessionRef: submitted.nativeSessionRef,
			}),
		);
		expect(next.result).toEqual({ outcome: "accepted", status: "running" });
	});

	it("continues to admit the original Turn's model requests after a steer", async () => {
		const path = join(await runtimeDirectory(), "driver.json");
		const endpoint = await listen(
			createServer((_request, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(completedEvent());
			}),
		);
		const bridge = new TestCodexBridge();
		let loopback: CodexModelAccess | undefined;
		const driver = await openDriverWithModelEndpoint(
			path,
			bridge,
			endpoint,
			(options) => {
				loopback = options.modelAccess;
			},
		);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommandV2());
		if (!loopback) throw new Error("missing model access");
		expect(
			(await driver.execute(supplementCommand(submitted.nativeSessionRef)))
				.result,
		).toEqual({ outcome: "accepted", status: "running" });

		const response = await modelRequest(loopback, bridge);

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("response.completed");
	});

	it("recovers a steer whose response was lost across a Driver restart without resubmitting it", async () => {
		const directory = await runtimeDirectory();
		const hostPath = join(directory, "host.json");
		const driverPath = join(directory, "driver.json");
		const firstBridge = new TestCodexBridge();
		firstBridge.dropNextSteerResponse();
		const firstDriver = await openDriver(driverPath, firstBridge);
		drivers.push(firstDriver);
		const openHost = async (driver: CodexRuntimeDriver) =>
			ingressVerifiedRuntimeHost(
				await RuntimeHost.open({
					store: await FileRuntimeStore.open(hostPath),
					driver,
					grantValidation: {
						expectedIssuer: "agent-platform",
						now: () => "2026-08-28T10:00:00Z",
					},
				}),
			);
		const firstHost = await openHost(firstDriver);
		const request = submitRequest();
		const submitted = await firstHost.submitTurn(request);
		const supplement = supplementRequest(request, submitted.hostSessionRef);

		expect((await firstHost.supplement(supplement)).result).toEqual(
			acceptanceUnknown,
		);
		expect(firstBridge.steerRequests()).toHaveLength(1);
		await firstDriver.close();

		const recoveredBridge = new TestCodexBridge(
			firstBridge.nativeThreadId,
			firstBridge.nativeTurnId,
		);
		recoveredBridge.setItemsListPages([
			{
				data: [
					{
						turnId: firstBridge.nativeTurnId,
						item: {
							id: "item-user-steer",
							type: "userMessage",
							clientId: "message-codex",
							content: [{ type: "text", text: "synthetic-supplement" }],
						},
					},
				],
			},
		]);
		const recoveredDriver = await openDriver(driverPath, recoveredBridge);
		drivers.push(recoveredDriver);
		const recoveredHost = await openHost(recoveredDriver);

		expect(
			(
				await recoveredHost.supplement({
					...supplement,
					requestId: "request-codex-supplement-retry",
					deliveryFence: 2,
				})
			).result,
		).toEqual({ outcome: "accepted", status: "running" });
		expect(recoveredBridge.steerRequests()).toEqual([]);
	});
});

describe("Codex stop control observation (#4358 I2)", () => {
	const binding: RuntimeControlBindingV1 = {
		agentId: "agent-codex",
		conversationId: "conversation-codex",
		executionId: "execution-codex",
		turnId: "turn-codex",
		sessionGeneration: 1,
		executionDeliveryFence: 1,
		stopRequestId: "stop-codex",
		controlFence: 1,
		controlPurpose: "control",
		controlRecordId: "control-codex",
		controlReason: "authorization_revoked",
	};
	function capture() {
		const lines: string[] = [];
		const observer = createRuntimeControlObserverV1({
			output: {
				write(line) {
					lines.push(line.trimEnd());
					return true;
				},
			},
		});
		const mark = observer.mark();
		return {
			lines,
			records: () => lines.map((line) => JSON.parse(line)),
			stages: () => lines.map((line) => JSON.parse(line).stage),
			run: <T>(work: () => Promise<T>) =>
				withRuntimeControlObservationV1({ observer, binding, mark }, work),
		};
	}
	async function started() {
		const directory = await runtimeDirectory();
		const bridge = new TestCodexBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		return { bridge, driver, ref: submitted.nativeSessionRef };
	}

	it("observes the interrupt write, the native ACK and the original terminal commit", async () => {
		const { bridge, driver, ref } = await started();
		const out = capture();
		bridge.completeOnInterrupt("interrupted");
		await expect(
			out.run(() => driver.execute(stopCommand(ref))),
		).resolves.toMatchObject({ result: { outcome: "accepted" } });
		if (!out.stages().includes("terminal_commit_confirmed"))
			await bridge.emitTurnCompleted("interrupted");
		await vi.waitFor(() =>
			expect(out.stages()).toContain("terminal_commit_confirmed"),
		);
		// The ACK is taken when the response validates, which may precede the
		// local write callback; only the set of stages is fixed.
		expect([...out.stages()].sort()).toEqual([
			"interrupt_write_accepted",
			"native_interrupt_ack",
			"terminal_commit_confirmed",
		]);
		const byStage = Object.fromEntries(
			out.records().map((record) => [record.stage, record]),
		);
		const write = byStage.interrupt_write_accepted;
		const terminal = byStage.terminal_commit_confirmed;
		expect(write).toMatchObject({
			outcome: "observed",
			interruptTarget: 0,
			interruptTargets: 1,
			...binding,
		});
		expect(byStage.native_interrupt_ack).toMatchObject({ outcome: "observed" });
		expect(terminal).toMatchObject({
			outcome: "observed",
			terminalStatus: "cancelled",
			terminalRef: expect.stringMatching(/^codex-cursor-\d+$/),
		});
		expect(terminal.reason).toBeUndefined();
		expect(out.lines.join("\n")).not.toContain(bridge.nativeThreadId);
		expect(out.lines.join("\n")).not.toContain(bridge.nativeTurnId);
	});

	it("marks interruption as not required when the original Turn finished first", async () => {
		const { bridge, driver, ref } = await started();
		bridge.setTurnStatus("completed");
		await bridge.emitTurnCompleted("completed");
		await expect(driver.getStatus(ref, "execution-codex")).resolves.toBe(
			"completed",
		);
		const out = capture();
		await out.run(() => driver.execute(stopCommand(ref)));
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(0);
		const records = out.records();
		expect(
			records.map(({ stage, outcome, reason }) => [stage, outcome, reason]),
		).toEqual([
			["terminal_commit_confirmed", "observed", "natural_terminal"],
			["interrupt_write_accepted", "not_required", "natural_terminal"],
			["native_interrupt_ack", "not_required", "natural_terminal"],
		]);
		expect(records[0].terminalStatus).toBe("completed");
	});

	it("records a rejected native ACK with only its numeric RPC code", async () => {
		const { bridge, driver, ref } = await started();
		const out = capture();
		bridge.interruptError = {
			code: -32000,
			message: "synthetic interrupt rejection sk-canary",
		};
		await expect(
			out.run(() => driver.execute(stopCommand(ref))),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_PROTOCOL_INVALID" });
		const records = out.records();
		expect(
			records.find((r) => r.stage === "interrupt_write_accepted"),
		).toMatchObject({ outcome: "observed" });
		expect(
			records.find((r) => r.stage === "native_interrupt_ack"),
		).toMatchObject({
			outcome: "rejected",
			reason: "protocol_invalid",
			rpcCode: -32000,
		});
		expect(out.lines.join("\n")).not.toContain("canary");
		expect(out.lines.join("\n")).not.toContain("synthetic interrupt rejection");
	});

	it("keeps a lost native ACK unknown and does not resend the interrupt", async () => {
		const { bridge, driver, ref } = await started();
		const out = capture();
		bridge.dropNextInterruptResponse();
		await expect(
			out.run(() => driver.execute(stopCommand(ref))),
		).rejects.toMatchObject({ code: "RUNTIME_CODEX_UNAVAILABLE" });
		expect(
			bridge.requests.filter(({ method }) => method === "turn/interrupt"),
		).toHaveLength(1);
		expect(
			out.records().find((r) => r.stage === "native_interrupt_ack"),
		).toMatchObject({
			outcome: "unknown",
			reason: "disconnected",
		});
	});

	it("emits nothing and changes nothing without a Host observation context", async () => {
		const { bridge, driver, ref } = await started();
		const out = capture();
		bridge.completeOnInterrupt("interrupted");
		await expect(driver.execute(stopCommand(ref))).resolves.toMatchObject({
			result: { outcome: "accepted" },
		});
		expect(out.lines).toEqual([]);
	});

	it("takes the native ACK when the matched response is validated, not when the write callback returns (#4360 MUST-3)", async () => {
		class SlowWriteBridge extends TestCodexBridge {
			gate?: Promise<void>;
			override async send(frame: CodexAppServerFrame) {
				await super.send(frame);
				if (frame.method === "turn/interrupt" && this.gate) await this.gate;
			}
		}
		const directory = await runtimeDirectory();
		const bridge = new SlowWriteBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		bridge.completeOnInterrupt("interrupted");
		let release: (() => void) | undefined;
		bridge.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let mono = 0;
		const lines: string[] = [];
		const observer = createRuntimeControlObserverV1({
			output: {
				write(line) {
					lines.push(line.trimEnd());
					return true;
				},
			},
			monotonic: () => mono,
		});
		const mark = observer.mark();
		const stopping = withRuntimeControlObservationV1(
			{ observer, binding, mark },
			() => driver.execute(stopCommand(submitted.nativeSessionRef)),
		);
		await vi.waitFor(
			() =>
				expect(lines.map((line) => JSON.parse(line).stage)).toContain(
					"native_interrupt_ack",
				),
			{ timeout: 2000 },
		);
		mono = 1000;
		release?.();
		await expect(stopping).resolves.toMatchObject({
			result: { outcome: "accepted" },
		});
		const records = lines.map((line) => JSON.parse(line));
		const ack = records.find((r) => r.stage === "native_interrupt_ack");
		const write = records.find((r) => r.stage === "interrupt_write_accepted");
		expect(ack).toMatchObject({ outcome: "observed", elapsedMonoMs: 0 });
		expect(write).toMatchObject({ outcome: "observed", elapsedMonoMs: 1000 });
	});

	it("records a matched JSON-RPC rejection at once, not when the write callback returns (#4360 round 6)", async () => {
		class SlowWriteBridge extends TestCodexBridge {
			gate?: Promise<void>;
			override async send(frame: CodexAppServerFrame) {
				await super.send(frame);
				if (frame.method === "turn/interrupt" && this.gate) await this.gate;
			}
		}
		const directory = await runtimeDirectory();
		const bridge = new SlowWriteBridge();
		const driver = await openDriver(join(directory, "driver.json"), bridge);
		drivers.push(driver);
		const submitted = await driver.execute(submitCommand());
		bridge.interruptError = {
			code: -32000,
			message: "synthetic interrupt rejection sk-canary",
		};
		let release: (() => void) | undefined;
		bridge.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let mono = 0;
		const lines: string[] = [];
		const observer = createRuntimeControlObserverV1({
			output: {
				write(line) {
					lines.push(line.trimEnd());
					return true;
				},
			},
			monotonic: () => mono,
		});
		const mark = observer.mark();
		const stopping = withRuntimeControlObservationV1(
			{ observer, binding, mark },
			() => driver.execute(stopCommand(submitted.nativeSessionRef)),
		);
		void stopping.catch(() => {});
		// The error response arrived while the write callback is still pending.
		await vi.waitFor(
			() =>
				expect(lines.map((line) => JSON.parse(line).stage)).toContain(
					"native_interrupt_ack",
				),
			{ timeout: 2000 },
		);
		mono = 1000;
		release?.();
		await expect(stopping).rejects.toMatchObject({
			code: "RUNTIME_CODEX_PROTOCOL_INVALID",
		});
		const records = lines.map((line) => JSON.parse(line));
		const acks = records.filter((r) => r.stage === "native_interrupt_ack");
		expect(acks).toEqual([
			expect.objectContaining({
				outcome: "rejected",
				reason: "protocol_invalid",
				rpcCode: -32000,
				elapsedMonoMs: 0,
			}),
		]);
		// The write stage keeps its own, later observation.
		expect(
			records.filter((r) => r.stage === "interrupt_write_accepted"),
		).toEqual([
			expect.objectContaining({ outcome: "observed", elapsedMonoMs: 1000 }),
		]);
		expect(lines.join("\n")).not.toContain("canary");
	});
});

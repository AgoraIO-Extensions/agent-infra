import { createHash, randomUUID } from "node:crypto";
import type { FileDescriptorV1 } from "@agent-infra/contracts/files";
import type { BrowserCapabilityAvailableV1 } from "@agent-infra/contracts/runtime";
import { inspectFileContentV1 } from "@agent-infra/file-content";
import type {
	BrowserContext,
	Frame,
	Locator,
	Page,
	Route,
} from "playwright-core";
import {
	BrowserActionRejectedError,
	type BrowserFormFile,
	type BrowserFormReceipt,
	browserFormSubmissions,
	formPostTarget,
	isMultipartForm,
	revalidateFormFiles,
	verifiedFormPostBody,
	verifyFormReceipt,
} from "./browser-form-submission.js";
import { assertAllowedUrl, normalizeOrigin } from "./browser-origin.js";
import { RuntimeFileResultUnconfirmedError } from "./runtime-file-bridge.js";

export type BrowserPageReferenceV1 = Readonly<{
	pageId: string;
	pageRevision: number;
}>;

export type BrowserPageRecoveryInputV1 = Readonly<{
	pageId: string;
	pageRevision: number;
	tabIndex: number;
	url: string;
	origin: string;
	capabilityVersion: number;
	sessionGeneration: number;
	resourceFence: number;
	workloadRevision: number;
	imageDigest: string;
}>;

export type BrowserContextRecoveryBindingV1 = Readonly<{
	sessionGeneration: number;
	resourceFence: number;
	workloadRevision: number;
	imageDigest: string;
}>;

export type BrowserElementReferenceV1 = Readonly<{
	elementId: string;
	pageId: string;
	pageRevision: number;
	role: string;
	name: string;
}>;

export type BrowserActionKindV1 =
	| "click"
	| "fill"
	| "select"
	| "check"
	| "uncheck"
	| "press"
	| "hover"
	| "scroll"
	| "wait"
	| "switch_tab"
	| "switch_frame"
	| "screenshot"
	| "download"
	| "upload";

export type BrowserActionAuthorizationV1 = Readonly<{
	subjectId: string;
	agentId: string;
	conversationId: string;
	executionId: string;
}>;

export type BrowserSideEffectConfirmationV1 = Readonly<{
	confirmationId: string;
	actionId: string;
	subjectId: string;
	agentId: string;
	conversationId: string;
	executionId: string;
	origin: string;
	pageRevision: number;
	elementId?: string;
	parameterDigest: string;
	capabilityVersion: number;
	expiresAt?: string;
	preview: Readonly<{ kind: BrowserActionKindV1; name: string }>;
}>;

export type BrowserActionExecutionBindingV1 = Readonly<{
	agentId: string;
	conversationId: string;
	executionId: string;
	capabilityVersion: number;
	pageRevision: number;
	sessionGeneration: number;
	resourceFence: number;
	workloadRevision: number;
	imageDigest: string;
}>;

export type BrowserActionRequestV1 = Readonly<{
	actionId?: string;
	/** Allocated by the Platform operation boundary; never generated per retry. */
	operationRef?: string;
	/** Allocated for this concrete attempt by the Platform operation boundary. */
	attemptRef?: string;
	idempotencyKey?: string;
	kind: BrowserActionKindV1;
	page: BrowserPageReferenceV1;
	target?: BrowserElementReferenceV1;
	targetPage?: BrowserPageReferenceV1;
	value?: string;
	key?: string;
	durationMs?: number;
	file?: Readonly<{ descriptor: FileDescriptorV1; bytes: Uint8Array }>;
	/** Only the manifest reference is retained while an upload awaits user confirmation. */
	upload?: {
		attachmentRef: string;
		read(signal?: AbortSignal): Promise<{
			descriptor: FileDescriptorV1;
			bytes: Uint8Array;
			revalidate(): void;
		}>;
	};
	publishArtifact?: (
		artifact: BrowserArtifactV1,
	) => Promise<Pick<FileDescriptorV1, "name" | "mediaType" | "sizeBytes">>;
	sideEffect?: boolean;
	executionBinding?: BrowserActionExecutionBindingV1;
	authorization?: BrowserActionAuthorizationV1;
	confirmation?: BrowserSideEffectConfirmationV1;
}>;

export type BrowserSideEffectConfirmationInputV1 = Readonly<{
	readonly command: "confirm" | "reject" | "cancel";
	readonly observeReceipt?: (receipt: BrowserFormReceipt) => Promise<void>;
	readonly revalidate?: () => void;
	readonly confirmationId: string;
	readonly actionId: string;
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly subjectId: string;
	readonly authorization: BrowserActionAuthorizationV1;
	readonly executionBinding: BrowserActionExecutionBindingV1;
	readonly signal?: AbortSignal;
}>;

export type BrowserActionRecordV1 = Readonly<{
	actionId: string;
	operationRef?: string;
	attemptRef?: string;
	kind: BrowserActionKindV1;
	status:
		| "accepted"
		| "processing"
		| "completed"
		| "failed"
		| "rejected"
		| "unknown";
	page: BrowserPageReferenceV1;
	sideEffect: boolean;
	fileSelectedLocally?: true;
	executionBinding?: BrowserActionExecutionBindingV1;
	createdAt: string;
	completedAt?: string;
	reasonCode?: string;
	confirmation?: BrowserSideEffectConfirmationV1;
	artifact?: BrowserArtifactV1;
	resultFile?: Pick<FileDescriptorV1, "name" | "mediaType" | "sizeBytes">;
}>;

export type BrowserObservationV1 = Readonly<{
	page: BrowserPageReferenceV1;
	origin: string;
	title: string;
	text: string;
	tabCount: number;
	frameCount: number;
	elements: readonly BrowserElementReferenceV1[];
}>;

export type BrowserControlledFixtureV1 = Readonly<{
	url: string;
	body: string;
}>;

export type BrowserArtifactV1 = Readonly<{
	page: BrowserPageReferenceV1;
	descriptor: FileDescriptorV1;
	bytes: Uint8Array;
	kind: "screenshot" | "download";
}>;

export type BrowserUploadRequestV1 = Readonly<{
	page: BrowserPageReferenceV1;
	target: BrowserElementReferenceV1;
	file: Readonly<{ descriptor: FileDescriptorV1; bytes: Uint8Array }>;
	operationRef?: string;
	attemptRef?: string;
	idempotencyKey?: string;
	authorization?: BrowserActionAuthorizationV1;
	confirmation?: BrowserSideEffectConfirmationV1;
}>;

type ObservedElement = Awaited<ReturnType<Locator["elementHandle"]>>;

type SelectedFormFile = BrowserFormFile & {
	url: string;
	selection: Awaited<ReturnType<typeof captureSelectedFile>>;
};

type PageState = {
	readonly pageId: string;
	readonly page: Page;
	revision: number;
	readonly elements: Map<
		string,
		{
			revision: number;
			handle: ObservedElement;
			name: string;
			form: string;
			frame?: Frame;
		}
	>;
	activeFrame?: Frame;
	selectedFiles: Set<SelectedFormFile>;
	selectedDocument?: string;
	documentObserver?: Promise<void>;
};

function releaseSelectedFiles(state: PageState) {
	for (const { selection } of state.selectedFiles)
		void selection.dispose().catch(() => {});
	state.selectedFiles.clear();
}

function captureSelectedFile(
	input: ObservedElement,
	descriptor: FileDescriptorV1,
) {
	return input.evaluateHandle((node, d) => {
		const files = "files" in node ? node.files : null;
		const file = files?.[0];
		if (
			!file ||
			files?.length !== 1 ||
			file.name !== d.name ||
			file.size !== d.sizeBytes ||
			file.type !== d.mediaType
		)
			return null;
		return { input: node, file };
	}, descriptor);
}

async function syncFormDocument(state: PageState) {
	const update = (id: string | undefined) => {
		if (state.selectedDocument !== id) {
			releaseSelectedFiles(state);
			state.selectedDocument = id;
		}
	};
	state.documentObserver ??= (async () => {
		const session = await state.page.context().newCDPSession(state.page);
		session.on("Page.frameNavigated", ({ frame }) => {
			if (!frame.parentId) update(frame.loaderId);
		});
		session.once("close", () => {
			update(undefined);
			state.documentObserver = undefined;
		});
		try {
			await session.send("Page.enable");
			const { frameTree } = await session.send("Page.getFrameTree");
			if (!frameTree.frame.loaderId)
				throw new BrowserActionRejectedError("BROWSER_ELEMENT_REFERENCE_STALE");
			update(frameTree.frame.loaderId);
		} catch (error) {
			await session.detach().catch(() => {});
			throw error;
		}
	})().catch((error) => {
		state.documentObserver = undefined;
		throw error;
	});
	await state.documentObserver;
}

/** Every populated file control in the submitted form must still contain its authorized native File. */
async function formFileAuthority(
	state: PageState,
	target: ObservedElement,
	selecting: boolean,
) {
	const records = [...state.selectedFiles];
	const selected = await target.evaluate(
		(node, { selections, selecting }) => {
			if (!("form" in node) || !node.form) return null;
			const selectedFiles: Array<{ index: number; field: string }> = [];
			for (let i = 0; i < node.form.elements.length; i++) {
				const input = node.form.elements.item(i);
				if (
					!input ||
					input.tagName !== "INPUT" ||
					input.type !== "file" ||
					!input.name ||
					input.matches(":disabled") ||
					!input.files ||
					(selecting && input === node)
				)
					continue;
				for (const file of Array.from(input.files)) {
					const index = selections.findIndex(
						(s) => !!s && s.input === input && s.file === file,
					);
					if (index < 0) return null;
					selectedFiles.push({ index, field: input.name });
				}
			}
			return selectedFiles;
		},
		{ selections: records.map((r) => r.selection), selecting },
	);
	if (!selected)
		throw new BrowserActionRejectedError("BROWSER_UPLOAD_FILE_UNAUTHORIZED");
	const matched: BrowserFormFile[] = selected.map(({ index, field }) => {
		const record = records[index];
		if (!record || record.field !== field)
			throw new BrowserActionRejectedError("BROWSER_UPLOAD_FILE_UNAUTHORIZED");
		return record;
	});
	return {
		files: matched,
		revalidate: () => revalidateFormFiles(matched),
	};
}

function sameExecutionBinding(
	left: BrowserActionExecutionBindingV1,
	right: BrowserActionExecutionBindingV1,
): boolean {
	return (
		left.agentId === right.agentId &&
		left.conversationId === right.conversationId &&
		left.executionId === right.executionId &&
		left.capabilityVersion === right.capabilityVersion &&
		left.pageRevision === right.pageRevision &&
		left.sessionGeneration === right.sessionGeneration &&
		left.resourceFence === right.resourceFence &&
		left.workloadRevision === right.workloadRevision &&
		left.imageDigest === right.imageDigest
	);
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validExecutionBinding(
	value: BrowserActionExecutionBindingV1 | undefined,
): value is BrowserActionExecutionBindingV1 {
	return (
		value !== undefined &&
		value !== null &&
		nonEmpty(value.agentId) &&
		nonEmpty(value.conversationId) &&
		nonEmpty(value.executionId) &&
		positiveInteger(value.capabilityVersion) &&
		positiveInteger(value.pageRevision) &&
		positiveInteger(value.sessionGeneration) &&
		positiveInteger(value.resourceFence) &&
		positiveInteger(value.workloadRevision) &&
		/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/u.test(value.imageDigest)
	);
}

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => [key, canonicalize(entry)]),
	);
}

function digest(value: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(canonicalize(value)))
		.digest("hex");
}

function sideEffectName(name: string): boolean {
	return /(submit|send|publish|delete|remove|buy|purchase|pay|grant|revoke|confirm|提交|发送|发布|删除|购买|支付|授权|撤销)/iu.test(
		name,
	);
}

function formActivation(locator: ObservedElement) {
	return locator.evaluate((node) => {
		if (node.matches('select,input[type="checkbox"],input[type="radio"]'))
			return "choice";
		if (!("form" in node) || !node.form) return "";
		if (
			node.matches(
				'button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]',
			)
		)
			return "submit";
		return node.matches("input") ? "input" : "";
	});
}

function changesControl(kind: string) {
	return ["click", "press", "check", "uncheck", "select", "fill"].includes(
		kind,
	);
}

function restrictedActivation(
	readOnlyWeb: boolean,
	name: string,
	form: string,
	kind: string,
	key: unknown,
) {
	if (!changesControl(kind)) return false;
	if (sideEffectName(name)) return true;
	if (["check", "uncheck", "select"].includes(kind) || form === "choice")
		return readOnlyWeb;
	if (kind === "press" && key === "Enter" && form === "input") return true;
	return (
		form === "submit" &&
		(kind === "click" ||
			(kind === "press" && (key === "Enter" || key === "Space" || key === " ")))
	);
}

function isPrintableKey(value: string): boolean {
	return (
		/^[\x20-\x7e]$/u.test(value) ||
		/^(Enter|Tab|Escape|Backspace|Delete|Space|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/u.test(
			value,
		)
	);
}

function assertArtifactName(name: string): void {
	if (
		name.length < 1 ||
		name.length > 255 ||
		![...name].every((character) => {
			const code = character.codePointAt(0) ?? 0;
			return (
				code >= 0x20 && code !== 0x7f && character !== "/" && character !== "\\"
			);
		})
	)
		throw new Error("BROWSER_ARTIFACT_NAME_INVALID");
}

function assertArtifactDescriptor(descriptor: FileDescriptorV1): void {
	assertArtifactName(descriptor.name);
	if (
		!Number.isSafeInteger(descriptor.sizeBytes) ||
		descriptor.sizeBytes < 0 ||
		!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(descriptor.mediaType) ||
		!/^[a-f0-9]{64}$/u.test(descriptor.sha256)
	)
		throw new Error("BROWSER_ARTIFACT_DESCRIPTOR_INVALID");
}

function descriptorForBytes(
	name: string,
	mediaType: string,
	bytes: Uint8Array,
): FileDescriptorV1 {
	assertArtifactName(name);
	if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mediaType))
		throw new Error("BROWSER_ARTIFACT_MEDIA_TYPE_INVALID");
	return {
		name,
		mediaType,
		sizeBytes: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

function releaseElements(state: PageState) {
	for (const { handle } of state.elements.values())
		void handle.dispose().catch(() => {});
	state.elements.clear();
}

function pageStateFor(
	page: Page,
	pages: Map<string, PageState>,
	recovery?: Pick<BrowserPageRecoveryInputV1, "pageId" | "pageRevision">,
): PageState {
	const existing = [...pages.values()].find((entry) => entry.page === page);
	if (existing) return existing;
	const state: PageState = {
		pageId: recovery?.pageId ?? `page-${randomUUID()}`,
		page,
		revision: recovery?.pageRevision ?? 1,
		elements: new Map(),
		selectedFiles: new Set(),
	};
	page.on("framenavigated", (frame: Frame) => {
		state.revision += 1;
		releaseElements(state);
		if (frame === page.mainFrame()) state.activeFrame = undefined;
	});
	page.on("close", () => {
		releaseElements(state);
		releaseSelectedFiles(state);
		pages.delete(state.pageId);
	});
	pages.set(state.pageId, state);
	return state;
}

export function createBrowserObserveControllerV1(input: {
	readonly browserExpiresAt?: () => number | undefined;
	readonly context: BrowserContext;
	readonly capability:
		| BrowserCapabilityAvailableV1
		| (() => BrowserCapabilityAvailableV1);
	readonly controlledFixture?: BrowserControlledFixtureV1;
	readonly readOnlyWeb?: true;
	readonly authorizeOperatorRequest?: (page: Page, url: string) => boolean;
	readonly recoveryBinding?: BrowserContextRecoveryBindingV1;
	readonly maxTextBytes?: number;
	readonly redact?: (value: string) => string;
}) {
	const readCapability = (): BrowserCapabilityAvailableV1 =>
		typeof input.capability === "function"
			? input.capability()
			: input.capability;
	const pages = new Map<string, PageState>();
	const maxTextBytes = input.maxTextBytes ?? 32_768;
	const redact = input.redact ?? ((value: string) => value);
	let policyInstallation: Promise<void> | undefined;
	let navigating = false;
	let inFlightActions = 0;
	const actions = new Map<string, BrowserActionRecordV1>();
	const actionsById = new Map<string, BrowserActionRecordV1>();
	const actionDigests = new Map<string, string>();
	const activeActionIds = new Set<string>();
	const activeIdempotencyKeys = new Set<string>();
	const cancelledActionIds = new Set<string>();
	let downloadCount = 0;
	const confirmations = new Map<
		string,
		{
			confirmation: BrowserSideEffectConfirmationV1;
			digest: string;
			formUrl?: string;
			request: BrowserActionRequestV1;
		}
	>();
	const submissions = browserFormSubmissions();
	const withFormSubmission = (
		state: PageState,
		target: ObservedElement,
		url: string,
		activate: () => Promise<void>,
		files: readonly BrowserFormFile[],
		revalidate?: () => void,
		observed?: (receipt: BrowserFormReceipt) => Promise<void>,
		selectedFile?: () => Promise<boolean>,
	) =>
		submissions.submit(
			state.page,
			target,
			url,
			activate,
			readCapability().policy.actionTimeoutMs,
			revalidate,
			observed,
			selectedFile,
			files,
		);
	const confirmationInFlight = new Set<string>();

	function allowedOrigins(): ReadonlySet<string> {
		return new Set(readCapability().policy.allowedOrigins.map(normalizeOrigin));
	}

	function pendingConfirmation(input_: BrowserSideEffectConfirmationInputV1) {
		if (confirmationInFlight.has(input_.confirmationId))
			throw new Error("BROWSER_SIDE_EFFECT_CONFIRMATION_INVALID");
		const pending = confirmations.get(input_.confirmationId);
		if (
			!pending ||
			(input_.command === "confirm" &&
				pending.confirmation.expiresAt !== undefined &&
				Date.parse(pending.confirmation.expiresAt) <= Date.now()) ||
			pending.confirmation.actionId !== input_.actionId ||
			pending.request.operationRef !== input_.operationRef ||
			pending.request.attemptRef !== input_.attemptRef ||
			pending.confirmation.subjectId !== input_.subjectId ||
			pending.confirmation.subjectId !== input_.authorization.subjectId ||
			pending.confirmation.agentId !== input_.authorization.agentId ||
			pending.confirmation.conversationId !==
				input_.authorization.conversationId ||
			pending.confirmation.executionId !== input_.authorization.executionId ||
			pending.confirmation.capabilityVersion !==
				input_.executionBinding.capabilityVersion ||
			pending.confirmation.pageRevision !==
				input_.executionBinding.pageRevision ||
			!pending.request.executionBinding ||
			pending.request.executionBinding.agentId !==
				input_.executionBinding.agentId ||
			pending.request.executionBinding.conversationId !==
				input_.executionBinding.conversationId ||
			pending.request.executionBinding.executionId !==
				input_.executionBinding.executionId ||
			pending.request.executionBinding.sessionGeneration !==
				input_.executionBinding.sessionGeneration ||
			pending.request.executionBinding.resourceFence !==
				input_.executionBinding.resourceFence ||
			pending.request.executionBinding.workloadRevision !==
				input_.executionBinding.workloadRevision ||
			pending.request.executionBinding.imageDigest !==
				input_.executionBinding.imageDigest
		)
			throw new Error("BROWSER_SIDE_EFFECT_CONFIRMATION_INVALID");
		return pending;
	}

	function applyActionTimeout(page: Page) {
		page.setDefaultTimeout?.(readCapability().policy.actionTimeoutMs);
	}

	function admittedPage(page: Page) {
		const { maxPages, maxTabs } = readCapability().policy;
		return input.context
			.pages()
			.slice(0, Math.min(maxPages, maxTabs))
			.includes(page);
	}
	function installPolicy() {
		policyInstallation ??= registerPolicy().catch((error: unknown) => {
			policyInstallation = undefined;
			throw error;
		});
		return policyInstallation;
	}
	async function registerPolicy() {
		if (input.readOnlyWeb) {
			await input.context.routeWebSocket("**/*", (socket) => socket.close());
			const enforceLimit = (page: Page) => {
				if (!admittedPage(page)) void page.close().catch(() => {});
			};
			input.context.on("page", enforceLimit);
			for (const page of input.context.pages()) enforceLimit(page);
		}
		await input.context.route("**/*", async (route: Route) => {
			try {
				const request = route.request();
				let inspected: { postData?: Buffer } | undefined;
				if (input.readOnlyWeb) {
					const page = request.frame().page();
					if (!admittedPage(page)) return route.abort("blockedbyclient");
					if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
						const operatorAllowed = () =>
							input.authorizeOperatorRequest?.(page, request.url());
						const type = request.headers()["content-type"] ?? "";
						if (!operatorAllowed()) {
							inspected = await submissions.consume(request);
							if (!inspected) return route.abort("blockedbyclient");
						} else if (isMultipartForm(type)) {
							const state = [...pages.values()].find(
								(entry) => entry.page === page,
							);
							let files: SelectedFormFile[] = [];
							if (
								state?.selectedFiles.size &&
								request.frame() === page.mainFrame()
							) {
								files = [...state.selectedFiles].filter(
									(file) => file.url === request.url(),
								);
							}
							const body = await verifiedFormPostBody(
								type,
								request.postDataBuffer(),
								files,
								false,
							);
							if (!body || !operatorAllowed())
								return route.abort("blockedbyclient");
							inspected = { postData: body };
						}
					}
				}
				const requestUrl = request.url();
				assertAllowedUrl(requestUrl, allowedOrigins());
				if (input.controlledFixture) {
					if (input.controlledFixture.url === requestUrl) {
						await route.fulfill({
							contentType: "text/html",
							body: input.controlledFixture.body,
						});
					} else {
						await route.abort("blockedbyclient");
					}
					return;
				}
				await route.fallback(inspected);
			} catch {
				await route.abort("blockedbyclient");
			}
		});
	}

	function requirePage(reference: BrowserPageReferenceV1): PageState {
		const state = pages.get(reference.pageId);
		if (!state || state.revision !== reference.pageRevision)
			throw new Error("BROWSER_PAGE_REFERENCE_STALE");
		return state;
	}

	async function navigate(
		url: string,
		revalidate?: () => void,
	): Promise<BrowserPageReferenceV1> {
		if (navigating || inFlightActions)
			throw new Error("BROWSER_ACTION_CONCURRENCY_LIMIT");
		navigating = true;
		try {
			await installPolicy();
			const capability = readCapability();
			assertAllowedUrl(url, allowedOrigins());
			if (input.context.pages().length > capability.policy.maxPages)
				throw new Error("BROWSER_PAGE_LIMIT_EXCEEDED");
			const page = input.context.pages()[0] ?? (await input.context.newPage());
			applyActionTimeout(page);
			const state = pageStateFor(page, pages);
			revalidate?.();
			const isControlledFixture = input.controlledFixture?.url === url;
			if (isControlledFixture) {
				await page.setContent(input.controlledFixture?.body ?? "", {
					waitUntil: "domcontentloaded",
				});
				return { pageId: state.pageId, pageRevision: state.revision };
			}
			await page.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: capability.policy.navigationTimeoutMs,
			});
			assertAllowedUrl(page.url(), allowedOrigins());
			return { pageId: state.pageId, pageRevision: state.revision };
		} finally {
			navigating = false;
		}
	}

	async function observe(
		reference: BrowserPageReferenceV1,
	): Promise<BrowserObservationV1> {
		const state = requirePage(reference);
		applyActionTimeout(state.page);
		const root = state.activeFrame ?? state.page;
		const origin = new URL(state.page.url()).origin;
		const body = root.locator("body");
		const text = redact(
			await body.innerText({
				timeout: readCapability().policy.actionTimeoutMs,
			}),
		).slice(0, maxTextBytes);
		const candidates = root.locator("a,button,input,textarea,select");
		const elements: BrowserElementReferenceV1[] = [];
		const count = Math.min(await candidates.count(), 100);
		for (let index = 0; index < count; index += 1) {
			const candidate = await candidates
				.nth(index)
				.elementHandle({ timeout: readCapability().policy.actionTimeoutMs });
			let retained = false;
			try {
				if (!(await candidate.isVisible())) continue;
				const role =
					(await candidate.getAttribute("role")) ??
					(await candidate.evaluate((node) => node.tagName.toLowerCase()));
				const rawName =
					(await candidate.getAttribute("aria-label")) ??
					(await candidate.innerText().catch(() => ""));
				const elementId = `element-${randomUUID()}`;
				const form = await formActivation(candidate);
				requirePage(reference);
				if (state.elements.size >= 200) {
					const oldest = state.elements.entries().next().value;
					if (oldest) {
						state.elements.delete(oldest[0]);
						void oldest[1].handle.dispose().catch(() => {});
					}
				}
				state.elements.set(elementId, {
					revision: reference.pageRevision,
					handle: candidate,
					name: rawName.trim().slice(0, 256),
					form,
					frame: state.activeFrame,
				});
				elements.push({
					elementId,
					pageId: state.pageId,
					pageRevision: state.revision,
					role: redact(role),
					name: redact(rawName).trim().slice(0, 256),
				});
				retained = true;
			} finally {
				if (!retained) await candidate.dispose().catch(() => {});
			}
		}
		const title = await state.page.title();
		const frameCount = (await state.page.locator("iframe").count()) + 1;
		requirePage(reference);
		return {
			page: reference,
			origin,
			title: redact(title),
			text,
			tabCount: input.context.pages().length,
			frameCount,
			elements,
		};
	}

	function listPages(): readonly BrowserPageReferenceV1[] {
		const maxTabs = readCapability().policy.maxTabs;
		return input.context
			.pages()
			.slice(0, maxTabs)
			.map((page) => pageReference(pageStateFor(page, pages)));
	}

	async function recoverPage(
		recovery: BrowserPageRecoveryInputV1,
	): Promise<BrowserPageReferenceV1> {
		await installPolicy();
		const capability = readCapability();
		if (
			nonEmpty(recovery.pageId) === false ||
			nonEmpty(recovery.url) === false ||
			nonEmpty(recovery.origin) === false ||
			!Number.isSafeInteger(recovery.tabIndex) ||
			recovery.tabIndex < 0 ||
			recovery.tabIndex >= capability.policy.maxTabs ||
			!Number.isSafeInteger(recovery.pageRevision) ||
			recovery.pageRevision < 1 ||
			!Number.isSafeInteger(recovery.capabilityVersion) ||
			recovery.capabilityVersion < 1 ||
			!Number.isSafeInteger(recovery.sessionGeneration) ||
			recovery.sessionGeneration < 1 ||
			!Number.isSafeInteger(recovery.resourceFence) ||
			recovery.resourceFence < 1 ||
			!Number.isSafeInteger(recovery.workloadRevision) ||
			recovery.workloadRevision < 1 ||
			!/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/u.test(recovery.imageDigest)
		)
			throw new Error("BROWSER_PAGE_RECOVERY_INVALID");
		const binding = input.recoveryBinding;
		if (
			!binding ||
			binding.sessionGeneration !== recovery.sessionGeneration ||
			binding.resourceFence !== recovery.resourceFence ||
			binding.workloadRevision !== recovery.workloadRevision ||
			binding.imageDigest !== recovery.imageDigest
		)
			throw new Error("BROWSER_PAGE_RECOVERY_BINDING_MISMATCH");
		if (capability.capabilityVersion !== recovery.capabilityVersion)
			throw new Error("BROWSER_PAGE_RECOVERY_CAPABILITY_MISMATCH");
		const page = input.context.pages()[recovery.tabIndex];
		if (!page) throw new Error("BROWSER_PAGE_RECOVERY_PAGE_MISSING");
		if (page.url() !== recovery.url)
			throw new Error("BROWSER_PAGE_RECOVERY_URL_MISMATCH");
		const origin = new URL(page.url()).origin;
		if (origin !== normalizeOrigin(recovery.origin))
			throw new Error("BROWSER_PAGE_RECOVERY_ORIGIN_MISMATCH");
		assertAllowedUrl(page.url(), allowedOrigins());
		for (const state of pages.values()) releaseElements(state);
		const existingByPage = [...pages.values()].find(
			(state) => state.page === page,
		);
		if (
			existingByPage &&
			(existingByPage.pageId !== recovery.pageId ||
				existingByPage.revision !== recovery.pageRevision)
		)
			throw new Error("BROWSER_PAGE_RECOVERY_REVISION_MISMATCH");
		const existing = [...pages.values()].find(
			(state) => state.pageId === recovery.pageId,
		);
		if (existing && existing.page !== page)
			throw new Error("BROWSER_PAGE_RECOVERY_PAGE_CONFLICT");
		const state = pageStateFor(page, pages, recovery);
		releaseElements(state);
		state.activeFrame = undefined;
		return { pageId: state.pageId, pageRevision: state.revision };
	}

	function observedSideEffect(
		page: BrowserPageReferenceV1,
		elementId: string,
		kind: string,
		key: unknown,
	) {
		const state = pages.get(page.pageId);
		const element = state?.elements.get(elementId);
		if (
			!state ||
			!element ||
			state.revision !== page.pageRevision ||
			element.revision !== page.pageRevision ||
			element.frame !== state.activeFrame
		)
			return true;
		return restrictedActivation(
			input.readOnlyWeb === true,
			element.name,
			element.form,
			kind,
			key,
		);
	}

	function resolveElement(
		reference: BrowserElementReferenceV1,
	): ObservedElement {
		const state = pages.get(reference.pageId);
		if (!state || state.revision !== reference.pageRevision)
			throw new Error("BROWSER_ELEMENT_REFERENCE_STALE");
		const stored = state.elements.get(reference.elementId);
		if (
			!stored ||
			stored.revision !== reference.pageRevision ||
			stored.frame !== state.activeFrame
		)
			throw new Error("BROWSER_ELEMENT_REFERENCE_STALE");
		return stored.handle;
	}

	function pageReference(state: PageState): BrowserPageReferenceV1 {
		return { pageId: state.pageId, pageRevision: state.revision };
	}

	function actionDigest(request: BrowserActionRequestV1): string {
		return digest({
			kind: request.kind,
			page: request.page,
			target: request.target,
			targetPage: request.targetPage,
			value: request.value,
			key: request.key,
			durationMs: request.durationMs,
			attachmentRef: request.upload?.attachmentRef,
			file: request.file
				? {
						descriptor: request.file.descriptor,
						sha256: createHash("sha256")
							.update(request.file.bytes)
							.digest("hex"),
					}
				: undefined,
			sideEffect: request.sideEffect,
			authorization: request.authorization,
			executionBinding: request.executionBinding,
		});
	}

	function requireAuthorization(
		request: BrowserActionRequestV1,
	): BrowserActionAuthorizationV1 {
		const authorization = request.authorization;
		if (
			!authorization ||
			!nonEmpty(authorization.subjectId) ||
			!nonEmpty(authorization.agentId) ||
			!nonEmpty(authorization.conversationId) ||
			!nonEmpty(authorization.executionId)
		)
			throw new BrowserActionRejectedError(
				"BROWSER_ACTION_AUTHORIZATION_REQUIRED",
			);
		return authorization;
	}

	function actionRecord(
		request: BrowserActionRequestV1,
		status: BrowserActionRecordV1["status"],
		page: BrowserPageReferenceV1,
		createdAt: string,
		fields: Partial<BrowserActionRecordV1> = {},
		options: { readonly index?: boolean } = {},
	): BrowserActionRecordV1 {
		const actionId = request.actionId ?? `action-${randomUUID()}`;
		const record = Object.freeze({
			actionId,
			...(request.operationRef ? { operationRef: request.operationRef } : {}),
			...(request.attemptRef ? { attemptRef: request.attemptRef } : {}),
			kind: request.kind,
			status,
			page,
			sideEffect: request.sideEffect === true,
			...(request.executionBinding
				? { executionBinding: request.executionBinding }
				: {}),
			createdAt,
			...fields,
		});
		if (options.index !== false) actionsById.set(record.actionId, record);
		return record;
	}

	function cancelAction(actionId: string): boolean {
		if (!nonEmpty(actionId) || actionsById.has(actionId)) return false;
		cancelledActionIds.add(actionId);
		return true;
	}

	function readAction(input_: {
		readonly actionId?: string;
		readonly idempotencyKey?: string;
		readonly executionBinding?: BrowserActionExecutionBindingV1;
	}): BrowserActionRecordV1 | null {
		const byActionId = input_.actionId
			? actionsById.get(input_.actionId)
			: undefined;
		const byIdempotencyKey = input_.idempotencyKey
			? actions.get(input_.idempotencyKey)
			: undefined;
		if (
			input_.actionId &&
			input_.idempotencyKey &&
			((byActionId === undefined) !== (byIdempotencyKey === undefined) ||
				(byActionId !== undefined &&
					byActionId.actionId !== byIdempotencyKey?.actionId))
		)
			throw new Error("BROWSER_ACTION_READBACK_CONFLICT");
		const record = byActionId ?? byIdempotencyKey;
		if (
			input_.executionBinding !== undefined &&
			!validExecutionBinding(input_.executionBinding)
		)
			throw new Error("BROWSER_ACTION_READBACK_BINDING_INVALID");
		const recordBinding = record?.executionBinding;
		if (
			record &&
			(recordBinding || input_.executionBinding) &&
			(!recordBinding ||
				!input_.executionBinding ||
				!sameExecutionBinding(recordBinding, input_.executionBinding))
		)
			throw new Error("BROWSER_ACTION_READBACK_BINDING_CONFLICT");
		return record ?? null;
	}

	async function executeAction(
		input_: BrowserActionRequestV1,
		revalidate?: () => void,
		signal?: AbortSignal,
		observeReceipt?: (receipt: BrowserFormReceipt) => Promise<void>,
	): Promise<BrowserActionRecordV1> {
		const supplied = input_.executionBinding;
		const binding =
			supplied === undefined
				? undefined
				: Object.freeze({
						agentId: supplied?.agentId,
						conversationId: supplied?.conversationId,
						executionId: supplied?.executionId,
						capabilityVersion: supplied?.capabilityVersion,
						pageRevision: supplied?.pageRevision,
						sessionGeneration: supplied?.sessionGeneration,
						resourceFence: supplied?.resourceFence,
						workloadRevision: supplied?.workloadRevision,
						imageDigest: supplied?.imageDigest,
					});
		if (
			binding !== undefined &&
			(!validExecutionBinding(binding) ||
				binding.pageRevision !== input_.page.pageRevision)
		)
			throw new Error("BROWSER_ACTION_BINDING_INVALID");
		const request: BrowserActionRequestV1 = binding
			? { ...input_, executionBinding: binding }
			: input_;
		const createdAt = new Date().toISOString();
		const actionId = request.actionId ?? `action-${randomUUID()}`;
		if (!request.operationRef || !request.attemptRef)
			return actionRecord(request, "rejected", request.page, createdAt, {
				actionId,
				reasonCode: "BROWSER_ACTION_OPERATION_REQUIRED",
			});
		const requestDigest = actionDigest(request);
		const previous = request.idempotencyKey
			? actions.get(request.idempotencyKey)
			: undefined;
		if (previous) {
			if (actionDigests.get(request.idempotencyKey as string) !== requestDigest)
				return actionRecord(request, "rejected", previous.page, createdAt, {
					actionId,
					reasonCode: "BROWSER_ACTION_IDEMPOTENCY_CONFLICT",
				});
			if (
				previous.status !== "rejected" ||
				previous.reasonCode !== "BROWSER_SIDE_EFFECT_CONFIRMATION_REQUIRED"
			)
				return previous;
		}

		let state: PageState;
		try {
			state = requirePage(request.page);
		} catch (error) {
			return actionRecord(request, "rejected", request.page, createdAt, {
				actionId,
				reasonCode:
					error instanceof Error
						? error.message
						: "BROWSER_PAGE_REFERENCE_STALE",
			});
		}
		const capability = readCapability();
		try {
			const isControlledFixturePage =
				input.controlledFixture !== undefined &&
				state.page.url() === "about:blank";
			if (!isControlledFixturePage)
				assertAllowedUrl(state.page.url(), allowedOrigins());
		} catch (error) {
			return actionRecord(
				request,
				"rejected",
				pageReference(state),
				createdAt,
				{
					actionId,
					reasonCode:
						error instanceof Error
							? error.message
							: "BROWSER_NAVIGATION_ORIGIN_DENIED",
				},
			);
		}
		const isArtifactAction = ["screenshot", "download", "upload"].includes(
			request.kind,
		);
		if (
			(!isArtifactAction && !capability.operations.includes("interact")) ||
			(isArtifactAction && !capability.operations.includes("files"))
		)
			return actionRecord(
				request,
				"rejected",
				pageReference(state),
				createdAt,
				{
					actionId,
					reasonCode: isArtifactAction
						? "BROWSER_CAPABILITY_FILES_UNAVAILABLE"
						: "BROWSER_CAPABILITY_INTERACT_UNAVAILABLE",
				},
			);

		let locator: ObservedElement | undefined;
		if (request.target) {
			if (
				request.target.pageId !== request.page.pageId ||
				request.target.pageRevision !== request.page.pageRevision
			)
				return actionRecord(
					request,
					"rejected",
					pageReference(state),
					createdAt,
					{
						actionId,
						reasonCode: "BROWSER_ELEMENT_PAGE_MISMATCH",
					},
				);
			try {
				locator = resolveElement(request.target);
			} catch (error) {
				return actionRecord(
					request,
					"rejected",
					pageReference(state),
					createdAt,
					{
						actionId,
						reasonCode:
							error instanceof Error
								? error.message
								: "BROWSER_ELEMENT_REFERENCE_STALE",
					},
				);
			}
		}
		const alreadyActive =
			activeActionIds.has(actionId) ||
			(request.idempotencyKey !== undefined &&
				activeIdempotencyKeys.has(request.idempotencyKey));
		if (alreadyActive)
			return actionRecord(
				request,
				"unknown",
				pageReference(state),
				createdAt,
				{
					actionId,
					sideEffect: request.sideEffect === true || request.kind === "upload",
					reasonCode: "BROWSER_ACTION_IN_FLIGHT",
				},
				{ index: false },
			);
		if (navigating || inFlightActions >= capability.policy.maxConcurrentActions)
			return actionRecord(
				request,
				"rejected",
				pageReference(state),
				createdAt,
				{
					actionId,
					reasonCode: "BROWSER_ACTION_CONCURRENCY_LIMIT",
				},
			);
		activeActionIds.add(actionId);
		if (request.idempotencyKey !== undefined)
			activeIdempotencyKeys.add(request.idempotencyKey);
		inFlightActions += 1;
		try {
			if (
				locator &&
				!(await locator.evaluate((node) => node.isConnected).catch(() => false))
			)
				return actionRecord(
					request,
					"rejected",
					pageReference(state),
					createdAt,
					{ actionId, reasonCode: "BROWSER_ELEMENT_REFERENCE_STALE" },
				);
			let restrictedControl = false;
			if (changesControl(request.kind) && locator && request.target) {
				const liveName =
					(await locator.getAttribute("aria-label")) ??
					(await locator.innerText());
				restrictedControl =
					observedSideEffect(
						request.page,
						request.target.elementId,
						request.kind,
						request.key,
					) ||
					sideEffectName(request.target.name) ||
					restrictedActivation(
						input.readOnlyWeb === true,
						liveName,
						await formActivation(locator),
						request.kind,
						request.key,
					);
			}
			const inferredSideEffect =
				request.sideEffect === true ||
				request.confirmation !== undefined ||
				request.kind === "upload" ||
				restrictedControl;
			let authorizedFormUrl: string | undefined;
			let authorization: BrowserActionAuthorizationV1 | undefined;
			if (inferredSideEffect) {
				try {
					authorization = requireAuthorization(request);
				} catch (error) {
					return actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							sideEffect: true,
							reasonCode:
								error instanceof BrowserActionRejectedError
									? error.code
									: "BROWSER_ACTION_AUTHORIZATION_REQUIRED",
						},
					);
				}
			}
			if (inferredSideEffect && !capability.operations.includes("side_effects"))
				return actionRecord(
					request,
					"rejected",
					pageReference(state),
					createdAt,
					{
						actionId,
						sideEffect: true,
						reasonCode: "BROWSER_SIDE_EFFECTS_UNAVAILABLE",
					},
				);
			if (
				inferredSideEffect &&
				(input.readOnlyWeb || capability.policy.requireSideEffectConfirmation)
			) {
				if (!authorization)
					return actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							sideEffect: true,
							reasonCode: "BROWSER_ACTION_AUTHORIZATION_REQUIRED",
						},
					);
				const currentOrigin = new URL(state.page.url()).origin;
				const confirmation = request.confirmation;
				if (!confirmation) {
					const formUrl =
						input.readOnlyWeb &&
						locator &&
						["click", "press", "upload"].includes(request.kind)
							? await formPostTarget(locator, currentOrigin)
							: undefined;
					if (input.readOnlyWeb && !formUrl && request.kind !== "upload")
						return actionRecord(
							request,
							"rejected",
							pageReference(state),
							createdAt,
							{
								actionId,
								sideEffect: true,
								reasonCode: "BROWSER_FORM_TARGET_UNAVAILABLE",
							},
						);
					const now = Date.now();
					const expiresAt = Math.min(
						now + Math.min(capability.policy.maxBrowserDurationMs, 300_000),
						input.browserExpiresAt?.() ?? Number.POSITIVE_INFINITY,
					);
					if (expiresAt <= now)
						return actionRecord(
							request,
							"rejected",
							pageReference(state),
							createdAt,
							{
								actionId,
								sideEffect: true,
								reasonCode: "BROWSER_CONFIRMATION_EXPIRED",
							},
						);
					const preview: BrowserSideEffectConfirmationV1 = Object.freeze({
						confirmationId: `confirmation-${randomUUID()}`,
						actionId,
						subjectId: authorization.subjectId,
						agentId: authorization.agentId,
						conversationId: authorization.conversationId,
						executionId: authorization.executionId,
						origin: currentOrigin,
						pageRevision: state.revision,
						...(request.target ? { elementId: request.target.elementId } : {}),
						expiresAt: new Date(expiresAt).toISOString(),
						parameterDigest: requestDigest,
						capabilityVersion: capability.capabilityVersion,
						preview: { kind: request.kind, name: request.target?.name ?? "" },
					});
					confirmations.set(preview.confirmationId, {
						confirmation: preview,
						digest: requestDigest,
						formUrl,
						request,
					});
					const record = actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							sideEffect: true,
							reasonCode: "BROWSER_SIDE_EFFECT_CONFIRMATION_REQUIRED",
							confirmation: preview,
						},
					);
					if (request.idempotencyKey) {
						actions.set(request.idempotencyKey, record);
						actionsById.set(record.actionId, record);
						actionDigests.set(request.idempotencyKey, requestDigest);
					}
					return record;
				}
				const pending = confirmations.get(confirmation.confirmationId);
				if (
					!pending ||
					pending.digest !== requestDigest ||
					confirmation.actionId !== actionId ||
					confirmation.parameterDigest !== pending.digest ||
					confirmation.capabilityVersion !== capability.capabilityVersion ||
					confirmation.origin !== currentOrigin ||
					confirmation.pageRevision !== state.revision ||
					confirmation.subjectId !== authorization.subjectId ||
					confirmation.agentId !== authorization.agentId ||
					confirmation.conversationId !== authorization.conversationId ||
					confirmation.executionId !== authorization.executionId ||
					confirmation.elementId !== request.target?.elementId ||
					confirmation.preview.kind !== pending.confirmation.preview.kind ||
					confirmation.preview.name !== pending.confirmation.preview.name
				)
					return actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							sideEffect: true,
							reasonCode: "BROWSER_SIDE_EFFECT_CONFIRMATION_INVALID",
						},
					);
				if (
					input.readOnlyWeb &&
					(!locator ||
						(!pending.formUrl && request.kind !== "upload") ||
						(await formPostTarget(locator, currentOrigin)) !== pending.formUrl)
				)
					return actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{ actionId, reasonCode: "BROWSER_FORM_TARGET_STALE" },
					);
				authorizedFormUrl = pending.formUrl;
				confirmations.delete(confirmation.confirmationId);
			}

			const targetPageState = request.targetPage
				? pages.get(request.targetPage.pageId)
				: undefined;
			if (request.kind === "switch_tab") {
				if (
					!targetPageState ||
					targetPageState.revision !== request.targetPage?.pageRevision
				)
					return actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							reasonCode: "BROWSER_TAB_REFERENCE_STALE",
						},
					);
			}
			if (
				[
					"click",
					"fill",
					"select",
					"check",
					"uncheck",
					"press",
					"hover",
					"scroll",
					"switch_frame",
					"download",
					"upload",
				].includes(request.kind) &&
				!locator
			)
				return actionRecord(
					request,
					"rejected",
					pageReference(state),
					createdAt,
					{
						actionId,
						reasonCode: "BROWSER_ACTION_TARGET_REQUIRED",
					},
				);

			let artifact: BrowserArtifactV1 | undefined;
			let fileSelectedLocally = false;
			try {
				await installPolicy();
				if (cancelledActionIds.delete(actionId)) {
					const record = actionRecord(
						request,
						"rejected",
						pageReference(state),
						createdAt,
						{
							actionId,
							reasonCode: "BROWSER_ACTION_CANCELLED_BEFORE_START",
						},
					);
					if (request.idempotencyKey) {
						actions.set(request.idempotencyKey, record);
						actionsById.set(record.actionId, record);
						actionDigests.set(request.idempotencyKey, requestDigest);
					}
					return record;
				}
				const timeout = readCapability().policy.actionTimeoutMs;
				if (
					state.revision !== request.page.pageRevision ||
					(locator &&
						request.target &&
						state.elements.get(request.target.elementId)?.handle !== locator)
				)
					throw new BrowserActionRejectedError(
						"BROWSER_ELEMENT_REFERENCE_STALE",
					);
				revalidate?.();
				if (
					authorizedFormUrl &&
					locator &&
					(request.kind === "click" || request.kind === "press")
				) {
					await syncFormDocument(state);
					const authorizedFiles = await formFileAuthority(
						state,
						locator,
						false,
					);
					const validateSubmission = () => {
						revalidate?.();
						authorizedFiles.revalidate();
					};
					const receipt = await withFormSubmission(
						state,
						locator,
						authorizedFormUrl,
						async () => {
							if (request.kind === "click") await locator.click({ timeout });
							else await locator.press(request.key ?? "Enter", { timeout });
						},
						authorizedFiles.files,
						validateSubmission,
						observeReceipt,
					);
					if (!receipt) throw new Error("BROWSER_ACTION_RESULT_UNCONFIRMED");
				} else
					switch (request.kind) {
						case "click":
							await locator?.click({ timeout });
							break;
						case "fill": {
							const type = await locator?.getAttribute("type");
							const name = await locator?.getAttribute("name");
							if (
								type === "hidden" ||
								type === "password" ||
								/(password|token|secret|key)/iu.test(name ?? "")
							)
								throw new BrowserActionRejectedError(
									"BROWSER_SENSITIVE_FIELD_DENIED",
								);
							if (
								typeof request.value !== "string" ||
								request.value.length > 4096
							)
								throw new BrowserActionRejectedError(
									"BROWSER_ACTION_VALUE_INVALID",
								);
							readCapability();
							revalidate?.();
							await locator?.fill(request.value, { timeout });
							break;
						}
						case "select":
							if (
								typeof request.value !== "string" ||
								request.value.length > 256
							)
								throw new BrowserActionRejectedError(
									"BROWSER_ACTION_VALUE_INVALID",
								);
							await locator?.selectOption(request.value, { timeout });
							break;
						case "check":
							await locator?.check({ timeout });
							break;
						case "uncheck":
							await locator?.uncheck({ timeout });
							break;
						case "press":
							if (
								typeof request.key !== "string" ||
								!isPrintableKey(request.key)
							)
								throw new BrowserActionRejectedError(
									"BROWSER_ACTION_KEY_INVALID",
								);
							await locator?.press(request.key, { timeout });
							break;
						case "hover":
							await locator?.hover({ timeout });
							break;
						case "scroll":
							await locator?.scrollIntoViewIfNeeded({ timeout });
							break;
						case "wait": {
							const durationMs = request.durationMs ?? 0;
							if (
								!Number.isSafeInteger(durationMs) ||
								durationMs < 0 ||
								durationMs > timeout
							)
								throw new BrowserActionRejectedError(
									"BROWSER_ACTION_WAIT_INVALID",
								);
							await new Promise<void>((resolve) =>
								setTimeout(resolve, durationMs),
							);
							break;
						}
						case "switch_tab":
							break;
						case "switch_frame": {
							const frame = await locator?.contentFrame();
							if (!frame)
								throw new BrowserActionRejectedError(
									"BROWSER_FRAME_UNAVAILABLE",
								);
							state.activeFrame = frame;
							releaseElements(state);
							break;
						}
						case "screenshot":
							artifact = await screenshotForState(state, capability);
							break;
						case "download":
							artifact = await downloadForState(state, locator, capability);
							break;
						case "upload": {
							let file = request.file;
							let revalidateFile = revalidate;
							let fileGrant: (() => void) | undefined;
							if (request.upload) {
								try {
									const source = await request.upload.read(signal);
									fileGrant = source.revalidate;
									revalidateFile = () => {
										signal?.throwIfAborted();
										requirePage(request.page);
										source.revalidate();
										revalidate?.();
									};
									revalidateFile();
									file = source;
								} catch {
									throw new BrowserActionRejectedError(
										"BROWSER_UPLOAD_FILE_UNAUTHORIZED",
									);
								}
							}
							const selectFile = () =>
								uploadForState(state, locator, file, capability);
							if (authorizedFormUrl && locator) {
								if (!file)
									throw new BrowserActionRejectedError(
										"BROWSER_UPLOAD_FILE_REQUIRED",
									);
								await syncFormDocument(state);
								const authorizedFiles = await formFileAuthority(
									state,
									locator,
									true,
								);
								const validateUpload = () => {
									revalidateFile?.();
									authorizedFiles.revalidate();
								};
								const descriptor = file.descriptor;
								const field = (await locator.getAttribute("name")) ?? "";
								const granted = fileGrant && {
									field,
									descriptor,
									revalidate: fileGrant,
								};
								if (granted && field) authorizedFiles.files.push(granted);
								let selection: SelectedFormFile["selection"] | undefined;
								try {
									const receipt = await withFormSubmission(
										state,
										locator,
										authorizedFormUrl,
										selectFile,
										authorizedFiles.files,
										validateUpload,
										observeReceipt,
										async () => {
											selection = await captureSelectedFile(
												locator,
												descriptor,
											);
											return selection.evaluate((value) => value !== null);
										},
									);
									if (!receipt)
										throw new Error("BROWSER_ACTION_RESULT_UNCONFIRMED");
									if (receipt === "file_selected" && selection) {
										revalidateFile?.();
										for (const previous of state.selectedFiles) {
											if (
												await locator.evaluate(
													(node, prior) => node === prior?.input,
													previous.selection,
												)
											) {
												state.selectedFiles.delete(previous);
												await previous.selection.dispose();
											}
										}
										if (granted) {
											state.selectedFiles.add({
												...granted,
												url: authorizedFormUrl,
												selection,
											});
											selection = undefined;
										}
										fileSelectedLocally = true;
									}
								} finally {
									await selection?.dispose().catch(() => {});
								}
							} else {
								await selectFile();
								fileSelectedLocally = !!input.readOnlyWeb;
							}
							break;
						}
					}
				if (artifact && request.publishArtifact) {
					signal?.throwIfAborted();
					revalidate?.();
				}
				const resultFile =
					artifact && request.publishArtifact
						? await request.publishArtifact(artifact)
						: undefined;
				const resultPage = targetPageState
					? pageReference(targetPageState)
					: pageReference(state);
				const cancelled = cancelledActionIds.delete(actionId);
				const record = actionRecord(
					request,
					cancelled ? "unknown" : "completed",
					resultPage,
					createdAt,
					{
						actionId,
						sideEffect: inferredSideEffect,
						reasonCode: cancelled
							? "BROWSER_ACTION_CANCELLED_UNCONFIRMED"
							: undefined,
						completedAt: new Date().toISOString(),
						...(fileSelectedLocally && !cancelled
							? { fileSelectedLocally: true as const }
							: {}),
						artifact: cancelled || resultFile ? undefined : artifact,
						...(resultFile ? { resultFile } : {}),
					},
				);
				if (request.idempotencyKey) {
					actions.set(request.idempotencyKey, record);
					actionsById.set(record.actionId, record);
					actionDigests.set(request.idempotencyKey, requestDigest);
				}
				return record;
			} catch (error) {
				const cancelled = cancelledActionIds.delete(actionId);
				const rejected = error instanceof BrowserActionRejectedError;
				const unconfirmedFile =
					error instanceof RuntimeFileResultUnconfirmedError;
				const record = actionRecord(
					request,
					cancelled || unconfirmedFile
						? "unknown"
						: rejected
							? "rejected"
							: inferredSideEffect
								? "unknown"
								: "failed",
					pageReference(state),
					createdAt,
					{
						actionId,
						sideEffect: inferredSideEffect,
						reasonCode: unconfirmedFile
							? "BROWSER_FILE_RESULT_UNCONFIRMED"
							: cancelled
								? "BROWSER_ACTION_CANCELLED_UNCONFIRMED"
								: rejected
									? error.code
									: inferredSideEffect
										? "BROWSER_ACTION_RESULT_UNCONFIRMED"
										: "BROWSER_ACTION_FAILED",
						completedAt: new Date().toISOString(),
					},
				);
				if (request.idempotencyKey) {
					actions.set(request.idempotencyKey, record);
					actionsById.set(record.actionId, record);
					actionDigests.set(request.idempotencyKey, requestDigest);
				}
				return record;
			}
		} finally {
			cancelledActionIds.delete(actionId);
			inFlightActions -= 1;
			activeActionIds.delete(actionId);
			if (request.idempotencyKey !== undefined)
				activeIdempotencyKeys.delete(request.idempotencyKey);
		}
	}

	async function screenshotForState(
		state: PageState,
		capability: BrowserCapabilityAvailableV1,
	): Promise<BrowserArtifactV1> {
		const bytes = await state.page.screenshot({
			type: "png",
			timeout: capability.policy.actionTimeoutMs,
		});
		if (bytes.byteLength > capability.policy.maxScreenshotBytes)
			throw new Error("BROWSER_SCREENSHOT_LIMIT_EXCEEDED");
		const descriptor = descriptorForBytes(
			`screenshot-${state.revision}.png`,
			"image/png",
			bytes,
		);
		return {
			page: pageReference(state),
			descriptor,
			bytes,
			kind: "screenshot",
		};
	}

	async function downloadForState(
		state: PageState,
		locator: ObservedElement | undefined,
		capability: BrowserCapabilityAvailableV1,
	): Promise<BrowserArtifactV1> {
		if (downloadCount >= capability.policy.maxDownloads)
			throw new Error("BROWSER_DOWNLOAD_LIMIT_EXCEEDED");
		if (!locator) throw new Error("BROWSER_ACTION_TARGET_REQUIRED");
		downloadCount += 1;
		const [download] = await Promise.all([
			state.page.waitForEvent("download", {
				timeout: capability.policy.actionTimeoutMs,
			}),
			locator.click({ timeout: capability.policy.actionTimeoutMs }),
		]);
		const stream = await download.createReadStream();
		if (!stream) {
			await download.delete().catch(() => undefined);
			throw new Error("BROWSER_DOWNLOAD_UNAVAILABLE");
		}
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of stream) {
			const value = Buffer.from(chunk as Uint8Array);
			size += value.byteLength;
			if (size > capability.policy.maxDownloadBytes) {
				await download.cancel().catch(() => undefined);
				stream.destroy();
				await download.delete().catch(() => undefined);
				throw new Error("BROWSER_DOWNLOAD_LIMIT_EXCEEDED");
			}
			chunks.push(value);
		}
		if (await download.failure()) {
			await download.delete().catch(() => undefined);
			throw new Error("BROWSER_DOWNLOAD_FAILED");
		}
		const bytes = Buffer.concat(chunks);
		await download.delete().catch(() => undefined);
		const descriptor = {
			name: download.suggestedFilename(),
			...(await inspectFileContentV1(
				bytes,
				capability.policy.maxDownloadBytes,
			)),
		};
		assertArtifactDescriptor(descriptor);
		return { page: pageReference(state), descriptor, bytes, kind: "download" };
	}

	async function uploadForState(
		_state: PageState,
		locator: ObservedElement | undefined,
		file: BrowserUploadRequestV1["file"] | undefined,
		capability: BrowserCapabilityAvailableV1,
	): Promise<void> {
		if (!locator) throw new Error("BROWSER_ACTION_TARGET_REQUIRED");
		if (!file) throw new Error("BROWSER_UPLOAD_FILE_REQUIRED");
		const { descriptor, bytes } = file;
		assertArtifactDescriptor(descriptor);
		if (
			descriptor.sizeBytes > capability.policy.maxUploadBytes ||
			descriptor.sizeBytes !== bytes.byteLength
		)
			throw new Error("BROWSER_UPLOAD_LIMIT_EXCEEDED");
		if (createHash("sha256").update(bytes).digest("hex") !== descriptor.sha256)
			throw new Error("BROWSER_UPLOAD_DIGEST_MISMATCH");
		await locator.setInputFiles(
			{
				name: descriptor.name,
				mimeType: descriptor.mediaType,
				buffer: Buffer.from(bytes),
			},
			{ timeout: capability.policy.actionTimeoutMs },
		);
	}

	function artifactResult(record: BrowserActionRecordV1): BrowserArtifactV1 {
		if (record.status !== "completed" || !record.artifact)
			throw new Error(record.reasonCode ?? "BROWSER_ARTIFACT_UNAVAILABLE");
		return record.artifact;
	}

	async function screenshot(
		reference: BrowserPageReferenceV1,
		idempotencyKey = `screenshot:${reference.pageId}:${reference.pageRevision}`,
		operationRef?: string,
		attemptRef?: string,
	): Promise<BrowserArtifactV1> {
		return artifactResult(
			await executeAction({
				kind: "screenshot",
				page: reference,
				idempotencyKey,
				operationRef,
				attemptRef,
			}),
		);
	}

	async function download(
		reference: BrowserPageReferenceV1,
		target: BrowserElementReferenceV1,
		idempotencyKey = `download:${target.elementId}`,
		operationRef?: string,
		attemptRef?: string,
	): Promise<BrowserArtifactV1> {
		return artifactResult(
			await executeAction({
				kind: "download",
				page: reference,
				target,
				idempotencyKey,
				operationRef,
				attemptRef,
			}),
		);
	}

	async function upload(input_: BrowserUploadRequestV1): Promise<void> {
		const result = await executeAction({
			kind: "upload",
			page: input_.page,
			target: input_.target,
			file: input_.file,
			operationRef: input_.operationRef,
			attemptRef: input_.attemptRef,
			idempotencyKey:
				input_.idempotencyKey ?? `upload:${input_.target.elementId}`,
			authorization: input_.authorization,
			confirmation: input_.confirmation,
		});
		if (result.status !== "completed")
			throw new Error(result.reasonCode ?? "BROWSER_UPLOAD_UNAVAILABLE");
	}

	async function confirmSideEffect(
		input_: BrowserSideEffectConfirmationInputV1,
	): Promise<BrowserActionRecordV1> {
		input_.signal?.throwIfAborted();
		const pending = pendingConfirmation(input_);
		if (input_.command === "confirm") {
			confirmationInFlight.add(input_.confirmationId);
			try {
				const record = await executeAction(
					{
						...pending.request,
						actionId: input_.actionId,
						executionBinding: input_.executionBinding,
						authorization: input_.authorization,
						confirmation: pending.confirmation,
					},
					() => {
						input_.signal?.throwIfAborted();
						input_.revalidate?.();
					},
					input_.signal,
					input_.observeReceipt,
				);
				input_.signal?.throwIfAborted();
				return record;
			} finally {
				confirmations.delete(input_.confirmationId);
				confirmationInFlight.delete(input_.confirmationId);
			}
		}
		confirmations.delete(input_.confirmationId);
		const reasonCode =
			input_.command === "reject"
				? "BROWSER_SIDE_EFFECT_REJECTED"
				: "BROWSER_SIDE_EFFECT_CANCELLED";
		const record = actionRecord(
			{
				...pending.request,
				actionId: input_.actionId,
				executionBinding: input_.executionBinding,
				authorization: input_.authorization,
				sideEffect: true,
			},
			"rejected",
			pending.request.page,
			new Date().toISOString(),
			{ actionId: input_.actionId, sideEffect: true, reasonCode },
		);
		actionsById.set(record.actionId, record);
		if (pending.request.idempotencyKey) {
			actions.set(pending.request.idempotencyKey, record);
			actionDigests.set(pending.request.idempotencyKey, pending.digest);
		}
		return record;
	}

	function validateSideEffectConfirmation(
		input_: BrowserSideEffectConfirmationInputV1,
	): void {
		pendingConfirmation(input_);
	}

	return {
		navigate,
		observe,
		resolveElement,
		observedSideEffect,
		listPages,
		activePage: (pageId: string) => pages.get(pageId)?.page,
		recoverPage,
		act: executeAction,
		executeAction,
		cancelAction,
		readAction,
		screenshot,
		download,
		upload,
		confirmSideEffect,
		validateSideEffectConfirmation,
		async verifyFormReceipt(receipt: BrowserFormReceipt, signal: AbortSignal) {
			await installPolicy();
			assertAllowedUrl(receipt.location, allowedOrigins());
			return verifyFormReceipt(
				input.context,
				receipt,
				signal,
				readCapability().policy.navigationTimeoutMs,
			);
		},
	};
}

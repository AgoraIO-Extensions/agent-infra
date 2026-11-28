import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	BROWSER_NATIVE_PROVENANCE,
	createBrowserSessionControllerV1,
	createChromiumBrowserContextManagerV1,
} from "@agent-infra/agent-runtime";
import type {
	BrowserCapabilityAvailableV1,
	BrowserCapabilityBindingV1,
	BrowserCapabilityDeclarationV1,
	RuntimeBrowserCapabilityProbeEvidenceV1,
} from "@agent-infra/contracts/runtime";

/**
 * Verify the deployment-owned Chromium and create the minimal local evidence
 * required before Browser tools can be admitted. The probe never uses a
 * caller URL or external content and its temporary profile is removed before
 * returning.
 */
export async function probeRuntimeBrowserCapabilityV1(input: {
	readonly dataDirectory: string;
	readonly readOnlyWeb?: true;
	readonly declaration: BrowserCapabilityDeclarationV1;
	readonly binding: BrowserCapabilityBindingV1;
	readonly signal: AbortSignal;
}): Promise<RuntimeBrowserCapabilityProbeEvidenceV1 | undefined> {
	if (!input.declaration.operations.includes("observe")) return undefined;
	input.signal.throwIfAborted();
	// The context manager verifies these pinned versions and the binary before launching.
	const { chromiumVersion, playwrightVersion } = BROWSER_NATIVE_PROVENANCE;
	const firstOrigin = input.readOnlyWeb
		? input.declaration.policy.allowedOrigins[0]
		: "https://runtime-readiness.invalid/";
	if (!firstOrigin) return undefined;
	const probeOrigin = new URL(firstOrigin).origin + "/";
	const operations = input.declaration.operations.filter(
		(operation) =>
			operation === "navigate" ||
			operation === "observe" ||
			operation === "interact" ||
			(operation === "side_effects" && input.readOnlyWeb === true),
	);
	const verifiedAt = new Date().toISOString();
	const evidenceHash = (verifiedOperations: typeof operations) =>
		createHash("sha256")
			.update(
				JSON.stringify({
					binding: input.binding,
					policy: input.declaration.policy,
					readOnlyWeb: !!input.readOnlyWeb,
					chromiumVersion,
					playwrightVersion,
					operations: verifiedOperations,
				}),
			)
			.digest("hex");
	const capability: BrowserCapabilityAvailableV1 = {
		schemaVersion: 1,
		capabilityVersion: input.declaration.capabilityVersion,
		status: "available",
		operations: [...operations],
		policy: input.declaration.policy,
		provenance: {
			browser: "chromium",
			chromiumVersion,
			playwrightVersion,
			imageDigest: input.binding.imageDigest,
		},
		conformance: {
			schemaVersion: 1,
			receiptId: randomUUID(),
			probeVersion: "runtime-browser-probe-v1",
			verifiedAt,
			manifestDigest: input.binding.imageDigest,
			evidenceHash: evidenceHash(operations),
			operations: [...operations],
		},
	};
	const probeCapability: BrowserCapabilityAvailableV1 = input.readOnlyWeb
		? capability
		: {
				...capability,
				policy: { ...capability.policy, allowedOrigins: [probeOrigin] },
			};
	const sessionBinding = {
		agentId: input.binding.agentId,
		conversationId: input.binding.sessionId,
		sessionGeneration: input.binding.sessionGeneration,
		resourceFence: input.binding.resourceFence,
		workloadRevision: input.binding.workloadRevision,
		imageDigest: input.binding.imageDigest,
	};
	const root = await mkdtemp(join(input.dataDirectory, ".browser-probe-"));
	const manager = createChromiumBrowserContextManagerV1({
		sandboxRoot: root,
		readOnlyWeb: input.readOnlyWeb,
	});
	const session = createBrowserSessionControllerV1({
		manager,
		readOnlyWeb: input.readOnlyWeb,
		binding: sessionBinding,
		capability: probeCapability,
	});
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= manager.close(sessionBinding);
		return closing;
	};
	const onAbort = () => {
		void close().catch(() => undefined);
	};
	input.signal.addEventListener("abort", onAbort, { once: true });
	try {
		input.signal.throwIfAborted();
		const context = await manager.acquire(sessionBinding, probeCapability);
		input.signal.throwIfAborted();
		const probePage = context.pages()[0] ?? (await context.newPage());
		// 固定页面只在此临时 Context 中由 Playwright 提供；正式私网拒绝策略不变。
		const effects = operations.includes("side_effects");
		const actionUrl = new URL("submit", probeOrigin).href;
		const receiptUrl = new URL("receipt", probeOrigin).href;
		const tag = '"probe-resource"';
		let submissions = 0;
		let verifiedReads = 0;
		const fixture = effects ? context : probePage;
		await fixture.route("**/*", async (route) => {
			const request = route.request();
			if (
				request.url() === actionUrl &&
				request.method() === "POST" &&
				effects
			) {
				submissions++;
				await route.fulfill({
					status: 201,
					headers: { location: receiptUrl, etag: tag },
					body: "",
				});
			} else if (
				request.url() === receiptUrl &&
				request.method() === "GET" &&
				effects &&
				request.headers()["if-match"] === tag &&
				submissions === 1
			) {
				verifiedReads++;
				await route.fulfill({ status: 200, headers: { etag: tag }, body: "" });
			} else if (request.url() === probeOrigin && request.method() === "GET")
				await route.fulfill({
					contentType: "text/html; charset=utf-8",
					body:
						'<html><body><main>agent-infra-browser-readiness</main><button type="button" onclick="this.textContent=\'Clicked\'">Continue</button>' +
						(effects
							? '<form method="post" action="/submit"><button type="submit">Submit</button></form>'
							: "") +
						"</body></html>",
				});
			else await route.abort("blockedbyclient");
		});
		input.signal.throwIfAborted();
		const started = await session.start();
		if (started.status !== "ready") return undefined;
		input.signal.throwIfAborted();
		const page = await session.navigate(probeOrigin);
		input.signal.throwIfAborted();
		const observation = await session.observe(page);
		input.signal.throwIfAborted();
		if (!observation.text.includes("agent-infra-browser-readiness"))
			return undefined;
		const verified = operations.filter(
			(op) => op !== "interact" && op !== "side_effects",
		) as typeof operations;
		const target = observation.elements.find(
			(element) => element.name === "Continue",
		);
		if (operations.includes("interact") && target) {
			const action = await session.act(
				{
					kind: "click",
					page,
					target,
					operationRef: "probe-operation",
					attemptRef: "probe-attempt",
					idempotencyKey: "probe-click",
				},
				input.signal,
			);
			input.signal.throwIfAborted();
			if (action.status === "completed") {
				const clicked = await session.observe(action.page);
				input.signal.throwIfAborted();
				if (clicked.text.includes("Clicked")) verified.push("interact");
			}
		}
		if (
			effects &&
			verified.includes("interact") &&
			session.confirmSideEffect &&
			session.verifyFormReceipt
		) {
			const active = await session.navigate(probeOrigin);
			const submit = (await session.observe(active)).elements.find(
				(element) => element.name === "Submit",
			);
			if (submit) {
				const executionId = "probe-execution";
				const authorization = {
					subjectId: "probe-user",
					agentId: sessionBinding.agentId,
					conversationId: sessionBinding.conversationId,
					executionId,
				};
				const executionBinding = {
					...sessionBinding,
					executionId,
					capabilityVersion: capability.capabilityVersion,
					pageRevision: active.pageRevision,
				};
				const action = {
					kind: "click" as const,
					page: active,
					target: submit,
					actionId: randomUUID(),
					operationRef: randomUUID(),
					attemptRef: randomUUID(),
					idempotencyKey: randomUUID(),
					executionBinding,
					authorization,
				};
				const pending = await session.act(action, input.signal);
				if (pending.confirmation && submissions === 0) {
					let matched = false;
					const record = await session.confirmSideEffect({
						command: "confirm",
						confirmationId: pending.confirmation.confirmationId,
						actionId: action.actionId,
						operationRef: action.operationRef,
						attemptRef: action.attemptRef,
						subjectId: authorization.subjectId,
						authorization,
						executionBinding,
						signal: input.signal,
						observeReceipt: async (receipt) => {
							matched =
								(await session.verifyFormReceipt?.(receipt, input.signal)) ??
								false;
						},
					});
					if (
						record.status === "completed" &&
						matched &&
						Number(submissions) === 1 &&
						verifiedReads === 1
					)
						verified.push("side_effects");
				}
			}
		}
		return {
			capabilityVersion: capability.capabilityVersion,
			operations: verified,
			provenance: capability.provenance,
			conformance: {
				...capability.conformance,
				verifiedAt: new Date().toISOString(),
				evidenceHash: evidenceHash(verified),
				operations: verified,
			},
			binding: input.binding,
		};
	} finally {
		input.signal.removeEventListener("abort", onAbort);
		try {
			await close();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}
}

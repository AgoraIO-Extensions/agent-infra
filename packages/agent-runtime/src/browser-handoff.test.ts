import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vitest";
import { browserConformanceCapability } from "./browser-conformance.test-support.js";
import {
	type BrowserHandoffRuntimeSnapshotV1,
	createBrowserHandoffControllerV1,
} from "./browser-handoff.ts";
import { createBrowserObserveControllerV1 } from "./browser-observe.js";

const capability = {
	capabilityVersion: 1,
	operations: ["handoff"],
	policy: {},
} as never;

const binding = {
	subjectId: "subject-1",
	agentId: "agent-1",
	conversationId: "conversation-1",
	executionId: "execution-1",
	sessionGeneration: 2,
	resourceFence: 7,
	workloadRevision: 4,
	imageDigest: `sha256:${"a".repeat(64)}`,
	capabilityVersion: 1,
	pageRevision: 4,
} as const;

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

describe("Browser handoff controller", () => {
	it.runIf(existsSync(chromium.executablePath()))(
		"revokes after the owner navigates the same Chromium tab",
		async () => {
			const browser = await chromium.launch({
				executablePath: chromium.executablePath(),
			});
			try {
				const context = await browser.newContext();
				await context.route("https://example.test/**", (route) =>
					route.fulfill({
						contentType: "text/html",
						body: route.request().url().endsWith("/login")
							? '<a href="/complete">Complete synthetic login</a>'
							: "<p>Synthetic login complete</p>",
					}),
				);
				const observer = createBrowserObserveControllerV1({
					context,
					capability: browserConformanceCapability,
				});
				const first = await observer.navigate("https://example.test/login");
				const currentPage = () =>
					observer.listPages().find((page) => page.pageId === first.pageId);
				const grant = {
					...runtime,
					capabilityVersion: browserConformanceCapability.capabilityVersion,
					pageRevision: first.pageRevision,
				};
				const handoff = createBrowserHandoffControllerV1({
					binding: grant,
					capability: browserConformanceCapability,
					currentPage,
				});
				const { handoffId } = handoff.request("login", grant);
				handoff.takeOver({
					handoffId,
					subjectId: grant.subjectId,
					operatorId: grant.subjectId,
					runtime: grant,
				});
				const page = observer.activePage(first.pageId);
				if (!page) throw new Error("Original browser page is unavailable");
				await page
					.getByRole("link", { name: "Complete synthetic login" })
					.click();
				expect(await page.textContent("p")).toBe("Synthetic login complete");
				expect(currentPage()?.pageRevision).toBeGreaterThan(first.pageRevision);
				expect(handoff.revokeRequest(handoffId, grant)).toMatchObject({
					handoffId,
					status: "revoked",
				});
				expect(() =>
					handoff.assertOperator({
						handoffId,
						operatorId: grant.subjectId,
						runtime: grant,
					}),
				).toThrow("BROWSER_HANDOFF_NOT_ACTIVE");
			} finally {
				await browser.close();
			}
		},
		20_000,
	);

	it("expires an active handoff at the original browser deadline and wakes its waiter", async () => {
		const startedAt = 1_700_000_000_000;
		const browserExpiresAt = startedAt + 180_000;
		let now = startedAt + 30_000;
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
			browserExpiresAt: () => browserExpiresAt,
		});
		const record = controller.request("login", runtime);
		expect(Date.parse(record.expiresAt)).toBe(browserExpiresAt);
		controller.takeOver({
			handoffId: record.handoffId,
			operatorId: runtime.subjectId,
			subjectId: runtime.subjectId,
			runtime,
		});
		const waiting = controller.waitForReturn(
			record.handoffId,
			new AbortController().signal,
		);
		now = browserExpiresAt;
		expect(controller.markBrowserCrashed()?.status).toBe("expired");
		await expect(waiting).rejects.toThrow("BROWSER_HANDOFF_EXPIRED");
		expect(() => controller.request("login", runtime)).toThrow(
			"BROWSER_HANDOFF_EXPIRED",
		);
	});

	it("pauses Agent access, binds takeover to the current subject, and returns safely", () => {
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => 1_700_000_000_000,
		});

		const requested = controller.request("mfa", runtime);
		expect(requested.status).toBe("requested");
		expect(controller.isAgentPaused()).toBe(true);
		expect(controller.agentObservation()).toEqual({
			status: "paused",
			reasonCode: "BROWSER_HANDOFF_AGENT_OBSERVATION_PAUSED",
		});
		expect(() => controller.assertAgentAccess()).toThrow(
			"BROWSER_HANDOFF_AGENT_PAUSED",
		);
		expect(() =>
			controller.request("mfa", { ...runtime, agentId: "agent-2" }),
		).toThrow("BROWSER_HANDOFF_IDENTITY_BINDING_STALE");
		expect(controller.request("mfa", runtime).handoffId).toBe(
			requested.handoffId,
		);
		expect(() =>
			controller.takeOver({
				handoffId: requested.handoffId,
				operatorId: "subject-2",
				subjectId: "subject-2",
				runtime,
			}),
		).toThrow("BROWSER_HANDOFF_OPERATOR_DENIED");

		const active = controller.takeOver({
			handoffId: requested.handoffId,
			operatorId: "subject-1",
			subjectId: "subject-1",
			runtime,
		});
		expect(active.status).toBe("active");
		const completed = controller.returnToAgent({
			handoffId: active.handoffId,
			operatorId: "subject-1",
			runtime,
		});
		expect(completed.status).toBe("completed");
		expect(controller.isAgentPaused()).toBe(false);
		expect(controller.agentObservation()).toEqual({ status: "available" });
	});

	it("keeps the original live page through manual navigation and wakes the waiting tool", async () => {
		let page = { pageId: "original", pageRevision: 8 };
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			currentPage: () => page,
		});
		const grant = { ...runtime, pageRevision: 8 };
		const requested = controller.request("human_judgment", grant);
		const done = controller.waitForReturn(
			requested.handoffId,
			new AbortController().signal,
		);
		const owner = {
			handoffId: requested.handoffId,
			operatorId: binding.subjectId,
			runtime: grant,
		};
		expect(() => controller.assertOperator(owner)).toThrow(
			"BROWSER_HANDOFF_NOT_ACTIVE",
		);
		controller.takeOver({ ...owner, subjectId: binding.subjectId });
		expect(() =>
			controller.assertOperator({ ...owner, operatorId: "someone-else" }),
		).toThrow("BROWSER_HANDOFF_OPERATOR_DENIED");
		page = { pageId: "other", pageRevision: 8 };
		expect(() => controller.assertOperator(owner)).toThrow(
			"BROWSER_HANDOFF_PAGE_REVISION_STALE",
		);
		page = { pageId: "original", pageRevision: 9 };
		controller.assertOperator({
			...owner,
			runtime: { ...grant, pageRevision: 9 },
		});
		controller.returnToAgent({
			...owner,
			runtime: { ...grant, pageRevision: 9 },
		});
		await expect(done).resolves.toMatchObject({
			handoffId: requested.handoffId,
			status: "completed",
		});
	});

	it("turns stale return, expiry, and browser crash into non-runnable terminal states", () => {
		let now = 1_700_000_000_000;
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
			timeoutMs: 1_000,
		});
		const requested = controller.request("login", runtime);
		now += 1_001;
		expect(controller.snapshot()).toMatchObject({
			status: "expired",
			terminalReason: "BROWSER_HANDOFF_EXPIRED",
		});
		expect(() =>
			controller.takeOver({
				handoffId: requested.handoffId,
				operatorId: "subject-1",
				subjectId: "subject-1",
				runtime,
			}),
		).toThrow("BROWSER_HANDOFF_NOT_REQUESTED");

		now = 1_700_000_000_000;
		const stale = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
		});
		const staleRequest = stale.request("captcha", runtime);
		stale.takeOver({
			handoffId: staleRequest.handoffId,
			operatorId: "subject-1",
			subjectId: "subject-1",
			runtime,
		});
		expect(() =>
			stale.returnToAgent({
				handoffId: staleRequest.handoffId,
				operatorId: "subject-1",
				runtime: { ...runtime, pageRevision: runtime.pageRevision + 1 },
			}),
		).toThrow("BROWSER_HANDOFF_PAGE_REVISION_STALE");
		expect(stale.snapshot()).toMatchObject({ status: "unknown" });
		expect(() => stale.assertAgentAccess()).toThrow(
			"BROWSER_HANDOFF_PAGE_REVISION_STALE",
		);

		const workloadStale = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
		});
		expect(() =>
			workloadStale.request("login", {
				...runtime,
				workloadRevision: runtime.workloadRevision + 1,
			}),
		).toThrow("BROWSER_HANDOFF_SESSION_BINDING_STALE");
		const imageStale = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
		});
		expect(() =>
			imageStale.request("login", {
				...runtime,
				imageDigest: `sha256:${"b".repeat(64)}`,
			}),
		).toThrow("BROWSER_HANDOFF_IMAGE_BINDING_STALE");

		const crashed = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => now,
		});
		const crashedRequest = crashed.request("human_judgment", runtime);
		crashed.takeOver({
			handoffId: crashedRequest.handoffId,
			operatorId: "subject-1",
			subjectId: "subject-1",
			runtime,
		});
		expect(crashed.markBrowserCrashed()).toMatchObject({ status: "crashed" });
		expect(crashed.agentObservation()).toMatchObject({
			status: "blocked",
			reasonCode: "BROWSER_HANDOFF_BROWSER_CRASHED",
		});
		expect(() => crashed.assertAgentAccess()).toThrow(
			"BROWSER_HANDOFF_BROWSER_CRASHED",
		);
	});

	it("rejects workload and image drift during takeover and return", () => {
		const controller = createBrowserHandoffControllerV1({
			binding,
			capability,
			now: () => 1_700_000_000_000,
		});
		const requested = controller.request("mfa", runtime);
		expect(() =>
			controller.takeOver({
				handoffId: requested.handoffId,
				operatorId: binding.subjectId,
				subjectId: binding.subjectId,
				runtime: {
					...runtime,
					imageDigest: `sha256:${"c".repeat(64)}`,
				},
			}),
		).toThrow("BROWSER_HANDOFF_IMAGE_BINDING_STALE");
		controller.takeOver({
			handoffId: requested.handoffId,
			operatorId: binding.subjectId,
			subjectId: binding.subjectId,
			runtime,
		});
		expect(() =>
			controller.returnToAgent({
				handoffId: requested.handoffId,
				operatorId: binding.subjectId,
				runtime: {
					...runtime,
					workloadRevision: runtime.workloadRevision + 1,
				},
			}),
		).toThrow("BROWSER_HANDOFF_SESSION_BINDING_STALE");
		expect(controller.snapshot()).toMatchObject({ status: "unknown" });
	});
});

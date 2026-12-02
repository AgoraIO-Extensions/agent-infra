import type { BrowserCapabilityBindingV1 } from "@agent-infra/contracts/runtime";
import { describe, expect, it, vi } from "vitest";
import { browserConformanceCapability } from "../../../packages/agent-runtime/src/browser-conformance.test-support.js";
import { refreshBrowserReceiptAssemblyV1 } from "./browser-receipt-recovery.js";

const imageDigest = browserConformanceCapability.provenance.imageDigest;
const binding: BrowserCapabilityBindingV1 = {
	agentId: "agent-1",
	sessionId: "session-1",
	sessionGeneration: 2,
	resourceFence: 7,
	workloadRevision: 4,
	imageDigest,
};
const assembly = {
	declaration: {
		schemaVersion: 1 as const,
		capabilityVersion: browserConformanceCapability.capabilityVersion,
		operations: browserConformanceCapability.operations,
		policy: browserConformanceCapability.policy,
	},
	binding,
	manifestDigest: imageDigest,
	probe: {
		binding,
		capabilityVersion: browserConformanceCapability.capabilityVersion,
		operations: browserConformanceCapability.operations,
		provenance: browserConformanceCapability.provenance,
		conformance: {
			...browserConformanceCapability.conformance,
			manifestDigest: imageDigest,
			verifiedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
		},
	},
};

function requestBinding(
	overrides: Partial<
		BrowserCapabilityBindingV1 & { conversationId: string }
	> = {},
) {
	return {
		...binding,
		conversationId: binding.sessionId,
		...overrides,
	};
}

describe("Browser receipt recovery assembly", () => {
	it("allows a twelve-second cold probe within the Session readiness budget", async () => {
		vi.useFakeTimers();
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), ms);
				return controller.signal;
			});
		try {
			const refreshed = {
				...assembly.probe,
				conformance: {
					...assembly.probe.conformance,
					verifiedAt: new Date().toISOString(),
				},
			};
			const recovery = refreshBrowserReceiptAssemblyV1({
				assembly,
				requestBinding: requestBinding(),
				probe: ({ signal }) =>
					new Promise((resolve, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason), {
							once: true,
						});
						setTimeout(() => resolve(refreshed), 12_000);
					}),
			});
			await vi.advanceTimersByTimeAsync(12_000);
			expect((await recovery)?.probe).toEqual(refreshed);
			expect(timeout).toHaveBeenCalledWith(25_000);
		} finally {
			timeout.mockRestore();
			vi.useRealTimers();
		}
	});

	it("refreshes stale conformance evidence for the same signed Session binding", async () => {
		const refreshed = {
			...assembly.probe,
			conformance: {
				...assembly.probe.conformance,
				verifiedAt: new Date().toISOString(),
			},
		};
		const probe = vi.fn(
			async (_input: { readonly binding: BrowserCapabilityBindingV1 }) =>
				refreshed,
		);
		await expect(
			refreshBrowserReceiptAssemblyV1({
				assembly,
				requestBinding: requestBinding(),
				probe,
			}),
		).resolves.toMatchObject({ probe: refreshed });
		expect(probe).toHaveBeenCalledOnce();
		expect(probe.mock.calls[0]?.[0]?.binding).toEqual(binding);
	});

	it.each([
		["agent", { agentId: "other-agent" }],
		["session", { conversationId: "other-session" }],
		["generation", { sessionGeneration: 3 }],
		["fence", { resourceFence: 8 }],
		["workload", { workloadRevision: 5 }],
		["image", { imageDigest: `sha256:${"b".repeat(64)}` }],
	] as const)(
		"rejects %s binding drift before probing",
		async (_name, drift) => {
			const probe = vi.fn();
			await expect(
				refreshBrowserReceiptAssemblyV1({
					assembly,
					requestBinding: requestBinding(drift),
					probe,
				}),
			).resolves.toBeUndefined();
			expect(probe).not.toHaveBeenCalled();
		},
	);

	it("rejects probe evidence for a replacement Session binding", async () => {
		const probe = vi.fn(
			async (_input: { readonly binding: BrowserCapabilityBindingV1 }) => ({
				...assembly.probe,
				binding: { ...binding, sessionId: "replacement" },
			}),
		);
		await expect(
			refreshBrowserReceiptAssemblyV1({
				assembly,
				requestBinding: requestBinding(),
				probe,
			}),
		).resolves.toBeUndefined();
	});

	it("keeps the old assembly when the bounded probe is unavailable", async () => {
		const probe = vi.fn(
			async (_input: { readonly binding: BrowserCapabilityBindingV1 }) => {
				throw new Error("probe unavailable");
			},
		);
		await expect(
			refreshBrowserReceiptAssemblyV1({
				assembly,
				requestBinding: requestBinding(),
				probe,
			}),
		).resolves.toBe(assembly);
	});
});

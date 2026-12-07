import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	RuntimeBrowserCapabilityAssemblyV1,
	RuntimeDriver,
	RuntimeHostOptions,
} from "@agent-infra/agent-runtime";
import {
	createExecutionGrantVerifier,
	createWorkloadReadinessVerifierV1,
	createWorkloadReadinessVerifierV2,
	FakeRuntimeDriver,
	FileRuntimeStore,
	RuntimeHost,
	resolveProviderRegistration,
} from "@agent-infra/agent-runtime";
import type {
	BrowserCapabilityBindingV1,
	BrowserCapabilityDeclarationV1,
	RuntimeBrowserCapabilityProbeEvidenceV1,
	RuntimeCapabilitiesV1,
	WorkloadReadinessRequestV1,
} from "@agent-infra/contracts/runtime";
import {
	BrowserCapabilityProjectionV1Schema,
	WorkloadReadinessResponseV1Schema,
} from "@agent-infra/contracts/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeHostApp } from "./app.js";
import { readWorkloadReadinessBindingV1 } from "./configuration.js";

const keys = generateKeyPairSync("ed25519");
const binding = {
	workerId: "worker-a",
	agentId: "agent-a",
	workloadRevision: 2,
	fence: 4,
	imageDigest: `sha256:${"a".repeat(64)}`,
};
const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});
const browserBinding: BrowserCapabilityBindingV1 = {
	agentId: binding.agentId,
	sessionId: "session-a",
	sessionGeneration: 1,
	resourceFence: binding.fence,
	workloadRevision: binding.workloadRevision,
	imageDigest: binding.imageDigest,
};
const customRelease = { kind: "custom" } as const;
function request(
	browserDeclaration?: BrowserCapabilityDeclarationV1,
	boundBrowser?: BrowserCapabilityBindingV1,
	browserRelease?: WorkloadReadinessRequestV1["browserRelease"],
) {
	const fields = {
		schemaVersion: 1,
		...binding,
		requestId: "request-a",
		traceId: "trace-a",
		...(browserDeclaration ? { browserDeclaration } : {}),
		...(boundBrowser ? { browserBinding: boundBrowser } : {}),
		...(browserRelease ? { browserRelease } : {}),
	};
	const now = Date.now();
	const claims = {
		...fields,
		issuer: "platform",
		purpose: "readiness.read",
		audience: "runtime_host_readiness",
		grantId: "grant-a",
		issuedAt: now,
		expiresAt: now + 30_000,
	};
	const prefix = [
		{ alg: "EdDSA", kid: "key-a", typ: "workload-readiness+jws" },
		claims,
	]
		.map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
		.join(".");
	return {
		...fields,
		grant: {
			schemaVersion: 1,
			format: "workload-readiness-jws",
			token: `${prefix}.${sign(null, Buffer.from(prefix), keys.privateKey).toString("base64url")}`,
		},
	};
}
function requestV2(overrideClaims: Record<string, unknown> = {}) {
	const fields = {
		schemaVersion: 2,
		...binding,
		requestId: "request-v2",
		traceId: "trace-v2",
	};
	const issuedAt = Date.now();
	const prefix = [
		{ alg: "EdDSA", kid: "key-a", typ: "workload-readiness+jws" },
		{
			...fields,
			issuer: "platform",
			audience: "runtime_host_readiness_v2",
			purpose: "readiness.read",
			grantId: "grant-v2",
			issuedAt,
			expiresAt: issuedAt + 30_000,
			...overrideClaims,
		},
	]
		.map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
		.join(".");
	return {
		...fields,
		grant: {
			schemaVersion: 2,
			format: "workload-readiness-jws",
			token: `${prefix}.${sign(null, Buffer.from(prefix), keys.privateKey).toString("base64url")}`,
		},
	};
}
async function harness(
	probe?: (signal: AbortSignal) => ReturnType<RuntimeDriver["getCapabilities"]>,
	now?: () => number,
	probeBrowserCapability?: NonNullable<
		RuntimeHostOptions["probeBrowserCapability"]
	>,
	runtimeDriverBinding?: RuntimeHostOptions["runtimeDriverBinding"],
) {
	const dir = await mkdtemp(join(tmpdir(), "readiness-host-"));
	dirs.push(dir);
	const driver = await FakeRuntimeDriver.open(join(dir, "driver.json"));
	const execute = vi.spyOn(driver, "execute");
	const lookup = vi.spyOn(driver, "lookupOperation");
	const store = await FileRuntimeStore.open(join(dir, "host.json"));
	let browserCapabilityAssembly: RuntimeBrowserCapabilityAssemblyV1 | undefined;
	const host = await RuntimeHost.open({
		runtimeDriverBinding,
		store,
		driver: Object.assign(driver, probe ? { probeReadiness: probe } : {}),
		grantValidation: { expectedIssuer: "platform" },
		readinessVerifier: createWorkloadReadinessVerifierV1({
			binding,
			expectedIssuer: "platform",
			publicKeys: new Map([["key-a", keys.publicKey]]),
			...(now ? { now } : {}),
		}),
		readinessVerifierV2: createWorkloadReadinessVerifierV2({
			binding,
			expectedIssuer: "platform",
			publicKeys: new Map([["key-a", keys.publicKey]]),
			...(now ? { now } : {}),
		}),
		onBrowserCapabilityAssembly: (input) => {
			browserCapabilityAssembly = input;
		},
		...(probeBrowserCapability ? { probeBrowserCapability } : {}),
	});
	const app = createRuntimeHostApp({
		host,
		browserCapability: () => browserCapabilityAssembly,
		serviceToken: "transport-a",
		readinessWorkerId: "worker-a",
		readinessWorkerIdV2: "worker-a",
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-a", keys.publicKey]]),
		),
	});
	const snapshot = async () =>
		Promise.all(
			["driver.json", "host.json"].map((name) =>
				readFile(join(dir, name), "utf8"),
			),
		);
	return { app, driver, execute, host, lookup, snapshot };
}
const caps = {
	modelSelection: true,
	attachments: false,
	resultFiles: false,
	connection: false,
	supplementaryInstruction: false,
};
const browserDeclaration: BrowserCapabilityDeclarationV1 = {
	schemaVersion: 1,
	capabilityVersion: 1,
	operations: ["navigate", "observe"],
	policy: {
		allowedOrigins: ["https://example.test/"],
		maxContexts: 1,
		maxTabs: 1,
		maxPages: 1,
		maxViewportWidth: 1280,
		maxViewportHeight: 720,
		maxConcurrentActions: 1,
		maxDownloads: 1,
		maxDownloadBytes: 1024,
		maxUploadBytes: 1024,
		maxScreenshotBytes: 1024,
		maxBrowserDurationMs: 60_000,
		maxRetainedProfileBytes: 100_000,
		navigationTimeoutMs: 15_000,
		actionTimeoutMs: 5_000,
		requireSideEffectConfirmation: true,
		allowUserHandoff: false,
	},
};
const browserProbe: RuntimeBrowserCapabilityProbeEvidenceV1 = {
	capabilityVersion: 1,
	operations: ["navigate", "observe"],
	provenance: {
		browser: "chromium",
		chromiumVersion: "153.0.8010.12",
		playwrightVersion: "1.63.0",
		imageDigest: binding.imageDigest,
	},
	conformance: {
		schemaVersion: 1,
		receiptId: "browser-receipt",
		probeVersion: "browser-probe",
		verifiedAt: new Date().toISOString(),
		manifestDigest: binding.imageDigest,
		evidenceHash: "b".repeat(64),
		operations: ["navigate", "observe"],
	},
	binding: browserBinding,
};
const post = (body: unknown, token = "transport-a") => ({
	method: "POST",
	headers: {
		authorization: `Bearer ${token}`,
		"content-type": "application/json",
	},
	body: JSON.stringify(body),
});

describe("HTTP Workload readiness", () => {
	it("keeps the existing Browser assembly while a signed original Session observation checks readiness", async () => {
		const probe = vi.fn(async () => ({ ...caps, browser: browserProbe }));
		const h = await harness(probe);
		const path = "/internal/runtime/v1/readiness";
		const browser = () =>
			h.app.request("/internal/runtime/v1/browser-capability?schemaVersion=1", {
				headers: { authorization: "Bearer transport-a" },
			});
		expect(
			(
				await h.app.request(
					path,
					post(request(browserDeclaration, browserBinding, customRelease)),
				)
			).status,
		).toBe(200);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await (await browser()).json())
				.status,
		).toBe("available");
		const persisted = await h.snapshot();
		const v2 = "/internal/runtime/v2/readiness";
		const observation = await h.app.request(v2, post(requestV2()));
		expect(observation.status).toBe(200);
		expect(await observation.json()).toMatchObject({
			core: "passed",
			grantId: "grant-v2",
		});
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await (await browser()).json())
				.status,
		).toBe("available");
		expect(
			(await h.app.request(v2, post(requestV2({ requestId: "wrong" })))).status,
		).toBe(403);
		expect(
			(
				await h.app.request(
					v2,
					post(requestV2({ audience: "runtime_host_readiness" })),
				)
			).status,
		).toBe(403);
		expect(
			(await h.app.request(v2, post(requestV2({ issuedAt: 1, expiresAt: 2 }))))
				.status,
		).toBe(403);
		expect((await h.app.request(v2, post(request()))).status).toBe(400);
		expect((await h.app.request(path, post(requestV2()))).status).toBe(400);
		expect(probe).toHaveBeenCalledTimes(1);
		expect(await h.snapshot()).toEqual(persisted);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await (await browser()).json())
				.status,
		).toBe("available");
	});
	it("assembles Browser availability only from signed declaration and local probe evidence", async () => {
		const probe = vi.fn(async () => ({ ...caps, browser: browserProbe }));
		const h = await harness(probe);
		const body = request(browserDeclaration, browserBinding, customRelease);
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(body),
		);
		expect(response.status).toBe(200);
		const readiness = (await response.json()) as {
			capabilities: { browser?: RuntimeBrowserCapabilityProbeEvidenceV1 };
		};
		expect(readiness.capabilities.browser).toEqual(browserProbe);
		const discovery = await h.app.request(
			"/internal/runtime/v1/browser-capability?schemaVersion=1",
			{ headers: { authorization: "Bearer transport-a" } },
		);
		expect(discovery.status).toBe(200);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await discovery.json()).status,
		).toBe("available");
		probe.mockRejectedValueOnce(new Error("probe unavailable"));
		const failed = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(body),
		);
		expect(failed.status).toBe(503);
		const afterFailed = await h.app.request(
			"/internal/runtime/v1/browser-capability?schemaVersion=1",
			{ headers: { authorization: "Bearer transport-a" } },
		);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await afterFailed.json()),
		).toMatchObject({
			status: "unavailable",
			errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
			retryable: true,
		});
		const foreign = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(
				request(
					browserDeclaration,
					{
						...browserBinding,
						sessionId: "session-b",
					},
					customRelease,
				),
			),
		);
		expect(foreign.status).toBe(200);
		const afterForeign = await h.app.request(
			"/internal/runtime/v1/browser-capability?schemaVersion=1",
			{ headers: { authorization: "Bearer transport-a" } },
		);
		const afterForeignBody = await afterForeign.json();
		expect(
			BrowserCapabilityProjectionV1Schema.parse(afterForeignBody).status,
		).toBe("unavailable");
		expect(afterForeignBody).toMatchObject({
			errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
			retryable: true,
		});
		const staleGeneration = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(
				request(
					browserDeclaration,
					{
						...browserBinding,
						sessionGeneration: 2,
					},
					customRelease,
				),
			),
		);
		expect(staleGeneration.status).toBe(200);
		const afterGeneration = await h.app.request(
			"/internal/runtime/v1/browser-capability?schemaVersion=1",
			{ headers: { authorization: "Bearer transport-a" } },
		);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await afterGeneration.json())
				.status,
		).toBe("unavailable");
	});
	it("expires a signed standard release at its deadline while core readiness remains usable", async () => {
		const h = await harness(async () => ({ ...caps, browser: browserProbe }));
		const validUntil = Date.now() + 1_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(validUntil - 1);
		const discover = async () => {
			const response = await h.app.request(
				"/internal/runtime/v1/browser-capability?schemaVersion=1",
				{ headers: { authorization: "Bearer transport-a" } },
			);
			expect(response.status).toBe(200);
			return BrowserCapabilityProjectionV1Schema.parse(await response.json());
		};
		try {
			const current = await h.app.request(
				"/internal/runtime/v1/readiness",
				post(
					request(browserDeclaration, browserBinding, {
						kind: "standard",
						validUntil,
					}),
				),
			);
			expect(current.status).toBe(200);
			expect(await discover()).toMatchObject({ status: "available" });
			clock.mockReturnValue(validUntil);
			expect(await discover()).toMatchObject({
				status: "stale",
				errorCode: "BROWSER_CAPABILITY_STALE",
			});
			const legacy = await h.app.request(
				"/internal/runtime/v1/readiness",
				post(request(browserDeclaration, browserBinding)),
			);
			expect(legacy.status).toBe(200);
			expect(await legacy.json()).toMatchObject({
				core: "passed",
				capabilities: caps,
			});
			expect(await discover()).toMatchObject({
				status: "unavailable",
				errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
			});
		} finally {
			clock.mockRestore();
		}
	});
	it.each(["codex", "claude", "opencode", "pi"] as const)(
		"omits %s SDK local Browser evidence when the signed release expires or is missing",
		async (template) => {
			const h = await harness(
				async () => caps,
				undefined,
				async () => browserProbe,
				resolveProviderRegistration(template, "paseo-sdk-pod")
					.runtimeDriverBinding,
			);
			const validUntil = Date.now() + 1_000;
			using clock = vi.spyOn(Date, "now").mockReturnValue(validUntil - 1);
			const release = { kind: "standard", validUntil } as const;
			const readiness = async (
				scope?: WorkloadReadinessRequestV1["browserRelease"],
			) => {
				const response = await h.app.request(
					"/internal/runtime/v1/readiness",
					post(request(browserDeclaration, browserBinding, scope)),
				);
				expect(response.status).toBe(200);
				const body = WorkloadReadinessResponseV1Schema.parse(
					await response.json(),
				);
				expect(body.core).toBe("passed");
				return body.capabilities;
			};
			if (template === "codex")
				expect(await readiness(release)).not.toHaveProperty("browser");
			else
				expect(await readiness(release)).toHaveProperty(
					"browser",
					browserProbe,
				);
			clock.mockReturnValue(validUntil);
			expect(await readiness(release)).not.toHaveProperty("browser");
			expect(await readiness()).not.toHaveProperty("browser");
		},
	);
	it("binds the candidate subject and refreshes authority for an admitted browser session", async () => {
		const h = await harness(async () => ({ ...caps, browser: browserProbe }));
		const validUntil = Date.now() + 5_000;
		const candidate = {
			kind: "standard",
			validUntil,
			candidateUserId: "candidate",
		} as const;
		const refresh = async (
			scope: WorkloadReadinessRequestV1["browserRelease"],
			bound = browserBinding,
		) => {
			const response = await h.app.request(
				"/internal/runtime/v1/readiness",
				post(request(browserDeclaration, bound, scope)),
			);
			expect(response.status).toBe(200);
		};
		await refresh(candidate);
		const { authorizeRelease } = (
			h.host as unknown as {
				browserExecutionContext: {
					authorizeRelease(principal: {
						kind: "user" | "service";
						id: string;
					}): void;
				};
			}
		).browserExecutionContext;
		const user = { kind: "user", id: candidate.candidateUserId } as const;
		expect(() => authorizeRelease(user)).not.toThrow();
		expect(() => authorizeRelease({ ...user, kind: "service" })).toThrow();
		expect(() => authorizeRelease({ ...user, id: "other" })).toThrow();
		await refresh({ ...candidate, validUntil: Date.now() });
		expect(() => authorizeRelease(user)).toThrow();
		await refresh(candidate);
		expect(() => authorizeRelease(user)).not.toThrow();
		await refresh(candidate, {
			...browserBinding,
			sessionId: "replacement-session",
		});
		expect(() => authorizeRelease(user)).toThrow();
	});
	it("keeps a delayed earlier signed observation from restoring a revoked release", async () => {
		const h = await harness(async () => ({ ...caps, browser: browserProbe }));
		const issuedAt = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt);
		try {
			const earlier = request(browserDeclaration, browserBinding, {
				kind: "standard",
				validUntil: issuedAt + 5000,
			});
			clock.mockReturnValue(issuedAt + 1);
			const revoked = request(browserDeclaration, browserBinding, {
				kind: "standard",
				validUntil: issuedAt,
			});
			expect(
				(await h.app.request("/internal/runtime/v1/readiness", post(revoked)))
					.status,
			).toBe(200);
			const delayed = await h.app.request(
				"/internal/runtime/v1/readiness",
				post(earlier),
			);
			expect(delayed.status).toBe(200);
			expect(await delayed.json()).toMatchObject({
				core: "passed",
				capabilities: caps,
			});
			const discovery = await h.app.request(
				"/internal/runtime/v1/browser-capability?schemaVersion=1",
				{
					headers: { authorization: "Bearer transport-a" },
				},
			);
			expect(await discovery.json()).toMatchObject({ status: "stale" });
		} finally {
			clock.mockRestore();
		}
	});
	it("adds deployment-owned Browser probe evidence when the Driver has no Browser field", async () => {
		const probeBrowserCapability = vi.fn(async () => browserProbe);
		const h = await harness(
			async () => caps,
			undefined,
			probeBrowserCapability,
		);
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(request(browserDeclaration, browserBinding, customRelease)),
		);
		expect(response.status).toBe(200);
		const readiness = (await response.json()) as {
			capabilities: { browser?: RuntimeBrowserCapabilityProbeEvidenceV1 };
		};
		expect(readiness.capabilities.browser).toEqual(browserProbe);
		expect(probeBrowserCapability).toHaveBeenCalledOnce();
	});
	it("does not let an older readiness completion overwrite newer Browser evidence", async () => {
		const pending: ((value: RuntimeCapabilitiesV1) => void)[] = [];
		const probe = vi.fn(
			() =>
				new Promise<RuntimeCapabilitiesV1>((resolve) => {
					pending.push(resolve);
				}),
		);
		const h = await harness(probe);
		const older = h.app.request(
			"/internal/runtime/v1/readiness",
			post(request(browserDeclaration, browserBinding, customRelease)),
		);
		await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
		const newer = h.app.request(
			"/internal/runtime/v1/readiness",
			post(
				request(
					browserDeclaration,
					{
						...browserBinding,
						sessionId: "session-b",
					},
					customRelease,
				),
			),
		);
		await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
		pending[1]?.({ ...caps, browser: browserProbe });
		expect((await newer).status).toBe(200);
		pending[0]?.({ ...caps, browser: browserProbe });
		expect((await older).status).toBe(200);
		const discovery = await h.app.request(
			"/internal/runtime/v1/browser-capability?schemaVersion=1",
			{ headers: { authorization: "Bearer transport-a" } },
		);
		expect(
			BrowserCapabilityProjectionV1Schema.parse(await discovery.json()),
		).toMatchObject({
			status: "unavailable",
			errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
		});
	});
	it.each([
		{
			refresh: "equivalent",
			sessionId: browserBinding.sessionId,
			scope: customRelease,
			expectedStatus: "available",
		},
		{
			refresh: "rebound",
			sessionId: "session-b",
			scope: customRelease,
			expectedStatus: "unavailable",
		},
		{
			refresh: "re-scoped",
			sessionId: browserBinding.sessionId,
			scope: { kind: "standard", validUntil: 1 } as const,
			expectedStatus: "unavailable",
		},
	])(
		"projects $expectedStatus during a $refresh Browser readiness refresh",
		async ({ sessionId, scope, expectedStatus }) => {
			let calls = 0;
			let release: ((value: RuntimeCapabilitiesV1) => void) | undefined;
			const probe = vi.fn(() => {
				calls += 1;
				if (calls === 1)
					return Promise.resolve({ ...caps, browser: browserProbe });
				return new Promise<RuntimeCapabilitiesV1>((resolve) => {
					release = resolve;
				});
			});
			const h = await harness(probe);
			const first = await h.app.request(
				"/internal/runtime/v1/readiness",
				post(request(browserDeclaration, browserBinding, customRelease)),
			);
			expect(first.status).toBe(200);
			const available = await h.app.request(
				"/internal/runtime/v1/browser-capability?schemaVersion=1",
				{ headers: { authorization: "Bearer transport-a" } },
			);
			expect(
				BrowserCapabilityProjectionV1Schema.parse(await available.json())
					.status,
			).toBe("available");
			const replacement = h.app.request(
				"/internal/runtime/v1/readiness",
				post(
					request(
						browserDeclaration,
						{
							...browserBinding,
							sessionId,
						},
						scope,
					),
				),
			);
			await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
			const during = await h.app.request(
				"/internal/runtime/v1/browser-capability?schemaVersion=1",
				{ headers: { authorization: "Bearer transport-a" } },
			);
			expect(
				BrowserCapabilityProjectionV1Schema.parse(await during.json()).status,
			).toBe(expectedStatus);
			release?.({ ...caps, browser: browserProbe });
			expect((await replacement).status).toBe(200);
		},
	);
	it("calls only the dedicated probe and leaves durable business state unchanged", async () => {
		const probe = vi.fn(async () => caps);
		const h = await harness(probe);
		const before = await h.snapshot();
		const body = request();
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(body),
		);
		expect(response.status).toBe(200);
		const { grant: _grant, ...fields } = body;
		expect(await response.json()).toEqual({
			...fields,
			core: "passed",
			capabilities: caps,
		});
		expect(probe).toHaveBeenCalledOnce();
		expect(h.execute).not.toHaveBeenCalled();
		expect(h.lookup).not.toHaveBeenCalled();
		expect(await h.snapshot()).toEqual(before);
	});
	it("rejects static-only capability availability without a real protocol probe", async () => {
		const h = await harness();
		expect(
			(await h.app.request("/internal/runtime/v1/readiness", post(request())))
				.status,
		).toBe(503);
	});
	it("normalizes native probe failures to readiness unavailable", async () => {
		const h = await harness(async () => {
			throw new Error("private native handshake detail");
		});
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(request()),
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			code: "RUNTIME_READINESS_UNAVAILABLE",
		});
	});
	it("fails closed when a probe returns an invalid capability declaration", async () => {
		const h = await harness(async () => ({ modelSelection: true }) as never);
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(request()),
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			code: "RUNTIME_READINESS_UNAVAILABLE",
		});
	});
	it("rejects a proof that expires during the native handshake", async () => {
		const body = request();
		let now = Date.now();
		const probe = vi.fn(async () => {
			now += 30_000;
			return caps;
		});
		const h = await harness(probe, () => now);
		const before = await h.snapshot();
		const response = await h.app.request(
			"/internal/runtime/v1/readiness",
			post(body),
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "RUNTIME_READINESS_GRANT_INVALID",
		});
		expect(probe).toHaveBeenCalledOnce();
		expect(h.execute).not.toHaveBeenCalled();
		expect(await h.snapshot()).toEqual(before);
	});
	it("fails transport and target checks before native access, and rejects proof at every business endpoint", async () => {
		const probe = vi.fn(async () => caps);
		const h = await harness(probe);
		expect(
			(
				await h.app.request(
					"/internal/runtime/v1/readiness",
					post(request(), "wrong"),
				)
			).status,
		).toBe(401);
		expect(
			(
				await h.app.request(
					"/internal/runtime/v1/readiness",
					post({ ...request(), agentId: "agent-b" }),
				)
			).status,
		).toBe(403);
		for (const path of [
			"v1/turns",
			"v2/turns",
			"v1/instructions",
			"v1/stops",
			"v1/status",
			"v2/status",
			"v1/capabilities",
			"v1/events/replay",
			"v1/events/stream",
			"v1/generations/cancel",
		])
			expect(
				(await h.app.request(`/internal/runtime/${path}`, post(request())))
					.status,
			).toBe(400);
		expect(probe).not.toHaveBeenCalled();
		expect(h.execute).not.toHaveBeenCalled();
	});
	it("passes cancellation to the native probe and never returns successful readiness", async () => {
		let aborted = false;
		const started = Promise.withResolvers<void>();
		const h = await harness(
			(signal) =>
				new Promise((_resolve, reject) => {
					started.resolve();
					signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error("probe cancelled"));
						},
						{ once: true },
					);
				}),
		);
		const controller = new AbortController();
		const pending = h.app.request("/internal/runtime/v1/readiness", {
			...post(request()),
			signal: controller.signal,
		});
		await started.promise;
		controller.abort();
		expect((await pending).status).toBe(503);
		expect(aborted).toBe(true);
	});
	it("aborts readiness during host shutdown and rejects later probes", async () => {
		let aborted = false;
		const started = Promise.withResolvers<void>();
		const h = await harness(
			(signal) =>
				new Promise((_resolve, reject) => {
					started.resolve();
					signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error("probe cancelled"));
						},
						{ once: true },
					);
				}),
		);
		const pending = h.app.request(
			"/internal/runtime/v1/readiness",
			post(request()),
		);
		await started.promise;
		await h.host.close();
		expect((await pending).status).toBe(503);
		expect(aborted).toBe(true);
		expect(
			(await h.app.request("/internal/runtime/v1/readiness", post(request())))
				.status,
		).toBe(503);
	});
	it("reads only trusted matching deployment binding and fails malformed configuration", () => {
		const env = {
			AGENT_INFRA_RUNTIME_AGENT_ID: binding.agentId,
			AGENT_INFRA_RUNTIME_READINESS_BINDING: JSON.stringify(binding),
		};
		expect(readWorkloadReadinessBindingV1(env)).toEqual(binding);
		expect(readWorkloadReadinessBindingV1({})).toBeUndefined();
		for (const value of [
			"invalid",
			JSON.stringify({ ...binding, agentId: "other" }),
			JSON.stringify({ ...binding, conversationId: "forged" }),
		])
			expect(() =>
				readWorkloadReadinessBindingV1({
					...env,
					AGENT_INFRA_RUNTIME_READINESS_BINDING: value,
				}),
			).toThrow("RUNTIME_CONFIGURATION_INVALID");
	});
});

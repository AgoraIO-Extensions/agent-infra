import type {
	createWeComSource,
	DirectorySnapshot,
	DirectoryStore,
} from "@agent-infra/enterprise-directory";
import {
	createDirectoryClient,
	summarizeSnapshotChange,
} from "@agent-infra/enterprise-directory";
import { describe, expect, it, vi } from "vitest";
import { createDirectoryService } from "./service.js";

const now = Date.UTC(2026, 8, 28);
const readToken = "r".repeat(32);
const deploymentToken = "d".repeat(32);

function fixture(
	sourceId = "wecom",
	readDeploymentMigrationTime?: () => Promise<number | null>,
) {
	let published: DirectorySnapshot | null = null;
	let fail = false;
	let storeFail = false;
	let beginFail = false;
	let generation = 0n;
	let clock = now;
	let scanDelay = 0;
	const store: DirectoryStore = {
		async beginScan() {
			if (beginFail) throw new Error("private database detail");
			return ++generation;
		},
		async publish(snapshot) {
			if (storeFail) throw new Error("private database detail");
			const summary = summarizeSnapshotChange(snapshot, published);
			published = snapshot;
			return { status: "published", summary };
		},
		async latest() {
			return published;
		},
		async close() {},
	};
	const source = {
		async fetchComplete() {
			if (fail) throw new Error("incomplete");
			clock += scanDelay;
			return {
				departments: [{ id: 1, name: "Company", parentId: 0 }],
				members: [
					{
						userId: "u1",
						email: "u1@example.test",
						displayName: "Employee One",
						active: true,
						departmentIds: [1],
					},
				],
			};
		},
	} as ReturnType<typeof createWeComSource>;
	const service = createDirectoryService({
		sourceId,
		store,
		source,
		readToken,
		rootDepartmentId: 1,
		now: () => clock,
		readDeploymentMigrationTime,
		deploymentMigrationToken: deploymentToken,
	});
	return {
		service,
		setFail(value: boolean) {
			fail = value;
		},
		setStoreFail(value: boolean) {
			storeFail = value;
		},
		setBeginFail(value: boolean) {
			beginFail = value;
		},
		setScanDelay(value: number) {
			scanDelay = value;
		},
		current() {
			return published;
		},
	};
}

describe("directory service", () => {
	it("limits the deployment readback to the authenticated fixed ledger aggregate", async () => {
		const read = vi
			.fn<() => Promise<number | null>>()
			.mockResolvedValue(1720206000000);
		const { service } = fixture("wecom", read);
		const path = "/internal/directory/deployment-migration";
		const headers = { Authorization: `Bearer ${deploymentToken}` };
		expect(
			(await fixture().service.app.request(path, { headers })).status,
		).toBe(404);
		expect((await service.app.request(path)).status).toBe(401);
		expect(
			(
				await service.app.request(path, {
					headers: { Authorization: `Bearer ${readToken}` },
				})
			).status,
		).toBe(401);
		expect(
			(await service.app.request(`${path}?query=other`, { headers })).status,
		).toBe(400);
		expect(read).not.toHaveBeenCalled();
		const client = createDirectoryClient({
			endpoint: "https://directory.example.test/internal/directory/v3/snapshot",
			token: readToken,
			fetch: async (target, init) => service.app.request(String(target), init),
		});
		await expect(
			client.readDeploymentMigrationTime(
				deploymentToken,
				AbortSignal.timeout(5_000),
			),
		).resolves.toBe(1720206000000);
		read.mockResolvedValueOnce(0);
		await expect(
			client.readDeploymentMigrationTime(
				deploymentToken,
				AbortSignal.timeout(5_000),
			),
		).resolves.toBe(0);
		read.mockRejectedValueOnce(new Error("private DB diagnostics"));
		const response = await service.app.request(path, { headers });
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			code: "DIRECTORY_MIGRATION_TIME_UNREADABLE",
		});
		expect(response.headers.get("cache-control")).toBe("no-store");
	});

	it("publishes complete snapshot and protects internal reads", async () => {
		const { service } = fixture();
		expect(
			(await service.app.request("/internal/directory/snapshot")).status,
		).toBe(401);
		expect(
			(await service.app.request("/internal/directory/v3/snapshot")).status,
		).toBe(401);
		expect((await service.app.request("/readyz")).status).toBe(503);
		expect(
			(
				await service.app.request("/internal/directory/snapshot", {
					headers: { Authorization: "Bearer wrong" },
				})
			).status,
		).toBe(401);
		const result = await service.syncOnce();
		expect(result).toMatchObject({
			status: "published",
			summary: {
				baselineRevision: null,
				memberCount: 1,
				addedMembers: null,
			},
		});
		expect((await service.app.request("/readyz")).status).toBe(200);
		expect(await (await service.app.request("/readyz")).json()).toEqual({
			status: "ready",
			fetchedAt: now,
			validUntil: now + 24 * 60 * 60_000,
		});
		const response = await service.app.request("/internal/directory/snapshot", {
			headers: { Authorization: `Bearer ${readToken}` },
		});
		expect(response.status).toBe(200);
		expect(((await response.json()) as { complete: boolean }).complete).toBe(
			true,
		);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});

	it("round trips the published wire response through the real client", async () => {
		const { service } = fixture();
		const fetchService: typeof fetch = async (input, init) =>
			service.app.request(String(input), init);
		const client = createDirectoryClient({
			endpoint: "https://directory.example.test/internal/directory/snapshot",
			token: readToken,
			fetch: fetchService,
		});
		await expect(client.loadCurrent(now)).rejects.toThrow();
		await service.syncOnce();
		const snapshot = await client.loadCurrent(now);
		expect(snapshot.complete).toBe(true);
		expect(snapshot.members[0]?.userId).toBe("u1");
		expect(snapshot.members[0]).not.toHaveProperty("displayName");
		const named = createDirectoryClient({
			endpoint: "https://directory.example.test/internal/directory/v3/snapshot",
			token: readToken,
			fetch: fetchService,
		});
		expect((await named.loadCurrent(now)).members[0]?.displayName).toBe(
			"Employee One",
		);
		await expect(named.loadCurrent(snapshot.validUntil)).rejects.toThrow();
		await expect(client.loadCurrent(snapshot.validUntil)).rejects.toThrow();
		const unauthorized = createDirectoryClient({
			endpoint: "https://directory.example.test/internal/directory/snapshot",
			token: "w".repeat(32),
			fetch: fetchService,
		});
		await expect(unauthorized.loadCurrent(now)).rejects.toThrow();
	});

	it("bounds validity by scan start and does not publish a day-long scan", async () => {
		const state = fixture();
		state.setScanDelay(60 * 60_000);
		await state.service.syncOnce();
		expect(state.current()?.fetchedAt).toBe(now + 60 * 60_000);
		expect(state.current()?.validUntil).toBe(now + 24 * 60 * 60_000);
		const previousRevision = state.current()?.revision;
		state.setScanDelay(24 * 60 * 60_000);
		await expect(state.service.syncOnce()).rejects.toMatchObject({
			reason: "invalid_snapshot",
		});
		expect(state.current()?.revision).toBe(previousRevision);
	});

	it("failed sync retains old revision, and expired old revision is refused", async () => {
		const { service, setFail, setStoreFail, setBeginFail, current } = fixture();
		await service.syncOnce();
		const first = current()?.revision;
		setFail(true);
		await expect(service.syncOnce()).rejects.toMatchObject({
			reason: "source_unavailable",
		});
		setFail(false);
		setStoreFail(true);
		await expect(service.syncOnce()).rejects.toMatchObject({
			reason: "store_unavailable",
		});
		setStoreFail(false);
		setBeginFail(true);
		await expect(service.syncOnce()).rejects.toMatchObject({
			reason: "store_unavailable",
		});
		setBeginFail(false);
		expect(current()?.revision).toBe(first);
		const expired = createDirectoryService({
			store: {
				beginScan: async () => 1n,
				publish: async (snapshot) => ({
					status: "published",
					summary: summarizeSnapshotChange(snapshot, current()),
				}),
				latest: async () => current(),
				close: async () => {},
			},
			source: {
				fetchComplete: async () => {
					throw new Error();
				},
			} as ReturnType<typeof createWeComSource>,
			readToken,
			rootDepartmentId: 1,
			now: () => now + 24 * 60 * 60_000,
		});
		expect(
			(
				await expired.app.request("/internal/directory/snapshot", {
					headers: { Authorization: `Bearer ${readToken}` },
				})
			).status,
		).toBe(503);
	});
});

it("serves generic sources only through authenticated V2 without changing V1", async () => {
	const { service } = fixture("enterprise-tools");
	await service.syncOnce();
	const request = (path: string, token = readToken) =>
		service.app.request(path, {
			headers: { Authorization: `Bearer ${token}` },
		});
	expect(
		(await request("/internal/directory/v2/snapshot", "wrong")).status,
	).toBe(401);
	expect((await request("/internal/directory/snapshot")).status).toBe(503);
	const res = await request("/internal/directory/v2/snapshot");
	expect(res.status).toBe(200);
	expect(await res.json()).toMatchObject({
		schemaVersion: 2,
		source: "enterprise-tools",
	});
	const client = createDirectoryClient({
		endpoint: "https://directory.internal/internal/directory/v2/snapshot",
		token: readToken,
		fetch: async (input, init) => service.app.request(new Request(input, init)),
	});
	expect((await client.loadCurrent(now)).source).toBe("enterprise-tools");
});

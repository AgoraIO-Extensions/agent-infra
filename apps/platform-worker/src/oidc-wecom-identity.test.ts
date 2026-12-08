import {
	createDirectoryClient,
	createSnapshot,
	toDirectorySnapshotV2,
} from "@agent-infra/enterprise-directory";
import { directoryEmployeeKey } from "@agent-infra/identity";
import { expect, it, vi } from "vitest";
import { openWecomEmployeeIdentity } from "./oidc-wecom-identity.js";

vi.mock("@agent-infra/platform-store", () => ({
	PostgresOidcIdentityStore: class {
		async findByUserId(userId: string) {
			if (userId !== "original-user") return null;
			return {
				employeeId: directoryEmployeeKey("wecom", "employee"),
				issuer: null,
				subject: null,
			};
		}
		async close() {}
	},
	PostgresPlatformUserDisablesV1: class {
		async isPlatformDisabled() {
			return false;
		}
		async close() {}
	},
}));

it.each(["organization removed", "directory unavailable"] as const)(
	"uses a new publication for archive authorization when %s and ordinary reads are in flight",
	async (change) => {
		function publish(departmentId: number) {
			const now = Date.now();
			return toDirectorySnapshotV2(
				createSnapshot({
					rootDepartmentId: 1,
					startedAt: now,
					completedAt: now,
					departments: [
						{ id: 1, name: "Company", parentId: 0 },
						{ id: 2, name: "Original team", parentId: 1 },
						{ id: 3, name: "Another team", parentId: 1 },
					],
					members: [
						{
							userId: "employee",
							email: "employee@example.test",
							active: true,
							departmentIds: [departmentId],
						},
					],
				}),
			);
		}
		let publication = publish(2);
		let unavailable = false;
		const oldSampled = Promise.withResolvers<void>();
		const releaseOld = Promise.withResolvers<void>();
		const cacheModes: string[] = [];
		const snapshot = createDirectoryClient({
			endpoint: "https://directory.example.test/internal/directory/v2/snapshot",
			token: "fixture-token-".repeat(3),
			fetch: async (_url, init) => {
				cacheModes.push(init?.cache ?? "default");
				const captured = publication;
				if (cacheModes.length === 1) {
					oldSampled.resolve();
					await releaseOld.promise;
					return Response.json(captured);
				}
				return unavailable
					? new Response(null, { status: 503 })
					: Response.json(captured);
			},
		});
		const authority = openWecomEmployeeIdentity(
			{
				snapshot,
				organizationIdForDepartment: (department) => `org-${department.id}`,
				verifiedWecomMember: async () => null,
			},
			"postgres://unused.example.test/fixture",
		);
		const archive = authority.archiveUserDirectory;
		if (!archive) throw new Error("Expected a fresh archive directory");
		const old = authority.directory.resolveUser("original-user");
		await oldSampled.promise;
		const concurrentOrdinary = authority.directory.resolveUser("original-user");
		try {
			publication = publish(3);
			unavailable = change === "directory unavailable";
			const recheck = archive.resolveUser("original-user");
			void recheck.catch(() => undefined);
			await expect.poll(() => cacheModes.length).toBe(2);
			if (unavailable) await expect(recheck).rejects.toThrow();
			else {
				const current = await recheck;
				expect(current?.organizationIds).toContain("org-3");
				expect(current?.organizationIds).not.toContain("org-2");
			}
			expect(cacheModes).toEqual(["default", "no-store"]);
		} finally {
			releaseOld.resolve();
			await Promise.allSettled([old, concurrentOrdinary]);
			await authority.close();
		}
		for (const result of [old, concurrentOrdinary])
			await expect(result).resolves.toMatchObject({
				organizationIds: expect.arrayContaining(["org-2"]),
			});
		expect(cacheModes).toEqual(["default", "no-store"]);
	},
);

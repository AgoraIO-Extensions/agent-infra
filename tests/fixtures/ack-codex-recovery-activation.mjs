import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createAutomaticTemplatePublicationAppV1 } from "../../apps/platform-api/dist/index.mjs";
import { PostgresTemplatePublicationsV1 } from "../../packages/platform-store/dist/index.mjs";

const { databaseUrl, binding: approved } = JSON.parse(readFileSync(0, "utf8"));
const { apiInput } = await import(
	process.env.PLATFORM_API_CONFIGURATION_MODULE
);
const store = new PostgresTemplatePublicationsV1({ databaseUrl });
const administrator = {
	userId: "admin-fixture",
	roles: ["system_admin"],
	accountStatus: "active",
};
try {
	for (const [binding, status] of [
		[
			{
				...approved,
				publicationId: `${approved.publicationId}-mismatch`,
				validationRef: `template-${"f".repeat(64)}`,
			},
			409,
		],
		[approved, 202],
	]) {
		await store.prepare(binding, administrator.userId);
		await store.ready(binding);
		const app = createAutomaticTemplatePublicationAppV1({
			databaseUrl,
			templates: apiInput.templates,
			automaticPublication: {
				loadBinding: async () => binding,
				resolveAdministrator: async () => administrator,
				isServiceCurrent: async () => true,
				resolveService: async () => ({
					schemaVersion: 1,
					principalRef: binding.servicePrincipalRef,
					deploymentRef: binding.deploymentRef,
					publicationId: binding.publicationId,
					issuer: "fixture",
					keyVersion: "fixture-key",
					audience: "platform.template-publication.v1",
					purpose: "activate",
					requestRef: randomUUID(),
					issuedAt: new Date().toISOString(),
					expiresAt: new Date(Date.now() + 30_000).toISOString(),
				}),
			},
		});
		try {
			const response = await app.app.request(
				`/internal/ops/standard-template-releases/${binding.publicationId}/activate-automatic`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ schemaVersion: 1 }),
				},
			);
			assert.equal(response.status, status);
			assert.equal(
				(await store.binding(binding.publicationId)).status,
				status === 202 ? "active" : "prepared",
			);
		} finally {
			await app.close();
		}
	}
} finally {
	await store.close();
}

// Sent only to the verified API Pod over the existing direct-OIDC verify path.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { standardTemplateReadinessV1 } from "@agent-infra/model-catalog";

let db;
try {
	const pins = JSON.parse(readFileSync(0, "utf8"));
	if (!Array.isArray(pins) || pins.length < 1 || pins.length > 4 ||
		process.env.PLATFORM_API_CONFIGURATION_MODULE !== "file:///app/deployment/configuration.mjs") throw new Error();
	const { apiInput } = await import("file:///app/deployment/configuration.mjs");
	const references = await Promise.all(pins.map(async pin => {
		const matches = apiInput.templates.filter(template =>
			template.templateId === pin.templateId && template.imageDigest === pin.imageDigest &&
			template.configurationRevision === pin.catalogRevision);
		const [template] = matches;
		if (matches.length !== 1 || template.validationContext?.installationId !== pin.deploymentRef) throw new Error();
		const validation = await template.loadValidation(AbortSignal.timeout(10_000));
		if (validation?.schemaVersion !== 2) throw new Error();
		const registration = {
			templateId: template.templateId,
			imageDigest: template.imageDigest,
			modelBinding: template.modelBinding,
			configurationRevision: template.configurationRevision,
		};
		const result = standardTemplateReadinessV1({
			...registration, binding: template.modelBinding, validationContext: template.validationContext,
			validation, now: Date.now(),
		});
		if (result.state !== "ready") throw new Error();
		// The deployed API wraps model-catalog readiness with this exact registration.
		return "template-" + createHash("sha256").update(JSON.stringify({ registration, validation: result.revision })).digest("hex");
	}));
	const require = createRequire(realpathSync("/app/node_modules/@agent-infra/platform-store/package.json"));
	if (!process.env.PLATFORM_DATABASE_URL) throw new Error();
	db = require("postgres")(process.env.PLATFORM_DATABASE_URL, { max: 1, connect_timeout: 5, idle_timeout: 2 });
	const report = await db.begin("isolation level repeatable read read only", async sql => {
		await sql`set local statement_timeout = '6s'`;
		await sql`set local lock_timeout = '2s'`;
		return Promise.all(pins.map(async (pin, index) => {
			const [row] = await sql`select c.publication_id as "catalogId", p.binding->>'validationRef' as "approvedRef"
				from platform.template_publications p
				left join platform.template_publication_catalog c on c.template_id = p.template_id
				where p.id = ${pin.publicationId} and p.template_id = ${pin.templateId}`;
			if (!row || row.approvedRef !== references[index]) throw new Error();
			return { publicationId: pin.publicationId, validationRef: references[index], catalogId: row.catalogId };
		}));
	});
	process.stdout.write(JSON.stringify(report));
} catch {
	process.stderr.write("PRODUCTION_PUBLICATION_READBACK_UNAVAILABLE\n");
	process.exitCode = 1;
} finally {
	if (db) await db.end({ timeout: 1 });
}

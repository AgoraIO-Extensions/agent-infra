// Runs only in a verified production API replica, through the existing direct-OIDC reader.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { TemplatePublicationBindingV1Schema } from "@agent-infra/contracts/pilot";
import type { standardTemplateReadinessV1 } from "../../packages/model-catalog/src/index.ts";

const configuration = "/app/deployment/configuration.mjs";
const authority = "/var/run/agent-infra/template-publication/publications.json";
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const opaqueId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const templates = ["claude", "codex", "opencode", "pi"];

type ReadinessInput = Parameters<typeof standardTemplateReadinessV1>[0];
type Target = {
	publicationId: string;
	templateId: string;
	imageDigest: string;
	catalogRevision: string;
	deploymentRef: string;
	expectedPreviousPublicationId: string | null;
};
type DeployedModule = {
	apiInput: { templates: Array<Pick<ReadinessInput, "templateId" | "imageDigest" | "validationContext"> & {
		configurationRevision: string;
		modelBinding: NonNullable<ReadinessInput["binding"]>;
		loadValidation(signal: AbortSignal): Promise<unknown>;
	}> };
	automaticTemplatePublication: { loadBinding(id: string): Promise<unknown>; resolveAdministrator?: (id: string) => Promise<unknown> };
};
type PublicationRow = {
	status: string;
	binding: unknown;
	workerReady: boolean;
	requestDigest: string;
	approvedBy: string;
	catalogId: string | null;
	catalogRevision: string | null;
	activations: number;
	preparations: number;
	outbox: number;
};
type ReaderSql = <Rows extends unknown[] = unknown[]>(parts: TemplateStringsArray, ...parameters: string[]) => Promise<Rows>;
type ReaderDb = {
	begin<T>(mode: string, transaction: (sql: ReaderSql) => Promise<T>): Promise<T>;
	end(options: { timeout: number }): Promise<void>;
};

function confirmed(value: unknown): asserts value {
	if (!value) throw new Error();
}

export function administratorAdmissionReference(input: ReadinessInput, evaluate: typeof standardTemplateReadinessV1) {
	const state = evaluate(input);
	confirmed(state.state === "ready");
	const registration = {
		templateId: input.templateId,
		imageDigest: input.imageDigest,
		modelBinding: input.binding,
		configurationRevision: input.configurationRevision,
	};
	return "template-" + sha256(JSON.stringify({ registration, validation: state.revision }));
}

async function main(writeReceipt: typeof process.stdout.write) {
	let db: ReaderDb | undefined;
	try {
		const { items, newId, configurationSha256 } = JSON.parse(readFileSync(0, "utf8")) as {
			items: Target[]; newId: string; configurationSha256: string;
		};
		const configurationUrl = pathToFileURL(configuration).href;
		confirmed(process.env.PLATFORM_API_CONFIGURATION_MODULE === configurationUrl &&
			configurationSha256 === sha256(readFileSync(configuration)) && typeof newId === "string" && opaqueId.test(newId) &&
			Array.isArray(items) && items.length === templates.length &&
			items.every((item, index) => item.templateId === templates[index] &&
				typeof item.publicationId === "string" && opaqueId.test(item.publicationId) && item.publicationId !== newId) &&
			new Set(items.map(item => item.publicationId)).size === items.length);
		const { apiInput, automaticTemplatePublication } = await import(configurationUrl) as DeployedModule;
		const deployedCatalog = "@agent-infra/model-catalog";
		const { standardTemplateReadinessV1: evaluate } = await import(deployedCatalog);
		const references = await Promise.all(items.map(async item => {
			const matching = apiInput.templates.filter(template =>
				template.templateId === item.templateId && template.imageDigest === item.imageDigest &&
				template.configurationRevision === item.catalogRevision);
			const [template] = matching;
			confirmed(matching.length === 1 && template?.validationContext?.installationId === item.deploymentRef);
			const validation = await template.loadValidation(AbortSignal.timeout(10_000));
			confirmed((validation as { schemaVersion?: number } | null)?.schemaVersion === 2);
			const readiness = (binding: ReadinessInput["binding"]) => administratorAdmissionReference({
				templateId: template.templateId, imageDigest: template.imageDigest,
				configurationRevision: template.configurationRevision, binding,
				validationContext: template.validationContext, validation, now: Date.now(),
			}, evaluate);
			const actual = readiness(template.modelBinding);
			if (item.templateId !== "codex") return { actual };
			const { transport, ...fiveFields } = template.modelBinding;
			confirmed((transport === "paseo-sdk" || transport === "paseo-sdk-pod") &&
				Object.keys(fiveFields).sort().join(",") === "driver,imageDigest,imageRepository,protocol,templateId");
			return { actual, transport, omittedTransport: readiness(fiveFields) };
		}));

		const authorityBytes = readFileSync(authority, "utf8");
		const { schemaVersion, publications } = JSON.parse(authorityBytes);
		confirmed(schemaVersion === 1 && Array.isArray(publications) && publications.length <= 64 &&
			new Set(publications.map(row => row.binding?.publicationId)).size === publications.length);
		const otherAuthoritySha256 = sha256(JSON.stringify(publications.filter(row => row.binding?.publicationId !== newId)));
		const newAuthority = publications.find(row => row.binding?.publicationId === newId);
		const addedAuthority = newAuthority ?
			TemplatePublicationBindingV1Schema.parse(await automaticTemplatePublication.loadBinding(newId)) : null;

		const require = createRequire(realpathSync("/app/node_modules/@agent-infra/platform-store/package.json"));
		confirmed(process.env.PLATFORM_DATABASE_URL);
		db = require("postgres")(process.env.PLATFORM_DATABASE_URL, { max: 1, connect_timeout: 5, idle_timeout: 2 }) as ReaderDb;
		const report = await db.begin("isolation level repeatable read read only", async sql => {
			await sql`set local statement_timeout = '6s'`;
			await sql`set local lock_timeout = '2s'`;
			const read = async (publicationId: string, templateId: string) => {
				const [row] = await sql<PublicationRow[]>`select p.status, p.worker_ready as "workerReady", p.binding,
					p.request_digest as "requestDigest", p.approved_by as "approvedBy", c.publication_id as "catalogId", c.revision::text as "catalogRevision",
					(select count(*)::int from platform.audit_events where target_type='template_publication'
						and target_id=p.id and action='standard_template.publication.activated') as activations,
					(select count(*)::int from platform.audit_events where target_type='template_publication'
						and target_id=p.id and action='standard_template.publication.prepared' and actor_type='user'
						and actor_id=p.approved_by and outcome='succeeded') as preparations,
					(select count(*)::int from platform.outbox_items where scope_type='template_publication' and scope_id=p.id) as outbox
					from platform.template_publications p left join platform.template_publication_catalog c on c.template_id=p.template_id
					where p.id=${publicationId} and p.template_id=${templateId}`;
				if (!row) return null;
				const binding = TemplatePublicationBindingV1Schema.parse(row.binding);
				confirmed(binding.publicationId === publicationId && binding.templateId === templateId &&
					row.requestDigest === sha256(JSON.stringify({ binding, approvedBy: row.approvedBy })));
				return { ...row, binding };
			};
			const originals = await Promise.all(items.map(async item => {
				const row = await read(item.publicationId, item.templateId);
				confirmed(row && row.binding.deploymentRef === item.deploymentRef && row.binding.catalogRevision === item.catalogRevision &&
					row.binding.targetImageDigest === item.imageDigest &&
					(row.status !== "prepared" || (row.binding.expectedPreviousPublicationId === item.expectedPreviousPublicationId &&
						row.catalogId === item.expectedPreviousPublicationId)));
				return row;
			}));
			const codex = originals[1];
			confirmed(codex);
			const [existing] = await sql<{ template_id: string }[]>`select template_id from platform.template_publications where id=${newId}`;
			confirmed(!existing || existing.template_id === "codex");
			const next = existing && await read(newId, "codex");
			confirmed(!existing || next);
			const { binding: previous, approvedBy: originalApprover, catalogId } = codex;
			if (addedAuthority) {
				confirmed(addedAuthority.publicationId === newId && addedAuthority.templateId === "codex" &&
					addedAuthority.validationRef === references[1]?.actual && Date.parse(addedAuthority.expiresAt) > Date.now() &&
					addedAuthority.expectedPreviousPublicationId === catalogId &&
					isDeepStrictEqual(addedAuthority.operatorIds, [originalApprover]) &&
					(["deploymentRef", "catalogRevision", "targetImageDigest", "servicePrincipalRef"] as const)
						.every(key => isDeepStrictEqual(addedAuthority[key], previous[key])));
				// The deployed file-exchange adapter and prepare's administrator fallback share resolveCurrentIdentity.
				const deploymentEntry = pathToFileURL("/app/dist/deployment.mjs").href;
				const resolve = automaticTemplatePublication.resolveAdministrator ??
					(await (await import(deploymentEntry)).createPlatformApiAssemblyInput()).files?.resolveActor;
				confirmed(typeof resolve === "function");
				const account = await resolve(originalApprover);
				confirmed(account?.userId === originalApprover && account.accountStatus === "active" && account.roles.includes("system_admin"));
			}
			if (next) confirmed((!addedAuthority || isDeepStrictEqual(next.binding, addedAuthority)) && next.approvedBy === originalApprover);
			const summary = ({ binding, approvedBy: _approvedBy, ...state }: NonNullable<Awaited<ReturnType<typeof read>>>) => ({
				publicationId: binding.publicationId, bindingSha256: sha256(JSON.stringify(binding)),
				validationRef: binding.validationRef, ...state,
			});
			return {
				originals: originals.map(summary),
				candidateExists: !!existing,
				candidate: next && addedAuthority ? summary(next) : null,
				authoritySha256: addedAuthority ? sha256(JSON.stringify(newAuthority)) : null,
				otherAuthoritySha256,
				references,
			};
		});
		confirmed(readFileSync(authority, "utf8") === authorityBytes);
		await new Promise<void>(resolve => writeReceipt(JSON.stringify(report), () => resolve()));
	} catch {
		process.stderr.write("ADMIN_PREPARE_API_READBACK_UNAVAILABLE\n");
		process.exitCode = 1;
	} finally {
		if (db) await db.end({ timeout: 1 });
	}
}

if (!process.argv[1]) {
	// The deployed assembly logs during import. Reserve stdout for the machine-readable receipt.
	const writeReceipt = process.stdout.write.bind(process.stdout);
	process.stdout.write = process.stderr.write.bind(process.stderr);
	await main(writeReceipt);
	process.exit(process.exitCode ?? 0);
}

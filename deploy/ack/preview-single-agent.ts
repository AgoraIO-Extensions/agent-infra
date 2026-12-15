import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewChartDocuments, type renderPreviewChart } from "./preview-chart.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

const targetFile = "standard-template-target.json";
const oldBindingFile = "standard-template-release.json";
const invalid = "PREVIEW_SINGLE_AGENT_RELEASE_INVALID";
const identifier = /^[a-z_][a-z0-9_]{0,62}$/u;
const postgres = "agent-infra-postgres";
const sslModes = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];
type Client = (args: string[], input?: string) => string;
type Chart = Awaited<ReturnType<typeof renderPreviewChart>>;
type RecordIn = { sourceSha: string; binding: { target: unknown } };
type RegisteredTarget = { sourceSha: string; target: unknown };

function databaseBinding(documents: Chart["documents"], namespace: string, items: Record<string, any>, installationId: string) {
	try {
		const one = (kind: string, name: string) => {
			const matches = documents.filter(object => object.kind === kind && object.metadata.name === name);
			assert(matches.length === 1 && (matches[0]!.metadata.namespace ?? namespace) === namespace);
			return matches[0]!;
		};
		const unique = (items: any[], name: string) => {
			const matches = items.filter(item => item.name === name);
			assert(matches.length === 1);
			return matches[0]!;
		};
		const container = (workload: any, name: string) => unique(workload.spec.template.spec.containers, name);
		const ref = (entry: any, key: string) => {
			const reference = entry.valueFrom?.secretKeyRef;
			assert(entry.value === undefined && reference?.key === key && reference.optional !== true);
			return reference.name;
		};
		const secret = (name: string, key: string) => {
			const bytes = one("Secret", name).data?.[key];
			assert(typeof bytes === "string" && bytes && items?.[name]?.data?.[key] === bytes);
			const value = Buffer.from(bytes, "base64");
			assert(value.toString("base64") === bytes);
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
		};
		const service = one("Service", postgres);
		const stateful = one("StatefulSet", postgres);
		const pg = container(stateful, "postgres");
		const installationLabel = "agent-infra.agora.io/bootstrap-id";
		assert(installationId && [service, stateful].every(object => object.metadata.labels?.[installationLabel] === installationId));
		assert(stateful.spec.serviceName === postgres && stateful.spec.replicas === 1 && service.spec.clusterIP === "None" &&
			service.spec.externalName === undefined && Object.keys(service.spec.selector).length &&
			isDeepStrictEqual(stateful.spec.selector.matchLabels, service.spec.selector) &&
			Object.entries(service.spec.selector).every(([key, value]) => stateful.spec.template.metadata.labels[key] === value));
		assert(service.spec.ports.length === 1);
		const port = unique(service.spec.ports, "postgres");
		const listener = unique(pg.ports, "postgres");
		assert(port.port === 5432 && port.targetPort === "postgres" && listener.containerPort === 5432 &&
			[port.protocol, listener.protocol].every(value => value === undefined || value === "TCP"));
		const api = container(one("Deployment", "agent-infra-api"), "platform-api");
		const worker = container(one("Deployment", "agent-infra-worker"), "platform-worker");
		const applicationSecret = ref(unique(api.env, "PLATFORM_DATABASE_URL"), "url");
		assert(applicationSecret === ref(unique(worker.env, "PLATFORM_DATABASE_URL"), "url"));
		const admin = unique(pg.env, "POSTGRES_USER");
		assert(typeof admin.value === "string" && identifier.test(admin.value) && admin.valueFrom === undefined && !admin.value.startsWith("pg_"));
		const adminSecret = ref(unique(pg.env, "POSTGRES_PASSWORD"), "password");
		secret(adminSecret, "password");
		const text = secret(applicationSecret, "url");
		assert(/^postgres(?:ql)?:\/\//u.test(text) && !/[\x00-\x20\x7f#\\]/u.test(text));
		const url = new URL(text);
		const hosts = [postgres, ...["", ".svc", ".svc.cluster.local"].map(suffix => `${postgres}.${namespace}${suffix}`)];
		assert(hosts.includes(url.hostname) && (url.port === "" || url.port === "5432") &&
			[...url.searchParams.entries()].every(([key, value]) => key === "sslmode" && sslModes.includes(value)) &&
			url.searchParams.size <= 1);
		const database = url.pathname.slice(1);
		const applicationRole = decodeURIComponent(url.username);
		assert(identifier.test(database) && !["postgres", "template0", "template1"].includes(database) &&
			identifier.test(applicationRole) && !applicationRole.startsWith("pg_") && applicationRole !== admin.value);
		return { database, applicationRole, adminRole: admin.value, applicationSecret, adminSecret, installationId };
	} catch {
		throw new Error(invalid);
	}
}

export async function previewSingleAgentRelease(slot: PreviewInstallationSlot, render: Chart, helm: Client, kube: Client, installed = false) {
	const { namespace, release } = loadPreviewLane(slot);
	const selected = previewSlot(slot.id);
	const source = render.values.values.deploymentRelease.source;
	assert(source?.sha && /^[a-f0-9]{40}$/u.test(source.sha) && source.previewSlot === selected, invalid);
	const sourceSha = source.sha;
	const environment = join(realpathSync(slot.laneRoot), "environments", selected);
	const file = "operator/single-agent-template-release.json";
	const input: RecordIn | null = existsSync(join(environment, file)) ?
		JSON.parse((await readPreviewInput(environment, file)).toString("utf8")) : null;
	const record = input?.sourceSha === sourceSha ? input : null;
	const templateTarget = record ? Buffer.from(JSON.stringify(record.binding.target)).toString("base64") : undefined;
	function values(revision: number) {
		return JSON.parse(helm(["get", "values", release, "--all", "-n", namespace, "--revision", String(revision), "-o", "json"]));
	}
	function history() {
		const rows = JSON.parse(helm(["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
		assert(Array.isArray(rows) && rows.length > 0 && rows.every(row => Number.isSafeInteger(row.revision) && row.revision >= 1), invalid);
		return rows;
	}
	function targetOf(current: any) {
		const files = current?.configuration?.api ?? {};
		assert(!Object.hasOwn(files, oldBindingFile), invalid);
		return files[targetFile];
	}
	function installedBinding(revision: number, current: any) {
		assert(current.postgres?.enabled === true && current.chartSecrets?.enabled === true, invalid);
		const documents = previewChartDocuments(helm(["get", "manifest", release, "-n", namespace, "--revision", String(revision)]), namespace);
		const binding = databaseBinding(documents, namespace, current.chartSecrets.items, current.postgres.bootstrapInstallationId);
		assert(current.secrets?.database === binding.applicationSecret && current.postgres.adminUser === binding.adminRole &&
			(current.postgres.adminSecret || current.secrets.database) === binding.adminSecret, invalid);
		return binding;
	}
	function installedPlan() {
		const rows = history();
		const last = rows.at(-1)!;
		const prior = rows.findLast(item => item.status === "deployed") ?? rows.findLast(item => item.status === "superseded");
		const current = prior && values(prior.revision);
		const encoded = targetOf(current);
		assert((encoded === undefined && !record) || (prior && ["deployed", "failed"].includes(last.status)), invalid);
		const binding = (encoded !== undefined || record) ? installedBinding(prior.revision, current) : undefined;
		let registration: RegisteredTarget | undefined;
		if (encoded !== undefined) {
			const oldSource = current.deploymentRelease?.source;
			assert(typeof encoded === "string" && /^[a-f0-9]{40}$/u.test(oldSource?.sha ?? "") && oldSource?.previewSlot === selected, invalid);
			try {
				const target = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
				assert(target && typeof target === "object" && !Array.isArray(target));
				registration = { sourceSha: oldSource.sha, target };
			} catch { throw new Error(invalid); }
		}
		return { last, registration, binding };
	}
	const initial = installed ? installedPlan() : undefined;
	const previous = initial?.registration;
	const readRender = (chart: Chart) => {
		const values = chart.values.values;
		assert(targetOf(values) === templateTarget && isDeepStrictEqual(values.deploymentRelease, render.values.values.deploymentRelease), invalid);
		return record || previous ? databaseBinding(chart.documents, namespace, values.chartSecrets.items, values.postgres.bootstrapInstallationId) : undefined;
	};
	const binding = readRender(render);
	assert(!initial?.binding || isDeepStrictEqual(initial.binding, binding), invalid);
	function write(current: RecordIn | null, expected: RegisteredTarget | null, next?: RecordIn, verify = false) {
		assert(binding, invalid);
		const arguments_ = ["-n", namespace, "exec", "-i", postgres + "-0", "-c", "postgres",
			"--", "psql", "-XwqAt", "-h", "/var/run/postgresql", "-U", binding.adminRole, "-d", binding.database,
			"-v", "ON_ERROR_STOP=1", "-v", "application_role=" + binding.applicationRole,
			"-v", "database_name=" + binding.database, "-v", "administrator_role=" + binding.adminRole,
			"-v", "release_record=" + JSON.stringify(current), "-v", "expected_registration=" + JSON.stringify(expected),
			"-v", "read_only=" + (verify ? "on" : "off")];
		if (next) arguments_.push("-v", "next_release_record=" + JSON.stringify(next));
		kube([...arguments_, "-f", "-"], readFileSync(new URL("./operator/single-agent-release.sql", import.meta.url), "utf8"));
	}
	const reconcile = (current: RecordIn | null, expected: RegisteredTarget | null, next?: RecordIn) => {
		try { write(current, expected, next); }
		catch {
			try { write(current, expected, next, true); }
			catch { throw new Error(invalid); }
		}
	};
	let nextRevision: number | undefined;
	return {
		verifyRender(final: Chart) {
			assert(isDeepStrictEqual(readRender(final), binding), invalid);
		},
		prepare(first: boolean) {
			assert(first === !installed, invalid);
			if (first) {
				nextRevision = 2;
				return;
			}
			const plan = installedPlan();
			assert(isDeepStrictEqual(plan, initial), invalid);
			if (previous) reconcile(null, previous, record ?? undefined);
			nextRevision = plan.last.revision + 1;
		},
		publish() {
			assert(nextRevision !== undefined, invalid);
			const now = history().at(-1)!;
			assert(now.status === "deployed" && now.revision === nextRevision, invalid);
			const actual = values(now.revision);
			assert(targetOf(actual) === templateTarget && isDeepStrictEqual(actual.deploymentRelease, render.values.values.deploymentRelease), invalid);
			if (!record) return;
			assert(actual.configuration?.enabled === true && isDeepStrictEqual(installedBinding(now.revision, actual), binding), invalid);
			reconcile(record, null);
		},
	};
}

import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { renderPreviewChart } from "./preview-chart.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

const targetFile = "standard-template-target.json";
const oldBindingFile = "standard-template-release.json";
const invalid = "PREVIEW_SINGLE_AGENT_RELEASE_INVALID";
type Client = (args: string[], input?: string) => string;
type Chart = Awaited<ReturnType<typeof renderPreviewChart>>;
type RecordIn = { sourceSha: string; binding: { target: unknown } };

export async function previewSingleAgentRelease(slot: PreviewInstallationSlot, render: Chart, helm: Client, kube: Client) {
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
	const set = render.values.values.configuration.api ?? {};
	assert(!Object.hasOwn(set, oldBindingFile) && set[targetFile] === templateTarget, invalid);

	function localDatabase(data: unknown) {
		const raw = typeof data === "string" ? Buffer.from(data, "base64").toString("utf8") : "";
		const endpoint = URL.canParse(raw) ? new URL(raw) : undefined;
		const service = "agent-infra-postgres";
		const hosts = [service, service + "." + namespace, service + "." + namespace + ".svc", service + "." + namespace + ".svc.cluster.local"];
		assert(endpoint && ["postgres:", "postgresql:"].includes(endpoint.protocol) && hosts.includes(endpoint.hostname) &&
			(!endpoint.port || endpoint.port === "5432") && endpoint.username === "agent_infra_platform" &&
			endpoint.pathname === "/agent_infra_platform" &&
			!["host", "hostaddr", "port", "dbname", "database", "user"].some(key => endpoint.searchParams.has(key)), invalid);
	}
	if (record) {
		assert(render.documents.some(object => object.kind === "StatefulSet" && object.metadata.name === "agent-infra-postgres"), invalid);
		const api = render.documents.find(object => object.kind === "Deployment" && object.metadata.name === "agent-infra-api");
		const worker = api?.spec.template.spec.containers.find((entry: any) => entry.name === "platform-api");
		const ref = worker?.env.find((entry: any) => entry.name === "PLATFORM_DATABASE_URL")?.valueFrom?.secretKeyRef;
		const secret = render.documents.find(object => object.kind === "Secret" && object.metadata.name === ref?.name);
		localDatabase(secret?.data?.[ref?.key]);
	}
	function values(revision?: number) {
		return JSON.parse(helm(["get", "values", release, "--all", "-n", namespace,
			...(revision === undefined ? [] : ["--revision", String(revision)]), "-o", "json"]));
	}
	function history() {
		const rows = JSON.parse(helm(["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
		assert(Array.isArray(rows) && rows.length > 0 && rows.every(row => Number.isSafeInteger(row.revision) && row.revision >= 1), invalid);
		return rows;
	}
	function managed(current: any) {
		const files = current?.configuration?.api ?? {};
		assert(!Object.hasOwn(files, oldBindingFile), invalid);
		if (!Object.hasOwn(files, targetFile)) return false;
		assert(current.postgres?.enabled === true && current.chartSecrets?.enabled === true, invalid);
		localDatabase(current.chartSecrets.items?.[current.secrets?.database]?.data?.url);
		return true;
	}
	function write(current: RecordIn | null, next?: RecordIn) {
		const arguments_ = ["-n", namespace, "exec", "-i", "agent-infra-postgres-0", "-c", "postgres",
			"--", "psql", "-XqAt", "-U", "agent_infra_admin", "-d", "agent_infra_platform", "-v", "ON_ERROR_STOP=1",
			"-v", "release_record=" + JSON.stringify(current)];
		if (next) arguments_.push("-v", "next_release_record=" + JSON.stringify(next));
		kube([...arguments_, "-f", "-"], readFileSync(new URL("./operator/single-agent-release.sql", import.meta.url), "utf8"));
	}
	let nextRevision: number | undefined;
	return {
		prepare(first: boolean) {
			if (first) {
				nextRevision = 2;
				return;
			}
			const rows = history();
			const last = rows.at(-1)!;
			const prior = rows.findLast(item => item.status === "deployed") ?? rows.findLast(item => item.status === "superseded");
			const wasManaged = prior && managed(values(prior.revision));
			assert(!wasManaged && !record || ["deployed", "failed"].includes(last.status), invalid);
			if (wasManaged) write(null, record ?? undefined);
			nextRevision = last.revision + 1;
		},
		publish() {
			assert(nextRevision !== undefined, invalid);
			const now = history().at(-1)!;
			assert(now.status === "deployed" && now.revision === nextRevision, invalid);
			const actual = values(now.revision);
			const files = actual.configuration?.api ?? {};
			assert(!Object.hasOwn(files, oldBindingFile) && files[targetFile] === templateTarget &&
				isDeepStrictEqual(actual.deploymentRelease, render.values.values.deploymentRelease), invalid);
			if (!record) return;
			assert(actual.configuration?.enabled === true && managed(actual), invalid);
			try { write(record); }
			catch { write(null); throw new Error(invalid); }
		},
	};
}

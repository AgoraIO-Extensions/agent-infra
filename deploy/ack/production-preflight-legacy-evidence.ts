import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResultSnapshot } from "./preflight-results.ts";
import { measurementTupleKey } from "./preflight-attempts.ts";
import { projectProductionMeasurement } from "./production-template-measurement.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";

export type LegacyLogReader = (namespace: string, name: string) => string;
export type ArchivedLegacyObservation = {
	templateId: string;
	imageDigest: string;
	sessionCompute: "eci" | "acs";
	resourceHash: string;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	executionId: string;
	capacitySha256: string;
	adoptedAt: number;
};
const error = "PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const identifier = /^[a-zA-Z0-9][-a-zA-Z0-9._:]{0,127}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;

type NativeOriginalFile = { id: number; digest: string };
export type LegacyOperationBinding = { templateId: string; job: NativeOriginalFile; receipt: NativeOriginalFile };

/** Accept retained original runner files if that original native attempt actually archived them. */
export async function readLegacyOperationBindings(reader: ReturnType<typeof previewArtifactReader>, input: {
	run: number; attempt: number; executorSha: string; source: string; original: ArchivedLegacyObservation[];
	bindings: LegacyOperationBinding[]; appDirectory: string;
}) {
	const { run, attempt, executorSha, source, original, bindings } = input;
	assert(Array.isArray(bindings) && bindings.length > 0 && bindings.length <= original.length &&
		new Set(bindings.map(item => item.templateId)).size === bindings.length, error);
	// Native Plan has only the independent App's workspace closure built. These App exports are pure.
	const { validateTemplatePreflightJob, templatePreflightJobCapacityPolicy } =
		await import(pathToFileURL(join(input.appDirectory, "deploy/ack/template-model-preflight.mjs")).href);
	assert(typeof validateTemplatePreflightJob === "function" && typeof templatePreflightJobCapacityPolicy === "function", error);
	return bindings.map(binding => {
		const archived = original.find(item => item.templateId === binding.templateId);
		assert(archived && identifier.test(binding.templateId), error);
		const file = (kind: "job" | "receipt", member: string) => {
			const expected = binding[kind];
			assert(Number.isSafeInteger(expected?.id) && expected.id > 0 && digest.test(expected.digest), error);
			const native = reader.readVerified(run, `deploy-preflight-${kind}-${attempt}-${binding.templateId}`, member);
			assert(native?.id === expected.id && native.digest === expected.digest && native.run?.id === run &&
				native.run.head_sha === executorSha && native.run.head_branch === "main" &&
				Number.isSafeInteger(native.run.repository_id) && native.run.repository_id === native.run.head_repository_id, error);
			return JSON.parse(native.text);
		};
		const job = validateTemplatePreflightJob(file("job", "job.json"));
		const receipt = file("receipt", "template-model-preflight.receipt.json");
		const target = job.validationContext;
		assert(target?.sourceCommit === source && target.namespace === "agent-infra" && job.sourceCommit === source &&
			target.clusterUid === archived.clusterUid && target.namespaceUid === archived.namespaceUid &&
			target.installationId === archived.installationId && job.templateId === archived.templateId && job.imageDigest === archived.imageDigest &&
			receipt.schemaVersion === 1 && receipt.scope === "isolated-template-real-model" && receipt.sourceCommit === source &&
			receipt.templateId === job.templateId && receipt.imageDigest === job.imageDigest && receipt.transport === job.transport &&
			receipt.configurationRevision === job.configurationRevision && receipt.runtimeConfigVersion === job.runtimeConfigVersion &&
			receipt.modelId === job.modelId && receipt.executionId === archived.executionId && /^[a-f0-9]{64}$/u.test(receipt.hostSessionRefSha256) &&
			receipt.terminalStatus === "completed" && receipt.replyMatched === true && Number.isSafeInteger(receipt.modelOperationCount) &&
			receipt.modelOperationCount > 0 && Number.isSafeInteger(receipt.validatedAt) && receipt.validatedAt <= archived.adoptedAt, error);
		// Historical production measurements in this lane used the ECI Agent default. Session compute comes from the original job.
		assert(job.placement?.nodeSelector?.type === "virtual-kubelet" && !job.sessionRuntimePlacement && archived.sessionCompute === "eci", error);
		const tuple = projectProductionMeasurement(job, target, templatePreflightJobCapacityPolicy(job), "eci");
		assert(tuple.resourceHash === archived.resourceHash, error);
		return { key: measurementTupleKey(tuple), ...archived };
	});
}

export function verifyArchivedLegacyMeasurements(input: {
	apply: { log?: string; logNamespace?: string; sourceSha?: string; preflight?: string };
	run: number;
	attempt: number;
	log: { uid: string; outputSha256: string };
	archives: ResultSnapshot[];
	readLog: LegacyLogReader;
}): ArchivedLegacyObservation[] {
	const { apply, run, attempt, log, archives, readLog } = input;
	assert(apply.preflight === "measured" && /^[a-f0-9]{40}$/u.test(apply.sourceSha ?? "") &&
		apply.log === `deploy-log-${run}-${attempt}-apply` &&
		["agent-infra-deploy-logs", "agent-infra-deployer"].includes(apply.logNamespace ?? "") &&
		identifier.test(log.uid) && /^[a-f0-9]{64}$/u.test(log.outputSha256), error);
	const secret = JSON.parse(readLog(apply.logNamespace!, apply.log!));
	assert(secret.metadata?.uid === log.uid && secret.metadata.name === apply.log &&
		secret.metadata.namespace === apply.logNamespace && typeof secret.data?.["output.log.gz"] === "string", error);
	const raw = gunzipSync(Buffer.from(secret.data["output.log.gz"], "base64"), { maxOutputLength: 4 * 1024 * 1024 });
	assert(sha(raw) === log.outputSha256, error);
	const text = raw.toString("utf8");
	const adoption = [...text.matchAll(/^adopted ([a-z, ]+) at (\d{4}-\d{2}-\d{2}T[\d:.]+Z) for namespace agent-infra \(([a-z0-9-]+)\)$/gmu)];
	assert(adoption.length === 1, error);
	const [, names, time, namespaceUid] = adoption[0]!;
	const adoptedAt = Date.parse(time!);
	const templates = names!.split(", ");
	const profileSummary = [...text.matchAll(/^capacity profiles: [0-9]+ \(([0-9]+) new\), resourceConfigurationHash ([a-f0-9]{64})$/gmu)];
	assert(profileSummary.length === 1 && Number(profileSummary[0]?.[1]) === templates.length, error);
	const resourceHash = profileSummary[0]?.[2];
	assert(Number.isSafeInteger(adoptedAt) && templates.length > 0 && new Set(templates).size === templates.length &&
		templates.every(id => ["codex", "claude", "opencode", "pi"].includes(id)), error);

	const snapshots = archives.filter(archive => archive.source === apply.sourceSha &&
		templates.every(id => {
			const entry = archive.files[`api/template-validation-${id}.json`];
			if (!entry) return false;
			const { adoption } = JSON.parse(Buffer.from(entry, "base64").toString("utf8"));
			return adoption?.adoptedAt === adoptedAt && adoption.target?.namespaceUid === namespaceUid;
		}));
	assert(snapshots.length === 1, error);
	const { files } = snapshots[0]!;
	return templates.map(templateId => {
		const record = JSON.parse(Buffer.from(files[`api/template-validation-${templateId}.json`]!, "base64").toString("utf8"));
		const candidate = Buffer.from(files[`evidence/template-validation/${templateId}/candidate.json`]!, "base64");
		const preflight = Buffer.from(files[`evidence/template-validation/${templateId}/preflight.json`]!, "base64");
		const projected = JSON.parse(preflight.toString("utf8"));
		const { clusterUid, installationId, namespace, sourceCommit } = record.adoption.target;
		const { executionId, imageDigest } = record.candidate;
		assert(record.candidate.sourceCommit === apply.sourceSha && record.candidate.templateId === templateId &&
			record.candidate.status === "passed" && executionId && digest.test(imageDigest) &&
			identifier.test(clusterUid) && identifier.test(installationId) && namespace === "agent-infra" &&
			sourceCommit === apply.sourceSha && projected.executionId === executionId && projected.imageDigest === imageDigest &&
			sha(candidate) === record.adoption.provenance.candidateFileSha256 &&
			sha(preflight) === record.adoption.provenance.preflightFileSha256, error);
		// Link this archived image to its real completed measurement, not an independently reused old profile.
		const result = text.split("\n").filter(line => line.includes(`${templateId} ${imageDigest.slice(7, 19)} attempt `) &&
			/ attempt [0-9]+: passed in [0-9]+s$/u.test(line));
		assert(result.length === 1, error);
		const capacity = Object.entries(files).flatMap(([file, value]) => {
			const match = /^evidence\/capacity\/([a-f0-9]{64})\.json$/u.exec(file);
			if (!match) return [];
			const bytes = Buffer.from(value, "base64");
			const measured = JSON.parse(bytes.toString("utf8"));
			return measured.scope === "ack-runtime-capacity" && measured.sourceCommit === apply.sourceSha &&
				measured.imageDigest === imageDigest && measured.resourceConfigurationHash === resourceHash &&
				measured.terminalStatus === "completed" && measured.replyMatched === true &&
				sha(bytes) === match[1] ? [{ measured, capacitySha256: match[1]! }] : [];
		});
		assert(capacity.length === 1, error);
		const { measured, capacitySha256 } = capacity[0]!;
		const sessionCompute = measured.sessionRuntimePlacement?.compute ?? "eci";
		assert((sessionCompute === "eci" || sessionCompute === "acs") &&
			new RegExp(`^${sessionCompute}-[a-z0-9]+$`, "u").test(measured.computeInstanceId) &&
			/^[a-f0-9]{64}$/u.test(measured.resourceConfigurationHash), error);
		return { templateId, imageDigest, sessionCompute, resourceHash: measured.resourceConfigurationHash,
			clusterUid, namespaceUid: namespaceUid!, installationId, executionId, capacitySha256, adoptedAt };
	});
}

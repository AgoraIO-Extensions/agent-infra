import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { activeArchive, type PreviewInstallationSlot } from "./preview-installation.ts";
import { pack, paseoStdioBindingFile, preflightCapacityInputSha256, restore, type ResultSnapshot } from "./preflight-results.ts";
import { initialPreflightWindow } from "./preview-initial-evidence.ts";
import { initialMeasurement, runInitialMeasurement } from "./preview-initial-measurement.ts";
import { privateBytesSync } from "./private-input.ts";
import { checkInitialRelayBinding, initialEgressLog, type InitialRelay } from "./template-model-egress.ts";
import { previewImagePullContext, readPreviewInput } from "./preview-render-values.ts";
import { previewClaudePaseoBinding, previewTemplateBindings } from "./preview-template-inputs.ts";
import { loadAppSourceModule } from "./app-executor.ts";
import type { renderPreviewChart } from "./preview-chart.ts";
import { formatPreviewPreflightFailure, readPreviewPreflightFailure } from "./template-preflight-failure-codes.mjs";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
const encodedJson = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const save = (file: string, bytes: Buffer | string) => {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
	return file;
};

type Client = (args: string[], input?: string) => string;
type Measurement = { job: any; directory: string };
type Input = {
	slot: PreviewInstallationSlot;
	release: Parameters<typeof previewImagePullContext>[1];
	chart: Awaited<ReturnType<typeof renderPreviewChart>>;
	work: string;
	env: NodeJS.ProcessEnv;
	kube: Client;
	log?: number;
	assertMaterialsCurrent?: () => void;
	initialDeadline?: number;
	initialRelay?: InitialRelay;
	assertCandidateCurrent?: () => void;
	installedWithdrawalArchive?: string;
	paseoStdioWriter?: { runId: string; attempt: string };
};

function verifyPreflightCaches(namespace: string, images: string[], documents: Record<string, any>[], kube: Client, strict: boolean) {
	const name = namespace + "-session-image-cache";
	const raw = kube(["get", "validatingadmissionpolicy", name, "--ignore-not-found", "-o", "json"]);
	const policies = [
		...(raw ? [JSON.parse(raw)] : []),
		...documents.filter(doc => doc.kind === "ValidatingAdmissionPolicy" && doc.metadata?.name === name),
	];
	assert(policies.length || !strict, "PREVIEW_PREFLIGHT_CACHE_POLICY_MISSING");
	if (!policies.length) return;
	const caches = JSON.parse(kube(["get", "imagecaches.eci.alibabacloud.com", "-o", "json"])).items;
	const invalid = "PREVIEW_PREFLIGHT_CACHE_NOT_READY";
	const groups = policies.map(policy => {
		assert(policy.kind === "ValidatingAdmissionPolicy" && policy.metadata?.name === name && !policy.metadata.deletionTimestamp &&
			policy.metadata.labels?.["app.kubernetes.io/name"] === "agent-infra" &&
			policy.spec?.matchConstraints?.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === namespace, invalid);
		const entries = JSON.parse(policy.spec.variables.find((variable: any) => variable.name === "caches")?.expression);
		assert(entries && typeof entries === "object" && !Array.isArray(entries) && Object.keys(entries).length, invalid);
		const seen = new Set<string>();
		for (const [id, group] of Object.entries(entries)) {
			assert(/^imc-[a-z0-9]+$/u.test(id) && Array.isArray(group) && group.length && new Set(group).size === group.length &&
				group.every(image => typeof image === "string"), invalid);
			const key = JSON.stringify([...group].sort());
			assert(!seen.has(key), invalid);
			seen.add(key);
			const matches = caches.filter((cache: any) => cache.status?.imageCacheId === id);
			const [cache] = matches;
			const labels = cache?.metadata?.labels;
			const owner = labels?.["agent-infra.agora.io/cache-owner"];
			assert(matches.length === 1 && (owner === "agent-infra-release-cache-v1" ||
				(owner === namespace && labels["app.kubernetes.io/name"] === "agent-infra")) &&
				!cache.metadata.deletionTimestamp && cache.status.phase === "Ready" &&
				(!cache.status.expireDateTime || Date.parse(cache.status.expireDateTime) > Date.now() + 300_000) &&
				Array.isArray(cache.spec?.images) && cache.spec.images.length === group.length &&
				group.every(image => cache.spec.images.includes(image)), invalid);
		}
		return Object.values(entries) as string[][];
	});
	assert(images.every(image => groups.at(-1)!.some(group => group.length === 1 && group[0] === image)), invalid);
}

type Prepared = {
	prepared: string[];
	stage: string;
	workspace: string;
	env: NodeJS.ProcessEnv;
	log?: number;
	attempts: number;
	check(): void;
	assertMaterialsCurrent?: () => void;
	initialDeadline?: number;
	initialRelay?: InitialRelay;
	initialBatch?: { publicKey: KeyObject; jobs: ReadonlyMap<string, object> };
	sessionCompute?: "eci" | "acs";
};

async function measureInitial({ prepared, stage, workspace, env, log, check, assertMaterialsCurrent }: Prepared,
	approval: InitialRelay, batch: NonNullable<Prepared["initialBatch"]>): Promise<never> {
	// The preparer assigns the output directory. Check all four original
	// jobs, including the template, revision, image and batch file, before
	// starting even the first one. The fixed App cannot pass that first turn.
	const failure = "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
	assert(log !== undefined && assertMaterialsCurrent && prepared.length === 4 && batch.jobs.size === 4 &&
		["codex", "claude", "opencode", "pi"].every(id => batch.jobs.has(id)), failure);
	const batchDirectory = dirname(prepared[0]!);
	const [job] = [...batch.jobs].map(([id, original], index) => {
		const file = prepared[index];
		assert(file === join(batchDirectory, id + ".job.json"), failure);
		const bytes = privateBytesSync(file);
		assert(bytes.equals(encodedJson({ ...original, outputDirectory: join(batchDirectory, id) })), failure);
		const item = json(bytes);
		assert(item.templateId === id, failure);
		return item;
	});
	check();
	const directory = job.outputDirectory + "-r1";
	const bytes = encodedJson({ ...job, outputDirectory: directory, initialRelay: approval });
	const measurement = initialMeasurement(batch.publicKey);
	assertMaterialsCurrent();
	const until = String(approval.deadline);
	const window = initialPreflightWindow(job, until);
	checkInitialRelayBinding(job, env, approval, approval.deadline);
	const run = save(join(stage, job.templateId + "-r1.json"), bytes);
	window.check();
	writeFileSync(log, "model preflight " + job.templateId + " attempt 1 run=" + approval.runId +
		"/" + approval.attempt + " measure=" + measurement.measureId + "\n");
	const result = await runInitialMeasurement(workspace, run, bytes, measurement,
		{ ...env, AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: until });
	// A zero exit or an old terminal receipt cannot authorize a second
	// measurement. Record only a bounded diagnostic and the original attempt.
	const diagnostic = readPreviewPreflightFailure(result.status, result.stderr) ??
		(result.status === 0 ? { stage: "runtime-submit", code: "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED" } :
			{ stage: "unknown", code: result.timedOut ? "TIMEOUT" : result.signal ? "ABORTED" : "CHILD_EXIT" });
	writeFileSync(log, initialEgressLog({ ...job, initialMeasurement: measurement }, approval, directory));
	writeFileSync(log, formatPreviewPreflightFailure(diagnostic.stage, diagnostic.code) + "\n");
	throw new Error(failure, { cause: { stderr: diagnostic.code + "\nTEMPLATE_PREFLIGHT_FAILED\n" } });
}

export function measurePreparedPreviewJobs(input: Prepared) {
	const { prepared, stage, workspace, env, log, attempts, check, assertMaterialsCurrent, initialDeadline, initialRelay, initialBatch, sessionCompute } = input;
	if (initialDeadline !== undefined || initialRelay !== undefined || initialBatch !== undefined) {
		assert(initialRelay && initialBatch && initialRelay.deadline === initialDeadline && attempts >= 1, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
		return measureInitial(input, initialRelay, initialBatch);
	}
	const measurements: Measurement[] = [];
	for (const file of prepared) {
		const job = json(readFileSync(file));
		for (let attempt = 1; attempt <= attempts; attempt++) {
			check();
			const directory = job.outputDirectory + "-r" + attempt;
			const run = save(join(stage, job.templateId + "-r" + attempt + ".json"), encodedJson({ ...job, outputDirectory: directory }));
			assertMaterialsCurrent?.();
			const result = spawnSync(process.execPath, [join(workspace, "deploy/ack/template-model-preflight.mjs"), run, "--preview-diagnostics"], {
				cwd: workspace, env: { ...env, AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: undefined }, timeout: 20 * 60_000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"],
			});
			if (log !== undefined) writeFileSync(log, "model preflight " + job.templateId + (sessionCompute ? " session=" + sessionCompute : "") + " attempt " + attempt + " " + (result.status === 0 ? "passed" : "failed") + "\n");
			if (result.status === 0) {
				measurements.push({ job, directory });
				break;
			}
			const stderr = result.stderr?.toString() ?? "";
			const diagnostic = (!result.error && !result.signal ? readPreviewPreflightFailure(result.status, stderr) : undefined) ??
				{ stage: "unknown", code: result.error?.code === "ETIMEDOUT" ? "TIMEOUT" : result.signal ? "ABORTED" : "CHILD_EXIT" };
			if (log !== undefined) writeFileSync(log, formatPreviewPreflightFailure(diagnostic.stage, diagnostic.code) + "\n");
			if (!(result.status !== null && !result.error && !stderr.includes("PREFLIGHT_CLEANUP_FAILED") &&
				!result.stdout?.toString().includes("PREFLIGHT_CLEANUP_FAILED") && attempt < attempts))
				throw new Error("PREVIEW_PREFLIGHT_MEASUREMENT_FAILED", {
					cause: { stderr: diagnostic.code + "\nTEMPLATE_PREFLIGHT_FAILED\n" },
				});
		}
	}
	return measurements;
}

export async function measurePreviewTemplatePreflight({ slot, release, chart, work, env, kube, log, assertMaterialsCurrent, initialDeadline, initialRelay, assertCandidateCurrent, installedWithdrawalArchive, paseoStdioWriter }: Input) {
	const failure = "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
	assert(initialDeadline === undefined ? initialRelay === undefined : initialRelay?.deadline === initialDeadline, failure);
	const { root, selected, sourceSha, lane, prefix, environment, digests } = await previewImagePullContext(slot, release);
	const { namespace, cluster } = lane;
	const secrets = join(root, ".secrets", selected);
	const setting = json(await readPreviewInput(environment, "template-preflight.json"));
	const installed = json(await readPreviewInput(secrets, "material/installation.json"));
	const capacityBytes = await readPreviewInput(secrets, "config/worker/session-capacity.json");
	const capacity = json(capacityBytes);
	const context = { sourceCommit: sourceSha, clusterUid: cluster.kubeSystemUid, namespace,
		namespaceUid: installed.namespaceUid, installationId: installed.installationId };
	const check = () => {
		assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === context.clusterUid, failure);
		const current = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
		assert(current.name === namespace && current.uid === context.namespaceUid && !current.deletionTimestamp &&
			current.labels?.["agent-infra.agora.io/environment"] === selected &&
			current.labels["agent-infra.agora.io/bootstrap-id"] === context.installationId, failure);
	};
	check();
	const workspace = env.GITHUB_WORKSPACE;
	assert(workspace, failure);
	// Spec §10.2: the selected source validates its own measurements; the runner stays the dispatch commit's.
	const app = env.AGENT_INFRA_SOURCE_WORKTREE;
	assert(app, failure);
	const [
		{ renderedCodexAcsPlacementV1 },
		{ prepareTemplatePreflight },
		{ assertTemplateCapacityReceipt, readTemplateValidationAdoptionInputs, validateTemplateValidationExpectations },
		{ validateCapacityBindings },
		{ adoptTemplateValidationV2, parseAdoptedTemplateValidationV2 },
	] = await Promise.all([
		import("./networkpolicy-enforcement.mjs"),
		import("./prepare-template-preflight.ts"),
		loadAppSourceModule(app, "deploy/ack/template-validation.mjs",
			["assertTemplateCapacityReceipt", "readTemplateValidationAdoptionInputs", "validateTemplateValidationExpectations"],
			"PREVIEW_APP_SOURCE_UNSUPPORTED"),
		import("./workload-capacity.ts"),
		import(pathToFileURL(join(workspace, "packages/model-catalog/dist/index.mjs")).href),
	]);
	const claudePaseo = chart.values.claudePaseoCandidate;
	const stdio = chart.values.paseoStdioSelection;
	const singleValidator = claudePaseo || stdio ? await loadAppSourceModule(app, "deploy/ack/template-validation.mjs",
		["readSingleAgentTemplateValidationInput"], "PREVIEW_APP_SOURCE_UNSUPPORTED") : undefined;
	const compute = renderedCodexAcsPlacementV1(chart.manifest, namespace);
	const sessionRuntimePlacement = compute?.session === "acs" ? { compute: "acs" as const, architecture: "amd64" as const } : undefined;
	const policy = { ...capacity, ...(sessionRuntimePlacement ? { sessionRuntimePlacement } : {}) };
	const resourceHash = workloadResourceConfigurationHashV1(policy);
	const inputHash = preflightCapacityInputSha256(capacityBytes, compute);
	const all = ["codex", "claude", "opencode", "pi"] as const;
	const images = Object.fromEntries(all.map(id => [id, {
		repository: prefix + "/agent-runtime-" + id, digest: digests.get("agent-runtime-" + id)!,
	}])) as Parameters<typeof previewTemplateBindings>[0]["images"];
	const config = chart.values.values.configuration;
	const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
	const binding = previewTemplateBindings({
		api: decode(config.api!["configuration.mjs"]!), worker: decode(config.worker!["configuration.mjs"]!),
		images, settings: setting, compute, capacity,
	});
	const paseo = previewClaudePaseoBinding(binding, claudePaseo?.claudePaseo);
	const stdioBase = stdio && binding.find(row => row.id === stdio.target.templateId);
	assert(!stdio || (stdioBase && paseoStdioWriter && assertCandidateCurrent && !compute &&
		stdioBase.image.digest === stdio.target.imageDigest), failure);
	const stdioRow = stdioBase && { ...stdioBase, transport: "paseo-sdk-pod" };
	const jobImages: Record<string, { repository: string; digest: string }> = Object.fromEntries(binding.map(row => {
		const publishedCodex = row.id === "codex" && row.transport === undefined && capacity.codexSessionExecutor !== undefined;
		return [row.id, publishedCodex ? { ...row.image, repository: "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex" } : row.image];
	}));
	const imagesToMeasure = new Set(Object.values(jobImages).map(image => image.repository + "@" + image.digest));
	if (stdioRow) imagesToMeasure.add(stdioRow.image.repository + "@" + stdioRow.image.digest);
	verifyPreflightCaches(namespace, [...imagesToMeasure], chart.documents, kube, env.ACK_IMAGE_CACHE_REQUIRED === "true");
	const stage = mkdtempSync(join(work, "preview-template-preflight-"));
	const evidence = join(stage, "evidence");
	mkdirSync(evidence, { mode: 0o700 });
	// A cached validation cannot attest the first use after this pending render.
	const prior = initialRelay ? undefined : activeArchive(slot);
	if (installedWithdrawalArchive)
		assert(!claudePaseo && !stdio && prior?.encoded === installedWithdrawalArchive, failure);
	let reusable: ResultSnapshot | undefined;
	const expected = (record: typeof binding[number], directory: string) => {
		const id = record.id;
		return {
			templateId: id, driver: record.driver, imageDigest: record.image.digest,
			...(record.transport && { transport: record.transport }),
			configurationRevision: record.settings.configurationRevision, modelId: record.settings.modelId,
			validationFile: join(directory, "template-validation-" + id + ".candidate.json"),
			preflightFile: join(directory, "template-model-validation.receipt.json"),
		};
	};
	const approval = (templates: ReturnType<typeof expected>[]) => ({ schemaVersion: 1, sourceSha, minValidityMs: 300_000, templates });
	function profileFor(record: ReturnType<typeof expected>, bytes: Buffer) {
		return {
			schemaVersion: 1, imageDigest: record.imageDigest, resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: resourceHash, maximumConcurrentExecutions: 1, conformanceEvidenceHash: hash(bytes),
		};
	}
	function checkCapacity(record: typeof binding[number], profile: ReturnType<typeof profileFor>, bytes: Buffer) {
		const id = record.id;
		validateCapacityBindings([{ source: { kind: "standard", templateId: id } }],
			[{ templateId: id, imageDigest: record.image.digest, ...(record.transport && { transport: record.transport }) }],
			policy, [profile], new Map([[record.image.digest, bytes]]));
	}
	async function archive(snapshot: ResultSnapshot) {
		const files = Object.fromEntries(Object.entries(snapshot.files).filter(([key]) => !key.includes("claude-paseo") && !key.includes("paseo-stdio")));
		if (paseo && claudePaseo && singleValidator) Object.assign(files, await measurePaseo(paseo, "claude-paseo"));
		if (stdioRow && stdio && singleValidator) Object.assign(files, await measurePaseo(stdioRow, "paseo-stdio"));
		snapshot = { ...snapshot, files };
		check();
		restore(secrets, sourceSha, true, snapshot);
		return save(join(stage, "preflight-results"), pack(snapshot, []));
	}
	if (prior?.snapshot.source === sourceSha && prior.snapshot.capacity === inputHash && Boolean(prior.snapshot.codexOnly) === Boolean(compute)) {
		try {
			const snapshot = prior.snapshot;
			const read = (file: string) => Buffer.from(snapshot.files[file] ?? "", "base64");
			const expectations = approval(binding.map(row => {
				const record = expected(row, join(stage, "cached", row.id));
				const folder = "evidence/template-validation/" + row.id;
				save(record.validationFile, read(folder + "/candidate.json"));
				save(record.preflightFile, read(folder + "/preflight.json"));
				return record;
			}));
			if (!installedWithdrawalArchive)
				assert((await validateTemplateValidationExpectations(expectations, { acs: Boolean(compute) })).pass, failure);
			const adopted = await readTemplateValidationAdoptionInputs(expectations, context, false, Boolean(compute));
			const profiles = json(read("worker/execution-capacity-profiles.json")).profiles;
			for (const input of adopted) {
				const applied = json(read("api/template-validation-" + input.templateId + ".json"));
				const record = expected(binding.find(row => row.id === input.templateId)!, stage);
				const priorAdoptedAt = applied.adoption?.adoptedAt;
				if (installedWithdrawalArchive) {
					const accepted = parseAdoptedTemplateValidationV2(applied, context, Date.now());
					assert(isDeepStrictEqual(accepted.candidate, input.candidate) &&
						accepted.adoption.provenance.candidateFileSha256 === input.candidateFileSha256 &&
						accepted.adoption.provenance.preflightFileSha256 === input.preflightFileSha256, failure);
					assert(accepted.candidate.validUntil > accepted.adoption.adoptedAt + 60_000, failure);
				} else {
					assert(Number.isFinite(priorAdoptedAt) && JSON.stringify(adoptTemplateValidationV2({
						...input, context, adoptedAt: priorAdoptedAt,
					})) === JSON.stringify(applied), failure);
				}
				const matches = profiles.filter((profile: any) => profile.imageDigest === record.imageDigest && profile.resourceConfigurationHash === resourceHash &&
					profile.resourceProfileRef === policy.resourceProfileRef);
				assert(matches.length === 1 && /^[0-9a-f]{64}$/u.test(matches[0].conformanceEvidenceHash), failure);
				const profile = matches[0];
				const bytes = read("evidence/capacity/" + profile.conformanceEvidenceHash + ".json");
				if (compute) assertTemplateCapacityReceipt(json(bytes), json(read("evidence/template-validation/" + input.templateId + "/preflight.json")), record, sourceSha, compute.session);
				checkCapacity(binding.find(row => row.id === input.templateId)!, profile, bytes);
			}
			reusable = snapshot;
		} catch {
			// Expired, incomplete or stale evidence requires a fresh measurement for this exact installation.
		}
	}

	async function measure(rows: typeof binding, directory: string, checkTarget?: () => void, stdioJob = false) {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const grantFile = save(join(directory, "grant.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
		const initialBatch = initialRelay && { publicKey, jobs: new Map<string, object>() };
		const serviceFile = save(join(directory, "service-token"), randomBytes(32).toString("base64url"));
		try {
			const validator = initialBatch && (await import("./template-model-preflight.mjs")).validateTemplatePreflightJob;
			const jobs = rows.map(row => {
				const { id, driver, protocol, transport, settings } = row;
				const image = stdioJob ? row.image : jobImages[id]!;
				const bytes = encodedJson({
					schemaVersion: 1, scope: "isolated-template-real-model", kubeconfig: slot.kubeconfig, namespace, sourceCommit: sourceSha,
					templateId: id, driver, protocol, operatorApprovalRef: "agent-infra-" + selected + "-template-preflight-" + Date.now(),
					worktree: app, outputDirectory: join(directory, id + "-measure"),
					imageReference: image.repository + "@" + image.digest, imageDigest: image.digest, ...(transport && { transport }),
					...(sessionRuntimePlacement && { sessionRuntimePlacement }),
					...(stdioJob && stdio && { paseoStdioCandidate: {
						provider: stdio.target.provider, sourceCommit: sourceSha, validUntil: stdio.scope.validUntil,
						sha256: hash(encodedJson(stdio.target)),
					} }),
					modelId: settings.modelId, modelOptionId: settings.modelOptionId, reasoningLevel: settings.reasoningLevel,
					configurationRevision: settings.configurationRevision, runtimeConfigVersion: settings.runtimeConfigVersion,
					approvedRelayOrigin: setting.approvedRelayOrigin, grantPrivateKeyFile: grantFile, runtimeServiceTokenFile: serviceFile,
					relayKeyFile: join(secrets, "material/relay-key"), expectedResourceLimits: capacity.resources.limits,
					expectedNodePrefix: setting.expectedNodePrefix, expectedReply: setting.expectedReply, placement: setting.placement,
					imagePullSecret: image.repository.startsWith("ghcr.io/") ? undefined : lane.images.pullSecret,
					podReadyTimeoutSeconds: setting.podReadyTimeoutSeconds, resourceProfileRef: capacity.resourceProfileRef, resources: capacity.resources,
					storageSize: capacity.storageSize, storageClassName: capacity.storageClassName, modelEgress: capacity.modelEgress,
					dnsEgress: capacity.dnsEgress, allowedPodTopologyLabelValues: capacity.allowedPodTopologyLabelValues,
					codexSessionExecutor: capacity.codexSessionExecutor, workspaceSnapshotEgress: capacity.workspaceSnapshotEgress, validationContext: context,
				});
				if (initialBatch && validator) initialBatch.jobs.set(id, validator(json(bytes)));
				return save(join(directory, id + ".job.json"), bytes);
			});
			const list = save(join(directory, "jobs.json"), encodedJson({ schemaVersion: 1, jobs }));
			const manifest = save(join(directory, "templates.json"), encodedJson({ schemaVersion: 1, commitSha: sourceSha, platform: "linux/amd64",
				images: Object.fromEntries(rows.map(row => [row.id, stdioJob ? row.image : jobImages[row.id]])) }));
			const target = save(join(directory, "target.json"), encodedJson({ namespace, clusterUid: context.clusterUid, installationId: context.installationId }));
			const prepared = await prepareTemplatePreflight(list, manifest, evidence, app, sourceSha, slot.kubeconfig, namespace, target, undefined,
				chart.manifest, undefined, stdioJob && stdio ? { ...stdio.target, stdio: true } :
					checkTarget ? claudePaseo?.claudePaseo : undefined);
			return await measurePreparedPreviewJobs({
				prepared, stage: directory, workspace, env, log, attempts: checkTarget ? 1 : setting.attempts ?? 1,
				check: checkTarget ? () => { check(); checkTarget(); } : check,
				assertMaterialsCurrent, initialDeadline, initialRelay, initialBatch, sessionCompute: compute?.session,
			});
		} finally {
			rmSync(grantFile, { force: true });
			rmSync(serviceFile, { force: true });
		}
	}
	async function measurePaseo(row: typeof binding[number], kind: "claude-paseo" | "paseo-stdio") {
		assert(singleValidator && assertCandidateCurrent, failure);
		assertCandidateCurrent();
		const stdioJob = kind === "paseo-stdio";
		const scopedStage = join(stage, kind);
		const [{ directory }] = await measure([row], scopedStage, assertCandidateCurrent, stdioJob);
		const expectedReceipt = { ...expected(row, directory), ...(stdioJob && { paseoStdio: true }) };
		const record = await singleValidator.readSingleAgentTemplateValidationInput(approval([expectedReceipt]), row.id, context);
		const bytes = readFileSync(join(directory, "runtime-capacity.receipt.json"));
		assertTemplateCapacityReceipt(json(bytes), json(readFileSync(expectedReceipt.preflightFile)), expectedReceipt, sourceSha,
			undefined, stdioJob ? policy : undefined);
		const profile = profileFor(expectedReceipt, bytes);
		checkCapacity(row, profile, bytes);
		assertCandidateCurrent();
		const adoptedAt = Date.now();
		const { target, scope } = (() => {
			if (stdioJob) {
				assert(stdio && paseoStdioWriter, failure);
				return { scope: stdio.scope, target: { ...stdio.target, installedRun: Number(paseoStdioWriter.runId),
					installedAttempt: Number(paseoStdioWriter.attempt) } };
			}
			assert(claudePaseo, failure);
			const { claudePaseo: target, ...scope } = claudePaseo;
			return { target, scope };
		})();
		assert(scope.validUntil > adoptedAt && record.candidate.validUntil > adoptedAt + 60_000, failure);
		const projected = encodedJson({ schemaVersion: 1, target, scope, imageRepository: row.image.repository,
			validation: adoptTemplateValidationV2({ ...record, context, adoptedAt }),
			preflight: record.preflightBytes.toString("base64"), capacity: profile }).toString("base64");
		const file = stdioJob ? paseoStdioBindingFile : "claude-paseo-candidate-binding.json";
		return {
			["api/" + file]: projected, ["worker/" + file]: projected,
			["evidence/" + kind + "/candidate.json"]: record.candidateBytes.toString("base64"),
			["evidence/" + kind + "/preflight.json"]: record.preflightBytes.toString("base64"),
			["evidence/capacity/" + profile.conformanceEvidenceHash + ".json"]: bytes.toString("base64"),
		};
	}
	if (reusable) return archive(reusable);
	if (installedWithdrawalArchive) throw new Error(failure);
	const measurements = await measure(binding, stage);
	assert(measurements.length === binding.length, failure);
	const expectations = approval(measurements.map(item => expected(binding.find(row => row.id === item.job.templateId)!, item.directory)));
	assert((await validateTemplateValidationExpectations(expectations, { acs: Boolean(compute) })).pass, failure);
	const adopted = await readTemplateValidationAdoptionInputs(expectations, context, false, Boolean(compute));
	const current: ResultSnapshot = { source: sourceSha, capacity: inputHash, files: {}, ...(compute && { codexOnly: true }) };
	const evidenceFile = (name: string, bytes: Buffer) => { current.files[name] = bytes.toString("base64"); };
	const adoptedAt = Date.now();
	const profiles = adopted.map(input => {
		assert(input.candidate.validatedAt <= adoptedAt && input.candidate.validUntil > adoptedAt + 60_000, failure);
		const id = input.templateId;
		const measurement = measurements.find(item => item.job.templateId === id)!;
		const bytes = readFileSync(join(measurement.directory, "runtime-capacity.receipt.json"));
		const row = binding.find(row => row.id === id)!;
		const record = expected(row, measurement.directory);
		assertTemplateCapacityReceipt(json(bytes), json(readFileSync(record.preflightFile)), record, sourceSha, compute?.session);
		const profile = profileFor(record, bytes);
		checkCapacity(row, profile, bytes);
		evidenceFile("api/template-validation-" + id + ".json", encodedJson(adoptTemplateValidationV2({ ...input, context, adoptedAt })));
		evidenceFile("evidence/template-validation/" + id + "/candidate.json", input.candidateBytes);
		evidenceFile("evidence/template-validation/" + id + "/preflight.json", input.preflightBytes);
		evidenceFile("evidence/capacity/" + profile.conformanceEvidenceHash + ".json", bytes);
		return profile;
	});
	evidenceFile("worker/execution-capacity-profiles.json", encodedJson({ schemaVersion: 1, profiles }));
	return archive(current);
}

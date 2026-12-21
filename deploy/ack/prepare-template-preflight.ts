import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { renderedCodexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { privateBytes, privateJson } from "./private-input.ts";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { assertAcsTemplatePreflightJob, readTemplateServiceToken, validateTemplatePreflightJob } from "./template-model-preflight.mjs";

import { assertQualificationJob, type QualificationScope } from "./isolated-recovery-qualification.ts";

type NamedPaseoPreflight = { namespaceUid: string; imageDigest: string } & (
	| { stdio: true; templateId: "codex" | "claude" | "opencode" | "pi" }
	| { stdio?: never; templateId?: "claude" }
);

const cacheIdPattern = /^imc-[a-z0-9]+$/u;

export function cacheIdForTemplatePreflight(receipt: any, sourceSha: string, imageReference: string) {
	assert(receipt?.schemaVersion === 1 && receipt.kind === "ack-image-cache" && receipt.status === "ready" && receipt.sourceSha === sourceSha && receipt.platform === "linux/amd64", "PREFLIGHT_CACHE_SOURCE_MISMATCH");
	assert(Array.isArray(receipt.caches), "PREFLIGHT_CACHE_NOT_READY");
	const matches = receipt.caches.filter((cache: any) => Array.isArray(cache?.images) && cache.images.length === 1 && cache.images[0] === imageReference && cacheIdPattern.test(cache.id ?? ""));
	assert(matches.length === 1, "PREFLIGHT_CACHE_NOT_READY");
	return matches[0].id;
}

export async function prepareTemplatePreflight(listFile: string, manifestFile: string, evidenceDirectory: string, worktree: string, sourceSha: string, kubeconfig: string, namespace: string, bootstrapFile?: string, trial?: { trustedTrialTarget: string; qualification?: { scope: QualificationScope; beforeCredentialRead: (job: Record<string, any>) => void } }, renderedManifest?: string, cacheReceiptFile?: string, namedPaseo?: NamedPaseoPreflight) {
	assert(/^[a-f0-9]{40}$/u.test(sourceSha) && isAbsolute(worktree) && isAbsolute(evidenceDirectory) && isAbsolute(kubeconfig));
	assert([worktree, evidenceDirectory, kubeconfig].every((value) => !/[\r\n\0]/u.test(value)));
	const stat = await lstat(evidenceDirectory);
	assert(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0, "PREFLIGHT_OUTPUT_NOT_PRIVATE");
	const directory = await realpath(evidenceDirectory);
	let inGit = false;
	try { inGit = execFileSync("git", ["-C", directory, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() === "true"; } catch {}
	assert(!inGit, "PREFLIGHT_OUTPUT_INSIDE_WORKTREE");
	const list = await privateJson(listFile);
	const manifest = await privateJson(manifestFile);
	const bootstrap = bootstrapFile === undefined ? undefined : await privateJson(bootstrapFile);
	const trusted = trial && await privateJson(trial.trustedTrialTarget);
	const cacheReceipt = cacheReceiptFile === undefined ? undefined : await privateJson(cacheReceiptFile);
	const acs = renderedManifest === undefined ? undefined : renderedCodexAcsPlacementV1(renderedManifest, namespace);
	if (acs) assert(bootstrap && !trial, "PREFLIGHT_TARGET_INVALID");
	assert(!namedPaseo || (bootstrap && !trial && !acs), "PREFLIGHT_TARGET_INVALID");
	const count = trial || acs || namedPaseo ? 1 : 4;
	if (trial) assert(bootstrap && trusted && namespace === "ack-community-m1-4405", "PREFLIGHT_TARGET_INVALID");
	assert(list.schemaVersion === 1 && Array.isArray(list.jobs) && list.jobs.length === count && new Set(list.jobs).size === count);
	assert(manifest.schemaVersion === 1 && manifest.commitSha === sourceSha && manifest.platform === "linux/amd64");
	const seen = new Set();
	const jobs = [];
	const drivers = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" } as const;
	for (const file of list.jobs) {
		assert(typeof file === "string" && isAbsolute(file) && !/[\r\n\0]/u.test(file));
		const job = validateTemplatePreflightJob(await privateJson(file));
		assert(job.imageCacheId === undefined, "PREFLIGHT_CACHE_INPUT_INVALID");
		assert(job.retainedNativeEci === undefined, "PREFLIGHT_TEMPLATE_BINDING_INVALID");
		if (bootstrap !== undefined) {
			assert(job.validationContext && job.validationContext.sourceCommit === sourceSha &&
				job.validationContext.namespace === namespace && bootstrap.namespace === namespace &&
				job.validationContext.clusterUid === bootstrap.clusterUid && job.validationContext.installationId === bootstrap.installationId,
				"PREFLIGHT_TARGET_INVALID");
		}
		const image = manifest.images?.[job.templateId];
		if (acs) assertAcsTemplatePreflightJob(job, acs.session);
		assert(Boolean(job.paseoStdioCandidate) === Boolean(namedPaseo?.stdio), "PREFLIGHT_JOB_BINDING_INVALID");
		if (namedPaseo) assert(job.templateId === (namedPaseo.stdio ? namedPaseo.templateId : "claude") && job.transport === "paseo-sdk-pod" &&
			job.validationContext?.namespaceUid === namedPaseo.namespaceUid && job.imageDigest === namedPaseo.imageDigest,
			"PREFLIGHT_JOB_BINDING_INVALID");
		if (trial) {
			assert.deepEqual(job.validationContext, trusted, "PREFLIGHT_TARGET_INVALID");
			assert(job.templateId === "codex" && job.transport === "paseo-sdk-pod" &&
				job.codexSessionExecutor === undefined && !job.sessionRuntimePlacement && job.placement?.nodeSelector?.type === "virtual-kubelet" &&
				image?.repository === "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex", "PREFLIGHT_TRIAL_JOB_INVALID");
		}
		assert(!seen.has(job.templateId) && job.sourceCommit === sourceSha && job.kubeconfig === kubeconfig && job.namespace === namespace && image &&
			job.driver === drivers[job.templateId as keyof typeof drivers] && job.protocol === (job.templateId === "codex" ? "openai-responses-v1" : "anthropic-messages-v1") &&
			job.imageReference === `${image.repository}@${image.digest}` && job.imageDigest === image.digest, "PREFLIGHT_JOB_BINDING_INVALID");
		const isCodexTrial = trial !== undefined && job.templateId === "codex" && job.transport === "paseo-sdk-pod" && !job.sessionRuntimePlacement && job.placement?.nodeSelector?.type === "virtual-kubelet";
		const preparedJob = cacheReceipt === undefined || !isCodexTrial
			? job
			: { ...job, imageCacheId: cacheIdForTemplatePreflight(cacheReceipt, sourceSha, job.imageReference) };
		validateTemplatePreflightJob(preparedJob);
		if (trial?.qualification) {
			assertQualificationJob(trial.qualification.scope, preparedJob);
			trial.qualification.beforeCredentialRead(preparedJob);
		}
		await readTemplateServiceToken(preparedJob);
		for (const key of ["kubeconfig", "grantPrivateKeyFile", "relayKeyFile"])
			await privateBytes(job[key]);
		seen.add(job.templateId);
		jobs.push(preparedJob);
	}
	assert.equal(seen.size, count);
	for (const job of jobs) assert.deepEqual(job.validationContext, jobs[0].validationContext, "PREFLIGHT_TARGET_INVALID");
	const capacity = jobs.map((job) => job.resourceProfileRef === undefined ? null : ({
		resourceConfigurationHash: workloadResourceConfigurationHashV1({ ...job, resources: job.resources ?? { requests: { cpu: "100m", memory: "128Mi" }, limits: job.expectedResourceLimits } }),
		resources: job.resources ?? { requests: { cpu: "100m", memory: "128Mi" }, limits: job.expectedResourceLimits },
		placement: job.placement, expectedNodePrefix: job.expectedNodePrefix,
		storageSize: job.storageSize, storageClassName: job.storageClassName, modelEgress: job.modelEgress, dnsEgress: job.dnsEgress, allowedPodTopologyLabelValues: job.allowedPodTopologyLabelValues,
	}));
	for (const tuple of capacity) assert.deepEqual(tuple, capacity[0], "PREFLIGHT_CAPACITY_POLICY_DRIFT");
	const runDirectory = await mkdtemp(join(directory, "template-run-"));
	const files = [];
	for (const job of jobs) {
		const file = join(runDirectory, `${job.templateId}.job.json`);
		await writeFile(file, `${JSON.stringify({ ...job, worktree, outputDirectory: join(runDirectory, job.templateId) }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		files.push(file);
	}
	return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [list, manifest, evidence, worktree, bootstrap, scope, ...extra] = process.argv.slice(2);
		assert((scope === undefined || scope === "--codex-trial") && extra.length === 0);
		const trustedTrialTarget = process.env.ACK_TRUSTED_TRIAL_TARGET_FILE;
		assert(!scope || trustedTrialTarget, "PREFLIGHT_TARGET_INVALID");
		const { ACK_SOURCE_SHA: source, ACK_KUBECONFIG: kubeconfig, ACK_NAMESPACE: namespace } = process.env;
		assert(source && kubeconfig && namespace);
		const rendered = process.env.ACK_RENDERED_MANIFEST_FILE;
		const cacheReceipt = process.env.ACK_TEMPLATE_PREFLIGHT_CACHE_RECEIPT;
		const files = await prepareTemplatePreflight(list, manifest, evidence, worktree, source, kubeconfig, namespace, bootstrap, scope ? { trustedTrialTarget: trustedTrialTarget! } : undefined, rendered ? await readFile(rendered, "utf8") : undefined, cacheReceipt || undefined);
		// Private job paths are consumed by the shell via a mode-0600 list file.
		process.stdout.write(`${files.join("\n")}\n`);
	} catch {
		process.stderr.write("ACK_PREFLIGHT_PREPARATION_FAILED\n");
		process.exitCode = 1;
	}
}

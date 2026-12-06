import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAllDocuments } from "yaml";
import {
	candidateReceiptName,
	readRecoveryCandidate,
	recoveryNamespace,
	recoveryPublication,
} from "./isolated-recovery-candidate.ts";
import { privateJson } from "./private-input.ts";
import { renderedPolicy, type PublicationPlanItem } from "./template-publication-deploy.ts";
import { templateValidationContextV1Schema } from "../../packages/model-catalog/dist/index.mjs";

type Kubectl = (args: string[], input?: string) => string;

/** The reviewed operator supply binds the executable separately from either image publication. */
export function assertRecoveryExecutorSource(approved: string, env = process.env) {
	const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args],
		{ cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const observed = git("rev-parse", "HEAD");
	assert(/^[a-f0-9]{40}$/u.test(approved) && approved === observed &&
		env.ACK_4405_EXECUTOR_SOURCE === approved && git("status", "--porcelain", "--untracked-files=all") === "",
		"RUNTIME_INPUT_RECOVERY_EXECUTOR_SOURCE_INVALID");
	try { git("merge-base", "--is-ancestor", observed, "refs/remotes/origin/main"); }
	catch { throw new Error("RUNTIME_INPUT_RECOVERY_EXECUTOR_SOURCE_INVALID"); }
}

/** Use the catalog controller's mounted, deployment-bound publication identity. */
export async function runRecoveryCatalogPhase({
	phase, run, manifest, candidateSource, operation, publicationFile, targetFile, templateImages,
	assertExecutor = assertRecoveryExecutorSource, readCandidate,
}: {
	phase: "check" | "activate" | "status";
	run: Kubectl;
	manifest: string;
	candidateSource: string;
	operation: string;
	publicationFile: string;
	targetFile: string;
	templateImages: string;
	assertExecutor?: (approved: string) => void;
	readCandidate?: Parameters<typeof readRecoveryCandidate>[0];
}) {
	assert(candidateSource === recoveryPublication.source);
	const target = templateValidationContextV1Schema.parse(await privateJson(targetFile));
	assert(target.sourceCommit === candidateSource && target.namespace === recoveryNamespace);
	const get = (...args: string[]) => JSON.parse(run(["-n", recoveryNamespace, "get", ...args, "-o", "json"]));
	const installed = get("namespace", recoveryNamespace);
	assert(installed.metadata.uid === target.namespaceUid && !installed.metadata.deletionTimestamp &&
		installed.metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === target.installationId &&
		get("namespace", "kube-system").metadata.uid === target.clusterUid);
	const approval = await privateJson(publicationFile);
	assertExecutor(approval.executorSource);
	const images = await privateJson(templateImages);
	const image = images.images?.codex;
	assert(images.schemaVersion === 1 && images.commitSha === candidateSource && images.platform === "linux/amd64" &&
		image.repository === "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex" &&
		/^sha256:[a-f0-9]{64}$/u.test(image.digest));
	const policy = renderedPolicy(manifest);
	assert(approval.schemaVersion === 1 && approval.operation === operation && approval.installationId === target.installationId &&
		approval.namespaceUid === target.namespaceUid && approval.sourceCommit === candidateSource &&
		approval.targetImageDigest === image.digest && policy.enabled && policy.origin &&
		Object.keys(policy.publicationIds ?? {}).length === 1 && policy.publicationIds?.codex === approval.publicationId &&
		/^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,128}$/u.test(approval.publicationId) &&
		(approval.previousPublicationId === undefined || (
			/^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,128}$/u.test(approval.previousPublicationId) &&
			approval.previousPublicationId !== approval.publicationId)));
	const deployments = parseAllDocuments(manifest).map(document => document.toJSON());
	const worker = deployments.find(d => d?.kind === "Deployment" && d.metadata?.name === "agent-infra-worker");
	const currentCodex = worker?.spec.template.spec.containers.find((c: any) => c.name === "platform-worker")
		?.env?.filter((entry: any) => entry.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE");
	assert(currentCodex?.length === 1 && currentCodex[0].value === `${image.repository}@${image.digest}` && !currentCodex[0].valueFrom);
	const publication: PublicationPlanItem = {
		templateId: "codex", publicationId: approval.publicationId, imageDigest: image.digest,
		catalogRevision: approval.catalogRevision, deploymentRef: target.installationId, origin: policy.origin,
		validationRef: approval.validationRef,
		change: true, expectedPreviousPublicationId: approval.previousPublicationId ?? (approval.validationRef ? null : undefined),
	};
	assert(typeof publication.catalogRevision === "string" && publication.catalogRevision.length > 0);
	if (publication.validationRef !== undefined) assert(/^template-[a-f0-9]{64}$/u.test(publication.validationRef));
	const privateDirectory = phase === "status" ? undefined : await mkdtemp(join(tmpdir(), "ack-4405-catalog-"));
	try {
		if (privateDirectory) {
			const candidate = await readRecoveryCandidate(
				readCandidate ?? (() => get("secret", candidateReceiptName)), target, operation, image.digest, privateDirectory,
			);
			assert(candidate.expected.templates[0]?.configurationRevision === publication.catalogRevision);
			candidate.assertCurrent();
		}
		const api = get("deployment", "agent-infra-api");
		assert(api.metadata.namespace === recoveryNamespace &&
			api.metadata.annotations?.["meta.helm.sh/release-name"] === "ack4519-d215" &&
			api.metadata.annotations?.["meta.helm.sh/release-namespace"] === recoveryNamespace);
		const serving = api.spec?.template?.spec?.containers?.find((c: any) => c.name === "platform-api");
		if (!serving?.volumeMounts?.some((mount: any) => mount.name === "template-publication" &&
			mount.mountPath === "/var/run/agent-infra/template-publication" && mount.readOnly))
			throw new Error("RUNTIME_INPUT_RECOVERY_CATALOG_CHANNEL_UNAVAILABLE");
		if (phase === "activate") {
			const annotation = api.metadata.annotations?.["agent-infra.agora.io/template-publication-config"];
			assert(typeof annotation === "string");
			const livePolicy = JSON.parse(Buffer.from(annotation, "base64").toString("utf8"));
			assert(livePolicy.enabled && livePolicy.origin === publication.origin &&
				livePolicy.publicationIds?.codex === publication.publicationId);
		}
		const tool = await readFile(new URL("./template-publication-deploy.ts", import.meta.url), "utf8");
		if (phase !== "status") readCandidate?.();
		let response;
		try {
			response = JSON.parse(run(["-n", recoveryNamespace, "exec", "-i", "deployment/agent-infra-api",
				"-c", "platform-api", "--", "node", "--input-type=module-typescript", "-", phase,
				JSON.stringify([publication])], tool));
		} catch {
			throw new Error(phase === "check"
				? "RUNTIME_INPUT_RECOVERY_CATALOG_NOT_PREPARED"
				: "RUNTIME_INPUT_RECOVERY_CATALOG_UNCONFIRMED");
		}
		assert(Array.isArray(response) && response.length === 1 && response[0].publicationId === publication.publicationId &&
			(phase !== "check" || response[0].status === "prepared") &&
			(phase !== "activate" || ["active", "partial", "completed"].includes(response[0].status)));
		return { kind: "ack-4405-recovery-catalog", phase, publicationId: publication.publicationId,
			status: response[0].status, businessVerified: false };
	} finally {
		if (privateDirectory) await rm(privateDirectory, { recursive: true, force: true });
	}
}

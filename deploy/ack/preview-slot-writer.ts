import assert from "node:assert/strict";
import { previewPaseoStdioBindingFromArchive } from "./preflight-results.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	parsePreviewCandidateAdoptionReceiptV1,
	previewCandidateAdoptionReceiptKey,
	type PreviewCandidateAdoptionReceiptV1,
} from "../../packages/model-catalog/src/preview-candidate-adoption.ts";
import { previousPreviewCandidateWithdrawal, parsePreviewCandidatePlan, previewCandidatePlanKey, previewPreviousAdoptionKey, previewCandidateReleaseCoordinator } from "./preview-candidate-adoption.ts";
import type { BrowserSiteEvidence } from "./preview-browser-acceptance-evidence.ts";
import { previewRecoveryTarget } from "./preview-recovery-input.ts";
import { matchesInstalledPreviewSlot, previewNamespace, previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { previewRun, previewSource } from "./preview-status.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
export const previewDeploymentPrincipal = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:preview";
type Execute = (tool: string, args: string[]) => string;

function execute(tool: string, args: string[]): string {
	const result = spawnSync(tool, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
	if (result.status !== 0) throw new Error("PREVIEW_STATE_UNAVAILABLE");
	return result.stdout;
}

// The initial writer rechecks the window after the marker and namespace
// reads, immediately before transmission. Reconcile uses the normal executor.
export function initialSlotWriter(check: () => void, run: Execute = execute): Execute {
	return (tool, args) => {
		if (tool === "kubectl" && args[2] !== "get") check();
		return run(tool, args);
	};
}

export function hostedWriter(env: NodeJS.ProcessEnv) {
	if (env.GITHUB_WORKFLOW_REF !== repository + "/" + workflow + "@refs/heads/main" ||
		env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== "refs/heads/main" ||
		env.GITHUB_REF_PROTECTED !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch")
		throw new Error("PREVIEW_WRITER_UNTRUSTED");
	return previewRun(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
}

export function readPreviewAttempt(runId: string, attempt: string, run: Execute = execute) {
	previewRun(runId, attempt);
	return JSON.parse(run("gh", ["api", "--hostname", "github.com", "repos/" + repository + "/actions/runs/" + runId + "/attempts/" + attempt]));
}

export function completedAttempt(runId: string, attempt: string, run: Execute = execute, selected?: PreviewSlot, successfulDeploy = false, includePreparation = false, command?: "sample-browser-source"): boolean {
	return isCompletedPreviewAttempt(readPreviewAttempt(runId, attempt, run), runId, attempt, selected, successfulDeploy, includePreparation, command);
}

export function isCompletedPreviewAttempt(current: any, runId: string, attempt: string, selected?: PreviewSlot,
	successfulDeploy = false, includePreparation = false, command?: "sample-browser-source") {
	return current.status === "completed" && String(current.id) === runId && String(current.run_attempt) === attempt &&
		current.repository?.full_name === repository && current.head_repository?.full_name === repository &&
		[workflow, workflow + "@main", workflow + "@refs/heads/main"].includes(current.path) &&
		current.event === "workflow_dispatch" && current.head_branch === "main" &&
		(command ? current.display_title === `deploy-preview | ${selected} | ${command}`
			: successfulDeploy
			? current.conclusion === "success" && current.display_title === `deploy-preview | ${selected} | deploy`
			: !selected || ["deploy", "destroy", ...(includePreparation ? ["prepare-namespace"] : [])].some(command => current.display_title === `deploy-preview | ${selected} | ${command}`));
}

function withPrivateJson<T>(value: unknown, use: (path: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "preview-slot-patch-"));
	try {
		const path = join(dir, "object.json");
		writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
		return use(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function updateSlot(phase: string, namespace: string, release: string, env: NodeJS.ProcessEnv, run: Execute = execute, expectedVersion?: string, verifiedRevision?: number, browserSite?: BrowserSiteEvidence, candidate?: Omit<PreviewCandidateAdoptionReceiptV1, "markerUid">) {
	const writer = hostedWriter(env);
	const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
	const selected = previewSlot(inputs?.slot);
	const configurationVersion = selected === "p3" && env.PREVIEW_CONFIGURATION_VERSION ? env.PREVIEW_CONFIGURATION_VERSION : undefined;
	if (configurationVersion && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(configurationVersion)) throw new Error("PREVIEW_CONFIGURATION_INVALID");
	if (namespace !== previewNamespace(selected) || release !== "agent-infra" || !env.AGENT_INFRA_KUBECONFIG)
		throw new Error("PREVIEW_TARGET_INVALID");
	if (phase === "bootstrap-owner") return writer.runId + "/" + writer.attempt;
	if (phase === "values") {
		const { source } = JSON.parse(readFileSync(env.AGENT_INFRA_RELEASE_FILE ?? "", "utf8"));
		if (source?.repository !== repository || source.branch !== inputs?.branch || source.sha !== inputs?.source_sha ||
			!matchesInstalledPreviewSlot(source.previewSlot, selected))
			throw new Error("PREVIEW_SOURCE_INVALID");
		return { previewSlot: { ...previewSource(source.branch, source.sha), ...writer,
			...(selected === "p1" ? {} : { slot: selected }) } };
	}
	if (!["changing", "destroying", "helm-start", "reconcile", "destroy-receipt", "record-destroy", "withdrawal-resume", "withdrawal-prepare", "withdrawal-exit", "withdrawal-targets", "adoption-resume", "adoption-open"].includes(phase)) throw new Error("PREVIEW_PHASE_INVALID");
	const client = (tool: string, args: string[]) => run(tool, ["--kubeconfig", env.AGENT_INFRA_KUBECONFIG!, ...args]);
	const target = ["secret", "preview-slot-status", "-n", namespace];
	const expectedUid = env.AGENT_INFRA_PREVIEW_NAMESPACE_UID;
	function destroyReceipt(record: boolean, fresh = false): string {
		const control = "agent-infra-preview-control";
		const name = selected + "-certificate-backup";
		const annotation = `agent-infra.agora.io/${selected}-destroy-uid`;
		const read = () => {
			const object = JSON.parse(client("kubectl", ["get", "secret", name, "-n", control, "-o", "json"]));
			const meta = object.metadata;
			if (!expectedUid || object.kind !== "Secret" || object.type !== "Opaque" || meta?.name !== name || meta.namespace !== control ||
				!meta.uid || !meta.resourceVersion || meta.deletionTimestamp || meta.annotations?.["agent-infra.agora.io/certificate-backup"] !== selected) throw new Error();
			return object;
		};
		const backup = read();
		const stateAnnotation = `agent-infra.agora.io/${selected}-destroy-certificate`;
		const digestAnnotation = `agent-infra.agora.io/${selected}-destroy-certificate-sha256`;
		const encoded = backup.data?.["certificate.json"] ?? "";
		const digest = createHash("sha256").update(encoded).digest("hex");
		if (!record) return backup.metadata.annotations[annotation] === expectedUid &&
			backup.metadata.annotations[digestAnnotation] === digest && ["saved", "never-issued"].includes(backup.metadata.annotations[stateAnnotation]) &&
			Object.keys(backup.data ?? {}).every(key => key === "certificate.json") ? "yes" : "no";
		if (Object.keys(backup.data ?? {}).some(key => key !== "certificate.json")) throw new Error();
		const archived = encoded ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) : undefined;
		const bound = (state: string) => state === "saved" ? !!archived && archived.sourceNamespaceUid === expectedUid :
			state === "never-issued" && (!archived || (typeof archived.sourceNamespaceUid === "string" && archived.sourceNamespaceUid !== expectedUid));
		// The certificate executor validated both Secrets under this destroy lock. Reuse only that exact backup version.
		const evidence = JSON.parse(readFileSync(env.AGENT_INFRA_PREVIEW_CERTIFICATE_RECEIPT ?? "", "utf8"));
		if (evidence.sourceNamespaceUid !== expectedUid || evidence.uid !== backup.metadata.uid || evidence.resourceVersion !== backup.metadata.resourceVersion ||
			!bound(evidence.state) || (evidence.state === "never-issued" && !fresh)) throw new Error();
		backup.metadata.annotations[stateAnnotation] = evidence.state;
		backup.metadata.annotations[digestAnnotation] = digest;
		backup.metadata.annotations[annotation] = expectedUid;
		withPrivateJson(backup, path => client("kubectl", ["replace", "-f", path, "-o", "name"]));
		const saved = read();
		if (saved.metadata.uid !== backup.metadata.uid || saved.metadata.annotations[annotation] !== expectedUid || saved.metadata.annotations[stateAnnotation] !== evidence.state || saved.metadata.annotations[digestAnnotation] !== digest || saved.data?.["certificate.json"] !== backup.data?.["certificate.json"]) throw new Error();
		return "yes";
	}
	try {
		if (phase === "destroy-receipt") return destroyReceipt(false);
		const marker = JSON.parse(client("kubectl", ["get", ...target, "-o", "json"]));
		const version = marker.metadata?.resourceVersion;
		const uid = marker.metadata?.uid;
		if (!version || !uid || marker.metadata.name !== "preview-slot-status" || marker.metadata.namespace !== namespace) throw new Error();
		// Read the namespace after the marker. A later recreation cannot match this marker's UID and resourceVersion.
		const slot = JSON.parse(client("kubectl", ["get", "namespace", namespace, "-o", "json"])).metadata;
		if (!slot?.uid || slot.name !== namespace || slot.deletionTimestamp ||
			slot.uid !== expectedUid || slot.labels?.["agent-infra.agora.io/environment"] !== selected) throw new Error();
		if (slot.labels["agent-infra.agora.io/preview-status"] !== "ready" &&
			!(["destroying", "record-destroy"].includes(phase) && slot.labels["agent-infra.agora.io/preview-status"] === "initializing")) throw new Error();
		const field = (key: string) => Buffer.from(marker.data?.[key] ?? "", "base64").toString("utf8");
		if (!matchesInstalledPreviewSlot(field("slot") || undefined, selected) ||
			((selected !== "p1" || field("namespaceUid")) && field("namespaceUid") !== expectedUid)) throw new Error();
		const state = field("state");
		const storedPlan = field(previewCandidatePlanKey);
		if (phase === "adoption-open") {
			const raw = field(previewCandidateAdoptionReceiptKey);
			const receipt = parsePreviewCandidateAdoptionReceiptV1(JSON.parse(raw));
			if (state !== "deployed" || receipt.validUntil <= Date.now() ||
				version !== expectedVersion || verifiedRevision !== receipt.revision || !candidate ||
				!isDeepStrictEqual(receipt, parsePreviewCandidateAdoptionReceiptV1({ ...candidate, markerUid: uid })) ||
				(receipt.verified.runId !== writer.runId || receipt.verified.attempt !== writer.attempt) &&
				!completedAttempt(receipt.verified.runId, receipt.verified.attempt, run, selected))
				throw new Error();
			previewCandidateReleaseCoordinator(namespace, expectedUid!, args => client("kubectl", args), withPrivateJson).open(receipt);
			return;
		}
		const pendingWithdrawal = field("claudePaseoWithdrawal");
		const withdrawal = pendingWithdrawal ? JSON.parse(pendingWithdrawal) : undefined;
		if (withdrawal && !["withdrawal-resume", "withdrawal-prepare", "withdrawal-exit", "withdrawal-targets", "reconcile"].includes(phase))
			throw new Error();
		if (phase === "withdrawal-resume" && (!withdrawal || expectedVersion || state !== "changing" ||
			(withdrawal.scope?.paseoStdio ?? withdrawal.scope?.claudePaseo)?.namespaceUid !== expectedUid ||
			withdrawal.target?.branch !== inputs?.branch || withdrawal.target?.sourceSha !== inputs?.source_sha)) throw new Error();
		if (phase === "changing" && inputs?.recovery_target) {
			const recovery = previewRecoveryTarget(inputs);
			if (!recovery || recovery.namespaceUid !== expectedUid || recovery.markerUid !== uid ||
				recovery.resourceVersion !== version || state !== "changing" || field("freshDestroy") !== "false") throw new Error();
		}
		if (expectedVersion !== undefined) {
			if (!["helm-start", "reconcile", "record-destroy", "withdrawal-prepare", "withdrawal-exit", "withdrawal-targets"].includes(phase) || state !== "changing" || version !== expectedVersion ||
				field("runId") !== writer.runId || field("attempt") !== writer.attempt) throw new Error();
		} else if (state === "changing") {
			if (field("intent") === "destroy" && phase !== "destroying") throw new Error();
			// A crash can leave the marker changing while Helm still reports the previous successful revision.
			// Only a terminal GitHub attempt establishes that its writer has stopped.
			const previous = previewRun(field("runId"), field("attempt"));
			if (!completedAttempt(previous.runId, previous.attempt, run, selected)) throw new Error();
		} else if (state !== "initializing" && state !== "deployed") {
			throw new Error();
		}
		const previousAdoption = state === "deployed"
			? field(previewCandidateAdoptionReceiptKey)
			: field(previewPreviousAdoptionKey);
		const previousDeployment = state === "deployed" ? JSON.stringify({
			...previewSource(field("branch"), field("sourceSha")),
			...previewRun(field("installedRunId") || field("runId"), field("installedAttempt") || field("attempt")),
			...(field("installedRunId") ? { verification: previewRun(field("runId"), field("attempt")) } : {}),
			...(field("plannedRunId") ? { plan: previewRun(field("plannedRunId"), field("plannedAttempt")) } : {}),
			revision: Number(field("revision")),
		}) : field("previousDeployment");
		const siteExpected = Boolean(marker.data?.browserSite) || field("browserSiteExpected") === "true" ||
			env.AGENT_INFRA_PREVIEW_BROWSER_SITE_EXPECTED === "true";
		const inventory = Object.fromEntries(["plannedObjects", "inventoryComplete"].filter(key => marker.data?.[key]).map(key => [key, field(key)]));
		function patch(stringData: Record<string, string>) {
			return withPrivateJson({ metadata: { uid, resourceVersion: version }, data: null, stringData: { ...inventory,
				...(configurationVersion ? { configurationVersion } : {}),
				...(stringData.state === "changing" && storedPlan ? { [previewCandidatePlanKey]: storedPlan } : {}),
				...(stringData.state === "changing" && pendingWithdrawal ? { claudePaseoWithdrawal: pendingWithdrawal } : {}),
				...stringData,
				...(stringData.state === "changing" && previousDeployment ? { previousDeployment } : {}),
				...(stringData.state === "changing" && previousAdoption ? { [previewPreviousAdoptionKey]: previousAdoption } : {}),
				...(stringData.state === "changing" && siteExpected ? { browserSiteExpected: "true" } : {}),
				...((selected !== "p1" || field("namespaceUid")) ? { slot: selected, namespaceUid: expectedUid! } : {}) } },
				path => client("kubectl", ["patch", ...target, "--type=merge", "--patch-file", path, "-o", "jsonpath={.metadata.resourceVersion}"]).trim());
		}
		if (phase === "adoption-resume") {
			const plan = parsePreviewCandidatePlan(env.AGENT_INFRA_PREVIEW_CANDIDATE_PLAN ?? "");
			if (expectedVersion || state !== "changing" ||
				env.AGENT_INFRA_PREVIEW_ADOPTION_MARKER_UID !== uid || env.AGENT_INFRA_PREVIEW_ADOPTION_MARKER_VERSION !== version ||
				!isDeepStrictEqual(plan, parsePreviewCandidatePlan(storedPlan)) ||
				plan.slot !== selected || plan.namespaceUid !== expectedUid ||
				plan.source !== inputs?.source_sha || plan.validUntil <= Date.now()) throw new Error();
			if (env.AGENT_INFRA_PREVIEW_CANDIDATE_RESUME_INSTALL === "true") {
				const installation = plan.installation;
				const rows: { revision: number; status: string }[] = JSON.parse(client("helm", ["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
				if (!installation || rows.filter(row => row.status === "deployed").length !== 1 ||
					!rows.some(row => row.status === "deployed" && row.revision === installation.priorRevision) ||
					rows.some(row => !Number.isSafeInteger(row.revision) || row.revision > installation.priorRevision)) throw new Error();
				const replacement = env.AGENT_INFRA_PREVIEW_CANDIDATE_REMEASURED_PLAN;
				if (replacement) {
					const next = parsePreviewCandidatePlan(replacement);
					assert(plan.slot === "p3" && next.slot === plan.slot && next.installation &&
						next.installation.priorRevision === installation.priorRevision &&
						isDeepStrictEqual(next.installation.writer, writer) && isDeepStrictEqual(next.plan, writer) &&
						next.source === plan.source && next.namespaceUid === plan.namespaceUid &&
						next.installationId === plan.installationId && next.validUntil === plan.validUntil &&
						previewPaseoStdioBindingFromArchive(installation.archive) &&
						previewPaseoStdioBindingFromArchive(next.installation.archive));
					return patch({ state: "changing", ...writer, freshDestroy: "false", [previewCandidatePlanKey]: replacement });
				}
				return patch({ state: "changing", ...writer, freshDestroy: "false",
					[previewCandidatePlanKey]: JSON.stringify({ ...plan, installation: { ...installation, writer } }) });
			}
			return patch({ state: "changing", ...writer, freshDestroy: "false" });
		}
		if (phase === "withdrawal-resume") {
			if (!isDeepStrictEqual(JSON.parse(env.AGENT_INFRA_PREVIEW_WITHDRAWAL ?? ""), withdrawal)) throw new Error();
			return patch({ state: "changing", ...writer, freshDestroy: "false" });
		}
		if (phase === "withdrawal-prepare") {
			const next = JSON.parse(env.AGENT_INFRA_PREVIEW_WITHDRAWAL ?? "");
			if (!expectedVersion || !withdrawal || withdrawal.hostSet ||
				!isDeepStrictEqual(next.installationWriter, writer) ||
				next.exit || next.hostSet || next.deploymentUid !== withdrawal.deploymentUid ||
				!isDeepStrictEqual(next.target, withdrawal.target) || !isDeepStrictEqual(next.scope, withdrawal.scope) ||
				!isDeepStrictEqual(next.writer, withdrawal.writer) || next.archive !== withdrawal.archive ||
				next.manifestSha256 !== withdrawal.manifestSha256 || next.revision !== next.priorRevision + 1 ||
				![withdrawal.priorRevision, withdrawal.revision + 1].includes(next.priorRevision))
				throw new Error();
			return patch({ state: "changing", ...writer, freshDestroy: "false", claudePaseoWithdrawal: JSON.stringify(next) });
		}
		if (phase === "withdrawal-exit") {
			const exit = env.AGENT_INFRA_PREVIEW_WITHDRAWAL_EXIT;
			if (!expectedVersion || !withdrawal || withdrawal.exit || !exit || !Number.isFinite(Date.parse(exit))) throw new Error();
			return patch({ state: "changing", ...writer, freshDestroy: "false",
				claudePaseoWithdrawal: JSON.stringify({ ...withdrawal, exit }) });
		}
		if (phase === "withdrawal-targets") {
			const hostSet = env.AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS;
			if (!expectedVersion || !withdrawal?.exit || withdrawal.hostSet || !hostSet ||
				!/^[a-f0-9]{64}$/u.test(hostSet)) throw new Error();
			return patch({ state: "changing", ...writer, freshDestroy: "false",
				claudePaseoWithdrawal: JSON.stringify({ ...withdrawal, hostSet }) });
		}
		if (phase === "record-destroy") {
			if (!expectedVersion || field("intent") !== "destroy") throw new Error();
			let unused = field("freshDestroy") === "true";
			if (!unused && env.AGENT_INFRA_PREVIEW_DATABASE_ONLY === "true") {
				// An initial database-only revision has no Certificate. Any other Helm history requires a saved certificate.
				const rows = JSON.parse(client("helm", ["history", release, "-n", namespace, "--max", "2", "-o", "json"]));
				if (rows.length === 1 && rows[0].revision === 1) {
					const values = JSON.parse(client("helm", ["get", "values", release, "-n", namespace, "--revision", "1", "-o", "json"]));
					unused = values?.bootstrap?.databaseOnly === true;
				}
			}
			return destroyReceipt(true, unused);
		}
		if (phase === "helm-start") {
			if (!expectedVersion) throw new Error();
			const next = readFileSync(env.AGENT_INFRA_PREVIEW_OBJECTS ?? "", "utf8");
			const names = [...new Set((field("plannedObjects") + "\n" + next).split("\n").filter(Boolean))].sort();
			const first = env.AGENT_INFRA_PREVIEW_FIRST_INSTALL;
			if (!["true", "false"].includes(first ?? "")) throw new Error();
			const request = env.AGENT_INFRA_PREVIEW_WITHDRAWAL;
			if (request) {
				const next = JSON.parse(request);
				if ((next.scope?.paseoStdio ?? next.scope?.claudePaseo)?.namespaceUid !== expectedUid || !isDeepStrictEqual(next.writer, writer) ||
					next.target?.branch !== inputs?.branch || next.target?.sourceSha !== inputs?.source_sha) throw new Error();
			}
			const rawPlan = env.AGENT_INFRA_PREVIEW_CANDIDATE_PLAN;
			if (rawPlan) {
				const plan = parsePreviewCandidatePlan(rawPlan);
				if (request || storedPlan || plan.namespaceUid !== expectedUid || plan.slot !== selected ||
					plan.source !== inputs?.source_sha || !isDeepStrictEqual(plan.plan, writer) ||
					(plan.installation && !isDeepStrictEqual(plan.installation.writer, writer)) ||
					plan.validUntil <= Date.now()) throw new Error();
			}
			return patch({ state: "changing", ...writer, ...(request ? { claudePaseoWithdrawal: request } : {}),
				...(rawPlan ? { [previewCandidatePlanKey]: rawPlan } : {}),
				plannedObjects: names.join("\n"), freshDestroy: String(first === "true" && field("freshDestroy") === "true") });
		}
		if (phase === "changing" || phase === "destroying") {
			const adoptionUid = env.AGENT_INFRA_PREVIEW_ADOPTION_MARKER_UID;
			const adoptionVersion = env.AGENT_INFRA_PREVIEW_ADOPTION_MARKER_VERSION;
			if (adoptionUid || adoptionVersion) {
				if (phase !== "changing" || adoptionUid !== uid || adoptionVersion !== version) throw new Error();
				if (state === "changing") {
					const previous = previousPreviewCandidateWithdrawal(marker, namespace, expectedUid!, args => client("kubectl", args));
					if (!previous || previous.branch !== inputs?.branch) throw new Error();
				} else if (state !== "deployed" || !field(previewCandidateAdoptionReceiptKey)) throw new Error();
			}
			if (field(previewCandidateAdoptionReceiptKey))
				previewCandidateReleaseCoordinator(namespace, expectedUid!, args => client("kubectl", args), withPrivateJson).close(marker);
			return patch({ state: "changing", ...writer, ...(phase === "destroying" ? { intent: "destroy" } : {}), freshDestroy: String(field("freshDestroy") === "true") });
		}

		if (withdrawal && verifiedRevision === undefined) return;
		const history: {revision: number; status: string}[] = JSON.parse(client("helm", ["history", release, "-n", namespace, "--max", "10", "-o", "json"]));
		const deployed = history.filter(row => row.status === "deployed");
		if (deployed.length !== 1) {
			if (expectedVersion && history.length && field("freshDestroy") === "true")
				patch({ state: "changing", ...writer, freshDestroy: "false" });
			throw new Error();
		}
		const revision = deployed[0]!.revision;
		// A timed-out Helm rollback can leave newer workloads behind even when an older revision still says deployed.
		if (!Number.isSafeInteger(revision) || revision < 1 ||
			history.some(row => !Number.isSafeInteger(row.revision) || row.revision > revision)) throw new Error();
		const valuesAt = (rev: number) => JSON.parse(client("helm", ["get", "values", release, "-n", namespace, "--revision", String(rev), "-o", "json"]));
		const values = valuesAt(revision);
		if (values?.bootstrap?.databaseOnly === true) throw new Error();
		const origin = values.previewSlot;
		if (!matchesInstalledPreviewSlot(origin?.slot, selected)) throw new Error();
		const source = previewSource(origin?.branch, origin?.sourceSha);
		const installedWriter = previewRun(origin.runId, origin.attempt);
		let verifiedWriter = withdrawal ? writer : undefined;
		let plannedWriter = withdrawal ? previewRun(withdrawal.writer.runId, withdrawal.writer.attempt) : undefined;
		if (verifiedRevision !== undefined) {
			if (withdrawal && (withdrawal.revision !== verifiedRevision || !withdrawal.exit || !withdrawal.hostSet ||
				env.AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS !== withdrawal.hostSet)) throw new Error();
			const adoptionPlan = storedPlan ? parsePreviewCandidatePlan(storedPlan) : undefined;
			if (adoptionPlan && !candidate) throw new Error();
			if (!expectedVersion || revision !== verifiedRevision || !isDeepStrictEqual(installedWriter, withdrawal?.installationWriter ?? withdrawal?.writer ?? adoptionPlan?.installation?.writer ?? adoptionPlan?.plan ?? writer) ||
				source.branch !== inputs?.branch || source.sourceSha !== inputs?.source_sha) throw new Error();
		} else {
			// Helm can leave a newly installed but unverified revision as deployed. Only an exact prior release can recover.
			const saved = previousDeployment ? JSON.parse(previousDeployment) : undefined;
			const { verification, plan, ...before } = saved ?? {};
			const manifestAt = (rev: number) => client("helm", ["get", "manifest", release, "-n", namespace, "--revision", String(rev)]);
			if (!Number.isSafeInteger(before.revision) || before.revision < 1 ||
				!isDeepStrictEqual({ ...source, ...installedWriter, revision: before.revision }, before) ||
				!history.some(row => row.revision === before.revision && ["deployed", "superseded"].includes(row.status)) ||
				(revision !== before.revision && (!isDeepStrictEqual(valuesAt(before.revision), values) ||
					manifestAt(before.revision) !== manifestAt(revision))) ||
				!completedAttempt(verification?.runId ?? installedWriter.runId, verification?.attempt ?? installedWriter.attempt, run, selected, true)) {
				if (expectedVersion && field("freshDestroy") === "true") patch({ state: "changing", ...writer, freshDestroy: "false" });
				return;
			}
			verifiedWriter = verification && previewRun(verification.runId, verification.attempt);
			plannedWriter = plan && previewRun(plan.runId, plan.attempt);
			if (siteExpected) {
				if (expectedVersion) patch({ state: "changing", ...writer, recoveredPlatformRevision: String(revision), freshDestroy: "false" });
				return;
			}
		}
		if (browserSite && (verifiedRevision !== revision || browserSite.binding.slot !== selected ||
			browserSite.binding.namespace !== namespace || browserSite.binding.namespaceUid !== expectedUid ||
			browserSite.binding.revision !== revision || browserSite.binding.sourceSha !== source.sourceSha ||
			browserSite.binding.executorSha !== env.GITHUB_SHA)) throw new Error();
		const receipt = candidate && parsePreviewCandidateAdoptionReceiptV1({ ...candidate, markerUid: uid });
		const rollbackReceipt = verifiedRevision === undefined && previousAdoption
			? parsePreviewCandidateAdoptionReceiptV1(JSON.parse(previousAdoption))
			: undefined;
		if (rollbackReceipt && !receipt) throw new Error();
		const adoptionPlan = storedPlan ? parsePreviewCandidatePlan(storedPlan) : undefined;
		const original = rollbackReceipt ?? adoptionPlan;
		if (receipt && (
			!original || !isDeepStrictEqual(original.plan, receipt.plan) ||
			original.scopeSha256 !== receipt.scopeSha256 || original.validUntil !== receipt.validUntil ||
			original.bindingSha256 !== receipt.bindingSha256 || original.archiveSha256 !== receipt.archiveSha256 ||
			original.installationId !== receipt.installationId ||
			(rollbackReceipt && (rollbackReceipt.runtimeRevision !== receipt.runtimeRevision ||
				rollbackReceipt.configurationRevision !== receipt.configurationRevision)) ||
			revision !== receipt.revision ||
			source.sourceSha !== receipt.source || expectedUid !== receipt.namespaceUid ||
			receipt.namespace !== namespace || receipt.slot !== selected ||
			receipt.release !== release || receipt.validUntil <= Date.now() ||
			!isDeepStrictEqual(receipt.installed, installedWriter) ||
			!isDeepStrictEqual(receipt.verified, writer)
		)) throw new Error();
		if (receipt) {
			verifiedWriter = receipt.verified;
			plannedWriter = receipt.plan;
		}
		const adoptedData = { state: "deployed", ...source, ...(verifiedWriter ?? installedWriter), revision: String(revision),
			...(verifiedWriter ? { installedRunId: installedWriter.runId, installedAttempt: installedWriter.attempt } : {}),
			...(plannedWriter ? { plannedRunId: plannedWriter.runId, plannedAttempt: plannedWriter.attempt } : {}),
			...(browserSite ? { browserSite: JSON.stringify(browserSite) } : {}),
			...(receipt ? { [previewCandidateAdoptionReceiptKey]: JSON.stringify(receipt) } : {}) };
		try {
			patch(adoptedData);
		} catch (error) {
			if (!receipt) throw error;
			// Read the exact receipt after an uncertain marker CAS before opening admission.
		}
		if (receipt)
			previewCandidateReleaseCoordinator(namespace, expectedUid!, args => client("kubectl", args), withPrivateJson).open(receipt);
	} catch {
		throw new Error("PREVIEW_STATE_UNAVAILABLE");
	}
}

if (import.meta.main || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
	try {
		const [phase = "", namespace = "", release = "", version] = process.argv.slice(2);
		const result = updateSlot(phase, namespace, release, process.env, execute, version);
		if (result !== undefined) process.stdout.write(typeof result === "string" ? result : JSON.stringify(result));
	} catch {
		console.error("PREVIEW_STATE_UNAVAILABLE");
		process.exitCode = 1;
	}
}

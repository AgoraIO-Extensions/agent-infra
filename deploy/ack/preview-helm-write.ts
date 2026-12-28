import {
	previewCandidateSha256,
	type PreviewCandidateAdoptionReceiptV1,
} from "../../packages/model-catalog/src/preview-candidate-adoption.ts";
import { readPreviewCandidateWithdrawalAdoption, readPendingPreviewCandidateAdoption, readPreviousPreviewCandidateAdoption, verifyPreviewCandidatePlanScope, verifyPreviewCandidateRecordProtection, type PreviewCandidatePlan } from "./preview-candidate-adoption.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runPreviewCertificate } from "./preview-certificate.ts";
import { installBrowserSite, previewBrowserSiteNeedsRetirement, projectBrowserSite, retireBrowserSite, verifyBrowserSiteAdmission, type PreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import { verifyPreviewBrowserSite, type BrowserSiteEvidence } from "./preview-browser-acceptance-evidence.ts";
import { previewImagePullContext, readPreviewClaudePaseoCandidate, readPreviewPaseoStdioSelection } from "./preview-render-values.ts";
import { previewChartDocuments, renderPreviewChart, verifyClaudePaseoRoleProjection, verifyPaseoStdioRoleProjection } from "./preview-chart.ts";
import { captureClaudePaseoWithdrawal, readClaudePaseoWithdrawalHosts, readPendingClaudePaseoWithdrawal, readInstalledClaudePaseoScope, readClaudePaseoSignerExit, watchClaudePaseoSignerExit, withdrawalNamespaceUid, restoreClaudePaseoWithdrawalArchive, type ClaudePaseoWithdrawal } from "./preview-claude-paseo-withdrawal.ts";
import { previewClusterInventory } from "./preview-cluster-objects.ts";
import { checkArchiveProjection, deployedPreviewRevision, loadPreviewLane, verifyPreviewPreflight, type PreviewInstallationSlot } from "./preview-installation.ts";
import type { PreviewMaterialProjection } from "./preview-material.ts";
import { p3Application } from "./preview-p3-sequence.ts";
import { privateBytesSync } from "./private-input.ts";
import { initialScope, readInitialPackage, type InitialWindow } from "./preview-initial-evidence.ts";
import { verifyInitialCandidate } from "./preview-initial-network.ts";
import { runPreviewNetworkPolicy } from "./preview-networkpolicy.ts";
import { verifyPreviewPlatformAccess } from "./preview-platform-access.ts";
import { bootstrapPreviewRegistryPull, verifyRenderedPreviewRegistry } from "./preview-registry-bootstrap.ts";
import { verifyPreviewPullImages } from "./preview-registry-pull.ts";
import type { PreviewRecoveryTarget } from "./preview-recovery-input.ts";
import { previewSingleAgentRelease } from "./preview-single-agent.ts";
import { previewSlot } from "./preview-slot.ts";
import { paseoStdioBindingFile, previewClaudePaseoBindingFromArchive, previewPaseoStdioBindingFromArchive, unpack } from "./preflight-results.ts";
import { hostedWriter, initialSlotWriter, updateSlot } from "./preview-slot-writer.ts";
import { measurePreviewTemplatePreflight, type pinOrdinaryPreflight } from "./preview-template-preflight.ts";
import { verifyLivePreviewClaudePaseo, verifyLivePreviewPaseoStdio, verifyPreviewClaudePaseoTarget, verifyPreviewPaseoStdioTarget, verifyPreviewWorkers } from "./preview-verify.ts";
import { publicationPlan, publicationPlanForRender, type HelmValues } from "./template-publication-deploy.ts";

type Client = (args: string[], input?: string) => string;
type Input = {
	slot: PreviewInstallationSlot;
	work: string;
	env: NodeJS.ProcessEnv;
	namespaceUid: string;
	approved: PreviewMaterialProjection;
	kube: Client;
	helm: Client;
	log: number;
	browserSite?: PreviewBrowserSite;
	assertMaterialsCurrent?: () => void;
	assertCandidateMaterialsCurrent?: () => void;
	checkCandidateApp?: (stdio?: boolean) => Promise<void>;
	expiredCandidateScopeSha256?: string;
	recovery?: PreviewRecoveryTarget;
	initialConfigurationSha256?: string;
	initialWindow?: InitialWindow;
	useMaterialWindow?: (current: InitialWindow) => void;
	ordinary?: ReturnType<typeof pinOrdinaryPreflight>;
};

async function verifyApplyImages(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof verifyPreviewPullImages>[1],
	approval: Parameters<typeof verifyPreviewPullImages>[2],
	initial?: InitialWindow,
) {
	if (!initial) return verifyPreviewPullImages(slot, release, approval);
	// The release owner cancels the dispatched run. Its original deadline
	// still applies separately to the challenge, each token and each HEAD.
	initial.check();
	const send = globalThis.fetch;
	let closed = false;
	try {
		return await verifyPreviewPullImages(slot, release, approval, (url, init) => {
			assert(!closed, "PREVIEW_RELEASE_IMAGES_UNAVAILABLE");
			initial.check();
			return send(url, init);
		});
	} finally {
		// Another concurrent digest may still be awaiting its token.
		closed = true;
		// The registry client normalises errors. Preserve the window failure
		// when an intervening read consumed the remaining time.
		initial.check();
	}
}

const services = {
	bootstrapPreviewRegistryPull, deployedPreviewRevision, measurePreviewTemplatePreflight, previewClusterInventory,
	previewSingleAgentRelease, readPreviewClaudePaseoCandidate, readPreviewPaseoStdioSelection, renderPreviewChart, runPreviewCertificate, runPreviewNetworkPolicy, updateSlot,
	installBrowserSite, retireBrowserSite, captureClaudePaseoWithdrawal, readClaudePaseoWithdrawalHosts, readPendingClaudePaseoWithdrawal, readInstalledClaudePaseoScope, readClaudePaseoSignerExit, watchClaudePaseoSignerExit,
	verifyPreviewCandidateRecordProtection, verifyPreviewPlatformAccess, verifyPreviewPreflight, verifyPreviewPullImages: verifyApplyImages, verifyPreviewWorkers, verifyPreviewClaudePaseoTarget, verifyPreviewPaseoStdioTarget, verifyLivePreviewClaudePaseo, verifyLivePreviewPaseoStdio, verifyRenderedPreviewRegistry, verifyPreviewBrowserSite, verifyBrowserSiteAdmission, projectBrowserSite, previewImagePullContext,
};

function adoptionAssemblySha256(valuesArgs: readonly string[]) {
	const recipe = valuesArgs.flatMap((arg, index) => {
		if (valuesArgs[index - 1] !== "-f") return arg === "-f" ? [] : [arg];
		const name = basename(arg);
		if (name === "provenance.json") return [];
		const bytes = readFileSync(arg);
		if (name !== "values.json") return [previewCandidateSha256(bytes)];
		const values = JSON.parse(bytes.toString("utf8"));
		for (const role of ["api", "worker"])
			delete values.configuration[role]["claude-paseo-adoption-token"];
		return [previewCandidateSha256(JSON.stringify(values))];
	});
	return previewCandidateSha256(JSON.stringify(recipe));
}

// Measurement has checked these originals against the installed revision.
// Rendering and fencing the write may use up the remaining reuse time.
function pinNamedP3Preflight(file: string, installed: string, validUntil: number) {
	const mismatch = "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH";
	const bytes = privateBytesSync(file);
	const encoded = bytes.toString("utf8");
	const [prior, ...older] = unpack(installed);
	const [measured, ...extra] = unpack(encoded);
	assert(prior && measured && !older.length && !extra.length && !prior.codexOnly && !measured.codexOnly &&
		prior.source === p3Application && measured.source === prior.source && measured.capacity === prior.capacity &&
		Object.entries(prior.files).every(([name, value]) => measured.files[name] === value), mismatch);
	const originals = ["codex", "claude", "pi", "opencode"].map(id => {
		const raw = prior.files["evidence/template-validation/" + id + "/candidate.json"]!;
		const candidate = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
		assert(candidate?.templateId === id && candidate.sourceCommit === p3Application &&
			Number.isSafeInteger(candidate.validatedAt) && Number.isSafeInteger(candidate.validUntil), mismatch);
		return candidate;
	});
	const start = Math.max(...originals.map(item => item.validatedAt));
	const deadline = Math.min(validUntil, ...originals.map(item =>
		Math.min(item.validUntil, item.validatedAt + 3_600_000) - 300_000));
	return {
		encoded,
		check(configuration: Parameters<typeof checkArchiveProjection>[1]) {
			assert(privateBytesSync(file).equals(bytes), mismatch);
			checkArchiveProjection(measured, configuration);
			const now = Date.now();
			assert(now >= start && now < deadline, "VALIDATION_EXPIRED_OR_CLOCK_INVALID");
		},
	};
}

export async function applyPreviewHelm({ slot, work, env, namespaceUid, approved, kube, helm, log, browserSite, assertMaterialsCurrent, assertCandidateMaterialsCurrent, checkCandidateApp, expiredCandidateScopeSha256, recovery, initialConfigurationSha256, initialWindow, useMaterialWindow, ordinary }: Input, io = services) {
	const {
		bootstrapPreviewRegistryPull, deployedPreviewRevision, measurePreviewTemplatePreflight, previewClusterInventory,
		previewSingleAgentRelease, readPreviewClaudePaseoCandidate, readPreviewPaseoStdioSelection, renderPreviewChart, runPreviewCertificate, runPreviewNetworkPolicy, updateSlot,
		installBrowserSite, retireBrowserSite, captureClaudePaseoWithdrawal, readClaudePaseoWithdrawalHosts, readPendingClaudePaseoWithdrawal, readInstalledClaudePaseoScope, readClaudePaseoSignerExit, watchClaudePaseoSignerExit,
		verifyPreviewCandidateRecordProtection, verifyPreviewPlatformAccess, verifyPreviewPreflight, verifyPreviewPullImages, verifyPreviewWorkers, verifyPreviewClaudePaseoTarget, verifyPreviewPaseoStdioTarget, verifyLivePreviewClaudePaseo, verifyLivePreviewPaseoStdio, verifyRenderedPreviewRegistry, verifyPreviewBrowserSite, verifyBrowserSiteAdmission, projectBrowserSite, previewImagePullContext,
	} = { ...services, ...io };
	const selected = previewSlot(slot.id);
	const lane = loadPreviewLane(slot);
	const { namespace, release, productionHosts, cluster } = lane;
	const invalid = "PREVIEW_HELM_TARGET_CHANGED";
	assert((initialConfigurationSha256 !== undefined) === (initialWindow !== undefined), invalid);
	initialWindow?.check();
	const workspace = env.GITHUB_WORKSPACE;
	const chart = env.AGENT_INFRA_CHART_DIR;
	const releaseFile = env.AGENT_INFRA_RELEASE_FILE;
	assert(chart && workspace && releaseFile && Array.isArray(productionHosts) && productionHosts.every(host => typeof host === "string"), invalid);
	const target = JSON.parse(readFileSync(releaseFile, "utf8"));
	if (ordinary) {
		assert(ordinary.stage === "ordinary" && selected === "p3" && target.source.sha === p3Application &&
			target.source.branch === "main" && namespaceUid === ordinary.namespaceUid && !initialWindow && initialConfigurationSha256 === undefined &&
			!browserSite && !recovery && !assertCandidateMaterialsCurrent && !expiredCandidateScopeSha256, invalid);
		ordinary.readCurrent();
	}
	const mutationEnv = { ...env, AGENT_INFRA_PREVIEW_NAMESPACE_UID: namespaceUid,
		...(browserSite ? { AGENT_INFRA_PREVIEW_BROWSER_SITE_EXPECTED: "true" } : {}) };
	const provenance = updateSlot("values", namespace, release, mutationEnv);
	assert(provenance && typeof provenance !== "string", invalid);
	let preparedInstallation: string | undefined;
	const checkState = () => {
		assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === cluster.kubeSystemUid, invalid);
		const obj = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
		assert(obj.name === namespace && obj.uid === namespaceUid && !obj.deletionTimestamp &&
			obj.labels?.["agent-infra.agora.io/environment"] === selected &&
			(!ordinary || obj.labels["agent-infra.agora.io/bootstrap-id"] === ordinary.installationId) &&
			obj.labels["agent-infra.agora.io/preview-status"] === "ready", invalid);
		if (initialWindow?.reviewId) {
			const installed = obj.labels["agent-infra.agora.io/bootstrap-id"];
			assert(obj.annotations?.["agent-infra.agora.io/p3-created-attempt"] === "51381248649/1" &&
				installed && (!preparedInstallation || preparedInstallation === installed), invalid);
			preparedInstallation = installed;
		}
	};
	const report = (message: string) => writeFileSync(log, message + "\n");
	const namespaceArgs = ["-n", namespace];
	assertMaterialsCurrent?.();
	checkState();

	const withdrawalError = "PREVIEW_CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE";
	let version: string | undefined;
	const checkWithdrawal = (record: ClaudePaseoWithdrawal) => {
		checkState();
		assertMaterialsCurrent?.();
		assert(withdrawalNamespaceUid(record.scope) === namespaceUid && record.scope.namespace === namespace &&
			record.target.branch === target.source.branch && record.target.sourceSha === target.source.sha &&
			record.revision === deployedPreviewRevision(slot), withdrawalError);
		const values = JSON.parse(helm(["get", "values", release, ...namespaceArgs, "--revision", String(record.revision), "-o", "json"]));
		const origin = values.previewSlot;
		const installationWriter = record.installationWriter ?? record.writer;
		assert(values.deploymentPreflightResults === record.archive && origin?.slot === selected && origin.branch === record.target.branch && origin.sourceSha === record.target.sourceSha &&
			origin.runId === installationWriter.runId && origin.attempt === installationWriter.attempt && !values.bootstrap?.databaseOnly &&
			(!record.scope.paseoStdio || isDeepStrictEqual(values.deploymentRelease, target)) &&
			!["api", "worker"].some(role => ["browser-conformance-candidate.json", "claude-paseo-candidate-binding.json", paseoStdioBindingFile]
				.some(key => Object.hasOwn(values.configuration?.[role] ?? {}, key))), withdrawalError);
		return values;
	};
	const recordSignerExit = (record: ClaudePaseoWithdrawal, exit: string) => {
		version = updateSlot("withdrawal-exit", namespace, release, {
			...mutationEnv, AGENT_INFRA_PREVIEW_WITHDRAWAL_EXIT: exit,
		}, undefined, version) as string;
		assert(typeof version === "string" && version, withdrawalError);
		return { ...record, exit };
	};
	const verifyWithdrawal = (record: ClaudePaseoWithdrawal) => {
		checkWithdrawal(record);
		if (!record.hostSet) {
			const hostSet = readClaudePaseoWithdrawalHosts(record, kube, false);
			checkWithdrawal(record);
			version = updateSlot("withdrawal-targets", namespace, release, {
				...mutationEnv, AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS: hostSet,
			}, undefined, version) as string;
			assert(typeof version === "string" && version, withdrawalError);
			record = { ...record, hostSet };
		}
		readClaudePaseoWithdrawalHosts(record, kube, true);
		checkWithdrawal(record);
		mutationEnv.AGENT_INFRA_PREVIEW_WITHDRAWAL_HOSTS = record.hostSet;
	};
	const pending = selected !== "p1" && readPendingClaudePaseoWithdrawal(namespace, kube);
	// The two pre-bootstrap reads admitted only the original installation.
	// A concurrent change cannot transfer it into a different writer path.
	assert(!(initialWindow || ordinary) || !pending, invalid);
	const valuesAt = (revision: number) =>
		JSON.parse(helm(["get", "values", release, ...namespaceArgs, "--revision", String(revision), "-o", "json"]));
	const manifestAt = (revision: number) =>
		helm(["get", "manifest", release, ...namespaceArgs, "--revision", String(revision)]);
	const verifyOriginalSigner = (record: ClaudePaseoWithdrawal, revision: number) => {
		checkState();
		assertMaterialsCurrent?.();
		assert(!record.hostSet && revision === deployedPreviewRevision(slot) &&
			record.target.branch === target.source.branch && record.target.sourceSha === target.source.sha, withdrawalError);
		const history = JSON.parse(helm(["history", release, ...namespaceArgs, "--max", "10", "-o", "json"]));
		assert(Array.isArray(history) && history.length > 0 &&
			history.every(row => Number.isSafeInteger(row.revision) && row.revision <= revision) &&
			history.filter(row => row.status === "deployed").length === 1 &&
			history.some(row => row.revision === revision && row.status === "deployed"), withdrawalError);
		const current = valuesAt(revision);
		const rolledBack = revision !== record.priorRevision;
		if (rolledBack) {
			assert(revision === record.revision + 1 &&
				history.some(row => row.revision === record.revision && row.status === "failed") &&
				history.some(row => row.revision === record.priorRevision && row.status === "superseded") &&
				isDeepStrictEqual(current, valuesAt(record.priorRevision)) &&
				manifestAt(revision) === manifestAt(record.priorRevision), withdrawalError);
		}
		const observed = captureClaudePaseoWithdrawal({ ...record.target, current, namespace, namespaceUid,
			priorRevision: revision, writer: record.writer, archive: record.archive, manifestSha256: record.manifestSha256, kube,
			scope: record.scope.paseoStdio ? record.scope : undefined });
		const sameWorker = isDeepStrictEqual(observed.worker, record.worker) && isDeepStrictEqual(observed.replicaSet, record.replicaSet);
		assert(isDeepStrictEqual(observed.scope, record.scope) && observed.deploymentUid === record.deploymentUid &&
			(sameWorker ? !record.exit : rolledBack && (record.exit || readClaudePaseoSignerExit(record, kube))), withdrawalError);
		return observed;
	};
	const claimWithdrawal = (record: ClaudePaseoWithdrawal) => {
		version = updateSlot("withdrawal-resume", namespace, release, {
			...mutationEnv, AGENT_INFRA_PREVIEW_WITHDRAWAL: JSON.stringify(record),
		}) as string;
		assert(typeof version === "string" && version, withdrawalError);
	};
	const assertCompatibleWithdrawal = async (stdio = false) => {
		if (!checkCandidateApp) return;
		try {
			await checkCandidateApp(stdio);
		} catch (cause) {
			throw new Error("PREVIEW_CANDIDATE_COMPATIBLE_WITHDRAWAL_REQUIRED", { cause });
		}
	};
	if (pending) {
		assert(!expiredCandidateScopeSha256 || expiredCandidateScopeSha256 === pending.scope.sha256, withdrawalError);
		await assertCompatibleWithdrawal(Boolean(pending.scope.paseoStdio));
	}
	const currentRevision = pending ? deployedPreviewRevision(slot) : undefined;
	let pendingInstall: ClaudePaseoWithdrawal | undefined;
	if (pending && currentRevision !== pending.revision) {
		assert(!recovery && !browserSite && currentRevision !== undefined &&
			!await readPreviewPaseoStdioSelection(slot, target, namespaceUid), withdrawalError);
		pendingInstall = verifyOriginalSigner(pending, currentRevision);
		claimWithdrawal(pending);
		pendingInstall = { ...pendingInstall, installationWriter: hostedWriter(mutationEnv) };
	}

	if (pending && !pendingInstall) {
		assert(!recovery && !browserSite && !await readPreviewPaseoStdioSelection(slot, target, namespaceUid), withdrawalError);
		const values = checkWithdrawal(pending);
		const archive = join(work, "preview-withdrawal-installed-archive");
		writeFileSync(archive, pending.archive, { flag: "wx", mode: 0o600 });
		restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, pending.target.sourceSha, pending.archive);
		claimWithdrawal(pending);
		let verified = pending;
		if (!pending.exit) {
			const exit = readClaudePaseoSignerExit(pending, kube);
			assert(exit, withdrawalError);
			checkWithdrawal(pending);
			verified = recordSignerExit(pending, exit);
		}
		report("verify pending candidate withdrawal");
		helm(["test", release, ...namespaceArgs, "--timeout", "5m"]);
		checkWithdrawal(pending);
		const manifest = helm(["get", "manifest", release, ...namespaceArgs, "--revision", String(pending.revision)]);
		await verifyPreviewWorkers(slot, values.deploymentRelease, namespaceUid, manifest, approved.ingressClassName, kube);
		verifyPreviewPreflight(slot, pending.revision, archive);
		verifyWithdrawal(verified);
		updateSlot("reconcile", namespace, release, mutationEnv, undefined, version, pending.revision);
		return { revision: pending.revision, sourceSha: pending.target.sourceSha };
	}
	const installed = helm(["list", "--all", ...namespaceArgs, "--filter", "^" + release + "$", "--short"]).trim();
	assert(installed === "" || installed === release, invalid);
	assert(!recovery || !installed, "PREVIEW_RECOVERY_OCCUPIED");
	const current = installed ? JSON.parse(helm(["get", "values", release, ...namespaceArgs, "-o", "json"])) : null;
	const previousScope = selected !== "p1" && readInstalledClaudePaseoScope(current);
	const previousStdio = current?.configuration?.worker?.[paseoStdioBindingFile];
	const previousCandidate = Boolean(previousScope || previousStdio);
	if (previousCandidate) await assertCompatibleWithdrawal(Boolean(previousStdio));
	const authorized = selected !== "p1" && assertCandidateMaterialsCurrent
		? await readPreviewClaudePaseoCandidate(slot, target, namespaceUid)
		: undefined;
	const stdioSelection = await readPreviewPaseoStdioSelection(slot, target, namespaceUid, authorized || undefined);
	assert(!stdioSelection || (assertCandidateMaterialsCurrent && !recovery && installed),
		"PREVIEW_PASEO_STDIO_CANDIDATE_INVALID");
	const withdrawalAdoption = selected !== "p1" && !authorized && !stdioSelection && !browserSite && !recovery
		? readPreviewCandidateWithdrawalAdoption(namespace, namespaceUid, kube)
		: undefined;
	const pendingAdoption = selected !== "p1" && !withdrawalAdoption
		? readPendingPreviewCandidateAdoption(namespace, namespaceUid, kube, true)
		: undefined;
	assert(!initialWindow || (!previousCandidate && !pendingAdoption && !withdrawalAdoption), invalid);
	if (ordinary) assert(installed && !previousCandidate && !pendingAdoption && !withdrawalAdoption && !stdioSelection &&
		!authorized && current.deploymentPreflightResults === ordinary.encoded, invalid);
	const parseCandidate = async (encoded: string, stdio: boolean) => {
		const catalog = await import("../../packages/model-catalog/dist/index.mjs");
		const bytes = Buffer.from(encoded, "base64");
		const value = JSON.parse(bytes.toString("utf8"));
		if (stdio) {
			const candidate = catalog.parsePaseoStdioCandidateBindingV1(value);
			return { bytes, candidate, identity: catalog.paseoStdioCandidateIdentityV1(candidate), stdio: candidate };
		}
		const candidate = catalog.parseClaudePaseoCandidateBindingV1(value);
		return { bytes, candidate, identity: catalog.claudePaseoScopeIdentityV1(candidate), stdio: undefined };
	};
	const freshScope = async (plan: PreviewCandidatePlan, releaseTarget = target, stdioBinding?: string) => {
		assertMaterialsCurrent?.();
		assertCandidateMaterialsCurrent?.();
		const scope = await readPreviewClaudePaseoCandidate(slot, releaseTarget, namespaceUid);
		const selection = await readPreviewPaseoStdioSelection(slot, releaseTarget, namespaceUid, scope);
		if (selection && stdioBinding) {
			const { bytes, stdio, identity } = await parseCandidate(stdioBinding, true);
			assert(stdio && identity.sha256 === plan.scopeSha256 && identity.validUntil === plan.validUntil &&
				stdio.target.installationId === plan.installationId && stdio.target.namespaceUid === plan.namespaceUid &&
				stdio.scope.source === plan.source && previewCandidateSha256(bytes) === plan.bindingSha256 &&
				isDeepStrictEqual(selection.scope, stdio.scope), "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			const { installedRun: _run, installedAttempt: _attempt, ...declared } = stdio.target;
			assert(isDeepStrictEqual(selection.target, declared), "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			if (scope) verifyPreviewClaudePaseoTarget(scope, release, kube, helm);
			return verifyPreviewPaseoStdioTarget(selection, release, kube, helm);
		}
		assert(!selection && !stdioBinding && scope, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const { claudePaseo: input, ...terms } = scope;
		const { claudePaseoScopeIdentityPayloadV1 } =
			await import("../../packages/contracts/src/runtime/browser-release-adoption.ts");
		verifyPreviewCandidatePlanScope(plan, {
			scope, scopePayload: claudePaseoScopeIdentityPayloadV1(input, terms),
		});
		return verifyPreviewClaudePaseoTarget(scope, release, kube, helm);
	};
	const withdrawing = withdrawalAdoption?.receipt;
	assert(!expiredCandidateScopeSha256 || withdrawing || pending, withdrawalError);
	if (pendingAdoption && !withdrawing)
		await freshScope(pendingAdoption.plan, target, previousStdio ?? (pendingAdoption.plan.installation
			? previewPaseoStdioBindingFromArchive(pendingAdoption.plan.installation.archive) : undefined));

	const externalAgentAdmission = await verifyPreviewPlatformAccess({ id: selected, namespace, laneRoot: slot.laneRoot, namespaceUid }, chart, work, env, kube);
	const live = JSON.parse(kube(["get", "ingress", ...namespaceArgs, "-o", "json"]));
	assert(Array.isArray(live.items) && live.items.every((object: any) => object.metadata.namespace === namespace &&
		(object.spec?.rules ?? []).every((rule: any) => !productionHosts.includes(rule.host)) &&
		(object.spec?.tls ?? []).every((tls: any) => tls.hosts?.every((host: string) => !productionHosts.includes(host)))), "PREVIEW_HELM_HOST_INVALID");

	if (browserSite) verifyBrowserSiteAdmission(browserSite, namespaceUid, kube);
	const adoptionReceipt = async (
		encoded: string,
		archive: string,
		revision: number,
		manifest: string,
		runtimeRevision: number,
		roles: Awaited<ReturnType<typeof verifyLivePreviewClaudePaseo>>,
		plan: PreviewCandidatePlan,
		installedWriter: PreviewCandidateAdoptionReceiptV1["installed"],
		verifiedWriter: PreviewCandidateAdoptionReceiptV1["verified"],
		stdioReceipt = false,
	): Promise<Omit<PreviewCandidateAdoptionReceiptV1, "markerUid">> => {
		const { candidate, bytes, identity: scope, stdio } = await parseCandidate(encoded, stdioReceipt);
		assert(!stdio || (stdio.target.runtimeRevision === runtimeRevision &&
			String(stdio.target.installedRun) === installedWriter.runId &&
			String(stdio.target.installedAttempt) === installedWriter.attempt), "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		assert(selected !== "p1" && candidate.target.namespaceUid === namespaceUid &&
			candidate.scope.namespace === namespace && candidate.scope.source === plan.source &&
			candidate.target.installationId === plan.installationId &&
			scope.sha256 === plan.scopeSha256 && scope.validUntil === plan.validUntil &&
			previewCandidateSha256(bytes) === plan.bindingSha256 &&
			previewCandidateSha256(archive) === plan.archiveSha256, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		return {
			schemaVersion: 1, slot: selected, namespace, namespaceUid,
			clusterUid: candidate.target.clusterUid, installationId: candidate.target.installationId,
			release: "agent-infra", revision, source: candidate.scope.source,
			agentId: candidate.target.agentId,
			configurationRevision: candidate.target.configurationRevision, runtimeRevision,
			imageDigest: candidate.target.imageDigest, scopeSha256: scope.sha256, validUntil: scope.validUntil,
			bindingSha256: plan.bindingSha256, archiveSha256: plan.archiveSha256,
			manifestSha256: previewCandidateSha256(manifest.trimEnd()),
			plan: plan.plan, installed: installedWriter, verified: verifiedWriter,
			scopeRelease: { runId: String(candidate.scope.releaseRun), attempt: String(candidate.scope.attempt) },
			...roles,
		};
	};
	const verifyCandidateRoles = async (
		manifest: string, values: any, plan: PreviewCandidatePlan, archive: string,
		releaseTarget = target, compareSelection = false,
	) => {
		// Pin the ordinary files to the plan or receipt for this revision. Rendered
		// values and the live configuration are both subjects of verification.
		let original;
		if (selected === "p3") {
			const mismatch = "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH";
			assert(typeof archive === "string" && previewCandidateSha256(archive) === plan.archiveSha256 &&
				plan.source === releaseTarget.source.sha && (!plan.installation || archive === plan.installation.archive), mismatch);
			const [snapshot, ...others] = unpack(archive);
			assert(snapshot && !others.length && !snapshot.codexOnly && snapshot.source === plan.source, mismatch);
			original = snapshot;
		}
		const documents = previewChartDocuments(manifest, namespace);
		const browserBinding = values.configuration?.worker?.["claude-paseo-candidate-binding.json"];
		const stdioBinding = values.configuration?.worker?.[paseoStdioBindingFile];
		verifyClaudePaseoRoleProjection(documents, browserBinding, values.configuration?.worker?.["browser-conformance-candidate.json"]);
		verifyPaseoStdioRoleProjection(documents, stdioBinding, values.configuration);
		assert(browserBinding || stdioBinding, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const browser = browserBinding && await verifyLivePreviewClaudePaseo(slot, releaseTarget, namespaceUid, browserBinding, kube, original);
		const stdio = stdioBinding && await verifyLivePreviewPaseoStdio(slot, releaseTarget, namespaceUid, stdioBinding, kube,
			compareSelection ? stdioSelection?.readOnlyConnectionAction ?? null : undefined, original);
		assert(!browser || !stdio || isDeepStrictEqual(browser, stdio), "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		return stdio || browser!;
	};

	let verifiedWithdrawal: { revision: number; archive: string; scope?: ClaudePaseoWithdrawal["scope"] } | undefined;
	if (pendingInstall?.scope.paseoStdio) {
		assert(typeof previousStdio === "string" &&
			previousStdio === current.configuration?.api?.[paseoStdioBindingFile] &&
			previewCandidateSha256(Buffer.from(previousStdio, "base64")) === pendingInstall.scope.stdioBindingSha256 &&
			isDeepStrictEqual(current, valuesAt(pendingInstall.priorRevision)), withdrawalError);
	} else assert(!previousStdio || withdrawing || pendingAdoption, withdrawalError);
	if (withdrawing) {
		assert(!authorized && !stdioSelection && !browserSite && !recovery && previousCandidate, withdrawalError);
		verifyPreviewCandidateRecordProtection(selected, namespace, kube);
		const revision = deployedPreviewRevision(slot);
		const key = previousStdio ? paseoStdioBindingFile : "claude-paseo-candidate-binding.json";
		const archive = current.deploymentPreflightResults;
		const encoded = current.configuration?.worker?.[key];
		const stored = previousStdio ? previewPaseoStdioBindingFromArchive : previewClaudePaseoBindingFromArchive;
		assert(revision === withdrawing.revision && isDeepStrictEqual(current, valuesAt(revision)) &&
			(withdrawalAdoption.branch === undefined || withdrawalAdoption.branch === target.source.branch) &&
			current.previewSlot?.slot === selected && current.previewSlot?.sourceSha === withdrawing.source &&
			current.previewSlot?.branch === target.source.branch &&
			current.previewSlot?.runId === withdrawing.installed.runId && current.previewSlot?.attempt === withdrawing.installed.attempt &&
			current.deploymentRelease?.source?.sha === withdrawing.source &&
			typeof encoded === "string" && encoded === current.configuration?.api?.[key] &&
			previewCandidateSha256(Buffer.from(encoded, "base64")) === withdrawing.bindingSha256 &&
			typeof archive === "string" && previewCandidateSha256(archive) === withdrawing.archiveSha256 &&
			stored(archive) === encoded, withdrawalError);
		const { bytes, candidate, identity, stdio } = await parseCandidate(encoded, Boolean(previousStdio));
		assert(candidate.target.slot === selected && candidate.target.clusterUid === cluster.kubeSystemUid &&
			candidate.target.namespaceUid === namespaceUid && candidate.target.installationId === withdrawing.installationId &&
			candidate.target.agentId === withdrawing.agentId && candidate.target.configurationRevision === withdrawing.configurationRevision &&
			candidate.target.imageDigest === withdrawing.imageDigest && candidate.scope.namespace === namespace &&
			candidate.scope.source === withdrawing.source && identity.sha256 === withdrawing.scopeSha256 &&
			identity.validUntil === withdrawing.validUntil && String(candidate.scope.releaseRun) === withdrawing.scopeRelease.runId &&
			String(candidate.scope.attempt) === withdrawing.scopeRelease.attempt &&
			(!expiredCandidateScopeSha256 || (previousScope && previousScope.candidate.validUntil <= Date.now() &&
				expiredCandidateScopeSha256 === previewCandidateSha256(previousScope.bytes))), withdrawalError);
		if (stdio) assert(stdio.target.runtimeRevision === withdrawing.runtimeRevision &&
			String(stdio.target.installedRun) === withdrawing.installed.runId &&
			String(stdio.target.installedAttempt) === withdrawing.installed.attempt &&
			Boolean(stdio.target.browserScopeSha256) === Boolean(previousScope), withdrawalError);
		const manifest = manifestAt(revision);
		assert(previewCandidateSha256(manifest.trimEnd()) === withdrawing.manifestSha256, withdrawalError);
		const { api, worker } = await verifyCandidateRoles(manifest, current, withdrawing, archive, current.deploymentRelease);
		assert(isDeepStrictEqual(api, withdrawing.api) && isDeepStrictEqual(worker, withdrawing.worker), withdrawalError);
		const file = join(work, "preview-withdrawal-original-archive");
		writeFileSync(file, archive, { flag: "wx", mode: 0o600 });
		verifyPreviewPreflight(slot, revision, file);
		verifiedWithdrawal = { revision, archive, ...(stdio && { scope: {
			namespace, paseoStdio: stdio.target, validUntil: identity.validUntil,
			identitySha256: identity.sha256, stdioBindingSha256: previewCandidateSha256(bytes),
			sha256: previewCandidateSha256(previousScope ? previousScope.bytes : bytes),
			...(previousScope && { claudePaseo: previousScope.candidate.claudePaseo,
				browserIdentitySha256: stdio.target.browserScopeSha256 }),
		} }) };
	}
	if (pendingAdoption && previousCandidate && !withdrawing) {
		const error = "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE";
		const { plan, receipt } = pendingAdoption;
		const installedWriter = receipt?.installed ?? plan.installation?.writer ?? plan.plan;
		assert(!browserSite && selected !== "p1" && current.previewSlot?.sourceSha === plan.source &&
			plan.source === target.source.sha && current.previewSlot?.runId === installedWriter.runId &&
			current.previewSlot?.attempt === installedWriter.attempt && typeof current.deploymentPreflightResults === "string", error);
		const key = previousStdio ? paseoStdioBindingFile : "claude-paseo-candidate-binding.json";
		const encoded = current.configuration?.worker?.[key];
		assert(typeof encoded === "string" && encoded === current.configuration?.api?.[key] &&
			previewCandidateSha256(Buffer.from(encoded, "base64")) === plan.bindingSha256 &&
			previewCandidateSha256(current.deploymentPreflightResults) === plan.archiveSha256, error);
		const revision = deployedPreviewRevision(slot);
		assert(!plan.installation || revision === plan.installation.priorRevision + 1, error);
		if (selected === "p3" || previousStdio) assert(receipt ? receipt.revision === revision : plan.installation, error);
		const installedRelease = previousStdio ? current.deploymentRelease : target;
		const writer = hostedWriter(mutationEnv);
		verifyPreviewCandidateRecordProtection(selected, namespace, kube);
		let installedManifest: string | undefined;
		if (previousStdio) {
			assert(current.previewSlot.slot === selected && current.previewSlot.branch === target.source.branch &&
				isDeepStrictEqual(installedRelease, target) && isDeepStrictEqual(current, valuesAt(revision)), error);
			if (plan.installation) {
				const token = current.configuration?.worker?.["claude-paseo-adoption-token"];
				const candidateAdoptionToken = typeof token === "string" && Buffer.from(token, "base64").toString("utf8");
				assert(candidateAdoptionToken && /^[a-f0-9]{64}$/u.test(candidateAdoptionToken) &&
					token === current.configuration?.api?.["claude-paseo-adoption-token"], error);
				restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, plan.source, plan.installation.archive);
				// Keep the original release file's key order when reproducing the local values recipe.
				const original = await renderPreviewChart({
					slot, release: target, chart, work, ingressClassName: approved.ingressClassName,
					skillHubEnabled: approved.skillHubEnabled, postgresInitializationSecret: approved.postgresInitializationSecret,
					options: { expectedUid: namespaceUid, pending: false, candidateAdoptionToken,
						candidateBinding: previewClaudePaseoBindingFromArchive(plan.installation.archive),
						paseoStdioBinding: previousStdio, paseoStdioWriter: installedWriter },
					provenance: { previewSlot: current.previewSlot }, kube, helm,
				});
				installedManifest = manifestAt(revision);
				assert(adoptionAssemblySha256(original.valuesArgs) === plan.installation.assemblySha256 &&
					["api", "worker"].every(role => isDeepStrictEqual(current.configuration?.[role], original.values.values.configuration[role])) &&
					isDeepStrictEqual(previewChartDocuments(installedManifest, namespace),
						previewChartDocuments(original.manifest, namespace).filter(object => !object.metadata.annotations?.["helm.sh/hook"])), error);
			}
		}
		const fresh = async () => {
			const runtimeRevision = await freshScope(plan, installedRelease, previousStdio);
			checkState();
			assert(deployedPreviewRevision(slot) === revision &&
				(!previousStdio || isDeepStrictEqual(current, valuesAt(revision))), error);
			return runtimeRevision;
		};
		await fresh();
		if (!receipt) {
			version = updateSlot("adoption-resume", namespace, release, {
				...mutationEnv, AGENT_INFRA_PREVIEW_CANDIDATE_PLAN: JSON.stringify(plan),
				AGENT_INFRA_PREVIEW_ADOPTION_MARKER_UID: pendingAdoption.markerUid,
				AGENT_INFRA_PREVIEW_ADOPTION_MARKER_VERSION: pendingAdoption.markerVersion,
			}) as string;
			assert(typeof version === "string" && version, error);
			helm(["test", release, ...namespaceArgs, "--timeout", "5m"]);
		}
		const manifest = installedManifest ?? manifestAt(revision);
		const roles = await verifyCandidateRoles(manifest, current, plan, current.deploymentPreflightResults, installedRelease, true);
		await verifyPreviewWorkers(slot, installedRelease, namespaceUid, manifest, approved.ingressClassName, kube);
		const archive = join(work, "preview-candidate-resumed-archive");
		writeFileSync(archive, current.deploymentPreflightResults, { flag: "wx", mode: 0o600 });
		if (!previousStdio || !plan.installation)
			restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, plan.source, current.deploymentPreflightResults);
		verifyPreviewPreflight(slot, revision, archive);
		const runtimeRevision = await fresh();
		assert(runtimeRevision, error);
		const evidence = await adoptionReceipt(encoded, current.deploymentPreflightResults, revision, manifest,
			runtimeRevision, roles, plan, installedWriter, receipt?.verified ?? writer, Boolean(previousStdio));
		if (receipt)
			updateSlot("adoption-open", namespace, release, mutationEnv, undefined, pendingAdoption.markerVersion, revision, undefined, evidence);
		else
			updateSlot("reconcile", namespace, release, mutationEnv, undefined, version, revision, undefined, evidence);
		return { revision, sourceSha: plan.source, verificationRun: receipt?.verified ?? writer };
	}
	const interruptedInstall = pendingAdoption && !previousCandidate && !withdrawing ? pendingAdoption.plan.installation : undefined;
	if (pendingAdoption && !previousCandidate && !withdrawing) {
		assert(interruptedInstall && !pendingAdoption.receipt && !browserSite &&
			deployedPreviewRevision(slot) === interruptedInstall.priorRevision, "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	}
	const fixture = browserSite && projectBrowserSite(browserSite, {
		namespaceUid, executorSha: env.GITHUB_SHA ?? "", sourceSha: target.source.sha,
		image: (await previewImagePullContext(slot, target)).reference("platform-api"),
	});
	let candidateBinding: string | undefined;
	let paseoStdioBinding: string | undefined;
	const paseoStdioWriter = stdioSelection ? hostedWriter(mutationEnv) : undefined;
	let candidateAdoptionToken: string | undefined;
	let candidatePlan: PreviewCandidatePlan | undefined;
	const render = (pending: boolean, browserSiteRevision?: number) => renderPreviewChart({
		slot, release: target, chart, work, ingressClassName: approved.ingressClassName, skillHubEnabled: approved.skillHubEnabled,
		postgresInitializationSecret: approved.postgresInitializationSecret, options: { expectedUid: namespaceUid, pending, candidateBinding, candidateAdoptionToken, paseoStdioBinding, paseoStdioWriter, expiredCandidateScopeSha256 }, provenance, kube, helm,
		browserSite: pending ? undefined : fixture, browserSiteRevision,
	});
	// Apply already pinned the bound before bootstrap. Neither render may
	// renew it, even if the same inputs are read again.
	const gate = async (candidate: Awaited<ReturnType<typeof render>>, pending: boolean, previous?: InitialWindow) => {
		previous?.check();
		let verified: Awaited<ReturnType<typeof verifyInitialCandidate>> | undefined;
		const firstP3 = initialConfigurationSha256 !== undefined ||
			(selected === "p3" && target.source.sha === p3Application && target.source.branch === "main" && !installed && !recovery);
		if (firstP3) assert(selected === "p3" && initialConfigurationSha256 && previous && externalAgentAdmission, "PREVIEW_NETWORKPOLICY_ADMISSION_INVALID");
		// Apply opened its window in the bootstrap checkout. Verify the same
		// addition in this executor before even the first registry challenge.
		const reviewed = firstP3 ? initialScope(env.GITHUB_SHA!, pending ? "pending" : "final") : undefined;
		let imageWindow = previous;
		if (reviewed) {
			const writer = provenance.previewSlot;
			assert(previous && previous.reviewId === reviewed.reviewId && initialConfigurationSha256 &&
				writer.slot === "p3" && writer.sourceSha === reviewed.sourceSha && writer.branch === "main" &&
				writer.runId === env.GITHUB_RUN_ID && writer.attempt === "1" && env.GITHUB_RUN_ATTEMPT === writer.attempt, invalid);
			const { window, value, evidence } = readInitialPackage(slot.laneRoot, env, target.source.sha, initialConfigurationSha256, reviewed);
			assert(window.deadline === previous.deadline && value.namespaceUid === namespaceUid && value.installationId === preparedInstallation &&
				evidence.cluster.kubeSystemNamespaceUid === cluster.kubeSystemUid, invalid);
			imageWindow = window;
		} else assert(previous?.reviewId === undefined, invalid);
		await verifyRenderedPreviewRegistry(slot, target, candidate, kube, initialConfigurationSha256 === undefined ? undefined :
			{ configurationSha256: initialConfigurationSha256, namespaceUid, name: lane.images.pullSecret });
		await verifyPreviewPullImages(slot, target, { manifest: candidate.manifest, postgresImage: approved.postgresImage }, imageWindow);
		if (initialConfigurationSha256 !== undefined) {
			verified = await verifyInitialCandidate({ laneRoot: slot.laneRoot, env, manifestPath: candidate.manifestPath,
				release: target, pending, kube, configurationSha256: initialConfigurationSha256, reviewed });
			assert(previous && previous.deadline === verified.deadline && previous.reviewId === verified.reviewId &&
				(!reviewed || verified.approval.runId === provenance.previewSlot.runId), invalid);
		}
		runPreviewNetworkPolicy({ slot, workspace, work, manifestPath: candidate.manifestPath, env, helm, externalAgentAdmission });
		checkState();
		verified?.check();
		return verified;
	};
	report("preflight render");
	const staged = await render(true);
	const candidateError = stdioSelection ? "PREVIEW_PASEO_STDIO_CANDIDATE_INVALID" : "PREVIEW_CLAUDE_PASEO_CANDIDATE_INVALID";
	assert(!previousCandidate || (!staged.values.claudePaseoCandidate && !staged.values.paseoStdioSelection), withdrawalError);
	assert(isDeepStrictEqual(stdioSelection, staged.values.paseoStdioSelection), candidateError);
	const checkCandidate = () => {
		assertMaterialsCurrent?.();
		assertCandidateMaterialsCurrent?.();
		if (staged.values.claudePaseoCandidate) {
			assert(selected !== "p1", candidateError);
			verifyPreviewCandidateRecordProtection(selected, namespace, kube);
			const revision = verifyPreviewClaudePaseoTarget(staged.values.claudePaseoCandidate, release, kube, helm);
			if (!stdioSelection) return revision;
		}
		if (stdioSelection) {
			verifyPreviewCandidateRecordProtection(selected, namespace, kube);
			return verifyPreviewPaseoStdioTarget(stdioSelection, release, kube, helm);
		}
	};
	const single = staged.values.claudePaseoCandidate || stdioSelection || previousStdio || pendingInstall ? undefined :
		await previewSingleAgentRelease(slot, staged, helm, kube, Boolean(installed));
	const initial = await gate(staged, true, initialWindow);
	if (initial?.reviewId) useMaterialWindow?.(initial);
	const initialRelay = initial && { ...initial.approval, pendingAt: Date.now() };
	let activeWindow: InitialWindow | undefined = initial;
	const beforeWrite = () => activeWindow?.check();
	const beforeSubmission = initial && beforeWrite;
	const markerWriter = beforeSubmission && initialSlotWriter(beforeSubmission);
	const pullSecret = { namespace, release, name: lane.images.pullSecret };
	let firstPull: object | undefined;
	const bootstrapPull = (documents: typeof staged.documents, phase: "pending" | "final") => {
		if (!initial) return bootstrapPreviewRegistryPull(pullSecret, documents, kube);
		beforeWrite();
		const { runId, attempt, installationSha256 } = initial.approval;
		const observed = bootstrapPreviewRegistryPull(pullSecret, documents, kube, {
			materials: assertMaterialsCurrent, runId, attempt, installationSha256,
			...(phase === "pending" ? { phase } : { phase, first: firstPull }),
		});
		beforeWrite();
		if (phase === "pending") firstPull = observed;
	};
	checkCandidate();
	let archive: string;
	if (interruptedInstall && !stdioSelection) {
		archive = join(work, "preview-candidate-planned-archive");
		writeFileSync(archive, interruptedInstall.archive, { flag: "wx", mode: 0o600 });
		restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, target.source.sha, interruptedInstall.archive);
	} else if (pendingInstall) {
		archive = join(work, "preview-withdrawal-planned-archive");
		writeFileSync(archive, pendingInstall.archive, { flag: "wx", mode: 0o600 });
		restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, pendingInstall.target.sourceSha, pendingInstall.archive);
	} else {
		const installedWithdrawalArchive = withdrawing?.source === target.source.sha ? verifiedWithdrawal?.archive : undefined;
		if (selected === "p3" && target.source.sha === p3Application && !initial && !stdioSelection &&
			!staged.values.claudePaseoCandidate && !installedWithdrawalArchive) assert(ordinary, invalid);
		ordinary?.readCurrent();
		if (!installedWithdrawalArchive) bootstrapPull(staged.documents, "pending");
		assertMaterialsCurrent?.();
		beforeWrite();
		archive = await measurePreviewTemplatePreflight({
			slot, release: target, chart: staged, work, env: mutationEnv, kube, log, assertMaterialsCurrent, ordinary,
			...(initial && { initialDeadline: initial.deadline, initialRelay, useMaterialWindow }),
			assertCandidateCurrent: staged.values.claudePaseoCandidate || stdioSelection ? checkCandidate : undefined,
			installedWithdrawalArchive, paseoStdioWriter,
		});
	}
	// Only a new named adoption consumes the four ordinary results. An
	// installed adoption was reconciled above. Withdrawal has its own basis.
	const named = selected === "p3" && target.source.sha === p3Application && stdioSelection
		? pinNamedP3Preflight(archive, current.deploymentPreflightResults, Math.min(stdioSelection.scope.validUntil,
			staged.values.claudePaseoCandidate?.validUntil ?? stdioSelection.scope.validUntil)) : undefined;
	if (staged.values.claudePaseoCandidate) {
		candidateBinding = previewClaudePaseoBindingFromArchive(named?.encoded ?? readFileSync(archive, "utf8"));
		assert(candidateBinding, candidateError);
	}
	if (stdioSelection) {
		paseoStdioBinding = previewPaseoStdioBindingFromArchive(named?.encoded ?? readFileSync(archive, "utf8"));
		assert(paseoStdioBinding, candidateError);
	}
	const activeBinding = paseoStdioBinding ?? candidateBinding;
	if (activeBinding) candidateAdoptionToken = randomBytes(32).toString("hex");
	// Only the initial measurement path can return here with a reviewed
	// pending render. All four results have been adopted. Check the pinned
	// Apply cap on both sides of rendering; keep the fresh final review
	// after rendering, before any registry challenge or submission.
	const renderWindow = initial?.reviewId ? {
		deadline: initial.deadline, reviewId: initial.reviewId,
		check: () => assert(initialRelay && initialRelay.pendingAt <= Date.now() && Date.now() < initial.deadline, invalid),
	} : initial;
	renderWindow?.check();
	report("deploy render");
	const final = await render(false);
	// Helm consumes the archive and the generated mounts as separate files.
	const checkPreflightFiles = () => {
		if (!ordinary && !named) return;
		const generated = final.valuesArgs.filter((file, i, args) => args[i - 1] === "-f" && basename(file) === "values.json");
		assert(generated.length === 1, invalid);
		let values;
		try { values = JSON.parse(privateBytesSync(generated[0]!).toString("utf8")); }
		catch { throw new Error(invalid); }
		assert(values?.postgres?.bootstrapInstallationId === (ordinary?.installationId ?? stdioSelection?.target.installationId) &&
			isDeepStrictEqual(values.deploymentRelease, target), invalid);
		ordinary?.beforeHelm(archive, values.configuration);
		named?.check(values.configuration);
	};
	const manifestSha256 = createHash("sha256").update(final.manifest).digest("hex");
	if (pendingInstall) assert(pendingInstall.manifestSha256 === manifestSha256, withdrawalError);
	const finalGate = await gate(final, false, renderWindow);
	if (initial) assert(isDeepStrictEqual(finalGate?.approval, initial.approval), invalid);
	activeWindow = finalGate;
	if (finalGate?.reviewId) useMaterialWindow?.(finalGate);
	if (activeBinding) {
		const api = current?.configuration?.api ?? {};
		assert(installed && !Object.hasOwn(api, "standard-template-target.json") && !Object.hasOwn(api, "standard-template-release.json"), candidateError);
	}
	const plan = publicationPlanForRender(current, final.values.values as HelmValues, final.manifest);
	const publicationPhase = (phase: "check" | "activate", args: string[] = []) => {
		if (!plan.length) return;
		execFileSync(process.execPath, [join(workspace, "deploy/ack/template-publication-run.ts"), phase, slot.kubeconfig,
			namespace, JSON.stringify(plan), ...args], { env, timeout: 5 * 60_000, stdio: ["ignore", "pipe", "pipe"] });
	};
	publicationPhase("check", [final.manifestPath]);
	single?.verifyRender?.(final);
	const objects = previewClusterInventory(final.manifest, namespace, release, kube);
	const inventory = join(work, "preview-planned-objects");
	writeFileSync(inventory, objects.objects.join("\n") + "\n", { flag: "wx", mode: 0o600 });
	const certificate = join(slot.laneRoot, "environments", selected, "certificate.json");
	const firstInstall = !installed;
	checkCandidate();
	if (activeBinding) {
		assert(selected !== "p1", candidateError);
		const { bytes, candidate, identity: scope } = await parseCandidate(activeBinding, Boolean(paseoStdioBinding));
		candidatePlan = {
			plan: hostedWriter(mutationEnv), slot: selected, namespaceUid,
			installationId: candidate.target.installationId, scopeSha256: scope.sha256,
			validUntil: scope.validUntil, source: candidate.scope.source,
			bindingSha256: previewCandidateSha256(bytes), archiveSha256: previewCandidateSha256(named?.encoded ?? readFileSync(archive)),
			installation: { archive: named?.encoded ?? readFileSync(archive, "utf8"), assemblySha256: adoptionAssemblySha256(final.valuesArgs),
				priorRevision: deployedPreviewRevision(slot), writer: hostedWriter(mutationEnv) },
		};
		if (interruptedInstall && !stdioSelection) {
			assert(pendingAdoption && isDeepStrictEqual(pendingAdoption.plan, {
				...candidatePlan, plan: pendingAdoption.plan.plan,
				installation: { ...candidatePlan.installation, writer: interruptedInstall.writer },
			}), candidateError);
			candidatePlan.plan = pendingAdoption.plan.plan;
		}
	}
	if (interruptedInstall) {
		assert(pendingAdoption && candidatePlan && !plan.length && !previousScope && !firstInstall, candidateError);
		const priorStdio = previewPaseoStdioBindingFromArchive(interruptedInstall.archive);
		await freshScope(pendingAdoption.plan, target, priorStdio);
		checkPreflightFiles();
		version = updateSlot("adoption-resume", namespace, release, {
			...mutationEnv, AGENT_INFRA_PREVIEW_CANDIDATE_PLAN: JSON.stringify(pendingAdoption.plan),
			AGENT_INFRA_PREVIEW_ADOPTION_MARKER_UID: pendingAdoption.markerUid,
			AGENT_INFRA_PREVIEW_ADOPTION_MARKER_VERSION: pendingAdoption.markerVersion,
			AGENT_INFRA_PREVIEW_CANDIDATE_RESUME_INSTALL: "true",
			...(stdioSelection && { AGENT_INFRA_PREVIEW_CANDIDATE_REMEASURED_PLAN: JSON.stringify(candidatePlan) }),
		}) as string;
	} else if (!pendingInstall) {
		assertMaterialsCurrent?.();
		checkState();
		ordinary?.checkDeployment();
		checkPreflightFiles();
		if (withdrawing) assert(verifiedWithdrawal?.revision === deployedPreviewRevision(slot), withdrawalError);
		beforeWrite();
		version = updateSlot("changing", namespace, release, withdrawalAdoption ? {
			...mutationEnv,
			AGENT_INFRA_PREVIEW_ADOPTION_MARKER_UID: withdrawalAdoption.markerUid,
			AGENT_INFRA_PREVIEW_ADOPTION_MARKER_VERSION: withdrawalAdoption.markerVersion,
		} : mutationEnv, markerWriter) as string;
	}
	let adoption: Omit<PreviewCandidateAdoptionReceiptV1, "markerUid"> | undefined;
	assert(typeof version === "string" && version, invalid);
	let verifiedRevision: number | undefined;
	let browserSiteEvidence: BrowserSiteEvidence | undefined;
	let startedSite = false;
	let watchExit: ReturnType<typeof watchClaudePaseoSignerExit> | undefined;
	try {
		checkState();
		let withdrawal: ClaudePaseoWithdrawal | undefined = pendingInstall;
		if (interruptedInstall) {
			assert(candidatePlan, candidateError);
			await freshScope(candidatePlan, target, paseoStdioBinding);
		} else if (!pendingInstall) {
			if (fixture || installed && previewBrowserSiteNeedsRetirement(namespace, namespaceUid, kube))
				retireBrowserSite(namespace, namespaceUid, kube, checkState);
			beforeWrite();
			runPreviewCertificate(["restore", selected, namespace, certificate, namespaceUid], mutationEnv, beforeSubmission);
			beforeWrite();
			single?.prepare(firstInstall);
			checkCandidate();
			bootstrapPull(final.documents, "final");
			checkState();
			withdrawal = previousCandidate
				? captureClaudePaseoWithdrawal({ current, namespace, namespaceUid, priorRevision: deployedPreviewRevision(slot),
					branch: target.source.branch, sourceSha: target.source.sha, writer: hostedWriter(mutationEnv), archive: readFileSync(archive, "utf8"), manifestSha256, kube, scope: verifiedWithdrawal?.scope })
				: undefined;
			assert(!withdrawal || !fixture && !plan.length &&
				![current, final.values.values].some(value => ["standard-template-target.json", "standard-template-release.json"]
					.some(key => Object.hasOwn(value?.configuration?.api ?? {}, key))), withdrawalError);
			beforeWrite();
			if (named) checkPreflightFiles();
			const fenced = updateSlot("helm-start", namespace, release, {
				...mutationEnv, AGENT_INFRA_PREVIEW_FIRST_INSTALL: String(firstInstall), AGENT_INFRA_PREVIEW_OBJECTS: inventory,
				...(withdrawal ? { AGENT_INFRA_PREVIEW_WITHDRAWAL: JSON.stringify(withdrawal) } : {}),
				...(candidatePlan ? { AGENT_INFRA_PREVIEW_CANDIDATE_PLAN: JSON.stringify(candidatePlan) } : {}),
			}, markerWriter, version);
			assert(typeof fenced === "string" && fenced, invalid);
			version = fenced;
		} else {
			assert(!plan.length && !activeBinding, withdrawalError);
			assert(pending, withdrawalError);
			assert(isDeepStrictEqual(
				{ ...verifyOriginalSigner(pending, pendingInstall.priorRevision), installationWriter: pendingInstall.installationWriter },
				pendingInstall,
			), withdrawalError);
			version = updateSlot("withdrawal-prepare", namespace, release, {
				...mutationEnv, AGENT_INFRA_PREVIEW_WITHDRAWAL: JSON.stringify(pendingInstall),
			}, undefined, version) as string;
			assert(typeof version === "string" && version, withdrawalError);
		}
		const targetArgs = ["upgrade", "--install", release, chart, ...namespaceArgs, ...final.valuesArgs,
			...(fixture ? ["--set-json", "browserAcceptanceSite=null"] : []),
			"--atomic", "--wait", "--history-max", "10"];
		assertMaterialsCurrent?.();
		if (firstInstall) {
			report("install PostgreSQL");
			beforeWrite();
			helm([...targetArgs, "--set", "bootstrap.databaseOnly=true", "--timeout", "10m"]);
			checkState();
		}
		checkCandidate();
		report("apply Helm");
		if (withdrawal) watchExit = watchClaudePaseoSignerExit(withdrawal, slot.kubeconfig, env);
		try {
			beforeWrite();
			checkPreflightFiles();
			helm([...targetArgs, "--set-file", "deploymentPreflightResults=" + archive, "--timeout", "45m"]);
		} finally {
			if (withdrawal && watchExit) {
				const timer = setTimeout(() => watchExit?.stop(), 5_000);
				const exit = await watchExit.result.finally(() => clearTimeout(timer));
				if (exit) withdrawal = recordSignerExit(withdrawal, exit);
			}
		}
		assert(!withdrawal || withdrawal.exit, withdrawalError);
		beforeWrite();
		helm(["test", release, ...namespaceArgs, "--timeout", "5m"]);
		if (plan.length) {
			const deployed = JSON.parse(helm(["get", "values", release, ...namespaceArgs, "-o", "json"]));
			const livePlan = publicationPlan(deployed, deployed);
			const pinnedFields = ["publicationId", "imageDigest", "catalogRevision", "deploymentRef", "origin", "successorOf"] as const;
			for (const expected of plan.filter(item => !item.retiring)) {
				const live = livePlan.find(item => item.templateId === expected.templateId);
				assert(live && pinnedFields.every(field => live[field] === expected[field]), "PREVIEW_PUBLICATION_CHANGED");
			}
			assertMaterialsCurrent?.();
			beforeWrite();
			publicationPhase("activate");
		}
		assertMaterialsCurrent?.();
		single?.publish();
		const revision = deployedPreviewRevision(slot);
		const manifest = helm(["get", "manifest", release, ...namespaceArgs, "--revision", String(revision)]);
		let liveCandidateRoles;
		if (activeBinding) {
			assert(candidatePlan?.installation, candidateError);
			if (paseoStdioBinding || selected === "p3")
				assert(revision === candidatePlan.installation.priorRevision + 1, candidateError);
			if (paseoStdioBinding) {
				const installedValues = valuesAt(revision);
				assert(["api", "worker"].every(role => isDeepStrictEqual(installedValues.configuration?.[role], final.values.values.configuration[role])) &&
					isDeepStrictEqual(installedValues.deploymentRelease, target) &&
					installedValues.deploymentPreflightResults === candidatePlan.installation.archive &&
					installedValues.deploymentPreflightResults === readFileSync(archive, "utf8") &&
					isDeepStrictEqual(previewChartDocuments(manifest, namespace),
						previewChartDocuments(final.manifest, namespace).filter(object => !object.metadata.annotations?.["helm.sh/hook"])), candidateError);
			}
			liveCandidateRoles = await verifyCandidateRoles(manifest, final.values.values, candidatePlan,
				candidatePlan.installation.archive, target, true);
		}
		report("verify workers");
		await verifyPreviewWorkers(slot, target, namespaceUid, manifest, approved.ingressClassName, kube);
		verifyPreviewPreflight(slot, revision, archive);
		if (fixture && browserSite) {
			report("verify browser acceptance site");
			const projected = await render(false, revision);
			const stillRegistered = () => {
				checkState();
				assertMaterialsCurrent?.();
				assert(Date.parse(fixture.expiresAt) > Date.now(), "PREVIEW_BROWSER_SITE_INVALID");
				verifyBrowserSiteAdmission(browserSite, namespaceUid, kube);
			};
			startedSite = true;
			installBrowserSite(fixture, projected.documents, revision, kube, stillRegistered);
			stillRegistered();
			browserSiteEvidence = await verifyPreviewBrowserSite(fixture, revision, kube);
			stillRegistered();
		}
		checkState();
		const runtimeRevision = checkCandidate();
		if (activeBinding) {
			assert(liveCandidateRoles && runtimeRevision && candidatePlan, candidateError);
			adoption = await adoptionReceipt(activeBinding, readFileSync(archive, "utf8"), revision, manifest,
				runtimeRevision, liveCandidateRoles, candidatePlan, candidatePlan.installation?.writer ?? candidatePlan.plan,
				hostedWriter(mutationEnv), Boolean(paseoStdioBinding));
		}
		if (withdrawal) verifyWithdrawal(withdrawal);
		verifiedRevision = revision;
		return { revision, sourceSha: target.source.sha as string };
	} finally {
		watchExit?.stop();
		if (startedSite && verifiedRevision === undefined) {
			try { retireBrowserSite(namespace, namespaceUid, kube, checkState); }
			catch { report("preview browser acceptance site retirement incomplete"); }
		}
		try {
			if (previousCandidate && !verifiedRevision && selected !== "p1") {
				const previous = readPreviousPreviewCandidateAdoption(namespace, namespaceUid, kube);
				if (previous) {
					const error = "PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE";
					assert(!fixture, error);
					checkState();
					verifyPreviewCandidateRecordProtection(selected, namespace, kube);
					const revision = deployedPreviewRevision(slot);
					const current = JSON.parse(helm(["get", "values", release, ...namespaceArgs, "--revision", String(revision), "-o", "json"]));
					const stdio = current.configuration?.worker?.[paseoStdioBindingFile];
					const encoded = stdio ?? current.configuration?.worker?.["claude-paseo-candidate-binding.json"];
					const archived = current.deploymentPreflightResults;
					const scope = readInstalledClaudePaseoScope(current)?.candidate;
					assert((scope || stdio) && typeof encoded === "string" &&
						typeof archived === "string" && previewCandidateSha256(archived) === previous.archiveSha256 &&
						current.previewSlot?.runId === previous.installed.runId &&
						current.previewSlot?.attempt === previous.installed.attempt &&
						current.previewSlot?.sourceSha === previous.source &&
						current.deploymentRelease?.source?.sha === previous.source, error);
					const manifest = helm(["get", "manifest", release, ...namespaceArgs, "--revision", String(revision)]);
					const roles = await verifyCandidateRoles(manifest, current, previous, archived, current.deploymentRelease, true);
					await verifyPreviewWorkers(slot, current.deploymentRelease, namespaceUid, manifest, approved.ingressClassName, kube);
					const archive = join(work, "preview-candidate-rollback-archive");
					writeFileSync(archive, archived, { mode: 0o600, flag: "wx" });
					restoreClaudePaseoWithdrawalArchive(slot.laneRoot, selected, previous.source, archived);
					verifyPreviewPreflight(slot, revision, archive);
					checkState();
					assertMaterialsCurrent?.();
					const runtime = await freshScope(previous, current.deploymentRelease, stdio);
					assert(runtime && deployedPreviewRevision(slot) === revision, error);
					adoption = await adoptionReceipt(encoded, archived, revision, manifest, runtime, roles, previous,
						previous.installed, hostedWriter(mutationEnv), Boolean(stdio));
				}
			}
		} catch {
			// Rollback must leave candidate admission closed when the original evidence is missing or changed.
			adoption = undefined;
		}
		// Unknown acceptance permits the original status reads, never a new
		// marker patch or an inferred handoff after the authority has gone.
		try { updateSlot("reconcile", namespace, release, mutationEnv, markerWriter, version, verifiedRevision, browserSiteEvidence, adoption); }
		catch (error) { if (verifiedRevision !== undefined) throw error; }
	}
}

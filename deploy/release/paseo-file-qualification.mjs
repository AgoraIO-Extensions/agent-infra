import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { paseoAuthorizationRefusals } from "../../tests/support/runtime-file-bridge-probe.mjs";

const runtimeDriver = Object.freeze({ claude: "claude", opencode: "acp" });
const digest = /^sha256:(?!0{64}$)[a-f0-9]{64}$/;
const invalid = () => new Error("PASEO_FILE_QUALIFICATION_INVALID");

export async function admitPaseoFileQualification({ role, imageDigest, browser, projection }) {
	const { validateRuntimeModelProjectionV4, runtimeModelInjectionV4 } = await import(
		"../../packages/model-catalog/dist/index.mjs"
	);
	const { BrowserCapabilityDeclarationV1Schema } = await import(
		"../../packages/contracts/dist/runtime/index.mjs"
	);
	try {
		if (!Object.hasOwn(runtimeDriver, role) || !digest.test(imageDigest))
			throw invalid();
		const validated = validateRuntimeModelProjectionV4(projection);
		const binding = validated.standardTemplateBinding;
		if (binding.templateId !== role || binding.driver !== runtimeDriver[role] ||
			binding.imageDigest !== imageDigest || binding.transport !== "paseo-sdk-pod")
			throw invalid();
		const declaration = BrowserCapabilityDeclarationV1Schema.parse(browser);
		const { operations, policy } = declaration;
		if (!["navigate", "observe", "files", "side_effects"].every((operation) => operations.includes(operation)) ||
			policy.maxUploadBytes <= 0 || policy.maxDownloads <= 0 ||
			policy.maxDownloadBytes <= 0 || policy.maxScreenshotBytes <= 0)
			throw invalid();
		const { configuration } = runtimeModelInjectionV4(validated);
		const parsed = JSON.parse(configuration);
		const defaultOption = parsed.modelOptions.find((option) =>
			option.modelOptionId === parsed.defaultModelOptionId);
		const modelEndpoint = new URL(defaultOption.endpoint);
		if (modelEndpoint.protocol !== "https:" ||
			!/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(modelEndpoint.hostname) ||
			!modelEndpoint.hostname.includes(".") ||
			[3000, 3001, 3003, 37651].includes(Number(modelEndpoint.port)) ||
			!policy.allowedOrigins.length)
			throw invalid();
		return {
			role,
			driver: binding.driver,
			transport: binding.transport,
			imageDigest,
			agentId: validated.agentId,
			configurationRevision: validated.configurationRevision,
			fingerprint: validated.fingerprint,
			configVersion: parsed.configVersion,
			configuration,
			configurationSha256: createHash("sha256").update(configuration).digest("hex"),
			declaration,
			declarationSha256: createHash("sha256").update(JSON.stringify(declaration)).digest("hex"),
			modelEndpoint,
			authentication: defaultOption.authentication,
		};
	} catch {
		throw invalid();
	}
}

export async function paseoBrowserHosts(admission, resolve = lookup) {
	const { ipv4ReservedRanges, ipv6ReservedRanges } = await import(
		"../../packages/contracts/dist/workload/index.mjs"
	);
	const reservedV4 = new BlockList();
	const reservedV6 = new BlockList();
	for (const [address, bits] of ipv4ReservedRanges)
		reservedV4.addSubnet(address, bits, "ipv4");
	for (const [address, bits] of ipv6ReservedRanges)
		reservedV6.addSubnet(address, bits, "ipv6");
	const globalV6 = new BlockList();
	globalV6.addSubnet("2000::", 3, "ipv6");
	const isPublic = (address) => {
		const family = isIP(address);
		return family === 4 ? !reservedV4.check(address, "ipv4")
			: family === 6 && globalV6.check(address, "ipv6") && !reservedV6.check(address, "ipv6");
	};
	const hosts = new Set(admission.declaration.policy.allowedOrigins.map((origin) => new URL(origin).hostname));
	return Promise.all([...hosts].map(async (host) => {
		if (host === admission.modelEndpoint.hostname || host === "localhost")
			throw invalid();
		const addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
		const records = [...new Set(addresses.map(({ address }) => address))];
		if (!records.length || records.some((address) => !isPublic(address))) throw invalid();
		return { host, addresses: records, resolvedAt: new Date().toISOString() };
	}));
}

const hexDigest = /^[a-f0-9]{64}$/;
const adapters = { claude: "claude-query", opencode: "generic-acp" };

export async function readPaseoQualificationProjection(path) {
	try {
		const identity = await stat(path);
		if (!identity.isFile() || identity.size > 32_768) throw invalid();
		return JSON.parse(await readFile(path, "utf8"));
	} catch {
		throw invalid();
	}
}

export async function validatePaseoFileProbe(evidence, admission, window) {
	const { RuntimeBrowserCapabilityProbeEvidenceV1Schema } = await import(
		"../../packages/contracts/dist/runtime/index.mjs"
	);
	const expectedBinding = {
		template: admission.role,
		path: "paseo-sdk",
		adapter: adapters[admission.role],
	};
	const attachments = evidence?.attachments;
	const results = evidence?.resultFiles;
	const { requestId, issuedAt, expiresAt, ...browser } = evidence?.browserProbe ?? {};
	const probe = RuntimeBrowserCapabilityProbeEvidenceV1Schema.parse(browser);
	const verifiedAt = Date.parse(probe.conformance.verifiedAt);
	const operation = evidence?.operation;
	const recovery = evidence?.recovery;
	const observed = recovery?.before;
	if (!evidence ||
		!isDeepStrictEqual(evidence.runtimeDriverBinding, expectedBinding) ||
		evidence.transport !== admission.transport ||
		evidence.configurationRevision !== admission.configurationRevision ||
		evidence.fingerprint !== admission.fingerprint ||
		evidence.configVersion !== admission.configVersion ||
		evidence.configurationSha256 !== admission.configurationSha256 ||
		evidence.declarationSha256 !== admission.declarationSha256 ||
		typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId) ||
		probe.capabilityVersion !== admission.declaration.capabilityVersion ||
		probe.provenance.imageDigest !== admission.imageDigest ||
		probe.conformance.manifestDigest !== admission.imageDigest ||
		!probe.operations.includes("files") || !probe.conformance.operations.includes("files") ||
		!isDeepStrictEqual(evidence.screenshotLimit, { limitBytes: 1, files: false }) ||
		!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) ||
		expiresAt - issuedAt !== 30_000 || issuedAt < window.start ||
		!(verifiedAt >= issuedAt && verifiedAt < expiresAt && verifiedAt <= window.end) ||
		!operation || !operation.conversationId || !operation.executionId || !operation.turnId ||
		operation.operationId !== operation.executionId ||
		!hexDigest.test(operation.hostSessionRefSha256) ||
		!isDeepStrictEqual(probe.binding, {
			agentId: admission.agentId, sessionId: operation.conversationId,
			sessionGeneration: 1, resourceFence: 1, workloadRevision: 1, imageDigest: admission.imageDigest,
		}) ||
		!isDeepStrictEqual(evidence.authorizationCases, paseoAuthorizationRefusals) ||
		attachments?.status !== "passed" || attachments.source !== "runtime-file-exchange-read" ||
		!hexDigest.test(attachments.sha256) ||
		results?.status !== "passed" || results.source !== "runtime-file-exchange-result-completion" ||
		results.sha256 !== attachments.sha256 || typeof results.fileId !== "string" || !results.fileId ||
		evidence.terminal !== "completed" ||
		recovery?.hostRestart !== true || recovery.modelRequests !== 0 || recovery.fileRequests !== 0 ||
		!Number.isSafeInteger(observed?.eventCount) || observed.eventCount < 2 ||
		!hexDigest.test(observed.eventsSha256) || observed.terminal !== evidence.terminal ||
		observed.resultFileId !== results.fileId || !isDeepStrictEqual(observed, recovery.after) ||
		!Number.isSafeInteger(evidence.isolatedRelay?.localModelRequests) ||
		evidence.isolatedRelay.localModelRequests <= 0 ||
		evidence.isolatedRelay.resolution !== "loopback" ||
		evidence.isolatedRelay.browserDns !== "resolved-public-addresses" ||
		!isDeepStrictEqual(evidence.isolatedRelay.interfaces, ["lo"]) ||
		evidence.isolatedRelay.tls !== "probe-ca" ||
		evidence.isolatedRelay.externalModelRequests !== 0)
		throw invalid();
	return expectedBinding;
}

/**
 * Prepare one row for the existing reviewed providerCapabilityEvidence input.
 * File qualification is independent of the reviewed four base capability facts.
 */
export async function projectPaseoFileCapabilityEvidence({
	evidenceBytes, receipt, qualificationRun, projection, browser,
	browserScope, browserRelease, reviewedEvidence, now = Date.now(),
}) {
	const { BrowserReleaseCandidateV1Schema } = await import("../../packages/contracts/dist/runtime/index.mjs");
	const { browserConformanceRelease } = await import("../../packages/platform-core/dist/index.mjs");
	try {
		if (!Buffer.isBuffer(evidenceBytes) || evidenceBytes.length > 1_048_576)
			throw invalid();
		const evidence = JSON.parse(evidenceBytes);
		const { role, digest: imageDigest } = evidence.image;
		const admission = await admitPaseoFileQualification({ role, imageDigest, browser, projection });
		const scope = BrowserReleaseCandidateV1Schema.parse(browserScope);
		const authorized = browserConformanceRelease(browserRelease, scope.source);
		const publishedReference = `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-${role}@${imageDigest}`;
		const workflow = ".github/workflows/qualify-runtime-file-bridge.yml";
		const repo = "AgoraIO-Extensions/agent-infra";
		const run = receipt.run;
		const driver = evidence.fileBridgeOrigin?.drivers?.[0];
		const window = { start: Date.parse(qualificationRun.run_started_at), end: Date.parse(qualificationRun.updated_at) };
		const imageReceipt = receipt.image;
		const installation = driver?.installation;
		if (evidence.schemaVersion !== 1 ||
			evidence.kind !== "runtime-image-file-bridge-qualification" ||
			evidence.status !== "passed" || evidence.sourceRelation?.imageSourceInToolHistory !== true ||
			evidence.tool?.sourceDirty !== false || !/^[a-f0-9]{40}$/.test(evidence.tool.commitSha) ||
			!/^[a-f0-9]{40}$/.test(evidence.tool.sourceTree) ||
			receipt.toolSource?.commit !== evidence.tool.commitSha || receipt.toolSource?.tree !== evidence.tool.sourceTree ||
			evidence.image.platform !== "linux/amd64" ||
			evidence.image.role !== role || !digest.test(evidence.image.imageId) ||
			evidence.image.repository !== publishedReference.split("@")[0] ||
			imageReceipt?.id !== evidence.image.imageId || imageReceipt.os !== "linux" ||
			imageReceipt.architecture !== "amd64" || imageReceipt.revision !== evidence.image.sourceCommit ||
			imageReceipt.standardTemplate !== role || !imageReceipt.repoDigests?.includes(publishedReference) ||
			!digest.test(evidence.image.codexReleaseSha256) ||
			installation?.codexReleaseSha256 !== evidence.image.codexReleaseSha256 ||
			installation.architecture !== "amd64" || installation.platform !== "linux" ||
			!digest.test(installation.runtimeHostEntrySha256) || !digest.test(installation.startScriptSha256) ||
			evidence.image.sourceRepository !== `https://github.com/${repo}` ||
			evidence.image.sourceCommit !== scope.source ||
			evidence.image.reference !== publishedReference ||
			evidence.fileBridgeOrigin?.namespace !== scope.namespace ||
			evidence.fileBridgeOrigin?.imageReference !== publishedReference ||
			evidence.fileBridgeOrigin?.role !== role ||
			evidence.fileBridgeOrigin?.consumer !== "runtime-host" ||
			evidence.fileBridgeOrigin?.cleanup?.status !== "passed" ||
			evidence.fileBridgeOrigin.drivers?.length !== 1 ||
			evidence.fileBridgeOrigin.drivers[0].status !== "passed" ||
			evidence.fileBridgeOrigin.drivers[0].driver !== admission.driver ||
			evidence.boundary?.network !== "shared-loopback" ||
			evidence.boundary.externalModelRequests !== 0 ||
			!(window.start < window.end && window.end <= now) ||
			scope.validUntil <= now || scope.namespace === "agent-infra" ||
			authorized.release.source.releaseRun !== scope.releaseRun ||
			authorized.release.source.attempt !== scope.attempt ||
			authorized.imageDigests[role] !== imageDigest ||
			receipt.schemaVersion !== 1 || receipt.kind !== "runtime-image-file-bridge-qualification-run" ||
			receipt.status !== "passed" || receipt.evidenceBoundToInputs !== true ||
			receipt.inputs.image !== publishedReference || receipt.inputs.imageSourceSha !== scope.source ||
			receipt.inputs.role !== role || receipt.inputs.namespace !== scope.namespace ||
			receipt.inputs.platform !== "linux/amd64" ||
			receipt.inputs.toolSourceSha !== evidence.tool.commitSha ||
			receipt.inputs.paseoProjectionSha256 !==
				createHash("sha256").update(JSON.stringify(projection)).digest("hex") ||
			receipt.files["evidence.json"] !== `sha256:${createHash("sha256").update(evidenceBytes).digest("hex")}` ||
			run.repository !== repo || run.event !== "workflow_dispatch" || run.ref !== "refs/heads/main" ||
			run.workflowRef !== `${repo}/${workflow}@refs/heads/main` ||
			!Number.isSafeInteger(qualificationRun.id) || qualificationRun.id <= 0 ||
			!Number.isSafeInteger(qualificationRun.run_attempt) || qualificationRun.run_attempt <= 0 ||
			String(qualificationRun.id) !== run.id || String(qualificationRun.run_attempt) !== run.attempt ||
			qualificationRun.repository?.full_name !== repo || qualificationRun.head_repository?.full_name !== repo ||
			qualificationRun.event !== run.event || qualificationRun.head_branch !== "main" ||
			qualificationRun.head_sha !== run.workflowSha ||
			![workflow, workflow + "@main", workflow + "@refs/heads/main"].includes(qualificationRun.path) ||
			qualificationRun.status !== "completed" || qualificationRun.conclusion !== "success")
			throw invalid();
		const network = evidence.fileBridgeOrigin.browserHosts;
		if (!Array.isArray(network) || network.some(({ resolvedAt }) =>
			!(Date.parse(resolvedAt) >= window.start && Date.parse(resolvedAt) <= window.end)))
			throw invalid();
		const hosts = await paseoBrowserHosts(admission, async (hostname) =>
			network.find(({ host }) => host === hostname)?.addresses.map((address) => ({ address })) ?? []);
		if (!isDeepStrictEqual(hosts.map(({ host, addresses }) => ({ host, addresses })),
			network.map(({ host, addresses }) => ({ host, addresses }))))
			throw invalid();
		const runtimeDriverBinding = await validatePaseoFileProbe(driver.paseo, admission, window);
		if (!isDeepStrictEqual(reviewedEvidence.runtimeDriverBinding, runtimeDriverBinding) ||
			reviewedEvidence.imageDigest !== imageDigest ||
			reviewedEvidence.configurationRevision !== admission.configurationRevision ||
			reviewedEvidence.configVersion !== admission.configVersion ||
			reviewedEvidence.conformance !== "passed" || reviewedEvidence.probe !== "passed" ||
			reviewedEvidence.recovery !== "supported" || reviewedEvidence.result !== "confirmed")
			throw invalid();
		return {
			runtimeDriverBinding, imageDigest,
			configurationRevision: admission.configurationRevision,
			configVersion: admission.configVersion,
			conformance: reviewedEvidence.conformance,
			probe: reviewedEvidence.probe,
			recovery: reviewedEvidence.recovery,
			result: reviewedEvidence.result,
			attachments: "passed",
			resultFiles: "passed",
		};
	} catch {
		throw invalid();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const [evidencePath, receiptPath, runPath, projectionPath, browserPath,
			scopePath, releasePath, reviewedPath, ...extra] = process.argv.slice(2);
		if (!reviewedPath || extra.length) throw invalid();
		const evidenceBytes = await readFile(evidencePath);
		const [receipt, qualificationRun, projection, browser, browserScope, browserRelease, reviewedEvidence] =
			await Promise.all([receiptPath, runPath, projectionPath, browserPath, scopePath, releasePath, reviewedPath]
				.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
		console.info(JSON.stringify(await projectPaseoFileCapabilityEvidence({
			evidenceBytes, receipt, qualificationRun, projection, browser, browserScope, browserRelease, reviewedEvidence,
		}), null, 2));
	} catch {
		console.error("PASEO_FILE_QUALIFICATION_INVALID");
		process.exitCode = 1;
	}
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { decodeHelmRelease } from "./copy-helm-history.ts";
import { receiverTime } from "./historical-ordinary-readback-records.ts";
import type { OrdinaryManifestArchive } from "./ordinary-manifest-revision.ts";
import { historicalMeasurementAttempts, measurementAdoptionTimes, preflightArchiveSha256 } from "./preflight-attempts.ts";
import { pack, profileKey, snapshotAdoptionKeys, unpack, type ResultSnapshot } from "./preflight-results.ts";

export type AuditTarget = { cluster: string; region: string };
export const helmHistoryReadRoute = /^\/api\/v1\/namespaces\/(agent-infra|agent-infra-helm-history)\/secrets(?:\/(sh\.helm\.release\.v1\.agent-infra\.v(?:16[1-9]|17[0-6])))?$/u;
export type HelmAuditRecord = {
	name: string; namespace: string; uid?: string; resourceVersion?: string;
	labelsSha256: string; status?: string; releaseSha256?: string; empty: boolean;
	reservation?: string; refresh?: string; installable: boolean;
	manifestArchive?: OrdinaryManifestArchive & { apiReplicas: number };
};
type HelmAuditFacts = {
	name: string; namespace: string; uid?: string; resourceVersion?: string;
	type?: string; labelsSha256?: string; payloadSha256?: string | null;
	reservation?: string | null; refresh?: string | null;
};
type StatusFacts = { code?: number; status?: string; details?: {
	name?: string; namespace?: string; group?: string; kind?: string; uid?: string;
} };
type SecretIdentity = { name?: string; namespace?: string; uid?: string; apiVersion?: string; kind?: string; type?: string; label?: string };
export type AuditEvent = {
	auditID: string;
	stage: string;
	verb: string;
	requestURI: string;
	user: { username: string; groups?: string[]; extra?: Record<string, string[]> };
	impersonatedUser?: { username: string };
	requestReceivedTimestamp: string;
	stageTimestamp: string;
	responseStatus?: StatusFacts & { code: number };
	objectRef?: { resource: string; namespace?: string; name?: string; uid?: string; resourceVersion?: string;
		apiGroup?: string; apiVersion?: string; subresource?: string };
	installationId?: string;
	objectResponse?: { name: string; namespace: string; uid: string; resourceVersion: string;
		apiVersion?: string; kind?: string; creationTimestamp?: string };
	resultPublication?: { previousVersion: string; content: string; source: string; firstArchive: string };
	measurementLedger?: { uid: string; previousVersion: string; content: string; resultBytes: string | undefined;
		attempts: ReturnType<typeof historicalMeasurementAttempts>["attempts"]; adopted?: {
			source: string; firstArchive: string; ledgerArchive: string;
			measurements: ReturnType<typeof archivedMeasurementProof>;
		} };
	resultBytes?: string;
	stagingHistory?: { preconditions?: { uid: string; resourceVersion: string };
		request?: HelmAuditRecord; response?: HelmAuditRecord; responseFacts?: HelmAuditFacts };
	logListExhausted?: boolean;
	logListInventory?: { resourceVersion: string; objects: Array<[string, string, string, string]> };
	helmListInventory?: { resourceVersion: string; objects: Array<[string, string, string, string]> };
	helmListFacts?: HelmAuditFacts[];
	logDeletion?: { uid: string; resourceVersion: string };
	deleteDryRun?: boolean;
	deleteResponse?: { status: StatusFacts } | { secret: SecretIdentity };
	logSaveRequest?: SecretIdentity;
	logSaveResponse?: SecretIdentity;
	authorization?: { decision: string; reason?: string };
	resultData?: { content: string; unrelated: string; archives: string[];
		ledger: ReturnType<typeof historicalMeasurementAttempts> };
};

const maxPages = 100;
const trackedNamespaces = ["agent-infra", "agent-infra-deployer", "agent-infra-deploy-logs", "agent-infra-helm-history", "kube-system"];
const stagedClusterResources = [
	"clusterroles.rbac.authorization.k8s.io", "clusterrolebindings.rbac.authorization.k8s.io",
	"mutatingadmissionpolicies.admissionregistration.k8s.io", "mutatingadmissionpolicybindings.admissionregistration.k8s.io",
	"validatingadmissionpolicies.admissionregistration.k8s.io", "validatingadmissionpolicybindings.admissionregistration.k8s.io",
];
export function stagingWorkloadAuditCovered(resource: string, namespace?: string) {
	return namespace ? trackedNamespaces.includes(namespace) : resource === "namespaces" || stagedClusterResources.includes(resource);
}
type CloudQuery = (args: string[]) => any;
const timestamp = (value: number) => new Date(Math.floor(value / 1000) * 1000).toISOString().replace(".000Z", "Z");

function managementEvents(query: CloudQuery, target: AuditTarget, resource: string, from: number, through: number) {
	const recorded = new Set<string>();
	let token = "";
	for (let page = 0; page < maxPages; page++) {
		const response = query(["actiontrail", "LookupEvents", "--region", target.region, "--MaxResults", "50",
			"--StartTime", timestamp(from), "--EndTime", timestamp(through), "--LookupAttribute.1.Key", "ResourceName",
			"--LookupAttribute.1.Value", resource, ...(token ? ["--NextToken", token] : [])]);
		assert(typeof response?.RequestId === "string" && response.RequestId && Array.isArray(response.Events),
			"ACK management history unavailable");
		for (const entry of response.Events) {
			const event = typeof entry === "string" ? JSON.parse(entry) : entry;
			const raw = typeof event.Event === "string" ? JSON.parse(event.Event) : event;
			assert(raw && typeof raw.eventId === "string" && !recorded.has(raw.eventId) &&
				typeof raw.eventName === "string" && Number.isFinite(Date.parse(raw.eventTime)),
				"ACK management history entry unavailable");
			recorded.add(raw.eventId);
			assert(!/(restore|recover|recreat|delet|creat|audit|logstore|backup|snapshot|etcd|update|modif)/iu.test(raw.eventName) ||
				/^(get|list|describe|lookup)/iu.test(raw.eventName), "ACK management history changes the audited installation");
		}
		if (!response.NextToken) return;
		assert(typeof response.NextToken === "string" && response.NextToken !== token, "ACK management history pagination changed");
		token = response.NextToken;
	}
	throw new Error("ACK management history truncated");
}

function archivedMeasurementProof(result: ResultSnapshot) {
	const image = /^sha256:[a-f0-9]{64}$/u;
	const parse = (value: string | undefined) => {
		try { return value === undefined ? undefined : JSON.parse(Buffer.from(value, "base64").toString("utf8")); }
		catch { return undefined; }
	};
	const templates = snapshotAdoptionKeys(result).map(key => {
		const receipt = parse(result.files[key]);
		const id = key.slice("api/template-validation-".length, -".json".length);
		if (receipt?.kind !== "adopted-template-validation" || receipt.schemaVersion !== 2 ||
			receipt.candidate?.templateId !== id || !image.test(receipt.candidate?.imageDigest)) return;
		return { id, candidate: receipt.candidate, digest: receipt.adoption?.provenance?.candidateFileSha256 };
	});
	const profiles = parse(result.files[profileKey]);
	const activeImages = templates.map(template => template?.candidate.imageDigest);
	return {
		candidates: Object.fromEntries(templates.flatMap(template => {
			if (!template || !/^[a-f0-9]{64}$/u.test(template.digest)) return [];
			const raw = result.files[`evidence/template-validation/${template.id}/candidate.json`];
			const candidate = parse(raw);
			const digest = raw && createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex");
			return digest === template.digest && candidate?.sourceCommit === result.source &&
				isDeepStrictEqual(candidate, template.candidate)
				? [[digest, { executionId: candidate.executionId, imageDigest: candidate.imageDigest,
					times: measurementAdoptionTimes(result, digest) }]] : [];
		})),
		capacity: Object.fromEntries(Object.entries(result.files).flatMap(([key, value]) => {
			const digest = /^evidence\/capacity\/([a-f0-9]{64})\.json$/u.exec(key)?.[1];
			if (!digest || createHash("sha256").update(Buffer.from(value, "base64")).digest("hex") !== digest) return [];
			const receipt = parse(value);
			if (receipt?.schemaVersion !== 1 || receipt.scope !== "ack-runtime-capacity" ||
				receipt.sourceCommit !== result.source || receipt.terminalStatus !== "completed" || !image.test(receipt.imageDigest)) return [];
			const retained = activeImages.every(active => active && active !== receipt.imageDigest) &&
				Array.isArray(profiles) && profiles.some(profile => profile?.schemaVersion === 1 &&
					profile.maximumConcurrentExecutions === 1 && profile.imageDigest === receipt.imageDigest &&
					profile.conformanceEvidenceHash === digest &&
					profile.resourceConfigurationHash === receipt.resourceConfigurationHash &&
					/^[a-f0-9]{64}$/u.test(receipt.resourceConfigurationHash));
			return [[digest, { imageDigest: receipt.imageDigest, retained }]];
		})),
	};
}

function labelsDigest(labels: unknown) {
	return createHash("sha256").update(JSON.stringify(Object.entries(labels ?? {})
		.sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}

function installedManifest(encoded: string, status: string) {
	try {
		const { version, info, manifest, config } = decodeHelmRelease(encoded);
		if (typeof manifest !== "string" || !Number.isSafeInteger(version) || info?.status !== status) return;
		const documents = parseAllDocuments(manifest);
		if (documents.some(document => document.errors.length)) return;
		const deployments = documents.map(document => document.toJSON()).filter(object => object?.apiVersion === "apps/v1" &&
			object.kind === "Deployment" && object.metadata?.name === "agent-infra-api" &&
			(!object.metadata.namespace || object.metadata.namespace === "agent-infra"));
		const replicas = deployments[0]?.spec?.replicas;
		if (deployments.length !== 1 || !Number.isSafeInteger(replicas) || replicas < 1) return;
		const description = typeof info.description === "string" && info.description.startsWith("Rollback to ")
			? /^Rollback to [1-9][0-9]*$/u.exec(info.description)?.[0] ?? "Rollback to invalid" : undefined;
		return { version, info: { description }, apiReplicas: replicas as number,
			manifest: createHash("sha256").update(manifest).digest("hex"),
			values: createHash("sha256").update(JSON.stringify(config ?? null)).digest("hex") };
	} catch { /* A missing or unreadable manifest cannot establish the replica budget. */ }
}

function helmAuditRecord(row: any): HelmAuditRecord | undefined {
	if (row?.apiVersion !== "v1" || row.kind !== "Secret" || row.type !== "helm.sh/release.v1" ||
		typeof row.metadata?.name !== "string" || typeof row.metadata.namespace !== "string" ||
		row.immutable === true || row.metadata.deletionTimestamp || row.stringData !== undefined) return;
	const data = Object.keys(row.data ?? {});
	const labels = Object.keys(row.metadata.labels ?? {});
	const annotations = row.metadata.annotations;
	const status = row.metadata.labels?.status;
	const manifestArchive = row.metadata.namespace === "agent-infra" && ["deployed", "superseded"].includes(status) &&
		data.length === 1 && typeof row.data?.release === "string" ? installedManifest(row.data.release, status) : undefined;
	return { name: row.metadata.name, namespace: row.metadata.namespace, uid: row.metadata.uid,
		resourceVersion: row.metadata.resourceVersion, labelsSha256: labelsDigest(row.metadata.labels),
		status, empty: data.length === 0 && labels.length === 0,
		releaseSha256: data.length === 1 && typeof row.data?.release === "string" && row.data.release
			? createHash("sha256").update(row.data.release).digest("hex") : undefined,
		reservation: annotations?.["agent-infra.agora.io/helm-history-copy"],
		refresh: annotations?.["agent-infra.agora.io/helm-history-refresh"],
		...(manifestArchive && { manifestArchive }),
		installable: data.length === 1 && typeof row.data?.release === "string" &&
			!!row.data.release && typeof row.metadata.labels?.status === "string" };
}

function helmAuditFacts(row: any, fallback?: { name: string; namespace: string }): HelmAuditFacts | undefined {
	const metadata = row?.metadata;
	const name = metadata?.name ?? fallback?.name;
	const namespace = metadata?.namespace ?? fallback?.namespace;
	if (!metadata || typeof name !== "string" || typeof namespace !== "string") return;
	const release = row.data?.release;
	const annotations = metadata.annotations;
	return {
		name, namespace, uid: metadata.uid, resourceVersion: metadata.resourceVersion,
		type: row.type, labelsSha256: metadata.labels === undefined ? undefined : labelsDigest(metadata.labels),
		payloadSha256: row.data === undefined ? undefined : Object.keys(row.data ?? {}).length === 1 && typeof release === "string" && release
			? createHash("sha256").update(release).digest("hex") : null,
		reservation: annotations === undefined ? undefined : annotations?.["agent-infra.agora.io/helm-history-copy"] ?? null,
		refresh: annotations === undefined ? undefined : annotations?.["agent-infra.agora.io/helm-history-refresh"] ?? null,
	};
}

export function helmFactsMatch(facts: HelmAuditFacts, record: HelmAuditRecord) {
	return (facts.type === undefined || facts.type === "helm.sh/release.v1") &&
		(facts.labelsSha256 === undefined || facts.labelsSha256 === record.labelsSha256) &&
		(facts.payloadSha256 === undefined || facts.payloadSha256 === (record.releaseSha256 ?? null)) &&
		(facts.reservation === undefined || facts.reservation === (record.reservation ?? null)) &&
		(facts.refresh === undefined || facts.refresh === (record.refresh ?? null));
}

function secretIdentity(row: any): SecretIdentity {
	return { name: row?.metadata?.name, namespace: row?.metadata?.namespace, uid: row?.metadata?.uid,
		apiVersion: row?.apiVersion, kind: row?.kind, type: row?.type, label: row?.metadata?.labels?.["agent-infra.agora.io/deploy-log"] };
}

function statusFacts(row: any): StatusFacts {
	const details = row?.details;
	return { code: row?.code, status: row?.status, ...(details != null && { details: {
		name: details.name, namespace: details.namespace, uid: details.uid, group: details.group, kind: details.kind,
	} }) };
}

function matches<T>(reported: T | undefined, expected: T) {
	return reported === undefined || reported === expected;
}

function confirmsDeletion(event: AuditEvent, name: string, namespace: string, uid: string, code: number) {
	const body = event.deleteResponse;
	const accepts = (status: StatusFacts | undefined) => !status || matches(status.code, code) &&
		matches(status.status, "Success") && (!status.details ||
			matches(status.details.name, name) && matches(status.details.namespace, namespace) && matches(status.details.uid, uid) &&
			matches(status.details.group, "") && (status.details.kind === undefined || ["secrets", "Secret"].includes(status.details.kind)));
	return accepts(event.responseStatus) && (!body || ("status" in body ? accepts(body.status) : body.secret.kind === "Secret" &&
		matches(body.secret.apiVersion, "v1") && matches(body.secret.name, name) && matches(body.secret.namespace, namespace) &&
		matches(body.secret.uid, uid)));
}

export function parseProductionBaselineAuditEvent(row: any): AuditEvent {
	const decode = (value: any) => typeof value === "string" && /^[{[]/u.test(value) ? JSON.parse(value) : value;
	const record = decode(row?.content) ?? row;
	let objectRef = decode(record.objectRef);
	// A Kubernetes collection POST can retain only the namespace and resource
	// in objectRef. The committed response supplies the reservation name.
	if (record.stage === "ResponseComplete" && record.verb === "create" &&
		objectRef?.resource === "secrets" && objectRef.namespace === "agent-infra-helm-history" && !objectRef.name) {
		const reserved = helmAuditRecord(decode(record.responseObject));
		if (reserved?.namespace === objectRef.namespace)
			objectRef = { ...objectRef, name: reserved.name };
	}
	// Kubernetes builds GET objectRef from routing. The committed/read version
	// comes from the server response metadata when the original audit retained it.
	const isResult = objectRef?.resource === "secrets" && objectRef.namespace === "agent-infra-deployer" &&
		objectRef.name === "production-preflight-results";
	const pathname = typeof record.requestURI === "string"
		? decodeURIComponent(new URL(record.requestURI, "https://kubernetes.default.svc").pathname) : "";
	const logRoute = /^\/api\/v1\/namespaces\/(agent-infra-deploy-logs|agent-infra-deployer)\/secrets\/(deploy-log-\d+-\d+-(?:apply|plan))$/u.exec(pathname);
	const helmRoute = /^\/api\/v1\/namespaces\/(agent-infra|agent-infra-helm-history)\/secrets(?:\/(sh\.helm\.release\.v1\.agent-infra\.v[0-9]+))?$/u.exec(pathname);
	const isDeploymentLog = !!logRoute || objectRef?.resource === "secrets" &&
		["agent-infra-deploy-logs", "agent-infra-deployer"].includes(objectRef.namespace) &&
		/^deploy-log-\d+-\d+-(?:apply|plan)$/u.test(objectRef.name ?? "");
	const isStagingHistory = helmRoute?.[1] === "agent-infra-helm-history" && !!helmRoute[2] ||
		objectRef?.resource === "secrets" && objectRef.namespace === "agent-infra-helm-history" &&
		/^sh\.helm\.release\.v1\.agent-infra\.v[0-9]+$/u.test(objectRef.name ?? "");
	const isHelmRead = record.verb === "get" && (!!helmRoute?.[2] || objectRef?.resource === "secrets" &&
		["agent-infra", "agent-infra-helm-history"].includes(objectRef.namespace) &&
		/^sh\.helm\.release\.v1\.agent-infra\.v[0-9]+$/u.test(objectRef.name ?? ""));
	const isHistoryNamespaceRead = record.verb === "get" && objectRef?.resource === "namespaces" &&
		["agent-infra", "agent-infra-helm-history"].includes(objectRef.name);
	const isLogList = record.verb === "list" && objectRef?.resource === "secrets" &&
		["agent-infra-deploy-logs", "agent-infra-deployer"].includes(objectRef.namespace);
	const isHelmList = record.verb === "list" && (!!helmRoute && !helmRoute[2] || objectRef?.resource === "secrets" &&
		["agent-infra", "agent-infra-helm-history"].includes(objectRef.namespace));
	const response = record.stage === "ResponseComplete" &&
		(isResult && ["get", "patch"].includes(record.verb) || isDeploymentLog && record.verb === "patch" ||
			isStagingHistory && ["create", "update"].includes(record.verb) || isHelmRead || isHistoryNamespaceRead || isLogList || isHelmList)
		? decode(record.responseObject) : undefined;
	const metadata = response?.metadata;
	const objectResponse = !isLogList && !isHelmList && response?.kind !== "Status" && metadata && {
		name: metadata.name, namespace: metadata.namespace,
		uid: metadata.uid, resourceVersion: metadata.resourceVersion,
		apiVersion: response.apiVersion, kind: response.kind,
		...(metadata.creationTimestamp && { creationTimestamp: metadata.creationTimestamp }),
	};
	const patch = isResult && record.stage === "ResponseComplete" && record.verb === "patch"
		? decode(record.requestObject) : undefined;
	// The frozen publisher uses a merge PATCH on results.gz with a version
	// precondition. The attempt ledger sends a JSON patch array for /data.
	// Project only effect metadata and a digest, without exposing Secret data.
	const payload = patch?.data?.["results.gz"];
	const data = response?.data;
	const previousVersion = patch?.metadata?.resourceVersion;
	let resultPublication: AuditEvent["resultPublication"];
	if (patch && !Array.isArray(patch) && Object.keys(patch).length === 2 &&
		Object.keys(patch.metadata ?? {}).length === 1 && Object.keys(patch.data ?? {}).length === 1 &&
		typeof previousVersion === "string" && /^[1-9][0-9]*$/u.test(previousVersion) &&
		typeof payload === "string" && payload && data && typeof data === "object" && !Array.isArray(data) &&
		data["results.gz"] === payload && Object.values(data).every(value => typeof value === "string")) {
		try {
			const [published] = unpack(payload);
			if (published) resultPublication = { previousVersion, source: published.source,
				firstArchive: createHash("sha256").update(JSON.stringify(pack(published, []))).digest("hex"),
				content: createHash("sha256").update(JSON.stringify(Object.entries(data)
					.sort(([left], [right]) => left.localeCompare(right)))).digest("hex") };
		} catch { /* A malformed result is not evidence of publication. */ }
	}
	const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const resultBytes = isResult && typeof data?.["results.gz"] === "string" ? hash(data["results.gz"]) : undefined;
	let resultData: AuditEvent["resultData"];
	if (isResult && data && !Array.isArray(data) && typeof data === "object" &&
		Object.values(data).every(value => typeof value === "string") && typeof data["measurement-attempts.v1.gz"] === "string") {
		try {
			const fields = Object.entries(data).sort(([left], [right]) => left.localeCompare(right));
			resultData = {
				content: hash(fields),
				unrelated: hash(fields.filter(([key]) => key !== "results.gz" && key !== "measurement-attempts.v1.gz")),
				archives: unpack(data["results.gz"]).map(preflightArchiveSha256),
				ledger: historicalMeasurementAttempts(data["measurement-attempts.v1.gz"], "49325066018", "1"),
			};
		} catch { /* An unreadable object cannot close a measured operation. */ }
	}
	let measurementLedger: AuditEvent["measurementLedger"];
	if (Array.isArray(patch) && patch.length === 3 && resultData) {
		const [uidTest, versionTest, ledgerWrite] = patch;
		if (uidTest?.op === "test" && uidTest.path === "/metadata/uid" && typeof uidTest.value === "string" &&
			versionTest?.op === "test" && versionTest.path === "/metadata/resourceVersion" &&
			typeof versionTest.value === "string" && /^[1-9][0-9]*$/u.test(versionTest.value) &&
			ledgerWrite?.op === "add" && ledgerWrite.path === "/data" &&
			typeof data["measurement-attempts.v1.gz"] === "string" &&
			Object.keys(data).length === Object.keys(ledgerWrite.value ?? {}).length &&
			Object.entries(data).every(([key, value]) => typeof value === "string" && ledgerWrite.value[key] === value)) {
			try {
				// This projection is scoped to the frozen successful execution.
				const { attempts } = resultData.ledger;
				const [result] = unpack(data["results.gz"]);
				measurementLedger = {
					uid: uidTest.value, previousVersion: versionTest.value,
					content: resultData.content, resultBytes, attempts,
					...(result && { adopted: { source: result.source, firstArchive: hash(pack(result, [])),
						ledgerArchive: preflightArchiveSha256(result),
						measurements: archivedMeasurementProof(result) } }),
				};
			} catch { /* An unreadable ledger cannot establish adoption. */ }
		}
	}
	const installationId = objectRef?.resource === "namespaces" && objectRef.name === "agent-infra"
		? decode(record.responseObject)?.metadata?.labels?.["agent-infra.agora.io/bootstrap-id"]
		: undefined;
	const stagingRequest = isStagingHistory ? decode(record.requestObject) : undefined;
	const conditions = record.verb === "delete" ? stagingRequest?.preconditions : undefined;
	const preconditions = typeof conditions?.uid === "string" && typeof conditions.resourceVersion === "string"
		? { uid: conditions.uid, resourceVersion: conditions.resourceVersion } : undefined;
	const request = helmAuditRecord(stagingRequest);
	const helmResponse = isStagingHistory || isHelmRead ? helmAuditRecord(response) : undefined;
	const responseFacts = (isStagingHistory || isHelmRead) && response?.kind !== "Status"
		? helmAuditFacts(response, helmRoute?.[2] ? { name: helmRoute[2], namespace: helmRoute[1]! } : undefined) : undefined;
	const stagingHistory = preconditions || request || helmResponse || responseFacts
		? { preconditions, request, response: helmResponse, ...(responseFacts && { responseFacts }) } : undefined;
	const deleteOptions = (isDeploymentLog || isStagingHistory) && record.verb === "delete"
		? decode(record.requestObject) : undefined;
	const logPreconditions = isDeploymentLog ? deleteOptions?.preconditions : undefined;
	const logDeletion = typeof logPreconditions?.uid === "string" && typeof logPreconditions.resourceVersion === "string"
		? { uid: logPreconditions.uid, resourceVersion: logPreconditions.resourceVersion } : undefined;
	const deletionBody = (isDeploymentLog || isStagingHistory) && record.verb === "delete" ? decode(record.responseObject) : undefined;
	const deleteResponse = deletionBody == null ? undefined : deletionBody?.kind === "Status"
		? { status: statusFacts(deletionBody) }
		: { secret: secretIdentity(deletionBody) };
	const savedLog = isDeploymentLog && record.verb === "patch" ? decode(record.requestObject) : undefined;
	const logSaveRequest = savedLog && secretIdentity(savedLog);
	const logSaveResponse = isDeploymentLog && record.verb === "patch" && response ? secretIdentity(response) : undefined;
	const deleteDryRun = deleteOptions?.dryRun !== undefined &&
		(!Array.isArray(deleteOptions.dryRun) || deleteOptions.dryRun.length > 0);
	const completeList = (isLogList || isHelmList) && Array.isArray(response?.items) &&
		["SecretList", "PartialObjectMetadataList"].includes(response.kind) &&
		typeof response.metadata?.resourceVersion === "string" && response.metadata.resourceVersion &&
		(response.metadata.continue === undefined || response.metadata.continue === "") &&
		(response.metadata.remainingItemCount === undefined || response.metadata.remainingItemCount === 0);
	let inventory: AuditEvent["logListInventory"];
	const helmListFacts = isHelmList && Array.isArray(response?.items) ? response.items.flatMap((item: any) => {
		const name = item?.metadata?.name;
		const namespace = helmRoute?.[1] ?? objectRef?.namespace;
		if (!namespace || typeof name !== "string" || !/^sh\.helm\.release\.v1\.agent-infra\.v[0-9]+$/u.test(name)) return [];
		const facts = helmAuditFacts(item, { name, namespace });
		return facts ? [facts] : [];
	}) as HelmAuditFacts[] : undefined;
	if (completeList) {
		const objects: Array<[string, string, string, string]> = [];
		for (const item of response.items) {
			const { name, namespace, uid, resourceVersion, creationTimestamp } = item?.metadata ?? {};
			if (namespace !== (objectRef?.namespace ?? helmRoute?.[1]) ||
				![name, uid, resourceVersion].every(value => typeof value === "string" && value)) break;
			if (isLogList && (!Number.isFinite(Date.parse(creationTimestamp)) ||
				item.metadata.labels?.["agent-infra.agora.io/deploy-log"] !== "true")) break;
			objects.push([name, uid, resourceVersion, creationTimestamp ?? ""]);
		}
		if (objects.length === response.items.length &&
			new Set(objects.map(([name]) => name)).size === objects.length &&
			new Set(objects.map(([, uid]) => uid)).size === objects.length)
			inventory = { resourceVersion: response.metadata.resourceVersion,
				objects: objects.sort(([left], [right]) => left.localeCompare(right)) };
	}
	const annotations = isStagingHistory ? decode(record.annotations) : undefined;
	const decision = annotations?.["authorization.k8s.io/decision"];
	const reason = annotations?.["authorization.k8s.io/reason"];
	const authorization = typeof decision === "string"
		? { decision, ...(typeof reason === "string" && { reason }) } : undefined;
	const value: AuditEvent = {
		auditID: record.auditID, stage: record.stage, verb: record.verb, requestURI: record.requestURI,
		user: decode(record.user), impersonatedUser: decode(record.impersonatedUser),
		requestReceivedTimestamp: record.requestReceivedTimestamp, stageTimestamp: record.stageTimestamp,
		responseStatus: decode(record.responseStatus), objectRef, installationId, ...(objectResponse && { objectResponse }), ...(resultPublication && { resultPublication }), ...(measurementLedger && { measurementLedger }),
		...(resultBytes && { resultBytes }), ...(resultData && { resultData }), ...(stagingHistory && { stagingHistory }),
		...(isLogList && completeList && { logListExhausted: true }),
		...(isLogList && inventory && { logListInventory: inventory }),
		...(isHelmList && inventory && { helmListInventory: inventory }),
		...(helmListFacts?.length && { helmListFacts }),
		...(logDeletion && { logDeletion }),
		...(deleteResponse && { deleteResponse }),
		...(logSaveRequest && { logSaveRequest }),
		...(logSaveResponse && { logSaveResponse }),
		...(deleteDryRun && { deleteDryRun }),
		...(authorization && { authorization }),
	};
	assert(typeof value.auditID === "string" && value.auditID && typeof value.stage === "string" &&
		typeof value.requestURI === "string" && typeof value.verb === "string" && typeof value.user?.username === "string" &&
		Date.parse(value.requestReceivedTimestamp) <= Date.parse(value.stageTimestamp), "ACK audit record malformed");
	return value;
}

// Kubernetes emits only the stages selected by the audit policy. Treat the
// fields omitted from an early stage as unknown and check every retained stage.
export function auditResponseComplete(group: AuditEvent[], { helmMetadataReadback = false } = {}) {
	const terminals = group.filter(event => event.stage === "ResponseComplete");
	const [terminal] = terminals;
	if (!terminal || terminals.length !== 1 || !Number.isInteger(terminal.responseStatus?.code)) return;
	const fields = ["resource", "namespace", "name", "uid", "apiGroup", "apiVersion", "subresource"] as const;
	const path = new URL(terminal.requestURI, "https://kubernetes.default.svc").pathname;
	const secretPath = /^\/api\/v1\/namespaces\/([^/]+)\/secrets(?:\/([^/]+))?$/u.exec(path);
	const helmRead = helmMetadataReadback && terminal.verb === "get" && terminal.responseStatus?.code === 200
		? helmHistoryReadRoute.exec(path) : undefined;
	const log = /^\/api\/v1\/namespaces\/(agent-infra-deploy-logs|agent-infra-deployer)\/secrets\/(deploy-log-\d+-\d+-(?:apply|plan))$/u.exec(path);
	const deleted = terminal.stagingHistory?.preconditions ?? terminal.logDeletion;
	const stages = ["RequestReceived", "ResponseStarted", "ResponseComplete"];
	const seen = new Set<string>();
	for (const event of [...group].sort((left, right) => stages.indexOf(left.stage) - stages.indexOf(right.stage))) {
		const received = receiverTime(event.requestReceivedTimestamp);
		const time = receiverTime(event.stageTimestamp);
		const finish = receiverTime(terminal.stageTimestamp);
		const earlier = stages.slice(0, stages.indexOf(event.stage));
		const ref = event.objectRef;
		const response = event.objectResponse;
		const helmFacts = event.stagingHistory?.responseFacts;
		// An independently matched Helm GET may use metadata content negotiation.
		const metadataOnly = helmRead?.[2] && response?.apiVersion === "meta.k8s.io/v1" && response.kind === "PartialObjectMetadata" &&
			response.name === helmRead[2] && response.namespace === helmRead[1] && response.uid && response.resourceVersion &&
			helmFacts && helmFacts.type === undefined && helmFacts.payloadSha256 === undefined && !event.stagingHistory?.response;
		const logBodyAgrees = (body: SecretIdentity) => log && matches(body.name, log[2]) && matches(body.namespace, log[1]) &&
			matches(body.apiVersion, "v1") && matches(body.kind, "Secret") && matches(body.type, "Opaque") &&
			matches(body.label, "true") && matches(body.uid, terminal.objectResponse?.uid);
		if (!stages.includes(event.stage) || seen.has(event.stage) || (secretPath && (
			(ref?.resource && ref.resource !== "secrets") || (ref?.namespace && ref.namespace !== secretPath[1]) ||
			(ref?.name && (secretPath[2] ? ref.name !== secretPath[2] : event.verb === "list")) || event.objectRef?.apiGroup ||
			(event.objectRef?.apiVersion && event.objectRef.apiVersion !== "v1") || event.objectRef?.subresource ||
			(!metadataOnly && ((response?.apiVersion && response.apiVersion !== "v1") ||
				(response?.kind && response.kind !== "Secret"))))) ||
			!received || !time || !finish || received.start > time.start || time.start > finish.start ||
			!group.every(stage => !earlier.includes(stage.stage) || (receiverTime(stage.stageTimestamp)?.start ?? finish.end) <= time.start) ||
			event.requestReceivedTimestamp !== terminal.requestReceivedTimestamp ||
			event.requestURI !== terminal.requestURI || event.verb !== terminal.verb ||
			!isDeepStrictEqual(event.user, terminal.user) ||
			!isDeepStrictEqual(event.impersonatedUser, terminal.impersonatedUser) ||
			(event.responseStatus?.code !== undefined && event.responseStatus.code !== terminal.responseStatus!.code) ||
			(event.deleteDryRun && !terminal.deleteDryRun) ||
			(deleted && secretPath?.[2] && terminal.responseStatus!.code === 200 &&
				!confirmsDeletion(event, secretPath[2], secretPath[1]!, deleted.uid, 200)) ||
			(event.stagingHistory?.preconditions && deleted && !isDeepStrictEqual(event.stagingHistory.preconditions, deleted)) ||
			(event.logDeletion && deleted && !isDeepStrictEqual(event.logDeletion, deleted)) ||
			(event.stagingHistory?.request && terminal.stagingHistory?.request &&
				!isDeepStrictEqual(event.stagingHistory.request, terminal.stagingHistory.request)) ||
			(event.authorization?.decision && terminal.authorization?.decision &&
				event.authorization.decision !== terminal.authorization.decision) ||
			(event.logSaveRequest && !logBodyAgrees(event.logSaveRequest)) ||
			(event.logSaveResponse && !logBodyAgrees(event.logSaveResponse)) ||
			(event.objectRef?.uid && terminal.objectResponse?.uid && event.objectRef.uid !== terminal.objectResponse.uid) ||
			(terminal.verb === "get" && event.objectRef?.resourceVersion && terminal.objectResponse?.resourceVersion &&
				event.objectRef.resourceVersion !== terminal.objectResponse.resourceVersion) ||
			fields.some(field => event.objectRef?.[field] && group.some(other =>
				other.objectRef?.[field] && event.objectRef?.[field] !== other.objectRef?.[field])))
			return;
		seen.add(event.stage);
	}
	return terminal;
}

/** Raw provider queries. A complete page states search coverage only; callers must prove individual effects. */
export function readProductionBaselineAudit(query: CloudQuery, target: AuditTarget, from: number, through: number) {
	assert(/^c[a-f0-9]{32}$/u.test(target.cluster) && /^[a-z0-9-]{2,32}$/u.test(target.region) &&
		Number.isFinite(from) && from < through, "invalid production audit target");
	const region = ["--region", target.region];
	const cluster = query(["cs", "DescribeClusterDetail", "--clusterid", target.cluster, ...region]);
	const audit = query(["cs", "GetClusterAuditProject", "--clusterid", target.cluster, ...region]);
	assert(cluster?.cluster_id === target.cluster && cluster.region_id === target.region &&
		Date.parse(cluster.created) < from && audit?.audit_enabled === true &&
		/^[a-z0-9-]{3,63}$/u.test(audit.sls_project_name), "ACK audit installation unavailable");
	const logstore = `audit-${target.cluster}`;
	const location = ["--project", audit.sls_project_name, "--logstore", logstore, ...region];
	const log = query(["sls", "get-log-store", ...location]);
	const lower = Math.floor(from / 1000);
	const upper = Math.floor(through / 1000) + 1;
	assert(log?.logstoreName === logstore && Number.isSafeInteger(log.createTime) && log.createTime < lower &&
		Number.isSafeInteger(log.lastModifyTime) && log.lastModifyTime < lower &&
		Number.isSafeInteger(log.ttl) && upper - log.ttl * 86_400 < lower,
		"ACK audit retention or Logstore continuity unavailable");
	for (const resource of [target.cluster, audit.sls_project_name, logstore])
		managementEvents(query, target, resource, from, through);
	// Retain mutations whose initial event carries the route but no objectRef.
	const scope = [
		"objectRef.resource: namespaces", "requestURI:/api/v1/secrets*", 'requestURI: "/api/v1/namespaces"',
		...stagedClusterResources.flatMap(qualified => {
			const resource = qualified.split(".")[0];
			return [`objectRef.resource: ${resource}`, `requestURI: "${resource}"`];
		}),
		...trackedNamespaces.flatMap(namespace => [
			`objectRef.namespace: "${namespace}"`,
			`requestURI: "${namespace}"`,
		]),
	].join(" or ");
	const events: AuditEvent[] = [];
	const seen = new Set<string>();
	const logLists = '(verb: list and (requestURI: "agent-infra-deploy-logs" or requestURI: "agent-infra-deployer") and requestURI: "deploy-log")';
	const helmReads = '((verb: get and requestURI: "sh.helm.release.v1.agent-infra") or (verb: list and (objectRef.namespace: "agent-infra" or objectRef.namespace: "agent-infra-helm-history") and objectRef.resource: secrets))';
	for (let page = 0; page < maxPages; page++) {
		const response = query(["sls", "get-logs-v2", ...location, "--from", String(lower), "--to", String(upper),
			"--query", `((${scope}) and (verb: create or verb: update or verb: patch or verb: delete or verb: deletecollection)) or ((objectRef.resource: namespaces or objectRef.name: production-secret-baseline or requestURI: "production-secret-baseline" or objectRef.name: production-preflight-results or requestURI: "production-preflight-results") and verb: get) or ${logLists} or ${helmReads}`,
			"--line", "100", "--offset", String(page * 100), "--reverse", "false"]);
		assert(response?.meta?.progress === "Complete" && Array.isArray(response.data) &&
			response.meta.count === response.data.length && response.data.length <= 100, "ACK audit query incomplete");
		for (const row of response.data) {
			const event = parseProductionBaselineAuditEvent(row);
			const key = `${event.auditID}/${event.stage}`;
			assert(!seen.has(key), "ACK audit query order or paging changed");
			seen.add(key);
			events.push(event);
		}
		if (response.data.length < 100) return { events, cluster: target.cluster, project: audit.sls_project_name as string };
	}
	throw new Error("ACK audit paging truncated");
}

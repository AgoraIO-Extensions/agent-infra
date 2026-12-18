import assert from "node:assert/strict";

export type AuditTarget = { cluster: string; region: string };
export type AuditEvent = {
	auditID: string;
	stage: string;
	verb: string;
	requestURI: string;
	user: { username: string; extra?: Record<string, string[]> };
	impersonatedUser?: { username: string };
	requestReceivedTimestamp: string;
	stageTimestamp: string;
	responseStatus?: { code: number };
	objectRef?: { resource: string; namespace?: string; name?: string; uid?: string; resourceVersion?: string };
	installationId?: string;
	objectResponse?: { name: string; namespace: string; uid: string; resourceVersion: string };
};

const maxPages = 100;
const trackedNamespaces = ["agent-infra", "agent-infra-deployer", "agent-infra-deploy-logs", "agent-infra-helm-history", "kube-system"];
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

function parseAuditEvent(row: any): AuditEvent {
	const decode = (value: any) => typeof value === "string" && value.startsWith("{") ? JSON.parse(value) : value;
	const record = decode(row?.content) ?? row;
	const objectRef = decode(record.objectRef);
	// Kubernetes builds GET objectRef from routing. The committed/read version
	// comes from the server response metadata when the original audit retained it.
	const resultMetadata = record.stage === "ResponseComplete" && objectRef?.resource === "secrets" &&
		objectRef.namespace === "agent-infra-deployer" && objectRef.name === "production-preflight-results" &&
		["get", "patch"].includes(record.verb) ? decode(record.responseObject)?.metadata : undefined;
	const objectResponse = resultMetadata && {
		name: resultMetadata.name, namespace: resultMetadata.namespace,
		uid: resultMetadata.uid, resourceVersion: resultMetadata.resourceVersion,
	};
	const installationId = objectRef?.resource === "namespaces" && objectRef.name === "agent-infra"
		? decode(record.responseObject)?.metadata?.labels?.["agent-infra.agora.io/bootstrap-id"]
		: undefined;
	const value: AuditEvent = {
		auditID: record.auditID, stage: record.stage, verb: record.verb, requestURI: record.requestURI,
		user: decode(record.user), impersonatedUser: decode(record.impersonatedUser),
		requestReceivedTimestamp: record.requestReceivedTimestamp, stageTimestamp: record.stageTimestamp,
		responseStatus: decode(record.responseStatus), objectRef, installationId, ...(objectResponse && { objectResponse }),
	};
	assert(typeof value.auditID === "string" && value.auditID && typeof value.stage === "string" &&
		typeof value.requestURI === "string" && typeof value.verb === "string" && typeof value.user?.username === "string" &&
		Date.parse(value.requestReceivedTimestamp) <= Date.parse(value.stageTimestamp), "ACK audit record malformed");
	return value;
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
		...trackedNamespaces.flatMap(namespace => [
			`objectRef.namespace: "${namespace}"`,
			`requestURI: "${namespace}"`,
		]),
	].join(" or ");
	const events: AuditEvent[] = [];
	const seen = new Set<string>();
	for (let page = 0; page < maxPages; page++) {
		const response = query(["sls", "get-logs-v2", ...location, "--from", String(lower), "--to", String(upper),
			"--query", `((${scope}) and (verb: create or verb: update or verb: patch or verb: delete or verb: deletecollection)) or ((objectRef.resource: namespaces or objectRef.name: production-secret-baseline or requestURI: "production-secret-baseline" or objectRef.name: production-preflight-results or requestURI: "production-preflight-results") and verb: get)`,
			"--line", "100", "--offset", String(page * 100), "--reverse", "false"]);
		assert(response?.meta?.progress === "Complete" && Array.isArray(response.data) &&
			response.meta.count === response.data.length && response.data.length <= 100, "ACK audit query incomplete");
		for (const row of response.data) {
			const event = parseAuditEvent(row);
			const key = `${event.auditID}/${event.stage}`;
			assert(!seen.has(key), "ACK audit query order or paging changed");
			seen.add(key);
			events.push(event);
		}
		if (response.data.length < 100) return { events, cluster: target.cluster, project: audit.sls_project_name as string };
	}
	throw new Error("ACK audit paging truncated");
}

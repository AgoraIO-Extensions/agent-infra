import assert from "node:assert/strict";
import test from "node:test";
import { readProductionBaselineAudit } from "../deploy/ack/production-baseline-audit.ts";

const from = Date.parse("2026-12-14T16:35:39Z");
const through = Date.parse("2026-12-16T04:34:51Z");
const target = { cluster: "c" + "a".repeat(32), region: "cn-hangzhou" };
const requestAt = "2026-12-15T07:40:00Z";
const finishAt = "2026-12-15T07:40:01Z";
const clusterChange = {
	auditID: "synthetic-cluster-collection",
	stage: "ResponseComplete",
	verb: "deletecollection",
	user: { username: "synthetic-operator" },
	requestURI: "/apis/rbac.authorization.k8s.io/v1/clusterroles",
	requestReceivedTimestamp: requestAt,
	stageTimestamp: finishAt,
	responseStatus: { code: 200 },
};

test("native ACK audit evidence uses GetClusterAuditProject, retained SLS pages and management events", () => {
	const calls = [];
	const event = {
		auditID: "a8eff7b7-0860-465f-ad78-4ffbb9791e03",
		stage: "ResponseComplete",
		verb: "patch",
		user: { username: "production" },
		requestURI:
			"/api/v1/namespaces/agent-infra-deployer/secrets/production-preflight-results",
		requestReceivedTimestamp: requestAt,
		stageTimestamp: finishAt,
		responseStatus: { code: 200 },
		objectRef: {
			resource: "secrets",
			namespace: "agent-infra-deployer",
			name: "production-preflight-results",
			uid: "83ea6d01-a9b0-4b16-bbbb-ac33927f5cb1",
			resourceVersion: "150",
		},
	};
	const query = (args) => {
		calls.push(args[1]);
		if (args[1] === "GetClusterAuditProject")
			return {
				audit_enabled: true,
				sls_project_name: "ack-audit-for-target",
			};
		if (args[1] === "DescribeClusterDetail")
			return {
				cluster_id: target.cluster,
				region_id: target.region,
				created: "2026-12-01T00:00:00Z",
			};
		if (args[1] === "get-log-store")
			return {
				logstoreName: `audit-${target.cluster}`,
				createTime: 1760000000,
				lastModifyTime: 1760000000,
				ttl: 30,
			};
		if (args[1] === "LookupEvents")
			return { Events: [], RequestId: "management-query" };
		if (args[1] === "get-logs-v2") {
			const scope = args[args.indexOf("--query") + 1];
			assert.match(
				args[args.indexOf("--query") + 1],
				/requestURI: "agent-infra-deployer"/u,
			);
			assert.match(
				args[args.indexOf("--query") + 1],
				/verb: deletecollection/u,
			);
			for (const resource of [
				"clusterroles",
				"clusterrolebindings",
				"mutatingadmissionpolicies",
				"mutatingadmissionpolicybindings",
				"validatingadmissionpolicies",
				"validatingadmissionpolicybindings",
			]) {
				assert(scope.includes(`objectRef.resource: ${resource}`));
				assert(scope.includes(`requestURI: "${resource}"`));
			}
			return {
				meta: { count: 2, progress: "Complete" },
				data: [event, clusterChange],
			};
		}
		throw new Error(args.join(" "));
	};
	const result = readProductionBaselineAudit(query, target, from, through);
	assert.equal(result.events[0].auditID, event.auditID);
	assert.equal(result.events[1].requestURI, clusterChange.requestURI);
	assert.equal(result.events[1].objectRef, undefined);
	assert.deepEqual(calls, [
		"DescribeClusterDetail",
		"GetClusterAuditProject",
		"get-log-store",
		"LookupEvents",
		"LookupEvents",
		"LookupEvents",
		"get-logs-v2",
	]);
	const incomplete = (args) =>
		args[1] === "get-logs-v2"
			? { meta: { count: 1, progress: "Incomplete" }, data: [event] }
			: query(args);
	assert.throws(
		() => readProductionBaselineAudit(incomplete, target, from, through),
		/query incomplete/u,
	);
});

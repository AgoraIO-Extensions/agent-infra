import { pack, unpack } from "../../deploy/ack/preflight-results.ts";
import {
	baselineContent,
	baselineDigest,
	historicalResultWriteBoundary,
	historicalSuccessfulApplyCommands,
} from "../../deploy/ack/production-baseline-confirmation.ts";

const actor =
	"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const uid = "83ea6d01-a9b0-4b16-bbbb-ac33927f5cb1";
const digest = "a".repeat(64);
const baseline = { uid, version: "500", content: digest, hasAnnotations: true };
const sourceSha = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
const publication = {
	source: sourceSha,
	capacity: digest,
	files: Object.fromEntries(
		[
			"worker/execution-capacity-profiles.json",
			`evidence/capacity/${digest}.json`,
			...["codex", "claude", "opencode", "pi"].flatMap((template) => [
				`api/template-validation-${template}.json`,
				`evidence/template-validation/${template}/candidate.json`,
				`evidence/template-validation/${template}/preflight.json`,
			]),
		].map((file) => [file, Buffer.from("{}").toString("base64")]),
	),
};
const resultData = { "results.gz": pack(publication, []) };
const results = {
	...baseline,
	version: "400",
	content: baselineContent(resultData),
};
const snapshot = {
	installationId: "fixture",
	adoption: {
		revision: 176,
		sourceSha,
	},
	clusterUid: uid,
	namespaceUid: uid,
	historyNamespaceUid: uid,
	historyNamespace: "agent-infra",
	helm: { uid, version: "300", name: "sh.helm.release.v1.agent-infra.v176" },
	baseline,
	results,
	replicas: digest,
};
const historical = [
	[49325066018, "2026-12-14T17:24:00Z"],
	[49489674128, "2026-12-15T07:49:00Z"],
	[49535013176, "2026-12-15T12:16:00Z"],
	[49666752955, "2026-12-15T22:58:00Z"],
];
function audit(
	run,
	number,
	name,
	namespace,
	when,
	{
		code = 200,
		verb = "patch",
		version = "200",
		stage = "ResponseComplete",
	} = {},
) {
	return {
		auditID: `event-${number}`,
		stage,
		verb,
		requestURI: `/api/v1/namespaces/${namespace}/secrets/${name}`,
		user: {
			username: actor,
			extra: {
				"agent-infra.agora.io/github-run-id": [String(run)],
				"agent-infra.agora.io/github-run-attempt": ["1"],
			},
		},
		requestReceivedTimestamp: when,
		stageTimestamp: when,
		responseStatus: { code },
		objectRef: {
			resource: "secrets",
			namespace,
			name,
			uid,
			resourceVersion: version,
		},
	};
}
const gateTimes = new Map(
	historical.slice(1).map(([run, log]) => [run, Date.parse(log) - 60_000]),
);
const planWindows = new Map([
	[49489674128, ["2026-12-15T07:38:32Z", "2026-12-15T07:45:06Z"]],
]);
const gateBounds = new Map(
	[...gateTimes].map(([run, start]) => [
		run,
		{
			firstSent: BigInt(start + 1_000) * 1_000_000n,
			firstFinished: BigInt(start + 10_001) * 1_000_000n,
			finalSent: BigInt(start + 21_000) * 1_000_000n,
			finalFinished: BigInt(start + 30_001) * 1_000_000n,
		},
	]),
);
const resultName = "production-preflight-results";
const resultNamespace = "agent-infra-deployer";
const resultRequest = (run, id, time, options) => {
	const record = audit(run, id, resultName, resultNamespace, time, options);
	delete record.objectRef.uid;
	delete record.objectRef.resourceVersion;
	const status = record.responseStatus.code;
	if (record.stage === "ResponseComplete" && status === 200)
		record.objectResponse = {
			name: resultName,
			namespace: resultNamespace,
			uid,
			resourceVersion: options?.version ?? snapshot.results.version,
		};
	if (record.objectResponse && record.verb === "patch")
		record.resultPublication = {
			previousVersion: "390",
			source: unpack(resultData["results.gz"])[0].source,
			content: baselineContent(resultData),
		};
	return record;
};
const historicalPlanLog = audit(
	49489674128,
	311,
	"deploy-log-49489674128-1-plan",
	"agent-infra-deploy-logs",
	"2026-12-15T07:45:04Z",
);
historicalPlanLog.requestURI += "?fieldManager=deploy-executor";
const evidence = () =>
	historical
		.flatMap(([run, when], index) => {
			const log = audit(
				run,
				index * 3,
				`deploy-log-${run}-1-apply`,
				"agent-infra-deploy-logs",
				when,
			);
			log.requestURI += "?fieldManager=deploy-executor";
			log.objectResponse = {
				name: log.objectRef.name,
				namespace: log.objectRef.namespace,
				uid: log.objectRef.uid,
				resourceVersion: log.objectRef.resourceVersion,
			};
			if (index === 0)
				return [
					log,
					audit(
						run,
						1,
						snapshot.helm.name,
						"agent-infra",
						"2026-12-14T16:42:00Z",
						{ code: 201, verb: "create" },
					),
					audit(
						run,
						2,
						snapshot.helm.name,
						"agent-infra",
						"2026-12-14T17:20:00Z",
						{ version: "300" },
					),
				];
			const time = (second) =>
				new Date(gateTimes.get(run) + second * 1000).toISOString();
			return [
				log,
				resultRequest(run, 100 + index * 10, time(-10), { verb: "get" }),
				resultRequest(run, 101 + index * 10, time(13), { verb: "get" }),
			];
		})
		.concat([
			resultRequest(49489674128, 310, "2026-12-15T07:38:33Z", { verb: "get" }),
			structuredClone(historicalPlanLog),
		])
		.concat(
			resultRequest(historical[0][0], 4, "2026-12-14T16:40:00Z", {
				verb: "patch",
			}),
		)
		.concat(
			["kube-system", "agent-infra"].map((name, index) => {
				const event = audit(
					historical[0][0],
					90 + index,
					name,
					undefined,
					historical[0][1],
					{ verb: "get" },
				);
				event.objectRef.resource = "namespaces";
				event.requestURI = `/api/v1/namespaces/${name}`;
				if (name === "agent-infra") event.installationId = "fixture";
				return event;
			}),
		);
const originalLogs = {
	49325066018:
		"$ deploy.sh prod diff\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod deploy\n$ deploy.sh prod verify\n",
	49489674128:
		"$ deploy.sh prod diff\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\nDEPLOY_ORDINARY_READBACK_UNAVAILABLE\n",
	49535013176:
		"$ deploy.sh prod diff\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod deploy\nORDINARY_READBACK_REDEEM_HTTP 403\n",
	49666752955:
		"$ deploy.sh prod diff\n$ deploy.sh prod gate --output /runner/_temp/deploy-executor/gate.json\n$ deploy.sh prod deploy\nORDINARY_READBACK_REDEEM_HTTP 403\n",
};
const sources = new Map(
	historical.map(([run]) => [
		run,
		{
			uid,
			namespace: "agent-infra-deploy-logs",
			digest: baselineDigest(originalLogs[run]),
			...(run === 49325066018
				? {
						successfulCommands: historicalSuccessfulApplyCommands(
							originalLogs[run],
						),
					}
				: { results: historicalResultWriteBoundary(run, originalLogs[run]) }),
		},
	]),
);

export {
	audit,
	baseline,
	digest,
	evidence,
	gateBounds,
	gateTimes,
	originalLogs,
	planWindows,
	resultData,
	resultRequest,
	snapshot,
	sources,
	uid,
};

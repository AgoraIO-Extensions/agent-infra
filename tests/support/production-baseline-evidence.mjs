const actor =
	"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const uid = "83ea6d01-a9b0-4b16-bbbb-ac33927f5cb1";
const digest = "a".repeat(64);
const baseline = { uid, version: "500", content: digest, hasAnnotations: true };
const results = { ...baseline, version: "400" };
const snapshot = {
	installationId: "fixture",
	adoption: {
		revision: 176,
		sourceSha: "9bd93116ca254e8368b7b343166cfc07552f4eb5",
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
	[49325066018, "2026-12-14T16:36:00Z"],
	[49489674128, "2026-12-15T07:47:00Z"],
	[49535013176, "2026-12-15T12:11:50Z"],
	[49666752955, "2026-12-15T22:54:00Z"],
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
const evidence = () =>
	historical
		.flatMap(([run, when], index) => [
			audit(
				run,
				index * 3,
				`deploy-log-${run}-1-apply`,
				"agent-infra-deploy-logs",
				when,
			),
			...(index === 0
				? [
						audit(run, 1, snapshot.helm.name, "agent-infra", when, {
							code: 201,
							verb: "create",
						}),
						audit(run, 2, snapshot.helm.name, "agent-infra", when, {
							version: "300",
						}),
					]
				: index === 1
					? []
					: [
							audit(
								run,
								index * 3 + 1,
								"production-preflight-results",
								"agent-infra-deployer",
								when,
								{ version: index === 3 ? "400" : "250" },
							),
						]),
		])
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
const sources = new Map(
	historical.map(([run]) => [
		run,
		{
			uid,
			namespace: "agent-infra-deploy-logs",
			...(run === historical[0][0]
				? {}
				: {
						results:
							run === 49489674128 ? "not-submitted" : "may-have-submitted",
					}),
		},
	]),
);

export { audit, baseline, digest, evidence, snapshot, sources, uid };

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
	measurementTupleKey,
	preflightArchiveSha256,
	productionMeasurementAuthorizationRevision,
	productionMeasurementPrincipal,
	productionPreflightCutoverBoundary,
} from "../../deploy/ack/preflight-attempts.ts";
import {
	exportSnapshot,
	pack,
	restore,
	unpack,
} from "../../deploy/ack/preflight-results.ts";
import { parseProductionBaselineAuditEvent } from "../../deploy/ack/production-baseline-audit.ts";
import {
	baselineContent,
	baselineDigest,
	historicalResultWriteBoundary,
	historicalSuccessfulApplyCommands,
} from "../../deploy/ack/production-baseline-confirmation.ts";
import { projectProductionMeasurement } from "../../deploy/ack/production-template-measurement.ts";

const actor =
	"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const uid = "83ea6d01-a9b0-4b16-bbbb-ac33927f5cb1";
const digest = "a".repeat(64);
const baseline = { uid, version: "500", content: digest, hasAnnotations: true };
const sourceSha = "9bd93116ca254e8368b7b343166cfc07552f4eb5";
const historicalBytes = Buffer.from("{}");
const evidenceHash = createHash("sha256").update(historicalBytes).digest("hex");
const publication = {
	source: sourceSha,
	capacity: digest,
	files: Object.fromEntries(
		[
			"worker/execution-capacity-profiles.json",
			`evidence/capacity/${evidenceHash}.json`,
			...["codex", "claude", "opencode", "pi"].flatMap((template) => [
				`api/template-validation-${template}.json`,
				`evidence/template-validation/${template}/candidate.json`,
				`evidence/template-validation/${template}/preflight.json`,
			]),
		].map((file) => [file, historicalBytes.toString("base64")]),
	),
};

// Exercise the same restore, export and equality comparison used on reuse.
function restoredPublication(
	snapshot,
	archive = { restore, exportSnapshot, pack, unpack },
) {
	const root = mkdtempSync(join(tmpdir(), "historical-result-fixture-"));
	try {
		const status = {
			sameInstallation: true,
			current: true,
			retained: true,
			releaseScoped: false,
			capacityInputSha256: snapshot.capacity,
			...(snapshot.codexOnly && { codexOnly: true }),
			files: Object.fromEntries(
				Object.keys(snapshot.files).map((file) => [
					file,
					file.startsWith("evidence/") ? file : join("config", file),
				]),
			),
		};
		archive.restore(root, snapshot.source, false, snapshot);
		const published = archive.pack(
			archive.exportSnapshot(root, snapshot.source, status),
			[],
		);
		const previous = archive.unpack(published);
		archive.restore(root, snapshot.source, false, previous[0]);
		const reexported = archive.exportSnapshot(root, snapshot.source, status);
		assert.equal(archive.pack(reexported, previous), published);
		return published;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
const resultData = { "results.gz": restoredPublication(publication) };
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
	resultArchive: baselineDigest(resultData["results.gz"]),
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
			groups: ["system:authenticated"],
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
	if (id === 111) {
		Object.assign(record.objectRef, {
			apiGroup: "",
			apiVersion: "v1",
			subresource: "",
		});
		record.user.extra["authentication.kubernetes.io/credential-id"] = [
			"JTI=publication-command",
		];
	}
	if (id === 110)
		record.user.extra["authentication.kubernetes.io/credential-id"] = [
			"JTI=preparation-command",
		];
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
			firstArchive: baselineDigest(resultData["results.gz"]),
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
function measuredHistoricalEvidence(
	originalArchive,
	planDigest,
	alter,
	scenario,
) {
	const run = 49325066018;
	const [adopted] = unpack(originalArchive);
	const capacity = Object.keys(adopted.files)
		.find((file) => file.startsWith("evidence/capacity/"))
		.split("/")
		.at(-1)
		.slice(0, -5);
	const validator = createHash("sha256")
		.update(
			Buffer.from(
				adopted.files["evidence/template-validation/codex/candidate.json"],
				"base64",
			),
		)
		.digest("hex");
	adopted.files["api/template-validation-codex.json"] = Buffer.from(
		JSON.stringify({
			schemaVersion: 2,
			kind: "adopted-template-validation",
			candidate: {
				validatedAt: Date.parse("2026-12-14T16:30:00Z"),
				validUntil: Date.parse(
					scenario === "expired"
						? "2026-12-14T16:32:00Z"
						: "2026-12-14T17:40:00Z",
				),
			},
			adoption: {
				adoptedAt: Date.parse("2026-12-14T16:31:00Z"),
				provenance: { candidateFileSha256: validator },
			},
		}),
	).toString("base64");
	const archive = restoredPublication(adopted);
	const tool = {
		sourceSha: "552e866d4b96896b8bef899719da1bfa7253c900",
		treeSha: "5".repeat(40),
		protocolVersion: 1,
	};
	const records = {
		["e".repeat(64)]: {
			legacy: {
				boundaryRef: productionPreflightCutoverBoundary,
				evidenceSha256: "f".repeat(64),
				outcome: "no-prior-attempt",
			},
		},
	};
	const keys = [];
	const events = [];
	let version = 389;
	let sequence = 0;
	let recordedData;
	const timestamp = () =>
		new Date(
			Date.parse("2026-12-14T16:37:00Z") + sequence * 2_000,
		).toISOString();
	const mutation = (data) => {
		const previousVersion = String(version++);
		const event = resultRequest(run, 600 + sequence, timestamp(), {
			version: String(version),
		});
		sequence++;
		delete event.resultPublication;
		event.requestObject = [
			{ op: "test", path: "/metadata/uid", value: uid },
			{ op: "test", path: "/metadata/resourceVersion", value: previousVersion },
			{ op: "add", path: "/data", value: data },
		];
		event.responseObject = {
			kind: "Secret",
			metadata: event.objectResponse,
			data,
		};
		events.push(event);
	};
	const secretData = (useArchive = false) => ({
		"measurement-attempts.v1.gz": gzipSync(
			JSON.stringify({ schemaVersion: 2, records }),
		).toString("base64"),
		...(useArchive && { "results.gz": archive }),
	});
	const initial = resultRequest(run, 599, "2026-12-14T16:36:40Z", {
		verb: "get",
		version: String(version),
	});
	initial.responseObject = {
		kind: "Secret",
		metadata: initial.objectResponse,
		data: undefined,
	};
	events.push(initial);
	const save = (useArchive = false) => {
		if (recordedData) {
			const readTime = new Date(Date.parse(timestamp()) - 1_000).toISOString();
			const read = resultRequest(run, 610 + sequence, readTime, {
				verb: "get",
				version: String(version),
			});
			read.responseObject = {
				kind: "Secret",
				metadata: read.objectResponse,
				data: recordedData,
			};
			events.push(read);
		}
		recordedData = secretData(useArchive);
		mutation(recordedData);
	};
	for (const [index, templateId] of ["codex", "claude"].entries()) {
		const tuple = projectProductionMeasurement(
			{
				namespace: "agent-infra",
				sourceCommit: adopted.source,
				imageDigest: "sha256:" + digest,
				templateId,
				driver: templateId,
				protocol:
					templateId === "codex"
						? "openai-responses-v1"
						: "anthropic-messages-v1",
				transport: "paseo-sdk-pod",
				configurationRevision: "fixture-configuration",
				runtimeConfigVersion: "fixture-runtime",
				modelId: "fixture-model",
				modelOptionId: "fixture:model",
				reasoningLevel: "high",
				approvedRelayOrigin: "https://relay.example.test",
			},
			{ clusterUid: uid, namespaceUid: uid, installationId: "fixture" },
			{
				resourceProfileRef: "tiny",
				resources: {
					requests: { cpu: "1", memory: "1Gi" },
					limits: { cpu: "1", memory: "1Gi" },
				},
				storageSize: "20Gi",
				storageClassName: "fixture-class",
			},
		);
		const key = measurementTupleKey(tuple);
		keys.push(key);
		const attempt = {
			attemptId: "00000000-0000-4000-8000-00000000000" + index,
			startedAt: Date.parse(timestamp()),
			origin: {
				run: String(run),
				attempt: "1",
				planSha256: planDigest,
				approvalRef: null,
				principalRef: productionMeasurementPrincipal,
				authorizationRevision: productionMeasurementAuthorizationRevision(
					actor,
					["system:authenticated"],
				),
				validationId:
					"template-validation-00000000-0000-4000-8000-00000000001" + index,
				evidenceRef: `run-${run}-attempt-1:ack-preflight-${templateId}-9702a003`,
				tool,
			},
		};
		const prior =
			index === 0 &&
			[
				"at-limit",
				"below-limit",
				"at-limit-prepended",
				"below-limit-prepended",
			].includes(scenario)
				? Array.from(
						{ length: scenario.startsWith("at-limit") ? 10 : 9 },
						(_, i) => ({
							...attempt,
							attemptId: "prior-" + i,
							startedAt: Date.parse("2026-12-14T10:00:00Z") + i,
							terminal: { outcome: "failed" },
							origin: {
								...attempt.origin,
								run: "49325066017",
								validationId: "prior-" + i,
							},
						}),
					)
				: [];
		if (index === 0) {
			if (prior.length) records[key] = { attempts: prior };
			initial.responseObject.data = secretData();
		}
		if (scenario === "principal")
			attempt.origin.principalRef = "another-subject";
		if (scenario === "approval")
			attempt.origin.approvalRef = "approval-49325066017-1";
		if (scenario === "evidence")
			attempt.origin.evidenceRef =
				"run-49325066017-attempt-1:ack-preflight-codex-9702a003";
		if (scenario === "authorization")
			attempt.origin.authorizationRevision = "b".repeat(64);
		records[key] = {
			attempts: scenario?.endsWith("-prepended")
				? [attempt, ...prior]
				: [...prior, attempt],
		};
		save();
		attempt.terminal = {
			outcome: "passed",
			candidateSha256: validator,
			capacitySha256: capacity,
		};
		save();
	}
	for (const record of Object.values(records))
		for (const attempt of record.attempts ?? [])
			if (attempt.origin.run === String(run))
				attempt.adoptedArchiveSha256 = preflightArchiveSha256(adopted);
	save(true);
	const readback = resultRequest(run, 609, "2026-12-14T16:40:00Z", {
		verb: "get",
		version: String(version),
	});
	readback.resultBytes = baselineDigest(archive);
	readback.responseObject = {
		kind: "Secret",
		metadata: readback.objectResponse,
		data: recordedData,
	};
	events.push(
		{
			...readback,
			auditID: "event-608",
			requestReceivedTimestamp: "2026-12-14T16:39:50Z",
			stageTimestamp: "2026-12-14T16:39:50Z",
		},
		readback,
	);
	const final = {
		...snapshot.results,
		version: String(version),
		content: baselineContent(recordedData),
	};
	const observation = evidence().filter((event) => event.auditID !== "event-4");
	for (const event of observation)
		if (event.objectResponse?.name === "production-preflight-results")
			event.objectResponse.resourceVersion = final.version;
	const gate = "--output /runner/_temp/deploy-executor/gate.json";
	const log =
		[
			"gate --preflight-pending " + gate,
			"gate --preflight-pending " + gate,
			"preflight",
			"gate --preflight-pending " + gate,
			"preflight-retained",
			"diff",
			"gate --preflight-pending " + gate,
			"gate " + gate,
			"deploy",
			"verify",
		]
			.map((command) => "$ deploy.sh prod " + command)
			.join("\n") + "\n";
	const commands = historicalSuccessfulApplyCommands(log);
	if (scenario?.startsWith("read-")) {
		const read = events.find((event) => event.auditID === "event-611");
		if (scenario === "read-reference") read.objectRef.resourceVersion = "999";
		if (scenario === "read-content")
			read.responseObject = {
				...read.responseObject,
				data: { ...read.responseObject.data, other: "YQ==" },
			};
		if (scenario === "read-unsettled") read.stage = "RequestReceived";
		if (scenario === "read-missing") events.splice(events.indexOf(read), 1);
	}
	alter?.(events);
	return {
		keys,
		tool,
		log,
		commands,
		recordedData,
		snapshot: {
			...snapshot,
			results: final,
			resultArchive: baselineDigest(archive),
		},
		events: [
			...observation,
			...events.map((event) => parseProductionBaselineAuditEvent(event)),
		],
		sources: new Map(sources).set(run, {
			...sources.get(run),
			digest: baselineDigest(log),
			successfulCommands: commands,
		}),
	};
}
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
	measuredHistoricalEvidence,
	originalLogs,
	planWindows,
	restoredPublication,
	resultData,
	resultRequest,
	snapshot,
	sources,
	uid,
};

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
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
import { acceptanceWindows } from "./production-baseline-redemptions.mjs";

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
			[...acceptanceWindows].flatMap(([run, start], index, attempts) => {
				const at = (seconds) =>
					new Date(Date.parse(start) + seconds * 1_000).toISOString();
				const namespace = "agent-infra-deploy-logs";
				const name = `deploy-log-${run}-1-plan`;
				const save = audit(
					run,
					`acceptance-${run}-save`,
					name,
					namespace,
					at(5),
				);
				save.requestURI += "?fieldManager=deploy-executor";
				const metadata = ([runId, timestamp], position) => ({
					name: `deploy-log-${runId}-1-plan`,
					namespace,
					uid: `eac82637-f1e4-4c6d-aa83-${String(position).padStart(12, "0")}`,
					resourceVersion: String(200 + position),
					creationTimestamp: new Date(
						Date.parse(timestamp) + 5_000,
					).toISOString(),
					labels: { "agent-infra.agora.io/deploy-log": "true" },
				});
				save.objectResponse = metadata([run, start], index);
				Object.assign(save.objectRef, {
					uid: save.objectResponse.uid,
					resourceVersion: save.objectResponse.resourceVersion,
				});
				const list = audit(
					run,
					`acceptance-${run}-list`,
					name,
					namespace,
					at(6),
					{ verb: "list" },
				);
				list.requestURI = `/api/v1/namespaces/${namespace}/secrets?labelSelector=agent-infra.agora.io%2Fdeploy-log%3Dtrue`;
				delete list.objectRef.name;
				list.logListExhausted = true;
				list.responseObject = {
					kind: "SecretList",
					metadata: { resourceVersion: "200" },
					items: attempts.slice(0, index + 1).map((attempt, position) => ({
						metadata: metadata(attempt, position),
					})),
				};
				list.logListInventory =
					parseProductionBaselineAuditEvent(list).logListInventory;
				const fallback = audit(
					run,
					`acceptance-${run}-list-fallback`,
					name,
					"agent-infra-deployer",
					at(7),
					{ verb: "list" },
				);
				fallback.requestURI =
					"/api/v1/namespaces/agent-infra-deployer/secrets?labelSelector=agent-infra.agora.io%2Fdeploy-log%3Dtrue";
				delete fallback.objectRef.name;
				fallback.logListExhausted = true;
				fallback.responseObject = { ...list.responseObject, items: [] };
				fallback.logListInventory =
					parseProductionBaselineAuditEvent(fallback).logListInventory;
				return [save, list, fallback];
			}),
		)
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
const historicalToolSource = "552e866d4b96896b8bef899719da1bfa7253c900";
let originalPreflightModules;

function originalPreflight() {
	if (originalPreflightModules) return originalPreflightModules;
	const root = new URL("../../", import.meta.url);
	const preflight = new URL("deploy/ack/", root);
	const frozenSource = (file, imports = {}) => {
		const source = execFileSync(
			"git",
			[
				"--no-replace-objects",
				"show",
				historicalToolSource + ":deploy/ack/" + file,
			],
			{ cwd: fileURLToPath(root), encoding: "utf8" },
		);
		const resolved = source.replace(
			/(?<=from ")([^"\n]+)(?=")/gu,
			(name) =>
				imports[name] ??
				(name.startsWith(".")
					? new URL(name, preflight).href
					: import.meta.resolve(name)),
		);
		return (
			"data:text/javascript;base64," +
			Buffer.from(stripTypeScriptTypes(resolved), "utf8").toString("base64")
		);
	};
	const results = frozenSource("preflight-results.ts");
	const attempts = frozenSource("preflight-attempts.ts", {
		"./preflight-results.ts": results,
	});
	originalPreflightModules = Promise.all([
		import(attempts),
		import(results),
		import(frozenSource("template-preflight-production.ts")),
	]);
	return originalPreflightModules;
}

async function measuredHistoricalEvidence(
	originalArchive,
	planDigest,
	alter,
	scenario,
) {
	const [originalStore, originalResults, originalTerminal] =
		await originalPreflight();
	const { adoptTemplateValidationV2 } = await import(
		"../../packages/model-catalog/dist/index.mjs"
	);
	const run = 49325066018;
	const [adopted] = unpack(originalArchive);
	const tool = {
		sourceSha: historicalToolSource,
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
	const candidateFor = (templateId, imageDigest, executionId, validatedAt) => ({
		schemaVersion: 1,
		templateId,
		executionId,
		imageDigest,
		sourceCommit: adopted.source,
		driver: templateId === "opencode" ? "acp" : templateId,
		configurationRevision: "fixture-configuration",
		status: "passed",
		evidenceKind: "real-runtime-model",
		modelId: "fixture-model",
		validatedAt,
		validUntil: validatedAt + 60 * 60 * 1000,
	});
	const publishCandidate = (candidate, adoptedAt) => {
		const templateId = candidate.templateId;
		const candidateFile = `evidence/template-validation/${templateId}/candidate.json`;
		const preflightFile = `evidence/template-validation/${templateId}/preflight.json`;
		const candidateBytes = Buffer.from(JSON.stringify(candidate));
		adopted.files[candidateFile] = candidateBytes.toString("base64");
		adopted.files[`api/template-validation-${templateId}.json`] = Buffer.from(
			JSON.stringify(
				adoptTemplateValidationV2({
					candidate,
					context: {
						sourceCommit: adopted.source,
						clusterUid: uid,
						namespace: "agent-infra",
						namespaceUid: uid,
						installationId: "fixture",
					},
					adoptedAt,
					candidateFileSha256: createHash("sha256")
						.update(candidateBytes)
						.digest("hex"),
					preflightFileSha256: createHash("sha256")
						.update(Buffer.from(adopted.files[preflightFile], "base64"))
						.digest("hex"),
				}),
			),
		).toString("base64");
		return candidateBytes;
	};
	const measurements = ["codex", "claude"].map((templateId, index) => {
		const imageDigest = "sha256:" + (index === 0 ? digest : "2".repeat(64));
		const tuple = projectProductionMeasurement(
			{
				namespace: "agent-infra",
				sourceCommit: adopted.source,
				imageDigest,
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
		const validationId =
			"template-validation-00000000-0000-4000-8000-00000000001" + index;
		const origin = {
			run: String(run),
			attempt: "1",
			planSha256: planDigest,
			approvalRef: null,
			principalRef: productionMeasurementPrincipal,
			validationId,
			authorizationRevision: productionMeasurementAuthorizationRevision(actor, [
				"system:authenticated",
			]),
			evidenceRef: `run-${run}-attempt-1:ack-preflight-${templateId}-9702a003`,
			tool,
		};
		const validatedAt = Date.parse("2026-12-14T16:37:01Z") + index * 3000;
		const candidateReceipt = candidateFor(
			templateId,
			imageDigest,
			validationId,
			validatedAt,
		);
		const candidate =
			templateId === "codex"
				? publishCandidate(candidateReceipt, Date.parse("2026-12-14T16:37:05Z"))
				: Buffer.from(JSON.stringify(candidateReceipt));
		const capacity = Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				scope: "ack-runtime-capacity",
				imageDigest,
				sourceCommit: adopted.source,
				resourceConfigurationHash: tuple.resourceHash,
				terminalStatus: "completed",
			}),
		);
		const capacityDigest = createHash("sha256").update(capacity).digest("hex");
		adopted.files[`evidence/capacity/${capacityDigest}.json`] =
			capacity.toString("base64");

		return {
			templateId,
			tuple,
			key: measurementTupleKey(tuple),
			origin,
			candidate,
			capacity,
			capacityDigest,
			imageDigest,
		};
	});
	for (const [index, templateId] of ["claude", "pi", "opencode"].entries()) {
		const candidate = candidateFor(
			templateId,
			"sha256:" + String(index + 3).repeat(64),
			"historical-cached-" + templateId,
			Date.parse("2026-12-14T16:05:00Z"),
		);
		publishCandidate(candidate, Date.parse("2026-12-14T16:07:00Z"));
	}
	adopted.files["worker/execution-capacity-profiles.json"] = Buffer.from(
		JSON.stringify(
			measurements.map(({ imageDigest, capacityDigest, tuple }) => ({
				schemaVersion: 1,
				maximumConcurrentExecutions: 1,
				imageDigest,
				conformanceEvidenceHash: capacityDigest,
				resourceConfigurationHash: tuple.resourceHash,
			})),
		),
	).toString("base64");
	const [firstMeasurement] = measurements;
	const priorAttempt = (index) => ({
		attemptId: "prior-" + index,
		startedAt: Date.parse("2026-12-14T10:00:00Z") + index,
		terminal: { outcome: "failed" },
		origin: {
			...firstMeasurement.origin,
			run: "49325066017",
			validationId: "prior-" + index,
		},
	});
	const usePrior = [
		"at-limit",
		"below-limit",
		"at-limit-prepended",
		"below-limit-prepended",
	].includes(scenario);
	if (usePrior)
		records[firstMeasurement.key] = {
			attempts: Array.from({ length: 9 }, (_, index) => priorAttempt(index)),
		};
	const encodeLedger = (entries) =>
		gzipSync(JSON.stringify({ schemaVersion: 2, records: entries })).toString(
			"base64",
		);
	const ledgerField = "measurement-attempts.v1.gz";
	let recordedData = { [ledgerField]: encodeLedger(records) };
	let version = 389;
	let nextTime = Date.parse("2026-12-14T16:36:59.500Z");
	const nextReadIds = [
		599, 610, 611, 612, 613, 615, 616, 617, 614, 608, 609,
	].values();
	const events = [];
	const readSecret = async (args) => {
		const timestamp = new Date(nextTime).toISOString();
		nextTime += 500;
		const [verb, resource, name] = args;
		assert.equal(resource, "secret");
		assert.equal(name, originalStore.preflightResultSecret);
		let patch;
		if (verb === "patch") {
			patch = JSON.parse(
				readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
			);
			assert.deepEqual(patch.slice(0, 2), [
				{ op: "test", path: "/metadata/uid", value: uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: String(version),
				},
			]);
			assert.equal(patch[2].op, "add");
			assert.equal(patch[2].path, "/data");
			recordedData = patch[2].value;
			version++;
		} else assert.equal(verb, "get");
		const request = resultRequest(
			run,
			patch ? version + 210 : nextReadIds.next().value,
			timestamp,
			{ verb, version: String(version) },
		);
		delete request.resultPublication;
		const object = {
			kind: "Secret",
			apiVersion: "v1",
			metadata: request.objectResponse,
			data: recordedData,
		};
		events.push({
			...request,
			responseObject: object,
			...(patch && { requestObject: patch }),
		});
		return JSON.stringify(object);
	};
	const store = originalStore.createPreflightAttemptStore(readSecret, {
		now: () => nextTime,
	});
	const archive = restoredPublication(adopted, originalResults);
	const directory = mkdtempSync(
		join(tmpdir(), "historical-measurement-receipts-"),
	);
	try {
		const bindings = [];
		for (const {
			tuple,
			origin,
			templateId,
			candidate,
			capacity,
		} of measurements) {
			const { attemptId } = await store.startAttempt(tuple, origin);
			writeFileSync(
				join(
					directory,
					"template-validation-" + templateId + ".candidate.json",
				),
				candidate,
				{ mode: 0o600 },
			);
			writeFileSync(
				join(directory, "runtime-capacity.receipt.json"),
				capacity,
				{ mode: 0o600 },
			);
			await originalTerminal.persistProtectedTemplateSuccess(
				{ store, tuple, attemptId, validationId: origin.validationId },
				{ templateId, outputDirectory: directory },
			);
			bindings.push({ tuple, attemptId });
		}
		await store.completeMeasurements(
			bindings,
			originalResults.unpack(archive)[0],
			{ run: String(run), attempt: "1" },
		);
		const comparison = JSON.parse(
			await readSecret([
				"get",
				"secret",
				originalStore.preflightResultSecret,
				"-o",
				"json",
			]),
		);
		assert.equal(
			originalResults.pack(
				originalResults.unpack(archive)[0],
				originalResults.unpack(comparison.data["results.gz"]),
				undefined,
				originalStore.preflightResultByteLimit(comparison.data),
			),
			comparison.data["results.gz"],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
	assert.equal(recordedData["results.gz"], archive);
	let resultArchive = archive;
	const changeArchive = [
		"expired",
		"adoption-missing",
		"adoption-malformed",
		"adoption-wrong-candidate",
		"adoption-wrong-execution",
		"adoption-validity-drift",
		"adoption-configuration-drift",
	].includes(scenario);
	if (changeArchive) {
		const retained = unpack(archive)[0];
		const key = "api/template-validation-codex.json";
		const record = JSON.parse(Buffer.from(retained.files[key], "base64"));
		if (scenario === "expired")
			record.candidate.validUntil = Date.parse("2026-12-14T16:32:00Z");
		if (scenario === "adoption-wrong-candidate")
			record.adoption.provenance.candidateFileSha256 = "b".repeat(64);
		if (scenario === "adoption-wrong-execution")
			record.candidate.executionId = measurements[1].origin.validationId;
		if (scenario === "adoption-validity-drift")
			record.candidate.validUntil -= 1_000;
		if (scenario === "adoption-configuration-drift")
			record.candidate.configurationRevision = "changed-configuration";
		if (scenario === "adoption-missing") delete record.adoption;
		retained.files[key] = Buffer.from(
			scenario === "adoption-malformed" ? "{" : JSON.stringify(record),
		).toString("base64");
		resultArchive = restoredPublication(retained, originalResults);
	}
	for (const event of events) {
		const source = event.responseObject.data;
		const { records: entries } = JSON.parse(
			gunzipSync(Buffer.from(source[ledgerField], "base64")),
		);
		if (usePrior && scenario.startsWith("at-limit"))
			entries[firstMeasurement.key].attempts.splice(9, 0, priorAttempt(9));
		if (
			scenario?.endsWith("-prepended") &&
			entries[firstMeasurement.key].attempts.at(-1).origin.run === String(run)
		)
			entries[firstMeasurement.key].attempts.unshift(
				entries[firstMeasurement.key].attempts.pop(),
			);
		for (const record of Object.values(entries))
			for (const attempt of record.attempts ?? []) {
				if (attempt.origin.run !== String(run)) continue;
				if (scenario === "principal")
					attempt.origin.principalRef = "another-subject";
				if (scenario === "approval")
					attempt.origin.approvalRef = "approval-49325066017-1";
				if (scenario === "evidence")
					attempt.origin.evidenceRef =
						"run-49325066017-attempt-1:ack-preflight-codex-9702a003";
				if (scenario === "authorization")
					attempt.origin.authorizationRevision = "b".repeat(64);
				if (changeArchive && attempt.adoptedArchiveSha256)
					attempt.adoptedArchiveSha256 = preflightArchiveSha256(
						unpack(resultArchive)[0],
					);
			}
		const data = {
			...source,
			[ledgerField]: encodeLedger(entries),
			...(source["results.gz"] && { "results.gz": resultArchive }),
		};
		event.responseObject = { ...event.responseObject, data };
		if (event.requestObject) event.requestObject[2].value = data;
	}
	recordedData = events.at(-1).responseObject.data;
	const keys = measurements.map(({ key }) => key);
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
		const readId =
			scenario === "read-adoption-write-after"
				? "event-617"
				: scenario === "read-adoption-write-before"
					? "event-614"
					: "event-611";
		const read = events.find((event) => event.auditID === readId);
		if (scenario === "read-reference") read.objectRef.resourceVersion = "999";
		if (scenario === "read-content")
			read.responseObject = {
				...read.responseObject,
				data: { ...read.responseObject.data, other: "YQ==" },
			};
		if (scenario === "read-unsettled") read.stage = "RequestReceived";
		if (scenario === "read-missing" || scenario.startsWith("read-adoption-"))
			events.splice(events.indexOf(read), 1);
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
			resultArchive: baselineDigest(resultArchive),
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

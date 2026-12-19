import { ordinaryReadbackScopeNameV1 } from "../../packages/contracts/src/pilot/ordinary-production-readback.ts";

const times = new Map([
	[49489674128, "2026-12-15T07:48:00Z"],
	[49535013176, "2026-12-15T12:15:00Z"],
	[49666752955, "2026-12-15T22:57:00Z"],
]);

export const acceptanceWindows = new Map([
	[49443420597, "2026-12-15T02:03:47Z"],
	[49462625882, "2026-12-15T04:24:14Z"],
	[49478174823, "2026-12-15T06:19:46Z"],
	[49699318331, "2026-12-16T02:12:25Z"],
	[49956852088, "2026-12-17T02:10:11Z"],
]);

function acceptanceRecords(archives, installationId, namespaceUid) {
	return [...acceptanceWindows].flatMap(([run, start]) => {
		const archive = archives.find(
			(row) => row.run?.id === run && row.name === "deploy-plan-receipt-1",
		);
		if (!archive) return [];
		const at = (seconds) =>
			new Date(Date.parse(start) + seconds * 1_000).toISOString();
		const passed = Object.entries(JSON.parse(archive.text).accept.templates)
			.filter(([, result]) => result)
			.map(([template]) => template);
		const templates = ["claude", "codex", "opencode", "pi"];
		const ids = (template) => ({
			request: `request-${run}-${template}`,
			platform: `platform-${run}-${template}`,
			directory: `directory-${run}-${template}`,
			worker: `worker-${run}-${template}`,
		});
		const subjectRef = `synthetic-subject-${run}`;
		const principalStop = run === 49443420597 || run === 49462625882;
		const probe = `subject-lookup-${run}`;
		const binding = (template) => ({
			run,
			attempt: 1,
			installationId,
			namespaceUid,
			subjectRef,
			template,
			sessionRef: `session-${run}-${template}`,
			executionRef: `execution-${run}-${template}`,
		});
		const records = {
			run,
			attempt: 1,
			executor: archive.run.head_sha,
			artifact: { id: archive.id, digest: archive.digest },
			log: {
				save: `event-acceptance-${run}-save`,
				lists: [
					`event-acceptance-${run}-list`,
					`event-acceptance-${run}-list-fallback`,
				],
				deletions: [],
			},
			coverage: [
				"task-api",
				"platform-db",
				"directory-db",
				"worker",
				"protected-logs",
			].map((source) => ({
				source,
				installationId,
				from: start,
				through: "2026-12-17T06:17:00Z",
			})),
			...(principalStop && {
				principalBoundary: {
					command: {
						errorCode: "TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED",
						failedRequest: probe,
						completedAt: at(4),
					},
					requests: [
						{
							id: probe,
							run,
							attempt: 1,
							installationId,
							namespaceUid,
							method: "GET",
							route: "/api/v2/me/api-identity",
							status: 401,
							startedAt: at(2),
							completedAt: at(3),
						},
					],
				},
			}),
			requests: principalStop
				? []
				: templates.map((template) => ({
						id: ids(template).request,
						origin: "production-acceptance",
						status: 202,
						...binding(template),
						startedAt: at(2),
						completedAt: at(3),
						terminal: "cleaned",
						children: [
							ids(template).platform,
							ids(template).directory,
							ids(template).worker,
						],
					})),
			operations: principalStop
				? []
				: templates.flatMap((template) =>
						["platform-db", "directory-db", "worker"].map((source) => ({
							id: ids(template)[source.replace("-db", "")],
							source,
							parent: ids(template).request,
							...binding(template),
							startedAt: at(2.1),
							completedAt: "2026-12-17T05:10:00.000Z",
							terminal:
								source === "worker" ||
								(source === "platform-db" && passed.includes(template))
									? "cleaned"
									: "rolled-back",
							...(source !== "worker" && {
								transactionRef: `${source}-transaction-${run}-${template}`,
								...(source === "platform-db" &&
									passed.includes(template) && { committedAt: at(3.2) }),
								...(source === "directory-db" && { readCompletedAt: at(3.1) }),
							}),
							...(source === "worker" && {
								result: passed.includes(template) ? "passed" : "failed",
								...(passed.includes(template) && { resultObservedAt: at(4) }),
								...(run === 49699318331 &&
									template === "codex" && {
										resultObservedAt: "2026-12-17T05:09:55.000Z",
									}),
							}),
							children: [],
						})),
					),
		};
		return [records];
	});
}

export async function syntheticHistoricalScopes(archives, snapshot) {
	const names = {};
	const published = [...archives];
	for (const archive of published) {
		if (!archive.name?.startsWith("ordinary-readback-scope-")) continue;
		const apply = published.find(
			(record) =>
				record.run.id === archive.run.id &&
				record.name === "deploy-apply-receipt-1",
		);
		const { sourceSha, version } = JSON.parse(apply.text);
		archive.scope = {
			schemaVersion: 1,
			run: String(archive.run.id),
			attempt: "1",
			phase: "apply",
			dispatchSha: archive.run.head_sha,
			purpose: "gate",
			registration: `10000000-0000-4000-8000-${String(archive.id).padStart(12, "0")}`,
			target: {
				namespace: "agent-infra",
				release: "agent-infra",
				namespaceUid: snapshot.namespaceUid,
				revision: snapshot.adoption.revision,
				manifestRevision: snapshot.adoption.revision,
				sourceSha: snapshot.adoption.sourceSha,
			},
			candidate: {
				sourceSha,
				version,
				renderSha256: "2".repeat(64),
			},
		};
		const name = await ordinaryReadbackScopeNameV1(archive.scope);
		names[archive.name] = name;
		archive.name = name;
		archive.text = `${name}\n`;
	}
	return names;
}

export function historicalRedemptionFixture(
	archives,
	installation,
	wrongReplica = false,
) {
	const archiveList = [...archives];
	const submissions = [];
	const decisions = [];
	const operations = [];
	const seen = new Set();
	for (const archive of archiveList) {
		if (!archive.name?.startsWith("ordinary-readback-scope-")) continue;
		const run = archive.run.id;
		const verified = !seen.has(run);
		const before = Date.parse(times.get(run)) + (verified ? 0 : 20_000);
		const timestamp = (second) =>
			new Date(before + second * 1000).toISOString();
		const workerReturnedAt = timestamp(8);
		const platformStartedAt = timestamp(8.1);
		const directoryStartedAt = timestamp(8.2);
		const scope = {
			run,
			attempt: 1,
			scopeId: archive.id,
			scopeName: archive.name,
			scope: archive.scope,
			installation,
			pod: "fixture-receiver-pod",
			purpose: "gate",
		};
		const discovery = `discover-${archive.id}`;
		const redemption = `redeem-${archive.id}`;
		const challenge = `challenge-${archive.id}`;
		submissions.push(
			{ ...scope, request: discovery, kind: "discover", sentAt: timestamp(1) },
			{
				...scope,
				request: redemption,
				kind: "redeem",
				sentAt: timestamp(4),
				challenge,
			},
		);
		seen.add(run);
		decisions.push(
			{
				...scope,
				request: discovery,
				status: 200,
				receivedAt: timestamp(2),
				finishedAt: timestamp(3),
				expiresAt: timestamp(42),
				challenge,
			},
			{
				...scope,
				request: redemption,
				status: verified ? 200 : 403,
				stage: verified ? "gate" : "before-binding",
				...(verified && {
					receiverTimeline: {
						workerReturnedAt,
						platformStartedAt,
						directoryStartedAt,
					},
					gate: {
						platformMigrationTime: 5,
						directoryMigrationTime: 7,
						activeExecutions: 0,
					},
				}),
				receivedAt: timestamp(5),
				finishedAt: timestamp(10),
				challenge,
			},
		);
		if (wrongReplica && verified && run === 49489674128) {
			const request = `wrong-replica-${archive.id}`;
			submissions.push({
				...scope,
				request,
				kind: "redeem",
				sentAt: timestamp(3.1),
				challenge,
			});
			decisions.push({
				...scope,
				request,
				status: 421,
				pod: "another-receiver-replica",
				receivedAt: timestamp(3.2),
				finishedAt: timestamp(3.3),
			});
		}
		for (const [domain, startedAt, finishedAt] of verified
			? [
					["workers", timestamp(5.1), workerReturnedAt],
					["platform", platformStartedAt, timestamp(9.2)],
					["directory", directoryStartedAt, timestamp(9)],
				]
			: []) {
			operations.push({
				id: `${domain}-${archive.id}`,
				domain,
				request: redemption,
				installation,
				startedAt,
				finishedAt,
				state: "completed",
			});
		}
	}
	const namespaceUid = submissions[0]?.scope.target.namespaceUid;
	return {
		submissions,
		decisions,
		operations,
		acceptance: acceptanceRecords(archiveList, installation, namespaceUid),
	};
}

export function addVerifyToExistingGate(records) {
	const scopeId = 16878526617;
	const additions = { submissions: [], decisions: [] };
	for (const stream of ["submissions", "decisions"]) {
		additions[stream] = records[stream]
			.filter((row) => row.scopeId === scopeId)
			.map((row) => {
				const { candidate: _candidate, ...scope } = row.scope;
				return {
					...row,
					request: `${row.request}-verify`,
					purpose: "verify",
					scope: {
						...scope,
						purpose: "verify",
						workerUids: ["7f3db331-82a8-49b8-bea8-afa827de91c8"],
					},
					...(row.challenge && { challenge: `${row.challenge}-verify` }),
				};
			});
	}
	const redeem = additions.decisions.find((row) =>
		row.request.startsWith("redeem-"),
	);
	redeem.status = 200;
	redeem.stage = "workers";
	records.operations.push({
		id: "additional-worker",
		domain: "workers",
		request: redeem.request,
		installation: redeem.installation,
		startedAt: redeem.receivedAt,
		finishedAt: redeem.finishedAt,
		state: "completed",
	});
	records.submissions.push(...additions.submissions);
	records.decisions.push(...additions.decisions);
}

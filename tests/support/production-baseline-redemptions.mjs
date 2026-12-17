import { ordinaryReadbackScopeNameV1 } from "../../packages/contracts/src/pilot/ordinary-production-readback.ts";

const times = new Map([
	[49489674128, "2026-12-15T07:48:00Z"],
	[49535013176, "2026-12-15T12:15:00Z"],
	[49666752955, "2026-12-15T22:57:00Z"],
]);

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

export function historicalRedemptionFixture(archives, installation) {
	const submissions = [];
	const decisions = [];
	const operations = [];
	const seen = new Set();
	for (const archive of archives) {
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
	return { submissions, decisions, operations };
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

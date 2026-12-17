const times = new Map([
	[49489674128, "2026-12-15T07:48:00Z"],
	[49535013176, "2026-12-15T12:15:00Z"],
	[49666752955, "2026-12-15T22:57:00Z"],
]);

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
		const scope = {
			run,
			attempt: 1,
			scopeId: archive.id,
			scopeName: archive.name,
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
		for (const domain of verified ? ["workers", "platform", "directory"] : []) {
			operations.push({
				id: `${domain}-${archive.id}`,
				domain,
				request: redemption,
				installation,
				startedAt: timestamp(6),
				finishedAt: timestamp(9),
				state: "completed",
			});
		}
	}
	return { submissions, decisions, operations };
}

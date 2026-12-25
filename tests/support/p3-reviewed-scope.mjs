import { createHash } from "node:crypto";

const repo = "AgoraIO-Extensions/agent-infra";
const path = ".github/p3-remaining-6045.json";
const original = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
const digest = (tuple) =>
	createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
const iso = (at) => new Date(at).toISOString().replace(".000Z", "Z");

// The protected local fixture supplies its own dispatch fingerprint and the
// prepared namespace before serialization. Both readers get the same bytes.
export function reviewedP3Fixture({
	bindingSha256 = "b".repeat(64),
	namespaceUid = "11111111-1111-4111-8111-111111111111",
	installationId = "22222222-2222-4222-8222-222222222222",
	clusterUid = "33333333-3333-4333-8333-333333333333",
	configurationVersion = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
	materialVersion = "44444444-4444-4444-8444-444444444444",
	executorSha = "a".repeat(40),
	now = Date.parse("2026-12-25T03:00:00Z"),
	change,
} = {}) {
	const reviewedHead = "d".repeat(40);
	const actions = [
		"acquire",
		"probe",
		"retire-deny",
		"retire-recovery",
		"seal",
		"configuration",
		"materials",
		"reserve",
		"deploy",
		"precheck",
		"prepare",
		"publish",
		"apply",
		"pending",
		"model",
		"final",
	];
	const record = {
		purpose: "6045-p3-remaining-install",
		repository: repo,
		workflow: ".github/workflows/deploy-preview.yml",
		ref: "refs/heads/main",
		slot: "p3",
		namespace: "agent-infra-preview-p3",
		compute: { agent: "eci", session: "eci" },
		originalMerge: original,
		prepared: { run: 51381248649, attempt: 1 },
		sourceSha: "510c6e9f731700ef4689ea7ead376f42ce6974b6",
		browserDeclarationSha256:
			"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110",
		bindingSha256,
		namespaceUidSha256: digest(["p3", "namespace", namespaceUid]),
		installationSha256: digest([
			"p3",
			clusterUid,
			namespaceUid,
			installationId,
		]),
		configurationVersion,
		materialVersion,
		start: now - 60_000,
		expiresAt: now + 3_600_000,
		closeoutMs: 60_000,
		workMs: Object.fromEntries(actions.map((action) => [action, 30_000])),
	};
	change?.(record);
	const bytes = Buffer.from(JSON.stringify(record, null, 2) + "\n");
	const blob = createHash("sha1")
		.update(`blob ${bytes.length}\0`)
		.update(bytes)
		.digest("hex");
	const mergedAt = Math.floor(now / 1000) * 1000 - 2000;
	const file = {
		type: "file",
		path,
		sha: blob,
		encoding: "base64",
		content: bytes.toString("base64"),
	};
	const responses = new Map([
		[
			"branches/main",
			{ name: "main", protected: true, commit: { sha: executorSha } },
		],
		[
			`commits?sha=${executorSha}&path=${path}&per_page=2`,
			[{ sha: executorSha }],
		],
		[
			`commits?sha=${executorSha}&path=.github/p3-release-6045.json&per_page=2`,
			[{ sha: original }],
		],
		[
			`commits/${executorSha}/pulls?per_page=2`,
			[
				{
					number: 88,
					state: "closed",
					merge_commit_sha: executorSha,
					base: { ref: "main", repo: { full_name: repo } },
					head: { sha: reviewedHead, repo: { full_name: repo } },
					merged_at: iso(mergedAt),
				},
			],
		],
		[
			`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
			{
				total_count: 1,
				check_runs: [
					{
						id: 321,
						head_sha: reviewedHead,
						name: "PR Gate",
						app: { id: 15368 },
						status: "completed",
						conclusion: "success",
						completed_at: iso(mergedAt - 1000),
					},
				],
			},
		],
		[
			"pulls/88/files?per_page=2",
			[{ filename: path, sha: blob, status: "added" }],
		],
		[`contents/${path}?ref=${reviewedHead}`, { ...file }],
		[`contents/${path}?ref=${executorSha}`, { ...file }],
	]);
	const reads = [];
	function get(route) {
		reads.push(route);
		if (!responses.has(route)) throw new Error("unexpected public read");
		return structuredClone(responses.get(route));
	}
	return {
		get,
		responses,
		reads,
		record,
		bytes,
		blob,
		reviewedHead,
		executorSha,
		now,
		mergedAt,
		namespaceUid,
		installationId,
		clusterUid,
	};
}

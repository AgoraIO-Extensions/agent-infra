import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, historyFixture } from "./p3-executor-history.mjs";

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

// The installer supplies its exact synthetic bytes. Only the object store
// and public transport are isolated, never the production origin reader.
export function postInstallOriginFixture(
	t,
	bytes,
	{
		advance = true,
		now = Date.now(),
		balance = 60,
		initial = reviewedP3Fixture(),
		provider,
	} = {},
) {
	const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-origin-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const history = historyFixture(dir, initial, { standalone: true });
	const root = history.source;
	const run = (...args) => git(root, ...args);
	const commit = (message) => {
		run("add", "-A");
		run("commit", "-qm", message);
		return run("rev-parse", "HEAD");
	};
	const other = join(root, "other");
	fs.writeFileSync(other, "base\n");
	const base = commit("base");
	const reviewedPath =
		provider === undefined
			? ".github/p3-post-install-6045-ordinary.json"
			: ".github/p3-post-install-6045-pair-" + provider + ".json";
	const file = join(root, reviewedPath);
	fs.writeFileSync(file, bytes);
	const merge = commit("squash");
	const reviewedHead = run(
		"commit-tree",
		merge + "^{tree}",
		"-p",
		base,
		"-m",
		"review",
	);
	const blob = run("rev-parse", merge + ":" + reviewedPath);
	const mergedAt = Math.floor(now / 1000) * 1000 - 2000;
	const pr = {
		number: 89,
		state: "closed",
		merge_commit_sha: merge,
		base: { ref: "main", sha: base, repo: { full_name: repo } },
		head: { sha: reviewedHead, repo: { full_name: repo } },
		merged_at: iso(mergedAt),
	};
	const api = "https://api.github.com/repos/" + repo + "/";
	const gate = {
		id: 322,
		head_sha: reviewedHead,
		name: "PR Gate",
		app: { id: 15368 },
		status: "completed",
		conclusion: "success",
		completed_at: iso(mergedAt - 1000),
		pull_requests: [
			{
				number: pr.number,
				url: api + "pulls/" + pr.number,
				head: { sha: reviewedHead },
				base: { ref: "main", sha: base },
			},
		],
	};
	if (advance) {
		fs.writeFileSync(other, "later\n");
		commit("later");
	}
	const executorSha = run("rev-parse", "HEAD");
	const branch = {
		name: "main",
		protected: true,
		commit: { sha: executorSha },
	};
	const checks = { total_count: 1, check_runs: [gate] };
	const responses = new Map([
		[`commits/${merge}/pulls?per_page=2`, [pr]],
		[
			`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
			checks,
		],
		["branches/main", branch],
	]);
	const reads = [];
	const transport = t.mock.method(child, "execFileSync", (bin, args, opts) => {
		if (bin === "git") {
			assert(!args.includes("fetch"));
			return history.run(args, opts);
		}
		assert.equal(bin, "/usr/bin/curl");
		assert.deepEqual(opts.env, {});
		assert.equal(
			args.at(-2),
			"\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}",
		);
		assert(args.at(-1).startsWith(api));
		const route = args.at(-1).slice(api.length);
		reads.push(route);
		assert(responses.has(route), "unexpected public read");
		return `${JSON.stringify(responses.get(route))}\n200 core 60 ${Math.max(0, balance - reads.length)}`;
	});
	syncBuiltinESMExports();
	t.after(() => {
		transport.mock.restore();
		syncBuiltinESMExports();
	});
	return {
		executorSha,
		base,
		merge,
		reviewedHead,
		blob,
		mergedAt,
		pr,
		gate,
		branch,
		checks,
		responses,
		reads,
		history,
		run,
		commit,
		file,
		other,
	};
}

export const minute = 60_000;
export const at = (hour, minutes) => Date.UTC(2026, 11, 28, hour, minutes);

export function fullSchedule({ until = at(30, 45), ...options } = {}) {
	return reviewedP3Fixture({
		...options,
		now: at(10, 35),
		change(record) {
			record.start = at(10, 30);
			record.expiresAt = until;
			record.closeoutMs = 60 * minute;
			const work = [
				15, 60, 10, 10, 10, 10, 15, 5, 5, 10, 600, 150, 10, 15, 80, 15,
			];
			for (const [i, name] of Object.keys(record.workMs).entries())
				record.workMs[name] = work[i] * minute;
		},
	});
}

// All installation fields and files are synthetic. Only the public
// identification of the two historical reviews is shared with production.
export const interruptedFile = ".github/p3-measurement-6045.json";
export const measurementFile = ".github/p3-next-measurement-6045.json";

// The optional addition belongs to this reviewed checkout, not the tree
// running the tests. Keep all other filesystem calls on their real paths.
export function mockMeasurementCheckout(t, bytes, interrupted) {
	const extra = new URL("../../" + measurementFile, import.meta.url);
	const prior = new URL("../../" + interruptedFile, import.meta.url);
	const stat = fs.lstatSync;
	const lookup = (file, ...args) => {
		if (file?.href !== extra.href && file?.href !== prior.href)
			return stat(file, ...args);
		assert.deepEqual(args, [{ throwIfNoEntry: false }]);
		const entry = file.href === prior.href ? interrupted : bytes;
		return entry && { size: entry.length };
	};
	if (t) {
		const method = t.mock.method(fs, "lstatSync", lookup);
		t.after(() => {
			method.mock.restore();
			syncBuiltinESMExports();
		});
	} else {
		// A standalone --import fixture lives only for this child process.
		fs.lstatSync = lookup;
	}
	syncBuiltinESMExports();
}

export function takeoverFixture(options) {
	return measurementFixture({ ...options, takeoverStart: at(20, 0) });
}

// The unaltered trial is admissible only in the intersection of the two
// requests. The new executor still cannot start until its own actual merge.
export function overlapFixture(options) {
	return measurementFixture({
		...options,
		takeoverStart: at(18, 0),
		mergedAt: at(19, 59),
		now: at(20, 1),
		change(record) {
			record.expiresAt = at(39, 55);
		},
	});
}

export function measurementFixture(options = {}) {
	const creation = {
		pr: 6167,
		base: "595b341e1ad18e21d1752b3e4149845ef08d5f4e",
		reviewedHead: "50aa71a306f70f43982cc0074c6065dd91a4a470",
		merge: "ab3a15ee036bf95ee82814da3afae2d7a6ff5776",
		gateId: 161706946087,
		completedAt: Date.parse("2026-12-28T11:50:08Z"),
		mergedAt: Date.parse("2026-12-28T11:51:35Z"),
	};
	const interruption = {
		pr: 6176,
		base: "c5df01699ba08283a139e134269d6018ad788b14",
		reviewedHead: "a119c4b9703a28d59868dc74d56c93c9c0d768cd",
		merge: "19d91011833e2f08cbbae62ce8d0c294b554a84e",
		gateId: 161956338268,
		completedAt: Date.parse("2026-12-28T18:50:35Z"),
		mergedAt: Date.parse("2026-12-28T18:55:17Z"),
	};
	const previous = fullSchedule({
		...options,
		until: at(32, 15),
		executorSha: creation.merge,
	});
	const start = options.takeoverStart ?? previous.record.expiresAt;
	const f = reviewedP3Fixture({
		...options,
		now: options.now ?? start + minute,
		change: undefined,
	});
	const { responses, reviewedHead, executorSha } = f;
	const { acquire, ...workMs } = previous.record.workMs;
	assert.equal(acquire, 15 * minute);
	const interrupted = {
		purpose: "6045-p3-initial-measurement",
		creation,
		prepared: previous.record.prepared,
		start: at(18, 0),
		expiresAt: at(39, 55),
		closeoutMs: previous.record.closeoutMs,
		workMs: structuredClone(workMs),
	};
	const past = Buffer.from(JSON.stringify(interrupted, null, 2) + "\n");
	const interruptedBlob = createHash("sha1")
		.update("blob " + past.length + "\0")
		.update(past)
		.digest("hex");
	const proposal = {
		purpose: "6045-p3-next-measurement",
		creation: structuredClone(creation),
		interruption: structuredClone(interruption),
		prepared: structuredClone(previous.record.prepared),
		start,
		expiresAt: start + 24 * 60 * minute,
		closeoutMs: previous.record.closeoutMs,
		workMs,
	};
	options.change?.(proposal);
	const bytes = Buffer.from(JSON.stringify(proposal, null, 2) + "\n");
	const blob = createHash("sha1")
		.update("blob " + bytes.length + "\0")
		.update(bytes)
		.digest("hex");
	const base = "7".repeat(40);
	const tree = "8".repeat(40);
	const mergedAt = options.mergedAt ?? start - minute;
	const pulls = responses.get("commits/" + executorSha + "/pulls?per_page=2");
	pulls[0].merged_at = iso(mergedAt);
	pulls[0].base.sha = base;
	const gate = responses.get(
		"commits/" +
			reviewedHead +
			"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
	).check_runs[0];
	gate.completed_at = iso(mergedAt - 1000);
	const history = (name) =>
		"commits?sha=" + executorSha + "&path=" + name + "&per_page=2";
	responses.set(history(path), [{ sha: creation.merge }]);
	responses.set(history(interruptedFile), [
		{ sha: interruption.merge, parents: [{ sha: interruption.base }] },
	]);
	responses.set("contents/" + interruptedFile + "?ref=" + interruption.merge, {
		type: "file",
		path: interruptedFile,
		sha: interruptedBlob,
		encoding: "base64",
		content: past.toString("base64"),
	});
	responses.set(
		"contents/" + path + "?ref=" + creation.merge,
		previous.get("contents/" + path + "?ref=" + creation.merge),
	);
	const addition = {
		sha: executorSha,
		parents: [{ sha: base }],
		commit: { tree: { sha: tree } },
	};
	const file = { filename: measurementFile, sha: blob, status: "added" };
	responses.set(history(measurementFile), [structuredClone(addition)]);
	responses.set("commits/" + reviewedHead, {
		...addition,
		sha: reviewedHead,
		files: [file],
	});
	responses.set("pulls/88/files?per_page=2", [file]);
	for (const sha of [executorSha, reviewedHead]) {
		responses.delete("contents/" + path + "?ref=" + sha);
		responses.set("contents/" + measurementFile + "?ref=" + sha, {
			type: "file",
			path: measurementFile,
			sha: blob,
			encoding: "base64",
			content: bytes.toString("base64"),
		});
	}
	const record = { ...previous.record, ...proposal };
	const priorReview = digest([
		repo,
		path,
		String(creation.pr),
		creation.reviewedHead,
		String(creation.gateId),
		String(creation.completedAt),
		creation.merge,
		String(creation.mergedAt),
		previous.blob,
	]);
	return {
		...f,
		bytes,
		previous,
		record,
		proposal,
		priorReview,
		interrupted: {
			bytes: past,
			executorSha: interruption.merge,
			blob: interruptedBlob,
			record: interrupted,
			reviewId: digest([
				repo,
				interruptedFile,
				String(interruption.pr),
				interruption.reviewedHead,
				String(interruption.gateId),
				String(interruption.completedAt),
				interruption.merge,
				String(interruption.mergedAt),
				interruptedBlob,
			]),
		},
		blob,
		mergedAt,
	};
}

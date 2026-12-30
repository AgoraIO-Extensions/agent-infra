import assert from "node:assert/strict";
import child from "node:child_process";
import {
	createHash,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
	sign,
} from "node:crypto";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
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
		beforeOrigin,
		provider,
		prepare,
	} = {},
) {
	const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-origin-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const history = historyFixture(dir, initial, { standalone: true, prepare });
	const root = history.source;
	const run = (...args) => git(root, ...args);
	const commit = (message) => {
		run("add", "-A");
		run("commit", "-qm", message);
		return run("rev-parse", "HEAD");
	};
	beforeOrigin?.({ history, run, commit });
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
export function mockMeasurementCheckout(
	t,
	bytes,
	interrupted,
	first = () => undefined,
) {
	const extra = new URL("../../" + measurementFile, import.meta.url);
	const prior = new URL("../../" + interruptedFile, import.meta.url);
	const permit = new URL("../../" + firstFile, import.meta.url);
	const stat = fs.lstatSync;
	const lookup = (file, ...args) => {
		if (file?.href === permit.href) return first();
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

// Only public references and times are fixed. Namespace, installation,
// private bindings and every input package are generated by the fixture.
const measuredMerge = "0a905be3136871a78e735b236cd98471e159cca1";
const measuredBase = "d9398cdebe9604dd261b4523387702c3802538e9";
const measuredTree = "2f9126a31da9f0e6c9416b6d3e33a98b91091d52";
const measuredHead = "f1fcbb61aae8f1501b0be1d455b3d65b2935df82";
const reservedAt = 1798500626183;

// No fixture value can be selected in a production process. Only the
// fixed, reviewed constants differ in these isolated module instances.
const validator = "aac49d20ff401fd992bb14bc7be84daacd5d1e82";
const predecessor = "4bcb1a3f3dcb6e793c1b39158361a1f2e68d8702";
const predecessorTree = "a129425210eeb5a651463b00a703f0144d4aca29";
const priorReview = "f4e8a959a4eae6c08367334baacd6ab4a708590d";
// Neither of these synthetic PR numbers is assigned to an Issue or a real run.
export const fixturePr = 9071;
export const otherPr = 9083;
const previousExecution = "b443aae5267eb7d0574c0eb1c2359f514ce06314";
const previousExecutionTree = "26bbc1b54bf388f6dd83ceefc8feb89a1469b110";
const previousReview = "15d91f38c7668f93775185e5fcb2a46f40f6b5ed";
const stoppedExecution = "78cdf4ccf8cfc2df1cfe86b7c6245c617af23706";
const stoppedTree = "1c6cadbc1806f3225d26723d2ab53bb124927e6f";
const stoppedReview = "10f20c32b357034064366d28a70f51b625b1ef96";
const install = "6acee08211dd2dc4af01d903a4d56f1f2b4e855a";
const installTree = "ed86ed7b41484f0814e4c18f5079a633a36da4aa";
const lastExecution = "9832b063917b3580d53fce986fddbd17e02dd683";
const lastTree = "c972666ac2a8fcd0cc40470f639c8d7a4e894328";
const lastReview = "ea1a6eadd8ef000cfefc31a911f046f9135ce3d1";
const lastBlobs = new Map([
	[
		"deploy/ack/preview-p3-post-install.ts",
		"00743c0bdf3522d1765bfbf03bada8ec93279e17",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"365a4e5905088b74e8ba32f8649d690730062add",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"537f4943ed85a5e0f452c0ad8a7c74e785c55623",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"02b0e76930240262f1eee7d31f47a6bbd4a9a8ea",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"0ab8fe9374aa95edb3bd618aa9a463c35913300d",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"061f5e6a94e827d08eb4303c31b3a2385c599fe5",
	],
]);
const gBlobs = new Map([
	[
		"deploy/ack/preview-p3-post-install.ts",
		"d92d354943ea26fda7cc70bb648709dbd9a71584",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"aae1e91c3e5f195e95a8ebdd237ee1d9aa680c51",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"3af4847c84fcfa5d832bc5359c4279c51e9a6aa5",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"9f7bbe5e5ad46e1241c4a69c8a0effacfe42e13c",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"83fcd8a177118ca9a921dea51ffff1fe393ea8f8",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"acb25b65feb85bf6ce3c76e585d11a4a8c59c67c",
	],
]);
const installRows = [
	[
		"deploy/ack/runners/PILOT-CUSTODY.md",
		"6fde0d9b8bf50c86d3c41d69f38333a763ddae1b",
		"f175b63d09a204b4ebda396ddeec59ea9b6c59fa",
	],
	[
		"deploy/ack/runners/PILOT-EXECUTOR.md",
		"8a26f29c5dc63e26cabc65d4c6a2d66b0c7451f2",
		"dc6a9d4e119d39f3c89e02e3cc2e75575916b781",
	],
	[
		"deploy/ack/runners/pilot-initial-install.ts",
		"002bd2eb9f9761bfac9ccac5508ffa6b4222a3ff",
		"d4443a1bc9c44d15d58c69736161b4806f1fc58c",
	],
	[
		"deploy/ack/runners/pilot-initial-manager.ts",
		"0000000000000000000000000000000000000000",
		"6da5cbeb1a50aec55ea54a92096cfd630a142407",
	],
	[
		"deploy/ack/runners/pilot-initial-policy.ts",
		"8d35284c78764e5b13eba53426820b28477f3e79",
		"51ff89ada5a091ed57e76c320eb0f7eb437c9c7e",
	],
	[
		"deploy/ack/runners/pilot-initial-records.ts",
		"4f48082796ad0dfef0eeff15c3b156d61e88432c",
		"c5f8f27c001ebd5bd159f72801dd80607326529c",
	],
	[
		"deploy/ack/runners/pilot-initial.ts",
		"4be3bff06374ff770489a432661e140a7948e700",
		"8122d07a2777663d957bf465a5ebf00411ff3bdc",
	],
	[
		"tests/ack-pilot-initial.test.mjs",
		"5d4f32e37927b1c6f922644c1b6d3d9f60faa83c",
		"1a7489597928fce870c7c7d47e774c0d26bfb20d",
	],
	[
		"tests/ack-review-runners/local-api.mjs",
		"0f66a6ab8042ea522d04a7fe10a6f562cadbc170",
		"a9b6cadfb452a2a908c94ec3fbef4cf1beda0097",
	],
	[
		"tests/support/pilot-control-boundary.mjs",
		"561bbbdf0328e86b1224ee3bc78d3379e5974a31",
		"311eff8664eb0acc842364d4652d050395dafe84",
	],
	[
		"tests/support/pilot-cutover-fixture.mjs",
		"8f31fc719c41041a3b9bbc4c4177d809f61b2787",
		"caa27f09dcde87f984aba482643311d1d903d7a8",
	],
	[
		"tests/support/pilot-initial-admission.mjs",
		"0000000000000000000000000000000000000000",
		"c49ccac56bcc7fb8d3060347da86f26462b8bdc5",
	],
	[
		"tests/support/pilot-initial-cli.mjs",
		"0000000000000000000000000000000000000000",
		"bda8639dfb3fa4948e86a096ec8a73daafd70898",
	],
	[
		"tests/support/pilot-initial-race.mjs",
		"0000000000000000000000000000000000000000",
		"d0086fabf69cddd9201d79d809ce75ad634f4587",
	],
];
const previousFiles = [
	"deploy/ack/preview-configuration-package.ts",
	"deploy/ack/preview-initial-network.ts",
	"deploy/ack/preview-p3-post-install.ts",
	"deploy/ack/preview-p3-scope.ts",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
const conditionalFiles = previousFiles.filter(
	(file) =>
		file !== "deploy/ack/preview-configuration-package.ts" &&
		file !== "deploy/ack/preview-initial-network.ts",
);
const successorFiles = conditionalFiles.filter(
	(file) => file !== "deploy/ack/preview-p3-post-install.ts",
);
const validatorTree = "a734eda16d9489914a57a94720492e44ecd5c607";
const pilot = "b212f7727e380cb641adfc0837f54c4ff7bd6fd3";
const pilotTree = "a746d590c972865d8f23341b1f55ef3c5cfe7539";
const base = "254bb2fea553107d965170c8e6b52dd1b5fd5d62";
const baseTree = "baed5dca573ef3c5ae4d321882a5e9269e96a9af";
const previousHead = "f8faba8817b8a786b042ef6d239ffa88b93bcdc2";
const previousTree = "08fc1b4175ca441d8c33912c9e91cfe250381f8c";
const preserved = "22cd3f0bf459be14906a99c3fe905e7e7ecf7230";
const preservedTree = "fb4cb374d0216820ce3fe9ac6abbbd04ce58b0be";
const corrected = "0d0a56449c1b44bf30a19496ffb491967d5be817";
const correctedTree = "7fa064ed5985401b10ae7ac59f3746c1e98a6545";
const integrated = "6f8b387ee50e9e6285e11b9f125b92211a70d82a";
const integratedTree = "4edd76af09ce9ba0c6a9c731b8f99de9948c70d3";
const revised = "5684bf42e407122b2b62d1a4ef88b5b0a065fd88";
const revisedTree = "308be17b21a69557fc6d84e5cc1286ce2c16375d";
const revisions = [
	"deploy/ack/preview-p3-scope.ts",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
const currentFiles = [
	"deploy/ack/preview-p3-scope.ts",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
const candidateOnly = [
	".github/scripts/verify-workflow-policy.mjs",
	".github/workflows/deploy-preview.yml",
	".github/workflows/release-admission.yml",
	"deploy/release/release-candidate.mjs",
];
const corrections = [
	...candidateOnly,
	"deploy/ack/preview-p3-scope.ts",
	"deploy/ack/preview-release.ts",
	"scripts/dev-agents/p3-release.mjs",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];
const followup = corrections.filter(
	(file) => file !== "scripts/dev-agents/p3-release.mjs",
);
// Independent Q object identities let each negative case change exactly one path.
const qBlobs = new Map([
	[
		".github/scripts/verify-workflow-policy.mjs",
		"f18c21defb7b28cc714c32e424955c979a681fdb",
	],
	[
		".github/workflows/deploy-preview.yml",
		"474ccaa440747265c934c1e8ef902f46995f290f",
	],
	[
		".github/workflows/release-admission.yml",
		"20c59c9919894c99fd203df5c1edbc41f43c19f5",
	],
	[
		"deploy/ack/networkpolicy-probe.mjs",
		"0b2b2262def236e3a8b2e1497042cc0928d6dae4",
	],
	[
		"deploy/ack/preview-configuration-package.ts",
		"3e4b89265da8dfb631dc4be5ef4db7fd0e678676",
	],
	[
		"deploy/ack/preview-deploy-materials.ts",
		"986baf184e1659a0464c165b1aa4636c9c44db7e",
	],
	["deploy/ack/preview-deploy.ts", "1c60b90a52e61027ea2bbaed288c7f6459fe827b"],
	[
		"deploy/ack/preview-deployment-inputs.ts",
		"f4b5431c9b6d3cf1e7e90b6beb9c1dea3fd6bf42",
	],
	[
		"deploy/ack/preview-initial-evidence.ts",
		"fb310fec9e50ea9fec90a9588dc9c5d3abd214f5",
	],
	[
		"deploy/ack/preview-initial-measurement.ts",
		"64793a629f7c0259c7a299a23cbd8cc954d6f9c0",
	],
	[
		"deploy/ack/preview-initial-network.ts",
		"f5292c016da1ddebfb315ea147e18363e5ab27c5",
	],
	[
		"deploy/ack/preview-p3-history.ts",
		"86cf4f6a3d2cf758b430648489db4dd72f606a4a",
	],
	[
		"deploy/ack/preview-p3-post-install.ts",
		"5a73add3bab2404daaf45f61083e5be41b68b757",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"38aab18d15a55924d9cb305a841aec64bfbfe785",
	],
	["deploy/ack/preview-release.ts", "827e2cc1036297262d481785bb295e4f3a1a60bd"],
	[
		"deploy/release/release-candidate.mjs",
		"9d0424dc1716ecc4447a865b7224d36aa8b58967",
	],
	[
		"scripts/dev-agents/p3-caller.mjs",
		"ed984e1df2d15fe7e3f6f9cf163b9e576652f8e6",
	],
	[
		"scripts/dev-agents/p3-release.mjs",
		"002c2b0857b20f0d469fdf74f3dd6b4af7cd9591",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"42800c1b286d38c1688c84301ed9ea69b5221efb",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"1cde8b8d7e49728c0777cbae2f14e19cc5fe6012",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"f6cf8ce1fd6090622c73a4aec0112cb9043b5969",
	],
	[
		"tests/support/p3-reviewed-consumer.mjs",
		"e1c57c4e2957a06a7622f93905ef58064e080f5a",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"dae9459abc500151ac43c9aa79831531d23baa96",
	],
]);
const uBlobs = new Map([
	...qBlobs,
	[
		".github/scripts/verify-workflow-policy.mjs",
		"fc340d3169df5d4de432b758455057705f12493b",
	],
	[
		".github/workflows/deploy-preview.yml",
		"d76e8f8a2dda47c3ada6e062d1859d302b4eaeeb",
	],
	[
		".github/workflows/release-admission.yml",
		"ac6b9077fc1eeb7b7983af01c1ff59c2f9adb409",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"00fed3f3de3bf2405114f242b49db627ed277dc8",
	],
	["deploy/ack/preview-release.ts", "b4f2092ce21b6c8f4a3e0ad81888380a870055a4"],
	[
		"deploy/release/release-candidate.mjs",
		"119398e487b7bb28b9f29a8d485bb005c9432b1b",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"443215c2e9db82f3a5c1367be48b4ba35056a62c",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"0a3e246fbb4eb4b8f49616d6a513816f7d19b711",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"6c594a359d78be3d67a4e9494cc3859ae32a4103",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"5e8baf6654b486992bc62b7d778ea603191db5fe",
	],
]);
const vBlobs = new Map([
	...uBlobs,
	[
		"deploy/ack/preview-p3-scope.ts",
		"6d47c02a7978dd6ea415924bee9ceec30ada1f41",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"19efd4c4401894f21f587bc45ec837f63f1ee1e7",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"9bba871840ffd389c02ba6db0e5a223adc865ca2",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"1b9c1f7a40bb683dc000157ae8be6de5187fc39e",
	],
]);
const historicalIssuer = generateKeyPairSync("ed25519");
const publicPin = (key) =>
	key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const historicalPins = {
	spki: publicPin(historicalIssuer),
	releaseSpki: publicPin(generateKeyPairSync("ed25519")),
	networkSpki: publicPin(generateKeyPairSync("ed25519")),
};
const eBlobs = new Map([
	[
		"deploy/ack/preview-configuration-package.ts",
		"3e4b89265da8dfb631dc4be5ef4db7fd0e678676",
	],
	[
		"deploy/ack/preview-initial-network.ts",
		"f5292c016da1ddebfb315ea147e18363e5ab27c5",
	],
	[
		"deploy/ack/preview-p3-post-install.ts",
		"5a73add3bab2404daaf45f61083e5be41b68b757",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"eb264dbe6b629f9506967c5abddf551d55652e96",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"90855efa5febab1656028978a203ad469525a4b6",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"1fea7abe12e0db514c959f6727351dd6e29266d7",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"444358c1739bc184fc0f9ac4de4261fdc2907463",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"5e00958e2350f702964b08463a47d2a8f8cab350",
	],
]);
const fBlobs = new Map([
	[
		"deploy/ack/preview-configuration-package.ts",
		"d169cdc2b9d4a072bd14ca79aeab0e709f11239d",
	],
	[
		"deploy/ack/preview-initial-network.ts",
		"706319965d2058065a4f7ab273c59897f35aeb5a",
	],
	[
		"deploy/ack/preview-p3-post-install.ts",
		"e5b9e8a06bfeb5fbf5232152d9b136d6fb2f0587",
	],
	[
		"deploy/ack/preview-p3-scope.ts",
		"3c96c0fcae7666a4b1c27978285fb171d14917a0",
	],
	[
		"tests/dev-agents-p3-release.test.mjs",
		"f84389bcffaa4d13801feef7dbd9d0f09631b99b",
	],
	[
		"tests/preview-p3-scope.test.mjs",
		"6d3ebe009e98a61191f777d8fc39e3956bd7c90e",
	],
	[
		"tests/support/p3-executor-history.mjs",
		"371df4514b8fdf07f228d5bb7f6d48c23544e151",
	],
	[
		"tests/support/p3-reviewed-scope.mjs",
		"8693a408d9ff1deef14754c1613479dd2bfe9b3b",
	],
]);
const publishingKey = generateKeyPairSync("ed25519");
const installationKey = generateKeyPairSync("ed25519");
const oldFiles = new Map([
	[
		"scripts/dev-agents/p3-caller.mjs",
		"ed984e1df2d15fe7e3f6f9cf163b9e576652f8e6",
	],
	[
		"tests/support/p3-reviewed-consumer.mjs",
		"e1c57c4e2957a06a7622f93905ef58064e080f5a",
	],
]);

// Compare the untouched source with all five isolated generations before
// substituting any keys, including in the independent receipt process.
function checkIsolatedKeys(source, fixtures) {
	const roles = ["spki", "networkSpki", "releaseSpki"];
	const all = new Set();
	const fingerprints = [
		[
			"9e1d836232e35df50fbc335f4fe5c29b3386f4f91e3dbbe3982fbef4d7915cf6",
			"63863a0196f2ba3580d9b7d4763d92f2b88dcee7d18aeacea61603e7aa0ea892",
			"51576bb868e8245e87e6df03647c5f65cfa821cf5c945e00ce51d16695f2b8a6",
		],
		[
			"eda47da2db33ca0d758427c799955e89e20ddd76118a03141a401f0d4014fb1c",
			"cb73162f2464dc0b063443e3d8bafd80f2ce96346cbb946378a4c59d55f96a93",
			"8be6d3028a85a47bf8aadbd292081cfd3167de7f1fa337953f86c9cd65180b63",
		],
		[
			"a80c08aa42aa88e4f86e5757f0affd93c856f1557c4dda414f684bcdd2c26a17",
			"e67164f3b212b3324f2a18dc5fc4b959fbf46b62eef53d611517fa903ee7e8c5",
			"72a02419b9dcc42fe22a01885a87b06f1b2b8d9175476db73709014a7f8b3537",
		],
		[
			"c66832a8a63c068a067f4bc5e6bfff1d5dac0eba40c5ed61755450e807ea3c14",
			"92f150da3f9e0f37a2ae8b9dd8a2e32114768a680ea1fe8de664330c5c18a571",
			"9017ebfbce3ee98418cd04913f88ef88550ebb6c5911671c7a43585a8d046d45",
		],
		[
			"f4f254a3b4dd3081cea17f7fa7609ad8f373893764d677530dc046032c864055",
			"a6cebe78da9fce54d29c7575cbd9dffd55bde6b9ecefa9b8383a578bbec9e251",
			"f53d4b8ab8a9618f6930ed6a60be0fdb4d5e9060da7254b9cd99ef605b44426a",
		],
	];
	for (const [index, name] of [
		"retiredAuthority",
		"previousAuthority",
		"stoppedAuthority",
		"lastAuthority",
		"ratified",
	].entries()) {
		const lines = source
			.split("\n")
			.filter((line) => line.startsWith("const " + name + " = Object.freeze("));
		assert.equal(lines.length, 1);
		const entries = [
			...lines[0].matchAll(/\b(spki|networkSpki|releaseSpki): "([^"]+)"/gu),
		];
		assert.equal(entries.length, roles.length);
		const pins = Object.fromEntries(
			entries.map(([, role, pin]) => [role, pin]),
		);
		assert.deepEqual(
			roles.map((role) =>
				createHash("sha256")
					.update(Buffer.from(pins[role], "base64"))
					.digest("hex"),
			),
			fingerprints[index],
		);
		for (const role of roles) all.add(pins[role]);
	}
	assert.equal(all.size, 15);
	for (const fixture of fixtures) {
		for (const role of roles) {
			assert(!all.has(fixture[role]));
			all.add(fixture[role]);
		}
	}
	assert.equal(all.size, 30);
	for (const pin of all) {
		const key = Buffer.from(pin, "base64");
		assert.equal(key.length, 44);
		const publicKey = createPublicKey({ type: "spki", format: "der", key });
		assert.equal(publicKey.asymmetricKeyType, "ed25519");
		assert.equal(publicPin({ publicKey }), pin);
	}
}

export async function isolatedSubmission(
	change,
	alter,
	childPin,
	childNetwork,
	alterHistory,
) {
	const url = new URL("../../deploy/ack/preview-p3-scope.ts", import.meta.url);
	if (change || alter || alterHistory) url.search = "?case=" + randomUUID();
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const allocation = {
		purpose: "6045-p3-first-submit-remaining-v5",
		repository: repo,
		issue: 6199,
		predecessorSha: lastExecution,
		measurement: measuredMerge,
		reservedAt,
		evidence: 8167967873,
		application: "510c6e9f731700ef4689ea7ead376f42ce6974b6",
		prepared: { run: 51381248649, attempt: 1 },
		deliveryStep: 28,
		originalIssuedAt: 1798491989000 - 1234,
		sameUnusedAllocation: true,
		templates: ["codex", "claude", "opencode", "pi"].map((templateId) => ({
			templateId,
			count: 1,
		})),
		issuedAt: at(24, 30),
		validFrom: at(24, 31),
		expiresAt: at(46, 55),
		stopNewAt: at(43, 55),
		closeoutMs: 3600000,
	};
	const {
		purpose: _purpose,
		repository,
		issue: _issue,
		predecessorSha: _sha,
		...common
	} = structuredClone(allocation);
	const previous = {
		purpose: "6045-p3-first-submit-remaining-v1",
		repository,
		pr: 6185,
		...common,
		issuedAt: at(23, 40),
		validFrom: at(23, 41),
		stopNewAt: at(41, 10),
		expiresAt: at(44, 10),
	};
	const stopped = {
		purpose: "6045-p3-first-submit-remaining-v2",
		repository,
		issue: 6192,
		predecessorSha: predecessor,
		...common,
		issuedAt: at(24, 11),
		validFrom: at(24, 12),
		stopNewAt: at(41, 10),
		expiresAt: at(44, 10),
	};
	const times = { addition: at(24, 10), execution: at(24, 20) };
	alterHistory?.(previous, stopped, times);
	const stoppedKey = generateKeyPairSync("ed25519");
	const third = {
		purpose: "6045-p3-first-submit-remaining-v3",
		repository,
		issue: 6195,
		predecessorSha: previousExecution,
		...common,
		issuedAt: times.execution + 60000,
		validFrom: times.execution + 60000,
		expiresAt: stopped.expiresAt,
		stopNewAt: stopped.stopNewAt,
	};
	const fourthKey = generateKeyPairSync("ed25519");
	const fourthBody = JSON.stringify({
		...third,
		purpose: "6045-p3-first-submit-remaining-v4",
		issue: 6197,
		predecessorSha: install,
		issuedAt: times.execution + 240000,
		validFrom: times.execution + 240000,
		...times.fourth,
	});
	const fourth = {
		base: install,
		spki: publicPin(fourthKey),
		networkSpki: publicPin(generateKeyPairSync("ed25519")),
		releaseSpki: publicPin(generateKeyPairSync("ed25519")),
		body: fourthBody,
		signature: sign(
			null,
			Buffer.from(fourthBody),
			fourthKey.privateKey,
		).toString("base64"),
	};
	const thirdBody = JSON.stringify(third);
	const history = {
		base: previousExecution,
		spki: publicPin(stoppedKey),
		networkSpki: publicPin(generateKeyPairSync("ed25519")),
		releaseSpki: publicPin(generateKeyPairSync("ed25519")),
		body: thirdBody,
		signature: sign(
			null,
			Buffer.from(thirdBody),
			stoppedKey.privateKey,
		).toString("base64"),
	};
	const formerKey = generateKeyPairSync("ed25519");
	const formerBody = JSON.stringify(stopped);
	const former = {
		base: predecessor,
		spki: publicPin(formerKey),
		networkSpki: publicPin(generateKeyPairSync("ed25519")),
		releaseSpki: publicPin(generateKeyPairSync("ed25519")),
		body: formerBody,
		signature: sign(
			null,
			Buffer.from(formerBody),
			formerKey.privateKey,
		).toString("base64"),
	};
	const old = JSON.stringify(previous);
	const retired = {
		base: validator,
		...historicalPins,
		body: old,
		signature: sign(
			null,
			Buffer.from(old),
			historicalIssuer.privateKey,
		).toString("base64"),
	};
	change?.(allocation);
	const body = JSON.stringify(allocation);
	const pinned = {
		base: lastExecution,
		networkSpki: childNetwork ?? networkTestPin(),
		releaseSpki: childPin ?? receiptPublicPin(),
		spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
		body,
		signature: sign(null, Buffer.from(body), privateKey).toString("base64"),
	};
	let loaded = false;
	const hooks = registerHooks({
		load(id, ctx, next) {
			const result = next(id, ctx);
			if (id !== url.href) return result;
			const original = Buffer.from(result.source).toString();
			checkIsolatedKeys(original, [retired, former, history, fourth, pinned]);
			// Fault cases deliberately mutate isolated inputs only.
			alter?.(pinned, retired, former, history, fourth);
			const replacements = {
				retiredAuthority: retired,
				previousAuthority: former,
				stoppedAuthority: history,
				lastAuthority: fourth,
				ratified: pinned,
			};
			let source = original;
			for (const [name, fixture] of Object.entries(replacements)) {
				const prefix = "const " + name + " = Object.freeze(";
				const rows = source
					.split("\n")
					.filter((line) => line.startsWith(prefix));
				assert.equal(rows.length, 1);
				const encoded = JSON.stringify(fixture);
				source = source.replace(rows[0], () => prefix + encoded + ");");
				const injected = source
					.split("\n")
					.find((line) => line.startsWith(prefix));
				assert.deepEqual(
					JSON.parse(injected.slice(prefix.length, -2)),
					fixture,
				);
			}
			source = source
				.replace('Date.parse("2026-12-29T16:07:07Z")', String(times.addition))
				.replace('Date.parse("2026-12-29T18:27:36Z")', String(times.execution))
				.replace(
					'Date.parse("2026-12-30T01:30:28Z")',
					String(times.execution + 120000),
				)
				.replace(
					'Date.parse("2026-12-30T02:07:30Z")',
					String(times.execution + 180000),
				)
				.replace(
					'Date.parse("2026-12-30T04:49:11Z")',
					String(
						times.fourth
							? Date.parse("2026-12-30T04:49:11Z")
							: times.execution + 300000,
					),
				);
			loaded = true;
			return { ...result, source };
		},
	});
	try {
		const module = await import(url.href);
		assert(loaded);
		return module;
	} finally {
		hooks.deregister();
	}
}

const firstFile = ".github/p3-first-submit-6045.json";
const firstChanges = [
	...candidateOnly,
	"deploy/ack/networkpolicy-probe.mjs",
	"deploy/ack/preview-configuration-package.ts",
	"deploy/ack/preview-deploy-materials.ts",
	"deploy/ack/preview-deploy.ts",
	"deploy/ack/preview-deployment-inputs.ts",
	"deploy/ack/preview-initial-evidence.ts",
	"deploy/ack/preview-initial-measurement.ts",
	"deploy/ack/preview-initial-network.ts",
	"deploy/ack/preview-p3-history.ts",
	"deploy/ack/preview-p3-post-install.ts",
	"deploy/ack/preview-p3-scope.ts",
	"deploy/ack/preview-release.ts",
	"scripts/dev-agents/p3-caller.mjs",
	"scripts/dev-agents/p3-release.mjs",
	"tests/dev-agents-p3-release.test.mjs",
	"tests/preview-p3-scope.test.mjs",
	"tests/support/p3-executor-history.mjs",
	"tests/support/p3-reviewed-consumer.mjs",
	"tests/support/p3-reviewed-scope.mjs",
];

export function reservedMeasurement(options = {}) {
	const f = measurementFixture({
		...options,
		executorSha: measuredMerge,
		now: reservedAt,
		takeoverStart: 1798491989000,
		mergedAt: Date.parse("2026-12-28T22:06:41Z"),
		change(record) {
			record.expiresAt = 1798575000000;
		},
	});
	const { responses } = f;
	const pr = responses.get("commits/" + measuredMerge + "/pulls?per_page=2")[0];
	pr.number = 6181;
	pr.base.sha = measuredBase;
	pr.head.sha = measuredHead;
	const rev = responses.get("commits/" + f.reviewedHead);
	rev.sha = measuredHead;
	rev.parents[0].sha = measuredBase;
	rev.commit.tree.sha = measuredTree;
	const measured = responses.get(
		"commits?sha=" + measuredMerge + "&path=" + measurementFile + "&per_page=2",
	)[0];
	measured.parents[0].sha = measuredBase;
	measured.commit.tree.sha = measuredTree;
	const gate = responses.get(
		"commits/" +
			f.reviewedHead +
			"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
	).check_runs[0];
	gate.head_sha = measuredHead;
	gate.id = 162067441387;
	gate.completed_at = "2026-12-28T22:00:31Z";
	for (const [key, value] of responses) {
		if (key.includes(f.reviewedHead)) {
			responses.delete(key);
			responses.set(key.replace(f.reviewedHead, measuredHead), value);
		}
	}
	return { ...f, reviewedHead: measuredHead };
}

// Only the public test pin crosses the process boundary. Each child
// re-enters its own executor, original protected files and native identity.
export function networkTestPin() {
	return installationKey.publicKey
		.export({ type: "spki", format: "der" })
		.toString("base64");
}

export function receiptPublicPin() {
	return publishingKey.publicKey
		.export({ type: "spki", format: "der" })
		.toString("base64");
}

export async function receiptChild({
	pin,
	network,
	options,
	configuration,
	root,
	action,
	env,
	work,
	reject,
}) {
	const { currentP3Scope } = await isolatedSubmission(
		undefined,
		undefined,
		pin,
		network,
	);
	const { readInitialPackage } = await import(
		"../../deploy/ack/preview-initial-evidence.ts"
	);
	const f = firstSubmissionFixture(options);
	const graph = historyFixture(work, f, { standalone: true });
	const files = new Map(
		[
			[path, f.previous.bytes],
			[interruptedFile, f.interrupted.bytes],
			[measurementFile, f.bytes],
			[f.submission.file, f.submission.bytes],
		].map(([name, bytes]) => [
			new URL("../../" + name, import.meta.url).href,
			bytes,
		]),
	);
	const read = fs.readFileSync;
	mockMeasurementCheckout(undefined, f.bytes, f.interrupted.bytes);
	fs.readFileSync = (file, ...rest) =>
		files.get(file?.href) ?? read(file, ...rest);
	child.execFileSync = (bin, args, opts) => {
		if (bin === "git" && args.includes("--no-replace-objects"))
			return graph.run(args, opts);
		assert.equal(bin, "/usr/bin/curl");
		const prefix = "https://api.github.com/repos/" + repo + "/";
		assert(args.at(-1).startsWith(prefix));
		return (
			JSON.stringify(f.get(args.at(-1).slice(prefix.length))) +
			"\n200 core 60 " +
			(60 - f.reads.length)
		);
	};
	syncBuiltinESMExports();
	Date.now = () => f.now;
	const scope = currentP3Scope(f.executorSha, action, {
		point: action === "model" ? "batch" : action,
	});
	const reopen = () =>
		readInitialPackage(
			root,
			env,
			scope.sourceSha,
			configuration,
			scope,
		).window.check();
	reopen();
	if (reject) {
		env.GITHUB_RUN_ID = String(Number(env.GITHUB_RUN_ID) + 1);
		assert.throws(reopen);
	}
	assert.equal(f.reads.length, 3);
	return action;
}

function commentPage(f, raw) {
	const api = "https://api.github.com/repos/" + repo;
	const route =
		"issues/6045/comments?since=" +
		encodeURIComponent(new Date(f.mergedAt - 1000).toISOString()) +
		"&per_page=20&page=";
	const row = (id = 1001, body = raw, time = f.now - 2000) => ({
		id,
		body,
		created_at: iso(time),
		updated_at: iso(time),
		issue_url: api + "/issues/6045",
		url: api + "/issues/comments/" + id,
	});
	return { route, row };
}

export function releaseReceipt(f, scope, change, format = JSON.stringify) {
	const actorId = f.received?.actor.id ?? 355;
	const run = f.received?.id ?? 51381248650;
	const workflow = ".github/workflows/deploy-preview.yml";
	const api = "https://api.github.com/repos/" + repo;
	const record = {
		purpose: "6045-p3-first-submit-receipt-v1",
		repository: repo,
		workflow,
		ref: "refs/heads/main",
		pr: scope.submissionPr,
		measurement: measuredMerge,
		reservedAt,
		evidence: 8167967873,
		application: "510c6e9f731700ef4689ea7ead376f42ce6974b6",
		reviewedHead: f.reviewedHead,
		executor: f.executorSha,
		reviewId: scope.reviewId,
		slot: "p3",
		command: "deploy",
		branch: "main",
		browserDeclarationSha256:
			"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110",
		actorId,
		run,
		attempt: 1,
		checkedAt: f.now - 2100,
		until: at(43, 55),
	};
	change?.(record);
	const text = format(record);
	const raw = [
		record.networkEvidenceId
			? "P3-First-Submit-Receipt-v2"
			: "P3-First-Submit-Receipt-v1",
		text,
		sign(null, Buffer.from(text), publishingKey.privateKey).toString("base64"),
	].join("\n");
	const { route, row } = commentPage(f, raw);
	const original = {
		id: run,
		actor: { id: actorId },
		triggering_actor: { id: actorId },
		event: "workflow_dispatch",
		repository: { full_name: repo },
		head_repository: { full_name: repo },
		head_sha: f.executorSha,
		head_branch: "main",
		path: workflow,
		run_attempt: 1,
		workflow_id: 55,
		url: api + "/actions/runs/" + run,
		created_at: iso(f.now - 5000),
		status: "in_progress",
		conclusion: null,
	};
	const path =
		"actions/workflows/deploy-preview.yml/runs?head_sha=" +
		f.executorSha +
		"&per_page=100&page=1";
	const list = { total_count: 1, workflow_runs: [structuredClone(original)] };
	const replies = new Map([
		["actions/runs/" + run, original],
		[path, list],
	]);
	f.responses.set(route + 1, [row()]);
	return { raw, record, row, route, original, list, path, replies };
}

// Synthetic keys live only in this process. The three binary inputs are
// constructed independently of the verifier, without signing any live data.
export function sealedTestInput(f, scope, overrides = {}) {
	const configuration = overrides.configuration ?? {
		installationId: f.installationId,
		namespaceUid: f.namespaceUid,
		version: scope.configurationVersion,
		packageSha256: "7".repeat(64),
	};
	const uid = overrides.uid ?? "84304230-b420-44bb-ac78-640b6a90f689";
	const source = { uid, resourceVersion: overrides.rv1 ?? "28" };
	const nonce = overrides.nonce ?? randomBytes(32).toString("base64");
	const fields = {
		purpose: "6045-p3-first-submit-seal-v1",
		measurement: measuredMerge,
		reservedAt,
		executor: f.executorSha,
		installationId: configuration.installationId,
		namespaceUid: configuration.namespaceUid,
		configurationVersion: scope.configurationVersion,
		materialVersion: scope.materialVersion,
		packageSha256: configuration.packageSha256,
		uid,
		resourceVersion: overrides.rv0 ?? "27",
		nonce,
	};
	overrides.changeHeader?.(fields);
	const canonical = JSON.stringify(fields);
	const header = Buffer.from(
		overrides.duplicateNonce
			? canonical.slice(0, -1) + `,"nonce":"${nonce}"}`
			: canonical,
	);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(header.length);
	const bytes =
		overrides.bytes ??
		Buffer.from(
			JSON.stringify({
				fixture: "binary-完整",
				observedAt: iso(f.now - 120000),
				expiresAt: iso(f.now - 120000 + 21 * 3600000),
			}) + "\n",
		);
	const payload = Buffer.concat([length, header, bytes]);
	const signature = sign(
		null,
		payload,
		overrides.foreign ? publishingKey.privateKey : installationKey.privateKey,
	);
	const encoded = Buffer.concat([payload, signature]).toString("base64");
	return {
		input: { configuration, source, encoded },
		nonce,
		bytes,
		header,
		signature,
	};
}

// Simulated GitHub responses for one already finished Daily, the original
// pre-merge grant, and a protected deployment's first attempt. The real
// workflow checks each of them independently on either side of the upload.
function candidateEvidence(f, receipt, p) {
	const run = 52524255925;
	const source = receipt.record.application;
	const root = "actions/runs/" + run;
	const name = "daily-gate-" + source + "-1";
	const item = {
		id: 9201,
		name,
		digest: "sha256:" + "3".repeat(64),
		expired: false,
		workflow_run: {
			id: run,
			head_sha: f.submission.pilot,
			head_branch: "main",
		},
		size_in_bytes: 500,
		created_at: iso(f.mergedAt - 20000),
		expires_at: iso(f.now + 3600000),
	};
	const daily = {
		...receipt.original,
		id: run,
		workflow_id: 68,
		head_sha: f.submission.pilot,
		status: "completed",
		conclusion: "success",
		path: ".github/workflows/daily-gate.yml",
		display_title: "main | daily-gate | " + source,
		created_at: iso(f.mergedAt - 30000),
		updated_at: iso(f.mergedAt - 10000),
		url: "https://api.github.com/repos/" + repo + "/" + root,
	};
	const artifactPath = root + "/artifacts?name=" + name + "&per_page=2";
	const page = { total_count: 1, artifacts: [item] };
	const decision = {
		...receipt.row(
			p,
			"Daily-Artifact: " +
				run +
				"/1 " +
				item.id +
				" " +
				item.digest +
				"\nP3-First-Submit: PASS " +
				f.reviewedHead,
			f.mergedAt - 3000,
		),
		issue_url:
			"https://api.github.com/repos/" + repo + "/issues/" + receipt.record.pr,
		html_url:
			"https://github.com/" +
			repo +
			"/pull/" +
			receipt.record.pr +
			"#issuecomment-" +
			p,
		user: { id: 9312526, type: "User", login: "LichKing-2234" },
	};
	const job = (id, name, at, steps) => {
		const status = {
			status: "completed",
			conclusion: "success",
			started_at: iso(at),
			completed_at: iso(at + 1000),
		};
		return {
			id,
			name,
			...status,
			head_sha: f.executorSha,
			run_id: receipt.record.run,
			run_attempt: 1,
			steps: steps.map((step, i) => ({
				...status,
				name: step,
				number: i + 1,
				completed_at: iso(at),
			})),
		};
	};
	const jobs = {
		total_count: 3,
		jobs: [
			job(88, "prepare", f.now - 2000, [
				"Freeze parent source",
				"Upload parent source receipt",
				"Resolve preview images",
				"Upload resolved preview release",
			]),
			job(89, "candidate / candidate", f.now - 1000, [
				"Admit release from its verified manifests",
				"Check first p3 upload window",
				"Upload Release Candidate",
				"Confirm first p3 Daily " + item.id + " " + item.digest,
			]),
			job(87, "precheck_browser_site", f.now - 3000, [
				"Check the selected browser site before preparing images",
			]),
		],
	};
	const jobsPath =
		"actions/runs/" + receipt.record.run + "/attempts/1/jobs?per_page=100";
	const licensePath =
		"issues/" + receipt.record.pr + "/comments?per_page=100&page=";
	const preparing = structuredClone(jobs);
	Object.assign(preparing.jobs[0], {
		status: "in_progress",
		conclusion: null,
		completed_at: null,
		steps: [],
	});
	preparing.jobs.splice(1, 1);
	preparing.total_count--;
	f.responses.set(licensePath + 1, [decision]);
	for (const [key, value] of [
		[root, daily],
		[artifactPath, page],
		[jobsPath, jobs],
	]) {
		receipt.replies.set(key, key === jobsPath ? preparing : value);
		f.responses.set(key, value);
	}
	return {
		daily,
		root,
		page,
		artifactPath,
		item,
		decision,
		licensePath,
		jobs,
		preparing,
		jobsPath,
	};
}

export function networkReceipt(
	f,
	scope,
	change,
	wrongSigner = false,
	sealed = sealedTestInput(f, scope),
	custom = {},
) {
	const record = {
		purpose: "6045-p3-first-submit-network-v2",
		repository: repo,
		pr: scope.submissionPr,
		measurement: measuredMerge,
		reservedAt,
		evidence: 8167967873,
		executor: f.executorSha,
		reviewedHead: f.reviewedHead,
		reviewId: scope.reviewId,
		p: custom.permit ?? 1000000102,
		application: "510c6e9f731700ef4689ea7ead376f42ce6974b6",
		prepared: { run: 51381248649, attempt: 1 },
		round: 1,
		observedAt: f.now - 120_000,
		expiresAt: f.now - 120_000 + 21 * 3600000,
		checkedAt: f.now - 10_000,
		until: scope.applyDeadline,
		sameInstallation: true,
		sameVersions: true,
		originalDataRetained: true,
		configurationRvAdvanced: true,
		materialSourceUnchanged: true,
		samePackage: true,
		sameInputs: true,
		sameOriginalEvidence: true,
		nodes: 4,
		fullCoverage: true,
		recovered: true,
		retired: true,
		sameEvidence: true,
	};
	change?.(record);
	const { uid, resourceVersion } = sealed.input.source;
	const version = {
		purpose: "6045-p3-first-submit-source-version-v1",
		record,
		uid,
		resourceVersion,
		nonce: sealed.nonce,
	};
	custom.changeVersion?.(version);
	const versionSignature = sign(
		null,
		Buffer.from(JSON.stringify(version)),
		custom.foreign ? publishingKey.privateKey : installationKey.privateKey,
	);
	record.versionSignature = (custom.signature ?? versionSignature).toString(
		"base64",
	);
	const text = JSON.stringify(record);
	const networkEvidence = [
		"P3-First-Submit-Network-v2",
		text,
		sign(
			null,
			Buffer.from(text),
			wrongSigner ? publishingKey.privateKey : installationKey.privateKey,
		).toString("base64"),
	].join("\n");
	const locked = {
		networkEvidenceId: custom.networkId ?? 990,
		networkEvidence,
	};
	// An admission fixture has no POST response yet. Its public page must
	// contain only the installation record, never a speculative run.
	const baseline = custom.beforeSubmit
		? commentPage(f)
		: releaseReceipt(f, scope, (r) => {
				r.purpose = "6045-p3-first-submit-receipt-v2";
				r.networkEvidenceId = locked.networkEvidenceId;
				r.until = custom.receiptUntil ?? r.until;
			});
	const issue = baseline.row(
		locked.networkEvidenceId,
		networkEvidence,
		f.now - 8000,
	);
	const run = custom.beforeSubmit ? undefined : baseline.row();
	f.responses.set(baseline.route + 1, run ? [issue, run] : [issue]);
	f.responses.set("issues/comments/" + locked.networkEvidenceId, issue);
	const candidate = run && candidateEvidence(f, baseline, record.p);
	return { record, locked, baseline, issue, run, sealed, candidate };
}

export function firstSubmissionFixture(options = {}) {
	const original = reservedMeasurement(options);
	const now = options.now ?? at(25, 45);
	const mergedAt = options.mergedAt ?? at(25, 10);
	const executorSha = options.execution ?? "6".repeat(40);
	const reviewedHead = "5".repeat(40);
	const f = reviewedP3Fixture({ executorSha, now });
	const { responses } = f;
	responses.clear();
	for (const [key, value] of original.responses) {
		responses.set(key, structuredClone(value));
		if (key.startsWith("commits?sha="))
			responses.set(
				key.replace(measuredMerge, executorSha),
				structuredClone(value),
			);
	}
	responses.set("branches/main", {
		name: "main",
		protected: true,
		commit: { sha: executorSha },
	});
	const pull = original.get(
		"commits/" + measuredMerge + "/pulls?per_page=2",
	)[0];
	const number = options.number ?? fixturePr;
	pull.base.sha = lastExecution;
	pull.number = number;
	pull.body = "# Pull Request\n\nCloses #6199\n";
	pull.head.ref = "LichKing-2234/dev-6199";
	pull.url = "https://api.github.com/repos/" + repo + "/pulls/" + number;
	pull.html_url = "https://github.com/" + repo + "/pull/" + number;
	pull.head.sha = reviewedHead;
	pull.merge_commit_sha = executorSha;
	pull.merged_at = iso(mergedAt);
	responses.set("commits/" + executorSha + "/pulls?per_page=2", [pull]);
	const checks = "/check-runs?check_name=PR%20Gate&filter=all&per_page=2";
	const gate = original.get("commits/" + measuredHead + checks);
	const api = "https://api.github.com/repos/" + repo;
	Object.assign(gate.check_runs[0], {
		id: 322,
		head_sha: reviewedHead,
		completed_at: iso(mergedAt - 1000),
		pull_requests: [
			{
				number,
				url: api + "/pulls/" + number,
				head: { sha: reviewedHead, repo: { url: api } },
				base: { ref: "main", sha: pull.base.sha, repo: { url: api } },
			},
		],
	});
	responses.set("commits/" + reviewedHead + checks, gate);
	const bytes = Buffer.from(
		JSON.stringify(
			{
				purpose: "6045-p3-first-submit",
				measurement: measuredMerge,
				reservedAt,
				evidence: 8167967873,
			},
			null,
			2,
		) + "\n",
	);
	const blob = createHash("sha1")
		.update("blob " + bytes.length + "\0")
		.update(bytes)
		.digest("hex");
	const tree = "8".repeat(40);
	const addition = {
		sha: predecessor,
		parents: [{ sha: base }],
		commit: { tree: { sha: predecessorTree } },
	};
	responses.set(
		"commits?sha=" + executorSha + "&path=" + firstFile + "&per_page=2",
		[addition],
	);
	const files = successorFiles.map((filename) => ({
		filename,
		status: "modified",
		sha: createHash("sha1")
			.update("synthetic change " + filename)
			.digest("hex"),
	}));
	for (const sha of [executorSha, reviewedHead]) {
		responses.set("commits/" + sha, {
			sha,
			parents: [{ sha: lastExecution }],
			commit: { tree: { sha: tree } },
			files: structuredClone(files),
		});
	}
	responses.set("contents/" + firstFile + "?ref=" + reviewedHead, {
		type: "file",
		path: firstFile,
		sha: blob,
		encoding: "base64",
		content: bytes.toString("base64"),
	});
	return {
		...original,
		executorSha,
		reviewedHead,
		responses,
		reads: f.reads,
		get: f.get,
		now,
		mergedAt,
		submission: {
			bytes,
			blob,
			file: firstFile,
			number,
			predecessor,
			predecessorTree,
			priorReview,
			install,
			installTree,
			lastExecution,
			lastTree,
			lastReview,
			lastBlobs,
			conditionalFiles,
			stoppedExecution,
			stoppedTree,
			stoppedReview,
			installRows,
			gBlobs,
			previousExecution,
			previousExecutionTree,
			previousReview,
			previousFiles,
			fBlobs,
			successorFiles,
			eBlobs,
			changes: firstChanges,
			validator,
			validatorTree,
			qBlobs,
			base,
			baseTree,
			pilot,
			pilotTree,
			previousHead,
			previousTree,
			preserved,
			preservedTree,
			corrected,
			correctedTree,
			integrated,
			integratedTree,
			uBlobs,
			revised,
			revisedTree,
			vBlobs,
			revisions,
			currentFiles,
			corrections,
			followup,
			candidateOnly,
			oldFiles,
			measuredMerge,
			measuredTree,
			measuredBase,
			reservedAt,
		},
	};
}

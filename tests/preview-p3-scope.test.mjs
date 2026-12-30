import assert from "node:assert/strict";
import child from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import Module, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import {
	at,
	postInstallOriginFixture as createOrigin,
	firstSubmissionFixture,
	fixturePr,
	fullSchedule,
	interruptedFile,
	isolatedSubmission,
	measurementFile,
	measurementFixture,
	minute,
	mockMeasurementCheckout,
	networkReceipt,
	networkTestPin,
	otherPr,
	overlapFixture,
	receiptPublicPin,
	releaseReceipt,
	reservedMeasurement,
	reviewedP3Fixture,
	sealedTestInput,
	submissionTime,
	takeoverFixture,
} from "./support/p3-reviewed-scope.mjs";

const isolatedScope = await isolatedSubmission();
const {
	NetworkPolicyProbeError,
	settleProbeV1,
	main: probe,
} = await import("../deploy/ack/networkpolicy-probe.mjs");
const {
	firstNetworkSnapshot,
	firstNetworkSource,
	firstNetworkUpdate,
	firstNetworkKey,
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	packageSha256,
} = await import("../deploy/ack/preview-configuration-package.ts");
const { deployPreview } = await import("../deploy/ack/preview-deploy.ts");
const { checkBrowserSiteBeforeImages, publishInputs, readInputs } =
	await import("../deploy/ack/preview-deployment-inputs.ts");
const {
	checkInitialApply,
	initialMaterialWindow,
	initialPreflightWindow,
	initialScope,
} = await import("../deploy/ack/preview-initial-evidence.ts");
const { supplyApplyHistory, supplyExecutorHistory } = await import(
	"../deploy/ack/preview-p3-history.ts"
);
const {
	checkProbeBudget,
	currentP3Scope,
	p3NamespaceUidSha256,
	readP3PairOrigin,
	readP3PostInstallOrigin,
	readPublisherP3Scope,
	readReviewedP3Scope,
	reviewedP3Window,
	reviewedPrepareClock,
} = isolatedScope;
const { p3Deadline } = await import("../deploy/ack/preview-p3-sequence.ts");
const { cluster, virtualNode } = await import(
	"./support/networkpolicy-probe-cluster.mjs"
);
const {
	git: fixtureGit,
	historyFixture: createHistory,
	historicalVersions,
	pristineHistories,
} = await import("./support/p3-executor-history.mjs");
const prepareHistory = pristineHistories(test.after);
const historyFixture = (dir, f, options) =>
	createHistory(dir, f, { ...options, prepare: prepareHistory });
const postInstallOriginFixture = (t, bytes, options) =>
	createOrigin(t, bytes, { ...options, prepare: prepareHistory });
const { liveCluster, measureInitialPackage, ordinary } = await import(
	"./support/p3-initial-network.mjs"
);
const { initialImage, initialStatus } = await import(
	"./support/p3-initial-probe.mjs"
);
const { p3Release } = await import("./support/p3-preview-release.mjs");

const { fixtureClusterUid, fixtureNamespaceUid, publisher } = await import(
	"./support/preview-input-publisher.mjs"
);

const invalid = /PREVIEW_P3_SCOPE_UNVERIFIED/;
const parent = "51381248650";

const postInstallBytes = Buffer.from(
	JSON.stringify(
		{
			purpose: "6045-p3-post-install-ordinary",
			descriptor: { purpose: "synthetic change only" },
		},
		null,
		2,
	) + "\n",
);

// Extend the same isolated installation, leaving the ordinary review intact.
// The two consumers must still resolve different files on the very same E.
function addPair(
	f,
	provider,
	record = { purpose: "6045-p3-post-install-pair", provider },
) {
	const base = f.run("rev-parse", "HEAD");
	const path = `.github/p3-post-install-6045-pair-${provider}.json`;
	const bytes = Buffer.isBuffer(record)
		? record
		: Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
	const file = join(f.history.source, path);
	fs.writeFileSync(file, bytes);
	const merge = f.commit(`pair ${provider}`);
	const reviewedHead = f.run(
		"commit-tree",
		`${merge}^{tree}`,
		"-p",
		base,
		"-m",
		`review ${provider}`,
	);
	const pr = structuredClone(f.pr);
	pr.number += f.responses.size;
	pr.merge_commit_sha = merge;
	pr.base.sha = base;
	pr.head.sha = reviewedHead;
	const gate = structuredClone(f.gate);
	gate.id += f.responses.size;
	gate.head_sha = reviewedHead;
	const [link] = gate.pull_requests;
	link.number = pr.number;
	link.url = `https://api.github.com/repos/AgoraIO-Extensions/agent-infra/pulls/${pr.number}`;
	link.head.sha = reviewedHead;
	link.base.sha = base;
	const routes = [
		`commits/${merge}/pulls?per_page=2`,
		`commits/${reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
		"branches/main",
	];
	f.responses.set(routes[0], [pr]);
	f.responses.set(routes[1], { total_count: 1, check_runs: [gate] });
	f.branch.commit.sha = merge;
	return {
		provider,
		base,
		reviewedHead,
		merge,
		pr,
		gate,
		routes,
		bytes,
		file,
		path,
	};
}

test("pair origin keeps one immutable record per provider across adoption and withdrawal", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const pairs = [];
	for (const provider of ["codex", "claude", "pi", "opencode"]) {
		const pair = addPair(f, provider);
		const start = f.history.calls.length;
		const original = readP3PairOrigin(pair.merge, provider);
		assert.equal(f.history.calls.length - start, 32);
		assert.deepEqual(f.reads.slice(-3), pair.routes);
		assert(Object.isFrozen(original));
		assert.throws(() => reviewedP3Window(original), invalid);
		const blob = f.run("rev-parse", `${pair.merge}:${pair.path}`);
		assert.deepEqual(original, {
			executorSha: pair.merge,
			base: pair.base,
			reviewedHead: pair.reviewedHead,
			merge: pair.merge,
			pr: pair.pr.number,
			mergedAt: f.mergedAt,
			gateId: pair.gate.id,
			completedAt: f.mergedAt - 1000,
			blob,
			bytes: pair.bytes,
			reviewId: createHash("sha256")
				.update(
					JSON.stringify([
						"AgoraIO-Extensions/agent-infra",
						pair.path,
						String(pair.pr.number),
						pair.base,
						pair.reviewedHead,
						String(pair.gate.id),
						String(f.mergedAt - 1000),
						pair.merge,
						String(f.mergedAt),
						blob,
					]),
				)
				.digest("hex"),
		});
		pairs.push({ pair, original });
	}
	fs.writeFileSync(f.other, "unrelated\n");
	const next = f.commit("later");
	f.branch.commit.sha = next;
	for (const { pair, original } of pairs) {
		original.bytes.fill(0);
		const current = readP3PairOrigin(next, pair.provider);
		assert.deepEqual(current, {
			...original,
			executorSha: next,
			bytes: pair.bytes,
		});
		assert.deepEqual(f.reads.slice(-3), pair.routes);
	}
	const ordinary = readP3PostInstallOrigin(next);
	assert.deepEqual(ordinary.bytes, postInstallBytes);
	assert.equal(
		new Set([
			ordinary.reviewId,
			...pairs.map(({ original }) => original.reviewId),
		]).size,
		5,
	);
	assert.equal(f.reads.length, 9 * 3);
	assert(f.history.calls.every((call) => !call.supply));
});

test("pair origin rejects non-providers before Git, and never substitutes an ordinary or another pair file", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const pair = addPair(f, "codex");
	for (const value of [
		undefined,
		null,
		0,
		"",
		["codex"],
		"Codex",
		"codex ",
		"withdraw-codex",
		"ordinary",
		"constructor",
		"__proto__",
		"../codex",
		pair.path,
	]) {
		assert.throws(() => readP3PairOrigin(pair.merge, value), invalid);
	}
	assert.equal(f.history.calls.length, 0);
	assert.throws(() => readP3PairOrigin(pair.merge, "claude"), invalid);
	assert.throws(() => readP3PairOrigin(f.executorSha, "codex"), invalid);
	assert.deepEqual(f.reads, []);
});

test("pair origin requires one top-level pair purpose and the exact provider in the original bytes", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const purpose = "6045-p3-post-install-pair";
	addPair(f, "codex", postInstallBytes);
	addPair(f, "claude", { purpose, provider: "codex" });
	addPair(f, "pi", { purpose, descriptor: { provider: "pi" } });
	const last = addPair(
		f,
		"opencode",
		Buffer.from(
			`{\n  "purpose": "${purpose}",\n  "provider": "pi",\n  "provider": "opencode"\n}\n`,
		),
	);
	for (const provider of ["codex", "claude", "pi", "opencode"]) {
		assert.throws(() => readP3PairOrigin(last.merge, provider), invalid);
	}
	assert.deepEqual(f.reads, []);
});

test("pair origin checks the merged PR when the Gate links are empty", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const p = addPair(f, "pi");
	checkMergedGate(t, f, p.routes, () => readP3PairOrigin(p.merge, p.provider));
});

test("pair origin stops at the first missing or changed fact on each independent read", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const p = addPair(f, "claude");
	const read = () => readP3PairOrigin(p.merge, p.provider);
	const original = read();
	const reject = (count) => {
		const start = f.reads.length;
		assert.throws(read, invalid);
		assert.deepEqual(f.reads.slice(start), p.routes.slice(0, count));
	};
	const [link] = p.gate.pull_requests;
	const checks = f.responses.get(p.routes[1]);
	for (const [obj, field, value, count] of [
		[p.pr.base, "sha", f.base, 1],
		[p.pr.head, "sha", f.reviewedHead, 1],
		[p.pr, "merge_commit_sha", f.merge, 1],
		[p.gate, "pull_requests", undefined, 2],
		[p.gate, "pull_requests", { length: 0 }, 2],
		[p.gate, "pull_requests", [link, link], 2],
		[link, "number", f.pr.number, 2],
		[link.head, "sha", f.reviewedHead, 2],
		[checks, "total_count", 2, 2],
		[
			p.gate,
			"completed_at",
			new Date(f.mergedAt + 1000).toISOString().replace(".000Z", "Z"),
			2,
		],
		[f.branch, "protected", false, 3],
		[f.branch.commit, "sha", f.merge, 3],
	]) {
		const previous = obj[field];
		obj[field] = value;
		reject(count);
		obj[field] = previous;
	}
	for (const [i, route] of p.routes.entries()) {
		const response = f.responses.get(route);
		f.responses.delete(route);
		reject(i + 1);
		f.responses.set(route, response);
	}
	assert.deepEqual(read(), original);
});

test("pair origin rejects incomplete history and restored bytes instead of reusing an earlier review", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const p = addPair(f, "pi");
	assert.deepEqual(readP3PairOrigin(p.merge, p.provider).bytes, p.bytes);
	const head = join(
		f.history.source,
		".git/objects",
		p.reviewedHead.slice(0, 2),
		p.reviewedHead.slice(2),
	);
	fs.renameSync(head, `${head}.missing`);
	assert.throws(() => readP3PairOrigin(p.merge, p.provider), invalid);
	fs.renameSync(`${head}.missing`, head);
	fs.unlinkSync(p.file);
	f.commit("removed");
	fs.writeFileSync(p.file, p.bytes);
	const next = f.commit("restored");
	f.branch.commit.sha = next;
	assert.throws(() => readP3PairOrigin(next, p.provider), invalid);
	assert.deepEqual(f.reads, [...p.routes, p.routes[0]]);
});

test("post-install origin follows the original squash across later main commits without renewing it", (t) => {
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-12-26T23:59:59Z"),
	});
	const f = postInstallOriginFixture(t, postInstallBytes, { advance: false });
	const first = readP3PostInstallOrigin(f.merge);
	assert(Object.isFrozen(first));
	assert.match(first.reviewId, /^[a-f0-9]{64}$/u);
	assert.deepEqual(first, {
		executorSha: f.merge,
		base: f.base,
		reviewedHead: f.reviewedHead,
		merge: f.merge,
		pr: f.pr.number,
		mergedAt: f.mergedAt,
		gateId: f.gate.id,
		completedAt: f.mergedAt - 1000,
		blob: f.blob,
		bytes: postInstallBytes,
		reviewId: first.reviewId,
	});
	assert.throws(() => reviewedP3Window(first), invalid);
	assert.deepEqual(f.reads, [...f.responses.keys()]);
	const before = f.history.calls.length;
	first.bytes.fill(0);
	assert.deepEqual(first.bytes, postInstallBytes);
	t.mock.timers.tick(3000);
	fs.writeFileSync(f.other, "unrelated\n");
	const next = f.commit("later");
	f.branch.commit.sha = next;
	assert.throws(() => readP3PostInstallOrigin(f.merge), invalid);
	assert.equal(f.reads.length, 3);
	const second = readP3PostInstallOrigin(next);
	assert.deepEqual(second, {
		...first,
		executorSha: next,
		bytes: postInstallBytes,
	});
	assert.deepEqual(f.reads.slice(3), [...f.responses.keys()]);
	assert.equal(
		f.history.calls.filter((call) => call.args.includes("merge-base")).length,
		2,
	);
	t.diagnostic(
		`squash checkout verified with ${before} local Git calls and 3 intercepted reads`,
	);
	assert(f.history.calls.every((call) => !call.supply));
});

test("post-install origin rejects a checkout that moved during the Gate read", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	Object.defineProperty(f.gate, "conclusion", {
		get() {
			f.run("update-ref", "HEAD", f.merge);
			return "success";
		},
	});
	assert.throws(() => readP3PostInstallOrigin(f.executorSha), invalid);
	assert.deepEqual(f.reads, [...f.responses.keys()].slice(0, 2));
});

test("post-install origin accepts a Gate at merge and stops one read short on recheck", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes, { balance: 5 });
	f.gate.completed_at = f.pr.merged_at;
	assert.equal(readP3PostInstallOrigin(f.executorSha).completedAt, f.mergedAt);
	assert.throws(() => readP3PostInstallOrigin(f.executorSha), invalid);
	const routes = [...f.responses.keys()];
	assert.deepEqual(f.reads, [...routes, routes[0]]);
});

function checkMergedGate(t, f, routes, read) {
	const prs = f.responses.get(routes[0]);
	const checks = f.responses.get(routes[1]);
	const [gate] = checks.check_runs;
	const links = gate.pull_requests;
	gate.pull_requests = [];
	let origin;
	try {
		origin = read();
	} finally {
		t.diagnostic(
			`merged PR with empty Gate links used ${f.reads.length} public reads`,
		);
	}
	assert.deepEqual(f.reads, routes);
	for (const [obj, key, value, count] of [
		[prs[0], "state", "open", 1],
		[prs[0].base, "sha", gate.head_sha, 1],
		[checks, "check_runs", [gate, gate], 2],
		[gate, "head_sha", prs[0].merge_commit_sha, 2],
		[gate.app, "id", 1, 2],
		[gate, "conclusion", "failure", 2],
		[
			gate,
			"completed_at",
			new Date(f.mergedAt + 1000).toISOString().replace(".000Z", "Z"),
			2,
		],
		[f.branch, "protected", false, 3],
	]) {
		const original = obj[key];
		obj[key] = value;
		const start = f.reads.length;
		assert.throws(read, invalid);
		assert.deepEqual(f.reads.slice(start), routes.slice(0, count));
		obj[key] = original;
	}
	gate.pull_requests = links;
	const start = f.reads.length;
	assert.deepEqual(read(), origin);
	assert.deepEqual(f.reads.slice(start), routes);
}

test("post-install origin checks the merged PR when the Gate links are empty", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	checkMergedGate(t, f, [...f.responses.keys()], () =>
		readP3PostInstallOrigin(f.executorSha),
	);
});

test("post-install origin requires a fresh, unique PR and its own completed gate before the final main read", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const routes = [...f.responses.keys()];
	const original = structuredClone(f.responses);
	const read = () => readP3PostInstallOrigin(f.executorSha);
	const first = read();
	for (const [count, change] of [
		[1, ({ prs }) => prs.push(prs[0])],
		[1, ({ pr }) => (pr.base.sha = f.reviewedHead)],
		[1, ({ pr }) => (pr.base.repo.full_name = "fork/repo")],
		[1, ({ pr }) => (pr.head.repo.full_name = "fork/repo")],
		[1, ({ pr }) => (pr.head.sha = f.merge)],
		[1, ({ pr }) => (pr.merge_commit_sha = f.executorSha)],
		[1, ({ pr }) => delete pr.merged_at],
		[2, ({ checks }) => (checks.total_count = 2)],
		[2, ({ gate }) => (gate.head_sha = f.executorSha)],
		[2, ({ gate }) => (gate.app.id = 1)],
		[2, ({ gate }) => (gate.conclusion = "cancelled")],
		[
			2,
			({ gate }) =>
				(gate.completed_at = new Date(f.mergedAt + 1000)
					.toISOString()
					.replace(".000Z", "Z")),
		],
		[2, ({ gate }) => delete gate.pull_requests],
		[2, ({ gate }) => (gate.pull_requests = null)],
		[2, ({ gate, link }) => gate.pull_requests.push(link)],
		[2, ({ link }) => link.number++],
		[
			2,
			({ link }) =>
				(link.url = "https://api.github.com/repos/fork/repo/pulls/89"),
		],
		[2, ({ link }) => (link.head.sha = f.merge)],
		[2, ({ link }) => (link.base.sha = f.merge)],
		[3, ({ branch }) => (branch.protected = false)],
		[3, ({ branch }) => (branch.commit.sha = f.merge)],
		...[1, 2, 3].map((n) => [n, () => f.responses.delete(routes[n - 1])]),
	]) {
		const start = f.reads.length;
		const [prs, checks, branch] = [...f.responses.values()];
		const gate = checks.check_runs[0];
		change({
			prs,
			pr: prs[0],
			checks,
			gate,
			link: gate.pull_requests[0],
			branch,
		});
		assert.throws(read, invalid);
		assert.deepEqual(f.reads.slice(start), routes.slice(0, count));
		f.responses.clear();
		for (const [key, value] of structuredClone(original))
			f.responses.set(key, value);
	}
	f.responses.get(routes[1]).check_runs[0].id++;
	assert.notEqual(read().reviewId, first.reviewId);
});

for (const [name, mutate] of [
	["the ordinary file", (f) => f.file],
	[
		"the install record",
		(f) => join(f.history.source, ".github/p3-remaining-6045.json"),
	],
	[
		"the old anchor",
		(f) => join(f.history.source, ".github/p3-release-6045.json"),
	],
]) {
	test("post-install origin refuses removal and recreation of " + name, (t) => {
		const f = postInstallOriginFixture(t, postInstallBytes);
		const file = mutate(f);
		const bytes = fs.readFileSync(file);
		fs.unlinkSync(file);
		f.commit("removed");
		fs.writeFileSync(file, bytes);
		const next = f.commit("restored");
		f.branch.commit.sha = next;
		assert.throws(() => readP3PostInstallOrigin(next), invalid);
		assert.deepEqual(f.reads, []);
	});
}

test("post-install origin rejects an untrusted root, missing ancestors or an unavailable reviewed head without fetching", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const read = () => readP3PostInstallOrigin(f.executorSha);
	const git = join(f.history.source, ".git");
	const local = (path, value) => {
		fs.writeFileSync(path, value);
		assert.throws(read, invalid);
		fs.unlinkSync(path);
	};
	local(join(f.history.source, "untracked"), "untracked");
	local(join(git, "shallow"), f.base + "\n");
	local(join(git, "objects/info/alternates"), f.history.bootstrap + "\n");
	f.run("update-ref", "refs/replace/" + f.merge, f.reviewedHead);
	assert.throws(read, invalid);
	f.run("update-ref", "-d", "refs/replace/" + f.merge);
	for (const id of [f.history.ids.app, f.base, f.blob, f.reviewedHead]) {
		const file = join(git, "objects", id.slice(0, 2), id.slice(2));
		fs.renameSync(file, file + ".missing");
		assert.throws(read, invalid);
		fs.renameSync(file + ".missing", file);
	}
	assert.deepEqual(f.reads, [[...f.responses.keys()][0]]);
});

test("post-install origin refuses an extra merged file, multiple parents or an executable addition before any GET", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const reject = (...parents) => {
		const next = f.run(
			"commit-tree",
			f.run("write-tree"),
			...parents,
			"-m",
			"other squash",
		);
		f.run("update-ref", "HEAD", next);
		assert.throws(() => readP3PostInstallOrigin(next), invalid);
		assert.deepEqual(f.reads, []);
	};
	reject("-p", f.base);
	fs.writeFileSync(f.other, "base\n");
	f.run("add", "-A");
	reject("-p", f.base, "-p", f.base + "^");
	fs.chmodSync(f.file, 0o755);
	f.run(
		"update-index",
		"--chmod=+x",
		".github/p3-post-install-6045-ordinary.json",
	);
	reject("-p", f.base);
});

test("post-install origin compares the actual reviewed tree, its full history and the unique common parent", (t) => {
	const f = postInstallOriginFixture(t, postInstallBytes);
	const treeCommit = (tree, parent) =>
		f.run("commit-tree", tree + "^{tree}", "-p", parent, "-m", "fixture");
	const otherBase = treeCommit(f.base, f.base + "^");
	const restored = treeCommit(f.base, f.reviewedHead);
	fs.writeFileSync(f.file, "different\n");
	f.run("add", "-A");
	const replaced = treeCommit(f.run("write-tree"), f.base);
	fs.writeFileSync(f.file, postInstallBytes);
	f.run("add", "-A");
	for (const head of [
		replaced,
		treeCommit(f.executorSha, f.base),
		treeCommit(f.merge, otherBase),
		treeCommit(f.merge, restored),
	]) {
		f.pr.head.sha = head;
		assert.throws(() => readP3PostInstallOrigin(f.executorSha), invalid);
	}
	assert.deepEqual(f.reads, Array(4).fill([...f.responses.keys()][0]));
});

for (const [name, bytes] of [
	["the first install purpose", reviewedP3Fixture().bytes],
	[
		"a nested purpose",
		Buffer.from(
			JSON.stringify({ descriptor: JSON.parse(postInstallBytes) }, null, 2) +
				"\n",
		),
	],
	[
		"duplicate purposes",
		Buffer.from(
			postInstallBytes.toString().replace("{", '{\n  "purpose": "other",'),
		),
	],
]) {
	test(
		"post-install origin rejects " + name + " before requesting a review",
		(t) => {
			const f = postInstallOriginFixture(t, bytes);
			assert.throws(() => readP3PostInstallOrigin(f.executorSha), invalid);
			assert.deepEqual(f.reads, []);
		},
	);
}

function createProbeHistory(root, git, f, mode) {
	git("init", "-q", "-b", "main", "--template=");
	let file = join(root, ".github/p3-remaining-6045.json");
	const original = join(root, ".github/p3-release-6045.json");
	const commit = (label) => {
		git("add", "-A");
		git("commit", "-qm", label);
		return git("rev-parse", "HEAD");
	};
	fs.mkdirSync(join(root, "deploy/ack/chart"), { recursive: true });
	fs.writeFileSync(join(root, "deploy/ack/chart/Chart.yaml"), "fixture\n");
	const app = commit("application");
	fs.mkdirSync(join(root, ".github"));
	fs.writeFileSync(original, "historical filename only\n");
	const old = commit("original");
	const previous = [];
	if (f.previous) {
		fs.writeFileSync(join(root, "first"), "first");
		previous.push([f.record.creation.base, commit("original base")]);
		fs.writeFileSync(file, f.previous.bytes);
		previous.push([f.record.creation.merge, commit("original review")]);
		if (mode === "replaced original") {
			fs.appendFileSync(file, " ");
			commit("changed");
			fs.writeFileSync(file, f.previous.bytes);
			commit("restored");
		}
		fs.writeFileSync(join(root, "second"), "second");
		previous.push([f.record.interruption.base, commit("second base")]);
		const prior = join(root, interruptedFile);
		fs.writeFileSync(prior, f.interrupted.bytes);
		previous.push([f.record.interruption.merge, commit("interrupted review")]);
		if (mode === "replaced interruption") {
			fs.unlinkSync(prior);
			commit("removed interruption");
			fs.writeFileSync(prior, f.interrupted.bytes);
			commit("restored interruption");
		}
		file = join(root, measurementFile);
	}
	if (mode === "recreated") {
		fs.writeFileSync(file, f.bytes);
		commit("earlier");
		fs.unlinkSync(file);
		commit("removed");
	}
	if (mode === "old changed") fs.appendFileSync(original, "changed\n");
	fs.writeFileSync(join(root, "base"), "main\n");
	const base = commit("base");
	fs.writeFileSync(file, mode === "wrong reviewed blob" ? "other" : f.bytes);
	const extra = join(root, "extra");
	if (mode === "extra reviewed file") fs.writeFileSync(extra, "other\n");
	git("add", "-A");
	const tree = git("write-tree");
	const head =
		mode === "wrong object type"
			? tree
			: git(
					"commit-tree",
					tree,
					"-p",
					mode === "wrong ancestor" ? old : base,
					"-m",
					"pr",
				);
	if (mode === "extra reviewed file") fs.unlinkSync(extra);
	if (mode === "extra merged file") fs.writeFileSync(extra, "other\n");
	fs.writeFileSync(file, f.bytes);
	let merge = commit("squash");
	if (mode === "two parents") {
		const side = git(
			"commit-tree",
			git("rev-parse", base + "^{tree}"),
			"-p",
			base,
			"-m",
			"side",
		);
		merge = git("commit-tree", tree, "-p", base, "-p", side, "-m", "merge");
		git("update-ref", "HEAD", merge);
	}
	return { app, old, previous, base, head, merge };
}

// A real, isolated squash graph. Bind the fixture's four public commit names
// at the Git boundary only. Trees, changes, parents and blobs are native Git.
function probeCheckout(t, f, mode = "complete", execute = child.execFileSync) {
	const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-probe-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) =>
		execute("git", ["-C", root, ...args], {
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "",
				GIT_NO_LAZY_FETCH: "1",
				GIT_AUTHOR_NAME: "Fixture",
				GIT_AUTHOR_EMAIL: "p3@example.invalid",
				GIT_COMMITTER_NAME: "Fixture",
				GIT_COMMITTER_EMAIL: "p3@example.invalid",
			},
			encoding: "utf8",
		}).trim();
	const build = () => createProbeHistory(root, git, f, mode);
	const { app, old, previous, base, head, merge } =
		mode === "complete"
			? prepareHistory(root, f, ["probe", mode, process.env.PATH], build)
			: build();
	const pr = f.responses.get(`commits/${f.executorSha}/pulls?per_page=2`)[0];
	pr.base.sha = base;
	if (f.previous) {
		f.responses.get("commits/" + f.reviewedHead).parents[0].sha = base;
		f.responses.get(
			"commits?sha=" +
				f.executorSha +
				"&path=" +
				measurementFile +
				"&per_page=2",
		)[0].parents[0].sha = base;
	}
	if (mode === "wrong base") pr.base.sha = f.record.originalMerge;
	if (mode === "unknown base") delete pr.base.sha;
	const object = (id) =>
		join(root, ".git/objects", id.slice(0, 2), id.slice(2));
	if (mode === "missing head") fs.unlinkSync(object(head));
	if (mode === "missing history") fs.unlinkSync(object(old));
	if (mode === "archive only") git("update-ref", "-d", "HEAD");
	if (mode === "wrong checkout") git("update-ref", "HEAD", base);
	if (mode === "missing parent") fs.unlinkSync(object(app));
	if (mode === "missing directory")
		fs.unlinkSync(object(git("rev-parse", old + ":.github")));
	if (mode === "borrowed objects")
		fs.writeFileSync(join(root, ".git/objects/info/alternates"), root + "\n");
	if (mode === "missing original blob")
		fs.unlinkSync(
			object(git("rev-parse", old + ":.github/p3-release-6045.json")),
		);
	if (mode === "shallow")
		fs.writeFileSync(join(root, ".git/shallow"), base + "\n");
	if (mode === "untracked")
		fs.writeFileSync(join(root, "extra"), "untracked\n");
	if (mode === "replace") git("update-ref", "refs/replace/" + head, merge);
	if (mode === "graft") {
		fs.mkdirSync(join(root, ".git/info"), { recursive: true });
		fs.writeFileSync(join(root, ".git/info/grafts"), head + "\n");
	}
	const aliases = [
		...previous,
		[f.record.sourceSha, app],
		[f.record.originalMerge, old],
		[f.reviewedHead, head],
		[f.executorSha, merge],
	];
	const resolve = (value) =>
		aliases.reduce((s, [from, to]) => s.replaceAll(from, to), value);
	return (args, options) => {
		assert.equal(options.env.GIT_NO_LAZY_FETCH, "1");
		assert.equal(options.env.GIT_ALLOW_PROTOCOL, "");
		assert.equal(options.env.GIT_GRAFT_FILE, "/dev/null");
		const at = args.indexOf("-C") + 1;
		assert(at > 0);
		assert.equal(args[at], join(import.meta.dirname, ".."));
		const command = args.map(resolve);
		command[at] = root;
		const raw = execute("git", command, options);
		if (typeof raw === "string")
			return aliases.reduce((s, [from, to]) => s.replaceAll(to, from), raw);
		if (
			args.includes("archive") ||
			args.includes("--git-common-dir") ||
			raw.equals(f.bytes)
		)
			return raw;
		return Buffer.from(
			aliases.reduce(
				(s, [from, to]) => s.replaceAll(to, from),
				raw.toString().replaceAll(root, args[at]),
			),
		);
	};
}

const checkoutBoundary = new Error("isolated before downloading the executor");

// Intercept only at the filesystem and transport edges of the real executor.
// No authority, origin, or test selector is passed to the reader.
function protectedTree(t, f, local, lost, checkout) {
	t.mock.timers.enable({ apis: ["Date"], now: f.now });
	// Only the fixed supplier is replaced. It cannot answer a Git check or
	// change which PR, gate or protected branch the executor sees.
	const scope = new URL("../deploy/ack/preview-p3-scope.ts", import.meta.url);
	const requireFrom = Module.createRequire;
	f.supplies = [];
	f.loads = 0;
	f.executorRequests = [];
	t.mock.method(Module, "createRequire", (url) => {
		if (url !== scope.href) return requireFrom(url);
		return (name) => {
			assert.equal(name, "./preview-p3-history.ts");
			f.loads++;
			if (f.missingSupplier) throw new Error("module unavailable");
			return {
				supplyApplyHistory:
					f.supplier ??
					((...args) => {
						f.supplies.push({ args, reads: f.reads.length });
					}),
			};
		};
	});
	const read = fs.readFileSync;
	const tree = new URL("../.github/p3-remaining-6045.json", import.meta.url);
	const extra = new URL("../" + measurementFile, import.meta.url);
	const stopped = new URL("../" + interruptedFile, import.meta.url);
	mockMeasurementCheckout(
		t,
		f.previous && !f.omitNext && f.bytes,
		f.omitInterrupted ? undefined : f.interrupted?.bytes,
		() => f.submission && { size: f.submission.bytes.length },
	);
	t.mock.method(fs, "readFileSync", (path, ...args) => {
		if (
			f.submission &&
			path?.href === new URL("../" + f.submission.file, import.meta.url).href
		)
			return Buffer.from(f.submission.bytes);
		if (f.draft && path === f.draft) f.draftReads++;
		if (f.previous && path?.href === extra.href) return Buffer.from(f.bytes);
		if (f.interrupted && path?.href === stopped.href)
			return Buffer.from(f.interrupted.bytes);
		return path?.href === tree.href
			? Buffer.from(f.previous?.bytes ?? f.bytes)
			: read(path, ...args);
	});
	const execute = child.execFileSync;
	f.identities = 0;
	f.guards = 0;
	t.mock.method(child, "execFileSync", (bin, args, options) => {
		if (
			bin === process.execPath &&
			args[0] === join(import.meta.dirname, "../deploy/ack/p3-release.mjs")
		) {
			const [, mode, action, sha] = args;
			assert.equal(sha, f.executorSha);
			assert.deepEqual(Object.keys(options.env).sort(), [
				"CODEX_THREAD_ID",
				"HOME",
				"ORCA_AGENT_SESSION_ID",
				"ORCA_STRUCTURED_SESSION",
				"ORCA_TERMINAL_HANDLE",
			]);
			const stamp = "8".repeat(64);
			if (mode === "probe-current") {
				f.guards++;
				return JSON.stringify(f.guard?.() ?? stamp);
			}
			assert.equal(mode, "probe-review");
			// Replace only the private process boundary. The publisher test
			// drives the account and original-intent comparison independently.
			const reader = {
				identity() {
					f.identities++;
					return { limit: 5000, left: f.left?.("user") ?? 4999 };
				},
				get(route) {
					const value = f.get(route);
					return { value, limit: 5000, left: f.left?.(route) ?? 4998 };
				},
			};
			const checked = readPublisherP3Scope(
				reader,
				sha,
				action,
				{
					start: f.record.start,
					expiresAt: null,
					bindingSha256: f.record.bindingSha256,
				},
				performance.now() + options.timeout,
			);
			return JSON.stringify({
				...checked,
				stamp,
				...(checked.scope.measurement && {
					reservation: f.reservation ?? "8".repeat(64),
				}),
			});
		}
		if (local && bin === "gh") {
			f.executorRequests.push(args);
			throw checkoutBoundary;
		}
		if (
			f.gate &&
			bin === "git" &&
			args[0] === "-C" &&
			args[1] === f.graph.source
		)
			return f.graph.run(["--no-replace-objects", ...args], {
				...options,
				env: {
					PATH: "/usr/bin:/bin",
					GIT_ALLOW_PROTOCOL: "",
					GIT_NO_LAZY_FETCH: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
				},
			});
		if (
			f.gate &&
			bin === process.execPath &&
			args[0] ===
				join(f.graph.source, "deploy/ack/networkpolicy-enforcement.mjs")
		)
			return f.gate(execute, args, options);
		if (checkout && bin === "git" && args.includes("--no-replace-objects"))
			return checkout(args, options);
		if (checkout && bin === "tar" && args[0] === "-xf")
			return execute(bin, args, options);
		if (bin === "kubectl" && f.networkWrite) {
			assert(options.env.PATH.startsWith(join(local.dir, "fake-bin") + ":"));
			if (args.includes("patch"))
				return simulateProtectedWrite(f, local, args, options);
			if (args.includes("secret"))
				f.networkWrite.reads.push(args[args.indexOf("secret") + 1]);
		}
		if (bin === "kubectl" && lost && options.env.PATH === lost.env.PATH) {
			const result = execute(bin, args, options);
			if (args.includes("patch")) throw new Error("response lost");
			return result;
		}
		if (
			local &&
			((bin === "git" && ["rev-parse", "archive"].includes(args[0])) ||
				(bin === "tar" && args[0] === "-xf") ||
				(bin === "helm" &&
					(args[0] === "template" || (f.gate && args[0] === "lint"))) ||
				(bin === process.execPath &&
					["--permission", "--check"].includes(args[0])) ||
				(bin === "kubectl" &&
					options.env.PATH.startsWith(join(local.dir, "fake-bin") + ":")))
		)
			return execute(bin, args, options);
		assert.equal(bin, "/usr/bin/curl");
		assert.deepEqual(options.env, {});
		const origin =
			"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/";
		assert(args.at(-1).startsWith(origin));
		const route = args.at(-1).slice(origin.length);
		const json = JSON.stringify(f.get(route));
		if (args.includes("--header")) {
			assert.equal(args[args.indexOf("--header") + 1], "@-");
			assert.equal(options.input, "Authorization: Bearer inert\n");
			assert(!args.some((value) => value.includes("inert")));
			assert(
				options.timeout > 0 &&
					options.timeout <= 5000 &&
					options.maxBuffer === 512 * 1024,
			);
			assert(!args.includes("--location") && !args.includes("-L"));
			assert(
				/^(?:commits\?|commits\/[a-f0-9]{40}$|contents\/\.github\/p3-)/u.test(
					route,
				),
			);
			f.contentsReads ??= [];
			f.contentsReads.push(route);
			return f.contentsAnswer
				? f.contentsAnswer(route, json, options)
				: json + "\n200 core 1000 999|";
		}
		assert.equal(options.input, undefined);
		if (args.at(-2) === "\n%{http_code}") return json + "\n200";
		const quota =
			"\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}";
		const remaining = 59 - Math.max(0, probeRoutes(f).indexOf(route));
		const status = f.quota?.(route) ?? "200 core 60 " + remaining;
		if (args.at(-2) === quota + "|%header{link}") {
			assert(
				/^(?:issues\/6045\/comments\?|actions\/runs\/)/u.test(route) ||
					route.startsWith("issues/" + f.submission.number + "/comments?"),
			);
			assert(
				options.timeout > 0 &&
					options.timeout <= 5000 &&
					options.maxBuffer === 512 * 1024,
			);
			return json + "\n" + status + "|" + (f.pageLinks?.(route) ?? "");
		}
		assert.equal(args.at(-2), quota);
		return json + "\n" + status;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
}

// Use the ordinary commands against a fresh, disconnected four-node API.
// The caller's first terminal records are separate from steps/*.done.
// Mutations are pre-effect refusals or observations on a retained copy.
async function independentMeasurement(t, h, batch, io, scope) {
	const {
		provideFirstNetworkMeasurement,
		confirmFirstNetworkHandoff,
		initialProbeInputs,
	} = await import("../deploy/ack/preview-initial-network.ts");
	const { f } = batch;
	const {
		executorSha,
		reviewId,
		measurement: { reservedAt },
	} = scope;
	const key = { executorSha, reviewId, reservedAt };
	const runId = "nw" + executorSha.slice(0, 10);
	// Changing the entire native PR association cannot take over this group.
	moveAssociation(f, otherPr);
	const switched = readReviewedP3Scope(f.get, executorSha, "deploy", f.now);
	moveAssociation(f, fixturePr);
	assert.notEqual(switched.reviewId, reviewId);
	const dir = join(
		h.root,
		".local/state/agent-infra/private/p3-6045-first-network",
	);
	const parent = join(h.root, ".local/state/dev-agents/agent-infra");
	const shared = join(parent, "p3-6045-first-network");
	for (const path of [dir, parent])
		fs.mkdirSync(path, { recursive: true, mode: 0o700 });
	const old = () =>
		fs
			.readdirSync(h.fence)
			.sort()
			.map((name) => [name, fs.readFileSync(join(h.fence, name))]);
	const historical = old();
	const prior = new Map();
	const held = h.state.retained;
	const fixed = {
		...key,
		installationSha256: scope.installationSha256,
		bindingSha256: scope.bindingSha256,
		validFrom: scope.start,
		expiresAt: scope.expiresAt,
		workflows: [],
		cancellations: [],
		unresolved: [],
	};
	const release = join(shared, "complete");
	const counters = {
		current: 0,
		originals: 0,
		answer: 0,
		kube: 0,
		deletes: 0,
		samples: 0,
	};
	const readings = () => [
		f.identities,
		f.reads.length,
		f.guards,
		...Object.values(counters),
	];
	const rows = [];
	const rounds = new Map();
	const read = (round, method) => {
		assert(Object.isFrozen(round));
		assert.deepEqual(Object.keys(round), ["end", "until"]);
		assert(Number.isSafeInteger(round.until) && round.until > Date.now());
		assert(
			round.end > performance.now() && round.end <= performance.now() + 55_000,
		);
		const sequence = rounds.get(round) ?? [];
		sequence.push(method);
		rounds.set(round, sequence);
	};
	const measure = async (step, callback) => {
		const start = readings();
		const before = rounds.size;
		const began = performance.now();
		let value;
		try {
			value = await callback();
		} catch (error) {
			t.diagnostic(
				"independent step " +
					step +
					" stopped at " +
					JSON.stringify(readings().map((n, i) => n - start[i])),
			);
			throw error;
		}
		const delta = readings().map((n, i) => n - start[i]);
		rows.push([step, ...delta, Math.round(performance.now() - began)]);
		const decisions = [...rounds.values()].slice(before);
		const noReview = ["cleanup", "confirm"].includes(step);
		const samples = delta[8];
		const count =
			step === "cleanup"
				? 0
				: step === "confirm"
					? 2
					: step === "render" || step.startsWith("retire-")
						? 5
						: 4 + 2 * samples;
		assert.equal(delta[3], count, step);
		assert.equal(decisions.length, count, step);
		if (!noReview) {
			assert.deepEqual(decisions[0], ["current", "originals"]);
			const first = step === "render" ? 2 : 1;
			const answers = [...prior.keys()].filter((name) => name !== "cleanup");
			if (step === "handoff") answers.push("cleanup");
			assert.deepEqual(decisions[first], [...answers, "current"]);
			for (const [i, calls] of decisions.entries())
				if (i && i !== first) assert.deepEqual(calls, ["current"]);
		} else if (step === "confirm") {
			const answers = [...prior.keys()].filter((name) => name !== "cleanup");
			assert.deepEqual(decisions, [
				["current"],
				[...answers, "cleanup", "current"],
			]);
		}
		assert.equal(delta[0], noReview ? 0 : 1);
		assert.equal(delta[1], noReview ? 0 : 3);
		assert.equal(delta[4], noReview ? 0 : 1);
		if (noReview) assert.equal(delta[2], 0);
		else assert.deepEqual(f.reads.slice(-3), probeRoutes(f));
		return value;
	};
	t.after(() =>
		t.diagnostic(
			"independent rows: step, account, repo, probe-current, current, originals, answer, kube-reads, deletes, exec, ms " +
				JSON.stringify(rows),
		),
	);
	process.env.ACK_P3_EXECUTOR_SHA = executorSha;
	const world = cluster();
	// This is a separate generation of objects. Preserve the candidate nodes.
	for (let n = 0; n < 40; n++)
		world.apply({
			kind: "NetworkPolicy",
			metadata: { name: "historical", labels: {} },
		});
	world.objects.clear();
	world.nodes.push(
		virtualNode("virtual-kubelet-cn-hangzhou-k", 3),
		virtualNode("virtual-kubelet-cn-hangzhou-l", 4),
	);
	const api = liveCluster(h.next, world, "51381248649/1");
	const tools = {
		kubectl(args, body) {
			if (args[0] === "delete") counters.deletes++;
			else {
				assert.equal(args[0], "get");
				counters.kube++;
			}
			return api.kubectl(args, body);
		},
		async exec(request) {
			const sample = ++counters.samples;
			const value = await world.exec(request);
			// nonWorker on the first node: 2 blocked, error, then 3 blocked.
			return sample === 4 ? JSON.stringify({ outcome: "error" }) : value;
		},
		sleep: async (ms) => {
			assert.equal(ms, 5000);
			t.mock.timers.tick(ms);
		},
		readChart: () => join(process.cwd(), "deploy/ack/chart"),
	};
	const launch = (command, ...args) =>
		probe([command, "--dir", dir, ...args], tools);
	const turn = async (step, command, ...args) => {
		assert(!prior.has(step));
		const result = await measure(step, () => launch(command, ...args));
		prior.set(step, {
			...key,
			runId,
			step,
			exitCode: 0,
			signal: null,
			result: structuredClone(result),
		});
		return result;
	};
	let alterAnswer;
	let alterSource;
	let alterCurrent;
	const detach = provideFirstNetworkMeasurement({
		originals(request, round) {
			read(round, "originals");
			assert.deepEqual(request, key);
			counters.originals++;
			const result = {
				source: JSON.stringify(io.source, null, 2) + "\n",
				material: JSON.stringify(io.material) + "\n",
				inboxFile: held.inboxFile,
				pullRevision: held.pullRevision,
			};
			alterSource?.(result);
			return result;
		},
		current(request, round) {
			read(round, "current");
			assert.deepEqual(request, key);
			counters.current++;
			const response = structuredClone(fixed);
			alterCurrent?.(response, round);
			return response;
		},
		answer(request, round) {
			read(round, request.step);
			assert.deepEqual(request, { ...key, runId, step: request.step });
			counters.answer++;
			const response = structuredClone(prior.get(request.step));
			alterAnswer?.(response);
			return response;
		},
	});
	t.after(detach);
	const atProbe = f.now - 120_000 - 16_000 - 19 * 5_000;
	const boundary = scope.applyDeadline - (420 + 80) * minute;
	for (const action of ["probe", "retire-deny", "retire-recovery"]) {
		t.mock.timers.setTime(boundary - 1);
		const admitted = currentP3Scope(executorSha, action);
		assert.equal(admitted.action, action);
		const clock = reviewedP3Window(admitted);
		t.mock.timers.setTime(boundary);
		assert.throws(clock.check, invalid);
		assert.throws(() => currentP3Scope(executorSha, action), invalid);
	}
	t.mock.timers.setTime(atProbe);
	assert.throws(() => currentP3Scope(executorSha, "acquire"), invalid);
	const render = () => launch("render", "--run-id", runId);
	for (const field of ["workflows", "cancellations", "unresolved"]) {
		fixed[field].push("unknown");
		await assert.rejects(render);
		fixed[field].pop();
	}
	for (const change of [
		(v) => (v.source = v.source.slice(0, -2)),
		(v) => (v.material = v.material.slice(0, -2)),
		(v) => (v.pullRevision += "x"),
		(v) => (v.inboxFile = h.files.draft),
		(v) => {
			const s = JSON.parse(v.source);
			s.metadata.resourceVersion = "99";
			v.source = JSON.stringify(s);
		},
	]) {
		alterSource = change;
		await assert.rejects(render);
	}
	alterSource = undefined;
	await assert.rejects(() => launch("render", "--run-id", "test2026"));
	assert(!fs.existsSync(shared));
	assert.deepEqual(fs.readdirSync(dir), []);
	// Freshness is checked after the callback, including equality. No
	// history, source, grant or running holder enables a second claim.
	const monotonic = performance.now.bind(performance);
	let late;
	const clock = t.mock.method(performance, "now", () => late ?? monotonic());
	try {
		const approved = currentP3Scope(executorSha, "probe");
		f.guard = () => {
			late = monotonic() + 20_000;
			return "8".repeat(64);
		};
		assert.throws(() => reviewedP3Window(approved), invalid);
		delete f.guard;
		late = undefined;
		f.left = (route) => {
			if (route === "branches/main") late = monotonic() + 20_000;
			return 4999;
		};
		assert.throws(() => currentP3Scope(executorSha, "probe"), invalid);
		assert.notEqual(late, undefined);
		delete f.left;
		late = undefined;
		// Both calls name the same synthetic group. The FULL execution head
		// must nevertheless change, even for a constant-byte fixture.
		const otherHead =
			executorSha.slice(0, -1) + (executorSha.endsWith("a") ? "b" : "a");
		assert.notEqual(otherHead, executorSha);
		assert.equal("nw" + otherHead.slice(0, 10), runId);
		for (const [label, change] of [
			[
				"monotonic deadline",
				(v, r) => {
					late = r.end;
				},
			],
			["wall deadline", (v, r) => t.mock.timers.setTime(r.until)],
			[
				"different full head",
				(v) => {
					v.executorSha = otherHead;
				},
			],
			[
				"different comparison at claim",
				(v) => {
					v.reviewId = switched.reviewId;
				},
			],
			[
				"missing unresolved",
				(v) => {
					delete v.unresolved;
				},
			],
			[
				"extra run",
				(v) => {
					v.workflows.push("new run on the last page");
				},
			],
		]) {
			const before = { ...counters };
			let seen = 0;
			let applied = false;
			alterCurrent = (response, round) => {
				if (++seen !== 2) return;
				change(response, round);
				applied = true;
			};
			await assert.rejects(render, /PREVIEW_INITIAL_NETWORK_INVALID/, label);
			assert.equal(seen, 2, label);
			assert(applied, label);
			late = undefined;
			t.mock.timers.setTime(atProbe);
			assert.equal(counters.originals - before.originals, 1, label);
			assert.equal(counters.answer, before.answer, label);
			assert.equal(counters.samples, before.samples, label);
			assert.equal(counters.deletes, before.deletes, label);
			assert(!fs.existsSync(shared), label);
			assert.deepEqual(fs.readdirSync(dir), [], label);
			assert.deepEqual(old(), historical, label);
		}
	} finally {
		clock.mock.restore();
		alterCurrent = undefined;
	}
	const rendered = await turn("render", "render", "--run-id", runId);
	assert.equal(rendered.nodes.length, 4);
	assert.equal(rendered.files, 20);
	assert.deepEqual(fs.readdirSync(shared), ["group"]);
	const plan = JSON.parse(fs.readFileSync(join(dir, "run.json")));
	assert.equal(plan.reviewId, scope.reviewId);
	assert.equal(plan.initialNetwork.executorSha, executorSha);
	assert.notEqual(plan.runId, "test2026");
	const empty = join(h.root, "other-run");
	fs.mkdirSync(empty, { mode: 0o700 });
	await assert.rejects(() =>
		probe(["render", "--dir", empty, "--run-id", runId], tools),
	);
	assert.deepEqual(fs.readdirSync(empty), []);
	// Challenge the same pre/post sample checks without a cluster, a
	// second operation, or opening a journal slot for a false result.
	for (const mode of [
		"wait",
		"after",
		"lost",
		"expired",
		"settle-wait",
		"settle-return",
	]) {
		const inputs = initialProbeInputs(
			process.env,
			tools.kubectl,
			tools.readChart,
			"probe",
			{ dir, command: "probe", node: 0, step: "allow" },
		);
		await inputs.measurement.verifySource();
		let calls = 0;
		let waits = 0;
		const before = counters.current;
		await assert.rejects(() =>
			settleProbeV1({
				expect: "connected",
				beforeSample: inputs.window.check,
				acceptSample: inputs.window.accepted,
				sample: async () => {
					calls++;
					if (mode === "lost") throw Error("lost original");
					if (mode === "after") fixed.cancellations.push("withdrawn");
					if (mode === "expired") t.mock.timers.setTime(boundary);
					if (mode === "settle-return") t.mock.timers.tick(120_000);
					return mode === "wait" || mode === "settle-wait"
						? "timeout"
						: "connected";
				},
				sleep: async (ms) => {
					assert.equal(ms, 5000);
					waits++;
					if (mode === "settle-wait") t.mock.timers.tick(120_000);
					else fixed.unresolved.push("last page changed");
				},
			}),
		);
		assert.equal(calls, 1);
		assert.equal(waits, mode.endsWith("wait") ? 1 : 0);
		assert.equal(
			counters.current - before,
			mode === "wait" ? 3 : mode === "after" || mode === "settle-wait" ? 2 : 1,
		);
		t.mock.timers.setTime(atProbe);
		fixed.cancellations.length = 0;
		fixed.unresolved.length = 0;
		assert(!fs.existsSync(join(dir, "steps", "1.start")));
	}
	const first = () => launch("probe", "--node", "0", "--step", "allow");
	for (const [label, change] of [
		[
			"exit",
			(v) => {
				v.exitCode = 1;
			},
		],
		[
			"signal",
			(v) => {
				v.signal = "SIGTERM";
			},
		],
		[
			"historical head",
			(v) => {
				v.executorSha = scope.measurement.executorSha;
			},
		],
		[
			"different comparison on original answer",
			(v) => {
				v.reviewId = switched.reviewId;
			},
		],
		[
			"historical run",
			(v) => {
				v.runId = "test2026";
			},
		],
		[
			"reservation",
			(v) => {
				v.reservedAt++;
			},
		],
		[
			"output",
			(v) => {
				v.result.files--;
			},
		],
		[
			"lost",
			(v) => {
				delete v.result;
			},
		],
	]) {
		const before = { ...counters };
		let original;
		alterAnswer = (response) => {
			change(response);
			original = response;
		};
		await assert.rejects(first, /PREVIEW_INITIAL_NETWORK_INVALID/, label);
		assert.equal(counters.answer - before.answer, 1, label);
		assert.equal(original.step, "render", label);
		assert.notDeepEqual(original, prior.get("render"), label);
		assert.equal(counters.samples, before.samples, label);
		assert.equal(counters.deletes, before.deletes, label);
		assert(!fs.existsSync(join(dir, "steps", "1.start")), label);
	}
	alterAnswer = undefined;
	assert.equal(counters.samples, 0);
	assert(!fs.existsSync(join(dir, "steps", "1.start")));
	for (const { index, names } of plan.nodes) {
		const apply = (file) =>
			world.apply(
				parse(
					fs.readFileSync(
						join(dir, "manifests/n" + index, file + ".yaml"),
						"utf8",
					),
				),
			);
		const sample = (step) => {
			t.mock.timers.tick(1000);
			return turn(
				"probe-" + index + "-" + step,
				"probe",
				"--node",
				String(index),
				"--step",
				step,
			);
		};
		const retire = (step) =>
			turn(
				"retire-" + step + "-" + index,
				"retire-policy",
				"--node",
				String(index),
				"--step",
				step,
			);
		for (const file of [
			"target.deployment",
			"source-worker.pod",
			"source-other.pod",
			"policy-original",
		])
			apply(file);
		initialStatus(world, names, h.next.namespace);
		await sample("allow");
		await sample("nonWorker");
		const a = await retire("deny");
		apply("policy-deny");
		await sample("deny");
		const b = await retire("recovery");
		apply("policy-original");
		await sample("recovery");
		const measured = JSON.parse(
			fs.readFileSync(join(dir, "results/n" + index + ".json")),
		);
		if (index === 0)
			assert.deepEqual(
				measured.steps.nonWorker.samples.map((item) => item.outcome),
				["timeout", "timeout", "error", "timeout", "timeout", "timeout"],
			);
		assert.equal(
			new Set([a.uid, b.uid, measured.steps.recovery.policyUid]).size,
			3,
		);
		assert(a.resourceVersion && b.resourceVersion);
	}
	assert.equal(counters.samples, 35);
	const assembly = await turn("assemble", "assemble", "--valid-hours", "21");
	assert.equal(assembly.gate, "passed");
	assert.equal(counters.deletes, 8);
	const raw = fs.readFileSync(join(dir, "evidence.json"));
	assert.equal(Date.parse(JSON.parse(raw).observedAt), f.now - 120_000);
	assert.equal(assembly.evidenceSha256, packageSha256(raw));
	assert.deepEqual(
		raw,
		Buffer.from(JSON.stringify(JSON.parse(raw), null, 2) + "\n"),
	);
	const output = join(h.inbox, "forbidden.json");
	await assert.rejects(() =>
		launch(
			"seal",
			"--out",
			output,
			"--evidence-sha256",
			assembly.evidenceSha256,
		),
	);
	assert(!fs.existsSync(output));
	// Cleanup is governed by its own authority and runs outside the new
	// work admission path. A subsequent empty observation cannot replace it.
	fixed.unresolved.push("new action prohibited");
	const cleaned = await turn("cleanup", "cleanup");
	fixed.unresolved.pop();
	assert.equal(cleaned.deleted.length, 16);
	assert.equal(new Set(cleaned.deleted.map((record) => record.uid)).size, 16);
	assert(
		cleaned.deleted.every((r) => r.resourceVersion && r.status === "absent"),
	);
	assert.equal(world.objects.size, 0);
	assert.equal(counters.deletes, 24);
	assert(!fs.existsSync(release));
	const beforeCleanupAnswer = counters.answer;
	alterAnswer = (v) => {
		if (v.step === "cleanup") v.result.deleted.pop();
	};
	await assert.rejects(
		() => launch("handoff"),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.equal(counters.answer - beforeCleanupAnswer, 27);
	assert(!fs.existsSync(release));
	alterAnswer = undefined;
	await assert.rejects(() => launch("handoff", "--out", output));
	assert(!fs.existsSync(join(dir, "steps", "26.start")));
	assert.deepEqual(await turn("handoff", "handoff"), {
		status: "handed-off",
		runId,
	});
	assert(!fs.existsSync(release));
	const handed = await measure("confirm", () => confirmFirstNetworkHandoff());
	assert.deepEqual(handed, raw);
	assert.deepEqual(fs.readdirSync(shared).sort(), ["complete", "group"]);
	assert.equal(prior.size, 28);
	assert.equal(rows.length, 29);
	assert.equal(
		rows.reduce((n, row) => n + row[1] + row[2], 0),
		108,
	);
	assert.equal(
		rows.reduce((n, row) => n + row[4], 0),
		119 + 2 * counters.samples,
	);
	assert.equal(
		rows.reduce((n, row) => n + row[5], 0),
		27,
	);
	assert.equal(
		rows.reduce((n, row) => n + row[6], 0),
		380,
	);
	assert.throws(confirmFirstNetworkHandoff);
	assert.deepEqual(old(), historical);
	io.verify();
	t.mock.timers.setTime(f.now);
	return handed;
}

// Extend the original, synthetic four-node measurement. The old package,
// both registration records and the material source remain byte-for-byte.
async function simulateAttachment(
	t,
	h,
	batch,
	io,
	scope,
	binding,
	complete,
	rawMeasurement,
) {
	const { f, local } = batch;
	const source = structuredClone(io.source);
	const material = structuredClone(io.material);
	const { verifyNetworkPolicyEvidenceTime } = await import(
		"../deploy/ack/networkpolicy-evidence.ts"
	);
	const {
		inspectInstallationEvidence,
		initialPackageWindow,
		originalProbeEvidence,
	} = await import("../deploy/ack/preview-initial-evidence.ts");
	const historical = JSON.parse(
		Buffer.from(complete.files[".secrets/p3/evidence.json"], "base64"),
	);
	const { reservedAt } = scope.measurement;
	const elapsed = 4 * 4 * 1000;
	const observedAt = Date.parse(historical.observedAt);
	assert.equal(observedAt, reservedAt - minute + elapsed);
	assert(observedAt < reservedAt);
	assert.equal(
		verifyNetworkPolicyEvidenceTime(historical, reservedAt).observedAt,
		observedAt,
	);
	// The old fixture started at the reservation. Its last sample was
	// 16 seconds too late. Keep that case as an explicit refusal.
	const future = {
		...historical,
		observedAt: new Date(reservedAt + elapsed).toISOString(),
		expiresAt: new Date(
			Date.parse(historical.expiresAt) + minute,
		).toISOString(),
	};
	assert.throws(() => verifyNetworkPolicyEvidenceTime(future, reservedAt), {
		code: "EVIDENCE_INVALID",
	});
	const value = rawMeasurement
		? JSON.parse(rawMeasurement)
		: structuredClone(historical);
	if (rawMeasurement) {
		assert.equal(value.namespace.initialNetwork.executorSha, f.executorSha);
		assert.equal(Date.parse(value.observedAt), f.now - 120000);
	} else {
		value.namespace.initialNetwork.executorSha = f.executorSha;
		value.observedAt = new Date(f.now - 120000).toISOString();
		value.expiresAt = new Date(f.now - 120000 + 75_600_000).toISOString();
	}
	const { uid, resourceVersion: rv0 } = source.metadata;
	const rv1 = String(Number(rv0) + 1);
	const options = {
		uid,
		rv0,
		rv1,
		configuration: binding,
		bytes: rawMeasurement ?? Buffer.from(JSON.stringify(value, null, 2) + "\n"),
	};
	const sealed = sealedTestInput(f, scope, options);
	const before = { ...sealed.input, source: { uid, resourceVersion: rv0 } };
	assert.deepEqual(
		isolatedScope.firstNetworkBeforeUpdate(scope, before),
		options.bytes,
	);
	const inspected = inspectInstallationEvidence(complete, scope, before);
	assert.equal(inspected.observedAt, value.observedAt);
	assert.equal(inspected.namespace.initialNetwork.executorSha, f.executorSha);
	const oldExpiry = Date.parse(historical.expiresAt);
	const newExpiry = Date.parse(inspected.expiresAt);
	assert.notEqual(oldExpiry, scope.measurement.previousStop);
	assert.equal(newExpiry - Date.parse(inspected.observedAt), 75_600_000);
	assert(newExpiry > oldExpiry);
	if (rawMeasurement) {
		// The business deadline is not the expiry of the old V1. Vary
		// that expiry alone in a copy of the synthetic original archive.
		const pendingScope = executorScope(f, "pending");
		for (const delta of [-1, 0, 1]) {
			const original = structuredClone(complete);
			const prior = {
				...historical,
				expiresAt: new Date(newExpiry + delta).toISOString(),
			};
			original.files[".secrets/p3/evidence.json"] = Buffer.from(
				JSON.stringify(prior, null, 2) + "\n",
			).toString("base64");
			assert.equal(
				originalProbeEvidence(original, scope).expiresAt,
				prior.expiresAt,
			);
			const writing = () =>
				inspectInstallationEvidence(original, scope, before);
			const opening = () =>
				initialPackageWindow(
					original,
					scope.sourceSha,
					f.executorSha,
					pendingScope,
					sealed.input,
				);
			if (delta < 0) {
				assert.deepEqual(writing(), inspected);
				assert.deepEqual(opening().evidence, inspected);
			} else {
				assert.throws(writing, /PREVIEW_INITIAL_NETWORK_INVALID/u);
				assert.throws(opening, /PREVIEW_INITIAL_NETWORK_INVALID/u);
			}
			t.diagnostic(
				JSON.stringify({
					previousStop: scope.measurement.previousStop,
					oldExpiry,
					priorExpiry: newExpiry + delta,
					newExpiry,
					accepted: delta < 0,
				}),
			);
		}
	}
	const held = h.state.retained;
	const original = {
		pullRevision: held.pullRevision,
		inboxFile: held.inboxFile,
		delivery: fs.readFileSync(held.inboxFile),
	};
	const read = (step) =>
		JSON.parse(fs.readFileSync(join(h.fence, step + ".done")));
	const history = {
		seal: read(26),
		configured: read(27),
		supply: read(28),
		materials: read(29),
	};
	const error = /PREVIEW_P3_PROTECTED_SOURCE_UNVERIFIED/u;
	const stage = (records = history) =>
		firstNetworkSource(
			JSON.stringify(source),
			JSON.stringify(material),
			records,
			original,
			scope,
		);
	for (const change of [
		(v) => (v.seal.sealed = "0".repeat(64)),
		(v) => (v.configured.resourceVersion = rv1),
		(v) => (v.supply.delivery = "0".repeat(64)),
		(v) => (v.materials.resourceVersion = rv0),
	]) {
		const bad = structuredClone(history);
		change(bad);
		await assert.rejects(stage(bad), error);
	}
	const envelope = Buffer.from(sealed.input.encoded, "base64");
	const plan = await stage();
	const operation = plan(envelope);
	const answer = JSON.parse(operation.request);
	assert.deepEqual(answer.metadata, source.metadata);
	assert.deepEqual(answer.data, {
		...source.data,
		[firstNetworkKey]: sealed.input.encoded,
	});
	answer.metadata.resourceVersion = rv1;
	const raw = JSON.stringify(answer);
	const retained = JSON.stringify(material);
	assert.throws(() => plan(envelope), error);
	const current = operation.received(raw, raw, retained);
	assert.throws(() => operation.received(raw, raw, retained), error);
	current(raw, retained);
	assert.throws(() => current(raw.slice(0, -1), retained), error);
	assert.throws(
		() =>
			current(
				raw,
				JSON.stringify({
					...material,
					metadata: { ...material.metadata, resourceVersion: "991" },
				}),
			),
		error,
	);
	const different = JSON.stringify({
		...answer,
		metadata: { ...answer.metadata, resourceVersion: "992" },
	});
	assert.throws(() => current(different, retained), error);
	for (const [reply, readback, m] of [
		["", raw, retained],
		[raw, raw.slice(0, -1), retained],
		[raw, different, retained],
		[raw, raw, ""],
	]) {
		const trial = (await stage())(envelope);
		assert.throws(() => trial.received(reply, readback, m), error);
		assert.throws(() => trial.received(raw, raw, retained), error); // never retry a lost source answer
	}
	fs.writeFileSync(local.sourceFile, raw);
	const target = JSON.parse(fs.readFileSync(local.secretFile));
	target.apiVersion = "v1";
	target.kind = "Secret";
	target.data.kept = Buffer.from("preserved").toString("base64");
	fs.writeFileSync(local.secretFile, JSON.stringify(target));
	f.networkWrite = {
		count: 0,
		reads: [],
		target,
		value,
		seal: sealed.input.encoded,
		rv0,
		rv1,
		uid,
	};
	return networkReceipt(f, scope, undefined, false, sealed).baseline;
}

function simulateProtectedWrite(f, local, args, options) {
	const state = f.networkWrite;
	assert.equal(options.maxBuffer, 12 * 1024 * 1024);
	assert.equal(args.at(-1), "json");
	const request = JSON.parse(
		fs.readFileSync(args[args.indexOf("--patch-file") + 1]),
	);
	const target = JSON.parse(fs.readFileSync(local.secretFile));
	const { uid, resourceVersion } = target.metadata;
	assert.deepEqual(request.metadata, { uid, resourceVersion });
	assert.deepEqual(Object.keys(request.data).sort(), [
		"binding.json",
		"inputs.gz",
		firstNetworkKey,
	]);
	assert.equal(request.data[firstNetworkKey], state.seal);
	const binding = JSON.parse(
		Buffer.from(request.data["binding.json"], "base64"),
	);
	assert.deepEqual(binding.sourceIdentity, {
		uid: state.uid,
		resourceVersion: state.rv1,
	});
	assert.equal(binding.networkEvidenceId, 990);
	assert.equal(
		binding.firstReceipt.split("\n")[0],
		"P3-First-Submit-Receipt-v2",
	);
	assert.equal(++state.count, 1);
	Object.assign(target.data, request.data);
	target.metadata.resourceVersion = String(Number(resourceVersion) + 1);
	const reply = JSON.stringify(target);
	fs.writeFileSync(local.secretFile, reply);
	if (state.lose) throw Error("lost");
	return Buffer.from(reply);
}

// The transport for the real enforcement CLI can answer only the synthetic
// cluster's named reads. No kubeconfig, live CLI or network is used.
function syntheticGateReads() {
	const original = child.execFileSync;
	const { now, objects, nodes, namespace } = JSON.parse(
		fs.readFileSync(process.env.P3_OBSERVATIONS),
	);
	Date.now = () => now;
	child.execFileSync = (bin, args, options) => {
		if (
			bin === process.execPath &&
			["--permission", "--check"].includes(args[0])
		)
			return original(bin, args, options);
		if (bin === "helm") {
			assert.equal(args[0], "template");
			assert.equal(args[2], process.env.P3_SYNTHETIC_CHART);
			return original(bin, args, options);
		}
		assert.equal(bin, "kubectl");
		assert.deepEqual(args.slice(0, 4), [
			"--request-timeout=20s",
			"--namespace",
			namespace,
			"get",
		]);
		const [, , , , kind, name] = args;
		if (kind === "nodes") return JSON.stringify({ items: nodes });
		if (
			[
				"statefulsets,deployments,jobs",
				"pods,deployments,replicasets",
				"pods,statefulsets",
			].includes(kind)
		)
			return '{"items":[]}';
		const obj = objects[kind + "/" + name];
		if (obj) return JSON.stringify(obj);
		assert(args.includes("--ignore-not-found"), kind);
		return "";
	};
	syncBuiltinESMExports();
}

async function renewedHelmGates(t, batch, complete, laneRoot, received) {
	const { applyPreviewHelm } = await import(
		"../deploy/ack/preview-helm-write.ts"
	);
	const { renderPreviewChart } = await import("../deploy/ack/preview-chart.ts");
	const { runPreviewNetworkPolicy } = await import(
		"../deploy/ack/preview-networkpolicy.ts"
	);
	const { networkPolicyEnvironment, writeRelease } = await import(
		"../deploy/ack/preview-deploy.ts"
	);
	const { candidateReleaseManifests } = await import(
		"./support/preview-candidate-archive.mjs"
	);
	const { f, local, x } = batch;
	const work = fs.mkdtempSync(join(local.dir, "render-"));
	const world = cluster();
	world.nodes.push(
		virtualNode("virtual-kubelet-cn-hangzhou-k", 3),
		virtualNode("virtual-kubelet-cn-hangzhou-l", 4),
	);
	const { objects, kubectl, meta } = liveCluster(
		complete,
		world,
		"51381248649/1",
	);
	meta.labels["agent-infra.agora.io/preview-status"] = "ready";
	meta.finalizers = [];
	const { namespace, namespaceUid } = complete;
	const window = received.initialWindow;
	const env = {
		...batch.env,
		...networkPolicyEnvironment(laneRoot, "p3", window),
		GITHUB_WORKSPACE: f.graph.source,
		AGENT_INFRA_RELEASE_FILE: join(work, "release.json"),
		AGENT_INFRA_CHART_DIR: join(process.cwd(), "deploy/ack/chart"),
		AGENT_INFRA_KUBECONFIG: join(work, "fixture"),
	};
	const source = JSON.parse(fs.readFileSync(x.output)).source;
	assert.equal(source.sha, f.record.sourceSha);
	const images = JSON.parse(
		Buffer.from(complete.files["environments/p3/lane.json"], "base64"),
	).images;
	const manifests = candidateReleaseManifests(source.sha, {
		codex: undefined,
		claude: undefined,
		opencode: undefined,
		pi: undefined,
	});
	writeRelease(
		env.AGENT_INFRA_RELEASE_FILE,
		Buffer.from(JSON.stringify({ source, manifests })).toString("base64"),
		x.inputs.branch,
		source.sha,
		images,
		"p3",
	);
	fs.writeFileSync(env.AGENT_INFRA_KUBECONFIG, "{}", {
		mode: 0o600,
		flag: "wx",
	});
	const evidence = join(laneRoot, ".secrets/p3/p3-first-network-v1.json");
	const raw = fs.readFileSync(evidence);
	assert.deepEqual(JSON.parse(raw), f.networkWrite.value);
	const observations = join(work, "observations.json");
	objects["namespace/kube-system"] = {
		metadata: { name: "kube-system", uid: f.clusterUid },
	};
	fs.writeFileSync(
		observations,
		JSON.stringify({ objects, nodes: world.nodes, namespace, now: Date.now() }),
	);
	const init = [
		'import assert from "node:assert/strict";import child from "node:child_process";',
		'import fs from "node:fs";import {syncBuiltinESMExports} from "node:module";',
		"(" + syntheticGateReads.toString() + ")()",
	].join("\n");
	const checks = [];
	const renders = [];
	const passed = [];
	const stop = new Error("both gates checked before mutation");
	f.gate = (execute, [script, ...flags], options) => {
		const actual = join(
			process.cwd(),
			"deploy/ack/networkpolicy-enforcement.mjs",
		);
		assert.deepEqual(fs.readFileSync(script), fs.readFileSync(actual));
		assert.equal(options.env.ACK_NETWORKPOLICY_EVIDENCE_FILE, evidence);
		assert.deepEqual(fs.readFileSync(evidence), raw);
		assert.equal(options.env.ACK_RENDERED_MANIFEST_FILE, renders.at(-1).path);
		assert.deepEqual(flags, checks.length % 2 === 0 ? ["--acs-rollout"] : []);
		try {
			const out = execute(
				process.execPath,
				[
					"--import",
					"data:text/javascript," + encodeURIComponent(init),
					actual,
					...flags,
				],
				{
					...options,
					env: {
						...options.env,
						P3_OBSERVATIONS: observations,
						P3_SYNTHETIC_CHART: env.AGENT_INFRA_CHART_DIR,
						PATH: process.env.PATH,
						TMPDIR: work,
					},
				},
			);
			const result = JSON.parse(out.trim().split("\n").at(-1));
			if (!flags.length) assert.deepEqual(result.requiredComputes, ["eci"]);
			checks.push(result.status);
			return out;
		} catch (error) {
			t.diagnostic(
				"network gate " +
					checks.length +
					" " +
					(error.stderr ?? error.message).toString().slice(0, 280),
			);
			throw error;
		}
	};
	const input = {
		env,
		work,
		namespaceUid,
		log: join(work, "gates.log"),
		slot: { id: "p3", laneRoot, kubeconfig: env.AGENT_INFRA_KUBECONFIG },
		approved: { ingressClassName: "fixture-nginx", skillHubEnabled: false },
		initialWindow: window,
		initialConfigurationSha256: received.configuration,
		kube(args) {
			if (args[0] === "version")
				return '{"serverVersion":{"gitVersion":"v1.36.0"}}';
			if (args[0] === "get") {
				if (args[1] === "secret" && args.includes("--ignore-not-found"))
					return "";
				if (args[1] === "ingress") return '{"items":[]}';
				if (args[1] === "validatingadmissionpolicy") return "";
				if (args[1] === "namespace")
					return args[2] === "kube-system" ? f.clusterUid : kubectl(args);
			}
			assert.deepEqual(args.slice(0, 2), ["--namespace", namespace]);
			return kubectl(args.slice(2));
		},
		helm(args) {
			if (args[0] === "list") return "";
			assert(["lint", "template"].includes(args[0]));
			return child.execFileSync("helm", args, {
				encoding: "utf8",
				stdio: "pipe",
			});
		},
		useMaterialWindow(current) {
			assert.equal(current.reviewId, window.reviewId);
			assert.equal(current.deadline, window.deadline);
			passed.push(renders.at(-1).pending);
			t.diagnostic(
				(passed.at(-1) ? "pending" : "final") +
					" initial and generic Helm gates passed",
			);
			if (passed.length === 2) throw stop;
		},
	};
	await assert.rejects(
		applyPreviewHelm(input, {
			verifyPreviewPlatformAccess: () => true,
			previewClusterInventory: () => ({ objects: [] }),
			previewSingleAgentRelease: () => undefined,
			bootstrapPreviewRegistryPull: () => {},
			verifyRenderedPreviewRegistry: () => {},
			verifyPreviewPullImages: () => {},
			async renderPreviewChart(args) {
				const candidate = await renderPreviewChart(args);
				assert.equal(
					candidate.manifest,
					fs.readFileSync(candidate.manifestPath, "utf8"),
				);
				renders.push({
					pending: args.options.pending,
					path: candidate.manifestPath,
				});
				return candidate;
			},
			runPreviewNetworkPolicy(args) {
				assert.equal(args.externalAgentAdmission, true);
				runPreviewNetworkPolicy(args);
			},
			measurePreviewTemplatePreflight(args) {
				assert.equal(args.initialRelay.reviewId, window.reviewId);
				fs.writeFileSync(
					join(
						laneRoot,
						".secrets/p3/config/worker/execution-capacity-profiles.json",
					),
					"{}",
					{ mode: 0o600 },
				);
			},
		}),
		(e) => {
			if (e !== stop) throw e;
			return true;
		},
	);
	assert.deepEqual(passed, [true, false]);
	assert.deepEqual(checks, ["skipped", "passed", "skipped", "passed"]);
	assert.deepEqual(fs.readFileSync(evidence), raw);
	assert.notEqual(renders[0].path, renders[1].path);
	const policy = await import("../deploy/ack/networkpolicy-enforcement.mjs");
	for (const { path, pending } of renders) {
		const renderedManifest = fs.readFileSync(path, "utf8");
		const platformSessionAdmission = policy.readPlatformSessionAdmissionV1(
			renderedManifest,
			namespace,
			kubectl,
		);
		const agent = policy.readPlatformAgentAdmissionV1(
			renderedManifest,
			namespace,
			kubectl,
			"p3",
		);
		const rendered = policy.renderedWorkloadPlacementV1(
			renderedManifest,
			namespace,
			platformSessionAdmission,
		);
		const observed = policy.collectNetworkPolicyObservedV1(
			namespace,
			kubectl,
			rendered,
		);
		const derived = await policy.deriveNetworkPolicyDeploymentConfigV1({
			renderedManifest,
			namespace,
			platformSessionAdmission,
		});
		const actual = {
			renderedManifest,
			platformSessionAdmission,
			platformAgentAdmissionSha256: agent.installationSha256,
			evidence: JSON.parse(raw),
			observed,
			deploymentConfig: derived.config,
			workerConfigurationSha256: derived.workerConfigurationSha256,
		};
		const verify = (input) => policy.validateNetworkPolicyEnforcementV1(input);
		assert.equal(verify(actual).status, "passed");
		assert.equal(actual.evidence.nodes.length, 4);
		const probes = actual.evidence.probes;
		assert.equal(probes.length, 4);
		assert.equal(new Set(probes.map((p) => p.destination.nodeName)).size, 4);
		for (const [drift, code] of [
			[
				(v) => (v.platformAgentAdmissionSha256 = "0".repeat(64)),
				"AGENT_ADMISSION_UNPROVEN",
			],
			[
				(v) => (v.observed.namespace.uid = f.clusterUid),
				"EVIDENCE_SCOPE_MISMATCH",
			],
			[
				(v) =>
					(v.observed.nodes.find(
						(n) => n.metadata.name === v.evidence.nodes[3].name,
					).metadata.uid = namespaceUid),
				"CANDIDATE_NODE_DRIFT",
			],
			[
				(v) =>
					(v.evidence.probes[0].policy.instantiatedSha256 = "0".repeat(64)),
				"PROBE_POLICY_MISMATCH",
			],
			// A destination alone contradicts its retained runtime. To exercise
			// coverage, move both names together and preserve every distinct UID.
			[
				(v) =>
					(v.evidence.probes[0].destination.nodeName = "other-virtual-node"),
				"EVIDENCE_INVALID",
			],
			[
				(v) => {
					const [probe, other] = v.evidence.probes;
					probe.destination.nodeName = probe.runtime.target.nodeName =
						other.destination.nodeName;
				},
				"CANDIDATE_NODE_UNPROBED",
			],
			[
				(v) =>
					(v.observed.nodes.find(
						(n) => n.metadata.name === v.evidence.nodes[0].name,
					).spec.taints = []),
				"CANDIDATE_NODE_UNPROVEN",
			],
			[
				(v) =>
					(v.evidence.probes[0].policy.podLabels.target[
						"agent-infra.agora.io/agent"
					] = "forbidden"),
				"PROBE_LABELS_FORBIDDEN",
			],
		]) {
			const bad = structuredClone(actual);
			drift(bad);
			assert.throws(() => verify(bad), { code });
		}
		// A Service selects the real Worker plus an otherwise allowed probe.
		// Keep the Worker and probe labels identical in the control.
		const worker = rendered.documents.find(
			(doc) =>
				doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
		);
		worker.spec.template.metadata.labels["np/service"] = "worker";
		const shared = structuredClone(actual);
		shared.evidence.probes[0].policy.podLabels.target["np/service"] = "worker";
		shared.renderedManifest = rendered.documents
			.map((doc) => JSON.stringify(doc))
			.join("\n---\n");
		assert.equal(verify(shared).status, "passed");
		shared.renderedManifest +=
			"\n---\n" +
			JSON.stringify({
				apiVersion: "v1",
				kind: "Service",
				metadata: { name: "fixture-overlap", namespace },
				spec: { selector: { "np/service": "worker" }, ports: [{ port: 80 }] },
			});
		assert.throws(() => verify(shared), { code: "PROBE_LABELS_FORBIDDEN" });
		t.diagnostic(
			(pending ? "pending" : "final") +
				" candidate drift, complete node coverage and overlapping Service checks passed",
		);
	}
}

function independentReceiptReads(
	batch,
	lane,
	configuration,
	receiptIdentity,
	renewed,
) {
	const { x, env, f, local } = batch;
	const evidence = renewed ? "p3-first-network-v1.json" : "evidence.json";
	const native = Object.fromEntries(
		[
			"GITHUB_RUN_ID",
			"GITHUB_RUN_ATTEMPT",
			"GITHUB_ACTOR_ID",
			"GITHUB_EVENT_NAME",
			"GITHUB_REPOSITORY",
			"GITHUB_REF",
			"GITHUB_REF_PROTECTED",
			"GITHUB_SHA",
			"GITHUB_WORKFLOW_REF",
			"GITHUB_EVENT_PATH",
			"PREVIEW_PRIVATE_SHA",
			"PREVIEW_CONFIGURATION_VERSION",
		].map((name) => [name, env[name]]),
	);
	const options = {
		execution: x.env.GITHUB_SHA,
		namespaceUid: f.namespaceUid,
		installationId: f.installationId,
		clusterUid: f.clusterUid,
		materialVersion: f.record.materialVersion,
		configurationVersion: f.record.configurationVersion,
	};
	for (const action of ["pending", "model", "final"]) {
		const work = fs.mkdtempSync(join(local.dir, "review-"));
		const payload = {
			pin: receiptPublicPin(),
			network: networkTestPin(),
			options,
			configuration,
			root: lane,
			work,
			action,
			reject: true,
			env: {
				...native,
				AGENT_INFRA_P3_RECEIPT_IDENTITY: receiptIdentity,
				AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE: join(
					lane,
					".secrets/p3",
					evidence,
				),
			},
		};
		const result = child.spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				'import fs from "node:fs";import {receiptChild} from "./tests/support/p3-reviewed-scope.mjs"; console.log(await receiptChild(JSON.parse(fs.readFileSync(0,"utf8"))));',
			],
			{
				input: JSON.stringify(payload),
				env: {
					PATH: process.env.PATH,
					GIT_ALLOW_PROTOCOL: "",
					TMPDIR: local.dir,
				},
				encoding: "utf8",
				timeout: 30000,
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, action + "\n");
	}
}

function publisherBatch(t, lost, scope = reviewedP3Fixture) {
	const x = p3Release(t);
	const local = publisher(t, "p3", "deploy");
	const commit = local.commit();
	const source = JSON.parse(fs.readFileSync(local.sourceFile));
	const { package: previous } = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	);
	const f = scope({
		namespaceUid: fixtureNamespaceUid,
		installationId: previous.installationId,
		clusterUid: fixtureClusterUid,
		materialVersion: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
		configurationVersion: "44444444-4444-4444-8444-444444444444",
	});
	const env = {
		...local.env,
		GITHUB_RUN_ATTEMPT: "1",
		GITHUB_RUN_ID: parent,
		GITHUB_SHA: f.executorSha,
		PREVIEW_PRIVATE_SHA: commit,
		PREVIEW_CONFIGURATION_VERSION: f.record.configurationVersion,
	};
	fs.writeFileSync(local.event, JSON.stringify({ inputs: x.inputs }));
	// An existing two-file protected target, not another prepare-namespace.
	const target = JSON.parse(fs.readFileSync(local.secretFile));
	const names = [
		"environments/p3/lane.json",
		".secrets/p3/material/installation.json",
	];
	const bytes = gzipSync(
		JSON.stringify(
			Object.fromEntries(names.map((name) => [name, previous.files[name]])),
		),
	);
	target.metadata.uid = "target-uid";
	target.data = {
		"inputs.gz": bytes.toString("base64"),
		"binding.json": Buffer.from(
			JSON.stringify({
				run: String(f.record.prepared.run),
				attempt: "1",
				slot: "p3",
				commit,
				sha256: packageSha256(bytes),
				configurationVersion: previous.version,
			}),
		).toString("base64"),
	};
	fs.writeFileSync(local.secretFile, JSON.stringify(target));
	// Each changed review needs its own matching Git graph so the private
	// package comparison, rather than an unrelated missing object, rejects it.
	const execute = child.execFileSync;
	let checkout = probeCheckout(t, f);
	// The probe uses the same immutable Git graph for all 27 processes.
	// Reuse each real command result on that graph only. Every guard,
	// current decision, main lookup and private read still runs in full.
	const commands = new Map();
	protectedTree(t, f, local, lost, (args, options) => {
		if (!f.previous) return checkout(args, options);
		const key = JSON.stringify([args, options.encoding]);
		if (!commands.has(key)) commands.set(key, checkout(args, options));
		const answer = commands.get(key);
		return typeof answer === "string" ? answer : Buffer.from(answer);
	});
	function selectReview(review) {
		commands.clear();
		Object.assign(f, review);
		if (f.submission) {
			const graph = historyFixture(fs.realpathSync(local.dir), f, {
				standalone: true,
			});
			checkout = graph.run;
			if (f.withGate) f.graph = graph;
		} else checkout = probeCheckout(t, f, "complete", execute);
	}
	return { x, f, local, env, previous, selectReview };
}

function probeRoutes(f) {
	return [
		`commits/${f.executorSha}/pulls?per_page=2`,
		`commits/${f.reviewedHead}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`,
		"branches/main",
	];
}

function assertPublicRound(f, start) {
	const routes = [...f.responses.keys()].filter(
		(route) => route !== "branches/main",
	);
	assert.equal(routes.length, 7);
	assert.deepEqual(f.reads.slice(start), [...routes, "branches/main"]);
}

function assertArchiveRound(f, start, supplies) {
	assert.deepEqual(f.reads.slice(start), probeRoutes(f));
	assert.deepEqual(
		f.supplies.slice(supplies).map((item) => item.reads),
		[start + 1],
	);
}

// These direct calls model the local publisher, even on an Actions host.
function localProbeTree(t, f, mode) {
	const inherited = process.env;
	t.after(() => {
		process.env = inherited;
	});
	process.env = { PATH: inherited.PATH };
	protectedTree(t, f, undefined, undefined, probeCheckout(t, f, mode));
}

test("probe commands reconstruct both additions and the reviewed diff without reusing a live check", (t) => {
	const f = reviewedP3Fixture();
	f.left = () => 59;
	localProbeTree(t, f);
	for (const key of [
		"GITHUB_ACTIONS",
		"GITHUB_WORKFLOW_REF",
		"KUBERNETES_SERVICE_HOST",
	]) {
		process.env[key] = "fixture";
		assert.throws(() => currentP3Scope(f.executorSha, "probe"), invalid);
		delete process.env[key];
	}
	assert.equal(f.identities, 0);
	assert.deepEqual(f.reads, []);
	const reads = probeRoutes(f);
	for (const action of ["probe", "retire-deny", "retire-recovery", "seal"]) {
		const original = readReviewedP3Scope(f.get, f.executorSha, action, f.now);
		const start = f.reads.length;
		const current = currentP3Scope(f.executorSha, action);
		assert.deepEqual(current, original);
		assert.deepEqual(f.reads.slice(start), reads);
		if (action === "probe") {
			checkProbeBudget(current, 8);
			checkProbeBudget(current, 14);
			assert.throws(() => checkProbeBudget(current, 20), invalid);
			assert.throws(() => checkProbeBudget(original, 8), invalid);
		}
	}
	for (const route of reads) {
		const response = f.responses.get(route);
		f.responses.delete(route);
		const before = f.reads.length;
		assert.throws(() => currentP3Scope(f.executorSha, "probe"), invalid);
		assert.deepEqual(
			f.reads.slice(before),
			reads.slice(0, reads.indexOf(route) + 1),
		);
		f.responses.set(route, response);
	}
});

test("probe render uses isolated Git even for the original chart and refuses a short or unknown read budget", async (t) => {
	const f = reviewedP3Fixture();
	const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-chart-")));
	const original = process.env;
	const previous = original.HOME;
	t.after(() => {
		process.env = original;
		process.env.HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});
	const inbox = join(home, ".local/state/agent-infra/private/inbox");
	const dir = join(home, "output");
	for (const path of [inbox, dir])
		fs.mkdirSync(path, { recursive: true, mode: 0o700 });
	f.draft = join(inbox, "draft.json");
	f.draftReads = 0;
	fs.writeFileSync(f.draft, "invalid draft", { mode: 0o600 });
	original.HOME = home;
	process.env = {
		PATH: original.PATH,
		HOME: home,
		ACK_NAMESPACE: "agent-infra-preview-p3",
		ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
		ACK_P3_INITIAL_PACKAGE: f.draft,
		ACK_P3_EXECUTOR_SHA: f.executorSha,
		ACK_CLUSTER_ID: "fixture",
		NP_PROBE_IMAGE: "example.invalid/probe@sha256:" + "1".repeat(64),
	};
	protectedTree(t, f, undefined, undefined, probeCheckout(t, f));
	const kube = t.mock.fn();
	for (const [remaining, reads, drafts] of [
		[1, 1, 0],
		[Number.NaN, 1, 0],
		[5000, 1, 0],
		[33, 3, 0], // 31 left at main, below the one-node suffix.
		[57, 3, 1],
	]) {
		f.left = (route) => (route === "user" ? 60 : remaining);
		const start = f.reads.length;
		await assert.rejects(
			probe(["render", "--dir", dir, "--run-id", "init123"], { kubectl: kube }),
			/PREVIEW_INITIAL_NETWORK_INVALID/,
		);
		assert.equal(f.reads.length - start, reads);
		assert.equal(f.draftReads, drafts);
		assert.deepEqual(fs.readdirSync(dir), []);
		assert.equal(kube.mock.callCount(), 0);
	}
});

// A single decreasing allowance, including the installer's earlier scope
// read only. Never supply a node item or a successful intake to the probe.
function countedProbe(t, count, available) {
	const { f, local, previous } = publisherBatch(t);
	const root = fs.realpathSync(local.dir);
	const dir = join(root, "probe");
	const inbox = join(root, ".local/state/agent-infra/private/inbox");
	for (const path of [dir, inbox])
		fs.mkdirSync(path, { mode: 0o700, recursive: true });
	const world = cluster();
	if (count === 1) world.nodes.splice(1, 1);
	for (let index = 3; index <= count; index++)
		world.nodes.push(virtualNode("virtual-kubelet-extra-" + index, index));
	const value = ordinary(
		{ ...previous, version: f.record.configurationVersion },
		f.namespaceUid,
	);
	const { kubectl } = liveCluster(value, world, "51381248649/1");
	const draft = join(inbox, "draft.json");
	fs.writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
	const original = process.env;
	const home = original.HOME;
	process.env.HOME = root;
	process.env = {
		PATH: original.PATH,
		HOME: root,
		ACK_P3_INITIAL_PACKAGE: draft,
		ACK_P3_DRAFT_SHA256: packageSha256(fs.readFileSync(draft)),
		ACK_P3_EXECUTOR_SHA: f.executorSha,
		ACK_NAMESPACE: value.namespace,
		ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
		ACK_CLUSTER_ID: "fixture",
		NP_PROBE_IMAGE: initialImage,
		NP_PROBE_PULL_SECRET: "registry-reader",
	};
	t.after(() => {
		process.env = original;
		process.env.HOME = home;
	});
	const io = {
		kubectl,
		exec: world.exec,
		sleep: async () => {},
		readChart: () => join(import.meta.dirname, "../deploy/ack/chart"),
	};
	f.left = () => available - f.reads.length - f.identities;
	const run = (cmd, ...args) => probe([cmd, "--dir", dir, ...args], io);
	const samples = () =>
		world.state.calls.filter(([verb]) => verb === "exec").length;
	const commands = (index) => {
		const args = ["--node", String(index), "--step"];
		const { names } = JSON.parse(fs.readFileSync(join(dir, "run.json"))).nodes[
			index
		];
		const apply = (name) =>
			world.apply(
				parse(
					fs.readFileSync(
						join(dir, "manifests/n" + index, name + ".yaml"),
						"utf8",
					),
				),
			);
		for (const name of [
			"target.deployment",
			"source-worker.pod",
			"source-other.pod",
			"policy-original",
		])
			apply(name);
		initialStatus(world, names, value.namespace);
		return {
			apply,
			names,
			step(name) {
				t.mock.timers.tick(1000);
				return run("probe", ...args, name);
			},
			retire: (name) => run("retire-policy", ...args, name),
		};
	};
	return {
		f,
		world,
		dir,
		run,
		io,
		samples,
		commands,
		output: join(inbox, "ordinary.json"),
	};
}

test("probe budget cannot assume four nodes at intake but must cover at least one", (t) => {
	const { f, dir, world } = countedProbe(t, 1, 44);
	assert.throws(() => currentP3Scope(f.executorSha, "acquire"), invalid);
	assert.equal(f.identities, 1);
	assert.deepEqual(f.reads, []);
	assert.deepEqual(fs.readdirSync(dir), []);
	assert.deepEqual(world.state.calls, []);
});

for (const nodes of [1, 4]) {
	test(`probe budget reaches seal on exactly enough reads for ${nodes} nodes`, async (t) => {
		const calls = 3 + 6 * nodes;
		const available = 9 + 4 * calls;
		const { f, run, world, commands, samples, output } = countedProbe(
			t,
			nodes,
			available,
		);
		currentP3Scope(f.executorSha, "acquire");
		assertPublicRound(f, 0);
		const rendered = await run("render", "--run-id", "init123");
		assert.equal(rendered.nodes.length, nodes);
		for (const { index } of rendered.nodes) {
			const { step, retire, apply } = commands(index);
			await step("allow");
			await step("nonWorker");
			assert.equal((await retire("deny")).status, "absent");
			apply("policy-deny");
			await step("deny");
			assert.equal((await retire("recovery")).status, "absent");
			apply("policy-original");
			await step("recovery");
			assert.equal(samples(), 8 * (index + 1));
			assert.equal(f.identities, 2 + 6 * (index + 1));
		}
		const assembled = await run("assemble");
		assert.equal(assembled.gate, "passed");
		const prior = f.reads.length + f.identities;
		const cleaned = await run("cleanup");
		assert.equal(cleaned.deleted.length, 4 * nodes);
		assert.equal(world.state.deletes.length, 6 * nodes);
		assert.equal(world.objects.size, 0);
		assert.equal(f.reads.length + f.identities, prior);
		const sealed = await run(
			"seal",
			"--out",
			output,
			"--evidence-sha256",
			assembled.evidenceSha256,
		);
		assert.equal(sealed.status, "sealed");
		assert.equal(sealed.fieldAcceptanceSigned, false);
		assert.equal(f.identities, calls + 1);
		assert.equal(f.reads.length, 8 + 3 * calls);
		assert.equal(f.reads.length + f.identities, available);
		for (let i = 8; i < f.reads.length; i += 3)
			assert.deepEqual(f.reads.slice(i, i + 3), probeRoutes(f));
		t.diagnostic(
			JSON.stringify({
				nodes,
				available,
				source: f.reads.length,
				identities: f.identities,
				callerChecks: f.guards,
				samples: samples(),
				retirements: 2 * nodes,
				cleanup: cleaned.deleted.length,
				sealed: sealed.status,
			}),
		);
	});
}

for (const nodes of [3, 4]) {
	test(`probe budget stops ${nodes} nodes after placement with no plan or sampling`, async (t) => {
		const { f, world, dir, run } = countedProbe(
			t,
			nodes,
			9 + 4 * (3 + 6 * nodes) - 1,
		);
		currentP3Scope(f.executorSha, "acquire");
		assertPublicRound(f, 0);
		const error = await run("render", "--run-id", "init123").catch((e) => e);
		const calls = world.state.calls;
		t.diagnostic(
			JSON.stringify({
				nodes,
				reads: f.reads.length,
				identities: f.identities,
				placement: calls.filter(([, kind]) => kind === "nodes").length,
				sends: calls.filter(([verb]) => verb !== "get").length,
				files: fs.readdirSync(dir).length,
				code: error.code,
				reason: error.message,
			}),
		);
		assert.deepEqual(f.reads.slice(8), probeRoutes(f));
		assert.equal(f.identities, 2);
		assert(calls.some(([, kind]) => kind === "nodes"));
		assert(calls.every(([verb]) => verb === "get"));
		assert.deepEqual(fs.readdirSync(dir), []);
		assert.match(error.message, invalid);
		assert.equal(error.code, "PREVIEW_P3_SCOPE_UNVERIFIED");
		assert(error instanceof NetworkPolicyProbeError);
	});
}

test("probe budget rechecks live facts after the first node and denies a concurrent one-read drop", async (t) => {
	const { f, dir, run, world, commands, samples } = countedProbe(t, 2, 5000);
	currentP3Scope(f.executorSha, "acquire");
	await run("render", "--run-id", "init123");
	const first = commands(0);
	await first.step("allow");
	await first.step("nonWorker");
	await first.retire("deny");
	first.apply("policy-deny");
	await first.step("deny");
	await first.retire("recovery");
	first.apply("policy-original");
	await first.step("recovery");
	assert.equal(f.identities + f.reads.length, 37);
	const before = fs.readFileSync(join(dir, "results/n0.json"));
	const second = commands(1);
	const [, gate, branch] = probeRoutes(f);
	const reject = async (error) => {
		await assert.rejects(second.step("allow"), error);
		assert.equal(samples(), 8);
		assert.equal(world.state.deletes.length, 2);
		assert.deepEqual(fs.readFileSync(join(dir, "results/n0.json")), before);
		assert(!fs.existsSync(join(dir, "results/n1.json")));
	};
	const original = f.get;
	for (const [route, mutation, error, reads] of [
		[
			gate,
			() => {
				throw Error("disconnected");
			},
			/PREVIEW_INITIAL_NETWORK_INVALID/,
			2,
		],
		[gate, (row) => row.check_runs[0].id++, /INPUTS_CHANGED_SINCE_RENDER/, 3],
		[
			branch,
			(row) => {
				row.commit.sha = f.reviewedHead;
			},
			/PREVIEW_INITIAL_NETWORK_INVALID/,
			3,
		],
		[
			branch,
			(row) => {
				row.protected = false;
			},
			/PREVIEW_INITIAL_NETWORK_INVALID/,
			3,
		],
	]) {
		f.get = (path) => {
			const result = original(path);
			if (path === route) mutation(result);
			return result;
		};
		const start = f.reads.length;
		await reject(error);
		assert.deepEqual(f.reads.slice(start), probeRoutes(f).slice(0, reads));
	}
	f.get = original;
	// The current action and seven successors need 32. After the last
	// response 28 must remain, even if 31 remained after the first.
	f.left = (route) => (route === branch ? 27 : 31);
	await reject(invalid);
	const spent = f.identities + f.reads.length;
	const cleaned = await run("cleanup");
	assert.equal(cleaned.deleted.length, 8);
	assert.equal(f.identities + f.reads.length, spent);
});

test("probe budget retains an accepted retirement on lost response and never retries it", async (t) => {
	const { f, run, dir, commands, io, world, samples } = countedProbe(
		t,
		1,
		5000,
	);
	await run("render", "--run-id", "init123");
	const first = commands(0);
	await first.step("allow");
	await first.step("nonWorker");
	let accepted = false;
	let reads = 0;
	const kube = io.kubectl;
	io.kubectl = (args, body) => {
		if (accepted && args[0] === "get" && args[2] === first.names.original)
			reads++;
		return kube(args, body);
	};
	world.state.afterAccept = () => {
		accepted = true;
		throw Error("lost response");
	};
	await assert.rejects(first.retire("deny"), /PROBE_DELETE_UNCONFIRMED/);
	assert.equal(reads, 1);
	const intent = join(dir, "delete-" + first.names.original + ".json");
	const record = fs.readFileSync(intent);
	assert.deepEqual(
		JSON.parse(record).preconditions,
		JSON.parse(world.state.deletes[0].body).preconditions,
	);
	delete world.state.afterAccept;
	f.guard = () => {
		throw Error("withdrawn");
	};
	await assert.rejects(first.retire("deny"), /PREVIEW_INITIAL_NETWORK_INVALID/);
	assert.deepEqual(fs.readFileSync(intent), record);
	assert.equal(world.state.deletes.length, 1);
	assert.equal(samples(), 4);
	const spent = f.identities + f.reads.length;
	await run("cleanup");
	assert.equal(world.state.deletes.length, 4);
	assert.equal(f.identities + f.reads.length, spent);
});

test("probe budget rechecks the task after admission and before sending another sample", async (t) => {
	const { f, run, commands, samples, world } = countedProbe(t, 1, 5000);
	await run("render", "--run-id", "init123");
	const first = commands(0);
	await first.step("allow");
	f.guard = () => (samples() > 1 ? "0".repeat(64) : undefined);
	await assert.rejects(first.step("nonWorker"), invalid);
	assert.equal(samples(), 2);
	assert.equal(world.state.deletes.length, 0);
	const spent = f.identities + f.reads.length;
	await run("cleanup");
	assert.equal(world.state.deletes.length, 4);
	assert.equal(f.identities + f.reads.length, spent);
});

test("probe render reserves all subsequent two-node checks before writing a plan", async (t) => {
	const { f, local, env, previous } = publisherBatch(t);
	f.left = (route) => (route === "branches/main" ? 55 : 59);
	await assert.rejects(
		measureInitialPackage(
			t,
			local.dir,
			env,
			{
				...previous,
				namespaceUid: f.namespaceUid,
				version: f.record.configurationVersion,
			},
			"51381248649/1",
		),
		invalid,
	);
	assert.deepEqual(fs.readdirSync(join(local.dir, "probe")), []);
	assert.equal(f.reads.at(-1), "branches/main");
});

for (const mode of [
	"recreated",
	"old changed",
	"missing history",
	"missing original blob",
	"shallow",
	"missing head",
	"wrong object type",
	"wrong base",
	"unknown base",
	"wrong ancestor",
	"two parents",
	"replace",
	"graft",
	"untracked",
	"wrong reviewed blob",
	"extra reviewed file",
	"extra merged file",
]) {
	test(
		"probe must reject local evidence before opening the draft: " + mode,
		(t) => {
			const f = reviewedP3Fixture();
			localProbeTree(t, f, mode);
			assert.throws(() => currentP3Scope(f.executorSha, "probe"), invalid);
			const live = [
				"missing head",
				"wrong object type",
				"wrong base",
				"unknown base",
				"wrong ancestor",
				"wrong reviewed blob",
				"extra reviewed file",
			];
			assert.deepEqual(
				f.reads,
				probeRoutes(f).slice(0, live.includes(mode) ? 1 : 0),
			);
		},
	);
}

// Branch from the real pre-delete state, before the production one-shot
// intent exists. No synthetic retirement or replacement receipt is supplied.
function captureSwitches(t, local) {
	const snapshots = [];
	const root = fs.realpathSync(local.dir);
	const dir = join(root, "probe");
	const write = fs.writeFileSync;
	const capture = t.mock.method(fs, "writeFileSync", (file, data, options) => {
		if (
			typeof file === "string" &&
			file.startsWith(dir + "/delete-") &&
			snapshots.length < 2
		) {
			const copy = join(root, "switch-" + snapshots.length);
			// cpSync can create the destination with the process umask.
			fs.mkdirSync(copy, { mode: 0o700 });
			fs.cpSync(dir, copy, { recursive: true });
			// measureInitialPackage has installed only the synthetic probe environment.
			const environment = Object.fromEntries(
				Object.entries(process.env).filter(([key]) =>
					/^(ACK_|NP_PROBE_|HOME$|PATH$)/u.test(key),
				),
			);
			snapshots.push({ copy, environment, ...JSON.parse(data) });
		}
		return write(file, data, options);
	});
	syncBuiltinESMExports();
	return () => {
		capture.mock.restore();
		syncBuiltinESMExports();
		assert.equal(snapshots.length, 2);
		return snapshots;
	};
}

async function checkSwitch(t, f, { world, chart, kubectl }, snapshot, step) {
	const { copy, path, preconditions, environment } = snapshot;
	const file = step === "deny" ? "policy-original.yaml" : "policy-deny.yaml";
	const policy = parse(
		fs.readFileSync(join(copy, "manifests/n0", file), "utf8"),
	);
	const name = policy.metadata.name;
	assert(path.endsWith("/networkpolicies/" + name));
	policy.metadata.uid = preconditions.uid;
	const key = "networkpolicy/" + name;
	const { deadline } = readReviewedP3Scope(
		f.get,
		f.executorSha,
		"retire-" + step,
		f.now,
	);
	const previous = process.env;
	const home = previous.HOME;
	const now = Date.now();
	try {
		previous.HOME = environment.HOME;
		process.env = environment;
		for (const outcome of ["short-budget", "at-deadline", "response-lost"]) {
			const dir = copy + "-" + outcome;
			fs.mkdirSync(dir, { mode: 0o700 });
			fs.cpSync(copy, dir, { recursive: true });
			world.objects.set(key, structuredClone(policy));
			const sent = world.state.deletes.length;
			const intent = join(dir, "delete-" + name + ".json");
			let at = now;
			const clock = t.mock.method(Date, "now", () => at);
			const io = {
				readChart: () => chart,
				kubectl(args, input) {
					const raw = kubectl(args, input);
					if (
						args[1] === "networkpolicy" &&
						args[2] === name &&
						outcome === "at-deadline"
					)
						at = deadline;
					return raw;
				},
			};
			if (outcome === "response-lost")
				world.state.afterAccept = () => {
					throw Error("lost reply");
				};
			const before = f.reads.length;
			// Enough for the shortest suffix, short for the two-node plan.
			if (outcome === "short-budget") f.left = () => 24;
			try {
				await assert.rejects(
					probe(
						["retire-policy", "--dir", dir, "--node", "0", "--step", step],
						io,
					),
					outcome === "short-budget"
						? invalid
						: outcome === "at-deadline"
							? /PREVIEW_INITIAL_NETWORK_INVALID/
							: /PROBE_DELETE_UNCONFIRMED/,
				);
				assert.deepEqual(f.reads.slice(before), probeRoutes(f));
				if (outcome === "short-budget") {
					assert.equal(world.state.deletes.length, sent);
					assert(!fs.existsSync(intent));
					assert(world.objects.has(key));
					continue;
				}
				assert(
					!JSON.parse(fs.readFileSync(join(dir, "results/n0.json"))).retired?.[
						step
					],
				);
				if (outcome === "at-deadline") {
					assert.equal(at, deadline);
					assert.equal(world.state.deletes.length, sent);
					assert(!fs.existsSync(intent));
					const reads = f.reads.length;
					const abort = await probe(["cleanup", "--dir", dir], io);
					assert.equal(abort.deleted.length, 1);
					assert.equal(f.reads.length, reads);
				} else {
					assert.deepEqual(
						JSON.parse(fs.readFileSync(intent)).preconditions,
						preconditions,
					);
				}
				assert.equal(world.state.deletes.length, sent + 1);
				assert.equal(world.objects.has(key), false);
				assert.deepEqual(
					JSON.parse(world.state.deletes.at(-1).body).preconditions,
					preconditions,
				);
			} finally {
				delete f.left;
				delete world.state.afterAccept;
				clock.mock.restore();
			}
		}
	} finally {
		process.env = previous;
		process.env.HOME = home;
	}
}

test("missing review stops precheck, publish and Apply before any protected read, auth or log write", async (t) => {
	const { f, local, env } = publisherBatch(t);
	f.responses.clear();
	const kube = t.mock.fn(() => "");
	assert.throws(() => checkBrowserSiteBeforeImages(env), invalid);
	assert.throws(() => publishInputs(env), invalid);
	await assert.rejects(deployPreview(env, { kube }), invalid);
	assert.equal(kube.mock.callCount(), 0);
	assert.equal(fs.existsSync(local.kubeRequests), false);
});

// The writer now needs the executor and trial projection before its first
// access review. Stop at the exact dispatch metadata request, offline.
async function checkApplyAdmission(env, meta, executorRequests) {
	assert.deepEqual(executorRequests, []);
	for (const condition of [
		"wrong UID",
		"changed preparation",
		"missing source",
		"same preparation",
	]) {
		const writes = [];
		let reads = 0;
		function kube(args) {
			if (args[0] === "get" && args[1] === "namespace") {
				if (args[2] === "kube-system") return fixtureClusterUid;
				const metadata = structuredClone(meta);
				metadata.resourceVersion = "41";
				metadata.creationTimestamp = "2026-12-23T15:00:00Z";
				if (condition === "wrong UID") metadata.uid = fixtureClusterUid;
				if (condition === "missing source")
					delete metadata.annotations[
						"agent-infra.agora.io/p3-prepared-source"
					];
				if (++reads === 2 && condition === "changed preparation")
					metadata.resourceVersion = "42";
				return JSON.stringify({
					apiVersion: "v1",
					kind: "Namespace",
					metadata,
				});
			}
			writes.push(args[0]);
			return "no";
		}
		const same = condition === "same preparation";
		await assert.rejects(
			deployPreview(env, { kube }),
			same
				? (error) => error === checkoutBoundary
				: /PREVIEW_NAMESPACE_PREPARE_INVALID/,
			condition,
		);
		assert.deepEqual(writes, [], condition);
		assert.deepEqual(
			executorRequests,
			same
				? [
						[
							"api",
							`repos/AgoraIO-Extensions/agent-infra/git/commits/${env.GITHUB_SHA}`,
						],
					]
				: [],
			condition,
		);
	}
}

test("the same reviewed installation and measured bytes reach precheck, Prepare, publication and the Apply read", async (t) => {
	const lost = publisher(t, "p3", "deploy");
	const { x, f, local, env, previous, selectReview } = publisherBatch(t, lost);
	const switches = captureSwitches(t, local);
	// The two-node render needs exactly 56 more reads. Negative fixture
	// branches use independent responses, not a shared live quota.
	f.left = (route) => (route === "branches/main" ? 56 : 59);
	const network = await measureInitialPackage(
		t,
		local.dir,
		env,
		{
			...previous,
			namespaceUid: f.namespaceUid,
			version: f.record.configurationVersion,
		},
		"51381248649/1",
	);
	const { complete, binding, world } = network;
	delete f.left;
	assert.equal(f.identities * 3, f.reads.length);
	assert(f.reads.length >= 15 * 3);
	for (let i = 0; i < f.reads.length; i += 3)
		assert.deepEqual(f.reads.slice(i, i + 3), probeRoutes(f));
	t.diagnostic(
		`Probe fixture including isolated rejections: ${f.identities} identity reads and ${f.reads.length} provenance reads`,
	);
	assert.equal(world.state.deletes.length, 12);
	const [deny, recovery] = switches();
	await checkSwitch(t, f, network, deny, "deny");
	await checkSwitch(t, f, network, recovery, "recovery");
	local.writeSource({
		"configuration-package":
			encodePreviewConfigurationPackage(complete).toString("base64"),
		"configuration-binding.json": Buffer.from(JSON.stringify(binding)).toString(
			"base64",
		),
	});
	const beforePrecheck = f.reads.length;
	const beforePrecheckSupply = f.supplies.length;
	env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
	assertArchiveRound(f, beforePrecheck, beforePrecheckSupply);
	assert.match(env.PREVIEW_SITE_PRECHECK, /~[1-9]\d{12}\.[a-f0-9]{64}$/);
	const original = { ...f };
	for (const change of [
		(row) => (row.namespaceUidSha256 = "4".repeat(64)),
		(row) => (row.installationSha256 = "3".repeat(64)),
		(row) => (row.configurationVersion = row.materialVersion),
		(row) => (row.materialVersion = row.configurationVersion),
	]) {
		selectReview(
			reviewedP3Fixture({
				namespaceUid: original.namespaceUid,
				clusterUid: original.clusterUid,
				installationId: original.installationId,
				configurationVersion: original.record.configurationVersion,
				materialVersion: original.record.materialVersion,
				change,
			}),
		);
		assert.throws(
			() => checkBrowserSiteBeforeImages(env),
			/PREVIEW_(?:P3_SCOPE_UNVERIFIED|INITIAL_NETWORK_INVALID)/,
		);
		assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	}
	selectReview(original);
	assert(!fs.readFileSync(local.kubeRequests, "utf8").includes('"patch"'));
	x.env.PREVIEW_SITE_PRECHECK = env.PREVIEW_SITE_PRECHECK;
	x.env.GITHUB_RUN_ID = env.GITHUB_RUN_ID;
	const registry = x.prepareArtifacts.find(
		(row) => row.name === "preview-registry-target-1",
	);
	x.files.get(registry.id).value.prefixSha256 =
		env.PREVIEW_SITE_PRECHECK.split("/")[5];
	const beforeFreeze = f.reads.length;
	const selected = await x.select();
	assertPublicRound(f, beforeFreeze);
	x.artifacts({ id: Number(parent) }, [
		["preview-parent-source-1", "preview-parent-source.json", selected],
	]);
	const beforeResolve = f.reads.length;
	await x.execute();
	assertPublicRound(f, beforeResolve);
	assert.equal(JSON.parse(fs.readFileSync(x.output)).source.releaseRun, 71);
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.mirrorDispatches.length, 0);
	// Fork from the pre-PATCH bytes. The lost-reply branch has its own
	// target and ends after one readback, without entering Apply.
	fs.copyFileSync(local.secretFile, lost.secretFile);
	fs.copyFileSync(local.sourceFile, lost.sourceFile);
	assert.throws(
		() => publishInputs({ ...env, PATH: lost.env.PATH, RUNNER_TEMP: lost.dir }),
		/PREVIEW_P3_PUBLICATION_UNCONFIRMED/,
	);
	const requests = fs
		.readFileSync(lost.kubeRequests, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		requests
			.filter((args) => args.includes("p3-deploy-input"))
			.map((args) => (args.includes("patch") ? "patch" : "get")),
		["get", "patch", "get"],
	);
	const retained = JSON.parse(fs.readFileSync(lost.secretFile));
	assert.equal(
		JSON.parse(Buffer.from(retained.data["binding.json"], "base64")).run,
		parent,
	);
	const beforePublish = f.reads.length;
	const beforePublishSupply = f.supplies.length;
	const published = publishInputs(env);
	assertArchiveRound(f, beforePublish, beforePublishSupply);
	assert.equal(published.registryBinding.p3Stage, "install");
	const work = join(local.dir, "apply");
	fs.mkdirSync(work);
	let received;
	const beforeApply = f.reads.length;
	const beforeApplySupply = f.supplies.length;
	readInputs(work, "fixture", binding.sourceSha, env, "p3", (record) => {
		received = record;
	});
	assertArchiveRound(f, beforeApply, beforeApplySupply);
	assert.equal(received.configuration, binding.packageSha256);
	assert.equal(received.previousRun, f.record.prepared.run);
	assert.equal(received.previousAttempt, 1);
	assert.equal(
		received.initialWindow.reviewId,
		env.PREVIEW_SITE_PRECHECK.split(".").at(-1),
	);
	assert.equal(
		received.initialWindow.deadline,
		f.record.expiresAt - 4 * 30_000 - f.record.closeoutMs,
	);
	const check = (window, head = f.executorSha, uid = f.namespaceUid) =>
		checkInitialApply(window, head, f.clusterUid, uid, f.installationId);
	check(received.initialWindow);
	assert.throws(
		() => check({ ...received.initialWindow }),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => check(received.initialWindow, f.reviewedHead),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => check(received.initialWindow, f.executorSha, f.clusterUid),
		invalid,
	);
	assert.throws(
		() => check(reviewedP3Window(currentP3Scope(f.executorSha, "publish"))),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	await checkApplyAdmission(env, network.meta, f.executorRequests);
	// A new current check cannot consume the existing protected target under
	// a different original, even with the same deadline and configuration.
	const gate = [...f.responses].find(([key]) => key.includes("check-runs"))[1]
		.check_runs[0];
	gate.id++;
	assert.throws(
		() => readInputs(work, "fixture", binding.sourceSha, env, "p3"),
		/PREVIEW_DEPLOY_INPUT_INVALID/,
	);
	assert.throws(() => publishInputs(env), /PREVIEW_DEPLOY_INPUT_INVALID/);
	assert.equal(
		fs.readFileSync(local.kubeRequests, "utf8").split('"patch"').length - 1,
		1,
	);
	t.mock.timers.setTime(received.initialWindow.deadline - 90_000);
	assert.throws(() => check(received.initialWindow), invalid);
	t.mock.timers.setTime(received.initialWindow.deadline);
	assert.throws(() => check(received.initialWindow), invalid);
});

const prepareRoom = 5 * 30_000 + 1;

test("first delivery retains the measured grant and reserves only eight strict successors", () => {
	const f = firstSubmissionFixture();
	const { reservedAt, measuredMerge, blob } = f.submission;
	const read = (action, time) =>
		readReviewedP3Scope(f.get, f.executorSha, action, time);
	const reserved = readReviewedP3Scope(
		f.get,
		measuredMerge,
		"reserve",
		reservedAt,
	);
	const grant = read("deploy", f.now);
	assert.equal(grant.measurement.executorSha, measuredMerge);
	assert.equal(grant.measurement.reviewId, reserved.reviewId);
	assert.equal(grant.measurement.blob, reserved.blob);
	assert.equal(grant.measurement.reservedAt, reservedAt);
	assert.equal(grant.blob, blob);
	assert.equal(grant.merge, f.submission.predecessor);
	assert.equal(grant.executorSha, f.executorSha);
	assert.equal(grant.submissionPr, f.submission.number);
	assert.equal(grant.measurement.mergedAt, f.mergedAt);
	assert(isolatedScope.isFirstSuccessor(grant));
	assert(!isolatedScope.isFirstSuccessor({ ...grant }));
	assert.notEqual(grant.reviewId, reserved.reviewId);
	assert.equal(grant.start, f.mergedAt);
	assert.equal(grant.applyDeadline, at(77, 15));
	assert.equal(JSON.parse(f.bytes).workMs.prepare, 600 * minute);
	assert.equal(
		grant.expiresAt - grant.deadline - grant.closeoutMs,
		435 * minute,
	);
	assert.equal(grant.closeoutMs, 3600000);
	assert.throws(() => read("deploy", f.mergedAt - 1), invalid);
	for (const stage of [
		"acquire",
		"probe",
		"retire-deny",
		"retire-recovery",
		"seal",
		"configuration",
		"materials",
		"reserve",
	])
		assert.throws(() => read(stage, f.now), invalid);
	for (const [stage, stop, reserved] of [
		["deploy", at(70, 15), 420],
		["precheck", at(70, 20), 415],
		["prepare", at(70, 30), 405],
		["publish", at(73, 0), 255],
		["apply", at(75, 30), 105],
		["pending", at(75, 40), 95],
		["model", at(75, 55), 80],
		["final", at(77, 15), 0],
	]) {
		assert.equal(stop + reserved * minute, grant.applyDeadline);
		const admitted = read(stage, stop - 1);
		assert.equal(admitted.reviewId, grant.reviewId);
		assert.equal(
			admitted.deadline,
			grant.expiresAt - grant.closeoutMs - (15 + reserved) * minute,
		);
		assert.throws(() => read(stage, stop), invalid, stage);
		assert.throws(() => read(stage, stop + 1), invalid, stage);
	}
	assert.equal(grant.expiresAt, at(80, 15));
	// External handoff and drain are schedule constraints. Neither is a
	// ninth software action or evidence that field work actually ended.
	const handback = at(74, 17);
	const drained = at(78, 30);
	assert(at(73, 0) < handback && handback < grant.applyDeadline - 105 * minute);
	assert(
		grant.applyDeadline < drained &&
			drained + grant.closeoutMs < grant.expiresAt,
	);
});

// Narrow either the current stop or the time left after the original
// closeout. Both must preserve the same strict eight-stage suffix.
test("first delivery v7 takes the earlier grant across midnight and credits 450 minutes only once", async () => {
	const f = firstSubmissionFixture();
	for (const [stopNewAt, expiresAt, end] of [
		[at(76, 58), at(80, 15), at(76, 58)],
		[at(77, 15), at(80, 3), at(77, 3)],
		[at(77, 3), at(80, 3), at(77, 3)],
	]) {
		const current = await isolatedSubmission((grant) =>
			Object.assign(grant, { stopNewAt, expiresAt }),
		);
		const read = (stage, time) =>
			current.readReviewedP3Scope(f.get, f.executorSha, stage, time);
		const grant = read("deploy", f.now);
		assert.equal(grant.applyDeadline, end);
		assert.equal(grant.measurement.previousStop, at(41, 10));
		assert.equal(
			grant.expiresAt - grant.deadline - grant.closeoutMs,
			435 * minute,
		);
		for (const [stage, lead] of Object.entries({
			deploy: 420,
			precheck: 415,
			prepare: 405,
			publish: 255,
			apply: 105,
			pending: 95,
			model: 80,
			final: 0,
		})) {
			const stop = end - lead * minute;
			assert.equal(read(stage, stop - 1).reviewId, grant.reviewId);
			assert.throws(() => read(stage, stop), invalid);
			assert.throws(() => read(stage, stop + 1), invalid);
		}
		assert.equal(read("final", at(76, 0)).action, "final");
	}
});

// Historical statements remain verifiable in their original order. A
// later signature cannot fill a gap in an earlier pair, even after #6201.
test("first delivery v7 verifies each historical transition and every earlier stop", async () => {
	const f = firstSubmissionFixture();
	const read = (module) =>
		module.readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
	for (const [edge, change] of [
		[
			at(41, 10),
			(at, _, v2) => Object.assign(v2, { issuedAt: at, validFrom: at }),
		],
		[
			at(54, 30),
			(at, _, v2, v3) => {
				v2.stopNewAt = Date.UTC(2026, 11, 30, 6, 30);
				v3.validFrom = at;
			},
		],
		[
			at(54, 29),
			(at, _, v2, v3) => {
				v2.expiresAt = Date.UTC(2026, 11, 30, 9, 29);
				v3.validFrom = at;
			},
		],
		[
			at(54, 30),
			(at, _, __, ___, v4) => {
				v4.validFrom = at;
			},
		],
		[
			at(53, 30),
			(at, _, __, v3, v4) => {
				v3.stopNewAt = Date.UTC(2026, 11, 30, 5, 30);
				v4.validFrom = at;
			},
		],
		[
			at(53, 29),
			(at, _, __, v3, v4) => {
				v3.stopNewAt = Date.UTC(2026, 11, 30, 5, 30);
				v3.expiresAt = Date.UTC(2026, 11, 30, 8, 29);
				v4.validFrom = at;
			},
		],
	]) {
		for (const delta of [-1, 0, 1]) {
			const active = await isolatedSubmission(
				undefined,
				undefined,
				undefined,
				undefined,
				(...values) => change(edge + delta, ...values),
			);
			if (delta < 0) assert.equal(read(active).start, f.mergedAt);
			else assert.throws(() => read(active), invalid);
		}
	}
});

test("first delivery v7 reserves all four nodes before recovery and respects the earlier assignment", async (t) => {
	await checkMeasurementClock(t, isolatedScope, at(65, 10), at(68, 55));
});
test("first delivery v7 deducts the unfinished handoff from an earlier closeout", async (t) => {
	const active = await isolatedSubmission((grant) => {
		grant.expiresAt = at(79, 30);
	});
	await checkMeasurementClock(t, active, at(65, 10), at(68, 10));
});

async function checkMeasurementClock(t, active, mergedAt, recovery) {
	const f = firstSubmissionFixture({ mergedAt, now: mergedAt + 50 * minute });
	const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-clock-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const history = historyFixture(dir, f, { standalone: true });
	const records = new Map();
	protectedTree(t, f, undefined, undefined, (args, options) => {
		const key = JSON.stringify(args);
		if (!records.has(key)) records.set(key, history.run(args, options));
		return records.get(key);
	});
	const caller = {
		bindingSha256: f.record.bindingSha256,
		start: f.record.start,
		expiresAt: null,
	};
	const read = (action, time) => {
		t.mock.timers.setTime(time);
		const answer = { limit: 5000, left: 4999 };
		return active.readPublisherP3Scope(
			{
				identity: () => answer,
				get: (key) => ({ ...answer, value: f.get(key) }),
			},
			f.executorSha,
			action,
			caller,
			performance.now() + 20_000,
		);
	};
	const sealStop = recovery + 80 * minute;
	for (const action of ["probe", "retire-deny", "retire-recovery"]) {
		const { scope } = read(action, recovery - 1);
		assert.equal(scope.applyDeadline - recovery, (420 + 80) * minute);
		assert.throws(() => read(action, recovery));
		assert.throws(() => read(action, recovery + 1));
	}
	const seal = read("seal", sealStop - 1);
	assert.equal(
		seal.scope.deadline - read("probe", recovery - 1).scope.deadline,
		80 * minute,
	);
	assert.throws(() => read("seal", sealStop));
	assert.throws(() => read("seal", sealStop + 1));
	// Outstanding handoff/closeout reduces the remaining interval. Never
	// round the decision up to the next whole second or restart a clock.
	const earlier = recovery - 121_001;
	caller.expiresAt = earlier + (500 + 75) * minute;
	assert.equal(read("probe", earlier - 1).taskDeadline, earlier);
	assert.throws(() => read("probe", earlier));
}

test("first delivery v7 Prepare enforces the earlier native output and success across midnight", async (t) => {
	checkPrepareClock(
		t,
		isolatedScope,
		at(65, 10),
		at(70, 30),
		at(72, 20),
		at(72, 30),
		at(77, 15),
	);
});
test("first delivery v7 Prepare honors an earlier stop for output and success", async (t) => {
	const active = await isolatedSubmission((grant) => {
		grant.stopNewAt = at(76, 45);
	});
	checkPrepareClock(
		t,
		active,
		at(65, 10),
		at(70, 0),
		at(71, 50),
		at(72, 0),
		at(76, 45),
	);
});

function checkPrepareClock(
	t,
	active,
	mergedAt,
	prepareStop,
	outputStop,
	successStop,
	finalStop,
) {
	const { env } = p3Release(t);
	env.GH_TOKEN = "inert";
	const f = firstSubmissionFixture({
		execution: env.GITHUB_SHA,
		mergedAt,
		now: prepareStop - 1000,
	});
	const scope = active.readReviewedP3Scope(
		f.get,
		f.executorSha,
		"prepare",
		f.now,
	);
	const signed = networkReceipt(f, scope, undefined, false, undefined, {
		receiptUntil: scope.applyDeadline,
	});
	const receipt = signed.baseline;
	const { jobs, jobsPath, item } = signed.candidate;
	const [prepare, candidate, precheck] = jobs.jobs;
	env.GITHUB_RUN_ID = String(receipt.record.run);
	env.GITHUB_ACTOR_ID = String(receipt.record.actorId);
	protectedTree(t, f);
	const start = Date.parse(precheck.completed_at);
	const prepareEnd = start + 120 * minute;
	const output = prepareEnd - 10 * minute;
	assert.equal(start, prepareStop - 3000);
	assert.equal(output, outputStop - 3000);
	assert.equal(prepareEnd, successStop - 3000);
	const clock = () =>
		active.reviewedPrepareClock(
			f.executorSha,
			scope.configurationVersion,
			scope.reviewId,
			signed.record.expiresAt,
			env,
			"resolve",
		);
	const get = (key) => receipt.replies.get(key);
	const remaining = () => 60_000;
	const resolve = clock();
	resolve.parent(env, get, remaining);
	t.mock.timers.setTime(output - 1);
	resolve.resolveOutput();
	t.mock.timers.setTime(output);
	assert.throws(() => resolve.resolveOutput(), invalid);
	t.mock.timers.setTime(outputStop - 1);
	const nominal = clock();
	nominal.resolveOutput();
	t.mock.timers.setTime(outputStop);
	assert.throws(() => nominal.resolveOutput(), invalid);
	const finished = prepareEnd - 1000;
	item.expires_at = nativeTime(finalStop);
	receipt.replies.set(jobsPath, jobs);
	prepare.completed_at = candidate.started_at = nativeTime(finished);
	Object.assign(candidate, {
		status: "in_progress",
		conclusion: null,
		completed_at: null,
		steps: [],
	});
	const admit = () =>
		active.firstCandidateWindow(
			env,
			(name) => (receipt.replies.has(name) ? get(name) : f.get(name)),
			remaining,
			() => {},
		);
	t.mock.timers.setTime(finished);
	assert.equal(admit().deadline, finished + 30 * minute);
	t.mock.timers.setTime(prepareEnd);
	prepare.completed_at = candidate.started_at = nativeTime(prepareEnd);
	assert.throws(admit);
	t.mock.timers.setTime(successStop);
	prepare.completed_at = candidate.started_at = nativeTime(successStop);
	assert.throws(admit);
	prepare.completed_at = candidate.started_at = nativeTime(finished);
	t.mock.timers.setTime(finished + 30 * minute);
	assert.throws(admit);
}

test("first delivery v7 starts independently after the historical stop and before every recovery cutoff", async () => {
	const f = firstSubmissionFixture();
	const read = (module, fixture = f) =>
		module.readReviewedP3Scope(
			fixture.get,
			fixture.executorSha,
			"deploy",
			fixture.now,
		);
	const lower = at(64, 15);
	const latest = at(68, 55);
	const atEdge = (mergedAt) =>
		firstSubmissionFixture({ mergedAt, now: at(69, 0) });
	for (const delta of [-1, 0, 1]) {
		const issue = (time) =>
			isolatedSubmission((v) =>
				Object.assign(v, { issuedAt: time, validFrom: time }),
			);
		const initial = await issue(lower + delta);
		if (delta < 0) assert.throws(() => read(initial), invalid);
		else assert.equal(read(initial).start, f.mergedAt);
		const atMerge = await issue(f.mergedAt + delta);
		if (delta > 0) assert.throws(() => read(atMerge), invalid);
		else assert.equal(read(atMerge).start, f.mergedAt);
		const history = await isolatedSubmission(
			undefined,
			undefined,
			undefined,
			undefined,
			(_, __, ___, fourth) => {
				fourth.issuedAt = fourth.validFrom =
					Date.parse("2026-12-30T04:49:11Z") + delta;
			},
		);
		if (delta > 0) assert.throws(() => read(history), invalid);
		else assert.equal(read(history).start, f.mergedAt);
		for (const field of ["stopNewAt", "expiresAt"]) {
			const active = await isolatedSubmission((v) => {
				v[field] += delta;
			});
			if (delta > 0) assert.throws(() => read(active), invalid);
			else assert.equal(read(active).action, "deploy");
			const past = await isolatedSubmission(
				undefined,
				undefined,
				undefined,
				undefined,
				(_, __, ___, fourth) => {
					fourth[field] += delta;
				},
			);
			if (delta > 0) assert.throws(() => read(past), invalid);
			else assert.equal(read(past).start, f.mergedAt);
		}
		for (const [limit, shorter] of [
			[latest, {}],
			[at(68, 38), { stopNewAt: at(76, 58) }],
			[at(68, 38), { expiresAt: at(79, 58) }],
		]) {
			const last = atEdge(limit - 1);
			for (const together of [true, false]) {
				const active = await isolatedSubmission((v) => {
					Object.assign(v, shorter);
					v.validFrom = limit + delta;
					if (together) v.issuedAt = v.validFrom;
				});
				if (delta < 0) assert.equal(read(active, last).start, limit - 1);
				else assert.throws(() => read(active, last), invalid);
			}
			const early = await isolatedSubmission((v) => Object.assign(v, shorter));
			const merged = atEdge(limit + delta);
			if (delta < 0) assert.equal(read(early, merged).start, limit - 1);
			else assert.throws(() => read(early, merged), invalid);
		}
	}
	const inverted = await isolatedSubmission((v) =>
		Object.assign(v, { issuedAt: lower + 1, validFrom: lower }),
	);
	assert.throws(() => read(inverted), invalid);
	for (const [field, limit] of [
		["stopNewAt", at(63, 58)],
		["expiresAt", at(66, 58)],
	]) {
		const active = await isolatedSubmission(
			undefined,
			undefined,
			undefined,
			undefined,
			(_, __, ___, fourth) => {
				fourth[field] = limit;
			},
		);
		assert.equal(read(active).start, f.mergedAt);
		for (const time of [
			at(63, 58) - 1,
			at(63, 58),
			lower - 1,
			lower,
			f.mergedAt - 1,
		]) {
			assert.throws(
				() => active.readReviewedP3Scope(f.get, f.executorSha, "deploy", time),
				invalid,
			);
		}
	}
	for (const alter of [
		(pin) => Object.assign(pin, { body: "", signature: "" }),
		(pin) => (pin.body = ""),
		(pin) => (pin.signature = ""),
		(pin) => {
			[pin.spki, pin.releaseSpki] = [pin.releaseSpki, pin.spki];
		},
		(pin, _, __, ___, fourth) => Object.assign(pin, fourth),
		(_, __, ___, ____, fourth) => {
			fourth.signature = "";
		},
		(_, __, ___, ____, fourth) => {
			fourth.base = f.submission.lastExecution;
		},
	]) {
		const active = await isolatedSubmission(undefined, alter);
		assert.throws(() => read(active), invalid);
	}
});

test("first delivery accepts only v7, rejects v5 and v6 and retains four historical statements", async () => {
	const f = firstSubmissionFixture();
	const read = (module, time = f.now, action = "deploy") =>
		module.readReviewedP3Scope(f.get, f.executorSha, action, time);
	for (const change of [
		(v) => (v.purpose += "-other"),
		(v) => (v.repository += "-other"),
		(v) => v.issue++,
		(v) => (v.issue = "6202"),
		(v) => (v.issue = 6199),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v5"),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v6"),
		(v) => (v.predecessorSha = f.submission.lastExecution),
		(v) => (v.issue = 6197),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v4"),
		(v) => (v.predecessorSha = f.submission.install),
		(v) => (v.issue = 6195),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v3"),
		(v) => (v.predecessorSha = f.submission.stoppedExecution),
		(v) => (v.issue = 6192),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v2"),
		(v) => (v.predecessorSha = f.submission.predecessor),
		(v) => (v.predecessorSha = f.submission.previousReview),
		(v) => (v.executor = f.executorSha),
		(v) => (v.reviewedHead = f.reviewedHead),
		(v) => (v.run = v.prepared.run),
		(v) => (v.pr = f.submission.number),
		(v) => (v.predecessorSha = f.submission.base),
		(v) => (v.predecessorSha = v.predecessorSha.slice(0, 8)),
		(v) => (v.predecessorSha = v.predecessorSha.toUpperCase()),
		(v) => (v.originalIssuedAt -= 1),
		(v) => (v.issuedAt = at(24, 10)),
		(v) => (v.issuedAt = at(24, 20)),
		(v) => (v.measurement = f.reviewedHead),
		(v) => v.reservedAt++,
		(v) => v.evidence++,
		(v) => (v.application = f.executorSha),
		(v) => v.prepared.run++,
		(v) => v.prepared.attempt++,
		(v) => v.deliveryStep++,
		(v) => (v.originalIssuedAt = v.reservedAt + 1),
		(v) => (v.sameUnusedAllocation = false),
		(v) => v.templates.reverse(),
		(v) => v.templates[0].count++,
		(v) => (v.templates[0].count = "1"),
		(v) => v.templates.pop(),
		(v) => (v.issuedAt = f.mergedAt + 1),
		(v) => (v.issuedAt = v.validFrom + 1),
		(v) => (v.issuedAt = String(v.issuedAt)),
		(v) => (v.validFrom = v.issuedAt - 1),
		(v) => (v.stopNewAt = v.expiresAt),
		(v) => (v.expiresAt = v.validFrom + 86400001),
		(v) => v.closeoutMs--,
		(v) => (v.additional = 1),
		(v) => {
			const purpose = v.purpose;
			delete v.purpose;
			v.purpose = purpose;
		},
	]) {
		const module = await isolatedSubmission(change);
		assert.throws(() => read(module), invalid, String(change));
	}
	for (const alter of [
		(p, _, __, third) => (p.spki = third.spki),
		(p, _, __, third) => (third.signature = ""),
		(p, _, __, third) => Object.assign(p, third),
		(p) => (p.spki = ""),
		(p) => (p.spki += "\n"),
		(p) => (p.signature = ""),
		(p) => (p.signature = Buffer.alloc(64).toString("base64")),
		(p) => (p.signature += "="),
		(p) => (p.body += "\n"),
		(p) => (p.body = p.body.replace("true", "false")),
		(p) => (p.body = p.body.replace("codex", "other")),
		(p) => (p.base = f.submission.measuredMerge),
		(p) => (p.base = ""),
	]) {
		const module = await isolatedSubmission(undefined, alter);
		assert.throws(() => read(module), invalid, String(alter));
	}
	for (const change of [
		(v) => (v.pr = 6192),
		(v) => (v.originalIssuedAt -= 1),
		(v) => (v.validFrom = at(24, 11)),
		(v) => (v.stopNewAt = at(24, 11)),
		(v) => (v.sameUnusedAllocation = false),
	]) {
		const module = await isolatedSubmission(
			undefined,
			undefined,
			undefined,
			undefined,
			change,
		);
		assert.throws(() => read(module), invalid, String(change));
	}
	for (const key of ["spki", "networkSpki", "releaseSpki"]) {
		for (const retired of ["spki", "networkSpki", "releaseSpki"]) {
			const module = await isolatedSubmission(undefined, (pin, old) => {
				assert.notEqual(pin[key], old[retired]);
				pin[key] = old[retired];
			});
			assert.throws(() => read(module), invalid);
		}
	}
	for (const change of [
		(v) => (v.issue = 6195),
		(v) => (v.purpose = "6045-p3-first-submit-remaining-v3"),
		(v) => (v.predecessorSha = f.submission.previousExecution),
		(v) => v.originalIssuedAt--,
		(v) => (v.issuedAt = at(24, 10)),
		(v) => (v.validFrom = at(24, 21)),
		(v) => (v.stopNewAt = at(24, 31)),
		(v) => (v.expiresAt = at(27, 31)),
		(v) => v.reservedAt++,
		(v) => v.deliveryStep--,
		(v) => (v.sameUnusedAllocation = false),
	]) {
		const module = await isolatedSubmission(
			undefined,
			undefined,
			undefined,
			undefined,
			(_, stopped) => change(stopped),
		);
		assert.throws(() => read(module), invalid, String(change));
	}
	for (const alter of [
		(_, __, past) => (past.signature = ""),
		(_, __, past) => (past.body += "\n"),
		(_, __, past) => (past.base = f.submission.previousExecution),
		(current, _, past) => (current.signature = past.signature),
		(current, _, past) => Object.assign(current, past),
	]) {
		assert.throws(
			read.bind(null, await isolatedSubmission(undefined, alter)),
			invalid,
		);
	}
	for (const key of ["spki", "networkSpki", "releaseSpki"]) {
		for (const reused of ["spki", "networkSpki", "releaseSpki"]) {
			for (const fromFirst of [false, true]) {
				const module = await isolatedSubmission(
					undefined,
					(pin, old, former) => {
						const [to, from] = fromFirst ? [former, old] : [pin, former];
						assert.notEqual(to[key], from[reused]);
						to[key] = from[reused];
					},
				);
				assert.throws(() => read(module), invalid);
			}
		}
	}
	for (const source of [3, 4, 5, 6]) {
		for (const key of ["spki", "networkSpki", "releaseSpki"]) {
			for (const prior of ["spki", "networkSpki", "releaseSpki"]) {
				const module = await isolatedSubmission(undefined, (...keys) => {
					keys[0][key] = keys[source][prior];
				});
				assert.throws(() => read(module), invalid);
			}
		}
	}
	const later = await isolatedSubmission((v) => (v.validFrom = f.now));
	assert.throws(() => read(later, f.now - 1), invalid);
	assert.equal(read(later).start, f.now);
	assert.equal(read(later).measurement.mergedAt, f.mergedAt);
	for (const time of [
		at(64, 15) - 1,
		at(64, 15),
		f.mergedAt - 1,
		f.mergedAt,
		f.now - 1,
	])
		assert.throws(() => read(later, time), invalid);
	assert.equal(read(isolatedScope, at(73, 0), "pending").action, "pending");
	const old = await isolatedSubmission((v) => {
		v.expiresAt = at(78, 10);
		v.stopNewAt = at(75, 10);
	});
	for (const [action, stop] of [
		["deploy", at(68, 10)],
		["precheck", at(68, 15)],
		["prepare", at(68, 25)],
	]) {
		assert.equal(read(old, stop - 1, action).action, action);
		assert.throws(() => read(old, stop, action), invalid);
	}
	const earlier = await isolatedSubmission((v) => (v.stopNewAt -= minute));
	assert.throws(() => read(earlier, at(70, 14)), invalid);
});

function submissionAssociation(f) {
	const [prRoute, gateRoute] = probeRoutes(f);
	const [pr] = f.responses.get(prRoute);
	const [gate] = f.responses.get(gateRoute).check_runs;
	const [link] = gate.pull_requests;
	return { pr, gate, link };
}

function moveAssociation(f, number) {
	const { pr, link } = submissionAssociation(f);
	pr.number = number;
	pr.url =
		"https://api.github.com/repos/AgoraIO-Extensions/agent-infra/pulls/" +
		number;
	pr.html_url =
		"https://github.com/AgoraIO-Extensions/agent-infra/pull/" + number;
	if (link) {
		link.number = number;
		link.url = pr.url;
	}
}

test("first delivery binds the unique successor to L and the native PR even after the Gate link disappears", () => {
	const ids = new Set();
	for (const number of [fixturePr, otherPr]) {
		const f = firstSubmissionFixture({ number });
		const {
			base,
			measuredMerge,
			preserved,
			file,
			blob,
			migration: comparison,
		} = f.submission;
		const { pr, gate, link } = submissionAssociation(f);
		const other = number === fixturePr ? otherPr : fixturePr;
		const read = () =>
			readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
		assert.equal(pr.base.sha, comparison);
		assert.equal(link.base.sha, comparison);
		const grant = read();
		const fields = [
			"AgoraIO-Extensions/agent-infra",
			file,
			String(number),
			f.reviewedHead,
			String(gate.id),
			String(Date.parse(gate.completed_at)),
			f.executorSha,
			String(f.mergedAt),
			blob,
		];
		const digest = (data) =>
			createHash("sha256").update(JSON.stringify(data)).digest("hex");
		assert.equal(grant.reviewId, digest([...fields, comparison]));
		assert.notEqual(grant.reviewId, digest(fields));
		ids.add(grant.reviewId);
		assert.equal(f.reads.filter((r) => r === "commits/" + preserved).length, 0);
		assert(!f.reads.includes("commits/" + f.submission.corrected));
		assert(!f.reads.includes("commits/" + f.submission.integrated));
		assert(!f.reads.includes("commits/" + f.submission.revised));
		assert.equal(
			f.reads.filter((r) => r === "commits/" + f.reviewedHead).length,
			1,
		);
		assert.equal(
			f.reads.filter((r) => r === "commits/" + f.executorSha).length,
			1,
		);
		gate.pull_requests = [];
		assert.equal(read().reviewId, grant.reviewId);
		moveAssociation(f, other);
		assert.notEqual(read().reviewId, grant.reviewId);
		moveAssociation(f, number);
		gate.pull_requests = [link];
		for (const [object, field, wrong] of [
			[pr.base, "sha", base],
			[link.base, "sha", base],
			[pr.head, "ref", "LichKing-2234/dev-6182-p3-first-submit"],
			[pr.head, "ref", "LichKing-2234/dev-6192-p3-first-successor"],
			[pr.head.repo, "full_name", "other/repo"],
			[pr.base.repo, "full_name", "other/repo"],
			[pr, "url", pr.url + "0"],
			[pr, "html_url", pr.html_url + "0"],
			[pr, "number", other],
			[pr, "number", String(number)],
			[pr, "body", undefined],
			[pr.head, "ref", "HUI/dev-6202"],
			[pr.head, "ref", "LichKing-2234/dev-6202"],
			[pr.head, "ref", "LichKing-2234/dev-6202-r1"],
			[pr.head, "ref", "LichKing-2234/dev-6195-p3-first-conditional"],
			[pr, "body", "Closes #6195"],
			[pr, "body", "Closes #6197"],
			[pr, "body", "Closes #6199"],
			[pr.head, "ref", "LichKing-2234/dev-6197"],
			[pr.head, "ref", "LichKing-2234/dev-6199"],
			[pr, "body", "Refs #6202"],
			[pr, "body", "Closes #6192"],
			[pr, "body", "Closes #6182"],
			[pr, "body", "Closes #6202\nFixes #6182"],
			[pr, "body", "Closes #6202\nRefs\n#6192"],
			[pr, "body", "Closes #6202\nCloses #6202"],
			[pr, "body", "<!--\nCloses #6202\n-->"],
			[pr, "body", "~~~\nCloses #6202\n~~~"],
			[link.base, "sha", undefined],
			[link.base, "ref", "other"],
			[link.base.repo, "url", "https://api.github.com/repos/other/repo"],
			[link.head.repo, "url", "https://api.github.com/repos/fork/repo"],
			[link.head, "sha", preserved],
			[link.head, "sha", f.submission.integrated],
			[link.head, "sha", f.submission.revised],
			[link, "url", link.url + "1"],
			[link, "number", 6184],
			[gate, "pull_requests", [link, link]],
			[gate, "pull_requests", undefined],
			[gate, "pull_requests", { length: 0 }],
		]) {
			const prior = object[field];
			assert.notDeepEqual(wrong, prior);
			object[field] = wrong;
			assert.throws(read, invalid);
			object[field] = prior;
		}
		for (const wrong of [
			undefined,
			comparison.slice(0, 8),
			f.submission.predecessor,
			f.submission.previousReview,
			measuredMerge,
			base,
			preserved,
			f.submission.corrected,
			f.submission.integrated,
			f.submission.revised,
			f.submission.pilot,
			f.submission.validator,
			f.executorSha,
		]) {
			pr.base.sha = wrong;
			link.base.sha = wrong;
			assert.throws(read, invalid);
		}
		pr.base.sha = comparison;
		link.base.sha = comparison;
		assert.equal(read().reviewId, grant.reviewId);
		const route = probeRoutes(f)[0];
		f.responses.get(route).push(structuredClone(pr));
		assert.throws(read, invalid);
		f.responses.get(route).pop();
		for (const bad of [
			0,
			6185,
			6192,
			6194,
			6195,
			6202,
			6205,
			6206,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			moveAssociation(f, bad);
			assert.throws(read, invalid);
		}
		moveAssociation(f, number);
		assert.equal(read().reviewId, grant.reviewId);
		// No historical comparison can replace the actual parent F.
		f.responses.get("commits/" + f.executorSha).parents[0].sha = measuredMerge;
		f.responses.get(
			"commits?sha=" + f.executorSha + "&path=" + file + "&per_page=2",
		)[0].parents[0].sha = measuredMerge;
		assert.throws(read, invalid);
	}
	assert.equal(ids.size, 2);
});

test("first delivery rejects retired heads on either side and even identical out-of-order public replies", () => {
	for (const stopped of [
		"83ed492fc965a9a3859dbc74f115be3929ae001e",
		"f69d314fc8a7f635428790fc5792b80ca1f3ecc7",
		"8af1f8250d6c0f9e905f1b34c76ba27725a650e8",
	]) {
		for (const execution of [undefined, stopped]) {
			const f = firstSubmissionFixture({ execution });
			if (!execution) submissionAssociation(f).pr.head.sha = stopped;
			assert.throws(
				() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
				invalid,
			);
			assert.equal(
				f.reads.at(-1),
				"commits/" + f.executorSha + "/pulls?per_page=2",
			);
		}
	}
	for (const sides of [[0], [1], [0, 1]]) {
		const f = firstSubmissionFixture();
		const pair = [f.reviewedHead, f.executorSha];
		const read = () =>
			readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
		assert.equal(read().reviewedHead, f.reviewedHead);
		for (const i of sides) {
			const { files } = f.responses.get("commits/" + pair[i]);
			[files[0], files[1]] = [files[1], files[0]];
		}
		assert.throws(read, invalid);
		assert.equal(f.reads.at(-1), "commits/" + f.executorSha);
	}
});

test("first delivery requires the exact public change, ordered parents and unique successful Gate", () => {
	const caller = "tests/p3-release.test.mjs";
	const consumer = "tests/support/p3-reviewed-scope.mjs";
	const scopeFile = "deploy/ack/preview-p3-scope.ts";
	const named = (files, path) => {
		const matches = files.filter((file) => file.filename === path);
		assert.equal(matches.length, 1, path);
		return matches[0];
	};
	const corruptBlob = (file) => {
		file.sha = file.sha.slice(0, -1) + (file.sha.endsWith("0") ? "1" : "0");
	};
	for (const change of [
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).parents = [
				{ sha: f.submission.base },
				{ sha: f.submission.previousHead },
			]),
		(_, f) => f.responses.get("commits/" + f.reviewedHead).parents.pop(),
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).parents[0].sha =
				f.submission.preserved),
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).parents = [
				{ sha: f.submission.corrected },
				{ sha: f.submission.base },
			]),
		(_, f) =>
			f.responses
				.get("commits/" + f.reviewedHead)
				.parents.push({ sha: "1".repeat(40) }),
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).parents[0].sha =
				f.submission.validator),
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).parents = [
				{ sha: f.submission.base },
				{ sha: f.submission.preserved },
			]),
		// Single-sided substitutions, including the retired files, must
		// disagree even when the path count and status remain unchanged.
		...firstSubmissionFixture().submission.successorFiles.map(
			(path) =>
				({ files }) =>
					corruptBlob(named(files, path)),
		),
		...firstSubmissionFixture().submission.changes.map(
			(path) =>
				({ files }, f) => {
					const retired = f.submission.qBlobs.get(path);
					assert(retired);
					if (f.submission.successorFiles.includes(path))
						named(files, path).sha = retired;
					else files.push({ filename: path, sha: retired, status: "modified" });
				},
		),
		({ files }) => (named(files, scopeFile).status = "added"),
		({ files }) => (named(files, scopeFile).previous_filename = caller),
		({ files }) => (named(files, scopeFile).filename = caller),
		(_, f) =>
			(f.responses.get("commits/" + f.reviewedHead).commit.tree.sha =
				"a".repeat(40)),
		(_, f) => (f.responses.get(probeRoutes(f)[0])[0].number = 6186),
		({ files }) => corruptBlob(named(files, caller)),
		({ files }) => corruptBlob(named(files, consumer)),
		({ files }) => files.splice(files.indexOf(named(files, caller)), 1),
		({ files }) =>
			files.push({ ...named(files, caller), filename: "tests/extra.mjs" }),
		({ files }) => (named(files, caller).status = "added"),
		({ files }) =>
			(named(files, caller).previous_filename = "scripts/other.mjs"),
		({ files }, f) =>
			files.push({
				filename: f.submission.file,
				sha: f.submission.blob,
				status: "added",
			}),
		({ parents }) => (parents[0].sha = "9".repeat(40)),
		({ parents }) => parents.push({ sha: "2".repeat(40) }),
		(_, f) =>
			f.responses
				.get(
					"commits?sha=" +
						f.executorSha +
						"&path=" +
						f.submission.file +
						"&per_page=2",
				)[0]
				.parents.push({ sha: "2".repeat(40) }),
		(_, f) =>
			(f.responses.get(
				"commits?sha=" +
					f.executorSha +
					"&path=" +
					measurementFile +
					"&per_page=2",
			)[0].commit.tree.sha = "2".repeat(40)),
		({ commit }) => (commit.tree.sha = "9".repeat(40)),
		(_, f) =>
			f.responses
				.get(
					"commits?sha=" +
						f.executorSha +
						"&path=" +
						f.submission.file +
						"&per_page=2",
				)
				.push({}),
		(_, f) =>
			(f.responses.get(
				"commits?sha=" +
					f.executorSha +
					"&path=" +
					measurementFile +
					"&per_page=2",
			)[0].sha = f.executorSha),
		(_, f) =>
			(f.responses.get(
				"contents/" + f.submission.file + "?ref=" + f.reviewedHead,
			).content = "YQ=="),
		(_, f) => (f.responses.get(probeRoutes(f)[1]).total_count = 2),
		(_, f) =>
			(f.responses.get(probeRoutes(f)[1]).check_runs[0].conclusion = "failure"),
		(_, f) => (f.responses.get(probeRoutes(f)[0])[0].base.sha = "8".repeat(40)),
	]) {
		const f = firstSubmissionFixture();
		const original = structuredClone(f.responses);
		change(f.responses.get("commits/" + f.executorSha), f);
		assert.notDeepEqual(f.responses, original, String(change));
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
			String(change),
		);
	}
});

test("first delivery compares both children of L using only the two original commit reads", (t) => {
	const f = firstSubmissionFixture();
	const {
		base,
		predecessor,
		priorReview,
		pilot,
		previousExecution,
		previousReview,
		successorFiles,
		file,
		blob,
	} = f.submission;
	const reviewed = f.responses.get("commits/" + f.reviewedHead);
	const executed = f.responses.get("commits/" + f.executorSha);
	const added = f.responses.get(
		"commits?sha=" + f.executorSha + "&path=" + file + "&per_page=2",
	)[0];
	const read = () => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
	assert.equal(read().reviewedHead, f.reviewedHead);
	assert.deepEqual(
		f.reads.filter((key) => /^commits\/[a-f0-9]{40}$/u.test(key)),
		["commits/" + f.reviewedHead, "commits/" + f.executorSha],
	);
	assert.equal(added.sha, predecessor);
	assert.deepEqual(added.parents, [{ sha: base }]);
	assert.deepEqual(reviewed.parents, [{ sha: f.submission.migration }]);
	assert.deepEqual(executed.parents, [{ sha: f.submission.migration }]);
	assert.equal(executed.files.length, 5);
	assert.deepEqual(
		executed.files.map((row) => row.filename),
		successorFiles,
	);
	assert.deepEqual(executed.files, reviewed.files);
	const reject = (object, key, value) => {
		const saved = object[key];
		assert.notDeepEqual(saved, value);
		object[key] = value;
		assert.throws(read, invalid);
		object[key] = saved;
	};
	const { pr } = submissionAssociation(f);
	for (const old of [
		f.submission.integrated,
		f.submission.revised,
		priorReview,
		predecessor,
		previousExecution,
		previousReview,
		f.executorSha,
	])
		reject(pr.head, "sha", old);
	for (const row of [reviewed, executed]) {
		for (const wrong of [
			base,
			pilot,
			priorReview,
			predecessor,
			previousReview,
			f.submission.integrated,
			f.submission.corrected,
			f.submission.revised,
		])
			reject(row, "parents", [{ sha: wrong }]);
		reject(row, "parents", []);
		reject(row, "parents", [{ sha: previousExecution }, { sha: predecessor }]);
		reject(row, "parents", [{ sha: predecessor }, { sha: previousExecution }]);
		reject(row, "parents", [{ sha: predecessor }, { sha: base }]);
		reject(row, "parents", [{ sha: base }, { sha: predecessor }]);
		reject(row, "files", undefined);
		reject(row, "files", row.files.slice(1));
		reject(row, "files", [...row.files, row.files[0]]);
		reject(row, "files", [...row.files.slice(1), row.files[1]]);
		reject(row, "files", [
			...row.files.slice(1),
			{ filename: file, status: "modified", sha: blob },
		]);
	}
	reject(added, "sha", f.executorSha);
	reject(added, "sha", priorReview);
	reject(added, "sha", previousExecution);
	reject(added, "sha", previousReview);
	reject(added, "parents", [{ sha: predecessor }]);
	reject(added.commit.tree, "sha", executed.commit.tree.sha);
	const versions = historicalVersions(f.submission);
	assert.deepEqual(
		[...versions.values()].map((v) => v.length),
		[6, 6, 6, 6, 5],
	);
	for (const name of successorFiles) {
		const same = (file) => file.filename === name;
		const a = reviewed.files.find(same);
		const b = executed.files.find(same);
		assert.notEqual(a, b);
		assert.deepEqual(a, b);
		for (const row of [a, b]) {
			reject(row, "status", "added");
			reject(row, "sha", "0".repeat(40));
			reject(row, "previous_filename", "other");
			delete row.previous_filename;
			for (const prior of versions.get(name)) reject(row, "sha", prior);
		}
		const saved = a.sha;
		for (const prior of versions.get(name)) {
			a.sha = prior;
			const offset = f.reads.length;
			reject(b, "sha", a.sha);
			assert.deepEqual(f.reads.slice(offset).slice(-2), [
				"commits/" + f.reviewedHead,
				"commits/" + f.executorSha,
			]);
			t.diagnostic("public pair rejected " + name + " " + prior);
			a.sha = saved;
		}
	}
	for (const tree of [
		f.submission.integratedTree,
		f.submission.revisedTree,
		f.submission.baseTree,
		f.submission.predecessorTree,
		f.submission.previousExecutionTree,
		f.submission.stoppedTree,
		f.submission.installTree,
		f.submission.lastTree,
		f.submission.migrationTree,
	]) {
		const saved = reviewed.commit.tree.sha;
		reviewed.commit.tree.sha = tree;
		reject(executed.commit.tree, "sha", tree);
		reviewed.commit.tree.sha = saved;
	}
	assert.equal(read().merge, predecessor);
	assert(!f.reads.includes("commits/" + predecessor));
	assert(!f.reads.includes("commits/" + priorReview));
	assert(!f.reads.includes("commits/" + previousExecution));
	assert(!f.reads.includes("commits/" + previousReview));
});

test("first delivery rejects C, E or any historical comparison as the execution parent", () => {
	for (const number of [fixturePr, otherPr]) {
		const f = firstSubmissionFixture({ number });
		const { base, migration, pilot, measuredMerge, file } = f.submission;
		const read = () =>
			readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
		assert.equal(read().reviewedHead, f.reviewedHead);
		const added = f.responses.get(
			"commits?sha=" + f.executorSha + "&path=" + file + "&per_page=2",
		)[0];
		const rows = [
			f.responses.get("commits/" + f.executorSha),
			f.responses.get("commits/" + f.reviewedHead),
		];
		for (const old of [
			base,
			pilot,
			measuredMerge,
			f.submission.predecessor,
			f.submission.previousExecution,
			f.submission.stoppedExecution,
			f.submission.install,
			f.submission.lastExecution,
		]) {
			for (const row of rows) {
				assert.equal(row.parents[0].sha, migration);
				row.parents[0].sha = old;
				assert.throws(read, invalid);
				row.parents[0].sha = migration;
			}
			for (const row of rows) row.parents[0].sha = old;
			assert.throws(read, invalid);
			for (const row of rows) row.parents[0].sha = migration;
			if (old !== base) {
				added.parents[0].sha = old;
				assert.throws(read, invalid);
				added.parents[0].sha = base;
			}
			assert.equal(read().reviewedHead, f.reviewedHead);
		}
	}
});

test("first network: the read, acknowledged update and full GET have independent JSON and decoded limits", () => {
	const full = 12 * 1024 ** 2;
	const limit = 1024 ** 2;
	const b64 = (n) => Buffer.alloc(n, 65).toString("base64");
	const answer = (size, maxBuffer) =>
		child.execFileSync(
			process.execPath,
			[
				"-e",
				"process.stdout.write(JSON.stringify({apiVersion:'v1',kind:'Secret',data:{'evidence.json':Buffer.alloc(Number(process.argv[1])).toString('base64')}}))",
				String(size),
			],
			{
				encoding: "utf8",
				...(maxBuffer && { maxBuffer }),
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
	assert.equal(Buffer.byteLength(answer(778240)), 1037719);
	assert.throws(() => answer(786432), { code: "ENOBUFS" });
	assert.equal(Buffer.byteLength(answer(786432, full)), 1048639);
	assert.equal(Buffer.byteLength(answer(limit, full)), 1398167);
	const error = /PREVIEW_P3_PROTECTED_SOURCE_UNVERIFIED/u;
	const fixture = (name) => ({
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace: "agent-infra-preview-control",
			name,
			uid: "isolated",
			resourceVersion: "27",
			annotations: { text: '汉字\n"' },
		},
		data: { keep: b64(1) },
	});
	for (const name of ["p3-input-source", "p3-deploy-input"]) {
		const target = name === "p3-deploy-input";
		const prior = fixture(name);
		if (target)
			Object.assign(prior.data, {
				"binding.json": b64(600000),
				"inputs.gz": b64(1000),
			});
		const additions = {
			...(target && { "binding.json": b64(20000), "inputs.gz": b64(640000) }),
			[firstNetworkKey]: b64(limit - 1 - (target ? 660000 : 0)),
		};
		const text = JSON.stringify(prior);
		const start = firstNetworkSnapshot(text, name);
		const op = firstNetworkUpdate(start, additions);
		const request = JSON.parse(op.request);
		assert.equal(request.metadata.uid, "isolated");
		assert.equal(request.metadata.resourceVersion, "27");
		assert.deepEqual(
			request.data,
			target ? additions : { ...prior.data, ...additions },
		);
		const live = {
			...prior,
			metadata: { ...prior.metadata, resourceVersion: "28" },
			data: { ...prior.data, ...additions },
		};
		const raw = JSON.stringify(live);
		assert.deepEqual(op.received(raw, raw), live);
		const padded = (s, n) => s + " ".repeat(n - Buffer.byteLength(s));
		assert.deepEqual(op.received(padded(raw, full), padded(raw, full)), live);
		assert.throws(
			() => firstNetworkSnapshot(padded(text, full + 1), name),
			error,
		);
		for (const wrong of [
			"",
			raw.slice(0, -1),
			padded(raw, full + 1),
			text,
			...[
				(x) => (x.metadata.uid = "other"),
				(x) => (x.metadata.resourceVersion = "27"),
				(x) => (x.metadata.resourceVersion = "29"),
				(x) => (x.metadata.namespace = "other"),
				(x) => (x.metadata.deletionTimestamp = "now"),
				(x) => (x.metadata.annotations.text = "different"),
				(x) => (x.data.keep = b64(2)),
				(x) => (x.data.keep = "AQ"),
				(x) => (x.data.keep = "QQ=== "),
				(x) => (x.data.keep = "Qg=="),
				(x) => delete x.data[firstNetworkKey],
				(x) => (x.data[firstNetworkKey] = b64(1)),
				(x) => (x.data.more = ""),
			].map((change) => {
				const x = structuredClone(live);
				change(x);
				return JSON.stringify(x);
			}),
		]) {
			assert.throws(() => op.received(wrong, raw), error);
			assert.throws(() => op.received(raw, wrong), error);
		}
		assert.throws(() => firstNetworkUpdate(live, additions), error);
		assert.throws(
			() => firstNetworkUpdate({ ...prior, immutable: true }, additions),
			error,
		);
		assert.throws(
			() =>
				firstNetworkUpdate(
					{ ...prior, data: { ...prior.data, keep: b64(2) } },
					additions,
				),
			error,
		);
		assert.throws(
			() => firstNetworkUpdate(prior, { ...additions, extra: "" }),
			error,
		);
		const largeMeta = structuredClone(prior);
		largeMeta.metadata.annotations.text = "\n".repeat(full / 2);
		assert.throws(() => firstNetworkUpdate(largeMeta, additions), error);
	}
});

test("first network: source and target count the entire binary seal before signing off either transfer", (t) => {
	const { f, scope } = receiptCase(t, "prepare");
	const sample = sealedTestInput(f, scope);
	const overhead = sample.header.length + 68 + sample.bytes.length;
	const limit = 1024 ** 2;
	const error = /PREVIEW_P3_PROTECTED_SOURCE_UNVERIFIED/u;
	for (const n of [
		778240,
		786432,
		limit - 3,
		limit - 2,
		limit - 1,
		limit,
		limit + 1,
	]) {
		const sealed = sealedTestInput(f, scope, {
			bytes: Buffer.from(
				sample.bytes
					.toString()
					.replace("binary-", "binary-" + "A".repeat(n - overhead)),
			),
		});
		const { source, encoded } = sealed.input;
		assert.equal(Buffer.from(encoded, "base64").length, n);
		assert.equal(encoded.length, 4 * Math.ceil(n / 3));
		const { locked } = networkReceipt(f, scope, undefined, false, sealed);
		const open = () =>
			isolatedScope.firstNetworkAfterUpdate(
				scope,
				sealed.input,
				locked.networkEvidence,
				f.now,
			);
		if (n > limit) assert.throws(open, invalid);
		else assert.deepEqual(open().bytes, sealed.bytes);
		for (const name of ["p3-input-source", "p3-deploy-input"]) {
			const target = name === "p3-deploy-input";
			const metadata = {
				namespace: "agent-infra-preview-control",
				name,
				uid: source.uid,
				resourceVersion: "27",
			};
			const before = {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata,
				data: { keep: "YQ==" },
			};
			const additions = {
				[firstNetworkKey]: encoded,
				...(target && { "binding.json": "Yg==", "inputs.gz": "Yw==" }),
			};
			const prepare = () =>
				firstNetworkUpdate(
					firstNetworkSnapshot(JSON.stringify(before), name),
					additions,
				);
			if (n + (target ? 3 : 1) > limit) {
				assert.throws(prepare, error);
				continue;
			}
			const op = prepare();
			const reply = {
				...before,
				metadata: { ...metadata, resourceVersion: "28" },
				data: { ...before.data, ...additions },
			};
			const raw = JSON.stringify(reply);
			assert.equal(
				op.received(raw, JSON.stringify(reply, null, 4)).data[firstNetworkKey],
				encoded,
			);
			assert.throws(() => op.received(raw.slice(0, -1), raw), error);
			assert.throws(() => op.received(raw, raw.slice(0, -1)), error);
		}
	}
});

test("first network v7 fixes the 21-hour lifetime before writing, on reopen and on the signed record", (t) => {
	const { f, scope, signed } = receiptCase(t, "prepare");
	const {
		firstNetworkBeforeUpdate: before,
		inspectFirstNetwork: inspect,
		firstNetworkAfterUpdate: after,
		verifyFirstNetwork: verify,
	} = isolatedScope;
	const { observedAt, expiresAt } = signed.record;
	const cutoff = at(68, 55);
	assert.equal(expiresAt - observedAt, 75_600_000);
	assert(
		expiresAt > scope.applyDeadline &&
			expiresAt > scope.measurement.previousStop,
	);
	const input = (sealed) => ({
		...sealed.input,
		source: { ...sealed.input.source, resourceVersion: "27" },
	});
	const seal = (observedAt, expiresAt) => {
		const value = {
			observedAt: new Date(observedAt),
			expiresAt: new Date(expiresAt),
		};
		return sealedTestInput(f, scope, {
			bytes: Buffer.from(JSON.stringify(value, null, 2) + "\n"),
		});
	};
	const evidence = (sealed, change) =>
		networkReceipt(f, scope, change, false, sealed).locked.networkEvidence;
	for (const delta of [-1, 0, 1]) {
		const sealed = seal(observedAt, expiresAt + delta);
		const raw = evidence(sealed, (v) => {
			v.expiresAt += delta;
		});
		const checks = [
			() => before(scope, input(sealed)),
			() => inspect(scope, sealed.input),
			() => verify(scope, raw, f.now),
			() => after(scope, sealed.input, raw, f.now),
		];
		for (const check of checks) {
			if (delta === 0) assert(check());
			else assert.throws(check);
		}
		const other = seal(observedAt + 1, expiresAt + 1);
		assert.throws(
			() => after(scope, other.input, evidence(other), f.now),
			invalid,
		);
		const checked = evidence(sealed, (v) => {
			v.checkedAt = cutoff + delta;
		});
		t.mock.timers.setTime(cutoff + delta);
		if (delta < 0) {
			assert.deepEqual(
				before(scope, input(signed.sealed)),
				signed.sealed.bytes,
			);
			assert.equal(verify(scope, checked, Date.now()).checkedAt, Date.now());
		} else {
			assert.throws(() => before(scope, input(signed.sealed)), invalid);
			assert.throws(() => verify(scope, checked, Date.now()));
		}
		t.mock.timers.setTime(f.now);
	}
	const raw = evidence(signed.sealed, (v) => {
		v.until = f.now + 1;
	});
	assert.equal(verify(scope, raw, f.now).expiresAt, expiresAt);
	assert.throws(() => verify(scope, raw, f.now + 1));
	assert.throws(() => verify(scope, raw, f.now + 2));
});

test("first network: source RV, sealed evidence and independent installation signatures cannot be substituted", (t) => {
	const { f, scope } = receiptCase(t, "prepare");
	const { firstNetworkBeforeUpdate: before, firstNetworkAfterUpdate: after } =
		isolatedScope;
	const sealed = sealedTestInput(f, scope);
	const { input, header, bytes } = sealed;
	const rv0 = { uid: input.source.uid, resourceVersion: "27" };
	const initial = { ...input, source: rv0 };
	const original = networkReceipt(f, scope, undefined, false, sealed);
	const raw = original.locked.networkEvidence;
	assert.equal(
		Buffer.from(input.encoded, "base64").length,
		4 + header.length + bytes.length + 64,
	);
	assert.deepEqual(before(scope, initial), bytes);
	const at = (item = input, statement = raw, time = f.now) =>
		after(scope, item, statement, time);
	assert.deepEqual(at().original, rv0);
	assert.deepEqual(at().bytes, bytes);
	const { previousNetworkSource } = isolatedScope;
	const history = (
		proof = original,
		run = proof.baseline.record.run,
		source = input,
	) =>
		previousNetworkSource(
			scope,
			proof.baseline.record.actorId,
			run,
			f.now,
			proof.baseline.raw,
			proof.locked,
			source,
		);
	assert.deepEqual(history(), rv0);
	assert.throws(
		() => history(original, original.baseline.record.run + 1),
		invalid,
	);
	assert.throws(
		() =>
			history(original, original.baseline.record.run, {
				...input,
				source: rv0,
			}),
		invalid,
	);
	assert.throws(
		() =>
			history({
				...original,
				locked: { ...original.locked, networkEvidenceId: 991 },
			}),
		invalid,
	);
	assert.throws(() => before(scope, input), invalid);
	assert.throws(() => at(initial), invalid);
	assert.throws(() => at(input, raw, original.record.until), invalid);
	assert.throws(() => at(input, raw, original.record.checkedAt - 1), invalid);
	assert.throws(() => at(input, original.run.body), invalid);
	assert.throws(
		() => at(input, networkReceipt(f, scope).locked.networkEvidence),
		invalid,
	);
	for (const key of ["uid", "resourceVersion"])
		assert.throws(
			() =>
				at({
					...input,
					source: { ...input.source, [key]: input.source[key] + "1" },
				}),
			invalid,
		);
	for (const key of Object.keys(input.configuration))
		assert.throws(
			() =>
				at({
					...input,
					configuration: { ...input.configuration, [key]: "other" },
				}),
			invalid,
		);
	for (const changeHeader of [
		(x) => (x.purpose = "6045-p3-first-submit-source-version-v1"),
		(x) => (x.measurement = x.executor),
		(x) => (x.executor = x.measurement),
		(x) => x.reservedAt++,
		(x) => (x.packageSha256 = "c".repeat(64)),
		(x) => (x.uid = f.namespaceUid),
		(x) => (x.installationId = f.namespaceUid),
		(x) => (x.materialVersion = x.configurationVersion),
		(x) => (x.nonce = "short"),
		(x) => (x.attested = true),
	]) {
		const tampered = sealedTestInput(f, scope, {
			nonce: sealed.nonce,
			changeHeader,
		});
		assert.throws(() => at(tampered.input), invalid);
	}
	for (const options of [
		{ signature: sealed.signature },
		{ foreign: true },
		{ changeVersion: (x) => (x.uid = f.namespaceUid) },
		{ changeVersion: (x) => (x.resourceVersion = "29") },
		{ changeVersion: (x) => (x.record = { ...x.record, p: x.record.p + 1 }) },
		{
			changeVersion: (x) => {
				x.record = { ...x.record };
				delete x.record.p;
			},
		},
		{ changeVersion: (x) => (x.record = { ...x.record, checkedAt: f.now }) },
		{ changeVersion: (x) => (x.purpose = "6045-p3-first-submit-seal-v1") },
	])
		assert.throws(
			() =>
				at(
					input,
					networkReceipt(f, scope, undefined, false, sealed, options).locked
						.networkEvidence,
				),
			invalid,
		);
	assert.throws(
		() =>
			at(
				sealedTestInput(f, scope, { nonce: sealed.nonce, foreign: true }).input,
			),
		invalid,
	);
	assert.throws(
		() =>
			at(
				sealedTestInput(f, scope, { nonce: sealed.nonce, duplicateNonce: true })
					.input,
			),
		invalid,
	);
	assert.throws(
		() =>
			at(
				sealedTestInput(f, scope, {
					nonce: sealed.nonce,
					bytes: Buffer.alloc(0),
				}).input,
			),
		invalid,
	);
	const envelope = Buffer.from(input.encoded, "base64");
	for (const offset of [
		0,
		3,
		5,
		4 + header.length,
		envelope.length - 65,
		envelope.length - 1,
	]) {
		const copy = Buffer.from(envelope);
		copy[offset] ^= 1;
		assert.throws(
			() => at({ ...input, encoded: copy.toString("base64") }),
			invalid,
		);
	}
	for (const changed of [
		input.encoded + "=",
		envelope.subarray(1).toString("base64"),
		bytes.toString("base64"),
		Buffer.concat([envelope, Buffer.alloc(1)]).toString("base64"),
		envelope.subarray(0, -1).toString("base64"),
	])
		assert.throws(() => at({ ...input, encoded: changed }), invalid);
	assert(
		!raw.includes(sealed.nonce) &&
			!raw.includes(input.source.uid) &&
			!raw.includes(input.encoded),
	);
});

function receiptCase(t, action, compareToParent = false, now = submissionTime) {
	const x = p3Release(t);
	const env = x.env;
	if (action === "prepare") env.GH_TOKEN = "inert";
	const f = firstSubmissionFixture({
		execution: env.GITHUB_SHA,
		number: compareToParent ? otherPr : fixturePr,
		now,
	});
	const reference = readReviewedP3Scope(f.get, f.executorSha, action, f.now);
	const signed = networkReceipt(f, reference);
	const proof = signed.baseline;
	env.GITHUB_RUN_ID = String(proof.record.run);
	env.GITHUB_ACTOR_ID = String(proof.record.actorId);
	let history;
	if (action !== "prepare") {
		const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-original-")));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		history = historyFixture(dir, f);
		f.supplier = supplyApplyHistory;
	}
	protectedTree(t, f, undefined, undefined, history?.run);
	const scope = history ? initialScope(f.executorSha, action) : reference;
	return { x, f, scope, env, proof, signed };
}

function frozenCandidate({ f, proof, signed, scope, env }) {
	const clock = reviewedPrepareClock(
		f.executorSha,
		scope.configurationVersion,
		scope.reviewId,
		signed.record.expiresAt,
		env,
	);
	const get = (key) => proof.replies.get(key);
	const remaining = () => 60_000;
	clock.parent(env, get, remaining);
	return clock.candidate(get, remaining);
}

// Count only actual anonymous GETs. Each process receives its own original
// response sequence, not a synthetic quota token passed between steps.
function publicAnswers(f, allowance, dropAt = Number.POSITIVE_INFINITY) {
	const seen = [];
	f.quota = (key) => {
		seen.push(key);
		const left = allowance - seen.length - Number(seen.length >= dropAt);
		return "200 core 60 " + left;
	};
	return seen;
}

function firstPrepareCase(t) {
	const context = receiptCase(t, "prepare");
	const { x, env, scope, signed, proof } = context;
	for (const [key, value] of proof.replies) x.replies.set(key, value);
	const [site, , digest] = env.PREVIEW_SITE_PRECHECK.split("~");
	env.PREVIEW_SITE_PRECHECK = [
		site
			.replace("51/1/", parent + "/1/")
			.replace("install/50/", "install/51381248649/"),
		scope.configurationVersion,
		digest,
		signed.record.expiresAt + "." + scope.reviewId,
	].join("~");
	env.GITHUB_OUTPUT = join(env.RUNNER_TEMP, "first-daily-output");
	const plan = join(env.RUNNER_TEMP, "preview-source.json");
	const intent = join(env.RUNNER_TEMP, "preview-prepare-" + parent + "-1.json");
	return { ...context, plan, intent };
}

const nativeTime = (time) => new Date(time).toISOString().replace(".000Z", "Z");

function setSuccess(job, start, finish = start) {
	job.started_at = nativeTime(start);
	job.completed_at = nativeTime(finish);
	for (const step of job.steps) {
		step.started_at = job.started_at;
		step.completed_at = job.started_at;
	}
}

const retiredDaily = [52479549989, 52499396546];
const formerValidator = "aac49d20ff401fd992bb14bc7be84daacd5d1e82";

test("first Candidate Freeze binds the run and artifact to C before planning and rejects both retired runs", async (t) => {
	const { x, f, plan, intent, signed } = firstPrepareCase(t);
	const { daily, item, decision, root, artifactPath } = signed.candidate;
	const seen = [];
	const api = x.actions.api;
	x.actions.api = (path, ...args) => {
		if (path === root || path === artifactPath) seen.push(path);
		return api(path, ...args);
	};
	assert.equal(root, "actions/runs/52524255925");
	for (const [object, field, wrong, reads] of [
		[daily, "head_sha", formerValidator, 1],
		[item.workflow_run, "head_sha", formerValidator, 2],
		[daily, "head_sha", f.submission.base, 1],
		[item.workflow_run, "head_sha", f.submission.base, 2],
		...retiredDaily.flatMap((id) => [
			[daily, "id", id, 1],
			[item.workflow_run, "id", id, 2],
			[
				decision,
				"body",
				decision.body.replace(String(daily.id), String(id)),
				2,
			],
		]),
	]) {
		const saved = object[field];
		assert.notDeepEqual(saved, wrong);
		object[field] = wrong;
		seen.length = 0;
		await assert.rejects(x.select(), { code: "ERR_ASSERTION" });
		assert.deepEqual(seen, [root, artifactPath].slice(0, reads));
		assert.equal(x.dispatches.length + x.mirrorDispatches.length, 0);
		for (const file of [plan, intent, x.parentFile, x.output])
			assert(!fs.existsSync(file));
		object[field] = saved;
	}
	const selected = await x.select();
	assert.deepEqual(selected.firstCandidate.daily, {
		run: 52524255925,
		attempt: 1,
		validatorSha: f.submission.pilot,
		artifact: item.id,
		digest: item.digest,
	});
	assert.equal(x.dispatches.length, 1);
});

test("first Candidate requires complete native precheck and Prepare pages before any plan or dispatch", async (t) => {
	const { x, f, plan, intent, signed } = firstPrepareCase(t);
	const { jobsPath, preparing } = signed.candidate;
	const [prepare, precheck] = preparing.jobs;
	const noWork = async () => {
		await assert.rejects(x.select(), invalid);
		assert.equal(x.dispatches.length + x.mirrorDispatches.length, 0);
		for (const file of [plan, intent, x.parentFile, x.output])
			assert(!fs.existsSync(file));
	};
	for (const [object, field, value] of [
		[precheck, "run_attempt", 2],
		[precheck, "head_sha", f.submission.validator],
		[precheck, "status", "in_progress"],
		[precheck, "conclusion", "cancelled"],
		[precheck, "steps", []],
		[precheck, "completed_at", nativeTime(f.now - 1000)],
		[precheck, "completed_at", nativeTime(f.now - 3000)],
		[prepare, "id", precheck.id],
		[prepare, "started_at", nativeTime(f.now + 1000)],
		[prepare, "status", "completed"],
		[prepare, "completed_at", nativeTime(f.now)],
		[prepare, "run_id", precheck.run_id + 1],
		[preparing, "jobs", [precheck]],
		[preparing, "total_count", 3],
	]) {
		const saved = object[field];
		assert.notDeepEqual(value, saved);
		object[field] = value;
		await noWork();
		object[field] = saved;
	}
	const next = jobsPath + "&page=2";
	const others = Array.from({ length: 99 }, (_, i) => ({
		...prepare,
		id: 900 + i,
		name: "other " + i,
	}));
	x.replies.set(jobsPath, { total_count: 101, jobs: [prepare, ...others] });
	await noWork();
	x.replies.set(next, { total_count: 102, jobs: [precheck] });
	await noWork();
	x.replies.set(next, { total_count: 101, jobs: [prepare] });
	await noWork();
	x.replies.set(next, { total_count: 101, jobs: [precheck] });
	const selected = await x.select();
	assert.equal(x.dispatches.length, 1);
	assert.deepEqual(selected.firstCandidate.preparation, {
		precheckJob: precheck.id,
		prepareJob: prepare.id,
		precheckEnd: Date.parse(precheck.completed_at),
		prepareStart: Date.parse(prepare.started_at),
	});
});

test("first Candidate reserves u plus the original 360 minutes and never renews a queued parent", async (t) => {
	const { x, f, signed, plan, intent } = firstPrepareCase(t);
	const { preparing, item } = signed.candidate;
	const [prepare, precheck] = preparing.jobs;
	const s = Date.parse(precheck.completed_at);
	item.expires_at = nativeTime(f.now + 4 * 60 * minute);
	// Equality uses all 30 + 255 minutes of the mutually exclusive branch.
	// It must fail before a single new child, even with 75 minutes to W.
	for (const delay of [45 * minute, 46 * minute]) {
		prepare.started_at = nativeTime(s + delay);
		t.mock.timers.setTime(s + delay);
		await assert.rejects(x.select(), invalid);
		assert(!fs.existsSync(plan) && !fs.existsSync(intent));
		assert.equal(x.dispatches.length, 0);
	}
	const u = s + 45 * minute - 1000;
	prepare.started_at = nativeTime(u);
	t.mock.timers.setTime(u);
	const selected = await x.select();
	assert.equal(x.dispatches.length, 1);
	assert.equal(selected.firstCandidate.preparation.prepareStart, u);
	assert.equal(selected.firstCandidate.preparation.precheckEnd, s);
	assert.equal(s + 405 * minute - (u + 360 * minute), 1000);
});

test("first Candidate recovery and Resolve independently reject changed native origins and missing first answers", async (t) => {
	const { x, env, signed, intent } = firstPrepareCase(t);
	const { preparing, jobsPath } = signed.candidate;
	const [prepare, precheck] = preparing.jobs;
	const calls = [];
	const api = x.actions.api;
	x.actions.api = (path, ...args) => {
		if (path === jobsPath) calls.push(path);
		return api(path, ...args);
	};
	const selected = await x.select();
	assert.equal(calls.length, 2);
	const checkpoint = fs.readFileSync(intent);
	const source = fs.readFileSync(x.parentFile);
	assert.deepEqual(
		JSON.parse(checkpoint).firstCandidate,
		selected.firstCandidate,
	);
	x.artifacts({ id: Number(parent) }, [
		["preview-parent-source-1", "preview-parent-source.json", selected],
	]);
	const stopped = () => {
		assert.equal(x.dispatches.length, 1);
		assert.equal(x.mirrorDispatches.length, 0);
		assert(!fs.existsSync(x.output) && !fs.existsSync(env.GITHUB_OUTPUT));
	};
	for (const [object, field, wrong] of [
		[prepare, "id", prepare.id + 900],
		[precheck, "id", precheck.id + 900],
		[prepare, "started_at", nativeTime(Date.parse(prepare.started_at) + 1000)],
		[
			precheck,
			"completed_at",
			nativeTime(Date.parse(precheck.completed_at) - 1000),
		],
	]) {
		const saved = object[field];
		object[field] = wrong;
		const offset = calls.length;
		await assert.rejects(x.select());
		await assert.rejects(x.execute());
		assert.equal(calls.length - offset, 2);
		assert.deepEqual(fs.readFileSync(intent), checkpoint);
		assert.deepEqual(fs.readFileSync(x.parentFile), source);
		stopped();
		object[field] = saved;
	}
	const incomplete = JSON.parse(checkpoint);
	delete incomplete.firstCandidate;
	for (const bytes of [undefined, "", JSON.stringify(incomplete)]) {
		if (bytes === undefined) fs.unlinkSync(intent);
		else fs.writeFileSync(intent, bytes);
		await assert.rejects(x.select());
		await assert.rejects(x.execute());
		if (bytes === undefined) assert(!fs.existsSync(intent));
		else assert.equal(fs.readFileSync(intent, "utf8"), bytes);
		stopped();
	}
	fs.writeFileSync(intent, checkpoint);
	fs.unlinkSync(x.parentFile);
	await assert.rejects(x.select());
	assert(!fs.existsSync(x.parentFile));
	stopped();
	fs.writeFileSync(x.parentFile, source);
	x.replies.delete(jobsPath);
	await assert.rejects(x.select(), invalid);
	await assert.rejects(x.execute(), invalid);
	stopped();
	x.replies.set(jobsPath, preparing);
	const offset = calls.length;
	await x.select();
	await x.execute();
	assert.equal(calls.length - offset, 3);
	assert.equal(x.dispatches.length, 1);
});

test("first Candidate a lost child answer consumes the only intent and cannot trigger another POST", async (t) => {
	const { x, intent } = firstPrepareCase(t);
	const api = x.actions.api;
	x.actions.api = (path, ...args) => {
		const answer = api(path, ...args);
		if (path.endsWith("/dispatches")) throw Error("lost first response");
		return answer;
	};
	await assert.rejects(x.select(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	assert.equal(fs.readFileSync(intent, "utf8"), "");
	await assert.rejects(x.select(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.mirrorDispatches.length, 0);
	assert(!fs.existsSync(x.parentFile) && !fs.existsSync(x.output));
});

test("first Candidate an automatic Mirror cannot spend Resolve upload time or fall back to manual", async (t) => {
	const { x, env, signed, f } = firstPrepareCase(t);
	const selected = await x.select();
	x.artifacts({ id: Number(parent) }, [
		["preview-parent-source-1", "preview-parent-source.json", selected],
	]);
	const s = selected.firstCandidate.preparation.precheckEnd;
	signed.candidate.item.expires_at = nativeTime(f.now + 4 * 60 * minute);
	const automatic = x.mirrors.pop();
	let waits = 0;
	await assert.rejects(
		x.execute(() => {
			waits++;
			x.mirrors.push(automatic);
			t.mock.timers.setTime(s + 110 * minute);
		}),
		/PREVIEW_CHILD_TIMEOUT/,
	);
	assert.equal(waits, 1);
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.mirrorDispatches.length, 0);
	assert(!fs.existsSync(x.output) && !fs.existsSync(env.GITHUB_OUTPUT));
});

test("first Candidate accounts for every unfinished Freeze and Resolve read before planning, dispatch and release", async (t) => {
	const { x, f, env, signed, proof, plan, intent } = firstPrepareCase(t);
	const { licensePath, decision } = signed.candidate;
	const { route, row } = proof;
	const noDispatch = () => {
		assert.equal(x.dispatches.length, 0);
		assert(!fs.existsSync(x.parentFile) && !fs.existsSync(intent));
	};
	// A late drop on any of the first eight answers must stop before planSource.
	for (let n = 1; n < 12; n++) {
		const seen = publicAnswers(f, 12, n);
		await assert.rejects(x.select(), invalid);
		assert.equal(seen.length, n);
		if (n <= 8) assert(!fs.existsSync(plan));
		noDispatch();
	}
	const page = (key, rows) => f.responses.set(key, rows);
	const fullReceipt = [
		...Array.from({ length: 19 }, (_, i) => row(i + 1, "other")),
		signed.issue,
	];
	const fullPermit = Array.from({ length: 100 }, (_, i) => ({
		...decision,
		id: i + 1,
		body: "other",
		url: decision.url.replace(String(decision.id), String(i + 1)),
	}));
	page(route + 1, fullReceipt);
	page(route + 2, [signed.run]);
	page(licensePath + 1, fullPermit);
	page(licensePath + 2, [decision]);
	// An earlier reply reduced the estimate to the short-page minimum.
	// Later, higher headers cannot renew it when a full page is observed.
	let replies = 0;
	f.quota = () => "200 core 60 " + (++replies === 2 ? 10 : 59);
	await assert.rejects(x.select(), invalid);
	assert.equal(replies, 4);
	noDispatch();
	// One more receipt page is needed in both rounds. The permit page
	// becomes mandatory as soon as the first hundred rows arrive.
	for (const [allowance, count] of [
		[13, 4],
		[14, 9],
	]) {
		const seen = publicAnswers(f, allowance);
		await assert.rejects(x.select(), invalid);
		assert.equal(seen.length, count);
		noDispatch();
	}
	const freeze = publicAnswers(f, 15);
	const selected = await x.select();
	assert.equal(freeze.length, 15);
	assert.equal(freeze.filter((key) => key === route + 2).length, 2);
	assert.equal(selected.firstCandidate.permitCommentId, signed.record.p);
	assert.equal(x.dispatches.length, 1);
	x.artifacts({ id: Number(parent) }, [
		["preview-parent-source-1", "preview-parent-source.json", selected],
	]);
	page(route + 1, [signed.issue, signed.run]);
	page(licensePath + 1, [decision]);
	for (const [allowance, ok] of [
		[7, false],
		[8, true],
	]) {
		const seen = publicAnswers(f, allowance);
		if (ok) await x.select();
		else await assert.rejects(x.select(), invalid);
		assert.equal(seen.length, ok ? 8 : 1);
		assert.equal(x.dispatches.length, 1);
	}
	const noOutput = () => {
		assert.equal(x.mirrorDispatches.length, 0);
		assert(!fs.existsSync(x.output) && !fs.existsSync(env.GITHUB_OUTPUT));
	};
	for (let n = 1; n < 13; n++) {
		const seen = publicAnswers(f, 13, n);
		await assert.rejects(x.execute(), invalid);
		assert.equal(seen.length, n);
		noOutput();
	}
	const automatic = x.mirrors.pop();
	const pending = publicAnswers(f, 13);
	let polls = 0;
	await assert.rejects(
		x.execute(() => {
			if (++polls === 3) throw Error("automatic mirror still absent");
		}),
		/automatic mirror still absent/,
	);
	assert.equal(pending.length, 8);
	noOutput();
	x.mirrors.push(automatic);
	page(route + 1, fullReceipt);
	page(licensePath + 1, fullPermit);
	const short = publicAnswers(f, 16);
	await assert.rejects(x.execute(), invalid);
	assert.equal(short.length, 9);
	noOutput();
	const resolve = publicAnswers(f, 17);
	await x.execute();
	assert.equal(resolve.length, 17);
	for (const key of [route + 2, licensePath + 2])
		assert.equal(resolve.filter((value) => value === key).length, 2);
	assert.equal(x.mirrorDispatches.length, 0);
	assert.equal(x.dispatches.length, 1);
	assert(fs.existsSync(x.output) && fs.existsSync(env.GITHUB_OUTPUT));
});

test("first Candidate Freeze locks the signed ID, unique original before merge and exact Daily before planning", (t) => {
	const context = receiptCase(t, "prepare");
	const { f, signed } = context;
	const { licensePath, decision, daily, item } = signed.candidate;
	const page = (i, rows) => f.responses.set(licensePath + i, rows);
	const select = () => frozenCandidate(context);
	assert.equal(
		Date.parse(decision.created_at) - Date.parse(daily.updated_at),
		7000,
	);
	assert.equal(f.mergedAt - Date.parse(decision.created_at), 3000);
	const first = select();
	assert.equal(first.permitCommentId, signed.record.p);
	assert.equal(first.daily.artifact, item.id);
	assert.equal(first.daily.digest, item.digest);
	const copy = (id, body = decision.body) => ({
		...decision,
		id,
		body,
		url: decision.url.replace(String(decision.id), String(id)),
		html_url: decision.html_url.replace(String(decision.id), String(id)),
	});
	const full = Array.from({ length: 99 }, (_, n) => copy(n + 1, "unrelated"));
	page(1, [...full, decision]);
	assert.throws(select);
	page(2, []);
	assert.deepEqual(select(), first);
	page(2, [copy(decision.id + 1)]);
	assert.throws(select);
	const stamp = (created_at) => ({
		...decision,
		created_at,
		updated_at: created_at,
	});
	for (const bad of [
		[],
		[copy(decision.id + 1)],
		[{ ...decision, updated_at: daily.updated_at }],
		[stamp(item.created_at)],
		[stamp(daily.updated_at)],
		[stamp(new Date(f.mergedAt).toISOString().replace(".000Z", "Z"))],
		[{ ...decision, user: { ...decision.user, id: 10 } }],
		[{ ...decision, user: { ...decision.user, login: "other" } }],
		[
			{
				...decision,
				issue_url: decision.issue_url.replace(
					String(f.submission.number),
					"6182",
				),
			},
		],
		...[
			decision.body.replace(String(item.id), "0" + item.id),
			decision.body.replace(String(daily.id), String(daily.id + 1)),
			decision.body.replace(item.digest, item.digest.toUpperCase()),
			decision.body.replace(f.reviewedHead, f.executorSha),
			decision.body.replace("\n", "\nmore\n"),
			decision.body.split("\n")[1],
			decision.body + "\n" + decision.body,
		].map((text) => [copy(decision.id, text)]),
	]) {
		page(1, bad);
		let planned = 0;
		assert.throws(() => {
			select();
			planned++;
		});
		assert.equal(planned, 0);
	}
	page(1, [decision]);
	f.pageLinks = (path) =>
		path === licensePath + 1 ? '<next>; rel="next"' : "";
	assert.throws(select);
	delete f.pageLinks;
	assert.deepEqual(select(), first);
});

async function candidateCase(t) {
	const { firstP3Candidate, reuseP3Admission, runReleaseAdmission } =
		await import("../deploy/release/release-candidate.mjs");
	const { p3Branch } = await import("../deploy/ack/preview-p3-sequence.ts");
	const ctx = receiptCase(t, "prepare");
	const { f, scope, signed, proof, env } = ctx;
	const { daily, item, jobs, jobsPath } = signed.candidate;
	const sha = scope.sourceSha;
	const repo = env.GITHUB_REPOSITORY;
	const frozen = frozenCandidate(ctx);
	const release = {
		source: {
			repository: repo,
			sha,
			previewSlot: "p3",
			branchSha256: p3Branch,
			releaseRun: 71,
			attempt: 1,
		},
		manifests: {
			worker: {
				commitSha: sha,
				images: {
					worker: {
						repository: "ghcr.io/agoraio-extensions/agent-infra/worker",
						digest: "sha256:" + "a".repeat(64),
					},
				},
			},
		},
	};
	const original = {
		slot: "p3",
		previewSlot: "p3",
		sourceSha: sha,
		branchSha256: p3Branch,
		mainSha: f.executorSha,
		browserDeclarationSha256: proof.record.browserDeclarationSha256,
		parentRunId: proof.record.run,
		parentAttempt: 1,
		p3Stage: "install",
		previousRun: 51381248649,
		prepareRunId: 71,
		prepareHeadSha: f.executorSha,
		prepareOrigin: "dispatched",
		prepareAttempt: 1,
		firstCandidate: frozen,
	};
	const appHead = "7".repeat(40);
	const pull = {
		number: 6043,
		head: { sha: appHead, ref: "app", repo: { id: 7 } },
		merge_commit_sha: sha,
		merged_at: daily.created_at,
		base: { ref: "main", repo: { full_name: repo } },
	};
	const ci = {
		id: 96,
		run_attempt: 1,
		head_sha: appHead,
		head_branch: "app",
		path: ".github/workflows/ci.yml",
		event: "pull_request",
		head_repository: { id: 7 },
		pull_requests: [{ number: 6043 }],
		status: "completed",
		conclusion: "success",
	};
	const gate = {
		name: "PR Gate",
		head_sha: appHead,
		id: 97,
		conclusion: "success",
	};
	const child = {
		...daily,
		id: 71,
		head_sha: f.executorSha,
		display_title: "preview-images | p3",
		path: ".github/workflows/prepare-preview-images.yml",
	};
	const firstPage = { total_count: 1, workflow_runs: [daily] };
	const routes = new Map([
		...f.responses,
		...proof.replies,
		["actions/runs/71", child],
		["compare/" + sha + "...main?per_page=1", { status: "ahead" }],
		["commits/" + sha + "/pulls?per_page=100", [[pull]]],
		["pulls/6043", pull],
		[
			"actions/workflows/ci.yml/runs?event=pull_request&head_sha=" +
				appHead +
				"&per_page=100",
			[{ total_count: 1, workflow_runs: [ci] }],
		],
		[
			"actions/runs/96/jobs?filter=latest&per_page=100",
			[{ total_count: 1, jobs: [gate] }],
		],
		[
			"actions/workflows/daily-gate.yml",
			{ path: daily.path, id: daily.workflow_id },
		],
		[
			"actions/workflows/" +
				daily.workflow_id +
				"/runs?branch=main&per_page=100",
			firstPage,
		],
	]);
	// The parent was active when frozen. Candidate sees the native success.
	routes.set(jobsPath, jobs);
	const inFlight = jobs.jobs[1];
	Object.assign(inFlight, {
		status: "in_progress",
		conclusion: null,
		completed_at: null,
	});
	const archive = {
		id: item.id,
		digest: item.digest,
		text: JSON.stringify({
			sourceSha: sha,
			validatorSha: daily.head_sha,
			run: String(daily.id),
			attempt: "1",
			result: "success",
		}),
	};
	const uploaded = {
		id: 491,
		digest: "sha256:" + "e".repeat(64),
		run: { id: proof.record.run, head_sha: f.executorSha },
	};
	Object.assign(env, {
		RELEASE_TARGET: "p3",
		FIRST_INSTALL: "true",
		FIRST_DAILY: item.id + " " + item.digest,
		UPLOADED_CANDIDATE_ID: String(uploaded.id),
		UPLOADED_CANDIDATE_DIGEST: uploaded.digest.slice(7),
	});
	const requests = [];
	const artifacts = [];
	const reader = {
		read(id, name, file) {
			artifacts.push([id, name, file]);
			assert.equal(id, proof.record.run);
			if (
				name === "preview-parent-source-1" &&
				file === "preview-parent-source.json"
			)
				return JSON.stringify(original);
			assert.deepEqual(
				[name, file],
				["preview-release-1", "preview-release.json"],
			);
			return JSON.stringify(release);
		},
		readVerified(id, name, file) {
			artifacts.push([id, name, file]);
			if (file === "daily.json") {
				assert.deepEqual([id, name], [daily.id, item.name]);
				return archive;
			}
			assert.deepEqual(
				[id, name, file],
				[proof.record.run, "release-candidate-p3-1", "release-candidate.json"],
			);
			return uploaded;
		},
	};
	const access = () => {
		let deadline = Number.POSITIVE_INFINITY;
		requests.length = 0;
		artifacts.length = 0;
		return {
			reader,
			deadline: () => deadline,
			remaining: () => Math.min(30 * minute, deadline - Date.now()),
			limit: (v) => {
				deadline = Math.min(v, deadline);
			},
			api: (key, flags = []) => {
				requests.push(key);
				assert(!flags.includes("-f") && !key.includes("dispatches"));
				assert(routes.has(key), key);
				return structuredClone(routes.get(key));
			},
		};
	};
	env.GITHUB_OUTPUT = join(env.RUNNER_TEMP, "admission-output");
	const output = join(env.RUNNER_TEMP, "release-candidate.json");
	const run = (phase, options) =>
		runReleaseAdmission(release, { ...env, ...options }, phase, access());
	return {
		...signed.candidate,
		f,
		env,
		frozen,
		original,
		release,
		reader,
		access,
		firstP3Candidate,
		reuseP3Admission,
		run,
		output,
		requests,
		artifacts,
		child,
		gate,
		ci,
		firstPage,
		archive,
		uploaded,
		routes,
		inFlight,
	};
}

test("first Candidate missing projections, a late Prepare and missing jobs fail before business or any upload", async (t) => {
	const {
		run,
		output,
		requests,
		artifacts,
		env,
		jobs,
		jobsPath,
		routes,
		frozen,
		f,
	} = await candidateCase(t);
	const noBusiness = (options) => {
		assert.throws(() => run(undefined, options));
		assert(!fs.existsSync(output) && !fs.existsSync(env.GITHUB_OUTPUT));
		assert(requests.every((path) => path === jobsPath));
		assert(artifacts.every(([, name]) => name === "preview-parent-source-1"));
	};
	noBusiness({ FIRST_DAILY: "" });
	noBusiness({ FIRST_DAILY: undefined });
	noBusiness({ FIRST_INSTALL: "false", FIRST_DAILY: "" });
	noBusiness({ FIRST_INSTALL: undefined, FIRST_DAILY: "" });
	noBusiness({ FIRST_INSTALL: "false" });
	noBusiness({
		GITHUB_REF_PROTECTED: "false",
		FIRST_INSTALL: "false",
		FIRST_DAILY: "",
	});
	noBusiness({
		GITHUB_WORKFLOW_REF: "other",
		FIRST_INSTALL: "false",
		FIRST_DAILY: "",
	});
	noBusiness({ GITHUB_EVENT_NAME: "workflow_call" });
	noBusiness({ GITHUB_RUN_ATTEMPT: "2" });
	routes.delete(jobsPath);
	noBusiness();
	assert.deepEqual(requests, [jobsPath]);
	routes.set(jobsPath, { ...jobs, total_count: 4 });
	noBusiness();
	routes.set(jobsPath, jobs);
	const [prepare, candidate] = jobs.jobs;
	prepare.conclusion = "cancelled";
	noBusiness();
	prepare.conclusion = "success";
	for (const delay of [120 * minute, 120 * minute + 1000]) {
		const finish = frozen.preparation.precheckEnd + delay;
		prepare.completed_at = nativeTime(finish);
		candidate.started_at = prepare.completed_at;
		t.mock.timers.setTime(finish);
		noBusiness();
		assert.deepEqual(requests, [jobsPath]);
		assert.equal(artifacts.length, 0);
	}
	assert(f.now < Date.now());
});

test("first Candidate finds a unique successful artifact for each retired run and still rejects its number", async (t) => {
	const {
		run,
		env,
		output,
		daily,
		firstPage,
		item,
		routes,
		artifactPath,
		requests,
		artifacts,
	} = await candidateCase(t);
	for (const id of retiredDaily) {
		const path = artifactPath.replace(String(daily.id), String(id));
		const other = {
			...daily,
			id,
			url: daily.url.replace(String(daily.id), String(id)),
		};
		const artifact = {
			...item,
			id: item.id + retiredDaily.indexOf(id) + 1,
			workflow_run: { ...item.workflow_run, id },
		};
		firstPage.workflow_runs = [other];
		routes.set(path, { total_count: 1, artifacts: [artifact] });
		assert.equal(other.status, "completed");
		assert.equal(other.conclusion, "success");
		assert.equal(other.run_attempt, 1);
		assert.equal(artifact.expired, false);
		assert.equal(artifact.workflow_run.id, other.id);
		assert.equal(artifact.workflow_run.head_sha, other.head_sha);
		assert.throws(() => run(), /PREVIEW_P3_SEQUENCE_UNVERIFIED/);
		assert.equal(requests.at(-1), path);
		assert.equal(requests.filter((key) => key === path).length, 1);
		assert(!artifacts.some(([, , file]) => file === "daily.json"));
		assert(!requests.some((key) => key.includes("/dispatches")));
		assert(!fs.existsSync(output) && !fs.existsSync(env.GITHUB_OUTPUT));
	}
});

test("first Candidate no failed or substituted Daily can emit a failure receipt, issue a dispatch or upload", async (t) => {
	const {
		env,
		run,
		output,
		requests,
		firstPage,
		daily,
		item,
		archive,
		gate,
		f,
	} = await candidateCase(t);
	assert.equal(daily.id, 52524255925);
	assert.equal(daily.head_sha, f.submission.pilot);
	assert.notEqual(daily.head_sha, f.submission.base);
	assert.equal(item.workflow_run.head_sha, f.submission.pilot);
	assert.notEqual(daily.head_sha, f.submission.validator);
	for (const [object, key, value] of [
		[daily, "conclusion", "failure"],
		[daily, "head_sha", f.submission.validator],
		[daily, "head_sha", f.submission.base],
		[item.workflow_run, "head_sha", f.submission.base],
		[firstPage, "workflow_runs", [{ ...daily, head_sha: f.submission.base }]],
		[archive, "text", archive.text.replace(daily.head_sha, f.submission.base)],
		[daily, "head_sha", formerValidator],
		[item.workflow_run, "head_sha", formerValidator],
		[firstPage, "workflow_runs", [{ ...daily, head_sha: formerValidator }]],
		[archive, "text", archive.text.replace(daily.head_sha, formerValidator)],
		[daily, "run_attempt", 2],
		...retiredDaily.flatMap((id) => [
			[daily, "id", id],
			[item.workflow_run, "id", id],
			[archive, "text", archive.text.replace(String(daily.id), String(id))],
		]),
		[gate, "conclusion", "failure"],
		[item, "expired", true],
		[archive, "text", "{}"],
	]) {
		const saved = object[key];
		assert.notDeepEqual(value, saved);
		object[key] = value;
		assert.throws(() => run(), key);
		assert(!fs.existsSync(output) && !fs.existsSync(env.GITHUB_OUTPUT));
		assert(!requests.some((p) => p.includes("/dispatches")));
		object[key] = saved;
	}
});

test("first Candidate exact upload cutoff and fresh confirmation share the native Prepare completion", async (t) => {
	const { f, env, run, output, requests, uploaded, jobs, item, frozen } =
		await candidateCase(t);
	const [prepare, candidate] = jobs.jobs;
	// The last representable whole second in W is valid, even if the job
	// spent practically all its time in the original build and mirror.
	const finish = frozen.preparation.precheckEnd + 120 * minute - 1000;
	prepare.completed_at = nativeTime(finish);
	candidate.started_at = prepare.completed_at;
	item.expires_at = nativeTime(f.now + 4 * 60 * minute);
	t.mock.timers.setTime(finish);
	run();
	const before = finish + 30 * minute;
	assert.equal(
		fs.readFileSync(env.GITHUB_OUTPUT, "utf8"),
		"first_upload_before=" + before + "\n",
	);
	uploaded.text = fs.readFileSync(output, "utf8");
	assert.equal(JSON.parse(uploaded.text).status, "queued");
	assert.throws(() => run("upload"));
	env.FIRST_UPLOAD_BEFORE = String(before);
	t.mock.timers.setTime(before - 1000);
	run("upload");
	assert.deepEqual(requests, []);
	run("confirm");
	assert.equal(
		requests[0],
		"actions/runs/" + env.GITHUB_RUN_ID + "/attempts/1/jobs?per_page=100",
	);
	t.mock.timers.setTime(before);
	assert.throws(() => run("upload"));
	assert.throws(() => run("confirm"));
	assert.equal(fs.readFileSync(output, "utf8"), uploaded.text);
});

test("first Candidate uses the completed Daily twice, preserves the app Gate, and verifies the actual uploaded result", async (t) => {
	const {
		f,
		release,
		env,
		reader,
		access,
		firstP3Candidate,
		reuseP3Admission,
		jobsPath,
		requests,
		artifacts,
		frozen,
		original,
		uploaded,
		child,
		gate,
		ci,
		daily,
		firstPage,
		page,
		item,
		archive,
		inFlight,
		licensePath,
		decision,
		root,
	} = await candidateCase(t);
	let client;
	const admit = (confirm = false) => {
		client = access();
		return firstP3Candidate(release, env, client, confirm);
	};
	assert.throws(() => reuseP3Admission(release, env, reader));
	const before = f.reads.length;
	const result = admit();
	assert.equal(requests[0], jobsPath);
	assert.equal(client.deadline(), f.now - 1000 + 30 * minute);
	assert.equal(requests.length + 2 * artifacts.length, 37);
	assert.equal(f.reads.length - before, 5);
	assert.deepEqual(result.dailyGate, frozen.daily);
	assert.equal(result.dailyGate.validatorSha, f.submission.pilot);
	assert.equal(JSON.parse(archive.text).validatorSha, f.submission.pilot);
	assert.equal(result.prGate.pull, 6043);
	assert.equal(result.prGate.job, 97);
	uploaded.text = JSON.stringify(result, null, 2);
	assert.deepEqual(admit(true), result);
	assert.equal(requests.length + 2 * artifacts.length, 39);
	for (const confirm of [false, true]) {
		const short = publicAnswers(f, 4);
		assert.throws(() => admit(confirm), invalid);
		assert.equal(short.length, 1);
		assert.equal(artifacts.length, 0);
		const exact = publicAnswers(f, 5);
		assert.deepEqual(admit(confirm), result);
		assert.equal(exact.length, 5);
	}
	delete f.quota;
	const fault = (object, key, value) => {
		const saved = object[key];
		object[key] = value;
		try {
			assert.throws(() => admit(true), key);
			assert(requests.every((name) => !name.includes("/dispatches")));
		} finally {
			object[key] = saved;
		}
	};
	for (const [object, key, value] of [
		[original, "firstCandidate", undefined],
		[original, "previousRun", 50],
		[frozen, "permitCommentId", 42],
		[frozen.daily, "validatorSha", formerValidator],
		[frozen.daily, "validatorSha", f.submission.base],
		[item.workflow_run, "head_sha", formerValidator],
		[archive, "text", archive.text.replace(daily.head_sha, formerValidator)],
		[frozen.preparation, "prepareJob", 1234],
		[frozen.preparation, "precheckJob", 1234],
		[frozen.preparation, "precheckEnd", f.now],
		[frozen.preparation, "prepareStart", f.now],
		[env, "FIRST_INSTALL", "false"],
		[child, "run_attempt", 2],
		[child, "head_sha", daily.head_sha],
		[child, "conclusion", null],
		[gate, "conclusion", "failure"],
		[ci, "conclusion", "cancelled"],
		[env, "FIRST_DAILY", ""],
		[env, "FIRST_DAILY", "0" + env.FIRST_DAILY],
		[daily, "run_attempt", 2],
		[daily, "status", "queued"],
		[daily, "head_sha", f.executorSha],
		[daily, "conclusion", "failure"],
		[firstPage, "total_count", 101],
		[firstPage, "workflow_runs", [{ ...daily, id: daily.id + 1 }]],
		[page, "total_count", 2],
		[item, "expired", true],
		[item, "digest", uploaded.digest],
		[item, "id", 111],
		[archive, "digest", uploaded.digest],
		[archive, "id", 100],
		[archive, "text", "{}"],
		[env, "UPLOADED_CANDIDATE_ID", "0" + uploaded.id],
		[env, "UPLOADED_CANDIDATE_DIGEST", item.digest],
		[uploaded, "text", uploaded.text + "\n"],
		[uploaded, "id", 702],
		[uploaded.run, "id", 71],
		[inFlight, "status", "queued"],
		[inFlight, "run_attempt", 2],
	])
		fault(object, key, value);
	f.responses.set(licensePath + 1, [{ ...decision, id: decision.id + 1 }]);
	assert.throws(() => admit(true));
	f.responses.set(licensePath + 1, [decision]);
	const last = f.now - 1000 + 30 * minute;
	// The full reads above use the real monotonic clock. Only the exact
	// millisecond boundary uses two synchronized, deterministic clocks.
	t.mock.timers.setTime(last - 1);
	let ticks = 0;
	const clock = t.mock.method(performance, "now", () => ticks);
	assert.deepEqual(admit(true), result);
	const publicBefore = f.reads.length;
	clock.mock.mockImplementation(() => {
		ticks += 0.5;
		return ticks;
	});
	assert.throws(() => admit(true));
	assert.equal(f.reads.length, publicBefore);
	assert.equal(artifacts.length, 0);
	clock.mock.restore();
	t.mock.timers.setTime(last);
	assert.throws(() => admit());
	assert.deepEqual(requests, [jobsPath]);
	assert.equal(artifacts.length, 0);
	assert(!requests.includes(root));
});

test("first Candidate Prepare sends only eleven exact contents reads to its own origin in each process", (t) => {
	const ctx = receiptCase(t, "prepare");
	const { f, env, scope } = ctx;
	const check = () => frozenCandidate(ctx);
	const before = f.reads.length;
	const expected = check();
	assert.deepEqual(check(), expected);
	const queries = f.contentsReads.slice(0, 11);
	assert.equal(queries.length, 11);
	assert.equal(new Set(queries).size, 11);
	assert.equal(
		queries.filter((k) =>
			k.startsWith("commits?sha=" + f.executorSha + "&path="),
		).length,
		5,
	);
	assert.deepEqual(queries.slice(5, 7), [
		"commits/" + f.reviewedHead,
		"commits/" + f.executorSha,
	]);
	assert.equal(queries.filter((k) => k.startsWith("contents/")).length, 4);
	assert.deepEqual(f.contentsReads, [...queries, ...queries]);
	assert.equal(f.reads.length - before, 38);
	const token = env.GH_TOKEN;
	delete env.GH_TOKEN;
	assert.throws(check, invalid);
	env.GH_TOKEN = token;
	const reply = (code) => (_, payload) => payload + "\n" + code;
	for (const bad of [
		reply("200 core 60 59|"),
		reply("200 core 1000 9|"),
		reply("401 core 1000 999|"),
		reply('200 core 1000 999|<https://elsewhere.invalid>; rel="next"'),
		reply("302 core 1000 999|"),
		reply("200 core 1000|"),
		() => "",
		() => "{\n200 core 1000 999|",
		() => {
			throw Error("deadline");
		},
	]) {
		const old = f.reads.length;
		f.contentsAnswer = bad;
		assert.throws(check, invalid);
		assert.deepEqual(f.reads.slice(old), [queries[0]]);
	}
	f.contentsAnswer = (_, payload) => payload + "\n200 core 1000 10|";
	assert.deepEqual(check(), expected);
	const original = env.GITHUB_REPOSITORY;
	env.GITHUB_REPOSITORY += "-other";
	const at = f.reads.length;
	assert.throws(check, invalid);
	assert.equal(f.reads.length, at);
	env.GITHUB_REPOSITORY = original;
	const { pr } = submissionAssociation(f);
	const head = pr.head.sha;
	pr.head.sha = head + "/../../other";
	const calls = f.contentsReads.length;
	assert.throws(check, invalid);
	assert.deepEqual(f.contentsReads.slice(calls), queries.slice(0, 2));
	pr.head.sha = head;
	const start = performance.now();
	let elapsed = 0;
	const clock = t.mock.method(performance, "now", () => start + elapsed);
	f.contentsAnswer = (_, payload) => {
		elapsed += 4000;
		return payload + "\n200 core 1000 999|";
	};
	assert.throws(check, invalid);
	assert.equal(elapsed, 20000);
	clock.mock.restore();
	assert.equal(scope.measurement.reservedAt, f.submission.reservedAt);
});

function publicationCase(t) {
	const context = receiptCase(t, "publish");
	const { f, scope, signed, env } = context;
	const { jobsPath, root, artifactPath } = signed.candidate;
	const window = reviewedP3Window(scope, signed.record.expiresAt);
	const start = f.reads.length;
	const record = isolatedScope.firstSubmissionReceipt(
		scope,
		env,
		signed.record.expiresAt,
		undefined,
		{ ...signed.sealed.input, observedAt: signed.record.observedAt },
	);
	assert.equal(record, signed.baseline.raw);
	isolatedScope.currentNetworkRecord(scope);
	assert.deepEqual(f.reads.slice(start), [signed.baseline.route + 1]);
	const verify = (pages = 1) => {
		const offset = f.reads.length;
		window.check();
		assert.deepEqual(f.reads.slice(offset), [
			jobsPath,
			...(pages === 2 ? [jobsPath + "&page=2"] : []),
			root,
			artifactPath,
		]);
	};
	return { ...context, ...signed.candidate, verify };
}

// Each fixture opens its own publication window and keeps that window's
// declining allowance through every fault, recovery and final short read.
function checkPublicationFaults(context, faults, expectedFaultReads) {
	const { f, verify, jobsPath, root, artifactPath } = context;
	const routes = [jobsPath, root, artifactPath];
	verify();
	const start = f.reads.length;
	for (const [object, key, value, reads = 1] of faults) {
		const saved = object[key];
		assert.notDeepEqual(value, saved, key);
		object[key] = value;
		const at = f.reads.length;
		try {
			assert.throws(verify, invalid, key);
			assert.equal(f.reads[at], jobsPath, key);
			assert.deepEqual(f.reads.slice(at), routes.slice(0, reads), key);
		} finally {
			object[key] = saved;
		}
	}
	assert.equal(f.reads.length - start, expectedFaultReads);
	verify();
	const last = f.reads.length;
	f.pageLinks = () => '<next>; rel="next"';
	assert.throws(verify, invalid);
	assert.deepEqual(f.reads.slice(last), [jobsPath]);
	delete f.pageLinks;
	f.quota = () => "200 core 60 1";
	assert.throws(verify, invalid);
	assert.deepEqual(f.reads.slice(last), [jobsPath, jobsPath]);
	// A higher next response cannot fund its own request. The same window
	// stops before jobs, so even the simulated header must stay unread.
	let requested = 0;
	f.quota = () => {
		requested++;
		return "200 core 60 59";
	};
	assert.throws(verify, invalid);
	assert.equal(f.reads.length, last + 2);
	assert.equal(requested, 0);
}

test("first Candidate publication checks original jobs, upload, expanded association and Daily immediately before the patch", (t) => {
	const context = publicationCase(t);
	const { jobs, daily, item } = context;
	const [prepare, candidate] = jobs.jobs;
	checkPublicationFaults(
		context,
		[
			[jobs, "total_count", 4],
			[jobs, "jobs", [prepare, prepare]],
			[candidate, "name", "candidate"],
			[prepare, "run_attempt", 2],
			[candidate, "run_id", daily.id],
			[candidate, "head_sha", daily.head_sha],
			[prepare, "conclusion", "cancelled"],
			[candidate, "status", "in_progress", 3],
			[prepare.steps[1], "conclusion", "failure"],
			[candidate.steps[1], "conclusion", "failure", 3],
			[candidate.steps[2], "conclusion", "failure", 3],
			[candidate.steps[3], "name", "Confirm first p3 Daily unexpanded", 3],
			[candidate, "steps", [...candidate.steps, candidate.steps[3]], 3],
			[candidate.steps[2], "number", 4, 3],
			[jobs.jobs[2], "name", "other precheck"],
			[jobs.jobs[2], "conclusion", "failure"],
			[jobs.jobs[2], "completed_at", candidate.completed_at],
			[jobs.jobs[2].steps[0], "conclusion", "cancelled"],
			[candidate, "started_at", prepare.started_at],
			[candidate, "completed_at", item.expires_at, 3],
		],
		34,
	);
});

test("first Candidate publication checks Daily and artifact faults on an independent original before the patch", (t) => {
	const context = publicationCase(t);
	const { f, daily, item, page } = context;
	checkPublicationFaults(
		context,
		[
			[daily, "run_attempt", 2, 2],
			[daily, "head_sha", f.executorSha, 2],
			[daily, "head_sha", formerValidator, 2],
			[item.workflow_run, "head_sha", formerValidator, 3],
			...retiredDaily.flatMap((id) => [
				[daily, "id", id, 2],
				[item.workflow_run, "id", id, 3],
			]),
			[daily, "conclusion", "failure", 2],
			[item, "id", 42, 3],
			[item, "digest", "sha256:" + "8".repeat(64), 3],
			[item, "expired", true, 3],
			[page, "total_count", 2, 3],
			[page, "artifacts", [item, item], 3],
		],
		36,
	);
});

test("first Candidate publication independently reserves all 360 minutes at the 45 minute queue boundary", (t) => {
	const { f, verify, jobs, jobsPath, item } = publicationCase(t);
	const [prepare, candidate, precheck] = jobs.jobs;
	const s = f.now;
	const tEnd = s + 120 * minute - 1000;
	const u = s + 45 * minute;
	item.expires_at = nativeTime(tEnd + minute);
	t.mock.timers.setTime(tEnd);
	setSuccess(precheck, s - 1000, s);
	setSuccess(candidate, tEnd);
	for (const start of [u, u + 1000]) {
		setSuccess(prepare, start, tEnd);
		const offset = f.reads.length;
		assert.throws(verify, invalid);
		assert.deepEqual(f.reads.slice(offset), [jobsPath]);
	}
	setSuccess(prepare, u - 1000, tEnd);
	verify();
});

test("first Candidate publication independently rejects the exact precheck and Prepare boundaries", (t) => {
	const { f, verify, jobs, jobsPath, item } = publicationCase(t);
	const [prepare, candidate, precheck] = jobs.jobs;
	const D = at(73, 0);
	item.expires_at = nativeTime(D + minute);
	t.mock.timers.setTime(D - 1000);
	const timeline = (s, tEnd) => {
		setSuccess(precheck, s - 1000, s);
		setSuccess(prepare, s, tEnd);
		setSuccess(candidate, tEnd);
	};
	const rejectBeforeDaily = () => {
		const offset = f.reads.length;
		assert.throws(verify, invalid);
		assert.deepEqual(f.reads.slice(offset), [jobsPath]);
	};
	const latest = D - 150 * minute;
	timeline(latest, latest);
	rejectBeforeDaily();
	const s = latest - 1000;
	const W = s + 120 * minute;
	timeline(s, W);
	rejectBeforeDaily();
	timeline(s, W - 1000);
	verify();
});

test("first Candidate publication counts queue through success, rejects equal deadlines and never renews a lost read", (t) => {
	const { f, verify, jobs, jobsPath, root } = publicationCase(t);
	const [prepare, candidate] = jobs.jobs;
	const extra = Array.from({ length: 98 }, (_, n) => ({
		...prepare,
		id: 300 + n,
		name: "other " + n,
	}));
	const next = { total_count: 101, jobs: [candidate] };
	f.responses.set(jobsPath, {
		total_count: 101,
		jobs: [jobs.jobs[2], prepare, ...extra],
	});
	f.pageLinks = (key) => (key === jobsPath ? '<next>; rel="next"' : "");
	assert.throws(verify, invalid);
	f.responses.set(jobsPath + "&page=2", next);
	verify(2);
	next.total_count++;
	assert.throws(verify, invalid);
	next.total_count--;
	next.jobs = [{ ...candidate, id: prepare.id }];
	assert.throws(verify, invalid);
	delete f.pageLinks;
	assert.throws(verify, invalid);
	f.responses.set(jobsPath, jobs);
	const stamp = (time) => new Date(time).toISOString().replace(".000Z", "Z");
	const end = Date.parse(prepare.completed_at) + 30 * minute;
	t.mock.timers.setTime(end + 1000);
	candidate.completed_at = stamp(end);
	assert.throws(verify, invalid);
	candidate.completed_at = stamp(end - 1000);
	verify();
	f.responses.delete(root);
	const index = f.reads.length;
	assert.throws(verify, invalid);
	assert.deepEqual(f.reads.slice(index), [jobsPath, root]);
	t.mock.timers.setTime(at(73, 0));
	const limit = f.reads.length;
	assert.throws(verify, invalid);
	assert.equal(f.reads.length, limit);
});

for (const exact of [false, true]) {
	test(
		"first Candidate publication counts all job pages before either Daily read " +
			(exact ? "exactly" : "one short"),
		(t) => {
			const { f, jobs, jobsPath, verify } = publicationCase(t);
			const [prepare, candidate] = jobs.jobs;
			const others = Array.from({ length: 98 }, (_, n) => ({
				...prepare,
				id: 800 + n,
				name: "other " + n,
			}));
			f.responses.set(jobsPath, {
				total_count: 101,
				jobs: [jobs.jobs[2], prepare, ...others],
			});
			f.responses.set(jobsPath + "&page=2", {
				total_count: 101,
				jobs: [candidate],
			});
			f.pageLinks = (key) => (key === jobsPath ? '<next>; rel="next"' : "");
			const seen = publicAnswers(f, exact ? 4 : 3);
			if (exact) {
				verify(2);
				assert.equal(seen.length, 4);
			} else {
				assert.throws(() => verify(2), invalid);
				assert.deepEqual(seen, [jobsPath]);
			}
		},
	);
}

test("first Candidate policy binds the only protected projection and the post-upload original", async () => {
	const { validateWorkflowDocuments } = await import(
		"../.github/scripts/verify-workflow-policy.mjs"
	);
	const base = join(import.meta.dirname, "../.github/workflows");
	const workflows = Object.fromEntries(
		fs
			.readdirSync(base)
			.filter((name) => /\.ya?ml$/u.test(name))
			.map((name) => [name, parse(fs.readFileSync(join(base, name), "utf8"))]),
	);
	assert.deepEqual(validateWorkflowDocuments(workflows), []);
	for (const change of [
		(j) => {
			delete j.prepare.outputs.first_daily;
		},
		(j) => {
			j.candidate.with.first_daily = "dummy";
		},
		(j) => {
			j.candidate.if = "false";
		},
		(_, c) => {
			c.if = "inputs.first_daily != ''";
		},
		(_, c) => {
			c["continue-on-error"] = true;
		},
		(_, c) => {
			c["timeout-minutes"] = 240;
		},
		(j) => {
			j.candidate.with.first_install =
				"${{ needs.prepare.outputs.first_daily != '' }}";
		},
		(_, c) => {
			delete c.steps[1].env.FIRST_INSTALL;
		},
		(_, c) => {
			c.steps[2].if = "always()";
		},
		(_, c) => {
			delete c.steps[2].env.FIRST_UPLOAD_BEFORE;
		},
		(_, c) => {
			c.steps[3].if = "${{ always() }}";
		},
		(_, c) => {
			delete c.steps[4].env.UPLOADED_CANDIDATE_DIGEST;
		},
		(_, c) => {
			c.steps[4].run = c.steps[1].run;
		},
		(_, c) => {
			c.steps[4].name = "Confirm first p3 Daily";
		},
		(_, c) => {
			c.steps[4].if = "always()";
		},
	]) {
		const copy = structuredClone(workflows);
		change(
			copy["deploy-preview.yml"].jobs,
			copy["release-admission.yml"].jobs.candidate,
		);
		assert(validateWorkflowDocuments(copy).length > 0);
	}
});

for (const compareToParent of [false, true]) {
	test(
		"first receipt locks the comparison through Freeze and handoff from " +
			(compareToParent ? "second PR to first" : "first PR to second"),
		(t) => {
			const { f, scope, env, proof, signed } = receiptCase(
				t,
				"prepare",
				compareToParent,
			);
			const { pr, gate, link } = submissionAssociation(f);
			const other = compareToParent ? fixturePr : otherPr;
			const open = () =>
				reviewedPrepareClock(
					f.executorSha,
					scope.configurationVersion,
					scope.reviewId,
					signed.record.expiresAt,
					env,
				);
			const clock = open();
			const parent = () =>
				clock.parent(
					env,
					(k) => proof.replies.get(k),
					() => 60_000,
				);
			const previous = (review) =>
				isolatedScope.previousNetworkSource(
					review,
					proof.record.actorId,
					proof.record.run,
					f.now,
					proof.raw,
					signed.locked,
					signed.sealed.input,
				);
			assert.equal(previous(scope).resourceVersion, "27");
			parent();
			link.base.sha = f.submission.base;
			assert.throws(parent, invalid);
			pr.base.sha = f.submission.base;
			assert.throws(parent, invalid);
			assert.throws(open, invalid);
			pr.base.sha = link.base.sha = f.submission.migration;
			moveAssociation(f, other);
			assert.throws(parent, invalid);
			assert.throws(open, invalid);
			gate.pull_requests = [];
			assert.throws(parent, invalid);
			const next = readReviewedP3Scope(f.get, f.executorSha, "prepare", f.now);
			assert.notEqual(next.reviewId, scope.reviewId);
			assert.deepEqual(next.measurement, scope.measurement);
			assert.throws(() => previous(next), invalid);
			assert.throws(() =>
				isolatedScope.verifyFirstNetwork(
					next,
					signed.locked.networkEvidence,
					f.now,
				),
			);
		},
	);
}

test("first receipt Freeze requires the original second line, actual identity, ordered time, sole current run and complete unedited pages", (t) => {
	const { f, scope, env, proof, signed } = receiptCase(t, "prepare");
	const { issue, record: attestation } = signed;
	const { row, raw, record, route, list, original, replies } = proof;
	const open = () =>
		reviewedPrepareClock(
			f.executorSha,
			scope.configurationVersion,
			scope.reviewId,
			attestation.expiresAt,
			env,
		);
	const clock = open();
	const parent = (read = (key) => replies.get(key)) =>
		clock.parent(env, read, () => 60_000);
	const firstPage = (rows) => f.responses.set(route + 1, [issue, ...rows]);
	const reject = (rows) => {
		firstPage(rows);
		assert.throws(() => parent(), invalid);
	};
	parent();
	const checkAt = Math.floor(record.checkedAt / 1000) * 1000;
	for (const rows of [
		[],
		[row(1001, raw, checkAt)],
		[row(1001, raw, checkAt - 1000)],
		[row(1001, raw, f.now + 1000)],
		[row(1001, raw + "\n")],
		[row(1001, raw.replace(/\n/g, "\r\n"))],
		[row(1001, " " + raw)],
		[row(1001, raw.replace("6045-p3", "6046-p3"))],
		[row(1001, raw.slice(0, -1))],
		[row(), row(1002)],
		[row(1002), row(1001, "unrelated")],
		[
			{
				...row(),
				updated_at: new Date(f.now).toISOString().replace(".000Z", "Z"),
			},
		],
		[{ ...row(), issue_url: row().issue_url.replace("6045", "6182") }],
		[{ ...row(), id: 1002 }],
		[row(1002)], // identical repost cannot replace the selected original
	])
		reject(rows);
	for (const [field, value] of Object.entries(record)) {
		const altered = releaseReceipt(f, scope, (r) => {
			Object.assign(r, record);
			r[field] = typeof value === "string" ? value + "x" : value + 1;
		});
		firstPage([altered.row()]);
		const fresh = open();
		// A second, still valid checkedAt would only be caught by the pinned original.
		if (field === "checkedAt") reject([row(1001, altered.raw)]);
		else
			assert.throws(
				() =>
					fresh.parent(
						env,
						(k) => replies.get(k),
						() => 60_000,
					),
				invalid,
				field,
			);
	}
	for (const change of [
		(r) => {
			r.until = f.now;
		},
		(r) => {
			r.checkedAt = f.now + 1;
		},
		(r) => {
			r.checkedAt = scope.start - 1;
		},
		(r) => {
			r.until = String(r.until);
		},
		(r) => {
			r.extra = 1;
		},
		(r) => {
			delete r.branch;
		},
	]) {
		const altered = releaseReceipt(f, scope, (r) =>
			change(Object.assign(r, record)),
		);
		firstPage([altered.row()]);
		assert.throws(
			() =>
				open().parent(
					env,
					(k) => replies.get(k),
					() => 60_000,
				),
			invalid,
		);
	}
	const padded = releaseReceipt(
		f,
		scope,
		(r) => Object.assign(r, record),
		(v) => JSON.stringify(v) + " ",
	);
	firstPage([padded.row()]);
	assert.throws(
		() =>
			open().parent(
				env,
				(k) => replies.get(k),
				() => 60_000,
			),
		invalid,
	);
	// Even authentic v1 cannot be used here, alone or paired with a new proof.
	const old = releaseReceipt(f, scope);
	for (const items of [[old.row()], [issue, old.row()], [row()]]) {
		f.responses.set(route + 1, items);
		assert.throws(
			() =>
				open().parent(
					env,
					(k) => replies.get(k),
					() => 60_000,
				),
			invalid,
		);
	}
	const full = [
		...Array.from({ length: 19 }, (_, n) => row(10 + n, "other")),
		issue,
	];
	f.responses.set(route + 1, full);
	assert.throws(() => parent(), invalid); // missing page after a full result
	f.responses.set(route + 2, [row()]);
	parent();
	f.responses.set(route + 2, [row(), row(1002)]);
	assert.throws(() => parent(), invalid);
	f.responses.delete(route + 2);
	firstPage([row()]);
	f.pageLinks = () => '<next>; rel="next"';
	assert.throws(() => parent(), invalid);
	delete f.pageLinks;
	for (const key of [
		"GITHUB_ACTOR_ID",
		"GITHUB_RUN_ID",
		"GITHUB_RUN_ATTEMPT",
		"GITHUB_SHA",
		"GITHUB_REF_PROTECTED",
		"GITHUB_WORKFLOW_REF",
	]) {
		const saved = env[key];
		env[key] += "0";
		assert.throws(() => parent(), invalid, key);
		env[key] = saved;
	}
	for (const patch of [
		{ total_count: 2 },
		{ total_count: 0 },
		{ workflow_runs: [] },
		{ workflow_runs: [original, { ...original, id: original.id + 1 }] },
		...[
			{ run_attempt: 2 },
			{ head_sha: "f".repeat(40) },
			{ status: "cancelled" },
			{ conclusion: "failure" },
			{ id: 5 },
			{ actor: { id: 9 } },
			{ triggering_actor: { id: 9 } },
			{ event: "push" },
			{ head_branch: "other" },
			{ workflow_id: 56 },
			{ head_repository: { full_name: "other" } },
			{ path: "other" },
		].map((fields) => ({ workflow_runs: [{ ...original, ...fields }] })),
	]) {
		let lists = 0;
		assert.throws(
			() =>
				open().parent(
					env,
					(key) => {
						if (key !== proof.path) return replies.get(key);
						lists++;
						return { ...list, ...patch };
					},
					() => 60_000,
				),
			invalid,
		);
		assert.equal(lists, 1);
	}
	assert.throws(
		() =>
			parent(() => {
				throw Error("lost");
			}),
		invalid,
	);
	assert.throws(
		() =>
			clock.parent(
				env,
				(k) => replies.get(k),
				() => 0,
			),
		invalid,
	);
	assert.notEqual(f.executorSha, "f".repeat(40));
	f.responses.get("branches/main").commit.sha = "f".repeat(40);
	assert.throws(() => parent(), invalid);
});

test("first receipt new network proof binds both independent keys, native ID, exact text and review; neither signature supplies V1", (t) => {
	const { f, scope, env, signed } = receiptCase(t, "prepare");
	const { verifyFirstNetwork, checkFirstNetworkRecord } = isolatedScope;
	const make = (change, other) =>
		networkReceipt(
			{ ...f, responses: new Map(f.responses) },
			scope,
			change,
			other,
		);
	const { locked, baseline, issue, run, record } = signed;
	assert.equal(Buffer.byteLength(locked.networkEvidence), 1130);
	assert.equal(Buffer.byteLength(JSON.stringify(record)), 1014);
	for (const p of [
		undefined,
		null,
		"1000000102",
		0,
		-1,
		1.5,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		const other = make((v) => {
			v.p = p;
		});
		assert.throws(() =>
			verifyFirstNetwork(scope, other.locked.networkEvidence, f.now),
		);
	}
	const page = (rows) => f.responses.set(baseline.route + 1, rows);
	const direct = "issues/comments/" + locked.networkEvidenceId;
	const check = () =>
		checkFirstNetworkRecord(scope, locked, f.get, () => f.now);
	const atFreeze = () =>
		reviewedPrepareClock(
			f.executorSha,
			scope.configurationVersion,
			scope.reviewId,
			scope.applyDeadline,
			env,
		).parent(
			env,
			(k) => baseline.replies.get(k),
			() => 60000,
		);
	page([issue]);
	const certified = check();
	assert.equal(certified.until, scope.applyDeadline);
	assert.deepEqual(f.reads.slice(-2), [direct, "branches/main"]);
	const count = f.reads.length;
	certified.check();
	certified.check();
	assert.equal(f.reads.length, count);
	const originalBranch = f.responses.get("branches/main");
	for (const other of [
		undefined,
		{ ...originalBranch, protected: undefined },
		{ ...originalBranch, protected: false },
		{ ...originalBranch, name: "other" },
		{ ...originalBranch, commit: { sha: f.reviewedHead } },
	]) {
		f.responses.set("branches/main", other);
		assert.throws(check);
	}
	f.responses.set("branches/main", originalBranch);
	assert.throws(() => atFreeze(), invalid);
	for (const rows of [
		[],
		[run],
		[issue, issue],
		[issue, run],
		[issue, baseline.row(991, issue.body)],
		[baseline.row(991, issue.body)],
		[{ ...issue, issue_url: issue.issue_url + "1" }],
		[{ ...issue, body: issue.body + " " }],
		[{ ...issue, updated_at: run.created_at }],
		Array.from({ length: 20 }, (_, i) => baseline.row(1 + i, "other")),
	]) {
		page(rows);
		assert.throws(check);
	}
	page([issue]);
	f.responses.delete(direct);
	assert.throws(check);
	f.responses.set(direct, { ...issue, body: "changed" });
	assert.throws(check);
	page([issue, run]);
	f.responses.set(direct, issue);
	assert.throws(() => atFreeze(), invalid); // wrong projection expiry
	const matching = reviewedPrepareClock(
		f.executorSha,
		scope.configurationVersion,
		scope.reviewId,
		record.expiresAt,
		env,
	);
	matching.parent(
		env,
		(k) => baseline.replies.get(k),
		() => 60000,
	); // Freeze only consumes the public signatures
	let lists = 0;
	assert.throws(
		() =>
			matching.parent(
				env,
				(k) =>
					k === baseline.path && ++lists === 2
						? { ...baseline.list, total_count: 2 }
						: baseline.replies.get(k),
				() => 60000,
			),
		invalid,
	);
	for (const mutate of [
		(r) => {
			r.nodes = 3;
		},
		(r) => {
			r.round = 2;
		},
		(r) => {
			r.executor = r.reviewedHead;
		},
		(r) => {
			r.reviewId = "0".repeat(64);
		},
		(r) => {
			r.prepared.attempt = 2;
		},
		(r) => {
			r.until = f.now;
		},
		(r) => {
			r.observedAt = f.mergedAt - 1;
		},
		(r) => {
			r.expiresAt++;
		},
		(r) => {
			r.sameSources = true;
		},
		(r) => {
			r.networkEvidenceId = 990;
		},
		...Object.keys(record)
			.filter((k) => record[k] === true)
			.map((k) => (r) => {
				r[k] = false;
			}),
	]) {
		const altered = make(mutate);
		assert.throws(() =>
			verifyFirstNetwork(scope, altered.locked.networkEvidence, f.now),
		);
	}
	assert.throws(() =>
		verifyFirstNetwork(
			scope,
			make(undefined, true).locked.networkEvidence,
			f.now,
		),
	);
	assert.throws(() => verifyFirstNetwork(scope, baseline.raw, f.now));
});

test("first receipt incompatible role pins and cross-domain signatures fail closed before delivery", async () => {
	for (const [name, peer] of [
		["networkSpki", "spki"],
		["networkSpki", "releaseSpki"],
		["releaseSpki", "spki"],
	]) {
		const changed = await isolatedSubmission(undefined, (pin) => {
			pin[name] = pin[peer];
		});
		const f = firstSubmissionFixture();
		assert.throws(
			() => changed.readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
		);
	}
});

for (const kind of ["exact", "short", "no wait"]) {
	test(
		"first receipt precheck reserves both scans and all three final reads " +
			kind,
		(t) => {
			const { f, scope, env, proof, signed } = receiptCase(t, "precheck");
			const { issue, run, record, sealed } = signed;
			const { route, row } = proof;
			const waiting = kind === "no wait";
			const full = [
				...Array.from({ length: 19 }, (_, i) => row(i + 1, "other")),
				issue,
			];
			f.responses.set(route + 1, waiting ? [issue] : full);
			f.responses.set(route + 2, [run]);
			const sleep = t.mock.method(Atomics, "wait", () =>
				assert.fail("wait before reserving the remaining reads"),
			);
			let rechecks = 0;
			const seen = publicAnswers(f, waiting ? 5 : kind === "exact" ? 7 : 6);
			const check = () =>
				isolatedScope.firstSubmissionReceipt(
					scope,
					env,
					record.expiresAt,
					() => {
						rechecks++;
					},
					{ ...sealed.input, observedAt: record.observedAt },
				);
			if (kind === "exact") {
				assert.equal(check(), proof.raw);
				assert.equal(rechecks, 1);
				assert.equal(seen.length, 7);
				assert.equal(seen.filter((key) => key === route + 2).length, 2);
			} else {
				assert.throws(check, invalid);
				assert.equal(rechecks, 0);
				assert.deepEqual(seen, [route + 1]);
			}
			assert.equal(sleep.mock.callCount(), 0);
		},
	);
}

test("first receipt precheck waits only for a missing receipt after authenticating the fixed proof and rechecks before output", (t) => {
	const { f, scope, env, proof, signed } = receiptCase(t, "precheck");
	const { issue, record, sealed } = signed;
	const { route, row, raw } = proof;
	const page = (rows) => f.responses.set(route + 1, rows && [issue, ...rows]);
	const sleep = t.mock.method(Atomics, "wait", (_memory, index, value, ms) => {
		assert.equal(index, 0);
		assert.equal(value, 0);
		assert.equal(ms, 10_000);
		page([row()]);
		return "timed-out";
	});
	let scans = 0;
	const check = (
		fn = () => {
			scans++;
		},
	) =>
		isolatedScope.firstSubmissionReceipt(scope, env, record.expiresAt, fn, {
			...sealed.input,
			observedAt: record.observedAt,
		});
	const old = releaseReceipt(f, scope);
	assert.throws(
		() =>
			isolatedScope.firstSubmissionReceipt(
				scope,
				env,
				record.expiresAt,
				() => {},
			),
		invalid,
	);
	page([old.row()]);
	assert.throws(() => check(), invalid);
	assert.equal(sleep.mock.callCount(), 0);
	page([]);
	assert.equal(check(), raw);
	assert.equal(scans, 1);
	assert.equal(sleep.mock.callCount(), 1);
	for (const rows of [[row(1001, raw + "\n")], [row(), row(1002)], null]) {
		page(rows);
		assert.throws(() => check(), invalid);
	}
	f.responses.delete(route + 1);
	assert.throws(() => check(), invalid);
	page([row()]);
	assert.throws(() => check(() => page([row(1002)])), invalid);
	page([row()]);
	const { pr, link } = submissionAssociation(f);
	assert.throws(
		() =>
			check(() => {
				pr.base.sha = f.submission.base;
				link.base.sha = f.submission.base;
			}),
		invalid,
	);
	pr.base.sha = f.submission.migration;
	link.base.sha = f.submission.migration;
	assert.equal(check(), raw);
	assert.throws(
		() =>
			check(() => {
				throw Error("source changed");
			}),
		invalid,
	);
	page([row()]);
	assert.throws(
		() =>
			check(() => {
				f.responses.get("branches/main").protected = false;
			}),
		invalid,
	);
	page([]);
	t.mock.method(process, "uptime", () => 510);
	assert.throws(() => check(), invalid);
	assert.equal(sleep.mock.callCount(), 1);
});

test("first receipt precheck cannot wait on a missing seal, changed source, switched ID or conflicting receipt", (t) => {
	const { f, scope, env, signed } = receiptCase(t, "precheck");
	const { issue, run, record, sealed, baseline } = signed;
	const route = baseline.route + 1;
	const page = (rows) => f.responses.set(route, rows);
	let observed;
	const sleep = t.mock.method(Atomics, "wait", () => {
		page(observed);
		return "timed-out";
	});
	const check = (input = sealed.input, again = () => {}) =>
		isolatedScope.firstSubmissionReceipt(scope, env, record.expiresAt, again, {
			observedAt: record.observedAt,
			...input,
		});
	for (const rows of [
		[],
		[run],
		[issue, { ...issue, id: 991 }],
		null,
		[issue, { ...run, body: run.body + "\n" }],
	]) {
		page(rows);
		assert.throws(() => check(), invalid);
	}
	page([issue]);
	assert.throws(
		() =>
			check({
				...sealed.input,
				source: { ...sealed.input.source, resourceVersion: "999" },
			}),
		invalid,
	);
	assert.throws(
		() => check({ ...sealed.input, observedAt: record.observedAt + 1 }),
		invalid,
	);
	assert.equal(sleep.mock.callCount(), 0);
	observed = [{ ...issue, id: 991, url: issue.url.replace("990", "991") }, run];
	assert.throws(() => check(), invalid);
	assert.equal(sleep.mock.callCount(), 1);
	page([issue]);
	observed = [issue, run];
	assert.equal(check(), baseline.raw);
	assert.equal(sleep.mock.callCount(), 2);
	assert.deepEqual(isolatedScope.currentNetworkRecord(scope), {
		networkEvidenceId: issue.id,
		networkEvidence: issue.body,
	});
	for (const fault of [
		() => page([issue]),
		() => page([run]),
		() => page([{ ...issue, body: issue.body + " " }, run]),
		() => {
			throw Error("revoked");
		},
	]) {
		page(observed);
		assert.throws(() => check(sealed.input, fault), invalid);
	}
	assert.equal(sleep.mock.callCount(), 2);
});

test("first delivery Prepare advances only the recorded allocation and respects an earlier real limit", (t) => {
	const { f, env, scope, signed, proof } = receiptCase(
		t,
		"prepare",
		false,
		at(70, 28),
	);
	for (const [name, boundary] of [
		["freeze", at(70, 30)],
		["dispatch", at(70, 40)],
		["freezeOutput", at(71, 9)],
		["resolve", at(71, 15)],
		["resolveOutput", at(72, 20)],
	]) {
		for (const earlier of [0, minute]) {
			const clock = reviewedPrepareClock(
				f.executorSha,
				scope.configurationVersion,
				scope.reviewId,
				name === "dispatch"
					? signed.record.expiresAt
					: scope.applyDeadline - earlier,
				env,
			);
			if (name === "dispatch") {
				assert.throws(() => clock.dispatch(), invalid);
				const narrowed = releaseReceipt(f, scope, (row) =>
					Object.assign(row, proof.record, {
						until: scope.applyDeadline - earlier,
					}),
				);
				f.responses.set(proof.route + 1, [signed.issue, narrowed.row()]);
				clock.parent(
					env,
					(key) => proof.replies.get(key),
					() => 60_000,
				);
			}
			t.mock.timers.setTime(boundary - earlier - 1);
			clock[name]();
			t.mock.timers.setTime(boundary - earlier);
			assert.throws(() => clock[name](), invalid);
			t.mock.timers.setTime(f.now);
		}
	}
});

for (const action of ["precheck", "publish", "apply"]) {
	test(
		"first delivery checks both reviewed trees without a historical PR ref in " +
			action,
		(t) => {
			const dir = fs.realpathSync(
				fs.mkdtempSync(join(tmpdir(), "p3-execution-")),
			);
			t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
			const f = firstSubmissionFixture({
				number: action === "publish" ? otherPr : fixturePr,
			});
			const reference = readReviewedP3Scope(
				f.get,
				f.executorSha,
				action,
				f.now,
			);
			f.reads.length = 0;
			const history = historyFixture(dir, f);
			f.supplier = supplyApplyHistory;
			protectedTree(t, f, undefined, undefined, history.run);
			const left = action === "apply" ? 47 : action === "precheck" ? 7 : 6;
			// One short (including this first response) must fail before Git
			// transfers a pack or reads any protected delivery.
			f.quota = () => "200 core 60 " + (left - 1);
			assert.throws(() => initialScope(f.executorSha, action), invalid);
			assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
			assert.equal(history.calls.length, 0);
			f.reads.length = 0;
			f.quota = (route) =>
				"200 core 60 " + (left - probeRoutes(f).indexOf(route));
			const scope = initialScope(f.executorSha, action);
			assert.deepEqual(scope, reference);
			assert.deepEqual(f.reads, probeRoutes(f));
			assert.equal(
				history.calls.filter((c) => c.args.includes("fetch")).length,
				1,
			);
			assert.deepEqual(
				history.calls.flatMap((c) =>
					c.args.filter((entry) => entry.startsWith("refs/pull/")),
				),
				["refs/pull/" + f.submission.number + "/head:refs/check/head"],
			);
			assert(isolatedScope.isFirstSuccessor(scope));
			assert.equal(scope.merge, f.submission.predecessor);
			if (action !== "apply") return;
			const original = {
				clusterUid: f.clusterUid,
				namespaceUid: f.namespaceUid,
				installationId: f.installationId,
				configurationVersion: scope.configurationVersion,
				materialVersion: scope.materialVersion,
				templateId: "codex",
				validFrom: at(21, 8),
				expiresAt: at(41, 10),
			};
			const { trialUseUntil } = isolatedScope;
			const prior = Date.now();
			t.mock.timers.setTime(original.expiresAt);
			assert.throws(() => trialUseUntil(undefined, original), invalid);
			assert.throws(() => trialUseUntil({ ...scope }, original), invalid);
			assert.throws(() => trialUseUntil(scope, original), invalid);
			t.mock.timers.setTime(prior);
			assert.equal(trialUseUntil(scope, original), at(77, 15));
			for (const diff of [
				{ clusterUid: f.namespaceUid },
				{ namespaceUid: f.clusterUid },
				{ installationId: f.namespaceUid },
				{ configurationVersion: scope.materialVersion },
				{ materialVersion: scope.configurationVersion },
				{ templateId: "unexpected" },
				{ expiresAt: scope.measurement.reservedAt },
				{ expiresAt: at(41, 10) + 1 },
				{ validFrom: at(21, 6) },
				{ validFrom: scope.measurement.reservedAt + 1 },
			])
				assert.throws(
					() => trialUseUntil(scope, { ...original, ...diff }),
					invalid,
				);
			t.mock.timers.setTime(scope.applyDeadline);
			assert.throws(() => trialUseUntil(scope, original), invalid);
			t.mock.timers.setTime(prior);
			supplyExecutorHistory(
				history.checkout,
				f.executorSha,
				f.reviewedHead,
				scope.deadline,
			);
			const next = executorScope(f, "pending");
			assert.equal(next.reviewId, scope.reviewId);
			assert.deepEqual(next.measurement, scope.measurement);
			assert.deepEqual(f.reads, [...probeRoutes(f), ...probeRoutes(f)]);
			f.submission.bytes[0] ^= 1;
			assert.throws(() => executorScope(f, "final"), invalid);
		},
	);
}

test("first delivery copies only pristine Git inputs and keeps every index, object, ref and worktree private", (t) => {
	const originals = pristineHistories((cleanup) => t.after(cleanup));
	const root = fs.mkdtempSync(join(tmpdir(), "p3-copies-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	let builds = 0;
	const copy = (name) => {
		const dir = join(root, name);
		fs.mkdirSync(dir, { mode: 0o700 });
		return createHistory(dir, firstSubmissionFixture(), {
			prepare: (path, f, profile, build) =>
				originals(path, f, profile, () => {
					builds++;
					return build();
				}),
		});
	};
	const a = copy("a");
	const b = copy("b");
	const { merge } = a.ids;
	const files = [
		["source", ".git/refs/pull/" + fixturePr + "/head"],
		["source", ".git/index"],
		["bootstrap", ".git/index"],
		["checkout", ".git/index"],
		["checkout", ".git/objects/" + merge.slice(0, 2) + "/" + merge.slice(2)],
		["checkout", "deploy/ack/app"],
	];
	const before = files.map(([repo, path]) => {
		const name = join(a[repo], path);
		const bytes = fs.readFileSync(name);
		fs.chmodSync(name, 0o600);
		fs.writeFileSync(name, "changed");
		return bytes;
	});
	a.ids.merge = "";
	a.calls.push("changed");
	fs.writeFileSync(join(a.source, ".git/FETCH_HEAD"), "changed");
	const c = copy("c");
	assert.equal(builds, 1);
	for (const instance of [b, c]) {
		assert.equal(instance.ids.merge, merge);
		assert.deepEqual(instance.calls, []);
		const dirs = [instance.source, instance.bootstrap, instance.checkout];
		for (const dir of dirs) {
			assert(!fs.existsSync(join(dir, ".git/FETCH_HEAD")));
			assert(!fs.existsSync(join(dir, ".git/objects/info/alternates")));
			assert.deepEqual(fs.readdirSync(join(dir, ".git/objects/pack")), []);
		}
	}
	for (const [i, [repo, path]] of files.entries()) {
		const inodes = new Set();
		for (const instance of [a, b, c]) {
			const name = join(instance[repo], path);
			const stat = fs.lstatSync(name, { bigint: true });
			assert(stat.isFile() && stat.nlink === 1n);
			inodes.add(stat.ino);
			if (instance !== a) assert.deepEqual(fs.readFileSync(name), before[i]);
		}
		assert.equal(inodes.size, 3);
	}
	// A changed input must take the construction path, never the snapshot.
	const fresh = new Error("distinct construction");
	for (const change of [
		(f) => (f.bytes[0] ^= 1),
		(f) => (f.previous.bytes[0] ^= 1),
		(f) => (f.interrupted.bytes[0] ^= 1),
		(f) => (f.submission.bytes[0] ^= 1),
		(f) => (f.withGate = true),
		(f) => (submissionAssociation(f).gate.conclusion = "failure"),
	]) {
		const f = firstSubmissionFixture();
		change(f);
		const dir = fs.mkdtempSync(join(root, "new-"));
		assert.throws(
			() =>
				originals(dir, f, ["executor", false], () => {
					throw fresh;
				}),
			(error) => error === fresh,
		);
	}
});

test("first delivery verifies both complete tree differences and all original histories", (t) => {
	const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-execution-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const f = firstSubmissionFixture();
	const history = historyFixture(dir, f, { standalone: true });
	const {
		base,
		validator,
		previousHead,
		measuredMerge,
		preserved,
		corrected,
		integrated,
		pilot,
		pilotTree,
		revised,
		predecessor,
		predecessorTree,
		priorReview,
		install,
		lastExecution,
		migration,
		stoppedExecution,
		previousExecution,
		previousExecutionTree,
		previousReview,
		previousFiles,
		successorFiles,
		file,
	} = f.submission;
	const { reviewedHead, executorSha } = f;
	// Only this private origin contains the retired review branch. Verify
	// that the fixture preserves H/R/Q/U/V/W, without making the successor
	// depend on a GitHub ref for any previous PR.
	const old = history.ids;
	const inspect = (...args) => fixtureGit(history.source, ...args);
	for (const [commit, parents, tree] of [
		[old.previousHead, [old.measured], old.previousTree],
		[old.preserved, [old.validator, old.previousHead], old.preservedTree],
		[old.corrected, [old.preserved], old.correctedTree],
		[old.integrated, [old.pilot, old.corrected], old.integratedTree],
		[old.revised, [old.integrated], old.revisedTree],
		[old.priorReview, [old.base, old.revised], old.predecessorTree],
		[old.predecessor, [old.base], old.predecessorTree],
		[old.previousExecution, [old.predecessor], old.previousExecutionTree],
		[old.previousReview, [old.predecessor], old.previousExecutionTree],
		[old.stoppedExecution, [old.previousExecution], old.stoppedTree],
		[old.stoppedReview, [old.previousExecution], old.stoppedTree],
		[old.install, [old.stoppedExecution], old.installTree],
		[old.lastExecution, [old.install], old.lastTree],
		[old.migration, [old.lastExecution], old.migrationTree],
		[old.head, [old.migration], old.tree],
		[old.merge, [old.migration], old.tree],
	]) {
		assert.equal(
			inspect("rev-parse", commit + "^@", commit + "^{tree}"),
			[...parents, tree].join("\n"),
		);
	}
	assert.equal(
		inspect("rev-list", "--full-history", old.priorReview, "--", file),
		[old.priorReview, old.integrated, old.preserved, old.previousHead].join(
			"\n",
		),
	);
	assert.equal(
		inspect("rev-list", old.priorReview, "--", file),
		old.previousHead,
	);
	for (const [from, count] of [
		[old.revised, 7],
		[old.integrated, 7],
		[old.corrected, 18],
		[old.preserved, 19],
		[old.base, 24],
		[old.pilot, 26],
		[old.validator, 32],
		[old.previousHead, 54],
		[old.measured, 57],
	]) {
		const diff = (to) =>
			inspect(
				"diff-tree",
				"-r",
				"--no-renames",
				"--no-commit-id",
				"--no-abbrev",
				from,
				to,
			);
		const retained = diff(old.priorReview);
		assert.equal(retained.split("\n").length, count);
		assert.equal(diff(old.predecessor), retained);
	}
	assert.notEqual(old.previousExecution, old.previousReview);
	assert.notEqual(old.head, old.merge);
	for (const ref of [
		old.previousExecution,
		old.previousReview,
		old.head,
		old.merge,
	]) {
		for (const mode of [[], ["--full-history"]])
			assert.equal(
				inspect("rev-list", ...mode, ref, "--", file),
				old.predecessor,
			);
		const paths = (from) =>
			inspect(
				"diff-tree",
				"-r",
				"--no-renames",
				"--no-commit-id",
				"--name-only",
				from,
				ref,
			).split("\n");
		if ([old.previousExecution, old.previousReview].includes(ref))
			assert.deepEqual(paths(old.predecessor), previousFiles);
		if (ref === old.merge || ref === old.head) {
			assert.deepEqual(paths(old.migration), successorFiles);
			assert.equal(paths(old.lastExecution).length, 135);
			assert.equal(paths(old.base).length, 165);
			assert.equal(paths(old.pilot).length, 165);
			assert.equal(paths(old.validator).length, 171);
			assert.equal(paths(old.measured).length, 175);
		}
	}
	// Capture this one immutable Git graph. Change exactly one subsequent
	// reply per case. The PR, Gate, clock and main readers always run anew.
	const records = new Map();
	let change;
	let changed;
	protectedTree(t, f, undefined, undefined, (args, options) => {
		const key = JSON.stringify(args);
		if (!records.has(key)) records.set(key, history.run(args, options));
		const result = records.get(key);
		const replacement = change?.(args, result.toString());
		if (replacement === undefined) return result;
		changed = replacement !== result.toString();
		return Buffer.isBuffer(result) ? Buffer.from(replacement) : replacement;
	});
	const check = () => executorScope(f, "pending");
	const current = check();
	assert.equal(current.executorSha, executorSha);
	const { pr, link } = submissionAssociation(f);
	assert.equal(current.merge, predecessor);
	assert.equal(current.submissionPr, fixturePr);
	for (const wrong of [
		predecessor,
		previousReview,
		base,
		pilot,
		validator,
		measuredMerge,
	]) {
		pr.base.sha = wrong;
		assert.throws(check, invalid);
		link.base.sha = wrong;
		assert.throws(check, invalid);
		pr.base.sha = migration;
		assert.throws(check, invalid);
		link.base.sha = migration;
	}
	moveAssociation(f, otherPr);
	const next = check();
	assert.notEqual(next.reviewId, current.reviewId);
	assert.equal(
		next.reviewId,
		readReviewedP3Scope(f.get, executorSha, "pending", f.now).reviewId,
	);
	moveAssociation(f, fixturePr);
	assert.equal(check().reviewId, current.reviewId);
	const parent = (id, transform) => (args, text) =>
		args.includes(id + "^@") && args.includes(id + "^{tree}")
			? transform(text)
			: undefined;
	const historyChange = (id, name) => (args, text) =>
		args.includes("rev-list") && args.includes(id) && args.at(-1) === name
			? text + measuredMerge + "\n"
			: undefined;
	const difference = (from, to, transform) => (args, text) =>
		args.includes("diff-tree") && args.at(-3) === from && args.at(-2) === to
			? transform(text)
			: undefined;
	const roots = [executorSha, reviewedHead];
	const bothChildren = (transform) => (args, raw) =>
		args.includes("diff-tree") &&
		args.at(-3) === migration &&
		roots.includes(args.at(-2))
			? transform(raw)
			: undefined;
	const retired = [
		previousHead,
		preserved,
		corrected,
		integrated,
		revised,
		priorReview,
		previousReview,
	];
	const lineages = [
		install,
		lastExecution,
		measuredMerge,
		validator,
		pilot,
		base,
		predecessor,
		...retired,
	];
	const initialPairs = [
		[base, predecessor],
		[predecessor, previousExecution],
		[previousExecution, stoppedExecution],
		[install, lastExecution],
		[lastExecution, migration],
		...roots.flatMap((root) => [
			[previousExecution, root],
			[stoppedExecution, root],
			[install, root],
			[lastExecution, root],
			[migration, root],
			[predecessor, root],
			[base, root],
			[pilot, root],
			[validator, root],
			[measuredMerge, root],
		]),
	];
	const replaceRow = (from, to, name, edit) =>
		difference(from, to, (text) => {
			const rows = text.split("\0");
			const entry = rows.indexOf(name) - 1;
			assert(entry >= 0);
			rows[entry] = edit(rows[entry]);
			return rows.join("\0");
		});
	const faults = [
		// Both children agree but the new mode is wrong, or the old CLI
		// name is back. Only mutate the raw reply, never recreate the file.
		bothChildren((v) => v.replace("100644 100644", "100644 100755")),
		bothChildren((v) => {
			const rows = v.split("\0");
			rows.splice(
				2,
				0,
				":000000 100644 " +
					"0".repeat(40) +
					" 537f4943ed85a5e0f452c0ad8a7c74e785c55623 A",
				"tests/dev-agents-p3-release.test.mjs",
			);
			return rows.join("\0");
		}),
		(args, v) =>
			args.includes("ls-files") && args.includes("--stage")
				? v.replace(/[a-f0-9]{40}/u, measuredMerge)
				: undefined,
		parent(measuredMerge, (v) =>
			v.replace(f.submission.measuredTree, previousHead),
		),
		parent(validator, (v) => v.replace(measuredMerge, previousHead)),
		parent(validator, (v) =>
			v.replace(f.submission.validatorTree, executorSha),
		),
		parent(pilot, (v) => v.replace(validator, measuredMerge)),
		parent(pilot, (v) => v.replace(pilotTree, executorSha)),
		parent(base, (v) => v.replace(pilot, validator)),
		parent(base, (v) => v + measuredMerge + "\n"),
		parent(base, (v) => v.replace(f.submission.baseTree, executorSha)),
		parent(predecessor, (v) =>
			v.replace(predecessorTree, f.submission.baseTree),
		),
		parent(predecessor, (v) => v.replace(base, pilot)),
		parent(predecessor, (v) => v.replace(base + "\n", "")),
		parent(predecessor, (v) =>
			v.replace(base + "\n", base + "\n" + revised + "\n"),
		),
		parent(previousExecution, (v) => v.replace(predecessor, base)),
		parent(previousExecution, (v) =>
			v.replace(previousExecutionTree, predecessorTree),
		),
		parent(previousExecution, (v) => v.replace(predecessor + "\n", "")),
		parent(previousExecution, (v) => base + "\n" + v),
		...roots.flatMap((id) => [
			parent(id, (v) => v.replace(migration + "\n", "")),
			parent(id, (v) =>
				v.replace(migration + "\n", migration + "\n" + migration + "\n"),
			),
			parent(id, (v) =>
				v.replace(/\n[a-f0-9]{40}\n$/u, "\n" + previousExecutionTree + "\n"),
			),
			parent(id, (v) =>
				v.replace(/\n[a-f0-9]{40}\n$/u, "\n" + predecessorTree + "\n"),
			),
			...lineages.flatMap((other) => [
				parent(id, (v) => v.replace(migration, other)),
				parent(id, (v) => other + "\n" + v),
				parent(id, (v) => v.replace(migration, migration + "\n" + other)),
			]),
			// Neither order of any superseded two-parent shape qualifies.
			...[
				[validator, previousHead],
				[pilot, corrected],
				[base, revised],
			].flatMap(([one, two]) => [
				parent(id, (v) => v.replace(migration, one + "\n" + two)),
				parent(id, (v) => v.replace(migration, two + "\n" + one)),
			]),
		]),
		...[validator, pilot, base].map((id) => historyChange(id, file)),
		...[
			predecessor,
			previousExecution,
			stoppedExecution,
			install,
			lastExecution,
			migration,
			...roots,
		].flatMap((id) => [
			...[false, true].flatMap((full) =>
				[
					"",
					previousHead + "\n",
					previousExecution + "\n",
					executorSha + "\n",
					predecessor + "\n" + measuredMerge + "\n",
				].map(
					(wrong) => (args) =>
						args.includes("rev-list") &&
						args.includes(id) &&
						args.at(-1) === file &&
						args.includes("--full-history") === full
							? wrong
							: undefined,
				),
			),
			...["100755", "other", "wrong object"].map((fault) => (args, text) => {
				if (
					!args.includes("ls-tree") ||
					args.at(-3) !== id ||
					args.at(-1) !== file
				)
					return;
				return fault === "100755"
					? text.replace("100644", fault)
					: fault === "other"
						? text.replace(file, fault)
						: text.replace(f.submission.blob, previousHead);
			}),
		]),
		...[
			".github/p3-release-6045.json",
			".github/p3-remaining-6045.json",
			interruptedFile,
			measurementFile,
		].flatMap((name) => roots.map((id) => historyChange(id, name))),
		parent(stoppedExecution, (v) => v.replace(previousExecution, predecessor)),
		parent(stoppedExecution, (v) =>
			v.replace(f.submission.stoppedTree, previousExecutionTree),
		),
		parent(install, (v) =>
			v.replace(f.submission.installTree, f.submission.stoppedTree),
		),
		parent(install, (v) => v.replace(stoppedExecution, previousExecution)),
		parent(install, (v) => previousExecution + "\n" + v),
		parent(lastExecution, (v) => v.replace(install, stoppedExecution)),
		parent(lastExecution, (v) =>
			v.replace(f.submission.lastTree, f.submission.installTree),
		),
		parent(migration, (v) => v.replace(lastExecution, install)),
		parent(migration, (v) =>
			v.replace(f.submission.migrationTree, f.submission.lastTree),
		),
		parent(migration, (v) => install + "\n" + v),
		// Same count, same modes, wrong incoming image at an overlap.
		replaceRow(
			lastExecution,
			migration,
			"tests/dev-agents-p3-release.test.mjs",
			(v) =>
				v.replace("537f4943ed85a5e0f452c0ad8a7c74e785c55623", measuredMerge),
		),
		replaceRow(
			lastExecution,
			migration,
			".agents/skills/deliver/SKILL.md",
			(v) => v.replace(" D", " M"),
		),
		difference(lastExecution, migration, (v) => {
			const rows = v.split("\0");
			return [...rows.slice(2, 4), ...rows.slice(0, 2), ...rows.slice(4)].join(
				"\0",
			);
		}),
		...roots.map((id) =>
			difference(lastExecution, id, (v) =>
				v.replace(
					"tests/dev-agents-p3-release.test.mjs",
					"tests/recreated.test.mjs",
				),
			),
		),
		(args, v) =>
			args.includes("ls-files") && args.includes("--stage")
				? v.replace("100644", "100755")
				: undefined,
		difference(stoppedExecution, install, (v) =>
			v.split("\0").slice(2).join("\0"),
		),
		difference(
			stoppedExecution,
			install,
			(v) => v + v.split("\0").slice(0, 2).join("\0") + "\0",
		),
		...f.submission.installRows.flatMap(([name, before, after]) => [
			replaceRow(stoppedExecution, install, name, (v) =>
				v.replace(before, measuredMerge),
			),
			replaceRow(stoppedExecution, install, name, (v) =>
				v.replace(after, measuredMerge),
			),
			replaceRow(stoppedExecution, install, name, (v) =>
				v.replace("100644", "100755"),
			),
			difference(stoppedExecution, install, (v) => v.replace(name, "other")),
		]),
		...initialPairs.flatMap(([from, to]) => [
			difference(from, to, (v) => v.replace("100644", "100755")),
			difference(from, to, (v) => v.replace("preview-p3-scope.ts", "other.ts")),
			replaceRow(from, to, "deploy/ack/preview-p3-scope.ts", (v) =>
				v.replace(/[a-f0-9]{40}/u, "0".repeat(40)),
			),
			replaceRow(from, to, "deploy/ack/preview-p3-scope.ts", (v) =>
				v.replace(/[a-f0-9]{40} M$/u, "0".repeat(40) + " M"),
			),
			difference(from, to, (v) => v.split("\0").slice(2).join("\0")),
			difference(
				from,
				to,
				(v) => v + v.split("\0").slice(0, 2).join("\0") + "\0",
			),
			difference(from, to, (v) => v.slice(0, -1)),
		]),
		...[
			[predecessor, previousExecution, previousFiles],
			...roots.flatMap((id) => [
				[
					predecessor,
					id,
					previousFiles.filter(
						(name) => name !== "tests/dev-agents-p3-release.test.mjs",
					),
				],
				[migration, id, successorFiles],
			]),
		].flatMap(([from, id, paths]) =>
			paths.flatMap((name) => [
				replaceRow(from, id, name, (v) => v.replace(" M", " A")),
				replaceRow(from, id, name, (v) => v.replace("100644", "100755")),
				replaceRow(from, id, name, (v) =>
					v.replace(/[a-f0-9]{40}/u, measuredMerge),
				),
				replaceRow(from, id, name, (v) =>
					v.replace(/[a-f0-9]{40} M$/u, measuredMerge + " M"),
				),
			]),
		),
		...[predecessor, ...roots].flatMap((id) => [
			replaceRow(base, id, file, (v) => v.replace("100644", "100755")),
			replaceRow(base, id, file, (v) =>
				v.replace(f.submission.blob, executorSha),
			),
			replaceRow(base, id, file, (v) => v.replace(" A", " M")),
		]),
		difference(measuredMerge, validator, (v) => v.replace("100644", "100755")),
		...[validator, ...roots].map((id) =>
			difference(measuredMerge, id, (v) => v.replace("SKILL.md", "other.md")),
		),
		...[
			[pilot, base],
			...roots.flatMap((id) =>
				[pilot, validator, measuredMerge].map((from) => [from, id]),
			),
		].flatMap(([from, to]) => [
			difference(from, to, (v) => v.replace("PILOT-CUSTODY.md", "other.md")),
			replaceRow(from, to, "deploy/ack/runners/PILOT-CUSTODY.md", (v) =>
				v.replace("100644", "100755"),
			),
			difference(from, to, (v) =>
				v.replace("ack-pilot-initial.test.mjs", "other.test.mjs"),
			),
			replaceRow(from, to, "tests/ack-pilot-initial.test.mjs", (v) =>
				v.replace(/[a-f0-9]{40} M$/u, "0".repeat(40) + " M"),
			),
		]),
		...[
			[validator, pilot],
			...roots.flatMap((id) => [
				[validator, id],
				[measuredMerge, id],
			]),
		].flatMap(([from, to]) => [
			difference(from, to, (v) => v.replace("pilot-sync.ts", "other.ts")),
			replaceRow(from, to, "deploy/ack/runners/pilot-sync.ts", (v) =>
				v.replace(/[a-f0-9]{40} A$/u, "0".repeat(40) + " A"),
			),
		]),
	];
	for (const [index, fault] of faults.entries()) {
		change = fault;
		changed = false;
		assert.throws(check, invalid, "mutation " + index);
		assert(changed, "unreached or unchanged mutation " + index);
	}
	change = undefined;
	assert.equal(check().executorSha, executorSha);
	// Nobody may add a read of a superseded PR or its ref to this path.
	for (const { args } of history.calls)
		assert(!args.some((arg) => retired.some((id) => arg.includes(id))));
	assert(!history.calls.some(({ args }) => args.includes("fetch")));
	// Remove only the synthetic depth-three preimage. A missing required
	// tree must not be mistaken for the absence of a deleted file.
	const oid = inspect(
		"rev-parse",
		old.lastExecution + ":.agents/skills/deliver",
	);
	const object = join(
		history.source,
		".git/objects",
		oid.slice(0, 2),
		oid.slice(2),
	);
	assert.equal(inspect("cat-file", "-t", oid), "tree");
	fs.unlinkSync(object);
	records.clear();
	assert.throws(check, invalid);
	// B through K share this exact subtree. The first edge already needs it.
	assert.equal(
		inspect("ls-tree", old.validator, "--", ".agents/skills/deliver"),
		"040000 tree " + oid + "\t.agents/skills/deliver",
	);
	assert.deepEqual(history.calls.at(-1).args.slice(-3), [
		measuredMerge,
		validator,
		"--",
	]);
	assert.throws(
		() =>
			inspect(
				"diff-tree",
				"-r",
				"--no-renames",
				old.lastExecution,
				old.migration,
			),
		(error) => error.status !== 0 && error.stderr.toString().includes(oid),
	);
});

test("first delivery rejects real historical files in both independently indexed roots", (t) => {
	const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "p3-versions-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const f = firstSubmissionFixture();
	const history = historyFixture(dir, f);
	f.supplier = supplyApplyHistory;
	protectedTree(t, f, undefined, undefined, history.run);
	const grant = initialScope(f.executorSha, "apply");
	supplyExecutorHistory(
		history.checkout,
		f.executorSha,
		f.reviewedHead,
		grant.deadline,
	);
	assert.equal(executorScope(f, "pending").reviewId, grant.reviewId);
	const versions = historicalVersions(f.submission);
	const { ids, source, calls } = history;
	const { migration, lastExecution } = f.submission;
	const deletedTree = fixtureGit(
		source,
		"rev-parse",
		ids.lastExecution + ":.agents/skills/deliver",
	);
	const deleted = fixtureGit(
		source,
		"rev-parse",
		ids.lastExecution + ":.agents/skills/deliver/SKILL.md",
	);
	for (const [root, path] of [
		["bootstrap", history.bootstrap],
		["executor", history.checkout],
	]) {
		const objects = new Set(
			fixtureGit(
				path,
				"cat-file",
				"--batch-all-objects",
				"--batch-check=%(objectname)",
			).split("\n"),
		);
		assert(
			objects.has(deletedTree) &&
				!objects.has(deleted) &&
				!objects.has(ids.priorReview),
		);
		const actual = calls
			.filter((call) => call.path === path)
			.map((call) => call.args);
		assert(
			actual.some(
				(args) =>
					args.includes("ls-files") &&
					args.includes("--stage") &&
					args.includes(f.submission.successorFiles[0]),
			),
		);
		assert(
			actual.some(
				(args) =>
					args.includes("diff-tree") &&
					args.at(-3) === lastExecution &&
					args.at(-2) === migration,
			),
		);
		let reverted = 0;
		let unchanged = 0;
		for (const [name, values] of versions) {
			for (const version of values) {
				const same = version === values.at(-1);
				const { oid, tree, pair } = history.replaceChildPair(
					path,
					name,
					version,
				);
				const start = calls.length;
				f.reads.length = 0;
				assert.throws(() => executorScope(f, "pending"), invalid);
				const trace = calls.slice(start);
				assert(
					trace.length > 0 && trace.every((c) => c.path === path && !c.supply),
				);
				const diffs = trace
					.filter((c) => c.args.includes("diff-tree"))
					.map((c) => c.args.slice(-3, -1));
				assert.deepEqual(diffs.at(-3), [lastExecution, migration]);
				assert.deepEqual(diffs.slice(-2), [
					[migration, f.executorSha],
					[migration, f.reviewedHead],
				]);
				assert.equal(trace.at(-1).args.at(-2), f.reviewedHead);
				assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
				if (same) unchanged++;
				else reverted++;
				t.diagnostic(
					[
						root,
						same ? "no change" : "rollback",
						name,
						version,
						oid,
						tree,
						...pair,
					].join(" "),
				);
			}
		}
		assert.equal(reverted, 24);
		assert.equal(unchanged, 5);
	}
	assert.equal(calls.filter((c) => c.args.includes("fetch")).length, 1);
});

test("first delivery does not borrow the other root's staged blob or restart the history clock", async (t) => {
	for (const fault of [
		"wrong stage",
		"prefix",
		"anchor",
		"second root",
		"total",
	]) {
		await t.test(fault, (t) => {
			const dir = fs.realpathSync(
				fs.mkdtempSync(join(tmpdir(), "p3-execution-")),
			);
			t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
			const f = firstSubmissionFixture();
			const history = historyFixture(dir, f);
			f.supplier = supplyApplyHistory;
			let elapsed = 0;
			let changed = false;
			t.mock.method(performance, "now", () => elapsed);
			protectedTree(t, f, undefined, undefined, (args, options) => {
				const output = history.run(args, options);
				if (
					(fault === "wrong stage" ||
						(fault === "second root" && args[2] === history.checkout)) &&
					args.includes("ls-files")
				) {
					changed = true;
					return output.replace(" 0\t", " 1\t");
				}
				if (
					fault === "prefix" &&
					args.includes("cat-file") &&
					args.includes("blob") &&
					output.length === 1494
				) {
					changed = true;
					return "X" + output.slice(1);
				}
				if (
					fault === "anchor" &&
					args.includes("ls-tree") &&
					args.includes(".gitattributes")
				) {
					changed = true;
					return output.replace("100644", "100755");
				}
				return output;
			});
			if (fault === "second root" || fault === "total") {
				const scoped = initialScope(f.executorSha, "apply");
				if (fault === "total") elapsed = 20000;
				assert.throws(
					() =>
						supplyExecutorHistory(
							history.checkout,
							f.executorSha,
							f.reviewedHead,
							scoped.deadline,
						),
					invalid,
				);
				assert.throws(
					() =>
						supplyExecutorHistory(
							history.checkout,
							f.executorSha,
							f.reviewedHead,
							scoped.deadline,
						),
					invalid,
				);
			} else assert.throws(() => initialScope(f.executorSha, "apply"), invalid);
			assert(changed || elapsed === 20000);
			assert.equal(
				history.calls.filter((call) => call.args.includes("fetch")).length,
				1,
			);
			assert(
				!history.calls.some(
					(call) =>
						call.path === history.checkout && call.args.includes("index-pack"),
				),
			);
		});
	}
});

test("first delivery: archive supplier cannot start another budget at the 20 second boundary", (t) => {
	const f = firstSubmissionFixture();
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	f.supplier = (merge, head, pr, end, software) => {
		assert.deepEqual(
			[merge, head, pr, end, software],
			[f.executorSha, f.reviewedHead, f.submission.number, 20000, true],
		);
		elapsed = end;
	};
	protectedTree(t, f);
	assert.throws(() => initialScope(f.executorSha, "apply"), invalid);
	assert.equal(elapsed, 20000);
	assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
});

test("remaining schedule retains unallocated probe work after both policy switches", async (t) => {
	const { f, local, env, previous } = publisherBatch(
		t,
		undefined,
		fullSchedule,
	);
	f.quota = () => "200 core 60 57";
	let atRecovery;
	await assert.rejects(
		measureInitialPackage(
			t,
			local.dir,
			env,
			{
				...previous,
				namespaceUid: f.namespaceUid,
				version: f.record.configurationVersion,
			},
			"51381248649/1",
			{
				beforeLastRecovery(world) {
					t.mock.timers.setTime(at(12, 10));
					atRecovery = {
						world,
						reads: f.reads.length,
						calls: world.state.calls.length,
					};
				},
			},
		),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert(atRecovery);
	assert.equal(atRecovery.world.state.calls.length, atRecovery.calls);
	// With the local publisher, its child rejects before even the identity
	// request. The original public path stops after PR and Gate, before main.
	assert.deepEqual(
		f.reads.slice(atRecovery.reads),
		"identities" in f ? [] : probeRoutes(f).slice(0, 2),
	);
});

test("remaining schedule preserves first admissions, both bounds and the full publish handoff", () => {
	const f = fullSchedule();
	const read = (name, when) =>
		readReviewedP3Scope(f.get, f.executorSha, name, when);
	const limits = [
		at(11, 0),
		at(11, 15),
		at(11, 15),
		at(11, 15),
		at(12, 35),
		at(12, 45),
		at(12, 55),
		at(13, 10),
		at(13, 15),
		at(13, 20),
		at(13, 30),
		at(23, 30),
		at(26, 0),
		at(26, 10),
		at(26, 25),
		at(27, 45),
	];
	for (const [i, name] of Object.keys(f.record.workMs).entries()) {
		const scope = read(name, limits[i] - 1);
		assert.equal(scope.applyDeadline, at(27, 45));
		assert.equal(scope.deadline, limits[i] + 105 * minute);
		for (const time of [limits[i], limits[i] + 1])
			assert.throws(() => read(name, time), invalid);
	}
	for (const time of [at(23, 14), at(23, 29)])
		assert.equal(read("publish", time).deadline, at(25, 15));
	assert.throws(() => read("probe", at(12, 10)), invalid);
	for (const time of [at(26, 9), at(26, 24)])
		assert.equal(read("model", time).applyDeadline, at(27, 45));
	for (const time of [at(26, 29), at(26, 49), at(27, 9)])
		assert.throws(() => read("model", time), invalid);
});

test("remaining schedule applies the same strict suffix to the current proposed upper bound", () => {
	const f = fullSchedule({ until: at(32, 15) });
	const names = Object.keys(f.record.workMs);
	let limit = at(12, 30);
	for (const name of names) {
		const read = (when) =>
			readReviewedP3Scope(f.get, f.executorSha, name, when);
		const bound = name.startsWith("retire-") ? at(12, 45) : limit;
		const scope = read(bound - 1);
		assert.equal(scope.applyDeadline, at(29, 15));
		assert.equal(scope.deadline, bound + 105 * minute);
		assert.throws(() => read(bound), invalid);
		assert.throws(() => read(bound + 1), invalid);
		limit += f.record.workMs[name];
	}
	assert.equal(limit + f.record.closeoutMs, at(30, 30));
});

function scheduledParent(t, until = at(27, 45)) {
	const f = fullSchedule();
	const x = installParent(t, f);
	x.env.PREVIEW_SITE_PRECHECK = x.env.PREVIEW_SITE_PRECHECK.replace(
		String(f.now + prepareRoom),
		String(until),
	);
	protectedTree(t, f);
	t.mock.timers.setTime(at(13, 14));
	const upload = (parentSource) =>
		x.artifacts({ id: Number(parent) }, [
			["preview-parent-source-1", "preview-parent-source.json", parentSource],
		]);
	return { x, f, upload };
}

// Eligibility for readback never authorises a replacement dispatch. Only
// the same parent file, original checkpoint and authenticated upload can
// lead to Resolve, even after the initial full admission window has shut.
for (const [name, change, error] of [
	[
		"missing upload",
		(_, parent) => ({ ...parent, prepareRunId: 72 }),
		/PREVIEW_PARENT_SOURCE_INVALID/,
	],
	[
		"different attempt",
		(x, parent) => {
			x.prepare.run_attempt++;
			return parent;
		},
		/PREVIEW_PREPARE_UNTRUSTED/,
	],
	[
		"missing original",
		(x, parent) => {
			fs.unlinkSync(
				join(
					x.env.RUNNER_TEMP,
					"preview-prepare-" + x.env.GITHUB_RUN_ID + "-1.json",
				),
			);
			return parent;
		},
		/PREVIEW_DISPATCH_UNCONFIRMED/,
	],
	[
		"moved main",
		(_, parent, f) => {
			f.responses.get("branches/main").commit.sha = f.reviewedHead;
			return parent;
		},
		invalid,
	],
]) {
	test("remaining schedule rejects late Resolve with " + name, async (t) => {
		const { x, f, upload } = scheduledParent(t);
		const parent = await x.select();
		upload(change(x, parent, f));
		t.mock.timers.setTime(at(13, 59));
		await assert.rejects(x.execute(), error);
		assert(!fs.existsSync(x.output));
		assert.equal(x.dispatches.length, 1);
		assert.equal(x.mirrorDispatches.length, 0);
	});
}

for (const [point, limit] of [
	["admission", at(13, 30)],
	["Freeze output", at(14, 9)],
	["Resolve admission", at(14, 15)],
	["Resolve output", at(19, 20)],
]) {
	for (const offset of [-1, 0, 1]) {
		test(`remaining schedule ${point} at bound ${offset}ms`, async (t) => {
			const { x, upload } = scheduledParent(t);
			const move = (name) => {
				if (name === point) t.mock.timers.setTime(limit + offset);
			};
			const api = x.actions.api;
			x.actions.api = (...args) => {
				const response = api(...args);
				if (args[0] === "actions/workflows/61/dispatches")
					move("Freeze output");
				return response;
			};
			const read = x.actions.read;
			x.actions.read = (artifact, file) => {
				const result = read(artifact, file);
				if (file === "mirror-receipt.json") move("Resolve output");
				return result;
			};
			const run = async () => {
				move("admission");
				upload(await x.select());
				move("Resolve admission");
				await x.execute();
			};
			if (offset < 0) await run();
			else await assert.rejects(run(), invalid);
			assert.equal(fs.existsSync(x.output), offset < 0);
			assert.equal(
				x.dispatches.length,
				point === "admission" && offset >= 0 ? 0 : 1,
			);
			assert.equal(x.mirrorDispatches.length, 0);
		});
	}
}

test("remaining schedule pins an earlier network bound and rechecks both sides of each material read", (t) => {
	const f = fullSchedule();
	protectedTree(t, f, undefined, undefined, probeCheckout(t, f));
	const until = at(27, 44);
	const open = (action) => reviewedP3Window(executorScope(f, action), until);
	const pendingWindow = open("pending");
	const materials = initialMaterialWindow(pendingWindow);
	const final = open("final");
	for (const changed of [
		{ ...final, deadline: until + 1 },
		{ ...final, reviewId: "0".repeat(64) },
	])
		assert.throws(
			() => materials.select(changed),
			/PREVIEW_INITIAL_NETWORK_INVALID/,
		);
	let calls = 0;
	const cross = (time) => () => {
		calls++;
		t.mock.timers.setTime(time);
	};
	t.mock.timers.setTime(at(26, 9) - 1);
	assert.throws(() => materials.read(cross(at(26, 9))), invalid);
	assert.throws(() => materials.read(cross(at(26, 10))), invalid);
	assert.equal(calls, 1);
	materials.select(final);
	t.mock.timers.setTime(until - 1);
	assert.equal(
		materials.read(() => "unchanged"),
		"unchanged",
	);
	assert.throws(() => materials.read(cross(until)), invalid);
	assert.throws(() => materials.read(cross(until + 1)), invalid);
	assert.equal(calls, 2);
});

for (const point of [
	"Freeze output",
	"Resolve admission",
	"Resolve output",
	"whole job",
]) {
	test(
		"remaining schedule verifies the original Prepare at " + point,
		async (t) => {
			const { x, f, upload } = scheduledParent(t);
			const late = (stage) => point === stage || point === "whole job";
			const api = x.actions.api;
			x.actions.api = (...args) => {
				const result = api(...args);
				if (
					args[0] === "actions/workflows/61/dispatches" &&
					late("Freeze output")
				)
					t.mock.timers.setTime(at(13, 54));
				return result;
			};
			const selection = await x.select();
			upload(selection);
			if (late("Resolve admission") || late("Freeze output"))
				t.mock.timers.setTime(at(13, 59));
			const read = x.actions.read;
			x.actions.read = (artifact, file) => {
				const result = read(artifact, file);
				if (file === "mirror-receipt.json" && late("Resolve output"))
					t.mock.timers.setTime(at(19, 4));
				return result;
			};
			await x.execute();
			assert.equal(
				f.reads.filter((route) => route === "branches/main").length,
				2,
			);
			assert.equal(JSON.parse(fs.readFileSync(x.output)).source.releaseRun, 71);
			assert.equal(x.dispatches.length, 1);
			assert.equal(x.mirrorDispatches.length, 0);
		},
	);
}

function installParent(t, f) {
	const x = p3Release(t);
	const { reviewId } = readReviewedP3Scope(
		f.get,
		f.executorSha,
		"precheck",
		f.now,
	);
	x.env.GITHUB_RUN_ID = parent;
	x.env.PREVIEW_SITE_PRECHECK =
		x.env.PREVIEW_SITE_PRECHECK.replace("51/1/", parent + "/1/").replace(
			"install/50/",
			"install/51381248649/",
		) +
		"~" +
		(f.now + prepareRoom) +
		"." +
		reviewId;
	return x;
}

test("reviewed install reaches the original Prepare selection only with the protected precheck", async (t) => {
	const f = reviewedP3Fixture();
	const x = installParent(t, f);
	protectedTree(t, f);
	const selection = await x.select();
	assert.equal(selection.prepareRunId, 71);
	assert.equal(selection.prepareOrigin, "dispatched");
	assert.equal(x.dispatches.length, 1);
	assert.equal(x.dispatches[0].inputs.parent_run_id, parent);
	assert.equal(x.mirrorDispatches.length, 0);
	assert.equal(f.reads.filter((path) => path === "branches/main").length, 1);
});

const pending = { point: "pending" };
const batch = { point: "batch" };
const finalRender = { point: "final" };

function executorScope(f, action) {
	return currentP3Scope(
		f.executorSha,
		action,
		action === "model" ? batch : { point: action },
	);
}

// Counts include the current response. Exercise the real reader at each
// protected position, without starting a measurement or the next process.
const applyReads = [
	["apply", undefined, 48],
	["pending", pending, 45],
	["model", batch, 42],
];
for (const [templateId, completed, writer, outer, runner] of [
	["codex", [], 39, 36, 33],
	["claude", ["codex"], 30, 27, 24],
	["opencode", ["codex", "claude"], 21, 18, 15],
	["pi", ["codex", "claude", "opencode"], 12, 9, 6],
]) {
	applyReads.push(
		["model", { point: "writer", completed, templateId }, writer],
		["model", { point: "outer", templateId }, outer],
		["model", { point: "runner", templateId }, runner],
	);
}
applyReads.push(["final", finalRender, 3]);

test("Apply budget stops one short before supplying history or reading the delivery", (t) => {
	const { f, env, local } = publisherBatch(t);
	f.quota = () => "200 core 60 " + (47 - f.reads.length);
	assert.throws(
		() => readInputs(local.dir, "fixture", env.PREVIEW_PRIVATE_SHA, env, "p3"),
		invalid,
	);
	assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
	assert.equal(f.loads, 0);
	assert.equal(f.supplies.length, 0);
	assert(!fs.existsSync(local.kubeRequests));
});

test("Apply budget checks exact and one short independently at every position", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	const routes = probeRoutes(f);
	for (const [action, position, required] of applyReads) {
		const open = () => currentP3Scope(f.executorSha, action, position);
		const label = JSON.stringify([action, position, required]);
		const before = f.reads.length;
		const calls = git.mock.callCount();
		f.quota = (route) =>
			"200 core 60 " + (required - 1 - routes.indexOf(route));
		const scope = open();
		assert.equal(scope.action, action, label);
		assert.equal(reviewedP3Window(scope).deadline, scope.applyDeadline, label);
		assert.equal(git.mock.callCount() - calls, 19, label);
		assert.deepEqual(f.reads.slice(before), routes, label);
		f.quota = (route) =>
			"200 core 60 " + (required - 2 - routes.indexOf(route));
		assert.throws(open, invalid, label);
		assert.deepEqual(f.reads.slice(before + 3), [routes[0]], label);
	}
	assert.equal(f.loads, 1);
	assert.equal(f.supplies.length, 1);
});

test("Apply budget rechecks later responses and never reserves a previous balance", (t) => {
	const f = reviewedP3Fixture();
	protectedTree(t, f, undefined, undefined, probeCheckout(t, f));
	const routes = probeRoutes(f);
	const writer = { point: "writer", completed: [], templateId: "codex" };
	f.quota = (route) => "200 core 60 " + (41 - routes.indexOf(route));
	const checked = currentP3Scope(f.executorSha, "model", batch);
	for (const [position, remaining, requests] of [
		[writer, [37], 1],
		[writer, [38, 36], 2],
		[writer, [38, 37, 35], 3],
		[{ point: "outer", templateId: "codex" }, [35, 33], 2],
		[{ point: "runner", templateId: "codex" }, [32, 31, 29], 3],
		[{ point: "writer", completed: ["codex"], templateId: "claude" }, [28], 1],
	]) {
		const before = f.reads.length;
		f.quota = (route) => "200 core 60 " + remaining[routes.indexOf(route)];
		assert.throws(
			() => currentP3Scope(f.executorSha, "model", position),
			invalid,
		);
		assert.deepEqual(f.reads.slice(before), routes.slice(0, requests));
	}
	assert.equal(checked.action, "model");
	assert.equal(f.supplies.length, 0);
});

test("Apply budget refuses missing, shortened or misbound progress before any read", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	assert.throws(() => initialScope(f.executorSha, "model"), invalid);
	for (const [action, position] of [
		["apply", finalRender],
		["precheck", pending],
		["publish", batch],
		["pending", undefined],
		["pending", finalRender],
		["model", undefined],
		["model", finalRender],
		["model", { point: "batch", remaining: 3 }],
		["model", { point: "writer", templateId: "codex" }],
		["model", { point: "writer", templateId: "pi", completed: ["codex"] }],
		[
			"model",
			{
				point: "writer",
				templateId: "opencode",
				completed: ["claude", "codex"],
			},
		],
		[
			"model",
			{ point: "writer", templateId: "claude", completed: ["codex", "codex"] },
		],
		["model", { point: "outer", templateId: "codex", completed: [] }],
		["model", { point: "runner", templateId: "other" }],
		["model", { point: "runner", templateId: "pi", reads: 0 }],
		["model", { point: "runner" }],
		["final", undefined],
		["final", pending],
		["final", { point: "final", completed: [] }],
	]) {
		assert.throws(
			() => currentP3Scope(f.executorSha, action, position),
			invalid,
			JSON.stringify([action, position]),
		);
	}
	assert.deepEqual(f.reads, []);
	assert.equal(git.mock.callCount(), 0);
	assert.equal(f.loads, 0);
});

test("archive budget keeps precheck and publish on their own single round and deadline", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	const routes = probeRoutes(f);
	for (const action of ["precheck", "publish"]) {
		const original = readReviewedP3Scope(f.get, f.executorSha, action, f.now);
		const start = f.reads.length;
		const before = f.supplies.length;
		const calls = git.mock.callCount();
		f.quota = (route) => "200 core 60 " + (2 - routes.indexOf(route));
		assert.deepEqual(initialScope(f.executorSha, action), original);
		assert.deepEqual(f.reads.slice(start), routes);
		assert.equal(f.supplies.length, before + 1);
		assert.equal(f.supplies.at(-1).reads, start + 1);
		assert.equal(git.mock.callCount() - calls, 19);
		const lead =
			original.expiresAt -
			original.closeoutMs -
			f.record.workMs.final -
			original.deadline;
		t.mock.timers.setTime(original.applyDeadline - lead);
		assert.throws(() => initialScope(f.executorSha, action), invalid);
		assert.deepEqual(f.reads.slice(start + 3), [routes[0]]);
		assert.equal(f.supplies.length, before + 1);
		t.mock.timers.setTime(f.now);
	}
});

test("archive budget rejects precheck and publish before protected inputs when a read is missing", (t) => {
	const { f, local, env } = publisherBatch(t);
	f.quota = () => "200 core 60 1";
	for (const enter of [checkBrowserSiteBeforeImages, publishInputs]) {
		const start = f.reads.length;
		assert.throws(() => enter(env), invalid);
		assert.deepEqual(f.reads.slice(start), probeRoutes(f).slice(0, 1));
	}
	assert.equal(f.loads, 0);
	assert(!fs.existsSync(local.kubeRequests));
});

test("a historical read, a copied scope or an expired final read cannot open an active window", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	const historical = readReviewedP3Scope(f.get, f.executorSha, "apply", f.now);
	assert.throws(() => reviewedP3Window(historical), invalid);
	const applyStart = f.reads.length;
	const began = performance.now();
	const scope = initialScope(f.executorSha, "apply");
	t.diagnostic(
		`apply verification: ${(performance.now() - began).toFixed(1)} ms`,
	);
	assert.deepEqual(f.reads.slice(applyStart), probeRoutes(f));
	assert.equal(f.supplies.length, 1);
	const [{ args, reads }] = f.supplies;
	assert.equal(reads, applyStart + 1);
	assert.deepEqual(args.slice(0, 3), [f.executorSha, f.reviewedHead, 88]);
	assert(args[3] >= began + 20_000 && args[3] <= performance.now() + 20_000);
	assert.equal(git.mock.callCount(), 19);
	assert.deepEqual(scope, historical);
	assert.throws(() => reviewedP3Window({ ...scope }), invalid);
	assert.throws(() => reviewedP3Window(scope, f.now + 1500), invalid);
	const until = f.now + 90_001;
	const current = reviewedP3Window(scope, until);
	assert.equal(current.deadline, until);
	const later = ["pending", "model", "final"].map((name, index) => {
		const start = f.reads.length;
		const began = performance.now();
		const step = executorScope(f, name);
		t.diagnostic(
			`${name} verification: ${(performance.now() - began).toFixed(1)} ms`,
		);
		assert.deepEqual(f.reads.slice(start), probeRoutes(f));
		assert.equal(git.mock.callCount(), (index + 2) * 19);
		assert.equal(f.supplies.length, 1);
		assert.equal(f.loads, 1);
		assert.equal(step.reviewId, scope.reviewId);
		assert.equal(step.action, name);
		assert.throws(() => checkProbeBudget(step, 0), invalid);
		assert.equal(step.deadline, scope.deadline + (index + 1) * 30_000);
		assert.equal(reviewedP3Window(step).deadline, scope.deadline);
		return reviewedP3Window(step, until);
	});
	t.mock.timers.setTime(until - 90_000);
	assert.throws(current.check, invalid);
	for (const [i, window] of later.entries()) {
		const last = until - (2 - i) * 30_000;
		t.mock.timers.setTime(last - 1);
		window.check();
		t.mock.timers.setTime(last);
		assert.throws(window.check, invalid);
	}
	t.mock.timers.setTime(until);
	assert.throws(current.check, invalid);
	const get = f.get;
	f.get = (path) => {
		const result = get(path);
		if (path === "branches/main") t.mock.timers.setTime(scope.deadline);
		return result;
	};
	assert.throws(() => currentP3Scope(f.executorSha, "apply"), invalid);
	assert.equal(
		readReviewedP3Scope(get, f.executorSha, "apply", f.now).reviewId,
		scope.reviewId,
	);
});

test("Apply refuses an uncertain PR or short first response before loading its supplier", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	const [route] = probeRoutes(f);
	const original = f.responses.get(route);
	for (const mutate of [
		(rows) => rows.push(rows[0]),
		([pr]) => (pr.head.repo.full_name = "fork/fork"),
		([pr]) => (pr.merge_commit_sha = f.reviewedHead),
		([pr]) => delete pr.base.sha,
		([pr]) => (pr.number = 0),
		([pr]) => (pr.head.sha = f.executorSha),
		([pr]) => (pr.merged_at = "2026-12-25T03:00:01Z"),
		() => (f.quota = () => "200 core 60 1"),
	]) {
		const rows = structuredClone(original);
		mutate(rows);
		f.responses.set(route, rows);
		const start = f.reads.length;
		assert.throws(() => initialScope(f.executorSha, "apply"), invalid);
		assert.deepEqual(f.reads.slice(start), [route]);
	}
	assert.equal(f.loads, 0);
	assert.equal(git.mock.callCount(), 0);
});

test("Apply cannot continue after a failed, asynchronous or late history supply", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f));
	protectedTree(t, f, undefined, undefined, git);
	const clock = t.mock.method(performance, "now", () => 100);
	const attempt = () => {
		const start = f.reads.length;
		const loads = f.loads;
		assert.throws(() => initialScope(f.executorSha, "apply"), invalid);
		assert.equal(f.loads, loads + 1);
		assert.deepEqual(f.reads.slice(start), probeRoutes(f).slice(0, 1));
	};
	f.missingSupplier = true;
	attempt();
	f.missingSupplier = false;
	const invoked = t.mock.fn();
	f.supplier = async () => invoked();
	attempt();
	assert.equal(invoked.mock.callCount(), 0);
	for (const supply of [
		() => {
			throw new Error("lost supply");
		},
		() => Promise.resolve(),
		(_merge, _head, _number, end) => {
			clock.mock.mockImplementation(() => end);
		},
	]) {
		f.supplier = t.mock.fn(supply);
		attempt();
		assert.equal(f.supplier.mock.callCount(), 1);
	}
	assert.equal(git.mock.callCount(), 0);
});

test("Apply stops before reading the delivery if supply uses the last available time", (t) => {
	const { f, env, local } = publisherBatch(t);
	const { expiresAt, closeoutMs, workMs } = f.record;
	const lead = workMs.apply + workMs.pending + workMs.model;
	const last = expiresAt - closeoutMs - workMs.final - 2 * lead;
	t.mock.timers.setTime(last - 1);
	f.supplier = t.mock.fn(() => {
		t.mock.timers.setTime(last);
	});
	assert.throws(
		() => readInputs(local.dir, "fixture", env.PREVIEW_PRIVATE_SHA, env, "p3"),
		invalid,
	);
	assert.equal(f.supplier.mock.callCount(), 1);
	assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
	assert.equal(fs.existsSync(local.kubeRequests), false);
});

test("Apply verifies supplied history before Gate and never retries the first PR", (t) => {
	const f = reviewedP3Fixture();
	const git = t.mock.fn(probeCheckout(t, f, "missing head"));
	protectedTree(t, f, undefined, undefined, git);
	assert.throws(() => initialScope(f.executorSha, "apply"), invalid);
	assert.deepEqual(f.reads, probeRoutes(f).slice(0, 1));
	assert.equal(f.supplies.length, 1);
	assert.equal(git.mock.callCount(), 15);
});

// The second executor checkout must stand on its own. Leave all eight
// public responses available so an archive fallback would be observable.
for (const [action, mode, reads] of [
	["pending", "archive only", 0],
	["pending", "wrong checkout", 0],
	["pending", "extra merged file", 0],
	["pending", "untracked", 0],
	["model", "missing parent", 0],
	["model", "missing directory", 0],
	["model", "borrowed objects", 0],
	["model", "missing head", 1],
	["model", "wrong reviewed blob", 1],
	["final", "shallow", 0],
	["final", "wrong base", 1],
	["final", "extra reviewed file", 1],
]) {
	test(`executor ${action} refuses ${mode} without an archive fallback`, (t) => {
		const f = reviewedP3Fixture();
		protectedTree(t, f, undefined, undefined, probeCheckout(t, f, mode));
		const scope = readReviewedP3Scope(f.get, f.executorSha, "apply", f.now);
		const start = f.reads.length;
		const runId = "51381248655";
		const open = () =>
			initialPreflightWindow(
				{ namespace: f.record.namespace, sourceCommit: f.record.sourceSha },
				String(scope.deadline),
				{
					executorSha: f.executorSha,
					reviewId: scope.reviewId,
					deadline: scope.deadline,
					pendingAt: f.now,
					runId,
					attempt: "1",
				},
				{
					GITHUB_SHA: f.executorSha,
					GITHUB_RUN_ID: runId,
					GITHUB_RUN_ATTEMPT: "1",
				},
				batch,
			);
		assert.throws(() => executorScope(f, action), invalid);
		assert.deepEqual(f.reads.slice(start), probeRoutes(f).slice(0, reads));
		if (action === "model") assert.throws(open, invalid);
		assert.equal(f.supplies.length, 0);
		assert.equal(f.loads, 0);
	});
}

test("executor rechecks the PR, all matching gates, protected main and quota on each operation", (t) => {
	const f = reviewedP3Fixture();
	protectedTree(t, f, undefined, undefined, probeCheckout(t, f));
	const routes = probeRoutes(f);
	const original = executorScope(f, "pending");
	assert.deepEqual(f.reads, routes);
	for (const [round, mutate] of [
		[1, (rows) => rows.push(rows[0])],
		[1, (rows) => (rows[0].head.sha = "c".repeat(40))],
		[2, (checks) => (checks.total_count = 2)],
		[2, (checks) => (checks.check_runs[0].conclusion = "failure")],
		[
			2,
			(checks) =>
				(checks.check_runs[0].completed_at = new Date(f.mergedAt + 1000)
					.toISOString()
					.replace(".000Z", "Z")),
		],
		[3, (main) => (main.protected = false)],
		[3, (main) => (main.commit.sha = "f".repeat(40))],
	]) {
		const start = f.reads.length;
		const route = routes[round - 1];
		const response = f.responses.get(route);
		const changed = structuredClone(response);
		mutate(changed);
		f.responses.set(route, changed);
		assert.throws(() => executorScope(f, "model"), invalid);
		assert.deepEqual(f.reads.slice(start), routes.slice(0, round));
		f.responses.set(route, response);
	}
	for (const [round, header] of [
		[1, "200 core 60 1"],
		[1, "200 core 60 "],
		[2, "200 core 60 0"],
		[2, "304 core 60 20"],
		[3, "200 core 5000 100"],
	]) {
		const start = f.reads.length;
		f.quota = (route) =>
			route === routes[round - 1] ? header : "200 core 60 15";
		assert.throws(() => executorScope(f, "final"), invalid);
		assert.deepEqual(f.reads.slice(start), routes.slice(0, round));
	}
	f.quota = (route) => "200 core 60 " + (2 - routes.indexOf(route));
	const final = executorScope(f, "final");
	assert.equal(final.reviewId, original.reviewId);
	assert.equal(reviewedP3Window(final).deadline, original.applyDeadline);
});

const checkpoint = (x) =>
	join(x.env.RUNNER_TEMP, "preview-prepare-" + parent + "-1.json");

test("a changed execution tree, branch, original or earlier bound stops before Prepare's intent", async (t) => {
	const f = reviewedP3Fixture();
	const x = installParent(t, f);
	protectedTree(t, f);
	const precheck = x.env.PREVIEW_SITE_PRECHECK;
	const reject = async () => {
		await assert.rejects(x.select(), /PREVIEW_(?:P3_|BROWSER_SITE_)/);
		assert.equal(x.dispatches.length, 0);
		assert(!fs.existsSync(checkpoint(x)) && !fs.existsSync(x.parentFile));
	};
	for (const changed of [
		precheck.split("~").slice(0, 3).join("~"),
		precheck.replace("51381248649", "51377977567"),
		precheck.replace(f.record.configurationVersion, f.record.materialVersion),
		precheck.replace(/\.[a-f0-9]{64}$/, "." + "6".repeat(64)),
		precheck.replace(String(f.now + prepareRoom), String(f.now)),
		precheck.replace(String(f.now + prepareRoom), String(f.now + 120_000)),
		precheck.replace(
			String(f.now + prepareRoom),
			String(f.now + prepareRoom - 1),
		),
	]) {
		x.env.PREVIEW_SITE_PRECHECK = changed;
		await reject();
	}
	x.env.PREVIEW_SITE_PRECHECK = precheck;
	const bytes = f.bytes;
	f.bytes = Buffer.from("{}");
	await reject();
	f.bytes = bytes;
	const main = f.responses.get("branches/main");
	f.responses.delete("branches/main");
	await reject();
	f.responses.set("branches/main", { ...main, protected: false });
	await reject();
	f.responses.set("branches/main", {
		...main,
		commit: { sha: f.reviewedHead },
	});
	await reject();
	f.responses.set("branches/main", main);
	const api = x.actions.api;
	let lastRead = 0;
	x.actions.api = (...args) => {
		const result = api(...args);
		if (args[0] === "git/ref/heads/main" && ++lastRead === 2)
			return { ...result, object: { ...result.object, sha: f.reviewedHead } };
		return result;
	};
	await reject();
	assert.equal(lastRead, 2);
	x.actions.api = (...args) => {
		const result = api(...args);
		if (args[0].startsWith("actions/workflows/61/runs?"))
			t.mock.timers.setTime(f.now + 1);
		return result;
	};
	await reject();
});

for (const mode of ["lost reply", "changed head", "late acceptance", "reuse"]) {
	test("reviewed Prepare keeps its original intent on " + mode, async (t) => {
		const f = reviewedP3Fixture();
		const x = installParent(t, f);
		protectedTree(t, f);
		if (mode === "reuse") {
			x.prior.push(x.prepare);
			const selection = await x.select();
			assert.equal(selection.prepareOrigin, "reused");
			assert.equal(selection.prepareRunId, 71);
			await x.select();
			assert.deepEqual(JSON.parse(fs.readFileSync(x.parentFile)), selection);
			assert.equal(x.dispatches.length, 0);
			return;
		}
		const api = x.actions.api;
		x.actions.api = (...args) => {
			const result = api(...args);
			if (args[0] === "actions/workflows/61/dispatches") {
				if (mode === "lost reply") throw new Error("response lost");
				if (mode === "changed head") {
					x.prepare.head_sha = f.reviewedHead;
					x.replies.set(`compare/${f.executorSha}...${f.reviewedHead}`, {
						status: "ahead",
					});
				} else t.mock.timers.setTime(f.now + prepareRoom);
			}
			return result;
		};
		await assert.rejects(
			x.select(),
			/PREVIEW_(?:DISPATCH_UNCONFIRMED|P3_|PREPARE_UNTRUSTED)/,
		);
		const saved = fs.readFileSync(checkpoint(x), "utf8");
		if (mode === "lost reply") assert.equal(saved, "");
		else assert.equal(JSON.parse(saved).workflow_run_id, 71);
		await assert.rejects(x.select(), /PREVIEW_/);
		assert.equal(fs.readFileSync(checkpoint(x), "utf8"), saved);
		assert(!fs.existsSync(x.parentFile));
		assert.equal(x.dispatches.length, 1);
		assert.equal(x.mirrorDispatches.length, 0);
	});
}

test("reviewed scope uses the merged addition, reviewed bytes and a single remaining-work budget", async () => {
	const f = reviewedP3Fixture();
	const scope = readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
	assert(Object.isFrozen(scope));
	assert.equal(scope.start, f.mergedAt);
	assert.equal(scope.blob, f.blob);
	assert.equal(scope.reviewedHead, f.reviewedHead);
	assert.equal(scope.executorSha, scope.merge);
	assert.equal(scope.merge, f.executorSha);
	assert.equal(scope.namespaceUidSha256, p3NamespaceUidSha256(f.namespaceUid));
	assert.equal(scope.bindingSha256, f.record.bindingSha256);
	assert.equal(scope.sourceSha, f.record.sourceSha);
	assert.equal(scope.deadline, scope.expiresAt - 8 * 30_000 - scope.closeoutMs);
	assert.equal(
		readReviewedP3Scope(f.get, f.executorSha, "reserve", f.now).deadline,
		scope.deadline - 30_000,
	);
	assert.equal(
		readReviewedP3Scope(f.get, f.executorSha, "acquire", f.now).deadline,
		scope.expiresAt - 16 * 30_000 - scope.closeoutMs,
	);
	for (const at of [
		scope.start - 1,
		scope.deadline,
		scope.expiresAt,
		scope.expiresAt + 1,
	]) {
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", at),
			invalid,
		);
	}
	for (const step of [
		"check-input-source",
		"prepare-namespace",
		"ordinary",
		"codex",
		"cancel",
		"toString",
	]) {
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, step, f.now),
			invalid,
		);
	}
});

test("public evidence must be unique, complete, available on the reviewed head before merge and identical in both trees", async () => {
	const deny = (f) =>
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
		);
	for (const key of reviewedP3Fixture().responses.keys()) {
		if (key === "branches/main") continue;
		const f = reviewedP3Fixture();
		f.responses.delete(key);
		deny(f);
	}
	for (const [pattern, mutate] of [
		[/path=.github\/p3-remaining/, (rows) => rows.push(rows[0])],
		[/path=.github\/p3-release/, (rows) => rows.push(rows[0])],
		[/path=.github\/p3-remaining/, (rows) => (rows[0].sha = "1".repeat(40))],
		[/\/pulls\?/, (rows) => rows.push(rows[0])],
		[/\/pulls\?/, (rows) => (rows[0].base.ref = "feature")],
		[/\/pulls\?/, (rows) => (rows[0].head.repo.full_name = "fork/fork")],
		[/\/pulls\?/, (rows) => (rows[0].merge_commit_sha = "8".repeat(40))],
		[/check-runs/, (checks) => (checks.total_count = 2)],
		[/check-runs/, (checks) => (checks.check_runs[0].conclusion = "failure")],
		[
			/check-runs/,
			(checks) => (checks.check_runs[0].head_sha = "a".repeat(40)),
		],
		[
			/check-runs/,
			(checks) => (checks.check_runs[0].completed_at = "2026-12-25T03:00:00Z"),
		],
		[/files\?/, (rows) => (rows[0].status = "modified")],
		[/files\?/, (rows) => rows.push(rows[0])],
		[/ref=aaa/, (row) => (row.content = "e30=")],
		[/ref=ddd/, (row) => (row.content = "e30=")],
	]) {
		const f = reviewedP3Fixture();
		mutate([...f.responses].find(([key]) => pattern.test(key))[1]);
		deny(f);
	}
});

test("reviewing different bytes cannot authorize a different target, a past step or an overlapping window", async () => {
	for (const change of [
		(r) => (r.start = p3Deadline - 1),
		(r) => (r.start = r.expiresAt - 1000),
		(r) => (r.expiresAt = r.start),
		(r) => (r.sourceSha = "c".repeat(40)),
		(r) => (r.prepared.attempt = 2),
		(r) => (r.compute.session = "acs"),
		(r) => (r.slot = "p2"),
		(r) => (r.bindingSha256 = ""),
		(r) => (r.materialVersion = "missing"),
		(r) => (r.workMs.acquire = 0),
		(r) => (r.closeoutMs = 0),
		(r) => (r.workMs["prepare-namespace"] = 1000),
		(r) => delete r.workMs.pending,
		(r) => (r.executorSha = "a".repeat(40)),
	]) {
		const f = reviewedP3Fixture({ change });
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
		);
	}
});

test("6178 only the new review after both failures can start the remaining fifteen actions", () => {
	const f = measurementFixture();
	const { start, expiresAt } = f.proposal;
	const read = (at, action = "probe") =>
		readReviewedP3Scope(f.get, f.executorSha, action, at);
	assert.equal(start, Date.parse("2026-12-29T08:15Z"));
	assert.equal(f.previous.record.expiresAt, start);
	assert(f.mergedAt < start);
	assert.throws(() => read(start - 1), invalid);
	assert.throws(() => read(start, "acquire"), invalid);
	const review = read(start);
	assert.equal(review.start, start);
	assert.equal(review.creation.executorSha, f.previous.executorSha);
	assert.equal(review.creation.reviewId, f.priorReview);
	assert.equal(review.interruption.reviewId, f.interrupted.reviewId);
	assert.equal(review.interruption.executorSha, f.interrupted.executorSha);
	assert.equal(review.interruption.blob, f.interrupted.blob);
	assert.notEqual(review.reviewId, review.interruption.reviewId);
	assert.notEqual(review.reviewId, review.creation.reviewId);
	for (const head of [f.previous.executorSha, f.interrupted.executorSha]) {
		let attempted = false;
		assert.throws(
			() =>
				readReviewedP3Scope(
					() => {
						attempted = true;
					},
					head,
					"probe",
					start,
				),
			invalid,
		);
		assert.equal(attempted, false);
	}
	assert.equal(review.applyDeadline, Date.parse("2026-12-30T05:15Z"));
	assert.equal(Object.keys(f.proposal.workMs).length, 15);
	assert.equal(
		Object.values(f.proposal.workMs).reduce((a, b) => a + b),
		1005 * minute,
	);
	for (const action of Object.keys(f.proposal.workMs)) {
		const names = Object.keys(f.proposal.workMs);
		const index = action.startsWith("retire-") ? 0 : names.indexOf(action);
		const suffix = names
			.slice(index, -1)
			.reduce((ms, key) => ms + f.proposal.workMs[key], 0);
		const limit = expiresAt - 180 * minute - suffix;
		if (!index) assert.equal(limit, Date.parse("2026-12-29T12:45Z"));
		assert.equal(read(limit - 1, action).reviewId, review.reviewId);
		assert.throws(() => read(limit, action), invalid);
	}
	const later = measurementFixture({ mergedAt: start + 3000 });
	assert.throws(
		() => readReviewedP3Scope(later.get, later.executorSha, "probe", start),
		invalid,
	);
	assert.equal(
		readReviewedP3Scope(later.get, later.executorSha, "probe", later.mergedAt)
			.start,
		later.mergedAt,
	);
	for (const change of [
		(p) => p.start--,
		(p) => p.expiresAt++,
		(p) => p.closeoutMs--,
		(p) => p.workMs.probe--,
		(p) => (p.workMs.acquire = 1),
		(p) => p.creation.pr++,
		(p) => (p.creation.merge = "f".repeat(40)),
		(p) => p.creation.gateId++,
		(p) => delete p.interruption,
		(p) => (p.interruption.pr = 6175),
		(p) => (p.interruption.merge = p.creation.merge),
		(p) => p.interruption.gateId++,
		(p) => (p.purpose = "6045-p3-initial-measurement"),
		(p) => p.prepared.attempt++,
		(p) => (p.operation = "forbidden"),
	]) {
		const g = measurementFixture({ change });
		assert.throws(
			() => readReviewedP3Scope(g.get, g.executorSha, "probe", start),
			invalid,
		);
	}
	for (const change of [
		(g, p) => (p[0].number = 6175),
		(g, p) => (p[0].number = 6176),
		(g) =>
			g.responses.delete(
				"contents/" + interruptedFile + "?ref=" + g.interrupted.executorSha,
			),
		(g) =>
			g.responses
				.get(`commits?sha=${g.executorSha}&path=${interruptedFile}&per_page=2`)
				.push({ sha: g.previous.executorSha }),
		(g) =>
			g.responses.delete(
				`commits?sha=${g.executorSha}&path=${measurementFile}&per_page=2`,
			),
		(g, p, r, c, h) => h[0].parents.push({ sha: "b".repeat(40) }),
		(g, p, r, c, h) => h.push(h[0]),
		(g, p, r, c) => (c.sha = g.previous.executorSha),
		(g, p, r, c) => (c.files[0].status = "modified"),
		(g, p, r, c) => (c.commit.tree.sha = g.previous.executorSha),
		(g, p, r, c) => (c.parents[0].sha = g.previous.executorSha),
		(g, p, r) => r.total_count++,
		(g, p, r) => (r.check_runs[0].conclusion = "cancelled"),
		(g, p) => (p[0].base.sha = g.previous.executorSha),
		(g) =>
			g.responses.delete(
				"contents/.github/p3-remaining-6045.json?ref=" + g.previous.executorSha,
			),
		(g) =>
			(g.responses.get(
				"commits?sha=" +
					g.executorSha +
					"&path=.github/p3-remaining-6045.json&per_page=2",
			)[0].sha = "f".repeat(40)),
	]) {
		const g = measurementFixture();
		change(
			g,
			g.responses.get("commits/" + g.executorSha + "/pulls?per_page=2"),
			g.responses.get(
				"commits/" +
					g.reviewedHead +
					"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
			),
			g.responses.get("commits/" + g.reviewedHead),
			g.responses.get(
				"commits?sha=" +
					g.executorSha +
					"&path=" +
					measurementFile +
					"&per_page=2",
			),
		);
		assert.throws(
			() => readReviewedP3Scope(g.get, g.executorSha, "probe", start),
			invalid,
		);
	}
});

for (const mode of [
	"complete",
	"wrong base",
	"replaced original",
	"replaced interruption",
	"only interrupted file",
	"no interrupted file",
	"extra merged file",
	"missing head",
	"two parents",
]) {
	test(
		"6178 local creation, interruption and new Git histories: " + mode,
		(t) => {
			const f = measurementFixture();
			f.omitNext = mode === "only interrupted file";
			f.omitInterrupted = mode === "no interrupted file";
			localProbeTree(t, f, mode);
			const admit = () => currentP3Scope(f.executorSha, "retire-recovery");
			if (mode !== "complete") return assert.throws(admit, invalid);
			assert.equal(admit().creation.reviewId, f.priorReview);
			assert.equal(f.identities, 1);
			assert.deepEqual(f.reads, probeRoutes(f));
			assert.throws(() => currentP3Scope(f.executorSha, "acquire"), invalid);
			f.responses.get("branches/main").commit.sha = f.previous.executorSha;
			assert.throws(admit, invalid);
		},
	);
}

test("6178 both retired groups allow exclusive succession before their calendar end without double reservation", () => {
	const f = takeoverFixture();
	const { start, expiresAt, workMs, closeoutMs } = f.proposal;
	const admit = (action, now) =>
		readReviewedP3Scope(f.get, f.executorSha, action, now);
	assert.equal(start, Date.parse("2026-12-28T20:00Z"));
	assert.equal(expiresAt, Date.parse("2026-12-29T20:00Z"));
	assert.equal(closeoutMs, 3600000);
	assert.equal(
		Object.values(workMs).reduce((a, b) => a + b),
		60300000,
	);
	assert(start < f.previous.record.expiresAt);
	assert.throws(() => admit("acquire", start), invalid);
	assert.throws(() => admit("probe", start - 1), invalid);
	const scope = admit("probe", start);
	assert.equal(scope.creation.blob, f.previous.blob);
	assert.equal(scope.creation.expiresAt, f.previous.record.expiresAt);
	assert.equal(scope.requestedStart, start);
	assert.equal(scope.applyDeadline, Date.parse("2026-12-29T17:00Z"));
	assert(start < scope.interruption.expiresAt);
	assert.throws(() => admit("probe", at(15, 0)), invalid);
	assert.equal(scope.start, start);
	const limits = [
		1170, 1170, 1170, 1090, 1080, 1070, 1055, 1050, 1045, 1035, 435, 285, 275,
		260, 180,
	];
	for (const [index, action] of Object.keys(workMs).entries()) {
		const boundary = expiresAt - limits[index] * minute;
		assert.equal(admit(action, boundary - 1).reviewId, scope.reviewId);
		assert.throws(() => admit(action, boundary), invalid);
	}
	const late = takeoverFixture({ mergedAt: start + minute });
	const read = (now) =>
		readReviewedP3Scope(late.get, late.executorSha, "probe", now);
	assert.throws(() => read(start), invalid);
	assert.equal(read(late.mergedAt).start, late.mergedAt);
	const expired = takeoverFixture({ mergedAt: start + 270 * minute });
	assert.throws(
		() =>
			readReviewedP3Scope(
				expired.get,
				expired.executorSha,
				"probe",
				expired.mergedAt,
			),
		invalid,
	);
});

test("6178 same create, two stopped groups and one full measurement through both sources and both Apply reads", async (t) => {
	const { history, delivery, measure, writer } = await import(
		"./support/p3-reviewed-measurement.mjs"
	);
	const { provideReviewedMeasurement, reviewedProbe } = await import(
		"../deploy/ack/preview-reviewed-measurement.ts"
	);
	let adapter;
	// Bind once, just as in a protected launcher. Each isolated history has
	// its own filesystem, registry journal, readers and negative reservations.
	const disconnect = provideReviewedMeasurement({
		installer: {
			originals: (r) => adapter.installer.originals(r),
			current: (r) => adapter.installer.current(r),
		},
		issuer: (r) => adapter.issuer(r),
		publisher: (r) => adapter.publisher(r),
		supplier: {
			lookup: (id) => adapter.supplier.lookup(id),
			retained: (r) => adapter.supplier.retained(r),
			compileDelivery: (r) => adapter.supplier.compileDelivery(r),
			deliverExclusive: (r) => adapter.supplier.deliverExclusive(r),
		},
	});
	t.after(disconnect);
	for (const fault of [
		"first delivery after both original writes",
		"independent measurement after both original writes",
		"fresh four-node evidence after both original writes",
		"target answer lost after both original writes",
		"unchanged",
		"new dates",
		"configuration lost",
		"changed before compilation",
		"withdrawn at delivery",
		"delivery lost",
		"one broader grant",
		"material reply lost",
	]) {
		await t.test(fault, async (t) => {
			const firstDelivery = fault.endsWith("after both original writes");
			const independent =
				fault === "independent measurement after both original writes";
			const renewed = firstDelivery && !fault.startsWith("first delivery");
			// Only renewal fixtures need an earlier historical
			// measurement. Keep the reservation and all reviewed times fixed.
			const earlierMeasurement = (options) => {
				const original = reservedMeasurement(options);
				return { ...original, now: original.now - minute };
			};
			const batch = publisherBatch(
				t,
				undefined,
				firstDelivery
					? renewed
						? earlierMeasurement
						: reservedMeasurement
					: fault === "unchanged"
						? overlapFixture
						: takeoverFixture,
			);
			const { f, env, x, local } = batch;
			const h = history(t, batch, fault);
			const io = delivery(h, batch);
			adapter = h.provider;
			const scope = currentP3Scope(f.executorSha, "probe");
			assert(scope.start < scope.creation.expiresAt);
			assert.equal(h.state.issuer.expiresAt, scope.applyDeadline);
			h.state.reviewId = scope.reviewId;
			const render = () =>
				reviewedProbe(
					scope,
					{ dir: join(h.root, "new-group"), command: "render" },
					h.files.nextDraft,
				);
			if (fault === "unchanged") {
				// The original delivery is history. Only a separately current,
				// uninterrupted grant on the identical revision is usable.
				assert(h.state.taken.expiresAt < Date.now());
				assert.doesNotThrow(render);
				const ready = render();
				h.state.publisher.previous = "active";
				assert.throws(ready.check);
				h.state.publisher.previous = "stopped";
				for (const change of [
					(s) => (s.taken.state = "pending"),
					(s) => {
						s.taken.validFrom = Date.now() + 1;
						s.taken.expiresAt = scope.creation.expiresAt;
					},
					(s) => (s.taken.binding.operation = "0".repeat(64)),
					(s) => (s.taken.itemSha256 = "1".repeat(64)),
					(s) => (s.taken.challenge = ""),
					(s) => (s.retained.validFrom = h.state.taken.expiresAt + 1),
					(s) => (s.retained.pullRevision = "replacement"),
					(s) => (s.retained.fullSupply = "unknown"),
					(s) => (s.retained.expiresAt = Date.now()),
					(s) => (s.retained.current = false),
					(s) => (s.retained.inventory = "remote"),
					(s) => (s.retained.upstream = true),
					(s) => (s.current.handedOff = true),
					(s) => s.current.referencesOutsideGroup.push("other"),
					(s) => (s.current.resourceVersion = "8"),
					(s) => (s.current.isolation = "unknown"),
					(s) => (s.current.sourceUid = "wrong"),
					(s) => s.current.executions++,
					(s) => (s.current.failedGroup = "different"),
					(s) => s.current.failedGroups.pop(),
					(s) => s.current.failedGroups.reverse(),
					(s) => (s.current.failedGroups[0].answer.code = "PROBE_NOT_RECORDED"),
					(s) => delete s.current.failedGroups[1].answer,
					(s) => (s.current.failedGroups[0].stopped = false),
					(s) => (s.current.failedGroups[1].handedOff = true),
					(s) => s.current.failedGroups[0].unresolved.push("unknown"),
					(s) => (s.current.failedGroups[1].inputsSha256 = "3".repeat(64)),
					(s) => (s.current.failedGroups[1].reviewId = scope.reviewId),
					(s) => (s.issuer.previousTrialSha256 = "4".repeat(64)),
					(s) => s.publisher.stoppedExecutors.reverse(),
					(s) => (s.publisher.expiresAt = Date.now() + 990 * minute),
					(s) => (s.current.expiresAt = Date.now() + 990 * minute),
					(s) => (s.retained.expiresAt = Date.now() + 990 * minute),
					(s) => (s.issuer.expiresAt = Date.now() + 990 * minute),
					(s) => (s.issuer.validFrom = Date.now() + 1),
					(s) => (s.issuer.validFrom = scope.requestedStart - 1),
					(s) => (s.issuer.expiresAt = scope.applyDeadline + 1),
					(s) => (s.issuer.expiresAt = Date.now()),
					(s) => (s.issuer.issuedAt = s.issuer.validFrom + 1),
					(s) => (s.issuer.previous = "unknown"),
					(s) => s.issuer.usage[0].intents++,
					(s) => s.issuer.usage[1].accepted++,
					(s) => s.issuer.usage[2].outstanding++,
					(s) => s.issuer.usage.pop(),
					(s) => (s.issuer.trialSha256 = "c".repeat(64)),
					(s) => (s.issuer.originalTrialSha256 = "b".repeat(64)),
					(s) => (s.publisher.dispatch = "revoked"),
					(s) => (s.publisher.previous = "active"),
					(s) => delete s.publisher.previous,
					(s) => (s.publisher.validFrom = Date.now() + 1),
					(s) => (s.publisher.deploy = "pending"),
					(s) => s.publisher.workflows.push("accepted"),
					(s) => s.publisher.cancellations.push("unknown"),
					(s) => (s.publisher.creation = f.executorSha),
					(s) => s.publisher.prepared.attempt++,
				]) {
					const snapshot = structuredClone(h.state);
					change(h.state);
					assert.throws(render, undefined, String(change));
					Object.assign(h.state, snapshot);
				}
				for (const path of [
					h.files.draft,
					h.files.previousDraft,
					h.files.nextDraft,
					join(h.files.previousFailed, "cleanup-receipt.json"),
					join(h.files.previousFailed, "results/n0.json"),
					join(h.files.previousFailed, "run.json"),
					join(h.files.failed, "run.json"),
					join(h.previousFence, "group"),
					join(h.previousFence, "0.start"),
					join(h.previousFence, "0.done"),
					join(h.previousFence, "1.start"),
					join(h.files.registry, "initial-registry.created"),
					join(h.files.session, "session-eci-plan.json"),
					join(h.files.agent, "session-eci-plan.json"),
					join(h.files.failed, "cleanup-receipt.json"),
					join(h.files.failed, "results/n0.json"),
				]) {
					const raw = fs.readFileSync(path);
					try {
						if (
							path === h.files.draft ||
							path === h.files.previousDraft ||
							path === h.files.nextDraft ||
							path.includes("registry")
						)
							fs.appendFileSync(path, " ");
						else fs.writeFileSync(path, "{}");
						assert.throws(render);
					} finally {
						fs.writeFileSync(path, raw);
					}
				}
				// Keep the old directory and every receipt intact even on rejection.
				for (const name of [
					"cleanup-receipt.json",
					"results/n0.json",
					"run.json",
				]) {
					const first = join(h.files.failed, name);
					const second = join(h.files.previousFailed, name);
					const raw = fs.readFileSync(first);
					try {
						fs.writeFileSync(first, fs.readFileSync(second));
						assert.throws(render);
					} finally {
						fs.writeFileSync(first, raw);
					}
				}
				for (const folder of [h.files.failed, h.files.previousFailed]) {
					const result = join(folder, "results/n0.json");
					const request = join(
						folder,
						fs.readdirSync(folder).find((name) => name.startsWith("delete-")),
					);
					for (const [path, change] of [
						[result, (r) => (r.runtime = {})],
						[result, (r) => (r.failed.samples = [])],
						[result, (r) => (r.steps.allow = {})],
						[result, (r) => delete r.target.replicaSet],
						[request, (r) => (r.preconditions.resourceVersion += "1")],
						[request, (r) => (r.preconditions.uid = h.uid)],
					]) {
						const raw = fs.readFileSync(path);
						try {
							const altered = JSON.parse(raw);
							change(altered);
							fs.writeFileSync(path, JSON.stringify(altered));
							assert.throws(render);
						} finally {
							fs.writeFileSync(path, raw);
						}
					}
				}
				const pending = join(h.previousFence, "1.done");
				fs.writeFileSync(pending, "{}", { flag: "wx", mode: 0o600 });
				assert.throws(render);
				fs.unlinkSync(pending);
				const originalDraft = h.files.nextDraft;
				h.files.nextDraft = h.files.previousDraft;
				assert.throws(render);
				h.files.nextDraft = originalDraft;
				assert.equal(fs.existsSync(h.fence), false);
			}
			const { sealed, complete } = await measure(t, h);
			assert.throws(() => io.prepare(sealed));
			assert.deepEqual(io.sent, []);
			if (fault === "configuration lost") {
				h.lose = "p3-input-source";
				assert.throws(
					() => io.cliConfigure(sealed),
					/PREVIEW_CONFIGURATION_PACKAGE_UNAVAILABLE/,
				);
				assert.throws(() => io.prepare(sealed));
				assert.deepEqual(io.sent, []);
				assert.deepEqual(io.writes, ["p3-input-source"]);
				assert.equal(fs.existsSync(join(h.fence, "27.done")), false);
				return;
			}
			if (fault === "new dates") {
				const alias = join(h.inbox, "moved.json");
				fs.copyFileSync(sealed, alias, fs.constants.COPYFILE_EXCL);
				assert.throws(
					() => io.cliConfigure(alias),
					/PREVIEW_CONFIGURATION_PACKAGE_UNAVAILABLE/,
				);
				assert.deepEqual(io.writes, []);
			}
			const binding =
				fault === "new dates"
					? io.cliConfigure(sealed)
					: io.configure(complete);
			if (fault === "new dates")
				assert.throws(
					() => io.cliConfigure(sealed),
					/PREVIEW_CONFIGURATION_PACKAGE_UNAVAILABLE/,
				);
			assert.equal(binding.version, f.record.configurationVersion);
			if (fault === "changed before compilation") {
				fs.appendFileSync(sealed, " ");
				assert.throws(() => io.prepare(sealed));
				assert.deepEqual(io.sent, []);
				assert(fs.existsSync(join(h.fence, "28.start")));
				assert.throws(() => io.prepare(sealed));
				return;
			}
			if (fault === "withdrawn at delivery") {
				h.onCompile = (source) => {
					source.metadata.resourceVersion = "99";
				};
				assert.throws(() => io.prepare(sealed));
				assert.throws(() => io.prepare(sealed));
				assert.deepEqual(io.sent, ["compile"]);
				return;
			}
			if (fault === "delivery lost") {
				h.onDelivery = () => {
					throw Error("lost original answer");
				};
				assert.throws(() => io.prepare(sealed));
				assert.throws(() => io.prepare(sealed));
				await assert.rejects(
					io.provision(complete),
					/PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/,
				);
				assert.deepEqual(io.sent, ["compile", "deliver"]);
				assert.deepEqual(io.writes, ["p3-input-source"]);
				return;
			}
			io.prepare(sealed);
			assert.throws(() => io.prepare(sealed));
			assert.deepEqual(io.sent, ["compile", "deliver"]);
			if (fault === "one broader grant") {
				await assert.rejects(
					io.provision(complete),
					/PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/,
				);
				assert.deepEqual(io.writes, ["p3-input-source"]);
				assert(fs.existsSync(join(h.fence, "29.start")));
				assert(!fs.existsSync(join(h.fence, "29.done")));
				return;
			}
			if (fault === "material reply lost") {
				h.lose = "p3-deploy-material-source";
				await assert.rejects(
					io.provision(complete),
					/PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/,
				);
				await assert.rejects(
					io.provision(),
					/PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/,
				);
				assert.deepEqual(io.writes, [
					"p3-input-source",
					"p3-deploy-material-source",
				]);
				assert(!fs.existsSync(join(h.fence, "29.done")));
				return;
			}
			await io.provision(complete);
			await assert.rejects(
				io.provision(),
				/PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/,
			);
			io.verify();
			let execution = scope;
			if (firstDelivery) {
				const submitted = firstSubmissionFixture({
					execution: x.env.GITHUB_SHA,
					namespaceUid: f.namespaceUid,
					installationId: f.installationId,
					clusterUid: f.clusterUid,
					materialVersion: f.record.materialVersion,
					configurationVersion: f.record.configurationVersion,
				});
				assert.deepEqual(submitted.bytes, f.bytes);
				submitted.withGate =
					renewed && !independent && !fault.startsWith("target answer lost");
				batch.selectReview(submitted);
				t.mock.timers.setTime(f.now);
				env.GITHUB_SHA = f.executorSha;
				execution = readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
				if (independent) {
					const raw = await independentMeasurement(t, h, batch, io, execution);
					await simulateAttachment(
						t,
						h,
						batch,
						io,
						execution,
						binding,
						complete,
						raw,
					);
					assert.equal(f.networkWrite.count, 0);
					return;
				}
				const receipt = renewed
					? await simulateAttachment(
							t,
							h,
							batch,
							io,
							execution,
							binding,
							complete,
						)
					: releaseReceipt(f, execution);
				env.GITHUB_ACTOR_ID = x.env.GITHUB_ACTOR_ID = String(
					receipt.record.actorId,
				);
				for (const [route, response] of receipt.replies)
					x.replies.set(route, response);
				assert.equal(execution.measurement.reviewId, scope.reviewId);
				assert.notEqual(execution.reviewId, scope.reviewId);
				assert.throws(
					() => currentP3Scope(f.executorSha, "materials"),
					invalid,
				);
				assert.throws(
					() => currentP3Scope(f.executorSha, "configuration"),
					invalid,
				);
			}
			if (firstDelivery && !renewed) {
				// The historical package, registry and a correctly signed v1 are
				// retained. None can replace the current evidence in this PR.
				assert.throws(
					() => checkBrowserSiteBeforeImages(env),
					/PREVIEW_INITIAL_NETWORK_INVALID/,
				);
				assert.equal(x.dispatches.length, 0);
				assert.equal(x.mirrorDispatches.length, 0);
				io.verify();
				return;
			}
			env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
			x.env.PREVIEW_SITE_PRECHECK = env.PREVIEW_SITE_PRECHECK;
			x.env.GITHUB_RUN_ID = env.GITHUB_RUN_ID;
			if (renewed) {
				x.env.GH_TOKEN = "inert";
				x.env.GITHUB_OUTPUT = join(x.env.RUNNER_TEMP, "first-daily-output");
			}
			const registry = x.prepareArtifacts.find(
				(row) => row.name === "preview-registry-target-1",
			);
			x.files.get(registry.id).value.prefixSha256 =
				env.PREVIEW_SITE_PRECHECK.split("/")[5];
			const selected = await x.select();
			x.artifacts({ id: Number(parent) }, [
				["preview-parent-source-1", "preview-parent-source.json", selected],
			]);
			await x.execute();
			assert.equal(x.dispatches.length, 1);
			assert.equal(x.mirrorDispatches.length, 0);
			if (renewed) {
				assert.equal(f.contentsReads.length, 22);
				assert.deepEqual(
					f.contentsReads.slice(0, 11),
					f.contentsReads.slice(11),
				);
				assert.equal(
					fs.readFileSync(x.env.GITHUB_OUTPUT, "utf8"),
					"first_daily=" +
						selected.firstCandidate.daily.artifact +
						" " +
						selected.firstCandidate.daily.digest +
						"\n",
				);
				f.networkWrite.lose = fault.startsWith("target answer lost");
				const save = JSON.parse(fs.readFileSync(local.sourceFile));
				const wrong = structuredClone(save);
				wrong.metadata.resourceVersion = "999";
				fs.writeFileSync(local.sourceFile, JSON.stringify(wrong));
				assert.throws(() => publishInputs(env));
				assert.equal(f.networkWrite.count, 0);
				fs.writeFileSync(local.sourceFile, JSON.stringify(save));
				if (f.networkWrite.lose) {
					assert.throws(() => publishInputs(env), /UNCONFIRMED|UNKNOWN/u);
					assert.equal(f.networkWrite.count, 1);
					assert.throws(() => publishInputs(env));
					assert.equal(f.networkWrite.count, 1);
					return;
				}
			}
			assert.equal(publishInputs(env).registryBinding.p3Stage, "install");
			const deployment = JSON.parse(fs.readFileSync(local.secretFile));
			if (renewed) {
				assert.equal(f.networkWrite.count, 1);
				assert.equal(deployment.data[firstNetworkKey], f.networkWrite.seal);
				f.networkWrite.reads.length = 0;
			}
			assert(!JSON.stringify(deployment).includes(h.files.encoded));
			assert(!JSON.stringify(deployment).includes("initialInputsSha256"));
			// The receipt requires a physical directory. On macOS TMPDIR can use a symlink.
			const work = join(fs.realpathSync(local.dir), "apply");
			fs.mkdirSync(work);
			let received;
			const lane = readInputs(
				work,
				"fixture",
				binding.sourceSha,
				env,
				"p3",
				(v) => {
					received = v;
				},
			);
			assert.equal(received.initialWindow.reviewId, execution.reviewId);
			assert.equal(received.configuration, binding.packageSha256);
			if (renewed) {
				assert.deepEqual(f.networkWrite.reads, ["p3-deploy-input"]);
				assert.deepEqual(
					JSON.parse(
						fs.readFileSync(join(lane, ".secrets/p3/p3-first-network-v1.json")),
					),
					f.networkWrite.value,
				);
			}
			if (firstDelivery)
				independentReceiptReads(
					batch,
					lane,
					received.configuration,
					env.AGENT_INFRA_P3_RECEIPT_IDENTITY,
					renewed,
				);
			await writer(h, batch, io, lane, received.initialWindow);
			if (renewed) await renewedHelmGates(t, batch, complete, lane, received);
			io.verify();
		});
	}
});

test("6169 the holder compares both exact trial originals, independent issuance and four future validity intervals", async () => {
	const { compareMeasurementTrials } = await import(
		"../deploy/ack/preview-initial-trial.ts"
	);
	const { trialSource } = await import("./support/p3-trial-source.mjs");
	const until = Date.parse("2026-12-30T08:15:00Z");
	const start = until - 24 * 3600000;
	const issuedAt = Math.min(Date.now() - 10, start - 1000);
	const body = {
		"environments/p3/deploy-materials.json":
			Buffer.from("{}").toString("base64"),
	};
	for (const role of ["api", "worker"])
		body[".secrets/p3/config/" + role + "/configuration.mjs"] =
			Buffer.from("const a=1;").toString("base64");
	const previous = JSON.parse(
		Buffer.from(
			trialSource().prepare({ files: body }, start - 3600000),
			"base64",
		),
	);
	const next = structuredClone(previous);
	for (const [i, t] of next.templates.entries())
		Object.assign(t, { validFrom: start + i, expiresAt: until - i });
	const raw = (v) => Buffer.from(JSON.stringify(v));
	const check = (current, issued = issuedAt) =>
		compareMeasurementTrials(raw(previous), raw(current), issued);
	const result = check(next);
	assert.notEqual(result.trialSha256, result.originalTrialSha256);
	assert.equal(result.validFrom, start + 3);
	assert.equal(result.expiresAt, until - 3);
	assert.equal(result.issuedAt, issuedAt);
	assert.throws(() => check(next, start + 1));
	for (const change of [
		(v) => v.templates.reverse(),
		(v) => v.templates.pop(),
		(v) => (v.templates[0].modelId += "x"),
		(v) => (v.templates[1].runtimeConfigVersion += "x"),
		(v) => (v.templates[2].modelOptionId += "x"),
		(v) => (v.templates[3].reasoningLevel += "x"),
		(v) => (v.templates[0].expiresAt = v.templates[0].validFrom),
		(v) => (v.keySha256 = "c".repeat(64)),
		(v) => (v.subject = "b".repeat(64)),
		(v) => (v.payer = "a".repeat(64)),
		(v) => (v.purpose = "different"),
		(v) => (v.configurationVersion = v.materialVersion),
		(v) => (v.templates[0].used = true),
	]) {
		const changed = structuredClone(next);
		change(changed);
		assert.throws(() => check(changed));
	}
	assert.throws(() =>
		compareMeasurementTrials(
			raw(previous),
			Buffer.from(JSON.stringify(next, null, 2)),
			issuedAt,
		),
	);
});

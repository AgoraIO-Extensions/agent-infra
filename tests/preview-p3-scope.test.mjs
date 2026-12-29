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
	NetworkPolicyProbeError,
	main as probe,
} from "../deploy/ack/networkpolicy-probe.mjs";
import {
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	packageSha256,
} from "../deploy/ack/preview-configuration-package.ts";
import { deployPreview } from "../deploy/ack/preview-deploy.ts";
import {
	checkBrowserSiteBeforeImages,
	publishInputs,
	readInputs,
} from "../deploy/ack/preview-deployment-inputs.ts";
import {
	checkInitialApply,
	initialMaterialWindow,
	initialPreflightWindow,
	initialScope,
} from "../deploy/ack/preview-initial-evidence.ts";
import {
	supplyApplyHistory,
	supplyExecutorHistory,
} from "../deploy/ack/preview-p3-history.ts";
import {
	checkProbeBudget,
	currentP3Scope,
	p3NamespaceUidSha256,
	readP3PairOrigin,
	readP3PostInstallOrigin,
	readPublisherP3Scope,
	readReviewedP3Scope,
	reviewedP3Window,
	reviewedPrepareClock,
} from "../deploy/ack/preview-p3-scope.ts";
import { p3Deadline } from "../deploy/ack/preview-p3-sequence.ts";
import {
	cluster,
	virtualNode,
} from "./support/networkpolicy-probe-cluster.mjs";
import { historyFixture } from "./support/p3-executor-history.mjs";
import {
	liveCluster,
	measureInitialPackage,
	ordinary,
} from "./support/p3-initial-network.mjs";
import { initialImage, initialStatus } from "./support/p3-initial-probe.mjs";
import { p3Release } from "./support/p3-preview-release.mjs";
import {
	at,
	firstSubmissionFixture,
	fullSchedule,
	interruptedFile,
	measurementFile,
	measurementFixture,
	minute,
	mockMeasurementCheckout,
	overlapFixture,
	postInstallOriginFixture,
	reservedMeasurement,
	reviewedP3Fixture,
	takeoverFixture,
} from "./support/p3-reviewed-scope.mjs";
import {
	fixtureClusterUid,
	fixtureNamespaceUid,
	publisher,
} from "./support/preview-input-publisher.mjs";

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
	if (mode === "untracked") fs.writeFileSync(extra, "untracked\n");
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
			args[0] ===
				join(import.meta.dirname, "../scripts/dev-agents/p3-release.mjs")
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
			return JSON.stringify({ ...checked, stamp });
		}
		if (local && bin === "gh") {
			f.executorRequests.push(args);
			throw checkoutBoundary;
		}
		if (checkout && bin === "git" && args.includes("--no-replace-objects"))
			return checkout(args, options);
		if (checkout && bin === "tar" && args[0] === "-xf")
			return execute(bin, args, options);
		if (bin === "kubectl" && lost && options.env.PATH === lost.env.PATH) {
			const result = execute(bin, args, options);
			if (args.includes("patch")) throw new Error("response lost");
			return result;
		}
		if (
			local &&
			((bin === "git" && ["rev-parse", "archive"].includes(args[0])) ||
				(bin === "tar" && args[0] === "-xf") ||
				(bin === "helm" && args[0] === "template") ||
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
		if (args.at(-2) === "\n%{http_code}") return json + "\n200";
		assert.equal(
			args.at(-2),
			"\n%{http_code} %header{x-ratelimit-resource} %header{x-ratelimit-limit} %header{x-ratelimit-remaining}",
		);
		const remaining = 59 - probeRoutes(f).indexOf(route);
		return json + "\n" + (f.quota?.(route) ?? "200 core 60 " + remaining);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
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
		checkout = f.submission
			? historyFixture(fs.realpathSync(local.dir), f, { standalone: true }).run
			: probeCheckout(t, f, "complete", execute);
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
	assert.notEqual(grant.reviewId, reserved.reviewId);
	assert.equal(grant.start, f.mergedAt);
	assert.equal(grant.applyDeadline, at(41, 10));
	assert.equal(grant.expiresAt - grant.deadline - grant.closeoutMs, 53100000);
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
	for (const [stage, stop] of [
		["deploy", at(26, 40)],
		["precheck", at(26, 45)],
		["prepare", at(26, 55)],
		["publish", at(36, 55)],
		["apply", at(39, 25)],
		["pending", at(39, 35)],
		["model", at(39, 50)],
		["final", at(41, 10)],
	]) {
		assert.equal(read(stage, stop - 1).reviewId, grant.reviewId);
		assert.throws(() => read(stage, stop), invalid, stage);
	}
});

test("first delivery requires the exact public change, measured parent and unique successful Gate", () => {
	for (const change of [
		({ files }) => files.pop(),
		({ files }) => files.push({ ...files[1], filename: "tests/extra.mjs" }),
		({ files }) => (files[1].status = "added"),
		({ files }) => (files[1].previous_filename = "scripts/other.mjs"),
		({ files }) => (files[0].sha = "9".repeat(40)),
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
		change(f.responses.get("commits/" + f.reviewedHead), f);
		assert.throws(
			() => readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now),
			invalid,
			String(change),
		);
	}
});

test("first delivery Prepare advances only the recorded allocation and respects an earlier real limit", (t) => {
	const f = firstSubmissionFixture();
	const scope = readReviewedP3Scope(f.get, f.executorSha, "prepare", f.now);
	protectedTree(t, f);
	for (const [name, boundary] of [
		["freeze", at(26, 55)],
		["dispatch", at(27, 5)],
		["freezeOutput", at(27, 34)],
		["resolve", at(27, 40)],
		["resolveOutput", at(32, 45)],
	]) {
		for (const earlier of [0, minute]) {
			const clock = reviewedPrepareClock(
				f.executorSha,
				scope.configurationVersion,
				scope.reviewId,
				scope.applyDeadline - earlier,
			);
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
			const f = firstSubmissionFixture();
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
			const left = action === "apply" ? 47 : 2;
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
			assert(
				!history.calls.some((c) =>
					c.args.includes("refs/pull/6181/head:refs/check/head"),
				),
			);
			if (action !== "apply") return;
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

test("first delivery: archive supplier cannot start another budget at the 20 second boundary", (t) => {
	const f = firstSubmissionFixture();
	let elapsed = 0;
	t.mock.method(performance, "now", () => elapsed);
	f.supplier = (merge, head, pr, end, software) => {
		assert.deepEqual(
			[merge, head, pr, end, software],
			[f.executorSha, f.reviewedHead, 6200, 20000, true],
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
			const firstDelivery =
				fault === "first delivery after both original writes";
			const batch = publisherBatch(
				t,
				undefined,
				firstDelivery
					? reservedMeasurement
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
				batch.selectReview(submitted);
				t.mock.timers.setTime(f.now);
				env.GITHUB_SHA = f.executorSha;
				execution = readReviewedP3Scope(f.get, f.executorSha, "deploy", f.now);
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
			env.PREVIEW_SITE_PRECHECK = checkBrowserSiteBeforeImages(env);
			x.env.PREVIEW_SITE_PRECHECK = env.PREVIEW_SITE_PRECHECK;
			x.env.GITHUB_RUN_ID = env.GITHUB_RUN_ID;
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
			assert.equal(publishInputs(env).registryBinding.p3Stage, "install");
			const deployment = JSON.parse(fs.readFileSync(local.secretFile));
			assert(!JSON.stringify(deployment).includes(h.files.encoded));
			assert(!JSON.stringify(deployment).includes("initialInputsSha256"));
			const work = join(local.dir, "apply");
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
			await writer(h, batch, io, lane, received.initialWindow);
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

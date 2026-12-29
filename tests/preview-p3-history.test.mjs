import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	supplyApplyHistory,
	supplyExecutorHistory,
} from "../deploy/ack/preview-p3-history.ts";
import { currentP3Scope } from "../deploy/ack/preview-p3-scope.ts";
import { checkoutSource } from "../deploy/ack/source-checkout.ts";
import { git, historyFixture } from "./support/p3-executor-history.mjs";
import { fixedP3App } from "./support/p3-model-egress.mjs";
import { approvedBytes } from "./support/p3-preview-release.mjs";
import {
	checkReads,
	reviewedInstall,
	reviewedTransport,
} from "./support/p3-reviewed-preflight.mjs";
import { reviewedP3Fixture } from "./support/p3-reviewed-scope.mjs";
import { publisher } from "./support/preview-input-publisher.mjs";

const packFolder = (root) => join(root, ".git/objects/pack");

for (const action of ["precheck", "publish"]) {
	test(
		"P3 independent archive loads filtered history before private inputs: " +
			action,
		async (t) => {
			const { checkBrowserSiteBeforeImages, publishInputs } = await import(
				"../deploy/ack/preview-deployment-inputs.ts"
			);
			const { readReviewedP3Scope } = await import(
				"../deploy/ack/preview-p3-scope.ts"
			);
			const local = publisher(t, "p3", "deploy");
			const { f, history } = reviewedTransport(
				local.dir,
				"writer",
				{ budget: { balance: 3 } },
				t,
				local.env.PATH,
			);
			const boundary = new Error("isolated before kubeconfig");
			const env = {
				...local.env,
				GITHUB_RUN_ID: "60000000001",
				GITHUB_RUN_ATTEMPT: "1",
				GITHUB_SHA: f.executorSha,
				get KUBERNETES_OIDC_AUDIENCE() {
					throw boundary;
				},
			};
			fs.writeFileSync(
				local.event,
				JSON.stringify({
					inputs: {
						command: "deploy",
						slot: "p3",
						branch: "main",
						source_sha: f.record.sourceSha,
						browser_declaration: approvedBytes(),
					},
				}),
			);
			if (action === "publish") {
				// Supply only the prior job's projection, never its object store or budget.
				const { reviewId } = readReviewedP3Scope(
					(path) => f.responses.get(path),
					f.executorSha,
					"precheck",
					f.now,
				);
				env.PREVIEW_SITE_PRECHECK = [
					[
						env.GITHUB_RUN_ID,
						"1",
						"none",
						"install",
						f.record.prepared.run,
						"c".repeat(64),
						"d".repeat(64),
					].join("/"),
					f.record.configurationVersion,
					"e".repeat(64),
					f.now + 1800000 + "." + reviewId,
				].join("~");
			}
			const run =
				action === "publish" ? publishInputs : checkBrowserSiteBeforeImages;
			assert.throws(
				() => run(env),
				(error) => error === boundary,
			);
			const { git } = checkReads(local.dir, ["writer"]);
			assert.equal(git.filter((row) => row.supply).length, 11);
			assert.deepEqual(history.downloads, []);
			assert(!fs.existsSync(history.checkout));
		},
	);
}

test("P3 archive checks accept only the actual checkout under a linked temporary path", (t) => {
	const dir = fs.mkdtempSync(join(tmpdir(), "p3-alias-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const linked = join(dir, "via-link");
	const target = join(dir, "original");
	fs.mkdirSync(target);
	fs.symlinkSync(target, linked, "dir");
	const { f } = reviewedTransport(linked, "writer", {}, t);
	const scope = currentP3Scope(f.executorSha, "model", { point: "batch" });
	assert.equal(scope.executorSha, f.executorSha);
	checkReads(linked, ["writer"]);
});

test("P3 pending cannot borrow Apply history after the second checkout changes", async (t) => {
	const root = fs.mkdtempSync(
		join(fs.realpathSync(tmpdir()), "history-pending-"),
	);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const app = await fixedP3App(root);
	if (!app) return t.skip("fixed p3 App source absent from shallow checkout");
	const { apply, history, phases, requests, window } = await reviewedInstall(
		t,
		root,
		app,
		"checkout",
	);
	const { initialReviewedHead } = await import(
		"../deploy/ack/preview-initial-evidence.ts"
	);
	const f = reviewedP3Fixture();
	assert.equal(initialReviewedHead(window, f.executorSha), f.reviewedHead);
	assert.throws(
		() => initialReviewedHead({ ...window }, f.executorSha),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => initialReviewedHead(window, f.reviewedHead),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	const ledger = join(root, "scope-reads");
	const before = fs.readFileSync(ledger, "utf8");
	assert.equal(before.trim().split("\n").length, 3);
	fs.appendFileSync(
		join(history.checkout, ".github/p3-remaining-6045.json"),
		"\n",
	);
	await assert.rejects(apply(), /PREVIEW_P3_SCOPE_UNVERIFIED/);
	assert.deepEqual(phases, []);
	assert.deepEqual(requests, []);
	assert.equal(fs.readFileSync(ledger, "utf8"), before);
	assert.equal(history.calls.filter((c) => c.args.includes("fetch")).length, 1);
	assert.equal(history.calls.at(-1).path, history.checkout);
	assert(history.calls.at(-1).args.includes("status"));
});
const pack = (root) => {
	const dir = packFolder(root);
	const names = fs.readdirSync(dir).sort();
	assert.equal(names.length, 2, names.join(", "));
	assert.match(names[0], /^pack-[a-f0-9]{40}\.idx$/);
	assert.equal(names[1], names[0].replace(/\.idx$/, ".pack"));
	return join(dir, names[1]);
};

function fixture(t, archive) {
	const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "history-test-"));
	const f = reviewedP3Fixture();
	const state = historyFixture(dir, f, { archive, native: true });
	t.mock.method(child, "execFileSync", (bin, args, opts) => {
		if (opts.cwd === state.checkout) return state.restore(bin, args, opts);
		assert.equal(bin, "git");
		return state.run(args, opts);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const apply = (end = performance.now() + 20_000) =>
		supplyApplyHistory(state.ids.merge, state.ids.head, 88, end);
	const install = (head = state.ids.head, deadline = Date.now() + 30_000) =>
		supplyExecutorHistory(state.checkout, state.ids.merge, head, deadline);
	const fetches = () => state.calls.filter((c) => c.args.includes("fetch"));
	return { ...state, apply, install, fetches };
}

for (const archive of [
	"unsigned",
	"signed",
	"changed-signature",
	"wrong-tree",
]) {
	test(
		"P3 verifies the second source checkout without a shallow fetch: " +
			archive,
		(t) => {
			const { apply, install, ids, checkout, fetches, downloads } = fixture(
				t,
				archive === "changed-signature" ? "signed" : archive,
			);
			apply();
			if (archive === "changed-signature")
				ids.verification.signature = "changed";
			if (archive === "wrong-tree") ids.tree = "e".repeat(40);
			const restore = () => checkoutSource(ids.merge, checkout, install);
			if (archive === "changed-signature")
				assert.throws(restore, /SOURCE_COMMIT_MISMATCH/);
			else if (archive === "wrong-tree")
				assert.throws(restore, /SOURCE_ARCHIVE_TREE_MISMATCH/);
			else {
				restore();
				assert.equal(git(checkout, "rev-parse", "HEAD"), ids.merge);
				assert.equal(
					git(checkout, "merge-base", ids.head, ids.merge),
					ids.base,
				);
				assert.equal(
					git(checkout, "rev-parse", "--is-shallow-repository"),
					"false",
				);
				assert.equal(git(checkout, "status", "--porcelain"), "");
			}
			assert.deepEqual(
				downloads,
				archive === "changed-signature"
					? ["metadata"]
					: ["metadata", "archive"],
			);
			assert.equal(fetches().length, 1);
		},
	);
}

test("P3 installs one filtered two-head pack into both original archives", (t) => {
	const { apply, install, ids, bootstrap, checkout, calls, fetches } =
		fixture(t);
	const roots = [bootstrap, checkout];
	const indexes = roots.map((root) =>
		fs.readFileSync(join(root, ".git/index")),
	);
	const before = performance.now();
	apply();
	const fetched = performance.now();
	assert.deepEqual(fs.readdirSync(packFolder(checkout)), []);
	install();
	const done = performance.now();
	assert.equal(fetches().length, 1);
	assert.deepEqual(fetches()[0].args.slice(-3), [
		"origin",
		"refs/heads/main:refs/check/merge",
		"refs/pull/88/head:refs/check/head",
	]);
	assert(!fs.existsSync(fetches()[0].path));
	assert.deepEqual(
		fs.readFileSync(pack(bootstrap)),
		fs.readFileSync(pack(checkout)),
	);
	for (const [i, root] of roots.entries()) {
		assert.deepEqual(fs.readFileSync(join(root, ".git/index")), indexes[i]);
		assert.equal(git(root, "rev-parse", "HEAD"), ids.merge);
		assert.equal(
			git(root, "status", "--porcelain", "--untracked-files=all"),
			"",
		);
		assert.equal(git(root, "remote"), "");
		assert(!fs.existsSync(join(root, ".git/objects/info/alternates")));
		for (const head of [ids.merge, ids.head]) {
			assert.equal(
				git(root, "rev-list", head),
				[head, ids.base, ids.old, ids.app].join("\n"),
			);
			assert.equal(
				git(root, "rev-list", head, "--", ".github/p3-release-6045.json"),
				ids.old,
			);
		}
	}
	const types = git(
		bootstrap,
		"verify-pack",
		"-v",
		pack(bootstrap).replace(/\.pack$/, ".idx"),
	)
		.split("\n")
		.filter((s) => /^[a-f0-9]{40} /.test(s))
		.map((s) => s.split(" ")[1]);
	assert.equal(types.filter((n) => n === "commit").length, 5);
	assert.deepEqual(new Set(types), new Set(["tree", "commit"]));
	t.diagnostic(
		JSON.stringify({
			gitCommands: calls.length,
			packBytes: fs.statSync(pack(bootstrap)).size,
			objects: types.length,
			fetchMs: Math.ceil(fetches()[0].ms),
			applyMs: Math.ceil(fetched - before),
			importMs: Math.ceil(done - fetched),
		}),
	);
	assert.throws(() => install(), /PREVIEW_P3_SCOPE_UNVERIFIED/);
	assert.equal(fetches().length, 1);
});

for (const fault of [
	"moved-main",
	"swapped-head",
	"lost-ref",
	"unfiltered",
	"wrong-index",
	"expired",
	"late-fetch",
]) {
	test("P3 stops bootstrap without retry on " + fault, (t) => {
		const { apply, install, source, bootstrap, ids, calls, fetches } =
			fixture(t);
		if (fault === "moved-main")
			git(source, "update-ref", "refs/heads/main", ids.base);
		if (fault === "swapped-head")
			git(source, "update-ref", "refs/pull/88/head", ids.base);
		if (fault === "lost-ref")
			git(source, "update-ref", "-d", "refs/pull/88/head");
		if (fault === "unfiltered")
			git(source, "config", "uploadpack.allowFilter", "false");
		if (fault === "wrong-index") {
			fs.writeFileSync(join(bootstrap, "deploy/ack/app"), "changed");
			git(bootstrap, "add", "-A");
		}
		if (fault === "late-fetch") {
			const clock = performance.now.bind(performance);
			t.mock.method(
				performance,
				"now",
				() => clock() + fetches().length * 20_000,
			);
		}
		assert.throws(() =>
			apply(fault === "expired" ? performance.now() : undefined),
		);
		assert(!calls.some((c) => c.args.includes("update-ref")));
		if (fault === "late-fetch") assert.equal(calls.at(-1), fetches()[0]);
		assert.throws(() => install(), /PREVIEW_P3_SCOPE_UNVERIFIED/);
		assert.equal(fetches().length, fault === "expired" ? 0 : 1);
	});
}

for (const fault of [
	"locator",
	"missing",
	"corrupt",
	"wrong-index",
	"expired",
]) {
	test(
		"P3 does not reacquire the pack for a second archive on " + fault,
		(t) => {
			const { apply, install, bootstrap, checkout, fetches } = fixture(t);
			apply();
			if (fault === "missing") fs.unlinkSync(pack(bootstrap));
			if (fault === "corrupt") {
				const file = pack(bootstrap);
				const prefix = fs.readFileSync(file).subarray(0, 16);
				fs.unlinkSync(file);
				fs.writeFileSync(file, prefix, { flag: "wx" });
			}
			if (fault === "wrong-index") {
				fs.writeFileSync(join(checkout, "deploy/ack/app"), "changed");
				git(checkout, "add", "-A");
			}
			assert.throws(
				() =>
					install(
						fault === "locator" ? "c".repeat(40) : undefined,
						fault === "expired" ? Date.now() : undefined,
					),
				/PREVIEW_P3_SCOPE_UNVERIFIED/,
			);
			assert.equal(fetches().length, 1);
		},
	);
}

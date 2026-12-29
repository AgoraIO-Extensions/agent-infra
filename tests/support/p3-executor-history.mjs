import assert from "node:assert/strict";
import child from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const exec = child.execFileSync;
const root = resolve(import.meta.dirname, "../..");
const repository = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const identity = { NAME: "Fixture", EMAIL: "p3@example.invalid" };
const env = {
	PATH: "/usr/bin:/bin",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
	GIT_AUTHOR_NAME: identity.NAME,
	GIT_COMMITTER_NAME: identity.NAME,
	GIT_AUTHOR_EMAIL: identity.EMAIL,
	GIT_COMMITTER_EMAIL: identity.EMAIL,
};

export const git = (cwd, ...args) =>
	exec("git", args, { cwd, env, encoding: "utf8" }).trim();

// The bootstrap archive has an index only. Exercise the second archive
// either at the index boundary or from its actual source checkout.
function createHistory(dir, f, archive) {
	const source = join(dir, "origin");
	const bootstrap = join(dir, "bootstrap");
	const checkout = join(dir, "main");
	const init = (path) => {
		fs.mkdirSync(path, { mode: 0o700 });
		git(path, "init", "-q", "-b", "main", "--template=");
	};
	init(source);
	git(source, "config", "uploadpack.allowFilter", "true");
	const commit = (label) => {
		git(source, "add", "-A");
		git(source, "commit", "-qm", label);
		return git(source, "rev-parse", "HEAD");
	};
	fs.mkdirSync(join(source, "deploy/ack"), { recursive: true });
	fs.writeFileSync(join(source, "deploy/ack/app"), "app");
	if (f.withGate) {
		const gate = "deploy/ack/networkpolicy-enforcement.mjs";
		fs.copyFileSync(join(root, gate), join(source, gate));
	}
	const app = commit("app");
	let attrsOld;
	let attrsNew;
	const modifiedPilot = [
		"deploy/ack/runners/PILOT-INPUT.md",
		"deploy/ack/runners/pilot-version-source.ts",
	];
	const addedPilot = [
		"deploy/ack/runners/pilot-main-history.ts",
		"deploy/ack/runners/pilot-sync.ts",
		"tests/ack-pilot-sync.test.mjs",
		"tests/support/pilot-sync-fixture.mjs",
	];
	const writePilot = () => {
		for (const file of [...modifiedPilot, ...addedPilot])
			fs.writeFileSync(join(source, file), "pilot " + file);
	};
	const changes = [
		".agents/skills/deliver/SKILL.md",
		...Array.from({ length: 24 }, (_, i) => "upstream-" + i),
	];
	if (f.submission) {
		fs.mkdirSync(join(source, "deploy/ack/runners"), { recursive: true });
		for (const file of modifiedPilot)
			fs.writeFileSync(join(source, file), "previous " + file);
		const attrs = fs.readFileSync(join(root, ".gitattributes"));
		fs.writeFileSync(join(source, ".gitattributes"), attrs.subarray(0, 52));
		attrsOld = commit("old attributes");
		fs.writeFileSync(join(source, ".gitattributes"), attrs);
		attrsNew = commit("current attributes");
		fs.mkdirSync(join(source, ".agents/skills/deliver"), { recursive: true });
		for (const file of changes)
			fs.writeFileSync(join(source, file), "original");
	}
	fs.mkdirSync(join(source, ".github"));
	fs.writeFileSync(join(source, ".github/p3-release-6045.json"), "original");
	const old = commit("old");
	let originalBase;
	let originalCreation;
	let interruptedBase;
	let interruptedMerge;
	if (f.previous) {
		fs.writeFileSync(join(source, "deploy/ack/app"), "first");
		originalBase = commit("first base");
		fs.writeFileSync(
			join(source, ".github/p3-remaining-6045.json"),
			f.previous.bytes,
		);
		originalCreation = commit("original node review");
		fs.writeFileSync(join(source, "deploy/ack/app"), "second");
		interruptedBase = commit("interrupted base");
		fs.writeFileSync(
			join(source, ".github/p3-measurement-6045.json"),
			f.interrupted.bytes,
		);
		interruptedMerge = commit("interrupted review");
	}
	fs.writeFileSync(join(source, "deploy/ack/app"), "executor");
	for (const file of f.submission?.changes ?? []) {
		fs.mkdirSync(dirname(join(source, file)), { recursive: true });
		fs.writeFileSync(join(source, file), "before");
	}
	const measuredBase = commit("base");
	fs.writeFileSync(
		join(
			source,
			f.previous
				? ".github/p3-next-measurement-6045.json"
				: ".github/p3-remaining-6045.json",
		),
		f.bytes,
	);
	let base = measuredBase;
	let measuredTree;
	let measured;
	let previousHead;
	let previousTree;
	let preserved;
	let preservedTree;
	let corrected;
	let correctedTree;
	let validator;
	let validatorTree;
	let baseTree;
	if (f.submission) {
		measured = commit("measured");
		measuredTree = git(source, "rev-parse", "HEAD^{tree}");
		const permit = join(source, f.submission.file);
		const earlier = f.submission.changes.filter(
			(file) =>
				!f.submission.candidateOnly.includes(file) &&
				!file.endsWith("preview-deploy-materials.ts") &&
				!file.endsWith("networkpolicy-probe.mjs") &&
				!file.endsWith("preview-initial-network.ts") &&
				!file.endsWith("preview-initial-measurement.ts") &&
				!file.endsWith("preview-deploy.ts") &&
				!file.endsWith("preview-release.ts"),
		);
		for (const file of earlier)
			fs.writeFileSync(join(source, file), "old head");
		fs.writeFileSync(permit, f.submission.bytes);
		git(source, "add", "-A");
		previousTree = git(source, "write-tree");
		previousHead = git(
			source,
			"commit-tree",
			previousTree,
			"-p",
			measured,
			"-m",
			"preserved",
		);
		for (const file of earlier) fs.writeFileSync(join(source, file), "before");
		fs.unlinkSync(permit);
		for (const file of changes.slice(0, -1))
			fs.writeFileSync(join(source, file), "switched");
		fs.unlinkSync(join(source, changes.at(-1)));
		validator = commit("isolated switch");
		validatorTree = git(source, "rev-parse", "HEAD^{tree}");
		writePilot();
		base = commit("protected pilot");
		baseTree = git(source, "rev-parse", "HEAD^{tree}");
		// Preserve the pre-pilot trees on the independent R and Q side.
		for (const file of modifiedPilot)
			fs.writeFileSync(join(source, file), "previous " + file);
		for (const file of addedPilot) fs.unlinkSync(join(source, file));
		for (const file of f.submission.changes.filter(
			(name) => !f.submission.candidateOnly.includes(name),
		))
			fs.writeFileSync(
				join(source, file),
				f.submission.oldFiles.has(file) ? "old head" : "after",
			);
		fs.writeFileSync(permit, f.submission.bytes);
		git(source, "add", "-A");
		preservedTree = git(source, "write-tree");
		preserved = git(
			source,
			"commit-tree",
			preservedTree,
			"-p",
			validator,
			"-p",
			previousHead,
			"-m",
			"original two-parent submission",
		);
		for (const file of f.submission.corrections)
			fs.writeFileSync(join(source, file), "corrected " + file);
		git(source, "add", "-A");
		correctedTree = git(source, "write-tree");
		corrected = git(
			source,
			"commit-tree",
			correctedTree,
			"-p",
			preserved,
			"-m",
			"first correction",
		);
		writePilot();
		for (const file of f.submission.followup)
			fs.writeFileSync(join(source, file), "followup " + file);
	}
	let merge = commit("merge");
	const tree = git(source, "rev-parse", "HEAD^{tree}");
	let verification = { verified: false };
	if (archive === "signed") {
		const payload = git(source, "cat-file", "commit", merge) + "\n";
		const signature = "fixture";
		const input = payload.replace("\n\n", "\ngpgsig fixture\n\n");
		merge = exec("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
			cwd: source,
			env,
			input,
			encoding: "utf8",
		}).trim();
		git(source, "update-ref", "HEAD", merge);
		verification = { verified: true, payload, signature };
	}
	const head = git(
		source,
		"commit-tree",
		tree,
		"-p",
		base,
		...(corrected ? ["-p", corrected] : []),
		"-m",
		"reviewed",
	);
	git(
		source,
		"update-ref",
		f.submission ? "refs/pull/6185/head" : "refs/pull/88/head",
		head,
	);
	for (const path of archive ? [bootstrap] : [bootstrap, checkout]) {
		init(path);
		for (const folder of [
			"deploy",
			".github",
			...(f.submission
				? [
						"scripts",
						"tests",
						".gitattributes",
						".agents",
						...changes.slice(1, -1),
					]
				: []),
		])
			fs.cpSync(join(source, folder), join(path, folder), { recursive: true });
		git(path, "add", "--force", "--all");
		assert.equal(git(path, "write-tree"), tree);
	}
	if (!archive) {
		const input = exec("git", ["cat-file", "commit", merge], {
			cwd: source,
			env,
		});
		exec("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
			cwd: checkout,
			env,
			input,
		});
		git(checkout, "update-ref", "HEAD", merge);
	}
	const ids = {
		app,
		old,
		attrsOld,
		attrsNew,
		previousHead,
		previousTree,
		preserved,
		preservedTree,
		corrected,
		correctedTree,
		validator,
		validatorTree,
		baseTree,
		base,
		measuredBase,
		measuredTree,
		measured,
		head,
		merge,
		tree,
		verification,
		originalBase,
		originalCreation,
		interruptedBase,
		interruptedMerge,
	};
	fs.writeFileSync(join(dir, "graph"), JSON.stringify(ids), {
		flag: "wx",
		mode: 0o600,
	});
	return ids;
}

// The Git upload-pack, filtering, indexing and local checks are real. The
// transport cannot reach a network, and no test writes to the source tree.
export function historyFixture(
	directory,
	f,
	{ role = "writer", standalone = false, archive, native = false } = {},
) {
	const dir = join(directory, "history");
	if (role === "writer") fs.mkdirSync(dir, { mode: 0o700 });
	const ids =
		role === "writer"
			? createHistory(dir, f, archive)
			: JSON.parse(fs.readFileSync(join(dir, "graph")));
	const source = join(dir, "origin");
	const bootstrap = join(dir, "bootstrap");
	const checkout = join(dir, "main");
	const executorSha = native ? ids.merge : f.executorSha;
	const aliases = native
		? []
		: [
				[f.record.sourceSha, ids.app],
				[f.record.originalMerge, ids.old],
				[f.reviewedHead, ids.head],
				[f.executorSha, ids.merge],
				...(f.submission
					? [
							[f.submission.measuredBase, ids.measuredBase],
							[f.submission.validator, ids.validator],
							[f.submission.validatorTree, ids.validatorTree],
							[f.submission.base, ids.base],
							[f.submission.baseTree, ids.baseTree],
							[f.submission.previousHead, ids.previousHead],
							[f.submission.previousTree, ids.previousTree],
							[f.submission.preserved, ids.preserved],
							[f.submission.preservedTree, ids.preservedTree],
							[f.submission.corrected, ids.corrected],
							[f.submission.correctedTree, ids.correctedTree],
							["c4a3c33d63be897c7eb71693836d147836574cdd", ids.attrsOld],
							["35a9f2d5db8cf8af235d9ec8a16c77bf53e4210c", ids.attrsNew],
							[f.submission.measuredMerge, ids.measured],
							[f.submission.measuredTree, ids.measuredTree],
						]
					: []),
				...(f.previous
					? [
							[f.record.creation.base, ids.originalBase],
							[f.record.creation.merge, ids.originalCreation],
							[f.record.interruption.base, ids.interruptedBase],
							[f.record.interruption.merge, ids.interruptedMerge],
						]
					: []),
			];
	const translated = (str, inverse = false) =>
		aliases.reduce(
			(out, [fixture, real]) =>
				inverse ? out.replaceAll(real, fixture) : out.replaceAll(fixture, real),
			str,
		);
	if (!f.submission)
		f.responses.get(`commits/${f.executorSha}/pulls?per_page=2`)[0].base.sha =
			ids.base;
	const location = () =>
		standalone
			? source
			: role === "writer" && !f.reads.includes("branches/main")
				? bootstrap
				: checkout;
	let bare;
	const calls = [];
	const downloads = [];
	function restore(bin, args, opts) {
		assert.equal(opts.cwd, checkout);
		if (bin === "gh") {
			assert.deepEqual(args, [
				"api",
				`repos/AgoraIO-Extensions/agent-infra/git/commits/${executorSha}`,
			]);
			downloads.push("metadata");
			return JSON.stringify({
				sha: executorSha,
				tree: { sha: ids.tree },
				verification: ids.verification,
			});
		}
		if (bin === "curl") {
			assert.equal(
				args.at(-1),
				`https://codeload.github.com/AgoraIO-Extensions/agent-infra/tar.gz/${executorSha}`,
			);
			downloads.push("archive");
			return exec(
				"git",
				[
					"archive",
					"--format=tar.gz",
					"--prefix=archive/",
					"-o",
					args[args.indexOf("--output") + 1],
					ids.merge,
				],
				{ cwd: source, env },
			);
		}
		assert(bin === "git" || bin === "tar");
		assert(!args.includes("fetch"));
		const output = exec(
			bin,
			args.map((arg) => translated(arg)),
			{ ...opts, env },
		);
		return translated(output, true);
	}
	function run(args, opts) {
		assert.deepEqual(args.slice(0, 2), ["--no-replace-objects", "-C"]);
		assert.equal(opts.env.GIT_NO_LAZY_FETCH, "1");
		assert.equal(
			opts.env.GIT_ALLOW_PROTOCOL,
			args.includes("fetch") ? "https" : "",
		);
		assert(!opts.env.GH_TOKEN && !opts.env.GITHUB_TOKEN);
		assert(opts.timeout > 0 && opts.timeout <= 20_000);
		const supply = args.includes("core.hooksPath=/dev/null");
		const path = args[2] === root ? location() : args[2];
		if (supply && args.includes("init")) {
			assert.equal(role, "writer");
			assert.equal(bare, undefined);
			assert(path.startsWith(join(tmpdir(), "preview-history-")));
			assert.deepEqual(fs.readdirSync(path), []);
			bare = path;
		}
		assert(path === bare || path === location() || path === checkout);
		const parameters = args.map((arg) => translated(arg));
		parameters[2] = path;
		if (args.includes("remote")) {
			assert.equal(path, bare);
			assert.deepEqual(args.slice(-4), ["remote", "add", "origin", repository]);
			parameters[parameters.length - 1] = pathToFileURL(source).href;
		}
		if (args.includes("fetch")) {
			assert.equal(path, bare);
			assert(args.includes("origin"));
			assert(
				args.includes(f.submission ? "--filter=tree:4" : "--filter=tree:2") &&
					args.includes("--filter=blob:none"),
			);
			assert(
				args.includes("--no-recurse-submodules") && args.includes("--no-tags"),
			);
		}
		const call = { supply, path, args, timeout: opts.timeout };
		calls.push(call);
		const start = performance.now();
		const output = exec("git", parameters, {
			...opts,
			env: {
				...opts.env,
				GIT_ALLOW_PROTOCOL: args.includes("fetch") ? "file" : "",
			},
		});
		call.ms = performance.now() - start;
		if (
			args.includes("blob") ||
			args.includes("--git-common-dir") ||
			args.includes("--git-path")
		)
			return output;
		let text = translated(output.toString(), true);
		if (args.includes("--show-toplevel"))
			text = text.replace(path + "\n", root + "\n");
		return Buffer.isBuffer(output) ? Buffer.from(text) : text;
	}
	return {
		source,
		bootstrap,
		checkout,
		ids,
		calls,
		run,
		location,
		restore,
		downloads,
	};
}

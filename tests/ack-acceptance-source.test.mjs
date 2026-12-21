import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readAcceptanceInputs } from "../deploy/ack/acceptance-inputs.ts";

const repository = "AgoraIO-Extensions/agent-infra";
const targetError = { message: "ACCEPTANCE_TARGET_INVALID" };
const sourceSha = "e".repeat(40);
const laneSha = "b".repeat(40);
const fakeSecret = "synthetic-source-diagnostic-do-not-expose";
const envNames = ["p1", "p2", "p3", "p4", "p5", "prod"];

function fixture(t, environment = "p1", mode = "oidc") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "acceptance-source-")));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const deploymentRoot = join(root, "deployment");
	const origin = `https://fixture-${environment}.invalid`;
	const worktree = join(root, "dispatch");
	const app = join(root, "selected-browser-app");
	const file = (target, name, value) => {
		const path = join(target, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(
			path,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
		return path;
	};
	const git = (target, ...args) =>
		execFileSync("git", ["-C", target, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	function commit(target) {
		git(target, "add", "--all");
		git(
			target,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"fixture",
		);
		return git(target, "rev-parse", "HEAD");
	}
	for (const check of [worktree, app]) {
		file(check, "package.json", { name: "fixture" });
		file(check, "apps/web/package.json", { name: "fixture-browser" });
		file(check, "deploy/ack/chart/Chart.yaml", "name: fixture\n");
		// No candidate acceptance script is executed by input selection.
		file(
			check,
			"deploy/ack/acceptance.mjs",
			`throw new Error(${JSON.stringify(fakeSecret)});\n`,
		);
		git(check, "init", "--quiet", "--template=");
	}
	file(app, "app-only.txt", "selected dependency root");
	const dispatchSha = commit(worktree);
	const appSha = commit(app);
	assert.notEqual(appSha, dispatchSha);
	const put = (key, value) => file(deploymentRoot, key, value);
	const lane = {
		environment,
		namespace:
			environment === "prod"
				? "agent-infra"
				: `agent-infra-preview-${environment}`,
		release: "agent-infra",
		source: { sha: laneSha },
	};
	put(`environments/${environment}/lane.json`, lane);
	put(
		`values-${environment}.yaml`,
		`publicOrigin: ${origin}\nplatformWeb:\n  loginMode: ${mode}\n`,
	);
	put(`environments/${environment}/template-preflight.json`, {
		templates: { pi: { modelId: "fixture-model", reasoningLevel: "medium" } },
	});
	put(`.secrets/${environment}/config/api/deployment-identities.json`, {
		schemaVersion: 1,
		origin,
		subjects: { owner: { userId: "fixture-owner" } },
	});
	const material = put("private.json", {
		account: { username: "fixture-login", password: fakeSecret },
		relay: "synthetic-relay-key-used-only-in-tests",
	});
	const release = {
		source: {
			repository,
			sha: sourceSha,
			...(environment === "prod" ? {} : { previewSlot: environment }),
		},
		manifests: { "templates-amd64": { commitSha: sourceSha } },
	};
	const releaseFile = put("selected-release.json", release);
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_SHA: dispatchSha,
		GITHUB_WORKSPACE: worktree,
		AGENT_INFRA_CHART_DIR: join(worktree, "deploy/ack/chart"),
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_OWNER_USER_ID: "fixture-owner",
		AGENT_INFRA_OWNER_CREDENTIALS: material + "#/account",
		AGENT_INFRA_RELAY_KEY: material + "#/relay",
	};
	const read = (
		flags = [],
		{ env: overrides, browser = { worktree: app, sha: appSha }, ...other } = {},
	) =>
		readAcceptanceInputs({
			deploymentRoot,
			environment,
			args: ["--env", environment, "--templates", "pi", ...flags],
			env: overrides ? { ...env, ...overrides } : env,
			sourceSelection: { browser },
			...other,
		});
	return {
		root,
		deploymentRoot,
		origin,
		worktree,
		app,
		appSha,
		dispatchSha,
		release,
		releaseFile,
		lane,
		env,
		put,
		read,
		git,
		commit,
	};
}

test("p1 keeps browser tools on dispatch and uses a different release commit for explicit identity binding", async (t) => {
	const f = fixture(t);
	assert.notEqual(f.dispatchSha, sourceSha);
	const result = await f.read(["--bind-identities"]);
	assert.equal(result.worktree, f.worktree);
	assert.equal(result.source.bindingSourceSha, sourceSha);
	assert.equal(result.login.expectedUserId, "fixture-owner");
	await result.source.verifyCurrent();
});

test("a malformed selected release fails closed before private references are used, even with a good lane", async (t) => {
	const f = fixture(t, "p1", "compatibility");
	f.put("selected-release.json", "{");
	await assert.rejects(
		f.read(["--bind-identities"], {
			env: { AGENT_INFRA_RELAY_KEY: undefined },
		}),
		targetError,
	);
});

for (const environment of envNames) {
	test(`${environment} pins either its selected publication or its legacy lane, and keeps normal login inputs`, async (t) => {
		const f = fixture(t, environment);
		const scenario = environment === "p1" ? f.worktree : f.app;
		const selected = await f.read(["--bind-identities"]);
		assert.equal(selected.worktree, scenario);
		assert.equal(selected.source.bindingSourceSha, sourceSha);
		assert.equal(selected.login.mode, "oidc");
		assert.equal(selected.login.expectedUserId, "fixture-owner");
		assert.deepEqual(selected.selection.templates, ["pi"]);
		const legacy = await f.read(["--bind-identities"], {
			env: { AGENT_INFRA_RELEASE_FILE: undefined },
		});
		assert.equal(legacy.source.bindingSourceSha, laneSha);
		assert.equal(legacy.worktree, scenario);
		await legacy.source.verifyCurrent();
		const ordinary = await f.read([], {
			env: { AGENT_INFRA_RELEASE_FILE: "inaccessible" },
		});
		assert.equal(ordinary.source.bindingSourceSha, undefined);
		assert.equal(ordinary.worktree, scenario);
		await ordinary.source.verifyCurrent();
	});
}

test("a compatibility-only lane need not select a browser or publication", async (t) => {
	const f = fixture(t, "p4", "compatibility");
	const result = await f.read([], {
		browser: null,
		env: { AGENT_INFRA_RELEASE_FILE: "ignored", GITHUB_WORKSPACE: "ignored" },
	});
	assert.equal(result.worktree, undefined);
	assert.equal(result.source.bindingSourceSha, undefined);
	assert.equal(result.login.mode, "compatibility");
	await result.source.verifyCurrent();
	const stopping = await f.read(
		["--bind-identities", "--stop-agents", "--browser"],
		{
			browser: null,
			env: { AGENT_INFRA_RELEASE_FILE: "ignored" },
		},
	);
	assert.equal(stopping.worktree, undefined);
	assert.equal(stopping.source.bindingSourceSha, undefined);
});

test("p1 compatibility without a browser still requires protected dispatch, but no browser package", async (t) => {
	const f = fixture(t, "p1", "compatibility");
	f.git(f.worktree, "rm", "apps/web/package.json");
	const sha = f.commit(f.worktree);
	const result = await f.read([], { env: { GITHUB_SHA: sha }, browser: null });
	assert.equal(result.worktree, undefined);
	await result.source.verifyCurrent();
	await assert.rejects(
		f.read([], { env: { GITHUB_SHA: sha, GITHUB_REF_PROTECTED: "false" } }),
		targetError,
	);
	await assert.rejects(
		f.read(["--browser"], { env: { GITHUB_SHA: sha } }),
		targetError,
	);
});

test("wrong dispatch identity, chart paths, commits and dirty checkouts fail before credential references", async (t) => {
	for (const [name, setup] of [
		["wrong repository", () => ({ GITHUB_REPOSITORY: fakeSecret })],
		["outside main", () => ({ GITHUB_REF: "refs/heads/other" })],
		["unprotected main", () => ({ GITHUB_REF_PROTECTED: "false" })],
		["empty dispatch sha", () => ({ GITHUB_SHA: "" })],
		[
			"alternate checkout",
			(f) => ({
				GITHUB_WORKSPACE: f.app,
				AGENT_INFRA_CHART_DIR: join(f.app, "deploy/ack/chart"),
			}),
		],
		[
			"nested checkout",
			(f) => ({ GITHUB_WORKSPACE: join(f.worktree, "apps") }),
		],
		[
			"other chart",
			(f) => ({ AGENT_INFRA_CHART_DIR: join(f.app, "deploy/ack/chart") }),
		],
		[
			"different tracked bytes",
			(f) => {
				writeFileSync(join(f.worktree, "package.json"), "{}");
			},
		],
		[
			"untracked bytes",
			(f) => {
				writeFileSync(join(f.worktree, "untracked"), fakeSecret);
			},
		],
		[
			"unproven tracked entries",
			(f) => {
				f.git(
					f.worktree,
					"update-index",
					"--assume-unchanged",
					"apps/web/package.json",
				);
			},
		],
	]) {
		await t.test(name, (child) => {
			const f = fixture(child);
			return assert.rejects(
				f.read([], { env: { ...setup(f), AGENT_INFRA_RELAY_KEY: undefined } }),
				targetError,
			);
		});
	}
});

test("other browser lanes keep their independent selected checkout and reject drift or an incorrect source", async (t) => {
	const f = fixture(t, "p3");
	await assert.rejects(f.read([], { browser: null }), targetError);
	await assert.rejects(
		f.read([], { browser: { worktree: f.app, sha: f.dispatchSha } }),
		targetError,
	);
	const selected = await f.read();
	writeFileSync(join(f.app, "apps/web/package.json"), "{}");
	await assert.rejects(selected.source.verifyCurrent, targetError);
	await assert.rejects(f.read(), targetError);
});

test("publication selection rejects wrong repository, slot, SHA and duplicate fields without trusting argv", async (t) => {
	const f = fixture(t, "p5");
	for (const invalid of [
		{ ...f.release, source: { ...f.release.source, repository: fakeSecret } },
		{ ...f.release, source: { ...f.release.source, previewSlot: "p1" } },
		{ ...f.release, source: { ...f.release.source, sha: "main" } },
		{ ...f.release, manifests: [] },
		`{"source":{"repository":"${repository}","sha":"${sourceSha}","sha":"${fakeSecret}"},"manifests":{"x":{}}}`,
	]) {
		f.put("selected-release.json", invalid);
		await assert.rejects(
			f.read(["--bind-identities"]),
			(error) =>
				error.message === targetError.message && error.cause === undefined,
		);
	}
	await assert.rejects(
		f.read(["--bind-identities"], { env: { AGENT_INFRA_RELEASE_FILE: "" } }),
		targetError,
	);
	await assert.rejects(f.read(["--source-sha", sourceSha]), {
		message: "ACCEPTANCE_SELECTION_INVALID",
	});
});

test("a production binding cannot take a preview publication and the legacy lane must match the selected environment", async (t) => {
	const f = fixture(t, "prod");
	f.put("selected-release.json", {
		...f.release,
		source: { ...f.release.source, previewSlot: "p1" },
	});
	await assert.rejects(f.read(["--bind-identities"]), targetError);
	f.put("environments/prod/lane.json", { ...f.lane, environment: "p1" });
	await assert.rejects(
		f.read(["--bind-identities"], {
			env: { AGENT_INFRA_RELEASE_FILE: undefined },
		}),
		targetError,
	);
});

test("the source recheck notices replaced publications, a new release pointer and different selected values", async (t) => {
	const f = fixture(t);
	const initial = await f.read(["--bind-identities"]);
	renameSync(f.releaseFile, f.releaseFile + ".old");
	f.put("selected-release.json", f.release);
	await assert.rejects(initial.source.verifyCurrent, targetError);

	const next = await f.read(["--bind-identities"]);
	f.env.AGENT_INFRA_RELEASE_FILE = f.put("another-release.json", f.release);
	await assert.rejects(next.source.verifyCurrent, targetError);

	const selected = await f.read(["--bind-identities"]);
	f.put(
		"values-p1.yaml",
		"publicOrigin: https://different.invalid\nplatformWeb:\n  loginMode: oidc\n",
	);
	await assert.rejects(selected.source.verifyCurrent, targetError);
});

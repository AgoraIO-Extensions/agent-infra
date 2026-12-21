import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { installRunnerSecrets } from "../deploy/ack/runners/install-runner-secrets.ts";
import { installationRepository } from "../deploy/ack/runners/installation-repository.ts";
import { installPreviewInputs } from "../deploy/ack/runners/provision-preview-inputs.ts";

test("requires a canonical selected deployment root", () => {
	assert.throws(() => installationRepository("relative"), {
		message: "RUNNER_INSTALL_REPOSITORY_INVALID",
	});
});

const address = "ssh://git@fixture.invalid/ai/helm.git";
const scp = "git@fixture.invalid:ai/helm.git";
const different = "ssh://git@different.fixture.invalid/ai/helm.git";
const invalid = { message: "RUNNER_INSTALL_REPOSITORY_INVALID" };
const changed = { message: "RUNNER_INSTALL_SOURCE_CHANGED" };
const control = "agent-infra-preview-control";
const uid = "fixture-kube-system";

function git(root, ...args) {
	return execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Synthetic",
			"-c",
			"user.email=synthetic@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	).trimEnd();
}

function checkout(t, remote = address) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "runner-origin-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const primary = join(root, "primary");
	mkdirSync(primary);
	git(primary, "init", "-q");
	git(primary, "commit", "--allow-empty", "-qm", "synthetic");
	if (remote !== null) git(primary, "config", "remote.origin.url", remote);
	const deployment = join(primary, "agent-infra");
	mkdirSync(deployment);
	return { root, primary, deployment, config: join(primary, ".git/config") };
}

function linked(t, remote = address) {
	const h = checkout(t, remote);
	const second = join(h.root, "linked");
	git(h.primary, "worktree", "add", "--detach", second, "HEAD");
	const deployment = join(second, "agent-infra");
	mkdirSync(deployment);
	const marker = join(second, ".git");
	const gitDir = git(second, "rev-parse", "--absolute-git-dir");
	return { ...h, deployment, marker, second, gitDir };
}

for (const layout of [checkout, linked]) {
	test(
		layout.name + " refuses a deployment that becomes a separate checkout",
		(t) => {
			const h = layout(t);
			const prior = installationRepository(h.deployment);
			git(h.deployment, "init", "-q");
			assert.equal(
				git(h.deployment, "rev-parse", "--show-toplevel"),
				h.deployment,
			);
			assert.throws(() => prior.requireUnchanged(), changed);
			assert.throws(() => installationRepository(h.deployment), invalid);
		},
	);
}

test("ordinary checkout keeps its original common directory", (t) => {
	const h = checkout(t);
	const other = checkout(t);
	const prior = installationRepository(h.deployment);
	const common = join(other.primary, ".git");
	writeFileSync(join(h.primary, ".git/commondir"), common + "\n");
	assert.equal(
		git(
			h.deployment,
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
		),
		common,
	);
	assert.throws(() => prior.requireUnchanged(), changed);
	assert.throws(() => installationRepository(h.deployment), invalid);
});

for (const layout of [checkout, linked]) {
	for (const key of ["core.bare", "core.worktree"]) {
		test(
			layout.name + " rejects a different work tree selected by " + key,
			(t) => {
				const h = layout(t);
				const other = join(h.root, "other");
				mkdirSync(other);
				if (h.second)
					git(h.primary, "config", "extensions.worktreeConfig", "true");
				const prior = installationRepository(h.deployment);
				const target = key === "core.bare" ? "true" : other;
				if (h.second) git(h.second, "config", "--worktree", key, target);
				else git(h.primary, "config", key, target);
				assert.equal(
					git(h.deployment, "rev-parse", "--is-inside-work-tree"),
					"false",
				);
				assert.throws(() => prior.requireUnchanged(), changed);
				assert.throws(() => installationRepository(h.deployment), invalid);
			},
		);
	}
}

test("linked checkout accepts explicit matching configuration and tracks its identity", (t) => {
	const h = linked(t);
	git(h.primary, "config", "extensions.worktreeConfig", "true");
	git(h.second, "config", "--worktree", "core.worktree", h.second);
	assert.equal(git(h.deployment, "rev-parse", "--show-toplevel"), h.second);
	const prior = installationRepository(h.deployment);
	assert.equal(prior.repository, address);
	prior.requireUnchanged();
	appendFileSync(join(h.gitDir, "config.worktree"), "\n# rewritten fixture\n");
	assert.throws(() => prior.requireUnchanged(), changed);
});

for (const remote of [address, scp]) {
	for (const layout of [checkout, linked]) {
		test(
			layout.name +
				" resolves the single approved SSH/SCP origin " +
				(remote === scp ? "SCP" : "SSH"),
			(t) => {
				const h = layout(t, remote);
				const prior = installationRepository(h.deployment);
				assert.equal(prior.repository, address);
				prior.requireUnchanged();
				// Ordinary changes to the working tree do not change its origin.
				writeFileSync(join(h.deployment, "unselected-data"), "fixture");
				prior.requireUnchanged();
			},
		);
	}
}

test("accepts native linked worktree metadata written as relative paths", (t) => {
	const h = linked(t);
	writeFileSync(h.marker, "gitdir: " + relative(h.second, h.gitDir) + "\n");
	writeFileSync(join(h.gitDir, "gitdir"), relative(h.gitDir, h.marker) + "\n");
	const source = installationRepository(h.deployment);
	assert.equal(source.repository, address);
	source.requireUnchanged();
});

test("fixed configuration lookup ignores ambient Git environment, redirects and external includes", (t) => {
	const h = checkout(t);
	const elsewhere = join(h.root, "external.config");
	writeFileSync(elsewhere, '[remote "origin"]\n\turl = ' + different + "\n");
	git(h.primary, "config", "include.path", elsewhere);
	git(h.primary, "config", "url." + different + ".insteadOf", address);
	const pollution = {
		GIT_CONFIG: elsewhere,
		GIT_CONFIG_GLOBAL: elsewhere,
		GIT_CONFIG_SYSTEM: elsewhere,
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "remote.origin.url",
		GIT_CONFIG_VALUE_0: different,
		GIT_DIR: join(h.root, "does-not-exist"),
		GIT_WORK_TREE: h.root,
		GIT_COMMON_DIR: h.root,
	};
	const previous = Object.fromEntries(
		Object.keys(pollution).map((key) => [key, process.env[key]]),
	);
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	Object.assign(process.env, pollution);
	const origin = installationRepository(h.deployment);
	assert.equal(origin.repository, address);
	origin.requireUnchanged();
	git(h.primary, "config", "--unset", "remote.origin.url");
	assert.throws(() => installationRepository(h.deployment), invalid);
	assert.throws(() => origin.requireUnchanged(), changed);
});

test("alternate worktree configuration cannot supply a missing common origin", (t) => {
	const h = linked(t, null);
	git(h.primary, "config", "extensions.worktreeConfig", "true");
	git(h.second, "config", "--worktree", "remote.origin.url", different);
	assert.throws(() => installationRepository(h.deployment), invalid);
	git(h.primary, "config", "remote.origin.url", address);
	assert.equal(installationRepository(h.deployment).repository, address);
});

for (const remote of [
	null,
	"https://fixture.invalid/ai/helm.git",
	"ssh://other@fixture.invalid/ai/helm.git",
	"ssh://git@fixture.invalid:2222/ai/helm.git",
	"ssh://git@fixture.invalid/another/helm.git",
	"ssh://git@fixture.invalid/ai/helm.git\nssh://git@fixture.invalid/ai/helm.git",
	" " + address,
]) {
	test("rejects malformed or absent origin " + JSON.stringify(remote), (t) => {
		const h = checkout(t, remote);
		assert.throws(() => installationRepository(h.deployment), invalid);
	});
}

test("rejects a duplicate origin even when both values are identical", (t) => {
	const h = checkout(t);
	git(h.primary, "config", "--add", "remote.origin.url", address);
	assert.throws(() => installationRepository(h.deployment), invalid);
});

for (const layout of [checkout, linked]) {
	test(
		layout.name + " rejects a config symlink instead of following it",
		(t) => {
			const h = layout(t);
			renameSync(h.config, h.config + ".moved");
			symlinkSync(h.config + ".moved", h.config);
			assert.throws(() => installationRepository(h.deployment), invalid);
		},
	);
}

test("rejects a decoy source, symlinked working directory and mismatched linked backlink", (t) => {
	const h = linked(t);
	const alias = join(h.root, "agent-infra");
	symlinkSync(h.deployment, alias);
	assert.throws(() => installationRepository(alias), invalid);
	const decoy = join(h.second, "decoy");
	mkdirSync(decoy);
	assert.throws(() => installationRepository(decoy), invalid);
	assert.throws(() => installationRepository(h.second), invalid);
	writeFileSync(join(h.gitDir, "gitdir"), join(h.primary, ".git") + "\n");
	assert.throws(() => installationRepository(h.deployment), invalid);
});

for (const [name, change] of [
	[
		"same-address file replacement",
		(h) => {
			copyFileSync(h.config, h.config + ".same");
			renameSync(h.config + ".same", h.config);
		},
	],
	[
		"in-place rewrite that keeps the origin",
		(h) => appendFileSync(h.config, "\n# rewritten fixture\n"),
	],
	[
		"new address",
		(h) => git(h.primary, "config", "remote.origin.url", different),
	],
	["unsafe mode", (h) => chmodSync(h.config, 0o666)],
	[
		"same-address worktree pointer replacement",
		(h) => {
			copyFileSync(h.marker, h.marker + ".same");
			renameSync(h.marker + ".same", h.marker);
		},
	],
	[
		"same-address common pointer rewrite",
		(h) => {
			writeFileSync(
				join(h.gitDir, "commondir"),
				h.config.slice(0, -"/config".length) + "\n",
			);
		},
	],
	[
		"replaced selected deployment directory",
		(h) => {
			renameSync(h.deployment, h.deployment + ".old");
			mkdirSync(h.deployment);
		},
	],
]) {
	test("recheck refuses " + name, (t) => {
		const h = linked(t);
		const origin = installationRepository(h.deployment);
		change(h);
		assert.throws(() => origin.requireUnchanged(), changed);
	});
}

const ok = (stdout = "") => ({
	status: 0,
	stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
});
const b64 = (text) => Buffer.from(text).toString("base64");

for (const mode of [
	"selected origin",
	"wrong projected origin",
	"same-address drift",
	"nested checkout",
]) {
	test(
		"the repository projection uses its independent selected origin with " +
			mode,
		async (t) => {
			const h = linked(t, scp);
			const selected = installationRepository(h.deployment);
			const trace = [];
			const secrets = new Map();
			const provisioned = installPreviewInputs(
				{ slot: "p1", kubeSystemUid: uid, repository: selected.repository },
				{ kind: "repository" },
				{
					async kubectl(args, input) {
						selected.requireUnchanged();
						const [, command, resource, name] = args;
						if (command === "get" && resource === "namespace") {
							trace.push("uid");
							return ok(uid);
						}
						if (command === "create" && resource === "namespace") {
							trace.push("draft");
							return ok({
								apiVersion: "v1",
								kind: "Namespace",
								metadata: { name: control },
							});
						}
						if (command === "-n" && resource === "agent-infra-deployer") {
							trace.push("project");
							if (mode === "same-address drift")
								appendFileSync(h.config, "\n# same value\n");
							if (mode === "nested checkout") git(h.deployment, "init", "-q");
							selected.requireUnchanged();
							return ok(
								[
									mode === "wrong projected origin" ? different : address,
									"fixture deploy key",
									"fixture known hosts",
								]
									.map(b64)
									.join("\n"),
							);
						}
						if (command === "-n") {
							trace.push(args[5]);
							return ok(secrets.get(args[5]) ?? "");
						}
						if (command === "create") {
							const object = JSON.parse(input);
							trace.push("create:" + object.metadata.name);
							object.metadata.uid = "fixture-object";
							object.metadata.resourceVersion = "5";
							secrets.set(object.metadata.name, object);
							return ok(object);
						}
						trace.push(
							name === "--field-manager=preview-inputs-installer"
								? "grant"
								: "namespace",
						);
						return ok();
					},
				},
			);
			if (mode === "selected origin") await provisioned;
			else
				await assert.rejects(provisioned, {
					message: "PREVIEW_INPUT_PROVISION_FAILED",
				});
			if (mode === "selected origin") {
				assert.equal(
					secrets.get("p1-input-source").data["helm-repository"],
					b64(address),
				);
				assert.equal(trace.at(-1), "grant");
			} else assert.deepEqual(trace, ["uid", "draft", "namespace", "project"]);
		},
	);
}

test("runner secrets uses the same approved SSH spelling and never trusts supplied key content for the origin", async (t) => {
	const h = checkout(t, scp);
	const approved = installationRepository(h.deployment);
	const write = (name, data) => {
		const path = join(h.root, name);
		writeFileSync(path, data, { mode: 0o600 });
		return path;
	};
	const contents = [];
	const install = (moveCommon = false) =>
		installRunnerSecrets(
			{
				repository: approved.repository,
				kubeSystemUid: uid,
				githubAppJson: write("app.json", '{"id":1,"installation_id":2}'),
				githubAppKey: write("app.pem", "fixture app key"),
				deployerKey: write("deploy.pem", different),
				knownHosts: write("known_hosts", "fixture hosts"),
			},
			{
				async prepareClusterManifest() {
					approved.requireUnchanged();
				},
				async prepareLogStorage() {
					if (moveCommon) {
						const other = checkout(t, different);
						writeFileSync(
							join(h.primary, ".git/commondir"),
							join(other.primary, ".git") + "\n",
						);
					}
					approved.requireUnchanged();
				},
				async kubectl(args, input) {
					approved.requireUnchanged();
					if (input === undefined) return ok(uid);
					const object = JSON.parse(input);
					contents.push(object);
					return ok("secret/" + object.metadata.name + "\n");
				},
			},
		);
	await install();
	const [app, deployer] = contents;
	assert.equal(app.metadata.name, "arc-github-app");
	assert.equal(deployer.metadata.name, "production-deployer");
	assert.equal(deployer.data["helm-repository"], b64(address));
	assert.equal(deployer.data["helm-deploy-key"], b64(different));
	contents.length = 0;
	await assert.rejects(install(true), {
		message: "RUNNER_SECRET_LOG_PREPARE_FAILED",
	});
	assert.deepEqual(contents, []);
});

test("observer clear remains independent of Git source verification", async () => {
	const calls = [];
	await installPreviewInputs(
		{ slot: "p1", kubeSystemUid: uid },
		{ kind: "observer-clear" },
		{
			async kubectl(args) {
				calls.push(args);
				return ok(calls.length === 1 ? uid : "");
			},
		},
	);
	assert.equal(calls.length, 2);
	assert.equal(calls[1][5], "p1-pi-checkpoint-readonly");
});

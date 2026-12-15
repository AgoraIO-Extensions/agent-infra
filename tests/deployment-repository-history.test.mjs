import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	countDeploymentInputChanges,
	deploymentInputPaths,
	deploymentRepositoryHistory,
} from "../deploy/ack/deployment-repository-history.ts";

function repository(t, { filter = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), "deployment-history-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = join(root, "source");
	mkdirSync(source);
	const git = (...args) =>
		execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	if (filter) git("config", "uploadpack.allowFilter", "true");
	const write = (path, text = `${path}\n`) => {
		mkdirSync(dirname(join(source, path)), { recursive: true });
		writeFileSync(join(source, path), text);
	};
	const commit = (message = "change") => {
		git("add", "-A");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=f@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			message,
		);
		return git("rev-parse", "HEAD");
	};
	for (const path of [
		"agent-infra/values-prod.yaml",
		"agent-infra/values-p2.yaml",
		"agent-infra/environments/prod/lane.json",
		"agent-infra/runners/x.yaml",
		"agent-infra/scripts/render.mjs",
	])
		write(path);
	const base = commit("base");
	let count = 0;
	const history = (options) => {
		const dir = join(root, `history-${count++}.git`);
		mkdirSync(dir);
		const calls = [];
		const reader = deploymentRepositoryHistory(
			(args) => {
				calls.push(args);
				const result = spawnSync("git", ["-C", dir, ...args], {
					encoding: "utf8",
				});
				return { status: result.status, stdout: result.stdout };
			},
			`file://${source}`,
			options,
		);
		return { reader, calls };
	};
	return { git, write, commit, history, base, source };
}

test("the input paths follow the Spec list and swap only the environment entries for a slot", () => {
	const shared = [
		"agent-infra/releases/",
		"agent-infra/values.schema.json",
		"agent-infra/deploy.sh",
		"agent-infra/scripts/",
	];
	assert.deepEqual(deploymentInputPaths("prod"), [
		"agent-infra/values-prod.yaml",
		"agent-infra/values-generic-chart-prod.yaml",
		"agent-infra/environments/prod/",
		"agent-infra/.secrets/prod/",
		...shared,
	]);
	assert.deepEqual(deploymentInputPaths("p2"), [
		"agent-infra/values-p2.yaml",
		"agent-infra/values-generic-chart-p2.yaml",
		"agent-infra/environments/p2/",
		"agent-infra/.secrets/p2/",
		...shared,
	]);
});

test("directories cover everything below them and files match exactly", () => {
	for (const [path, prod, p2] of [
		["agent-infra/values-prod.yaml", 1, 0],
		["agent-infra/values-prod.yaml.orig", 0, 0],
		["agent-infra/values-generic-chart-prod.yaml", 1, 0],
		["agent-infra/environments/prod/lane.json", 1, 0],
		["agent-infra/environments/production/x", 0, 0],
		["agent-infra/.secrets/prod/a", 1, 0],
		["agent-infra/releases/v1.json", 1, 1],
		["agent-infra/scripts/a.mjs", 1, 1],
		["agent-infra/deploy.sh", 1, 1],
		["agent-infra/values.schema.json", 1, 1],
		["agent-infra/values-p2.yaml", 0, 1],
		["agent-infra/environments/p2/lane.json", 0, 1],
		["agent-infra/runners/x.yaml", 0, 0],
		["other/agent-infra/values-prod.yaml", 0, 0],
	]) {
		assert.equal(countDeploymentInputChanges([path], "prod"), prod, path);
		assert.equal(countDeploymentInputChanges([path], "p2"), p2, path);
	}
});

test("the production gate checks real origin history without moving the Plan checkout", (t) => {
	const r = repository(t);
	const checkout = join(dirname(r.source), "checkout");
	const remote = `file://${r.source}`;
	execFileSync("git", ["clone", "--quiet", "--depth=1", remote, checkout]);
	const entry = fileURLToPath(
		new URL("../deploy/ack/production-deployment-inputs.ts", import.meta.url),
	);
	const gate = (code, extra = {}) => {
		const result = spawnSync(process.execPath, [entry], {
			cwd: checkout,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
				GITHUB_REF: "refs/heads/main",
				GITHUB_REF_PROTECTED: "true",
				GITHUB_SHA: "a".repeat(40),
				PLANNED_EXECUTOR_SHA: "a".repeat(40),
				AGENT_INFRA_PRODUCTION_PHASE: "apply",
				DEPLOY_COMMAND: "deploy",
				PLANNED_DEPLOY_IDENTITY: "service-account",
				PRODUCTION_DEPLOY_IDENTITY: "service-account",
				AGENT_INFRA_PRODUCTION_IDENTITY: "service-account",
				AGENT_INFRA_HELM_REMOTE_SHA256: createHash("sha256")
					.update(remote)
					.digest("hex"),
				PLANNED_HELM_COMMIT: r.base,
				...extra,
			},
		});
		assert.equal(result.status, code ? 2 : 0, result.stderr);
		assert.equal(result.stdout, "");
		assert.equal(result.stderr, code ? `${code}\n` : "");
		assert.equal(
			execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
			r.base,
		);
	};
	gate();
	r.write("agent-infra/values-p2.yaml", "new preview");
	const preview = r.commit();
	gate();
	gate("DEPLOY_GATE_MAIN_CHANGED", { PLANNED_HELM_COMMIT: preview });
	gate("DEPLOY_IDENTITY_CHANGED", { GITHUB_REF_PROTECTED: "false" });
	gate("DEPLOY_IDENTITY_CHANGED", { PLANNED_EXECUTOR_SHA: preview });
	gate("DEPLOY_IDENTITY_CHANGED", { PLANNED_DEPLOY_IDENTITY: "direct-oidc" });
	gate("DEPLOY_HELM_MAIN_UNREADABLE", { AGENT_INFRA_HELM_REMOTE_SHA256: "" });
	r.write("agent-infra/environments/prod/lane.json", "new production");
	r.commit();
	gate("DEPLOY_HELM_MAIN_MOVED");
	r.git("checkout", "--quiet", "--orphan", "unrelated");
	const orphan = r.commit("unrelated root");
	r.git("update-ref", "refs/heads/main", orphan);
	gate("DEPLOY_HELM_COMMIT_NOT_MAIN");
	renameSync(r.source, join(dirname(r.source), "unavailable"));
	gate("DEPLOY_HELM_MAIN_UNREADABLE");
});

test("main at the recorded commit has no changes", (t) => {
	const r = repository(t);
	const { reader } = r.history();
	assert.deepEqual(reader.changes(r.base, "main", "prod"), {
		main: r.base,
		changed: 0,
	});
});

test("a commit far behind main is found by deepening history without reading blobs", (t) => {
	const r = repository(t);
	r.write("agent-infra/runners/x.yaml", "moved\n");
	const moved = r.commit();
	const commits = Array.from(
		{ length: 300 },
		(_, index) =>
			`commit refs/heads/main\ncommitter Fixture <f@example.invalid> ${index} +0000\ndata 1\n.\n${index === 0 ? `from ${moved}\n` : ""}\n`,
	);
	execFileSync("git", ["-C", r.source, "fast-import", "--quiet"], {
		input: commits.join(""),
	});
	const main = r.git("rev-parse", "refs/heads/main");
	const { reader, calls } = r.history({ requireOmittedBlobs: true });
	assert.deepEqual(reader.changes(r.base, "main", "prod"), {
		main,
		changed: 0,
	});
	const fetches = calls.filter(([command]) => command === "fetch");
	assert.deepEqual(
		fetches.map((args) => args.find((arg) => arg.startsWith("--de"))),
		["--depth=1", "--deepen=256", "--deepen=512"],
	);
	assert.ok(fetches.every((args) => args.includes("--filter=blob:none")));
});

test("changed input paths are counted, including both sides of a rename", (t) => {
	const r = repository(t);
	r.write("agent-infra/values-prod.yaml", "changed\n");
	r.write("agent-infra/runners/x.yaml", "changed\n");
	r.commit();
	const { reader } = r.history();
	assert.equal(reader.changes(r.base, "main", "prod").changed, 1);
	renameSync(
		join(r.source, "agent-infra/values-prod.yaml"),
		join(r.source, "agent-infra/old.yaml"),
	);
	r.write("agent-infra/environments/prod/lane.json", "moved\n");
	const main = r.commit();
	assert.deepEqual(reader.changes(r.base, "main", "prod"), {
		main,
		changed: 2,
	});
});

test("a change reverted before the current main counts as none", (t) => {
	const r = repository(t);
	r.write("agent-infra/values-prod.yaml", "changed\n");
	r.commit();
	r.write("agent-infra/values-prod.yaml");
	r.commit();
	const { reader } = r.history();
	assert.equal(reader.changes(r.base, "main", "prod").changed, 0);
});

test("a commit outside main's history is refused", (t) => {
	const r = repository(t);
	r.git("switch", "-q", "-c", "side");
	r.write("agent-infra/runners/x.yaml", "side\n");
	const side = r.commit("side");
	r.git("switch", "-q", "main");
	r.commit();
	const { reader } = r.history();
	assert.equal(reader.changes(side, "main", "prod"), undefined);
});

test("an explicit later commit counts that range and an earlier one is refused", (t) => {
	const r = repository(t);
	r.write("agent-infra/values-prod.yaml", "changed\n");
	const middle = r.commit();
	r.write("agent-infra/scripts/render.mjs", "changed\n");
	const main = r.commit();
	const { reader } = r.history();
	assert.deepEqual(reader.changes(r.base, middle, "prod"), {
		main,
		changed: 1,
	});
	assert.equal(reader.changes(middle, main, "prod").changed, 1);
	assert.equal(reader.changes(main, middle, "prod"), undefined);
});

test("a server that ignores the blob filter is refused when blobs must stay omitted", (t) => {
	const r = repository(t, { filter: false });
	r.commit();
	assert.throws(
		() =>
			r
				.history({ requireOmittedBlobs: true })
				.reader.changes(r.base, "main", "p2"),
		/^Error: DEPLOYMENT_HISTORY_UNFILTERED$/u,
	);
	assert.equal(r.history().reader.changes(r.base, "main", "prod").changed, 0);
});

test("an unreadable remote is reported as unavailable", (t) => {
	const r = repository(t);
	const dir = join(r.source, "..", "unreadable.git");
	mkdirSync(dir);
	const reader = deploymentRepositoryHistory(
		(args) => {
			const result = spawnSync("git", ["-C", dir, ...args], {
				encoding: "utf8",
			});
			return { status: result.status, stdout: result.stdout };
		},
		`file://${join(r.source, "..", "missing")}`,
	);
	assert.throws(
		() => reader.changes(r.base, "main", "prod"),
		/^Error: DEPLOYMENT_HISTORY_UNAVAILABLE$/u,
	);
});

test("a preview slot counts its own and the shared paths", (t) => {
	const r = repository(t);
	r.write("agent-infra/values-prod.yaml", "changed\n");
	const production = r.commit();
	r.write("agent-infra/values-p2.yaml", "changed\n");
	const slot = r.commit();
	r.write("agent-infra/scripts/x.mjs");
	const shared = r.commit();
	const { reader } = r.history({ requireOmittedBlobs: true });
	assert.equal(reader.changes(r.base, production, "p2").changed, 0);
	assert.equal(reader.changes(production, slot, "p2").changed, 1);
	assert.equal(reader.changes(slot, shared, "p2").changed, 1);
});

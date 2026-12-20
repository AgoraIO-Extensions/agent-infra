import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalProgramLoader } from "../deploy/ack/consumption-producer.ts";

const repository = fileURLToPath(new URL("../", import.meta.url));
const worker = "apps/platform-worker/src";
const modules = {
	"parent-workload-image-projection.ts":
		'import { projection } from "./shared.js"; export const parentWorkloadImageProjectionV1 = projection;',
	"session-demand-images.ts":
		'export const readOnlySessionImageDatabaseUrlV1 = () => { throw new Error("CACHE_NORMAL_TEST_READONLY"); };',
	"session-reserve-adapter.ts":
		"export const createSessionSandboxReserveResourceInputV1 = () => 0;",
	"session-workload-adapter.ts":
		"export const sessionSandboxReserveResourcesV1 = () => []; export const hasSessionSandboxIdentityV1 = () => false;",
	"workload-runtime.ts":
		"export const workloadResourceConfigurationHashV1 = () => 0;",
	"shared.ts": 'export const projection = () => "FIXTURE_SOURCE_MATCH";',
};
function git(root, ...args) {
	return execFileSync("git", ["-C", root, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}
function commit(root) {
	git(root, "add", "-A");
	git(
		root,
		"-c",
		"commit.gpgsign=false",
		"-c",
		"user.name=Test",
		"-c",
		"user.email=fixture@example.test",
		"commit",
		"-qm",
		"fixture",
	);
	return git(root, "rev-parse", "HEAD");
}
function write(path, bytes) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, bytes);
}
function fixture(t) {
	const temp = realpathSync(
		mkdtempSync(join(tmpdir(), "consumption-producer-")),
	);
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const tools = join(temp, "tools");
	const app = join(temp, "app");
	for (const root of [tools, app]) {
		mkdirSync(root);
		git(root, "init", "-q");
		write(join(root, "package.json"), '{"type":"module"}\n');
		write(join(root, ".gitignore"), "node_modules\nignored-*\n");
		for (const [file, source] of Object.entries(modules))
			write(join(root, worker, file), source);
	}
	write(
		join(tools, "packages/config/tsconfig.base.json"),
		'{"compilerOptions":{"verbatimModuleSyntax":true}}\n',
	);
	for (const stem of [
		"normal-consumption-worker",
		"consumption-producer",
		"consumption-hash",
		"consumption-scheduling",
		"consumption-diagnostics",
		"preview-slot",
	]) {
		const path = `deploy/ack/${stem}.ts`;
		mkdirSync(dirname(join(tools, path)), { recursive: true });
		copyFileSync(join(repository, path), join(tools, path));
	}
	write(join(tools, "deploy/ack/chart/Chart.yaml"), "name: fixture\n");
	symlinkSync(
		join(repository, "node_modules"),
		join(tools, "node_modules"),
		"dir",
	);
	return { tools, app, toolsSha: commit(tools), appSha: commit(app) };
}
async function build(f, changes = {}) {
	const { buildNormalProducer } = await import(
		pathToFileURL(join(f.tools, "deploy/ack/consumption-producer.ts")).href
	);
	return buildNormalProducer({
		toolsSha: f.toolsSha,
		appWorktree: f.app,
		appSha: f.appSha,
		...changes,
	});
}

test("bundles the actual Worker adapter while binding projectors to both frozen Git trees", async (t) => {
	const f = fixture(t);
	const { program, requireUnchanged } = await build(f);
	assert.match(program.code, /readNormalInventory/u);
	assert.match(program.code, /FIXTURE_SOURCE_MATCH/u);
	assert.ok(program.externals.includes("@agent-infra/platform-store"));
	assert.deepEqual([...new Set(program.externals)].sort(), program.externals);
	assert.doesNotThrow(requireUnchanged);
});

test("refuses a committed transitive projector change and a competing module resolution", async (t) => {
	const f = fixture(t);
	write(
		join(f.app, worker, "shared.ts"),
		'export const projection = () => "DIFFERENT";',
	);
	await assert.rejects(build(f, { appSha: commit(f.app) }), {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
	write(join(f.app, worker, "shared.ts"), modules["shared.ts"]);
	write(
		join(f.app, worker, "shared.js"),
		'export const projection = () => "DIFFERENT";',
	);
	await assert.rejects(build(f, { appSha: commit(f.app) }), {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
});

test("reconfirmation rejects checkout and ignored input drift before the caller uses its evidence", async (t) => {
	const f = fixture(t);
	const { requireUnchanged } = await build(f);
	write(join(f.app, "untracked"), "changed");
	assert.throws(requireUnchanged, {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
	rmSync(join(f.app, "untracked"));
	assert.doesNotThrow(requireUnchanged);
	git(f.app, "update-index", "--skip-worktree", `${worker}/shared.ts`);
	write(
		join(f.app, worker, "shared.ts"),
		'export const projection = () => "HIDDEN_CHANGE";',
	);
	assert.equal(git(f.app, "status", "--porcelain"), "");
	assert.throws(requireUnchanged, {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
});

test("refuses wrong tools and release HEAD and a symlinked transitive projector", async (t) => {
	const f = fixture(t);
	await assert.rejects(build(f, { toolsSha: "f".repeat(40) }), {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
	await assert.rejects(build(f, { appSha: "f".repeat(40) }), {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
	rmSync(join(f.app, worker, "shared.ts"));
	symlinkSync(
		join(f.tools, worker, "shared.ts"),
		join(f.app, worker, "shared.ts"),
	);
	await assert.rejects(build(f, { appSha: commit(f.app) }), {
		message: "CACHE_WORKER_PROJECTION_UNVERIFIED",
	});
});

test("loader receives large stdin and reports allowlisted errors only when requested", () => {
	const invoke = (program, request, diagnostics) =>
		spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				normalProgramLoader(join(repository, "package.json"), diagnostics),
			],
			{
				input: JSON.stringify({ program, request }),
				timeout: 10_000,
				encoding: "utf8",
			},
		);
	const data = invoke(
		{
			code: "module.exports.readNormalInventory=async request=>({length:request.payload.length});",
			externals: [],
		},
		{ payload: "x".repeat(300_000) },
		false,
	);
	assert.equal(data.status, 0, data.stderr);
	assert.deepEqual(JSON.parse(data.stdout), { length: 300_000 });
	const program = {
		code: 'module.exports.readNormalInventory=async(r,l,mark)=>{mark("CATALOG");const e=Error("private payload");e.code="42501";throw e;};',
		externals: [],
	};
	for (const diagnostics of [false, true]) {
		const failure = invoke(program, {}, diagnostics);
		assert.equal(failure.status, 1);
		assert.equal(failure.stdout, "");
		assert.equal(
			failure.stderr,
			`${
				diagnostics
					? 'CACHE_NORMAL_DIAGNOSTIC_INVENTORY_DATABASE_PERMISSION\nCACHE_NORMAL_DETAIL {"stage":"CATALOG","errorType":"Error","code":"42501"}\n'
					: ""
			}CACHE_NORMAL_ENUMERATION_UNAVAILABLE\n`,
		);
	}
});

test("cache-plan source selection requires protected tools for previews and production", async (t) => {
	const f = fixture(t);
	const { prepareConsumptionProducer } = await import(
		pathToFileURL(join(f.tools, "deploy/ack/consumption-producer.ts")).href
	);
	const release = { sha: f.appSha };
	const environment = (slot, extra = {}) => ({
		AGENT_INFRA_SOURCE_WORKTREE: f.app,
		AGENT_INFRA_CHART_DIR: join(f.tools, "deploy/ack/chart"),
		...(slot === "prod"
			? { AGENT_INFRA_PRODUCTION_EXECUTOR_SHA: f.toolsSha }
			: {
					GITHUB_REPOSITORY: "AgoraIO-Extensions/agent-infra",
					GITHUB_REF: "refs/heads/main",
					GITHUB_REF_PROTECTED: "true",
					GITHUB_WORKSPACE: f.tools,
					GITHUB_SHA: f.toolsSha,
				}),
		...extra,
	});
	git(f.tools, "update-ref", "refs/remotes/origin/main", f.toolsSha);
	for (const slot of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
		const product = await prepareConsumptionProducer(
			slot,
			release,
			environment(slot),
		);
		assert.match(product.program.code, /FIXTURE_SOURCE_MATCH/u);
		product.requireUnchanged();
	}
	for (const overrides of [
		{ GITHUB_REF_PROTECTED: "false" },
		{ GITHUB_REF: "refs/heads/feature" },
		{ AGENT_INFRA_CHART_DIR: f.app },
		{ GITHUB_WORKSPACE: f.app },
	]) {
		await assert.rejects(
			prepareConsumptionProducer("p3", release, environment("p3", overrides)),
			{
				message: "CACHE_PRODUCER_SOURCE_INVALID",
			},
		);
	}
	git(f.tools, "update-ref", "-d", "refs/remotes/origin/main");
	await assert.rejects(
		prepareConsumptionProducer("prod", release, environment("prod")),
		{ message: "CACHE_PRODUCER_SOURCE_INVALID" },
	);
});

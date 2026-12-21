import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { productionPreflightFixture } from "./support/production-template-preflight-fixture.mjs";

function succeeded(result) {
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	return result.stdout ? JSON.parse(result.stdout) : undefined;
}

function refused(result, code) {
	assert.ifError(result.error);
	assert.equal(result.status, 2, result.stdout || result.stderr);
	assert.equal(result.stdout, "");
	assert.equal(result.stderr, code + "\n");
}

const cache = (f, env) =>
	f.runReadOnly("template-preflight-cache-status.ts", ["--cache-status"], env);
const mount = (f, env) =>
	f.runReadOnly(
		"template-preflight-verify.ts",
		["--verify-capacity-mount"],
		env,
	);
const live = (f, output, env) =>
	f.runReadOnly(
		"template-preflight-verify.ts",
		["--verify-live", "--ordinary-readback-input", output],
		{
			AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(f.root, "readback.ts"),
			...env,
		},
	);
const ready = (f) => {
	assert.equal(succeeded(f.run()).status, "adopted");
	assert.equal(f.jobs().length, 4);
};

test("the verified unborn dispatch decides current measurement and cache reuse in both directions", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		releaseScoped: true,
	});
	assert.equal(
		succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })).status,
		"adopted",
	);
	const jobs = f.jobs();
	assert.equal(jobs.length, 4);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
	rmSync(join(f.dispatch, "node_modules"));
	assert.equal(existsSync(join(f.dispatch, "node_modules")), false);
	const allowed = succeeded(cache(f, { FIXTURE_REJECT_CAPACITY: "app" }));
	assert.equal(allowed.current, true);
	assert.equal(allowed.retained, true);
	const denied = succeeded(cache(f, { FIXTURE_REJECT_CAPACITY: "dispatch" }));
	assert.equal(denied.current, false);
	assert.equal(denied.sameInstallation, true);
	assert.equal(denied.measurementTuples.length, 4);
	assert.deepEqual(f.jobs(), jobs);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
});

for (const retained of [false, true]) {
	test(`a protected ${retained ? "retained" : "current"} rejection cannot be overridden by the App`, (t) => {
		const f = productionPreflightFixture(t, {
			capacityDecisions: true,
			retained,
		});
		const result = f.run({ FIXTURE_REJECT_CAPACITY: "dispatch" });
		refused(
			result,
			retained
				? "RETAINED_CAPACITY_INCOMPLETE"
				: "TEMPLATE_CAPACITY_RECEIPT_MISMATCH",
		);
		assert.equal(f.jobs().length, 1);
		assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
		assert.equal(
			existsSync(join(f.archive, "worker/execution-capacity-profiles.json")),
			false,
		);
	});
}

test("the dispatch approves retained measurements and reuses their result without invoking the App validator", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		retained: true,
		headed: true,
	});
	assert.deepEqual(succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })), {
		status: "completed",
		receipts: 1,
	});
	const jobs = f.jobs();
	assert.equal(jobs.length, 2);
	assert.deepEqual(succeeded(f.run({ FIXTURE_REJECT_CAPACITY: "app" })), {
		status: "completed",
		receipts: 0,
	});
	assert.deepEqual(f.jobs(), jobs);
	assert.deepEqual(new Set(f.capacityDecisions()), new Set(["dispatch"]));
});

test("missing protected workflow facts or changed tracked dependencies stop before measurement", (t) => {
	const f = productionPreflightFixture(t, { capacityDecisions: true });
	for (const override of [
		{ GITHUB_WORKFLOW_SHA: undefined },
		{ GITHUB_REF_PROTECTED: "false" },
		{ RUNNER_TEMP: undefined },
	])
		refused(f.run(override), "PREFLIGHT_PROTECTED_TOOL_DRIFT");
	refused(
		f.run({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "1".repeat(40) }),
		"PREFLIGHT_PROTECTED_PLAN_DRIFT",
	);
	refused(
		cache(f, {
			GITHUB_WORKFLOW_REF: undefined,
			GITHUB_WORKFLOW_SHA: undefined,
			RUNNER_TEMP: undefined,
		}),
		"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE",
	);
	appendFileSync(
		join(
			f.dispatch,
			"packages/platform-core/src/workload-resource-configuration.ts",
		),
		"\n// fixture drift\n",
	);
	refused(cache(f), "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE");
	assert.deepEqual(f.jobs(), []);
	assert.deepEqual(f.capacityDecisions(), []);
});

test("a clean protected archive missing its validator dependency has no fallback", (t) => {
	const f = productionPreflightFixture(t, { capacityDecisions: true });
	rmSync(join(f.dispatch, "deploy/ack/template-capacity-policy.ts"));
	const git = (...args) =>
		execFileSync("git", ["-C", f.dispatch, ...args], {
			encoding: "utf8",
		}).trim();
	git("add", "--all");
	const tree = git("write-tree");
	writeFileSync(
		f.metadataFile,
		JSON.stringify({ sha: f.proof.tool.sourceSha, tree: { sha: tree } }),
	);
	refused(
		cache(f, { AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree }),
		"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE",
	);
	f.save(f.proofFile, { ...f.proof, tool: { ...f.proof.tool, treeSha: tree } });
	refused(
		f.run({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree }),
		"PREFLIGHT_PROTECTED_TOOL_DRIFT",
	);
	refused(
		f.runReadOnly("template-preflight-verify.ts", ["--verify-capacity-mount"], {
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree,
		}),
		"template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT",
	);
	assert.deepEqual(f.jobs(), []);
	assert.deepEqual(f.capacityDecisions(), []);
});

test("live verification keeps the original readback criteria and rechecks dispatch dependencies", (t) => {
	const f = productionPreflightFixture(t, {
		capacityDecisions: true,
		releaseScoped: true,
	});
	ready(f);
	const decisions = f.capacityDecisions();
	const output = join(f.root, "capacity-readback.json");
	const verify = () =>
		f.runReadOnly(
			"template-preflight-verify.ts",
			["--verify-live", "--ordinary-readback-input", output],
			{
				AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY: join(
					f.root,
					"later-readback.ts",
				),
				FIXTURE_REJECT_CAPACITY: "dispatch",
			},
		);
	const result = verify();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(readFileSync(output, "utf8")).profiles.length, 4);
	assert.deepEqual(f.capacityDecisions(), decisions);
	rmSync(output);
	appendFileSync(
		join(f.dispatch, "deploy/ack/template-capacity-policy.ts"),
		"\n// fixture drift\n",
	);
	refused(verify(), "template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT");
	assert.equal(existsSync(output), false);
	assert.equal(f.jobs().length, 4);
});

for (const [lane, file, verification] of [
	["dispatch", "deploy/ack/template-capacity-policy.ts", "mount"],
	["app", "deploy/ack/workload-capacity.ts", "mount"],
	["dispatch", "deploy/ack/template-capacity-policy.ts", "live"],
	["app", "deploy/ack/workload-capacity.ts", "cache"],
]) {
	test(`${verification} rejects ${lane} drift during production input selection`, (t) => {
		const f = productionPreflightFixture(t, {
			releaseScoped: verification === "cache",
		});
		const dependency = join(f[lane], file);
		const before = readFileSync(dependency);
		const output = join(f.root, "readback.json");
		const options = {
			AGENT_INFRA_KUBECONFIG: undefined,
			AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE: undefined,
		};
		const normal = mount(f, options);
		assert.equal(normal.status, 0, normal.stderr);
		assert.deepEqual(f.commands(), []);
		if (verification === "cache") {
			ready(f);
			assert.equal(succeeded(cache(f)).current, true);
		}
		const commands = f.commands();
		const jobs = f.jobs();
		appendFileSync(
			join(f.deployment, "scripts/image-registry.mjs"),
			`\nimport { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(dependency)}, "\\n// fixture drift\\n");\n`,
		);
		const result =
			verification === "mount"
				? mount(f, options)
				: verification === "live"
					? live(f, output)
					: cache(f);
		assert.notDeepEqual(readFileSync(dependency), before);
		const sourceCode =
			lane === "dispatch"
				? "PREFLIGHT_PROTECTED_TOOL_DRIFT"
				: "PREFLIGHT_SOURCE_INVALID";
		refused(
			result,
			verification === "cache"
				? "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE"
				: "template-preflight: " + sourceCode,
		);
		assert.deepEqual(f.commands(), commands);
		assert.deepEqual(f.jobs(), jobs);
		assert.equal(existsSync(output), false);
	});
}

test("SDK mount refuses dispatch drift during ledger read before using archive evidence", (t) => {
	const f = productionPreflightFixture(t, {
		layout: "dual",
		historical: true,
		oldRelease: false,
	});
	const dependency = join(f.dispatch, "deploy/ack/template-capacity-policy.ts");
	const before = readFileSync(dependency);
	const replacement = join(f.root, "change-during-ledger.mjs");
	f.save(
		replacement,
		`
import subprocess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const call = subprocess.execFileSync;
subprocess.execFileSync = (program, args, ...rest) => {
  const result = call(program, args, ...rest);
  if (program === "kubectl" && args.includes("production-preflight-results"))
    appendFileSync(${JSON.stringify(dependency)}, "\\n// fixture drift\\n");
  return result;
};
syncBuiltinESMExports();
`,
	);
	const result = mount(f, { NODE_OPTIONS: "--import=" + replacement });
	assert.notDeepEqual(readFileSync(dependency), before);
	refused(result, "template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT");
	assert.deepEqual(f.commands(), [
		"-n agent-infra-deployer get secret production-preflight-results -o json",
	]);
	assert.deepEqual(f.jobs(), []);
});

test("live verification refuses drift during profile read without publishing the declaration", (t) => {
	const f = productionPreflightFixture(t, { releaseScoped: true });
	ready(f);
	const dependency = join(f.dispatch, "deploy/ack/template-capacity-policy.ts");
	const before = readFileSync(dependency);
	const profiles = join(f.archive, "worker/execution-capacity-profiles.json");
	const output = join(f.root, "readback.json");
	const replacement = join(f.root, "change-during-read.mjs");
	f.save(
		replacement,
		`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const result = read(file, ...args);
  if (file === ${JSON.stringify(profiles)})
    fs.appendFileSync(${JSON.stringify(dependency)}, "\\n// fixture drift\\n");
  return result;
};
syncBuiltinESMExports();
`,
	);
	const result = live(f, output, { NODE_OPTIONS: "--import=" + replacement });
	assert.notDeepEqual(readFileSync(dependency), before);
	refused(result, "template-preflight: PREFLIGHT_PROTECTED_TOOL_DRIFT");
	assert.equal(existsSync(output), false);
	assert.equal(f.jobs().length, 4);
});

test("protected live verification requires the ignored built App catalog to remain a regular file", async (t) => {
	const f = productionPreflightFixture(t, {
		releaseScoped: true,
		ignoredCatalog: true,
	});
	ready(f);
	const catalog = "packages/model-catalog/dist/index.mjs";
	const file = join(f.app, catalog);
	const backup = file + ".saved";
	const git = (...args) =>
		execFileSync("git", ["-C", f.app, ...args], { encoding: "utf8" }).trim();
	assert.equal(git("ls-files", catalog), "");
	assert.equal(git("status", "--porcelain"), "");

	const valid = join(f.root, "valid-readback.json");
	const normal = live(f, valid);
	assert.equal(normal.status, 0, normal.stderr);
	assert.equal(JSON.parse(readFileSync(valid, "utf8")).profiles.length, 4);
	assert.equal(statSync(valid).mode & 0o777, 0o600);
	assert.equal(statSync(valid).nlink, 1);

	const registry = join(f.deployment, "scripts/image-registry.mjs");
	const originalRegistry = readFileSync(registry, "utf8");
	for (const phase of ["before inputs", "during input selection"]) {
		for (const replacement of ["missing", "directory", "symlink"]) {
			await t.test(`${replacement} catalog ${phase}`, () => {
				const output = join(f.root, "invalid-readback.json");
				const commands = f.commands();
				try {
					if (phase === "before inputs") {
						renameSync(file, backup);
						if (replacement === "directory") mkdirSync(file);
						if (replacement === "symlink") symlinkSync(backup, file);
					} else {
						const target = JSON.stringify(file);
						const saved = JSON.stringify(backup);
						appendFileSync(
							registry,
							`
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
renameSync(${target}, ${saved});
${replacement === "directory" ? `mkdirSync(${target});` : replacement === "symlink" ? `symlinkSync(${saved}, ${target});` : ""}
`,
						);
					}
					const result = live(f, output);
					assert.equal(existsSync(backup), true);
					assert.equal(git("status", "--porcelain"), "");
					refused(result, "template-preflight: PREFLIGHT_SOURCE_INVALID");
					assert.deepEqual(f.commands(), commands);
					assert.equal(existsSync(output), false);
					assert.deepEqual(
						readdirSync(f.root).filter((name) =>
							name.startsWith(".preflight-verify-"),
						),
						[],
					);
				} finally {
					if (existsSync(backup)) {
						rmSync(file, { recursive: true, force: true });
						renameSync(backup, file);
					}
					writeFileSync(registry, originalRegistry);
				}
			});
		}
		assert.equal(f.jobs().length, 4);
	}
});

test("live and mount reject an explicit release replaced during image input selection", (t) => {
	const f = productionPreflightFixture(t, { oldRelease: false });
	const output = join(f.root, "changed-release-readback.json");
	const original = readFileSync(f.releaseFile);
	appendFileSync(
		join(f.deployment, "scripts/image-registry.mjs"),
		`
		import { renameSync, copyFileSync } from "node:fs";
		const path = ${JSON.stringify(f.releaseFile)};
		renameSync(path, path + ".previous");
		copyFileSync(path + ".previous", path);
	`,
	);
	refused(mount(f), "template-preflight: PREFLIGHT_SOURCE_INVALID");
	assert.deepEqual(readFileSync(f.releaseFile), original);
	assert.ok(existsSync(f.releaseFile + ".previous"));
	refused(live(f, output), "template-preflight: PREFLIGHT_SOURCE_INVALID");
	refused(cache(f), "TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE");
	assert.deepEqual(f.commands(), []);
	assert.deepEqual(f.jobs(), []);
	assert.equal(existsSync(output), false);
});

test("preflight diagnoses a publication replaced before selecting the image configuration directory", async (t) => {
	const f = productionPreflightFixture(t, { oldRelease: false });
	const original = readFileSync(f.releaseFile);
	const hook = join(f.root, "replace-after-installation-read.mjs");
	const marker = join(f.root, "publication-replaced");
	const output = join(f.root, "readback.json");
	f.save(
		hook,
		`
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const read = fs.readFileSync;
		fs.readFileSync = (path, ...args) => {
			const bytes = read(path, ...args);
			if (path === ${JSON.stringify(join(f.secrets, "material/installation.json"))} &&
				new Error().stack.includes("template-preflight-cache-inputs.ts") &&
				!fs.existsSync(${JSON.stringify(marker)})) {
				const publication = process.env.AGENT_INFRA_RELEASE_FILE;
				fs.renameSync(publication, publication + ".previous");
				fs.copyFileSync(publication + ".previous", publication);
				fs.writeFileSync(${JSON.stringify(marker)}, "");
			}
			return bytes;
		};
		syncBuiltinESMExports();
	`,
	);
	const env = { NODE_OPTIONS: "--import=" + hook };
	for (const [name, run, code] of [
		["current Apply", () => f.run(env), "PREFLIGHT_SOURCE_INVALID"],
		[
			"retained Apply",
			() => f.run(env, ["--retained"]),
			"PREFLIGHT_SOURCE_INVALID",
		],
		[
			"mount",
			() => mount(f, env),
			"template-preflight: PREFLIGHT_SOURCE_INVALID",
		],
		[
			"live",
			() => live(f, output, env),
			"template-preflight: PREFLIGHT_SOURCE_INVALID",
		],
		[
			"cache status",
			() => cache(f, env),
			"TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE",
		],
	]) {
		await t.test(name, () => {
			rmSync(marker, { force: true });
			const before = statSync(f.releaseFile).ino;
			const result = run();
			assert.ok(existsSync(marker), result.stderr);
			assert.notEqual(statSync(f.releaseFile).ino, before);
			assert.deepEqual(readFileSync(f.releaseFile), original);
			assert.deepEqual(f.commands(), []);
			assert.deepEqual(f.jobs(), []);
			assert.equal(existsSync(output), false);
			refused(result, code);
		});
	}
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import YAML from "yaml";
import { imageNames } from "../../deploy/release/image-manifest.mjs";

const exec = promisify(execFile);
const workflow = YAML.parse(await fs.readFile(".github/workflows/ci.yml", "utf8"));
const waiverWorkflow = YAML.parse(await fs.readFile(".github/workflows/ci-waiver.yml", "utf8"));
const notWaived = "needs.ci-exemption.result != 'success' || needs.ci-exemption.outputs.skip != 'true'";
const selector = YAML.parse(await fs.readFile(".github/workflows/ci-runner.yml", "utf8"));
const exemption = selector.jobs.select;
const step = exemption.steps.find((value) => value.id === "label");

async function runScopeStep({
  changedPath = "docs/change.md",
  files = [changedPath],
  fixture = {},
  rename,
  brokenClassifier,
  event = "pull_request",
  invalidHead = false,
  unrelated = false,
} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ci-scope-"));
  const git = (...args) => exec("git", ["-c", "commit.gpgsign=false", ...args], { cwd: directory });
  try {
    await git("init", "--quiet", "--initial-branch=main");
    await git("config", "user.name", "CI fixture");
    await git("config", "user.email", "ci-fixture@example.invalid");
    await git("config", "core.hooksPath", "/dev/null");
    const write = async (file, body) => {
      const target = path.join(directory, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, body);
    };
    for (const file of [
      "deploy/release/image-manifest.mjs", "scripts/dev-preflight.mjs", "scripts/markdown-files.mjs",
      "scripts/validation-scope.mjs", "scripts/validation-impact.mjs",
    ]) await write(file, await fs.readFile(file));
    for (const [file, content] of Object.entries(fixture)) await write(file, content);
    if (brokenClassifier) await write("scripts/validation-impact.mjs", brokenClassifier);
    await git("add", ".");
    await git("commit", "--quiet", "-m", "common base");
    await git("branch", "pr");
    await fs.mkdir(path.join(directory, "apps/platform-worker"), { recursive: true });
    await fs.writeFile(path.join(directory, "apps/platform-worker/main-only.ts"), "export const mainOnly = true;\n");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "main advances independently");
    const base = (await git("rev-parse", "HEAD")).stdout.trim();
    if (unrelated) await git("checkout", "--quiet", "--orphan", "unrelated");
    else await git("checkout", "--quiet", "pr");
    await git("update-ref", "refs/remotes/origin/main", base);
    for (const file of files) await write(file, (fixture[file] ?? "") + "// PR change\n");
    if (rename) await git("mv", ...rename);
    await git("add", ".");
    await git("commit", "--quiet", "-m", "PR change");
    const head = (await git("rev-parse", "HEAD")).stdout.trim();
    const plan = JSON.parse((await exec(process.execPath, ["scripts/dev-preflight.mjs", "plan"], { cwd: directory })).stdout);
    const output = path.join(directory, ".git/output");
    const summary = path.join(directory, ".git/summary");
    const scope = workflow.jobs.changes.steps.find((value) => value.id === "scope");
    const { stdout } = await exec("bash", ["--noprofile", "--norc", "-c", scope.run], {
      cwd: directory,
      env: {
        ...process.env,
        EVENT_NAME: event,
        BASE_SHA: base,
        HEAD_SHA: invalidHead ? "0".repeat(40) : head,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    const result = await fs.readFile(output, "utf8");
    const outputs = scopeOutputs(result);
    if (event === "pull_request" && !invalidHead) {
      assert.deepEqual(outputs, {
        source: String(plan.impact.source), web: String(plan.impact.web),
        runtime: String(plan.impact.runtime), workload: String(plan.impact.workload),
        images: plan.impact.images.join(","), markdown: String(plan.impact.markdown),
        tests: plan.impact.tests.join(" "),
      });
    }
    return { stdout, output: result, outputs, plan, summary: await fs.readFile(summary, "utf8") };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const minimal = { source: "false", web: "false", runtime: "false", workload: "false", images: "", markdown: "false", tests: "" };
const web = { ...minimal, source: "true", web: "true", images: "web,agent-runtime-host" };
const full = { ...web, runtime: "true", workload: "true", images: imageNames.join(","), markdown: "true" };
const delivery = "supervise";
const script = `scripts/dev-agents/${delivery}.mjs`;
const suite = `tests/dev-agents-${delivery}.test.mjs`;
const fixture = {
  [script]: 'import { readFileSync } from "node:fs";\n',
  [suite]: `import "../${script}";\n`,
};

for (const [name, options, expected] of [
  ["#6024", { files: ["AGENTS.md", ".codex/agents/implementer.toml"] }, { ...minimal, markdown: "true" }],
  ["roles", { files: [".codex/agents/reviewer.toml"] }, minimal],
  ["#6022", { files: [script, suite], fixture }, { ...minimal, tests: suite }],
  ["reverse dependencies", { files: [script], fixture: {
    ...fixture, "tests/other.test.mjs": `import "../${script}";`,
    "tests/indirect.test.mjs": 'import "./other.test.mjs";',
    "tests/unused.test.mjs": 'import "node:test";',
  } }, { ...minimal, tests: [suite, "tests/indirect.test.mjs", "tests/other.test.mjs"].join(" ") }],
  ["docs and Web", { files: ["docs/说明\n更新.md", "apps/web/index.ts"] }, { ...web, markdown: "true" }],
  ["docs and script", { files: ["README.md", script], fixture }, { ...minimal, markdown: "true", tests: suite }],
  ["installed skill", { files: ["deploy/runtime/skills/workspace-summary/SKILL.md"] },
    { ...minimal, source: "true", runtime: "true", markdown: "true", images: "agent-runtime-host,custom-agent-base" }],
  ["adapter", { files: ["apps/agents-anywhere-adapter/index.ts"] }, { ...minimal, source: "true", images: "agents-anywhere-adapter" }],
  ["unknown", { files: ["unregistered.md"] }, full],
  ["unknown script", { files: ["scripts/dev-agents/unregistered.mjs"] }, full],
  ["untested second script", { files: [script, "scripts/dev-agents/untested.mjs"],
    fixture: { ...fixture, "scripts/dev-agents/untested.mjs": `import "./${delivery}.mjs";\n` } }, full],
  ["dynamic import", { files: [script], fixture: { ...fixture, [script]: "await import(name);\n" } }, full],
  ["missing dependency", { files: [script], fixture: { ...fixture, [script]: 'import "./missing.mjs";\n' } }, full],
  ["application consumer", { files: [script], fixture: { ...fixture, "apps/web/main.ts": `import "../../${script}";` } }, full],
  ["removed input", { files: [], fixture: { "old.bin": "file" }, rename: ["old.bin", "README.md"] }, full],
  ...[".github/workflows/ci.yml", "pnpm-lock.yaml", "turbo.json", "packages/platform-core/src/index.ts",
    "apps/web/package.json", "apps/web/tsconfig.json"].map((file) => [file, { files: [file] }, full]),
]) {
  test(`CI and preflight agree on ${name} and keep the mandatory gates`, async () => {
    const { outputs, plan } = await runScopeStep(options);
    assert.deepEqual(outputs, expected);
    assert.deepEqual(plan.gates, ["CI", "PR Gate", "Issue Gate", "secret scan", "independent review"]);
    const { jobs } = routeEvent({ scope: outputs });
    const failed = routeEvent({ scope: outputs, results: { ci_heavy: "failure" } });
    assert.equal(failed.jobs.find((job) => job.id === "ci").steps["Require CI lanes"], true);
    const runs = (id) => jobs.find((job) => job.id === id).run;
    for (const id of ["ci", "ci_heavy", "secret-scan", "pr-gate"]) assert.equal(runs(id), true, id);
    for (const id of ["backend-tests", "backend-package-tests", "backend-contracts-tests", "repository-meta"])
      assert.equal(runs(id), expected.source === "true", id);
    assert.equal(runs("web-tests"), expected.web === "true");
    assert.equal(runs("workload-kind"), expected.workload === "true");
    const { condition } = evaluator({ event_name: "pull_request" }, { changes: { outputs } });
    const enabled = (name) => condition(workflow.jobs.ci_heavy.steps.find((step) => step.name === name).if);
    for (const name of ["Verify workflow policy", "Lint workflows", "Check whitespace errors"]) assert.equal(enabled(name), true);
    assert.equal(enabled("Check formatting and lint"), expected.source === "true" || Boolean(expected.tests));
    assert.equal(enabled("Verify ACK Connection deployment"), expected.source === "true");
    assert.equal(enabled("Run affected delivery tests"), Boolean(expected.tests));
    for (const name of ["Lint Markdown", "Check Markdown links"]) assert.equal(enabled(name), expected.markdown === "true");
    if (expected === full) assert(plan.required.includes("workflow policy and actionlint"));
    if (expected.tests) assert(plan.required.includes("node --test " + expected.tests));
  });
}

test("the delivery step executes the exact selected files and propagates failures", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ci-selected-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, "tests"));
  await fs.writeFile(path.join(directory, "tests/one.test.mjs"), 'console.log("selected");');
  await fs.writeFile(path.join(directory, "tests/two.test.mjs"), 'throw new Error("failure");');
  const step = workflow.jobs.ci_heavy.steps.find((item) => item.name === "Run affected delivery tests");
  const run = (files) => exec("bash", ["-eo", "pipefail", "-c", step.run],
    { cwd: directory, env: { PATH: process.env.PATH, TEST_FILES: files } });
  assert.match((await run("tests/one.test.mjs")).stdout, /selected/);
  await assert.rejects(run("tests/one.test.mjs tests/two.test.mjs"), { code: 1 });
});

for (const [failure, brokenClassifier] of [
  ["load", "invalid syntax!"],
  ["execution", 'export function classifyChanges() { throw new Error("fixture"); }'],
  ["malformed result", "export function classifyChanges() { return { impact: {} }; }"],
]) {
  test(`classifier ${failure} failure runs everything and records the reason`, async () => {
    const result = await runScopeStep({ brokenClassifier });
    assert.deepEqual(result.outputs, full);
    assert.match(result.summary, /full validation.*classifier/i);
    assert.match(result.plan.fullReason, /classifier/i);
    assert.ok(result.summary.includes(result.plan.fullReason));
  });
}

test("PR documentation excludes source changes made only on main", async () => {
  const result = await runScopeStep();
  assert.deepEqual(result.outputs, { ...minimal, markdown: "true" });
  assertValidationRoute({ scope: scopeOutputs(result.output) }, { meta: false, images: false });
});

test("PR Web changes retain their lanes and images without main-only Worker changes", async () => {
  const result = await runScopeStep({ changedPath: "apps/web/pr-change.ts" });
  assert.deepEqual(result.outputs, web);
  assertValidationRoute({ scope: scopeOutputs(result.output) }, { meta: true, images: true });
});

test("shared pnpm deployment script selects Worker and all images required by runtime probes", async () => {
  const result = await runScopeStep({ changedPath: "scripts/split-pnpm-deployment.mjs" });
  assert.deepEqual(result.outputs, { ...minimal, source: "true", runtime: "true", workload: "true", images: "agent-runtime-host,custom-agent-base,platform-worker" });
});

test("main pushes retain full validation regardless of PR path scope", async () => {
  const result = await runScopeStep({ event: "push" });
  assert.deepEqual(result.outputs, full);
  assertValidationRoute({ event: "push", scope: scopeOutputs(result.output) }, { meta: true, images: true });
});

for (const [name, options] of [
  ["missing commit", { invalidHead: true }],
  ["unrelated histories", { unrelated: true }],
]) {
  test(`PR classification falls back to full validation for ${name}`, async () => {
    const result = await runScopeStep(options);
    assert.match(result.stdout, /Unable to classify changed paths; running full validation/);
    assert.match(result.summary, /full validation.*diff/i);
    assert.deepEqual(result.outputs, full);
  });
}

async function runLabelStep({ event = "pull_request", liveSkip = false, apiFails = false }) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ci-exemption-"));
  try {
    const output = path.join(directory, "output");
    const summary = path.join(directory, "summary");
    const call = path.join(directory, "call");
    const eventPath = path.join(directory, "event.json");
    await Promise.all([
      fs.writeFile(output, ""),
      fs.writeFile(summary, ""),
      fs.writeFile(call, ""),
      // Deliberately stale payload: only the live API result may grant a waiver.
      fs.writeFile(eventPath, JSON.stringify({
        pull_request: { labels: liveSkip ? [] : [{ name: "ci:skip" }] },
      })),
      // ECI runners have no gh, so the step reads the live PR with curl and jq.
      fs.writeFile(path.join(directory, "curl"), `#!/bin/sh
for arg; do url="$arg"; done
printf '%s\\n' "$url" > "$CI_SKIP_API_CALL"
if [ "$CI_SKIP_API_FAIL" = true ]; then exit 22; fi
if [ "$CI_SKIP_LIVE_SKIP" = true ]; then printf '{"labels":[{"name":"ci:skip"}]}'; else printf '{"labels":[{"name":"agent:kiro"}]}'; fi
`, { mode: 0o755 }),
    ]);
    let failed = false;
    try {
      await exec("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
        env: {
          ...process.env,
          PATH: `${directory}${path.delimiter}${process.env.PATH}`,
          GH_TOKEN: "fixture",
          GITHUB_EVENT_NAME: event,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_REPOSITORY: "fixture/repository",
          GITHUB_API_URL: "https://api.fixture.test",
          PR_NUMBER: "123",
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          CI_SKIP_API_CALL: call,
          CI_SKIP_API_FAIL: String(apiFails),
          CI_SKIP_LIVE_SKIP: String(liveSkip),
        },
      });
    } catch {
      failed = true;
    }
    return {
      failed,
      output: await fs.readFile(output, "utf8"),
      summary: await fs.readFile(summary, "utf8"),
      call: await fs.readFile(call, "utf8"),
    };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test("CI waiver reads the current exact label and reports tests were not run", async () => {
  const result = await runLabelStep({ liveSkip: true });
  assert.equal(result.failed, false);
  assert.equal(result.output, "skip=true\n");
  assert.match(result.summary, /waived.*ci:skip.*tests did not run/);
  assert.equal(result.call, "https://api.fixture.test/repos/fixture/repository/pulls/123\n");
  assertValidationRoute({ liveSkip: scopeOutputs(result.output).skip }, { meta: false, images: false, waived: true });
});

test("removing the label restores CI even when rerunning a labeled event", async () => {
  const result = await runLabelStep({ liveSkip: false });
  assert.equal(result.failed, false);
  assert.equal(result.output, "skip=false\n");
  assert.match(result.summary, /normal checks apply/);
});

test("main push cannot inherit a PR exemption or depend on the labels API", async () => {
  const result = await runLabelStep({ event: "push", liveSkip: true, apiFails: true });
  assert.equal(result.failed, false);
  assert.equal(result.output, "skip=false\n");
  assert.equal(result.call, "");
});

test("a labels API failure falls back to normal checks without failing the workflow", async () => {
  const result = await runLabelStep({ liveSkip: true, apiFails: true });
  assert.equal(result.failed, false);
  assert.equal(result.output, "skip=false\n");
  assert.match(result.summary, /normal checks apply/);
  assertValidationRoute({ liveSkip: scopeOutputs(result.output).skip }, { meta: true, images: true });
});

test("CI validates source events in one validation group per PR (#3935, #4934)", () => {
  // Label events never start a CI run, so a newer run without the required
  // check can no longer hide a passing one; ci-waiver.yml handles ci:skip.
  // Body edits rerun only PR Gate through pr-gate-refresh.yml.
  assert.deepEqual(workflow.on.pull_request.types, ["opened", "synchronize", "reopened"]);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.concurrency, {
    group: "ci-${{ github.event.pull_request.number || github.ref }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  });
  assert.equal(exemption.if, undefined);
  assert.deepEqual(exemption.permissions, { actions: "read", "pull-requests": "read" });
  assert.deepEqual(workflow.jobs["ci-exemption"].permissions, { actions: "read", "pull-requests": "read" });
  assert.equal(exemption.outputs.skip, "${{ steps.label.outputs.skip }}");
  assert.equal(workflow.jobs.ci.name, "CI");
  assert.deepEqual(workflow.jobs.ci.needs,
    ["ci-exemption", "changes", "web-tests", "backend-tests", "backend-package-tests", "backend-contracts-tests", "repository-meta", "ci_heavy"]);
  assert.equal(workflow.jobs.ci.if, "${{ always() && !cancelled() }}");
  assert.equal(workflow.jobs["ci_heavy"].name, "CI heavy validation");
  assert.deepEqual(workflow.jobs["ci_heavy"].needs, ["ci-exemption", "changes"]);
	assert.equal(workflow.jobs.changes.outputs.images, "${{ steps.scope.outputs.images }}");
	const classifier = workflow.jobs.changes.steps.find((value) => value.id === "scope").run;
	assert.equal(classifier, "node scripts/validation-scope.mjs");
	const imageBuild = workflow.jobs["ci_heavy"].steps.find((value) => value.id === "images");
	assert.equal(imageBuild.if, "${{ needs.changes.outputs.images != '' }}");
	assert.equal(imageBuild.env.IMAGE_NAMES, "${{ needs.changes.outputs.images }}");
	assert.match(imageBuild.run, /--images=/);
  assert.deepEqual(workflow.jobs["workload-kind"].needs, ["ci-exemption", "changes"]);
  assert.equal(workflow.jobs["workload-kind"].if,
    `\${{ !cancelled() && (${notWaived}) && (needs.changes.result != 'success' || github.event_name == 'push' || needs.changes.outputs.workload == 'true') }}`);
  assert.equal(workflow.jobs.changes.name, "Classify changes");
  assert.equal(workflow.jobs["web-tests"].name, "Web validation");
  assert.equal(workflow.jobs["backend-tests"].name, "Backend integration tests");
});

test("repository meta tests build and run once per shard on a hosted runner independently of image validation", () => {
  const metaRuns = Object.entries(workflow.jobs).flatMap(([id, job]) =>
    (job.steps ?? []).filter((step) => step.run === "pnpm test:meta -- --test-shard=${{ matrix.shard }}/3").map((step) => ({ id, step })),
  );
  assert.equal(metaRuns.length, 1);
  const [{ id, step: metaTest }] = metaRuns;
  assert.notEqual(id, "ci_heavy", "meta tests and image validation need independent job timeouts");
  const meta = workflow.jobs[id];
  const heavy = workflow.jobs.ci_heavy;
  assert.equal(meta.strategy["fail-fast"], false);
  assert.deepEqual(meta.strategy.matrix.shard, [1, 2, 3]);
  assert.equal(metaTest.run, "pnpm test:meta -- --test-shard=${{ matrix.shard }}/3");
  for (const job of [meta, heavy]) {
    assert.deepEqual(job.needs, ["ci-exemption", "changes"]);
    assert.equal(job["runs-on"], "ubuntu-24.04");
    assert.ok(job["timeout-minutes"] > 0);
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(checkout.with.ref, "${{ github.event.pull_request.head.sha || github.sha }}");
    assert.equal(checkout.with["persist-credentials"], false);
  }
  const commands = meta.steps.slice(0, meta.steps.indexOf(metaTest)).map((step) => step.run);
  assert.ok(commands.indexOf("pnpm install --frozen-lockfile") >= 0);
  assert.ok(commands.indexOf("pnpm build") > commands.indexOf("pnpm install --frozen-lockfile"));
  assert.equal(metaTest.env.PLATFORM_LOCAL_DOCKER_CONTEXT, "default");
  assert.ok(heavy.steps.some((step) => step.id === "images"));
});

// Evaluate the boolean/format subset used by these workflows against synthetic
// event contexts. GitHub's hosted run selection still needs readback.
function evaluator(github, needs = {}) {
  const evaluate = (expression) => runInNewContext(expression.replace(/\bneeds\.([a-z][a-z0-9_-]*)/g, 'needs["$1"]'), {
    github, needs, always: () => true, cancelled: () => false,
    format: (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[index]),
  });
  const render = (value) => value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) => String(evaluate(expression.trim())));
  const condition = (value) => value === undefined || evaluate(value.replace(/^\$\{\{|\}\}$/g, "").trim());
  return { evaluate, render, condition };
}

function routeEvent({
  event = "pull_request", action = "opened", exemptionResult = "success", liveSkip = "false",
  scope = { source: "true", web: "true", workload: "true", images: "web,agent-runtime-host" }, results = {},
} = {}) {
  const github = { event_name: event, base_ref: "main", event: { action, pull_request: event === "pull_request" ? { number: 3845 } : {} }, ref: "refs/heads/main" };
  const needs = Object.fromEntries(Object.keys(workflow.jobs).map((name) => [name, {
    result: name === "ci-exemption" ? exemptionResult : results[name] ?? "success",
    outputs: { skip: liveSkip, ...scope },
  }]));
  const { render, condition } = evaluator(github, needs);
  return {
    group: render(workflow.concurrency.group),
    jobs: Object.entries(workflow.jobs).map(([id, job]) => {
      const run = condition(job.if);
      if (id === "ci_heavy") {
        const build = job.steps.find((step) => step.id === "images");
        return { id, run, buildImages: run && condition(build.if) };
      }
      return { id, name: job.name, run, ...(id === "ci" ? {
        steps: Object.fromEntries(job.steps.map((step) => [step.name, run && condition(step.if)])),
      } : {}) };
    }),
  };
}

function scopeOutputs(output) {
  return Object.fromEntries(output.trimEnd().split("\n").map((line) => line.split("=")));
}

function assertValidationRoute(input, { meta, images, waived = false }) {
  const { jobs } = routeEvent(input);
  assert.equal(jobs.find(({ id }) => id === "repository-meta").run, meta);
  assert.equal(jobs.find(({ id }) => id === "ci_heavy").run, !waived);
  assert.equal(jobs.find(({ id }) => id === "ci_heavy").buildImages, images);
  assert.equal(jobs.find(({ id }) => id === "ci").steps["Report CI waiver"], waived);
}

test("label events never start CI; only ci:skip on a same-repository PR reaches the waiver rerun (#3935)", () => {
  for (const action of ["labeled", "unlabeled"])
    assert(!workflow.on.pull_request.types.includes(action), `${action} must not start a CI run`);
  assert.deepEqual(Object.keys(workflow.on).sort(), ["pull_request", "push"]);
  assert.deepEqual(waiverWorkflow.on, { pull_request_target: { types: ["labeled", "unlabeled"] } });
  const job = waiverWorkflow.jobs.rerun;
  for (const [label, repository, expected] of [
    ["ci:skip", "fixture/repository", true],
    ["ci:self-hosted", "fixture/repository", true],
    ["ci:self-hosted", "outside/fork", false],
    ["agent:codex", "fixture/repository", false],
    ["ready-for-human", "fixture/repository", false],
    ["", "fixture/repository", false],
    ["ci:skip", "outside/fork", false],
  ]) {
    const github = {
      repository: "fixture/repository",
      event: { label: { name: label }, pull_request: { head: { repo: { full_name: repository } } } },
    };
    assert.equal(evaluator(github).evaluate(job.if), expected, `${label} from ${repository}`);
  }
  // The waiver never checks out or runs PR code and holds no other write scope.
  assert.deepEqual(job.permissions, { actions: "write", contents: "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
});

test("source events and the live waiver keep the real CI routing", () => {
  for (const input of [
    { action: "opened" }, { action: "synchronize" }, { action: "reopened" },
    { action: "opened", exemptionResult: "failure" },
    { event: "push", action: "push" },
  ]) {
    const route = routeEvent(input);
    assert.equal(route.group, input.event === "push" ? "ci-refs/heads/main" : "ci-3845");
    assert(route.jobs.find((job) => job.id === "ci-exemption").run);
    assert(route.jobs.find((job) => job.id === "ci_heavy").run);
    assert(route.jobs.find((job) => job.id === "repository-meta").run);
    const aggregate = route.jobs.find((job) => job.id === "ci");
    assert.equal(aggregate.name, "CI");
    assert.equal(aggregate.run, true);
    assert.equal(aggregate.steps["Report CI waiver"], false);
    assert.equal(aggregate.steps["Require CI lanes"], input.exemptionResult === "failure");
  }
  const waived = routeEvent({ action: "synchronize", liveSkip: "true" });
  assert.equal(waived.group, "ci-3845");
  assert.deepEqual(waived.jobs.find((job) => job.id === "ci"), {
    id: "ci", name: "CI", run: true, steps: {
      "Require CI lanes": false, "Report completed CI lanes": false, "Report CI waiver": true,
    },
  });
  assert(waived.jobs.filter((job) => ["web-tests", "backend-tests", "repository-meta", "ci_heavy", "workload-kind"].includes(job.id)).every((job) => !job.run));
  const lookupFailed = routeEvent({ action: "synchronize", liveSkip: "true", exemptionResult: "failure" }).jobs.find((job) => job.id === "ci");
  assert.equal(lookupFailed.name, "CI");
  assert.equal(lookupFailed.steps["Require CI lanes"], true);
  assert.equal(lookupFailed.steps["Report CI waiver"], false);
});

test("CI requires both results on source changes and accepts the classified path skip", () => {
  for (const job of ["repository-meta", "ci_heavy"]) {
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      const route = routeEvent({ results: { [job]: result } });
      assert.equal(route.jobs.find(({ id }) => id === "ci").steps["Require CI lanes"], true, `${job}: ${result}`);
    }
  }

  const docs = routeEvent({
    scope: { source: "false", web: "false", workload: "false", images: "" },
    results: { "repository-meta": "skipped" },
  }).jobs;
  assert.equal(docs.find(({ id }) => id === "repository-meta").run, false);
  assert.equal(docs.find(({ id }) => id === "ci_heavy").run, true);
  assert.equal(docs.find(({ id }) => id === "ci").steps["Require CI lanes"], false);
});

// Run the selection step against a fake REST API. `api` maps URL paths (after
// /repos/o/r/) to a JSON body, or to null for a failed request.
async function runRoute({ event = "pull_request", repo = "o/r", sha = "abc", main = "", pr = "", api = {}, env = {} }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-route-"));
  const route = exemption.steps.find((value) => value.id === "route");
  try {
    const fixture = path.join(dir, "api.json");
    const calls = path.join(dir, "calls");
    await fs.writeFile(fixture, JSON.stringify(api));
    await fs.writeFile(calls, "");
    await fs.writeFile(path.join(dir, "curl"), `#!${process.execPath}
const fs = require("node:fs");
const url = process.argv.at(-1);
fs.appendFileSync(process.env.FAKE_CALLS, url + "\\n");
const body = JSON.parse(fs.readFileSync(process.env.FAKE_API, "utf8"))[url.replace("https://api.fixture.test/repos/o/r/", "")];
if (body == null) process.exit(22);
process.stdout.write(JSON.stringify(body));
`, { mode: 0o755 });
    const output = path.join(dir, "output");
    const summary = path.join(dir, "summary");
    await fs.writeFile(output, "");
    await fs.writeFile(summary, "");
    const result = await exec("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", route.run], { env: {
      ...process.env, ...route.env, PATH: dir + ":" + process.env.PATH, FAKE_API: fixture, FAKE_CALLS: calls,
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/main",
      GITHUB_API_URL: "https://api.fixture.test", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "100",
      HEAD_REPO: repo, HEAD_SHA: sha, PR_NUMBER: "1", MAIN_MODE: main, PR_MODE: pr, GH_TOKEN: "fixture", ...env,
    } });
    return {
      linux: (await fs.readFile(output, "utf8")).replace(/^linux=|\n$/g, ""),
      summary: await fs.readFile(summary, "utf8"),
      calls: (await fs.readFile(calls, "utf8")).split("\n").filter(Boolean),
      stdout: result.stdout,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const livePr = (labels = []) => ({ head: { sha: "abc", repo: { full_name: "o/r" } }, labels: labels.map((name) => ({ name })) });
const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const job = (labels, status, seconds = 0) => ({ labels, status, created_at: ago(seconds) });
// Active runs 7 and 8 plus the selecting run itself (100), whose jobs never count.
function pressureApi(jobs7, jobs8 = [], self = []) {
  return {
    "pulls/1": livePr(),
    "actions/runs?status=in_progress&per_page=50": { workflow_runs: [{ id: 7 }, { id: 100 }] },
    "actions/runs?status=queued&per_page=50": { workflow_runs: [{ id: 8 }] },
    "actions/runs/7/jobs?filter=latest&per_page=100": { jobs: jobs7 },
    "actions/runs/8/jobs?filter=latest&per_page=100": { jobs: jobs8 },
    "actions/runs/100/jobs?filter=latest&per_page=100": { jobs: self },
  };
}

test("runner selection uses live same-repository labels and independent main policy", async () => {
  for (const [input, linux] of [
    [{ api: { "pulls/1": livePr(["ci:self-hosted"]) } }, "ack-eci"],
    [{ api: { "pulls/1": livePr() }, main: "self-hosted" }, "ubuntu-24.04"],
    [{ api: { "pulls/1": livePr() }, pr: "self-hosted" }, "ack-eci"],
    [{ api: { "pulls/1": livePr(["ci:self-hosted"]) }, repo: "fork/r", pr: "self-hosted" }, "ubuntu-24.04"],
    [{ api: { "pulls/1": livePr(["ci:self-hosted"]) }, sha: "old" }, "ubuntu-24.04"],
    [{ api: {} }, "ubuntu-24.04"],
    [{ event: "push", main: "self-hosted", pr: "github-hosted" }, "ack-eci"],
    [{ event: "push", main: "github-hosted", pr: "self-hosted" }, "ubuntu-24.04"],
  ]) {
    const result = await runRoute(input);
    assert.equal(result.linux, linux, JSON.stringify(input));
    assert.match(result.summary, new RegExp(`CI runner: \`${linux}\``));
    assert(!result.calls.some((call) => call.includes("/actions/")), "only overflow reads runner pressure");
  }
});

test("overflow leaves saturated hosted runners for ECI unless ECI has a backlog (#4934)", async () => {
  const hosted = ["ubuntu-24.04"];
  const eci = ["ack-eci"];
  for (const [name, api, linux, reason] of [
    ["a hosted job waits over 3 minutes", pressureApi([job(hosted, "queued", 200), job(hosted, "in_progress", 600)]), "ack-eci", "hosted runners saturated"],
    ["hosted jobs wait under 3 minutes", pressureApi([job(hosted, "queued", 150), job(hosted, "in_progress", 600)]), "ubuntu-24.04", "hosted runners available"],
    ["20 hosted jobs are active", pressureApi(Array.from({ length: 16 }, () => job(hosted, "in_progress", 300)), Array.from({ length: 4 }, () => job(hosted, "queued", 10))), "ack-eci", "hosted runners saturated"],
    ["19 hosted jobs, none waiting long", pressureApi([...Array.from({ length: 18 }, () => job(hosted, "in_progress", 300)), job(["ubuntu-24.04-arm"], "queued", 120)], [job(hosted, "completed", 900)]), "ubuntu-24.04", "hosted runners available"],
    ["ECI is backed up", pressureApi([job(hosted, "queued", 300)], [job(eci, "queued", 200)]), "ubuntu-24.04", "ECI has a backlog"],
    ["ECI jobs just queued", pressureApi([job(hosted, "queued", 300)], [job(eci, "queued", 30), job(eci, "in_progress", 600)]), "ack-eci", "hosted runners saturated"],
    ["the selecting run's own jobs", pressureApi([], [], [job(hosted, "queued", 900)]), "ubuntu-24.04", "hosted runners available"],
    ["the jobs API fails", { ...pressureApi([job(hosted, "queued", 300)]), "actions/runs/8/jobs?filter=latest&per_page=100": null }, "ubuntu-24.04", "pressure unavailable"],
    ["the runs API fails", { "pulls/1": livePr() }, "ubuntu-24.04", "pressure unavailable"],
  ]) {
    const result = await runRoute({ pr: "overflow", api });
    assert.equal(result.linux, linux, name);
    assert.match(result.summary, new RegExp(`CI runner: \`${linux}\` \\(overflow: ${reason}\\)`), name);
    assert.match(result.stdout, new RegExp(`CI runner: \`${linux}\``), name);
    if (reason === "pressure unavailable") assert.match(result.stdout, /::warning::Could not read runner pressure/, name);
    else assert.match(result.summary, /Runner pressure: `\{"hostedActive":\d+,"hostedWaiting":\d+,"eciWaiting":\d+/, name);
  }
  // An exhausted read budget falls back to hosted runners before the job timeout.
  const late = await runRoute({ pr: "overflow", api: pressureApi([job(hosted, "queued", 300)]), env: { PRESSURE_BUDGET_SECONDS: "0" } });
  assert.equal(late.linux, "ubuntu-24.04");
  assert.match(late.summary, /overflow: pressure unavailable/);
  assert(!late.calls.some((call) => call.includes("/jobs?")));
  // The label still wins without reading pressure, and forks never overflow.
  const labelled = await runRoute({ pr: "overflow", api: { ...pressureApi([]), "pulls/1": livePr(["ci:self-hosted"]) } });
  assert.equal(labelled.linux, "ack-eci");
  assert(!labelled.calls.some((call) => call.includes("/actions/")));
  const fork = await runRoute({ pr: "overflow", repo: "fork/r", api: pressureApi([job(hosted, "queued", 300)]) });
  assert.equal(fork.linux, "ubuntu-24.04");
  assert.deepEqual(fork.calls, []);
});

test("the selector itself runs on ECI whenever ECI may take the run", () => {
  const runsOn = exemption["runs-on"].replace(/^\$\{\{|\}\}$/g, "").trim();
  for (const [event, repo, vars, expected] of [
    ["push", "", { MAIN_CI_RUNNER: "self-hosted" }, "ack-eci"],
    ["push", "", { MAIN_CI_RUNNER: "github-hosted", PR_CI_RUNNER: "overflow" }, "ubuntu-24.04"],
    ["pull_request", "o/r", { PR_CI_RUNNER: "overflow" }, "ack-eci"],
    ["pull_request", "o/r", { PR_CI_RUNNER: "self-hosted" }, "ack-eci"],
    ["pull_request", "o/r", { MAIN_CI_RUNNER: "self-hosted" }, "ubuntu-24.04"],
    ["pull_request", "fork/r", { PR_CI_RUNNER: "overflow" }, "ubuntu-24.04"],
  ]) {
    const github = {
      event_name: event, ref: "refs/heads/main", repository: "o/r",
      event: event === "pull_request" ? { pull_request: { head: { repo: { full_name: repo } } } } : {},
    };
    assert.equal(runInNewContext(runsOn, { github, vars }), expected, `${event} ${repo} ${JSON.stringify(vars)}`);
  }
});

test("Secret scan and PR Gate follow the run's single runner selection", () => {
  const secretScan = YAML.parse(readFileSync(".github/workflows/secret-scan.yml", "utf8"));
  assert.deepEqual(Object.keys(secretScan.jobs), ["gitleaks"]);
  assert.equal(secretScan.jobs.gitleaks["runs-on"], "${{ inputs.linux || 'ubuntu-24.04' }}");
  assert.equal(workflow.jobs["secret-scan"].needs, "ci-exemption");
  assert.deepEqual(workflow.jobs["secret-scan"].with, { linux: "${{ needs.ci-exemption.outputs.linux }}" });
  const gate = workflow.jobs["pr-gate"];
  assert.equal(gate["runs-on"], "${{ needs.ci-exemption.outputs.linux || 'ubuntu-24.04' }}");
  assert.equal(gate["timeout-minutes"], 5);
  assert.deepEqual(gate.permissions, { contents: "read", issues: "read", "pull-requests": "read" });
  assert.deepEqual(gate.steps[0].with, {
    ref: "${{ github.event.repository.default_branch }}",
    "persist-credentials": false,
  });
});

test("PR Gate does not download a Node setup action during job preparation", () => {
  const gate = workflow.jobs["pr-gate"];
  assert.equal(gate.steps.some((value) => /^actions\/setup-node@/i.test(value.uses)), false);
});

test("PR Gate selects the runner image's completed Node cache offline on self-hosted runners", async (t) => {
  const gate = workflow.jobs["pr-gate"];
  const node = gate.steps.find((value) => value.name === "Use cached Node.js on self-hosted runners");
  assert(node);
  assert.equal(node.if, "runner.environment == 'self-hosted'");
  assert(gate.steps.indexOf(node) < gate.steps.findIndex((value) => value.run?.startsWith("node ")));

  const dockerfile = await fs.readFile("deploy/ci-runner/Dockerfile", "utf8");
  const [, cacheRoot] = dockerfile.match(/^ENV RUNNER_TOOL_CACHE=(\S+)$/m);
  const [, version] = dockerfile.match(/^ARG NODE_VERSION=(24\.\d+\.\d+)$/m);
  assert(node.run.includes(cacheRoot));

  for (const [scenario, binaryVersion, mode, complete, error] of [
    ["valid", version, 0o755, true, null],
    ["missing executable", null, 0, true, /missing or incomplete/],
    ["non-executable", version, 0o644, true, /missing or incomplete/],
    ["version mismatch", "24.0.0", 0o755, true, /expected v24\..*, got v24\.0\.0/],
    ["missing completion marker", version, 0o755, false, /missing or incomplete/],
  ]) {
    await t.test(scenario, async (scenarioTest) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-gate-cache-"));
      scenarioTest.after(() => fs.rm(dir, { recursive: true, force: true }));
      const bin = path.join(dir, "node", version, "x64", "bin");
      const githubPath = path.join(dir, "github-path");
      const pathTrap = path.join(dir, "path-trap");
      const unexpected = path.join(dir, "unexpected-command");
      await fs.mkdir(bin, { recursive: true });
      await fs.mkdir(pathTrap);
      await fs.writeFile(githubPath, "");
      await fs.writeFile(unexpected, "");
      for (const name of ["curl", "wget", "node"]) {
        await fs.writeFile(path.join(pathTrap, name), '#!/bin/bash\nprintf "%s\\n" "$0" >> "$UNEXPECTED_COMMAND"\nexit 99\n', { mode: 0o755 });
      }
      if (complete) await fs.writeFile(path.join(bin, "..") + ".complete", "");
      if (binaryVersion) {
        await fs.writeFile(path.join(bin, "node"), `#!/bin/bash\n[[ "$*" == --version ]] || exit 99\nprintf 'v${binaryVersion}\\n'\n`, { mode });
      }

      const run = exec("/bin/bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", node.run.replaceAll(cacheRoot, dir)], {
        env: { GITHUB_PATH: githubPath, PATH: pathTrap, RUNNER_TOOL_CACHE: pathTrap, UNEXPECTED_COMMAND: unexpected },
      });
      if (error) await assert.rejects(run, { code: 1, stderr: error });
      else await run;
      assert.equal(await fs.readFile(githubPath, "utf8"), error ? "" : `${bin}\n`);
      assert.equal(await fs.readFile(unexpected, "utf8"), "");
    });
  }
});

test("Docker and kind run on hosted Ubuntu in both routing modes", () => {
  for (const id of ["ci_heavy", "workload-kind", "backend-tests", "backend-package-tests"]) {
    assert.equal(workflow.jobs[id]["runs-on"], "ubuntu-24.04");
  }
});

test("ECI web jobs consume the locked browser from their run before launching Playwright", () => {
  const prepare = workflow.jobs["prepare-web-browser"];
  const web = workflow.jobs["web-tests"];
  assert.equal(prepare["runs-on"], "ubuntu-24.04");
  assert(web.needs.includes("prepare-web-browser"));
  const download = web.steps.find(s => s.uses?.startsWith("actions/download-artifact@"));
  assert.equal(download.with["artifact-ids"], "${{ needs.prepare-web-browser.outputs.artifact }}");
  assert.equal(download.if, "runner.environment == 'self-hosted'");
  assert(web.steps.findIndex(s => s === download) < web.steps.findIndex(s => s.name === "Validate Web management journeys"));
});

test("ECI Web validation restores the event commit offline into a reused workspace", async (t) => {
  const prepare = workflow.jobs["prepare-web-browser"];
  const web = workflow.jobs["web-tests"];
  const checkout = web.steps.find(s => s.uses?.startsWith("actions/checkout@"));
  const pack = prepare.steps.find(s => s.name === "Pack the Web source commit");
  const restore = web.steps.find(s => s.name === "Restore the Web source commit");
  const download = web.steps.find(s => s.id === "inputs");
  assert.equal(checkout.if, "runner.environment != 'self-hosted'");
  assert.equal(prepare.steps.find(s => s.uses?.startsWith("actions/checkout@")).with.ref, checkout.with.ref);
  assert(download.uses.startsWith("actions/download-artifact@"));
  assert.equal(restore.if, "runner.environment == 'self-hosted'");
  assert.equal(restore.env.SOURCE_SHA, checkout.with.ref);
  assert.equal(restore.env.INPUT_DIR, "${{ steps.inputs.outputs.download-path }}");
  assert(web.steps.indexOf(download) < web.steps.indexOf(restore));
  assert(web.steps.indexOf(restore) < web.steps.findIndex(s => s.name === "Set up pnpm"));
  assert(prepare.steps.find(s => s.id === "upload").with.path.includes("source.pack"));

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "eci-web-source-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const producer = path.join(dir, "producer");
  const consumer = path.join(dir, "consumer");
  const inputs = path.join(dir, "inputs");
  for (const folder of [producer, consumer, inputs]) await fs.mkdir(folder);
  const env = {
    ...process.env,
    GIT_ALLOW_PROTOCOL: "",
    RUNNER_TEMP: inputs,
    INPUT_DIR: inputs,
    GITHUB_WORKSPACE: consumer,
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "owner/repo",
  };
  const git = async (cwd, ...args) =>
    (await exec("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env })).stdout.trim();
  await git(producer, "init", "--quiet");
  await git(producer, "config", "user.name", "CI fixture");
  await git(producer, "config", "user.email", "ci@example.invalid");
  await fs.writeFile(path.join(producer, ".tracked"), "first\n");
  await git(producer, "add", ".");
  await git(producer, "commit", "-qm", "parent");
  const parent = await git(producer, "rev-parse", "HEAD");
  await fs.writeFile(path.join(producer, "executable"), "#!/bin/sh\n", { mode: 0o755 });
  await fs.symlink(".tracked", path.join(producer, "link"));
  await git(producer, "add", ".");
  await git(producer, "commit", "-qm", "head");
  const head = await git(producer, "rev-parse", "HEAD");
  const tree = await git(producer, "rev-parse", "HEAD^{tree}");
  await fs.writeFile(path.join(producer, "untracked"), "outside the commit");
  await exec("bash", ["-eo", "pipefail", "-c", pack.run], { cwd: producer, env });
  const checkoutOffline = sha => exec("bash", ["-eo", "pipefail", "-c", restore.run], {
    cwd: consumer, env: { ...env, SOURCE_SHA: sha },
  });
  await checkoutOffline(head);
  await fs.writeFile(path.join(consumer, "old-report"), "previous run");
  await git(consumer, "config", "previous.job", "stale");
  await checkoutOffline(head);
  assert.equal(await git(consumer, "rev-parse", "HEAD"), head);
  assert.equal(await git(consumer, "rev-parse", "HEAD^{tree}"), tree);
  assert.equal(await git(consumer, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(await git(consumer, "status", "--porcelain"), "");
  assert.equal(await fs.readlink(path.join(consumer, "link")), ".tracked");
  assert((await fs.stat(path.join(consumer, "executable"))).mode & 0o100);
  await assert.rejects(git(consumer, "config", "--get", "previous.job"));
  await assert.rejects(checkoutOffline(parent));
  await fs.truncate(path.join(inputs, "source.pack"), 16);
  await assert.rejects(checkoutOffline(head));
});

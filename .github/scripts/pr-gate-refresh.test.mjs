import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import YAML from "yaml";

import { refreshDecision, refreshPrGate } from "./pr-gate-refresh.mjs";

const repository = "example/agent-infra";
const headSha = "a".repeat(40);
const workflow = YAML.parse(await fs.readFile(".github/workflows/pr-gate-refresh.yml", "utf8"));

function pullRequest(overrides = {}) {
  return { number: 8, state: "open", head: { sha: headSha, repo: { full_name: repository } }, ...overrides };
}

test("acts only on body edits of an open PR", () => {
  const edited = { action: "edited", changes: { body: { from: "Refs #1" } } };
  assert.deepEqual(refreshDecision({ event: edited, pullRequest: pullRequest() }), { act: true, headSha, number: 8 });
  for (const [event, overrides, reason] of [
    [{ action: "edited", changes: { title: { from: "old" } } }, {}, "the PR body did not change"],
    [{ action: "edited", changes: { base: { ref: { from: "dev" } } } }, {}, "the PR body did not change"],
    [{ action: "ready_for_review" }, {}, "the PR body did not change"],
    [edited, { state: "closed" }, "pull request is not open"],
    [edited, { head: { sha: "main" } }, "pull request head SHA is unavailable"],
  ]) {
    assert.deepEqual(refreshDecision({ event, pullRequest: pullRequest(overrides) }), { act: false, reason });
  }
});

function fakeGitHub({ runs, states }) {
  const calls = [];
  const remaining = [...states];
  let state = remaining.shift();
  const request = async (path, options = {}) => {
    calls.push(`${options.method ?? "GET"} ${path}`);
    if (path.includes("/workflows/ci.yml/runs?")) return { workflow_runs: runs };
    if (path.endsWith("/rerun")) return null;
    if (path.includes("/jobs?")) {
      const jobs = { jobs: [{ id: 501, name: "CI", status: "completed", conclusion: "success" }, ...(state.gate ? [{ id: 502, name: "PR Gate", ...state.gate }] : [])] };
      state = remaining.length ? remaining.shift() : state;
      return jobs;
    }
    return { id: 41, status: state.run };
  };
  return { calls, request };
}

const run = { id: 41, head_sha: headSha, event: "pull_request", status: "completed", pull_requests: [{ number: 8 }] };
const sleep = async () => {};
const refresh = (github, extra = {}) => refreshPrGate({ repository, headSha, number: 8, request: github.request, sleep, ...extra });

test("reruns only the PR Gate job of a finished run", async () => {
  for (const conclusion of ["success", "failure"]) {
    const github = fakeGitHub({ runs: [run], states: [{ run: "completed", gate: { status: "completed", conclusion } }] });
    assert.deepEqual(await refresh(github), { result: "rerun", runId: 41, jobId: 502 });
    assert.deepEqual(github.calls.filter((call) => call.startsWith("POST ")), [`POST /repos/${repository}/actions/jobs/502/rerun`]);
    assert(!github.calls.some((call) => call.endsWith("/runs/41/rerun")), "the whole run is never rerun");
  }
});

test("leaves a PR Gate that has not started to read the edited body itself", async () => {
  for (const gate of [undefined, { status: "queued", conclusion: null }, { status: "waiting", conclusion: null }]) {
    const github = fakeGitHub({ runs: [run], states: [{ run: "in_progress", gate }] });
    assert.deepEqual(await refresh(github), { result: "gate-pending", runId: 41 });
    assert(!github.calls.some((call) => call.startsWith("POST ")));
  }
});

test("waits for a PR Gate that already read the old body, then reruns it", async () => {
  const github = fakeGitHub({
    runs: [run],
    states: [
      { run: "in_progress", gate: { status: "in_progress", conclusion: null } },
      { run: "in_progress", gate: { status: "completed", conclusion: "failure" } },
      { run: "completed", gate: { status: "completed", conclusion: "failure" } },
    ],
  });
  assert.deepEqual(await refresh(github), { result: "rerun", runId: 41, jobId: 502 });
  const stuck = fakeGitHub({ runs: [run], states: [{ run: "in_progress", gate: { status: "in_progress", conclusion: null } }] });
  await assert.rejects(refresh(stuck, { maxPolls: 2 }), /did not finish before the PR Gate rerun/);
  assert(!stuck.calls.some((call) => call.startsWith("POST ")));
});

test("never reruns a skipped or cancelled PR Gate, and needs a CI run to exist", async () => {
  for (const gate of [undefined, { status: "completed", conclusion: "skipped" }, { status: "completed", conclusion: "cancelled" }]) {
    const github = fakeGitHub({ runs: [run], states: [{ run: "completed", gate }] });
    assert.deepEqual(await refresh(github), { result: "no-gate-result", runId: 41 });
    assert(!github.calls.some((call) => call.startsWith("POST ")));
  }
  const none = fakeGitHub({ runs: [], states: [{ run: "completed" }] });
  assert.deepEqual(await refresh(none), { result: "no-ci-run" });
});

test("runs trusted default-branch code for body edits only", () => {
  assert.deepEqual(workflow.on, { pull_request_target: { types: ["edited"] } });
  const job = workflow.jobs.refresh;
  for (const [changes, expected] of [[{ body: { from: "" } }, true], [{ title: { from: "x" } }, false], [{}, false]]) {
    assert.equal(Boolean(new Function("github", `return ${job.if}`)({ event: { changes } })), expected);
  }
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.deepEqual(job.permissions, { actions: "write", contents: "read" });
  assert.equal(job.steps[0].with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(job.steps[0].with["persist-credentials"], false);
});

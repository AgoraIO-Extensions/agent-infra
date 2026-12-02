import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { githubRequest, latestCiRun, requiredEnvironment } from "./ci-waiver.mjs";

// A PR body edit changes only what PR Gate reads live (primary Issue reference
// and provenance). Instead of a new CI run, rerun the PR Gate job of the head's
// latest CI run; GitHub keeps every other job and its outputs from the previous
// attempt. A job that has not started yet reads the new body by itself.
export const GATE_JOB = "PR Gate";
const CI_WORKFLOW = "ci.yml";
const NOT_STARTED = new Set(["queued", "waiting", "pending", "requested"]);
const RESULTS = new Set(["success", "failure"]);

export function refreshDecision({ event, pullRequest }) {
  if (event?.action !== "edited" || !event.changes?.body) {
    return { act: false, reason: "the PR body did not change" };
  }
  if (pullRequest?.state !== "open") {
    return { act: false, reason: "pull request is not open" };
  }
  if (!/^[0-9a-f]{40}$/.test(pullRequest.head?.sha ?? "")) {
    return { act: false, reason: "pull request head SHA is unavailable" };
  }
  return { act: true, headSha: pullRequest.head.sha, number: pullRequest.number };
}

export async function refreshPrGate({
  repository,
  headSha,
  number,
  request,
  sleep,
  pollIntervalMs = 10_000,
  // PR Gate runs for seconds once a runner picks it up; allow eight minutes.
  maxPolls = 48,
}) {
  const listing = await request(
    `/repos/${repository}/actions/workflows/${CI_WORKFLOW}/runs?head_sha=${headSha}&event=pull_request&per_page=50`,
  );
  const run = latestCiRun(listing?.workflow_runs, { headSha, number });
  if (!run) return { result: "no-ci-run" };
  for (let poll = 0; ; poll += 1) {
    const [current, jobs] = await Promise.all([
      request(`/repos/${repository}/actions/runs/${run.id}`),
      request(`/repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`),
    ]);
    const gate = jobs?.jobs?.find((job) => job.name === GATE_JOB);
    if (current?.status !== "completed") {
      // Not created or not started: it will read the edited body when it runs.
      if (!gate || NOT_STARTED.has(gate.status)) return { result: "gate-pending", runId: run.id };
      // Already reading or done: wait for the run to finish, then rerun.
      if (poll >= maxPolls) throw new Error(`CI run ${run.id} did not finish before the PR Gate rerun`);
      await sleep(pollIntervalMs);
      continue;
    }
    // A run cancelled or failed before PR Gate needs a full rerun, not this refresh.
    if (!gate || !RESULTS.has(gate.conclusion)) return { result: "no-gate-result", runId: run.id };
    await request(`/repos/${repository}/actions/jobs/${gate.id}/rerun`, { method: "POST" });
    return { result: "rerun", runId: run.id, jobId: gate.id };
  }
}

async function main() {
  const event = JSON.parse(await fs.readFile(requiredEnvironment("GITHUB_EVENT_PATH"), "utf8"));
  const repository = requiredEnvironment("GITHUB_REPOSITORY");
  const number = event.pull_request?.number;
  if (!number) throw new Error("Pull request event is required");
  // The live PR, not the event payload, decides the head whose gate is refreshed.
  const pullRequest = await githubRequest(`/repos/${repository}/pulls/${number}`);
  const decision = refreshDecision({ event, pullRequest });
  if (!decision.act) {
    console.log(`PR Gate refresh: no action (${decision.reason})`);
    return;
  }
  const outcome = await refreshPrGate({
    repository,
    headSha: decision.headSha,
    number: decision.number,
    request: githubRequest,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  });
  console.log(
    `PR Gate refresh: ${outcome.result}${outcome.runId ? ` (run ${outcome.runId})` : ""} for PR #${number}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

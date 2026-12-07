import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const workflows = [
  ["ci.yml", "pull_request", ["CI", "Workload kind"]],
  ["pr-gates.yml", "pull_request_target", ["Issue Gate"]],
  ["secret-scan.yml", "pull_request", ["gitleaks"]],
];

export function github(path, options = []) {
  const repository = process.env.GITHUB_REPOSITORY ?? "AgoraIO-Extensions/agent-infra";
  const endpoint = path === "graphql" ? path : `repos/${repository}/${path}`;
  const output = execFileSync("gh", ["api", ...options, endpoint],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const json = output.trim();
  if (!json) return undefined;
  // A paginated jq projection emits one JSON value per page without --slurp.
  if (options.includes("--paginate") && options.includes("--jq"))
    return json.split("\n").map((line) => JSON.parse(line));
  return JSON.parse(json);
}

function temporaryJobsError(error) {
  return /(?:^|\n)gh: [^\r\n]* \(HTTP 50[234]\)(?:\r?\n|$)/.test(error?.stderr ?? "");
}

function readJobs(run, api) {
  const path = `actions/runs/${run.id}/jobs?filter=latest&per_page=100`;
  const read = () => api(path, ["--paginate", "--slurp"]);
  let pages;
  try {
    pages = read();
  } catch (error) {
    if (!temporaryJobsError(error)) throw error;
    pages = read();
  }
  return completeListing(pages, "jobs", "Latest Actions jobs listing is incomplete");
}

export function completeListing(pages, key, message) {
  assert(Array.isArray(pages) && pages.length > 0 && pages.every(page => Array.isArray(page?.[key])), message);
  const items = pages.flatMap(page => page[key]);
  assert(pages.every(page => page.total_count === items.length) && new Set(items.map(item => item.id)).size === items.length, message);
  return items;
}

const nativeGateQuery = `query($id: ID!) {
  node(id: $id) {
    ... on CheckSuite {
      id
      databaseId
      app { databaseId }
      commit { oid }
      repository { nameWithOwner }
      workflowRun { databaseId runAttempt event file { path } workflow { databaseId } }
      checkRuns(first: 100, filterBy: { checkName: "PR Gate", checkType: LATEST, appId: 15368 }) {
        totalCount
        pageInfo { hasNextPage }
        nodes { name databaseId detailsUrl status conclusion repository { nameWithOwner } }
      }
    }
  }
}`;

function readNativeGate(run, pr, api) {
  const repository = pr.base.repo.full_name;
  assert(run.repository?.id === pr.base.repo.id && Number.isSafeInteger(run.repository?.id) &&
    run.repository.full_name === repository && Number.isSafeInteger(run.id) &&
    Number.isSafeInteger(run.workflow_id) && Number.isSafeInteger(run.check_suite_id) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.check_suite_node_id,
    "Bound Actions run metadata is incomplete");

  const response = api("graphql", ["-f", "query=" + nativeGateQuery, "-f", "id=" + run.check_suite_node_id]);
  const suite = response?.data?.node;
  const workflowRun = suite?.workflowRun;
  assert(!response?.errors?.length && suite?.id === run.check_suite_node_id && suite.databaseId === run.check_suite_id &&
    suite.app?.databaseId === 15368 && suite.commit?.oid === run.head_sha &&
    suite.repository?.nameWithOwner === repository && workflowRun?.databaseId === run.id &&
    workflowRun.runAttempt === run.run_attempt && workflowRun.event === run.event &&
    workflowRun.file?.path === ".github/workflows/ci.yml" && workflowRun.workflow?.databaseId === run.workflow_id,
    "Native PR Gate suite does not match the bound Actions run");

  const checks = suite.checkRuns;
  assert(checks?.pageInfo?.hasNextPage === false && checks.totalCount === 1 && checks.nodes?.length === 1,
    "Latest native PR Gate listing is incomplete or missing");
  const [gate] = checks.nodes;
  assert(gate?.name === "PR Gate" && gate.repository?.nameWithOwner === repository &&
    Number.isSafeInteger(gate.databaseId) && gate.databaseId > 0 &&
    gate.detailsUrl === `https://github.com/${repository}/actions/runs/${run.id}/job/${gate.databaseId}` &&
    gate.status === "COMPLETED" && typeof gate.conclusion === "string" && gate.conclusion.length > 0,
    "Native PR Gate check does not match the bound Actions run");
  return { id: gate.databaseId, conclusion: gate.conclusion.toLowerCase() };
}

export function inspectPull(pr, api = github) {
  assert(/^[a-f0-9]{40}$/.test(pr.head.sha));
  const rows = [];
  for (const [file, event, names] of workflows) {
    const pages = api(`actions/workflows/${file}/runs?event=${event}&head_sha=${pr.head.sha}&per_page=100`, ["--paginate", "--slurp"]);
    const runs = completeListing(pages, "workflow_runs", "Actions workflow runs listing is incomplete").filter(run =>
      run.path?.split("@")[0] === ".github/workflows/" + file && run.event === event && run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref && run.head_repository?.id === pr.head.repo.id &&
      (!run.pull_requests.length || run.pull_requests.some(pull => pull.number === pr.number)));
    const [run] = runs.sort((a, b) => b.id - a.id);
    if (!run || run.status !== "completed") {
      rows.push(...names.map(name => ({ name, state: "pending", run: run?.id })));
      continue;
    }
    // The latest jobs view includes inherited successes after a rerun of failed jobs.
    let jobs;
    let aggregate;
    try {
      jobs = readJobs(run, api);
      if (file === "ci.yml") aggregate = jobs.find(job => job.name === "PR Gate" && job.head_sha === pr.head.sha);
    } catch (error) {
      if (file !== "ci.yml" || !temporaryJobsError(error)) throw error;
      aggregate = readNativeGate(run, pr, api);
    }
    // Historical merges still require the individual jobs and waiver step evidence.
    if (aggregate) return {
      state: run.conclusion === "success" && aggregate.conclusion === "success" ? "success" : "failure",
      pull: pr.number, head: pr.head.sha, run: run.id, attempt: run.run_attempt, job: aggregate.id,
    };
    const ci = file === "ci.yml" && jobs.find(job => job.name === "CI" && job.head_sha === pr.head.sha);
    if (ci?.conclusion === "success") assert(Array.isArray(ci.steps) && ci.steps.length > 0,
      "Historical CI waiver steps are unavailable");
    const waiverSteps = ci?.steps?.filter(step => step.name === "Report CI waiver") ?? [];
    if (ci?.conclusion === "success") assert(waiverSteps.every(step => step.conclusion === "success" || step.conclusion === "skipped"),
      "Historical CI waiver step conclusion is unavailable");
    const waived = waiverSteps.some(step => step.conclusion === "success");
    for (const name of names) {
      const job = jobs.find(item => item.name === name && item.head_sha === pr.head.sha);
      let state = job?.conclusion === "success" ? "success" : "failure";
      let detail = job?.conclusion ?? "missing";
      if (name === "Workload kind" && job?.conclusion === "skipped" && run.conclusion === "success") {
        state = "success";
        detail = waived ? "waived by ci:skip" : "no affected Workload paths";
      }
      if (file === "ci.yml" && waived && !(pr.labels ?? []).some(label => label.name === "ci:skip")) {
        state = "pending";
        detail = "waiver removed, waiting for normal CI";
      }
      if (run.conclusion !== "success") state = "failure";
      rows.push({ name, state, detail, run: run.id, attempt: run.run_attempt, job: job?.id });
    }
  }
  const state = rows.some(row => row.state === "failure") ? "failure" : rows.some(row => row.state === "pending") ? "pending" : "success";
  return { state, rows, pull: pr.number, head: pr.head.sha };
}

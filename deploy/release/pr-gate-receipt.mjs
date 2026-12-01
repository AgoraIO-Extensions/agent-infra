import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const workflows = [
  ["ci.yml", "pull_request", ["CI", "Workload kind"]],
  ["pr-gates.yml", "pull_request_target", ["Issue Gate"]],
  ["secret-scan.yml", "pull_request", ["gitleaks"]],
];

export function github(path, options = []) {
  const output = execFileSync("gh", ["api", ...options, "repos/" + (process.env.GITHUB_REPOSITORY ?? "AgoraIO-Extensions/agent-infra") + "/" + path],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return output.trim() ? JSON.parse(output) : undefined;
}

export function inspectPull(pr, api = github) {
  assert(/^[a-f0-9]{40}$/.test(pr.head.sha));
  const rows = [];
  for (const [file, event, names] of workflows) {
    const pages = api(`actions/workflows/${file}/runs?event=${event}&head_sha=${pr.head.sha}&per_page=100`, ["--paginate", "--slurp"]);
    const runs = pages.flatMap(page => page.workflow_runs).filter(run =>
      run.path?.split("@")[0] === ".github/workflows/" + file && run.event === event && run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref && run.head_repository?.id === pr.head.repo.id &&
      (!run.pull_requests.length || run.pull_requests.some(pull => pull.number === pr.number)));
    const [run] = runs.sort((a, b) => b.id - a.id);
    if (!run || run.status !== "completed") {
      rows.push(...names.map(name => ({ name, state: "pending", run: run?.id })));
      continue;
    }
    // The latest jobs view includes inherited successes after a rerun of failed jobs.
    const jobs = api(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`, ["--paginate", "--slurp"]).flatMap(page => page.jobs);
    // New CI runs produce one native aggregate. Historical merges retain the original checks.
    const aggregate = jobs.find(job => job.name === "PR Gate" && job.head_sha === pr.head.sha);
    if (file === "ci.yml" && aggregate) return {
      state: run.conclusion === "success" && aggregate.conclusion === "success" ? "success" : "failure",
      pull: pr.number, head: pr.head.sha, run: run.id, attempt: run.run_attempt, job: aggregate.id,
    };
    const waived = jobs.find(job => job.name === "CI")?.steps?.some(step =>
      step.name === "Report CI waiver" && step.conclusion === "success") === true;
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

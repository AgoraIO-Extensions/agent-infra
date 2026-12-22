import { pathToFileURL } from "node:url";

import { githubRequest, requiredEnvironment } from "./ci-waiver.mjs";

// A closed Issue keeps `acceptance:pending` for at most 7 days (workflow Spec §10.2).
const EXPIRY_MS = 7 * 86_400_000;
export const LABEL = "acceptance:pending";
export const MARKER = "<!-- acceptance-expiry -->";
export const COMMENT =
  "关闭超过 7 天仍未完成现场验收，按[工作流 Spec §10.2](https://github.com/AgoraIO-Extensions/agent-infra/blob/main/docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)移除 `acceptance:pending`。" +
  `未验的现场 AC 不再跟踪；属于试点环境的能力由试点环境的现场 AC 覆盖。\n\n${MARKER}`;
const JSON_HEADERS = { "Content-Type": "application/json" };

export function expiredIssues(issues, now = new Date()) {
  const cutoff = now.getTime() - EXPIRY_MS;
  return issues.filter((issue) =>
    !issue.pull_request &&
    issue.state === "closed" &&
    issue.labels?.some((label) => (label?.name ?? label) === LABEL) &&
    Date.parse(issue.closed_at) < cutoff);
}

async function allPages(request, path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = (await request(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)) ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

// The label goes first; a failed removal leaves the Issue untouched for the next run. A failed
// comment puts the label back so the next run retries, and the marker keeps that retry from
// leaving a second comment when the first one was posted but its response was lost.
async function expireIssue(request, repository, number) {
  const issue = `/repos/${repository}/issues/${number}`;
  await request(`${issue}/labels/${encodeURIComponent(LABEL)}`, { method: "DELETE" });
  try {
    const comments = await allPages(request, `${issue}/comments`);
    if (!comments.some((comment) => comment.body?.includes(MARKER)))
      await request(`${issue}/comments`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ body: COMMENT }) });
  } catch (error) {
    try {
      await request(`${issue}/labels`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ labels: [LABEL] }) });
    } catch (restore) {
      throw new Error(`comment failed (${error.message}) and ${LABEL} could not be restored (${restore.message}); add it back by hand`);
    }
    throw error;
  }
}

export async function expireAcceptance({ repository, request, now = new Date() }) {
  const issues = await allPages(request, `/repos/${repository}/issues?state=closed&labels=${encodeURIComponent(LABEL)}`);
  const expired = [];
  const failed = [];
  for (const { number } of expiredIssues(issues, now)) {
    try {
      await expireIssue(request, repository, number);
      expired.push(number);
    } catch (error) {
      failed.push(`#${number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { expired, failed };
}

async function main() {
  const { expired, failed } = await expireAcceptance({
    repository: requiredEnvironment("GITHUB_REPOSITORY"),
    request: githubRequest,
  });
  console.log(`acceptance:pending expired on ${expired.length} Issue(s)${expired.length ? `: ${expired.map((number) => `#${number}`).join(", ")}` : ""}`);
  if (failed.length) {
    console.error(`Not expired, retried on the next run: ${failed.join("; ")}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

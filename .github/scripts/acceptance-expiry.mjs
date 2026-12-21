import { pathToFileURL } from "node:url";

import { githubRequest, requiredEnvironment } from "./ci-waiver.mjs";

// A closed Issue keeps `acceptance:pending` for at most this long (workflow Spec §10.2).
export const EXPIRY_DAYS = 7;
export const LABEL = "acceptance:pending";
export const MARKER = "<!-- acceptance-expiry -->";
export const COMMENT =
  "关闭超过 7 天仍未完成现场验收，按[工作流 Spec §10.2](https://github.com/AgoraIO-Extensions/agent-infra/blob/main/docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)移除 `acceptance:pending`。" +
  `未验的现场 AC 不再跟踪；属于试点环境的能力由试点环境的现场 AC 覆盖。\n\n${MARKER}`;

export function expiredIssues(issues, now = new Date(), days = EXPIRY_DAYS) {
  const cutoff = now.getTime() - days * 86_400_000;
  return issues.filter((issue) =>
    !issue.pull_request &&
    issue.state === "closed" &&
    issue.labels?.some((label) => (label?.name ?? label) === LABEL) &&
    Date.parse(issue.closed_at) <= cutoff);
}

async function allPages(request, path) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = (await request(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)) ?? [];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

export async function expireAcceptance({ repository, request, now = new Date() }) {
  const issues = await allPages(request, `/repos/${repository}/issues?state=closed&labels=${encodeURIComponent(LABEL)}`);
  const expired = expiredIssues(issues, now);
  for (const { number } of expired) {
    // Comment first and remove the label last: a failed step leaves the label, so the next run
    // retries, and the marker keeps that retry from commenting twice.
    const comments = await allPages(request, `/repos/${repository}/issues/${number}/comments`);
    if (!comments.some((comment) => comment.body?.includes(MARKER))) {
      await request(`/repos/${repository}/issues/${number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: COMMENT }),
      });
    }
    await request(`/repos/${repository}/issues/${number}/labels/${encodeURIComponent(LABEL)}`, { method: "DELETE" });
  }
  return expired.map(({ number }) => number);
}

async function main() {
  const numbers = await expireAcceptance({
    repository: requiredEnvironment("GITHUB_REPOSITORY"),
    request: githubRequest,
  });
  console.log(`acceptance:pending expired on ${numbers.length} Issue(s)${numbers.length ? `: ${numbers.map((number) => `#${number}`).join(", ")}` : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

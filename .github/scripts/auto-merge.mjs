import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const CANCELLATION_ACTIONS = new Map([
  ["pull_request_target", ["synchronize"]],
  ["pull_request_review", ["submitted", "edited", "dismissed"]],
  ["pull_request_review_comment", ["created", "edited", "deleted"]],
]);

const DISABLE_AUTO_MERGE_MUTATION = `
  mutation DisablePullRequestAutoMerge($pullRequestId: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
      pullRequest { number autoMergeRequest { enabledAt } }
    }
  }
`;

const REVIEW_THREADS_QUERY = `
  query PullRequestReviewThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          nodes { isResolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

function countUnresolvedReviewThreads(threads = []) {
  return threads.filter((thread) => thread?.isResolved !== true).length;
}

export async function unresolvedReviewThreadCount({ repository, number, request }) {
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) throw new Error("Repository must be owner/name");
  let cursor = null;
  let count = 0;
  for (let page = 0; page < 20; page += 1) {
    const response = await request("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: REVIEW_THREADS_QUERY,
        variables: { owner, repo, number, cursor },
      }),
    });
    const connection = response.data?.repository?.pullRequest?.reviewThreads;
    if (!connection?.nodes || !connection.pageInfo) throw new Error("GitHub did not return review threads");
    count += countUnresolvedReviewThreads(connection.nodes);
    if (!connection.pageInfo.hasNextPage) return count;
    cursor = connection.pageInfo.endCursor;
  }
  throw new Error("Review thread pagination limit exceeded");
}

async function registeredBeforeUpdate({ repository, number, updatedAt, request }) {
  const [owner, repo] = repository.split("/");
  const response = await request("/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `
        query PullRequestAutoMergeRequest($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              autoMergeRequest { enabledAt }
            }
          }
        }
      `,
      variables: { owner, repo, number },
    }),
  });
  const pullRequest = response.data?.repository?.pullRequest;
  if (!pullRequest) throw new Error("GitHub did not return the pull request");
  if (!pullRequest.autoMergeRequest) return false;
  // A delayed synchronize run must preserve a request made after the head update.
  return !(Date.parse(pullRequest.autoMergeRequest.enabledAt) > Date.parse(updatedAt));
}

async function disableAutoMerge({ pullRequest, request }) {
  const response = await request("/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: DISABLE_AUTO_MERGE_MUTATION,
      variables: { pullRequestId: pullRequest.node_id },
    }),
  });
  if (!response.data?.disablePullRequestAutoMerge?.pullRequest) {
    throw new Error("GitHub did not confirm auto-merge cancellation");
  }
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function githubRequest(path, options = {}) {
  const url =
    path === "/graphql" ? "https://api.github.com/graphql" : `https://api.github.com${path}`;
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${requiredEnvironment("GITHUB_TOKEN")}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...options.headers,
    },
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`GitHub API ${options.method ?? "GET"} ${path}: ${response.status}`);
  }
  if (payload.errors?.length) {
    throw new Error(`GitHub GraphQL: ${payload.errors.map((error) => error.message).join("; ")}`);
  }
  return payload;
}

async function main() {
  const event = JSON.parse(
    await fs.readFile(requiredEnvironment("GITHUB_EVENT_PATH"), "utf8"),
  );
  const eventName = requiredEnvironment("GITHUB_EVENT_NAME");
  if (!CANCELLATION_ACTIONS.get(eventName)?.includes(event.action)) return;

  const repository = requiredEnvironment("GITHUB_REPOSITORY");
  const number = event.pull_request?.number;
  if (!number) throw new Error("Pull request event is required");

  const pullRequest = await githubRequest(`/repos/${repository}/pulls/${number}`);
  if (
    !pullRequest.auto_merge ||
    pullRequest.state !== "open" ||
    pullRequest.draft ||
    pullRequest.base?.ref !== event.repository?.default_branch ||
    pullRequest.head?.repo?.full_name !== repository
  ) return;

  const request = githubRequest;
  if (
    eventName === "pull_request_target" &&
    event.before &&
    event.before !== event.after &&
    event.after === pullRequest.head.sha &&
    await registeredBeforeUpdate({ repository, number, updatedAt: event.pull_request.updated_at, request })
  ) {
    await disableAutoMerge({ pullRequest, request });
    console.log(`Auto-merge disabled for PR #${number}: head changed`);
    return;
  }

  const unresolved = await unresolvedReviewThreadCount({ repository, number, request });
  if (unresolved > 0) {
    await disableAutoMerge({ pullRequest, request });
    console.log(`Auto-merge disabled for PR #${number}: ${unresolved} unresolved review thread(s)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

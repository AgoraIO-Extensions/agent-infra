import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { unresolvedReviewThreadCount } from "./auto-merge.mjs";

const previousHead = "1".repeat(40);
const currentHead = "2".repeat(40);
const headUpdatedAt = "2026-12-04T03:00:00Z";
const registered = { enabled_by: { login: "reviewer" } };

function pullRequest(overrides = {}) {
  return {
    number: 8,
    node_id: "PR_node_id",
    state: "open",
    draft: false,
    auto_merge: null,
    base: { ref: "main" },
    head: { repo: { full_name: "example/agent-infra" }, sha: currentHead },
    ...overrides,
  };
}

test("paginates review threads and counts only unresolved threads", async () => {
  const calls = [];
  const count = await unresolvedReviewThreadCount({
    repository: "example/agent-infra",
    number: 8,
    request: async (path, options) => {
      calls.push({ path, options });
      const variables = JSON.parse(options.body).variables;
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: variables.cursor
                ? {
                    nodes: [{ isResolved: false }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  }
                : {
                    nodes: [{ isResolved: true }, { isResolved: false }],
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                  },
            },
          },
        },
      };
    },
  });
  assert.equal(count, 2);
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].options.body).variables.cursor, "next");
});

function runProtection(t, {
  eventName,
  action,
  pr = pullRequest(),
  before = previousHead,
  after = currentHead,
  unresolved = false,
  enabledAt = "2026-12-04T02:00:00Z",
  cancellationErrors = [],
}) {
  const directory = mkdtempSync(join(tmpdir(), "auto-merge-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const event = join(directory, "event.json");
  writeFileSync(event, JSON.stringify({
    action,
    before,
    after,
    pull_request: { number: pr.number, updated_at: headUpdatedAt },
    repository: { default_branch: "main" },
  }));
  const transport = join(directory, "transport.mjs");
  writeFileSync(transport, `
    globalThis.fetch = async (url, options) => {
      if (url === "https://api.github.com/repos/example/agent-infra/pulls/8") {
        console.log("pull request read");
        return Response.json(${JSON.stringify(pr)});
      }
      if (url !== "https://api.github.com/graphql") throw new Error("Unexpected URL");
      const operation = JSON.parse(options.body).query;
      if (operation.includes("query PullRequestAutoMergeRequest(")) {
        return Response.json({ data: { repository: { pullRequest: {
          autoMergeRequest: { enabledAt: ${JSON.stringify(enabledAt)} },
        } } } });
      }
      if (operation.includes("query PullRequestReviewThreads(")) {
        console.log("review threads read");
        return Response.json({ data: { repository: { pullRequest: {
          reviewThreads: {
            nodes: [{ isResolved: ${!unresolved} }],
            pageInfo: { hasNextPage: false },
          },
        } } } });
      }
      if (/\\bmergePullRequest\\b/.test(operation)) throw new Error("Unexpected direct merge");
      if (operation.includes("enablePullRequestAutoMerge(")) {
        console.log("enrollment attempted");
        return Response.json({ data: {
          enablePullRequestAutoMerge: { pullRequest: { number: 8 } },
        } });
      }
      if (operation.includes("disablePullRequestAutoMerge(")) {
        console.log("cancellation attempted");
        const errors = ${JSON.stringify(cancellationErrors)};
        return Response.json(errors.length ? { errors } : { data: {
          disablePullRequestAutoMerge: { pullRequest: { number: 8 } },
        } });
      }
      throw new Error("Unexpected GraphQL operation");
    };
  `);
  const run = spawnSync(process.execPath, [
    "--import", transport, fileURLToPath(new URL("./auto-merge.mjs", import.meta.url)),
  ], {
    encoding: "utf8",
    timeout: 5000,
    env: {
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: event,
      GITHUB_REPOSITORY: "example/agent-infra",
      GITHUB_TOKEN: "synthetic-test-token",
    },
  });
  assert.ifError(run.error);
  return run;
}

test("opening, reopening, ready-for-review and ordinary discussion never enroll", (t) => {
  for (const [eventName, actions] of [
    ["pull_request_target", ["opened", "reopened", "ready_for_review"]],
    ["pull_request_review", ["submitted", "edited", "dismissed"]],
    ["pull_request_review_comment", ["created", "edited", "deleted"]],
  ]) {
    for (const action of actions) {
      const run = runProtection(t, { eventName, action });
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /enrollment attempted|cancellation attempted/, action);
    }
  }
});

test("an unresolved thread cancels an existing request and resolving it never enrolls", (t) => {
  const run = runProtection(t, {
    eventName: "pull_request_review",
    action: "submitted",
    pr: pullRequest({ auto_merge: registered }),
    unresolved: true,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /review threads read\ncancellation attempted/);
  assert.doesNotMatch(run.stdout, /enrollment attempted/);

  const resolved = runProtection(t, {
    eventName: "pull_request_review_comment",
    action: "deleted",
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.doesNotMatch(resolved.stdout, /enrollment attempted|cancellation attempted/);
});

test("a discussion event preserves an active request when all threads are resolved", (t) => {
  const run = runProtection(t, {
    eventName: "pull_request_review_comment",
    action: "edited",
    pr: pullRequest({ auto_merge: registered }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /review threads read/);
  assert.doesNotMatch(run.stdout, /enrollment attempted|cancellation attempted/);
});

test("a head change cancels its previous request even with all discussions resolved", (t) => {
  const run = runProtection(t, {
    eventName: "pull_request_target",
    action: "synchronize",
    pr: pullRequest({ auto_merge: registered }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /cancellation attempted/);
  assert.doesNotMatch(run.stdout, /enrollment attempted/);
});

test("a synchronize event preserves requests for a later head or registered after the update", (t) => {
  for (const overrides of [
    { after: "3".repeat(40) },
    { enabledAt: "2026-12-04T03:10:00Z" },
  ]) {
    const run = runProtection(t, {
      eventName: "pull_request_target",
      action: "synchronize",
      pr: pullRequest({ auto_merge: registered }),
      ...overrides,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stdout, /enrollment attempted|cancellation attempted/);
  }
});

test("closed, draft, fork, and non-default-branch PRs cannot be mutated", (t) => {
  for (const overrides of [
    { state: "closed" },
    { draft: true },
    { head: { repo: { full_name: "outside/fork" }, sha: currentHead } },
    { base: { ref: "release" } },
  ]) {
    for (const [eventName, action] of [
      ["pull_request_target", "synchronize"],
      ["pull_request_review", "submitted"],
    ]) {
      const run = runProtection(t, {
        eventName,
        action,
        pr: pullRequest({ auto_merge: registered, ...overrides }),
        unresolved: true,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /enrollment attempted|cancellation attempted/);
    }
  }
});

test("a rejected cancellation fails the workflow", (t) => {
  const run = runProtection(t, {
    eventName: "pull_request_target",
    action: "synchronize",
    pr: pullRequest({ auto_merge: registered }),
    cancellationErrors: [{ message: "Resource not accessible by integration" }],
  });
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /Resource not accessible by integration/);
});

import assert from "node:assert/strict";
import test from "node:test";

import { COMMENT, LABEL, MARKER, expireAcceptance, expiredIssues } from "./acceptance-expiry.mjs";

const now = new Date("2026-12-21T12:00:00Z");
const issue = (number, closedAt, extra = {}) => ({
  number,
  state: "closed",
  closed_at: closedAt,
  labels: [{ name: LABEL }],
  ...extra,
});

// A fake GitHub API: GET answers from `pages`, writes are recorded.
function github(pages) {
  const calls = [];
  const request = async (path, options = {}) => {
    const method = options.method ?? "GET";
    calls.push([method, path, options.body && JSON.parse(options.body).body]);
    if (method !== "GET") return {};
    const key = Object.keys(pages).find((prefix) => path.startsWith(prefix));
    return key ? pages[key].shift() ?? [] : [];
  };
  return { calls, request };
}

test("only closed Issues labelled at least seven days ago expire", () => {
  const issues = [
    issue(1, "2026-12-14T12:00:00Z"),
    issue(2, "2026-12-14T12:00:01Z"),
    issue(3, "2026-12-01T00:00:00Z", { pull_request: {} }),
    issue(4, "2026-12-01T00:00:00Z", { labels: [{ name: "bug" }] }),
    issue(5, "2026-12-01T00:00:00Z", { state: "open" }),
  ];
  assert.deepEqual(expiredIssues(issues, now).map(({ number }) => number), [1]);
});

test("an expired Issue gets one marked comment before it loses the label", async () => {
  const { calls, request } = github({
    "/repos/o/r/issues?": [[issue(7, "2026-12-01T00:00:00Z"), issue(8, "2026-12-20T00:00:00Z")]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), [7]);
  assert.ok(COMMENT.includes(MARKER));
  assert.deepEqual(calls, [
    ["GET", "/repos/o/r/issues?state=closed&labels=acceptance%3Apending&per_page=100&page=1", undefined],
    ["GET", "/repos/o/r/issues/7/comments?per_page=100&page=1", undefined],
    ["POST", "/repos/o/r/issues/7/comments", COMMENT],
    ["DELETE", "/repos/o/r/issues/7/labels/acceptance%3Apending", undefined],
  ]);
});

test("a retry after a failed label removal does not comment again", async () => {
  const { calls, request } = github({
    "/repos/o/r/issues?": [[issue(7, "2026-12-01T00:00:00Z")]],
    "/repos/o/r/issues/7/comments": [[{ body: "earlier note" }, { body: COMMENT }]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), [7]);
  assert.deepEqual(calls.filter(([method]) => method !== "GET"), [
    ["DELETE", "/repos/o/r/issues/7/labels/acceptance%3Apending", undefined],
  ]);
});

test("a failed comment keeps the label for the next run", async () => {
  const request = async (path, options = {}) => {
    if (options.method === "POST") throw new Error("GitHub API POST: 502");
    if (options.method === "DELETE") assert.fail("the label must stay when the comment failed");
    return path.includes("/comments") ? [] : [issue(7, "2026-12-01T00:00:00Z")];
  };
  await assert.rejects(expireAcceptance({ repository: "o/r", request, now }), /502/);
});

test("every page of labelled Issues and comments is read", async () => {
  const full = Array.from({ length: 100 }, (_, index) => issue(100 + index, "2026-12-20T00:00:00Z"));
  const comments = Array.from({ length: 100 }, () => ({ body: "note" }));
  const { calls, request } = github({
    "/repos/o/r/issues?": [full, [issue(9, "2026-12-01T00:00:00Z")]],
    "/repos/o/r/issues/9/comments": [comments, [{ body: COMMENT }]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), [9]);
  assert.deepEqual(calls.filter(([method]) => method !== "GET"), [
    ["DELETE", "/repos/o/r/issues/9/labels/acceptance%3Apending", undefined],
  ]);
});

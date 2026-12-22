import assert from "node:assert/strict";
import test from "node:test";

import { COMMENT, LABEL, MARKER, expireAcceptance, expiredIssues } from "./acceptance-expiry.mjs";

const now = new Date("2026-12-21T12:00:00Z");
const old = "2026-12-01T00:00:00Z";
const issue = (number, closedAt, extra = {}) => ({
  number,
  state: "closed",
  closed_at: closedAt,
  labels: [{ name: LABEL }],
  ...extra,
});
const label = `/labels/${encodeURIComponent(LABEL)}`;

// A fake GitHub API: GET answers from `pages` by path prefix; a write fails when `fail` names it.
function github(pages, fail = {}) {
  const calls = [];
  const request = async (path, options = {}) => {
    const method = options.method ?? "GET";
    calls.push([method, path, options.body && JSON.parse(options.body)]);
    const failure = fail[`${method} ${path}`];
    if (failure) throw new Error(failure);
    if (method !== "GET") return {};
    const key = Object.keys(pages).find((prefix) => path.startsWith(prefix));
    return key ? pages[key].shift() ?? [] : [];
  };
  return { calls, request, writes: () => calls.filter(([method]) => method !== "GET") };
}

test("only Issues closed more than seven days ago expire", () => {
  const issues = [
    issue(1, "2026-12-14T12:00:00Z"),
    issue(2, "2026-12-14T11:59:59Z"),
    issue(3, old, { pull_request: {} }),
    issue(4, old, { labels: [{ name: "bug" }] }),
    issue(5, old, { state: "open" }),
  ];
  assert.deepEqual(expiredIssues(issues, now).map(({ number }) => number), [2]);
});

test("the label is removed before the one marked comment", async () => {
  const { calls, request } = github({
    "/repos/o/r/issues?": [[issue(7, "2026-12-14T11:59:59Z"), issue(8, "2026-12-14T12:00:00Z")]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), { expired: [7], failed: [] });
  assert.ok(COMMENT.includes(MARKER));
  assert.deepEqual(calls, [
    ["GET", `/repos/o/r/issues?state=closed&labels=${encodeURIComponent(LABEL)}&per_page=100&page=1`, undefined],
    ["DELETE", `/repos/o/r/issues/7${label}`, undefined],
    ["GET", "/repos/o/r/issues/7/comments?per_page=100&page=1", undefined],
    ["POST", "/repos/o/r/issues/7/comments", { body: COMMENT }],
  ]);
});

test("a failed label removal leaves no comment and does not stop the other Issues", async () => {
  const api = github(
    { "/repos/o/r/issues?": [[issue(7, old), issue(9, old)]] },
    { [`DELETE /repos/o/r/issues/7${label}`]: "GitHub API DELETE: 502" },
  );
  const result = await expireAcceptance({ repository: "o/r", request: api.request, now });
  assert.deepEqual(result.expired, [9]);
  assert.match(result.failed.join(), /#7: GitHub API DELETE: 502/);
  assert.deepEqual(api.writes(), [
    ["DELETE", `/repos/o/r/issues/7${label}`, undefined],
    ["DELETE", `/repos/o/r/issues/9${label}`, undefined],
    ["POST", "/repos/o/r/issues/9/comments", { body: COMMENT }],
  ]);
});

test("a failed comment puts the label back for the next run", async () => {
  const api = github(
    { "/repos/o/r/issues?": [[issue(7, old)]] },
    { "POST /repos/o/r/issues/7/comments": "GitHub API POST: 502" },
  );
  const result = await expireAcceptance({ repository: "o/r", request: api.request, now });
  assert.deepEqual(result.expired, []);
  assert.match(result.failed.join(), /#7: GitHub API POST: 502/);
  assert.deepEqual(api.writes().at(-1), ["POST", "/repos/o/r/issues/7/labels", { labels: [LABEL] }]);
});

test("a retry after a comment whose response was lost does not comment again", async () => {
  const api = github({
    "/repos/o/r/issues?": [[issue(7, old)]],
    "/repos/o/r/issues/7/comments": [[{ body: "earlier note" }, { body: COMMENT }]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request: api.request, now }), { expired: [7], failed: [] });
  assert.deepEqual(api.writes(), [["DELETE", `/repos/o/r/issues/7${label}`, undefined]]);
});

test("a label that cannot be restored is reported for manual recovery", async () => {
  const api = github(
    { "/repos/o/r/issues?": [[issue(7, old)]] },
    {
      "POST /repos/o/r/issues/7/comments": "GitHub API POST: 502",
      "POST /repos/o/r/issues/7/labels": "GitHub API POST: 503",
    },
  );
  const { failed } = await expireAcceptance({ repository: "o/r", request: api.request, now });
  assert.match(failed.join(), /#7: comment failed \(GitHub API POST: 502\) and acceptance:pending could not be restored \(GitHub API POST: 503\); add it back by hand/);
});

test("every page of labelled Issues and comments is read", async () => {
  const full = Array.from({ length: 100 }, (_, index) => issue(100 + index, "2026-12-20T00:00:00Z"));
  const notes = Array.from({ length: 100 }, () => ({ body: "note" }));
  const api = github({
    "/repos/o/r/issues?": [full, [issue(9, old)]],
    "/repos/o/r/issues/9/comments": [notes, [{ body: COMMENT }]],
  });
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request: api.request, now }), { expired: [9], failed: [] });
  assert.deepEqual(api.writes(), [["DELETE", `/repos/o/r/issues/9${label}`, undefined]]);
});

import assert from "node:assert/strict";
import test from "node:test";

import { COMMENT, LABEL, expireAcceptance, expiredIssues } from "./acceptance-expiry.mjs";

const now = new Date("2026-12-21T12:00:00Z");
const issue = (number, closedAt, extra = {}) => ({
  number,
  state: "closed",
  closed_at: closedAt,
  labels: [{ name: LABEL }],
  ...extra,
});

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

test("an expired Issue loses the label before it gets one comment", async () => {
  const calls = [];
  const request = async (path, options = {}) => {
    const method = options.method ?? "GET";
    calls.push([method, path, options.body && JSON.parse(options.body).body]);
    return method === "GET" ? [issue(7, "2026-12-01T00:00:00Z"), issue(8, "2026-12-20T00:00:00Z")] : {};
  };
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), [7]);
  assert.deepEqual(calls, [
    ["GET", "/repos/o/r/issues?state=closed&labels=acceptance%3Apending&per_page=100&page=1", undefined],
    ["DELETE", "/repos/o/r/issues/7/labels/acceptance%3Apending", undefined],
    ["POST", "/repos/o/r/issues/7/comments", COMMENT],
  ]);
});

test("every page of labelled Issues is read", async () => {
  const pages = [Array.from({ length: 100 }, (_, index) => issue(100 + index, "2026-12-20T00:00:00Z")), [issue(9, "2026-12-01T00:00:00Z")]];
  const request = async (path, options = {}) => ((options.method ?? "GET") === "GET" ? pages.shift() : {});
  assert.deepEqual(await expireAcceptance({ repository: "o/r", request, now }), [9]);
});

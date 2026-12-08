import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateIssueGate,
  extractPrimaryIssueNumbers,
  resolveIssueClaimDiagnostics,
  runGate,
} from "./pr-gates.mjs";

function gateFixture() {
  const head = "a".repeat(40);
  const pr = {
    number: 7,
    head: { sha: head },
    body: "Closes #42",
    created_at: "2026-10-02T00:00:00Z",
  };
  const event = { action: "edited", pull_request: structuredClone(pr) };
  const calls = [];
  const request = async (apiPath, options = {}) => {
    calls.push({ apiPath, ...options });
    if (apiPath === "/repos/example/repo/pulls/7") return structuredClone(pr);
    if (apiPath === "/repos/example/repo/issues/42") return {
      number: 42,
      state: "open",
      labels: [],
      created_at: "2026-10-01T00:00:00Z",
    };
    throw new Error(`Unexpected request: ${apiPath}`);
  };
  return { pr, event, calls, request, repository: "example/repo" };
}

function claimedGateFixture() {
  const fixture = gateFixture();
  fixture.pr.body = [
    "Refs #42",
    "",
    "<!-- agent-provenance:start -->",
    "Agent: codex",
    "Agent-Session-ID: session-alpha",
    "<!-- agent-provenance:end -->",
  ].join("\n");
  fixture.pr.labels = [{ name: "agent:codex" }];
  fixture.issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-10-01T00:00:00Z",
    body: fixture.pr.body,
  };
  const comments = [];
  fixture.request = async (apiPath, options = {}) => {
    fixture.calls.push({ apiPath, ...options });
    if (apiPath === "/repos/example/repo/pulls/7") return structuredClone(fixture.pr);
    if (apiPath === "/repos/example/repo/issues/42") return structuredClone(fixture.issue);
    if (apiPath.startsWith("/repos/example/repo/issues/42/comments")) {
      const page = Number(new URL(`https://example.test${apiPath}`).searchParams.get("page"));
      return page === 1 ? comments.slice(0, 100) : comments.slice(100, 200);
    }
    throw new Error(`Unexpected request: ${apiPath}`);
  };
  fixture.comments = comments;
  return fixture;
}

test("the native Issue job reads the live primary Issue and rejects missing references", async () => {
  const fixture = gateFixture();
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  fixture.pr.body = "No primary Issue";
  fixture.calls.length = 0;
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
  assert.equal(fixture.calls.length, 1);
});

test("stale PR events cannot validate the Issue job", async () => {
  const fixture = gateFixture();
  fixture.pr.head.sha = "b".repeat(40);
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
  assert.equal(fixture.calls.length, 1);
});

test("the removed human gate is not an accepted mode", async () => {
  await assert.rejects(
    runGate({ ...gateFixture(), mode: "human" }),
    /Expected issue gate/,
  );
});

test("extracts one canonical primary Issue reference", () => {
  assert.deepEqual(
    extractPrimaryIssueNumbers("Summary\n\nCloses #42\n\nRelated to #7"),
    [42],
  );
});

test("ignores closing keywords inside fenced examples", () => {
  assert.deepEqual(
    extractPrimaryIssueNumbers("```md\nCloses #9\n```\n\nCloses #42"),
    [42],
  );
});

test("Refs keeps the primary Issue open while retaining all Issue Gate checks", async () => {
  const fixture = gateFixture();
  fixture.pr.body = "Refs #42";
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  assert(fixture.calls.some((call) => call.apiPath.endsWith("/issues/42")));
  fixture.pr.body = "Refs #42\nCloses #42";
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
  assert.deepEqual(extractPrimaryIssueNumbers("```md\nRefs #9\n```\nRefs #42"), [42]);
  assert.deepEqual(extractPrimaryIssueNumbers("References #42\nRelated to #7"), []);
});

test("Issue Gate rejects missing and duplicated primary Issues", () => {
  assert.equal(evaluateIssueGate({ issueNumbers: [] }).ok, false);
  assert.equal(evaluateIssueGate({ issueNumbers: [1, 2] }).ok, false);
});

test("Issue Gate accepts existing Issues without wontfix", () => {
  for (const state of ["open", "closed"]) {
    assert.deepEqual(
      evaluateIssueGate({
        issueNumbers: [42],
        issue: {
          number: 42,
          state,
          labels: [{ name: "bug" }],
          created_at: "2026-08-11T08:00:00Z",
        },
        pullRequestCreatedAt: "2026-08-11T09:00:00Z",
      }),
      { ok: true, description: "Primary Issue #42 exists" },
    );
  }
});

test("Issue Gate requires the primary Issue to predate the PR", () => {
  const issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-08-11T08:00:00Z",
  };
  assert.equal(
    evaluateIssueGate({
      issueNumbers: [42],
      issue,
      pullRequestCreatedAt: "2026-08-11T09:00:00Z",
    }).ok,
    true,
  );
  for (const pullRequestCreatedAt of [
    "2026-08-11T08:00:00Z",
    "2026-08-11T07:00:00Z",
    undefined,
  ]) {
    assert.equal(
      evaluateIssueGate({ issueNumbers: [42], issue, pullRequestCreatedAt }).ok,
      false,
    );
  }
  assert.equal(
    evaluateIssueGate({
      issue: { ...issue, created_at: undefined },
      issueNumbers: [42],
      pullRequestCreatedAt: "2026-08-11T09:00:00Z",
    }).ok,
    false,
  );
});

test("Issue Gate rejects a wontfix Issue", () => {
  assert.equal(
    evaluateIssueGate({
      issueNumbers: [42],
      issue: {
        number: 42,
        state: "closed",
        labels: [{ name: "wontfix" }],
        created_at: "2026-08-11T08:00:00Z",
      },
      pullRequestCreatedAt: "2026-08-11T09:00:00Z",
    }).ok,
    false,
  );
});

test("agent PR must match the Issue provenance claim exactly", async () => {
  const fixture = claimedGateFixture();
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  fixture.pr.body = fixture.pr.body.replace("session-alpha", "Session-Alpha");
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
});

test("an Issue without provenance starts unclaimed and accepts Handoff-From none", async () => {
  const fixture = claimedGateFixture();
  fixture.issue.body = "Problem\nNo provenance";
  fixture.comments.push({
    created_at: "2026-10-03T00:00:00Z",
    updated_at: "2026-10-03T00:00:00Z",
    author_association: "COLLABORATOR",
    body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-alpha\nHandoff-From: none\n<!-- agent-claim:end -->",
  });
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
});

test("valid handoffs replace the claim and stale or malformed handoffs do not", async () => {
  const fixture = claimedGateFixture();
  fixture.comments.push(
    {
      created_at: "2026-10-02T00:00:00Z",
      updated_at: "2026-10-02T00:00:00Z",
      author_association: "MEMBER",
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: malformed\nHandoff-From: session-alpha\n<!-- agent-claim:end -->\n<!-- agent-claim:start -->\nClaimed-By-Session: duplicate\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    },
    {
      created_at: "2026-10-02T12:00:00Z",
      updated_at: "2026-10-02T12:00:00Z",
      author_association: "NONE",
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: unauthorized\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    },
    {
      created_at: "2026-10-03T00:00:00Z",
      updated_at: "2026-10-03T00:00:00Z",
      author_association: "MEMBER",
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    },
    {
      created_at: "2026-10-04T00:00:00Z",
      updated_at: "2026-10-04T00:00:01Z",
      author_association: "OWNER",
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-gamma\nHandoff-From: session-beta\n<!-- agent-claim:end -->",
    },
    {
      created_at: "2026-10-05T00:00:00Z",
      updated_at: "2026-10-05T00:00:00Z",
      author_association: "OWNER",
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-delta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    },
  );
  fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  fixture.pr.body = fixture.pr.body.replace("session-beta", "session-gamma");
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
  // The claim took effect with the handoff that made it; ignored comments do
  // not move that time.
  const { current, claimedAt } = resolveIssueClaimDiagnostics(
    fixture.issue,
    fixture.comments,
  );
  assert.equal(current, "session-beta");
  assert.equal(claimedAt, "2026-10-03T00:00:00Z");
  // A provenance claim took effect when the Issue was created.
  assert.deepEqual(
    resolveIssueClaimDiagnostics(
      { ...fixture.issue, created_at: "2026-10-01T00:00:00Z" },
      [],
    ).claimedAt,
    "2026-10-01T00:00:00Z",
  );
  assert.equal(
    resolveIssueClaimDiagnostics({ body: "", created_at: "2026-10-01T00:00:00Z" }, [])
      .claimedAt,
    null,
  );
});

test("claim comments require valid association and paginate", async () => {
  const fixture = claimedGateFixture();
  for (let index = 0; index < 100; index += 1) {
    fixture.comments.push({
      created_at: `2026-09-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
      updated_at: `2026-09-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
      author_association: "NONE",
      body: "noise",
    });
  }
  fixture.comments.push({
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    author_association: "MEMBER",
    body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
  });
  fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  assert(fixture.calls.some((call) => call.apiPath.includes("page=2")));
});

test("human PRs skip claim checks and comment API failures fail closed", async () => {
  const fixture = claimedGateFixture();
  fixture.pr.labels = [];
  fixture.request = async (apiPath) => {
    if (apiPath.includes("/pulls/7")) return structuredClone(fixture.pr);
    if (apiPath.includes("/issues/42")) return structuredClone(fixture.issue);
    throw new Error("comments must not be read for human PRs");
  };
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
  const failing = claimedGateFixture();
  const original = failing.request;
  failing.request = async (apiPath, options) => {
    if (apiPath.includes("comments")) throw new Error("API down");
    return original(apiPath, options);
  };
  await assert.rejects(runGate({ ...failing, mode: "issue" }), /API down/);
});

test("an agent PR cannot pass when both PR and Issue have no session claim", async () => {
  const fixture = claimedGateFixture();
  fixture.pr.body = "Refs #42";
  fixture.issue.body = "Human-created Issue without an agent provenance block";
  assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
});

test("claim failures report bounded ignore counts without comment body or username", async () => {
  const fixture = claimedGateFixture();
  fixture.comments.push({
    created_at: "2026-10-03T00:00:00Z",
    updated_at: "2026-10-03T00:00:00Z",
    author_association: "CONTRIBUTOR",
    user: { id: 101, login: "private-user-name" },
    body: "private-comment-text\n<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
  });
  fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
  const result = await runGate({ ...fixture, mode: "issue" });
  assert.equal(result.ok, false);
  assert.match(result.description, /association=CONTRIBUTOR:1/);
  assert.doesNotMatch(result.description, /private-user-name|private-comment-text/);
});

for (const association of ["CONTRIBUTOR", "NONE"]) {
  test(`the original Issue author can hand off when Actions returns ${association}`, async () => {
    const fixture = claimedGateFixture();
    fixture.issue.user = { id: 101, type: "User", login: "original-author" };
    fixture.comments.push({
      created_at: "2026-10-03T00:00:00Z",
      updated_at: "2026-10-03T00:00:00Z",
      author_association: association,
      user: { id: 101, type: "User", login: "renamed-author" },
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    });
    fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
    assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, true);
    fixture.pr.body = fixture.pr.body.replace("session-beta", "session-alpha");
    assert.equal((await runGate({ ...fixture, mode: "issue" })).ok, false);
  });
}

test("external, missing or bot identities cannot use the original-author exception", async () => {
  for (const user of [
    { id: 202, type: "User", login: "same-login" },
    { id: 101, type: "Bot", login: "same-login" },
    { id: 0, type: "User" },
    { id: "101", type: "User" },
    undefined,
  ]) {
    const fixture = claimedGateFixture();
    fixture.issue.user = { id: 101, type: "User", login: "same-login" };
    fixture.comments.push({
      created_at: "2026-10-03T00:00:00Z", updated_at: "2026-10-03T00:00:00Z",
      author_association: "NONE", user,
      body: "<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\nHandoff-From: session-alpha\n<!-- agent-claim:end -->",
    });
    fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
    const result = await runGate({ ...fixture, mode: "issue" });
    assert.equal(result.ok, false);
    assert.match(result.description, /association=NONE:1/);
    assert.doesNotMatch(result.description, /same-login/);
  }
});

test("the original-author exception still rejects edited, malformed and stale handoffs", async () => {
  for (const invalid of ["edited", "format", "handoff_from"]) {
    const fixture = claimedGateFixture();
    fixture.issue.user = { id: 101, type: "User" };
    fixture.comments.push({
      created_at: "2026-10-03T00:00:00Z",
      updated_at: invalid === "edited" ? "2026-10-03T00:00:01Z" : "2026-10-03T00:00:00Z",
      author_association: "CONTRIBUTOR", user: { id: 101, type: "User" },
      body: `<!-- agent-claim:start -->\nClaimed-By-Session: session-beta\n${invalid === "format" ? "Wrong-Field" : "Handoff-From"}: ${invalid === "handoff_from" ? "other-session" : "session-alpha"}\n<!-- agent-claim:end -->`,
    });
    fixture.pr.body = fixture.pr.body.replace("session-alpha", "session-beta");
    const result = await runGate({ ...fixture, mode: "issue" });
    assert.equal(result.ok, false);
    assert.match(result.description, new RegExp(`${invalid}:1`));
  }
});

test("Closes needs every non-field AC of the primary Issue to pass in the PR or be ticked", async () => {
  const fixture = gateFixture();
  const issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-10-01T00:00:00Z",
    body: [
      "- [x] **AC-1:** delivered earlier",
      "- [ ] **AC-2:** code",
      "- [ ] **AC-3:** receipt after merge",
      "- [ ] **AC-4:** （现场）field check",
    ].join("\n"),
  };
  const request = fixture.request;
  fixture.request = async (apiPath, options) =>
    apiPath === "/repos/example/repo/issues/42" ? structuredClone(issue) : request(apiPath, options);
  const gate = async (body) => {
    fixture.pr.body = body;
    return runGate({ ...fixture, mode: "issue" });
  };
  const table = (rows) => ["| AC | Status | Evidence |", "| --- | --- | --- |", ...rows].join("\n");

  const pending = await gate(`Closes #42\n\n${table(["| AC-2 | pass | test |", "| AC-3 | pending | after merge |"])}`);
  assert.equal(pending.ok, false);
  assert.match(pending.description, /Closes #42 needs every non-field AC to pass: AC-3 is not pass/);
  const missing = await gate("Closes #42");
  assert.match(missing.description, /AC-2, AC-3 are not pass/);
  // Passing every non-field AC, or Refs, is accepted; a field AC never holds Closes back.
  assert.equal((await gate(`Closes #42\n\n${table(["| AC-2 | pass | test |", "| AC-3 | pass | run |"])}`)).ok, true);
  assert.equal((await gate(`Refs #42\n\n${table(["| AC-3 | pending | after merge |"])}`)).ok, true);
  // GitHub also closes for a keyword inside prose.
  const inline = await gate(`Refs #42\n\nThis closes #42.\n\n${table(["| AC-2 | pass | test |"])}`);
  assert.match(inline.description, /AC-3 is not pass/);
  assert.equal((await gate(`Refs #42\n\nFixes: #42\n\n${table(["| AC-2 | pass | test |"])}`)).ok, false);
  // Rows inside fences or comments do not count.
  assert.equal(
    (await gate("Closes #42\n\n```\n| AC-2 | pass |\n| AC-3 | pass |\n```\n<!-- | AC-2 | pass | -->")).ok,
    false,
  );
  // Nor a table row's text outside a table, or an example in a ~~~ block.
  assert.equal((await gate("Closes #42\n\n| AC-2 | pass |\n| AC-3 | pass |")).ok, false);
  assert.equal(
    (await gate(`Closes #42\n\n~~~markdown\n${table(["| AC-2 | pass | x |", "| AC-3 | pass | x |"])}\n~~~`)).ok,
    false,
  );
  // A table needs an AC and a Status column.
  assert.equal(
    (await gate("Closes #42\n\n| Item | Note |\n| --- | --- |\n| AC-2 | pass |\n| AC-3 | pass |")).ok,
    false,
  );
  // A valid GFM table without the outer pipes is read.
  assert.equal(
    (await gate("Closes #42\n\nAC | Status | Evidence\n--- | --- | ---\nAC-2 | pass | test\nAC-3 | **pass** | run")).ok,
    true,
  );
});

test("Closes reads acceptance rows only from tables GitHub renders", async () => {
  const fixture = gateFixture();
  const issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-10-01T00:00:00Z",
    body: "- [ ] **AC-2:** code\n- [ ] **AC-3:** receipt",
  };
  const request = fixture.request;
  fixture.request = async (apiPath, options) =>
    apiPath === "/repos/example/repo/issues/42" ? structuredClone(issue) : request(apiPath, options);
  const gate = async (body) => {
    fixture.pr.body = `Closes #42\n\n${body}`;
    return (await runGate({ ...fixture, mode: "issue" })).ok;
  };
  const rows = "| AC-2 | pass | x |\n| AC-3 | pass | x |";

  // The delimiter row must have as many cells as the header.
  assert.equal(await gate(`| AC | Status | Evidence |\n| --- | --- |\n${rows}`), false);
  assert.equal(await gate(`| AC | Status |\n| --- | --- | --- |\n${rows}`), false);
  // A fence ends the paragraph or table before it: a header and a delimiter on
  // either side of it are not a table, nor are rows after it part of the table.
  assert.equal(await gate(`| AC | Status | Evidence |\n\`\`\`\nx\n\`\`\`\n| --- | --- | --- |\n${rows}`), false);
  assert.equal(
    await gate("| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-2 | pass | x |\n~~~\nx\n~~~\n| AC-3 | pass | x |"),
    false,
  );
  // Indented code is not a table, and an indented line ends one.
  assert.equal(await gate(`Evidence:\n\n    | AC | Status | Evidence |\n    | --- | --- | --- |\n    ${rows.replace("\n", "\n    ")}`), false);
  assert.equal(
    await gate("| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-2 | pass | x |\n    | AC-3 | pass | x |"),
    false,
  );
  // Lines continuing a list item or a block quote lazily are not a table.
  assert.equal(await gate(`- Evidence\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}`), false);
  assert.equal(await gate(`> Evidence\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}`), false);
  // Nor are lines of a raw HTML block, which a blank line ends.
  assert.equal(await gate(`<details>\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}\n</details>`), false);
  assert.equal(
    await gate(`<details>\n<summary>Evidence</summary>\n\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}\n\n</details>`),
    true,
  );

  // Every row of a valid table is read, a line without pipes included.
  assert.equal(
    await gate("| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-2 | pass | x |\nfollow-up note\n| AC-3 | pass | x |"),
    true,
  );
  // A table inside a list item is measured from the item's content column.
  assert.equal(await gate(`1. Evidence\n\n    | AC | Status | Evidence |\n    | --- | --- | --- |\n    ${rows.replace("\n", "\n    ")}`), true);
  // A backtick line whose info string has a backtick does not open a fence.
  assert.equal(await gate(`\`\`\`not\`a fence\n| AC | Status | Evidence |\n| --- | --- | --- |\n${rows}`), true);
});

test("Closes ignores AC items an Issue shows only inside code", async () => {
  const fixture = gateFixture();
  const issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-10-01T00:00:00Z",
    body: [
      "- [ ] AC-1：real",
      "",
      "```markdown",
      "- [ ] AC-7：example in a backtick fence",
      "```",
      "",
      "~~~",
      "- [ ] **AC-8:** example in a tilde fence",
      "```",
      "- [ ] AC-9: a backtick line does not close a tilde fence",
      "~~~",
      "",
      "  ````",
      "  - [ ] AC-10: a shorter line does not close a longer fence",
      "   ```",
      "   ````",
      "",
      "Example:",
      "",
      "    - [ ] AC-11: indented code",
      "",
      "<details>",
      "- [ ] AC-13: raw HTML block",
      "</details>",
      "",
      "- [ ] AC-2: real, with a fence in the item",
      "  ```",
      "  - [ ] AC-12: fenced inside the item",
      "  ```",
    ].join("\n"),
  };
  const request = fixture.request;
  fixture.request = async (apiPath, options) =>
    apiPath === "/repos/example/repo/issues/42" ? structuredClone(issue) : request(apiPath, options);
  const gate = async (body) => {
    fixture.pr.body = body;
    return runGate({ ...fixture, mode: "issue" });
  };
  const missing = await gate("Closes #42");
  assert.equal(missing.ok, false);
  assert.match(missing.description, /to pass: AC-1, AC-2 are not pass/);
  assert.equal(
    (await gate("Closes #42\n\n| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-1 | pass | x |\n| AC-2 | pass | x |")).ok,
    true,
  );
});

test("Closes reads an Issue's AC items with or without bold ids", async () => {
  const fixture = gateFixture();
  const issue = {
    number: 42,
    state: "open",
    labels: [],
    created_at: "2026-10-01T00:00:00Z",
    body: [
      "- [ ] AC-1：未加粗、未勾选",
      "- [x] AC-2: 未加粗、已勾选",
      "- [ ] **AC-3**：（现场）加粗在冒号前的现场 AC",
      "- [ ] AC-4：（现场）未加粗的现场 AC",
    ].join("\n"),
  };
  const request = fixture.request;
  fixture.request = async (apiPath, options) =>
    apiPath === "/repos/example/repo/issues/42" ? structuredClone(issue) : request(apiPath, options);
  const gate = async (body) => {
    fixture.pr.body = body;
    return runGate({ ...fixture, mode: "issue" });
  };
  const missing = await gate("Closes #42");
  assert.equal(missing.ok, false);
  assert.match(missing.description, /AC-1 is not pass/);
  assert.doesNotMatch(missing.description, /AC-2|AC-3|AC-4/);
  assert.equal(
    (await gate("Closes #42\n\n| AC | Status | Evidence |\n| --- | --- | --- |\n| AC-1 | pass | test |")).ok,
    true,
  );
});

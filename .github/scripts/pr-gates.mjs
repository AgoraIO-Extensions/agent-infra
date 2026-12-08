import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const PRIMARY_ISSUE_KEYWORD = /^\s*(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)|refs)\s+#(\d+)\b/gim;
const PROVENANCE_BLOCK = /<!--\s*agent-provenance:start\s*-->\s*([\s\S]*?)\s*<!--\s*agent-provenance:end\s*-->/g;
const CLAIM_BLOCK = /<!--\s*agent-claim:start\s*-->\s*([\s\S]*?)\s*<!--\s*agent-claim:end\s*-->/g;
const CLAIM_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function labelNames(labels = []) {
  return labels
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((label) => typeof label === "string");
}

function parseKeyValueBlock(body, pattern) {
  const blocks = [...String(body ?? "").matchAll(pattern)];
  if (blocks.length !== 1) return null;
  const values = {};
  for (const line of blocks[0][1].split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z-]*):\s*([^\r\n]+?)\s*$/.exec(line);
    if (match) {
      if (match[1] in values) return null;
      values[match[1]] = match[2];
    }
  }
  return values;
}

export function extractAgentSessionId(body) {
  const values = parseKeyValueBlock(body, PROVENANCE_BLOCK);
  const session = values?.["Agent-Session-ID"];
  return typeof session === "string" && session.length > 0 ? session : null;
}

function authorizedClaimAuthor(issue, comment) {
  if (CLAIM_ASSOCIATIONS.has(comment?.author_association)) return true;
  const author = issue?.user;
  const commenter = comment?.user;
  // API-owned immutable IDs survive the installation token's private-membership filtering.
  return author?.type === "User" && commenter?.type === "User" &&
    Number.isSafeInteger(author.id) && author.id > 0 &&
    Number.isSafeInteger(commenter.id) && commenter.id === author.id;
}

function parseClaimComment(comment, issue) {
  if (
    !comment ||
    !authorizedClaimAuthor(issue, comment) ||
    comment.updated_at !== comment.created_at
  ) return null;
  const values = parseKeyValueBlock(comment.body, CLAIM_BLOCK);
  if (
    !values ||
    Object.keys(values).sort().join(",") !== "Claimed-By-Session,Handoff-From"
  ) return null;
  const claimed = values?.["Claimed-By-Session"];
  const from = values?.["Handoff-From"];
  if (!claimed || !from) return null;
  return { claimed, from };
}

export function resolveIssueClaimDiagnostics(issue, comments = []) {
  let current = extractAgentSessionId(issue?.body);
  const ignored = {};
  const count = (reason) => { ignored[reason] = (ignored[reason] ?? 0) + 1; };
  const ordered = [...comments].sort((a, b) => Date.parse(a.created_at ?? "") - Date.parse(b.created_at ?? ""));
  for (const comment of ordered) {
    if (typeof comment?.body !== "string" || !comment.body.includes("agent-claim:")) continue;
    if (!authorizedClaimAuthor(issue, comment)) {
      const association = ["CONTRIBUTOR", "NONE", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"].includes(comment.author_association)
        ? comment.author_association : "OTHER";
      count(`association=${association}`);
      continue;
    }
    if (comment.updated_at !== comment.created_at) { count("edited"); continue; }
    const claim = parseClaimComment(comment, issue);
    if (!claim) { count("format"); continue; }
    if (claim.from !== (current ?? "none")) { count("handoff_from"); continue; }
    current = claim.claimed;
  }
  return { current, ignored };
}

export function resolveIssueClaim(issue, comments = []) {
  return resolveIssueClaimDiagnostics(issue, comments).current;
}

function diagnosticSummary(ignored) {
  return Object.entries(ignored).sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${reason}:${count}`).join(",") || "none";
}

export function extractPrimaryIssueNumbers(body = "") {
  const withoutFences = body.replace(/```[\s\S]*?```/g, "");
  return [...withoutFences.matchAll(PRIMARY_ISSUE_KEYWORD)].map((match) => Number(match[1]));
}

function withoutFencesAndComments(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

// The lines of a Markdown text outside fenced code blocks (``` or ~~~, of any
// length) and HTML comments.
function proseLines(text) {
  const lines = [];
  let fence = null;
  for (const line of String(text ?? "").replace(/<!--[\s\S]*?-->/g, "").split("\n")) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
        line.trim() === marker[1]) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    lines.push(line);
  }
  return lines;
}

// The cells of a GFM table row, with or without the outer pipes.
function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

const DELIMITER_ROW = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const plain = (cell) => cell.replace(/[`*]/g, "").trim().toLowerCase();

// pullRequestAcceptanceStatus() reads AC statuses only from GFM tables whose
// header has an AC column and a Status column; a table row's text elsewhere,
// or an example inside a code block, is not evidence.
function pullRequestAcceptanceStatus(pullRequestBody) {
  const status = new Map();
  const lines = proseLines(pullRequestBody);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (!lines[index].includes("|") || !lines[index + 1].includes("|")) continue;
    if (!DELIMITER_ROW.test(lines[index + 1]) || !/-/.test(lines[index + 1])) continue;
    const header = tableCells(lines[index]).map(plain);
    const acColumn = header.findIndex((cell) => cell === "ac");
    const statusColumn = header.findIndex((cell) => cell === "status" || cell === "状态");
    let row = index + 2;
    for (; row < lines.length && lines[row].includes("|") && lines[row].trim() !== ""; row += 1) {
      if (acColumn < 0 || statusColumn < 0) continue;
      const cells = tableCells(lines[row]);
      const value = plain(cells[statusColumn] ?? "");
      for (const [, id] of String(cells[acColumn] ?? "").matchAll(/\bAC-(\d+)\b/g))
        status.set(Number(id), value);
    }
    index = row - 1;
  }
  return status;
}

// An Issue's AC item, with the id bold (`**AC-1:**`) or not (`AC-1：`).
const ISSUE_AC = /^\s*[-*+] \[([ xX])\] (?:\*\*)?AC-(\d+)\b/;
const FIELD_AC = /^\s*[-*+] \[[ xX]\] (?:\*\*)?AC-\d+(?:\*\*)?\s*[:：]?\s*(?:\*\*)?\s*（现场）/;

export function acceptanceCriteriaNotPassed(issueBody = "", pullRequestBody = "") {
  const status = pullRequestAcceptanceStatus(pullRequestBody);
  const missing = [];
  for (const line of String(issueBody ?? "").split("\n")) {
    const match = ISSUE_AC.exec(line);
    if (!match) continue;
    if (FIELD_AC.test(line)) continue;
    const id = Number(match[2]);
    const passed = status.has(id) ? status.get(id) === "pass" : match[1] !== " ";
    if (!passed) missing.push(`AC-${id}`);
  }
  return missing;
}

// GitHub closes an Issue for a closing keyword anywhere in the body, not only
// at the start of a line.
export function closesPrimaryIssue(body, number) {
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+#${number}\\b`, "i")
    .test(withoutFencesAndComments(body));
}

export function evaluateIssueGate({
  issueNumbers,
  issue,
  pullRequestCreatedAt,
  pullRequestBody,
  pullRequestLabels = [],
  issueComments = [],
}) {
  if (issueNumbers.length !== 1) {
    return {
      ok: false,
      description:
        issueNumbers.length === 0
          ? "PR must contain exactly one Closes #<issue> or Refs #<issue> reference"
          : "PR contains more than one primary Issue",
    };
  }

  const number = issueNumbers[0];
  if (!issue || issue.pull_request || issue.number !== number) {
    return { ok: false, description: `Primary Issue #${number} is invalid` };
  }
  if (labelNames(issue.labels).includes("wontfix")) {
    return { ok: false, description: `Primary Issue #${number} is marked wontfix` };
  }
  if (
    !validAuditTimestamp(issue.created_at) ||
    !validAuditTimestamp(pullRequestCreatedAt) ||
    Date.parse(issue.created_at) >= Date.parse(pullRequestCreatedAt)
  ) {
    return { ok: false, description: `Primary Issue #${number} must predate this PR` };
  }

  if (labelNames(pullRequestLabels).some((label) => label.startsWith("agent:"))) {
    const pullSession = extractAgentSessionId(pullRequestBody);
    const { current: issueSession, ignored } = resolveIssueClaimDiagnostics(issue, issueComments);
    const counts = `; ignored claims ${diagnosticSummary(ignored)}`;
    if (!pullSession || !issueSession) {
      return {
        ok: false,
        description:
          `Agent PR claim is incomplete (missing ${!pullSession ? "PR Agent-Session-ID" : "Issue claim"}); add a valid provenance or handoff before retrying the gate${counts}`,
      };
    }
    if (pullSession !== issueSession) {
      return {
        ok: false,
        description:
          `Agent PR session does not match Issue #${number} claim (PR session ${pullSession ?? "none"}, Issue claim ${issueSession ?? "none"}); add a valid handoff comment with Handoff-From to transfer the claim${counts}`,
      };
    }
  }
  if (closesPrimaryIssue(pullRequestBody, number)) {
    const missing = acceptanceCriteriaNotPassed(issue.body, pullRequestBody);
    if (missing.length > 0) {
      return {
        ok: false,
        description:
          `Closes #${number} needs every non-field AC to pass: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not pass in the PR acceptance table nor ticked in the Issue; add the evidence and mark it pass, or use Refs #${number}`,
      };
    }
  }
  return { ok: true, description: `Primary Issue #${number} exists` };
}

function validAuditTimestamp(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function githubRequest(apiPath, { tokenEnvironment = "GITHUB_TOKEN", allowNotFound = false, ...options } = {}) {
  const response = await fetch(`https://api.github.com${apiPath}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${requiredEnvironment(tokenEnvironment)}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...options.headers,
    },
  });
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub API ${options.method ?? "GET"}: ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function readIssueComments(repository, issueNumber, request) {
  const comments = [];
  for (let page = 1; ; page += 1) {
    const batch = await request(
      `/repos/${repository}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch)) throw new Error("GitHub comments API returned an invalid response");
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}

export async function runGate({ mode, repository, event, request = githubRequest }) {
  if (mode !== "issue") throw new Error("Expected issue gate");
  const number = event.pull_request?.number;
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("PR event is required");
  const pullPath = `/repos/${repository}/pulls/${number}`;
  const pr = await request(pullPath);
  if (!/^[0-9a-f]{40}$/.test(pr.head?.sha ?? "") || pr.head.sha !== event.pull_request.head?.sha) {
    return { ok: false, description: "PR head changed; rerun the current PR checks" };
  }
  const issueNumbers = extractPrimaryIssueNumbers(pr.body ?? "");
  const issue = issueNumbers.length === 1
    ? await request(`/repos/${repository}/issues/${issueNumbers[0]}`, { allowNotFound: true })
    : null;
  const comments =
    issue && labelNames(pr.labels).some((label) => label.startsWith("agent:"))
      ? await readIssueComments(repository, issueNumbers[0], request)
      : [];
  return evaluateIssueGate({
    issueNumbers,
    issue,
    pullRequestCreatedAt: pr.created_at,
    pullRequestBody: pr.body,
    pullRequestLabels: pr.labels,
    issueComments: comments,
  });
}

async function main() {
  if (requiredEnvironment("GITHUB_EVENT_NAME") !== "pull_request_target") {
    throw new Error("Only PR events are supported");
  }
  const event = JSON.parse(await fs.readFile(requiredEnvironment("GITHUB_EVENT_PATH"), "utf8"));
  const result = await runGate({ mode: process.argv[2], repository: requiredEnvironment("GITHUB_REPOSITORY"), event });
  console.log(result.description);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

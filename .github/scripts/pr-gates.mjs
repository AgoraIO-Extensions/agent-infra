import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const PRIMARY_ISSUE_KEYWORD = /^\s*(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)|refs)\s+#(\d+)\b/gim;
const PROVENANCE_BLOCK = /<!--\s*agent-provenance:start\s*-->\s*([\s\S]*?)\s*<!--\s*agent-provenance:end\s*-->/g;
const CLAIM_BLOCK = /<!--\s*agent-claim:start\s*-->\s*([\s\S]*?)\s*<!--\s*agent-claim:end\s*-->/g;
const REVIEW_BLOCK = /(?:^|\n)[ \t]*<!--\s*agent-review:start\s*-->[ \t]*\r?\n([^\r\n]+\r?\n[^\r\n]+)\r?\n[ \t]*<!--\s*agent-review:end\s*-->\s*$/g;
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

// Ordinary discussion has no verdict. An attempted but broken footer is ambiguous.
export function parseReviewBlock(body) {
  const markers = String(body ?? "").match(/<!--\s*agent-review\b/gi);
  if (!markers) return null;
  const values = parseKeyValueBlock(body, REVIEW_BLOCK);
  if (
    markers.length !== 2 ||
    !["BLOCK", "PASS"].includes(values?.Verdict) ||
    !/^[0-9a-f]{40}$/.test(values?.Head ?? "")
  ) throw new Error("invalid-review-block");
  return { verdict: values.Verdict, head: values.Head };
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

// The two values of a comment's one well-formed claim block, or null.
export function parseClaimBlock(body) {
  const values = parseKeyValueBlock(body, CLAIM_BLOCK);
  if (
    !values ||
    Object.keys(values).sort().join(",") !== "Claimed-By-Session,Handoff-From"
  ) return null;
  const claimed = values["Claimed-By-Session"];
  const from = values["Handoff-From"];
  if (!claimed || !from) return null;
  return { claimed, from };
}

function parseClaimComment(comment, issue) {
  if (
    !comment ||
    !authorizedClaimAuthor(issue, comment) ||
    comment.updated_at !== comment.created_at
  ) return null;
  return parseClaimBlock(comment.body);
}

export function resolveIssueClaimDiagnostics(issue, comments = []) {
  let current = extractAgentSessionId(issue?.body);
  // When the current claim took effect: the Issue's creation for its
  // provenance, or the handoff comment that made it.
  let claimedAt = current ? issue?.created_at ?? null : null;
  let claimPeriod = claimedAt ? `provenance:${claimedAt}` : null;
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
    claimedAt = comment.created_at ?? null;
    const commentId = comment.node_id ?? comment.id;
    claimPeriod = claimedAt && commentId ? `handoff:${commentId}:${claimedAt}` : null;
  }
  return { current, claimedAt, claimPeriod, ignored };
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

const FENCE_OPENING = /^(`{3,}|~{3,})(.*)$/;
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?= |$)/;
// A block quote, ATX heading or thematic break.
const OTHER_BLOCK = /^(?:>|#{1,6}(?: |$)|([-*_])(?: *\1){2,} *$)/;
const BLANK = /^\s*$/;
// The CommonMark HTML block kinds: how one starts and the line that ends it.
// The last kind cannot interrupt a paragraph.
const HTML_BLOCKS = [
  [/^<(?:pre|script|style|textarea)(?:[\s>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Za-z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i, BLANK],
  [/^(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/, BLANK],
];

function htmlBlockEnd(content, inParagraph) {
  const kind = HTML_BLOCKS.findIndex(([start]) => start.test(content));
  if (kind < 0 || (inParagraph && kind === HTML_BLOCKS.length - 1)) return null;
  return HTML_BLOCKS[kind][1];
}

function expandTabs(line) {
  let expanded = "";
  for (const char of line) expanded += char === "\t" ? " ".repeat(4 - (expanded.length % 4)) : char;
  return expanded;
}

function fenceOpening(content) {
  const match = FENCE_OPENING.exec(content);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return null;
  return { char: match[1][0], length: match[1].length };
}

// The cells of a GFM table row, with or without the outer pipes.
function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

// markdownBlocks() follows the CommonMark/GFM block structure of an Issue or PR
// body far enough to return the first line of each list item and each GFM
// table as GitHub renders them. Fenced and indented code, HTML blocks (comments
// included) and lazy continuation lines hold neither and end any table before
// them; a table needs a delimiter row with as many cells as its header and
// keeps every following line as a row until a blank line or another block.
// List items are followed only to measure indentation from their content
// column; block quotes are not followed into.
function markdownBlocks(text) {
  const items = [];
  const tables = [];
  const containers = []; // content column of each open list item
  let fence = null;
  let html = null; // the line that ends the open HTML block
  let paragraph = null; // { header }: the line a delimiter row would make a table header, or null
  let quoted = false; // the open paragraph is in a block quote, so unquoted lines continue it lazily
  let table = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = expandTabs(raw);
    const content = line.trimStart();
    const indent = line.length - content.length;
    if (html) {
      if (html.test(line)) html = null;
      continue;
    }
    if (fence) {
      if (content === "" || indent >= fence.base) {
        const closing = /^(`+|~+) *$/.exec(content);
        if (indent - fence.base <= 3 && closing && closing[1][0] === fence.char &&
          closing[1].length >= fence.length) fence = null;
        continue;
      }
      fence = null; // the list item holding the fence ends here
    }
    if (content === "") {
      paragraph = table = null;
      quoted = false;
      continue;
    }
    let open = containers.length;
    while (open > 0 && indent < containers[open - 1]) open -= 1;
    const base = open > 0 ? containers[open - 1] : 0;
    const relative = indent - base;
    const startsBlock = relative < 4 && (htmlBlockEnd(content, paragraph !== null) !== null ||
      fenceOpening(content) !== null || LIST_MARKER.test(content) || OTHER_BLOCK.test(content));
    if (open < containers.length) {
      if (paragraph && !startsBlock) {
        paragraph.header = null;
        continue;
      }
      containers.length = open;
      paragraph = table = null;
      quoted = false;
    }
    if (relative >= 4) {
      if (paragraph && !quoted) paragraph.header = content;
      else if (!paragraph) table = null; // indented code
      continue;
    }
    const end = htmlBlockEnd(content, paragraph !== null);
    if (end) {
      if (!end.test(content)) html = end;
      paragraph = table = null;
      quoted = false;
      continue;
    }
    const opening = fenceOpening(content);
    if (opening) {
      fence = { ...opening, base };
      paragraph = table = null;
      quoted = false;
      continue;
    }
    if (OTHER_BLOCK.test(content)) {
      quoted = content.startsWith(">") && content.slice(1).trim() !== "";
      paragraph = quoted ? { header: null } : null;
      table = null;
      continue;
    }
    const marker = LIST_MARKER.exec(content);
    if (marker) {
      items.push(raw);
      const after = content.slice(marker[0].length);
      const inner = after.trimStart();
      const spaces = after.length - inner.length;
      containers.push(indent + marker[0].length + (inner === "" || spaces > 4 ? 1 : spaces));
      const nested = spaces <= 4 ? fenceOpening(inner) : null;
      if (nested) fence = { ...nested, base: containers.at(-1) };
      paragraph = !nested && inner !== "" && spaces <= 4 ? { header: inner } : null;
      table = null;
      quoted = false;
      continue;
    }
    if (table) {
      table.rows.push(tableCells(content));
      continue;
    }
    if (quoted) continue;
    if (paragraph && /^(?:=+|-+) *$/.test(content)) {
      paragraph = null; // a setext heading underline
      continue;
    }
    if (paragraph?.header != null) {
      const header = tableCells(paragraph.header);
      const delimiter = tableCells(content);
      if (delimiter.length === header.length && delimiter.every((cell) => /^:?-+:?$/.test(cell))) {
        table = { header, rows: [] };
        tables.push(table);
        paragraph = null;
        continue;
      }
    }
    paragraph = { header: content };
  }
  return { items, tables };
}

const plain = (cell) => cell.replace(/<!--[\s\S]*?-->/g, "").replace(/[`*]/g, "").trim().toLowerCase();

// pullRequestAcceptanceStatus() reads AC statuses only from GFM tables whose
// header has an AC column and a Status column; a table row's text elsewhere,
// or an example inside a code block, is not evidence.
function pullRequestAcceptanceStatus(pullRequestBody) {
  const status = new Map();
  for (const { header, rows } of markdownBlocks(pullRequestBody).tables) {
    const columns = header.map(plain);
    const acColumn = columns.indexOf("ac");
    const statusColumn = columns.findIndex((cell) => cell === "status" || cell === "状态");
    if (acColumn < 0 || statusColumn < 0) continue;
    for (const cells of rows) {
      const value = plain(cells[statusColumn] ?? "");
      for (const [, id] of plain(cells[acColumn] ?? "").matchAll(/\bac-(\d+)\b/g)) status.set(Number(id), value);
    }
  }
  return status;
}

// An Issue's AC item, with the id bold (`**AC-1:**`) or not (`AC-1：`).
const ISSUE_AC = /^\s*[-*+] \[([ xX])\] (?:\*\*)?AC-(\d+)\b/;
const FIELD_AC = /^\s*[-*+] \[[ xX]\] (?:\*\*)?AC-\d+(?:\*\*)?\s*[:：]?\s*(?:\*\*)?\s*（现场）/;

// Closes is allowed when every AC item the Issue body renders is either marked
// `pass` in the PR body's acceptance table or, without a row there, already
// ticked in the Issue by an earlier delivery. Field ACs (`**AC-N:** （现场）…`)
// are verified after the Issue closes, so they do not hold Closes back.
export function acceptanceCriteriaNotPassed(issueBody = "", pullRequestBody = "") {
  const status = pullRequestAcceptanceStatus(pullRequestBody);
  const missing = [];
  for (const line of markdownBlocks(issueBody).items) {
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

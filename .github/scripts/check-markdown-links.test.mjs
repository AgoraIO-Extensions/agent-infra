import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-markdown-links.mjs", import.meta.url));

async function fixture(t, mode = "alive", links = ["#对话结果文件预览"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "markdown-links-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  for (const directory of [".github/nested", "docs/nested", "checker"]) {
    await mkdir(join(root, directory), { recursive: true });
  }
  const heading = "# 对话结果文件预览\n";
  const linkPrefix = "[preview](#对";
  const text = heading + "a".repeat(65535 - Buffer.byteLength(heading + linkPrefix))
    + linkPrefix + "话结果文件预览)\n";
  const bytes = Buffer.from(text);
  assert.match(bytes.subarray(0, 65536).toString() + bytes.subarray(65536).toString(), /\uFFFD/);
  for (const file of ["README.md", "AGENTS.md", ".github/nested/check.md", "docs/nested/check.md"]) {
    await writeFile(join(root, file), text);
  }
  await writeFile(join(root, "docs/nested/ignored.txt"), "not Markdown");
  await writeFile(join(root, ".markdown-link-check.json"), JSON.stringify({ ignorePatterns: [{ pattern: "^https?://" }] }));
  const cli = join(root, "checker/markdown-link-check");
  await writeFile(cli, "");
  await writeFile(join(root, "checker/index.js"), `
const fs = require('node:fs');
module.exports = (markdown, options, callback) => {
  fs.appendFileSync('calls.jsonl', JSON.stringify({ markdown, options }) + '\\n');
  if (${JSON.stringify(mode)} === 'error') return callback(new Error('checker failure'));
  callback(null, ${JSON.stringify(links)}.map((link) => ({ status: ${JSON.stringify(mode)}, link })));
};
`);
  return { root, cli, text };
}

test("preserves UTF-8 across 64KiB and keeps every file's relative base/config", async (t) => {
  const { root, cli, text } = await fixture(t);
  const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Checked 4 Markdown files, 4 links/);
  const calls = (await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(({ options }) => fileURLToPath(options.baseUrl)), [
    join(root, ".github/nested"), root, root, join(root, "docs/nested"),
  ]);
  for (const call of calls) {
    assert.equal(call.markdown, text);
    assert.equal(fileURLToPath(call.options.projectBaseUrl), root);
    assert.deepEqual(call.options.ignorePatterns, [{ pattern: "^https?://" }]);
  }
});

for (const mode of ["dead", "error"]) {
  test(`fails closed on ${mode} results without dropping later files`, async (t) => {
    const { root, cli } = await fixture(t, mode, ["./missing.md"]);
    const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /README\.md:/);
    assert.match(run.stderr, /docs\/nested\/check\.md:/);
    assert.equal((await readFile(join(root, "calls.jsonl"), "utf8")).trim().split("\n").length, 4);
  });
}

test("rejects stale and fenced sections of existing Markdown files", async (t) => {
  const links = [
    "./sections.md#116-skill-hub-版本绑定与-worker-装配",
    "./sections.md#31-测试策略与验证证据",
    "./sections.md#fenced-heading",
  ];
  const { root, cli } = await fixture(t, "alive", []);
  await writeFile(join(root, "docs/nested/sections.md"), [
    "## 11.6 Skill Hub、版本绑定与 Worker 装配",
    "",
    "~~~markdown",
    "# Fenced heading",
    "~~~",
    "",
  ].join("\n"));
  await writeFile(join(root, "checker/index.js"), `
module.exports = (markdown, _options, callback) => callback(null,
  markdown.includes('source document') ? ${JSON.stringify(links)}.map((link) => ({ status: 'alive', link })) : []);
`);
  await writeFile(join(root, "docs/nested/check.md"), "# source document\n");
  const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 1);
  for (const link of links) {
    assert.ok(run.stderr.includes(`docs/nested/check.md: missing section ${link}`), run.stderr);
  }
});

test("accepts GitHub heading slugs, same-page sections, and explicit anchors", async (t) => {
  const links = [
    "./target%20file.md#116-skill-hub%E7%89%88%E6%9C%AC%E7%BB%91%E5%AE%9A%E4%B8%8E-worker-%E8%A3%85%E9%85%8D",
    "../nested/target%20file.md#固定-extraroot-与-hub-agentsskills-共存",
    "./target%20file.md#repeated-1",
    "./target%20file.md#manual",
  ];
  const { root, cli } = await fixture(t, "alive", []);
  await writeFile(join(root, "docs/nested/target file.md"), [
    "# Target",
    "",
    "## 11.6 Skill Hub、版本绑定与 Worker 装配",
    "",
    "## 固定 `extraRoot` 与 Hub `.agents/skills` 共存",
    "",
    "## Repeated",
    "",
    "## Repeated",
    "",
    '<a name="manual"></a>',
    "",
  ].join("\n"));
  await writeFile(join(root, "docs/nested/check.md"), "# source document\n\n## Same page `a/b`\n");
  await writeFile(join(root, "checker/index.js"), `
module.exports = (markdown, _options, callback) => callback(null,
  markdown.includes('source document')
    ? [...${JSON.stringify(links)}.map((link) => ({ status: 'alive', link })), { status: 'dead', link: '#same-page-ab' }]
    : []);
`);
  const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});

test("checks new nested guides without traversing excluded folders or symlinks", async (t) => {
  const { root, cli, text } = await fixture(t);
  const files = [
    ".agents/skills/deliver/references/steps.md",
    "CODING_STANDARDS.md",
    "CONTEXT.md",
    "GLOSSARY.md",
    "deploy/nested/README.md",
  ];
  const skipped = [
    "archive/README.md",
    "research/README.md",
    "docs/node_modules/README.md",
    "deploy/.worktrees/other/docs/README.md",
  ];
  for (const file of [...files, ...skipped]) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
  }
  await symlink(join(root, "archive/README.md"), join(root, "docs/symlink.md"));
  const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Checked 9 Markdown files, 9 links/);
});

test("reports a readable fragment and the original checker target", async (t) => {
  const encoded = "./sections.md#%E6%97%A7%E7%AB%A0%E8%8A%82";
  const malformed = "./sections.md#bad%ZZ";
  const { root, cli } = await fixture(t, "alive", [encoded, malformed]);
  await writeFile(join(root, "sections.md"), "# 现有章节\n");
  await writeFile(join(root, "docs/nested/sections.md"), "# 现有章节\n");
  await writeFile(join(root, ".github/nested/sections.md"), "# 现有章节\n");
  const run = spawnSync(process.execPath, [script, cli], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /README\.md: missing section .*旧章节/);
  assert.ok(run.stderr.includes(encoded), run.stderr);
  assert.ok(run.stderr.includes(`README.md: missing section ${malformed}`), run.stderr);
});

test("the installed link checker reports a readable Chinese anchor", {
  skip: !process.env.MARKDOWN_LINK_CHECK_CLI,
}, async (t) => {
  const { root } = await fixture(t);
  const source = "docs/nested/check.md";
  await writeFile(join(root, "docs/nested/sections.md"), "# 现有章节\n");
  await writeFile(join(root, source), [
    "# Source",
    "",
    "[Existing][working] and [Stale][broken].",
    "",
    "[working]: ./sections.md#现有章节",
    "[broken]: ./sections.md#旧章节",
    "",
  ].join("\n"));
  const run = spawnSync(process.execPath, [script, process.env.MARKDOWN_LINK_CHECK_CLI], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /docs\/nested\/check\.md: missing section \.\/sections\.md#%E6%97%A7%E7%AB%A0%E8%8A%82 \(anchor "旧章节"\)/u);
  assert.equal(run.stderr.trim().split("\n").length, 1, run.stderr);
});

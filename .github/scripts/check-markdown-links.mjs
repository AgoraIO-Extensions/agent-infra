import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import GithubSlugger from "github-slugger";
import { marked } from "marked";
import { parseFragment } from "parse5";
import { isCheckedMarkdown, repositoryMarkdownFiles } from "../../scripts/markdown-files.mjs";

const checkerCli = process.argv[2];
if (!checkerCli) throw new Error("Pass the installed markdown-link-check CLI path");
const check = createRequire(await realpath(checkerCli))("./index.js");
const config = JSON.parse(await readFile(".markdown-link-check.json", "utf8"));

function headingText(node) {
  if (node.nodeName === "#text") return node.value;
  return (node.childNodes ?? []).map(headingText).join("");
}

function documentAnchors(markdown) {
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  const tree = parseFragment(marked.parse(body));
  const anchors = new Set();
  const slugger = new GithubSlugger();
  function visit(node) {
    if (/^h[1-6]$/.test(node.tagName)) {
      anchors.add(slugger.slug(headingText(node).trim()));
    }
    for (const { name, value } of node.attrs ?? []) {
      if (name === "id" || (name === "name" && node.tagName === "a")) anchors.add(value);
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(tree);
  return anchors;
}

const markdownFiles = new Set(repositoryMarkdownFiles());
const files = [...markdownFiles].filter(isCheckedMarkdown);
const anchorsByFile = new Map();

async function sectionExists(file, link) {
  if (!link.includes("#")) return;
  let target;
  let hash;
  try {
    const url = new URL(link, pathToFileURL(resolve(file)));
    if (url.protocol !== "file:") return;
    target = relative(process.cwd(), fileURLToPath(url));
    hash = url.hash.slice(1);
  } catch {
    return;
  }
  if (!markdownFiles.has(target)) return;
  if (!hash) return { exists: true, fragment: "" };
  try {
    hash = decodeURIComponent(hash);
  } catch {
    return { exists: false, fragment: hash };
  }
  if (!anchorsByFile.has(target)) {
    anchorsByFile.set(target, documentAnchors(await readFile(target, "utf8")));
  }
  return { exists: anchorsByFile.get(target).has(hash), fragment: hash };
}

let links = 0;
for (const file of files) {
  // 完整解码避免 CLI 在 64KiB Buffer 边界拆开中文字符（#3310）。
  const markdown = await readFile(file, "utf8");
  try {
    const results = await new Promise((accept, reject) => check(markdown, {
      ...config,
      baseUrl: pathToFileURL(dirname(resolve(file))).href,
      projectBaseUrl: pathToFileURL(process.cwd()).href,
    }, (error, results) => error ? reject(error) : accept(results)));
    links += results.length;
    for (const { status, link } of results) {
      if (status === "ignored") continue;
      // 复用路径 checker 提取的目标；Markdown 章节按 GitHub 的 slug 单独判断。
      const section = status === "error" ? undefined : await sectionExists(file, link);
      if (section?.exists || (section === undefined && status !== "dead" && status !== "error")) continue;
      if (section) {
        const originalFragment = link.slice(link.indexOf("#") + 1);
        const readable = originalFragment === section.fragment
          ? ""
          : ` (anchor ${JSON.stringify(section.fragment)})`;
        console.error(`${file}: missing section ${link}${readable}`);
      } else {
        console.error(`${file}: ${status} ${link}`);
      }
      process.exitCode = 1;
    }
  } catch {
    console.error(`${file}: link checker failed`);
    process.exitCode = 1;
  }
}
console.log(`Checked ${files.length} Markdown files, ${links} links.`);

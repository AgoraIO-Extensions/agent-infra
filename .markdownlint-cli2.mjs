import { isCheckedMarkdown, repositoryMarkdownFiles } from "./scripts/markdown-files.mjs";

export default {
  config: { MD013: false },
  globs: repositoryMarkdownFiles().filter(isCheckedMarkdown).map((file) => `:${file}`),
};

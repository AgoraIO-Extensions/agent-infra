# 开发 Harness

开发 worktree 的 source 必须是本次运行前刚刚回读的 `origin/main` exact commit。仓库内的
`dev-preflight` 是开发 source provenance 和验证计划的唯一入口；通用 skill 只能作为说明，不能
覆盖本仓库的门禁。

## 创建 worktree

```bash
node scripts/dev-preflight.mjs worktree /absolute/path/to/worktree fix/3472-example
```

命令会按顺序 fetch `origin/main`、捕获 immutable SHA、从该 SHA 创建 branch/worktree，并回读
worktree `HEAD`。任一步失败都不能进入实现阶段。命令输出的 JSON 是本次开发的 provenance
receipt，应和 Issue、branch、PR 一起保存；它不包含凭证或工作区正文。

原生 worktree 工具创建后，必须立即执行：

```bash
node scripts/dev-preflight.mjs verify /absolute/path/to/worktree <source-sha>
```

没有这个回读结果，不能声称 worktree 基于最新 main。

## 验证计划

```bash
node scripts/dev-preflight.mjs plan
```

输出包含 `sourceSha`、`required` 和 `skipped`。`skipped` 每项必须带 reason；跳过不是通过，
receipt 只表示选择结果。命令复用仓库已有检查，不删除安全、类型、测试、构建或部署门禁。

## Secret 扫描

- 本地提交前（可选、推荐）：执行 `git config core.hooksPath .githooks` 为当前 clone 启用
  `.githooks/pre-commit`。hook 在检测到 `gitleaks` 时扫描 staged 变更；未安装时给出提示并以 CI 为准。
- CI：`.github/workflows/secret-scan.yml` 使用 `.gitleaks.toml`，PR 扫描 `base..head`，main push
  扫描 `before..after`；gitleaks 版本和 sha256 固定在工作流内。
- `.gitleaks.toml` 只 allowlist 已审计的合成测试夹具和历史误报；真实凭证不得加入 allowlist，
  必须先轮换、再从历史中移除。
- `.scratch/`、`.tmp-*` 和根目录 `status.md` 已被 `.gitignore` 忽略；不要把机器状态、会话日志或
  个人路径加入提交。
- GitHub 原生 secret scanning + push protection 仍是 provider 已知格式凭证的第一道门禁；本地和
  CI 扫描覆盖仓库配置与自定义规则，不替代原生门禁。

## 适用性

本仓库的本地开发由人发起的主会话驱动，可派出 `.codex/agents/` 定义的四个 Codex Agent，规则见
[AGENTS.md](../../AGENTS.md#codex-agents)。外部要求后台 implementer/merger subagent、无人值守修复或
自动合并的通用 skill 仍不适用，除非负责人另行确认并更新本仓库 workflow Spec。

## Codex hooks

Codex 只从受信任的主仓库根目录加载项目级 `.codex/hooks.json`，不读取 worktree 中的副本（2026-12-02
在 Codex Desktop 内置 `codex-cli 0.171.0-alpha.13.2` 上实测），因此仓库的 hook 入口登记在用户级
`$CODEX_HOME/hooks.json`，指向一个保持在最新 main 的 checkout：

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": ".*", "hooks": [{ "type": "command", "timeout": 30,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }],
    "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "timeout": 90,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }]
  }
}
```

登记后在 Codex 中用 `/hooks` 确认一次。入口只处理 origin 为本仓库的 checkout，内部出错时放行：

- `PreToolUse`：执行 [`guard.mjs`](../../scripts/dev-agents/guard.mjs) 的规则。`gh pr create` 前会 fetch main，
  检查冲突与落后提交数，并按 Issue Gate 的同一套规则检查 `--body-file` 正文。写 `Closes #N` 时，主 Issue
  的每条 AC 都要在正文验收表中标为 `pass`；表中没有的 AC 须已在 Issue 中勾选。
- `SessionStart`：输出本会话的任务卡；启动时，干净的 detached checkout 会快进到最新 main。

清理用 `node scripts/dev-agents/cleanup.mjs [--kubeconfig <文件>]`：它扫描 worktree、本地分支与对应 PR 的状态，以及集群中的
namespace 和 PVC，默认只输出清单。`--apply` 只删除没有未提交改动、3 天内没有切换或提交、对应 PR 已合入（或提交已在
main 中的 detached checkout）的 worktree，已合入 PR 且提交一致的本地分支，以及目录已不存在的 worktree 记录；
namespace 与 PVC 只列出，删除需要人确认，生产与预览 namespace 不会出现在清单中。

本地状态（进度、Issue 负责关系、卡点记录）用 `node scripts/dev-agents/state.mjs --help` 查看用法，目录默认
`~/.local/state/dev-agents/agent-infra`，只写脱敏内容。

PR Gate 的跳过理由见该 PR 的 GitHub Actions Summary。复现性质测试时，在对应提交使用
`PROPERTY_SEED=<seed> node scripts/gate-properties.mjs full`。也可以用 `node tests/properties/run.mjs <样本文件>` 回放失败输入。
用 `node deploy/release/queue-status.mjs <Actions运行编号>` 回读目标队列和候选；用 `--target <production|p1>` 查看目标为何没有推进：在跑与排队的写入、最近一次失败的 job、步骤和错误码、镜像同步状态，以及上次成功部署后合入的 PR。发布门禁见
[工作流 Spec §10](../architecture/SPEC-ai-native-development-workflow.md)。

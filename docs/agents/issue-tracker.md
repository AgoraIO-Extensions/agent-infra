# Issue Tracker: GitHub

本仓库的 Issues 与 specs 使用 GitHub Issues，通过 `gh` CLI 操作。

## Conventions

Issue 认领、交接块和带 `agent:*` PR 的 Gate 约束统一见
[工作流 Spec §5.3](../architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

- 创建：`gh issue create --title "..." --body "..."`
- 读取：`gh issue view <number> --comments`
- 列出：`gh issue list --state open --json number,title,body,labels,comments`
- 评论：`gh issue comment <number> --body "..."`
- 标签：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- 关闭：`gh issue close <number> --comment "..."`

仓库由当前 Git remote 推断。

## Agent provenance

由 Agent 创建的 Issue 和 PR 必须：

- 添加且仅添加一个来源标签：`agent:codex`、`agent:kiro`、`agent:claude` 或 `agent:dsh`。
- 在正文中保留以下机器可读区块：

  ```text
  <!-- agent-provenance:start -->
  Agent: codex
  Agent-Session-ID: <opaque-session-id>
  <!-- agent-provenance:end -->
  ```

`Agent` 必须与 `agent:*` 标签一致。`Agent-Session-ID` 仅用于追踪会话，不得填写
Token、API Key、OAuth Secret 或用户会话正文。使用 `gh issue create` 或 `gh pr create`
时显式传入对应 `--label`，并将该区块放入正文。

## Planning priority labels

- `priority:P0`：M1 后端主链路或 P0 首发真实环境验收的必要前置。
- `priority:P1`：M1 必须完成，但依赖 P0 或属于后续验收门禁。
- `priority:P2`：当前较低优先级的消费者、体验补齐或延后工作。

这些标签只表示当前排序，不表示产品阶段，也不替代 native blockers、PRD、工程 Spec 或人工验收门禁。M1、M2、M3 等阶段使用 GitHub Milestone、独立 Wayfinder map 或 roadmap issue 表达；阶段建立时再单独定义，不为每个阶段创建标签。

## Pull requests as a triage surface

**PRs as a request surface: no.**

GitHub Issue 与 PR 共用编号；遇到裸 `#<number>` 时，先读取 PR，再读取 Issue。

## Skill operations

Skill 要求发布时创建 GitHub Issue；要求读取 ticket 时运行
`gh issue view <number> --comments`。

## Wayfinding operations

- Map：使用 `wayfinder:map` 标签。子项中的[决策票](../../GLOSSARY.md)由 wayfinder 逐个解决，交付票由主会话按 [deliver](../../.agents/skills/deliver/SKILL.md) 推进。
- Child：使用 GitHub sub-issue；不可用时退回 map task list。
- Blocking：GitHub native issue dependencies 是 canonical 表示。
- Frontier：未关闭、没有未关闭 blocker 的子项，另一会话仍在推进的除外；交付票按 [deliver 的 frontier 计算](../../.agents/skills/deliver/SKILL.md#2-计算-frontier)。
- Claim：按[工作流 Spec §5.3](../architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)的 provenance 与交接评论认领，assignee 不表示认领。
- Resolve：评论结论、关闭 child，并把 context pointer 加入 map。

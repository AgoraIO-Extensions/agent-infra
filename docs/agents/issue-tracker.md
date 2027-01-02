# Issue Tracker: GitHub

GitHub Issues 记录范围、决定、依赖与验收条件。产品和工程依据见[仓库规则](../../AGENTS.md#source-of-truth)。

## Conventions

Issue 认领、交接块和带 `agent:*` PR 的 Gate 约束统一见
[工作流 Spec §5.3](../architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

创建交付票时使用 [Implementation Issue 模板](../../.github/ISSUE_TEMPLATE/implementation.md) 和
[工作流 Spec §5.1](../architecture/SPEC-ai-native-development-workflow.md#51-issue-创建与确认)。

在本仓库工作区将 `number` 设为目标 Issue 编号。用 `gh issue view "$number" --comments` 查看正文和讨论，
用 `gh issue list --state open --json number,title,labels` 查看开放列表。核对完整依赖、评论和认领时按 API 逐页读取。

写入须在原授权范围内。评论可用 `gh issue comment "$number" --body-file "$comment_file"`，
标签用 `gh issue edit "$number" --add-label "$label"` 或 `--remove-label "$label"`。
确认满足[关闭条件](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)后才用 `gh issue close "$number" --comment "$result"`。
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
时显式传入对应 `--label`，并将该区块放入正文。PR 创建用 `--body-file`。PR 的 `Agent-Session-ID` 取主 Issue 按 §5.3 验证后的当前认领会话。

## Planning priority labels

- `priority:P0`：M1 后端主链路或 P0 首发真实环境验收的必要前置。
- `priority:P1`：M1 必须完成，但依赖 P0 或属于后续验收门禁。
- `priority:P2`：当前较低优先级的消费者、体验补齐或延后工作。

这些标签只表示当前排序，不表示产品阶段，也不替代 native blockers、PRD、工程 Spec 或人工验收门禁。M1、M2、M3 等阶段使用 GitHub Milestone、独立 Wayfinder map 或 roadmap issue 表达；阶段建立时再单独定义，不为每个阶段创建标签。

## Pull requests as a triage surface

GitHub Issue 与 PR 共用编号。用 `gh api "repos/{owner}/{repo}/issues/$number"` 读取，
有 `pull_request` 字段时按 PR 查找它引用的主 Issue。新需求先进入 Issue，PR 只交付已确认的范围。
PR 正文沿用[模板](../../.github/PULL_REQUEST_TEMPLATE.md)和[工作流 §7.1](../architecture/SPEC-ai-native-development-workflow.md#71-pr-内容)。

## Skill operations

通用技能提到 ticket 时，读取对应的 Issue 和评论。创建、评论或关闭须在本次委托范围内。

## Wayfinding operations

- Map：使用 `wayfinder:map` 标签。子项中的[决策票](../../GLOSSARY.md)由负责聊天协调决定，交付票由原负责聊天按[交付方式](../../AGENTS.md#交付方式)推进。
- Child：读 GitHub sub-issue 的全部分页；正文清单只展示。全部分页读取成功后才能判断无子项。读取失败时保留原状态。
- Blocking：依赖以 GitHub 原生关系的全部分页为准。
- Frontier：未关闭、没有未关闭依赖、已获授权且没有他人跟进的子项。派工前由 Orca 核实在途工作和等待条件。
- Claim：按[工作流 Spec §5.3](../architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)的 provenance 与交接评论认领，assignee 不表示认领。
- Resolve：在对应 Issue 记录决定和证据，按[关闭条件](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)收口。地图保留子项链接。

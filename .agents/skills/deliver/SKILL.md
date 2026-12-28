---
name: deliver
description: "手动推进 GitHub Issue 或地图。用户要求 /deliver #N、处理 #N 或只列计划时使用。按原授权续办，不启用定时任务。"
---

# 手动交付

## 本轮如何继续

先确认用户授权、指定的 Issue、AC、环境和暂停项。`/deliver #N 只列计划` 只读执行第 1、2 步并报告。
续办时从第 1 步回读当前事实，保留原分工、延期和实际等待。旧巡检和 Daily 验收按
[工作流 §6](../../../docs/architecture/SPEC-ai-native-development-workflow.md#6-本地实现与验证)保持停用，不因缺少调度、收到转述或任务空闲而接管工作。

## 1. 身份与入口

在本机用 `printenv CODEX_THREAD_ID` 取 Codex 会话 ID。将 `N` 设为入口编号，读正文、标签、认领评论及全部原生子项。
先读「已定 / 不做」，再核对交付票的[工作流 §5.1 契约](../../../docs/architecture/SPEC-ai-native-development-workflow.md#51-issue-创建与确认)。

```bash
gh issue view "$N" --json state,labels,milestone,body
gh api --paginate "repos/{owner}/{repo}/issues/$N/comments?per_page=100"
gh api --paginate "repos/{owner}/{repo}/issues/$N/sub_issues?per_page=100"
```

有子项就逐层展开地图，正文清单仅供展示。确认零项时按单票判断，有地图标签则报告空地图。
缺页时先补读，保留该分支的在途工作。

## 2. 计算 frontier

- 将 `N` 设为当前票号，逐票读 `gh api --paginate "repos/{owner}/{repo}/issues/$N/dependencies/blocked_by?per_page=100"`、
  关联 PR、检查和 `node scripts/dev-agents/state.mjs blocker list`。记录未完依赖、子项和等待条件。
- 已关闭项记录关闭原因。未关闭的原生依赖和子项先行。没有 AC 的决策票交 wayfinder，子项全部关闭的地图转第 7 步。
  对其余票核对[分诊标签](../../../docs/agents/triage-labels.md)、负责关系和可执行动作。
  `needs-triage` 先补齐契约。保留 `session-owned`、已有人推进和明确暂停的工作，`ready-for-agent` 本身不授权派单。
- 仅将已获授权、依赖满足且有可执行动作的交付票列入 frontier。全仓调度单元的排序与活跃任务避让见
  [#6017「已定 / 不做」](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)指向的「推进哪些 Issue」。
- 地图内先按 milestone 排序，`M1 - …` 先于 `Post-M1 (deferred)`，无 milestone 的最后。
  同一 milestone 内依次排 `priority:P0`、`P1`、`P2`。全仓单元同优先级时也用上述 milestone 顺序。
- 按顺序分批。用子项 Scope 的文件、目录和部署资源核对范围，已有 PR 时加看 `gh pr diff <PR> --name-only`。
  默认将范围不重叠的子项放入同一批，范围不明的单独成批。已明确并行的按[交付方式](../../../AGENTS.md#交付方式)和对应 Issue 的决定执行。
  列明本轮首批、在途 PR、下一步和仍在等待的条件。

## 3. 接手

1. 按[工作流 §5.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)核对 GitHub 有效认领，
   与 `node scripts/dev-agents/state.mjs owner <N>` 比对。不一致时先查明原因，空闲或租约到期本身不授权接管。
2. 只在已获授权且确需交接时，在 Issue 评论写明在途工作、下一步和 §5.3 交接块。
   回读生效后用 `node scripts/dev-agents/state.mjs own <N> --session <ID>` 同步本地负责关系，核实两处一致。
   保留原 PR 作者和等待条件。并行开发不转移整票认领。
3. 派单前确认 GitHub 认领和本地负责关系都指向负责会话。本机 Orca 会话按 [ORCA.md](ORCA.md) 更新工作区，卡片只显示进度。

## 4. 推进

关联任务回原负责聊天，同一角色续原 Worker，新分工派子 Worker。派单前按[交付方式](../../../AGENTS.md#交付方式)
核对两机的会话列表、开发会话上限、角色与模型，保留在途安排。跨 Bot 交接、子工作树和结束处理见
[派工与收尾](ORCA.md#派工与收尾)。角色之间只经 GitHub 的 Issue、PR、评审和运行结果交接。
远程只在自己的 worktree 提交，交回分支、worktree 和完整 SHA，推送和 GitHub 操作在本机完成。

- 开发用 Codex、`dev-<Issue>` 和独立 worktree。按[开发 Harness](../../../docs/agents/development-harness.md#创建-worktree)核对起点，
  按[本地验证](../../../AGENTS.md#本地验证)留存预检结果。送审、提交、在途 PR、返工与恢复均按
  [工作流 §2.1 五项交付规则](../../../docs/architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)执行。
  已有共享等待记录的，由原负责会话按[开发 Harness](../../../docs/agents/development-harness.md#共享-pr-等待)确认处理结果。
- 按 [PR 模板](../../../.github/PULL_REQUEST_TEMPLATE.md) 核对主 Issue、来源、AC 和验证证据，部分交付用 `Refs`。
  认领与[原生门禁](../../../docs/architecture/SPEC-ai-native-development-workflow.md#72-基础-gate)冲突时，保留已验证的提交并交回限制，不借用会话 ID。
- 交付协调把 PR 链接、完整 head、评审范围和合入条件交给「独立评审」Bot。每个 PR 一个独立评审 Worker，
  复审按该 PR 的 Item 交回原负责人。模型冲突时按[交付方式](../../../AGENTS.md#交付方式)改派。
  评审负责人按[工作流 §7.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review)处理讨论，
  按 [§9](../../../docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)核对同一 head 的独立评审结果并合入。
- 上线负责人按授权派 Codex 发布 Worker `release-<tag>`，指定目标与版本。部署问题按
  [#6017「已定 / 不做」](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)处理，需要开发修复时开 Issue 交给交付协调。
  部署成功后由上线负责人派独立验收 Worker `accept-<tag>`，指定现场 AC 和环境，
  按[工作流 §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)记录证据。
  分开报告合入、部署和现场结果。

## 5. 卡住

用 `node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <N> --wait <条件>`
记录具体等待。可选 `pr:<PR>`、`deployed:<目标>:<PR>`、`issue:<Issue>`、`blocker:<key>` 或 `event`。
自然事件用 `--conclusion` 写明条件，有复查时间时加 `--check-at`。回读条件和负责人，继续其他可执行的动作。

按 [AGENTS.md「何时停下来问人」](../../../AGENTS.md#何时停下来问人)判断是否登记[人工事项](HUMAN-ASKS.md)。
上线负责人负责 M1 PRD 内的试点删减或延期，按该节通知用户、确认生效。新增 PRD 外能力须先问用户。
把决定写入相应 Issue 的「已定 / 不做」。

## 6. 新工作

地图内的新缺口按 [Issue 模板](../../../.github/ISSUE_TEMPLATE/implementation.md) 单独建票，写明原 Issue、版本和失败证据，
按 [Issue Tracker](../../../docs/agents/issue-tracker.md#agent-provenance) 标来源，挂原生子项和依赖。超出范围时先按第 5 步处理。

## 7. 关闭地图

逐项核对实际关闭状态，仍有开放子项就回第 2 步。关闭前把 `not planned` 子项及原因写入地图。
有自身 AC 的地图按[工作流 §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)核对关闭条件。
关闭后回读 GitHub 并更新工作区，交回仍待验证的项。

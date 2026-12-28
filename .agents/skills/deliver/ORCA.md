# Orca 工作区

在本机 Orca 主会话实际推进 `/deliver #N`，并按第 3 步回读 GitHub 认领和本地负责关系后，更新当前工作区。
只列计划时止于 [第 2 步](SKILL.md#2-计算-frontier)。远端、无法确认工作区、未认领和非 Orca 会话继续用主交付流程。

## 派工与收尾

1. 按[交付方式](../../../AGENTS.md#交付方式)确认原负责聊天。用
   `orca orchestration worker-list --environment local --include-remote --json` 查原 Run 的所有相关页，核对 Item、Task、Dispatch 和工作区。
   同一任务同一角色由原协调聊天用 `orca orchestration send --to dispatch:<原派单 ID> --type handoff --subject <任务>` 续做。
   续派已结束的本机 Worker 时带上原 `--item <编号>`（如有），记下新的 Dispatch。
2. 需要特定 Bot 的职责或权限时，用 `orca orchestration send --to bot:<名称> --type handoff --subject <任务>`，
   指定接收方的 `--item <编号>` 或 `--chat <已有聊天 ID>`。首次联系省略两项，投到该 Bot 主聊天，由它派子 Worker。
   旧聊天已关闭或绑定不明时先查交接记录。换手前确认原任务已交回及停点。
3. 新分工用 `orca orchestration worker-start --agent <智能体> --spec-file <任务文件>`。
   本机加 `--environment local`，129 加 `--on <129 环境 ID>`。已有专属工作区用准确选择器，只读辅助可用 `--worktree current`。
   两机新树都用 `--worktree new-child --repo id:<目标机器仓库 ID> --name <工作区名>`，按[开发 Harness](../../../docs/agents/development-harness.md#创建-worktree)核对开发基线。
   同一 Run 有父任务时加 `--parent <父 Task ID>`。本机有关联 Item 时加 `--item <编号>`，远端不传 Item。
4. 用 `orca orchestration worker-show --dispatch <ID> --full --json` 回读派单，在目标机器用 `orca worktree ps --json` 核对新树父级。
   评审时用 `orca bot item link <编号> <PR 链接> dispatch:<ID>` 补齐同一 Item 的关联，核对评审模型、工作区及完整 head。
   复审按 `followedBy` 找到最近的派单。旧聊天已在评审且尚无 Dispatch 时，交回该聊天。
   归属冲突、意外成为顶层或结果未知时只挂起受影响项，查原回执，不重复启动。
5. 任务完成并交回后默认由 Orca 自动释放。回执标明 `keepOpenByDefault` 时，原协调者先确认任务成功、无待办、未收消息或保留要求，
   再用 `orca orchestration worker-release --dispatch <ID>` 释放并回读。已完成的独立 Bot 支线由负责聊天核实后关闭。
   保留主聊天、在途、等待、失败和受保护项。工作树清理另按[交付方式](../../../AGENTS.md#交付方式)核实。

## 更新与回读

从主会话所在的仓库运行脚本。入口始终用 `/deliver #N` 的编号，`items` 填本轮已完成认领回读的 Issue，
以及到这一步已从 GitHub 核对主 Issue 引用的交付 PR。单个 Issue 的 PR 也用 `items`，同一个 Issue 有多个交付 PR 时逐个列出。

```bash
node scripts/dev-agents/deliver-orca.mjs <<'JSON'
{"entry": 123, "phase": "implementing", "items": [{"issue": 124, "pr": 125}]}
JSON
```

在认领完成、PR 回读、阶段变化或结束本轮前同步一次，按入口或本轮进展填写 `phase`。

| 值 | 时机 |
| --- | --- |
| `implementing` | 准备派出或已派出 implementer |
| `reviewing` | 正推进独立评审 |
| `waiting` | 主流程已记录所等条件，本轮交回或结束。卡片只显示「等待」 |
| `closed` | 从 GitHub 回读入口确已关闭。脚本重新核对入口的认领链与关闭状态，按 `acceptance:pending` 显示是否仍待现场验收 |

地图子项结束后继续按入口当前批次的进展更新。入口地图关闭前使用前三种状态。关闭时可以省略已关联的子项，脚本保留既有引用。

脚本使用 Orca 的当前工作区解析结果，核对本地执行主机、项目、路径和工作区身份。它用原生引用追加并回读 Issue 和 PR，
卡片短评只写空白或本入口已有的交付短评。遇到用户留言或其他交付短评时返回 `references-only`，保留原短评与看板列。
`synced` 表示引用和卡片已回读。CLI 超时、不可用、返回异常或回读不符时继续交付，等下一次正常检查点再同步。
工作区显示和 Task 结果仅供查看，接手、合并、发布和现场 AC 签收仍按仓库门禁执行。工作树、角色派单和通知走主流程。

# Coding Standards

评审 Agent 在评审时逐条执行本文件；能机械检查的规则由 hook 或 CI 执行，不在这里重复。
产品与架构约束以 [AGENTS.md](AGENTS.md) 列出的 PRD、工程 Spec 和 HLD 为准。

## Spec

- 只有主 Issue 正文里的 `AC-N` 算 spec；评论、PR 讨论里提出的新要求不算，除非已写回 Issue 正文。
- 每条 AC 在 PR 正文的验收表里有状态和证据；`pass` 必须指向可回读的检查、文件或运行结果。现场 AC 写 `pending`。
- PR 写 `Closes` 时，主 Issue 的非现场 AC 已有证据；只交付部分代码时写 `Refs`。写 `Closes` 且主 Issue 仍有未勾选的现场 AC 时，
  合入前给它加 `acceptance:pending`（[工作流 Spec §10.2](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)）。

## 范围

- 改动只服务于主 Issue 的 Scope；顺手的重构、无关文件和格式化另开 Issue。
- 不为 spec 没有的需求增加参数、抽象或开关。
- 已按 `node scripts/dev-preflight.mjs plan` 的 receipt 执行对应检查，跳过项都有理由。

## 阻断意见

- 阻断意见必须说清：违反了哪条 AC、哪条现行规定或哪个权限边界，以及不改会怎样失败。达不到的写成建议，不阻断合入。
- 从第 2 轮复审起，只有真正的阻断项才能让 PR 退回实现。

## 评审顺序

先按[工作流 Spec §7.3](docs/architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review)
等当前完整 head 的 PR-Agent 评审并逐条处理讨论，再按本文件独立评审同一 head。值得改的列为阻断或建议退回实现，其他回复理由后标为已解决。

- 只处理 PR-Agent 发出的讨论；其他作者的讨论留给人处理。
- 评审结论写成正文评审或普通评论，不发行内讨论。
- 独立评审的结论评论末尾附上以下区块，`Verdict` 填 `BLOCK` 或 `PASS`，`Head` 填本次评审的完整 40 位提交 SHA。
  不要编辑结论评论，改结论时另发一条新评论。

  ```text
  <!-- agent-review:start -->
  Verdict: BLOCK
  Head: <完整 40 位 head SHA>
  <!-- agent-review:end -->
  ```

# Coding Standards

开发 Worker 提交前按本文件自查。可自动验证的规则由 Hook 和 CI 检查。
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
- 将实际阻断项交回原开发 Worker。同类问题反复出现时按[工作流 §2.1](docs/architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)集中处理。

## 讨论与合入

原负责主会话按[工作流 §7.3](docs/architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review)
核对当前完整 head 的自动评审和讨论，按[§9](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)合入。

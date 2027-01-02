# Triage Labels

| Canonical role | GitHub label | Meaning |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | Maintainer 需要评估 |
| `needs-info` | `needs-info` | 等待报告者补充信息 |
| `ready-for-agent` | `ready-for-agent` | 已完整，可由本地 Agent 协助处理；不自动执行 |
| `ready-for-human` | `ready-for-human` | 需要人工处理或验证；仅作标记，不触发 required check |
| `wontfix` | `wontfix` | 不再处理 |

Skill 提及 canonical role 时，使用对应 GitHub label。

下列标签独立于分诊状态。

- `acceptance:pending` 用于带未验现场 AC 关闭的 Issue。添加、移除与到期处理见[工作流 §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
- `ci:skip` 由有标签管理权限的维护者明确豁免单个 PR 的 CI，AI 不自行添加。范围见[工作流 §7.2.1](../architecture/SPEC-ai-native-development-workflow.md#721-ci-豁免)。

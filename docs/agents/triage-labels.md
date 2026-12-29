# Triage Labels

| Matt canonical role | GitHub label | Meaning |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | Maintainer 需要评估 |
| `needs-info` | `needs-info` | 等待报告者补充信息 |
| `ready-for-agent` | `ready-for-agent` | 已完整，可由本地 Agent 协助处理；不自动执行 |
| `ready-for-human` | `ready-for-human` | 需要人工处理或验证；仅作标记，不触发 required check |
| `wontfix` | `wontfix` | 不再处理 |

Skill 提及 canonical role 时，使用对应 GitHub label。

`acceptance:pending` 标记已关闭、仍有现场 AC 待 上线负责人派出的验收 Worker验证的 Issue，不是 triage 状态。合入或关闭时添加，
现场 AC 均已通过或转出新 Issue 后移除；Issue 关闭 7 天后仍未移除的，由 `acceptance-expiry.yml` 移除。规则以[工作流 Spec §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归) 为准。

`ci:skip` 是 PR 的 CI 豁免标签，不是 triage 状态。需要豁免时添加，恢复检查时移除；适用范围与
行为以[工作流 Spec §7.2.1](../architecture/SPEC-ai-native-development-workflow.md#721-ci-豁免) 为准。

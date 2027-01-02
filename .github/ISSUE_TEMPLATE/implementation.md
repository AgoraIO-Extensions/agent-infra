---
name: Implementation
about: Define an implementation task for a human or Agent
title: ""
labels: ""
assignees: ""
---

<!-- 按工作流 Spec §5.1 保留以下五个唯一的二级标题。Agent 创建时按 docs/agents/issue-tracker.md 添加唯一 agent:* 标签及 provenance 块。现有 Issue 的当前认领按工作流 Spec §5.3 回读。 -->

## Problem

描述问题和可观察影响。

## Scope

描述必须修改的内容和明确不在范围内的内容。

## Acceptance criteria

- [ ] **AC-1:** 添加可观察、可测试的结果；后续要求继续使用唯一且稳定的 `AC-N`。
<!-- 按工作流 §5.1，仅当能力要上试点环境或需验证 workflow 改动在默认分支上的实际运行时，才手动追加现场 AC。
沿用上行格式并顺延编号，正文以 `（现场）` 开头，写明目标环境和可观察结果。
交付物本身是现场操作时，按 §10.2 完成操作并取证后关闭，不加 `acceptance:pending`。 -->

## Validation

描述适用的自动检查、现场验证方式和证据来源。

## Blocked by

None

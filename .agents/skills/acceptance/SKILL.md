---
name: acceptance
description: 在预览槽位或生产环境按 Issue 正文的现场 AC 验收：确认部署版本，取证，勾选 AC，更新 `acceptance:pending` 或关闭 Issue；失败只报告。验收 Worker 收到上线负责人派单时使用。
---

# 验收

验收环境与签收规则见[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
用测试账号走产品正式入口。验收 Worker 只读集群。试点验收按原派单和实装回执核验，不向旧生产派发 `accept`。
以下针对预览和旧生产的命令须先核实目标、授权和冻结状态。冻结期间不在旧生产验收。

## 1. 读 AC 与环境

读主 Issue 正文的每条 `AC-N`，确定要验哪些、各在什么环境：

- 已关闭、带 `acceptance:pending` 的 Issue：只验标为 `（现场）`、未勾选、也没有标「失败，转 #」的 AC。
- 未关闭的现场 Issue（交付物是现场操作，或为下游取证而保持开放）：验全部未勾选的 AC。
- 派单写明「生产 accept 冒烟」时没有 Issue：跳到第 3 步执行一次生产 `accept`，把运行编号和结论交回主会话。

派单写了 AC 编号和环境时，只验这些 AC，按派单的环境；没写时，能在预览槽位验证的用槽位，明确要求生产的用生产。

按原 Item 和 Dispatch 交回结果。核对 Issue、AC、环境、已部署 source SHA、
实际版本、Helm revision、回执来源和有效期。生产须有具名版本，p1 没有具名版本时用完整 source SHA 标识。
已有预留或请求时沿用原编号。受理未知、暂停或副作用待核时，保留原请求、派单和证据，只读对账，不重复执行。

完成条件：每条待验收 AC 都对应到一个环境。

## 2. 确认部署包含所需提交

1. 读目标队列和部署证据：`node deploy/release/queue-status.mjs --target <production|p1–p5> --json`。
   生产按 [release 第 1 步](../release/SKILL.md#1-读目标状态)读回实际版本，预览只核对本次所选槽位。
2. 读实际运行版本：
   - 预览：`gh workflow run deploy-preview.yml -f slot=<所选槽位> -f command=status`，在运行结果里读 source SHA 与 Helm revision。
   - 生产：`gh workflow run deploy-production.yml -f command=status`，读版本与 Helm revision。
3. Issue 或其 sub-issue 有交付 PR 时，确认每个合入提交都已部署：本仓库的提交用 `git merge-base --is-ancestor <合入 SHA> <部署的 source SHA>`；
   部署仓库的提交与目标环境部署回执记录的部署仓库提交核对。
   没有交付 PR 时（只做现场验证或现场操作的 Issue），按 AC 写明的版本要求核对；AC 没写版本的，以当前部署版本验证并记录版本。

完成条件：部署版本包含所需提交。不包含时，按 Issue 是否关闭处理：

- 已关闭且带 `acceptance:pending` 的 Issue 记为未就绪，交回上线负责人，保留未签收的 AC。
- 未关闭的现场 Issue 在原事项记录目标、交付 PR 或版本、缺失证据和恢复条件。收到实际部署回执后，
  按本节复核本仓库合入提交、部署仓库提交或指定版本。不同仓库的同号 PR 不能互代。

## 3. 取证

- 按 AC 写明的方式验证，保存可回读的结果：请求与响应摘要、Session 或 Execution 标识、截图、日志位置。
- 业务验收使用 `gh workflow run deploy-preview.yml -f slot=<所选槽位> -f command=accept`，或
  `gh workflow run deploy-production.yml -f command=accept`。预览按所选槽位排队，`status`、`accept` 与回执都使用同一槽位。
  生产可替换排队中的写入，运行 `accept` 前按 [release 第 1 步](../release/SKILL.md#1-读目标状态)核对完整队列。
  有排队或进行中的生产写入，或队列不可读时，记为未就绪。
- 签收前用本次验收回执记录的 source SHA 与 Helm revision 重新核对第 2 步的所需提交；验收开始前槽位或生产已换成不包含
  所需提交的版本时，该 AC 记为未就绪，不算通过或失败。
- 身份步骤先按 [AGENTS.md](../../../AGENTS.md#何时停下来问人) 使用本机已登录会话。
  仅剩用户本人才能完成的身份动作时，写清打开哪个页面、做哪一步，交回主会话。已关闭的 Issue 由上线负责人汇总，
  未关闭的在原事项记录人工步骤，用户完成后继续。
- 证据和普通本地状态只写脱敏事件与必要的原路径引用。禁止保存凭据值、含密截图或用户会话正文。
  工具中出现凭据按 [AGENTS.md](../../../AGENTS.md#何时停下来问人) 记录事件。

完成条件：每条 AC 都有通过或失败的证据，或已交回主会话等用户的一步。环境或前置能力尚未就绪、无法取证时
（不是被测能力本身失败），记为未就绪并写明缺什么，不算失败。

## 4. 记录结果

- 通过的 AC：在 Issue 正文勾选，并在旁边附证据链接。正文与他人共用，编辑前重新读取，只替换对应的一行，改完回读。
- 失败的 AC：不修代码、不重跑部署。写一条 Issue 评论，包含脱敏结论、证据链接、部署版本与 Helm revision，然后交回主会话；
  主会话新开 Issue 后，把该 AC 标为「失败，转 #新 Issue」。
- 未就绪的 AC：不勾选、不评论，在交回主会话的结果里写明缺什么。
- 已关闭的 Issue：现场 AC 均已通过或转出新 Issue 后，`gh issue edit <n> --remove-label acceptance:pending`。
- 未关闭的 Issue：全部 AC 通过后关闭，评论里写明部署版本与证据位置。

完成条件：Issue 正文的勾选、标签与评论和实际结果一致。

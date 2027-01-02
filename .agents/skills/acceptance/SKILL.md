---
name: acceptance
description: 在预览槽位或生产环境按 Issue 正文的现场 AC 验收：确认部署版本，取证，勾选 AC，更新 `acceptance:pending` 或关闭 Issue；失败只报告。验收 Worker 收到上线负责人派单时使用。
---

# 验收

按[部署目标与授权](../../../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)和[现场 AC 规则](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)确认派单。
验收 Worker 只读集群。业务验收会提交真实任务，使用获准的账号、版本和操作范围。
只验证指定目标，未指定或目标不明时回原 Item 核对，不自行转到别的环境。

## 1. 读 AC 与环境

读主 Issue 正文的每条 `AC-N`，确定要验哪些、各在什么环境：

- 已关闭、带 `acceptance:pending` 的 Issue：只验标为 `（现场）`、未勾选、也没有标「失败，转 #」的 AC。
- 未关闭的现场 Issue（交付物是现场操作，或为下游取证而保持开放）：验全部未勾选的 AC。
- 派单限定了 AC 时只验这些项。现场变更、故障注入、恢复与部署写入交原发布岗位，验收方核验实际结果。

按原 Item 和 Dispatch 交回结果。核对 Issue、AC、环境、已部署 source SHA、
实际版本、Helm revision、回执来源和有效期。生产须有具名版本，预览按所选槽位和完整 source SHA 标识。
已有预留或请求时沿用原编号。受理未知、暂停或副作用待核时，保留原请求、派单和证据，只读对账，不重复执行。

完成条件：每条待验收 AC 都对应到一个环境。

## 2. 确认部署包含所需提交

1. **平台上线试点**按[试点执行手册](../../../deploy/ack/runners/PILOT-EXECUTOR.md)回读同一 tag、实际应用 SHA、
   镜像、配置版本、原生运行与尝试、实装 Helm revision 和受保护验证结果。不派旧生产 `status`、`verify` 或 `accept`。
2. **预览与旧生产**的队列按[发布第 1 步](../release/SKILL.md#1-读目标状态)核对。独立获准的预览使用
   [Deploy preview](../../../.github/workflows/deploy-preview.yml) 的 `command=status` 并明确指定同一 `slot`，
   核对实际 source SHA、Helm revision 和安装。旧生产只在授权恢复后按原有 `status` 回读。
3. Issue 或其 sub-issue 有交付 PR 时，确认每个合入提交都已部署：本仓库的提交用 `git merge-base --is-ancestor "$merge_sha" "$deployed_sha"`；
   部署仓库的提交与目标环境部署回执记录的部署仓库提交核对。
   没有交付 PR 时（只做现场验证或现场操作的 Issue），按 AC 写明的版本要求核对；AC 没写版本的，以当前部署版本验证并记录版本。

完成条件：部署版本包含所需提交。不包含时，按 Issue 是否关闭处理：

- 已关闭且带 `acceptance:pending` 的 Issue 记为未就绪，交回上线负责人，保留未签收的 AC。
- 未关闭的现场 Issue 在原事项记录目标、交付 PR 或版本、缺失证据和恢复条件。收到实际部署回执后，
  按本节复核本仓库合入提交、部署仓库提交或指定版本。不同仓库的同号 PR 不能互代。

## 3. 取证

- 按 AC 写明的方式验证，保存可回读的结果：请求与响应摘要、Session 或 Execution 标识、截图、日志位置。
- **1.0 Codex**。按[模板验收](../../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)使用真实 Web 新会话。
  对话、原生 `/compact` 和带新参数的受控 Skill 各按原操作追到 API、Worker、RuntimeHost、Paseo SDK、
  会话专用 daemon 与内置 Codex，核对原线程、实际模型与事件。压缩要看手动压缩事件和效果。
  Skill 分别记录加载、参数生效、实际调用与结果。刷新、重连或恢复不产生重复执行。
  旧 Driver、菜单、模拟或只有普通回答均不能代签。[加载未核实](../../../packages/agent-runtime/README.md#原生命令与-skill-的证据)就不能记 Skill 生效通过。
- [正式试点](https://github.com/AgoraIO-Extensions/agent-infra/issues/6001)核原账号和目标同一版本。
  保留本人付费授权、同账号两会话隔离和网络证据。只用正式目标已有权限内的 Skill，不搬入 p3 包、凭据或授权。
  [正式采用](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978)要求的只读 Connection 另核该目标的真实权限，
  不扩大访问范围。回滚演练按[试点顺序](https://github.com/AgoraIO-Extensions/agent-infra/issues/6015)办理，验收方不发起部署。
- [p3 预览](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)另核最小只读调用、撤权拒绝、
  候选撤下后新会话恢复和临时授权收尾。只验 Codex，不启动[旧四款计划](../../../deploy/ack/ACCEPTANCE-COMMAND.md#p3-四模板付费用途准备与接续)
  或多模板 Task。原有多款绑定不能变成单款许可，遇到强制前置时报告实际阻断点。
- 另行获准的[多模板 Task 冒烟](../../../deploy/ack/TASK-ACCEPTANCE.md)不用于 1.0 单款验收。普通槽位用 `deploy-preview.yml` 的 `command=accept`，明确指定同一槽位。
  旧生产 `deploy-production.yml` 的 `command=accept` 仅在旧链获准恢复后适用。
  写队列有在途请求或不可读时记为未就绪。
- 签收前用验收回执的 source SHA 与 Helm revision 复核所需提交。换版后不再包含所需提交时记为未就绪。
- 身份步骤先按 [AGENTS.md](../../../AGENTS.md#何时停下来问人) 使用本机已登录会话。
  仅剩用户本人才能完成的身份动作时，写清打开哪个页面、做哪一步，交回主会话。已关闭的 Issue 由上线负责人汇总，
  未关闭的在原事项记录人工步骤，用户完成后继续。
- 证据和普通本地状态只写脱敏事件与必要的原路径引用。禁止保存凭据值、含密截图或用户会话正文。
  工具中出现凭据按 [AGENTS.md](../../../AGENTS.md#何时停下来问人) 记录事件。

逐条记录通过、失败或未就绪。环境或前置能力尚不能取证时，写明所缺条件和恢复动作。

## 4. 记录结果

- 通过的 AC：在 Issue 正文勾选，并在旁边附证据链接。正文与他人共用，编辑前重新读取，只替换对应的一行，改完回读。
- 失败的 AC：不修代码、不重跑部署。写一条 Issue 评论，包含脱敏结论、证据链接、部署版本与 Helm revision，然后交回主会话；
  主会话新开 Issue 后，把该 AC 标为「失败，转 #新 Issue」。
- 未就绪的 AC：不勾选、不评论，在交回主会话的结果里写明缺什么。
- 已关闭的 Issue：现场 AC 均已通过或转出新 Issue 后，`gh issue edit "$issue" --remove-label acceptance:pending`。
- 未关闭的现场 Issue：核对全部 AC 和实际操作证据后再按原分工关闭，评论里写明部署版本与证据位置。

完成条件：Issue 正文的勾选、标签与评论和实际结果一致。

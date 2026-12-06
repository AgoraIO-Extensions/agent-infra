---
name: acceptance
description: 在预览槽位或生产环境按主 Issue 正文的 AC 验收：确认部署版本，取证，勾选 AC，全部通过后关闭 Issue；失败只报告。验收 Agent 收到部署已完成的 Issue 时使用。
---

# 验收

验收环境与签收规则见[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
只用测试账号，只走产品正式入口；集群只读。

## 1. 读 AC 与环境

读主 Issue 正文的每条 `AC-N`，确定它要求的环境：能在预览槽位验证的用槽位，明确要求生产的用生产。

完成条件：每条待验收 AC 都对应到一个环境。

## 2. 确认部署包含所需提交

1. 读目标状态：`node deploy/release/queue-status.mjs --target <production|p1>`，最近一次写入应为成功。
2. 读实际运行版本：
   - 预览：`gh workflow run deploy-preview.yml -f slot=p1 -f command=status`，在运行结果里读 source SHA 与 Helm revision。
   - 生产：`gh workflow run deploy-production.yml -f command=status`，读版本与 Helm revision。
3. 确认交付 PR 的合入提交在部署版本中：`git merge-base --is-ancestor <合入 SHA> <部署的 source SHA>`。

完成条件：部署版本包含所需提交；如果不包含，把 Issue 的本地状态记为「等待部署 <目标>」，交回主会话，由主会话登记
`state.mjs blocker open <key> --agent main --issue <n> --wait deployed:<目标>:<交付 PR>`；巡检按 Release Receipt 判断已部署后叫回它。

## 3. 取证

- 按 AC 写明的方式验证，保存可回读的结果：请求与响应摘要、Session 或 Execution 标识、截图、日志位置。
- 需要业务验收时使用部署 workflow 的 `accept` 命令：`gh workflow run deploy-preview.yml -f slot=p1 -f command=accept`，或 `deploy-production.yml -f command=accept`。
- 需要用户本人登录或扫码时，交回主会话按 deliver 第 5 步登记人工事项（`--who user --reason identity`），写清打开哪个页面、做哪一步；巡检会推送给用户，用户完成后继续。
- 证据只写脱敏内容；敏感细节记在本地状态，不写进 GitHub。

完成条件：每条 AC 都有通过或失败的证据。

## 4. 记录结果

- 通过的 AC：在 Issue 正文勾选，并在旁边附证据链接。正文与他人共用，编辑前重新读取，只替换对应的一行，改完回读。
- 失败的 AC：不修代码、不重跑部署。写一条 Issue 评论，包含脱敏结论、证据链接、部署版本与 Helm revision，然后交回主会话。
- 全部 AC 通过：关闭 Issue，评论里写明部署版本与证据位置。

完成条件：Issue 正文的勾选与评论和实际结果一致。

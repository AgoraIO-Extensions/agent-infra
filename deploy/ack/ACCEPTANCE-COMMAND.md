# 交互式验收命令

先核对[目标和验收权限](../../.agents/skills/acceptance/SKILL.md)。本页的[交互式入口](acceptance-command.ts)
会实际申请 Agent 和发起业务请求。它与[原工作流的 Task 冒烟](TASK-ACCEPTANCE.md)都不能签收
[1.0 的原生命令与带参 Skill](../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)。

## Codex 与原有验收工具

[1.0 预览](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)只核 Codex。
登录后核对本人用途及该 Agent 原申请的默认付费授权。既有 [p3 计划](#p3-四模板付费用途准备与接续)
仍要求四款，不能为凑齐计划发起其他申请，也不能把普通单款运行当作原计划续办。
无法保留原申请、原操作和防重证据时，先交原开发处理，不另建一次尝试。

以下为另有授权的**普通交互式验收**用法。部署根和 kubeconfig 均使用已核实的绝对路径。
命令在首次目标核对前固定配置文件，后续复核同一文件。环境参数支持 `p1` 至 `p5` 和 `prod`，选择不产生授权。

```bash
AGENT_INFRA_STATE_DIR="$HOME/.local/state/agent-infra/records" AGENT_INFRA_KUBECONFIG="$kubeconfig" \
  node deploy/ack/acceptance-command.ts --deployment-root "$deployment_root" --env "$environment" --templates codex
```

显式 `--templates codex` 只选一个模板。省略参数会按[解析器](acceptance-inputs.ts)选原有四款。
`--templates none --features files,skills` 使用独立功能流程，`--browser` 追加浏览器会话且要求有模板。
`--keep-agents` 保留本轮 Agent。`--stop-agents` 只停止所选环境中符合原前缀、属于当前 Owner 的独有 Agent。
此入口不接受 `--task-api`。

模板的候选预览与提交共用该申请的幂等键与 Owner Web 会话。管理员按正常 Web 流程审批，命令轮询原申请，
并在发起会话前核对同一 Agent 已就绪。原 p3 多款流程中，文件或 Skill 复用同次通过的 Codex Agent。
申请提交结果未知时，从 Owner 的申请历史核对原操作。具体行为见[模板申请与就绪](ACCEPTANCE-TEMPLATE-AGENT.md)。

p1 固定用受保护 main 派单工作区与通用 chart。p2–p5 和生产在 OIDC 登录或模板浏览器验收需要 Playwright 时，
由受保护调用方传入独立的 `AGENT_INFRA_SOURCE_WORKTREE` 与 `AGENT_INFRA_SOURCE_SHA`。
命令复核完整提交、工作树和浏览器依赖位置。发布来源单独用于显式绑定。普通兼容登录和仅停止可无需浏览器工作树。
派单工作区需要仓库根依赖与 `@agent-infra/contracts` 的依赖。Playwright 由调用方在核定浏览器工作区预先准备。
登录所需引用见[只读输入](ACCEPTANCE-INPUTS.md)，
生产托管桌面见[登录和桌面](ACCEPTANCE-LOGIN.md)。

`--bind-identities` 在原私有部署记录中明确绑定 Owner。首次绑定或换人时只原子更新原文件、输出固定提醒并结束，
待部署后再验。同一 Owner 的显式兼容登录复用本次已核身份。`--stop-agents` 同时指定绑定时只走已绑定 Owner 的停止流程。
读取验收输入前固定部署身份文件。登录与交付 Owner 前复核同一份身份文件、来源与安装目标，
拒绝读取之后发生的变更。信号取消后等待已发写入和回收结束。

新建的本机验收按[状态与回执规则](../../docs/agents/development-harness.md#本机状态与回执)选择目录。
开始验收后按[证据输出](ACCEPTANCE-OUTPUT.md)保存回执，stdout 保留 JSON 和 `receipt:` 路径。结果失败、取消或显式绑定更新时退出 1。
参数、安装或所选目标复核失败时退出 2 并输出固定错误。结果字段和回收见[运行与回执](ACCEPTANCE-RUN.md)。

## p3 四模板付费用途准备与接续

以下仅用于理解旧版本的参数与回执。它不属于[p3 首装预检](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)。
[现有命令](acceptance-command.ts)对 `--prepare-p3-applications` 和 `--use-p3-applications`
都要求同一已绑定 OIDC 员工、完整四款且未指定绑定或停机。二者互斥，不能与单款选择组合。
[旧计划](acceptance-p3-applications.ts)在 `p3-applications/plan.json` 绑定四份申请名称、幂等键、申请与 Agent ID，
以及来源、目标和各阶段记录。准备只登录、核输入并写本地计划，输出计划摘要和数量。

旧接续使用原计划的完整摘要，核原安装身份、员工、模型授权、原目录及 `--browser`、`--features` 选择。
申请提交前持久标记尝试，失答后只按原申请 ID 回查。已完成业务步骤记 `resumed`，未决项保留未知，
不重发。原流程保留 Agent、撤销临时凭据。不能移走、裁剪或补写计划把它改成新的单模板许可。

## 按失败阶段查阅

| 阶段 | 对应接口 |
| --- | --- |
| 开始前 | [目标与安装](ACCEPTANCE-TARGET.md)、[配置与输入](ACCEPTANCE-INPUTS.md)、[Owner 绑定](ACCEPTANCE-IDENTITY-BINDING.md) |
| 登录 | [Owner](ACCEPTANCE-OWNER.md)、[OIDC](OIDC-ACCEPTANCE.md)、[托管桌面](HOSTED-ACCEPTANCE.md)与[值守查看器](ACCEPT-VIEWER.md) |
| 执行 | [步骤组装](ACCEPTANCE-JOURNEYS.md)、[HTTPS 与 SSE](ACCEPTANCE-HTTP.md)、[会话就绪与回读](ACCEPTANCE-SESSION.md)、[浏览器](ACCEPTANCE-BROWSER-JOURNEYS.md) |
| 文件与 Skill | [功能验收](ACCEPTANCE-FEATURES.md)、[附件名单](ACCEPTANCE-FEATURE-FILES.md)。名单变化涉及私有配置写入，交原负责人按权限处理。 |

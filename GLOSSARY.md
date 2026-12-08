# Agent Runtime

## 术语

**Harness** 是运行模型对话、工具和原生命令的 Agent 实现。本项目的标准模板覆盖 Codex、Claude、Pi 和 OpenCode。

**RuntimeHost** 是平台会话的运行入口，负责将业务执行与对应的 Harness 会话关联，并向平台返回执行结果。

**Session Sandbox** 是分配给一个会话的独占计算环境，包括 Pod、路由和运行身份。

**会话工作区** 是归属于单个会话的工作文件、个人记忆、Harness 原生状态、执行侧记录和附件。

**检查点** 是会话工作区经平台确认、可用于恢复的一个版本。工作区快照用于另一个场景，见 [ADR-0037](docs/adr/0037-content-addressed-workspace-snapshots.md)。

**冷会话** 是没有在运行的 Session Sandbox、在下次使用前需要重新准备计算环境的会话。

**原生命令** 是 Harness 为原会话提供的操作，例如上下文压缩。用户能否调用取决于该会话的实际能力。

**能力状态** 表示某项操作或运行环境能力的实测可用性，包括可用、不可用和待核实。

**PR Gate** 汇总一次 PR head 的合并检查。**Daily Gate** 验证一个已合入 main 的 App SHA。

**Release Candidate** 记录待发布的源码、镜像 digest、目标和门禁回执。**Release Queue** 按目标串行处理环境写入。

**Release Receipt** 记录运行实际写入及回读的版本。**Field Acceptance** 是在已部署版本上验证**现场 AC** 的过程，由 **Daily 验收会话**发起，使用该次业务验收回执签收。

**现场 AC** 是只能在已部署环境、真实账号或外部系统上取证的 `AC-N`。它不是 Issue 的关闭条件，Issue 关闭后再由 Field Acceptance 验证，见 [ADR-0063](docs/adr/0063-field-acceptance-does-not-block-closing.md)。

**部署仓库** 是私有 helm Git 仓库。其 `agent-infra/` 目录保存本平台部署的环境数据、密钥和**环境适配代码**，本平台部署逻辑与 chart 的分工见 [ADR-0061](docs/adr/0061-keep-deploy-logic-in-this-repository.md)。

**环境适配代码** 是对接某个部署环境专有外部系统或账号的少量代码，例如员工目录源，以及 API 与 Worker 的环境配置模块。它随环境数据保存在**部署仓库**。

**主会话** 是由人发起、负责推进 Issue 或地图的 Codex 会话，按 [deliver](.agents/skills/deliver/SKILL.md) 派出实现、评审、发布和验收 Agent。工作会话不称为 lane；lane 只指部署环境，例如生产 lane、预览 lane。

**地图** 是带 `wayfinder:map` 标签、子项为 GitHub sub-issue 的 Issue。子项分为**决策票**（正文没有 `AC-N`，解决一个待定问题）和**交付票**（正文有 `AC-N`，交付并验收一项改动）。

**负责会话** 是按认领规则当前负责某个 Issue 的**主会话**。一个 Issue 同一时间只有一个负责会话。

**接替会话** 是原**负责会话**已归档或找不到后开出的**主会话**，沿用原会话的 goal 接手它负责的未关闭 Issue。

**租约** 是**负责会话**仍在推进的凭据：主会话的每个 hook 事件都续约，2 小时没有续约即为 idle，其他主会话可以接手它的 Issue。排进队列的消息不续约。

**Daily 验收会话** 是由人发起、专门执行 Field Acceptance 的**主会话**。它每天先把最近一次通过 Daily Gate 的提交发到生产，再集中验证已关闭 Issue 上尚未验证的**现场 AC**。

**巡检** 是在本机定时运行的检查：读取 PR、**卡点**、部署目标和全局状况，把发现通知给**负责会话**或人，并在卡点解除后唤醒等待它的会话。它不派单，也不写入环境。

**卡点** 是让一个或多个 Issue 无法继续推进的单个原因，由一个**等待条件**和等待它的 Issue 组成。不称为 blocker 记录或阻塞项。

**等待条件** 是**卡点**解除时必须成立的一件可核对的事，分六类：某个 PR 合入或不再受阻、某个提交已部署到指定环境、某个 Issue 关闭、另一个卡点解除、**人工事项**完成、某件事自然发生。后两类带下次复查时间。

**人工事项** 是只有人能完成的**等待条件**，写明由谁（用户本人或具名外部方）做什么，以及 Agent 做不了的原因。原因限于四种，见 [ADR-0062](docs/adr/0062-blockers-declare-a-wait-condition.md)；写给用户本人，带推荐答案、不做会怎样与答复期限，满足三个条件的到期按推荐执行，见 [ADR-0064](docs/adr/0064-human-asks-are-written-for-the-user.md)。

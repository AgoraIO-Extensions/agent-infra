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

**Release Receipt** 记录运行实际写入及回读的版本。**Field Acceptance** 由负责 AC 的主会话在已部署版本上发起，使用该次业务验收回执签收。

**部署仓库** 是保存各部署环境的环境数据、密钥和**环境适配代码**的私有 Git 仓库。部署逻辑与 chart 归本仓库，见 [ADR-0061](docs/adr/0061-keep-deploy-logic-in-this-repository.md)。

**环境适配代码** 是对接某个部署环境专有外部系统或账号的少量代码，例如员工目录源，以及 API 与 Worker 的环境配置模块。它随环境数据保存在**部署仓库**。

**主会话** 是由人发起、负责推进 Issue 或地图的 Codex 会话，按 [deliver](.agents/skills/deliver/SKILL.md) 派出实现、评审、发布和验收 Agent。工作会话不称为 lane；lane 只指部署环境，例如生产 lane、预览 lane。

**地图** 是带 `wayfinder:map` 标签、子项为 GitHub sub-issue 的 Issue。子项分为**决策票**（正文没有 `AC-N`，解决一个待定问题）和**交付票**（正文有 `AC-N`，交付并验收一项改动）。

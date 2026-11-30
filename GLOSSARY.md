# Agent Runtime

## 术语

**Harness** 是运行模型对话、工具和原生命令的 Agent 实现。本项目的标准模板覆盖 Codex、Claude、Pi 和 OpenCode。

**RuntimeHost** 是平台会话的运行入口，负责将业务执行与对应的 Harness 会话关联，并向平台返回执行结果。

**Session Sandbox** 是分配给一个会话的运行环境，拥有该会话的工作区和生命周期。

**原生命令** 是 Harness 为原会话提供的操作，例如上下文压缩。用户能否调用取决于该会话的实际能力。

**能力状态** 表示某项操作或运行环境能力的实测可用性，包括可用、不可用和待核实。

**PR Gate** 汇总一次 PR head 的合并检查。**Daily Gate** 验证一个已合入 main 的 App SHA。

**Release Candidate** 记录待发布的源码、镜像 digest、目标和门禁回执。**Release Queue** 按目标串行处理环境写入。

**Release Receipt** 记录运行实际写入及回读的版本。**Field Acceptance** 由负责 AC 的 lane 在已部署版本上发起，使用该次业务验收回执签收。

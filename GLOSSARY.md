# Agent Runtime

## 术语

**Harness** 是处理模型对话、工具和原生命令的 Agent 实现。[1.0 的标准模板](docs/prd/PRD-agent-platform-M1.md#4-标准模板)仅支持 Codex。
**Paseo** 是正式采用时接入内置 Codex 的运行通道。核对[实际绑定](packages/agent-runtime/README.md)时区分旧 Driver 和 Paseo。
开发和测试文档里的 Harness 也可指一组本地工具，例如[本地 E2E Harness](deploy/local/E2E-HARNESS.md)。

**RuntimeHost** 是平台会话的运行入口，负责将业务执行与对应的 Harness 会话关联，并向平台返回执行结果。

**会话**（Session）保留一次持续交互的归属、历史和工作区。**执行**（Execution）是平台跟踪的一次任务处理。
Harness 的原生线程和轮次（Turn）由运行时映射到原会话和执行，不能拿 Pod 名或一次 HTTP 请求替代这些标识。

**Session Sandbox** 是分配给一个平台会话的独占运行环境。可回收的计算资源与持续保留的会话归属分开管理。
**冷会话** 的计算资源已释放，继续原会话前须重新准备。空闲回收、会话关闭和 Agent 停用见[生命周期](docs/prd/PRD-agent-platform-M1.md#3-agent-运行方式)。

**会话工作区** 保存本会话的工作文件和原生状态。**检查点** 是可用于恢复原会话的已保存版本。
[工作区快照](docs/prd/PRD-agent-platform-M1.md#58-工作区快照m11)是供自定义 Agent 使用的只读输入。

**原生命令**（Command）作用于原 Harness 会话，例如 `/compact`。**已安装 Skill** 可随参数调用。
**能力状态** 表示实测可用、不可用或待核实。发现入口、受理、实际执行和效果是不同证据，见[验收标准](docs/prd/PRD-agent-platform-M1.md#10-模板验收)。

**Consumer** 是 Connection 识别的客户端。Owner 按需为 Agent 关联专用 Consumer，实际使用者单独授权。
**Grant** 的主体、对象和动作范围由 [Connection](docs/prd/PRD-connection-M1.md#6-principalconsumer-与授权)核对。

**PR Gate** 汇总一次 PR head 的合并检查。**Daily Gate** 验证一个已合入 main 的 App SHA。

**Release Candidate** 记录待发布的源码、镜像 digest、目标和门禁回执。**Release Queue** 按目标串行处理环境写入。

**Release Receipt** 记录运行实际写入及回读的版本。**Field Acceptance** 是在已部署版本上验证**现场 AC** 的过程，由上线负责人派独立验收 Worker 执行，使用该次业务验收回执签收。

**现场 AC** 是只能在已部署环境、真实账号或外部系统上取证的 `AC-N`。开发票关闭与现场操作交付的区别见[现场 AC 规则](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。

**部署仓库** 是私有 Helm Git 仓库。其 `agent-infra/` 目录提供环境数据、密钥和私有渲染入口。
**环境适配代码** 对接特定的外部系统或账号，例如员工目录源。按[部署目标](docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)核对 chart 和执行器来源。
部署文档中的 **lane** 指生产、预览等环境。

**主会话** 是获授权推进 Issue 或地图的会话。受保护的 PR 合入只由[原获授权研发主会话](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)执行。

**地图** 是带 `wayfinder:map` 标签、子项为 GitHub sub-issue 的 Issue。子项分为**决策票**（正文没有 `AC-N`，解决一个待定问题）和**交付票**（正文有 `AC-N`，交付并验收一项改动）。

**负责会话** 是按认领规则当前负责某个 Issue 的**主会话**。一个 Issue 同一时间只有一个负责会话。

**接替会话** 是获授权接手原会话工作的会话。认领与交接见[工作流 Spec §5.3](docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

**Orca Worker** 是由负责聊天派出的子会话。同一任务同一角色沿原派单接续，完成状态只表示本次派单的结果。
交付依据见[工作流 §2](docs/architecture/SPEC-ai-native-development-workflow.md#2-基本原则)。

**卡点** 是阻碍推进的具体原因。**等待条件** 说明什么事实能解除卡点。负责聊天在原 Orca Item 中记录条件、责任人和恢复动作。

**人工事项** 是确需用户本人或具名外部方处理的等待条件。适用范围和答复期限见[何时停下来问人](AGENTS.md#何时停下来问人)。

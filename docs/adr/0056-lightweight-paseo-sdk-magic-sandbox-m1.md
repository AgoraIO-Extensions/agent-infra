# ADR-0056：M1 采用 Paseo SDK 与 Magic 风格 Sandbox

## 状态

[原决策 #4456](https://github.com/AgoraIO-Extensions/agent-infra/issues/4456)采用共用 SDK 与会话隔离。
[平台 PRD §4](../prd/PRD-agent-platform-M1.md#4-标准模板)已将 1.0 的保障范围限定为 Codex。
其他三款的逐款验证和退役安排已停止，下文保留原技术选型。[预览](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)
与[正式采用](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978)各自取证，原生路径的后续清理不阻塞发布。

## 背景

既有 Driver 同时维护 Provider 生命周期、原生命令、工具权限、进程边界和 Sandbox 资源。ACK 普通 ECS 的 Flannel 路径缺少 NetworkPolicy 执行保障；业务链路与具体工具分别按其依赖的能力验收。

同一 ACK 集群的 Magic 部署配置为使用 `sandbox-gateway` 动态创建独立 ECI Sandbox Pod，配置独立 Agent 镜像、OSS CSI 工作区和 Pod 回收。它的功能运行回执不能签署 agent-infra 的完整安全加固，但可以作为 M1 Sandbox 生命周期的采用基线。

## 决策

- 原四模板设计由 RuntimeHost 使用固定版本的 `@getpaseo/client` 调度 Codex、Claude、Pi 和 OpenCode，原 OpenCode 绑定使用 Generic ACP。RuntimeHost 维护 Platform Conversation 与 Paseo Agent 的绑定，Platform DB 仍保存消息、Execution、事件和回执。
- Sandbox 生命周期采用 Magic 风格的独立 Pod、独立工作区、动态创建、Ready 等待、重建和回收。Paseo daemon 只作为 Sandbox 内的 Harness 调度器，Paseo Agent ID、Timeline 和 daemon API 不进入 Platform 公共合同。
- SDK 只接收非敏感的 Harness 配置。模型凭据按 Execution 交付给受保护的 Runtime 路径，不写入 Paseo 持久配置、普通事件或日志。
- M1 主验收覆盖 create、prompt、stream、completion、restart、recovery、原生命令发现与调用、重复提交、跨 Conversation 隔离和凭据隔离。原方案按实际能力验收 `/compact`。[1.0 须在原线程验证手动压缩](../prd/PRD-agent-platform-M1.md#10-模板验收)。Codex `/goal` 在 M1 只核不可用行为，生命周期[推迟](0039-native-command-discovery-and-goal-lifecycle.md)。
- Shell 和 NetworkPolicy 分别记录探针状态。原生文件和终端工具在所属 Sandbox 的工作区及权限内执行。探针失败时显示不可用，不能伪造为通过，也不阻塞不依赖这些能力的 Harness 主链路。
- 1.0 的新增 Codex 会话按[工程 Spec §10.4](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#codex-的-paseo-发布与预览)使用内置 `codex`。
  保留原会话依赖、兼容读取与回退，不能在结果未知时自动改投。旧绑定仍须符合工程 Spec §11.2 的准入条件。历史版本见 [Runtime HLD §3.1](../architecture/HLD-agent-runtime-M1.md#31-标准-runtime)。

### 受控预览的原生 MCP 入口

[#5811](https://github.com/AgoraIO-Extensions/agent-infra/issues/5811) 沿用
[ADR-0019](0019-run-standard-mcp-in-protected-runtime-driver.md) 的受保护直连客户端。
原候选在 SDK 会话内用固定 stdio 程序转接原生工具请求，使授权、实际发送与持久确认
继续由 RuntimeHost 内的 Driver 负责。采用内置 OpenCode Provider 的候选与
[ADR-0025](0025-propose-runtime-host-acp-protected-mcp-bridge.md) 的原 ACP 适配分别验证。
原路径要求在实际镜像上证明控制通道隔离，不能从普通对话推断工具可用。

2026-12-21 的 [#5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 决定经
[#5975](https://github.com/AgoraIO-Extensions/agent-infra/issues/5975) 写入正式规格。本次仅 p3 具名 Codex 候选
以实际 SDK 回合、原生 stdio 请求和 Host 的原授权、原操作接通；固定发行版缺少的
[原生启动与管道归属证明](https://github.com/AgoraIO-Extensions/agent-infra/issues/5957#issuecomment-7902419824)
继续记录为未通过。仅本次候选按[工程 Spec §13.5.4 的 p3 通道核验](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-codex-候选的通道核验)
实施。Host 凭据保护仍按 [ADR-0051](0051-accept-non-dumpable-credential-holder-for-standard-mcp.md)
及工程 Spec 的原条件执行，现场证据按 [Runtime HLD §11.2.1](../architecture/HLD-agent-runtime-M1.md#1121-paseo-stdio-候选验证) 记录。

选择与撤下见[工程 Spec §10.4](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#codex-的-paseo-发布与预览)，
Provider 与分工见 [Runtime HLD §3.1.1](../architecture/HLD-agent-runtime-M1.md#311-paseo-stdio-预览候选)，
固定版本和命令、Skill 验收见 [§5.3 候选矩阵](../architecture/HLD-agent-runtime-M1.md#paseo-stdio-候选的命令与-skill)
和 [§5.4](../architecture/HLD-agent-runtime-M1.md#54-独立验收与实施交接)。

## 备选

- 继续为每个 Harness 维护完整自研 Driver。未采用，因为与“使用上游 Harness 生命周期”目标重复。
- 直接复制 Magic 的所有 Sandbox 与凭据设计。当前决定覆盖 Sandbox Pod 生命周期和工作区装配。具体组件选型由实现工单记录。

## 后果

Shell 和网络隔离状态各自取证。工具准入和停用范围见[工程 Spec §10.14](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1014-标准模板-session-sandbox-原生工具)及 [§11.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)。

## 验收

- 在[实际部署的新会话](../prd/PRD-agent-platform-M1.md#10-模板验收)验证 Paseo 到内置 Codex 的真实对话、原生 `/compact` 与带参 Skill 的调用、加载和效果。
- 刷新、Runtime 重启和 Sandbox 重建后，原 Conversation 能回读同一结果且不重复副作用。
- 主体间不能互读或调用 Conversation、Sandbox、凭据和 Paseo Agent。正式单账号试点的跨用户拒绝按自动化负例验证，同一账号下另验两会话隔离。
- 每个 capability 记录 `available`、`unavailable` 或 `unknown` 及探针来源。

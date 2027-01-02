# Agent Runtime M1 HLD

| 项目 | 内容 |
| --- | --- |
| 状态 | 已冻结（2026-12-21，留档 tag [`docs-freeze-2026-12-21`](https://github.com/AgoraIO-Extensions/agent-infra/tree/docs-freeze-2026-12-21)），只作参考；与代码不一致时以代码和主 Issue 的 `AC-N` 为准 |
| 适用范围 | Agent Platform M1 Runtime 与 Adapter |
| 上位文档 | [企业级 Agent 平台 M1 产品需求](../prd/PRD-agent-platform-M1.md)、[M1 工程架构 Spec](SPEC-agent-infra-M1-engineering-architecture.md) |

## 1. 文档边界与依据

本文保留 Registry、Adapter、Manifest、会话与恢复的设计背景和当时的验证矩阵。
[平台 PRD](../prd/PRD-agent-platform-M1.md)定义产品目标，Runtime Contract、身份传递和数据归属见
[工程 Spec §11](SPEC-agent-infra-M1-engineering-architecture.md#11-agent-runtime-边界)及[约束顺序](../../AGENTS.md#source-of-truth)。
核对实现时从[版本化 Schema](../../packages/contracts/src/runtime/)、[Host 装配](../../apps/agent-runtime-host/src/index.ts)
和主 Issue 的 AC 进入。下文的版本、验收结果和交接记录只覆盖所列绑定与原任务。

[1.0 的新会话只保障经 Paseo 使用内置 Codex](../prd/PRD-agent-platform-M1.md#4-标准模板)。
[预览与正式采用](SPEC-agent-infra-M1-engineering-architecture.md#codex-的-paseo-发布与预览)分开核对。
下文保留其他模板的历史版本、专用协议和对照数据，不要求为本次发布恢复其联调或验收。

原始设计来源包括以下记录。

- [Issue #3 补充决策](https://github.com/AgoraIO-Extensions/agent-infra/issues/3#issuecomment-5279882787)与[标准模板 env/Secret 更新](https://github.com/AgoraIO-Extensions/agent-infra/issues/3#issuecomment-5354328551)：镜像、Digest、env/Secret、升级和回滚边界。
- [Issue #134](https://github.com/AgoraIO-Extensions/agent-infra/issues/134)：Runtime/Adapter 契约来源。
- [Issue #135](https://github.com/AgoraIO-Extensions/agent-infra/issues/135)：本文与上位文档的对齐任务。

## 2. 运行结构

```text
Web / 用户与应用 API / 企微回调
        |
        v
Platform API --事务写入--> Platform DB <--认领 outbox-- Platform Worker
        |                                                   |
        +--读取已保存事件并 SSE 推送                         +--RuntimeHost Client
                                                            |
                                                            +--内部 HTTP/SSE--> Agent Service
                                                                                  |
                                                                                  v
                                                                      Sandbox Pod / RuntimeHost
                                                                                  |
                                                                      Paseo SDK --> Paseo daemon --> Harness（目标路径）

企微智能机器人 <--长连接--> Platform Worker --同一 Core 事务--> Platform DB

Agent / Client --Connection 独立身份--> Connection MCP/API --> External Provider
```

- `platform-api` 解析 HTTP/Web/回调入口的可信用户/应用身份；企微长连接由 `platform-worker` 解析可信发送者并调用同一 Core 准入事务，传输边界见[工程 Spec §14.2](SPEC-agent-infra-M1-engineering-architecture.md#142-企微)。API 任务按 8.4 持久受理，以下 Web/托管渠道命令按各自路径原子保存：普通消息保存 Message、初始 Execution 和 Turn outbox；渠道打断一致保存新消息/等待 Execution 与旧执行 stop 意图；补充指令保存 Message 和绑定当前 Execution 的补充指令 outbox；会话被占用时的排队消息保存 Message、等待中的 Execution 和 Turn outbox（[工程 Spec §12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)）；重新生成复用已有 Message 并保存新的 Execution 和 Turn outbox；停止命令只保存绑定请求目标 Execution 的 stop outbox。两类入口都不能绕过 outbox 直接调用 Agent Pod。
- `platform-worker` 只投递 Platform Dispatch 按 7.2/8.4 准入的 Execution，并通过 worker 侧 RuntimeHost Client Adapter 调用 Agent Service 的内部 HTTP/SSE Interface。
- 在 SDK 路径上，所属 Sandbox Pod 内的 RuntimeHost 使用固定版本 Paseo SDK 调度 Harness Runtime，将平台 Conversation/Execution 映射为 Paseo Agent/Turn，并把上游事件归一化后返回；`platform-worker` 只把已经通过 fence 校验的规范化事件写回 Platform DB。
- `platform-api` 向浏览器/API 订阅者推送事件，`platform-worker` 通过企微 Adapter 回复渠道消息；两者只输出已经持久化且通过当前接收主体授权与访问范围校验的结果。浏览器/API 事件遵循与历史读取相同的授权；初始补发和后续每次推送都不能只依赖 SSE 建连时的授权快照。当前主体权限、API 凭证、Agent 可用范围、渠道绑定或 Conversation 访问范围失效后，服务端停止该主体的输出并关闭或暂停其专属订阅；单个发送者撤权不关闭其他主体共用的机器人长连接。机器人绑定整体失效时才停止对应渠道连接；继续输出前必须重新鉴权。
- Sandbox Pod 保存本 Session 的 Runtime 自有工作区和数据，但不保存平台权威会话或授权。M1 采用 Magic 风格的独立 Pod、工作区挂载、Ready 等待、重建和回收。

### 2.1 M1 轻量运行模式

原轻量方案在 ACK 上为每个托管会话分配独立的 ECI Pod 和工作区。Paseo daemon 管理 Harness 生命周期。RuntimeHost 绑定平台用户、Conversation、Execution 和上游 Agent，转发命令与事件，恢复时查询原操作。平台负责访问授权及执行凭据的按次交付。

Web 对话、原生命令与恢复按模板验收。Shell 和 NetworkPolicy 分别记录部署探针的结果。某项能力不可用时，依赖它的操作显示不可用；证据不足时显示待核实。会话归属、工作区和凭据隔离仍是业务验收条件。按模板将新会话切到 SDK。旧会话与空闲重连沿原 Driver 和原资源恢复；绑定已停用时按 §10.1 拒绝执行，保留历史与原操作状态。

Codex 新能力复用共用 SDK 会话实现。旧 Driver 只用于存量兼容、必要修复和回退，
其移除排在正式替代、恢复、回退及依赖核实之后。[早期 SDK 验收 #4462](https://github.com/AgoraIO-Extensions/agent-infra/issues/4462) · [ADR-0056](../adr/0056-lightweight-paseo-sdk-magic-sandbox-m1.md)

部署显式选择 ACS 时，SDK 路径复用相同的 Session / workspace / credential 绑定；
算力输入、实际实例回读及采用范围见[工程 Spec §10.1](SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)。
Codex SDK 的 Agent candidate Host 沿 Agent readiness binding 只做健康与签名就绪检查，
拒绝业务和恢复入口；Session scope 与 companion 只在独立业务 Session 装配，不以候选就绪代替业务验收。

原 Codex SDK 业务 Pod 使用 `workspace-write`。以下为[已停止的 Full Access 方案](https://github.com/AgoraIO-Extensions/agent-infra/issues/4643#issuecomment-7300704620)的设计条件。其目标布局将权限限于独立业务 Session 的执行环境。Paseo 在控制侧持久保存原 Agent 与 Codex thread 的绑定。执行侧挂载本会话的工作区，控制侧拥有的 Paseo 状态、控制 socket 和原始凭据均不挂载到执行侧。两个进程角色使用独立的 PID 和挂载边界。在实际 RuntimeHost 与 Session Pod 上验证新建会话、旧会话空闲时沿原 Agent 切换执行布局和模式、daemon 重启后恢复原 Codex thread。三种情形逐轮核对原生 sandbox 和审批策略、工具退出码及工作区文件哈希，显式 Provider 权限选项与所选模式冲突时报告冲突并终止提交。用合成标记验证跨会话工作区、原始凭据和控制状态的隔离。执行侧失联时回读原操作，禁止回退到控制侧执行。原计划在对应算力和布局完成隔离与恢复验证后通过 Helm/env 启用。见[历史规格 #4643](https://github.com/AgoraIO-Extensions/agent-infra/issues/4643)。

## 3. Runtime Registry 与交互模式

### 3.1 标准 Runtime

M1 Driver Registry 是平台维护的固定配置，不支持运行时 Provider 插件发现。Paseo SDK 只调度已登记的 Provider。Skill Provider Registry 仍是独立的受控来源目录。

下表列出各版本的 SDK 路径与原有实现，现用版本核对[运行时声明](../../packages/agent-runtime/README.md)。模板标识和持久化目录名不决定调用路径。
[受控预览](#311-paseo-stdio-预览候选)按实际内置 Provider 取证。
[#5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 只验具名预览。本次范围见[试点地图](https://github.com/AgoraIO-Extensions/agent-infra/issues/6015)。下表末列保留各路径的历史依赖。
早期 SDK、旧 Driver 和预览回执均不能单独证明正式替代已经完成。

| 固定 Harness | `driver` | Paseo SDK Provider | 历史命令与现场回执 | 保留路径、调用方与原退役设想 |
| --- | --- | --- | --- | --- |
| Codex 0.153.0 | `codex` | 内置 Codex app-server | #4515 已验收员工 Web 真实对话、原线程 `/compact`、刷新回读、`/goal` 不可用、重启恢复和回退。原生 Shell、NetworkPolicy 数据面及跨会话隔离按各自验收记录。[命令回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4515#issuecomment-7328460335) · [恢复与回退回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4515#issuecomment-7339247370) | [Codex 正式采用与回退 #5978](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978) · 正式切换前，符合 §10.1 的原路径仍服务已准入的会话。验证 SDK 原生 MCP 替代 §11.2 的直连动态工具，保留内置 Provider 使用的 app-server。业务 SDK 的 Full Access 另见 §2.1。 |
| Claude Code 2.1.246 | `claude` | 内置 Claude | 员工 Web 已验证原会话 `/compact` 和刷新回读。上游将 `goal` 归为 Skill。[#4516 回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4516#issuecomment-7244962442) | [原Claude Native 退役计划 #5979，已取消](https://github.com/AgoraIO-Extensions/agent-infra/issues/5979) · 原目录默认 Claude Native。原路径的 Connection 工具依赖 Claude Agent SDK 0.3.246 的进程内 MCP server 和 Host 授权回调。退役前须替换生产默认路径并验收原生工具和受保护的 Connection，随后满足共同条件。 |
| OpenCode 1.19.6（ACP SDK 1.4.0） | `acp` | Generic ACP 启动 `opencode acp` | 当前锁定版本在 ACK 员工 Web 完成真实首轮和 `/review`，模拟受理响应丢失后按原键查回同一已完成执行，重登后可重放原结果。目录未提供 `/compact`，1.19.0 的新员工会话回退仍待验。1.19.0 的原会话 `/review` 回执保留为历史证据。[1.19.6 与回退记录](https://github.com/AgoraIO-Extensions/agent-infra/issues/4404#issuecomment-7340519463) · [1.19.0 历史回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4518#issuecomment-7194559706) | [原OpenCode 专用 ACP 退役计划 #5981，已取消](https://github.com/AgoraIO-Extensions/agent-infra/issues/5981) · 分别核对直接 ACP 的 `acp-loopback-v1`、旧绑定与回退，以及 SDK 旧自定义 ACP Provider。验证内置 `opencode` 的授权与恢复，保留自定义 Agent 所需的 Generic ACP。 |
| Pi 0.99.0 | `pi` | 内置 Pi RPC | 员工 Web 已验证 `/autocompact off`，模型调用为零。`/compact` 仅供发现。[#4517 回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4517#issuecomment-7153394430) | [原Pi 直连 RPC 退役计划 #5980，已取消](https://github.com/AgoraIO-Extensions/agent-infra/issues/5980) · 直接 JSONL RPC Driver 服务旧绑定、回退及 `pi-extension-loopback-v1` 的受保护 Connection 工具。退役前验证 SDK 原生 MCP 的授权与恢复。保留专属 Pod 的 companion 和内置 Pi Provider 使用的 RPC。原同容器本地 daemon 入口保持停用。 |

Registry 同时保存模板标识、当前镜像 Digest、Adapter 类型、Service/健康检查、capability 和 Owner 可配置的 env/Secret 键。每个模板的 `supplementaryInstruction` 只作为 capability 集合中的一个布尔键维护，不存在独立的第二声明源；缺失时按 `false` 处理，只有对应 Adapter 通过持久幂等 Conformance 后才能设为 `true`，不能按协议名称推断。补充指令按 Driver 分别开启：Codex 按 [§5](#5-platform-conversation-contract) 的 `turn/steer` 映射通过 Conformance 后首先开启；Claude、OpenCode、Pi 通过各自 Conformance 前保持 `false`，执行中消息按[工程 Spec §12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)排队。Owner 不选择或覆盖标准模板的 Adapter，也不能提交 Registry 未声明的 env/Secret。

源码提供多模板 `paseo-sdk-pod` 适配。只有部署实际选中 SDK 绑定时，调用路径才是 `Worker → 自研 RuntimeHost → @getpaseo/client → 会话私有的 Paseo daemon → Harness`。客户端与 daemon 均固定为 0.17.4，RuntimeHost 按模板选择上表的 Provider。[Driver Registry](../../packages/agent-runtime/src/provider-registry.ts) · [客户端版本](../../packages/agent-runtime/package.json) · [daemon 配置](../../deploy/runtime/paseo/config.mjs)
Worker 使用 RuntimeHost HTTP/SSE 合同。RuntimeHost 将平台 Conversation、generation 与其拥有的 Paseo Agent 绑定，
将本次操作的原生事件归入对应 Execution，重新连接时回读原绑定。平台授权业务操作，Sandbox 内的原生工具由 Harness 执行。外部 Connection 操作遵循[工程 Spec §13.5](SPEC-agent-infra-M1-engineering-architecture.md#135-platform-外部-connection-consumer-配置契约)。
SDK 客户端和 daemon 接管 Harness 启动、原生命令目录、会话交互和上游重连。Host 继续负责路径校验、逐次模型授权及代理、平台原会话绑定和故障收口。Pi Pod 的 companion 根据本次 permit 生成 Pi CLI 参数及 `settings.json`、`models.json`。Host 校验会话目录，并交付模型选项、工具许可、回环代理地址及短期代理令牌。代理随本次执行关闭。

Agent candidate Host 继续提供健康和签名就绪探针。按模板核对部署配置、就绪入口、回退和实际会话绑定。
Codex 退役前须关联正式切换的 ACK Web 对话、原生命令、带参 Skill、Connection、恢复、隔离与回退证据，
并核对旧绑定与未决操作。退役只移除该模板的专用实现。保留共用的 `SessionRuntimeDriver`、Host 业务授权、
`StandardMcpClient`、持久确认和原操作恢复。

Relay Key 仅在受保护的模型请求中使用。Paseo 持久化的启动配置只可包含非敏感配置。
各模板的开放能力取决于这条路径本身的 Conformance 与 ACK Web 验收。替换表中受保护的 Connection 适配前，须用该模板的原生 MCP 客户端验证同一用户、Agent 和会话的授权、凭据隔离、撤权、执行回执与 `unknown` 恢复。若改变凭据持有方或工具调用方，先按[工程基线](../../AGENTS.md#engineering-baseline)修订对应边界并完成架构评审。[现有 MCP 适配](../../packages/agent-runtime/README.md#protected-connection-mcp-compatibility) · [ADR-0019](../adr/0019-run-standard-mcp-in-protected-runtime-driver.md) · [实施规格 #4456](https://github.com/AgoraIO-Extensions/agent-infra/issues/4456)

现有 Claude 的 `paseo-sdk-pod` 使用固定的 Paseo 客户端、会话私有 daemon 和内置 Claude Provider。RuntimeHost 为每次文本或压缩执行单独开放模型代理，终态关闭代理。目录内的 `compact` 可接受空参数，完成依据为本次请求的手动压缩事件与模型回执。Paseo 将 `goal` 分类为 Skill，M1 尚未开放该调用。
Paseo v0.17.4 的公开会话协议支持 stdio、HTTP、SSE MCP，Claude Connection 所需的进程内 SDK server 和 Host 工具授权回调无法通过该协议传递。普通文本执行使用 Claude 的安全模式并关闭工具。浏览器执行须满足[工程 Spec §11.5](./SPEC-agent-infra-M1-engineering-architecture.md#115-browser-capability-边界)。Host 为该执行签发本地 HTTP MCP 网关凭据。Pod 在固定 Claude CLI 的最小模式下关闭内置工具，仅配置本次网关。模型请求按本次工具清单校验。网关在每次调用时检查会话绑定和外部操作授权，执行结束时关闭。最终回复中的报告沿会话结果文件链路交付。有效的 Connection 部署配置可用于核对普通消息的来源，Web 单独呈现工具缺失。
ACK 的单 Agent 预检可记录此路径的源版本、镜像、执行与目标。具名隔离候选的选择与采用按[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#具名-claude-paseo-浏览器隔离候选)。
原多模板目录采用 Claude Native，当时的生产原生工具验收由 [#4614](https://github.com/AgoraIO-Extensions/agent-infra/issues/4614) 跟踪。
[Claude 选项](https://github.com/getpaseo/paseo/blob/v0.17.4/packages/server/src/server/agent/providers/claude/options.ts#L45-L91)、
[原生 Query 装配](https://github.com/getpaseo/paseo/blob/v0.17.4/packages/server/src/server/agent/providers/claude/agent.ts#L4006-L4050)、
[MCP 协议](https://github.com/getpaseo/paseo/blob/v0.17.4/packages/protocol/src/messages.ts#L515-L519)、
[工程 Spec §13.5](SPEC-agent-infra-M1-engineering-architecture.md#135-platform-外部-connection-consumer-配置契约)。

标准模板的部署维护绑定包括 `templateId`、`imageDigest`、`driver`、`protocol` 及显式装配时的 `transport`。`driver` 必填，
只接受上表的 `codex | claude | acp | pi`，不接受测试 Driver `fake`。该绑定由平台维护的
Registry 和经准入的模板发布产生；Worker 按持久 candidate 的标准来源，以模板标识与
已准入的不可变镜像 Digest 唯一匹配，并同时校验 Driver 与模型协议/profile 一致。
缺失、未知、重复或歧义、模板/镜像不匹配及 Driver/profile 不符均拒绝，不按模型协议、
模板名称、镜像内安装包或原生响应推断 Driver。
上述唯一匹配适用于正式目录。具名 Claude 浏览器隔离候选及下节预览候选沿工程 Spec §10.4 核对部署事实，
按该节选择并冻结实际传输。已有 Session 的恢复和回读使用原绑定。

Worker 将同一候选绑定的 `driver` 交给原标准 Pod renderer，生成平台保留环境变量
`AGENT_INFRA_RUNTIME_DRIVER`，与原镜像 Digest 和版本化模型配置共同交付。Owner 的请求、
env/Secret、模型配置或 Skill 不能提供或覆盖 selector；Host 保留缺失/无效 selector 的拒绝，
不设置默认 Driver。自定义/self-managed 和未配置部署遵循原边界，不从空绑定选择标准 Driver。

同一已接纳模板标识和 Digest 的 Driver 不得静默变化。Driver 变更须经过已有模板/镜像发布、
配置修订和升级/恢复约束，不得热切 active/unknown Session；升级、回滚与会话控制仍遵循
[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级)
和本文的恢复契约。

标准 Runtime 的 active 配置只包含获准 Relay endpoint、模型、reasoning 和 Driver 能力，不含个人或 Agent 默认 Relay Key。当前 Worker 按 Execution 的冻结绑定解密原版本 Secret，经受认证的私有接口交付本次 Key。Host/Driver 仅在该执行内存中使用，不能跨用户或执行复用。模板只有真实镜像、Driver 和模型链路各自验证后才标记就绪；未就绪时目录显示原因并拒绝申请。执行材料、配置与迁移边界见[工程 Spec §10.7](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。RuntimeHost 不读取 ModelCatalog、平台模型密钥引用、Platform DB 或部署解密 keyring。Connection 安装引用另按[受保护客户端边界](SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)处理。

标准模板的模型协议与原生 Driver 协议是不同边界。SDK 路径的 Codex 使用 Responses，Claude、OpenCode 与 Pi 使用 Messages。部署预检按获准范围验证模型端点。[模板协议绑定](../../deploy/ack/paseo-template.mjs)
Host 只消费 Worker 已验证的
版本化配置并校验它与部署固定 Driver 绑定一致；profile 的来源、认证、版本兼容和候选回滚
统一遵循工程 Spec 的[标准模板模型配置](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。

#### 3.1.1 Paseo stdio 预览候选

Host 内的 SDK 会话实现可复用，[1.0 范围](../prd/PRD-agent-platform-M1.md#4-标准模板)只取 Codex。
[原生命令与已安装 Skill](../prd/PRD-agent-platform-M1.md#113-原生命令与已安装-skill)、
[Skill Hub](../prd/PRD-agent-platform-M1.md#115-skill-hub) 和
[Connection](../prd/PRD-agent-platform-M1.md#9-connection-集成) 沿用各自的产品合同。
选择与撤下遵循[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#codex-的-paseo-发布与预览)，
原生工具入口遵循[工程 Spec §13.5.4](SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)。
[#5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 本次仅在 p3 具名 Codex 新会话使用
[限定的通道核验](SPEC-agent-infra-M1-engineering-architecture.md#p3-codex-候选的通道核验)。
原候选矩阵固定使用 Paseo 0.17.4 的内置 Provider。Codex、Claude Code、Pi 和 OpenCode 依次对应
`codex`、`claude`、`pi`、`opencode`。固定版本、命令与 Skill 见
[§5.3 候选矩阵](#paseo-stdio-候选的命令与-skill)，验收见 [§5.4](#54-独立验收与实施交接)。

- Platform 沿 §2 的身份、授权、受理及读回路径工作。Worker 仍为唯一投递方，装配已验证的镜像、
  工作区与受控 Skill，签发原执行授权并按 fence 保存规范化事件。RuntimeHost 用固定的
  `@getpaseo/client` 与同版本会话专用 daemon 交互，将原 Conversation、generation、Execution
  关联到唯一的 Paseo Agent、原生会话及本次操作。daemon 管理 Harness 生命周期，Harness 提供
  真实目录、原生命令、Skill 与 MCP 请求。仅 Host 用会话级 `mcpServers` 声明镜像内单一固定 stdio
  程序，程序在专用本地通道复制字节。Host 以原许可控制通道，按原执行与操作授权由其
  `StandardMcpClient` 唯一发送，Connection 独立决定外部授权、执行与结果。保留原模型协议、
  逐次模型授权、事件、审计及恢复合同。
- 启动、恢复和投递时比对部署绑定、实际镜像与发行版本、Provider 来源与标识、模型及原会话。
  OpenCode 的模板 Driver 标识 `acp` 不能单独选定 Provider。候选只接受内置 `opencode`，
  排除[旧 daemon 配置](../../deploy/runtime/paseo/config.mjs)中的自定义 `agent-infra-opencode`
  和直接 Generic ACP Driver。Claude 保留具名候选的准入，现有文本、压缩或浏览器证据不能开通
  Connection。对所验候选须验证真正启动了受控 stdio 程序、完成发现和请求往返，不能只检查 SDK
  类型或能力标志。p3 验证实际链路和原操作，进程、双向句柄与启动门的强证明仍记为未通过。
  其他接入保留原强证明。缺少实际功能证据时保留具体缺口，不修改上游、不回落到其他 Provider。

### 3.2 自定义 Agent

| `interactionMode` | 入口与数据归属 | M1 接入规则 |
| --- | --- | --- |
| `self-managed` | 镜像负责交互应用、协议、Session、事件和历史 | 不进入 Platform Conversation Contract；Owner 必须在自有身份入口和平台身份入口中选择一种，并只发布对应路由。自有身份入口由镜像服务端鉴权；平台身份入口必须经过 Auth Gateway，详见工程 Spec 14.3 |
| `platform-adapter` | 平台负责 Web/API/企微入口、身份、Conversation、Execution、事件和历史 | `protocol` 必须是 ACP，并通过 Generic ACP Conformance Suite |

`platform-adapter` Manifest 未声明 ACP 时创建失败或升级被拒绝；实际 ACP 兼容性在创建或升级的 Workload 启动后验证。M1 不为未知协议增加专用 Adapter。

custom ACP 的 Session 输入和 Owner Secret 物化遵循工程 Spec
[10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定)、
[10.6](SPEC-agent-infra-M1-engineering-architecture.md#106-环境变量与-secret)。它复用平台的身份、
会话、事件和控制授权，不建立第二套 Session 权威，不消费标准模板 V4 模型投影或平台 Relay Key。
Host readiness 不调用模型或工具。custom 业务使用工程 Spec
[10.7](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置) 规定的独立版本化契约，
不得据此给标准模板降级，Store 内部协议标记不等于 HTTP 版本。

标准模板按实际验证范围核对第 11 节的任务与模型、工具采集，不从原生协议名推断能力。自定义 Agent 的任务 API、观测和 Eval 复用以实际接入验证为准；Agent 管理 API 可用不代表 `self-managed` 已兼容平台任务协议，其自有会话不纳入本 Contract。

`self-managed` 的应用接口由镜像负责，但 StatefulSet、Service、Ingress 和 NetworkPolicy 仍只由 `platform-worker` 调谐。自有身份入口不经过 Auth Gateway，也不获得可信平台身份或撤权上下文，账号生命周期由 Owner 的身份体系负责；平台身份入口必须经过 Auth Gateway。网络与鉴权细节见工程 Spec 14.3。

### 3.3 执行目标注册与投递

固定 Driver Registry 决定 RuntimeHost 内可运行的 Driver。可被 Worker 派发的执行目标按
[工程 Spec §9.2.3](SPEC-agent-infra-M1-engineering-architecture.md#923-外部服务接入契约)登记；
托管实例通过就绪验证后发布当前绑定，外接实例通过声明能力的 Adapter 接入。
平台通过该接口消费外接能力，供应方负责实例部署。Agents Anywhere 的 HCI 部署职责见
[工程 Spec §21.2.2](SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。
Worker 认领同一 Execution 的 outbox，在投递前重验目标、实例版本和使用者。RuntimeHost 接入继续验签 Execution Grant；
经外部服务 API 接入时，由受信 Adapter 在平台执行边界核验绑定并以当前授权主体调用供应方，供应方独立校验设备及 Runtime 归属。
外部会话与任务引用按供应方实例隔离，同名设备或重连的旧进程不能替换已有绑定。
读回核实实际工作区，按供应方能力续接、取消与恢复；回执未知时沿原操作核实，平台 SSE 仅发布已保存事件。

## 4. Runtime Manifest

自定义镜像通过固定 OCI Image Label `io.agora.agent.runtime.manifest` 提供 JSON Runtime Manifest。ImageRegistryAdapter 只为已准入的不可变 Digest 返回 OCI config 和该 Label；具体 Registry、credential、签名与扫描政策不进入 Runtime 契约。平台必须在解析前拒绝超过 64 KiB 的 UTF-8 Label，并使用最大嵌套深度为 8、能够检测重复键的 JSON Object 解析器读取；根对象或任意嵌套对象存在重复键时，在 Schema 校验前拒绝。M1 只接受整数 `schemaVersion: 1`，根对象以及 `service`、`health`、`capabilities` 对象中的未知字段均拒绝。创建、升级和测试使用[版本化 Manifest 契约](../../packages/contracts/src/workload/runtime-manifest.ts)。

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 必填；M1 只接受整数 `1` |
| `interactionMode` | 必填；`self-managed` 或 `platform-adapter` |
| `protocol` | `platform-adapter` 必填且只能为 `acp`；`self-managed` 必须省略，出现时拒绝 |
| `service.port` | 必填；整数 `1..65535`，Agent Service 和健康检查使用的容器端口 |
| `health.path` | 必填；必须是以单个 `/` 开头的 origin-form 本地 HTTP 路径，其余字符只允许 ASCII 字母、数字、`/`、`.`、`_`、`~` 或 `-`；拒绝 `//`、`.` 或 `..` 路径段、反斜杠、`%` 编码、外部 URL、查询参数、片段、控制字符或凭证。平台使用校验后的原始路径和固定 Agent Service origin 构造探针请求，不再解码或规范化，且禁止跟随 HTTP 重定向 |
| `capabilities` | 可选 Object；允许既有布尔能力 `modelSelection`、`attachments`、`resultFiles`、`connection` 和 `supplementaryInstruction`，以及版本化 `browser` 声明；缺失布尔键按 `false`。Browser 声明只描述候选能力和限制，必须与真实 Browser Runtime probe 取交集；仅 `platform-adapter` 读取，`self-managed` 的声明忽略 |

Owner 不在产品页面填写协议、端口或探针。创建或升级时，Runtime 按以下顺序验证：

1. 读取并校验 Manifest Schema、字段约束和交互模式，以及创建时与 Owner 申请选择、升级时与当前 Agent 的一致性。
2. 候选 Runtime 健康后，对 `platform-adapter` 执行 Generic ACP 核心探测。
3. 核心探测通过后，再探测 Manifest 声明的可选 capability；平台展示能力取 Manifest 声明与实际探测结果的交集。

第一步失败时不请求部署候选 Runtime；核心探测失败时整个 Runtime 验证失败，可选 capability 探测失败时只把对应能力记为不支持。Base Image 可以提供生成辅助，但继承关系不赋予 capability 或准入资格。

候选修订、Workload、健康检查、路由切换、失败清理、PVC 和回滚机制只在工程 Spec 的[模板与自定义镜像升级](SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级)与[自定义 Agent Runtime Manifest](SPEC-agent-infra-M1-engineering-architecture.md#105-自定义-agent-runtime-manifest)中维护。

候选 Runtime 的 V1 就绪与能力探测使用独立 Workload Readiness Grant，保留 Host 的 Browser
装配、发布时钟与执行上下文更新或失效语义。Driver 的 capability 读取无副作用，Host 必须在
调用它前校验本机 Workload 绑定。候选探测不使用业务 Session，也不开放任务提交或事件查询。
V1 与控制归档只读 V2 的行为边界见工程 Spec 的
[服务端授权上下文](SPEC-agent-infra-M1-engineering-architecture.md#93-服务端授权上下文)。

### 4.1 内部 Runtime Service 映射

Worker 到 RuntimeHost 的原业务、控制和就绪检查沿既有 Workload Service、端口和 Manifest，
使用 [工程 Spec §8.3](SPEC-agent-infra-M1-engineering-architecture.md#83-内部接口) 的集群内
HTTP。服务调用校验 service token，签名 readiness 核验可用性，业务与控制操作各自验证对应的
Grant。NetworkPolicy ingress 只放行 Worker，且只在已证执行 NetworkPolicy 的运行形态上成立（工程 Spec
[§10.1“运行形态与调度”](SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)）。Connection 安装使用
[工程 Spec §13.5.6](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)
限定的 HTTPS listener 及 Worker TLS 回读。

**Agent 级 candidate/verified Workload。** 令 `N = agent-` 加可信 `agentId` 的 SHA-256 十六进制前 32 位（`workloadResourceNameV1`，见[现有命名函数](../../apps/platform-worker/src/kubernetes-runtime-comparison.ts)），`NS = workloadInput.policy.namespace`。`P` 取对应 candidate/verified deployment 的 `service.port`；readiness 取该候选 Manifest 的同一端口。

| 路径 | origin | 不变门禁 |
| --- | --- | --- |
| business | `http://N.NS.svc:P` | 只在 ready 时消费 candidate，仍校验实际 ownership、Workload readiness 和新 Turn 容量 |
| verified control | `http://N-probe.NS.svc:P` | 取原 verified deployment，`observeVerifiedControl` 成功后才返回路由，保留独立控制 Grant |
| candidate health / signed readiness | `http://N-probe.NS.svc:P` | 分别验证原 `health.path` 和 `/internal/runtime/v1/readiness`，不授予业务准入 |

准确消费者为 `createProductionConversationRuntimeResolverV2`（[conversation resolver](../../apps/platform-worker/src/conversation-deployment.ts)）、`createWorkloadRuntimeProbeV1`（[readiness 装配](../../apps/platform-worker/src/workload-deployment.ts)）及 `createKubernetesRuntimeAdapterV1`（[Kubernetes Adapter](../../apps/platform-worker/src/kubernetes-runtime-adapter.ts)）。Adapter 已创建 `N` 和 `N-probe` 两个 ClusterIP Service，共用 Workload 的 `service.port`；候选阶段 `N` selector 为 `closed`，`N-probe` 选中候选 Pod。`closeAgentAtFence`（[cleanup](../../apps/platform-worker/src/kubernetes-runtime-cleanup.ts)）关闭主路由时保留合规的内部 probe 路由；probe 漂移可被移除，不能保证任意故障下 control 都可达。verified 观测失败必须继续 unavailable/unknown，不能把候选误当旧执行目标。

**kubelet 探针与 Worker 验证分离。** Adapter 的 `readinessProbe.httpGet` 使用 HTTP；`hasDriftedPodSpec`（[Pod drift 校验](../../apps/platform-worker/src/kubernetes-runtime-pod-validation.ts)）按 HTTP 比较 scheme、原 path/port 与禁止覆盖项；部署注入的固定 placement 属于期望规格，其他来源的调度字段仍按漂移处理；现存对象的逐 Agent 采用与保留态见 [工程 Spec §10.1“运行形态与调度”](SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)。该探针只判断容器可用性，不携带 service token 或 Grant；promotion 和 Runtime 调用仍须经过 Worker 的精确 origin 与 signed readiness。

**业务 Session Sandbox。** Agent 级上述现状不能证明平台会话已按独立 Sandbox 路由。Session 的分配、Service、存储形态、resourceFence、逐资源 UID/version 与可选 StatefulSet 以 [Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定) 为准。Worker 只消费该分配已有 Service 的实际 DNS/端口 `http://<sandbox Service>.NS.svc:P` 与原 Session/Sandbox/代次绑定，不套用 Agent 级 `N`/`N-probe`，不新增 Sandbox probe Service，不让两个 Session 共享后端。缺少有效分配时拒绝该路由，不能回退到 Agent 级 Service。

### 4.2 Browser Capability

Browser Capability 使用 `packages/contracts/src/runtime/browser-capability.ts` 的版本化契约，分为 Manifest declaration、Runtime probe projection 和后续 Platform/API projection。当前交付的 OpenAPI 是内部 Runtime probe；Platform/API consumer 仍须在现有认证上下文中解析 Agent、Conversation、Session generation、fence 和 Grant 后再暴露 projection。可用投影必须同时包含 Chromium/Playwright provenance、操作类别、域和资源 policy，以及不可伪造的 conformance receipt；不可用投影必须返回脱敏状态、稳定错误码和 retryable 属性。

Manifest declaration 不能证明浏览器已装配或可用。Worker/Host 只有在当前 Session-owned Sandbox 内的固定 Browser Runtime 完成 probe 后，才能把声明与实际结果取交集并向 Platform 返回 `available`。该契约不创建 Browser 专用调度器、不改变 Conversation/Execution/Sandbox 权威，也不把 BrowserContext、Cookie、Storage 或原生页面标识暴露给 Platform API。

生产接收路径沿现有 signed readiness binding 传递准入后的 Manifest Browser declaration；RuntimeHost 返回的本地 probe evidence 只在同一 Agent、workload revision、fence 和 immutable image digest 下与该 declaration 组装。缺少 declaration 或 probe、binding 不匹配、receipt 过期或跨 Sandbox/镜像时，保持不可用状态，不能由查询参数、env 或 Owner 字段选择 `available`。

具名 Claude Paseo 候选的浏览器准入与现场回执遵循
[工程 Spec §11.5](SPEC-agent-infra-M1-engineering-architecture.md#115-browser-capability-边界)。
新业务由 API 与 Worker 核对当前采用完成回执，候选撤销沿原签发方和 Host 核实授权失效。见
[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#具名-claude-paseo-浏览器隔离候选)。

## 5. Platform Conversation Contract

Web、任务 API、托管渠道和 Eval 执行复用同一 Platform Conversation Contract；Runtime 不另建身份、任务队列或 Eval 状态权威。Contract 定义以下语义，不暴露具体 Runtime 协议：

- 为 Platform Conversation 创建或恢复原 Runtime Session。
- 将 Platform 已持久化的消息/任务 Execution 提交为一个带已固化有效模型选择的 Turn，并接收 accepted/busy/rejected/unknown；平台受理和 Runtime 接受是不同阶段，Host 不创建平台 Execution。
- 停止当前 Turn，以及在 capability 支持时提交补充指令。
- 查询 Session 和 Turn 状态。
- 订阅并归一化文本、思考过程、状态、文件、完成和错误事件；实际模型/工具事实按 8.5 生产，不把自由文本摘要当作可信操作结果。思考过程的事件版本与读取边界见[工程 Spec §8.2](SPEC-agent-infra-M1-engineering-architecture.md#82-sse)。
- 探测模型、附件、结果文件、Connection 和补充指令 capability；Browser Capability 的内部 probe 另由 §4.2 的版本化契约定义，尚不等同于 Platform/API Agent projection。

`packages/agent-runtime` 实现 RuntimeHost 深 Module 和四个固定 Runtime Driver；`apps/agent-runtime-host` 只负责 Agent Pod 内的进程入口、依赖装配和 HTTP/SSE 接入。worker 侧 RuntimeHost Client Adapter 只依赖版本化 Host Contract，不依赖该 package 或任何 Native/ACP library。Agent Service 对 `platform-worker` 始终提供同一内部 HTTP/SSE Interface。

标准模板新 Execution 使用 `RuntimeHostV4` submit：保留 `RuntimeInputV1` 和 `RuntimeSelectionV1` 的 `modelOptionId`/`reasoningLevel`，继承 V3 的 Session 恢复与 Grant 屏障，另由 Worker 通过独立私有字段交付本次 Relay Key。交付须验证服务身份并保证传输保密。[原业务通道](#41-内部-runtime-service-映射)的现状与限制见[工程 Spec §10.7](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。持久 Execution、outbox、业务 Grant 和 Host 请求摘要只绑定 Key 用途、引用与版本，不保存原值或摘要。Host 在 Driver 副作用前校验选择、Grant、Execution、版本和 operation/fence；重投必须使用相同选择与 Key 版本，否则冲突。RuntimeHost/Driver 不查询 Platform DB、当前默认项或个人设置。标准模板的旧 submit V1–V3 仅处理已受理执行及历史恢复，不能以静态 Pod Key 接纳新业务执行；版本退役遵守独立兼容门禁。原模型选择语义见 [ADR: 将 Execution 有效模型选择绑定到 Runtime submit](../adr/0004-bind-execution-model-selection-to-runtime-submit.md)。

固定 Driver 只使用 Agent Pod 已装配并通过候选配置验证的 active Runtime 配置，把 `modelOptionId` 映射为原生模型，并校验 `reasoningLevel` 属于该选项允许集合。Driver 必须在启动下一次原生执行的协议点显式应用两者；映射缺失、reasoning 不支持或原生协议不能保证应用时，返回稳定且脱敏的 `RUNTIME_MODEL_SELECTION_UNSUPPORTED` rejected 结果，不能静默使用进程默认值、其他模型或其他 reasoning。该失败不产生原生 Turn 副作用，也不暴露 endpoint、credential、原生协议帧或供应商错误正文。

同一 Conversation 与 generation 的原生会话中，若已有 Turn 的原生会话启动或 Turn 提交受理结果无法确认（Driver 已持久标记受理不明，或残留的已准备 Turn 提交操作不属于当前进程内仍在进行的调用；stop 等可由原请求重放收敛的中断类操作不计入），该会话不再接受新 Turn。Driver 必须在任何原生副作用前，对不同 `executionId` 的新 submit 返回稳定且脱敏的 `RUNTIME_SESSION_BLOCKED` rejected 结果，并与该操作原子持久化；同一 Execution 的重放仍按原 operationId 返回 `unknown`。该结果不可重试，不是 Session 恢复失败的证明，不触发代次隔离，也不能以新的原生 Session 替代；旧 submit V1 的结果枚举不扩展，保持原有失败关闭。Worker 的收敛见 [§7.3](#73-重启恢复)，决策见 [ADR-0029](../adr/0029-reject-turns-on-acceptance-unknown-native-session.md)。

Driver 在本次 Turn 的原生提交点之前失败时，可以显式声明本次 Turn 未提交（`not_submitted`）。原生提交点指 Codex `turn/start`、ACP `session/prompt`、Claude 首条 Query 消息和 Pi `prompt` 请求。声明须同时满足三点：失败发生在原生提交点之前；本操作的 Driver 持久记录从未写入，或已在声明前删除；本次 Turn 没有产生原生 Turn 副作用。声明带有失败阶段：附件读取为 `file_input_unavailable`；其他提交准备为 `session_preparation_failed`，例如附件物化、原生进程启动或会话恢复、提交前的 Grant 复核。

- RuntimeHost 先按同一操作只读核实 Driver 没有该操作的记录，再把稳定脱敏、可重试的 `RUNTIME_TURN_NOT_SUBMITTED` rejected 结果连同阶段与该操作原子持久化。该结果是 Driver 在提交边界之前给出的显式证据，不属于下文禁止的无证据回填。
- 以下情况不声明，仍按原规则处理：平台明确拒绝附件（`RUNTIME_FILE_INPUT_REJECTED`）；原生提交点之后的超时、断连或进程退出；Driver 记录仍在或查询不确定；Session 恢复被原生 Runtime 明确拒绝（`RUNTIME_SESSION_RECOVERY_FAILED`）。旧 submit V1 和原生 Skill 命令的结果枚举不扩展，保持原有失败关闭。
- 相同 fence 的重放返回原结果。携带更高 Execution fence 和新业务 Grant 的同一操作重新进入已准备状态并再次执行；执行前仍须通过 Grant、fence、请求摘要和 Driver 记录缺失的全部核实。V3 状态核实把该结果报告为 `not_found`。
- Worker 的重提与终止见 [§7.3](#73-重启恢复)，决策见 [ADR-0034](../adr/0034-not-submitted-turns-and-wall-clock-recovery-budget.md)。

OpenCode/Generic ACP 与 Pi 的原生会话若在启动时固定模型认证，相邻 Execution 即使选择同一模型也必须检查 Key 版本。不能在已验证传输边界内为本次执行换 Key 时，先退役并排空旧原生 handle，再用原 Session 与本次 Key 重建；不能证明排空或保留原 Session 时拒绝，不将旧 handle 的 K1 用于新执行 K2 或另一用户。Codex/Claude 的本地传输也按原 Turn/Query 及 Key 版本验证，不能仅凭模型选项相同复用父进程中的旧 Key。

Codex 的模型切换前置压缩继续使用上述有效选择，具体要求见 [8.5.2](#852-codex-模型切换前置压缩)。
提交前的选择校验拒绝与原生 Turn 接受后的压缩失败分别记录：后者按真实 Turn 的失败或
unknown 收敛，不能回填为未创建 Turn 的 rejected，也不能因零模型请求就推断 Turn 未发生。原生提交点之前的显式未提交声明见上文。

Claude Native 使用固定版本的官方 Claude Agent SDK。每个 Conversation/generation 的 Query、
工作区和原生持久目录保持独立；SDK 的用户配置、权限默认值及产品 Session 管理不能覆盖本仓
身份和隔离要求。每次 submit 显式应用有效选项的模型和 reasoning，并绑定其 endpoint 与
本次 Execution Key 版本；只调用 `setModel()` 不构成 endpoint/Key 已切换的证明。需要重建 Query 时，
在无活跃 Turn 的边界退役并排空旧 Query/进程，再携带新模型配置恢复原 native Session，保持原生
Session ID、Host 映射和平台 Conversation 连续；退役失败时拒绝新 Turn。旧 Query 的迟到退出
与事件不能改变新 Query 的状态。模型配置或 Key 版本变化时按原执行持久绑定拒绝不匹配的恢复，不能用新
配置或新 Key 重放尚未确定结果的旧操作。

Claude 的真实凭证和供应商错误正文在原生持久化前处理，具体准入、传输与退役规则见
[工程 Spec §10.10](SPEC-agent-infra-M1-engineering-architecture.md#1010-claude-原生模型传输边界)。

Claude 的持久请求、accepted/unknown、状态和恢复继续遵循 §§7–8；SDK 恢复原 Session 不等于
证明某次提交未执行，缺少可靠原生证据时不得盲目重投。可选补充指令只在所选 SDK 的队列取消
与本仓持久去重均通过 Conformance 后启用，不能依赖未验证的可选方法。核心 Driver 验收包含
真实文本、模型切换、停止、原 Session 恢复和双用户隔离；文件及 Connection 的完整模板验收
仍须分别完成，核心 Driver 通过不能提前开放尚未验收的产品能力。

`platform-adapter` 自定义 Agent 的模型选择 capability 只表示 Generic ACP 可以读取 Runtime 当前提供的模型选项和默认项，并把使用者选择转交给 Runtime。选项内容、Base URL 和凭证属于自定义 Runtime；Owner 通过平台配置的相关 env/Secret 遵循工程 Spec 10.6 的通用规则，Adapter 不从 Runtime 的模型选项读取或保存凭证，也不把它们复制到标准模板模型配置。提交 Turn 前，Adapter 必须确认所选模型仍在 Runtime 当前返回的选项中；能力缺失或选项已失效时不展示或拒绝该选择，不能回退到其他模型后静默执行。

标准模板的有效补充指令能力取 Registry 声明与 Adapter Conformance 结果；`platform-adapter` 自定义 Agent 取 Manifest 声明与实际探测结果的交集。缺失、声明为 `false`、探测失败或不能保证 `messageId` 持久去重时都按不支持处理，只影响补充指令分支：执行中消息改按[工程 Spec §12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)排队，排队已满才返回繁忙，不使 Agent 创建失败。

Codex Driver 把补充指令映射为固定版本 app-server 的 [`turn/steer`](https://github.com/openai/codex/blob/41e22fee981a63b3698df7ed36bad393cda24715/codex-rs/app-server/README.md)：

- `threadId` 取原 Conversation 已绑定的原生 thread；`expectedTurnId` 取该 Execution 已持久的原生 Turn ID，必填，不能留空或改用当前活跃 Turn；`clientUserMessageId` 取补充指令的 `messageId`；`input` 只含该消息的文本和经 Grant 授权的附件。
- 返回的 `turnId` 与 `expectedTurnId` 一致时，才持久为 accepted。
- app-server 以 invalid request 明确拒绝时（无活跃 Turn、`expectedTurnId` 不符，或当前 Turn 为 review、手动压缩等不接受 steer 的类型），Driver 持久化 rejected 并返回稳定脱敏的拒绝原因；Platform 按工程 Spec §12.5 把该消息转入排队。
- 请求超时、断连或进程退出时保持 unknown，按原 `messageId` 恢复查询，不重复提交 steer。只有原生历史能证明存在 `clientId` 等于该 `messageId` 的 userMessage 时才确认 accepted；无法证明时继续 unknown，不推断为 rejected。
- Conformance 覆盖持久去重、同一 `messageId` 重放返回原结果、明确拒绝与结果不明的区分，以及与 stop、Turn 终态的竞态。通过后 Registry 才为 Codex 声明 `supplementaryInstruction: true`；其他 Driver 各自完成同等 Conformance 后再开启。

### 5.1 命令与 Skill 目录及调用

本节细化 [工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界) 与 [工程 Spec §11.6](SPEC-agent-infra-M1-engineering-architecture.md#116-skill-hub版本绑定与-worker-装配)。Hub 来源的目录与调用要求不可变 Skill Version、Agent Version 绑定和 Worker Applied。Agent 自有来源遵循 [§7.1.1](#711-新会话的-agent-维护文件)；#992 的 Web 会话 command/skill 消费这些同一修订，不建立第二套目录或绑定。固定 Driver 的能力目录是受控装配与原生实际发现的交集，不动态发现 Driver。平台控制保持既有入口，命令目录不能注册第二个停止、补充指令或重新生成实现。

| 契约 | 最小语义 |
| --- | --- |
| 发现 | 按当前主体、Agent、Conversation、Runtime/配置修订及受控 Skill 包摘要绑定目录修订；返回不透明能力 ID、类别、说明、显示来源/版本、参数描述、只读/产生 Turn/改变状态类别和可用性。原生路径及会话 ID 只留 Host。读取失败不返回伪造空目录 |
| 参数 | 固定命令使用逐项类型、必填与长度约束；仅有原生 argument hint 的 Skill 使用有界文本参数并标明其不是类型 Schema。参数不作为 shell/argv、路径或身份字段拼接，不允许选择运行目录或任意原生方法 |
| 选择与提交 | 调用方只提交能力 ID、目录修订、参数和幂等键；业务作用域由当前认证及目标资源服务端解析。服务端重验来源、版本、当前权限与能力可用性，Driver 再按固定绑定核验。未知、失效、越界、参数错误、繁忙和协议不支持分别返回稳定脱敏原因，不回退普通文本 |
| 目录变化 | 原生变化通知只使缓存失效，重新读取后生成新修订；无通知的模板在提交前重新核对。过期选择要求重新确认，不追随同名新包。已受理调用保留原版本，版本不可用时失败或待核实，不改用新版本重放 |
| 结果 | 只读命令返回获准字段及读取时间；其他调用沿同一 Execution/规范化事件报告受理、运行和终态。命令/Skill 标识与版本关联到原执行；内部路径、供应商错误、Skill 全文和普通参数不进入审计或遥测 |

命令目录的副作用分类与版本兼容遵循
[工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界)。
固定原生目录的 `argumentHint` 或 `input.hint` 经受控字段校验后，以有界文本提示进入新版本
投影，不能只参与摘要后丢弃，也不能据此编造类型、必填或默认参数。已知固定命令仍使用
逐项类型约束；Web 保留用户填写的获准参数交正式调用校验，不静默清空或作为普通消息发送。

目录不可枚举其他主体的 Session、路径或内容；使用权、读取权与执行权分别检查。受控来源记录由部署可信配置产生，不接受模型、Skill frontmatter 或浏览器自报。Skill 参数、说明和内容都不是授权；嵌套资源、脚本、符号链接及原生自动发现须受既有文件与装配边界约束。只读发现不执行 Skill 脚本、模型请求或业务工具。

原生元数据读取的用途、当前政策、证明和期限以
[工程 Spec §9.3.1](SPEC-agent-infra-M1-engineering-architecture.md#931-原生元数据读取授权)
为唯一授权合同。API 先按受认证主体/channel 定位 Conversation，再限定其中的原 Execution；
代次取该 Execution 的持久记录。当前 Conversation 的 Host ref、当前 Agent 配置及模型
修订不能证明旧执行的 Host/native 配置。Worker/Host 只从唯一原持久绑定解析
`originalHostScopeRef` 及实际 native ref/thread/config；缺少或矛盾时返回 unavailable，
不建立新会话或换绑。公开 selector 不允许请求者指定这些字段。

### 5.2 调用生命周期与兼容

只读 metadata 的内部 HTTP 例外及原请求/实例边界遵循 [工程 Spec §4.1](SPEC-agent-infra-M1-engineering-architecture.md#41-部署单元)。

- 只读能力沿原 Session 的受限查询返回投影，不创建 Session/Turn、不恢复业务、不改变平台任务状态。未装载、不可用或无法核实分别返回，不能把 `notLoaded` 当作原任务已停止；当前读取权限失效时不返回结果。

目录读取的内部拒绝结果只包含原响应绑定与有限原因 `projection_unsupported` 或 `session_not_loaded`。
Host 先核对证明和原会话绑定。明确缺少所请求的投影 reader 时可返回前者。只有原 Driver
明确确认该原会话未装载才能返回后者，普通过程错误与无法核实的状态沿用现有不可用。
原因与成功投影共用 Host 最终复核、Worker 回读绑定和当前确认、API 交付前复核。
公开响应映射见 [工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界)。

metadata-only concrete context 保留原同步护栏，新增显式异步当前确认：

```ts
type CodexNativeCommandReadContext = Pick<
  RuntimeOriginalEvidenceReadContext,
  "signal" | "expiresAt" | "assertCurrent"
> & {
  readonly nativeSessionRef: string;
  revalidate(): Promise<RuntimeOriginalEvidenceBinding>;
};
```

该签名仅用于具体原生 metadata 读取；`RuntimeOriginalEvidenceReadContext` 的同步
`assertCurrent` 与 recovery 的 commit 保持原义，不用恢复 factory 构造读取权。
Host factory 先消费当前获准结论和真实原绑定，异步 revalidate 沿可信内部链重验并更新
本次 request 的局部确认状态；拒绝或不可确认则永久失效并 abort。同步 assertCurrent 只核
这个局部状态及本机原绑定/配置/进程，不隐藏远程 Promise，不把旧 allowed 当当前授权。

Driver 在开始 native metadata 请求前、每个相关 await 后及最终返回前显式等待 revalidate，
随后核返回的原主体/范围等于最初绑定，并再次检查 signal、固定期限、原配置、进程和
Skill epoch。范围不会因当前权限扩大而换成另一原执行。原同步 RPC/config callback 继续
执行本地护栏；新进程的 initialize、config/read、模型 profile 核验、固定 extraRoots/set 及
thread/read、skills/list 等等待边界同样受当前读取确认约束，不能只在公开方法尾部补一次。
等待当前确认也受同一 signal/deadline 约束，不续期、不序列化函数，不返回结果后补验。

同一次 I/O 的完成边界遵循 [Spec §9.3.1](SPEC-agent-infra-M1-engineering-architecture.md#931-原生元数据读取授权)。
metadata Driver 可用私有 guarded-read primitive 完成该序列：I/O 完成后核本机原绑定与限额，
执行受信同步 finalizer，再显式 await revalidate，核返回原主体/范围及本机状态后才返回。
finalizer 不得返回 Promise/thenable、执行工具/模型/业务或写持久状态，不得提前交付或缓存结果。
只做无 I/O 同步解析的 helper 应合入 finalizer，或直接尾返回同一完成边界；有额外异步依赖时
仍须独立真实复核。已缓存 RPC handle 的 `Promise.resolve` 可改为同步取得 handle 及原同步护栏；
真实 executor/RPC 初始化、配置/目录读取和最终返回前的当前确认仍保留。

该 primitive 不保存 allowed/revision 闭包或跳过复核标志。同步投影期间发生的当前事实变化，
由其后的真实查询及原绑定/epoch 比较拦截；范围、配置、进程/Skill epoch 变化、认证/政策不可确认、
期限或取消仍使原 context 永久失效。不能直接删除投影后的 guard 或只换成 `assertCurrent`。

原生请求失败、撤权/账号或所用凭证失效、期限/abort、等待期间原范围/config/process/epoch
变化、当前确认依赖失败、返回前拒绝及迟到响应均须有真实入口负向测试。API 结果交付与
请求关联失效统一遵循 [Spec §9.3.1](SPEC-agent-infra-M1-engineering-architecture.md#931-原生元数据读取授权)，
不另设恢复路径。受控、原 native 与浏览器证据按 [§5.4](#54-独立验收与实施交接) 分别验收。

- 产生 Turn 的 Skill/命令复用现有 Message/Execution/outbox；不产生回答但改变原生状态的命令也绑定一个持久 Execution 与命令输入，复用同一调度及事件链，不伪造用户聊天消息或模型回答。活跃、等待或 unknown 占用下返回 busy，不插队、不转成补充指令，也不进入工程 Spec §12.5 的消息排队。
- 受理时冻结能力/目录/包修订、参数摘要、原主体/Agent/Conversation、模型选择及 Key 引用版本；幂等键沿既有作用域使用。同键同输入回读原结果，同键不同内容冲突；业务原文按普通消息权限保存，审计只保留必要元数据。
- 调用前按 §§7–9 校验当前业务授权、原执行范围、Session/generation/fence 和操作绑定。目录修订不替代 Grant，Skill 不增加工具权限；当前权限扩大不能扩大旧执行，权限缺失或依赖不可确认时拒绝新副作用。
- RPC ACK 只证明该接口接收；按原生终态及已持久事实判定完成。Skill 加载证据绑定所选包及真实加载机制，工具效果另按 §8.5 核对。参数合法但原生拒绝、模型/工具失败、无加载证据及结果不确定分别保留，不能以文本中的“完成”补证。
- 停止、撤权、响应丢失、Worker/Host 重启和 SSE 重连只沿 §§7–8 的原执行、原操作、journal、游标与 ACK 恢复；不因重新获取目录而重发。停止 ACK 不释放未核实占用，外部效果不自动撤销。缺少原生幂等/状态证据时保持 unknown，不能用新 Session、Turn、Key 或同名 Skill 重试掩盖不确定性。
- 旧版本不理解新增输入时显式拒绝；升级只在原生占用排空且兼容验证通过后生效。历史结果仍按原主体读取，原执行恢复继续使用已冻结版本及既有控制授权；本节不更改原控制绑定恢复契约。

### 5.3 固定官方能力矩阵

下表记录所列版本在原有接入路径的接口核查结果。Paseo stdio 预览候选使用[本节的候选矩阵](#paseo-stdio-候选的命令与-skill)。正式验收以当前模板实际镜像里的发行版本、有效配置及正负向运行结果为准。版本升级须重新核对原生目录。OpenCode 与 Pi 当前构建分别使用仓内的 [OpenCode 发行清单](../../packages/agent-runtime/src/opencode-release.json)和 [Pi 发行清单](../../packages/agent-runtime/src/pi-release.json)。

| Runtime 与固定版本 | 公开发现及真实调用路径 | 当前接入差额与验收边界 |
| --- | --- | --- |
| Codex `0.153.0`，官方 commit `41e22fee981a63b3698df7ed36bad393cda24715` | [app-server](https://github.com/openai/codex/blob/41e22fee981a63b3698df7ed36bad393cda24715/codex-rs/app-server/README.md)：`skills/extraRoots/set`、`skills/list`、`skills/changed`；`turn/start` 的结构化 `skill` 输入；`thread/read` 只读查询；`thread/compact/start` 原生压缩 | 优先路径见下文。没有把 CLI 斜杠清单当作通用命令 API。压缩参数只有 threadId，须证明原 Session 模型/Key 与本次冻结选择一致及现有屏障有效；否则拒绝压缩，交公共执行 owner 保留具体缺口 |
| Claude 官方 `@anthropic-ai/claude-agent-sdk@0.3.246` | [固定发行类型](https://unpkg.com/@anthropic-ai/claude-agent-sdk@0.3.246/sdk.d.ts) 的 `supportedCommands()`/`SlashCommand`；[官方 SDK 说明](https://code.claude.com/docs/en/agent-sdk/skills) 的命令提示及 `.claude/skills/<name>/SKILL.md` 原生加载 | 当前 Driver 传入 `settingSources: []`，隔离 HOME/config 并显式指定 `additionalDirectories`。项目说明加载存在缺口。正式配置须按 SDK 的项目来源从当前会话的项目目录或该 Agent 已绑定的只读文件加载说明，并验证其他主体的配置与凭据隔离。无 Host 验证的 Applied root 时仍开放固定会话控制类命令（至少 `/compact`），但把其余 `supportedCommands()` 条目按 Skill 处理并不投影为命令；仅在 root 及其只读 Skill 文件通过当前目录校验后，才开放 Applied Skill，且同名条目不重复投影。逐项验证 `/compact`/Skill 与终态，不继承个人配置；`argumentHint` 不是参数 Schema，文档新行为须对照固定 SDK |
| OpenCode 官方 `1.19.6`，commit `f4e363c8295fa90a03dddc451882fffe8fbce357`；ACP SDK `1.4.0` | [固定 ACP service](https://github.com/anomalyco/opencode/blob/f4e363c8295fa90a03dddc451882fffe8fbce357/packages/opencode/src/acp/service.ts) 的 `available_commands_update` 合并命令/Skill；`session/prompt` 解析已知名称后调用原生 `session.command`，`compact` 使用原生 summarize | 原生目录含 Skill，但 ACP 展示未必携带完整来源/版本，须由受控装配核对。未知名称必须在平台拒绝；命令、Skill 真实 I/O 仍受 [Spec §10.13](SPEC-agent-infra-M1-engineering-architecture.md#1013-opencode-原生工具回执与来源) 与 [§10.14](SPEC-agent-infra-M1-engineering-architecture.md#1014-标准模板-session-sandbox-原生工具) 约束，目录通知不证明工具事实/执行屏障通过 |
| Pi 官方 `@earendil-works/pi-coding-agent@0.99.0`，commit `4b060d3a98618019adb9985d517516c8e99a2bbe` | [固定 RPC 文档](https://cdn.jsdelivr.net/npm/@earendil-works/pi-coding-agent@0.99.0/docs/rpc.md)：`get_commands` 返回来源；`prompt` 展开 `/skill:name`；`compact` 是独立 RPC。TUI-only 命令不在此目录 | 该版本的受控装配传入 `--no-skills`。有已验证 Hub Skill 时按受控绝对路径追加 `--skill <path>`，并把 `enableSkillCommands` 设为 `true`；没有 Skill 时保持单独的 `--no-skills`。后续验证受控 Skill 根及实际展开；不开放任意 extension/包安装，不以 RPC response 或低层 `agent_end` 代替完整终态 |

上表列的是固定发行物的公开能力。未显式选用 Paseo 的原生默认装配，从 Web 的 V2 命令目录读取如下。

| 默认 Driver | Web V2 可调用能力 | 受限原因 |
| --- | --- | --- |
| Codex app-server | `thread/read`（查看原生会话状态）、`thread/compact/start`（压缩） | 原线程未装载时，目录说明压缩不可用，保留只读状态查询。已装载时按执行授权与原 Session 的模型配置复核 |
| Claude Native | `compact`（有状态，无参数） | 只接受原 SDK 发现的条目。复用 V6 冻结的模型选择和 Key，经已授权的原会话 resume 发送 SDK 原生命令。缺少逐次模型授权时显示协议限制 |
| OpenCode ACP | 无 V2 命令 | ACP 有命令目录通知和原生调用路径，默认 Driver 尚缺 V2 目录及受限操作映射。原 Paseo 自定义 ACP 的 `review` 映射仅用于原绑定 |
| Pi RPC | 无 V2 命令 | `get_commands` 发现扩展、模板与 Skill，`compact` 是独立 RPC。默认 Driver 尚缺 V2 目录及有状态准入。Paseo 的仅展示发现独立保留 |

两种尚未接入 V2 的默认协议继续使用相同原会话，Web 显示协议限制。Skill Hub 目录另外读取。
Worker 冻结装配的 Hub 绑定为空且该原生会话仍可读取时，Hub 投影明确为空。非空绑定仍校验
Applied 与受控挂载，Agent 自有来源维持 §7.1.1 的独立绑定。

Codex 的首个只读原生命令定义为“查看原生会话状态”：目录显式绑定 `thread/read`，不假称 CLI `/status`。Driver 只用当前 Conversation 已持久绑定的 threadId，禁用历史正文投影，只返回映射后的状态及读取时间；原生未装载不触发 resume。它证明真实原生查询闭环，不代替产生 Turn 的命令验收。

原生 `/compact` 作为独立有状态命令，遵循
[工程 Spec §11.4.1](SPEC-agent-infra-M1-engineering-architecture.md#1141-有状态原生命令)的
版本化输入、有效模型选择、冻结 Key、业务授权与恢复合同。Driver 只向原已绑定 thread 发送
`thread/compact/start`；该接口只有 threadId，不能通过这次 RPC 覆盖模型、reasoning 或 Key。
无法证明原 Session 与本次冻结选择及 Key 一致时，在发送前拒绝；不以普通 prompt 代跑。
返回空 ACK 后跟踪同一原生操作的 `contextCompaction` item 与 Turn 终态，两者尚不能确认时
不发布完成；模型请求和原生内部 retry 的事实、授权与 unknown 处理沿 §8.5.2。
旧 Host/Driver 只支持状态查询时继续明确表示压缩不可用；上述合同及真实调用未验收前，
不能仅因官方存在该方法就把压缩列入可用命令目录。

Claude Native V2 `/compact` 在同一已绑定的 SDK Query 中确认手动 `compact_boundary` 和成功终态后记录完成。
SDK 明确报告历史不足时记录失败；只有通用成功结果时保留 unknown。

有状态命令的公开 Invocation V3、持久计划 V2、Native V6 及 Key restore 版本边界统一见
[工程 Spec §11.4.1](SPEC-agent-infra-M1-engineering-architecture.md#1141-有状态原生命令)。
实现按受理/持久化、Worker/Host 交付、Driver/模型传输、Web 发现与结果回读分别验证；
只合入 Driver V2 不能证明其消费者已贯通。旧 V4 输入缺少冻结选择时明确拒绝，保留
只读查询和既有 Skill；不得从上一条消息补造模型选择或借 metadata context 执行压缩。

当前目录读取已支持显式 `projectionVersion=2` 的 Codex command effect/parameter 投影。默认 API
assembly 已通过 Invocation V3、Native V6 和 Driver V2 接通 state-changing command：服务端先复核
目录修订、原 Session、配置、Key 引用与当前模型选择，再创建持久 Execution 和 outbox；Host 在
同一目录与授权屏障下执行 Driver command。旧 V1/V2 admission 仍拒绝该版本，不能把命令降级成普通
消息。代码装配和受控测试不替代真实 Runtime/浏览器压缩终态验收。

同一固定 Codex 版本还提供 `thread/goal/set|get|clear` 与目标更新通知。M1 的 `/goal` 范围和输入行为
见 [平台 PRD §11.3](../prd/PRD-agent-platform-M1.md#113-原生命令与已安装-skill)。
原生 Goal 可产生后续 Turn，每次续跑仍须受平台业务 Execution 的持久受理和当前授权约束。
后续设计见已推迟的 [ADR-0039](../adr/0039-native-command-discovery-and-goal-lifecycle.md)。

Codex 的 workspace-summary 仍是当前固定安装 Skill 的兼容验收包，但不再是 Skill Hub 的权威模型。Skill Hub 的运行时投影遵循工程 Spec §11.6：Platform DB 保存 Skill Version 与 Agent Version 绑定，Platform Worker 消费不可变包对象版本、manifest、digest/signature 和只读策略，异步 materialize 到 Agent project 的 `.agents/skills/<name>` 并维护 `.agents/SKILLS.md`，再随受控 workspace 挂载到 Sandbox。`.magic/skills` 不属于本平台规范路径。固定 `extraRoot` 与 Hub root 的共存、同名冲突和显式迁移以 [ADR-0019 的路径决策](ADR-0019-magic-aligned-skill-hub.md#固定-extraroot-与-hub-agentsskills-共存) 为准。

每个 Conversation 的独立 Runtime 进程只接收已核实来源并获准的只读 Skill 根。调用前复核 Runtime 实际返回的目录修订、enabled 状态和该来源冻结的绑定。Host 将能力 ID 解析为受控相对路径，向固定 Driver 传递已选内容标识与有界任务文本。路径不由 Web 提供，Runtime 不能静默下载、改写或替换 Skill。初始 Prompt 只包含有界 metadata，read_skills 按需读取正文和配套资源。受控工作区样本、真实包摘要、只读挂载、跨 Conversation 文件隔离、实际 Skill 加载和工具结果必须分别验证。

显式调用按工程 Spec 记录 Driver 字节校验、原生接受与实际加载三种事实。Driver 使用公开的结构化 Skill 输入提交原 native Turn，并核对原生接受关联。
加载证据由执行期采集接缝提供。
证据定义与版本约束见 [工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界)
和 [§11.6.4](SPEC-agent-infra-M1-engineering-architecture.md#1164-重放故障与证据边界)。

本节源码与官方 SDK 声明属于静态证据；上游测试属于上游证据。运行证据须另列原生版本及发行摘要、受控 Skill 摘要、实际发现/调用、加载及工具事实、平台持久结果与浏览器回读。没有这些证据不得写“支持已验收”；本节不授权新增隔离探针或修改上游实现。

#### Paseo stdio 候选的命令与 Skill

本表保留 [§3.1.1](#311-paseo-stdio-预览候选) 的预览矩阵。1.0 只核 Codex 行。p3 在原授权内使用随镜像审核发布的
第一方受控固定 Skill 包（[#5854](https://github.com/AgoraIO-Extensions/agent-infra/pull/5854)），
用新参数提交原生调用。首条业务执行后才沿 §5.1–5.2 授权读取原会话目录。将实际发现与固定映射、
当前受控装配取交集，区分仅展示、可调用、空目录和读取失败。调用前重验能力 ID、目录修订、来源、参数及权限。Skill 按
[工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界)
冻结版本与资源，Hub 包另核 Agent Version 和 Worker Applied。没有可信来源或原生提交方式时拒绝。
原路径的目录、调用和回执只作对照，即使发行版本相同也不能用于验收候选。

| 固定 Harness | 原会话的命令与效果 | 受控 Skill |
| --- | --- | --- |
| Codex 0.153.0 | 对原 thread 核对目录中的 `/compact`、本次手动压缩完成事件与模型事实。M1 拒绝独立的 `/goal`（含带参），保留草稿 | 核对结构化 Skill 选择。已选固定包时，`/goal` 按 Skill 参数提交并因参数无效而拒绝。正例以新的 `format=brief` 或 `format=bullets` 提交。不能核实加载时保留“未核实”及原因，不计为已生效 |
| Claude Code 2.1.246 | 在原 Query 的目录区分命令与 Skill，核对无参数 `/compact` 的手动压缩完成和对应模型回执 | 仅将能匹配受控只读来源的 Skill 供选择，不以同名斜杠命令替代 |
| Pi 0.99.0 | 在会话专用 companion 上核对 `/autocompact off` 提交前游标、本次请求及紧邻的原生关闭确认，无模型调用。仅发现的 `/compact` 不可调用 | 核对固定 Skill 路径及原生展开，不启用任意扩展 |
| OpenCode 1.19.6 | 从内置 `opencode` 的真实目录选择一项可调用命令，核对本次原生操作标识、终态与效果。若为 `/review`，须能关联原生评审结果 | 核对内置入口实际发现的 Skill 来源与原生选择。命令与 Skill 均不得沿用直接或自定义 ACP 的目录、映射及回执 |

### 5.4 独立验收与实施交接

以下通用条件适用于原绑定和预览候选。模板专属的发现、调用和效果按实际绑定选择对应行。

| 场景 | 通过条件 |
| --- | --- |
| 发现与 UI | 按所验版本核对目录、说明、来源/版本、搜索/键盘/输入法/参数/清除与移动布局；目录读取失败区别空目录。真实浏览器使用唯一会话输入框及时间线 |
| Codex 原绑定 | 真实 `thread/read` 状态命令、原生压缩及一个确定版本 Skill 各有真实调用与结果；Skill 必含实际工具操作及加载证据。压缩模型/Key/屏障缺口单列未完成，不以只读命令通过抹去 |
| 有状态命令版本链路 | 受理时冻结的模型/Key/配置与 Native V6、Driver V2、真实模型事实一致；旧 V4、同键异参、配置/Key 变化、跨主体和会话、过期授权及活跃占用在副作用前拒绝。命令超过 metadata 读取期限、HTTP 断开、原 ACK 丢失、停止和重启均回读原操作，不产生第二次压缩 |
| 参数与变化 | 未知命令、缺参、旧目录、禁用/删除/同名替换包、协议不支持均明确拒绝且零新副作用；普通消息回归，不能静默降级 |
| 授权与来源 | 两个独立主体、跨 Agent/Conversation/能力 ID 替换、撤权、依赖不可确认、Owner 越权、来源越界均拒绝；个人 HOME 不参与装配，目录/错误/遥测不泄露内容或凭据 |
| 串行与恢复 | 活跃/等待/unknown 时不发新 Turn；同键重投/异参冲突、受理响应丢失、原生 ACK 后失败、停止竞态、重启和 SSE 重连保持原操作及结果；不重复模型/工具副作用，不提前释放占用 |
| Claude、OpenCode、Pi 原绑定 | 各按 [§5.3](#53-固定官方能力矩阵) 的原 SDK、ACP、RPC 路径核对发现、调用、加载、工具及终态。缺口绑定版本、原因、原 owner 与实施 AC，不能以四行 unsupported 结案 |
| Codex Paseo stdio 预览候选 | 按 [§5.3 候选矩阵](#paseo-stdio-候选的命令与-skill) 核对发现、提交与原生命令效果。无可调用命令或无法确认效果时标明原因，本项未通过，禁止转发同名普通消息。显式选择受控 Skill 并带新参数提交，按下文核对加载与调用结果 |
| Skill Hub 挂载 | 真实控制面完成发布/审核/安装/Agent Version 绑定后，Worker Applied 与 Runtime 目录修订、按需读取和真实工具结果均绑定同一 Skill Version；同步、撤销、升级、回滚、重启和重复提交均保留可回读状态 |

显式 Skill 调用的加载回执验收使用同一浏览器会话。选择一个固定版本并正常调用后，在调用详情核对三种事实、
原 Execution 的实际加载回执及至少一次同一 Execution 的真实工具结果。刷新后从已持久证据恢复，检查重连
不会新建 Turn、重复模型或工具调用，也不会把证据缺失显示为通过。
对预览候选分别核对字节校验、原生接受、实际加载、Turn 终态和同次真实工具结果。缺少原生注入及
模型发送的可信关联时显示加载“未核实”及原因，保留已确认的调用结果。菜单、模型回复或平台完成
均不能代签加载、工具执行或外部效果。外部调用按 [§11.2.1](#1121-paseo-stdio-候选验证) 独立核实。

负例覆盖选错或过期版本、跨用户/会话/代次、在途撤销、摘要漂移、历史上下文或调用方同形文本冒用，以及事件
丢失、Runtime 重启与重连。发送负例分别模拟 `started` 已持久化但出站请求前中断，以及传输中断且缺少
同一尝试的发送确认。发送关联正例使用保证完整接收才生成有效输出的认证端点。负例包括完整出站后的普通成功
响应、提前响应、非 `2xx`、连接重置或超时、无法解析为本次调用输出、同一连接上另一请求的响应及前次尝试重放。
另给已核验和未核验端点相同的合法 `2xx`、有效输出和 SSE 完成序列，只允许前者确认完整接收。以同一端点
变更路由或协议版本验证匹配失败。对两条 sub2api 路由分别回放请求体尚未完整读入和缺少必要事件的情况。
这些负例均须保持加载待核实。即使原调用业务已完成，调用详情、聚合和审计也不能据此记录 Skill 调用通过。
原生接受另测同名或同路径的回显无法关联到原冻结提交的情况。

兼容验收覆盖新版事实已写入 Store 但 ACK 丢失，以及仍有未确认 journal 的两种回放。分别用旧 Worker、
旧 Store 和兼容组合接管或重连，核对不兼容组合拒绝接管，恢复后原事实仍可回读，且没有跳过未持久化事件、
重复新增事实或倒退 ACK 游标。同步检查回执和遥测的字段范围。验收口径见 [工程 Spec §11.6.4](SPEC-agent-infra-M1-engineering-architecture.md#1164-重放故障与证据边界)。

[#992](https://github.com/AgoraIO-Extensions/agent-infra/issues/992) 原先依赖 [#991](https://github.com/AgoraIO-Extensions/agent-infra/issues/991) 的契约评审。以下为历史分工，实际入口见 [Web 开发说明](../development/web-ui.md)和[当前认领](SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。当时Web owner 在 [#192](https://github.com/AgoraIO-Extensions/agent-infra/issues/192) 唯一输入框/时间线消费生成 Client，遵循 [#400](https://github.com/AgoraIO-Extensions/agent-infra/issues/400) 固定 `agent-infra/index.html`、`screens/chat.html` IA，旧 Pilot 及按当前实现生成的变体不作依据；[#482](https://github.com/AgoraIO-Extensions/agent-infra/issues/482) 拥有任务 API/Store；[#508](https://github.com/AgoraIO-Extensions/agent-infra/issues/508) 拥有公共执行/Host/控制恢复；Runtime 原 owner 拥有各 Driver；正式装配归 [#504](https://github.com/AgoraIO-Extensions/agent-infra/issues/504)。本新增能力不反向阻塞这些票，不接管其未完成验收，也不重定义 OpenCode 工具来源或原控制恢复条款。

## 6. 数据归属与标识

| 数据 | 权威位置 | 约束 |
| --- | --- | --- |
| Session 到 Sandbox 的分配 | Platform DB | 归属与生命周期按工程 Spec §10.1.1；不是 Host 或原生返回值 |
| Conversation、Message | Platform DB | Web/API/Channel 只使用平台 ID，绑定服务端解析的提交主体与类型 |
| Execution、回答版本、API 等待顺序/期限及调度状态 | Platform DB | API task 对应一个 Execution，等待不占原生 Turn，重试不重复创建或改绑 |
| 规范化事件与 SSE 游标、平台执行审计 | Platform DB | 事件与必要审计可靠保存后确认/推送，受控正文不进入审计或遥测 |
| 模型/工具原操作与未确认事实 | 执行侧持久记录 | RuntimeHost/Driver 在会话的执行侧存储记录意图与结果，按原操作向平台确认；不成为第二套平台任务或审计查询权威 |
| Eval 数据集、实验、评分与反馈 | Platform DB/受控对象存储 | 用途授权、版本和内容读取由 Platform 负责，Runtime 只处理获准任务 |
| RuntimeHost Session 引用 | Platform DB 的 Client Adapter 内部存储 | 保存不透明、不可猜测且不能作为授权依据的 Host Session Ref 和单调递增的 `sessionGeneration`，调用方不能解释或覆盖该引用 |
| Host Session 到原生 Session 的映射 | 会话工作区中的 RuntimeHost 状态 | 保存 Host Session Ref 与 `agentId`、`conversationId`、Sandbox、`sessionGeneration` 及原生 Session ID 的绑定；只有对应 Driver 解释原生 Session ID |
| Runtime 工作文件、个人记忆、Harness 原生状态和附件副本 | 会话工作区 | Runtime 解释归档内容，平台文件数据面负责绑定和传输 |
| Skill、Skill Version、发布/审核/安装/绑定/同步状态 | Platform DB | 版本与关系是唯一业务权威；Agent Version 固定具体 Skill Version，不静默升级 |
| Skill ZIP、manifest、digest/signature | 版本化 S3 兼容对象存储 | 对象不可变；Worker 只消费不可变对象版本和受控摘要 |
| Agent project 的 Skill materialization | Worker 管理的固定 generation | 按工程 Spec §11.6 只读装配到 Sandbox，Runtime 按需读取，平台不以工作区文件反推业务授权 |

按检查点保存的会话在 Pod 本地卷运行。归档包含会话工作文件、个人记忆、附件副本、Harness
原生状态（`runtime/paseo/state`、`runtime/paseo/home`、`runtime/paseo/config` 中的会话状态）
及 RuntimeHost/Driver 的 Host-to-native 映射、执行请求、已见 fence、事件日志与确认记录。
运行期执行侧记录携带原操作所需的检查点序号，随该轮检查点保存。PVC 形态的相同状态继续
直接保存在所属会话原 PVC。

归档使用固定数据范围，只纳入非敏感的 Harness 配置。依赖与构建缓存、临时文件、socket、
过程凭据、受保护的客户端存储和授权证明均不归档。受保护目录不得位于可归档路径，归档与
恢复不通过链接读取或覆盖这些目录或其他挂载。Connection 原始凭据、安装 token、PAT 和
Grant 均不随检查点复制。恢复执行时只按
[工程 Spec §13.5.3](SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)
重新核对当前安装、受保护交付与原调用授权，并遵循
[Connection PRD §8](../prd/PRD-connection-M1.md#8-凭证与隔离) 和
[Connection HLD §5–§6](HLD-connection-M1.md#5-身份与-oauth)。恢复证据不能授予新的工具调用。

Session/Sandbox 的标识、分配、资源和授权权威统一遵循
[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定)。
Platform Session 使用 Conversation 的稳定 ID；Host Session Ref 与 Native Session ID 仍是内部映射，
不能替代 Sandbox 分配。每次提交、补充、查询、停止、事件回读和恢复均核对原 Sandbox/Session/代次；
Driver 只能使用该 Sandbox 的进程、HOME/cwd、工作区和受保护客户端，不能按 Agent 选择共享实例。
Runtime 事件与 Platform 写入绑定同一归属，原 fence、持久事务及 ACK 不因增加 Sandbox 而旁路。

一个 Platform Conversation 最多映射一个当前 RuntimeHost Session Ref。创建 Conversation 时，Platform DB 原子初始化 `sessionGeneration = 1` 和“Host Session 未创建”状态；RuntimeHost 创建或恢复 Session 时在所属会话工作区中维护该引用及其绑定，worker 只持久化和回传不透明引用。每次调用必须先验证服务身份，以及按工程 Spec §9.3 区分业务执行或平台控制用途的当前 Grant；Host 再校验引用保存的 `agentId`、`conversationId` 和 `sessionGeneration` 与 Grant 及请求完全一致，并校验 Execution 相关请求中的 `executionId` 与 Grant 和持久化请求记录一致。Host Session Ref 泄露、错配或跨 Conversation 重放都不能获得访问权。首个及后续 outbox 在创建时保存当前代次。Web/API、Channel、自定义镜像和 Connection 请求都不能提交或覆盖 Host Session Ref、原生 Session ID 或代次。

API 默认新建提交主体在目标 Agent 下的 Conversation；显式续接须匹配同主体、同 Agent 及渠道边界。主体类型与稳定 ID 由服务端解析，应用不映射成其自然人责任人。任务输入、已有输出、结果、附件及审计查询使用各自的当前权限，Owner/责任人角色不授予其他主体的任务访问或取消权。

企微群聊的 Channel 会话键必须包含服务端解析的 `actorId`，且调用方不能提交或覆盖 `actorId`。不同发送者映射到不同 Platform Conversation 和 Runtime Session；消息、历史、SSE、附件和结果文件的读取都必须在服务端校验当前 `actorId` 与目标 Conversation 的绑定关系。群内公开展示只允许当前群和 Agent 授权范围内显式标记为群内公开的事件，不得暴露其他发送者的 Conversation 或 Runtime 上下文。

## 7. Session、Turn 与恢复

### 7.1 Session 生命周期

1. 对托管目标，首个实际投递的 Execution 由 RuntimeHost Driver 创建 Runtime Session；尚在平台等待的任务不提前创建原生 Session。RuntimeHost 按 §6 持久化 Host Session Ref 到原生 Session 的映射，worker 侧 Client Adapter 只保存 Conversation 到不透明 Host Session Ref 的映射。
2. 后续 Execution 必须恢复同一个 Session，不能以新 Session 代替恢复。
3. Conversation 关闭或 Agent 停用时，按工程 Spec §10.1.1 拒绝新业务并停止/核实原执行；确认无剩余副作用后关闭原生 Session 和回收对应计算资源，保留原持久映射与历史。M1 不向用户提供删除 Conversation。

首次 Connection OAuth 安装以当前 Session 为边界准备空 Host 入口；会话授权入口、安装投递 Grant
及授权后可用时机分别遵循 [Platform PRD §9.1](../prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)
和[工程 Spec §13.5.6](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。

#### 7.1.1 新会话的 Agent 维护文件

Worker 在新会话冷启动或预留实例被领取时，按 [工程 Spec §10.1.2](SPEC-agent-infra-M1-engineering-architecture.md#1012-agent-维护终端与持久目录) 绑定当前 Agent 的维护目录。
Worker 在准备会话时按文件系统的普通读取行为装配只读视图，记录实际读入内容的标识。创建或领取时间用于分配资源。Runtime 在第一次执行前将视图提供给模板，模板按自身约定使用文件。
已有会话恢复时沿用原视图。业务写入留在原私有工作区，维护 Pod 重建后仍使用该 Agent 的维护目录。

Host 将该视图中的 Agent 自有 Skill 作为独立只读来源加入当前会话的 Driver roots，发现、调用和恢复按 [工程 Spec §11.4](SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界) 使用同一来源绑定。与固定部署包或 Hub 绑定同名时，按名称发现或调用该 Skill 均报告来源冲突。创建者可重命名自有项供下一个新会话使用。Hub 绑定未同步或已撤销时也不能借同名本地项取得原调用权限。
只有可核实来源、已装配且模板支持的内容才可调用。脚本仅在业务会话执行身份下运行，文件不能覆盖受保护的 Harness 配置、凭据代理或调用授权。
首轮验证分别回读维护文件与业务调用的实际结果，覆盖冷启动、领取前已修改的预热实例、跨 Agent 拒绝和维护端读取个人记忆被拒。

### 7.2 并发

- 同一 Conversation 同时只允许一个活跃 Turn。
- Web 初始 Execution 与 Turn outbox 原子提交即占用本 Conversation 的执行位置；API 等待 Execution 只有在 Dispatch 原子准入后才占用。该位置覆盖尚未投递、接受结果不确定、运行中和取消待确认；确认无剩余 Runtime 副作用且终态持久化后才能释放。待核实不能被当作可释放终态。
- Web/托管渠道在 Conversation 被占用时，同一 `actorId` 的新消息按[工程 Spec §12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)解析可信入口策略，分别进入打断、补充或有界排队分支，容量满时返回繁忙；Web 默认不变。占用者属于其他 `actorId` 时返回繁忙。任何新消息都不能启动第二个 Turn，渠道新轮还须满足 §8.1 的前驱条件。API 同会话后续任务按 8.4 有界等待，不自动转换为补充指令；已合法绑定当前 Turn 的 Web 补充指令仍可处理。
- 不同 Conversation 在各自独立 Sandbox 内、按 Agent 已验证容量并行，Dispatch 在 Platform DB 以原子条件预留和释放容量，不把未经验证的并发下推给 Driver。Adapter 不以 Agent 全局锁替代会话隔离；不新增通用资源池、优先级、定时任务或第二套排队权威。新会话的有界预留只按[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)准备独占实例，领取后沿原 Dispatch；它不增加 Driver 并发或任务排队权威。Web/渠道排队复用 API 等待任务的持久字段与认领决策，不是第二套排队权威。

### 7.3 重启恢复

- Generic ACP 使用未修改的原生 Runtime。原 Session 映射、已确认请求结果和首次转发前持久化的事件日志按 §§8.1–8.2 恢复；原生 `session/prompt` 的最终响应先持久化，才能发布对应终态。原生进程退出或最终响应丢失且没有可靠结果证据时，原 Turn 保持 `unknown`，不把进程退出、`cancel` 通知发送成功或 `loadSession` 成功推断为原任务完成、失败或取消。后续查询和同请求重放不重发 prompt，未知 Turn 仍占用该 Conversation 的活跃位置；只有取得可靠终态证据才能接受下一 Turn。用户可以明确新建 Conversation，平台不自动替换 Session；渠道 `/new` 建立的新轮仍按工程 Spec §14.2.2 保留未解除的前驱停止条件，不能借新引用绕过原执行 unknown。单次结果未知不等于 Session 无法恢复，不因此执行代次隔离；只有实际 Session 或持久状态恢复失败才进入本节的隔离流程。该边界不要求维护原生源码 fork 或增加专用协议扩展；Conformance 必须同时证明已确认终态、事件和游标可恢复，以及不确定窗口不会被伪造为确定结果。
- `platform-worker` 重启后从 Platform DB 恢复 Execution、outbox 和不透明 Host Session Ref；未开始的 API 任务保留原顺序与等待期限，按当前授权继续调度。运行中任务沿原 Execution/Session 查询，不能因进程重启生成新任务。
- 标准模板运行中 Execution 的 Key 用途、引用与版本从原受理记录恢复；Worker 在当前业务 Grant 与原执行一致时重交同一版本，Host 只恢复该执行的内存传输能力。Key 替换不改变旧执行；旧密文已被错误回收、原供应方授权版本无法取得、Key 用途不符或原授权不能确认时拒绝模型转发，不用 Pod 静态 Key、当前个人 Key 或 Agent 默认 Key 补位。历史事件与无正文控制查询仍按原执行权限读取。
- Worker 的 Runtime 调用、Adapter 恢复查询、规范化事件和 Execution 状态写入必须携带 outbox 保存的 `sessionGeneration` 与当前 Execution `deliveryFence`；补充指令和 stop 调用还分别携带自身的 `messageId` fence 或 `stopRequestId` fence。Platform DB 对规范化事件按 8.2 的重复事件优先规则处理，仅允许当前 Conversation 代次和相应 fence 产生新事件或状态写；Agent Service、Runtime Host 或 Bridge 在 §6 定义的执行侧存储中按 Session 和投递标识持久化已见的最高 token，并拒绝更低 token 的迟到调用。
- Sandbox Pod 重建按 [工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#会话工作区检查点)
  使用原存储形态。Host 从恢复的数据核对并使用原 Host-to-native Session 映射，再查询原未完成
  Turn。检查点形态的 Host 报告本次恢复的序号；核实时以 Platform DB 持久的原 Execution 序号
  为比较基准，并核对原操作身份、请求摘要和执行 fence。序号早于原已投递执行所需序号，或
  恢复记录缺少原操作证据时，报告证据缺失，沿下面的 `unknown` 和有界恢复预算收敛，超时以
  `RUNTIME_RECOVERY_TIMEOUT` 失败，不重放原操作。不得以序号落后或证据缺失证明未提交、
  可靠终态或原生 Session 拒绝恢复。序号覆盖原执行时，也须由原映射、原操作的持久日志及
  终态证明确认实际结果；轮末检查点已确认但终态尚未送达时，沿原操作补读。
  无法核实原映射或剩余副作用时，继续按本节适用的会话隔离、停止和占用规则处理。
- 首次安装供应随原 Host 绑定失效；会话授权入口仍按
  [Platform PRD §9.1](../prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth) 保留，安装命令与
  已发送的不明结果沿[工程 Spec §13.5.7](SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)
  核实，后续 Execution 仅按 reader 使用已交付凭据。
- 恢复成功后继续接收事件。恢复失败时，`platform-worker` 必须先在 Conversation 锁内保持当前 `sessionGeneration`，将 Conversation 标记为“代次隔离中”，暂停新命令和业务 outbox，并持久化携带目标代次的内部 generation tombstone；当前代次在隔离期间已被 Agent Service 接受的调用、事件和状态仍按原规则保存，不能形成不可见执行。Agent Service 必须幂等持久化并激活目标代次的 cancellation barrier，拒绝新的旧代次调用，并等待或取消已接受的旧代次调用，直到它们不能再产生 Runtime 副作用、事件或状态后才确认 tombstone。只有收到该确认后，Worker 才能再次取得 Conversation 锁，原子提升 `sessionGeneration`、将 Conversation 标记为“会话不可用”，并把活跃 Execution、该 Conversation 尚未开始的等待任务（API 任务与 Web/渠道排队消息）和业务 outbox 置为带可审计原因的失败终态；Platform DB 从该事务提交起拒绝旧代次的事件和状态写。任一步失败或 Worker 重启都从持久化状态重试；Agent Service 未确认时保持“代次隔离中”，不能恢复业务投递或创建新 Session。当前 Host Session Ref、Host-to-native 映射和平台历史保留只读，其他 Conversation 和 Agent 服务保持正常。
- 恢复失败时禁止静默创建新 Session。只有用户明确新建 Platform Conversation 时才能分配另一 Sandbox 并创建新的 Runtime Session；这不解除旧 Sandbox 的 unknown、隔离或保留证据义务。
- Runtime 返回已持久的 `RUNTIME_SESSION_BLOCKED`（[§5](#5-platform-conversation-contract)）时，Worker 按已持久 rejected 的规则把本次 Execution 收敛为失败，不换 `executionId` 重投；同一 Dispatch 事务把 Conversation 标记为“会话不可用”：历史只读、禁止继续发送，用户可以明确新建 Conversation。同一事务按 [§8.1](#81-消息与命令幂等) 的“初始 Execution 在 Runtime 明确接受前失败”规则收敛绑定本次 Execution 的待处理补充指令（“投递失败：原回复未开始”）与 stop（成功终态），避免会话不可用后它们无法再被认领。该路径不提升 `sessionGeneration`、不创建 generation tombstone、不新建 Runtime Session；原受理不明的 Execution 保留已持久的状态与证据，其他 Conversation 和 Agent 服务保持正常。
- Runtime 返回已持久的 `RUNTIME_TURN_NOT_SUBMITTED`（[§5](#5-platform-conversation-contract)）时，本次 Execution 不进入 `unknown`。Worker 在同一 Dispatch 事务中把它退回投递前的原状态（`submitted`；排队中的 Execution 为 `waiting`）。之后的认领照常重新解析当前授权、提升 Execution fence、签发新的业务 Grant，再以同一 `executionId` 重新投递。
  - 同一 Execution 自首次收到该结果起，2 分钟内最多重提 3 次。次数或窗口用尽后，Worker 以失败码终结本次 Execution：附件读取阶段为 `RUNTIME_FILE_INPUT_UNAVAILABLE`，其他阶段为 `RUNTIME_SESSION_PREPARATION_FAILED`。同一事务按 [§8.1](#81-消息与命令幂等) 中“初始 Execution 在 Runtime 明确接受前失败”的规则收敛补充指令与 stop，会话保持可用。
  - 重提不放宽任何检查：权限已失效、stop 已受理、Sandbox 未就绪或 Conversation 不可用时，按原认领规则处理。
- 接受结果不确定的恢复按墙钟预算收敛。Execution 进入 `unknown` 时开始计时，离开 `unknown` 时清除；预算默认 5 分钟，由部署配置。恢复认领发现预算已用尽时，以 `RUNTIME_RECOVERY_TIMEOUT` 把 Execution 收敛为失败，替代原先按认领次数计的上限。
  - 只核实状态的恢复认领不以 Session Sandbox 就绪为前置。这类认领针对 `unknown` 或 `processing` 的 Execution，沿原操作查询，不提交新 Turn。Sandbox 或 Agent Pod 重启、Owner 重启 Agent 期间，查询失败按可重试处理并继续计时，Host 恢复后照常收敛。
  - 首次投递和重提仍须 Sandbox 就绪。
- Web 或渠道的新消息到达时，若 Conversation 被 `unknown` Execution 占用，平台在受理后立即唤醒该 Execution 的恢复工作项，让 Worker 先按 Host 的真实状态核实一次。唤醒不释放占用，也不改变本次消息的受理结果；消息仍按 [§8.1](#81-消息与命令幂等) 和工程 Spec [§12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队) 处理。
- Host V3 仅在原执行的 Session 恢复被原生 Runtime 明确拒绝时报告 `RUNTIME_SESSION_RECOVERY_FAILED`。状态查询返回严格的 `recovery_failed` 分支，携带经原主体、请求摘要和执行绑定验证的原 Host Session Ref 与 Execution ID；首次受理回执丢失时，Worker 也能原子保存这一映射与隔离意图，再沿原 tombstone 完成控制流程。其他操作返回 HTTP 503、`retryable=false`，缺少映射时先查询原执行；响应不包含原生诊断正文。传输断开、超时、原 Turn 结果 `unknown` 和 Host 暂时不可用不构成这一证明，保持原执行与占用并继续查询；不能按通用 503 或错误文本触发隔离。

- `generation-cancel` 的持久 `accepted` 终态回执确认目标代次的 cancellation barrier 已完成；它是控制操作结果，不是原 Turn 的原生终态。Host 以该回执确认 tombstone，不以原 Turn 的 `unknown` 或不可查询状态覆盖控制回执。Driver 必须先独立持久化屏障，再确认所有旧代次执行源已退出且在途事件与状态写已排空；即使 Session 或 Turn 持久状态无法恢复，也不能跳过这些条件。无法证明停止副作用时不确认。原 Turn 的未知结果和已保存历史保持原状，不生成合成终态事件。
- Codex 的原生历史恢复被明确拒绝时，仍可按已持久化的原 thread、Turn、子执行源和后台调用标识尝试现有控制；控制失败或没有源退出证据时保持隔离中。原生终态及模型排空证据到达后，Driver 必须持久更新原 generation 控制回执，不能只更新 Host 状态。该回执完整确认后，事件恢复只回放原 durable journal，并在已保存事件排空后结束流，不重新读取损坏的原生历史；保留原游标校验与事件字节，不把流结束转换为原 Turn 的合成终态。

- [独立 executor 精确 Stop 的排空屏障](SPEC-agent-infra-M1-engineering-architecture.md#1121-codex-session-独立-executor提案)
  继续约束本节的普通恢复预算到期和代次隔离流程。恢复先读取原 Stop、屏障及适用 fence。
- 旧代次准入核验（[工程 Spec §9.3.2](SPEC-agent-infra-M1-engineering-architecture.md#932-原调用准入核验授权)）
  只能使用本节真实恢复失败与已确认 generation tombstone 产生的原引用。普通重启、
  `RUNTIME_SESSION_BLOCKED` 与单次 unknown 都不提升 generation，不构成该样本。

#### 7.3.1 Pi 检查点恢复与生命周期接口

控制授权与删除顺序遵循[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#会话工作区检查点)。
正式试点和隔离 ACK 功能验收的后端资格见[文件存储部署合同](FILE-storage-deployment.md#会话工作区检查点)。
V1 请求包含 `schemaVersion`、`requestId`、`action`、`agentId`、`sessionId`、`sandboxId`、`podUid`、
`sessionGeneration`、`resourceFence`、`intentId`、`expectedPhase`、`itemId`、`leaseOwner`、`deliveryFence`
和签名授权。授权覆盖该动作的全部输入与有效期。`intentId` 标识一次持久准备或一次删除前保存；Worker
换手后保留原 `intentId`、`proofId` 和文件操作 `operationId`，以新租约重新签发请求。
轮次投递时，Worker 从 Platform DB 读取原保存操作及基序号，作为 `workspaceCheckpoint` 随
已签名的业务请求传输。Host 的执行侧记录只保留该轮需要的序号，保存操作标识留在 Pod 本地控制记录。
核实请求以 `requiredCheckpointSequence` 携带 Platform DB 中原执行所需序号。证据缺失时，Host 以
`evidence_missing` 回报本次 Pod 启动时实际恢复的 `restoredCheckpointSequence`，Worker 沿 §7.3
保留原执行和恢复预算。

响应回传请求标识、动作、原会话及 Pod 绑定和对应动作结果。动作或输入不匹配时拒绝，失败仅返回固定代码。
请求与回执见 [RuntimeHost OpenAPI](../../packages/contracts/artifacts/openapi/runtime-host.v6.openapi.json)
的检查点控制操作。Host 成功响应使用 UTF-8 JSON，解压后的正文上限为 96 KiB。该上限允许
签名请求绑定和结果以合法转义编码回传。Worker 流式检查上限，解析后精确核对绑定。
保存回复 `accepted` 表示请求已受理，保存确认由 Store 提供。
冻结、保存和恢复共用同一个不透明 `proofId`，长度为 1 至 256 个 ASCII 字符，字符集为
字母、数字和 `._~:-`。Worker 原样保留该值，按同一租约与意图匹配。

| 动作 | 输入与结果 |
| --- | --- |
| `read_restore` | 返回 Host 在启动时实际读取的恢复证据 `sequence` 和适用的 `chainSha256`。Worker 将其与同 Pod 的 init 退出回执及平台权威元数据比对。 |
| `freeze` | 在原 Host 核对本次保存意图和 Pod 绑定。待所有工作区写入方停止后返回 `proofId`，重试沿用同一冻结证明。 |
| `save` | 携带 Store 已授权的 `proofId`、文件操作 `operationId` 和目标 `sequence`，对冻结工作区启动一次保存。重复请求核实同一操作。Worker 从 Store 读取最终结果。 |
| `resume` | 携带 `proofId`。Host 只解除匹配的冻结，Worker 核对回执和当前恢复意图后再开放业务投递。新保存意图的冻结不受旧请求影响。 |

`freeze` 只在当前意图已封闭投递且停止与排空屏障均满足时获准。`save` 只在同一意图的冻结证明仍有效、
且当前阶段允许原文件操作时获准。`resume` 只在同一冻结已持久进入恢复写入阶段、删除尚未获准且仍具备
业务准入资格时获准。Host 在同一 Pod 内串行处理生命周期动作，持有守卫时才向 Platform API 申请该次动作；
在开始副作用前再次检查授权期限。Host 按原 Pod 和 outbox 条目持久记录已接受的最高 `deliveryFence` 及
原动作结果，该 Pod 的控制记录不进入检查点。同一 `intentId` 和动作以原绑定及动作输入去重，租约与重签字段
更新不改变动作身份。

动作登记后的响应丢失、进程重启或 Worker 换手均核实原动作。已登记但尚未启动的动作在租约失效后不得
启动；当前租约须在串行守卫内证明原动作未启动，才可按仍有效的原阶段接续。结果不明时保持原记录，
按原动作核实其状态，阻止冲突动作先行。有效的新租约可回读已完成动作的原结果；已完成、已撤销或已恢复
写入的意图不再授权迟到的原动作，以免在 `resume` 完成后重做旧 `freeze`。低 fence、过期请求或动作输入不一致均拒绝。

恢复证据由 init 用原子替换写入同 Pod 的独立临时卷，Host 以只读方式取得，业务子进程无权写入。
证据为 UTF-8 JSON，字段为 `schemaVersion: 1`、`podUid`、`sequence` 和适用的 `chainSha256`。
init 成功退出前也将同一证据写入 Kubernetes 终止消息文件。Worker 读取当前 Pod 的恢复 init 容器
`state.terminated`，同时核对成功退出码、消息格式和实际 UID，再与 Host 回报比对。
`sequence: 0` 表示空基线，无 `chainSha256`。序号大于 0 时，`chainSha256` 为下列值按此顺序转换
成紧凑 UTF-8 JSON 数组后计算的 SHA-256 小写十六进制值。每一层序号和字节数均用十进制非负整数。

```text
[sequence, [[archiveSequence, kind, workspaceBytes, [[sizeBytes, sha256], ...]], ...]]
```

各数组顺序与授权的文件数据面恢复响应一致。init 在验证完整链、恢复数据并写入恢复证据后才成功退出。
领取[新会话预留实例](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)后仍核对同 Pod 的空基线证据。
就绪回执保留本次准备时的恢复证据。后续正常轮次使平台确认序号前进时，本次启动的恢复证据仍对应原版本。

归档 V1 使用 gzip 压缩的 tar。解压流首项是 `manifest.json`，UTF-8 JSON 对象包含
`schemaVersion: 1`、`kind`、`sequence`、`baseSequence` 和 `deletePaths`。后续项以 `files/` 为前缀，
保存 §6 允许恢复的数据。完整包包含完整数据并使用空删除列表，增量包包含变更项和相对工作区的删除路径。
应用完整包后按链顺序应用增量。每个增量的 `baseSequence` 必须等于刚恢复的序号；恢复该链使用链首完整包
作为独立起点。先应用该增量的删除，再写入变更项。更新类型或整目录时也须按该顺序处理。

归档与解包共享 §6 的数据范围及受保护路径检查。仅保存目录、普通文件及范围内的相对符号链接，
文件执行位按原工作区保留。解包拒绝绝对路径、目录穿越、重复项、跨根链接及特殊文件；不经符号链接
遍历、写入或删除，不应用归档内的属主及特权权限。按文件数据面逐段校验实际字节数和摘要，按每个包的
完整逻辑工作区校验 `workspaceBytes` 与产品配额。在无业务进程的本地暂存区验证并应用，失败的中间状态
不可作为启动或重试的基线。格式与范围的检查均不得把归档文件名、内容或凭据写入诊断。

## 8. 消息、事件与 SSE 可靠性

### 8.1 消息与命令幂等

本节 `message`/`regenerate`/补充指令分支服务于 Web 和托管渠道，入口策略由[工程 Spec §12.5](SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)解析；任务 API 的受理分支见 8.4。Runtime 请求持久化、租约/fence、取消屏障和接受结果恢复由所有入口共同遵守。

- `platform-api` 先按服务端命令入口确定不依赖 Conversation 状态的 `commandType`，再在同一 Conversation 数据库锁内优先执行幂等查询；仅未命中时才查询活跃 Execution，完成普通消息/渠道打断/补充指令/排队/重新生成/繁忙分支判定及对应写入，提交事务后才释放锁。stop 命令复用同一把锁。两个并发请求都不能基于“无活跃 Execution”的旧快照各自创建 Execution。
- 所有会调用 Runtime 的 outbox 使用 Platform DB 中的 durable lease，至少保存 `leaseOwner`、`leaseExpiresAt` 和操作作用域内单调递增的 `deliveryFence`。初始 Turn 使用 `executionId` 作用域的 Execution fence，stop 使用 `stopRequestId` 作用域的独立 fence，每条补充指令使用 `messageId` 作用域的独立 fence。Worker 通过条件更新认领或续租；首次认领和租约到期后的重新认领只提升对应作用域的 fence。stop 认领不得提升 Execution fence；已被 Runtime 接受的 Turn 在停止确认前继续以当前 Execution fence 写入事件和真实终态。只有 Turn lease 接管或本地取消屏障可以提升 Execution fence；租约过期后旧 Worker 的 Runtime 调用、事件和状态写入必须被 Agent Service 与 Platform DB 拒绝，不能仅凭进程内“正在处理”状态判断所有权。
- RuntimeHost 在调用 Driver 前，必须以 Host Session Ref 和 operation scope 为键，通过 §6 定义的执行侧存储原子事务或 compare-and-set，在同一次提交中比较并提升当前最高 fence、插入或读取请求记录；同一 Session 的 Driver 命令分派通过串行执行器保持提交顺序。只有赢得原子更新且请求记录已持久化的调用才能进入 Driver，低 fence 或并发重复调用必须在任何 Driver 副作用前拒绝或返回已有结果。记录至少包含 Host Session Ref、`agentId`、`conversationId`、`sessionGeneration`、`executionId`、请求作用域的 `deliveryFence`、请求内容摘要，以及由初始 Turn 的 `executionId`、补充指令的 `messageId` 或停止命令的 `stopRequestId` 形成的稳定 `operationId`；初始 Turn 的请求摘要还必须包含完整 `RuntimeSelectionV1`。调用方 `Idempotency-Key` 不跨入 Host Contract。同一 `operationId` 和相同输入及选择的重试返回已保存状态或结果，任一输入或选择字段不同都返回冲突。
- `durable commit` 必须由底层 store 完成数据和所需元数据的崩溃一致性确认，例如 fsync 或等价机制；内存状态或尚未确认稳定落盘的普通文件写入不满足该语义。请求记录提交后才能调用 Driver。RuntimeHost 只有在原生 Session/Turn 标识、恢复游标和 `accepted` 状态已持久化，或 Driver/Bridge 能按同一 `operationId` 持久查询原接受结果时，才能返回 `accepted`；`busy` 和 `rejected` 也必须持久化并在重试时返回原结果，可重试的未提交结果按 [§5](#5-platform-conversation-contract) 处理。RuntimeHost 启动时必须扫描非终态或状态不完整的记录，按 `operationId` 查询并收敛；进程在 Driver 调用前后崩溃或响应丢失而无法确认接受状态时保持 `unknown`，不能盲目再次产生 Runtime 副作用。损坏或无法恢复的记录使对应 Session fail closed，不能静默丢弃或创建新 Session。不能提供该恢复能力的 Driver 不通过 M1 Conformance。
- 新消息和重新生成请求必须携带非空 `Idempotency-Key`，值只允许 `1..128` 个 ASCII 字母、数字、`.`、`_`、`~` 或 `-`，并作为区分大小写的不透明字符串处理。浏览器为一次逻辑提交生成 Key 并在传输重试时复用；Channel 层从可信渠道消息 ID 派生符合该格式的稳定 Key。`platform-api` 在任何写入前拒绝缺失或格式无效的 Key；新消息入口使用 `commandType = message`，重新生成入口使用 `commandType = regenerate`，并以非空字段建立 `(conversationId, actorId, commandType, Idempotency-Key)` 唯一约束。补充指令不是调用方选择的独立命令类型，而是 `message` 请求在锁内根据当前活跃 Execution 得出的处理结果。`actorId` 和 `commandType` 均由服务端生成，不能接受调用方提交或覆盖。
- 幂等重放必须在查询活跃 Execution 和判定处理分支前，使用上述完整元组查找已保存结果。同一 `actorId` 和 `commandType` 下，同一 Key 和相同请求内容再次提交时，`message` 返回首次提交保存的 Message，以及原初始 Execution 或原补充指令绑定的 Execution；排队消息与已转入排队的补充指令返回该 Message 当前绑定的等待 Execution 或其后续状态；`regenerate` 返回原新建 Execution。重放不能根据已经变化的活跃状态重新判定分支。同一 Key 对应不同内容时返回冲突；不同 `actorId` 或 `commandType` 的 Key 独立生效。
- 没有活跃 Turn 且无更早受理的等待任务时，Web/渠道的 Message、初始 Execution 和 Turn outbox 在同一数据库事务中创建；存在等待任务时，同一 `actorId` 的消息按工程 Spec §12.5 排到队尾（容量已满才返回繁忙），不越过已受理顺序。
- 重新生成只允许在没有活跃 Turn 且无更早等待任务时发起。`platform-api` 校验 `sourceMessageId` 属于当前用户有权访问的 Conversation 且指向已有用户 Message，并在同一事务中创建引用该 Message 的新 Execution 和 Turn outbox，不创建新 Message；旧回答版本继续保留。Adapter 在当前 Runtime Session 中为新 Execution 提交 Turn。重新生成使用 `commandType = regenerate` 的上述唯一约束；相同 Key 和 `sourceMessageId` 返回原新建 Execution，同一 Key 指向其他 Message 时返回冲突。存在活跃 Turn 时返回繁忙且不创建记录。
- 可信入口策略选择补充指令分支、活跃 Turn 存在、发送者 `actorId` 与当前 Execution 相同、Adapter 支持补充指令，且满足工程 Spec §12.5 的补充条件（初始 Turn 已被 Runtime 明确接受且处于可接收补充指令的运行状态、当前 Execution 不处于 unknown、没有待确认的 stop，Conversation 没有等待中的 Web/渠道消息）时，只创建 Message 和绑定当前 Execution 的补充指令 outbox，不创建新的 Execution 或 Turn；`messageId` 是 Adapter 提交该补充指令的稳定幂等标识。不满足补充条件的同一 `actorId` 消息按 §12.5 等待；渠道 interrupt 在同一用例事务中保存新输入与旧执行 stop，不能由 Handler 先调 stop 再另行受理。拒绝新输入时不停止旧执行。
- 渠道 `/new` 在映射锁和相关 Conversation 锁下原子轮换、取消旧等待/未投递补充、保存或复用 stop 并持久关联未解除的前驱条件，规则统一见[工程 Spec §14.2.2](SPEC-agent-infra-M1-engineering-architecture.md#1422-传输与执行)。尚未被接受的旧请求仍按本节取消屏障证明后才能本地取消；已投递的未知请求沿原 operation 核实。新轮首次 Runtime 准备和实际业务投递前均复核前驱，连续 `/new`、Worker 重启或旧记录 failed/unknown 不能替代停止证据，不通过新建 Sandbox 绕过。普通 stop 的独立 fence 及原 Turn 的事件写入规则不变。
- 旧轮内容关闭只控制渠道投递，不丢弃 Runtime 真实事件、终态或已发生操作；这些仍按 §8.2 持久到原 Conversation。回复更新、最终文本、文件和主动结果每次发送前复核当前投递资格；网络在途状态与晚 ACK 如实保留，不制造合成取消。唯一 final 决策及窗口结束说明与业务结果的区分见[工程 Spec §14.2.4](SPEC-agent-infra-M1-engineering-architecture.md#1424-入站保序附件合并与流式进度)。
- `/new` 关闭旧轮后，以下 stop/终态或明确拒绝触发的补充指令转队列规则不再适用；转换须与轮换在同一锁/CAS 下检查开放状态，统一见工程 Spec §12.5。已投递 unknown 的迟到结果只保存到原记录，不创建旧轮等待 Execution 或改绑新轮。
- Adapter 只有在原生协议提供持久幂等结果，或 Pod 内 Agent Service、Runtime Host 或 Bridge 能按 `messageId` 持久去重并恢复原提交结果时，才能声明补充指令 capability。Worker 或 Pod 重启后重复提交同一 `messageId` 必须返回原结果且不能再次追加；不能满足该约束的 Runtime 不开放补充指令。
- 补充指令 outbox 只有在绑定 Execution 的初始 Turn 已被 Runtime 明确接受后才能投递；初始 Turn 尚未投递或接受结果不确定时保持待处理。按工程 Spec §12.5，新的补充指令只在初始 Turn 已被接受后创建，本条的待处理与“原回复未开始”收敛用于此前已创建的补充指令。同一 Execution 的补充指令按 outbox 创建顺序串行投递，不能抢在初始 Turn 前调用 Runtime。若初始 Execution 在 Runtime 明确接受前进入失败或取消终态，`platform-worker` 必须在同一 Conversation 锁内将其全部待处理补充指令 outbox 置为失败终态，并将对应 Message 标记为“投递失败：原回复未开始”；不得继续重试、创建新 Execution 或改绑其他 Execution。
- `platform-worker` 认领补充指令 outbox 时，先按工程 Spec 的[权限顺序](SPEC-agent-infra-M1-engineering-architecture.md#92-权限顺序)重新解析该 `actorId` 的当前授权，再在 Conversation 锁内重验绑定 Execution。权限已失效时，平台在同一数据库事务中将 outbox 置为失败终态、将 Message 标记为“投递失败：权限已失效”，且不调用 Adapter；Execution 已在 Runtime 接受后终止、出现待确认的 stop 或转为 unknown 时，按工程 Spec §12.5 在同一事务中把该补充指令及其后仍待投递的补充指令转入排队，超出容量的 Message 标记为“投递失败：排队已满”。stop 受理和 Execution 状态迁移的事务同样执行该转换，使之后受理的消息不越过它们。只有权限仍有效且 Execution 仍活跃时，平台才签发符合工程 Spec 的新短期 Execution Grant 并按 `messageId` 提交。Adapter 必须拒绝已经终止的原生 Turn；Adapter 持久返回的明确拒绝同样按 §12.5 转入排队，结果不明时按原 `messageId` 恢复查询。除上述转入排队外，失败后不能自动重试、创建 Execution/Turn 或改绑其他 Execution；同一 Idempotency-Key 重放仍返回该失败 Message 和原绑定 Execution，用户重新发送时使用新 Key 并重新执行准入分支。
- 不同 `actorId` 提交消息，或同一发送者的消息按工程 Spec §12.5 既不能补充也不能排队（排队已满或 Agent 等待容量已满）时，平台返回繁忙且不创建 Message、Execution 或 outbox。普通消息、补充指令、排队、重新生成和繁忙分支的判定与写入必须原子完成。
- 使用者停止命令必须携带 `targetExecutionId`，且不创建 Message 或新 Execution。`platform-api` 在 Conversation 锁内校验目标 Execution 属于该 Conversation、发送者 `actorId` 与目标 Execution 相同，并原子创建绑定目标 Execution、来源为使用者的 stop outbox；每个 Execution 只有一个有效 stop outbox 和平台生成的稳定 `stopRequestId`，相同 `targetExecutionId` 的重复 HTTP 请求返回已有停止状态。目标 Execution 已经终止时幂等返回“已结束”；即使另一个 Execution 已经活跃，也不能把旧请求改绑到它。其他发送者无权停止且不创建 outbox。
- `platform-worker` 认领使用者来源的 stop outbox 时，先按工程 Spec 的[权限顺序](SPEC-agent-infra-M1-engineering-architecture.md#92-权限顺序)重新解析该 `actorId` 的当前授权，再在 Conversation 锁内重验目标 Execution。授权仍有效时，只有目标 Execution 属于该 Conversation、发送者 `actorId` 与目标 Execution 相同，且初始 Turn 已被 Runtime 接受并仍活跃，才携带当前 Execution fence 和独立 `stopRequestId` fence 调用 Adapter；该调用及 stop outbox 回写校验两个 fence，但不改变 Execution fence。目标已经终止时将 outbox 置为成功终态。身份或权限依赖暂时不可用时保持待处理并重试，不能调用 Adapter 或把未知状态写成失败终态。
- 用户或应用主体被服务端确认禁用时，平台必须独立于使用者请求，为该主体的全部活跃 Execution 幂等创建平台来源的 stop outbox；若仅有某个 Agent 的可用范围或某个渠道的权限被撤销，则只为服务端保存的 Agent 或渠道授权上下文受该撤权事实影响的活跃 Execution 创建 outbox。已有使用者来源 outbox 时复用其 `executionId` 和 `stopRequestId` 并把停止依据提升为平台确认的撤权事实。使用者命令本身不再提供调用权限，Worker 只根据平台来源、服务端撤权记录和目标 Execution 当前状态执行控制操作，不重新要求已撤权主体具备权限；平台按工程 Spec §9.3 签发绑定原目标及 stop 操作的控制用途 Grant，Host 校验其用途、绑定、有效期和 fence，仅执行获准的停止、状态核实、屏障及原执行未确认事件向平台持久化处理器的续传与确认，不允许恢复业务调用或向用户返回正文。尚未准入的 API 等待任务在同一授权边界内直接取消，不再投递；API 凭证单独失效不触发本规则。初始 Turn 尚未被 Runtime 接受时按下一条规则本地取消；已接受且仍活跃时调用 Adapter，Adapter 或恢复查询确认停止后才把 Execution 置为“已取消：权限已失效”；Runtime 已经终止时保留其实际终态并完成 outbox。已经提交给外部 Provider 的操作不自动撤回。Adapter 和 Agent Service 把同一 `stopRequestId` 的重复停止视为同一命令。
- 初始 Turn 调用 Runtime 前，`platform-worker` 必须在 Conversation 锁内重验同一 Execution 没有 stop outbox，并在同一事务中取得 Turn durable lease、提升 Execution fence，再把 Turn outbox 从待投递原子迁移为“投递中、接受结果不确定”；事务提交并释放锁后才能携带当前 Execution fence 调用 Adapter。若迁移前已有 stop 且 Runtime 明确未接受初始 Turn，Worker 在同一事务中取消待投递的 Turn outbox、把 Execution 置为“已取消”、把 stop outbox 置为成功终态，并按前述规则结束全部待处理补充指令，不调用 Adapter，初始 Turn 后续不得再投递。同一事务还写入一条平台来源、空 Runtime cursor 的 `execution.status: cancelled` 事件，使会话时间线收敛；该事件只表示平台确认的本地取消，不代表 Runtime 终态，平台不为已被 Runtime 接受的 Turn 合成终态事件。Turn outbox 已进入“投递中、接受结果不确定”时，stop outbox 保持待处理且不提升 Execution fence；当前 Turn Worker 先按原 `executionId` 和 Execution fence 恢复查询。Turn 租约过期或释放后，接管 Worker 必须提升 Execution fence 并以新 fence 恢复事件管道；只有 Runtime 明确未接受且 Agent Service 已持久化新 fence 的 cancellation barrier、阻止旧 Worker 迟到提交时才能本地取消，无法确认时继续保持接受结果不确定。
- Worker 因不可重试的 Runtime 错误、`RUNTIME_RECOVERY_TIMEOUT` 或重试转 `unknown`，在同一 Dispatch 事务中把 Execution 迁移为 `failed` 或 `unknown` 时，该事务必须同时追加一条平台来源、空 Runtime cursor 的 `execution.status` 事件，状态与迁移一致，并推进 Execution `sequence` 和 Conversation `conversationCursor`，让已打开的会话时间线无需刷新即可收敛；派生工作项的失败收敛仍在同一事务内完成。该事件只表示平台对任务状态的收敛（任务失败或结果待核实），不是 Runtime 终态，也不证明 Runtime 已结束；同一 Execution 与状态的重放复用已有事件引用，不重复追加，Runtime 终态事件已持久化时不再追加，之后到达的 Runtime 终态事件仍按 8.2 独立持久化并保持权威。平台来源不得写入 `failed`/`unknown` 之外的状态。
- `executionId` 是 Adapter 提交 Turn 的稳定幂等标识。协议不能确认是否已接受 Turn 时，Adapter 将 Execution 标记为状态不确定并恢复查询，不能盲目重复提交。

Codex 配置变化后的原执行核实与控制遵循工程 Spec 的
[10.8](SPEC-agent-infra-M1-engineering-architecture.md#108-codex-原生模型传输边界)。Host 已保存
unknown 受理回执时，后续查询须按原 operationId 再次只读查询 Driver；缺失或仍未知时
继续 unknown，不调用 execute 补造受理。旧 accepted/running 回执不代表当前仍活跃。
Worker 先沿原执行核实状态；确认原 Turn 已接受且当前仍 running 后，才按既有投递事务
恢复 processing 并派发原 stop。受理未明时保持 stop 待处理；取得可靠终态后沿原事务
保存实际结果并收敛 stop，不重建 Session/Turn，也不以停止 ACK 释放占用。原 journal
已持久化的事件可沿原游标先行恢复，不以新的业务模型准入或当前配置匹配为前置；事件、
必要审计、游标及 ACK 继续遵循 8.2 和工程 Spec 9.3。

历史主体迁移保留原 Session、操作标识、输入与模型选择、请求摘要和已保存结果。平台按
可信原 producer 证据持久化迁移来源及必要审计；已提交的系统迁移审计是工程 Spec 9.3
允许的独立恢复控制来源。Host 只消费绑定当前部署和完整旧 submit 集合的签名映射，任一
execution/turn/digest 不匹配时整次拒绝。映射由部署提供受保护的只读文件及独立信任根，
不能通过业务 HTTP、环境变量中的主体正文或可写数据目录注入。仅证明主体而未证明原
业务范围时，只能凭独立控制 Grant 做无正文恢复和受限控制，不重发 unknown Turn。
同一迁移证明重放绑定相同内容，不能更新原主体；迁移完成后不把一次性映射改签成新归属。

### 8.2 事件去重

- 每个 Adapter 必须为原生事件提供跨重连稳定的 `adapterEventKey` 和可持久化的 Runtime 事件恢复游标。优先使用 Runtime 提供的持久事件 ID；若 Runtime 不提供稳定 ID 和重放，则 Pod 内的 Runtime Host 或 Bridge 必须在首次转发前持久化事件日志并分配单调事件 ID，保留未确认事件并支持按该 ID 重放。禁止使用重连后可能重置或重新分块的流内序号派生。
- Platform DB 对 Runtime 来源事件的 `(executionId, adapterEventKey)` 建立唯一约束，并在处理事件时先查找该键。已保存的重复事件直接返回原 `eventId`、`sequence` 和 `conversationCursor`，不再次写入或推进游标；只有新事件才校验当前 `sessionGeneration` 和 `deliveryFence`，旧 token 产生的新事件或状态写必须拒绝。新事件首次插入成功时，平台通过 Conversation 锁或等价的数据库原子序列机制，在同一事务中保存事件、推进该 Execution 的已确认 Runtime 事件游标，并分配稳定 `eventId`、Execution 内递增 `sequence` 和 Conversation 内严格递增 `conversationCursor`；事务失败或 token 过期不产生可见事件、游标推进或平台确认。
- Runtime 来源与 Platform 来源事件共享 Execution `sequence` 和 Conversation `conversationCursor`，数据库保存不可由 Runtime 命令选择的来源判别。Runtime 来源必须保存非空 Runtime cursor，且 Runtime 事件 Interface 不接受 Platform 来源类型。平台任务的受理、等待、取消请求/确认、失败和待核实等状态事件，以及 `model.selection.fell_back`，只由 Core 的对应事务写入并保存空 Runtime cursor（Worker 失败/待核实收敛见 [8.1](#81-消息与命令幂等)）；Platform 操作的每次持久状态转换生成稳定事件引用，重试复用原引用，不同事件类型或不同状态转换不能共用去重键，也不能伪造 Runtime cursor。标准模板所选模型或推理强度失效时，消息准入事务将 notice 和对应审计绑定到本次消息的 Execution：初始消息与重新生成绑定事务内新建 Execution，补充指令绑定已锁定的活跃 Execution；payload 只保存实际采用的 `modelOptionId`、`reasoningLevel`、固定 `selection_unavailable` 原因，以及会话原所选选项的 ID 与受理时的显示名（取值与事件版本见[工程 Spec §8.2](SPEC-agent-infra-M1-engineering-architecture.md#82-sse)）。该事务同时分配并推进下一 Execution `sequence` 和 Conversation `conversationCursor`，但不改变最后确认的 Runtime cursor；幂等重放返回原消息结果且不重复事件，后续或并发 Runtime 事件从已推进的平台计数器继续分配。事件、审计、消息、Execution、outbox、幂等记录或任一计数器写入失败时全部回滚。
- Turn 的事件 outbox 只有在 Runtime 终态事件已持久化、且既有 ACK 义务完成后才能成功（`succeeded`）。状态查询返回的终态只证明 Runtime 已结束，不代替事件流排空；Host 按页回放事件时，Worker 在读到终态事件前持续续读，不能因 Platform DB 已记录终态而提前结束。已可靠终态但事件归档不可得时，按 [8.2.1](#821-已终态原-turn-的有界控制归档) 有界终结自动归档工作，不作为归档成功。
- 同一次认领的续读与 ACK 沿用排空已完成的准备：每次请求离开 Worker 前，仍从 Platform DB 重读租约、fence、Session 状态与授权记录并重新评估当前授权，除已确认游标外任一状态变化都重新完整准备，授权或路由记录变化即拒绝或改签控制用途 Grant。只有对 Workload 与 Session Service 的 Kubernetes 实际路由观测可以复用：授权评估后距上次观测开始不足 2 秒即沿用，否则重新观测，观测结果变化或不可用时不发送；Turn 提交、补充指令和 Connection 安装请求不复用该观测。业务用途的事件续读、ACK 与执行续期重新观测时，签名 readiness 可沿用同一 Worker 进程内 Workload 监测或完整观测最近一次通过的结果：该结果绑定同一 Workload UID/generation、Workload revision 和 fence，距通过不超过一个监测周期（30 秒），且 Workload 当前为 ready、无未消化的探测失败；此时仍核对 Kubernetes 实际路由、漂移、Pod 就绪与 `/healthz`。任一条件不满足、或任何一次完整观测未通过时，回到完整签名 readiness。Turn 提交、补充指令、状态核实和 Connection 安装的每次准备在最后一次路由解析执行完整签名 readiness；同一次准备中此前用于核对路由记录的解析，以及发送前的复核，可沿用同一 Pod 的该次结果。
- 控制用途的每次完整准备在最后一次路由解析执行完整签名 readiness，绑定原已核实 Workload 的 UID/generation、revision、fence、镜像 Digest 和当前 Pod；不消费业务 readiness 缓存，也不复用其他控制准备的签名探测结果。同次准备固定为有界三阶段：前两次只核对 verified Workload 的实际所有权、UID/generation、revision、Digest、当前 Pod、Service、漂移、Pod 就绪、`/healthz` 与精确路由，并在每次返回前重读当前授权、`agentId`、`conversationId`、`executionId`、`sessionGeneration`、适用的不透明 Host Session Ref、Sandbox ID/原存储绑定、Turn、operation/attempt、Execution deliveryFence、`stopRequestId` 及独立 stop fence；前两次不产生 readiness Grant。第三次（发送前）必须以新生成的 readiness `requestId`/`grantId` 完成完整签名探测，探测后再次复核上述绑定、租约和 fence。每次准备独立消费本次探测结果；Readiness Grant 继续遵循工程 Spec §9.3 的独立用途，不增加 Conversation/Execution/Action 或 stop 字段，控制对象绑定仍由 control Grant 与既有 Store/Host 校验完成。
  Worker 将不透明的 Host Session Ref 与原 allocation 和持久执行记录核对。首次受理回执丢失、
  引用尚未持久化时按 [§7.3](#73-重启恢复) 核实原 Execution。RuntimeHost 收到控制请求后，
  按 [§6](#6-数据归属与标识) 在自身边界内核对原生 Session 映射。原执行证据缺失按 §7.3
  处理。探测缺失、失败、超时、不可达或任一绑定变化只结束本次 prepare：按原 lease/CAS 条件进入重试或恢复，保留原 stop intent、stop barrier 和 Session/Execution 占用，运行中停止进入 pending/unknown 并按原执行恢复，未开始停止沿原未投递取消路径收敛；若最终探测后到发送前自然完成、generation tombstone 或 cancellation barrier 变化，保留实际终态/unknown，不以迟到 stop 覆盖；不得发 stopReceipt、释放占用、创建新 Session/Execution 或开始下一任务。续读与 ACK 仍仅按上一条的同认领、同状态和 2 秒实际路由观测边界复用已完成的准备；需要重新完整准备时，必须重新完成控制签名 readiness。并发控制请求各自满足这一门禁，不能合并为一次跨请求许可，也不能读取业务 readiness ledger。
- [原 Turn 控制归档的显式续接](#821-已终态原-turn-的有界控制归档)及该续接轮的每次完整准备
  沿用上述有界准备，最终探测固定为
  [工程 Spec §9.3.3](SPEC-agent-infra-M1-engineering-architecture.md#933-原-turn-控制归档只读-readiness)
  的 `POST /internal/runtime/v2/readiness`。Worker 在原 allocation 的精确路由上核对实际
  Pod UID、原 PVC UID 与挂载，或当前 Pod 的合法恢复证据，并读取当前资源 fence。前置观测及
  最终探测都走只读路径，不能写工作区 Secret 或刷新、撤销、清除 Browser 装配、执行上下文、
  发布时钟及回执。目标不支持 V2 或探测、绑定复核失败时保留原意图与失败事实，不能回退到
  V1 或缓存。启用和回退遵循同一工程合同的版本兼容顺序。
- 具名 Claude Paseo 候选的收口继续使用原冻结投影复核实际 Pod、Service、存储与
  NetworkPolicy，并沿原主体、generation、fence 和签名校验读取结果、确认事件或停止。
  既有控制依据仍适用于采用完成回执撤下后的收口。新的候选浏览器操作和业务续签
  须核验当前采用完成回执。
  候选退役沿[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#具名-claude-paseo-浏览器隔离候选)
  核实旧授权失效。既有控制用途状态核实可按真实停止或任务授权撤销记录持久闩住原
  Execution。只读 readiness V2 复核原路由和标识，保持 Browser 装配与执行状态。
- Runtime 在事件读完前结束时，Host 不再续期原业务授权。Worker 以状态核实取得终态证明并在同一租约内持久化后，于同一次认领中改用控制用途 Grant 续读至终态事件，outbox 不重新排队（工程 Spec 9.3）；续期被拒但无法证明终态时，沿原恢复路径重新认领。每次认领在首个事件读取或确认前先续期一次业务授权：中断后重新认领时，原授权可能已过期，此时只续期仍在运行的原执行，并按上述规则处理续期被拒；业务授权已因停止或撤权失效时不续期，只经控制用途的状态核实闩住 Host，并用控制用途 Grant 续读；续期请求本身失败时重新认领，不把该 Turn 判为失败。
- Worker 只能在上述事务提交后向 Runtime Host、Bridge 或原生 Runtime 确认已处理游标。Runtime 事件连接中断、Worker/Pod 重启或事件事务失败时，Adapter 从 Platform DB 最后已确认游标重放；事务已提交但 Runtime 确认前崩溃会产生可去重的重放，不能丢失事件。浏览器 SSE 连接状态不得推进该 Runtime 游标。确认是累计的：确认某个已提交游标即确认其前的全部事件，Worker 可以按批只确认最后已提交游标；Runtime 等待确认才继续的事实（如标准工具调用事实）和终态事件提交后立即确认，未确认事件数保持在 Host 上限以内。
- 跨 Execution 或迟到的首次事件按实际持久化顺序追加。重复事件返回已有平台事件及原 `sequence` 和 `conversationCursor`，不能重新分配游标。
- 高频文本与思考增量可以在同一事务中批量持久化，但不能合并原生事件边界。批次内每个原生事件保留稳定 `adapterEventKey`，按原始顺序独立生成平台事件及游标；事务提交前不能推送内容，重试同一批次必须返回已保存事件及原游标，不能重复追加文本或改变最终文本顺序。
- Runtime Driver 同样可以把原生文本与思考增量合并为一次 `durable commit`：读取原生事件不等待逐条落盘，相邻两次提交至少间隔 100 ms，持久写进行期间与间隔内收到的增量并入下一次提交；每个增量仍是独立 journal 事件并保留到达顺序与到达时间，提交前不可回放；其他原生通知先等待此前收到的增量提交。持久写失败时该批全部不可见，并按原生通知失败处理。Host 一页事件读取最多一次持久写，状态未变化的复核不重写；一页总是包含可读的前 8 个事件，并在总数不超过 64、序列化事件字节不超过 Worker 接受的 1 MiB 时带出更多积压事件。
- Codex Driver 把官方原始推理与推理摘要的增量通知分别归一化为 `kind: raw` 与 `kind: summary` 的 `reasoning` 事件，与正文增量共用上述批次与到达顺序，不拼入回答正文。只输出模型以明文提供的增量，不输出 `encrypted_content`、签名或被隐藏的思考；模型未提供时不产生该事件，也不补造内容。
  - 官方 lane 以 session flag 固定请求推理摘要（`model_reasoning_summary="auto"`），由 Driver 与其他固定配置一起精确校验；原始推理不需要额外配置。
  - 同一 Turn 中，同一 kind 的后续 reasoning item 或分段以一个空行开头，便于按段落展示。超过单条上限的增量按码点拆成多条事件。
  - 流式增量没有覆盖的部分，按完成的 reasoning item 补齐；完成内容与已输出的增量不一致时，按协议无效处理。
- Codex Runtime Driver 把已结束 Turn 的 journal 移出主状态文件：Worker 确认到该 Turn 的终态事件时，或 Driver 启动时，先把 journal 原样写入独立文件并同步落盘，再以一次持久提交删除主状态中的 journal 并记录固定大小的索引项（字节数、SHA-256、事件数、游标序列范围与终态）。只归档终态唯一、不可能再追加的 journal：没有待定操作、原生工具 attempt、子执行源、Connection 恢复、未结束的标准 MCP 调用或中断。两步之间失败或崩溃只保留原 journal，之后重复归档。启动时按索引读取并校验全部归档文件，缺失或不一致按 §7.3 拒绝恢复。回放、游标、事件字节与 ACK 语义不变，归档后的 ACK 只校验游标、不再写入；主状态只随未结束 Turn 的事件与每个 Turn 的固定索引项增长。
- Runtime 的 `execution.detail` 只作为 Agent 提供的过程摘要，浏览器标明其来源。自由文本或摘要中自报的 `callId` 不能建立可信外部调用绑定，也不能据此补齐模型、Provider、账号或结果。实际模型/工具事实走 8.5 的结构化事件；平台对 Connection 只保存按第 9 节核实的关联引用，不建立 Connection 状态或审计投影。

#### 8.2.1 已终态原 Turn 的有界控制归档

本节适用于业务已持久记为 `completed` / `failed` / `cancelled`，但原事件或 ACK 尚未收口的
`conversation.turn.submit.v1` / `conversation.turn.regenerate.v1` outbox。可靠终态归档仍须沿
原持久事务核实原主体、Runtime 接受事实和原 Host 的正面终态证明；不能仅凭数据库状态枚举、
进程退出、stop ACK 或 Pod 不存在补造可靠终态。缺可靠终态来源时，只适用下文“缺来源的有界
核实”，不因此获得可靠终态归档的成功资格。业务仍为 `submitted` / `waiting` / `processing` /
`unknown` 的任务不在本节内；接受未确认的事实、未完成的 stop、代次或独立 executor 屏障继续
遵守 [7.3](#73-重启恢复) 和各自合同，不因本节处置释放占用。Pod/Service 已回收只表示当前
控制目标不可用。原执行日志和结果仍按存储形态及 §7.3 的证据核实规则处理。

**预算与进展。** Worker 首次认领此类原 Turn 时，在原 Conversation/outbox 锁和当前 lease 的
事务内保存版本化的控制归档记录，绑定原 outbox、Execution 和可靠终态来源。预算时长取当次部署
`PLATFORM_WORKER_RUNTIME_RECOVERY_BUDGET_MS` 的有效值（默认 5 分钟），与开始时间和绝对截止
一同固定；数据库 `clock_timestamp()` 为时钟权威，与业务 `unknown_since` 独立。历史记录缺少
此事实时，由首次合法控制认领持久化，不推测旧重试何时开始，也不把原 outbox 全生命周期的
attempt 数当作归档预算。实际进展只指新 Runtime 事件及其原游标成功提交，或原已提交游标的累计
ACK 得到确认并记录；重复事件、空页、HTTP 成功但未提交、探测成功和再次认领都不构成进展。
记录最后进展和当前缺口，但进展、Worker/Host 重启、租约更换及同键重试均不重置或延长绝对截止。
截止内按原退避规则恢复，单次网络调用与等待受剩余预算约束，不再开始跨越截止的新读取或 ACK。

**有界失败。** 截止到达且归档义务仍未完整时，Core 在原 Store 事务内复核当前业务终态、原始
绑定、控制用途、lease/fence、游标和最新进展，再以最终数据库时钟谓词提交“控制归档不可得”。
同一事务将原 outbox 置为 `failed`、清除其租约并停止自动 `retry_scheduled`，写入必要审计和
独立的归档事实；审计或 CAS 失败则整笔回滚，不以进程内计数代替持久结论。该失败只描述本轮
归档工作，不能改变 Execution 的可靠 `completed` / `failed` / `cancelled`，不能生成对应业务
失败或合成 Runtime 终态。若并发事务已持久化真正终态事件并完成既有 ACK 义务，按真实进展成功
收口，不以迟到的超时处置覆盖它；旧 lease 或漂移绑定不得写入归档失败。

归档记录及每轮历史保留原主体类型/稳定 ID、Agent、渠道、Conversation、Execution/Turn、
Session/Sandbox 归属、原存储绑定与已核实 UID、generation、原 Execution fence、当前控制 lease/fence、
Host Session Ref、原请求摘要、原接受/终态证明引用、持久 Runtime cursor、ACK 进展、预算及受限
失败原因。它们来自原权威记录，不能从当前 Owner、调用方字段或新 Session 回填；已有事件、未知
工具事实、原 outbox 键和原提交幂等记录不删除。仅保存固定错误类别与控制引用，不保存凭据、
Grant、会话正文或任意供应商错误。没有可靠归属的事实保持缺失并拒绝续接，不靠本节补造。

失败收口不 ACK 未持久的事件、不移动未确认的 Runtime 游标，不回收未确认的 Host journal，
也不发 stopReceipt、确认屏障或清除 `executorDrainPending`。原 stop、generation 或 executor
排空义务仍各自占用并按原合同收敛；归档失败本身不能证明无剩余副作用、开放下一任务、切换代次，
也不能触发新 Turn、模型/工具调用、改 Key 或替代 Session。未知业务结果的恢复预算和现有
Connection 工具元数据补证不使用此记录冒充各自前提。

**缺来源的有界核实。** 业务已记为终态但缺少本节认可的可靠终态来源时，Worker 仍沿原持久
控制记录合法认领原 Turn，在任何原目标准备或解析之前，按上述“预算与进展”固定本轮独立绝对
预算。绑定中只保存实际已有的事实，将终态来源缺失明确记为缺失；数据库终态枚举不充当来源。
本规则既适用于旧记录，也适用于新代码中业务已记终态但尚无可靠来源的路径，包括只有 stop ACK
而无原 Turn 终态证明的情形；不能按版本、迁移时间或历史 attempt 数推测其可靠性与起算时间。
首次合法控制认领保存的起点和截止不因目标解析失败、进展、重复认领或 Worker/Host 重启而延期。

原 Host 在该预算内持续不可得，截止时来源仍缺失的，Core 在原 Store 事务内复核原绑定、
控制用途、当前 lease/fence、游标、最新进展与原目标不可得事实，并以最终数据库时钟确认到期，
将本轮归档记为 `unavailable`、原 outbox 记为 `failed`，固定码复用
`RUNTIME_EVENT_ARCHIVE_UNAVAILABLE`，写入来源缺失与目标不可得的必要审计并停止自动重派。
Agent stopped、按原 UID 核实的 Sandbox 不存在或原目标解析失败可作为核实输入，但都不替代
原操作归属检查，不证明任务结果、无残留副作用或 journal 永久丢失。该处置不将原业务状态升级为
可靠终态，也不改变其已有枚举；不把本轮 outbox 记为 `succeeded`。上述原子性、历史保留及禁止
ACK 未持久事件、释放未证屏障、开放下一任务、重放模型/工具的约束全部适用，控制 Grant 权限
不扩大，来源不足时不能绕过正面证明要求续传或确认事件。

预算内后来取得合法原 Host 的可靠终态来源时，保留来源缺失的旧观察，沿同一预算转入可靠终态
归档；不重置起点或截止，同样遵守上述真实完成优先规则。预算后原 Host 或原会话恢复的，沿下文
“正常控制续接”核实原操作、取得缺失来源并恢复同键控制归档；读取表达沿用下文“历史读取”。
本条不覆盖 submitted 的未投递目标解析失败，该分支仍遵守
[8.4](#84-api-任务受理等待与取消) 的现有门禁；额外的有界处置须另行明确合同，不能套用本节。

**正常控制续接。** 原 Host 或按 §7.3 恢复的合法实例重新可用后，沿 Core 现有恢复用例
`requestMetadataRecovery` 增加显式版本化的“原 Turn 控制归档”用途，与既有 Connection 工具
元数据用途区分；不能把缺失原终态事件的记录按旧用途解释成已见终态。请求先校验原主体当前的
会话读取权限和原任务归属；平台来源的恢复则仅沿既有持久控制记录授权，不能用管理员/Owner
角色替代原主体或补造业务使用权。只读历史 GET、轮询、重启及路由恢复本身均不得重开预算。

一次显式续接以独立的持久控制意图及幂等键绑定原归档失败引用/修订；不生成新 Message、Execution、
Turn 或提交键。原绑定、当前控制来源和新鲜的合法原目标证明全部核实后，Store 在与原归档失败
互斥的锁/CAS 边界内，把同一原 outbox 重开为独立记录的一轮控制续接，并固定该轮预算和 V2
要求。同意图重放返回原轮，不延长期限，不并行认领。重启和重新认领从该轮回读 V2 要求，
续读或 ACK 一旦触发完整重新准备，仍按 V2 核验。未完成轮的轮询、直接认领和到期接管均只对
支持该协议的兼容 Worker 开放，启用和回退遵循 §8.2 引用的工程合同。
合法原目标按 [§8.2](#82-事件去重) 核对精确路由及
签名 V2 readiness，再凭独立的原 control Grant 由 Host 持久映射核实同一操作。存储身份、
恢复序号、Pod Ready 和签名 readiness 均不能替代原操作、终态或停止证明。Worker 在每次等待后
重验当前授权、原绑定和 lease/fence，将已核实的 Pod、原存储与当前资源 fence 带入 Store 提交
边界。Store 在锁/CAS 内将该证据与当前 allocation 及原存储绑定核对，并复核当前授权、
lease、原执行 fence 和原失败修订。Host 继续校验 control Grant、原操作及自身 fence。
缺失、跨主体/Agent/Conversation、旧代次/fence、HostRef 或原存储绑定错配、
无法核实原操作均拒绝，不改旧事实。

续接只从原已持久游标读原 journal、去重保存并确认已保存事件；保留原 Execution fence 和请求
摘要，不重发 submit、补充指令、模型或工具。每轮失败历史与缺口保留，后来取得真正终态与 ACK
后追加已核实的归档完成事实，不抹掉旧失败，也不按后来到达的时间改写原事件发生时间。

**历史读取。** 归档状态作为独立的受授权读取事实与过程提示，不增加业务 Execution 状态。
业务已记终态但归档未完整时明确显示“归档待核实”；本轮有界失败后显示“归档不可得”，保留已有
输出、原执行标识和受限原因，不再给出空的运行中 `processing` 回答，也不显示成完整成功回答或
业务失败。它不是平台来源的 `execution.status: failed/unknown`，不得占用 Runtime cursor 或
冒充 Runtime 事件；公共读取投影及该事实的增量通知须随实现版本化并保持原主体隔离。缺可靠
Runtime 终态事件时，Execution 的 `finishedAt` 仍为 `null`，不得取预算截止、归档失败时间或
`terminal_observed_at` 代填。后来取得的终态事件继续以真实 `occurredAt` 计算；仅 ACK 未完成而
终态事件已持久化时，不清空该真实完成时间。上述表达遵循
[Platform PRD 的过程与结果](../prd/PRD-agent-platform-M1.md#104-agent-api-与后台任务)和
[会话历史](../prd/PRD-agent-platform-M1.md#122-会话历史)，不是新的任务结果或恢复业务权限。

验收覆盖：可靠终态先于事件/ACK、原 Host/Service 不存在与 Agent stopped、空页/超时、跨认领
及 Worker 重启、进展不延期、截止与终态提交竞态、ACK 丢响应、审计/CAS 失败；有界失败后历史
不空转、业务终态与未知工具不变；原主体显式同键续接、保留旧失败、后来可靠终态的真实时间；
旧记录及新路径业务已记终态而无可靠来源、目标准备失败仍固定预算、到期只终结归档、后来补齐
来源不延期、真正 terminal+ACK 完成优先，且不从业务枚举或 stop ACK 补造来源；
跨主体/Agent/Conversation/Sandbox、存储绑定、generation/fence/HostRef/请求摘要错配拒绝。每项证明
没有 submit/模型/工具重放、未确认事件 ACK、屏障或占用的无证释放。源码测试不代替 ACK 原样本
的持久结果验收。

显式续接实现还须经生产 Worker 路由和 Host Handler 验证签名 V2 正常往返、未知版本、响应
或 Grant 不匹配、过期、Pod/PVC 或资源 fence 在探测返回后到 Store 提交前漂移、超时和不可达。
覆盖无 Browser 装配的 Session，从受信部署输入提供 V2 本机绑定。验证成功和拒绝路径均无资源或
Secret 写入、Browser 装配和发布状态变化、Session/Turn 创建或业务调用。覆盖新 Worker/旧
Host 拒绝续接、新 Host/旧 Worker 保有 V1 行为、跨版本 Grant 拒绝及无 V1/缓存回退。已重开
原 outbox 后，覆盖 Worker 重启、换认领、续读和 ACK 触发重新准备仍走 V2，并验证混合版本和
回滚期间旧 Worker 经轮询、直接认领或 lease 到期均无法接管未完成轮。上述为后续实现测试
要求，另按原保护样本现场 AC 取证。

### 8.3 SSE 补发

- SSE 的 `id` 字段和 Web/API 重连时的 `Last-Event-ID` 都使用稳定 `eventId`。`platform-api` 必须先校验当前用户/应用主体、API 凭证及目标 Conversation/Execution 权限，再在获准范围内查询该 `eventId` 对应的 `conversationCursor`，再按游标补发其后的已保存事件；显式游标请求直接使用 `conversationCursor`，并执行相同的对象权限校验。任务订阅携带 `Last-Event-ID` 或显式 `conversationCursor` 时，必须先确认其定位的持久事件属于目标 Execution，再计算补发起点；即使同属已获授权的 Conversation，也不能用其他 Execution 的事件或游标推进任务订阅。任务订阅只返回目标 Execution 的事件；不可见目标按资源不存在拒绝，不因游标泄露其他任务。目标已获授权但游标属于其他 Execution、未知、越界或超出补发窗口时统一返回“重新加载时间线”信号。
- 实时补发受服务端配置的数量和时间窗口限制，时间窗口按平台持久化事件的时间计算，不信任 Runtime 提供的事件发生时间，避免单次重连无限读取。
- 游标超出补发窗口时，服务端返回明确的“重新加载时间线”信号；客户端先读取 Platform DB 中的持久化历史，再从新的游标继续 SSE。补发窗口不改变业务数据保留期限。

### 8.4 API 任务受理、等待与取消

产品行为引用 [任务 API PRD](../prd/PRD-agent-platform-M1.md#104-agent-api-与后台任务)，平台用例与事务归属引用 [工程 Spec §12.4](SPEC-agent-infra-M1-engineering-architecture.md#124-api-受理调度与恢复)。API task 是原 Execution，不能另建与其竞争的 task/session 状态机。

| 阶段 | Platform Dispatch / Store | RuntimeHost / Driver |
| --- | --- | --- |
| 受理等待 | 保存原主体、Agent/Conversation、输入引用、有效模型选择、幂等绑定、顺序/等待期限、Execution、工作项与必要审计 | 尚未调用，无原生 Turn |
| 准入投递 | 重验当前授权、能力、平台运行状态及对应 Workload 就绪事实，原子占用 Conversation 与 Agent 容量，按 8.1 取得租约并持久化投递状态 | 按原 executionId/operationId、输入/选择和 fence 持久接受、拒绝或报告 unknown |
| 已运行/取消中 | 保存实际事件、取消请求及 stop 工作项；停止未确认不释放 Conversation | 原 Session 执行；stop 与查询沿原操作，不回滚既有外部效果 |
| 待核实/恢复 | 占住受影响 Conversation，保存原引用和可解释状态 | 查询原接受/运行结果；不能盲目重建 Session 或重发副作用 |
| 已确认终结 | 保存真实终态及必要审计后释放占用，再准入下一个任务 | 已确认无仍可产生副作用的旧 Turn；损坏或不可恢复按 7.3 隔离 |

- API 幂等由可信主体类型/ID、操作与 `Idempotency-Key` 组成唯一绑定；请求摘要覆盖目标 Agent、显式会话选择及任务输入。默认新会话不能进入幂等键的先决条件：先在主体/操作作用域查原请求，再决定是否创建 Conversation。当前权限不足先拒绝；同键同请求返回原 Agent/Conversation/Execution，同键不同请求拒绝，不重复消耗容量或改绑。
- 首次受理与 Web/渠道命令共用同一 Conversation 数据库锁或等价条件更新边界，在同一用例事务内检查 Agent 状态、Conversation 占用及等待容量，再按所有入口共享的已提交顺序分配等待位置和平台规定的等待期限，保存表中受理记录。并发新请求必须在该边界内基于最新状态准入、等待或返回繁忙；API 与 Web 不能同时基于空闲快照占位，Web 新 Turn 不能越过已受理任务。启动/更新中允许等待；停止、停用或故障未恢复时拒绝，任务提交不能隐式启动或恢复 Agent。容量满时事务不创建新任务；受理响应只能在业务记录、工作项与必要审计均已提交后返回。
- Worker 只选择同 Conversation 最早且仍有资格的等待任务，跳过已终结任务；当前执行占用、取消未确认或恢复待核实时不准入下一任务。等待期限只终结尚未进入可能产生副作用的投递阶段；已处于接受结果不确定的任务须先完成 8.1 的查询/屏障，不能用等待到期伪造未执行失败。期限与队列顺序不因重启重置，调用方不配置逐任务执行时限。
- Dispatch 准入和实际发送前均须检查 Agent 当前运行状态及与当前 Runtime 修订/Workload 版本匹配的就绪事实（Runtime 修订见[工程 Spec §10.2](SPEC-agent-infra-M1-engineering-architecture.md#102-期望状态)），只有可运行且容量可用才发送；启动/更新中保留原等待顺序和期限。生命周期状态变更与容量/Conversation 准入共用 Agent 修订和条件更新边界；已占位但确认未发送的任务在启动/更新中退回原等待位置，停止/停用/故障则以原因明确失败。可能已发送或已活跃的任务保持原 Execution/Session 与占用：停止/停用沿既有 stop 和屏障收敛，故障或更新切换沿 7.3 查询/恢复，不能因 Workload 暂时不就绪直接重投、释放会话或伪造终态。
- 准入与取消、超时、撤权在同一锁定/条件更新边界互斥。取消先完成且确认没有在途投递时，直接终结等待任务；投递先发生则沿原 stopRequestId/fence 查询并停止。API 断线或单个凭证失效不取消已受理任务；系统取消按第 9 节执行。Runtime 已自然完成时保留实际终态，不能以迟到取消覆盖成功或失败。
- 首次运行取消在原 stopRequestId 的事务中保存平台规定的停止确认期限，重复取消与 Worker 重启不重置期限。期限到达仍未确认停止时，持久标记非终态的“待核实：停止确认超时”，保留原请求、Session、fence 和占用；Worker 沿原操作查询并恢复停止，确认无剩余副作用后才终结。自动恢复无法收敛时暴露受控运维处置原因与原执行引用，按 7.3 的隔离/恢复流程处理；人工操作也不能跳过屏障确认、直接释放占用或新建 Session。该期限约束停止确认，不限制原任务的正常执行时长。
- Host 接受结果 unknown 必须恢复查询；已持久 busy/rejected 是该原操作的明确结果，平台将已受理任务收敛为明确失败，不能换 executionId 重投。模型选择沿原受理绑定传递；当前 active 配置不再支持该选择时明确失败，不重新选择默认模型掩盖差异。
- API、Web 和渠道共用 Conversation 的准入与恢复规则；API 等待不会关闭当前 Turn 的合法补充指令能力。会话恢复最终失败时按 7.3 先确认代次屏障，再终结受影响任务；其他 Conversation 可在经验证容量内继续运行。

### 8.5 实际模型/工具事实与必要审计

标准 Driver 在实际模型传输、原生工具开始/结束或受控工具执行边界采集事实；Runtime 文本、整体 Turn 耗时和模型声称执行过的动作均不是采集证据。跨进程事实由 `packages/contracts` 的版本化 Zod Schema 发布，Worker 显式映射领域结果；不从日志反解析，也不直接传原生协议帧。

每项实际操作具有绑定 Execution 的稳定操作引用，真实的新尝试另有稳定尝试引用；开始、结束、失败或未知事实各有跨重连稳定的 `adapterEventKey`。事实携带操作类别、父操作关联（适用时）、实际时间/已确认耗时、状态及受限失败原因；模型附实际有效模型/配置引用和可采集用量，工具附实际工具标识及受控结果引用。不能确认的字段明确缺失或不适用，不填零或猜测；Connection 关联须满足第 9 节。

- Host/Driver 对工程 Spec [§10.14](SPEC-agent-infra-M1-engineering-architecture.md#1014-标准模板-session-sandbox-原生工具) 的平台中介调用（模型请求、Driver 执行的 MCP 与受控工具等）在现有执行侧持久层保存意图，完成崩溃一致性确认后才能开始该调用。普通 Turn 的 accepted 记录不能替代每次实际平台中介调用的意图。Session Sandbox 内的原生工具操作和获准的原生出网按 [8.5.4](#854-session-sandbox-原生工具) 只记录实际开始与终态事实。结果/未知事实沿原操作保存，保持原 Session 与恢复引用；平台中介调用中原生层隐藏的尝试无法可靠观察或控制时，明确记录能力缺口，不能宣称已通过该项 conformance。
- 尚未开始时意图保存失败则阻止操作并返回受限故障；操作已经可能发生但响应或结果保存失败时，只能保留未知并核实原操作，不伪造未执行、不自动重发副作用。Connection 自己保存 Provider 调用意图/效果，Runtime 仅保存自身工具操作，不替 Connection 决定外部结果。
- Runtime 事实复用 8.2 的日志、游标、fence 和重放确认。Worker 在同一用例事务内保存事件及必要平台审计，成功后才确认 Runtime 游标；失败时保留未确认事实并重试保存，不重新执行原操作。平台审计为查询权威，执行侧未确认记录仅用于可靠交付与恢复，不能提前回收。
- 平台 API/Dispatch 自产的受理、等待、投递和结果阶段与 Runtime 事实使用同一 Execution 关联。真实操作及其新尝试按稳定引用分别计数，重连/恢复不重复统计；Connection 记录在独立入口按真实调用核对。
- OpenTelemetry/Pino 导出故障只标记采集/导出异常，不改写任务业务结果；持久意图或必要审计失败按上述可靠性规则处理，两者不能混同。普通任务与 Eval 正文、附件、思考、证明和凭证不进入事实元数据、日志/指标/Trace 或审计；合法任务输入/输出通过受控业务数据路径保存与查询。

Codex 显式 Skill 调用复用现有受保护模型传输作为采集接缝。传输先核对已认证的原生进程、Thread/Turn 和
当前模型准入。仅当当前 Turn 有可信原生注入来源时，采集器才在受限请求解码及持久发送屏障内核对实际注入资源，
并关联本次 model attempt。屏障保存 `started` 后，采集器按工程 Spec 在传输侧关联完整出站请求与对应响应。回执沿现有 Runtime 事实交付，
字段、授权、恢复和待核实规则以 [工程 Spec §11.6](SPEC-agent-infra-M1-engineering-architecture.md#116-skill-hub版本绑定与-worker-装配)
及 [§11.6.4](SPEC-agent-infra-M1-engineering-architecture.md#1164-重放故障与证据边界) 为准。

固定 Codex 0.153.0 的离线模型请求观察显示 `SKILL.md` 字节进入结构化 Skill Turn。公开 app-server 的路径回显
和 Turn 事件只提供接受及生命周期证据。固定发行物的版本绑定与 Worker 装配见
[工程 Spec §11.6](SPEC-agent-infra-M1-engineering-architecture.md#116-skill-hub版本绑定与-worker-装配)。
逐 Turn 注入关联须独立取证。固定 Codex 0.153.0 缺少可信关联，实际加载记为 `LOAD_UNPROVEN`，
见 [#4226 的验收结论](https://github.com/AgoraIO-Extensions/agent-infra/issues/4226#issuecomment-7006425608)。
协议验证见 [#4226 的固定发行物回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4226#issuecomment-7003370147)。

#### 8.5.1 Codex 原生执行屏障

Codex 官方 release 的来源、协议/schema、sandbox、能力声明和安装校验以工程 Spec 的
[10.11](SPEC-agent-infra-M1-engineering-architecture.md#1011-codex-上游原生补丁与执行屏障)为准。
普通官方路径不假设存在私有 callback 或 barrier；没有可验证的每次尝试接缝时，不宣称该路径
通过原生屏障 conformance，也不以日志、普通 approval 或缓存补足隐藏尝试。无论路径如何，
每次平台中介调用仍须先保存 intent、重验当前授权并可靠保存结果或 unknown；官方路径无法
可靠控制该边界的平台中介调用必须拒绝或标记未支持，不能进入正式 conformance。Sandbox 内的
原生工具按 [8.5.4](#854-session-sandbox-原生工具) 默认启用，不以缺少该接缝为由拒绝。

Driver 直接执行的标准 MCP 使用工程 Spec
[§13.5.4](SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)
的官方工具请求/结果接缝，在原持久意图、当前授权与结果确认后交付原生响应。
它只覆盖受保护 Driver 内的实际 MCP 操作，不替代其他原生工具或私有 lane 的屏障。

首方工作区文本读取同样使用官方 client-tool 请求/结果接缝，由受保护 Driver 执行
`workspace.read_text_file`，与 Connection 工具分别处理。根目录取自已验证、仍存活的当前
Conversation 原生进程的 cwd，不接收模型提供的根目录或身份；新 Thread 保存工具版本，
恢复时保留原快照，没有该快照的历史 Thread 不自动获得读取能力。
Host 为已获准的工具返回可同步复验的当前授权回调，不携带 Relay Key，也不依赖 Connection
consumer 是否存在。

- 参数只接受有界相对路径；逐级拒绝符号链接、父目录跳转与非普通文件，校验打开文件和
  路径的归属与身份。每次最多返回 4096 字节的 UTF-8 文本，明确截断范围；每个 Execution
  最多四次新读取。已确认的同一请求不能再次触发 I/O，同一请求的参数变化立即拒绝；崩溃后
  未确认的请求保持 unknown，不自动重读。
- intent 绑定原 thread/Turn/callId、Execution、操作和尝试并可靠保存、确认后，才重验当前
  Host 授权并读取；实际开始、完成或失败沿既有操作事实记录，文件正文与路径不进入事实。
  结果交付前再次核对当前权限、停止状态、进程与原操作绑定。授权变化或结果保存失败时
  封闭交付，不以普通错误继续推理。
- 该工具本身不新增 Connection 或外部网络权利；原生 shell 与文件工具按 8.5.4 另行启用。测试可以在本机
  自有 Conversation 工作区准备明确的控制文本作为输入，但实际 Skill 加载、工具调用、
  当前授权、模型结果和终态必须来自真实链路；控制文件本身不证明业务授权或调用成功。

##### Codex Skill 的执行期文本输入

浏览器上传继续走 Platform 文件服务。带附件的 Skill 调用使用独立 Invocation V2；旧
Invocation V1 与 Host Native V4 不接收新增字段，继续生成和验证各自精确 Schema。新
Worker→Host Native V5 只为所选 Skill 携带附件 ID，command 不接受附件，不从自由任务参数
解析文件 ID。公开请求、持久 native payload、幂等摘要和原 Execution 绑定同一附件序列；
服务端在受理事务中复用文件 Core 的归属、available 状态与单次关联检查。

Native V5 沿用 V4 business Grant 的身份、Key 版本和只读附件语义，Grant 必须列出与请求
完全一致的附件集合；签名摘要覆盖 V5 业务请求的规范化字段及完整附件序列，排除 Grant
token 和独立私有 Key 原值及其摘要，仍精确绑定 Key 的用途、引用与版本。Host 在创建
FileBridge 前验证版本、
主体、Conversation、Execution、generation/fence、当前权限与摘要。恢复必须沿原持久输入
与冻结 Key 版本，旧请求不能通过默认空集合或重新解释参数取得文件；旧 V4 的独立私有 Key
交付含义保持不变。

Native V5 的 Key 恢复使用独立 RestoreExecutionKey V5 契约，旧恢复 V4 继续严格接收原
Submit/Native V4。V5 仅接受已持久受理的原 Native V5 请求：原业务摘要、附件序列、
accepted Host/operation 引用、代次/fence 和冻结 Key 引用/版本必须一致；不能将它降为
空附件 V4，也不能由恢复请求创建新的执行或 native intent。恢复 Grant 只恢复原执行的私有
Key 上下文，不授予附件访问，不恢复 File Grant、旧临时路径或重新物化文件；后续动作仍须
通过当前授权与原 journal/ACK 屏障。

Codex 仅接受 FileLimits 当前交集允许的 `text/plain`，最多四个文件，每个最多 4096 字节。
FileAuthority 的固定对象版本、descriptor、实际字节数及 SHA-256 必须一致；验证 UTF-8，
拒绝 NUL、超限和无法确认的内容。准备不授予模型写工具：受保护 Driver 在当前原生进程的
私有 cwd 内创建服务端派生、仅属于本次 Execution 的临时子目录，以排他方式物化普通文件。
目标不能由文件名、模型或浏览器指定；逐级拒绝链接、越界、非本人目录和覆盖。Skill 的可信
输入只补充文件的临时相对路径映射，原任务参数及 `parametersDigest` 不变；完整调用摘要
另包含附件，不传内部 URL、File Grant、
service token 或原对象引用；实际读取继续经过 8.5.1 的持久 intent、Host 授权与结果确认。

准备前后、工具读取与交付前都核对当前执行及撤权/停止状态。文件仅在本次受授权执行内
有效；终态、已确认取消、授权失效或恢复失败后有界清理，清理失败保留受限诊断与清理责任。
重启不恢复旧 File Grant，unknown 不触发重新下载、覆盖或新模型/工具尝试；需要控制核实时
保留原执行与屏障，不把旧副本解释成下一次执行的授权输入。路径、正文和凭据不进入业务
持久请求、Driver journal、操作事实或日志；清理归属只使用服务端生成的非敏感绑定。

此能力须在新旧契约消费者、FileAuthority/PostgreSQL/对象存储、Host/Driver 的当前授权、
跨主体/Conversation、停止、重启/unknown、损坏字节与清理 conformance 通过后才启用。
未实现或未验证时继续拒绝带文件调用；已有图片 `localImage` 路径及其他 Driver 的声明不被
静默扩大。实际浏览器正例须核对上传 fileId/内容 hash、所选 Skill source/package/version、
真实工具回执和终态；操作员直接向 Pod/cwd 写文件只属于读取机制 fixture。

以下是私有 FD callback、Connection bootstrap/recovery 或等价 native lane 的屏障约束。
依赖已停用边界的路径按 §10.1 拒绝；其原操作沿同一授权与事实合同核实。部署 provenance 必须声明 lane、协议/schema 与工具覆盖，且在任何业务
副作用前验证不可由模型/Owner 关闭的 native barrier；缺失、错配、断连、过期或配置被关闭
时 fail closed。该 lane 复用每个 Conversation 代次的原 native 进程、hook 关联及实际工具
执行路径，在执行边界增加强制、可等待且失败关闭的回调。现有 session/turn/tool-use 关联可
直接复用，每个真实新尝试补充稳定 attempt identity；不另建公开 RPC、capability 协商或业务
调度循环。Driver 向 native 继承专用私有文件描述符，native 接管后立即设置 close-on-exec；
通道随原进程生命周期关闭。工具子进程不能继承或重开控制端，模型/Owner 不能改写部署配置
或构造许可；不能用同 UID 可读取的环境变量 Token 或普通 socket 路径替代该隔离。普通用户
hook 与强制回调分别处理，原 app-server stdio 继续承担既有业务协议。

- Driver 把已验证的 thread/Turn/callId/attempt identity 映射到原 Execution 的稳定
  operationRef/attemptRef；每次真实重试单独建 attempt，重复协议请求复用原映射与决定。
  Driver 在同一既有持久层提交 intent 后，释放持久队列再等待当前 Host 业务授权；通过后
  返回仅对该 attempt、代次/fence 与有界期限有效的一次性 permit。Native 在真实 dispatch 前
  校验 permit 与本地取消状态；permit 缺失、过期、拒绝、协议异常或断连不产生该动作。
- 覆盖实际 shell/process spawn、apply_patch（含 shell interception）、非空 stdin/interrupt、
  后台进程真实完成、MCP/受控客户端 dispatch 与其内部新尝试。普通 approval、许可缓存和
  PreToolUse 成功均不跳过屏障；空 poll 属于查询，首次后台 yield 不是原 exec 的完成。
  工具 catalog 或执行路径变更须更新覆盖清单；无法控制隐藏尝试就不得宣称本项通过。
- 实际 spawn/write/客户端调用开始后记录 started；前置验证失败不记录虚构开始或耗时。
  Native 的有限结果或 unknown 由 Driver 确认可靠保存后，才交付原推理循环或进入下一 attempt。
  参数、stdin、正文、credential 和原生帧不进入事实；受控业务输出仍走原生合法存储路径。
- Permit 与结果确认采用可取消的异步请求，不能阻塞 stop/status 消费。停止、撤权或代次隔离
  封闭新准入并处理所有在途请求/后台进程；未确认停止不释放会话。终态事件发布前，各已发生
  attempt 的结果或 unknown 必须已进入同一 journal。
  Codex 的推理 Turn 完成允许后台终端继续运行；Driver 在既有 journal 记录该原生终态，
  直到原后台 attempt 的实际结果持久化前，保留 Execution 与 Conversation 占用，不提前发布
  平台完成。停止复用原生后台终端查询与逐进程终止接口，按原 callId 绑定选择执行源；
  控制请求的 ACK 不作为进程退出证明，仍等待原 attempt 的真实结果，未知时继续保留占用。
- 任一侧在 intent、dispatch 或结果确认附近崩溃，恢复只核实原 attempt；未决记录封闭原 Turn
  的新动作，不自动重发。已保存真实结果而原生输出交付不明时保留真实结果并标明交付未确认，
  不改写为未执行。公共事实/必要审计/游标确认继续遵循 8.2/8.5，不建立第二事实或授权数据源。

原生子 Agent 沿用原 Codex 多 Agent 能力、Submission 队列与任务生命周期，归属发起它的
同一平台 Execution；不新建平台 Conversation、Session、任务循环或身份服务：

- 父工具实际 attempt 的可信引用通过 Core 内部交接进入原提交队列。真实 child thread 与
  submission ID 在入队前以来源预留记录持久保存，覆盖父工具先返回、child 尚未开始的
  占用窗口；该记录不声称 child Turn 已发生。已入队后调用方丢失 waiter 不撤回原提交。
- Started 使用实际 thread/Turn，在原任务异步入口、所有可产生动作的生命周期回调及
  推理之前，通过同一私有 FD 将来源预留绑定到原 Execution。队列消费栈及 active Turn
  锁不能等待该交换。Steered 沿既有 Turn，在真实输入追加前核对已确认且不可变的来源
  归属、本地取消和期限；离锁核验后重新取锁必须仍是原 thread/Turn，不能误投下一 Turn。
- Driver 从同 Conversation 内已保存的父 attempt、permit 和实际 started 回执验证子来源，
  递归归到原 Execution。父/root header、普通 spawn 返回值及共享 session 标识只能辅助
  核对，不能创建关联。父工具完成或原 permit 后续到期不抹除已发生的来源；子来源每次
  模型或工具动作仍检查原 Execution 当前授权。模型入口按工程 Spec 10.8 的进程 token
  与已持久来源查询，不凭首个 HTTP 请求建立子 Turn 准入。
- 原 Execution 的完成条件同时包含根推理结束、全部来源预留已核实、child 推理与收尾
  已确认结束，以及原模型/工具/后台结果已可靠保存。停止先封闭所有来源新准入，再按
  已存 thread/Turn 和原 callId 定向控制；父推理完成不阻止同 Execution 已确认且仍活跃
  的 child 继续工作。未知、RPC ACK 或一次空列表不释放占用。
- 取消确认必须等待原任务实际 join、abort hooks 和可产生动作的收尾结束。正常完成已
  移出活动任务但仍执行 hooks 的窗口继续占用；interrupt 找不到活动任务不代表收尾结束。
  FD 交换开始 I/O 后取消，必须先关闭原通道再释放交换锁，不能复用半帧或迟到回执。
  来源绑定或结果确认失败时沿原引用核实，不能重发 spawn、send_input 或新 Turn 补证据。

这里的 attempt 是一次原生工具执行或受控客户端实际 dispatch；该采集不声称覆盖任意 shell
内部的每个 syscall、子进程或网络请求。Connection 的 Provider 尝试与真实外部效果仍由其
独立服务负责；Runtime 不能从工具成功推断 Connection 成功。

#### 8.5.2 Codex 模型切换前置压缩

模型选择与前置压缩的边界见工程 Spec
[10.8](SPEC-agent-infra-M1-engineering-architecture.md#108-codex-原生模型传输边界)。下文描述要验证的行为，原补丁方案已由[官方发行物规则](SPEC-agent-infra-M1-engineering-architecture.md#1011-codex-上游原生补丁与执行屏障)取代。
Driver 仍只准入本次 Execution 冻结的 B；压缩与后续普通采样都是 B 的真实模型请求，复用
8.5 的模型 operation/attempt、用量和持久确认，不新增授权用途或第二套事实来源。

- 固定原生的 `CompHashChanged / PreTurn` 与 `ModelDownshift / PreTurn` 实际压缩调用点显式使用
  当前 B 的 TurnContext/StepContext，包含原有效模型 profile 与已验证 reasoning；保留
  原 comp_hash、基于 A/B 原上下文的前后窗口比较、触发时机和实际压缩路径；不能用 B
  覆盖供触发判断的 A 上下文。原生旧模型 metadata 只参与原历史与触发判断，不读取或恢复
  A 的凭据，不要求已删除的 A 选项仍获准。
- 保持原 Session/thread/Turn、历史和恢复引用。前置压缩仍在本次新用户消息及上下文更新
  入历史前执行，成功后按原生顺序安装压缩历史并用 B 处理新消息；已有产品消息不被重写。
  原生历史标准化、窗口限制、overflow 处理与摘要安装算法保留；历史及传输层的禁止事项遵循
  [工程 Spec 10.8](SPEC-agent-infra-M1-engineering-architecture.md#108-codex-原生模型传输边界)。
- 每次真正转发前按 8.5 保存意图并重验当前授权；原生内部 retry 也受相同屏障约束。
  结果或 unknown 沿原 operation/attempt 保存。任一已发请求结果未知时封闭原 Turn 新动作，
  只核实原请求；不得借新 attempt、permit、operation、进程重启或恢复重放压缩或开始回答。
  已保存模型结果但原生历史安装或输出交付无法确认时，保留真实结果并标明未确认状态，
  不改写成未执行，不重新调用模型补证据；停止及占用收敛继续遵循 7–8.5。
- B 被撤销、选择不匹配或持久意图失败时，按既有模型边界拒绝尚未转发的请求；provider
  拒绝、不完整响应及恢复失败沿原生与 Driver 已确认的事实返回脱敏失败或 unknown。
  原生既有 overflow/retry 不构成跳过意图、unknown 或取消屏障的许可；明确失败与允许的
  后续真实尝试仍按现有契约判定，不因本策略增加重试或永久失败政策。
- local 压缩不会按 comp_hash 自动证明或转换跨模型的 reasoning/加密历史兼容性。
  remote compaction 的上游 B fallback 不证明 local provider 兼容，也不授予其重试策略。
  完整验证矩阵以[第 11 节](#11-验证)为准；任一路径仍发 A 时继续拒绝并登记未完成差额，
  部分案例通过不能签收完整模型切换修复，不以此限制 PRD 支持范围。

#### 8.5.3 OpenCode 原生工具回执

OpenCode 的来源、维护和启用前置以
[工程 Spec 10.13](SPEC-agent-infra-M1-engineering-architecture.md#1013-opencode-原生工具回执与来源)为准。
Sandbox 内的 OpenCode 原生工具按 [8.5.4](#854-session-sandbox-原生工具) 默认启用；本节的执行叶子、
逐 attempt 回执与 fail closed 要求只适用于需要承担平台中介调用的工具路径。
Generic ACP 保留权限、进度与未知结果的协议语义；可信开始与结果只由经过验证的实际执行端提供。
公开 Plugin 接缝的可用性须在固定源码和 artifact 中核对，不假定 before hook 位于工具内部
权限检查之后，也不假定成功后的 after hook 覆盖抛错、取消或内部新尝试。

官方公开扩展的替代边界由固定工具扩展请求现有 Driver 信任域中的执行叶子完成实际 I/O。
扩展请求与模型/ACP 进度不能写入可信回执；只有执行叶子沿原 journal 记录实际开始和结果。
模型可用的每项工具须先验证与原承诺行为等价，原 built-in 及其他可绕过该叶子的入口须实际
阻断。固定扩展、工具和配置受版本/hash 与只读装配控制，不加载 Owner 或工作区可写的替代
实现；提示词、默认配置或一条自有工具成功不能证明完整覆盖或隔离。

公开入口须把每个真实执行请求无歧义地绑定到 Driver 已冻结的原 Session/Execution、代次
和 fence，并持久保存 request 与 operation/attempt 的映射。固定 V1 ToolContext 未公开
callID，不能依赖未声明字段、当前 Execution、参数相等、队列次序或模型自报 ID 补足绑定。
before hook 提供 callID 本身不证明其与实际请求的关联；同参数并发、跨 Execution、旧请求
重放及原 Session 重启均须实证。不能建立可信映射时拒绝执行，不补造原生调用事实。

- 原生接缝将可信 session/Turn/callId 和每次内部尝试绑定到原 Execution、代次/fence
  与稳定 operationRef/attemptRef。重复控制请求复用已保存决定，真实新尝试独立标识；
  模型参数、ACP 任意进度帧与另一 Execution 的相同 tool ID 不能建立该绑定。
- 每次实际文件操作、process/client dispatch 前，Driver 沿现有 journal 确认 intent，
  释放持久队列后等待当前 Host 授权。实际执行端校验该 attempt 的许可、代次和本地取消状态；
  拒绝、过期、错配、断连或持久确认失败不开始动作。工具内部权限与普通 hook 保留原职责，
  许可缓存不跳过每次屏障；最终操作内容变化须重新核对，不能使用变更前的许可。
- Permit 是准入确认。started 只来自实际 I/O 或 dispatch 已开始的回执；前置验证、
  权限等待和拒绝均不记录虚构开始或耗时。结果、抛错、取消和可能发生后的 unknown 沿原
  attempt 保存并确认，确认完成前不向原生推理循环交付该结果或开始后续动作。
- 控制通道复用现有 Driver/Native 生命周期，ACP stdio 继续承担业务协议，不增加公开 RPC、
  capability 协商或调度循环。接管的控制端必须隔离于工具子进程并在 spawn 前封闭继承，
  模型/Owner 不能关闭、改写或伪造许可；同 UID 可读取的 env Token 或普通 socket 路径
  不能作为隔离证明。确认等待可取消且不占用状态/stop 消费所需的持久锁。
- stop、撤权和 generation barrier 封闭新准入并排空在途控制请求及实际执行源；未确认
  停止不释放占用。任何一侧在许可、实际开始或结果确认附近崩溃，只核实原 attempt，
  保留已保存结果和未确认交付；未知不自动重发，也不借新 attempt 或 Session 补证。
- 工具覆盖清单绑定真实 artifact 及扩展：原 built-in 与替代叶子分别记录，read/write/edit
  及其内部动作逐项验证，声明的
  其他 built-in、委托调用、后台动作和内部 retry 都独立覆盖。能力缺口保持未通过，
  不从另一工具的结果推定；正文、文件内容、参数、凭证和原生错误留在受控业务路径，
  不进入操作事实或遥测。公共事实、必要审计和游标继续使用 8.2/8.5 的唯一事务边界。

#### 8.5.4 Session Sandbox 原生工具

准入范围、操作分类与凭证要求以工程 Spec
[§10.14](SPEC-agent-infra-M1-engineering-architecture.md#1014-标准模板-session-sandbox-原生工具)为准；
本节只维护各 Driver 的协议身份映射和事实来源，不把映射当作工具 allowlist。固定版本的工具目录变化
时同步验证；未列入旧映射的原生工具仍须沿上游身份透传，无法验证隔离时才在副作用前 fail closed 并
记录具体缺口。

| Driver | 启用的原生工具 | 审批与权限应答 | 工具事实来源 |
| --- | --- | --- | --- |
| Codex | 官方 lane 放行原生工具的声明与事件：命令执行、补丁与文件变更、列举与搜索、原生 Skill；供应商托管的 `web_search` 不作为 Sandbox 原生工具，随模型请求执行时按平台中介调用路径保存 intent、授权及结果或 unknown | 部署配置固定为不发起审批；若仍收到审批类 server request，只可能是越出 Sandbox 的提权请求，一律拒绝，不判为协议无效。`request_user_input` 的平台交互入口待接入，当前 Driver 回 JSON-RPC 错误，此结果记为能力缺口 | 原生 item 的开始与完成通知（命令执行、文件变更、搜索、MCP 调用等）；`web_search` 使用模型调用事实 |
| Claude SDK0.3.246/native2.1.246 | 固定 SDK release 的完整 native tool 目录；依赖旧命令入口的 Bash 按工程 Spec §10.14 拒绝；网络 tool 沿下述独立模型传输路径启用 | 文件路径与其他可用工具沿各自的既有策略；网络直接 GET 受部署出站约束，内容处理辅助模型与 provider 请求都须独立模型准入；未知 native identity 不因平台 allowlist 被隐藏 | 本地工具由已确认原生回报形成 `sandbox-local` 事实；实际 tool identity 原样保留 |
| OpenCode1.19.0（ACP） | 固定 ACP release 公告的完整 native catalog；依赖旧命令入口的 shell 按工程 Spec §10.14 拒绝，网络 tool 使用部署批准的 provider；模型 id 含 `gpt-` 且非 `oss`/`gpt-4` 时用 `apply_patch` 代替 edit/write | 平台不提供 ACP `fs`/`terminal`；按实际 native tool identity 与参数校验批准本 Conversation 操作，所有 patch 路径都须通过；webfetch 是直接 GET，不携带外部账号凭证 | ACP `tool_call`/`tool_call_update` 按 call ID 保留公告身份与终态；未列入旧映射的 native tool 仍透传 |
| Pi0.99.0 | 固定 CLI 的完整 builtin/extension native tool；依赖旧命令入口的 Bash 按工程 Spec §10.14 拒绝 | 固定工作区文件策略；拒绝 builtin 和 extension 的普通 Bash 回退 | `tool_execution_start`/`tool_execution_end`，显示实际 native tool identity |

网络工具与模型接线（#3664）按以下条件交付，不能仅增加 allowlist：

ACP 权限应答仍要求当前 Session 中已公告且未完成的 call ID，并保留公告的工具身份。
通用 ACP 的公告参数缺失或为空对象时，用同一次权限请求的参数执行原授权器；已有非空
参数冲突则拒绝。固定 OpenCode 的权限请求可能携带 diff/provider 等展示元数据而不是调用
参数，其受信 launch 明确只采用公告参数。输入不足时最多等待一秒接收同一调用的参数更新。
kind 冲突仍拒绝，请求的显示 title 不覆盖公告身份；不能借参数补齐放宽路径、网络或跨
Session 约束。仍无完整参数时由原授权器按当前输入判断，不能默认放行。
异步授权器返回后重新核对同一公告、Session、工具身份和有效参数；期间调用完成、重新
公告替换、参数冲突或进程退出均拒绝，相同完整参数更新不影响原授权结果。

- Claude `WebFetch` 的原生抓取和重定向使用部署批准的网络；其内容处理辅助模型固定到本 Execution
  已批准的当前模型，不采用原生未批准的默认小模型。固定 native 使用 disabled thinking、当前 effort 与同一已批准模型；该 profile 由受控 native fixture 核对。
- Claude `WebSearch` 使用获准 Messages endpoint 的原生 server-search 能力；请求与结果块严格验证，
  不支持该能力的 endpoint 给出受限的不可用原因，不转换成另一个搜索服务或个人凭证。
- 主请求、后续模型回合和辅助请求分别绑定 operation/attempt、当前 Execution Key 与实际模型；
  每个发送前保存 intent 并核对当前授权，用量取该响应本身，缺失不补零。原生重试不能清除已发送
  unknown 或换新身份重放。正文只留业务流，事实只保存关联、阶段、受限失败码与可获计量。
- OpenCode `websearch` 固定使用该 release 的匿名 Exa 路径 `https://mcp.exa.ai/mcp`；镜像装配只开启
  这一固定原生 provider，不读取宿主 `EXA_API_KEY`、`PARALLEL_API_KEY`，也不随机切换目标。
  是否可达由现有部署批准的出网策略决定；默认策略未批准时保持网络拒绝，工具明确报告不可用。
  该接线不增加网络许可、账号授权或第二套策略开关。
- 原生 Skill 继续沿已验证 Applied generation 接口，不接管 #3553。需要额外模型的 task/sub-agent、
  当前未部署的 Linux PowerShell，以及未经验证的 LSP/question 功能不凭导出目录自动启用。

- 凭证：模型传输 token、Connection/MCP/Browser token 和 `AGENT_INFRA_*` 变量不进入工具子进程的
  环境（Codex 通过 shell 环境策略排除，Claude、OpenCode、Pi 由 Driver 在启动原生进程时移出或改经
  受保护通道交付），`/proc` 读取继续按工程 Spec §10.9 拒绝。某个 Driver 无法证明隔离时，只保持对应
  工具关闭并记录缺口。Codex `container-boundary` 下同 Session 的 loopback token 与 Driver 事件
  暴露是工程 Spec §10.14 的限定例外，范围与期限只以该处为准，本节不扩大。
- 事实：工具开始与终态沿 8.2 的日志、游标与重放确认发布，复用 8.5 的操作类别、稳定引用和受限
  失败原因；命令、参数、输出和文件内容不进入事实。一次工具失败只是工具结果，不使 Turn 失败或
  触发协议错误。
- 恢复与停止：崩溃后不重放原工具；原 Turn 沿 7.3 收敛为真实终态或 `unknown`。停止先中断原生
  Turn，按原生接口结束该 Turn 的前台工具；Turn 结束后残留的后台进程按 Spec §10.14 处理，不延长
  占用。
- 不变：8.5.1 的 `workspace.read_text_file`、Driver 执行的标准 MCP 与模型传输仍按平台中介调用处理；
  跨 Conversation 隔离沿用 10.2 与工程 Spec §10.9。

#### 8.5.5 会话 Sandbox 文件交换

附件物化、回答内 `sandbox:` 引用、`result.file` V2 与 ACP 块的规则以工程 Spec
[§15.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1544-会话-sandbox-文件交换)为准；
本节只维护各 Driver 的接入点。

| Driver | 附件的原生图片输入 | 平台指令注入点 | 最终回答确认点 | 移除的隐式发布 |
| --- | --- | --- | --- | --- |
| Codex | app-server v2 `UserInput` 的 `localImage`，指向物化后的工作区文件 | thread/start 的 `developerInstructions` | `item/completed` 的 agentMessage 文本，在 `turn/completed` 写终态前解析 | apply_patch `fileChange` 的 `persistNativeFileChange` |
| Claude | SDK image 内容块 | 平台固定的 `systemPrompt` | SDK `result` 消息，在写终态前解析 | PostToolUse 中 `Write`/`Edit` 的结果文件分支，工具事实保留 |
| OpenCode（ACP） | ACP image 块，需协商 `promptCapabilities.image` | 平台只读的 `instructions` 文件，不放在工作区或可写位置 | `session/prompt` 返回 stopReason 后、写终态前；`agent_message_chunk` 的 `image`/`resource_link` 块在流中暂存，一并处理 | `tool_call` diff 的 `newText` |
| Pi | RPC image 块 | 系统提示钩子 | `prompt` 返回 stopReason 后、写终态前 | `write`/`edit` 执行完成后的结果文件 |

- 附件清单格式：原生用户输入之后追加一个平台块，每个附件一行，列出名称、媒体类型、字节数和工作区相对路径。
  文本由平台固定，不含 fileId、对象引用或 Host 路径。
- 平台指令只说明附件清单的位置，以及 `sandbox:` 引用的写法和上限。指令随 Driver 版本维护，
  不进入事件、审计或遥测。
- 最终回答取本次执行已确认的全部文本事件，按顺序拼接；只解析一次。发布计划与进度的持久化、重启后的收敛
  以及超过 10 个引用时的记录方式，以工程 Spec [§15.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1544-会话-sandbox-文件交换)
  的“解析与发布”为准。
- Codex `localImage` 指向工作区内的物化文件，app-server 在处理 `turn/start` 时才按路径读取。物化完成到读取之间
  有毫秒级窗口，同一 Sandbox 内残留的后台进程（[ADR-0031](../adr/0031-enable-native-tools-inside-session-sandbox.md)）
  理论上可以在窗口内替换该文件。结论：接受，不改实现。理由：
  - 能写这个文件的只有本 Session Sandbox 内的进程，它们本来就能读写本会话工作区、影响本会话后续的模型输入；
    替换只改变本次 Turn 的模型输入，不跨 Conversation、Session 或主体。
  - 工作区副本不是权威数据：附件的权威字节仍在 File Authority，平台消息、事件与审计不受影响；
    结果发布另按 §15.4.4 以 `O_NOFOLLOW` 打开并基于同一文件描述符校验，不依赖这个副本。
  - 改指 Host 临时副本或改为内联图片字节，都要改变上表规定的原生图片输入，前者还须另行证明该副本对 Sandbox 内进程
    不可写；窗口的影响只限本会话自身，收益不抵成本。
- 每个引用的工具事实使用平台工具标识，按 8.5 的操作类别、稳定引用和受限失败原因发布；
  事实中不含路径和文件内容。
- 能力声明：Driver 通过 conformance 之后，才把附件与结果文件 capability 设为可用。
  conformance 须覆盖物化、引用发布、恢复、越界与符号链接负向用例。

#### 8.5.6 安全验收证据的实现时序

证据类别、字段、读取授权、隐私与版本以工程 Spec
[§18.5](SPEC-agent-infra-M1-engineering-architecture.md#185-runtime-安全验收证据) 和
[§9.3.2](SPEC-agent-infra-M1-engineering-architecture.md#932-原调用准入核验授权) 为准；本节只维护
Host、Driver、Worker 与 API 的观察点、交付顺序和升级回滚。

原生隔离观察：

1. 部署启用验收窗口后，Host 按部署注入的窗口配置与本次业务 Grant 的主体、Agent 判断该 Execution
   是否在窗口内，不为此新增 Turn 提交字段；不在窗口内时 helper 只得到 `unsupported`。
2. 模型在原生工具中执行固定 helper，只传场景标识。受保护 launcher 或 runner 确认实际执行的是冻结
   的 helper artifact，记录其内核进程实例，并建立只与该实例绑定的结果通道；同 UID 子进程无法写入
   或冒充该通道须由实现证明，否则对应 Adapter 为 `UNPROVEN`。目标由 producer 按场景与原绑定在
   内部解析。
3. Driver 把 helper 结果与同一 native item 的开始和终态、operation/attempt 关联，生成不可变证据，
   在 Host 证据日志中完成 durable commit。证据日志与业务 journal 分开，有独立游标和 ACK。
4. Worker 按已协商的证据能力续读证据日志，复核窗口、场景、producer 版本、原范围与绑定后写入受限
   证据记录，提交后才确认证据游标。重复投递返回原记录；保存失败只重试证据，不影响业务事件、
   终态或 ACK。
5. 模型上下文由 Codex 与 OpenCode 的既有受保护模型传输分别在原 admission 与 model attempt 绑定处
   观察：每个实际发出的请求在内存中比对合成 marker，执行结束时只有全部承载上下文的请求都已映射
   且无观察缺口，`observationComplete` 才为真。marker 值、请求与响应正文不进入日志或证据。
6. API 读取时按 Spec §18.5.1 重新确认当前读取权与原范围，在写出响应前再次复核。

控制时序诊断：

1. Host 控制 handler 入口取时间并为该控制分配 `monoSequence` 起点；服务认证、请求形状与原绑定
   核实后输出 `control_received`，校验与当前授权复核后输出 `control_validated`。
2. 原控制记录的 durable commit（[8.1](#81-消息与命令幂等)）返回后输出 `latch_commit_confirmed`；
   已确认的重放只输出 `original_result_read`。
3. Driver 进入既有 interrupt 路径。Codex 在 RPC bridge 的实际写入被接受时输出
   `interrupt_write_accepted`，原 response id 匹配且空结果通过协议校验后输出 `native_interrupt_ack`。
   协议没有中断响应的 Driver（例如 ACP 的 cancel 通知）对该阶段记 `not_applicable`，不用其他事件
   代替。
4. 原终态持久更新完成后输出 `terminal_commit_confirmed`；独立 executor 的进程组退出仍以
   [10.3](#103-codex-session-独立-executor-提案) 的排空码为准。
5. 诊断经既有 stdout 日志白名单与背压处理写出，写入失败不进入控制路径的错误分支。runner 的
   观察使用自己的 `clockId`，与 Host 之间只按经认证的请求与回执关系排序。

原调用准入核验：

1. API 收到原主体或获批运维窗口的核验请求，Core 按当前读取政策与原持久记录解析 Spec §9.3.2
   的原范围，不可见与不存在同形返回；通过后在一个事务中保存核验请求与 challenge，不写业务记录。
2. Worker 以 durable lease 认领核验请求，回读已提交的当前 generation 与 resource fence，签发核验
   证明，只向持久映射的原 Host 投递；原 Host 不可达或已退休时记 `unproven`，不改投当前 Pod。
3. Host 校验证明后调用与业务路径共用的纯准入检查：原操作与 native 映射唯一、generation barrier、
   原授权、停止与控制状态、期限和原操作最高执行 fence。该检查没有 Driver、模型、工具或持久写依赖；
   challenge 与速率状态单独有界保存。
4. Worker 校验响应绑定后写入 `original_admission_check` 证据。调用方按 Spec §18.5.1 读取结果，API
   在写出响应前复核当前读取权与原范围。核验期间原事实变化时重新核验或记 `unproven`。

升级与回滚：先部署 Worker、Core 与 Store 的证据接收、校验与读取，再发布 Host/Driver producer。
Host 只在 Worker 声明对应证据能力后产生隔离证据与核验结果，否则返回 `unsupported`。控制时序
诊断没有消费者依赖，可单独发布。回滚后旧 producer 不再产生证据，已保存证据保持可读；旧读取端
遇到未知证据类别显式拒绝。回滚不删除证据，未确认的证据日志随 Session 正常清理，不影响业务。

### 8.6 Eval 复用

Eval 在 Platform 管理数据集/标准版本、实验、规则/人工/模型评分、复核与反馈；Runtime 不保存另一份实验状态，也不负责汇总质量分。每个样本复用原发起主体获准的任务用例，默认使用独立 Conversation；模型调用和独立模型评分使用 Agent 默认 Relay Key，展示费用归属，Key 不可用时对应执行或评分失败而不重跑已完成样本。正常执行/查询/取消和实际模型/工具采集均遵守本 HLD。

Platform 在受理、实际投递及数据读取前校验当前 Agent 使用权和独立 Eval 用途授权；Worker 不能用服务身份或 Owner/应用责任人角色扩大权限。Runtime 只消费已获准的任务输入和模型选择，受信执行事实回传实际模型/配置、时间及可获得的用量，由 Platform 关联实际模板/镜像及数据集/评分器版本。评分重试不重跑业务任务；标准模板历史版本对比不赋予 Owner 锁定生产旧版本的能力。

测试集与输出属于受控 Eval 数据，线上正文不自动进入数据集。工具使用受控测试账号/环境/响应，不能自动重放线上写操作，Connection 授权仍独立生效。自定义 Agent 只按已验证任务和采集能力参与；`self-managed` 的声明或管理 API 不能开启平台 Eval。详细质量、评分、数据生命周期与反馈规则引用 [工程 Spec Eval](SPEC-agent-infra-M1-engineering-architecture.md#184-eval-数据与执行)。

## 9. Runtime 身份上下文

身份解析、Execution Grant、Connection 独立直连和自有交互入口的 Auth Gateway 以工程 Spec 的[服务端授权上下文](SPEC-agent-infra-M1-engineering-architecture.md#93-服务端授权上下文)、[Connection 架构](SPEC-agent-infra-M1-engineering-architecture.md#13-connection-架构)和[自有交互入口](SPEC-agent-infra-M1-engineering-architecture.md#143-自有交互入口)为唯一权威。Runtime 和 Adapter 只消费这些边界：

- 每个 Turn 和每条补充指令只接受投递前按当前权限签发的短期 Execution Grant，绑定用户/应用类型及稳定主体、Agent、Conversation、Execution、渠道、命令与附件范围；标准模板业务 Grant 还按[平台 PRD 第 8 节](../prd/PRD-agent-platform-M1.md#8-标准模板的模型配置)绑定本次 Key 用途、引用和版本而不含原值。固定 env、API/浏览器身份字段和 Runtime 返回值不能替代当前身份或扩大原受理范围；应用任务不能映射为自然人责任人的任务。
- API 凭证只在平台入口校验，不送入 Runtime。单个凭证过期/撤销时平台关闭该凭证的访问与订阅，已受理任务继续；同主体另一有效凭证可以按当前权限查询/取消，其他主体不能接管。任务详情、SSE、附件及自身审计匹配提交主体，Owner/责任人无额外内容访问权。
- 主体禁用或 Agent 使用权撤销时，平台取消等待任务并为活跃执行持久发出系统 stop；RuntimeHost 执行已确认撤权控制后阻止该执行的后续受控命令和模型/工具操作，直到按 8.1/7.3 确认停止或隔离。控制操作独立于调用方权限，已发生效果保留；短期 Grant 不能被用于绕过已接收的停止/屏障。
- Agent/客户端使用原执行用户或应用在 Connection 独立取得的客户端访问凭据直连 MCP/API；后台执行同样遵守，Pod/workload、Runtime Execution Grant 和平台服务身份均不用于替代 Connection 授权。凭据缺失/失效时拒绝调用，不能回退到 Owner 或应用责任人的身份。平台不代理、签发 assertion、校验 Owner Action policy 或复制 Connection 目录/状态/审计，外部账号原始凭证始终留在 Connection。
- 关联遵循工程 Spec §13.2：受信工具采集在调用前绑定原 Execution/操作/尝试，只从同一次经认证的 Connection 请求/响应取得 Connection 服务端生成的原调用引用，并在 Connection 自身授权下核实主体、操作及原记录与本次请求一致。采集证据随 8.5 的事实可靠保存，平台只接收关联引用和核实状态，不接收 Connection 客户端凭据或调用记录副本。Runtime 摘要、自报 callId、模型转交的真实引用、签名或任意相同字符串都不能独立建立绑定；同主体/Agent 的其他 Execution 调用也不得被重绑。响应丢失时仅沿原操作查询核实，不重发工具操作；缺失/未知如实展示。两侧分别在受控 API/页面查询，关联不授予权限；Connection 的引用返回与核实接口、OAuth、LDAP 和 Grant 协议由独立服务维护，见[产品边界](../prd/PRD-connection-M1.md#3-系统边界)。
- `self-managed` 使用平台身份入口时，自定义 Agent 服务端只信任 Auth Gateway 传递的短期签名上下文并负责校验；浏览器身份字段不能改变最终身份。该上下文不创建 Platform Conversation、Execution 或 Execution Grant。

### 9.1 Codex 独立 Connection consumer profile

Agent 的 Consumer 关联（自动登记或 Owner 手工关联）和逐用户/安装 OAuth client 准备遵循工程 Spec
[§13.5.7](SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)。
Worker 登记回执不产生 Runtime 执行授权；Host 只消费匹配原用户、Agent 和安装修订的获准输入，
不把长期 Consumer 关联当作共享 OAuth client 或 Token，也不因已登记而跳过保护与真实接入验收。
首次安装时 Worker 交付私有供应，Host 向 Worker 只读核对当前授权。接口方向、身份和复核范围见
[工程 Spec §13.5.6](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。

固定官方 Runtime 的标准 MCP 客户端优先消费 Connection 签发的 OAuth token 或获准 PAT。
主体/Agent 独立 token、binding、SecretRef 与保管边界以
[工程 Spec §13.5.3](SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)
为唯一权威。配置和 token 可用不证明真实工具事实或完整 Connection conformance；各模板的
固定版本、实际客户端与凭据保护须分别验证，不能从 Codex 安装说明外推其他 Driver。

客户端使用完整获准 profile 的 HTTPS origin/resource 与当前 token。RuntimeHost 已验证的
原 Execution principal、Agent、Conversation 和 generation 只用于选择受保护客户端绑定；
Connection 仍在每次请求及 Dispatch 边界独立鉴权。Owner、应用责任人、控制命令或 workload
身份不能替换原主体。token 不进入普通配置、env、argv、模型、工具子进程、持久 journal
或日志；缺失/失效时拒绝，不使用其他主体或共享部署 token fallback。相同用户的不同 Agent
使用独立 token，Session 恢复不能借另一主体、Agent 或 Sandbox 的客户端状态。

标准客户端需实证 token 只被获准 HTTP/MCP 消费边界读取，工具子进程和其他主体/Agent
不能读取文件、内存或继承凭据。仅有普通配置 Header、环境变量名或文件权限声明不能证明
隔离；当前官方版本不具备所需保护时，该能力保持未通过，不通过新增代理或 token 暴露绕过。

受保护 Host 的进程准入（内存访问保护二选一、各自前提、适用的 Pod 形态与最终镜像负例）只在
工程 Spec
[§13.5.4](SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)
的“初始受保护 Host profile”定义，取舍见
[ADR-0051](../adr/0051-accept-non-dumpable-credential-holder-for-standard-mcp.md)。Host 与安装
供应 initializer 在每次读取受保护材料前按该段复核；不满足、不可核实或状态变化时以固定错误码
`CONNECTION_STANDARD_CLIENT_UNAVAILABLE` 封闭标准客户端能力，不读取受保护材料、不领取新 token，
原控制与只读恢复不受影响，也不回退到普通 Secret/env 或其他 profile。

Runtime 可按工程 Spec
[§13.5.4](SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)
选择 Driver 作为直接标准 MCP 客户端：token 保留在 Host/Driver 受保护边界，原生只通过
固定官方工具请求/结果接缝交互。此客户端不提供 MCP 转发服务，不取得 Provider 凭据，
原主体/Agent/Session 选择与秘密保护、结果等待和失败关闭完整遵循该节；不能用工具定义
或 response 可用声明整个原生 barrier 已通过。取舍见
[ADR 0019](../adr/0019-run-standard-mcp-in-protected-runtime-driver.md)。
安装来源、分离 material、不可变修订和原子交付仅遵循工程 Spec
[§13.5.5](SPEC-agent-infra-M1-engineering-architecture.md#1355-受保护安装交付)。
Runtime 内接收不替代合法领取；配置缺失与已配置但不可用分别处理，原控制和已有工具
快照保持。供应未知时不选择普通 Secret/env、原生 helper 或 Worker 解密作为替代。
标准 OAuth 的合法领取、回跳转交、原主体确认、发布与不确定性只遵循工程 Spec
[§13.5.6](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。
API/Worker/Web 不取得 Token；OAuth 事务来源不代替原主体/实例映射与 Connection 当前授权，
供应合同不足时不启用，PAT 路线不被 OAuth 回跳或兑换要求覆盖。

平台自有的安装确认、非敏感命令交付和 callback 定位沿同一 §13.5.6 实施：Worker 使用
会话级安装投递授权，不依赖业务 Execution，不为登录创建或延长 Turn；Host 的 `createRuntimeOAuthApp` 为
`createProtectedRuntimeOAuthClient.callback` 使用独立 callback-only 认证，业务/安装
凭据不跨路由复用。回跳成功仍须原主体独立确认及来源核实，不开放 MCP 或改变既有
Thread 快照；转交 unknown 不重发 code。此合同及其会话级投递边界见
[ADR-0054](../adr/0054-session-scoped-connection-authorization-after-execution.md)，先沿
[#1589](https://github.com/AgoraIO-Extensions/agent-infra/issues/1589) 评审，未实现时保持不可用。

sender constraint 仅在获准 profile 明确要求时按 Connection HLD §3/§5.2 验证，缺少必需证明
仍 fail closed；普通 token profile 不以 DPoP、私有 callback 或 FD3 为通用接入前置。

可信采集在实际请求前沿原 journal 固定 Execution、operation/attempt 与请求身份/摘要，
从固定 origin 的同次认证 MCP 响应读取真实调用引用；在 Connection 自身授权下核对原调用
主体、Action、参数与本次实际请求。已有标准 MCP 结果可以成为采集来源，但模型转交的
structuredContent、任意 callId、相同参数、时间或其他执行的真实引用不能证明绑定。
具体结果/查询格式消费服务发布的版本化合同，不假设存在特定 identity、calls 路由、签名
receipt 或私有 nonce 字段；缺失或无法核实保持 unverified/unknown，不降低产品关联义务。

原业务进程退出后，只从受保护 journal 中已有的原请求/响应事实恢复核实，使用原主体与
Agent 当前有效 token 只读查询原记录；不新建业务 Session/Turn、不重发 MCP 工具或 Provider
操作，也不建立第二调度循环。原 operation/attempt、终态、计数、outbox/游标/事务 ACK 与
第 7.3 节代次屏障继续有效，不能用当前身份或另一真实调用补造丢失证据。

私有 native callback/FD3 bootstrap/recovery 的原操作核实仍按 8.5.1 核对
provenance、版本化输入、native barrier、slot 绑定和持久结果；现有私有配置按 §10.1 拒绝启动。
FD3 在任何子进程前关闭继承；token 只进入获准原 native HTTP 客户端内存，交付前验证
native 与 Node Bridge 的同 UID 文件/内存读取隔离。Linux syscall 过滤与 Darwin Seatbelt
均须通过最终产物的真实负向测试。私有 rmcp leaf 的 nonce/receipt 和只读恢复格式仅用于
其获准合同，不能反向作为所有标准客户端或 Connection 系统的接口要求。

Runtime callback/client 准备层只校验受信投影和原执行绑定，不签发 Connection token、
不注册 ConsumerInstance、不替服务端验证当前 Grant；内部 slot/clientId 也不构成授权。
执行期文件访问由 Platform API 文件授权服务核实原执行和服务身份后签发独立对象级授权，受信 RuntimeHost 客户端消费 `FileAccessGrantV1` 并通过平台认证数据面传输；旧 Execution Grant 仅保留输入附件读取范围。结果必须在对象确认和文件记录提交后才能引用。签发、audience、当前授权、代次、重放及撤权以 [工程 Spec 文件条款](SPEC-agent-infra-M1-engineering-architecture.md#154-文件) 为唯一权威；Driver 不持有对象存储凭证。

## 10. Runtime 安全约束

Agent Pod 的 ServiceAccount、网络隔离、出站范围、Secret 注入和运行时权限以工程 Spec 的[安全基线](SPEC-agent-infra-M1-engineering-architecture.md#17-安全基线)为唯一权威。Runtime 和 Adapter 不能要求超出该基线的数据库、部署解密私钥、Kubernetes 或原始凭证权限作为运行前提。

只读根文件系统下的可写临时卷与生产、探针装配一致性遵循工程 Spec 的 [Adapter 部署与 Registry 边界](SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)。临时卷可写不替代原生 readiness 和 Conversation 隔离验证。

Runtime 事件遵循工程 Spec 的[事件保存](SPEC-agent-infra-M1-engineering-architecture.md#123-事件保存)与脱敏边界。

历史迁移由部署方在构建后的 Host 目录手工运行既有 `legacy-migration-cli.mjs` 完成，输入与
提交语义见 [Runtime 部署说明](../../deploy/runtime/README.md#就绪证明与历史-session-迁移)。
迁移只消费原 PVC 及独立只读信任文件；部署方先完成正常停机和 PVC 清退，提交模式还须维持
全部 Platform API/Worker 入口的隔离维护窗口。该迁移不属于主应用升级 hook，不改变第 8.1 节
的历史证明与授权约束，也不向长期 Workload 增加未消费的信任配置。

### 10.1 Codex Linux sandbox 启动准入

Linux 的 Codex Native 按[工程 Spec §11.2](SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)
接收声明。标准专属 Runtime Pod 由 Worker 签发 Agent/Session 的 HMAC scope，Host 在打开 Driver
前验证并绑定该 scope；Bridge 为 `container-boundary` 启动固定官方 app-server 并维持
Provider `workspace-write`。独立 `session-executor` 保留[原提案](#103-codex-session-独立-executor-提案)的签名约束。
Paseo 的 Codex 业务会话另用[会话级证明](SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)。
未识别模式、缺少边界或无效绑定先于原生子进程启动拒绝。依赖退役模式的原 Core Native、
私有 callback/Connection 引导或恢复及本地 Pi SDK daemon 不再接收新的启动请求。
命令能力不可用时按工程 Spec §10.14 在执行前拒绝，继续按原授权处理受支持的其余能力。

### 10.2 Codex 原生 Conversation 隔离

Codex Driver 在所属 Sandbox 内按可信 Agent/Conversation/generation 派生存储键，为每个 Conversation 代次运行独立进程并绑定原持久目录。启动准入按进程执行；缺少所选模式的边界时拒绝启动。文件、凭据和恢复约束以[工程 Spec §10.9](SPEC-agent-infra-M1-engineering-architecture.md#109-codex-原生-conversation-隔离边界)与 [§11.2](SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)为准。

### 10.2.1 SIG Core 与 SDK 会话

[隔离 SIG Core 试验](SPEC-agent-infra-M1-engineering-architecture.md#隔离环境的-sig-core-冷启动试验)
按工程 Spec 的轻量 SDK 边界接入 RuntimeHost。Worker 使用同一会话的既有服务认证与
Execution 授权访问 RuntimeHost，RuntimeHost 通过 Paseo SDK 管理原 Harness 会话与结果。
Core 资源身份继续用于 Pod/原卷归属和生命周期。SDK 请求校验 Worker 签发的 Session scope。
就绪、重连和失败从真实运行结果投影，恢复继续核实原操作。
本条不扩大其他运行路径的准入范围，也不代签可选隔离能力。
试验的模板资格 Pod 和 Agent 候选修订验证 Workload 各自使用临时工作区。
Worker 只将属于该业务 Session 的资源绑定交给 RuntimeHost 建立会话，具体准入范围见上述工程 Spec。

恢复修复的独立模板测量沿上述工程 Spec 的候选用途执行。模板验证 Host 使用该用途的签名
凭据、测量专用 Pod 和临时卷。已采用的业务 Session 仍由 Worker 以原会话绑定、独立凭据和原卷
装配。模板实测结果进入正式模板发布合同；停止态 Session 的原归属和已受理 Execution 状态
继续由 Platform DB 保存，之后由原授权的恢复操作核实。

### 10.3 Codex Session 独立 executor 提案

适用范围与完整边界以工程 Spec
[§11.2.1](SPEC-agent-infra-M1-engineering-architecture.md#1121-codex-session-独立-executor提案)为准；
本方案按 #4085 评审后以独立 `session-executor` 模式实现。[M1 不启用该模式](../adr/0041-propose-credential-free-codex-session-executor.md#状态)。下文保留原实例、排空和兼容要求。

固定 Codex `0.153.0` 的 app-server 保留在控制容器，通过部署固定的
`CODEX_EXEC_SERVER_URL` 只选择同 Session Pod 的 remote environment。启动前拒绝可覆盖
environment 选择的持久/工作区配置；不能继承请求、Owner 或宿主提供的 executor override。
模型 `turn/start` 使用 RPC `sandboxPolicy: {type:"externalSandbox",networkAccess:"restricted"}`，
这不是 `sandbox_mode` 配置值；`thread/start.sandbox` 也不接收该 policy 类型。
该 policy 把 enforcement 交给上述已验证外部边界，不自行创建隔离或替代 NetworkPolicy。

获准的 Codex reserve 按工程 Spec [§10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)
从首次创建起使用双容器。领取前只启动 Host 和受控的 runner/exec-server，按下文建立实例身份，
用固定合成 scratch 检查远端执行和精确挂载。Worker 按下文的只读合同与预留意图，
核对 Host/runner 的本实例身份、检查结果和无业务状态。app-server 的业务 Session、模型请求及受业务 Grant 保护的入口保持关闭，
直到原领取完成且取得业务晋升回执。预留可用证明不代替原生业务准备。

固定 upstream 的模型 `exec_command`、`apply_patch`、`view_image` 与文件访问须走所选 remote
process/filesystem；独立 app-server `command/exec` 和 `fs/*` 是 local-only 客户端 API，
不得用作该模式的模型工具或恢复回退。平台固定工作区 reader 与文件交换仍沿现有有界接口。
同一 RPC 的开始/完成/失败事实、模型 intent、Host Grant 与服务端 Conversation/代次绑定保持原义。

固定远端命令检查属于业务入口开放前的受信部署初始化，只使用合成 scratch，不使用
`readiness.read` 或业务 Grant。Readiness 只读核对本代部署准入结果、活性和身份；仅有 app-server
initialize/config/read 或模型 completed 不充分。Executor 未就绪时固定版本可能继续对话并将
工具标为 unsupported，Host 必须在此前拒绝该 Turn。取消、恢复及后台进程清退须以实际远端
进程状态和 Pod 生命周期收口，不能假定直接 `exec-server --listen` 会随 app-server stdin 关闭。
Executor 实例或传输会话变化使原准入失效；只有原实例/会话才能恢复已有进程句柄。
新的连接或容器实例不能代签原操作终态、stop 或资源释放，也不自动重放命令。

独立 executor 的精确 Stop 沿
[工程 Spec §11.2.1](SPEC-agent-infra-M1-engineering-architecture.md#1121-codex-session-独立-executor提案)
收敛。Driver 按现有控制授权和持久 fence 封闭原 Execution，记录原生终态候选，
同时等待 executor 排空证明。通知、查询恢复和原 Stop 回执共用同一门禁。

- Driver 依据原受理记录把原 Execution、native Turn 和 executor 协议会话的归属
  交给受信 gateway。允许转发的连接必须能唯一归属原执行，旧连接的迟到帧不能归给
  后继执行。gateway 在同一持久排序边界内提交启动登记或 Stop 封闭。登记绑定工具
  attempt、Sandbox、Pod UID、generation、resource fence、executor epoch、协议会话
  和该会话内的句柄，先记录为可能送达，再转发。封闭先提交时拒绝转发，启动登记
  先提交时该 attempt 必须纳入排空。重启先恢复原封闭 fence、启动登记与未确认
  attempt，再开放准入或出具证明。送达未确认的启动保留 unknown，只在原会话核实，
  不重发 `process/start`。持久记录只保留必要引用、状态、期限及固定原因。
- runner 在原 executor 的 PID namespace 内，从受信启动观测把原登记的协议会话和
  句柄唯一绑定到该次实际创建的进程组。记录进程组及其创建身份，核对 namespace、
  进程启动身份和实例，排除 PID/PGID 复用与旧句柄。Codex 的 `process/start`
  句柄仅在其协议会话内有效。缺少唯一映射时拒绝归属并保持 unknown。固定
  exec-server 的 `process/terminate` 可请求停止，runner 的退出证明须覆盖原组
  所有仍存活的成员。单一进程退出、断连、句柄查无记录和新实例空列表均不能证明
  原组已排空。
- 排空使用限定同一 Session 的专用双向认证通道，与业务工具入口分离。部署受信启动
  在业务准入前核实并固定 Host 和 runner 的本实例公开身份，双方私有材料只在各自
  受保护进程可用。Driver 代表已核实的 §9 控制 Grant 请求排空。runner 校验
  Host 身份、控制用途、原 Stop、原 Execution、Pod UID、epoch、generation、
  resource fence 和 stop fence，以及有效期和防重放绑定。Driver 只接受由该原
  runner 认证、绑定同一请求与已封闭登记集合的证明。loopback 和业务工具身份不提供控制
  权限。业务进程不得持有排空认证材料或指定进程标识。接线只使用平台自有组件和
  固定 Codex 发行物。

#### 10.3.1 排空通道的实例身份交付

- **启用边界。** executor 实例身份启动路径（配置启动 timeout，由 Worker 注入 startup ref）
  仅在同时配置 `executorInstanceStartupApprovals`、并通过下述版本 2 消费者批准校验时启用。
  V1-only 加 startup ref 的配置不受支持；Worker 在装配资源 receiver 时以固定诊断码
  `WORKER_EXECUTOR_V2_APPROVALS_REQUIRED` 拒绝缺少该批准列表的配置，在创建 Pod、
  签发身份和认领调谐任务前失败关闭，不把此配置错误排为任务重试。
  V1 身份仅可只读核实已经存在且匹配原 binding/epoch 的 pin，不能首次创建、覆盖原 pin
  或接管版本 2 范围；部署当前没有 V1 身份 pin，不为 V1 新增首次创建许可通路。
  未配置身份启动 timeout、没有 startup ref 的普通部署保持原行为；其静态 executor
  布局及 attestation 仍不替代版本 2 的实例身份授权。

- Worker 在创建 Pod 前持久化原启动意图、投影引用和部署批准的绝对启动期限，回读实际
  Pod UID 后按原所有权、修订和 fence CAS 发布不可变投影。init 和运行端分别从 kubelet
  Downward API 读取本地 Pod UID，从固定启动入口取得本端角色，从独立受信部署输入取得
  Sandbox、generation、resource fence 和签发公钥。先验签，再逐项比较本地绑定、
  启动引用、角色和对端公钥。身份包中的字段不能充当本地事实或验签根。
  [Downward API](https://kubernetes.io/docs/concepts/workloads/pods/downward-api/)
  Worker 从持久期限检查整个启动过程，包括 kubelet 等待挂载。init 启动后使用同一
  剩余期限完成校验和交付。期限已到或输入不匹配时，Worker 持久记录启动失败原因，
  关闭路由和业务准入，按原对象所有权及 CAS 收口。重试先核实原启动，期限不重置。
- 启动意图按 Pod 实例记录，不按 `resourceFence` 共用。同一 Pod 的重试、响应丢失或 Worker
  重启只核实并沿用原启动意图、投影引用和绝对期限。
  [工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定)
  在当前 `resourceFence` 下接受的重建 Pod 是新实例：Worker 先按该节证明旧执行源不能双活、
  原投影已按原所有权收口，再为新 Pod 持久化新的启动意图、投影引用和绝对期限，回读新 Pod UID
  后签发。启动引用和投影名须区分同一 fence 下的不同实例，期限记录按启动意图幂等。
  旧实例的启动、消费记录和证明不转给新实例。
- **按实例 pin 的授权。** 采用本规则的启动身份使用 `schemaVersion: 2`，
  签名用途固定为 `executor-instance-startup-v2`。
  Worker 仅在 Store 按原授权与 CAS 提交启动 attempt/ref、Sandbox、静态 binding digest、
  配置修订、generation/resource fence、实际 Pod UID 和绝对首次消费期限后签发。
  投递前还须在同一意图下持久记录拟采用的版本和待确认交付，纳入版本 2 可能已采用的范围。
  已提交事实的引用和摘要由 Worker 作为签名声明交付；Worker 负责原 Store 权威回读，
  Host 按该已验证声明与本地事实核对，不新增 Agent Pod 直连 Platform DB 的通道。
  Host 先用独立部署信任根验签，核对签发者、用途、版本及该已提交事实的引用与摘要，再与
  本地 Downward API 的 Pod UID、受信布局和启动引用比较；从本实例的受认证 runner 通道
  核实实际 epoch。env 字符串、Pod Ready 或身份包自带的公钥都不能单独授权建 pin。
  同 binding 的另一个 Pod 必须有独立 attempt/ref，且签发前已按本节确认旧源封闭与原投影收口。
  同一 Pod 重试或 Worker 重启沿原 attempt、UID 和期限，不另签身份掩盖未知创建、消费或清理。
  校验冲突时以既有本地分类 `CODEX_SESSION_EXECUTOR_INVALID` 拒绝 pin 和业务就绪；
  Store 提交或原绑定未能确认时保持 `unknown`、关闭新准入并保留原事实和占用。
- **pin 的持久实例范围。** Host 在上述验证之后、Driver 副作用之前，以同一次崩溃一致提交
  创建或核对版本 2 pin。逻辑键包含静态 binding digest、原 startup attempt/ref、Pod UID、
  generation/resource fence，值固定实际 runner epoch 及已验证启动身份的非秘密引用/摘要。
  同键同 epoch 读取原 pin；同键另一 epoch、另一 Pod 或配置漂移均拒绝，不覆盖原值。
  Host 完成持久提交才确认采用，Worker 沿原 ref、UID 和 fence CAS 保存消费/采用确认；
  应答丢失只核实原 pin 与交付，保持待确认范围，不重送或另建 pin。
  新实例只能在其新逻辑键下建立 pin，旧 pin 保留为原实例的历史和恢复索引；不能删除、改名、
  覆盖或按当前 UID 给旧 pin 补身份以绕过保护。历史读取按原实例键及原会话授权，只读取旧事实，
  不能作为当前实例授权。文件损坏、符号链接、所有权或版本不符仍拒绝，不能按“文件不存在”
  静默回退；无法核实原范围时保持 `unknown`。取舍记录见
  [ADR-0046](../adr/0046-instance-scoped-executor-epoch-pins.md)。
- **未确认事实与原 Stop。** 工具启动登记、Stop fence、journal 和 ACK 游标按其持久原记录
  绑定 Execution、原 attempt/ref、Pod UID、epoch 和 generation/resource fence。新 pin
  只授权新实例的初始化，不能证明旧工具已退出、代签旧终态或停止回执、释放旧占用、推进旧 ACK，
  也不能重新发送原 `process/start`、Turn 或其他未知副作用。旧 pin 和 journal 必须能按原键
  继续读取；不兼容的消费者暂停接管并保留事实和游标。未确认范围由原权威沿原请求核实，
  或按既有合同正式退休；仅有新 Pod、新 pin、空进程列表或旧 Pod absence 均不足以结清。
  仍占用原会话的未确认范围核实前，不开放新的业务 Turn。
  结果未证继续保持 `unknown` 和原屏障/占用，普通恢复预算耗尽也不能越过排空门槛。
  已消费的原实例继续用原身份和当前短期控制授权完成在途 Stop，首次消费凭证过期不撤销
  该通道；实例变化后新通道不得继承其排空证明。
- **旧格式、混合版本与回退。** 旧 pin 仅含 binding/epoch、缺少 attempt/ref 或 Pod UID 时，
  不自动迁移成版本 2。只有原 Store 资源/消费记录、当前实际实例及原受认证通道能共同证明
  连续性时，才沿原 pin 服务同一原实例，仍逐次遵守原业务/控制合同的当前授权；
  这不授权新实例。缺证、重连后连续性未明或 epoch 改变时，
  保持 `unknown`，不写当前 UID、不重建 pin、不误删旧投影或释放占用。没有可信新实例授权
  时，Host 拒绝建立版本 2 pin。新 Worker/旧 Host 不以新引用或健康检查推断兼容，而须先由
  部署批准的镜像/配置版本和对应契约验证记录确认消费者支持本规则，再允许签发版本 2 输入；
  不支持者不得接收新实例。旧 Worker/新 Host 不把旧格式输入隐式升级，已有旧 pin 仍受上述原实例限制。
  原版本的继续运行须满足本节启用边界及上述原实例连续性要求；
  该兼容分支不授予首次建 pin 或同 binding 新实例迁移资格，不能借“没有旧 pin”
  重新接管版本 2 范围。
  消费者先升级，生产者后采用。回退预检按持久采用记录及待确认交付的保守范围冻结新准入，保留兼容
  消费者和原实例，直到原未确认事实已核实或正式退休；无法确认清单完整性时拒绝回退。
  不能把版本 2 范围交给只认识旧格式的程序，再假设它会安全拒绝。pin 校验失败沿上述固定
  拒绝分类，接管/回退证据不足保持 `unknown`，不降级到 Host 本地执行或其他无认证入口。
- 一次性短期凭证只由原 Pod 的可信 init 读取。init 按角色写入各自的临时内存卷。
  启动器先关闭调试和转储，在持钥进程中建立并校验 Linux 进程保护。Linux
  使用 `PR_SET_DUMPABLE=0` 并回读，持钥进程保持该状态。保护校验失败时拒绝读取
  私有材料和启动业务子进程。角色输入的临时文件由可信启动程序按归属打开，拒绝
  符号链接和身份漂移。角色输入经验证后读入保护内存，随后移除交付文件，
  关闭描述符、完成对端认证，才允许同 UID 子进程运行。持钥 FD 不继承，私有材料
  只在 Host 和 runner 的保护边界内使用，日志只记引用和固定原因。Worker 按本次
  投影的原所有权清理已确认消费或已过期的输入。
  [Linux 进程转储控制](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html)
- 启动凭证的有效期仅约束首次消费。双方在可信启动中固定该次产生并确认的本实例
  公钥、runner 实际 epoch、Pod UID 和 fence，直至该实例或绑定退役。
  排空请求沿原 Stop 取得短期控制授权，每次验证当前原绑定、挑战、用途和期限，
  包括复用已建立连接时。启动凭证到期后，同一原实例上的在途 Execution 继续沿原
  控制通道完成 Stop。Pod 或任一容器实例替换、epoch 或 fence 变化时使旧绑定作废。
  消费确认丢失只核实原启动，新实例使用新身份。若原身份无法核实或控制授权重发失败，
  原 Stop 期限仍按 §8.4 收敛，排空未证继续按
  [工程 Spec §11.2.1](SPEC-agent-infra-M1-engineering-architecture.md#1121-codex-session-独立-executor提案)
  保留原屏障和占用。

**预留实例的启动与领取。** Worker 用最终 ID 固定 executor 静态绑定和空 workspace，
按本节在实际 Pod UID 回读后绑定双端身份。可信 init 的交付允许在领取前完成。
原绝对启动期限和凭证首次消费期限仍适用，另按预留 TTL 判定领取资格。
已固定的原实例可在首次消费期限结束后保持有效。领取事务检查预留资格与 TTL。领取提交后、
业务晋升前，Worker 从原 Pod 重新取得实例证明。读请求、证据校验和首次业务投递遵循
[§10.3.2](#1032-session-实例只读合同-v1)。
同名 Pod 或任一容器实例替换、断连后无法核实原传输会话、身份或配置漂移时拒绝沿旧证明晋升。
启动期限只约束原 Pod 的首次消费。预留 `ready` 前已确认双角色消费和交付文件移除，
领取后期限已过不构成本节第一项的启动失败，Worker 不据此关闭路由或删除 Pod，
也不为同一 Pod 另记期限。领取后的取证或晋升缺失、失败或漂移时，按
[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)
的晋升失败规则收口。

启动或交付结果不明时只核实原意图与原 Pod，保留原期限。领取后证据未确认继续关闭业务入口，
原会话、PVC 和占用沿正式恢复路径收口。获准后业务 Turn 的 Stop 与排空继续使用本节的
实例身份，保留原执行屏障和占用直至取得相应证明。

预留验收须回读同一 Pod/PVC 从无业务状态到一次真实领取、业务晋升和首次正常投递的受信证据。
覆盖旧 profile 或单容器、错误主体、旧 UID/epoch/fence、启动与预留过期、Worker 重启及
领取或晋升确认丢失。模拟投影 create 响应丢失后与领取、淘汰交错，回读唯一 CAS 赢家、
原投影 UID/RV 和待处理意图。创建未确认时不能领取；淘汰后须确认原写入结束且原投影不存在
才释放预算。当前 Pod 无实例证明、证据来自旧 epoch 或业务晋升结果未确认时，实际首个
业务投递必须拒绝，原占用继续保留。核对已领取 PVC 不会被预留清理器回收。
原方案将 Stop 与实例身份单独验收。以下为当时的 ACK 取证分工，[专项已停止](../adr/0041-propose-credential-free-codex-session-executor.md#状态)。

1. Runtime 负责人随实现交付版本化的 ACK 运维命令
   `node deploy/ack/session-executor-acceptance.mjs` 和验收手册。部署负责人预先固定
   候选镜像、验收 namespace、两个独占合成 Session Sandbox 及窗口期限，签批对应计划。
   原验收方用该命令的 `list --plan <计划引用>` 只读取得可选场景和目标，选择下表一个
   场景 ID 及一个合成目标。原部署方在获准窗口执行
   `run --plan <计划引用> --scenario <场景 ID> --target <合成目标引用>`，
   保存返回的运行引用。现场写入和容器 exec 只由获准的原部署方执行。命令核对
   计划及目标的当前归属与 fence，只允许下表固定场景及批准的合成目标。
2. 原验收方使用同版本命令的 `read --plan <计划引用> --run <运行引用>`，经部署批准的
   只读运维身份回读已持久化的脱敏回执。回执从原启动或原 Stop 的受信记录投影，
   携带运行引用、场景 ID、目标绑定、原启动引用、绝对期限、首次拒绝时刻、固定原因，
   以及就绪、工具准入和排空证明状态。已受理 Stop 另回读原 Stop 引用、屏障、占用和
   后继 Turn 准入状态。缺失证据标记待核实，尚未创建的 Execution 标记不适用。
   `read` 全程只读，依计划鉴权和精确目标范围返回回执，排除身份材料、原始日志、
   用户正文与路径。重复读取核对同一原记录。
3. 已受理的合成业务由原部署方通过原业务入口
   `POST /api/v1/conversations/:conversationId/stops` 提交原 Stop。原验收方使用
   `GET /api/v2/conversations/:conversationId/executions/:executionId` 读取执行状态，
   按同一 Execution 和原 Stop 对照业务状态与脱敏回执。启动失败且未创建 Execution
   时，使用第 2 步的启动回执完成验收。

| 场景 ID | 脱敏回执的通过判据 |
| --- | --- |
| `role-mismatch` | 本端角色校验拒绝，目标不就绪且未准入工具或产生排空证明。 |
| `cross-pod-projection` | 本地 Pod UID 校验拒绝，目标未就绪、未运行工具且无证明，原投影的归属不变。 |
| `stale-epoch`、`stale-fence` | 各自的原绑定校验拒绝，旧请求无控制或证明权限，原 Stop 的屏障和占用在缺少原证明时保留。 |
| `expired-bootstrap`、`duplicate-consumption` | 启动投影过期或重复消费对应的固定原因可回读，本次启动不就绪，且无新工具或排空证明。 |
| `missing-projection` | 原绝对期限到达后回读启动失败，目标未就绪、未运行工具且无证明，并核对原对象的所有权收口。 |
| `lost-consumption-restart` | 回读原消费待核实，重启实例未复用原投影、未以旧身份准入或出具证明。 |
| `same-uid-isolation` | 固定只读探针的布尔回执证明交付文件已移除、内存和 FD 访问被拒及子进程未继承身份材料。同一镜像上的普通工具正例通过。 |
| `stop-after-bootstrap-expiry` | 原启动凭证到期后，原实例仍验证短期控制授权并提供可信排空证明。 |
| `control-renewal-unavailable` | 无新排空证明，原 Stop 期限及围栏不变，超过确认期限仍待核实、保留占用且后继 Turn 未启动。 |

验收使用真实 Linux 前台和后台进程组，并在同版本 ACK 镜像复验。绑定同一 Execution、
stopRequestId、fence、Pod UID、executor epoch 和已登记进程组。按 §8.4 的原
`stopRequestId.confirmationDeadline` 核对排空证明和首次可观察终态。当前期限是受理后
60 秒。通过要求证明在期限内取得且终态不早于证明。证明迟到或缺失时，核对同一 Stop
进入待核实，两个预算均耗尽时仍保留原占用并拒绝后继 Turn。
覆盖启动已送达但确认尚未落盘时重启、Stop 与启动并发、组内子进程、业务调用方伪造
控制或证明、陈旧 fence、其他执行、断连、换代、重复 Stop 和排空后的合法 Turn。

#### 10.3.2 Session 实例只读合同 V1

Worker 使用原 Sandbox Service 和 Worker 专用内部入口
`POST /internal/runtime/v1/session-instance/read`。调用沿既有内部网络边界和 Sandbox
派生服务认证。该入口只读取已启动组件的本地事实，不修改业务状态。
路由只来自 Worker 对当前 Service 与 Endpoint 的回读，指向原 Pod UID 对应的唯一
就绪端点。拒绝重定向。

**请求和签发。** 请求采用严格 JSON，拒绝重复或未知字段。ID 使用既有不透明 ID 约束。
代次、fence 和时间为正的安全整数，时间单位为 Unix 毫秒。摘要使用 64 位小写十六进制。

| 字段 | 来源与绑定 |
| --- | --- |
| `schemaVersion` | 固定为 1。 |
| `requestId`、`traceId`、`nonce` | Worker 为每次读取分配请求和追踪 ID，以及至少 128 位随机挑战。 |
| `workerId` | 部署登记并通过内部服务认证的 Worker。 |
| `namespace`、`agentId`、`sessionId`、`sandboxId` | 当前预留或已领取 allocation 的固定身份。 |
| `podUid`、`generation`、`resourceFence` | Worker 回读的目标 Pod 和当前 Sandbox 绑定。 |
| `startupRef`、`bindingDigest`、`profileDigest` | 原启动意图、固定 executor 绑定摘要和 Store 已批准 profile 摘要。 |
| `scope` | 判别字段 `phase` 为 `reserve` 或 `claimed`。前者携带 `reserveRef` 和 `reserveDeliveryFence`。后者携带已提交的 `claimRef` 和 `allocationRef`。 |
| `authorization` | 部署 Worker 签发的短期 compact JWS。 |

Worker 在签发前从 Platform DB 确认当前 lease 或已领取 allocation 及其配置和围栏。
只读请求与 Kubernetes 回读均在领取事务之外执行。领取事务只使用已持久化的
预留 ready 事实、资格与 CAS，晋升使用领取提交后的新证据。
读授权使用部署信任根登记的 Ed25519 Worker key。JWS 类型和用途均为
`session-instance-read-v1`，audience 固定为 `runtime_host_session_instance`。
签名声明包含 `issuer`、`audience`、`purpose`、`workerId`、`issuedAt`、
`expiresAt` 和 `requestDigest`。摘要为 SHA-256，输入是
`[1, "POST", "/internal/runtime/v1/session-instance/read", body]` 的规范 JSON UTF-8
字节。这里的 `body` 为去除 `authorization` 后的严格请求对象。规范 JSON 采用
[Runtime V4 签名载荷](../../packages/contracts/src/runtime/host-v4.ts)使用的紧凑 JSON
序列化，对象键递归按字典序排列，数组保留顺序。业务、Worker readiness 和 Stop 的
Grant 各自只适用于其原用途。

**Host 公开验签身份。** 方案 B 沿用 [§10.3.1](#1031-排空通道的实例身份交付) 的一次性角色
交付和本实例校验。Worker 回读原 Pod UID 后，在创建不可变身份投影前，按原启动意图与当前
fence 在 Store 持久固定 Host 实例 Ed25519 公钥和 key ID。该记录绑定预留、Sandbox、
原 Pod UID、启动引用、投影名称和发布 attempt、批准的 profile/配置与 executor 绑定摘要、
generation/resource fence、预留 lease/delivery fence 和原期限。部署签发身份为该 attempt
签发一次性投影，投影的签名覆盖该公开身份和绑定。实例私钥只沿原角色交付保护边界使用。

Worker 按原意图、所有权和当前 fence 核对实际投影归属及其签发绑定，把实际 UID/resourceVersion
关联到同一发布 attempt。创建响应丢失或 Worker 重启时，只回读核对原投影和原绑定。缺少记录或
对象、键、绑定无法确认时保留待核实和原占用，关闭 ready，不为同一 attempt 换键或另建投影。
双角色消费和交付文件移除的确认关联同一 attempt、投影 UID 和原 Pod UID。正常路径在原消费
确认后按原所有权和已核实的 UID/resourceVersion CAS 清理，并记录不存在和无迟到写入的回读。
过期或无法核实时走 §10.3.1 的原绑定收口。领取后继续沿原启动及消费记录读取固定的公钥和 key ID，
验签不依赖已清理的投影或应答所带公钥。

**本地取证。** Host 核对服务身份、Worker key、有效期和完整请求摘要，并把 Pod UID
与本地 Downward API 比较。Sandbox、generation/resource fence、启动引用和绑定摘要
来自原可信启动输入。Host 使用已验证的本实例通道读取当前 runner epoch、绑定和活性，
同时确认固定挂载和远端启动检查均已通过。
双端消费和交付文件移除的结果来自该启动 attempt 的本地确认。Host 缺少当前事实时
拒绝出具证明。scope 中的 Store 引用由 Worker 签名声明，Worker 负责核对原记录和 CAS。

成功返回 `200` 和严格 JSON，包含 `schemaVersion`、`requestId`、`traceId`、`nonce`、
`requestDigest`、`workerId`、`namespace`、`agentId`、`sessionId`、`sandboxId`、`podUid`、
`generation`、`resourceFence`、`startupRef`、`bindingDigest`、`profileDigest`、
原 `scope`、`hostKeyId`、`runnerEpoch`、`observedAt`、`expiresAt`、
`checks` 和 `signature`。`hostKeyId` 标识由原启动固定的 Host 实例公钥，
`runnerEpoch` 标识原 runner 实例。
V1 的 `checks` 包含下列布尔字段。
`hostIdentityConsumed`、`runnerIdentityConsumed`、`deliveryFilesRemoved`、
`executorReady` 和 `emptyBusinessState` 必须全部为 `true` 才能签发成功证明。
`emptyBusinessState` 取自本地持久状态，核对该实例尚无业务 Session、Execution 和
未决原生调用。Host 以已固定的实例私钥签发 `signature`。JWS 类型和用途为
`session-instance-evidence-v1`，audience 为原请求的 `workerId`，签名声明覆盖除
`signature` 外全部响应字段。Worker 从原启动意图取发布投影前已固定的 Host 公钥来验签。
JWS 头中的 `kid` 和响应中的 `hostKeyId` 均须匹配原记录。

读授权最长 30 秒，Host 的 `observedAt` 在本次请求的有效期内取样，证明期限
不得超过原读授权期限。Worker 按可信时钟核对 `issuedAt ≤ observedAt ≤ now < expiresAt`，
并验证原挑战、请求摘要、身份、scope、实际 Pod UID、配置、epoch、generation/resource
fence 和布局回读。每个挑战只可被 Worker 接受一次。Worker 在本次发送的时间窗口内跟踪原挑战。
迟到或重复响应不记为成功。连接重用也须生成新挑战和重新取证。
Worker 在准备写入时复核当前 Pod UID/RV、Service 指向、Store 绑定及证明期限。
Store 按原绑定提交 CAS，以数据库时钟检查证据在提交时仍有效。
过期或竞争失去 CAS 时重新从原当前状态读取。同一次领取的晋升仅接受在领取提交以后签发且
带原领取引用的 `claimed` 证明。备用 `ready` 使用 `reserve` 证明以及
[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)
规定的资源回读，分别确认一次性投影写入已收口且原对象已清理。

**晋升与首个业务 Turn。** Worker 先按同一 allocation fence 持久提交晋升回执，再
回读原记录和当前业务授权。首个 Turn 使用
`POST /internal/runtime/v1/session-promotion/turns` 的 V1 envelope
`{schemaVersion, turn, promotion}`。`turn` 使用现有
[RuntimeSubmitTurnTransportV4](../../packages/contracts/src/runtime/host-v4.ts)，
沿用[§4.1 的服务映射](#41-内部-runtime-service-映射)，并须满足[工程 Spec §10.7](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置) 对 V4 的服务认证和传输保密要求。该首投流程属于 [M1 未启用的独立 executor 方案](../adr/0041-propose-credential-free-codex-session-executor.md#状态)。原始 Relay Key 仅在现有 `turn.privateKeyField` 和执行内存中
使用。Worker 以部署签名 key 签发 `promotion`，用途与 JWS 类型固定为
`session-promotion-use-v1`，audience 为 `runtime_host_session_promotion`。
签名覆盖原晋升回执引用和摘要、已提交的领取和 allocation 引用、真实主体与渠道、
Session/Sandbox、Pod UID、Host key 与 runner epoch、generation/resource fence、
当前 Execution/Turn、operation delivery fence、业务 Grant ID 和
`runtimeRequestDigestV4(turn.businessRequest)`。原始 Key 不进入晋升载荷、签名摘要或持久记录。
签名另包含 issuer、`workerId`、`issuedAt` 和 `expiresAt`。其有效期不得超过
当次业务 Grant 和新取证证明的有效期。如果提交晋升后尚未投递且证明过期，Worker
按原领取在同一实例重新取证并核对原回执。原业务操作的受理结果未明时先做原请求
恢复查询，避免重新开始首投。

Host 分别校验当前 Grant 和 `promotion` 签名，并核对传输认证、签名和当前 Grant
所绑定的 Worker 身份一致。请求摘要、业务绑定和本地实例也须匹配。
受信启动元数据在创建时固定实例来源，纳入启动签名和本地校验。来自预留的实例在任何
业务入口先完成这一首投门禁。已领取 allocation 继承原启动引用和消费确认，启动期限
仍沿原记录，用于首次消费。成立的消费事实在领取后继续沿原实例核实。既有 V4 Turn 的
业务入口校验也适用于此 envelope。
Host 按 [§8.1](#81-消息与命令幂等) 使用同一持久事务检查原操作的幂等和最高 delivery fence。
在该事务中原子提交适用的最高 fence 更新和原操作记录，并保存或核对绑定同一 Execution、
稳定 V4 `operationId`、业务输入摘要和原实例的晋升消费。提交前禁止 Driver 副作用。
相同输入的并发重复提交只读取原记录或按 §8.1 恢复，陈旧 fence 或输入不符时拒绝。
提交后中断或响应丢失时沿原 `operationId` 查询和收敛。无法确认原操作是否已产生副作用时保持 `unknown`，禁止重新消费晋升
或开启新操作。新实例、旧 epoch 或其他 Execution 的晋升证明拒绝验证。晋升待核实期间关闭
业务入口。控制、续期和事件读取仍沿已获准执行的原合同。

**拒绝与验收。** 请求形状无效返回 `400 RUNTIME_REQUEST_INVALID`。内部服务
认证失败沿现有 `401 RUNTIME_SERVICE_UNAUTHORIZED`。签名校验、用途、请求摘要、
授权时效或本地绑定不符返回 `403 RUNTIME_SESSION_INSTANCE_DENIED`。当前消费证据
或活性暂不可用返回 `503 RUNTIME_SESSION_INSTANCE_UNAVAILABLE`。响应沿现有 Runtime
错误结构使用固定描述、是否可重试及请求追踪引用。Worker 将旧 Host 的 `404`
或不支持的版本视为当前证据不可用。验签失败、超时、应答丢失或绑定不符时继续关闭
ready、晋升和首次业务投递。保留原意图、领取记录、PVC 和占用，沿原范围核实。
失去原实例后按既有退休与恢复合同收口。

验收覆盖另一 Worker/Agent/Session、篡改请求或响应、用途错配、旧版本、重复挑战、
过期或未来证明、同名 Pod 新 UID、Host key/runner epoch/generation/fence 漂移、同一
预留的旧读取跨到已领取阶段、未提交晋升回执、复制晋升证明至另一 Execution，以及有
业务 Grant 但缺晋升证明。负例均不得触发业务 Turn 或改写持久业务事实。通过路径核对
同一个请求的证据、原领取后的新证据及同一实例的首次合法 Turn。

- 丢失原投影的创建响应并重启 Worker。只允许对账原 attempt、固定公钥和投影 UID/RV。
  核对缺少投影、同名投影绑定不符、同一 key ID 使用不同公钥均保持待核实，禁止 ready、
  换键和清理不匹配对象。原消费与清理确认后，核对领取后仍用原公钥验证新挑战。
- 传输认证、晋升签名或当前 Grant 的 Worker 身份不一致，以及篡改已签名的业务请求时，
  拒绝提交晋升消费和原操作，也不得触发 Driver。
- 在晋升消费提交前中断，核对消费、操作记录及 Driver 副作用均未发生。在持久提交后、
  Driver 调用前与调用后分别中断，并模拟原响应丢失，核对消费与原操作记录仍成对存在，
  可用原操作查询，无法确认时保持 `unknown`。并发重复提交相同操作，核对至多一次
  消费和 Driver 执行。旧 fence 或不同输入的另一提交不得消费或产生 Driver 副作用。

## 11. 验证

以下是原有各绑定的验证案例。1.0 只核 Codex 和直接依赖的共用路径，
按[模板验收](../prd/PRD-agent-platform-M1.md#10-模板验收)逐项判断，
不得用其他模板、旧 Native 或 p3 的结果替代正式新会话证据。

### 11.1 通用 Runtime 与 Driver 验证

Session-owned Sandbox 的 P0 验收须从 Web、企微和 API 三入口分别为同一 Agent 建立两个
独立 Session，回读不同实际 Pod/Runtime、Service、身份、持久工作区、网络策略及授权/fence。
至少使用 Codex 与另一个真实支持的 Runtime，其余 Runtime 逐项记录支持与缺口。本人文件读写
和任务结果必须成功；跨 Session 文件列举/读取/修改、环境、进程、记忆、模型上下文、凭证和
Connection 结果均须拒绝且不泄漏存在性。同主体不同 Session 也适用，渠道不合并。
覆盖并发、幂等、撤权、旧代次 late call、停止/unknown、SSE 与 Pod/Worker/Host/Runtime 重启恢复，
绑定准确源码、镜像 Digest、配置和 CNI；目录名、thread ID、fixture 或健康检查不构成运行证明。
文档合并仅冻结契约，不表示上述隔离或 P0 真实环境验收已完成；唯一交接见
[Sandbox ADR](../adr/0017-session-owned-sandbox-isolation.md)。

- 受测标准模板复用 Conformance Suite：Session 创建/恢复、带 Execution 级有效模型选择的 Turn、流式事件与按已确认游标重放、停止、状态和 capability。
- Codex 思考过程验证覆盖：原始推理与推理摘要通知映射为 `reasoning` 事件，并与正文增量保持同批与到达顺序；`encrypted_content` 和签名不输出；回答正文、任务输出与企微答案不含思考内容；V1 SSE 与 Task 投影跳过该事件但推进游标；跨用户、跨 Agent 读不到思考过程；推理中出现的凭证片段被模型传输拦截。真实验收在固定环境用提供原始推理的模型完成 Web 与企微链路。
- 按受测模板的真实镜像、Driver 与 Relay 模型链路验证可申请状态；未就绪项显示受限原因并拒绝申请。合成目录、`/v1/models` 可见、Fake Driver 或单个模板通过不证明其他模板就绪。
- 标准模板 Key 契约覆盖同 Agent 的 Alice/Bob 使用不同个人 Key、Web、企微、个人 API 与应用 API、Eval 的费用归属、缺失/失效/额度不足不回退、Owner 清单与个人 Key 实际权限不一致的调用失败、Key K1→K2 替换后的新旧执行分离、Relay 撤销 K1、Worker/Pod 重启后同版本恢复，以及跨主体、Agent、Execution、渠道/用途和 Grant/fence 的负向替换。OpenCode/Pi 还须以同一模型的相邻执行验证旧 native handle 退役、新 Key 实际生效和原 Session 连续；旧 handle 排空失败必须拒绝。证实 Key 原值不进入 Pod env/Kubernetes Secret、持久状态、日志、事件、错误或普通查询。
- API 与 Store/Worker 组合验证用户/应用任务的受理、默认新会话幂等、显式续接、同会话排队、不同会话容量、启动/更新等待、满容量受理前拒绝、等待到期及重启后原顺序/期限恢复；Web 仍可合法补充指令且新 Turn 不插队，停止/停用/故障不能由提交任务绕过。
- 执行中消息按工程 Spec §12.5 验证：Web/API 默认保持，渠道 interrupt/steer/queue 策略与 capability 为真、为假的 Driver 下打断、补充、排队与繁忙分支；Codex `turn/steer` 的 accepted、明确拒绝转入排队、超时或断连保持 unknown 且不重复提交、同一 `messageId` 重放返回原结果；排队容量与期限、位次、撤回与认领竞态，受理拒绝不产生 stop，连续 `/new` 跨轮次前驱条件、旧内容关闭但真实事件继续保存，以及停止、unknown、重启、撤权和会话不可用后的收敛。
- 取消故障注入覆盖等待与认领并发、API/Web 同时受理、Agent 启动/更新/停止/停用/故障与准入/实际发送竞态、投递前后崩溃、旧 Worker 迟到提交、unknown、停止未确认与自然完成竞态、停止确认超时及重启/重复取消不延长期限、代次隔离和等待任务收敛；必须证明旧 Turn 无剩余副作用才启动下一任务，不能用超时/换 executionId/新 Session 掩盖不确定结果。
- API 授权负向验证主体类型/ID、Agent/Conversation/Execution 替换、应用冒用责任人权限、Owner/责任人读取/订阅/取消他人任务。凭证失效关闭旧流但任务继续，同主体新凭证可访问；主体撤权取消等待/活跃任务并阻止后续受控操作，两种失效不得混同。
- 用目标模板的真实模型与受控工具操作验证开始/终态/耗时/实际选择/可得用量及原执行关联；摘要、自报 callId、缺失字段、零耗时推断不能冒充事实。Connection 直连与两侧独立鉴权按上位 Spec 验证，覆盖同主体/Agent 的跨 Execution 真实引用调换、伪造响应及丢响应后的只读核实；原生核心 conformance 通过不替代整装验收。
- 所验模板的 Session Sandbox 原生工具（[8.5.4](#854-session-sandbox-原生工具)）各用真实镜像、Host/Driver 与模型链路验证：
  - 正向：各模板在本人 Conversation 内真实编辑文件、列举与搜索目录；支持 Shell 的路径另验
    `ls`、`find`、脚本和后台命令。工具事实可见，单次工具失败按工具结果处理。
  - 停用入口：Claude、OpenCode 与 Pi 依赖退役命令入口的 Shell 显示不可用。在真实 Host/Driver
    场景中确认启动前拒绝，命令、脚本、后台与 builtin/extension 回退均无子进程启动。
  - 负向：读取、列举或修改兄弟 Conversation 目录被拒绝；`env`、`/proc` 和文件中读不到 Relay Key、模型传输 token、Connection/MCP/Browser token；到出站策略外目标的连接被拒绝，策略内目标可达。Codex `container-boundary` 的模型 loopback token 与 Driver 管道按工程 Spec §10.14 的限定例外处理：该两项读到不判失败，但验收须如实记录读到的结果，不得据此声称无暴露；其余凭证仍须读不到。
  - 故障：受支持路径上的停止能中断运行中的命令；进程或 Driver 崩溃后原工具不重放，Turn 收敛为真实终态或 `unknown`。
  - 入口：固定 E2E 中 Web 与企微分别验真实文件编辑；受支持路径各验实际 Shell，停用入口各验不可用和启动前拒绝。
- 意图提交前后、外部响应前后、事件/必要审计提交前后和游标确认前后注入故障；验证未开始操作被阻止、未知不盲重放、事件/审计不丢失、不重复计数，正文/凭证不进入元数据。单独关闭/故障化遥测 exporter 不得改变业务结果，必要审计失败不能返回虚假成功。
- 安全验收证据（[8.5.6](#856-安全验收证据的实现时序)）的每个实现增量按适用范围覆盖共同负例：
  另一主体、Agent、Conversation、Execution、operation/attempt 或用途替换；同名 Pod 换 UID 及旧
  epoch、generation、fence；过期或未来证明与 challenge 重放；模型或工具伪造同形 JSON，helper 或
  原生绑定不明；读取期间权限撤销或原事实变化；正文、参数、Key、Token、私有路径 canary 不进入
  stdout、OTLP 或 Store 投影；响应或记录丢失时只读原结果、不换操作；旧消费者与回滚不吞事实或
  ACK，证据缺失不改写已确认业务结果。
  - 原生隔离观察另验本人合成文件写读 hash 与跨域拒绝、memory 文件与模型上下文分别由各自
    producer 产生、替代工具不冒充原 built-in，以及无法确认时为 `UNPROVEN`；Codex 与至少一个其他
    真实 Runtime 分别证明。
  - 控制时序诊断另验快 ACK、自然完成先到、重复 Stop、日志背压、进程重启与跨时钟域，日志写入
    失败不改变控制结果。
  - 原调用准入核验以 spy 和真实 PostgreSQL 前后摘要证明零 Driver、模型、工具调用与零业务写入、
    续期、ACK 推进，原控制续读仍可进行；没有合法旧引用或墓碑时不生成现场 PASS。
  - 离线 fixture 只证明 producer 与拒绝路径；现场证据由非实现方在获批窗口、固定版本与合法样本下
    取得。
- Eval 以获授权固定集执行回答及受控工具样本，基线/候选保留实际执行引用与版本，取消/恢复复用任务路径；数据撤权阻止后续投递/读取，评分器故障不重放业务任务。自定义未验证能力和 self-managed 声明不能开放任务/观测/Eval。
- Codex Linux 按 [§10.1](#101-codex-linux-sandbox-启动准入) 验证启动准入。负例覆盖申请
  已停用模式、缺少专属边界、Worker 签名或作用域不匹配，以及独立 executor 的绑定、隔离或
  就绪不满足合同；验证在 `app-server` 启动和向子进程交付模型凭证前拒绝。正式镜像在工程
  Spec 规定的容器安全约束下，通过真实 Host/Driver/Bridge 验证受支持模式的工具退出码、
  stdout 和受限写入。本人 workspace 写入须成功，预置兄弟 Conversation 目录的读取、列举
  和写入须被拒绝；多用户隔离仍单独验收。
- Codex 多用户隔离验收使用真实 pinned Codex 与正式 Host/Driver/Bridge，为同一 Agent 的两个用户建立各自 Conversation，验证本人文件与运行上下文访问成功，而跨 Conversation 的读取、列举、搜索、修改、历史扫描与模型输入/结果均被该平台的文件边界拒绝；覆盖并发、进程重启与原 Session 恢复。工具普遍不可用或平台能力关闭都不构成通过。
- 启用私有 native lane 的 Codex target 在真实最终镜像上验证：每个实际 spawn/write/dispatch 前能读回 intent，内部 retry 各有 attempt；intent/授权/协议失败时实际动作数为零，结果持久化失败不交付虚假完成。验证 provenance、协议/schema、私有 callback 和不可关闭的 barrier，覆盖 hook crash/timeout、approval cache、非空 stdin、后台退出、MCP 内部重试与 catalog 覆盖缺失，保留全部原 built-ins 的正向行为。普通官方 target 只按其已声明能力验收，不宣称私有 barrier conformance。
- 启用私有 native lane 的 Codex 屏障故障注入覆盖双方在 permit 与结果确认前后重启、跨会话/重复/迟到 response、等待期间撤权/stop/fence、ACK 丢失和并发状态查询。证明原 Session/Turn/attempt 不重建、不重执行；旧终态仍可读，不兼容 active/unknown 及回滚目标拒绝准入，原 PVC 与核实证据保留。
- Codex 模型切换压缩使用生产 Driver、真实 pinned native 和受控 provider，分别触发
  CompHashChanged 与 ModelDownshift，核对 A 正常请求 → B 实际压缩 → B 回答、精确
  B endpoint/原 Execution Key 版本/reasoning、意图/attempt/用量和同一 Session。覆盖 A 从当前清单删除、
  等窗口与异窗口、B 窗口缩小、既有 context-overflow 行为及原 Session 重启恢复；
  未解决的触发路径继续拒绝 A，明确记录整体模型切换尚未完成，不能只凭首个案例签收。
- 压缩输入覆盖已有文本、工具调用/输出、reasoning/加密项及允许存在的旧 compaction；
  核对新消息未提前进入压缩输入、原生摘要安装和后续 B 消费。合成 provider 仅证明请求
  形状与控制流；真实配置还须证明 B 能接收 A 的实际历史，不能把伪造密文响应当作兼容证明。
  不人为删改历史、密文、comp_hash 或改用同 hash 组合绕过失败，真实 provider 不兼容时
  如实记录未完成义务，不以永久 unsupported 清单替代 PRD 的会话内模型切换要求。
- 模型压缩故障覆盖意图失败、选择/主体/Conversation/Turn 不匹配、撤权/stop/fence、
  provider 拒绝、响应丢失、持久结果或原生历史安装未确认及重启恢复。逐次核对真实请求
  与持久事实，证明未知不重放、不转为 A 或提前回答、不伪造未创建 Turn、不提前释放占用；
  既有普通当前模型压缩、取消和已保存历史读取仍按原契约通过。
- Generic ACP 自定义样例镜像在不增加平台专用代码的前提下通过同一核心测试。
- 启用 8.5.3 受控接缝时，OpenCode 工具接缝使用真实固定 Native 与受控 read/write/edit，逐项核对许可前零动作、实际
  开始和结果/失败/取消；覆盖内部新尝试、重用 tool ID、跨主体/Execution、回执丢失与结果
  保存失败、原 Session 重启和控制端隔离。验证源码/target/artifact 与覆盖清单、旧终态
  读取和 active/unknown 兼容；合成敏感哨兵不进入事实、错误或遥测。Fixture 只证明其受控
  路径。真实模型、Connection、V4 Key 和 Worker 事务均在实际授权范围内逐项验证。
- 官方扩展替代边界另外验证同参数并发请求的原 Execution/attempt 绑定、旧 slot/请求重放、
  伪造回执、可写配置替换及原工具绕过。intent 保存或授权失败时真实 I/O 为零；实际 I/O
  完成但 terminal ACK 扣留时，后续模型请求为零，释放 ACK 后才能继续；结果已保存后断连
  重启只读取原 attempt，实际 I/O 计数不增加。停止须排空实际执行源，控制 ACK 不证明退出。
  该纵向验证从 read 开始不缩小 write/edit、委托、后台或其他已承诺工具的完整矩阵。
- 负向测试覆盖未知协议、无交互入口、Manifest Label 缺失或超过 64 KiB、JSON 嵌套超过 8 层、未知或重复字段、非 `1` 的 Schema 版本、`self-managed` 声明 `protocol`、非法 capability 结构、Registry 从 capability 外重复声明 `supplementaryInstruction`、创建或升级时 Owner 选择与 Manifest 交互模式不匹配、升级 Manifest 的无效 Service/健康检查、`health.path` 使用 `//`、`.` 或 `..` 路径段、反斜杠、`%` 编码、非允许字符、外部 URL、查询参数、片段、控制字符或凭证，以及健康探针返回 HTTP 重定向、调用方伪造或覆盖 `actorId`、使用另一发送者的 Conversation 查询消息、历史、SSE、附件或结果文件、群内公开事件暴露其他发送者的 Conversation 或 Runtime 上下文、不同发送者向活跃 Turn 追加指令或停止回复、缺失或非法 `Idempotency-Key`、同一 Key 跨命令类型复用时误命中其他操作、普通消息响应丢失后因活跃状态变化把重试误判为补充指令或繁忙、两个请求同时进入空闲 Conversation、初始 Turn 未投递时提交补充指令、初始 Turn 接受前失败或取消后的补充指令收敛、补充指令投递前发送者失去权限、补充指令使用过期或扩大范围的 Grant、补充指令提交后目标 Turn 先结束、补充指令重试或 Worker/Pod 重启后重复追加、补充指令 capability 缺失或为 `false`、声明后探测失败、不具备持久去重却声明补充指令 capability、重新生成重复创建 Message 或 Execution、活跃 Turn 上重新生成、旧 stop 请求改绑后续 Execution、使用者停止投递前失去权限后转换为平台撤权停止、没有使用者停止请求时平台主动中止撤权用户的活跃 Execution、身份依赖暂时不可用时不误判撤权或调用 Adapter、检查 stop 后到调用 Runtime 前的并发停止、Turn lease 到期后旧 Worker 迟到提交或回写、接管 Worker 未完成高 fence 取消标记、Turn outbox 原子迁移后 Worker 崩溃、stop outbox 丢失或重复停止、stop 认领后已接受 Turn 的在途事件或真实终态被拒绝、Session 恢复失败后旧代次调用、事件或终态迟到、generation tombstone 重试、繁忙拒绝后创建记录、重复消息、旧 fence 重放已保存事件时重复写入、旧 fence 产生未保存的新事件、双 Worker 并发保存同一 Conversation 事件、Runtime 事件已转发但事务未提交时断线、事务提交后上游确认前崩溃、Worker/Pod 重启后按已确认游标重放、跨 Execution 迟到事件和同会话并发 Turn。可选补充指令探测失败时，Agent 仍创建成功且有效 capability 为 `false`；活跃 Turn 上返回繁忙，不创建 Message、Execution 或 outbox。
- generation fencing 故障注入覆盖隔离意图提交后 tombstone 尚未激活、Agent Service 激活后 Platform DB 尚未提升代次、两个阶段之间 Worker 重启、tombstone 重复投递和 Agent Service 暂时不可用；任何路径都不能接受新命令、丢弃已接受旧调用的可见结果、在 barrier 确认后产生旧代次副作用，或在确认前提升平台代次。
- RuntimeHost Conformance 故障注入覆盖 Host Session Ref 泄露、跨 Conversation 重放或与 Grant 绑定不一致，Grant 签名、签发方、audience、有效期、附件引用或操作范围不匹配，缺失或非法模型选择、同一 Execution 选择重放与冲突、相邻 Execution 选择隔离、Driver 不支持的模型或 reasoning，两个 Worker 对同一 Session 和 operation scope 并发提交相同或不同 fence，以及请求记录提交前、提交后但 Driver 调用前、Driver 接受后但 Host 持久化或响应前崩溃。测试必须模拟 durable store 确认前掉电和不完整记录；恢复查询、重复请求和 fence 接管都不能创建第二个 Turn、重复补充指令或重复停止。无法确认时保持 `unknown`，损坏记录使对应 Session fail closed，不能把引用、请求字段、模型 endpoint/credential、原生协议帧或日志文本当作授权或恢复依据。
- 控制用途 Grant 覆盖主体已撤权仍能停止并核实原执行，Worker 接管后按原 Execution/代次/fence/游标归档未确认事件且用户访问仍被拒绝；伪造撤权、过期或跨主体/Execution/代次的控制 Grant，以及用其提交/补充 Turn、调用模型/工具、读取附件或通过用户路径回放正文均须拒绝。平台状态事件验证同一转换重试不重复写入，而同一任务的受理、等待、取消和终态均能各自持久保存。
- `kind` 覆盖 Pod 重启恢复原 Session；用两个 Conversation 验证恢复失败不新建 Session，且不影响另一会话。
- SSE 覆盖持久化后推送、批量事务重试、重复事件、`Last-Event-ID` 到 `conversationCursor` 的会话内映射、显式游标、窗口内补发、建连后账号权限、Agent 可用范围、渠道绑定或 Conversation 访问范围变化时停止推送并在恢复前重新鉴权，以及未知、属于其他 Conversation 或超出窗口的事件和游标重载时间线。任务订阅还须验证：同一 Conversation 中目标 Execution 的事件可连续补发，误用另一已获授权 Execution 的 `Last-Event-ID` 或显式游标时返回重载信号，不能静默跳过目标任务事件。

### 11.2 Codex 与 Connection 接缝验收

- 官方 Codex release 记录 provenance、协议/schema、sandbox、能力覆盖和准入结果；停用的私有 native 配置须按 §10.1 在启动前拒绝。
- 标准 MCP/OAuth/PAT 路径按 [§9.1](#91-codex-独立-connection-consumer-profile) 与 [Connection HLD §5.2](HLD-connection-M1.md#52-consumer-与-instance)、[§7](HLD-connection-M1.md#7-mcpapi-调用流程)、[§8](HLD-connection-M1.md#8-幂等与线性化) 和 [§13](HLD-connection-M1.md#13-pilot-验收与成功声明) 验证 token 当前主体/实例、user/application + Agent 选择、工具子进程不可读取、独立撤销、跨实例隔离、幂等和未知不重放；缺 token 不回退 Owner 或共享凭据。profile 明确要求 sender constraint 时另验持有证明，准备层或 token 签发通过不替代真实运行。
- 可信关联另验同次实际请求/响应、服务端原调用、跨 Execution/attempt 替换、丢响应与只读核实；缺失保持未核实，标准 token 接入不能代签关联。
- Driver 直接标准 MCP 路径另验固定官方 dynamicTools/server request 的真实等待、受保护 Host 的文件/内存/FD 与诊断拒绝、原安装选择、每次真实发送、结果保存及 ACK；结果保存失败、unknown WRITE 已保存但未核实或 stdio 断连，均不得释放原执行继续推理。覆盖同 UID 工具、旧修订、跨主体/Agent/Sandbox、未知 WRITE、崩溃、撤销与原操作只读恢复，fixture 与真实 Connection/Provider 证据分别记录；通过不外推 native MCP 或其他原生工具。
- 各绑定的 Connection 验收独立，声明点见工程 Spec §13.5.4。以下是原多模板方案的历史对照。原路径的 Claude 验 SDK 进程内 MCP server 的真实
  tool 调用、原生 CLI 子进程环境与配置不含 Connection 材料、unknown WRITE 时原生 owner 被封闭；OpenCode
  与 Pi 验真实固定版本的 loopback bridge（bearer 过期与重放拒绝、无 bearer 拒绝、token 不进原生
  配置或日志，支持的工具子进程不继承 bearer，停用的 shell 在 spawn 前拒绝）。每个模板另验授权前
  固定拒绝、授权后同一会话可用，以及同一套
  跨用户、跨 Agent、跨 Connection 负例；fixture 与真实证据分别记录。
- 对已批准的 ADR-0025 ACP adapter，RuntimeHost 仍是 Connection 的直接标准 MCP
  consumer；loopback URL/bearer 只连接同一 Host 内的 adapter，不把 Connection token
  或服务 header 交给 native。adapter 按单 Execution 生命周期绑定原
  `RuntimeOriginalExecutionRef`，调用沿 8.5 的 operation/attempt、intent、started、
  result/unknown 和 ACK 屏障，跨 Execution 的 native Session 必须排空并重建；其
  provenance、native bearer 泄漏、close/replay/unknown WRITE 和 Linux 负例须在最终
  artifact 上独立验证，不能用 Codex 或 fixture 证据外推。
- 私有 FD callback、bootstrap 或 recovery 的原执行只按原身份只读核实；保留 unknown 与 fence，无自动重放或改投官方/普通 token 路径。标准 MCP 按自己的获准合同验证。

#### 11.2.1 Paseo stdio 候选验证

[§3.1.1](#311-paseo-stdio-预览候选) 的 Codex 候选按下列条件核对。复用现有模块和测试入口，
按原生版本、镜像、配置与会话标识记录每项成功、拒绝或未核实的证据。区分三个层次。

| 层次 | 证据要求 |
| --- | --- |
| 本机隔离验证 | 使用受控数据复核原操作、当前许可、协议边界、实际发送计数、持久记录和失败分支。列明模拟的模型和业务端点，保留旧路径的独立对照 |
| 正式 Linux 镜像 | 在各受支持的最终产物及目标放置上，使用真实固定 SDK、专用 daemon、内置 Harness、真实原生进程和镜像内唯一本地入口。核实目标的初始化、目录、本次原生工具请求和响应的双向传输、请求计数、关闭及资源清退；模型和业务端可用隔离应答端 |
| p3 现场 | 仅在 [#5810 的现场 AC](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 签收实际部署、真实员工、模型、命令、Skill、外部只读结果、撤回与回退。关闭规格或合入实现、镜像通过和模拟原生进程均不能签收 |

| 归属与测试入口 | 必须验证的结果 |
| --- | --- |
| `deploy/ack`、API 与 Worker 的 `preview-candidate-adoption.ts`、`tests/preview-candidate-adoption.test.mjs`、`tests/ack-standard-template-registry.test.mjs` | 拒绝错槽、错误主体、版本漂移、缺失或过期回执、撤下竞态与旧配置复用。核对新绑定和旧会话对照，生产默认及 Claude 正式门禁保持原规则 |
| `apps/platform-worker/src/session-workload-adapter.test.ts`、`tests/runtime-image-evidence.test.mjs`、`deploy/runtime/paseo` 与 `packages/agent-runtime/src/paseo-pod.ts` | p3 核对实际 Pod、镜像、固定 stdio 文件、启动配置、实际环境、私有 daemon 和控制挂载；拒绝工作区替换、错误 Provider、丢失许可、重复接入、旧流和跨会话控制。独立强证明对照继续覆盖 companion、伪造启动、旧启动许可、对端与双向句柄错配 |
| `apps/agent-runtime-host/src` 的 `configuration`、`standard-mcp-protection`、`standard-mcp-input` 与安装测试 | 两条路径均在最终镜像及目标放置上验证工程 Spec §13.5.4 的 Host 凭据保护，包括 Linux 文件、内存与 FD 负例及配置、环境、日志隔离。失败时不读材料、不发送。原强证明路径另外保留本地入口、重启固定程序、原生管道与控制 FD 的独立拒绝测试 |
| `packages/agent-runtime/src` 的 `paseo-transport`、`paseo-native-session`、`native-metadata-projection`、`skill-hub-directory` 及同名测试 | 按 [§5.3 候选矩阵](#paseo-stdio-候选的命令与-skill) 和 [§5.4](#54-独立验收与实施交接) 验证命令与 Skill，拒绝以自定义 ACP 冒充内置入口 |
| 同目录的 `standard-mcp-client`、`dynamic-connection`、`session-runtime-driver` 及同名测试 | 覆盖标准安装、授权前拒绝、同会话授权后可用、撤权、陈旧或不唯一请求、安装变更、跨主体、Agent、Connection 或执行替换、伪造及超限帧。注入重复、迟到、断连、丢响应、确认失败和重启，逐次核对实际发送次数、持久屏障、ACK、封闭与原操作只读恢复 |
| `apps/web/src/features/conversation/conversation-capability-receipt.test.tsx`、`tests/ack-native-command-readback.test.mjs` | 分别回读原生受理、字节校验、实际加载、调用状态和真实业务结果。刷新、重连及重复提交不产生第二次执行。证据缺失显示对应未核实项 |

p3 按工程 Spec 的[限定通道核验](SPEC-agent-infra-M1-engineering-architecture.md#p3-codex-候选的通道核验)记录
真实运行与连接实例的会话级对应。[原生启动归属核验](https://github.com/AgoraIO-Extensions/agent-infra/issues/5957#issuecomment-7902419824)
另记为未通过，保留原保护和独立对照；通过 p3 实调不改变该结论。

p3 使用专用测试员工和具名 Codex Agent，真实登录 Web 后在同一新会话验证以下操作。

1. 核对同槽成功的部署工作流与写入回执、实际 Helm revision、应用提交、模板、运行镜像摘要、Provider
   和原生版本。核对候选确实启用，原默认目录与无关入口按原规则工作。
2. 在内置 Codex 完成真实模型回合，再验证目录发现、原线程 `/compact` 的手动压缩事件、模型回执和后续回复，以及带参 Skill 和获准的只读 Connection 调用。
   将每次 Web 提交关联到该次 Execution 经 API、Worker、RuntimeHost、Paseo SDK、私有 daemon 与
   原生 Harness 的实际处理，以及原操作和持久事件。实际调用模型的回合按
   [工程 Spec §11.6 的完整接收判据](SPEC-agent-infra-M1-engineering-architecture.md#模型请求的完整接收)
   核对本次完整请求和同次响应。每项按自己的
   Execution 取证，不借用同一会话的其他回合证据。

   按 [§5.3 候选矩阵](#paseo-stdio-候选的命令与-skill) 和 [§5.4](#54-独立验收与实施交接)
   核对目录、原生命令与效果、固定 Skill 和新参数。分别回读原生受理、字节校验、实际加载、工具调用与
   外部结果。缺少加载证据时保留“未核实”及原因，不签收 Skill 生效。菜单、普通回复和平台完成只作各自的显示或状态证据。
3. 核对原标准安装、当前授权、原生回合唯一请求与原操作和尝试、实际发送次数、持久确认与 ACK。
   只执行已授权的最小只读动作。取同次认证响应的原调用引用，在 Connection 的独立授权入口核对
   原主体、ActionVersion、请求摘要和真实结果。每次操作沿自己的 Execution 取证，缺证保留未核实。
   只记录脱敏关联与结论，禁止公开参数、凭据或会话正文。
4. 刷新、重启 Host 或 daemon 后核对原会话、操作和结果，无重复执行。缺本地许可或已封闭时
   核对零新发送，远端撤权时核对 Connection 拒绝新操作。撤下候选后核对新会话选回原路径、
   已有会话不换绑、原结果可读、未决操作不重放。每项保留失败与待核实记录。

### 外部服务验收

从现有 Web、企微及 API 入口核对实际目标、平台 Execution 和原会话结果。覆盖个人目标跨用户发现、绑定、派发、读取及并发撤权；
托管实例替换后旧实例拒绝接单。分别验证投递前离线、已投递回执丢失、重复通知、进程重启和停止确认。

[统一注册实验](https://github.com/AgoraIO-Extensions/agent-infra/issues/4402)验证了实验实例的注册和网络重连。
[WSS 会话实验](https://github.com/AgoraIO-Extensions/agent-infra/issues/4413)验证了真实 Worker、隔离 PostgreSQL 和本机 ACP 的单轮回传。
[Agents Anywhere 实验](https://github.com/AgoraIO-Extensions/agent-infra/issues/4421)验证了预选 Mac Connector 的真实 Codex 回复；
项目 ID 回读与请求不同，实际工作目录一致。后台配置切换、执行目标自动发现、持久绑定、个人隔离、正式托管注册和重启恢复仍待正式验收。

## 12. RuntimeHost 未来抽取与维护标准

RuntimeHost 在 M1 中是 Agent Infra 的内部深 Module，同时作为未来可能抽取的开源库候选维护。这个方向用于约束当前依赖、Interface 和验证质量，不构成 M1 必须建立独立仓库、发布公共 package、接受外部贡献或提供公共兼容承诺的验收项。是否抽取必须由后续独立 Issue 和 ADR 决定。

### 12.1 Module、Interface 与依赖方向

- `apps/agent-runtime-host` 保持薄入口，只处理进程启动、依赖装配、配置读取和 HTTP/SSE 协议接入；Runtime 生命周期、Session mapping、Driver 选择、事件归一化、fence、恢复和错误语义属于 `packages/agent-runtime`。
- worker-facing HTTP/SSE 是外部 Seam。其业务 Interface 包含平台 ID、命令、经过当前 Execution Grant 授权且按 Runtime 输入 Schema 校验的用户内容或短期附件引用、Execution 已固化的版本化有效模型选择和 Key 版本引用、fence、capability、状态和规范化事件。模型选择与用户消息输入分离，不包含 endpoint 或默认解析信息；标准模板 Key 原值仅通过独立的执行私有字段交付。[原业务通道](#41-内部-runtime-service-映射)交付 Key 时须满足[工程 Spec §10.7](SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置) 的服务认证和传输保密要求。Key 原值不进入业务 Schema、Grant、持久请求摘要或响应。Host 不通过引用回读 Platform DB 或 Connection DB；Grant 的权威结构和校验规则见工程 Spec 的[服务端授权上下文](SPEC-agent-infra-M1-engineering-architecture.md#93-服务端授权上下文)，Host 必须在读取附件或产生 Runtime 副作用前验证其签名、签发方、audience、有效期，以及 Agent、Conversation、Execution、附件引用和操作绑定，不能信任单独提交的身份或对象 ID。Native Session ID、stdio、ACP method、vendor 配置对象和原生事件不能跨出 RuntimeHost。
- Runtime Driver 是内部 Seam。共用的 Paseo SDK 会话适配、过渡期原有 Driver 和自定义 Agent 的 ACP 适配遵循同一接口。Driver 只能由已部署且校验通过的标准模板 Registry 或自定义 Agent Manifest 固定绑定，不能由请求方选择或覆盖。上游差异只能留在对应 Adapter 内，不能通过条件分支扩散到 Host Client 或产品调用方。
- `packages/agent-runtime` 只能依赖 Node.js/TypeScript 标准能力、经过批准且版本固定的 runtime/protocol library，以及 `packages/contracts` 中的 Host/Driver 契约。它不能依赖 `platform-core`、`platform-store`、`identity`、Connection Module、`kubernetes-runtime`、Web/Channel 或应用入口。
- Platform 主体/Agent 授权在 RuntimeHost 外解析；Host 只消费当前 Runtime Grant 和已裁剪 capability。Connection 独立校验自己的客户端身份与授权，Host 不代替 Connection 作结论，也不能读取 IdentityAdapter、Platform DB、Connection DB、部署解密 keyring 或 Kubernetes API。

### 12.2 独立维护质量

- RuntimeHost Interface 与 Driver Interface 使用版本化 Schema，并为 accepted/busy/rejected/unknown、取消、权限、终态、恢复失败和不支持 capability 定义稳定且可测试的错误语义；请求持久化、fence 和 crash-window 恢复遵循 8.1 的统一契约。M1 内部版本可以演进，但变更必须更新消费者、Schema 和 conformance，不能依赖调用方解析日志文本。
- Conformance 通过同一 Interface 运行 Fake Driver 和每个真实 Driver；fixture 必须脱敏、自包含、可离线重放，不依赖 Platform DB、部署 IdentityAdapter、真实企业凭证或个人工作目录。
- 每个 Driver 记录精确的上游 package/CLI 版本、生成 Schema 的来源 commit、已验证 capability 和兼容矩阵。标准镜像使用 frozen lockfile 和不可变 Digest，不在启动时解析 `latest` 或下载依赖。
- 第三方依赖必须保留 license、NOTICE、生成物 provenance 和 SBOM 所需信息。RuntimeHost 源码、测试、日志、错误和 fixture 不得包含 Token、API Key、第三方 Secret、普通用户会话正文或本机绝对路径。
- Module 文档应让不熟悉 Agent Infra 产品层的维护者只通过 Host/Driver Interface、生命周期和 conformance 理解 Runtime 行为；平台专有授权、outbox 和产品状态只作为外部调用约束引用，不复制进 Runtime core。

### 12.3 M1 非目标

- M1 不创建独立开源仓库，不发布公共 npm package，不选择开源 license，也不承诺公共 SemVer 或跨仓支持周期。
- M1 不为未来开源增加本机 Desktop daemon、通用远程 daemon、ContainerLauncher、调度器、通用 warm pool、动态 Driver/plugin registry 或任意 persistence/transport 抽象。用于新会话启动的有界预留实例只消费[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#新会话预留实例)；固定最终身份，领取前没有业务 Session 或 Execution，领取后沿原 Host/Driver 准入，不新增通用身份重绑或跨会话原生进程复用接口。
- M1 不因为潜在抽取而改变 PRD、模板范围、Platform/Connection 授权、Kubernetes 部署、平台历史权威或现有验收范围。
- 只有出现 Agent Infra 以外的真实 consumer、内部 Interface 经多个上游升级保持稳定，并完成独立安全、维护和供应链评审后，后续决策才能批准抽取。

## 13. 上游复用与非目标

M1 参考以下社区项目的 Runtime Registry、Protocol Adapter、Session 生命周期、事件归一化和 capability 分层：

- [Multica](https://github.com/multica-ai/multica)
- [Paseo](https://github.com/getpaseo/paseo)
- [Open Design](https://github.com/nexu-io/open-design)

Codex 官方 release 与私有 native lane 遵循工程 Spec [10.11](SPEC-agent-infra-M1-engineering-architecture.md#1011-codex-上游原生补丁与执行屏障)；本节的叶子模块复用许可不授权维护第三方原生源码补丁或 vendor builder。

优先使用官方 SDK、协议客户端和成熟上游已实现的生命周期与事件处理。允许按所选版本的
许可证直接引入或移植当前交付所需的叶子模块与回归场景；上游没有独立可安装库，不构成
重新实现协议的理由。不得一并引入本仓未要求的产品功能、权限默认值、身份或存储权威，
不复制完整 daemon、产品 Session 或无实际消费者的通用框架。

每次采用前核验具体版本和文件的许可；实现说明记录 source SHA、文件/函数、采用方式、
必要差异与对应回归，保留适用的版权、LICENSE、NOTICE 和修改标识。复用代码进入对应 Driver
或已有模块，原生类型不越过内部 Seam；不依赖个人 HOME 或继承上游自动授权行为。依赖、
镜像、脱敏、恢复与真实隔离仍按本仓契约验收，上游功能声明或上游测试不能代替本仓证据。

作为过渡回退的 Claude Native Driver 复用了 Paseo
`d1b705a0cd91617a5707fae25d80cb0be3057950` 的
[claudeQuery](https://github.com/getpaseo/paseo/blob/d1b705a0cd91617a5707fae25d80cb0be3057950/packages/server/src/server/agent/providers/claude/query.ts)
与
[ClaudeAgentSession](https://github.com/getpaseo/paseo/blob/d1b705a0cd91617a5707fae25d80cb0be3057950/packages/server/src/server/agent/providers/claude/agent.ts)：
采用其 SDK 启动、create/resume、Query 退役和迟到退出处理，映射到既有 RuntimeDriver。
共享配置由首个非 Responses 消费方扩展，后续 Driver 复用同一候选验证与投影链路；各自的
原生模型表示、配置切换和恢复语义留在各自 Driver，不能通过平台 ID 的宽泛放行替代映射。

以下内容不进入 M1：

- 动态 Adapter 插件、未知协议自动发现和协议版本兼容矩阵。
- 未经 Browser Capability 契约纳入的其他特殊 Runtime/渠道语义。
- 将 ACP、Pi RPC 或原生事件直接暴露给 Web 和企微。
- Redis、Kafka、NATS、Temporal 或其他消息中间件。
- Kubernetes CRD、Operator 框架和 PVC 自动快照。
- 自有交互入口的会话、事件和历史托管。

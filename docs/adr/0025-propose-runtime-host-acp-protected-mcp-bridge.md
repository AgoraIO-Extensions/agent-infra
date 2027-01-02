# ADR-0025：RuntimeHost 的 ACP 受保护 MCP transport bridge

状态：accepted for #851 implementation

本文记录原有 OpenCode 直连 ACP、Pi 直连 RPC 的受保护 loopback 方案。增补前的评审问题、
版本和 `connection: false` 结论保留为历史记录。适用绑定见
[Runtime HLD §3.1](../architecture/HLD-agent-runtime-M1.md#31-标准-runtime)。

[原多模板 Paseo stdio 候选](../architecture/HLD-agent-runtime-M1.md#311-paseo-stdio-预览候选)
使用内置 Provider 和会话级固定入口。旧 loopback 的声明、开关与回执只用于原绑定，
不作为候选的启用条件、兜底或验收证据。两条路径都由 Host 复核原授权并持有标准客户端。

本 ADR 已获本次任务的架构方向批准；本次只批准 RuntimeHost consumer bridge 的边界，不批准真实 Token 启用、Connection 运行实现或生产验收。

## 背景

初次评审的 OpenCode/Generic ACP 版本不能让 RuntimeHost 直接把 Connection
凭据交给 native 进程。当时的工程 Spec §13.5.4 要求原生 Connection MCP 配置保持为空，
并禁止 Runtime 创建 MCP server。ACP 的 `mcpServers` 请求可以携带 HTTP headers，但这些
headers 会进入 native ACP stdin；把 Connection OAuth access token 或获准 PAT
放进该字段会越过 RuntimeHost 的受保护凭据边界。Pi 0.86 也没有 MCP session
transport，因此继续保持 `connection: false`。

与此同时，RuntimeHost 已有 `StandardMcpClient`。它在受保护的 Host/Driver
范围内读取安装材料、固定 Connection endpoint、校验当前原执行并负责 MCP
操作的 intent、开始、结果确认和 unknown 屏障。缺少 native transport 适配时，
这段能力无法被 Generic ACP Driver 使用。

## 初始桥接方案

为支持具备已验证 ACP MCP transport 的固定 native 版本，增加一个
**RuntimeHost-owned transport bridge**，其职责仅是把 Host 内部的
`StandardMcpClient` 暴露给同一 Runtime Session 的 native MCP client：

1. Host 为一个原始 Execution 打开一个 `StandardMcpClient`，Connection token、
   SecretRef、Connection headers 和远端 MCP client 对象始终留在 Host 内存与
   Host 的受保护材料边界。
2. Host bridge 只绑定 `127.0.0.1`，使用**单个 Execution**生成的短期随机
   capability bearer。ACP `mcpServers` 只接收 bridge URL 和这个本地 bearer；
   native 进程不接收 Connection token、SecretRef、OAuth/PAT headers、普通 token
   helper 或可重开的秘密文件。该 bearer 也属于受保护的 session capability：必须
   有 expiry、单次/有界 replay 防护、固定 method/path/body、禁止 redirect、close
   即撤销，并且不能写入 native config/home、journal、日志、模型上下文或工具
   子进程。若固定 artifact 不能证明这些条件，bridge 保持关闭。
3. Bridge 只发布当前受信 MCP discovery 中的工具名和输入 schema。每个
   `tools/call` 都通过 `StandardMcpClient` 的既有校验和 operation 接口，绑定
   当前 Agent、Conversation、Execution、generation、安装修订和 deadline；
   不从 native 请求读取主体或 Agent 字段。
4. Bridge 不重试工具调用，不改变 Connection endpoint，不保存 Connection
   结果或授权状态。请求身份、参数摘要、实际开始、结果/unknown 和 ACK 仍由
   Host 原有 journal/fact seam 保存；响应丢失或确认失败时封闭当前 native
   Session，WRITE 不重放。
5. Session、Execution、撤权、过期、进程退出和 Host close 都关闭 bridge、
   `StandardMcpClient` 和 loopback bearer。一个 native ACP Session 跨 Execution
   时不得沿用旧 bridge：先排空并确认旧 handle 退出，再创建新 bridge；不能确认
   旧 handle 已退役时拒绝新 Execution。任何保护检查失败都让 Connection
   capability 保持不可用，同时保留控制和只读恢复边界。

这个 bridge 是 RuntimeHost 内部的 transport adapter。Platform API、Worker
和 Connection API 不经过它代理调用，也不取得 Connection token、目录、Grant
或 Provider credential；Connection 仍是外部身份、授权、调用和结果的权威。

## 规范映射

原方案依据下列边界设计。HLD 保留评审时的验证背景。

- [工程 Spec §13.5.3](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)
  负责 SecretRef、主体/Agent/ConsumerInstance 选择和不向 native 交付原始凭据；
- [工程 Spec §13.5.4](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)
  负责 Runtime Driver 的 MCP 执行、原生配置为空和真实 Linux 保护；
- [Runtime HLD §11.2](../architecture/HLD-agent-runtime-M1.md#112-codex-与-connection-接缝验收)
  负责固定产物、秘密/FD/子进程保护、结果保存和 unknown WRITE；
- [Connection HLD §5.2](../architecture/HLD-connection-M1.md#52-consumer-与-instance)、
  [§7](../architecture/HLD-connection-M1.md#7-mcpapi-调用流程)、
  [§8](../architecture/HLD-connection-M1.md#8-幂等与线性化) 和
  [§13](../architecture/HLD-connection-M1.md#13-pilot-验收与成功声明)
  负责 ConsumerInstance、逐次认证、幂等、撤销和真实调用证据。

原桥接提案不覆盖上位契约。当时若 bridge 需要改变
§13.5.4 的“原生 Connection MCP 配置保持为空”或其他边界，必须先修订工程
Spec 并通过同一套评审，随后才能实施。

## 现有 seam 与拟定调用序列

实现必须复用已有符号，不新建第二套 Connection journal 或授权权威：

- Host 以 `StandardMcpClient.open()` 创建当前原执行的标准客户端；
  `StandardMcpClient.assertCurrent()` 在每次发送前重新读取受保护安装与当前授权。
- Generic ACP 在 `openAcpSession()` 的 session 生命周期中挂接 bridge；
  `AcpLaunch.mcpServers` 只传 loopback URL 和短期 bridge bearer。
- 每次 native `tools/call` 先由 bridge 校验固定工具名、参数 schema 和当前
  native session，再由 Generic ACP adapter 为**当前可信 Execution**生成新的
  `operationRef`/`attemptRef`，调用
  `StandardMcpClient.call(alias, arguments, operation, signal)`。这两个引用由
  Driver/Host 生成和持久化，绝不从 ACP JSON-RPC id、server name 或 arguments
  推导；native `sessionId`、`toolCallId` 和 RPC id 只作为短期关联键。
  `operation` 必须实现现有 `StandardMcpOperation` 的
  `assertCurrent → prepare → started → confirm/block` 顺序，并把同一对引用传给
  `SessionRuntimeDriver.recordOperationFact()` 的 `RuntimeOperationFactV2`。
- `prepare` 持久化 RPC identity 与参数摘要，`started` 只在最后一次授权/保护
  复核后记录；一次 HTTP dispatch 最多对应一个实际发送。响应丢失、发送次数异常
  或 `confirm` 失败调用 `block()`，将结果保持 `unknown` 并封闭 native Session，
  不把普通工具错误交给模型继续推理。
- Driver 使用现有 `SessionRuntimeDriver` 的
  `recordOperationFact()`/`RuntimeOperationFactV2` seam 记录同一
  operation/attempt 的开始、终态或 unknown；Connection 关联引用仍只能来自
  同次认证响应，缺失时保持 unverified。

上面的顺序是实现前必须锁定的 contract；初次评审的 OpenCode/Pi 版本没有足够
transport/dispatch 证据，因此本 ADR 不提供实现或 capability enable。

## 额外实施门禁与归属

- `sessionId`、native `toolCallId` 和 MCP RPC id 只能作为 bridge 内部关联键；
  它们不能自报原主体、Agent 或 Execution。Host 必须从当前受信
  `RuntimeOriginalExecutionRef` 和活动 `nativeSessionRef` 解析唯一 Execution，
  迟到、重复、跨 Session 或跨 Execution 的请求统一拒绝。
- native dispatch 前必须完成 `prepare → started` 的持久屏障；`started` 后的响应
  丢失、bridge 断连、重复发送、`confirm`/journal 写入失败或 close 不确定都进入
  unknown，并先阻断/终止当前 native Session 的下一次 model/tool admission，不能
  让 ACP 继续推理或重发 WRITE。故障测试必须覆盖这些转移。
- bridge server、请求解析、bearer 生命周期和 ACP adapter 归属
  `packages/agent-runtime`；`apps/agent-runtime-host` 只负责受信配置、Host 装配
  和 capability gate，不承载 Connection 业务规则或第二份 journal。
- 这些门禁是接受实现的必要条件，不是当前固定 artifact 已满足的事实。ADR、工程
  Spec/HLD 修订和真实 artifact/最终 Linux 负向证据全部完成前，#851 的能力保持关闭。

## 与当前工程 Spec 的关系

[工程 Spec §13.5.4](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1354-runtime-driver-直接消费标准-mcp)
按实际绑定区分本地声明点。同一会话只能有一个入口，原生配置不得携带外部 Connection 地址或凭据。
下文的版本限制针对当时的桥接评审，实际启用须核对具体发行物和受保护的 Host 装配。

## 能力门禁

- 只有固定 native artifact 的 provenance 明确证明其 ACP `mcpServers` HTTP
  transport 会话级注册、不会把 headers 写入 native home/log/journal，并且
  具备 bounded initialization、tool discovery 和 session close 语义时，才可
  开启该 bridge。初次评审使用 OpenCode `1.18.30`、ACP SDK `1.4.0`
  （见 `packages/agent-runtime/src/opencode-release.json`、
  `packages/agent-runtime/src/protected-mcp-compatibility.test.ts`）；这些测试只
  锁定版本/provenance，不证明受保护 headers 或 dispatch admission，故当时保持关闭。
  未来升级到其他版本必须重新提交 artifact source、lock、transport 和泄漏负测证据。
- Generic ACP 的 artifact 不满足时保持 `connection: false`，不能用
  `OPENCODE_CONFIG_CONTENT`、普通 env/argv、stdio、代理签名或自定义 tool
  replacement 绕过。
- 初版 Pi 保持 `connection: false`，直到固定上游提供受保护的 session MCP
  transport 或另一个经过评审的等价 seam；Pi extension 不自动成为凭据 bridge。

## 实施边界

只有上述 Spec 修订合入后，后续实现 PR 才能只修改 Platform/Runtime consumer 侧：

- `StandardMcpClient` 的 bridge-facing tool projection 与 Host-owned loopback
  server；
- Generic ACP 的 per-execution reference、operation/fact 回调和 lifecycle；
- Host 装配、capability gate、固定 artifact/provenance 测试与负向 token
  泄漏测试。

不得修改 Connection 原生实现、部署、Provider、Grant、Consumer 注册或其
tickets；不得把 bridge 当作 Connection 服务端或 Platform API 的第二权威。

## 未决评审问题

- 固定 OpenCode artifact 的 MCP registration 是否在 session close 时完全回收，
  以及 headers 是否可能落入 native 日志、数据库或 diagnostic dump；
- ACP tool-call 生命周期能否在 native dispatch 前给 Host 足够的 admission
  屏障，确保 unknown WRITE 不会继续推理；
- Linux 最终镜像的 loopback、native child、Host material 和 ptrace/FD 边界
  是否可由真实 artifact 验证，而不是由 controlled fixture 推断。

在上述问题被评审和真实固定 artifact 证据覆盖前，初版保持
`connection: false`。以下增补取代初版对这两款适配的关闭结论。

## 2026-11-23 增补：OpenCode 与 Pi 的受保护 loopback transport

归属 [#4349](https://github.com/AgoraIO-Extensions/agent-infra/issues/4349)。本节记录该次评审的发行版本和原桥接路径。实际版本见 [Runtime 兼容性说明](../../packages/agent-runtime/README.md#protected-connection-mcp-compatibility)。

**用户决定。** 2026-11-23 用户决定：只要模板支持 MCP 就能用 Connection，不为各模板另设流程门禁
（[评论 7088476261](https://github.com/AgoraIO-Extensions/agent-infra/issues/4349#issuecomment-7088476261)、
[评论 7088568400](https://github.com/AgoraIO-Extensions/agent-infra/issues/4349#issuecomment-7088568400)）。
这不放宽凭据保护：token 仍不进入原生进程，每次调用仍走持久屏障。

**固定版本。**

- OpenCode `1.19.0`、ACP SDK `1.4.0`，`opencode-release.json` 的 `protectedMcpTransport` 为
  `acp-loopback-v1`，由 `supportsProtectedOpenCodeMcpTransport()` 读取。
- Pi `0.99.0`，`pi-release.json` 的 `protectedMcpTransport` 为 `pi-extension-loopback-v1`，由
  `pi-installation.ts` 的 `supportsProtectedPiMcpTransport()` 读取。Pi 0.86 没有 MCP session transport
  的原文已被它取代。
- Host 只在固定版本声明该 transport，且 Worker 下发 `AGENT_INFRA_RUNTIME_ACP_MCP_BRIDGE` 或
  `AGENT_INFRA_RUNTIME_PI_MCP_BRIDGE` 为 `verified-v1`（仅当存在安装修订）时，才把该 Driver 的
  `supportsProtectedStandardMcp` 置真（`apps/agent-runtime-host/src/index.ts`）；否则 `connection` 保持 `false`。

**实际保护（两者同一个 `standard-mcp-acp-bridge.ts`）。**

- Connection token、SecretRef 与客户端对象留在 Host 的 `StandardMcpClient`；原生进程只收到
  `127.0.0.1` 的 URL 和单 Execution 的短期 loopback bearer（OpenCode 经 ACP `mcpServers`，Pi 经原生进程环境
  `AGENT_INFRA_PI_CONNECTION_MCP_URL` 与 `AGENT_INFRA_PI_CONNECTION_MCP_TOKEN`，`pi-runtime-driver.ts`）。
- bridge 固定单一 `/mcp` 路径、有界 body、短 expiry、重复 JSON-RPC id 拒绝、无 bearer 拒绝，关闭时撤销 bearer
  （`standard-mcp-acp-bridge.test.ts`）。
- 每次 `tools/call` 经 `StandardMcpOperation` 的 `assertCurrent → prepare → started → confirm/block`；
  结果 unknown 时封闭当前原生 Session。
- Pi 的 bearer 位于原生进程环境。支持的工具子进程使用环境白名单且不得继承 bearer；
  停用的 shell 在 spawn 前拒绝。对应负例见 Runtime HLD §11.2。

**不在本增补内。** Claude 的进程内 SDK MCP server 与“原生配置保持空”的关系见 Spec §13.5.4；
真实 ACK 与最终镜像的 Linux 负例按部署绑定和 AC 核验，历史矩阵见 HLD §11.2。

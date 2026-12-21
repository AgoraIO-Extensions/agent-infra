# Agent Runtime 上游版本与兼容性

四个标准模板通过 [`openPaseoRuntime`](src/paseo-runtime.ts) 复用一套 SDK 会话实现。
维护已有绑定前先按 [Runtime HLD §3.1](../../docs/architecture/HLD-agent-runtime-M1.md#31-标准-runtime)
核对实际传输、Provider 和调用方。SDK 路径也使用 `SessionRuntimeDriver`，不能按类名判定旧实现。

## Protected Connection MCP compatibility

[Paseo stdio 候选](../../docs/architecture/HLD-agent-runtime-M1.md#311-paseo-stdio-预览候选)
须通过会话级 `mcpServers` 声明固定入口。OpenCode 选择内置 `opencode`，旧 SDK 自定义
`agent-infra-opencode` 的 ACP 回执仅适用于原绑定。Host 持有 `StandardMcpClient`，
每次发送前复核原授权和操作，结果不明时不重发。验收按[实际调用和回读](../../docs/architecture/HLD-agent-runtime-M1.md#1121-paseo-stdio-候选验证)取证。

原有 Codex Native 用动态工具，Claude Native 用进程内 MCP server。下表只列原有 Pi 与
OpenCode 直连适配。它们仅向原生进程提供短期本地 bearer，Connection token 留在 Host。

| 原绑定 | 固定上游 | Connection 声明方式 |
| --- | --- | --- |
| Pi RPC | `@earendil-works/pi-coding-agent@0.99.0`，commit `4b060d3a98618019adb9985d517516c8e99a2bbe` | 官方 MCP extension 通过 Host-owned loopback bridge 接入，Connection token 不进入 Pi extension 配置 |
| Generic ACP/OpenCode | OpenCode `1.19.6`，commit `f4e363c8295fa90a03dddc451882fffe8fbce357`；Host ACP SDK `1.4.0`，上游 ACP SDK `0.21.0` | `session/new` 接收 HTTP MCP server，Host-owned loopback bridge 通过显式 `acp-loopback-v1` gate；Connection token 不进入原生进程 |

这些原路径仍须验证固定产物哈希、协议接缝和声明的能力，Pi 的上游限制仍适用。

## Pi RPC 0.99.0

| 项目 | 固定值与来源 |
| --- | --- |
| 上游包 | 精确依赖见 [package.json](package.json) |
| 源码 commit 与 CLI bundle | 上游 commit、文件数量和组合 SHA-256 见 [Pi release metadata](src/pi-release.json)；许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) |
| 安装闭包 | [根锁文件](../../pnpm-lock.yaml) 固定实际传递依赖，官方 `0.99.0` npm 包携带的 MCP extension 与其依赖闭包按 lock 解析 |
| 协议来源 | Pi RPC 由 [pi-rpc.ts](src/pi-rpc.ts) 适配固定上游包；本模块未提交独立生成的 Pi RPC Schema。Host wire Schema 由 `@agent-infra/contracts/runtime` 维护 |

| 能力与边界 | 验证入口 | 0.99.0 结果 |
| --- | --- | --- |
| 包身份与 CLI bundle 字节 | [pi-installation.ts](src/pi-installation.ts) 的 `verifyPiInstallation()` | 通过：版本、54 文件及组合 hash 相符；不启动原生 CLI |
| RPC 请求关联、错误隔离与 owned cleanup | [pi-rpc.test.ts](src/pi-rpc.test.ts) | 3/3 通过；原生进程由 mock 替代 |
| Session/Turn、取消、恢复与异常终态的 Driver 适配 | [pi-runtime-driver.test.ts](src/pi-runtime-driver.test.ts) | 22/22 通过；使用合成 peer 与临时 session，覆盖结构化 system 前缀、输入绑定、异常终态和恢复；不是官方 CLI |
| 官方 Pi CLI 的文本完成、原生历史恢复和模型切换 | [pi-native.test.ts](src/pi-native.test.ts) | 1/1 通过；固定官方 CLI 与离线模型 fixture 验证文本终态、原生历史恢复、同一 Session 的模型切换及不可信项目配置拒绝。旧未确认 Turn 若没有 `prompt-binding.sha256`，恢复时仍为 `unknown`；不代表真实 Relay 模型或附件兼容 |
| read/write/edit 文件策略 | [pi-policy.test.ts](src/pi-policy.test.ts) | 3/3 通过；仅验证 read/write/edit 策略判断 |
| 统一 Host/Grant/Store conformance | [runtime-driver-conformance.test.ts](src/runtime-driver-conformance.test.ts) | 46/46 通过；共享 fixture 覆盖 Pi 与其他 Driver，不代表真实模型或部署授权验收 |

本矩阵只记录固定 Pi 版本与上述测试入口的兼容性。漏洞告警由 GitHub 仓库安全功能维护；标准模板、真实模型、附件、Connection 和生产环境验收仍须按各自的验证入口执行。

## 原生工具

Linux Codex Native 使用 Worker 签配的 `container-boundary` 或经过验证的 `session-executor`。
`container-boundary` 需要单一 Session 签名才能接收业务 Grant，Agent 级签名用于就绪检查。
含受保护 Connection 凭据挂载或保留凭据树的卷需要经过验证的独立文件边界，
Host 不会在同 UID 的 `container-boundary` 中启动 Native Driver。

Claude、OpenCode 与 Pi 仅执行已经验证隔离的原生工具。依赖已停用 Shell 入口的调用须在
启动子进程前拒绝。适用能力与负向验收见
[工程 Spec §10.14](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1014-标准模板-session-sandbox-原生工具)。

Claude 本地工具只在原生完成/失败 hook 确认实际执行后记录 `sandbox-local` 事实，不保存执行前
intent。没有原生开始时间或成功耗时时，字段保持缺失；失败 hook 提供的实际 `duration_ms` 可保留。
模型、MCP、Browser 与平台结果文件发布继续使用 intent-first 屏障。发布新 Runtime 前，必须先部署
识别该标记并核对标准模板来源的 Worker/Core 以及对应读取契约；旧事实仍沿原顺序读取。

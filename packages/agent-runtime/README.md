# Agent Runtime 上游版本与兼容性

[1.0 只支持 Codex](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)。以下区分仓库中的实际路径。保留的多模板版本和兼容性测试只说明原绑定的行为。

1. 从[可信模板与镜像绑定](../model-catalog/src/projection.ts)核对 `driver`、协议、`transport` 与候选身份。
   [RuntimeHost](../../apps/agent-runtime-host/src/index.ts) 在 `driver=codex` 时仍有两条路径。
   `paseo-sdk-pod` 选择 SDK，缺省或 `native` 沿用原生 Driver。两者不能互代。
2. [`openPaseoRuntime`](src/paseo-runtime.ts) 复用 SDK 会话实现。存在 `stdioCandidate` 时按 Provider 与源码提交核实
   [固定 Skill](../../deploy/runtime/skills/README.md#paseo-固定-connection-结果包)，不从原 SDK 的启动目录补加载。
   只有实际接到[内置 Provider 与原线程](src/paseo-native-session.ts)才能判断本次请求走了哪个通道。
3. [p3 预览](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-codex-候选的通道核验)的许可只覆盖原候选。
   [正式采用](../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)核对真实新会话中的原生命令和带参 Skill 执行效果。
   SDK 也使用 `SessionRuntimeDriver`，类名、目录清单或模拟回复均无法证明采用。

## 原生命令与 Skill 的证据

[压缩处理](src/paseo-native-session.ts)区分普通 SDK 和带受控观测的候选。
[观测入口](src/paseo-session-runtime.ts)按实际候选启用。正式采用要用本次真实请求核对原线程、手动压缩、模型结果和后续回复，
不能以候选测试或自动压缩代替。

[会话 Driver](src/session-runtime-driver.ts)区分包字节校验、原生接受和实际加载。
当前 [V2 契约](../contracts/src/pilot/operation-v2.ts)的 `skillLoad.status` 只允许 `LOAD_UNPROVEN`。
[API](../../apps/platform-api/src/http/conversation-routes.ts)可按协商另给 `skillEvidence`，
[Web 详情](../../apps/web/src/features/conversation/conversation-screen-details.tsx)仍把实际加载显示为「未核实」。
即使前两项均已核实、任务成功，也未证明该次调用加载了所选版本。
[实际加载的证据要求](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#116-skill-hub版本绑定与-worker-装配)仍须满足。

## Protected Connection MCP compatibility

[Paseo stdio 候选](../../deploy/runtime/README.md#p3-paseo-stdio-候选入口)
须通过会话级 `mcpServers` 声明固定入口。OpenCode 选择内置 `opencode`，旧 SDK 自定义
`agent-infra-opencode` 的 ACP 回执仅适用于原绑定。Host 持有 `StandardMcpClient`，
每次发送前复核原授权和操作，结果不明时不重发。只有独立获准的调用才按[原始授权和回读](../../docs/prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)取证。

原有 Codex Native 用动态工具，Claude Native 用进程内 MCP server。下表只列原有 Pi 与
OpenCode 直连适配。它们仅向原生进程提供短期本地 bearer，Connection token 留在 Host。

| 原绑定 | 固定上游 | Connection 声明方式 |
| --- | --- | --- |
| Pi RPC | `@earendil-works/pi-coding-agent@0.99.0`，commit `4b060d3a98618019adb9985d517516c8e99a2bbe` | 官方 MCP extension 通过 Host-owned loopback bridge 接入，Connection token 不进入 Pi extension 配置 |
| Generic ACP/OpenCode | OpenCode `1.19.6`，commit `f4e363c8295fa90a03dddc451882fffe8fbce357`；Host ACP SDK `1.4.0`，上游 ACP SDK `0.21.0` | `session/new` 接收 HTTP MCP server，Host-owned loopback bridge 通过显式 `acp-loopback-v1` gate；Connection token 不进入原生进程 |

维护原路径时核对固定产物哈希、协议接缝和声明的能力，Pi 的上游限制仍适用。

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

本矩阵保留固定 Pi 版本的原测试记录。合成与离线结果不证明真实模型、附件、Connection 或生产可用。

## 原生工具

Linux Codex Native 的原隔离方式包括 Worker 签配的 `container-boundary`。独立 [`session-executor` 方案已停止](../../docs/adr/0041-propose-credential-free-codex-session-executor.md#状态)。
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

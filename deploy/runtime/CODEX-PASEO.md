# Codex 单账号采用与旧路径盘点

[交付范围 #5978](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978) 的 AC-1、AC-2。
正式采用沿 [#6001](https://github.com/AgoraIO-Extensions/agent-infra/issues/6001) 的受保护发布。
[预览 #5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 单独取证，旧实现退役后置。
本清单没有变更部署、选版、权限或存量会话。

## 从发布绑定查到实际进程

1. [发布入口](../ack/pilot-deploy.ts) 使用已核定的 tag、应用提交和
   `templates-amd64.images.codex.digest`。私有部署包提供生产渲染器、预检入口、模型与配置修订。
   只选 Codex。核对预检前、发布目录前两次渲染，以及 [Helm 实际输出](../ack/pilot-images.ts)。
   [读取挂载](../ack/configuration-mount.ts) 后，按 [配置源码](../ack/configuration-source-preflight.ts)
   读取 API 的 `apiInput.templates[].modelBinding` 与 Worker 的 `workloadInput.templateModelBindings`。
   两端均须唯一匹配当前 Codex 镜像摘要、`driver=codex`、`protocol=openai-responses-v1`、
   `transport=paseo-sdk-pod`。核对 Worker 拉取仓库和 API 外层模板、修订。其他摘要的历史行不能替代当前行。
   [同一编码](../ack/paseo-template.mjs) 按 driver、imageDigest、imageRepository、protocol、templateId、transport
   的顺序将两行分别编码为紧凑 UTF-8 JSON 并计算 SHA-256。省略的拉取仓库按已核定的目标镜像引用解析。
   发布前后比对 `releaseBindingSha256` 与 `workerBindingSha256`，成功时仅回传两份摘要。
   它们与单项镜像摘要、目录修订、模型投影指纹和预览候选摘要分开核实。
2. [独立预检](../ack/template-model-preflight.mjs) 先沿 [原派发校验](../ack/pilot-dispatch.ts)
   绑定目标、源码和镜像，再由 `preparePilotTemplatePreflightJob` 校验同一对绑定。
   缺失、歧义、Native 或混入预览候选时停止。保留原真实模型、容量、时效与安装校验。
   已完成首次升级后，预检或目录发布失败沿原流程回滚到上一个修订。首次升级失败仍由 Helm 原子回滚。
3. [API 目录](../../apps/platform-api/src/deployment-admissions.ts) 调用
   [标准模板就绪判断](../../packages/model-catalog/src/template-readiness.ts)。
   [Worker](../../apps/platform-worker/src/workload-runtime.ts) 按模板和镜像摘要选唯一可信行，
   将完整绑定冻结进 [V4 模型投影](../../packages/model-catalog/src/projection.ts) 及其指纹。
   [Agent 候选](../../apps/platform-worker/src/kubernetes-runtime-adapter.ts) 就绪不代表 Session 已执行。
   [会话分配](../../apps/platform-worker/src/conversation-deployment.ts) 核对部署、Agent、修订、镜像、原投影与当前信任。
   [预留](../../apps/platform-worker/src/session-reserve-adapter.ts) 还核原 profile 和投影摘要。
4. [工作负载](../../apps/platform-worker/src/session-workload-adapter.ts) 传递 Worker 签发的 Session 作用域、
   镜像摘要、工作负载绑定和实际 namespace。Host 与 [companion](../../apps/platform-worker/src/pi-pod.ts)
   使用同一镜像。容器名沿用 `pi-paseo`，Provider 为 `codex`。
   [Host](../../apps/agent-runtime-host/src/index.ts) 校验原作用域与镜像后进入
   [openPaseoRuntime](../../packages/agent-runtime/src/paseo-runtime.ts)，经
   [私有 socket](../../packages/agent-runtime/src/paseo-transport.ts) 核对 Paseo 0.17.4 及唯一启用的内置 Codex。
   [专用 daemon](paseo/daemon.mjs) 沿原会话调度内置 app-server。正式路径不挂 p3 的 MCP 通道，
   不采用预览包、预览身份或该预览的进程归属例外。仅凭 Driver 名、Pod Ready 或 SDK 字样均不能签收。

## 直接调用和保留范围

在对应提交用 `git grep -n 'CodexRuntimeDriver\.open('`、`git grep -n 'openWithBridge'`、
`git grep -n 'assembleRuntimeHost'` 和 `git grep -n 'AGENT_INFRA_RUNTIME_TRANSPORT'` 复核。
下表按入口分组。直接调用数量按本次实施基线统计。

| 入口 | 可达条件、消费者和处置 |
| --- | --- |
| [RuntimeHost 主入口](../../apps/agent-runtime-host/src/index.ts)（1 处） | [启动脚本](../../apps/agent-runtime-host/start-runtime-host.sh) → 主进程 → `assembleRuntimeHost` → `openNativeDriver` → `CodexRuntimeDriver.open`。仅 Codex 且无 SDK 绑定，旧配置省略 transport 或显式 native。Linux 要求原隔离准入，Darwin 保留原本地条件。带 SDK 作用域时拒绝掉回 Native。 |
| 间接入口 | 上述 Agent 候选、业务 Session、预留、保留摘要的预检，以及部署直接装配的旧 Host 和 [镜像探针](../../tests/runtime-image-probe.mjs) 最终使用相同主入口。命令、Skill、恢复、停止经原 Host 和既有 Driver 操作，不另行选路。新采用不能以旧探针结果代替。 |
| [Host 测试目录](../../apps/agent-runtime-host/src/) | `codex-boundary-fresh-bootstrap.test.ts` 和 `index.test.ts` 各 1 处直调。另有 `connection-consumer-profile.test.ts`、`connection-install-receiver.test.ts`、Worker 的 `conversation-deployment.test.ts` 及 Host 装配测试间接调用或替换边界。保留到对应消费者或合同退出。 |
| [Runtime 测试目录](../../packages/agent-runtime/src/) | `codex-runtime-driver.test.ts` 12 处、`codex-isolation.native.test.ts` 2 处、`codex-native-recovery.test.ts` 2 处直调。另有 [文本读取镜像探针](../../tests/codex-workspace-read.native.mjs) 1 处。合计 20 处含主入口。保留失败和负向样本。 |
| 内部桥与类型引用 | [旧 Driver](../../packages/agent-runtime/src/codex-runtime-driver.ts) 调用 `openWithBridge` 和 [CodexAppServerBridge](../../packages/agent-runtime/src/codex-app-server-bridge.ts)。原生命令、Skill 发现、压缩、Driver 一致性、Standard MCP、API 元数据以及 `tests/support/p3-ordinary-host.mjs` 的替身可从测试子类或辅助函数进入内部桥。它们不另计为 `open`。安装描述与 PostgreSQL 元数据辅助代码还引用类型。 |
| 独立执行组件 | Native 的 `codexSessionExecutor` 由 Worker、[独立预留](../../apps/platform-worker/src/session-reserve-executor-adapter.ts) 和旧模板预检消费。[init/run](../../apps/agent-runtime-host/src/session-executor-runner.ts) 启动执行端，Host 经原 epoch 绑定接入。保留控制、排空、实例身份及 [验收命令](../ack/session-executor-acceptance.mjs)。SDK companion 与此组件分开。 |
| 共享和退出 | 保留模型代理、授权及持久发送屏障、原操作恢复、事件 ACK、StandardMcpClient、沙箱、工作区和官方二进制。待替代、回退、存量与 #5810 退役依赖核实后，再退出无调用者的自有直连启动、`thread/start.dynamicTools` 适配、专用配置、镜像层与测试。内置 Provider 仍使用 app-server。 |

### 旧恢复和在途操作

- 上线负责人按目标安装与发布修订核对当前、保留、回退摘要及 [恢复容量](../ack/session-compute-recovery.ts)。
  对照 Platform DB 的会话、Sandbox、generation、fence、工作负载修订、原模型投影、PVC 和未结束 Execution。
  用 Worker 原控制来源与 Host Session 引用核对实际 Pod UID、镜像、传输和原线程。预留、冷会话和排空中的实例也要逐一核对。
  没有现场数据时数量未知。不同版本不能凭当前目录重建旧绑定，同一摘要不能重解释成另一条路。
- 按原操作号、请求摘要和事件游标核对已受理、在途、已停止、已完成和未知事实。
  读取旧 [Driver 状态和归档](README.md#部署输入) 或原 SDK 的 `codex-paseo-driver` 记录，保留原卷与未决占用。
  撤权后阻止新发送，停止和查询按原权限办理。原绑定缺失、终态冲突、发送或确认丢失时保持未知，只查原操作。
  回退由原发布岗显式选择兼容镜像和配置，验证原目录、旧会话和新会话。禁止复制历史到新路径或重试原副作用。
- [#4374](https://github.com/AgoraIO-Extensions/agent-infra/issues/4374) 不再计划。
  以后如启用独立 executor，由部署方固定目标和版本，Runtime 负责人提供原执行端证据，独立验收方核对
  [#3054](https://github.com/AgoraIO-Extensions/agent-infra/issues/3054) 的独立隔离与网络、
  [#4243](https://github.com/AgoraIO-Extensions/agent-infra/issues/4243) 的 Stop 排空和
  [#4274](https://github.com/AgoraIO-Extensions/agent-infra/issues/4274) 的同 fence 重建与 epoch。
  [#4381](https://github.com/AgoraIO-Extensions/agent-infra/issues/4381) 仅作历史关联。此处未核实同会话进程隔离。
- [CI](../../.github/workflows/ci.yml) 保留 Native 命令和恢复验证。
  [恢复归档器](../../.github/scripts/codex-recovery-evidence.mjs) 区分 close、crash，核对关闭前后、重开前和首次读取，
  绑定源码、镜像、二进制、run 与 attempt。原 `codex-native-recovery-<sha>-<run>-<attempt>/recovery.json`
  及失败事实保留。[#5600](https://github.com/AgoraIO-Extensions/agent-infra/issues/5600) 已停止，AC-2 归因仍未知。
  SDK 原操作回读独立验证。退役时迁移共同恢复断言，原生专属探针随最后一个消费者退出。

## 原生效果的判定

[隔离用例](../../tests/paseo-codex-pilot.test.mjs) 通过 SDK 客户端、真实模型代理和
[内置客户端的观察器](paseo/stdio/codex-compaction.mts) 驱动本地边界替身。
观察同一 Session 与原 thread 的手动压缩 ACK、Turn、`contextCompaction`、同次模型操作终态、
`native.compact` 事件和下一轮回复。自动压缩、错 Turn、缺完成事件不能记作成功。
重复读取、重启和同号重交沿原记录返回。独立 `/goal` 仍拒绝。

正式 Codex 只接受原镜像配置启用且经 [Host 安装检查](../../apps/agent-runtime-host/src/installed-skill.ts)
的 [workspace-summary](skills/workspace-summary/SKILL.md)。核对只读包、版本、唯一目录条目、原生结构化选择和新参数。
原生接受与当前模型请求分别查证。预览的 `connection-result` 不能代替它。

- 固定 Codex 0.153.0 没有可信的本轮 Skill 注入来源。原生 ACK、模型文本、历史中的相同字节和工具成功
  均不能证明实际加载。维持 `LOAD_UNPROVEN`，详见 [PRD §11.3](../../docs/prd/PRD-agent-platform-M1.md#113-原生命令与已安装-skill)。
  只有发行物能区分本 Turn 注入与历史内容时，才可在原模型传输核实资源摘要及同次 model attempt 的完整发送与响应。
- 用户显式选择本次要总结的一个相对路径。原生受理且模型请求匹配同一 thread 和 Turn 后，
  [Driver](../../packages/agent-runtime/src/paseo-codex-workspace.ts) 以原业务授权调用一次
  [workspace.read_text_file](../../packages/agent-runtime/src/codex-workspace-read-tool.ts)。
  工具操作通过 `parentOperationRef` 关联本次模型操作。先持久记录意图，等 Worker 确认原游标并复核原主体、Agent、
  会话和包，再从当前工作区读取普通 UTF-8 文件的前 4096 字节。拒绝越界、链接和目录，不从参数推导授权。
  读取后再次核验，等终态确认，再把结果作为不受信任的数据交给同一次模型请求。
  保留 `tool_choice=none`，不让模型另选路径或启动 Shell。该调用由 Driver 执行，不依赖上游注册动态工具。
  工具事实只存标识、阶段和时间。刷新时回读原工具事实与原回复，不重新打开文件。失权或确认丢失时禁止继续送模。
- [单账号发布](../ack/pilot-deploy.ts) 从获准发布的源提交读取固定包和构建清单，核对文件及库存摘要。
  通过模板采用检查后，API 和 Worker 的只读挂载应含同一份 `codex-workspace-summary.json`。
  [两端各自核对](../../packages/model-catalog/src/codex-workspace-summary.ts)原部署依据。相同的包可用于不同发布批次。
  只有新建的获准 Web 会话能在[原分配事务](../../packages/platform-store/src/codex-workspace-summary.ts)
  中把发布记录与主体、Agent、会话、沙箱和代次绑定。旧会话不补写。具名预览仍沿用原判据。
- [Worker](../../apps/platform-worker/src/conversation-runtime.ts) 在协商与收件时复核原引用和实际运行绑定。
  [Store](../../packages/platform-store/src/conversation-events.ts) 独立核对原发布、分配、授权、执行、目录、版本和参数摘要，
  提交游标后才允许确认。[执行详情](../../packages/platform-store/src/conversation-query.ts) 分别核对安装字节与原生受理。
  两项回执须关联同一操作和尝试，使用不同事件键与游标。缺依据时保留未核实，按原权限读取原回复和工具状态。
  真实发布批次、挂载、模型、Web 效果与回退仍需独立现场验收。

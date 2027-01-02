# 架构决策索引

按主题和完整路径引用。两个目录有重号，例如 0014 同时记录模型切换和文件桥接。
编号相同不表示修订，后文的承接关系只在所述范围内有效。
ADR 解释取舍，产品、六类工程边界和交付流程见[文档依据](../../AGENTS.md#source-of-truth)。
设计合入、代码实现、环境启用和现场验收分别核实。

## 平台与产品边界

| 决策记录 | 适用范围与后续变化 |
| --- | --- |
| [0001 平台服务与工作负载平面](0001-separate-platform-services-from-kubernetes-workload-plane.md) | Worker 调谐，运维观测的受限只读例外见 0043。 |
| [0002 平台密文存储](0002-store-platform-secrets-as-application-ciphertext.md) | 平台 Secret 的密钥分工。外部账号凭据由 Connection 单独管理。 |
| [0003 Zod 与标准契约产物](0003-zod-authored-wire-contracts.md) | 从 [Schema 源码](../../packages/contracts/src/)生成[发布产物](../../packages/contracts/artifacts/)，原 delegated 接口说明已过时。 |
| [0010 Workload 就绪授权](0010-separate-workload-readiness-authorization.md) | 无业务会话的只读探测，不能用于投递、安装或模型调用。 |
| [0012 缺失 Workload 的 Secret 恢复](0012-reconstruct-secret-materializations-for-missing-workloads.md) | 新实例需重新验证物化，旧 UID 不能复用。 |
| [0013 单 Agent 模板发布](0013-isolate-standard-template-release-authority.md) | 与 Owner 配置分权。目录自动发布另见 0052、0072。 |
| [0019 Skill Hub 装配](../architecture/ADR-0019-magic-aligned-skill-hub.md) | 区分 Hub 绑定、镜像固定包和会话读取的 Agent 自有文件。 |
| [0026 Builder](../architecture/ADR-0026-builder-is-an-ordinary-agent.md) | 沿用普通 Agent、Connection 和仓库 CI。 |
| [0027 多服务自定义 Agent](../architecture/ADR-0027-multi-service-standard-resource-description.md) | 一个自有入口版本的资源边界，不能拆成多个授权主体。 |
| [0037 只读源码与环境快照](0037-content-addressed-workspace-snapshots.md) | [M1.1 范围](../prd/PRD-agent-platform-M1.md#58-工作区快照m11)，与 0060 的可恢复会话数据分开。 |
| [0042 自定义 Agent 路径路由](0042-selected-custom-agent-path-routes.md) | 同一域名下的路径共享浏览器 origin。 |
| [0043 运维观测的集群读取](0043-bounded-operations-cluster-reads.md) | 补充 0001。显式授权的只读例外不扩大写权。 |
| [0045 应用凭证一次性交付](0045-one-time-https-application-credential-delivery.md) | 凭证管理与材料接收权分开，交付不明不重送。 |

## 会话执行与存储

[会话归属与回收](../prd/PRD-agent-platform-M1.md#3-agent-运行方式) · [运行时契约](../../packages/contracts/src/runtime/) · [模板与上游版本](../../packages/agent-runtime/README.md)

| 决策记录 | 适用范围与后续变化 |
| --- | --- |
| [0004 执行模型选择](0004-bind-execution-model-selection-to-runtime-submit.md) | V2 引入按 Execution 固定的选择，标准模板后续交付见 0016。 |
| [0007 Codex 模型错误脱敏](0007-sanitize-codex-model-errors-before-native-storage.md) | 保留落盘前防护。凭据和模型清单按 0016、0030。 |
| [0008 Codex 进程与文件隔离](0008-isolate-codex-native-processes-per-conversation.md) | 早期修复，跨模板隔离范围由 0017 承接。 |
| [0009 模型协议与配置版本](0009-bind-model-profiles-to-runtime-configuration.md) | 保留协议绑定，静态 Key 交付已由 0016 取代。 |
| [0010 文件数据面](0010-authenticated-file-data-plane.md) | 对象级授权。桥接与业务文件分别见 0014 文件桥接、0032。 |
| [0011 Codex 执行屏障](0011-require-codex-native-operation-barrier.md) | 0031（Sandbox 原生工具）收窄适用范围。旧 vendor 交付路径已停用。 |
| [0013 Worker 资源交接](../architecture/ADR-0013-session-sandbox-worker-adapter.md) | 原 PVC 形态的资源绑定，不能推及所有存储形态。 |
| [0014 Codex 切换模型时的压缩](0014-use-current-selection-for-codex-switch-compaction.md) | 保留本次有效选择。旧补丁方案已被官方发行物规则取代。 |
| [0014 RuntimeHost 文件桥接](../architecture/ADR-0014-runtime-execution-file-bridge.md) | 标准模板附件、媒体与结果发布由 0032 修订。 |
| [0016 按执行绑定 Relay Key](0016-bind-relay-key-to-execution.md) | 固定付费主体和 Key 版本。模型候选与保存校验见 0030。 |
| [0017 会话独占 Sandbox](0017-session-owned-sandbox-isolation.md) | 取代共享运行实例。工作区形态见 0060。 |
| [0020 集群内 Runtime HTTP](0020-use-in-cluster-plaintext-runtime-transport.md) | 只对原业务、控制和就绪通道适用。安装通道单独核 TLS。 |
| [0021 浏览器执行记录](../architecture/ADR-0021-browser-action-record-binding.md) | 按执行与代次绑定，未知结果沿原操作核对。 |
| [0023 空闲会话升级](0023-upgrade-idle-session-sandboxes.md) | 按 0028 的 Runtime 修订判断，保留原工作区。 |
| [0024 投递发现过滤](0024-dispatch-readiness-filtered-discovery.md) | 发现仅筛选候选，事务认领时复核授权和就绪。 |
| [0024 空闲计算回收](0024-idle-session-sandbox-reclaim.md) | 保留会话和持久数据，与升级、停止、销毁区分。 |
| [0026 思考过程展示](0026-show-model-reasoning-as-conversation-content.md) | 模型条目按 0030，企微展示由 0057 修订。 |
| [0028 Runtime 与配置修订](0028-separate-runtime-revision-from-configuration-revision.md) | 仅改变渠道等非运行输入时继承 Runtime 修订。 |
| [0029 受理不明导致会话不可用](0029-reject-turns-on-acceptance-unknown-native-session.md) | 新提交被明确拒绝与原执行仍未知可以并存。 |
| [0030 Relay 模型与档位](0030-source-standard-template-models-from-relay.md) | 默认 Key 发现候选，保存时做真实校验。 |
| [0031 Sandbox 原生工具](0031-enable-native-tools-inside-session-sandbox.md) | 收窄 0011。平台中介调用保留持久意图和授权屏障。 |
| [0032 业务附件、结果文件与企微媒体](0032-sandbox-file-exchange-and-wecom-media.md) | 修订 0014 文件桥接。执行期 Skill 文本输入另计。 |
| [0033 忙时消息、排序与进度](0033-in-flight-messages-wecom-ordering-and-streaming-progress.md) | 保留 Web 和等待顺序，企微差异见 0057。 |
| [0034 未提交与未知结果](0034-not-submitted-turns-and-wall-clock-recovery-budget.md) | 可证未提交才允许有界重提，未知结果只核实。 |
| [0035 Codex 容器边界](0035-codex-container-boundary-mode.md) | 专属 Pod 模式，须区分 SDK 和独立 executor。实际准入看[工程 Spec §11.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)。 |
| [0036 预留实例](0036-bounded-session-sandbox-reserves.md) | 固定最终身份，一次领取。预算只约束未领取实例。 |
| [0038 预留实例的凭据边界](0038-no-owner-secret-in-session-reserves.md) | 不预置 Owner Secret，不扩展到自定义 Agent。 |
| [0039 原生命令与 Goal](0039-native-command-discovery-and-goal-lifecycle.md) | Goal 生命周期已推迟，原会话压缩单独验收。 |
| [0041 Codex 独立 executor](0041-propose-credential-free-codex-session-executor.md) | 专项已停止，M1 不启用。保留原绑定与恢复约束。 |
| [0046 executor 实例 epoch](0046-instance-scoped-executor-epoch-pins.md) | 0041 的实例级保护，不构成启用许可。 |
| [0049 NetworkPolicy 执行证据](0049-run-agent-workloads-where-networkpolicy-is-enforced.md) | 原 Native 门禁与 SDK 能力探针分开，ACS 见 0058。 |
| [0056 Paseo SDK 与会话 Sandbox](0056-lightweight-paseo-sdk-magic-sandbox-m1.md) | [1.0 只保障 Codex](../prd/PRD-agent-platform-M1.md#4-标准模板)。预览、正式采用和原路径退役分开。 |
| [0057 消息渠道行为](0057-hermes-aligned-message-channels.md) | 修订 0033、0026 的企微行为，保留固定版本的对照样本。 |
| [0058 Codex SDK 的 ACS 选择](0058-add-explicit-acs-placement-for-codex.md) | 显式部署选择，不自动迁移已有实例。 |
| [0060 会话工作区检查点](0060-checkpoint-session-workspaces.md) | Pi 试验独立于 1.0。存量卷、轮末检查点与 0037 的只读输入用途不同。 |

## Connection 身份与授权

[平台按需关联与用户授权](../prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth) · [Connection 的独立授权](../prd/PRD-connection-M1.md#6-principalconsumer-与授权) · [受保护消费边界](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#135-platform-外部-connection-consumer-配置契约)

| 决策记录 | 适用范围与后续变化 |
| --- | --- |
| [0005 账号级权威](0005-use-one-account-backed-connection-authority.md) | 独立权威保留。Platform 代签与代理调用已由 Direct MCP 取代。 |
| [0006 独立 Connection Web](0006-deploy-connection-web-independently.md) | 独立管理入口，服务源码在独立仓库。 |
| [0018 标准 MCP 与独立 token](0018-use-standard-mcp-with-agent-scoped-tokens.md) | 按主体和安装隔离。专用 Consumer 的启用时机见 0040。 |
| [0019 受保护的直连客户端](0019-run-standard-mcp-in-protected-runtime-driver.md) | Host 内消费，内存保护见 0051。声明点按实际 Driver 区分。 |
| [0020 安装材料交付](0020-protect-connection-installation-delivery.md) | 受保护文件交付与实际授权分别确认。 |
| [0022 OAuth 凭据领取](0022-acquire-oauth-tokens-in-protected-runtime.md) | 受保护 Runtime 换码。会话级安装投递见 0054。 |
| [0025 ACP 与 Pi 原生桥接](0025-propose-runtime-host-acp-protected-mcp-bridge.md) | 按增补识别原 loopback 绑定，不能代替 0056 的候选。 |
| [0031 部署 profile 环境投影](0031-project-approved-connection-profile-env-projection.md) | 只传完整非敏感快照，不提供授权。 |
| [0040 按需关联 Consumer](0040-auto-register-connection-agents-for-oauth.md) | 按需启用取代创建时一律登记。关联、用户安装和 Grant 分开。 |
| [0047 手工安装首次主体绑定](0047-m1-connection-principal-first-binding-exception.md) | 限时例外，以[工程 Spec §13.5.1](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1351-字段与配置来源)的批准、补偿和失效条件为限。 |
| [0048 动态工具声明](0048-declare-dynamic-connection-tools-at-thread-start.md) | 会话开始时固定工具集合，后续调用重新核实授权。 |
| [0051 标准 MCP 的内存保护](0051-accept-non-dumpable-credential-holder-for-standard-mcp.md) | 补充 0019（受保护的直连客户端）的 Linux 条件，SDK 和 Native 会话证明分开。 |
| [0054 原执行结束后的授权](0054-session-scoped-connection-authorization-after-execution.md) | 安装命令与业务执行解耦，不恢复或延长旧 Turn。 |

## 开发与交付

| 决策记录 | 适用范围与后续变化 |
| --- | --- |
| [0018 本地 E2E Harness](../architecture/ADR-0018-local-e2e-harness.md) | 固定环境与来源原则。命令以[本地手册](../../deploy/local/E2E-HARNESS.md)为准。 |
| [0059 仓库角色与 Hook](0059-repository-codex-agents-guarded-by-hooks.md) | 角色与派单已退役。保留[工程检查](../agents/development-harness.md#codex-hooks)。 |
| [0062 等待条件](0062-blockers-declare-a-wait-condition.md) | 原巡检已退役。人工事项另见 0064 与[现行范围](../../AGENTS.md#何时停下来问人)。 |
| [0063 现场 AC 与关闭](0063-field-acceptance-does-not-block-closing.md) | 关闭规则保留。调度和到期处理见[工作流 §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。 |
| [0064 人工事项与期限](0064-human-asks-are-written-for-the-user.md) | 保留表达与答复条件，派工与接续由 Orca 处理。 |

## 部署沿革

先看[部署目标与授权](../architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)。本组记录原部署链和相关组件的来历，不用作试点上线步骤。

| 决策记录 | 适用范围与后续变化 |
| --- | --- |
| [0044 Helm 原生部署单元](0044-helm-native-agent-infra-deployment-unit.md) | 历史环境切换方案。旧域名、迁移窗口与保留期不用于试点。 |
| [0052 模板发布的服务身份](0052-automate-template-publication-with-purpose-bound-service-authority.md) | 保留按用途授权和逐目标状态，发布时序见 0072。 |
| [0055 集群内生产执行器](0055-deploy-production-from-an-in-cluster-runner.md) | 原生产链。仓库分工曾由 0061 修订。 |
| [0061 部署逻辑迁移](0061-keep-deploy-logic-in-this-repository.md) | 整批迁移已取消，保留合入部分。试点沿用私有 chart。 |
| [0065 执行器、派单与计划输入](0065-deploy-pins-the-app-executor-and-plan-inputs.md) | 决定 1 已由 0069 修订。保留输入固定与离线检查分工。 |
| [0066 单次依赖重试](0066-retry-a-production-measurement-once-after-a-model-dependency-failure.md) | 已由 0068 取代。 |
| [0067 旧预检切换](0067-drop-the-per-version-preflight-cutover-declaration.md) | 取消逐版声明，历史未知的处理与执行器来源分别见 0068、0069。 |
| [0068 生产模板测量上限](0068-measure-production-templates-at-least-once.md) | 仅限原生产测量，不能据此重放 p3 或业务请求。 |
| [0069 执行器与 App 模块](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) | 修订 0065 的执行器来源。编排、渲染与输入提交分别核实。 |
| [0070 预检 Pod 布局](0070-preflight-layout-readback-compares-a-whitelist.md) | 按安全与容量字段核对，节点与放置另验。 |
| [0071 具名卷回收](0071-move-agent-volume-reclamation-to-a-maintenance-workflow.md) | 历史退场命令已删除，卷维护使用独立工作流。 |
| [0072 自动发布模板](0072-deploy-completes-one-template-publication-per-run.md) | 取代 0052 的逐版管理员批准和切换前准备。 |
| [0073 Worker 网络等价性](0073-prove-worker-network-equivalence.md) | 自动比对不能证明节点实际执行策略。 |

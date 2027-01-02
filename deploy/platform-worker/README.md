# Platform Worker 部署模块

标准模板私有镜像通过 `workloadInput.registry.standardTemplates` 准入，配置契约见
[私有标准模板 Registry](../platform-api/README.md#私有标准模板-registry)。

正式 CLI 通过 `PLATFORM_WORKER_DEPLOYMENT_MODULE` 同时启动 Workload 与 Conversation
循环。[deployment-entry.ts](../../apps/platform-worker/src/deployment-entry.ts) 装配两个现有工厂及可选的 WeCom 渠道实例，共享一次经过
验证的 Kubernetes、Registry、模型目录、keyring、Runtime readiness 与路由配置。
每个进程生成独立的数据库 lease owner；Runtime 服务身份仍使用部署提供的稳定 Worker ID。
配置模块可选导出 `modelDirectory`，由 `createPlatformRuntimeModelDirectoryGatewayV1`
装配 API→Worker 的 ACP model-directory 内部入口（默认端口 3005）。Worker 默认读取
Store 当前 Workload 状态并复用 Conversation 的生产 resolver 选择已验证的 RuntimeHost
路由；部署可提供已验证的 `resolveRuntimeHost` 覆盖该默认行为。Grant signer 可省略，Worker
会使用同一份 `signing` 私钥创建 Worker-owned 的短时 signer。请求不能选择 URL、Session 或 Grant。
入口使用同一 `serviceToken`，失败和绑定漂移均 fail closed；部署需要把端口作为 Worker 内部
Service/NetworkPolicy 输入暴露给 Platform API，不能暴露给浏览器或 Agent。启用 native metadata
时，两个入口共享同一个 Worker internal HTTP listener；显式配置的 port/hostname 必须一致，
否则启动失败。
Helm 的 `platformWorker.wecomEnabled=true` 还会在同一进程启动 WeCom 连接调谐和回复
派发。未提供受信 WeCom 配置时启动失败；关闭该开关时不受理 WeCom Runtime 授权。
WeCom 配置必须提供正安全整数 `wecom.maximumWaitingTasksPerAgent`，与 API 部署的
`apiInput.taskAdmissionPolicy.maximumWaitingTasksPerAgent` 使用同一容量值；缺失或无效时
WeCom 启动失败。渠道与 API 共用 Agent 的持久等待计数，满载时不受理或打断原执行。
启用该开关须使用 `workloadTopology.enabled=false` 的正式 Worker 部署；受控 topology
模式不运行渠道，组合启用会拒绝渲染。

Native metadata 的正式 `configuration.mjs` 可导出 `nativeMetadataGateway`。默认会使用
`PLATFORM_DATABASE_URL` 通过 Platform Store 查询原 Execution scope 并装配
`binding.resolve({ request, signal })`；只有需要替换 Store 读取时才显式提供该 binding。

Helm 的 `platformWorker.nativeMetadataGateway.enabled` 默认开启时，Worker 入口会从
固定环境变量装配网关端口，并把 `http://platform-worker-native-metadata`、当前 namespace、
Worker Pod selector 和网关端口写入默认 Session Sandbox egress。`configuration.mjs` 显式导出
`nativeMetadataGateway` 或显式提供 workload policy 字段时优先使用部署模块输入；显式关闭开关
不会注入这些默认值。
当没有显式 `transport` 或 `runtimeTarget` 且存在 `PLATFORM_DATABASE_URL` 时，Worker 会读取
当前 Conversation/Execution、Workload 与 Session Sandbox receipt，并复用生产
Conversation resolver：Agent-level 走 verified control Service，Session Sandbox 只使用当前
allocation 的已验证 Service、namespace、generation、resource fence 和 Sandbox token。缺少
数据库、Store scope、就绪 receipt、Service/Pod/readiness 或任一 binding/auth revision 漂移时
保持 unavailable。部署仍可通过显式 `transport` 或 `runtimeTarget` 覆盖该默认目标；显式 override
优先且不会重复装配默认 query。
`proofIssuer` 可以省略：deployment entry 会用同一份 `signing.privateKey`、`issuer`、
`workerId` 和 `keyId` 创建 Worker-only proof issuer；也可以在密钥轮换期间显式提供已
验证的 issuer/key 组合。`platformApiCurrent` 可提供固定 `{ baseUrl, serviceToken }`，由
Worker 自动创建 Platform API current-confirmation client。请求本身不能选择 Runtime/API
URL、token、Host Session 或主体；任一 binding、transport、current 或 proof 依赖缺失时
网关保持 unavailable。Worker 停止 internal listener 时会一并关闭默认 Store query client。

未显式提供 `current` 或 `platformApiCurrent` 时，部署入口读取
`PLATFORM_WORKER_NATIVE_METADATA_PLATFORM_API_ORIGIN`，使用同一部署 service token 装配
current-confirmation client。Helm 为 in-cluster API 推导本 release 的 API Service；external API
由部署方提供 `platformWorker.nativeMetadataGateway.platformApiOrigin`，本地入口自动绑定到
当前 Compose API 容器。Chart 的 API 保持单副本并使用 `Recreate` 更新，避免滚动期间确认请求
落到未承载原 Request 的另一实例；升级会短暂中断 API。关闭网关时不装配此默认 client；
显式配置继续优先。

Session Sandbox 的空闲计算回收属于同一 Worker 的会话生命周期策略。部署配置模块的
`workloadInput.idleSandboxReclaimAfterMs` 可以配置空闲阈值，设为 `null` 可关闭，未配置时默认
30 分钟；只有没有 `active`、`waiting` 或 `unknown` 执行的 Sandbox 才会停止计算资源，PVC 和会话映射保留，
下一条消息会重新准备原 Sandbox。该策略与已验证 Workload 升级分开，
不会改变 policy 或 Workload revision。

Workload 调谐还可以分别配置 `workloadInput.maximumApplyAttempts` 和
`workloadInput.maximumObserveAttempts`。前者覆盖资源申请、镜像拉取和 PVC 等待的重试预算；
后者覆盖资源已创建后的健康检查与 signed readiness 观察预算。未设置时两者均沿用
`maximumAttempts`；预算耗尽分别进入现有创建清理或健康检查失败路径，
不会把确定性 readiness 错误继续当作慢镜像拉取等待。

配置模块也可选导出 `savedKeyCandidates`，由部署实现
`createWorkerSavedKeyCandidatesApp` 的 `reader`；该 reader 在 Worker-only keyring
边界内短暂解密当前 Agent 默认 Key，只返回候选 metadata。API 通过固定
`serviceToken` 调用 `/internal/worker/v1/saved-key-candidates`；Key 明文和 ciphertext
不得进入响应、日志或浏览器。未提供该部署 seam 时，saved-Key read 保持 unavailable。

部署也可以导出 `savedKeyCandidatesPolicy`，由 Worker 生产入口组装
`PostgresAgentDefaultRelayKeyStoreV1`、`PostgresRelayKeyVersionStoreV1`、Worker keyring、
当前模板/image binding 和 model catalog。Policy 必须提供 catalog revision、approved billing validation
和 Relay 路由。路由支持旧的固定 `relayEndpointId` / `relayBaseUrl`，或部署批准的
`relayEndpoints: [{ endpointId, baseUrl, protocol }]` 列表（ID 唯一），两种格式不能混用。
路由必须与 Model Catalog 精确匹配，模板仍按 digest 与 Driver 协议筛选。
请求会重新检查 Owner、禁用状态、配置修订和 Key version。`savedKeyCandidates` 仍可作为受控部署 override。
新 Web、企微与个人 API 任务要使用个人手动 Key 时，Worker 部署模块须另提供受信 Relay Adapter 的
`confirmPersonalRelayKeyUsage`。Web、个人 API 和签名企微回调经同一内部网关的
`confirm-personal-key` 操作提交主体、授权修订、Key ID 和版本，企微长连接 Worker 调用同一确认逻辑。
Worker 对照当前指针读取并短暂解密精确绑定，响应只含确认结果。配置缺失、拒绝或超时会拒绝新任务。

Native metadata 的 Worker 网关还提供固定的当前确认入口
`/internal/platform-worker/v1/native-metadata/current`。Runtime Host 使用固定 Worker origin；
Session Sandbox 使用由当前 Store allocation、固定 Worker namespace 和
`sessionSandboxServiceTokenV1` 派生的 Sandbox token，未绑定 Sandbox 的 Agent-level Execution
才使用部署 service token。Worker 先按 body 的 Conversation/Execution scope 重新解析权威 binding，
再校验对应 credential；调用方不能提交 URL、namespace、token、主体或 Host scope。缺少当前确认配置、
关联失效、Sandbox allocation 非 ready/running 或 Worker 不可达时，读取保持 unavailable。

Session Sandbox 也使用同一固定 Worker origin，但其 token 由 Worker 按
`sessionSandboxServiceTokenV1` 为每个 Sandbox 派生，并通过该 Sandbox 自己的 Secret
以 `AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN` 注入 Runtime；部署级
service token 永不写入 Sandbox。Session 的 `nativeMetadataWorkerEgress` 只能使用部署批准的
namespace/pod-label selector 与单一 TCP port，缺失策略保持 NetworkPolicy deny-all，IP/CIDR
目标会在资源写入前拒绝。

## 已保存模型投影的 Catalog 兼容变化

Worker 在候选激活与 V4 已保存配置重新校验时，仍要求目录 revision 匹配、未过期且端点可用。
按 [ADR-0030](../../docs/adr/0030-source-standard-template-models-from-relay.md)，以下规则同时适用
V1/V4 投影的 Catalog 重新校验；不修改原投影、fingerprint、模型选择或 Key 绑定。

| Catalog 变化 | 已保存投影的处理 |
| --- | --- |
| 旧部署的 `allowedModels` 变化 | 沿用已保存投影，由 Relay 执行模型访问控制 |
| `capabilities.reasoningLevels` 变化 | 沿用已保存组合，不按目录档位重新裁剪 |
| 端点移除/不可用、目录 revision 变化或过期 | 拒绝重新校验 |
| endpoint 身份、URL/origin、协议、认证、安全策略或其余能力字段变化 | 仍按精确绑定拒绝，须重新验证配置 |

兼容变化不会给新模型或新档位增加保存资格，也不会重放已终态或未知执行。新增组合与默认 Key
替换仍走[保存时真实验证](../platform-api/README.md#标准模板的模型与推理档位)。V1 历史投影可读
及重新校验不代表允许旧静态 Key 配置接纳新业务执行，迁移边界仍按工程 Spec §10.7。

## Session Runtime Driver

Session Sandbox 的 Driver 来自部署已信任的标准模板绑定，不能由用户请求选择。
Codex 使用 `openai-responses-v1`；Claude、OpenCode（`acp`）与 Pi 使用
`anthropic-messages-v1`。Worker 核对 Driver 与无凭证 V4 模型配置的协议，再将配置和派生的
传输 Token 写入该 Session 自己的 Secret；未知 Driver、协议错配或模板信任撤销时拒绝创建。

[绑定](../../packages/model-catalog/src/projection.ts)同时约束镜像、协议和 `transport`。
Codex 的 `driver` 和 `openai-responses-v1` 在不同通道中相同。核对 `paseo-sdk-pod` 绑定及
[Host 实际打开的会话](../../packages/agent-runtime/README.md)，再按[1.0 范围](../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)验证。
兼容其他 Driver 不要求为本次发布运行它们。

## Skill 物化的 Agent Version

配置模块可选导出 `skillMaterialization`，装配 Store 与对象存储支撑的 Skill 物化。其中
`agentVersion` 必须与 Platform API 的 `apiInput.agentVersion` 取同一个值，取值规则与 Helm、
本地注入方式见 [API 部署说明](../platform-api/README.md#skill-绑定的-agent-version)。未导出或配置
不完整时 Skill 物化不可用，普通 Workload 照常启动。

## 集群注入的 Pod 标签

集群向运行中 Pod 注入地域标签时，可在
`workloadInput.policy.allowedPodTopologyLabelValues` 登记精确获准值列表；键仅限
`topology.kubernetes.io/region` 和 `topology.kubernetes.io/zone`。默认不接受额外标签。
此配置只允许运行中 Pod 携带这些标签，不改变模板、Agent 身份、revision 或 Pod spec 校验。

## Agent 级 Workload placement

Agent 级 Pod 的部署权威调度位置只来自 chart：ACK chart 的 `agentWorkloadScheduling` values
（`enabled`、`architecture`、`legacyUnplaced`）渲染为 Worker env
`AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT`，Worker 把它装配为 `policy.agentWorkloadPlacement`。规则见
[工程 Spec §10.1“运行形态与调度”](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)。
未开启时保持原行为：模板和 Pod 不带调度字段。

```yaml
agentWorkloadScheduling:
  enabled: true
  architecture: amd64                    # 或 arm64，与 release 镜像架构一致
  legacyUnplaced: retain-until-lifecycle # 迁移完成后改为 reject
```

- 配置模块自己设置 `policy.agentWorkloadPlacement`、env 不是合法 JSON、多余键、未知架构或
  RuntimeClass，都让 Worker 以 `WORKER_AGENT_WORKLOAD_PLACEMENT_INVALID` 或
  `WORKER_KUBERNETES_CONFIGURATION_INVALID` 在打开数据库前退出。这样部署预检读到的渲染值就是
  Worker 实际注入的值。
- Worker 把 `nodeSelector: { type: virtual-kubelet, kubernetes.io/arch }` 与
  `virtual-kubelet.io/provider=alibabacloud` 的 NoSchedule toleration 写入单服务 StatefulSet、
  多服务 Deployment/StatefulSet 和迁移 Job 的 Pod 模板（init 与快照准备容器在同一 Pod 内），并在
  控制器上写 `agent-infra.agora.io/agent-workload-placement: <architecture>` 记录本次采用的值。
  与 Session ECI 准入使用同一组字段。
- 观测按控制器上的记录判定，不按当前部署值：有记录时模板与 Pod 必须恰为该架构的 ECI 字段；
  没有记录时只接受不带任何调度字段的旧形状，且仅在 `retain-until-lifecycle` 下不报漂移。
  运行中的 Pod 另可带 API server 默认 toleration、ECI 写入的无 `tolerationSeconds` 的
  not-ready/unreachable toleration、`virtual-kubelet-` 开头的节点名，以及 ECI 调度后写入的状态
  annotation（实例/请求/ENI/VPC/缓存 ID、规格与平台版本等，逐键校验格式）。EIP、IPv6 分配与其他
  annotation、多余 selector/toleration、`affinity`、`runtimeClassName`、模板上的 `nodeName`，以及
  没有记录或记录不合法的 ECI 字段，都按漂移处理。地域标签仍由 `allowedPodTopologyLabelValues`
  精确放行。
- 修改部署值（开启、改架构、关闭）本身不重建任何 Host：沿用控制器上次完整写入时 fence 的调谐
  （Core 的漂移修复只推进 reconciliation revision、不换 fence，以及恢复和同一意图的重放）保留
  已采用的记录；只有该 Agent 的下一次正式管理命令（`restart_agent`，或 `stop_agent` 后
  `restart_agent`，以及发布，均为带 `expectedRevision` CAS 并签发新 fence 的命令）才由一次调谐
  写入新值。多服务 Agent 的一次 lifecycle 同时
  更新全部服务；新 revision 不会采用未完成的旧迁移 Job，已成功的旧 Job 没有运行中的 Pod，按历史
  保留。保留态的 Host 仍在原节点，不视为已隔离。全部 Agent 采用后改为 `reject`，剩余旧对象会按
  漂移重建。
- 控制器自动重建的旧 Pod（例如驱逐）仍按旧模板落点；新 Pod 必须带 placement 依赖 Helm 的 Pod
  CREATE 准入兜底，兜底落地前不要开启。
- `agentWorkloadPlacement` 不进入资源配置摘要，`executionCapacityProfiles`、reserve 与 Session
  批准不因配置它失效；StatefulSet/Deployment 的资源对象指纹包含它。`codexSessionExecutor.placement`
  仍按原规则进入摘要，变化后相关批准失配重验。

## 私有 Registry 镜像拉取

私有镜像需要同时配置 Registry Adapter 的读取认证和 kubelet 的镜像拉取认证。
`workloadInput.policy.imagePullSecretName` 指向目标 namespace 中预先创建的部署 Secret；
Worker 将该名称写入单镜像 Workload、Session Sandbox、未领取 reserve，以及多服务
Deployment、StatefulSet 和迁移 Job 的 `imagePullSecrets`。未配置时保持公共 Registry 的行为。

这个名称只能来自部署策略，Owner 请求和 System Manifest 不能指定或覆盖它。凭据内容只供
kubelet 使用，不挂载到 Agent 容器，不写入 env、Session Secret、日志或 API 响应。
观察和 reserve 收养会核对精确引用；修改部署配置前须处理已有 Pod 的配置差异，不能把旧 Pod
自动判定为符合新策略。迁移 Job 的镜像同样使用批准的 repository 和不可变 Digest。

Registry token/manifest 返回成功只证明 Adapter 可以读取镜像；最终仍须验证实际 Pod 拉取、
Runtime readiness 和业务交互。Pod 事件中的匿名 token `401` 也可能是 Pod 没有携带拉取
Secret，不能据此判定现有凭据无效。

## 多服务资源档位

`workloadInput.policy.multiServiceResourceProfiles` 与 `workloadInput.policy.multiServiceResourceCap`
的字段形状、默认档位与默认上限见
[API 部署说明](../platform-api/README.md#多服务-agent-资源档位)，两侧必须配置相同的值：API 按它准入，
Worker 按它注入容器资源并在调谐时再次校验。

- Worker 在装配阶段解析这两项配置；档位重复、使用 `default`、字段非法或上限非法时，
  `createProductionWorkloadWorkerOptionsV1` 以 `WORKER_KUBERNETES_CONFIGURATION_INVALID`
  失败，进程在打开数据库或修改 Kubernetes 资源前退出。
- 每次创建或更新多服务资源前，Worker 先汇总全部 Deployment、StatefulSet 与迁移 Job 的
  估算量。超过上限时该次调谐以 `MULTI_SERVICE_RESOURCE_CAP_EXCEEDED` 错误失败，不读写任何
  Kubernetes 资源，也不清理旧版本资源。
- PVC 大小取挂载它的 StatefulSet 所用档位的 `storageSize`；档位未设置时（包括 `default`
  档位）沿用 `workloadInput.policy.storageSize`。已有 PVC 的大小与该结果不同时视为漂移：
  调谐失败关闭，观测为 `unhealthy`，Worker 不会自动扩缩 PVC。因此给已有 Agent 使用的档位
  新增或修改 `storageSize` 前，需先迁移其 PVC。

## 平台身份入口

`workloadInput.policy.platformAuthAnnotations` 是平台身份入口（自有交互入口由平台校验身份）路由的
可信集成，只在 Platform API 装配了 `customAgentGateway` 时配置，两侧必须一致；规则见
[工程 Spec §14.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#143-自有交互入口)。
该项为空时，Worker 在 preflight 开始、Registry 准入和任何 Kubernetes 写入之前，以
`kubernetes_policy` 让这类 Agent 立即创建失败，不消耗重试预算。

## 自定义 Agent 固定域名路径入口

自有身份入口可通过 `workloadInput.policy.pathRoutes` 为指定 Agent 选择精确域名，
规则见[工程 Spec §14.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#143-自有交互入口)。
先验证应用支持子路径，再在部署私有配置中指定 Agent ID：

```typescript
pathRoutes: {
  origin: "https://apps.example.test",
  platformOrigin: "https://platform.example.test",
  tlsSecretName: "custom-apps-tls",
  agentIds: ["agent_example"],
}
```

DNS 仅需把 `apps.example.test` 精确解析到获批入口，证书须覆盖该主机名并交付到目标
namespace。Worker 发布 `/a/agent-<hash>/` Prefix 路由，保留完整请求路径，不使用 rewrite
或通配 Host；应用读取 `AGENT_INFRA_PUBLIC_BASE_PATH` 处理自己的资源、跳转和 Cookie。
健康检查仍使用镜像原健康路径。镜像沿用既有 Registry/Digest 准入，不新增审批。

这个 origin 必须与平台管理页面使用不同主机名，且其中应用互相信任；路径和 Cookie Path
不是浏览器隔离边界。应用继续负责服务端身份与权限，不能接受平台 Cookie 作为授权。
未选中 Agent 保持原 Host 模式。迁移现有 Host 路由时，先沿原生命周期停止目标 Agent，
确认入口关闭，再发布路径配置，
通过原升级或启动流程重新 preflight 并核验详情页的 `interactionUrl`。切换路由策略或回滚前同样先停止目标。不要修改运行中数据库或手改
Worker 管理的 Ingress。迁移后核对唯一 Ingress 的 Host、Prefix、TLS、真实登录和刷新，
确认旧 Host 不再路由；停止后的入口关闭沿原生命周期验证。DNS、源码发布与真实应用验收
分别记录，配置示例不代表已部署。现有 `deploy/ack/self-managed-entry.ts` 验收输入可设置
`pathOrigin`，以该 origin 和当前 Agent ID 派生路径，回读唯一 Ingress 并执行应用身份及
浏览器登录、后端调用和刷新检查。

## 调谐失败日志

Workload 调谐的步骤抛出异常时，调谐只会让 `attempts` 加一后重试，预算耗尽后进入清理，原因不进入
持久状态。Worker 为此输出一条结构化日志（`console.info`，可用 `log` 选项替换）：

```json
{"service":"platform-worker","code":"WORKLOAD_STEP_FAILED","agentId":"agent_…","phase":"applying","attempts":4,"terminal":false,"reason":"kubernetes_forbidden","kubernetes":{"status":403,"kind":"Deployment","verb":"create"}}
```

- `reason` 取自有界集合：`kubernetes_unauthorized`、`kubernetes_forbidden`、`kubernetes_not_found`、
  `kubernetes_conflict`、`kubernetes_invalid`、`kubernetes_throttled`、`kubernetes_server_error`、
  `kubernetes_unreachable`（没有拿到 HTTP 应答）、`kubernetes_policy`、`preflight_rejected`、
  `capabilities_unavailable` 和 `unexpected_error`（附带过滤后的错误类名 `errorName`）。
- `kubernetes` 只有 HTTP 状态、资源种类和动词，不含响应体、资源名、用户名或凭证；Worker 从不读取
  未知错误的 `message`。
- 同一个 Agent、阶段、原因在 30 秒内只记一条，被合并的次数放在 `suppressed`；`terminal` 为
  `true`（预算耗尽或永久拒绝，Workload 转入清理或候选被拒绝）的记录总是输出。
- 清理（`cleaning`）与路由关闭（`closing`）在预算耗尽后仍会持久重试：连续失败 5 次后，重试间隔
  按 2、4、8、16、32 秒退避，上限 60 秒；其余阶段保持 `pollIntervalMs`，不拖慢就绪检测。

## 打包与启动

在仓库根目录、Node.js 24 与仓库固定 pnpm 版本下执行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @agent-infra/platform-worker... build
```

构建生成 `apps/platform-worker/dist/index.mjs` 与 `dist/deployment.mjs`。
`configuration.mjs` 不属于构建输入，也不进入镜像。Helm 通过
`platformWorker.configurationModuleSecretRef` 把经审阅的源码只读挂载到 Worker 的
`dist/configuration.mjs`，并将同一只含受审阅代码的 Secret 完整挂到
`/var/run/agent-infra/deployment`，供模块引用相邻部署代码。
`platformWorker.runtimeAuthSecretRef` 在 Worker 内提供
`/var/run/agent-infra/runtime-auth/runtime-grant.pem` 和 `service-token`。这些私有文件
不放进代码 Secret 或镜像；模块必须读取实际路径并与 `policy.runtimeAuth` 的公钥、
issuer、key ID 和 Worker ID 核对。

ACK 网络策略预检会独立导入同一份配置并读取 `workloadInput.policy`。
使用同一 Worker keyring 解密 Workload Secret 和 Relay Key 的部署可以导出
`workerCredentialSource = "mounted"`。Worker 启动时从
`PLATFORM_WORKER_SERVICE_TOKEN_FILE` 读取 transport token，并复用本次装配的
`workloadInput.keyring.keys`。将 keyring 的挂载文件读取放在 `workloadInput.keyring`
的 getter 内，网络策略预检即可单独读取策略。使用独立 Relay 解密密钥的部署继续显式导出
`serviceToken` 和 `relayKeyDecryptionKeys`。

Worker 访问的 Runtime Host 或模型预检 Relay 使用私有 CA 时，在 Helm values 配置
`platformWorker.trustedCaSecretRef` 的 Secret 名称和 CA bundle 键。Worker 在启动时通过
`NODE_EXTRA_CA_CERTS` 读取只读挂载的 `ca.crt`；不把 CA 写入代码 Secret，也不关闭 TLS
证书校验。使用公开受信 CA 时可省略此项。此挂载只影响 Worker；Agent Pod 执行期
Relay 请求的 CA 信任须由 Workload 装配并在真实模型请求中独立验证。

### 私有对象存储的 Worker CA 采用

Workspace Snapshot 使用外部 HTTPS S3 endpoint 时，`NODE_EXTRA_CA_CERTS` 只覆盖 Node
进程的默认 TLS 信任；它不会自动改变 AWS SDK 的 request handler。部署模块必须把同一份
只读 CA bundle 显式传给已合入的 `createS3ObjectStorageV1` adapter：

```js
import { readFileSync } from "node:fs";
import { createS3ObjectStorageV1 } from "@agent-infra/object-storage";

const storageCa = readFileSync(
  "/var/run/agent-infra/trusted-ca/ca.crt",
  "utf8",
);
const workspaceSnapshotStorage = createS3ObjectStorageV1({
  endpoint: "https://<approved-storage-host>",
  ca: storageCa,
  region: "us-east-1",
  bucket: "<approved-bucket>",
  prefix: "workspace-snapshots/",
  maxObjectBytes: 100 * 1024 * 1024,
  timeoutMs: 30_000,
  credentials: JSON.parse(
    readFileSync(
      "/var/run/agent-infra/deployment/workspace-storage-credentials.json",
      "utf8",
    ),
  ),
});
```

`ca` 只接受部署提供的 bundle；adapter 仍使用严格 hostname 和 certificate verification，
不会读取 `NODE_TLS_REJECT_UNAUTHORIZED=0` 或关闭 `rejectUnauthorized`。集群内明文 Service
地址不能代替外部 HTTPS endpoint，因为它不能验证签名 URL 的实际消费者路径。

Ho 的正常发布与 Coo 的只读回读必须绑定同一份 source/image/config tuple：读取 Worker
configuration Secret 的 UID/RV 和 full-data hash，确认 Pod 使用包含 CA adapter 的不可变 Worker
image，确认 `configuration.mjs` 传入 `ca` 且 endpoint 仍为批准的 HTTPS origin；随后在有界
abort deadline 内执行一次 SDK `HEAD`/版本读取，记录 status、elapsed、AbortError 与证书错误分类，
不记录 CA 内容、凭证或响应正文。只有这些字段与新 image/readback 一致时，才能把外部存储 TLS
视为当前部署已采用；源码测试或旧 image 只证明实现能力。

先从受信部署配置设置并导出 `PLATFORM_DATABASE_URL` 与
`PLATFORM_WORKER_NAMESPACE`，随后执行：

```bash
cd apps/platform-worker
: "${PLATFORM_DATABASE_URL:?Set the selected PostgreSQL database URL}"
: "${PLATFORM_WORKER_NAMESPACE:?Set the workload namespace}"
export PLATFORM_DATABASE_URL PLATFORM_WORKER_NAMESPACE
PLATFORM_WORKER_DEPLOYMENT_MODULE="$(pwd)/dist/deployment.mjs" node dist/index.mjs
```

Worker 镜像中的对应目录是 `/app/dist`。部署模块与配置模块必须来自受信任部署代码，
不能来自请求、模型输出或 Agent 镜像。配置读取失败时进程退出；收到 SIGTERM 后停止发现、
中止 Runtime 请求并关闭数据库连接。数据库迁移先按现有 Platform Store 入口执行。

内置模块以 `PLATFORM_DATABASE_URL` 为唯一数据库绑定，忽略挂载配置中的
`workloadInput.databaseUrl`；Helm 从 `database.secretRef` 注入该值。
正式 Helm Worker 通过 downward API 将 Pod namespace 注入 `PLATFORM_WORKER_NAMESPACE`，
必须与 `workloadInput.policy.namespace` 相同。直接启动也必须显式设置这两个变量；
缺失、不合法或 namespace 不匹配时，在创建 Worker 依赖前返回固定脱敏错误。
Workload、Conversation 和可选 WeCom 实例共同使用这一数据库绑定。

## unknown 恢复预算

[普通执行恢复](../../packages/platform-core/src/conversation-dispatch.ts)从进入 `unknown` 起按墙钟计时，默认 5 分钟。
部署可用 [`PLATFORM_WORKER_RUNTIME_RECOVERY_BUDGET_MS`](../../apps/platform-worker/src/runtime-recovery-budget.ts)
调整为 1 至 86400000 的整数毫秒。取值无效时拒绝启动。元数据恢复仍按认领次数处理。
`RUNTIME_RECOVERY_TIMEOUT` 表示平台恢复超时，不证明原生操作未发生。仍须保留原始事实，按[恢复边界](../../docs/architecture/HLD-agent-runtime-M1.md#73-重启恢复)
核对停止、排空和原占用，不能重放结果未知的操作或绕过未解除的屏障。

## Runtime 文件交换注入

Worker 向 Agent Workload 和会话 Sandbox 注入文件交换配置的前提是 `policy.runtimeAuth` 存在，并且提供精确的 Platform API origin：

- 部署模块：`workloadInput.policy.runtimeAuth.fileExchangeOrigin = "https://platform-api.example.internal"`。
- 固定环境：Helm `platformWorker.fileExchangeOrigin`，或直接设置 `PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN`。模块已显式提供时不得再给环境变量，否则返回 `PLATFORM_WORKER_FILE_EXCHANGE_DUPLICATE`；只给 origin 而没有 Runtime auth 返回 `PLATFORM_WORKER_FILE_EXCHANGE_CONFIGURATION_INVALID`。

origin 必须是精确的 `http(s)://host[:port]`，不含路径、查询、片段或凭据；明文 HTTP 只接受集群 DNS 名称。缺失时两类 Pod 都不注入，Runtime FileBridge 关闭；存在时同时注入 `AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN` 和 `AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN`。后者都是 `secretKeyRef`：Agent Pod 引用 `runtimeAuthSecretRef`，会话 Sandbox 引用本 Sandbox Secret 中按本分配派生的 `file-exchange-token`，部署级 service token 永不写入 Sandbox。令牌不写入 Pod env、values、日志或错误。

配置 origin 时还必须声明它的出站目的地：部署模块 `workloadInput.policy.fileExchangeEgress`，或 Helm `platformWorker.fileExchangeEgress`（渲染为 `PLATFORM_WORKER_FILE_EXCHANGE_EGRESS`）。Worker 据此为 Agent Workload 与会话 Sandbox 的 NetworkPolicy 各生成一条到 origin 端口的规则；缺少或无效时启动即以 `PLATFORM_WORKER_FILE_EXCHANGE_CONFIGURATION_INVALID` 失败。目的地形状、端口规则与集群外 API 的写法见[文件存储部署与验收](../../docs/architecture/FILE-storage-deployment.md#runtime-文件交换注入)。

令牌轮换：更新 runtime-auth Secret，重启 Worker 与 Agent Workload；同时确保 Platform API 的 `services` 登记同一令牌和允许的 Agent。已有会话 Sandbox 如何获得新配置、完整配置与失败语义见[文件存储部署与验收](../../docs/architecture/FILE-storage-deployment.md#runtime-文件交换注入)。

## 配置模块形状

以下只说明已有工厂参数的装配方式，具体 IdentityAdapter、Registry policy 和模型目录
由部署代码实现，不定义新的身份服务或配置协议：

```javascript
import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  directory,
  registry,
  modelCatalog,
  policy,
  loadReviewedKeyring,
} from "/var/run/agent-infra/deployment/environment.mjs";

export { directory };
export const signing = {
  workerId: "platform-worker-runtime",
  issuer: "agent-platform",
  keyId: "runtime-grant-current",
  privateKey: createPrivateKey(await readFile("/var/run/agent-infra/runtime-auth/runtime-grant.pem")),
};
export const serviceToken = (
  await readFile("/var/run/agent-infra/runtime-auth/service-token", "utf8")
).trim();
export const workloadInput = {
  kubernetes: { mode: "in-cluster" },
  policy,
  registry,
  admissionPolicyRef: "approved-runtime-images",
  registrySubjectRef: "platform-worker",
  keyring: await loadReviewedKeyring(),
  modelCatalog,
  templateModelBindings: [],
  executionCapacityProfiles: [],
};

// 启用 WeCom 时还须导出 wecom：可信发送者身份、发送端、观察端、
// connections 的绑定与回复路由保护，以及 setup 的 Worker-only 解密和
// 当前目录查询。setup 同时验证机器人和自建应用候选；应用回调的 API 接入
// 仍须独立配置。长连接入站与出站媒体另由 wecom.media 提供与 Platform API 文件面
// 同一 bucket 的对象存储 Adapter；出站还需要它的 download（见 WECOM-text-deployment.md「媒体」）。
```

- `directory.resolveUser(userId)` 必须查询部署的当前身份事实；依赖失败应抛错，不能返回一个
  假造的 active 用户，也不能把临时故障当作账号删除。账号确认不存在时才返回 `null`。
- 使用替换 IdentityAdapter 的部署如需处理显式原 Turn 归档续接，应另导出
  `archiveUserDirectory`，其 `resolveUser(userId)` 使用与普通目录相同的权威身份来源和结果形状。
  每次调用必须发起独立读取，不能复用等待前的在途请求或缓存。内置 OIDC 员工适配器优先使用
  `oidcEmployees.snapshot.loadFresh`。缺少新鲜读取能力时，Worker 不认领显式续接；
  普通任务仍使用 `directory`。
- 示例中的 `environment.mjs` 必须是同一个受审阅代码 Secret 的键；不用它时把真实
  `directory`、`registry`、`modelCatalog`、`policy` 和 keyring 加载逻辑写入
  `configuration.mjs` 本身。私钥、数据库 URL 与 token 不得放进代码 Secret；本地固定 E2E 的对象存储凭证
  例外见 [E2E Harness「Worker 企微媒体装配」](../local/E2E-HARNESS.md#worker-企微媒体装配)。
- `loadReviewedKeyring()` 必须只读取 Worker 的
  `/var/run/agent-infra/keyring/keyring.pem`，按
  `AGENT_INFRA_WORKER_KEY_VERSIONS` 核对每个版本，并转成工厂要求的版本化 PKCS#8 DER
  Base64 输入；不能把 PEM 原样传给工厂，也不能以同一把私钥冒充多个版本。
- `policy.runtimeAuth` 的 Worker ID、issuer、key ID、公钥必须与 `signing` 匹配；其中只保存
  Kubernetes 内预置的 Runtime transport Secret 名称/键，不保存私钥或 Token 值。可选的
  `fileExchangeOrigin` 见 [Runtime 文件交换注入](#runtime-文件交换注入)。
- 在 ECI 上使用支持 companion 的 Pi 镜像时，将新模板绑定设为 `transport: "paseo-sdk-pod"`。同一会话 Pod 的 RuntimeHost 保管执行授权，私有容器通过公开 Paseo SDK 接受调度。Pi 容器只挂载工作区、自己的状态目录、临时文件及本次启动需要的通信卷。该文本路径只使用已准入的 SDK companion。
- Codex 的 SDK 试点使用 `transport: "paseo-sdk-pod"` 和 Responses V4 模型投影，复用同一 companion 装配。Codex 只收到本地模型代理 token；每次模型请求由 Host 重新检查原 Execution 授权。此绑定不同时启用旧 Codex executor 或 container-boundary 模式。配置修订变化时，已有 Session 按原路由拒绝恢复并保持待核实，不能切换到当前默认模型。原生工具的实测状态与业务验收分别记录，采用范围见 [ADR-0056](../../docs/adr/0056-lightweight-paseo-sdk-magic-sandbox-m1.md)。
- 两个容器分摊原 CPU、内存和临时存储预算。发布输入和实测容量回执须匹配同一 transport 和镜像。已分配会话继续使用其固化的绑定。

  Worker 将此选择随配置指纹冻结并交付给 RuntimeHost。切换和回退期间同时保留两份不同摘要的模板绑定，
  直到原会话和待核实操作排空；同一模板与镜像摘要只允许一个绑定。旧版本省略 transport。
- `templateModelBindings` 使用当前获准标准模板 digest、必需 `driver` 与协议，绑定规则见
  [Session Runtime Driver](#session-runtime-driver)。需要从多个
  OCI repository 拉取标准模板时，在对应绑定上同时填写固定的 `imageRepository`；省略时沿用
  `policy.imageRepository`，兼容旧的单 repository 部署。上面空数组仅是形状示例，
  不能验证标准模板；自定义 Agent 可使用空数组。
- `executionCapacityProfiles` 必须由真实负载/conformance 证据产生，绑定精确 image digest、
  resource profile 与资源配置 hash。空数组不允许新 Turn。撤回容量证明仍保留原执行控制。
- 内置消费者对 Web 使用当前 Core 权威判断；启用 WeCom 时同一 Worker 的渠道实例
  复核当前发送者、绑定与配置版本。未知渠道返回 unavailable。`wecom.identity` 须以
  [当前完整目录快照与平台账号状态](../../packages/identity/README.md)映射可信发送者，不能采信请求字段或固定用户。
  标准模板的渠道资格不取决于暂时 Ready 状态；自定义平台入口须有已验证
  兼容事实。新业务仍需通过当前身份、Agent 使用权、配置、Workload 与容量终审。
- Worker-only 文件不得挂载到 API、Agent 或 Web，也不得进入日志、任务正文或 Git。目录
  Adapter 的具体接入与 API taskBoundary 接线由各自后继完成。

## 验证边界

`conversation-worker.integration.test.ts` 使用真实 PostgreSQL、正式打包模块和两个 CLI
进程，经生产 Core 合法受理任务，覆盖自动发现、竞争 claim、容量、持久事件、停止及退出。
其 Kubernetes 与 Runtime HTTP 是受控对端；不代表真实模型、身份服务、Connection 或 Web
首通。签名 readiness 对真实 RuntimeHost 的独立验证位于 `workload-deployment.test.ts`。

## Skill 原发布证据消费者

可选 `skillMaterialization` 装配使用 `PostgresSkillHubAgentBindingAdmissionV1` 的
`resolveSyncBindings`、`readPublication`、`recordAppliedReceipt`，并提供以下部署事实：

- `storage`：固定版本的 ObjectStorage Adapter，支持 `download.expectedMetadata` 校验实际长度与媒体类型。
- `resolveAdmissionPolicy()`：每次读取当前 `policyRevision`、`trustRevision`、扫描器/规则集、
  `maximumReceiptAgeMs`、`keyId`、`keyState`、Ed25519 `publicKey`（公开 `KeyObject`）和
  `allowInternalWithoutApproval`；撤销或无法读取必须拒绝，不返回缓存的允许结果。
- `sourceVerifier`：按当前 Provider/平台项目来源与审批复核原 source proof，外部来源仍须独立验证
  发布者与源签名；无审批引用只允许部署明确批准的内部来源。
- 既有 `assemblyRoot`、分离的 `runtimeUid`、固定 `agentVersion` 与服务端 `actor`。

生产工厂不再接受任意 `resolvePackageObject`/`verifyAdmission` 回调代替完整消费者；旧配置缺少
上述输入时保持 materialization unavailable。消费者只读取同一已提交的 publication operation 和
七阶段固定对象，并复核实际 ZIP、canonical manifest/证据、Ed25519 签名、扫描覆盖与当前期限。
每次物化、CURRENT 选择前及 Applied 回执前重查同一 binding、安装、grant 和配置事实；不重签、
不延长旧扫描、不写入新的发布状态。Worker 只持验证公钥，不持 Supplier 签名私钥。

物理 PVC 交付与 Runtime 实际加载仍沿各自装配验证；本消费者的通过只证明原包当前仍获准，
不能单独证明字节已到 Runtime。

无法共享 RWO 卷时，可显式提供 `skillMaterialization.delivery.client`，使用有界不可变交付并按
Agent 隔离 assembly root；输入、限额和真实验收见 [ACK Skill Hub 装配](../ack/SKILL-HUB.md)。
`actor` 的异步部署 resolver 每次重新获取当前主体事实，不能以固定测试身份代替当前 Owner。

## 会话浏览器访问普通公网

部署可在 Worker 的 `workloadInput.policy.nativeEgress` 中设置 `mode: "public-web"` 和下节的 `protectedNetworks`，无需填写 `destinations`。此模式由 Worker 分配给已准入的 Pi SDK 浏览器会话。地址族、端口、保护范围和实际策略验收见[工程 Spec §11.5](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#115-browser-capability-边界)。

## 标准模板原生通用出网

部署可在私有 `workloadInput.policy` 中配置 `nativeEgress`，允许标准模板的原生网络工具访问
明确的公网目标；缺省不添加规则，自定义 Agent 不继承此类别。配置只能来自部署，Owner env、
Runtime 参数和 Store claim 都不能增加目标。该入口不提供 Connection 凭据或调用授权。

```typescript
nativeEgress: {
  destinations: [
    { destination: { ip: "<approved-public-ip>" }, port: 443 },
    { destination: { cidr: "<approved-public-cidr>" }, port: 443 },
  ],
  protectedNetworks: {
    platformDatabase: ["<platform-database-ip-or-cidr>"],
    connectionDatabase: ["<connection-database-ip-or-cidr>"],
    kubernetesApi: ["<all-control-plane-ips-or-cidrs>"],
    sandboxPodNetworks: ["<all-cluster-pod-cidrs>"],
  },
}
```

以上为需替换的形状说明，不是可直接部署的默认值。每类保护清单必须非空并覆盖实际地址，包括
DB 或控制平面公开地址；清单缺失、空集合或格式错误都拒绝启用。部署负责人维护完整性，地址
变化前须更新清单。每类最多 128 项，目标最多 128 项，每项仅允许一个 TCP 端口 1–65535。
IP 需为公网精确主机；CIDR 需为 canonical 网络地址，IPv4 前缀至少 `/16`、IPv6 至少 `/48`。
目标与任一保护范围重叠即拒绝整份配置，不通过减去部分网段静默放行。私网、loopback、link-local、
云元数据以及 IPv4-mapped/translation 等保留地址即使以精确 IP 声明也会拒绝。

Worker 为已验证标准模板的 Agent Workload 和 Session 使用同一声明。配置被捕获后，调用方修改
原对象不会改变其权限；目标、端口或保护清单变化会使原 NetworkPolicy 的绑定失效，须按正式
生命周期收敛，不能原地扩张现存 Session。旧 Session 的停止和回收仍使用原身份、fence 与 UID。保护清单按声明内容绑定，重排项目也会保守地判为变更。

NetworkPolicy 是叠加的允许规则，不能把本策略描述为全局显式 deny。启用此类别的生产 Agent/Session
在写资源和业务观察时拒绝另一条可能匹配其 Pod 的出站 allow policy；读取失败也拒绝。
部署仍须持续确保其他控制器不会添加重叠策略，保持现有模型、Connection、文件交换和 DNS 的
获准目标边界。仅存在策略对象、Pod Ready 或 API 返回 401 都不能证明网络隔离生效。

真实验收使用独立、明确授权的 CNI 环境和固定镜像，先证明获准目标可达，再验证两类 DB、全部
控制平面地址、metadata 和其他 Sandbox 不可达；同时回读所有可能匹配的策略及当前 UID。
保存源码/镜像/配置摘要与正负探针结果，不保存凭证。受控 Worker 回归不代替此门禁，ACK/ECI
策略支持不足仍由 #3295 跟进。产品边界见 [ADR-0031](../../docs/adr/0031-enable-native-tools-inside-session-sandbox.md)。

ACK 标准 Codex 的显式 ACS 选择由 Helm env 注入，Agent 与 Session 可分别选择；配置、
不兼容项和上线门禁统一见 [ACK ACS 部署说明](../ack/ACK-E2E-DEPLOYMENT.md#codex-的-acs-算力配置)。

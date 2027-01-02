# 自建 Agent 迁入与 API 验证

本入口用于把一个已能执行真实业务的本地 Agent 迁入平台，并核对哪些步骤可以使用 API Token
完成。产品边界见[自定义 Agent](../prd/PRD-agent-platform-M1.md#5-自定义-agent)，
机器契约以 [Agent 管理 V2 OpenAPI](../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json)
和[任务 V1 OpenAPI](../../packages/contracts/artifacts/openapi/pilot-browser.v1.openapi.json)为准。

冻结版本的真实能力矩阵、复现步骤和限制见[API 迁入验收报告（2026-11-01）](custom-agent-migration-acceptance-20261101.md)。

## 选择交互入口

| 本地应用的目标 | 创建时选择 | 业务验收入口 |
| --- | --- | --- |
| 保留自己的 Web/API、会话和历史 | `self-managed` | 应用发布后的自有入口 |
| 使用平台对话、任务 API 和平台历史 | `platform-adapter` | 通过接入验证的平台入口 |

`self-managed` 还需明确 `identityResponsibility`，选择 `self-managed` 或 `platform-managed`。
选择平台身份入口前，确认部署和应用均已完成
[身份集成](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#143-自有交互入口)。
自有入口的管理 API 可用不代表平台任务 API 可用。

`platform-adapter` 的协议为 ACP。镜像还需完成平台 RuntimeHost 接入、执行授权及会话隔离；
仅提供 ACP 进程、健康检查或镜像 Label 不足以接入生产链路。按
[工程 Spec §10.5](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#105-自定义-agent-runtime-manifest)和[Runtime 契约](../../packages/contracts/src/runtime/)核对。
[Custom Agent Base Image](../../deploy/images/custom-agent-base/README.md)不包含这些组件。

## 准备输入和本地基线

1. 固定应用源码版本，选定一个真实业务用例，记录输入、预期结果及本地运行结果。
   使用可公开的合成业务材料；固定回复、健康检查和登录页不能代替业务执行。
2. 由自己的构建流程生成 OCI 镜像，提供
   [Runtime Manifest](../../packages/contracts/src/workload/runtime-manifest.ts)，
   推送到部署批准的 Registry，记录目标架构及不可变 Digest。
3. 将配置映射到环境变量和 Secret。保留 `AGENT_INFRA_*` 前缀，凭据不进入镜像、源码和报告。
   自定义 Agent 的模型配置由镜像及其 Owner 管理。
4. 准备有效的用户或应用 API 凭证。创建需要凭证的 `agent:create` 范围及部署创建许可，
   后续读取、管理和使用还分别受凭证范围与 Agent 授权约束。个人凭证可先按
   [身份自查流程](personal-api-read.md)核对身份；不要从个人凭证结果推导应用凭证能力。
5. 固定目标环境、资源所有权和本次私有输出目录。只对本次创建的 Agent 做启停、升级和取消测试。
   使用本地环境时先遵循[本地 E2E Harness](../../deploy/local/E2E-HARNESS.md)。

当前 M1 的源码和依赖进入镜像；业务数据库和应用记忆按应用自己的存储方式迁移。Skills 按
Skill Hub 流程分别处理。当前 M1 创建契约没有源码目录、Git URL、外部 Agent URL 或原生历史
导入字段，不能把新建空 Agent 当成完整迁移。

M1.1 的只读工作区快照范围见 [PRD 5.8](../prd/PRD-agent-platform-M1.md#58-工作区快照m11)，
接收与物化边界见[工程 Spec 10.15](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1015-工作区快照m11)。
实际迁入前必须回读目标部署的契约与能力：快照 API、配置绑定、Worker 物化和安全门禁均
已交付时，才能通过平台 API 上传 repo/环境归档并在自定义 source 中绑定。文档获批、
镜像迁入成功或存在 snapshotId 均不能证明快照业务可用；未启用的部署继续使用镜像输入。
快照不导入数据库、应用记忆、原生历史或现有 PVC，不提供源码下载或可写覆盖层。
本入口的既有镜像验收与工作区快照验收分别记录，后者须验证真实依赖加载、只读、版本切换、
回滚、恢复、跨主体隔离及日志无内容泄漏；不能以合成快照成功宣称用户私有工程已迁入。

自有入口的快照业务验收可以复用
[`custom-agent-web` signed snapshot fixture](../../tests/fixtures/custom-agent-web/README.md)：
它通过认证的 `web`/`api` 入口执行工作区中的 repo 脚本并导入 env 快照依赖，发布 receipt
必须绑定同一 source SHA。该 fixture 只覆盖自有 HTTP 入口的业务判据，不替代 Platform Task
API、Connection installation supply、Ingress、DNS、TLS 或真实 ACK 的双主体验收。

需要独立验证迁入流程时，可使用[自有入口发票参考应用](../../tests/fixtures/custom-agent-invoice/README.md)。
它实际调用模型并持久化业务结果，使用应用自身的身份；受控测试、本地真实模型和平台部署
必须分别验收，不能把参考应用迁入成功推导为用户现有工程已迁入。

## 快照物化部署与回读

部署方按[工程 Spec 10.15.4](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#10154-worker-物化与网络)
配置固定 materializer 镜像、存储目标、短期授权和缓存额度。materializer policy 必须显式提供
`resources.requests` 与 `resources.limits` 的 `cpu`、`memory`；缺失、非正数或 request 超过
limit 时配置被拒绝。单镜像自有入口另建 Agent 专属的 `-workspaces` RWO retain 卷，使用相同
storage profile；namespace 存储预算须同时容纳原数据卷和快照缓存卷。停启后校验 retained
PVC UID 与完整内容，Session 和多服务各 Pod 继续使用独立 emptyDir。

Worker 需要 namespace 内 ReplicaSet 的只读 `get` 权限，以验证多服务 Pod 的控制器 UID 链。
物化观测使用 `workspace.snapshot.materialize`，记录实际 init 耗时、结果和尝试次数；
`workspace.materialization` 表示物化失败。业务就绪仍走原有 Runtime 或自有入口验证，
不能用物化完成代替；日志与指标中不包含文件内容、签名 URL 或原始异常。

## 快照 GC 部署与回读

快照存储启用后，部署方在私有配置模块的
`apiInput.workspaceSnapshotDeployment.gc` 显式设置 `retentionMs`、`intervalMs` 和
`observe`。省略 `gc` 不启动清理任务；不存在默认保留期限。`retentionMs` 为非负安全整数，
`intervalMs` 为 1000 至 2147483647 毫秒的整数。清理使用同一部署的数据库与对象存储，
不接受用户传入存储目标或删除策略。

首次运行等待一个 interval；上一轮结束后再安排下一轮，同一进程不重叠执行。
关闭 API 时停止新调度，等待当前清理完成后关闭数据库连接。对象存储适配器必须提供有界
网络超时及幂等的精确版本删除。删除失败保留 `deleting`，后续轮次重试；不能手工把失败记录
标成 `deleted`。配置修订仍有引用的快照不会被清理，不能删除历史绑定来绕过保留规则。

`observe` 接收 `scanned`、`deleted`、`failed`、`durationMs` 和 `outcome`；部署需将其接入
现有监控并验证失败告警。回调不接收源码、对象地址或原始异常。单项失败检查 `failed`，
不能只凭轮次 `outcome=completed` 宣称全部删除成功。`storedBytes` 为未完成删除记录的归档字节总量，`oldestEligibleDelayMs` 为最早到期且未绑定记录超过保留期限的时长；读取失败时两者为 `null`，不能作为零用量或零延迟。

上传在接收归档前，按单次归档上限预留主体额度，成功提交后转为实际大小；在途预约会减少
可用额度。每次重新预约使用新的 lease ID 和对象引用。写对象前持久记录独立意图，包含原
lease、主体、幂等键、请求摘要、对象引用及期限；旧意图不能被同键新请求覆盖。PUT 失败或
响应丢失不是未写入证明；已有写入意图的额度保留到存储侧围栏和精确版本清理均确认。

恢复先核对已发布记录、保留引用与幂等完成事实，完整绑定一致时恢复完成，不清理已发布内容。
未发布意图须先持久退休对象引用，两条发布路径都拒绝该引用；随后由对象存储 Adapter 建立并
确认平台专属零字节 current fence。正常上传使用原子的 `If-None-Match: *` 条件写，current
fence 保留期间新的旧条件写不能再提交；对象存储不能取消已经开始的 PUT，恢复器必须先等待
写入期限/请求中止边界并保留其额度，之后再建立围栏。确认围栏后，有界列举该引用的精确版本，仅删除其他版本；
成功删除一页后从头重扫，不依赖已删版本的游标。分页或删除失败保留额度及检查点，后续轮次
重试；只有完整扫描结束、数据版本已清理且当前围栏未变，才释放额度。退休意图和零字节围栏
长期保留并轮转复核，迟到请求的清理不能释放新预约。

`observe.uploadObjects` 提供 `scanned`、`deletedVersions`、`released`、`reconciled`、
`continued`、`failed`；不传对象引用、版本、URL 或异常正文。失败会使轮次 `outcome` 为
`unavailable`，不停止后续调度。`observe.uploadReservations` 保留旧预约恢复的 `scanned`、
`released`、`reconciled`、`failed`。无对象引用、尚未开始写入的旧预约仍可在后续上传事务中
回收；已有意图的未知写入不能仅按时间释放。省略 `gc` 不启动上述恢复任务。

快照存储须使用部署专属前缀，并授予受限的版本列举、HEAD、条件写、围栏写入和精确版本删除
能力。不能让普通文件 orphan 扫描器处理该前缀；bucket lifecycle 与其他写入者不得删除或
替换 current fence，Adapter 的 `remove` 也拒绝删除当前围栏。围栏不提供给用户，也不作为
快照内容。上线前须验证目标存储的真实并发条件写、围栏版本确认、精确删除与围栏保留；
Fake 或另一提供方的协议文档不能替代该验证。

首次采用及回退须先停止新增上传，排空在途请求并核实上传准入/未完成写入预约；不能让不识别
该意图协议的旧 API 清理器处理新预约。回退前需确认所有待恢复意图已具备存储围栏并完成数据
版本清理；保留新增数据表、退休意图和 current fence，不以删除它们实现回退。不能只凭 Pod
Ready 或没有 HTTP 请求就声称写入义务已收口。

此恢复仅覆盖已记录的对象意图；旧版本在意图登记前产生、且已失去引用的历史对象不会被
凭空识别，不宣称进行了完整 bucket orphan 扫描。主体上传速率、临时空间及业务内容泄漏
仍按各自验收项记录。

上线验收需保留当前源码与镜像 receipt、实际配置、过期未绑定记录的精确版本删除及审计回读、
失败重试、保留引用负向与监控接收证据。源码中的调度入口或单元测试不证明目标部署已启用。

## 快照上传准入配置

`apiInput.workspaceSnapshotDeployment.uploadPolicy` 配置上传准入；省略时使用以下有界默认值。
显式配置须提供全部字段，启动时校验并固定；同一数据库的 API 副本必须使用相同配置。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `maximumConcurrentUploads` | 4 | 全部副本同时处理的上传上限 |
| `maximumConcurrentUploadsPerOwner` | 2 | 单主体同时处理的上传上限 |
| `maximumRequestsPerWindow` | 60 | 单主体在滑动窗口内获准的上传次数 |
| `maximumGlobalRequestsPerWindow` | 600 | 全部主体在滑动窗口内获准的上传次数 |
| `rateWindowMs` | 60000 | 滑动窗口毫秒数 |
| `uploadTimeoutMs` | 300000 | 单次上传处理期限，包含接收、归档校验及存储写入 |
| `admissionLeaseMs` | 360000 | 异常退出后的准入占位最长期限 |
| `maximumTemporaryBytes` | 8589934592 | 全部副本获准处理的归档临时空间预算，8 GiB |

全部字段为正安全整数；全局并发最多 1000、窗口次数最多 100000，主体上限不得超过全局。
窗口与租期最多一天、上传处理期限最多一小时，租期至少比处理期限长 30 秒；临时预算至少
容纳单归档上限 2 GiB。每次准入按 2 GiB 保守占位；计数以数据库时钟及事务为准，
主体由服务端认证身份确定，用户与应用即使 ID 相同也分别计数。

每个 HTTP 上传请求单独准入，包括已完成的幂等重放；获准后仍验证实际归档和摘要。
释放占位后该次请求仍计入滑动窗口；超限在接收归档前返回 429、`UPLOAD_RATE_LIMITED`、
`retryable: true`，调用方应退避后使用原幂等键和原内容重试。存储总量配额仍单独计算，
重放不重复计入持久存储额度。失败、断连与正常完成均尝试释放；新租约使用新 ID，
过期请求的迟到清理不能释放其他请求的占位。保留的计数在后续准入事务中分批清理，不依赖
可选的快照 GC 定时器。更改配置前应停止接收新上传，等待原占位与窗口计数全部到期
（最多原 `admissionLeaseMs` 与 `rateWindowMs` 的较大值），再统一更新全部副本；混用配置返回
503，不能以不同配置绕过全局限制。

临时预算只覆盖仍持有有效准入租约的归档，不替代容器临时存储限制、磁盘容量或崩溃残留清理。
部署须为每个副本提供足够空间与清理策略，并另行配置 materializer 的展开资源预算。
对象存储适配器须遵守传入的取消信号并设置有界网络超时。验收需分别记录跨副本限额、
重放内容校验、超时释放、异常退出后的租约到期，以及部署实际磁盘用量与残留清理。

## 创建与幂等重放

调用 `POST /api/v2/agents`，使用 `Authorization: Bearer <API Token>`、
`Content-Type: application/json` 和固定的 `Idempotency-Key`。不要混用浏览器 Cookie 或自报身份头。
以下是自有入口的请求形状；将镜像、配置和 Secret 替换为已经核对的私有输入：

```json
{
  "schemaVersion": 2,
  "name": "Migration sample",
  "description": "Existing application migration",
  "source": {
    "kind": "custom",
    "imageReference": "registry.example/team/agent:v1",
    "interactionMode": "self-managed",
    "identityResponsibility": "self-managed"
  },
  "coOwnerIds": [],
  "availability": [],
  "environment": [],
  "secrets": []
}
```

已适配的平台入口改用 `interactionMode: "platform-adapter"`，并省略
`identityResponsibility`。自定义创建请求使用 `schemaVersion: 2`；标准模板创建使用另一份
契约，不能直接复用此请求。

首次受理返回 201 和 `agentId`。用同一身份、原请求内容和原幂等键重放，核对返回 200、
`replayed: true` 及同一 `agentId`。响应中断时保留原键和请求，先核实结果，不创建新的重试身份。

通过 `GET /api/v2/agents/{agentId}/state` 等待 `status: available` 且
`serviceAvailability: ready`；采用明确的等待期限，保存失败码或超时状态。201、创建中和
Workload 就绪分别记录，只有真实业务操作完成才能证明该用例迁入成功。

已有 ACK 验证工具可复用
[`provision-agents.ts`](../../deploy/ack/provision-agents.ts)及
[`agent-bindings.ts`](../../deploy/ack/agent-bindings.ts)；后者保存私有 Agent 绑定。
重跑绑定工具可能只查询已有 Agent，不能代替上述 HTTP 幂等重放检查。输入与证据规则见
[ACK 工作流](../../deploy/ack/ACK-REDEPLOY-WORKFLOW.md)。

## 执行业务、重启与更新

自有入口使用应用自己的访问地址、身份和业务协议执行与本地基线相同的用例。平台入口通过
验证后，可用 `POST /api/v1/agents/{agentId}/tasks` 提交文本任务。请求使用 Bearer Token、
`Content-Type: application/json` 和该任务独立的 `Idempotency-Key`：

```json
{"schemaVersion":1,"text":"本次已定义的业务输入"}
```

任务受理返回 202 及 `conversationId`、`executionId`。随后读取
`/api/v1/conversations/{conversationId}/tasks/{executionId}`，通过该路径的 `/events`
订阅 SSE。取消使用 `POST` 请求该路径的 `/cancel`，携带 Bearer Token、
`Content-Type: application/json`、取消操作独立的 `Idempotency-Key` 和
`{"schemaVersion":1}` 请求体。同会话后续任务在提交体中带上 `conversationId`，使用新的任务幂等键。
核对实际输出和终态；取消受理不是停止确认，结果不明不能记为成功。

| 后续操作 | 当前入口与核对方式 |
| --- | --- |
| 启动、停止、重启 | Token 调用 `POST /api/v2/agents/{agentId}/commands`，请求为 `schemaVersion: 1` 和 `command: start/stop/restart`；带幂等键，随后读取状态并检查业务效果 |
| 修改环境变量或 Secret | Owner 浏览器管理入口；记录实际认证方式及配置结果 |
| 升级自定义镜像 | Owner 浏览器管理入口选择新的获准镜像；核对目标 Digest、运行状态及升级后的业务结果 |
| Skill 导入、发布和绑定 | 当前 Skill Hub 浏览器入口；分别核对安装和运行结果 |
| 带文件任务或单次模型选择 | 当前 Token 任务提交体仅包含 `text` 与可选 `conversationId`，不能推导附件及单次模型参数已经接通 |

配置和镜像升级的浏览器接口与 Token `/commands` 是不同认证路径，不能为了实现自动化而
把 Cookie 当作 API Token。重启后核对契约承诺保留的状态；升级失败时核对旧版本可用性。
不通过直写数据库、修改 Workload 或关闭授权来补齐外部接口缺口。

## 验收记录

每项记录实际入口、认证类型、平台与工具源码版本、镜像 Digest、时间和脱敏请求/执行引用。
分别报告本地基线、API 受理、运行就绪、真实业务、生命周期和升级结果。
校验 HTTPS 证书；私有 CA 使用显式信任配置，不跳过 TLS 验证。

负向检查至少包含无创建权限、无目标 Agent 权限和所选入口的未授权访问。平台任务还需检查
跨主体读取、订阅和取消被拒绝；Owner 身份不能替代任务提交主体。

能力矩阵使用“已验证、失败、配置或环境阻塞、产品不支持、未测试”区分结果。已有 fixture、
历史回执和静态接口检查不能替代本次业务证据。缺少真实应用或授权环境时保留待验收项；
发现缺口后先记录复现与最小建议，另行确定产品变更范围。

## 本轮冻结结论（2026-11-02）

源码冻结为 `a6ed4ebc6d586ca5b0be2d4745dc5fe60f41871e`。在 B 的 rebuild 窗口未形成可用回执后，
按授权在独立环境完成了两个 Agent 的迁入、业务链路和升级验收；B 的 `agent-infra` 环境仍不计入本次
验收。独立环境的验收回执包含 source-bound bindings、Owner session、幂等重放、运行中取消排空、
实际 Sandbox imageID 和 readiness 读回。

| 范围 | 状态 | 已有证据与边界 |
| --- | --- | --- |
| 多服务 manifest 升级代码 | 已合入 | [PR #3866](https://github.com/AgoraIO-Extensions/agent-infra/pull/3866) 已合入，Backend integration CI 和 hosted checks 全部通过；实际 Workload 仍需绑定固定环境验收 |
| 独立环境单服务 platform-adapter | 已验证 | Agent 创建返回 201，固定幂等键重放返回 200；首轮、续接、运行中取消排空和取消后任务均完成；Owner lifecycle 将 `sha256:5811e3c9baeee6bf81f89d41cd1247210f63cf11a8b878fad1b981ef6521586d` 升级到获准的 `sha256:48cde4417085e594130eae5d22cf50f19e88b7234c7128f7d1088ff71a0ce76b`，实际 Sandbox imageID、`available` 和 `ready` 均匹配 |
| 独立环境多服务 self-managed | 已验证 | 完整 manifest 通过 Owner `upgrade_custom_manifest` 更新；入口服务使用 StatefulSet 与 PVC，另一个服务使用 Deployment；两项服务的 imageID、Endpoint、Ingress、浏览器登录、后端交互、刷新和拒绝访问均通过 |
| replacement 容量与运行配置 | 已验证 | replacement 镜像的 Runtime 测量返回 completed、READY 和 model facts；容量配置发布到 Worker 并完成挂载读回；升级后的两个 Session Sandbox 均为 Ready 且使用目标 digest |
| B 的 `a17531d4…` rebuild-01/rebuild-02 | 未签收 | 当前只读检查没有得到两个 rebuild 的完整 source-bound bindings、业务回执和发布窗口；不能用独立 fallback 回执冒充 B 环境签收 |

多服务升级由 Owner 浏览器会话调用 `POST /api/v2/agents/{agentId}/lifecycle`，
提交 `schemaVersion: 1`、`command: "upgrade_custom_manifest"` 和完整 `manifest`。
该命令仅允许 manifest 型 Agent 更新整个 manifest；`upgrade_custom_image` 拒绝 manifest 型来源。
此入口不扩大 Token `/commands` 的能力或认证范围。

`99971f2222ed23f30418255a03838023cb154388`、`a17531d4c937575de272c785b70bc040c7d16345`
的成功回执保留为历史；后续现场签收和版本回归遵循
[工作流 Spec §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
[#3108](https://github.com/AgoraIO-Extensions/agent-infra/issues/3108) 已按三条 retained 恢复路径
物理不可恢复的处置结论关闭；原失败与不可恢复证据保留，不把新会话成功记为原会话恢复。

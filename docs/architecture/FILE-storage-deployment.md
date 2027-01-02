# 文件存储部署与验收

文件权威与授权见[工程 Spec §15.4](SPEC-agent-infra-M1-engineering-architecture.md#154-文件)。会话工作区检查点的生命周期和授权见[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#会话工作区检查点)。本页说明部署装配和操作。

## 装配

Platform API 的 `PlatformApiAssemblyInput.files` 接收部署创建的 ObjectStorage Adapter、文件签名密钥、原 Execution Grant V4 验签公钥与其签名 Worker identity（`runtimeWorkerId`）、服务身份到允许 Agent 的映射，以及当前用户与文件限制查询。配置了文件能力但缺少 `runtimeWorkerId` 时装配必须 fail-closed；缺失整体配置时不注册文件入口，带附件的 Message 被拒绝。生产装配与[文件验收](#验收)分开核对。

使用 `createS3ObjectStorageV1` 创建 S3 Adapter。bucket 必须启用 versioning，并支持条件创建、按版本读取、版本列举及删除。部署独占一个前缀；所有对象引用均由平台生成。endpoint、region、bucket、prefix、凭证和 SDK 只在 Adapter／部署模块内配置。生产凭证通过部署凭证供应链提供，不写入仓库。

### 生产部署装配

Platform API 通过 `PLATFORM_API_FILE_DEPLOYMENT_CONFIGURATION_FILE` 指向部署私有的 JSON 配置。变量未设置或为空时不注册文件入口；设置但文件缺失、不是普通文件、JSON 或 schema 无效、密钥不匹配时启动失败，不回退到部分能力。示例中的路径均为容器内绝对路径，令牌与私钥只从只读文件读取：

```json
{
  "schemaVersion": 1,
  "storage": {
    "region": "us-east-1",
    "bucket": "agent-infra-files",
    "prefix": "prod/",
    "maxObjectBytes": 26214400,
    "timeoutMs": 30000,
    "endpoint": "https://s3.example.internal",
    "credentialsFile": "/var/run/agent-infra/files/s3-credentials.json"
  },
  "signing": {
    "issuer": "platform-api",
    "keyVersion": "file-2026-01",
    "privateKeyFile": "/var/run/agent-infra/files/signing-private.pem",
    "publicKeys": [
      {
        "keyVersion": "file-2026-01",
        "publicKeyFile": "/var/run/agent-infra/files/signing-public.pem"
      }
    ]
  },
  "runtime": {
    "issuer": "platform-worker",
    "workerId": "worker-a",
    "publicKeys": [
      {
        "keyId": "grant-a",
        "publicKeyFile": "/var/run/agent-infra/files/runtime-grant.pem"
      }
    ]
  },
  "limits": {
    "intentTtlMs": 86400000,
    "accessTtlMs": 900000,
    "maxConcurrentTransfers": 16
  },
  "services": [
    {
      "tokenFile": "/var/run/agent-infra/files/api-service-token",
      "agentIds": ["agent-a"]
    }
  ]
}
```

- `signing` 与 `runtime` 公钥使用 Ed25519；签名公钥必须与私钥匹配，密钥 ID 在各自集合内唯一。
- `services[].tokenFile` 至少 32 个可打印 ASCII 字符；同一令牌不得登记到不同条目。服务身份只来自该令牌，不接受请求体自报。
- 每个 TTL 不超过 24 小时，`maxConcurrentTransfers` 为 1–256。
- `storage.credentialsFile` 可选，内容为严格 JSON `{"accessKeyId","secretAccessKey","sessionToken"?}`，不写环境变量。
- 配置错误返回 `PLATFORM_FILE_DEPLOYMENT_CONFIGURATION_INVALID`，可附带静态字段名；日志、错误和测试不得回显配置值、路径或令牌。
- 部署模块也可以直接导出 `apiInput.files`。显式端口与环境配置只能二选一，同时提供时以 `PLATFORM_FILES_DUPLICATE` 拒绝。

ACK 可在 `files.enabled: true` 时设置 `files.storageCredentialsSecretRef.name`，引用
Platform API 所在 namespace 已供应的具名 Secret。Secret 的两个键分别为
`file-api-credentials.json` 和 `checkpoint-api-credentials.json`，都遵循上述凭据 JSON 格式。
`file-deployment.json` 继续走既有配置来源，`storage.credentialsFile` 设为
`/var/run/agent-infra/file-storage/file-api-credentials.json`。如声明 `checkpoints`，
`checkpoints.credentialsFile` 设为 `/var/run/agent-infra/file-storage/checkpoint-api-credentials.json`。
这两个文件只读挂载到 Platform API，缺少 Secret 或键时 Pod 无法挂载，配置引用或内容无效时
API 拒绝启动。发布方在 namespace 就绪后、启用 API 文件数据面前独立供应此 Secret。第一阶段
bootstrap 可先创建 namespace。部署前先核对候选和回退清单中的 Secret 引用，再核对具名
Secret 的所需键。启用此引用时，两份清单中同 namespace 的 Worker 都须挂载由 chart 管理的
只读、不可变配置 Secret。会话 OAuth、Connection 安装、Workload 服务令牌和镜像拉取的引用
须可从挂载配置的字面量或本地常量读出。镜像拉取引用也可由已绑定的 `workloadInput` 在模块
顶层一次性用字面量设置 `policy.imagePullSecretName`。既有文件交换 origin 和 egress 赋值仍适用。
门禁拒绝无法静态确定的引用。Bootstrap 材料与 ACK 输入采集均不携带其数据。凭据经部署供应链
交付，不写入 Git 或共享预览输入归档。更换凭据时用新的 Secret 名触发 API 滚动，使文件数据面
在启动时重新加载。

文件 Actor 在每次交换时通过与浏览器会话相同的当前身份映射（部署对象暴露的 `resolveCurrentIdentity`）依据[当前员工目录和平台账号状态](../../packages/identity/README.md)重新解析，不复用浏览器会话或请求中的旧身份；目录、停用记录或组织快照查询失败时拒绝请求，停用账户以 `accountStatus: "disabled"` 拒绝。

附件和结果文件数据面只接受平台路径和 `X-Platform-File-Grant` Header。浏览器同时携带当前会话；Worker 同时携带服务身份。S3 签名地址仅用于平台内部上传，不返回给用户或 Runtime。

`readLimits` 按当前 Agent configuration revision 和 Channel 返回 Agent、Channel、deployment 三方声明；平台再次检查已验证 capability，取支持类型与大小的交集。声明需要版本和有效期，缺失或过期拒绝。S3 Adapter 对实际内容探测类型、计数并计算 SHA-256；支持的声明必须与部署选择的可验证格式一致。普通历史读取不以 Agent 运行状态或新的执行输入限制为前提。

### FileLimits 声明存储

三方声明保存在 Platform DB 的 `platform.file_limit_declarations`（迁移 `0060_file_limit_declarations.sql`），以 `scope` 区分 `deployment`、`agent`、`channel`；Channel 声明同时绑定所属 Agent。每条记录包含单调递增 `revision`、`expiresAt`、`maxBytes`、`mediaTypes`，以及最后写入者与时间。写入使用 `Idempotency-Key` 与 `expectedRevision` 比较并交换：`null` 创建，revision 不一致返回 409 且不修改任何事实；相同键与请求摘要的重放返回原记录。

Agent 与 Channel 声明通过 `/api/v2/agents/{agentId}/file-limits`、`/api/v2/agents/{agentId}/channels/{channelId}/file-limits` 写入，只有当前 Owner/Co-owner 或 system_admin 可以读写；Deployment 声明通过 `/api/v2/admin/deployment/file-limits` 写入，只有 system_admin 可以读写。部署声明选择 Platform DB 行而非部署常量：它同样需要 revision、有效期和审计，固定环境可以在不新增部署环境变量的情况下通过正式 API 配置，是否装配文件面仍由部署决定。所有路由拒绝 `Authorization` Header、查询串和调用方提交的主体字段；Actor 由服务端会话解析，已撤销的管理员在下一次请求即被拒绝。

`PlatformFileDeploymentV1.readLimits` 保留为部署覆盖点；缺省时 Platform API 装配用 Platform DB 读取器读取三方声明，并以 `agents.current_configuration_revision` 作为配置修订事实。读取器返回的修订与调用方已验证的配置修订不一致时装配层拒绝；`resolveFileLimitsV1` 继续执行三方交集，缺失、过期或空交集返回 `null`；声明读取不可用会拒绝请求而不是放行。

### 会话工作区检查点

正式 Pi 试点由 Platform API 文件数据面通过现有 S3 Adapter 接入部署指定的 S3 兼容云端后端，
本次采用 AWS S3，部署可复用已获授权的现有 bucket。版本控制作用于整个 bucket，检查点数据和
资格探测对象限于部署指定的独占前缀。启用前须核实桶级版本控制、条件创建、固定版本读取、
分页版本列举、精确版本删除、重放幂等与并发冲突。
[后端资格验证](https://github.com/AgoraIO-Extensions/agent-infra/issues/4988)记录差异与证据。
不满足现有 Adapter 合同的部署不可启用。

检查点的非当前版本生命周期规则只作用于检查点独占前缀，保留同桶其他业务前缀的对象及既有
生命周期规则。配置和验证规则时须保留当前和上一个检查点恢复链仍引用的所有版本。应用对账
负责按引用清理过期链，生命周期规则清理不再需要的非当前版本，两者的效果都纳入试点存储费用验证。

[#4992 的隔离 ACK 功能验证](https://github.com/AgoraIO-Extensions/agent-infra/issues/4992)
可使用部署方指定的独占、启用版本控制的 MinIO 测试存储。启用前须实测通过上述 S3 Adapter 契约，
沿用两条恢复链的保留保护和本节的最小凭据、可信存储 profile、恢复 init、精确 origin 及出站规则。
使用实际部署的 Platform API、Store、Worker、RuntimeHost、恢复 init、模型调用和文件数据面，
分别在轮中尚未确认本轮检查点时，以及轮末检查点已确认、终态尚未报告时删除真实 Pod。
回执记录实际存储后端、部署源码提交与镜像摘要、原 Pod 和替换 Pod 的 UID、恢复文件摘要、
确认与恢复序号、原轮次终态或证据缺失，以及未重投且无重复副作用的证据。
ACK 回执只采信现场运行，内存 Adapter 或本机 fixture 不计入。

该回执仅用于 #4992 的功能验收。正式 Pi 试点须完成上述 AWS S3 后端契约、生命周期和清理验证，
并按 [#4993 的试点门槛](https://github.com/AgoraIO-Extensions/agent-infra/issues/4993)单独取证。
推广仍须同时满足冷续接准备耗时、轮末检查点额外耗时、两个 Pod 丢失时点的恢复且无重复副作用、
以及计入非当前版本的存储费用门槛。

配置文件数据面的精确 origin 和出站规则后才可启用试点。签名地址和对象存储凭据留在平台
Adapter，RuntimeHost 与恢复 init 只能经 Platform API 传输。检查点操作使用会话专属
`file-exchange-token` 与[检查点用途授权](SPEC-agent-infra-M1-engineering-architecture.md#会话工作区检查点)，
沿既有受保护路径注入。部署分别设置检查点数据面的大小、时间和并发边界，支持工程合同规定
的恢复链和 PRD 配额，附件与结果文件的 FileLimits 继续单独应用。

ACK Helm 在 `configuration.enabled: true` 时从单个 `workspaceCheckpointProfile` 值生成
API 和 Worker 的配置模块投影，两端读取同名导出。使用外部配置 Secret 时 Helm 拒绝设置此值。
此值包含 `namespace`、已验证的 `templateImage`、带恢复入口的 Worker `initImage`、
`volumeBytes` 和 `ephemeralStorageBytes`。
两个镜像均为不可变 digest 引用，容量以字节为单位。临时存储额度须高于本地卷容量，
本地卷留出超限后清理的空间。配置随不可变配置 Secret 一起发布和回退。省略此值可关闭新分配
的检查点路径，已有分配继续使用原存储。其他部署也从同一份批准值生成两端的同名配置模块导出。
Worker 只接收这份非机密投影。对象存储配置和凭据保留在 API。

生命周期控制的内部入口使用相同 Platform API origin，复用 `runtime` 中的 Worker 签名验证公钥及
相应 Sandbox 服务认证。其用途以 [Runtime HLD §7.3.1](HLD-agent-runtime-M1.md#731-pi-检查点恢复与生命周期接口)
为准。

Platform API 的文件部署配置可添加 `checkpoints`，指定 `region`、已获授权的 `bucket` 和
检查点独占的 `prefix`，以及 `maxPartBytes`、`maxDeltas`、`maxDeltaBytes`、`timeoutMs` 和
`maxConcurrentTransfers`。自定义后端可同时指定 `endpoint`、`credentialsFile`。
`maxPartBytes` 允许 128 MiB 至 1 GiB，一个归档至多 128 段。该配置只限制新意图。
已有意图仍可按原分段清单完成上传和确认，已确认分段仍按固定版本读取。协议见
[文件数据面 OpenAPI](../../packages/contracts/artifacts/openapi/files.v1.openapi.json)。
受信控制面分发的 `X-Platform-Checkpoint-Operation` 与会话专属 token 一起使用，按凭据处理。
`full_required` 要求沿同一操作上传完整包。恢复元数据按链顺序列出归档与各段摘要和大小，
内容按整条链的从零开始段号读取。档案格式和工作区实测用量由受信 Host 与恢复 init 共同遵守。

Platform API 后台逐批重试持久化的退役对象。清理前在原对象键设置持久屏障，阻止先前获准的
PUT 在清理后重建对象。已确认归档退出两条恢复链后，只删除解除引用的固定版本。同键的其他
版本仍可按版本访问。未确认意图撤销后，列举并清理该意图的所有分段版本，包括已记账的分段。
清理成功后移除对账记录并保留屏障。
会话 V2 历史、执行详情及 SSE 仅在请求携带 `x-platform-workspace-checkpoint-events: 1` 时，
用 `execution.workspace_checkpoint` 发布已记账的轮次超限。会话历史按同一请求头提供超限、到期丢弃或
恢复失败的会话状态。旧 V2 客户端和任务读取沿用
`execution.detail` 事件形状。

### S3 契约探测

由部署提供独占且为空的测试前缀、endpoint、region、bucket 和该前缀的最小权限凭据。把
`endpoint`、`region`、`bucket`、`testPrefix`、`credentialsFile` 写入仓库外的私有配置文件。
测试前缀使用 Adapter 支持的单段形式并以 `/` 结尾。使用与实际部署相同的 S3 地址和凭据供应方式。

`credentialsFile` 直接引用既有的受保护 JSON 文件。探测默认从文件顶层读取
`accessKeyId`、`secretAccessKey` 和可选 `sessionToken`。凭据位于 `s3` 对象时，在探测配置中显式设置
`"credentialsObject": "s3"`，沿原文件引用读取这三个字段。endpoint、region、bucket 和测试前缀始终取自
探测配置。选择、文件或字段无效时，探测在发起请求前报告 `configuration_invalid`，不回退到默认云身份。
回执仅包含脱敏状态和原因码。

先在当前源码执行仓库构建，再设置 `PLATFORM_CHECKPOINT_S3_CONTRACT_FILE` 指向该私有配置
文件并执行：

```bash
pnpm --filter @agent-infra/object-storage exec vitest run src/s3-checkpoint-contract.test.ts
```

探测分别读回版本控制、确认能够列举版本并检查前缀为空。回执对每项能力记录 `pass`、
`failed` 或 `not_run`，并为未执行项提供固定原因码。它只包含这些字段、状态和原因。
SDK 直连和 Adapter 预签名上传的并发结果分别记录。Adapter 探测让两次异内容写入均进入
上传，再核对一个成功、一个冲突以及唯一保留的版本。

探测逐页读取并清理本次生成对象的版本和删除标记。写入结果不明时，已观察到的版本仍会清理，
`cleanupConfirmation` 保持 `not_run`。部署负责人须确认所有在途写入已结束，再清理并回读
该独占测试前缀，记录脱敏结论。确认之前保留该前缀供本次核查使用。

现有 Adapter 固定使用路径式寻址，部署需以原样运行的契约探测作为启用证据。本地 fixture
只验证开发行为，真实 AWS S3 后端资格由部署指定的目标取证。

AWS S3 的 `NoncurrentVersionExpiration` 按对象变为非当前版本的时间及所配规则筛选。
启用前须证明规则只覆盖已退出当前和上一个检查点恢复链的版本，再回读生效范围与保留期限。
[AWS S3 生命周期规则](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html)

### 停止会话的工作区保留

ACK 由部署方设置 `sessionWorkspaceRetention`。提供此对象后，Helm 将策略投影到 Worker 配置，
默认 `archiveAfterDays: 7` 和 `finalDeleteAfterDays: 90`。可按 Agent、Session、Sandbox ID
分别在 `retainedAgentIds`、`retainedSessionIds`、`retainedSandboxIds` 中增补保留名单。
启用前回读兼容该策略的 Worker 和 API，核对原保留名单并预演。归档还要求受信的
`workspaceCheckpointProfile`、可用的文件交换路径及版控对象存储。

同目录的 `sessionWorkspaceReclamation.mjs` 提供 `plan` 和 `inspect-retention`。两者只读。
`plan` 使用相同部署策略的 namespace、`minimumStoppedMs`、`archiveMinimumStoppedMs` 和保留名单。
输入使用获准的精确 Sandbox 名称数组，与 [operator 权限](SESSION-workspace-reclamation-deployment.md#生产-dry-run-数据库身份)
一致。PVC 候选带 Kubernetes 实际 UID 和 resourceVersion。转换登记意图前复核当前获准的 Harness
配置和未挂载状态。
`inspect-retention` 输入具名 Agent、Session、Sandbox 和 namespace，读取状态及审计。

## Worker 与恢复

### Runtime 文件交换注入

启用前先完成[旧 Runtime 镜像检查与迁移顺序](#启用前检查旧-runtime-镜像)。这是部署级开关，
Worker 不会根据某个 Agent 的附件能力自动跳过注入；只升级 Worker 或默认模板不能升级已有
Agent 固定的 Runtime 镜像。

Worker 只有同时拿到精确的 Platform API origin 与 runtime-auth service token 引用时，才向 Agent Pod 和会话 Sandbox Pod 注入这两个变量：

- `AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN=<exact origin>`：两类 Pod 取同一值。
- `AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN`：`secretKeyRef`，不是字面量。Agent Pod 指向 `runtimeAuthSecretRef`；会话 Sandbox 指向本 Sandbox 专属 Secret 的 `file-exchange-token` 键，值是 Worker 按本 Sandbox 分配派生的凭据，部署 token 不进入 Sandbox。派生规则见[工程 Spec §10.1.1](SPEC-agent-infra-M1-engineering-architecture.md#1011-session-owned-sandbox-权威与资源绑定)，Platform API 的校验见 [§15.4.2](SPEC-agent-infra-M1-engineering-architecture.md#1542-认证数据面与短期授权)。

来源为部署模块 `WorkloadRuntimeAuthV1.fileExchangeOrigin`，或固定环境的 `PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN`（Helm `platformWorker.fileExchangeOrigin`／本地私有环境）。两者同时提供返回 `PLATFORM_WORKER_FILE_EXCHANGE_DUPLICATE`；只给 origin 而没有 Runtime auth 返回 `PLATFORM_WORKER_FILE_EXCHANGE_CONFIGURATION_INVALID`；origin 不是精确的 `http(s)://host[:port]`（无路径、查询、片段、凭据；明文仅限集群 DNS 名称）同样拒绝。配置错误在写入任何 Kubernetes 资源之前发生。

文件交换的出站规则同样由部署声明。NetworkPolicy 是 allow-list egress，配置了 origin 时，部署还必须声明 Runtime 连接该 origin 时实际到达的目的地；Worker 据此为 Agent Workload 与会话 Sandbox 的 NetworkPolicy 各生成且只生成一条 TCP egress，端口取 origin 的端口（显式端口，或 `http` 80、`https` 443）。未配置 origin 时不生成这条规则。

- 部署模块：`workloadInput.policy.fileExchangeEgress = [{ destination, port }]`，只能有一项，`port` 必须等于 origin 端口。
- 固定环境：`PLATFORM_WORKER_FILE_EXCHANGE_EGRESS` 为目的地 JSON（Helm `platformWorker.fileExchangeEgress`），端口由 Worker 从 origin 推导。模块与环境变量同时提供返回 `PLATFORM_WORKER_FILE_EXCHANGE_DUPLICATE`。
- 目的地二选一：集群外 Platform API 的精确 IP（`{ "ip": "192.0.2.10" }`），或集群内 API Pod 的 namespace 与标签（`{ "namespace": "agent-infra", "podLabels": { "app.kubernetes.io/component": "platform-api" } }`）。不接受网段，也不接受空选择器。
- origin 经集群 Service 转发时，NetworkPolicy 按转发后的目的地匹配：集群外 API 写 Service EndpointSlice 中的 API 地址，集群内 API 写后端 Pod 的选择器；Service 端口与后端端口必须同为 origin 端口。
- 有 origin 而缺少声明、声明无效或端口不符，以及只有声明没有 origin，都返回 `PLATFORM_WORKER_FILE_EXCHANGE_CONFIGURATION_INVALID`，在写入任何 Kubernetes 资源之前发生。
- 目的地只来自部署声明。Runtime 输入、Owner env 和请求字段都不能增加目的地、改变端口或扩大这条规则；Workload adapter 对缺少或不匹配的规则按 policy 拒绝。

未提供 origin 时不注入两个变量，Runtime Host FileBridge 保持关闭，`capabilities.attachments` 为 false。只注入一个变量时 Runtime Host 以 `RUNTIME_CONFIGURATION_INVALID` 拒绝启动。Workload 不能通过自定义 `env` 添加 `AGENT_INFRA_RUNTIME_FILE_EXCHANGE_*`，命中即按 policy 拒绝。

令牌轮换：更新 deployment-owned runtime-auth Secret，并重启 Worker 与 Agent Workload；Platform API 的 `services[].tokenFile` 必须同时登记该令牌和允许的 Agent。会话 Sandbox 的派生凭据随部署令牌变化，Platform API 用同一登记令牌重新计算，无需另行登记。不得把令牌复制到 Pod env 字面量、Helm values、日志或错误。

已有会话 Sandbox：开启、关闭或修改 origin 会改变 Sandbox Pod 的 env 与 Secret 键，origin 或其出站声明的变化还会改变 Sandbox 的 NetworkPolicy。这些变化按 Spec §10.1.1 判为漂移（unknown/conflict），不原地修复，也不会自动替换。新建会话直接使用新配置；已有会话需对所属 Agent 执行一次停止再启动（管理意图，按原存储形态重建），或等空闲回收后由下一条消息恢复。部署配置了 Connection 投递时，漂移的 Sandbox 在替换前拒绝新 Turn（可重试）；未配置时仍路由到旧 Pod，旧 Pod 的 FileBridge 保持关闭。部署令牌轮换同样沿 §10.1.1 的受控停止与重建流程更新 Sandbox。检查点形态的计划轮换按
[受控删除前保存](SPEC-agent-infra-M1-engineering-architecture.md#会话工作区检查点) 保留原保存意图
所需的凭据验证材料，直至该意图收口。

已有 Agent Workload：同样的变化使 Agent Pod 的 env 或 NetworkPolicy 与期望不符，Worker 下一次监测判为 drifted，先关闭路由，再以新的生命周期修订原地替换 NetworkPolicy 并在原 PVC 上滚动重建 Agent Pod。重建完成前，该 Agent 的业务 Turn（含会话 Sandbox 上的 Turn）以可重试错误拒绝。

FileBridge 的交换、数据面读写或完成确认失败时，Runtime Host 向 stderr 输出一条 JSON 诊断：`code` 固定为 `RUNTIME_FILE_EXCHANGE_UNAVAILABLE`，另含阶段 `operation`（`exchange`、`read`、`write`、`complete`）、有界原因 `reason`（`unreachable`、`timeout`、`rejected`、`invalid_response`、`unconfirmed`、`failed`），以及适用时的 HTTP `status`、本模块的稳定错误码 `error` 与传输层错误码 `cause`（例如 `UND_ERR_CONNECT_TIMEOUT`）。诊断不含凭据、URL、路径、File Grant 或 Execution Grant。出站规则缺失时，典型表现是 `operation=exchange`、`reason=unreachable`、`cause=UND_ERR_CONNECT_TIMEOUT`。

### 启用前检查旧 Runtime 镜像

包含 [#3256](https://github.com/AgoraIO-Extensions/agent-infra/pull/3256) 的 Runtime Host
统一了配置读取和 FileBridge 的 origin 校验。更早的镜像可能拒绝集群内 HTTP origin，在部署
开启文件交换后直接退出。此处采用 #3277 的部署顺序方案，不改变 Runtime 校验或 V4 契约。

1. 保持文件交换开关关闭。使用正式管理入口盘点全部 Agent 的已保存镜像和生命周期状态，
   包括已停止、创建失败和暂时没有 Pod 的 Agent。需要数据库核对时，使用已配置的只读
   `PGSERVICE` 连接执行下列查询；不得导出完整配置、env、Secret 或会话正文。

   ```sql
   BEGIN READ ONLY;
   SELECT a.id AS agent_id, a.current_configuration_revision AS revision,
          app.status, app.desired_state,
          cr.configuration #>> '{source,kind}' AS source_kind,
          cr.configuration #>> '{source,templateId}' AS template_id,
          cr.configuration #>> '{source,imageDigest}' AS image_digest
   FROM platform.agents a
   LEFT JOIN platform.agent_configuration_revisions cr
     ON cr.agent_id = a.id AND cr.revision = a.current_configuration_revision
   LEFT JOIN platform.agent_applications app ON app.agent_id = a.id
   ORDER BY a.id;
   ROLLBACK;
   ```

2. 回读部署负责人指定的 kubeconfig 和 namespace 中的实际镜像。以下命令只读，不依赖
   当前默认 Kubernetes context；StatefulSet 包含零副本模板，Pod 列表同时覆盖已有会话
   Sandbox。它们补充上一步的数据库清单，不能代替平台权威状态。

   ```bash
   : "${FILE_CHECK_KUBECONFIG:?设置目标 kubeconfig}"
   : "${FILE_CHECK_NAMESPACE:?设置目标 namespace}"
   kubectl --kubeconfig "$FILE_CHECK_KUBECONFIG" -n "$FILE_CHECK_NAMESPACE" \
     get statefulsets -o json | jq '[.items[] |
       select(.metadata.labels["agent-infra.agora.io/agent"] != null) |
       {name: .metadata.name, replicas: .spec.replicas,
        images: [.spec.template.spec.containers[].image]}]'
   kubectl --kubeconfig "$FILE_CHECK_KUBECONFIG" -n "$FILE_CHECK_NAMESPACE" \
     get pods -o json | jq '[.items[] |
       select(.metadata.labels["agent-infra.agora.io/agent"] != null or
              .metadata.labels["agent-infra.agora.io/managed"] == "session-sandbox-v1") |
       {name: .metadata.name, uid: .metadata.uid, phase: .status.phase,
        images: [.spec.containers[].image],
        containers: [.status.containerStatuses[]? |
          {name, imageID, ready, restartCount}]}]'
   ```

3. 用发布 manifest/provenance 将每个保存及实际运行的 digest 绑定到 Runtime 源码提交，
   核对镜像包含修复；不要用 tag、发布时间或默认模板配置推断。已取得对应源码且无本地
   替换时，可从仓库执行下面的祖先检查作为基线证据；非零结果或来源缺失必须继续人工
   核查。祖先检查不证明没有后续回退，也不能替代该 digest 的真实 Runtime 文件能力验证；
   该 digest 的 FileBridge origin 行为用
   [不可变镜像资格](../../deploy/runtime/README.md#filebridge-origin-资格)单独证明；现场
   linux/amd64 digest 由该节的手动 workflow 在 GitHub 托管 runner 上执行。

   ```bash
   : "${FILE_RUNTIME_SOURCE_SHA:?设置已核实的 Runtime 源码提交}"
   git merge-base --is-ancestor \
     bf874ba01414c0de1a1700ea088c995b6f4a4114 "$FILE_RUNTIME_SOURCE_SHA"
   ```

4. 在开启文件交换前，Owner 通过正式配置/升级流程将旧镜像或来源不明的 Agent 迁移到
   已验证的新镜像，并回读保存 digest 与实际 digest 一致；暂不能迁移的，先通过正式生命周期
   入口停止，并确认其 Workload 和会话 Sandbox 已停止。禁止用直接缩容、删除 Pod/PVC 或
   修改数据库冒充停止。仍有未处理的运行实例时，不开启文件交换。停止的旧 Agent 在迁移
   验证完成前不得重新启动；新建 Agent 和回滚镜像也必须满足同一条件。
5. 完成盘点和处理后，才由部署负责人开启本地 `PLATFORM_LOCAL_FILE_EXCHANGE_ENABLED`
   或生产 `fileExchangeOrigin`，并同步前文要求的服务身份、出站声明和 API 文件配置。
   按前文的 Workload/Sandbox 漂移流程回读实际 Pod UID、digest、Ready 和重启次数，再用
   受控附件/结果文件验证真实往返。Pod Ready 不能单独签收文件能力；出现启动失败时停止
   扩大启用范围，由部署负责人按原配置回滚并复核已保存镜像，不放宽 origin 校验。

盘点、迁移或停止、启用后回读分别留存时间和版本证据。该检查不自动选择升级镜像，也不
执行迁移或停止；仅完成命令检查不等于已完成旧镜像的真实处理验收。

Platform API 对执行期文件访问的拒绝一律返回与对象不存在相同的 404 `RESOURCE_UNAVAILABLE`，只在 HTTP 运行日志的 `failureStep` 中记录被拒绝的检查：`file_exchange.grant`（V4 Grant 验签、issuer 或签名 Worker 身份）、`service_identity`（服务凭据缺失或不匹配）、`credential_scope`（执行当前的 Sandbox 分配缺失、未就绪或不可读）、`conversation`、`execution`（终态或停止中）、`delivery_fence`、`task_authorization`、`boundary`、`authorize`（会话授权或主体不一致）、`limits`（已验证能力或三方限制声明不可用）、`file`（文件、allowlist 或执行状态的文件 Core 判定）与 `store`（均以 `file_exchange.` 为前缀）。Platform DB 驱动错误先记为 `store.query` 并带 `sqlState`。日志只含固定步骤名与错误类名，不含 token、Grant、URL 或对象引用。执行在 Worker 调用 Runtime 前已 write-ahead 为 `unknown`，该状态不是终态，附件读取与结果写入照常授权（#3307）。

`createWorkerFileClientV1` 提供输入读取与结果写入。它使用 RuntimeHost 已验证的原始 V4 Execution Grant 调用 `RuntimeFileExchangeRequestV2` 交换入口（`schemaVersion=2`、`executionGrant`、操作、单一文件引用或结果描述、幂等键），随后携带文件 Grant 与服务身份传输字节；不接受调用者指定的对象键或存储地址。旧 V1 自报身份 wire 继续被拒绝。原 Grant 仅证明执行委托范围，交换后的当前授权由持久 Conversation、Execution、generation、delivery fence、停止/终态和 `task_authorization_records` 决定，File Grant 有效期取部署 `accessTtlMs`。实际 Driver 文件桥接不属于本模块。

结果写入的 `idempotencyKey` 标识永久不变的写入意图。访问到期后，调用者可传入新的 `accessIdempotencyKey` 换取该意图的新临时权限；不要换一个意图键重试同一结果。已确认对象只允许重放完成确认，不能重新上传或覆盖字节。执行终态、撤权或代次变化仍拒绝执行授权。

部署在 `PlatformWorkloadWorkerOptionsV1.files` 提供清理配置后，现有 Worker 轮询同时执行文件对账并在停止时关闭其 Store。独立调度也可调用 `createPlatformFileReconciliationWorkerV1(...).runOnce()`，并在退出时调用 `close()`。单次最多处理 `batchSize` 个过期意图及一个不超过同一大小的对象版本页，`batchSize` 为 1–100。数据库保存扫描游标，协调锁避免多 Worker 同时推进；失败页保持游标供重试。`orphanGraceMs` 由部署政策设置，避免过早处理新对象。

协调器标记过期未完成上传，按确切对象版本删除孤立、失败、过期或已标记删除的对象，保留文件记录防止引用复用。迟到写入在后续扫描中再次清理。已确认历史文件不因 Agent 停止、升级、重启、停用或执行结束被清理。正式历史的保留由部署政策负责，本模块没有用户删除或会话导出接口。

## 验收

使用仓库固定的 Node／pnpm 工具链。完整 `pnpm test` 包含文件的真实 HTTP／PostgreSQL／MinIO 验收；单独执行 `pnpm test:file-authority` 前需构建 workspace 依赖。

测试创建随机命名、仅绑定 loopback 的独立容器，并仅回收这些容器。Fake 与 S3 使用同一对象契约，测试覆盖版本固定、重放、并发、过期、对象缺失、冲突及重复清理。平台联测覆盖上传、下载、结果写入、同入口跨用户拒绝、撤权与旧代次拒绝。V4 文件交换另覆盖签名伪造、错误 issuer/Worker/audience、控制用途、非 allowlist 文件、终态、停止、撤销的 `task_authorization_records`、fence/generation 变化，以及可读与不可读文件一致的 404。FileLimits 声明另有 PostgreSQL 集成测试覆盖持久化、revision 比较并交换、幂等重放、过期与配置修订失配；HTTP 路由测试覆盖 Owner、非 Owner、已撤销管理员、过期声明与 revision 冲突。

发布验收记录只保留 source commit、配置版本、对象存储实现／镜像 digest、测试命令和结果。禁止记录文件正文、服务凭证、JWS 或内部签名 URL。测试通过不替代后续文件消费者整装与人工验收。

[#3064](https://github.com/AgoraIO-Extensions/agent-infra/issues/3064) 的自动化覆盖包括builder 的合法装配、缺字段／未知字段／相对路径、非 Ed25519／公私钥不匹配／重复密钥、令牌与私钥脱敏、凭证文件严格解析；Worker 的 origin 注入、Secret 引用、半配置／重复／非法 origin、Workload 自带变量拒绝；Runtime Host 的双变量与精确 origin 校验；Helm 渲染与 schema。这组测试未执行原多模板文件 E2E、固定环境浏览器上传／下载／结果写回或生产 S3 与 NetworkPolicy 可达性检查。
[原文件面整装](https://github.com/AgoraIO-Extensions/agent-infra/issues/3060)只说明对应版本，不能扩大[当前模板范围](../prd/PRD-agent-platform-M1.md#4-标准模板)。

会话 Sandbox 注入（#3276）的自动化覆盖：Sandbox 的 origin 与 Secret 引用注入、未配置不注入、非法配置在写入前拒绝、Pod 与 Secret 中无部署 token、开关文件交换判为漂移并经管理停止/启动重建；Platform API 的 Sandbox 派生凭据接受，以及部署 token、另一 Sandbox、旧 fence、未就绪分配的拒绝（含 PostgreSQL 联测），Agent 级执行的登记令牌路径不回归。固定环境的带附件 Turn 与结果文件回传见[原验收记录](https://github.com/AgoraIO-Extensions/agent-infra/issues/3230)。

出站声明（#3289）的自动化覆盖：Agent Workload 与会话 Sandbox 的 NetworkPolicy 在配置 origin 时只多出一条到声明目的地、origin 端口的规则，未配置时没有；缺少、无效、端口不符、网段、多目的地、重复来源及只有声明没有 origin 均在写入前拒绝；Runtime 输入换端口不能扩大规则；Helm 渲染与 schema；本地 `platform.sh` 写入 API 的 kind 地址并在地址变化时重新升级 Worker；Runtime Host 诊断用哨兵值确认不含凭据、URL 与 Grant。在目标环境另核新会话 Sandbox 到 origin 的可达性，以及 Worker 其他端口与对象存储仍不可达的负向结果。

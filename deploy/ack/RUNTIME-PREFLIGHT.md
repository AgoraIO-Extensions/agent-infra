# ACK Runtime 隔离预检

按[部署目标](../README.md)区分现有安装、预览和重建。以下多模板批次说明原执行器的数据格式。
[1.0 Codex](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)不为补齐批次运行其他模板。

M1 的 Paseo SDK 轻量路径遵循 [ADR-0056](../../docs/adr/0056-lightweight-paseo-sdk-magic-sandbox-m1.md)。
Shell 和 NetworkPolicy 分别记录实测能力。标准 Codex Native 依
[工程 Spec §11.2](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)
核对目标 Pod 的已选模式、专属资源和 Pod 安全上下文。对 `container-boundary` 核对 Worker 签发、
Host 验证的 HMAC scope、同一 Workload 的 signed readiness 及 Provider `workspace-write`。
缺少边界输入时拒绝启动。验收仍需真实 Codex 工具、本人正向及跨 Session 负向证据。

## 模板预检缓存状态

从完整的派单源码运行以下只读入口，使用调用方已选定的部署数据目录和干净、已构建的 App 源码。
受保护的生产调用从本次派单提交的 `workload-capacity.ts` 取得容量校验器。命令核对生产工作流、
受保护 main、完整提交和已验证的 Git 树，支持没有 HEAD 的派单归档。校验器及其源码依赖须来自同一棵干净的派单树。
普通缓存状态读取可以从未安装依赖的派单目录启动。已选 App 仍提供渲染、资源绑定、模板验证和配置读取依赖，
其原有模块及接口检查仍生效。历史独立读取和非生产沿用既有取源。

```bash
node deploy/ack/template-preflight-cache-status.ts \
  --deployment-root /path/to/selected-deployment --env prod --cache-status \
  --rendered /path/to/selected-render.yaml
```

命令沿用部署目录的发布解析。生产缓存读取配置模块的原文本，只有存在镜像标记时才读取绑定并替换标记。
API、Worker 和缓存结果共享同一个发布目录选择。已有发布目录缺少绑定时结束检查。基础绑定仍支持内嵌
Codex，缺失 Registry 时沿用公共发布地址。预检保留安装占位符及其他文本，也不会执行配置模块。
指定 `--rendered` 时按所选清单识别计算架构和留存 SDK 目标。
留存容量的原件、实测、候选和验证证据使用同一套关联校验。只有选中双计算 SDK 规划的路径才读取相应的受保护工具。
留存 SDK 的 registry 输入沿用部署仓库的 #5530 解析入口，受保护 SDK 尝试台账仅执行读取。
受保护工具缺失、来源变化或其所需依赖缺失时，命令拒绝给出缓存状态。
私有部署脚本原有容量导入位置沿用 [ADR-0069](../../docs/adr/0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) 的迁移例外，
由正式接线分别替换。
成功时 stdout 输出一行 JSON，含当前和留存结果是否可复用、是否属于同一安装、相对证据文件表及容量输入哈希。
当受保护工具可用时，结果还包含工具协议版本和仍需测量的元组。`--force` 或
`AGENT_INFRA_PREFLIGHT_FORCE_RETAINED=1` 将留存普通目标加入待测列表，`AGENT_INFRA_PREFLIGHT_FORCE_CURRENT=1`
将当前目标加入列表。失败时退出码为 `2`，stderr 仅输出 `TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE`。

## Session 独立 executor

[独立 executor 方案已停止](../../docs/adr/0041-propose-credential-free-codex-session-executor.md#状态)。本节保留原提案的配置和测试语义。
原方案复用 Session Pod，由独立无凭据容器执行命令与文件 I/O。
示例属于原 Worker 私有模块的 `policy`，旧 `codexContainerBoundaryEnabled` 不启用该模式。

```typescript
codexSessionExecutor: {
  resources: {
    requests: { cpu: "250m", memory: "256Mi" },
    limits: { cpu: "1", memory: "512Mi" },
  },
  tmpSizeLimit: "128Mi",
  // 与该 release 的 Session ECI admission / Runtime image 架构一致。
  placement: { architecture: "amd64" },
}
```

资源值只是格式示例，须按真实执行负载批准。`placement` 是可信部署输入：未配置时不添加调度字段；
ECI 使用精确架构/virtual-kubelet selector 与 provider toleration，RuntimeClass 则显式设置
`runtimeClassName` 并跳过 ECI 字段。它必须与该 release 的实际准入策略一致，漂移仍拒绝。控制容器与 executor 的 limits 总和进入 Store
资源费用；部署须提供新资源摘要对应的足额 `resourceCosts`，缺失或低报在启动前拒绝。
首版不接受该模式的预留 reserve，须使用正式分配的新 Session；旧 reserves 不被升级或冒名采用。
API/Worker/Runtime 镜像和配置仍沿正式 bootstrap/deploy/runtime-inputs 流程交付。

保持普通节点继承调度时，四个预检 job 与 executor policy 均省略 `placement`，不临时增加
selector、toleration 或 RuntimeClass。沿既有 `expectedNodePrefix` 字段填写本次可信目标的
完整节点名；该分支要求实际调度节点精确匹配，并回读其 UID、Linux/amd64 架构。调度到其他
节点或被注入 ECI 字段均拒绝；显式 ECI 分支保持原 selector、provider toleration 和已启用的严格缓存准入门禁；
未启用严格缓存准入时的报告口径见[工作流 Spec §10.1](../../docs/architecture/SPEC-ai-native-development-workflow.md#101-ack-镜像缓存部署)。

普通节点分支和下文的 RuntimeClass 分支是通用能力，只适用于已证实际执行 NetworkPolicy 的
环境。本 ACK 的 ECS 节点使用 flannel，不执行 NetworkPolicy，不能用于正式 Agent 或 Session
的准备与采用；正式 job、executor policy 和 Worker placement 都使用显式 ECI 分支，并满足
[工程 Spec §10.1“运行形态与调度”](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)
的执行证据门禁。

正式 `template-preflight` 的四个 job 与容量输入必须声明相同的 `resourceProfileRef`、
`resources`、`codexSessionExecutor`、`storageSize` 和 `storageClassName`；已有
`workspaceSnapshotEgress` 也属于资源摘要，不能在发布时省略。未声明 executor 的旧 job
继续沿原单容器路径，不得拿它的测量回执启用新模式。

控制容器的 `resources` 和 `expectedResourceLimits` 保留完整 CPU、memory 及已声明的
`ephemeral-storage`，四 job 不得混用不同声明。executor/init 仍只接受原 CPU/memory 资源。
原 portable 资源摘要和费用公式不变；新模式另逐项比较控制资源的完整键集与等值数量，
容量回执字节摘要和 mounted Worker 检查共同绑定声明。缺失、额外键或数量漂移均拒绝，
不能用相同 portable 摘要掩盖 ephemeral-storage 差异。预检 Pod 的布局回读只比对 CPU 与内存，见
[工程 Spec「预检 Pod 布局回读」](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#预检-pod-布局回读)。

启用新模式的 Codex job 创建独立、带 ownership 的临时 PVC、初始化容器、控制容器和 executor，
绑定固定的合成 Conversation 与代次。模型凭据只在控制侧；实际 Pod/PVC、初始化终态与
容器实例回读匹配，且 Pod 通过上述 Spec 条款的白名单比对后，才生成容量回执。回执同时保存共享资源摘要、控制与执行容器
资源及派生费用；其他模板仍为单容器，其摘要绑定同一部署策略，费用只证明自身实际布局。
新容量 job 还须声明获准的 `modelEgress` 和 `dnsEgress`；模型出口只接受精确 IP 与模型
端口，DNS 只接受精确 IP 或非空 namespace/Pod 选择器。预检创建独立 ServiceAccount 和
默认拒绝入站、出站的 NetworkPolicy，只放行这些出口。ECI 添加的 region/zone 标签须在
`allowedPodTopologyLabelValues` 中明确允许。结束后只清理本次拥有的临时资源。
该独立预检只提供模板与容量证据，NetworkPolicy 回读不代表数据面隔离或真实业务 Session 验收。

已有环境先从当前 release 只读采集候选，保留历史绑定和无关配置键。新增 owned 配置 Secret
名称并在候选 values 中绑定，经正式 `bootstrap-inputs`、Helm `deploy` 和 `runtime-inputs`
采用；既有数据库使用 `initializeDatabase=false`。发布门禁与部署后 mounted-capacity 检查
使用同一资源摘要，并核对 Worker 实际加载的 executor、快照出口和存储策略。不能手工改摘要、
补造测量或覆盖旧状态绕过资源不足与配置漂移。

首次采用 executor 使用既有空 reserve `profiles: []` 冷分配路径，保留历史成本与 charge，
追加新布局的足额成本。已有 reserve 由 Worker 正式退休并回读；活动或 unknown 未收敛时
停止采用。非空旧 reserve profiles 与混合资源摘要仍拒绝，不删旧成本或手工改 Pod/PVC。

Worker 创建精确工作区 `subPath`，只向控制容器注入签名绑定及派生服务 token；executor 不拿
Host Secret/PVC 根/历史或模型凭据，不共享 PID，只有固定 loopback 执行端点。
受信启动程序在业务开放前完成独立合成目录的执行/读写检查；readiness 只读核对绑定、实例和活性。
断连使当前实例准入永久失效，不自动重连为原执行担保。正式 Worker 替换准备须先通过 Store
停止回执、执行占用和保留 PVC UID 校验；只有同一 Conversation/代次的全部既有工作均为已知
终态，且本次已验证绑定的 resource fence 更高时，Driver 才更新执行边界要求并恢复后续新 Turn。
旧操作、历史和事实不改写；unknown/在途不据新实例补造终态。同 fence 替换会被持久 epoch
拒绝，不能删除该记录、手工改 PVC/DB 或重复投递命令来恢复。

采用前须在目标同版本镜像上完成真实 shell/patch/图片与搜索、凭据/进程/文件/跨 Session 负向、
取消/后台进程/重启恢复，以及 Web/企微和 PNG/PDF 字节/hash 验收。配置、Pod Ready 和离线
模型替身均不能代签。其他模式按各自准入要求验收。

## Cluster-provided RuntimeClass

当当前节点/ECI 不支持 bwrap 所需的 user/mount/pid namespace 时，部署可以为 Session
Sandbox 选择一个由集群管理员提供的 `RuntimeClass`（例如 ACK Sandboxed Container V2/runV）。
在私有 values 中设置 `sessionRuntimeScheduling.runtimeClassName` 后，Admission Policy 会给
受管 Session Pod 注入该 RuntimeClass 和架构 selector，并跳过 ECI `virtual-kubelet` selector
与 toleration。Chart 不创建或伪造 RuntimeClass handler；handler、专用节点池、RuntimeClass
调度规则和 NetworkPolicy 能力由 SRE 提供。RuntimeClass 节点池同样须满足上文的执行证据门禁，
提供方证明前不作为本 ACK 的正式运行形态。

启用前须核对 RuntimeClass 提供方支持的集群版本。
[ACK runV 支持范围](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/user-guide/overview-10/)
当前列出 Kubernetes 1.16–1.34，而本 Chart 的 Session 准入策略要求 1.36 及以上；在提供方确认
目标版本兼容前，不能把 `runtimeClassName: runv` 示例视为该版本可部署方案。

该模式的独立探针使用同一 pinned image 和安全上下文创建短生命周期 Pod：设置
`ACK_RUNTIME_CLASS=<cluster-runtime-class>` 后运行
`node deploy/ack/runtime-isolation-preflight.mjs`，脚本会执行
受限的 bwrap namespace 探针。该探针必须指向明确的 RuntimeClass 目标，只验证该实际
Pod 的 namespace 能力，不注入模型凭证。原 Session 的 namespace 失败保留为失败，
直至在原验收范围取得可核实的成功回执。

该模式仍使用 Worker-owned `container-boundary`、专属 PVC/ServiceAccount/Secret、non-root、
只读 rootfs、drop ALL、no-new-privileges 和 RuntimeDefault。启用前必须用相同 pinned Runtime
image 和安全上下文执行真实 bwrap/user/mount/pid namespace、工作区写入、跨 Session 隔离、
网络拒绝、取消/重启 probe；通过后再执行真实 Codex 模型和 PNG/PDF 字节/hash 验收。仅有
RuntimeClass、Pod Ready 或 handler 配置不能代替 capability probe。ECI image cache admission
与 RuntimeClass 模式不能同时启用。

镜像使用正式 `deploy/release/build-images.mjs` 或 `publish-images` workflow 的产物，
从发布 receipt 选择节点架构对应的 OCI image manifest Digest。不要使用 tag、multi-arch
index 或临时简化的 Dockerfile。每个模板仍需同一 image/Driver/configurationRevision 的真实
模型验证记录；模型端点和 Key 通过已有私有配置及 Secret 交付。

在仓库外的环境文件设置 `ACK_KUBECONFIG`、`ACK_RUNTIME_IMAGE`（完整 `repository@sha256:…`）
与 `ACK_NAMESPACE`，并将 `runtime_class` 设为本次验证的 RuntimeClass。私有镜像可设置 `ACK_IMAGE_PULL_SECRET`。需要指定节点时，设置
`ACK_RUNTIME_PLACEMENT_FILE` 指向仓库外 JSON；它只接受 `labels`、`annotations`、
`nodeSelector`、`tolerations`，内容须与待部署 Runtime 的实际调度条件一致。

```bash
ACK_RUNTIME_CLASS="$runtime_class" ACK_RUNTIME_DRIVER=codex node deploy/ack/runtime-isolation-preflight.mjs
```

脚本使用与目标 Runtime 相同的安全上下文运行 namespace 探针。调度、拉取、工具或内核
失败均返回非零；结束前核对 ownership 再清理。namespace 应预留 1 CPU / 2 GiB limits 配额。
回执记录实际 Pod UID、节点、可读的内核版本和失败阶段。网络、模型和用户业务流程单独验收。

ECI 的 NetworkPolicy 需要 ACK 的 Poseidon 支持，ECS 的 Terway 配置不能替 ECI 生效。
部署方须按[阿里云 ECI NetworkPolicy 文档](https://www.alibabacloud.com/help/en/ack/serverless-kubernetes/user-guide/using-the-network-policy-networkpolicy)
启用组件，并实际验证已知可达目标在 deny-all 后不可达、放行后恢复。仅创建 NetworkPolicy
对象不能证明隔离成立。ESSD 持久卷还须满足 StorageClass 最小容量及 namespace quota。

## NetworkPolicy 执行证据门禁

`preflight.sh`（`deploy.sh` 与 `redeploy.sh` 都会调用）在渲染 chart 之后、读取部署依赖之前运行
`deploy/ack/networkpolicy-enforcement.mjs`；`redeploy.sh template-preflight` 在创建模板 Pod 之前
先渲染 chart 再运行它。规则见
[工程 Spec §10.1“运行形态与调度”](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)。
预检读取证据文件和本次渲染结果，用 `kubectl get` 核对 namespace、`kube-system`、
Node 与带 `agent-infra.agora.io/agent` 标签的 StatefulSet/Deployment/Job。它不读取探针目标
Pod 或原 NetworkPolicy（探针对象已删除），不创建探针，也不写集群。
旧 Native 模式任一输入缺失或不符都以退出码 2 失败，stderr 只输出固定原因码，不输出凭据或对象正文。
混合部署保留适用的 Native 门禁。Helm 选用 ACS 时，独立 Codex SDK 预检先核对唯一 Job 的
算力、transport、镜像和安装目标。未提供网络探针回执时，该次测量记录网络能力为 `unknown`；
提供回执时继续校验。独立 SDK 预检根据实际 Job 的 transport 渲染轻量模式，
不能用期望文件替实际部署选择放宽门禁。

普通 ACS 发布的 `deploy.sh` 和 `redeploy.sh deploy` 使用本次升级的 Helm 参数渲染，再将该清单交给预检。
预检读取仍能写入的 Worker，以及现存的 Agent 控制器和 Session Pod、StatefulSet。每个候选节点须有上述资源可使用的每种算力的回执。
ACS 切换时，预检读取目标配置 Secret。对仍可接单的 Worker Pod，部署账号使用已有的 `pods/exec` 权限在指定容器内用 `sha256sum` 核对 `/app/dist/configuration.mjs`。启用模板自动发布时，同一次回读还核对 `/app/dist/template-publication.mjs`。预检只接收摘要，并在回读后核对 Pod UID、容器 ID 和 Secret 版本。可变 bootstrap Secret 与不可变 Secret 均按实际挂载核验。配置不一致或 Pod 暂时无法回读时返回 `ACS_WORKER_MOUNT_UNPROVEN`。旧镜像变更时，本地 Docker 在关闭网络的只读容器中调用该镜像的网络策略函数，核对实际模板摘要。

生产 Worker 的业务模块需要运行包或凭据时，可在同一配置 Secret 提供独立的 `worker-network.mjs`。
Helm 将网络字段核对附在原业务配置末尾。实际 Worker 在开始接单前核对两者的选择器、出站、快照和网关字段，差异返回 `WORKER_NETWORK_CONFIGURATION_MISMATCH`。
预检核对 chart 的校验代码和只读挂载，在隔离进程中加载同一份网络模块。回执绑定业务配置、网络模块和已挂载的依赖摘要。

生产发布执行器使用 `--acs-rollout` 对目标清单和现存写入方重新核对。显式回滚使用指定 Helm revision。
升级使用 `--atomic` 时，还须读取 Helm 失败后会恢复的最近一次成功 revision。在写入前分别核对升级与恢复所需的算力、网络策略和逐节点回执，每次结果绑定两份清单的摘要。
部署执行器从现有发布 Secret 的 `evidence.json` 读取升级回执。如果自动恢复需要不同的回执，可由同一 Secret 的 `rollback-evidence.json` 提供。
目标、恢复版本和现场均已证实没有 ACS 时，ACS 预检返回 `NO_ACS_ROLLOUT`。

Session 可以在 Pod 已删除后按原 allocation 恢复。普通发布的 Kubernetes 准入策略在重新创建 Pod 时核对原算力。
需要保留另一种算力恢复能力时，可在探针计划的 Helm values 设置 `sessionRuntimeScheduling.retainBothComputes=true`。
两个发布入口读到两种算力的回执时会按 Session 的架构、缓存和保护配置保留可用后端，并逐节点验证。单一算力回执仅允许对应算力创建 Session Pod；
另一算力上的原 allocation 和 PVC 可在覆盖其算力的发布后继续恢复。Helm 可能先启动新 Worker，再安装新的 Session 准入策略。现场尚未限定恢复算力时，即使旧副本已排空，切换窗口也须有两种算力的逐节点回执。缺少回执时返回 `EVIDENCE_REQUIRED`、
`networkPolicy: unknown`、渲染摘要和现场资源数。普通 SDK 业务操作的准入由
[#4539](https://github.com/AgoraIO-Extensions/agent-infra/issues/4539) 的 AC-6 跟踪。

在 [#4405 隔离 SDK 试验](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#隔离环境的-sig-core-冷启动试验)中，
使用 `sigCorePilot: new` 并将 `sigCoreSdkTrialImage` 设为该次发布的官方 Codex 完整镜像引用。
`redeploy.sh deploy --codex-trial`、`template-preflight --codex-trial`、`runtime-inputs --codex-trial`
分别部署、验证单个 Codex 模板和发布验证结果。部署和模板预检缺少 NetworkPolicy 执行证据时，
核对 `ACK_TRUSTED_TRIAL_TARGET_FILE`、本次源码及镜像清单、Worker 配置与现场资源；
只接受该试验首次建立业务资源前的状态。回执记录 `networkDataplaneVerified: false`。
提供证据文件时仍按下文验证该文件。专用 namespace 中的直接预检也会读取 Worker 的实际绑定。
停止新分流时，在同一发布版本上设置 `sigCorePilot: drain`，保留原 `sigCoreSdkTrialImage`。
已有 Core 会话沿原 Sandbox 模板恢复，新会话使用普通部署的准入和调度。
切换使用普通部署入口及目标环境的 NetworkPolicy 执行证据。排空试验会话后，设置 `sigCorePilot: "off"` 并清空镜像引用。

### 原 #4405 安装的受保护 drain

在原隔离安装已采用 Codex 恢复候选后，通过 [原维护 workflow](../../.github/workflows/maintain-ack-4405.yml)
操作 `ack-community-m1-4405` 中的 `ack4519-d215`。派发固定命令，沿用受保护 main、
`ack-4405-maintenance` Environment、OIDC 身份和串行队列。执行期间保留 Helm 历史，
冻结其他发布、回滚和裁剪操作。每次运行核对当前执行器的完整提交与 Git tree，
计划和执行分别记录本次来源。

发布者从当前实际已采用的 Helm 记录读回 revision、Secret UID 和编码记录 SHA-256，
通过具名 `ack4405-maintenance` Secret 的 `core-drain.json` 提供
`{schemaVersion: 1, revision, releaseUid, releaseSha256}`。摘要带 `sha256:` 前缀。
沿用现有的原安装身份和 `codex-recovery-adoption.json`。
计划和执行通过同一个原目录通道读取当前 Codex 发布。发布者在
`ack4405-maintenance` 的 `core-drain-catalog-pod.json` 中交付
`{schemaVersion: 1, podName, podUid}`，绑定原 API 的一个 Ready Pod。
目录读取前后核对 Pod、ReplicaSet、原 Helm API Deployment、镜像与挂载。
专用 Opaque Secret `ack4405-core-drain` 归同一安装，初始无 data。
其 `operation.json` 保存计划来源、证据、审批摘要和原操作状态，
发布者复核后以 `approval.json` 交付 `{schemaVersion: 1, planSha256}`。
通过私有渠道读取证据与供给，公开回执只保留结果和绑定摘要。

1. **`plan-core-drain`** 从当前 Helm 记录的 chart、values 和 manifest 渲染候选并检查所有已管理对象。
   按原 Worker 发布回执和 Pod 装配选定单一不可变探针镜像，锁定原采用回执的 UID、资源版本及数据摘要。
   同一保护窗口内，为探针计划内的每个可落节点创建具名目标、Worker 来源、非 Worker 来源和原策略。
   三个 Pod Ready 后依次记录 `allow`、`nonWorker`，以临时 deny-all 替换该组原策略记录 `deny`，
   复建原策略、撤回该组 deny-all 后记录 `recovery`。
   使用现有探针工具组装证据，按 UID 和资源版本清理本次创建的对象，确认无残留后通过普通 ACK preflight。
   只保存通过的计划，由部署 owner 和非实现 lane 复核原节点、配置、证据、期限及计划摘要。
2. **`drain-core`** 核对已批准计划，重读原 release、现行目录采用、全量 Helm 对象和依赖，
   再以原证据运行普通 ACK preflight。按具名操作槽的 UID/资源版本登记尝试并回读，
   实际 Helm 写前再次运行普通 preflight，核对前驱、后继缺席、所有原对象与依赖、操作槽及证据时效，
   最后复读原采用回执。回执缺失或 UID、资源版本、数据摘要有变时停止 Helm 写入，保留原尝试供查询。
   Helm 值只切换 `sigCorePilot=drain`，保留获准 SDK 镜像、配置和原来源。
   写后核对原对象 UID、后继记录、API/Worker rollout、普通调度策略与原 PVC。
3. **`core-drain-status`** 只读查询同一计划、探针清理状态、原尝试与后继 release。
   发生超时、断线或不完整回读时先查原操作。已登记的 Helm 尝试禁止重新提交。
   探针状态分别保留原样本观察结论和清理确认。相反观测须经采样后复读确认目标 UID
   和未重启才记为失败；测量错误、目标不可读或漂移记为待核实。
   探针创建响应未确认时，状态记录剩余对象数量，由原发布者核对本 run 的归属和 UID 后清理。
   尚未登记 Helm 尝试的过期或中断计划，在原探针全部消失后可显式重新派发 `plan-core-drain`。
   新计划须重新测量并复核其摘要。

维护身份只读原命名空间、具名 release/供给/配置/依赖与原 PVC，按预检读取节点及原 namespace 调度视图。
操作槽仅对此具名 Secret 使用 get/patch。计划和执行时重新开原目录短时读取权限，
计划和执行读取具名 `ack4405-codex-candidate-receipt`。目录通道只授予上述具名 Pod、
所属具名 ReplicaSet 的 get 和该 Pod 的 `pods/exec` get/create，供 kubectl 的 WebSocket 和 SPDY 传输。
Pod 更换时先复核新 Pod 的归属，轮换具名权限和 UID 供给后再执行。完成后撤回新增目录权限，
`core-drain-status` 不依赖目录 exec。

计划和执行的服务端 Helm dry-run 在渲染前都需要在原 namespace list Helm 历史 Secret。
Helm 以 release 名和 owner 标签过滤查询；这一 namespace 级 list 无法用 RBAC 缩成标签权限，
按原首次装配方式短时授予，在相应阶段结束后撤回。计划不需要 Helm 历史或受管对象的写权限。
状态查询的 Helm 历史读取只涉及具名前驱和后继 Secret。

临时探针在计划窗口内使用原 namespace，授予本次 Deployment、来源 Pod 和 NetworkPolicy 的
create、具名 get/delete。目标 Deployment 和来源 Pod 就绪等待及三种资源的删除等待
使用具名 get 与带 `metadata.name` selector 的 list/watch。仅本次具名来源 Pod 使用
`pods/exec` get/create。计划和探针状态查询按本 run 标签 list Deployment、ReplicaSet、Pod
和 NetworkPolicy。采样按本 run 和节点选择器定位目标 Pod。
Kubernetes RBAC 的 create 和按标签 list 无法按名称限定。发布者在短时窗口通过准入约束限制创建，
要求 `np-probe-<runId>-n<index>-` 名称前缀、对应的 run 标签及渲染对象范围，禁止 PVC 和 API token。
清理按 UID 与资源版本条件删除已确认创建的对象，回读确认全数移除。临时写权限和探针 exec 随计划窗口撤回。

审批后的 Helm 写手按原首次装配方式补充独立、短时写权限和既有准入限制，窗口结束撤回。
Helm 创建预期后继并更新具名前驱和后继，保留历史。准入约束把创建限定为本 release 的
预期历史及对应准入 pair。
Deployment patch 仅限 `agent-infra-api` 和 `agent-infra-worker`。
Helm 3.18.5 会对原具名 `ack-community-m1-4405-session-eci` 的 MutatingAdmissionPolicy
和 Binding 重送原 release ownership metadata，需在窗口内授权这两个原对象的具名 patch。
新建的 ValidatingAdmissionPolicy 及 Binding 名称为 `ack-community-m1-4405-session-network-compute`。
这些集群对象只面向原 namespace。身份不承担 Session 生命周期写入或 PVC 删除。
普通新会话受理、原 Core 会话恢复、保留卷和最终回收仍按 [#4520](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520) 现场取证。

### NetworkPolicy 证据

探针何时重跑、其余部署做哪些静态检查、残余风险，只在工程 Spec 该条维护，本节只写文件字段与拒绝条件。

| 环境变量 | 内容 |
| --- | --- |
| `ACK_NETWORKPOLICY_EVIDENCE_FILE` | 已批准的执行证据，`kind: agent-infra-networkpolicy-enforcement-evidence` |
| `ACK_BOOTSTRAP_INPUTS_FILE` | Worker 配置 Secret 随 Helm 清单发布时可直接读取。单独管理的 Secret 需要此私有引用包。两个来源同时提供时逐字节核对。预检按渲染结果里 Worker 的 `PLATFORM_WORKER_DEPLOYMENT_MODULE` 与 `configuration.mjs` 只读挂载找到本次要部署的 Worker `configuration.mjs`，在只能读该文件副本、无子进程、无原生扩展的隔离子进程里加载它（Node 24 权限模型没有网络开关，加载前锁死 `net`、`tls`、`http2`、`dgram`（含不能创建任何 UDP socket，因此拿不到原生 handle）、`dns`、`fetch`、`WebSocket` 的入口，模块只能看到下列 Worker 网络环境变量（来自渲染结果，不传入运维进程环境），读取（含反射读取）其他环境变量、写入/删除/重定义任何环境变量（即使模块捕获了错误）一律拒绝，负例用可达的本机监听器验证连接数为零），只取 `workloadInput.policy` 的 `workerSelector`、`routeNamespace`、`routeSelector`、`platformApiSelector` 与模型、Connection、原生元数据回调、文件交换、快照、DNS 和原生工具出站字段，`runtimeAuth.fileExchangeOrigin`、模块顶层 `nativeMetadataGateway.port`、是否配置了 `workloadInput.workspaceSnapshotResolver.project`；再用渲染结果里 Worker 容器的 `PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN`、`PLATFORM_WORKER_FILE_EXCHANGE_EGRESS`、`PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED`、`PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT`、`PLATFORM_WORKER_NAMESPACE`（`fieldRef: metadata.namespace` 取部署 namespace）与 `PLATFORM_WORKER_RELEASE_NAME`，调用 Worker 同一函数合并最终出站；这些变量用 `secretKeyRef` 等无法读取的来源、容器有 `envFrom`、或合并被 Worker 规则拒绝，一律拒绝；没有独立维护的副本，单文件模式的 `workerConfigurationSha256` 取完整配置文件的 SHA-256。模板自动发布模式同时绑定配置和 chart 适配器的原始字节，网络预检只计算独立的网络配置。发布凭据继续由实际 Worker 读取。读取、加载或字段校验失败一律拒绝（模块依赖了隔离环境读不到的文件或包也属于此类） |
| `ACK_RENDERED_MANIFEST_FILE` | 本次 `helm template` 结果；`preflight.sh` 与 `template-preflight` 自动传入 |

证据文件字段（时间都用 UTC `Date#toISOString()` 格式）：

- `cluster`：`kubeSystemNamespaceUid` 与 `clusterId`；`namespace`：`name` 与 `uid`。
- `enforcer`：`runtime: eci`、`component: poseidon`、`version: "unobservable"`（托管侧不可见，
  没有配置回读，也没有 `configSha256`）。
- `placement`：`architecture`、`legacyUnplaced` 与 `selectorSha256`（Worker placement 的
  `nodeSelector` 与 `tolerations` 规范化 JSON 的 SHA-256），必须等于渲染结果中 Worker 容器的
  `AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT`（即 values `agentWorkloadScheduling`，见
  [Worker 部署说明](../platform-worker/README.md#agent-级-workload-placement)）。Worker 拒绝配置
  模块自带 placement，所以这一项绑定的就是 Worker 实际注入的值。
- `nodes`：已证执行的 ECI 虚拟节点 `name` 与 `uid`。
- `probes`：每个可落节点至少一组探针（目标 Pod 运行在该节点上）。`destination` 记录目标 Pod 的 `pod`、`uid`、`nodeName`、`port` 与其
  控制器 `controller`（`kind`、`name`、`uid`）；`policy` 记录原 NetworkPolicy 的 `name`、`uid`、
  所选模板变体 `variant`、替换表 `substitutions`（探针专用的 Agent 选择器与 Worker 来源标签，
  标签条件见 Spec 同条）、`podLabels`（目标、Worker 来源与非 Worker 来源 Pod 的完整标签）与 `instantiatedSha256`（该变体按替换表实例化后的摘要，预检复算）。按顺序记录
  `allow`（Worker 来源连通）、`deny`（施加临时 deny-all 后不通，含该策略 `policyUid`）、
  `recovery`（恢复后连通），另记 `nonWorker`（非 Worker 来源在原策略下不通）。探针目标
  Pod、临时 deny-all 与探针来源在探针结束后按 UID 删除；预检不要求它们仍存在，也不要求
  `probes` 覆盖现场全部 Agent 级控制器。
- `networkPolicy`：`templateSha256`，按变体名记录全部规范化模板摘要（单服务三种 `route.exposure`，
  多服务入口、非入口与迁移，及其带快照与不带快照的形态；部署配置含 `nativeEgress` 时，单服务另有未绑定标准模板的 `+no-native` 形态）。摘要是“有效 spec 加原生工具出站受保护网段”的规范化 SHA-256。模板与摘要的定义、探针原策略的生成方式，只在工程 Spec 同条之后的
  “NetworkPolicy 规范化模板”维护。
- `observedAt` 与 `expiresAt`：有效期不超过 7 天。

以下情况都拒绝发布：

- 探针所选变体的策略没有任何入站来源（迁移），`PROBE_VARIANT_NO_INGRESS`。

- 执行组件不是所选 ECI / ACS 上的 Poseidon（包括 ECS 的 flannel），或证据的 `enforcer` 字段不符。
- 证据超过 7 天、已过期或时间在未来；cluster、namespace 名称或 UID 与现场不符。
- 按 placement 的 selector 与 toleration 可落的节点中，有节点不在证据里、UID 变化、缺少
  `virtual-kubelet.io/provider=alibabacloud:NoSchedule` 污点，证据节点已不存在，或没有可落节点。
- 探针缺少 allow 或 recovery 的连通结果（只有 timeout 不算），deny 后仍连通，非 Worker
  来源可达，探针目标不在可落节点上，或时间顺序不对；任一可落节点没有自己的探针结果。
- 证据自相矛盾：探针记录的 Pod 的 `nodeName` 不是该探针所属的可落节点，或替换表的端口不是探针的 `destination.port`；渲染清单与私有 bootstrap 均未提供 Worker 配置（`WORKER_CONFIGURATION_REQUIRED`），Worker `configuration.mjs` 不可读取、不可加载或缺少 `workloadInput.policy`（`WORKER_CONFIGURATION_UNVERIFIABLE`），派生或合并出的部署配置不合法（`NETWORKPOLICY_CONFIG_INVALID`），或其 `workerSelector` 不被渲染结果中的 Worker Pod 满足；预检用部署配置
  重新计算的全部规范化模板摘要，与证据 `networkPolicy.templateSha256` 的变体集合或任一摘要不一致；探针记录的
  `policy.instantiatedSha256` 与预检按其 `variant` 和 `substitutions` 复算的结果不同，或任一探针 Pod 的 `podLabels` 不满足 Spec 同条的标签条件；Worker placement 的 selector
  与 toleration 摘要与证据 `placement.selectorSha256` 不一致。
- 渲染结果缺少 Worker 的 placement env、取值不合法，或与证据的 `architecture`、`legacyUnplaced`
  不一致；渲染结果不可解析或 Worker Deployment 不唯一。
- 现场控制器带非部署注入的调度字段（包括没有 Worker 记录
  `agent-infra.agora.io/agent-workload-placement` 的 ECI 字段）；控制器记录的架构不是证据的
  架构（其可落节点未被证明）；`legacyUnplaced: reject` 时仍有未采用 placement 的运行中
  StatefulSet/Deployment 或未完成的 Job。
- 渲染结果没有唯一的 Session ECI `MutatingAdmissionPolicy`（`failurePolicy: Fail`，限定本
  namespace 与 `session-sandbox-v1` 标签，唯一的 mutation 含 virtual-kubelet selector 与 provider
  toleration）及指向它的 Binding，或走 RuntimeClass 分支；本 ACK 须开启
  `sessionRuntimeScheduling` 且不设 `runtimeClassName`。Session 准入的架构必须等于证据架构
  （`SESSION_PLACEMENT_MISMATCH`），使 Session Sandbox 的可落节点与已证的 Agent 可落节点相同。
- 任一 `kubectl get` 失败，包括权限不足。

通过时 stderr 输出一行摘要，含 `legacyUnplacedActiveTargets` 与
`allAgentWorkloadsOnEnforcedForm`。保留态（`retain-until-lifecycle`）下尚未采用的 Host
计入前者，后者为 `false`，表示这些 Host 尚未隔离。摘要的 `fieldAcceptanceSigned` 恒为
`false`：预检只证明发布前提，不代签部署后的现场正负矩阵。

证据由部署 owner 在获批窗口内用已评审的探针包产生，并由非实现 lane 复核。缺少当期证据时
预检直接失败，不在生产自动补造探针。探针包在产生证据后删除其创建的全部对象（按 UID），
并回读确认。探针包是 [`networkpolicy-probe.mjs`](networkpolicy-probe.mjs)（`render`、`probe`、
`assemble`、`cleanup`）：原策略由 Worker 的同一模板函数按替换表生成，标签从存活 Pod 回读，
`assemble` 在清理前用本门禁的校验函数自检。NetworkPolicy 按并集生效，deny 步只能先撤原策略、只留临时 deny-all，所以证据里的 `policy.uid` 是 recovery 时重建的那条原策略。它不自动创建或应用对象，窗口内的具体步骤由部署 owner
的执行计划给出。

## 验收顺序

原重建演练依次检查目标节点隔离与网络、同一不可变镜像的真实模型验证、浏览器申请/审批、
Worker 创建 Session Pod/PVC、实际回复和 SSE 回读。组件 readiness 与受控 fixture 均不能
替代后续步骤。

## ACS 证据绑定

以下网络成功证据流程约束需要该能力的旧 Native 模式。SDK 轻量模式报告实际探针状态，
网络证据按业务实际依赖核对；容量与算力身份仍须精确绑定。

ACS 的配置和采用顺序见 [部署说明](ACK-E2E-DEPLOYMENT.md#codex-的-acs-算力配置)。
为 `--atomic` 升级取证时，`render` 和 `assemble` 均通过 `ACK_ATOMIC_PEER_MANIFEST_FILE` 读取同一份恢复清单。探针计划涵盖恢复版本可能使用的算力，组装回执时再次核对清单摘要。
生产冻结 App 的探针应在同一受保护执行器检出中运行 `render` 与 `assemble`，沿用正式预检的
`GITHUB_WORKSPACE`、`AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE`、`AGENT_INFRA_SOURCE_WORKTREE`、
`AGENT_INFRA_RELEASE_FILE` 和 `AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS`。组装在写证据前，
按同一发布来源核对所选 App、运行中 Worker 与恢复清单的 Worker 和挂载的 publication companion。
生产 `assemble` 缺少所需来源证明会停止。恢复清单只有数据库或使用同一 Worker 镜像时也适用。
`networkpolicy-probe.mjs` 从渲染的 Worker env 与 Session admission 读取两个算力选择，在每个
候选虚拟节点为实际需要的 ECI / ACS 分别生成探针。ACS 标签调度可能忽略虚拟节点 hostname
selector，因此只有临时 ACS 探针显式绑定 `nodeName`；ECI 探针保持 hostname selector。两者
都核对实际 Pod 的节点与实例，错节点结果不生成成功证据。含 ACS 时，证据增加
`placement.computes: {agent, session}`，`enforcer.runtime` 为 `acs` 或 `mixed`；每个
`probes[].destination` 同时记录 `compute` 和云端回读的 `instanceId`。selector digest 绑定算力
组合与固定 ACS metadata。缺少任一节点 / 后端的执行证据、实例类型不符、配置变化或过期均停止。
旧格式只证明 ECI，不能授权 ACS；网络探针仍不代替原生隔离、模型 / 工具、PVC 与恢复验收。

### ACS 维护 Shell 的部署观测

部署管理方在 Worker 私有的 `configuration.mjs` 中导出可选的 `maintenanceAcsNetworkEvidence`。可以提供单条观测，或按虚拟节点提供非空观测数组，每个节点一条。预检逐条核对作用范围和节点 UID；连接时按维护 Pod 实际调度的节点取对应记录并核对有效期。未配置时仍可准备 ACS Pod 采集证据。正式连接使用 §10.1.2 的维护角色准入。业务网络预检照常执行。

- `clusterUid` 取自 kube-system 的 UID，`namespace` 为工作负载命名空间名，`workerServiceAccountUid` 为其中的 agent-infra-worker UID。`nodeUid` 为实测维护 Pod 所在虚拟节点的 UID。`release`、`image` 来自实际维护部署，`expiresAt` 距观察时间至多七天。
- `policy` 保存本次维护策略的 `uid` 和完整 `spec`。`observation` 保存采集时间 `at`、`namespaceUid`、同路径探测端口 `port`，以及 `policy.uid`、`policy.resourceVersion`。记录实际维护 Pod（`role: maintenance`）及专用对照 Pod 的 `name`、`uid`、`compute`（实际 ACS 实例 ID）、`node`、`imageId`。
- 三组 `trials` 依次记录 `allow`、`deny`、`recovery` 阶段的 `phase`、`at` 和 `temporaryPolicyUid`。只在专用、无业务数据和终端连接的样本上，对指定 peer 和端口临时放行并回读；阻断阶段该字段为 null。同一批 Pod 的每个方向在 `checks` 中记录 `from`、`to`、`clientExit` 和 `observed`。客户端正常退出且 HTTP 响应成功记为 `reachable`，客户端明确报告传输截止记为 `QA_TIMEOUT`。
- 撤回恢复阶段的临时放行后，在 `observation.final` 记录 `at`、原 `policyUid` 和实地复核的 `temporaryPolicyAbsent`。发布预检以集群 API 回读可调度节点的名称和 UID。同名节点更换或开始删除时，当前观测失效，须重新探测。Worker 每次连接以命名空间内的 Pod 回读核对节点名、镜像和选中该 Pod 的策略集合。两次发布预检之间更换同名节点的发现窗口沿用工程 Spec §10.1。部署更换、证据到期或目标落在未验证节点时，该入口拒绝连接。

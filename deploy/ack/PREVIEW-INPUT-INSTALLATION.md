# 预装选定预览槽位的输入与准入

由负责现场发布的维护者使用原 ACK 预览安装者 kubeconfig。从已审合的公共 main 启动 Node.js 24，
并核对准确 source 的必需检查。公共多槽位 writer 和槽位配置须已审合。p3 使用下述版本化配置包，
其他槽位继续沿用私有 helm 环境数据。相关发布操作遵循
[工作流 Spec §10.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#105-预览槽位部署与旧生产验收)
和 [ADR-0061](../../docs/adr/0061-keep-deploy-logic-in-this-repository.md)。

## 输入

### p3 版本化配置包

p3 不再依赖私有 Helm Git 远端。原安装者在受保护安装机上准备一个已审合的离线 JSON 配置包，
包固定 `schemaVersion: 1`、`slot: "p3"`、UUID `version`、配置来源 `sourceSha`、安装身份、可选的
namespace UID 和本槽位文件的规范 Base64 映射。文件只能位于 `values-p3.yaml`、
`values-generic-chart-p3.yaml`、`environments/p3/` 或 `.secrets/p3/`，拒绝路径越界、脚本、模板、
`.git`、符号链接和与 `deploy-materials.json` 声明材料冲突的路径。

安装者使用现有具名 `p3-input-source` 的受保护 update 权限投递包，命令只读取本地 0600 文件，按
UID、resourceVersion 和上一个配置版本做条件替换，并回读同一 UID、版本及 SHA-256。失败或响应未知时
只读回该 Secret，不重试写入。后续更新必须提供当前版本，能够更新现场 namespace UID、网络、容量和一个具名候选，
版本摘要随包进入同次运行的输入绑定。publisher、writer、材料供应、ECI 准入和浏览器控制都只能使用这份绑定。

```bash
umask 077
node deploy/ack/preview-configuration-package.ts provision p3 \
  "$APPROVED_PACKAGE" "${CURRENT_VERSION:-}" "$CURRENT_RESOURCE_VERSION"
```

ordinary diff 包含时，provision 命令不接受调用方填写的阶段或 previous Apply run。
它从受保护的 `p3-deploy-input` binding.json 回读阶段、previousRun、diff digest 和来源 UID/RV，缺失或不一致时在写入前拒绝。

首次从旧来源切换时 `CURRENT_VERSION` 留空，填写具名来源的当前 resourceVersion。
以后的更新同时提供原版本和当前 resourceVersion。安装者应保留原审批及恢复材料。
材料和浏览器命令使用受保护的本地目录，按包内相对路径还原必要文件，并用
`configurationArchiveBytes` 在 `environments/p3/configuration-package.json` 写入 0600 归档。
正常操作会比对当前具名来源的安装标记、版本和包摘要。历史撤回仍需匹配同一安装及原现场记录。

首次 `prepare-namespace` 只投递 lane 和安装身份两个文件。完整部署要求新鲜 NetworkPolicy 证据，
包缺失、版本漂移、错槽、错误安装、材料冲突或 UID 不一致均在写入前拒绝。

- 选一个 `p2`–`p5`，准备目标提交的私有 helm checkout，传入其 `agent-infra` 目录。
  安装器只读该提交的槽位、安装及证书声明与现役共享准入基线。
- 在受保护 private inbox 中保留该槽获准的 Bitbucket AI/helm 仅读仓库 key 和已核对的
  `known_hosts` 原文件。核对 Bitbucket 登记的只读权限和该 key 的 OpenSSH 公钥指纹。
  安装器比对指纹、受保护 SSH 来源及 checkout origin，用严格主机校验读取远端 main。
- 在同一 inbox 放置 0600 JSON 描述文件。字段见下表。直接引用获准原文件的绝对路径，
  目录由当前运维账号独占。安装者认证及目标 UID 来自已有运维回执和当前只读核对。

| 字段 | 值 |
| --- | --- |
| `slot` | 本次选定槽位 |
| `repository` | 既有获准来源的标准 `ssh://` 地址，固定 AI/helm 仅读仓库 |
| `privateSource` | 已审合的私有 helm main 完整 SHA |
| `installerSha256`、`installerGroupsSha256` | 原安装者用户名与排序后 groups 紧凑 JSON 的 SHA-256 |
| `controlUid`、`legacyUid` | 控制 namespace 和现役共享 `agent-infra-preview-p1-deploy-scope` Policy 的实际 UID |
| `keyFile`、`knownHostsFile` | 原 key 和主机记录的绝对路径 |
| `keyFingerprint` | 已获准只读 key 的 OpenSSH `SHA256:` 指纹 |
| `storageClass` | 审合环境数据中的本槽位 PVC StorageClass |

## 执行与回读

公共 GitHub HTTPS 来源校验支持调用环境中的 `https_proxy`、`HTTPS_PROXY`、`all_proxy`、
`ALL_PROXY`、`no_proxy` 和 `NO_PROXY`。安装器保留变量的原名与原值，由 Git/libcurl
按其规则选择代理和绕过范围。公共来源仍使用严格 TLS 校验，私有 helm 来源使用独立的 SSH 环境。
远端 Git 校验在固定目录运行，禁用本地仓库发现和调用者的 Git 配置。
从现有受保护运维环境提供代理设置。上述变量只加入公共远端 Git 校验的隔离环境。
代理值和其中可能携带的认证信息不得写入描述文件、计划、回执、日志或仓库示例。

在所选槽位的写队列空闲时执行。选择准确 public main SHA、私有 checkout、原 kubeconfig、描述文件
和仓库外的运维回执路径。选一个 inbox 中尚不存在的 `$plan` 路径。以下变量使用已核值。

```bash
umask 077
export AGENT_INFRA_KUBECONFIG
node deploy/ack/preview-input-installation.ts plan "$slot" "$helm_root" "$public_sha" "$descriptor" "$plan"
node deploy/ack/preview-input-installation.ts apply "$slot" "$helm_root" "$public_sha" "$descriptor" "$plan" >"$receipt"
node deploy/ack/preview-input-installation.ts readback "$slot" "$helm_root" "$public_sha" "$descriptor" "$plan" "$receipt"
```

stdout 列出来源、目标、对象引用与状态。命令将原共享策略 UID、resourceVersion、完整受影响表达式及
拟议表达式保存在 inbox 的 0600 计划文件中。计划同样保存获准仓库、公钥指纹和 `known_hosts` 的
合并摘要，以及经过 `kubectl auth whoami` 核实的安装者用户名和排序后组列表的 SHA-256 摘要。
`apply` 和 `readback` 都核对当前安装者与描述文件和原计划一致。缺少安装者绑定的历史计划须用当前受保护
入口重新生成，并复核新计划后执行。任一来源材料变化后先重新核对来源，再创建新计划。在同槽位
独立准入和 binding 已完整回读后，用具名 JSON Patch 测试原 UID、resourceVersion 和表达式再更新共享策略。

中断后沿原计划恢复。若 apply 输出回执丢失，readback 可以只带原计划路径，核对已完整落地的拟议表达式
与同槽位对象。已有回执时一并传入，额外核对各个已安装对象的 UID。遇到 403、未知归属、UID 更替或
无法读回时，由同一安装者检查原对象。命令按原名称检查未知写入，并保留 publisher 已投递的数据。

升级已预装槽位时，从已审合的公共 main 选定准确 SHA，并沿上述 `plan` 命令创建新的 0600 计划。
安装器核对现役 bootstrap ClusterRole 的完整规则、标签及本槽位安装标识。接受的旧版本包括缺本槽位具名 namespace GET 的历史角色，
以及已含 namespace GET、原 validating admission GET 规则缺候选名称的角色。已匹配当前规则的角色无需迁移。

原安装者复核 `bootstrapMigration` 记录的原 UID、resourceVersion、完整原规则和计划内改动，确认对具名 ClusterRole 的 patch 权限，
再沿上述 `apply` 和 `readback` 命令接续。候选迁移在同一个 JSON Patch 中测试原 UID、resourceVersion 和完整规则，
仅把 `<namespace>-candidate-marker` 与 `<namespace>-candidate-operations` 加入原 validating admission GET 规则的 `resourceNames`。
更早的精确旧版本需要的 namespace GET 也随原计划补齐。安装器沿原对象供应路径创建缺失的两件 ValidatingAdmissionPolicy 和同名 Binding，
回读同一角色 UID、完整新规则及四件候选对象。用受保护 `preview` writer 的 SubjectAccessReview 核对两个名称分别对
`validatingadmissionpolicies` 和 `validatingadmissionpolicybindings` 的 `get`。

已预装槽位的来源采样升级沿同一计划。`samplingMigrations` 记录原 `-resource-scope` Policy、
日志 namespace 中原 `-log-writer` Role 的 UID、resourceVersion 及旧内容摘要。原安装者须具有这两个
具名对象的 patch 权限。安装器只接受准确旧内容，保留经核验的站点例外，并回读更新后的内容。
writer 用日志 Role 回读本槽原操作的具名受保护日志。入口控制器日志仍由原获准读取者读取。

旧 writer-only 采样策略的调度器兼容升级也使用具名 `-resource-scope` 计划。原安装者在完整现役预装
上运行 `plan`、`apply` 和 `readback`。安装器核对原策略及同安装对象，使用原 UID 和 resourceVersion
更新策略，并回读相同 UID、最终规则及该代的类型检查。若 API 尚未完成该代类型检查，沿原计划
再次运行 `readback`。可接受的调度器更新范围见[来源采样说明](PREVIEW-BROWSER-ACCEPTANCE.md#登记前来源采样)。

若迁移结果未知，先用原计划运行 readback。若角色仍匹配计划的旧规则、UID 和 resourceVersion，
readback 返回 `PREVIEW_INPUT_INSTALLATION_INCOMPLETE`，可沿原计划续做 apply。
已迁移的角色会在原计划的 apply 或 readback 中通过回读。遇到原角色归属、UID、resourceVersion、规则或标签漂移，
停下本次计划并核对实际对象。原有输入归档与业务材料可继续使用。

### p3 轮换同一仓库的只读授权

该历史入口只服务于旧安装的审计和撤回。新建或更新的 p3 使用下述版本化配置包，
不再读取、保留或轮换私有 Helm SSH 凭据。

同槽位写队列空闲时，由原安装者在受保护环境操作。先在 Bitbucket 核实新公钥指纹及其权限，
确认它是原 AI/helm 仓库的只读仓库授权。只有仓库读权限的实测和授权范围复核都通过后才执行。
安装器用新 key 和原 `known_hosts` 对准确私有 main 执行只读查询。权限范围以 Bitbucket 的授权记录为准。

保留 inbox 内原描述文件、原计划和对应的已安装回执，均为 0600。保留原描述文件引用的旧 key
和主机记录以离线核对，旧授权无需联网。用独立的 0600 描述文件引用新 key 与原主机记录，
沿用原安装者、目标、仓库和 StorageClass，并使用当前已审合的私有 main。
选用新路径保存轮换计划与回执，保留原档案。

```bash
umask 077
set -o noclobber
node deploy/ack/preview-input-installation.ts rotate-plan p3 "$helm_root" "$public_sha" \
  "$new_descriptor" "$rotation_plan" "$original_descriptor" "$original_plan" "$original_receipt"
node deploy/ack/preview-input-installation.ts rotate-apply p3 "$helm_root" "$public_sha" \
  "$new_descriptor" "$rotation_plan" "$original_descriptor" "$original_plan" "$original_receipt" >"$rotation_receipt"
node deploy/ack/preview-input-installation.ts rotate-readback p3 "$helm_root" "$public_sha" \
  "$new_descriptor" "$rotation_plan" "$original_descriptor" "$original_plan" "$original_receipt"
```

原安装者先核对计划内准确公私来源、集群和槽位身份、原安装证据、前后公钥指纹，
以及具名 `p3-input-source` 的 UID 与 resourceVersion。原安装必须已完整回读且符合现役准入，
所需权限仅使用安装者已有的具名 patch 权限。必须由同一计划条件更新这一个 Secret 的
`helm-deploy-key`。回读比对原 UID、保留字段及新来源，已发布的输入无需重投。

若版本争用、对象缺失或归属不明、来源不匹配、需同时迁移其他对象，或发生未确认写入，停止本次 apply，
持原计划执行独立回读。回读显示 `installed` 时，可确认已采用新来源。回读仍为旧状态时，
先核对原请求已结束及原对象状态，再决定是否复核新计划。采用结果未知时保持停写。
独立回读成功后，在 Bitbucket 撤回旧授权，再核实撤回状态、新公钥指纹及原仓库的只读授权。
后续普通预装使用新描述文件。

### 失败首装恢复的库存权限

原发布负责人沿上述受保护入口安装 `<namespace>-recovery-inventory` Role 和 RoleBinding。
只有读到匹配安装标识的实际 namespace UID 时，计划才包含这两件对象。空槽按原流程预装，
`prepare-namespace` 后重新取计划补齐。Role 只在所选 namespace 授予原 `preview` 主体
DaemonSet、CronJob 和 ReplicationController 的 `list`。已预装的 deployer、bootstrap 权限及绑定继续沿各自的原校验。

计划记录实际 namespace UID、两件对象的定义摘要，以及已存在对象的 UID 与 resourceVersion。
执行器在每次实际创建或 patch 前复核两件对象的引用，已安装回执保留读回的引用。
如果创建响应未知，先用原计划运行 `readback` 复核原具名对象。
无法确认已创建时保持未完成，由原发布负责人核对现场后再续做。

失败首装恢复在这些库存读取不可用时仍会拒绝。现场安装后使用原 `preview` 身份核验三个 LIST，
再以该身份取真实库存。代码合入与本地验证记录只涵盖安装器行为。

### 浏览器验收与后续安装

已登记的[浏览器验收站点](PREVIEW-BROWSER-ACCEPTANCE.md)可以与预装和回读共存。
预装器沿已登记的私有 main 主线提交和原预装描述文件核验过的 StorageClass 回读同槽位准入。
它核对实际 namespace UID、不可变登记 UID 和具名准入，并原样保留已验证的范围例外和权限。共享策略中的未登记、未完整落地或变宽的扩展视为漂移。

| 安装对象 | 预期权限或行为 |
| --- | --- |
| 控制 namespace 内 `<slot>-input-source` | Opaque 含 `helm-repository`、`helm-deploy-key`、`known-hosts`。受保护 `preview-inputs` 具名 get |
| 控制 namespace 内 `<slot>-deploy-input` | 预置空 Opaque。publisher 具名 get/patch，受保护 `preview` 具名 get |
| 同槽位证书备份与独立日志 namespace | `preview` 可具名 get/update 备份 Secret，在日志 namespace 有 create-only Secret 权限 |
| bootstrap、deployer 角色 | bootstrap 授予本槽位 namespace 的具名 get、patch、delete。deployer RoleBinding 由后续正式 bootstrap 创建 |
| creator、deploy-scope、resource-scope 与日志准入 | `Fail` 策略及 `Deny` binding。共享 p1 deploy-scope 保留原验证，逐条补入本槽位的完整有限判断 |

回执 `installed` 要求受保护 writer 的本槽位 namespace GET 通过有效授权回读，并验证 namespaces list/watch 被拒绝。若同槽位其它工作已启用业务材料供应，
依旧按 `PREVIEW-DEPLOY-MATERIALS.md` 中的非 Git 材料入口供应。实际发布方接着用受保护
`Deploy preview` 的 `prepare-namespace` 读取真实工作负载 namespace UID，再按候选计划供应
Session ECI、网络证据和业务材料。迁移的离线验证覆盖计划、条件写入、准入对象回读和具名读取。原发布 Worker 执行现场 plan、apply、readback 与授权核对，
并将实际安装证据与候选部署回执关联到实际发布 Issue。
p2 或 p3 启用 Agent Workload ECI 时，另由原安装者沿[有限准入入口](PREVIEW-SESSION-ECI.md#p2-与-p3-agent-workload-eci)
供应该槽位的验证策略和绑定。所选槽位的 writer 沿用现有具名读取规则。

## p3 输入来源只读核对

原发布方从受保护 `main` 手动运行 `Deploy preview`，选择 `p3` 和 `check-input-source`。
填写按普通准备流程准入的公有仓库分支和完整 `source_sha`，保持 `replace` 与 `check_access` 为 false，其他选项留空。
本次派单进入原 p3 队列，仅首次 attempt 有效。原发布 runner 在 `preview-inputs` 环境具名读取
`p3-input-source`，核对安装标记、版本绑定、内容摘要及槽位。成功只记录
`PREVIEW_INPUT_SOURCE_CHECK_OK`、槽位、run 和 attempt。来源核对不访问私有 Git，
也不读取目标 Secret、投递输入、构建镜像或执行 Apply。部署与验收仍须分别取得现场回执。

## 空历史失败首装恢复

原槽位已 `ready`，唯一失败首装的 Helm 历史已按获准流程处置，状态 Secret 仍为 `changing` 且 `freshDestroy=false` 时，
发布方先确认最新 main 提交的 CI 已通过，再从受保护 `main` 的 `Deploy preview` 选择 `deploy`。
填写明确的槽位、失败派发的同一分支及最新 main 的完整 SHA，并将 `recovery_target` 填为
`<namespace UID>/<preview-slot-status UID>/<resourceVersion>`。保持 `replace` 为 false。
p3 输入使用核准的配置版本，其他槽位使用私有 main 的准确提交，并绑定本次派发的槽位、目标、来源和 attempt。仍需通过正常的镜像、材料和网络证据门禁。

`preview` 身份回读同一集群、namespace、安装身份、状态 Secret 和材料 Secret。执行器验证状态 Secret 指向的精确失败
Apply attempt。如果重跑替换或沿用了制品，以同一派发的原生 Prepare 制品证明历史 App SHA，并核对它属于当时的 main、
实际制品生产 attempt 已终态失败。本次候选 SHA 由原部署流程独立验证。
已有 Helm 记录、已部署 revision、销毁或替换意图、活跃 writer、业务对象、具名业务 Role 或 RoleBinding、PVC、计划中的集群对象占用、绑定漂移，
以及必查项不可读或列表不完整均使准入失败。检查范围为所选槽位及计划中的具名集群对象，全局 PV 不在读取权限内。
预览身份须能列出该槽位的 DaemonSet、CronJob 和 ReplicationController。即使这些控制器没有 Pod 或 Job，也算槽位被占用。

准入只读，保持原状态 Secret 和 `freshDestroy=false`。在正常部署首次写入原槽位前重核完整证据，并用原 namespace
UID 和 resourceVersion 限定首笔正常写入。保留的 CA ConfigMap、默认 ServiceAccount 和镜像拉取 Secret 也须匹配首次读取的存在状态、UID 和 resourceVersion。
回执只记录这些对象的身份和版本。已有 namespace、卷、Helm 历史及材料不会因恢复被删除、接管或重建。
如写入响应未知或已发生部分写入，先查证同一目标和原运行，待结果清楚后再决定是否重新派发。

摘要中的 `preview-recovery-admission` 回执记录 `admitted` 或 `not-admitted`，同时列出本次 run、attempt、公私来源和目标。
准入成功时还记录原失败 run、attempt、历史 App SHA、当时 main SHA 及实际来源制品 attempt。
`admitted` 只表示本次 deploy 通过恢复准入。正式部署结果仍以独立部署回执和 Helm revision 为准，后续现场验收沿原流程取证。

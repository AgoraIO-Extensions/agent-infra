# 外部服务管理验收接收端恢复

本目录对应原外部服务管理验收。协议见
[工程 Spec §9.2.3](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#923-外部服务接入契约)，
执行授权见[工作流 Spec §10.3.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#1032-外部服务管理验收接收端恢复)。

## 固定目标

在现有 `agent-infra-ext4425` 复用 `new-magic-nginx` IngressClass 和
`letsencrypt-http01` ClusterIssuer。安装者回读并登记原 namespace UID，确认
现有 DNS 指向原入口且集群内无其他 Ingress 占用两个主机。运行时从安装绑定
回读 UID；namespace 同名重建时暂停恢复，由安装者核实原目标。

| 资源 | 具名范围 |
| --- | --- |
| Deployment、Service、Ingress | 各为 `aa4438-mock-a` 和 `aa4438-mock-b`，逐侧绑定 |
| Ingress 主机 | `aa4438-mock-a-ext4425.agent-infra.agoralab.co` 与 `aa4438-mock-b-ext4425.agent-infra.agoralab.co` |
| Certificate | `aa4438-mock-tls`，SAN 恰好为这两个主机 |
| TLS Secret | `aa4438-mock-tls`，由 cert-manager 签发和续订 |
| 应用 ConfigMap | `aa4438-mock-receiver`，只保存公开代码，以内容摘要核对 |
| NetworkPolicy | `aa4438-mock-receiver`，选中两个专用 Deployment 和合成冷启动 Pod。入站固定原 Ingress Controller 的 namespace、Pod selector 及接收端 TCP 端口，出站默认拒绝，仅按需放行固定集群 DNS 目标和端口 |
| 节点拉取 Secret | `aa4438-mock-runtime-pull`，原安装者供应，仅用于固定镜像拉取 |
| 认证 Secret | `aa4438-mock-a-auth` 与 `aa4438-mock-b-auth`，安装者逐侧装配 |

服务仅使用 ClusterIP。每个 Ingress 只转发到同侧 Service；共享双 SAN
证书让原两个主机都可用标准 TLS 验证。入站来源绑定 `new-magic-infra` namespace
中 `new-magic-ingress-nginx-controller` Deployment 的 Pod selector，装配时回读
其 selector 及 `new-magic-nginx` IngressClass 归属。cert-manager 按原机制创建和回收
HTTP-01 挑战对象及签发用临时私钥 Secret。恢复输入不包含任何共享 Relay、
aa4439、生产 Sub2API 或其他 Agent 的资源。

## 一次性装配

1. 集群安装者沿 [ACK 部署执行器的安装路径](../PRODUCTION-DEPLOY.md#一次性配置)
   使用已评审公共 main 的独立装配声明。以现有 ACK runner scale set、
   Kubernetes API CA 和 OIDC audience 为基线，配置只允许 main 的
   `ack-4438-receivers` GitHub Environment。API Server 将 OIDC 主体映射为
   `github:repo:AgoraIO-Extensions@<owner-id>/agent-infra@<repo-id>:environment:ack-4438-receivers`。
   RBAC、准入、执行器的 `whoami` 和创建审计均核对该完整用户名。安装者将
   原 namespace UID 固定在装配准入和工作流的受保护绑定中。
2. 安装者检查现有配额能同时容纳两个认证 Secret、一个 TLS Secret 和一个
   证书签发或轮换的临时 Key Secret。缺少余量时暂停装配，由集群安装者核定
   最小配额增量；不释放其他对象的存量。
3. 安装者经原集群内私有材料入口装配两份不可变 Secret，各含独立的合成服务
   凭据、已批准的测试主体映射及授权引用。凭据只读挂载给同侧容器，容器不挂载
   ServiceAccount token。供给不得引用共享 Relay 认证或真实模型密钥。授权主体从
   原验收 Owner 的受保护交接中确认，不能仅依请求字段准入。恢复执行器只读公开
   绑定，不读取认证、TLS 或其他 Secret。
4. 安装者部署拒绝式准入和专用 RBAC。创建权限由准入限制名称及资源规格；
   `resourceNames` 用于可具名授权的读、改、删。准入校验原 namespace UID、
   同侧 Service selector、路由目标、证书引用、固定运行镜像和容器规格、同侧
   挂载及限定的 NetworkPolicy。禁止借具名 Deployment 使用其他 Secret、增加
   能力或开启集群身份。先实测同侧合法部署及错名称、错 namespace、错路由、
   越界挂载的拒绝。专用执行器不具备 RBAC、准入、配额、Secret 或 Pod exec 写权。
5. 启用前由原生产权限负责人或集群安装者收窄旧 `production` OIDC 的有效授权。
   以实际 workflow 和 API Server 识别的身份取得拒绝回执，覆盖旧生产 OIDC、
   生产受托 ServiceAccount、其他获准 Environment 和普通 runner、PR、fork 路径。
   对能认证的无权身份，用服务端 dry-run 证明对清单中专用对象的具名创建、更新、
   patch 和删除被拒绝。用实际身份向 API Server 提交 SelfSubjectAccessReview，
   回读两个认证 Secret 和 TLS Secret 的具名 `GET`，以及覆盖它们的 `LIST` 和
   `WATCH`（含全量和具名筛选）均未获授权。记录身份、目标、操作及拒绝结论，
   全程只检查授权，不请求 Secret 内容。需要同时核对这些
   身份不能改写保护规则、代行专用身份或通过其他 Pod 挂载或读取这些材料。
   缺少授权或准入拒绝证据时保持停用。仅能在 GitHub 侧被挡下的路径，保留实际
   无法取得专用主体的证据。
6. 绑定位置信息、实际执行策略的网络组件及版本、Ingress Controller 的来源
   selector、接收端端口和有效 NetworkPolicy。按
   [工程 Spec §10.1](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)
   排除 flannel ECS 放置，检查其他会选中专用 Pod 的策略，避免合并后放宽访问。
   启用前以同一放置和有效策略取得真实数据面回执。用原 Ingress Controller
   到声明端口验证正例，并验证非该 Controller 的来源直连被拒及专用 Pod 到
   可达的未放行目的地出站被拒。负例用允许态对照确认目标可达，单独超时不算证据。
   恢复后回读两侧实际 Pod 放置，并从原 Ingress 复核两主机的 HTTPS 路由。
   放置、策略或入口来源变化时重验。

## 生产身份拒绝核对

在已评审的受保护 `main` 派发 `deploy-production.yml`，选择 `receiver-permission-check`，
其余输入使用默认值。现有 `production` Plan 按固定源码和 API CA 取直接 OIDC，
再用同一凭据代行原生产专用 ServiceAccount。API Server 必须分别回读两种身份。
至少一个已验证的连接需要能具名读取 `namespaces/agent-infra-ext4425`，供命令在请求前后
核对现场 namespace UID 和原安装绑定标签。撤除旧宽授权后，在现场核实该具名读取能力。
读不到或绑定漂移时回执失败。

每种身份核对六类合成对象创建，以及九个对象的 update、patch 和 delete。
合成替换样本包含固定版本字段，以满足更新请求结构。对象缺失和版本冲突均不能签收拒绝。
所有对象写请求仅使用服务端 dry-run。材料权限通过 SelfSubjectAccessReview
核对四个具名 GET、namespace LIST/WATCH 和四个各自按 `metadata.name` 过滤的 LIST/WATCH。
请求只访问授权审查 API。

Plan 的 `deploy-plan-receipt-<attempt>` 保留固定目标、两种身份模式、派单源码、
namespace UID 和逐项结果。只有与精确请求对应的 API 授权拒绝和无求值错误的未授权审查
记为拒绝。意外允许、准入错误、配额错误、404、连接错误或未执行行会使运行失败。
命令的输出只含固定结论和 HTTP 状态码，原部署材料和集群日志入口在这条路径上不参与。
软件回归使用合成 API。真实权限收窄和现场拒绝回执由
[#4630](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630) 与
[#5122](https://github.com/AgoraIO-Extensions/agent-infra/issues/5122) 按装配门禁签收。

## 恢复与交接

- 发布 Worker 从 `restore-ack-4438-receivers.yml` 选择 `restore`、`status` 或
  `cleanup`。恢复和清理使用同一写队列，状态查询只读。执行器验证来自受保护 main
  的精确提交和完整 Git tree。接收端代码以该源码制成不可变 ConfigMap，运行
  镜像复用本仓采用的固定 Node 基础镜像摘要。回执绑定应用代码摘要、镜像摘要、
  源码检查、计划及运行身份。固定制品在 ACK 可用后才继续现场验收。
- 计划记录每个固定对象缺失或已存在的状态。应用前重新核对 namespace、
  入口、issuer、安装绑定和原对象。创建使用服务端的不存在条件，更新绑定 UID、
  `resourceVersion` 和已审同源归属，不接管同名资源。不确定的写入先回读；
  重试只续做原候选中可确认属于此恢复的对象。
- 执行器在创建时记录两个 Deployment、Service、Ingress 及 Certificate、
  ConfigMap、NetworkPolicy 各对象的种类、名称和创建 UID，绑定原 namespace UID
  与创建运行。安装者在独立的受保护回执中分别登记两个认证 Secret 的创建 UID、
  本票归属，以及 cert-manager 签发的 TLS Secret UID 与原 Certificate UID 的
  可核验签发关系。写入回执只引用安装者证据，执行器不读取 Secret。
- 现场回执逐对象绑定实际写入的 GitHub Actions run ID、attempt 和写入返回的
  UID、`resourceVersion`，保留随后现场回读的 UID、`resourceVersion` 及就绪结果，
  让验收可对账写入与就绪状态。续做若引用先前创建，应保留对应原 run 和 attempt。
  验证方从受控网络按两个精确主机名验证证书链、SAN、认证 manifest 和 v1 授权
  查询，核对实例、测试主体、授权版本及两侧的独立收件。通过原受保护渠道向
  验收 Owner 交付各自的认证引用和只读收件查询方式。发布回执保留脱敏摘要，
  收件只含工程 Spec 规定的字段。

## 按原恢复回执清理

- 发布 Worker 用 `cleanup` 引用原恢复回执的 run ID 和 attempt。执行器从受信
  workflow 的原运行取得回执，核对 namespace UID、源码与制品绑定和对象归属。
  清理前留存 TLS 结果及脱敏收件，并由安装者确认材料的独立归属证据。清理只用
  原创建回执中的 UID 作为 API 删除前置条件。缺少创建证据或归属、UID 漂移时停止。
- 恢复对象清理后，安装者沿原材料入口按原创建归属和 UID 前置条件回收认证
  Secret。原 Certificate 删除后，若 TLS Secret 仍存在，安装者核对原签发
  归属并按记录的 UID 删除。材料清理完成前不得重新恢复。完成后发布 Worker
  再次回读原共享路由和版本。保留原 namespace、PVC 和业务数据。

## 执行步骤

### 安装者

1. 从已评审 main 回读安装源码 SHA。以原安装记录核对 `namespace_uid`，从 GitHub
   回读组织和仓库不可变 ID。下列命令只渲染专用授权和准入，留存输出供安装者审阅。
   `materials.ts quota-plan` 按配额的实际使用量计算最小增量并输出资源版本。用该
   版本作配额修改前置条件。安装者用 namespace 的现场资源版本登记
   `agent-infra.agora.io/ack-4438-namespace-uid` 标签，值为原 UID。
   准入校验该唯一绑定标签，执行器同时回读标签与实际 UID。部署顺序为
   先建立 Deny 准入，再给专用身份绑定授权。

   ```bash
   owner_id=$(gh api repos/AgoraIO-Extensions/agent-infra --jq '.owner.id')
   repository_id=$(gh api repos/AgoraIO-Extensions/agent-infra --jq '.id')
   node deploy/ack/external-service-acceptance/bootstrap.ts \
     "$namespace_uid" "$owner_id" "$repository_id" > "$protected_bootstrap_plan"
   node deploy/ack/external-service-acceptance/materials.ts quota-plan "$namespace_uid"
   kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" label namespace agent-infra-ext4425 \
     "agent-infra.agora.io/ack-4438-namespace-uid=$namespace_uid" --resource-version="$namespace_version"
   ```

   `ACK_4438_INSTALLER_KUBECONFIG` 只在现有安装者执行位置引用原路径。
   跨 namespace 的 Ingress 列表权限只读，用于排除相同主机或通配主机占用。
   原 Ingress Controller 的 Deployment、ConfigMap 和发布 Service 仅允许具名读取。
   恢复回执保存入口、签发方和共享路由摘要。续做和清理必须匹配原恢复回执的边界，
   现场读取结果中的就绪状态与单独登记的清理授权可独立变化。
2. 配置只允许受保护 main 的 `ack-4438-receivers` Environment，使用原 runner
   的 audience 和 CA。该 Environment 的 `ACK_4438_INSTALLATION` 先仅设置
   `namespaceUid` 和 `declarationDigest`。声明摘要从同一已评审源码计算。

   ```bash
   node --input-type=module -e '
     import { declaredObjects } from "./deploy/ack/external-service-acceptance/objects.ts";
     console.log(declaredObjects().declarationDigest);
   '
   ```

   此时 `status` 校验真实专用 OIDC、准入和具名目标，提交合法与越界服务端 dry-run。
   它保留实际运行及拒绝回执。安装者从现有受保护 ACK 审计路径核对该次成功
   dry-run 的 ConfigMap 和 Certificate 元数据事件。按 `preflight.fieldManager`
   和实际专用身份匹配，确认 `ack-4438-receivers-<kind>/created-object` 留存的
   名称及服务端 UID 与 `preflight.auditProbes` 一致，并将结果纳入权限回执。
   安装者收齐旧生产及其他无权路径的真实回执前，恢复与
   清理入口保持停用。旧生产授权由原生产权限负责人按
   [#4630](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630) 的 AC-1 与 AC-2
   收窄。该负责人交付专用身份和已撤旧授权的回执，经旧生产主体与现用生产身份
   的真实会话补核对本接收端具名写入和 Secret 读取的拒绝。
   用 `kubectl auth whoami -o json` 核对身份。用原具名对象的合法样本验证
   create、update、patch 和 delete 获得授权或准入拒绝，输入不含真实材料。
   用实际身份提交具名 `SelfSubjectAccessReview`，确认两个认证 Secret 和 TLS
   Secret 的读取权限被拒，覆盖 namespace 级 LIST/WATCH 与具名条件。保存
   具名对象、verb、身份和拒绝原因。失效 token、样本格式错误、配额不足或无资源
   都不能当作拒绝证据。
3. 回读虚拟节点实际算力及 Poseidon 执行能力，使用与专用声明相同的放置、
   端口与有效入出站策略完成安装预检。用受控探针等效布置获取允许对照，验证
   原 Ingress 控制器可达、其他来源不可直连及未放行出站被拒。按证据中的 UID
   回收探针。把有效策略及实际配置、源与目标、允许和拒绝结果留在受保护回执。
   预检前后执行 `node deploy/ack/external-service-acceptance/materials.ts network-controller`，
   确认两次摘要一致，连同探针结果一起留存，并将同一摘要登记为
   `networkControllerDigest`。入口 Deployment 的 selector 和 Pod 模板、Ingress
   配置及发布 Service 发生变更时，须重新验证现场网络边界。
4. 权限与配额门禁通过后，从原验收 Owner 的受保护交接提供 A/B 材料文件。
   文件各含固定 `side`、独立 `credential` 和 `subjects`。每个批准项只含
   `subjectId`、`ref`、`displayName`、`version`。只提供该侧获准合成材料。
   通过以下命令装配并保留创建 UID 回执。

   ```bash
   node deploy/ack/external-service-acceptance/materials.ts stage \
     "$namespace_uid" "$protected_material_a" "$protected_material_b" > "$protected_material_receipt"
   ```

   若只成功写入一侧，重跑时把原受保护材料回执作为最后一个参数，并将输出写到
   新回执文件。工具核对已写侧原 UID 和不可变内容，仅对缺失侧执行 dry-run 与
   创建。续做保留缺失认证 Secret 及两个签发用 Secret 的容量。同名对象没有原
   创建回执时停止。将真实授权、网络、材料
   回执各自的 SHA-256 随原两项绑定字段写入受保护 Environment 变量，字段依次为
   `accessReceiptSha256`、`networkReceiptSha256`、`materialReceiptSha256`。
   权限、数据面和材料回执由安装者保留，工作流只取脱敏摘要。

### 原安装中断与十二项续点

仅用于[首次引导回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/5122#issuecomment-7512582342)
记录的这一次中断。由原安装者进入单一写入窗口，沿原安装流程核对集群
`kube-system` UID、原安装身份指纹、受保护 main 的完整 SHA，以及
`ack-4438-receivers` Environment 的 main 限制和 OIDC audience。
使用已合入本修复的干净 main 检出。回读 GitHub 组织和仓库的不可变 ID。
原回执目录保持只读，所有新读回、计划和写入结果保存在独立的受保护目录。
保留原 namespace UID 标签和三条 Policy 的 UID。

每一阶段按原 `bootstrap-reviewed.json` 的 18 个条目下标重新回读。
对每项执行 `kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" get
--ignore-not-found -f "$original_item" -o json`。空输出且退出码为零
表示未创建，其他错误立即停止。回读所有项目，包括集群级项目与两个
namespace 的 Role 和 RoleBinding。另回读原 namespace 的完整 JSON，
并用原配额命令核对原配额和使用量与中断记录相同。

写 Policy、Binding 或 RBAC 前，通过 Environment 变量列表确认
`ACK_4438_INSTALLATION` 确实未设置。用原身份提交 SubjectAccessReview，
核对专用主体在两个具名 namespace 和集群范围的原 6 个 RBAC 对象所授权限
尚无意外的允许。请求范围使用原计划的每条 rule、verb、资源组、名字和
namespace。未知、失败、`evaluationError` 或任何意外允许均停止。
已有专用授权时保留现场并回查原审计和执行窗口。

续做助手使用原写入回执和实时读取。当前执行从第三步开始，前两步是已经完成的
历史记录。先由原安装者从原回执和 repair / bindings 留档准备受保护交接。
使用 `umask 077` 和安装者本人持有的 0700 目录。原文件保持原位，交接只保存路径
与摘要。以原审计记录核对每条来源，来源丢失或与审计不符时停止。

准备 `source_paths` JSON。各路径必须为绝对路径，指向本人持有、权限 0600 的
普通文件及本人持有的私有父目录。来源和交接文件都必须有独立 inode。

| 字段 | 已保存的文件与顺序 |
| --- | --- |
| `created` | 原安装目录的 `item-{0,2,4}.observed.json`。保留 CREATE 的 metadata 投影 |
| `readbacks` | 同一原目录的 `item-{0,2,4}.current.json`。CREATE 后紧接的完整 GET |
| `dryRuns` | 同一原目录的 `item-{0,2,4}.simulated.json`。CREATE 前服务端 dry-run |
| `writes` | 清单的 18 个下标。位置 1、3、5、7、9、11 为 `bindings-item-<下标>-write.json`。位置 4 为 `repair-deployment-write.json`。位置 6、8、10 为 `repair-item-<下标>-write.json`。位置 0、2、12–17 填 `null` |

用原 `bootstrap-reviewed.json` 设置 `protected_original_plan`，用原 `caller.sha256`
设置 `original_caller_receipt`。组织和仓库 ID 取自[安装者步骤](#安装者)。
离线命令校验原包、历史声明、原生响应和已核定的历史文件摘要，独占创建新的
`handoff_path`。保存标准输出为原安装者单独保管的 `handoff_receipt`。
续做参数 `handoff_sha256` 只从该回执读取。

```bash
set -euo pipefail
umask 077
node deploy/ack/external-service-acceptance/bootstrap-resume.ts \
  prepare-handoff "$protected_original_plan" "$source_paths" "$owner_id" "$repository_id" \
  "$original_caller_receipt" "$handoff_path" "$handoff_receipt"
handoff_sha256=$(jq -er '.sha256' "$handoff_receipt")
```

准备入口会以独占、原子方式创建 `handoff_receipt`。目标已存在时命令失败并保留原文件，
重试必须使用新的回执路径。`handoff_path` 也只能独占创建，成功后的索引和摘要不会被重试清空。

每阶段从即时回读生成独立的 `fresh_snapshot` 文件。接续工具重新读取受保护交接
引用的文件，核对快照中的原生回执与这些来源一致。历史 GET 和 dry-run 始终从
交接读取。校验失败时暂停并核对原审计。

| 字段 | 内容 |
| --- | --- |
| `namespace` | namespace GET 的完整响应 |
| `installationPresent` | 对受保护 Environment 的实际核对结果，进入各阶段时均为 `false` |
| `unexpectedAccess` | 实际授权核对结果。授权前要求没有意外允许，`finish` 时要求专用授权仅来自本次计划，均填 `false` |
| `created` | 交接中三条原 CREATE 投影的 JSON 内容，保持原顺序 |
| `live` | 按原清单下标排列的 18 项 GET，缺失填 `null` |
| `writes` | 交接中按清单下标排列的原生写入响应的 JSON 内容，未写入填 `null` |

1. 历史 `repair` 阶段只允许更正原 Deployment Policy。提取 `.patch` 后先做
   服务端 dry-run，随后用原 patch 正文执行真实写入。两个 JSON Patch
   `test` 分别固定原 UID 与此次读回的 `resourceVersion`，任何失败均停止。
   在新回执保存 patch 写入响应，确认 UID 保持且 generation 从 1 到 2。
   排除成功但响应丢失前，保持现场等待审计对账。

   ```bash
   jq -ce '.patch | select(length == 3)' "$protected_stage_plan" > "$protected_patch"
   kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" patch \
     validatingadmissionpolicy ack-4438-receivers-deployment --type=json \
     --patch-file "$protected_patch" --dry-run=server -o json > "$protected_simulated"
   kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" patch \
     validatingadmissionpolicy ack-4438-receivers-deployment --type=json \
     --patch-file "$protected_patch" -o json > "$protected_deployment_write"
   ```

   按计划的 `.create` 依次补齐 Service、Certificate、Ingress 三条 Policy。
   每项沿原安装的单项服务端 dry-run、`kubectl create`、实时回读顺序执行。
   `create` 要求同名对象缺失，回执分别保存写入与回读的 UID 和版本。
   对六条 Policy 的写入代逐条等待
   `kubectl wait --for=jsonpath='{.status.observedGeneration}'=<generation>`。
   再回读同一 UID、generation、spec、`status.typeChecking` 和 warning。
   警告、超时或缺少类型检查结果即停止。原 ConfigMap 和 NetworkPolicy 只回读。
2. 历史 `bindings` 阶段的快照包括六条 Policy 的当前代零 warning 结果。
   按 `.create` 的顺序逐项执行 dry-run、`create` 与读回，保存六条绑定的
   写入响应。逐条回读确认每个 `policyName` 对应实际 Policy，
   且 `validationActions` 恰为 `["Deny"]`。
3. 当前十二项的续做入口为 `probe-and-plan-rbac`。执行前再次核对
   受保护 main 的完整 SHA 等于干净检出的 HEAD，使用原安装身份、原回执
   `caller.sha256` 和 `ACK_4438_INSTALLER_KUBECONFIG`。为这一安装在
   原安装者的 0700 目录选用唯一的探针日志绝对路径。首次执行时由工具创建日志
   并在第一次 PATCH 前持久化写入意图。所有重试和撤回沿用同一路径。
   计划和诊断另存为本次受保护回执。

   **这一阶段实际 PATCH 已安装的 Policy。** 助手先核对十二项的原写入凭证和
   实时 UID、版本、generation、spec。随后每次仅在一条原 Policy 的匹配表达式中
   附加一个分支，限原安装者用户名、`request.dryRun == true`、CREATE、原 namespace
   和该条具名对象。保留专用 writer 分支和全部原验证。原安装者使用自己的 CREATE
   权限发起固定负样本和合法样本的两次服务端 dry-run。负样本只增加一个合法但未声明
   的标签，要求对应 Policy、Deny Binding 与原声明验证消息同时命中。合法样本须获准。
   诊断区分授权拒绝、对应准入拒绝和其他 API 或传输失败。授权层普通 Forbidden、求值
   失败、未命中或超时均阻止生成 RBAC。

   每次 PATCH 都绑定原 UID、即时 RV 和精确现有 spec，写入时只改匹配表达式。
   助手分别等临时和撤回后的 generation 被观测且零 warning。日志记录每条的写前意图
   和两次原生响应的 UID、版本、generation、spec 摘要。日志无需记录完整的临时 spec
   或原安装身份。停在临时态时，包含身份的原生 GET 仅保存于安装者的受保护快照。
   六类均通过准入正反例、六条 Policy 均恢复正式声明并重新读回原 Deny 后，才输出 RBAC。

   ```bash
   node deploy/ack/external-service-acceptance/bootstrap-resume.ts \
     probe-and-plan-rbac "$protected_original_plan" "$fresh_snapshot" "$owner_id" "$repository_id" \
     "$original_caller_receipt" "$protected_probe_journal" "$handoff_path" "$handoff_sha256" \
     > "$protected_stage_plan" 2> "$protected_probe_diagnostics"
   ```

   任一失败都停止授权。若已确认临时写入，助手会尝试按同 UID、即时 RV 和精确临时
   spec 原位撤回。进程中断留下临时状态时，先核对原进程的终态和同安装日志，确认
   无并发执行后再处理遗留的日志锁。补采十二项的实时快照，改用 `retract-probe`
   并使用第三步同一命令的其余参数和新快照，将结果另存。该阶段只撤回有完整原生
   临时响应且仍精确匹配的
   原 Policy。若写入前意图在日志中而原生响应缺失，或现场 UID、版本、generation
   或 spec 漂移，保留现场与日志，从原安装审计对账。撤回后重新采集快照再做就绪验证。

   保存成功计划的 `.denials`，在原单一写入窗口内按原 Role、ClusterRole、
   RoleBinding、ClusterRoleBinding 顺序补齐六项 RBAC。逐项 dry-run、`create`、
   即时回读并保存 UID 和版本。每项保留 `kubectl create -o json` 原生响应。
   若授权只完成一部分，保留成功计划和原生响应，从同一计划核对已完成项再补缺项。
   原生响应缺失或同名资源归属不明时，先沿原安装审计对账。该准入证明与真实专用
   OIDC 的授权及 Secret 读取
   隔离是独立回执，后者、网络、材料与恢复仍按原安装流程签收。

4. 六项 RBAC 完成后，回读专用主体的实际授权并对照原授权表。复制路径索引到新文件，
   将 `writes[12..17]` 填入六项各自的原生 CREATE 响应路径，顺序仍以原清单为准。
   用准备交接的同一条命令，将子命令改为 `prepare-finish-handoff`，产出新的
   `handoff_path`、`handoff_receipt` 和 `handoff_sha256`，
   保留十二项交接原件。随后采集 18 项快照，以第三步同一命令改用 `finish`，
   传入同一探针日志、原 caller 回执、此次快照和新交接及摘要。通过后执行配额
   和绑定步骤。
   使用原 `materials.ts quota-plan` 和版本前置条件执行原配额步骤。
   按原步骤只创建初始 `ACK_4438_INSTALLATION` 绑定并读回，恢复和清理
   仍沿 [安装者](#安装者) 的权限、网络和材料验证。原安装者将新回执关联到
   原回执，交回原发布流程。

### 固定接收端运行制品接续

1. 发布 Worker 从受保护 main 执行现有 `Publish images` 正式发布，使用已合入的
   SHA 作为 `full_release` 的 `source_sha`。具名 `ack-4438-receiver` 使用固定
   Node 24 Alpine 基础镜像。记录发布 run、attempt、source SHA 和
   `published-indexes` 中的 `linux/amd64` 子 manifest digest。等待该发布
   run 和 attempt 的正式 `Mirror images` 回执。补同步时仍使用同一发布
   run 和 attempt。记录镜像同步 run、attempt 及该项 `copied` 或 `present`。
   缺少制品、平台错配、同步失败或超时均在此停止。固定制品发布产生版本索引，
   同步和部署全程使用摘要引用。稳定版本不会为该制品生成 `latest`。
2. 从通过的回执构造 `ACK_4438_RUNTIME`，只含六个字符串字段
   `sourceSha`、`publicationRun`、`publicationAttempt`、`mirrorRun`、
   `mirrorAttempt`、`digest`。私有前缀通过原受保护渠道提供为
   `ACK_4438_RUNTIME_PREFIX`，在接收端 Environment 中使用同名 secret。
   执行器以经核验的发布与镜像同步回执确定公开 OCI 源、架构及摘要，并把
   受保护前缀同同步回执的摘要比较。Kubelet 沿现有镜像拉取通道拉取。
   公开回执只记录公开 OCI 引用及脱敏摘要。配置了制品的正式运行另外保留
   `receiver-runtime-<run>-<attempt>`，记录发布与同步各自的验证状态及超时阶段。
3. 发布 Worker 和原安装者进入原单一写入窗口，确认没有正在进行的恢复、清理或
   探针。保留原受保护 Environment 绑定的副本，在窗口内暂时清除
   `ACK_4438_INSTALLATION`。用受保护 main 检出确认
   `ACK_4438_REVIEWED_SHA` 等于受保护 main 的完整 SHA。原安装者将这两个
   制品变量提供给本地助手，沿原至少权限安装身份采集 18 项实时快照，
   用原包、原调用者指纹、闭合日志和最终交接摘要生成计划。保留该次快照
   及全部原生历史来源。两个输出路径位于安装者持有的私有目录。

   ```bash
   set -euo pipefail
   umask 077
   node deploy/ack/external-service-acceptance/bootstrap-resume.ts \
     plan-runtime-policy "$protected_original_plan" "$fresh_snapshot" "$owner_id" "$repository_id" \
     "$original_caller_receipt" "$protected_probe_journal" "$handoff_path" "$handoff_sha256" \
     "$protected_runtime_plan"
   ```

   从计划提取 `.patch` 存入私有文件。原安装者在同一窗口先做服务端 dry-run，
   再用同一 Patch 写该具名 Deployment Policy，保存原生响应。Patch 约束原
   UID、RV、generation 和完整 spec，变更范围限 A/B Deployment 的镜像值。
   同一窗口出现漂移、同名对象重建、授权不符或临时探针状态时停止。

   ```bash
   jq -ce '.patch' "$protected_runtime_plan" > "$protected_runtime_patch"
   kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" patch \
     validatingadmissionpolicy ack-4438-receivers-deployment --type=json \
     --patch-file "$protected_runtime_patch" --dry-run=server -o json > "$protected_runtime_dry_run"
   kubectl --kubeconfig "$ACK_4438_INSTALLER_KUBECONFIG" patch \
     validatingadmissionpolicy ack-4438-receivers-deployment --type=json \
     --patch-file "$protected_runtime_patch" -o json > "$protected_runtime_write"
   ```

   等待该 Policy 的新 generation 被观测、类型检查无 warning。用同一条计划
   命令改为 `verify-runtime-policy`，保留写前快照和其余来源参数，最后两个
   参数改为新受保护验证回执路径和 `protected_runtime_write`。它核对原 Policy
   UID、新 generation、实际写入版本，以及其余 17 项的原版本。两阶段的具名
   读回接受单对象或含唯一目标的 v1 List。空列表、多项、目标错配或读取失败时停止，
   保留写前快照、原始响应和最终交接。
   PATCH 结果未知时保持恢复入口停用，沿原 ACK 审计对账，取得同 UID 的原生
   写入回执后再验证。按验证回执中的 `declarationDigest` 和 `runtimePolicy`，
   与原 `namespaceUid` 一起设置新的初始 `ACK_4438_INSTALLATION`，先跑
   `status`。按原现场门禁重新取证后再登记权限、网络和材料摘要。

### 固定拉取材料与冷启动

原集群安装者沿 [#4506 已有供应记录](https://github.com/AgoraIO-Extensions/agent-infra/issues/4506)，
从私有 Helm 的原受保护 `agent-infra/.secrets/prod/external/harbor-dockerconfig.json`
读取现有 Harbor 认证。引用原路径，由安装者从原受保护 checkout 只读打开。文件、目录和符号链接按原路径校验，新回执使用私有权限。Registry 前缀和固定
receiver 仓库的实际 pull 授权与正式同步回执同时核对。供应程序在内存中将同源认证条目
定向到固定 receiver 仓库，接收 Secret 的值走 API 标准输入。原凭据的实际 Registry
权限范围见 [只读授权回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/5552#issuecomment-7658677819)。

原安装者在原单一写入窗口，从受保护 main 运行以下步骤。保留原 18 项来源、最终交接
与独立日志。从原已评审四个源记录按原顺序提取具名 ECI 节点至安装者私有 JSON 数组。
`ACK_4438_RUNTIME`、`ACK_4438_RUNTIME_PREFIX` 与 `ACK_4438_REVIEWED_SHA` 沿用
固定制品步骤的公开绑定。

1. 先产生具名隔离 Policy/Binding 声明。核对声明，用原安装权限逐个独占创建，
   保存原生响应，等待各 Policy 已观测该 generation 且类型检查无 warning。
   原文件和新回执均位于原安装者持有的私有目录。

   ```bash
   set -euo pipefail
   umask 077
   set -o noclobber
   material_tool=deploy/ack/external-service-acceptance/materials.ts
   fixed_inputs=("$original_caller_receipt" "$protected_eci_nodes" "$owner_id" "$repository_id")
   node "$material_tool" plan-pull-guard "${fixed_inputs[@]}" "$protected_guard_plan"
   ```

   原安装者回读同名状态，按评审过的声明逐个创建并留存对应原生响应。核对生效后运行以下命令。

   ```bash
   node "$material_tool" pull-isolation-inputs "${fixed_inputs[@]}" "$protected_isolation_inputs"
   ```

2. 在集群仍缺具名拉取材料时，核对各类 Binding 的实际服务端拒绝和存量引用。
   从 `pull-isolation-inputs` 的结果读取 `checkpoint`。将原值传给正式
   `receiver-permission-check` 的 `receiver_isolation_checkpoint` 和恢复
   `status` 的 `pull-isolation-checkpoint`。使用同一安装窗口内受保护 main
   的运行回执。普通身份也在该窗口核对，并在其私有身份回执附上该摘要。
   按固定请求顺序保留实际 `SelfSubjectReview` 和每个 `SelfSubjectAccessReview` 的 API 响应。
   采集 `restore`、直接 `production`、`productionDelegate` 及
   `ordinary`（该 namespace 的 default ServiceAccount）四个实际身份。旧
   production 授权与现用直接 OIDC 使用同一主体。正式生产 Plan 在两种身份的
   `receiverPermissions.identities[].pullIsolation` 附上经过回显核对的授权结果。
   用初始 18 项绑定先执行专用恢复工作流的 `status`，取其 `pullIsolation`。
   执行器沿原专用 OIDC 凭据和 API CA 直接向两个固定 v1 审查端点提交
   请求。服务端身份、审核目标及判定全部核对后才能取得隔离回执。
   保留这三份身份回执对应的具名运行、attempt 和源码。普通身份沿原安装通道核对 API 回显。
   对实际可接触该命名空间的其他
   相关无权路径，同样先检查直接读、改写、准入和间接消费。任一意外允许或来源
   不明时停止。将身份响应和审查响应分别放入私有 JSON 的
   `.actors.<role>.identity` 与 `.actors.<role>.reviews`，带入同一窗口的
   `namespaceUid`、`guardSha256` 和 `authorizationSha256`。
   具名授权回执须自带原 `checkpoint`。供给和探针规划重新读取各具名
   Policy/Binding 和 RBAC，摘要变动后在同一入口重新取证。首次供应前复验各类
   准入和已有引用。各项
   具名材料的实时存在状态和配额版本写入供给前回执。将已占用的对象只计一次，
   给缺少的拉取、两侧应用认证和 TLS 留出槽位。按原 Certificate 的状态、UID
   和临时 Secret 归属判断签发或轮换槽位是否已占用。

3. 沿下列固定入口供给 `aa4438-mock-runtime-pull`。保留脱敏材料回执，
   包含原 namespace UID、具名 Secret UID/RV、同步回执摘要及隔离摘要。
   值、类型、`immutable: true`、归属或版本无法确认时停止。写入结果不明时沿
   原 ACK 记录核对原生创建响应和当前对象。

   ```bash
   node "$material_tool" stage-pull "${fixed_inputs[@]}" "$protected_pull_receipt" \
     "$protected_isolation_receipt" "$protected_harbor_config"
   ```

   已有同名 Secret 且需刷新隔离时，保留原创建回执，以该回执重新取得检查摘要。
   程序回读同一 UID，并用带 UID 和缺 UID 的 DELETE 服务端 dry-run 复验
   Secret 策略。取得本轮四份授权回执后，在新路径保存更新后的绑定。

   ```bash
   node "$material_tool" pull-isolation-inputs "${fixed_inputs[@]}" \
     "$protected_new_isolation_inputs" "$protected_pull_receipt"
   node "$material_tool" stage-pull "${fixed_inputs[@]}" "$protected_new_pull_receipt" \
     "$protected_new_isolation_receipt" "$protected_harbor_config" "$protected_pull_receipt"
   ```

   刷新回执沿用原创建 UID 和资源版本，并绑定本轮隔离摘要。后续探针规划和恢复
   安装绑定使用当前回执。

4. 用上文原 18 项的 Policy 接续步骤，命令改用 `plan-pull-policy` 和
   `verify-pull-policy`。到 `handoff_sha256` 的参数相同。计划随后传
   新计划输出、`-` 和原镜像 Policy 写入回执（若缺则传 `-`）。
   验证随后传新验证回执输出、本次原生 Policy 写入、原镜像 Policy 写入
   （若缺则传 `-`）、写前计划。保留完整旧 spec 和 UID/RV/generation
   前置、服务端 dry-run、原生写入及同代读回。其余 17 项漂移或具名探针
   未清理时停止。将验证回执与脱敏材料回执分别登记至
   `ACK_4438_INSTALLATION` 的原声明回执字段和 `pullMaterial`。
   先走 `status`，完成下述现场回执后才启用 `restore`。

5. 发布 Worker 组织四节点冷启动。原安装者用 `plan-pull-probes` 生成逐节点
   具名 Pod，参数同上，输出后依次附脱敏拉取回执和原隔离证明路径。逐条从该私有 JSON 的
   `.pods` 取受审声明，用原安装 kubeconfig 创建。每轮回读实际节点、架构、
   `imageID`、容器 Ready 及拉取结果。探针仅暴露 Pod IP 的 TCP 8080
   `GET /readyz`。从原 Ingress Controller 验证健康允许，从原非允许源
   验证拒绝。沿原网络步骤在同放置的对照验证受审 Ingress Controller
   Service 目标可连接，再检查探针的 `EGRESS_TIMEOUT` 或
   `EGRESS_ERROR` 及策略同效。任一允许对照失败、节点不符、拉取
   失败、未就绪或无数据面证据，保持恢复入口停用。

   每轮保存 CREATE 原生 UID 并用该 UID 清理。向固定 Pod DELETE 路径
   提交 `v1/DeleteOptions`，在 `preconditions.uid` 传入本轮创建 UID。
   原生 GET 确认缺失后才做下一轮。拉取 Secret 本身清理同样仅由
   原安装者在 A/B 和探针均确认不再使用后，沿固定 Secret DELETE 路径
   以原创建 UID 作前置条件。制品同步、四节点冷启动、网络、
   A/B 恢复、TLS 和 API 各留现场证据。

### 发布与验收

```bash
gh workflow run restore-ack-4438-receivers.yml --ref main -f operation=restore
gh workflow run restore-ack-4438-receivers.yml --ref main -f operation=status \
  -f original-run-id="$restore_run_id" -f original-attempt="$restore_attempt"
```

工作流只创建缺失对象。续做时为 `restore` 提供同样的两个原运行参数。
已记录对象必须与原回执的创建 UID 和声明一致。若请求结果未返回且没有可信的
创建回执，暂停并由安装者用该原运行的 API 审计证据核实。成功创建的 UID 经审计
确认后，按下文清理该次恢复，再重新发起恢复。已有对象发生漂移时暂停。每次运行的 `receiver-receipt-<run>-<attempt>` 留有
写前计划、写入时的版本及现场回读，`status` 可以绑定原写入作就绪对账。

从受控网络用原材料核对标准 TLS、v1 manifest、授权查询和跨侧拒绝。
凭据由本地文件读入内存。命令输出两侧收件标识和适用的授权版本。

```bash
node deploy/ack/external-service-acceptance/materials.ts verify \
  "$protected_material_a" "$protected_material_b" > "$protected_field_receipt"
```

安装者沿原受保护日志路径按原具名 Deployment 查询脱敏收件。用
`x-agent-infra-receipt-id` 对账实际响应，交验收 Owner 两侧各自的认证引用和
收件回读方式。两个工作负载的真实放置、实际 TLS/授权和启用回执均通过后再交接。

### 清理执行

安装者为同一受保护绑定登记 `cleanup`，包含原 `runId`、`attempt`、
`ownershipReceiptSha256` 和 `fieldEvidenceSha256`。核对认证 Secret 的创建 UID，
以及已签发 TLS Secret UID 与原 Certificate UID 的关系，独立保留材料归属证据。
未完成的恢复记录当时实际就绪和签发情况。

恢复写入前，执行器把服务端 dry-run 通过的对象状态摘要写进受保护的原回执。
摘要覆盖声明和准入后的配置，排除版本、状态及服务端分配的 Service 地址等
非声明字段。Service 地址族和地址族策略仍参与比较。

若 API 创建响应丢失，安装者从原受保护路径取得该次实际创建成功的 ACK 审计事件。
Metadata 级别的 `ack-4438-receivers-<kind>/created-object` 注释证明对象名称及
服务端分配的 UID。用下列命令核对原运行、专用身份、201 结果和注释，再具名
回读同一 UID。回读状态必须符合原回执的写前摘要。将名称、UID 和审计编号
登记为 `cleanup.auditedCreation`。

执行器再次核对原待写对象、现场 UID 和写前摘要，以 UID 和刚核对的资源版本作为
删除前置条件。缺少写前摘要或真实创建事件、UID 不匹配或状态漂移时停止。
用于预检的 dry-run 事件不能作为清理凭证。原回执和审计事件留在受保护路径。

```bash
node deploy/ack/external-service-acceptance/materials.ts audit-create \
  "$protected_audit_event" "$protected_restore_receipt" "$owner_id" "$repository_id"
```

```bash
gh workflow run restore-ack-4438-receivers.yml --ref main -f operation=cleanup \
  -f original-run-id="$restore_run_id" -f original-attempt="$restore_attempt"
```

执行器移除这对接收端的专用具名对象。安装者随后通过原权限路径，按各自原
创建回执及服务器端 UID 删除前置条件回收尚存的三个专用 Secret。只对安装者
已查证原归属及 UID 的具名对象执行，TLS Secret 须与原签发记录一致。
关闭清理登记前回读共享路由。若后续须再次恢复，先重新验证并登记材料回执。

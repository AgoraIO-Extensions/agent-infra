# 原 SIG Core 安装的首次目录发布装配

固定目标为 `ack-community-m1-4405` 中的 Helm release `ack4519-d215`。本入口只适用于
r29 仍为 `deployed`、未出现后继修订且有独立授权的首次装配，目标是在同一 release 写入 r30。应用镜像沿正式
[822f676d 发布的 amd64 制品](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/46335169574)。
新基线保留原 Codex 和 `publicationIds: {}`，将已经在 Worker 生效的 RuntimeHost digest
写入 Helm values。首次装配沿用保留的配置和持久资源。API/Worker 切换有就绪读回，
数据库迁移 hooks 关闭。

## 原安装私有供给

由原安装发布者通过现有私有供给投递，配置和凭据均保留在原 namespace。

| 对象 | 键和用途 |
| --- | --- |
| Secret `ack4405-publication-assembly` | `assembly.json` 提供 `schemaVersion: 1`、`release: "ack4519-d215"`、`appSource: "822f676d592daec87c3e6613468d32023e972353"`、`baselineRevision: 29`、`releaseSha256`，以及下文的身份和 PVC 绑定。 |
| Secret `ack4405-publication-authority` | `publications.json` 是现有发布配置协议的单条授权记录，由 API 与 Worker 各自挂载。 |
| Secret `ack4405-publication-tls` | `kubernetes.io/tls`，服务证书的精确 DNS SAN 为 `agent-infra-template-publication.ack-community-m1-4405.svc`。 |
| ConfigMap `ack4405-publication-ca` | `ca.crt` 仅包含为该控制通道签发的专用 CA 证书。 |

`assembly.json.target` 取原安装已有的 `namespace`、`namespaceUid`、`clusterUid`
（`kube-system` UID）和 `installationId`（namespace 的 bootstrap-id 标签）。
`pvc` 传原 C1 PVC 的 `name` 和 `uid`。由原安装发布者回读当前绑定。
`releaseSha256` 为 r29 Secret 的 `data.release` 原字符串的 SHA-256 十六进制，
可在管道中直接散列。保留原配置 hash、原 PVC UID 和实际停止态作为发布窗口证据。

发布供给的 `schemaVersion` 为 `1`。唯一记录的 `issuer` 为 `ack4405-publication`，
`keyVersion` 由发布者管理，`keyBase64` 解码为 32–128 字节，沿原私有供给传递。
`binding` 使用 [现有发布合同](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)。
它绑定原安装 `deploymentRef`、新的具名 `publicationId`（仅字母、数字、下划线、连字符）、
`templateId: "codex"`、正式候选的配置修订和验证引用、
[候选发布 46897568586/1](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/46897568586)
的 Codex amd64 digest、`expectedPreviousPublicationId: null`、
`servicePrincipalRef: "ack4405-codex-publisher"`、授权修订、截止时间和实际 `operatorIds`。
该供给只授予本次发布用途。管理员登录、候选验证和目录采用各自沿原合同执行。

## 发布者入口

专用 GitHub Environment 为 `ack-4405-publication-assembly`，授权受保护的 `main`，
配置原 ACK API 的 OIDC audience。该 workflow 与原维护工作流共用同一个 Actions 串行组。
发布者开窗前确认没有其他原安装的 Helm 或管理写手，保留 r29 及更早历史，
持续核对无 r30 后继直到获准 apply。原维护身份继续执行自己的入口。

为该 Environment 的专用 ACK 主体限定权限。既有 plan-only 权限用于读取。核对已合入的守卫后，
原发布者仅在批准的专用短时窗口设置下表权限。集群读取限于原 namespace、
`kube-system`、API discovery 和原 release 清单中的具名 admission 对象。namespace 内
读取绑定的私有供给、原 C1 PVC、原 release 清单和新建目标。就绪读回只对三个具名
Deployment 使用 `list`/`watch`，以 `metadata.name` 为选择器。写前用同一专用身份调用
SelfSubjectAccessReview。该 API 返回授权判定，调用本身不持久化对象。

| 范围 | 请求和目标 | 限制 |
| --- | --- | --- |
| 原 namespace | `PATCH` `agent-infra-api`、`agent-infra-worker`、`agent-infra-web` 三个 Deployment | 发布配置、控制通道和已生效的 RuntimeHost digest 入账。 |
| 原 namespace | `POST` 两个新内容寻址配置 Secret、`DELETE` 两个原内容寻址配置 Secret | 两对名字分别来自原和目标 API/Worker 的实际配置挂载。 |
| 原 namespace | `POST` 两个发布 ConfigMap 和 `agent-infra-template-publication` Service | 用批准回执中的精确名字。 |
| 原 namespace | `LIST` Helm Secret 历史、`POST` `sh.helm.release.v1.ack4519-d215.v30`、`PUT` 具名 v29 和 v30 | 在同一 release 保留历史。新 r30 先记为 pending，成功后更新 v29 和 v30。 |
| 原 namespace | `PATCH` StatefulSet `agent-infra-postgres` | `spec.volumeClaimTemplates` 的原数组。存储类、申请量、访问模式和原 PVC 保持。 |
| 集群 | `PATCH` MutatingAdmissionPolicy 与 MutatingAdmissionPolicyBinding `ack-community-m1-4405-session-eci` | 只重申已有 `meta.helm.sh/release-name` 和 `meta.helm.sh/release-namespace` 注解。 |
| 集群 | `PATCH` ValidatingAdmissionPolicy `ack-community-m1-4405-agent-workload-eci` | `spec.matchConstraints.resourceRules` 的原数组。规则匹配范围、校验表达式和绑定保持。 |

对具名写分别授予表中的 verb、API group、resource 和 `resourceNames`。原 namespace
的集合 `CREATE` 只授予 Secret、ConfigMap、Service。Helm Secret `LIST` 是原 namespace
的集合读取，Helm 在客户端指定 release 标签。RBAC 和准入均不按该标签过滤读取结果。
历史保留依赖具名 `UPDATE` 仅限 v29/v30、`DELETE` 仅限两个原配置 Secret，以及 Helm
`--history-max 0`。

三个集群 `PATCH` 和 PostgreSQL `PATCH` 由受保护的 main、具名 RBAC、精确字段和渲染、
原对象 UID、前后读回共同限定。RBAC 不限制请求字段；写前读回与 Helm 写不是 API 原子
条件。Kubernetes 动态准入策略豁免 admission 配置对象，本入口对它们保留具名授权。
窗口禁止 RBAC、PVC、数据库、业务会话、Pod exec、port-forward 写权限和其他 namespace 的
写权限。原 C1 停止态和具名 PVC 由发布者只读核对。

### 集合 CREATE 的短时准入

原发布者先在 `ack-4405-publication-assembly` 的受保护 `main` 运行 `plan`，取本次批准的
原始计划 JSON。`createGuard.actor` 是按 GitHub repository owner ID、repository ID 和
固定 Environment 组成的 Kubernetes OIDC 用户名，开窗时核对它与该 Environment 的实际
身份及专用 RoleBinding 主体一致。`createGuard.namespaceUid` 必须是原 namespace 的 UID。

原发布者在计划对应的完整 executor commit 从已合入源码生成两个同名对象
`ack4405-publication-assembly-create`，分别为 `ValidatingAdmissionPolicy` 和
`ValidatingAdmissionPolicyBinding`。源、批准指纹、允许名称、身份和 namespace UID 直接
写入策略，无额外参数对象。生成文件只含计划的非秘密字段。守卫的 source 注解始终取原计划
的 source，当前执行 commit 推进后也使用该计划与守卫。

```bash
node deploy/ack/isolated-publication-admission.ts \
  "$ACK_4405_PLAN_JSON" "$ACK_4405_APPROVED_PLAN" > "$ACK_4405_GUARD_JSON"
kubectl --kubeconfig "$ACK_4405_ADMIN_KUBECONFIG" create -f "$ACK_4405_GUARD_JSON"
```

短时写权限生效前，原发布者回读两个对象，核对名称、计划/source 注解、当前 spec、
`Deny` 绑定、两个 API 默认的空 selector，以及策略 `status.observedGeneration` 与 `metadata.generation` 相等且
`status.typeChecking` 已出现、无表达式警告。执行主体仅有这两个具名准入对象的 `get` 权限，
由原发布者持有创建及收口权限。

开通专用最小授权后，批准入口会在任何 Helm 写之前用真实 OIDC 身份读回同一规则和绑定，
分别发送 Secret、ConfigMap、Service 的越界 `dryRun=All` 合成请求，并验证错误确实来自该
Policy/Binding。它还对具名 r30 的合成 `pending-upgrade` 历史元数据做一次允许的
`dryRun=All`，确认规则可接受批准目标。API dry-run 不持久化探针对象。规则缺失、错误、不
生效或无法核验时，实际 Helm 写保持关闭。窗口收口先撤回专用写权限，再撤去本次具名规则和绑定。

```bash
gh workflow run assemble-ack-4405-publication.yml --ref main -f command=plan
gh workflow run assemble-ack-4405-publication.yml --ref main -f command=apply \
  -f plan_sha256="$ACK_4405_APPROVED_PLAN" -f plan_run="$ACK_4405_PLAN_RUN_ATTEMPT"
```

计划回执包含原发布、已采用 Codex、RuntimeHost digest、批准候选的 publication ID、
Helm 版本和 `writes`。`writes` 逐条列出 10 项语义变化、3 笔历史请求和 4 笔附带 PATCH。
Helm 3.18.5 对未注册类型重申目标的 release 注解，对原生类型重申与服务端默认形态不同的
数组。附带项绑定原对象 UID，计划复用原 release 清单和 Kubernetes 默认值归一化比较，
原声明、原对象和目标声明必须语义一致。计划核对发布卷和挂载的完整形态、TLS/CA/授权
与代理供给的引用，以及两份 nginx 配置的精确内容。两条管理路径及其精确 URI 校验必须
包含供给中的实际 publication ID。两个新配置 Secret 的完整数据、元数据和内容寻址名称
从受信 r29 配置及本次发布投影推导。server dry-run 校验
渲染和读取路径。使用同源 Chart 的合成回归解码实际 Helm 历史请求并核对所有请求目标；
正式命令保留 TLS 和 OpenAPI 校验。

在 `plan_run` 填原成功计划的 GitHub Actions `run ID/attempt`，用原计划的摘要进行 apply。
同源可省略 `plan_run`，入口只在当前 commit 上的成功计划中按批准摘要找唯一匹配；若证据缺失
或无法唯一确定，使用原回执的明确运行号与 attempt。跨源必须提供 `plan_run`。
入口通过固定 GitHub API 校对同仓、原 workflow、main、原 attempt 的成功作业、关联
Environment、计划日志和 Git tree。原计划 commit 必须在当前受保护执行 commit 的历史中。
入口用工作流内建 token 读取证据，关联 Environment 的 check run 只需 `checks: read`。
鉴权失败或额度不可用时保持 apply 关闭。
旧计划仍使用原 SHA 摘要规则，tree 与 run/attempt 由 GitHub 绑定。新计划摘要直接绑定
`planExecutor` 的完整 source、tree、run 和 attempt。apply 回执同时报告原 `planExecutor`
与实际 `executorSource`、`executorTree`、`executorRun`、`executorAttempt`。

指纹还绑定 Helm 版本、固定目标/安装身份、原 release、所有具名写、
CREATE 准入身份和 namespace UID、渲染结果、私有供给和原清单对象的 UID 与资源版本，
以及原历史和 PVC。apply 在当前受保护 main 的完整源码树上重算全部效果，和原成功计划的
回执及批准摘要核对。授权查询通过后，按原身份重新读取私有供给、历史和原清单对象，再
核对批准前的对象身份和资源版本。新建目标必须明确返回 NotFound。任一未授权、未确认的权限、对象碰撞或漂移在
启动真实 Helm 写之前拒绝。实际写入仍由
原生 Helm 执行，post-renderer 检查最终渲染摘要。

写后核对两笔历史 Secret 及其存储的 release、namespace、revision 和状态，确认原 r29
UID 保持且状态为 `superseded`、r30 状态为 `deployed`。再读回两个原配置 Secret 已移除、四个附带对象的 UID
和语义、API/Worker/Web 就绪、原活动 Codex、空 `publicationIds` 和原 PVC UID。发布者另行
读回原 C1 停止态。计划和部署回执不签现场 prepared、资格或采用。写入响应或读回无法确认时，
保留本次原尝试，按原 release 的 r30、r29、原 Deployment UID 和原/新配置对象核对实际状态。
结果待核实期间不再次发送 apply，也不自动回滚。

## 把新基线交给原维护入口

完成 r30 回读后，原私有供给维护者用 apply 回执的 `observedRevision`、
`releaseSha256` 和 `workerConfiguration.name/sha256` 刷新
`ack4405-maintenance` 的 `maintenance.json`。分别填写 `repair.revision`、
`repair.releaseSha256` 和 `workerConfiguration`，确认
`repair.runtimeHostDigest` 仍等于已修复 digest。原 App 与活动 Codex 的发布引用继续绑定
822f676d，原修复前的旧 digest 仍记录在 `repair.previousDigest`。
核准维护窗口后再写入该入口使用的 `repair.helmHistoryRetained`。

维护身份的具名读取权限同步核到 r30、紧邻 r31 和新挂载的 Worker 配置 Secret。
先从受保护维护入口运行 `status`，确认 r30、RuntimeHost digest、Worker 配置摘要和
r31 明确缺失，再执行恢复候选资格。装配入口无维护供给写权限。

## 原管理员批准及发布者读取

首次装配阶段的授权供给可使用待规划引用 `pending-qualification`。在原管理员创建
prepared 记录前，沿[固定恢复候选的发布顺序](./ACK-REDEPLOY-WORKFLOW.md#固定恢复候选的发布顺序)
运行受保护的计划命令，再由供给维护者把该计划的 `validationRef` 写入同一条授权。
原管理员批准并持久化采用该引用的绑定。

保留登录地址 `https://localhost:18451` 和原 TLS 信任。由原安装发布者将该地址现有的本地
TLS 转发后端指向只监听本机的具名 Web Deployment 转发。原 TLS 反代的本机后端是 `127.0.0.1:18450`：

```bash
kubectl --kubeconfig "$ACK_4405_ADMIN_KUBECONFIG" -n ack-community-m1-4405 \
  port-forward --address 127.0.0.1 deployment/agent-infra-web 18450:8081
```

Web Pod 的 8081 仅绑定回环地址。常规登录和业务入口代理到同 Pod 的原 Web 端口。
在原地址通过标准登录确认当前 session 属于仍为 active 的 system_admin 且其用户 ID
在本次 `operatorIds` 内，然后由该管理员在同源页面发起：

```js
const id = "<approved-publication-id>";
const result = await fetch(
  `/internal/ops/standard-template-releases/${id}/prepare-automatic`,
  { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ schemaVersion: 1 }) },
);
if (result.status === 202) {
  const { publicationId, status } = await result.json();
  console.log({ publicationId, status });
} else {
  console.log(result.status);
}
```

撤销使用同一 ID、请求体和管理员身份，操作名为 `revoke-automatic`。仅两个具名 POST
配置到管理员代理，精确路径、同源 Origin 和请求大小都受限。API 以实际会话授权并持久化
原记录。发布者用现有原安装 kubeconfig，在两个本机终端先接通具名 Service 的回环转发，再从已合入代码
查询同一个 publication ID：

```bash
kubectl --kubeconfig "$ACK_4405_ADMIN_KUBECONFIG" -n ack-community-m1-4405 \
  port-forward --address 127.0.0.1 service/agent-infra-template-publication 18453:443
```

```bash
node deploy/ack/isolated-publication-assembly.ts status "$ACK_4405_ADMIN_KUBECONFIG"
```

本地查询使用 Node 24、冻结依赖和仓库已构建的包。查询将已签名的 GET 发往本机回环转发，使用私有 CA 验证原控制 Service DNS 与 TLS。
发布者权限只需原安装的具名资源读取及该 Service 的端口转发。查询完成后关闭本机转发。

状态仅在合法响应和原 ID 匹配时确认。缺供给、权限拒绝、通道 NotFound 或传输待核实
分别记录。prepare 响应丢失时，先走发布者 status 回读原 ID。确认撤销用真实管理员的
`202` 回执与原 ID。撤销会收回服务身份的读取资格，所以撤销响应丢失时，服务身份的
`403` 只说明当前拒绝；沿原安装获准的审计读取核对这个 ID，结果待核实期间保留供给。
发布者将原具名 prepared 和有效候选回执交给
[原安装候选采用流程](./ACK-REDEPLOY-WORKFLOW.md#候选回执交付合同)。
正式 check 校验原记录，apply 沿原配置采用门禁，activate 等 API/Worker 对新绑定的回读。
现场由恢复任务的发布与验收 Worker 继续取证。

## 回退到原发布基线

先读回 Helm 当前 revision、原 prepared 的确切状态、原 C1 停止态及原 PVC UID。
若已 prepared，由当前真实管理员撤销并记录原操作结果。结果不明时保留供给和原记录，
等该操作核验收口。目录若已激活则按正式目录回退合同重新发布。

装配未激活时，发布者用 r29 的原 Helm values 作来源，沿应用原 release 的受保护发布路径
创建后继配置修订。保留原 App/Worker 镜像、原 Codex 和 RuntimeHost 修复 digest
`sha256:b9a23f5d9fc8c386f399da598f55183e867d4a4df39a68f3bc747674063a6183`。
确认计划只撤下发布供给的挂载、专用 TLS/Service 和管理员钩接，迁移 hooks 仍关闭。
原 TLS 反代转回 Web 8080。读取后继 Helm values 和实际 API/Worker 配置、C1 状态与 PVC
UID；确认原配置恢复后，撤去本次专用供给并撤回发布身份，保留 Helm 历史与持久数据。

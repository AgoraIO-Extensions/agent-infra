# 原 SIG Core 安装的首次目录发布装配

固定目标为 `ack-community-m1-4405` 中的 Helm release `ack4519-d215`。本入口从仍为
deployed 的 r29 开始，在同一 release 写入 r30。应用镜像沿正式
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

为该 Environment 的专用 ACK 主体限定权限。集群范围只读取 `kube-system`、
原 namespace、API discovery 和原试验已在 Helm 中的 admission policy 及其 binding。
原 namespace 范围授权具名读取基线、私有供给、TLS、原 C1 PVC 和原 release 清单对象。
Helm Secret driver 在原 namespace 需要查询本 release 历史并创建后继。Kubernetes
RBAC 的 list 和 create 权限无法按标签或对象名限制，发布窗口应在原 namespace 使用
独立、短时的授权，并用准入规则限制新增对象及发布历史。写入只需要三个具名 Deployment，
两个内容寻址配置 Secret 的交接、发布 ConfigMap/Service 和此 release 的 Helm 历史。
写手不得持有其他 namespace、RBAC、数据库、业务会话、PVC、Pod exec 或 port-forward
写权限。具名 C1 PVC 由发布者只读核对。窗口结束撤回本次 Helm 写权限。

```bash
gh workflow run assemble-ack-4405-publication.yml --ref main -f command=plan
gh workflow run assemble-ack-4405-publication.yml --ref main -f command=apply \
  -f plan_sha256="$ACK_4405_APPROVED_PLAN"
```

计划回执公开字段包含原发布、已采用 Codex、RuntimeHost digest、批准候选的 publication ID、
变化的对象名及计划指纹。计划固定 executor commit、渲染结果、原清单内全部现场对象和私有供给的资源版本。校验只折叠明确的 Kubernetes 默认与控制器元数据。
发布者核准后使用同一源指纹执行 apply。漂移在写入前拒绝。写后核对 r30、API/Worker/Web
就绪、原活动 Codex、空 publicationIds、原 C1 停止及原 PVC UID。计划和部署回执不签现场
prepared、资格或采用。写入响应无法确认时，先按原 r30 和原 Deployment UID 检查实际结果，
保留待核实，勿再次发送 apply。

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
现场由恢复任务的发布与验收 Agent 继续取证。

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

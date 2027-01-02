# Kubernetes 交付拓扑

先按[部署目标与授权](../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)选入口。
[发布 Worker](../.agents/skills/release/SKILL.md)沿原派单和授权操作。独立[验收 Worker](../.agents/skills/acceptance/SKILL.md)仅在指定环境核对、
执行获准的业务验收，集群只读。下文的安装、写入与回滚命令不授予操作权限。

| 目标 | 入口与适用范围 |
| --- | --- |
| 1.0 单账号上线 | [试点执行器](ack/runners/PILOT-EXECUTOR.md)在现有生产安装上升级，使用[固定配置](ack/runners/PILOT-INPUT.md)中的私有 chart 和 values。[正式采用 Codex](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#codex-的-paseo-发布与预览)另核真实 Web 新会话。 |
| 预览 | [普通预览](ack/PREVIEW-INPUT-INSTALLATION.md)、[访问](ack/PREVIEW-PLATFORM-ACCESS.md)与[非 Git 材料](ack/PREVIEW-DEPLOY-MATERIALS.md)。[p3](../docs/agents/development-harness.md#p3-单次发布的双侧核对)沿用原安装和单次授权。 |
| 安装与维护 | [Runner 与安装权限](ack/runners/README.md)、[首装材料](ack/INSTALLATION-MATERIAL.md)、[挂载与启动检查](ack/DEPLOYMENT-STARTUP-GATE.md)、[镜像预热](ack/PREWARM-ROLLOUT-CACHES.md)、[下载服务](helm/download-channel/README.md) |
| 观测 | [平台观测](observability/README.md)、[ACK 监控安装](ack/observability/README.md)、[测试](../tests/observability/README.md) |
| 本地与 CI | [本地整装](local/E2E-HARNESS.md)、[独立拓扑测试](#kind-拓扑验证)、[自有入口镜像提升](release/docs/signed-own-entry-promotion.md) |

## 其他环境与历史记录

- [旧生产执行器](ack/PRODUCTION-DEPLOY.md)、[生产模板预检](ack/PRODUCTION-TEMPLATE-PREFLIGHT.md)与[手工操作](ack/MANUAL-DEPLOY-OPS.md)仅供原链查阅。旧链暂停期间不据此恢复。
- [`ack/redeploy.sh`](ack/redeploy.sh) 用于另行获准的 ACK 空环境重建演练。它有自己的多模板探测和写入范围，
  不能用于现有安装升级。见[重建工作流](ack/ACK-REDEPLOY-WORKFLOW.md)、[演练记录](ack/ACK-REDEPLOY-LESSONS.md)与[原隔离安装证书维护](ack/ISOLATED-DIRECTORY-TLS.md)。
- [Pi 浏览器专项](ack/PI-BROWSER-REPORT.md)和[已停止的独立 executor 专项](ack/SESSION-EXECUTOR-ACCEPTANCE.md)保留原验证边界。

## 通用 Helm chart

以下说明[仓库内通用 chart](helm/agent-infra/)的输入和 Kubernetes 拓扑。不同入口按[实际渲染来源](ack/CHART-RENDERING.md)核对。

- `platform-worker` 始终部署在 Workload Plane，并只获得 release namespace 内的 RBAC。
- Web 与 `platform-api` 分别选择 `external` 或 `in-cluster`，两者不获得 Kubernetes API 凭证。
- Platform migration 使用独立的 Helm pre-install/pre-upgrade Job，并复用
  `platform-api` 的不可变镜像。
- `enterpriseDirectorySync.enabled` 可选部署独立目录同步服务；其 migration Job 使用独立
  DB Secret，运行 Pod 使用目录 DB、企微 Corp Secret、内部读取 Token 和 TLS Secret。
  pre-install Job 不引用安装后才创建的 ServiceAccount。
- 镜像只接受 `repository@sha256:<digest>`；values 不接受 Tag、内联数据库 URL 或密钥内容。
- `platform-api` 只挂载版本化加密公钥，`platform-worker` 只挂载包含同一版本的解密
  keyring，两个引用必须属于不同 Secret。
- Identity、Image Registry、Model Catalog、Object Storage、Kubernetes Runtime 和 Workload
  Route 只保存部署 Adapter binding，不限定部署产品或内部地址。
- `platformApi.connectionCallbackAuthSecretRef` 是可选的 callback-only Secret 引用。仅当
  `platformApi.placement=in-cluster` 且部署 owner 显式提供该引用时，Chart 才将其单个 key
  以只读 `0600` 文件投影到 API 容器的
  `/var/run/agent-infra/connection-callback-auth/callback.auth`，并设置
  `PLATFORM_API_CONNECTION_CALLBACK_AUTH_FILE`；省略时不渲染该环境变量或 volume。Secret
  内容不写入 values 或渲染结果，使用边界见 [Platform API 部署模块](platform-api/README.md)。

所有 values 都由 `values.schema.json` fail closed 校验。默认值只用于展示结构；部署前必须替换
镜像 Digest、Secret 引用、Adapter binding 和对外 Base URL。数据库兼容基线是 PostgreSQL 16
与 `expand-contract-v1` migration 策略。

`workloadTopology.enabled` 只用于拓扑验证。它渲染一个单副本 StatefulSet、无 Kubernetes API
权限的 ServiceAccount、PVC、内部 RuntimeHost 端口、受控路由端口、NetworkPolicy 和 TLS
Ingress。真实 Agent Workload 的创建、停止、升级、回滚和失败恢复仍由
[#190](https://github.com/AgoraIO-Extensions/agent-infra/issues/190) 的
KubernetesRuntimeAdapter 调谐；镜像发布与 release/rollback 校验属于
[#334](https://github.com/AgoraIO-Extensions/agent-infra/issues/334)。

以下是[目录服务](../packages/enterprise-directory/README.md)默认企微来源的通用 chart 示例。
启用 Helm 部署时，设置 `enterpriseDirectorySync.enabled=true`、`platformApi.placement=in-cluster`、
真实 Corp ID、不可变目录镜像
Digest、已存在的独立运行数据库角色 `runtimeDatabaseRole`，并预先创建 values 中引用的五个 Secret：目录运行 DB URL、独立 migration DB URL、
企微 Corp Secret、至少 32 字节的内部读取 Token 和服务端 TLS 证书/私钥。
`enterpriseDirectorySync` 的 ClusterIP HTTPS Service 只允许同一 release 的 Platform API Pod
入站；外置 API 不能启用该 Helm 目录部署。证书信任与 Token 消费由 Platform API 的独立
装配负责；模板渲染不证明真实目录权限。

根 Compose 的 `enterprise-directory` profile 需要在受控 env file 中提供
`DIRECTORY_DATABASE_URL`、`DIRECTORY_MIGRATION_DATABASE_URL`、`DIRECTORY_RUNTIME_DATABASE_ROLE`、`DIRECTORY_ROOT_DEPARTMENT_ID`、
`WECOM_CORP_ID`，以及 `DIRECTORY_READ_TOKEN_PATH`、`DIRECTORY_CORP_SECRET_PATH`、
`DIRECTORY_TLS_CERT_PATH`、`DIRECTORY_TLS_KEY_PATH` 指向本机受控文件。[本地整装](local/E2E-HARNESS.md)负责选择环境和启动顺序。独立 Compose 配置中的 `enterprise-directory-sync` 服务
等待 PostgreSQL 健康和独立目录 migration 成功，再启动 HTTPS 服务。空环境仅可用于
`docker compose --profile enterprise-directory config --quiet` 的结构检查，不能作为业务运行证据。

## Helm 检查

开发变更按 `node scripts/dev-preflight.mjs plan` 的回执执行适用检查。部署镜像以 CI 构建为准，
本地 `pnpm docker:build` 只用于排查镜像问题。[开发验证规则](../docs/agents/development-harness.md#验证计划)

```bash
helm lint deploy/helm/agent-infra \
  --values deploy/environments/kind.values.yaml \
  --strict
deploy/kind/topology.sh render
```

## 不可变镜像与 release 检查

以下是**有推送权限的镜像发布作业**在干净提交上生成 image manifest 的示例，会写入 Registry。普通文档与本地开发验证跳过此命令。

```bash
IMAGE_REPOSITORY_PREFIX=registry.example/agent-infra \
  PLATFORM=linux/amd64 \
  node deploy/release/build-images.mjs /tmp/agent-infra-images.json
```

该入口对每个镜像执行两次无缓存构建并比较 Digest，检查最终镜像的 non-root 用户，并以只读
根文件系统运行最小 probe。构建固定使用 `SOURCE_DATE_EPOCH=0` 并改写层内文件时间戳，内容未变的
layer 在不同 commit 间保持同一 Digest，部署只需拉取变化的 layer；镜像 revision 仍由 Commit SHA 标识。
两次 Digest 不一致时，入口先比较两份 OCI archive 并在 stderr
输出有界诊断：manifest/config 的差异字段、不同 layer 的 Digest 与 diff_id、前 3 个不同 layer
中最多 50 条路径的类型/大小/sha256/mode/owner/mtime 变化，以及 `/var/lib/dpkg/status` 的
包版本差异；诊断不输出其他文件内容或 config 值，随后仍以 `<image> image is not reproducible`
失败，不重试也不追加构建。全部镜像通过后，入口使用现有 Docker 登录态发布唯一一份已验证
artifact；发布 Tag 由 Commit SHA 与目标 Platform 共同限定，避免不同架构互相覆盖。入口回读
Registry Digest 作为 image manifest 的权威引用；必须显式提供通用
`IMAGE_REPOSITORY_PREFIX`，`PLATFORM` 也可设为 `linux/arm64`。仅本机测试 Registry 可设置
`IMAGE_REGISTRY_INSECURE=true`，生产 Registry 必须使用 HTTPS。

RuntimeHost 镜像额外通过[原 Codex Native HTTP/SSE probe](runtime/README.md#镜像验证)，
对应证据与 image manifest 使用相同 commit 和镜像 Digest。

自定义 Agent 的推荐父镜像使用同一入口的 `--custom-base-image` 模式独立构建、扫描、发布和
验证继承，见 [Custom Agent Base Image](images/custom-agent-base/README.md)。它不进入 Platform
Helm 的部署镜像清单。

release、独立 migration 和 rollback 在部署前复用同一 Helm schema、模板与现有 migration
检查：

```bash
node deploy/release/validate.mjs release /tmp/agent-infra-images.json deployment-values.yaml
node deploy/release/validate.mjs migration /tmp/agent-infra-images.json deployment-values.yaml
node deploy/release/validate.mjs rollback current-images.json target-images.json target-values.yaml
```

release 和 migration 要求启用 migration Job；rollback 要求目标是另一份不可变 image manifest，
并关闭 migration Job。任一 image 引用与 manifest 不一致、配置无效或 migration 漂移都会在 Helm
部署前失败。三种检查都必须在 clean checkout 中执行；release 和 migration 的 `HEAD` 必须等于
image manifest 的 Commit，rollback 的 `HEAD` 必须等于 target image manifest 的 Commit，current
image manifest 只标识当前已部署 release。

Connection Host 供应迁移 0091 和手工安装描述符迁移 0093 在应用回滚时保留表、列及迁移历史。
回滚 Job 保持关闭，后续迁移使用包含这两个迁移的 bundle。旧 bundle 会拒绝已经应用它们的数据库。供应正式启用后，
回滚或混跑结束须对账。按原 Agent、关联修订和供应 attempt 核对已失去当前关联的记录，
包括旧版应用解绑时遗漏的记录。完成本地封闭和受保护 Host 清理后，再恢复受影响供应。
远端结果遵循原安装对账合同。

## 部署模块

[Platform API](platform-api/README.md) 和 [Platform Worker](platform-worker/README.md) 分别说明进程输入与装配。

### 单 Agent 标准模板发布

部署运维包可独立装配 `createProductionSingleAgentTemplateReleaseAppV1`。它消费一个固定发布
目标，不挂载普通 Owner 配置路由；权限边界见
[工程 Spec §10.4](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级)。
以下是部署包内的装配片段，变量均由部署包从受控配置和 Adapter 装配结果提供：

```ts
import { createProductionSingleAgentTemplateReleaseAppV1 } from "@agent-infra/platform-api";
import { serve } from "@hono/node-server";

const release = createProductionSingleAgentTemplateReleaseAppV1({
  ...deploymentAdapters,
  target: releaseTarget,
  loadReleaseBinding: () => loadCurrentReleaseBinding(releaseTarget.releaseId),
});
const server = serve({ fetch: release.app.fetch, hostname: "127.0.0.1", port: 3514 });

async function close() {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()),
  );
  await release.close();
}
```

`deploymentAdapters` 对应导出类型 `ProductionSingleAgentTemplateReleaseInputV1` 的其余字段：
数据库 URL、实际 `IdentityAdapter`、固定镜像 repository、Registry 与准入策略、模板声明、模型
目录、渠道策略和当前主体目录读取。数据库与 Registry 凭证只从部署 Secret 装配，不进入示例、
日志或 HTTP 响应。部署包负责在进程退出时调用 `close()`。

`releaseTarget` 必须固定 `schemaVersion: 1`、`releaseId`、`agentId`、`templateId`、
`expectedConfigurationRevision`、`expectedImageDigest` 和 `targetImageDigest`。
`loadCurrentReleaseBinding` 每次读取当前 `StandardTemplateReleaseDeploymentBindingV1`：
`schemaVersion: 1`、非空 `revision`、相同 `target` 和具备运维资格的 `operatorIds`。部署审批有截止时间时，
绑定还需传入其原始 `expiresAt`。
变更目标或撤销资格时更新 binding revision；不得缓存旧身份或将请求中的主体、角色和目标当成
部署绑定。监听地址为私有地址也仍须完成真实身份校验。

对于已单独采用的候选，具名操作者先在原运维身份会话运行 `template-publication.ts register`，
使用 `registration` 查询该安装的登记目标、操作者、摘要与截止时间。提交前可以
`revoke-registration` 撤销同一登记。目录已有发布时，Worker 从自己的安装挂载校验采用记录，
执行 Registry 准入并通过部署提供的发布服务身份确认就绪。详见[单 Agent 发布契约](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级)。

操作者向 `POST /internal/ops/standard-template-releases/{releaseId}/apply` 发送经该部署身份
Adapter 认证的请求，带 `Idempotency-Key` 和严格 JSON 请求体 `{"schemaVersion":1}`。
HTTP `202` 表示新配置修订已提交。发布响应丢失时，向
`POST /internal/ops/standard-template-releases/{releaseId}/result` 提交原幂等键及原请求正文。当前仍具资格的操作者可用 `200` 查回原配置修订。`404`
表示当前未能查得可见的已提交记录，仍须沿原记录核实。查询只读。Workload 验证、提升和任务恢复
由 Worker 后续完成。仓库测试使用真实 HTTP/PostgreSQL 和受控身份、Registry transport；
现场结果只适用于本次发布目标。另见[单 Agent 发布操作](ack/SINGLE-AGENT-RELEASE.md)。

ACK 的单 Agent 发布预检可使用 `node deploy/ack/template-validation.mjs`
的 `<expectations-file> --single-agent <template-id> <validation-context-file>` 参数。
部署方分别提供该模板的预期配置和目标安装上下文。检查器读取原候选和原模型预检，
核对执行编号、模型终态、剩余有效期与一小时上限，输出两份文件的 SHA-256。
检查含 ACS 的部署时，同时设置 `ACK_NAMESPACE` 和 `ACK_RENDERED_MANIFEST_FILE` 指向目标命名空间与该版 Helm 渲染清单。
检查器从候选文件同目录的 `runtime-capacity.receipt.json` 核对实测 Session 云实例、模型操作数和完成时间，输出容量回执 SHA-256。
发布资格和正式采用仍由部署审批与发布流程决定。

### Platform Connection 安装确认

部署只提供一次性的系统接入配置（Helm `connectionConsumer.inline` 或 external
ConfigMap，渲染为 `AGENT_INFRA_CONNECTION_SYSTEM_ACCESS`）：Connection origin、
`mcpPath`、`audience`、出站策略、OAuth `issuer` 与回调地址及其审批来源。它不包含
`consumerId`、单个 Agent 的条目或任何凭据。按需启用后才为该 Agent 关联专用 Consumer。自动登记和 Owner 手工关联均不代替实际使用者授权（[工程 Spec §13.5.7](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)）。

系统接入只有在同时提供显式审批时才启用：`AGENT_INFRA_CONNECTION_SYSTEM_ACCESS_APPROVAL`
（Helm inline 的 `approval`，external 时为 `approvalConfigMapKey` 指向的同一 ConfigMap 键）
必须含与这些字段一致的 `configFingerprint`、`egressEnforced: true` 和审批来源。
`egressEnforced` 是部署方对出站策略已落实的声明，chart 与 API 不据此证明网络隔离；
审批缺失、`egressEnforced` 不为 `true` 或指纹不符时，Connection 保持不可用（工程 Spec §13.5.2），
不会从指纹或来源变量推断审批。

API 配置模块不再接受 `connectionInstallationsByAgent` /
`connectionInstallationsByAgentAndPrincipal`；Worker 配置模块不再接受
`connectionConsumerProfilesByAgent`、`connectionInstallationSuppliesByAgent`、
`connectionInstallation.configurationsByAgent`、`configurationsByAgentAndPrincipal` 与
`principalBindingsByAgentAndPrincipal`。导出其中任一项时，该进程的 Connection 安装整体
关闭；Worker 也不向任何 Agent 交付部署级共享 Consumer，普通业务请求不受影响。系统接入与旧的
部署级 Consumer profile 不能同时配置。

Platform API 的受信 `configuration.mjs` 可导出非敏感 `connectionInstallationConfiguration`
（现有 `RuntimeOAuthConfigurationV1`），与相同模块的完整 Consumer profile/approval 和
`publicOrigin` 一起装配。API 的 POST `/api/connection-installations`、`/{authorizationId}/confirm`
与 `/{authorizationId}` 均使用 POST 和当前员工浏览器身份；三者均须 exact Origin、
`X-Platform-CSRF: 1` 和同源 Fetch Metadata，API/application credential 被拒绝。

[安装请求](../apps/platform-api/src/http/connection-installation-routes.ts)区分两种绑定。
[原静态配置](../packages/platform-store/src/connection-installation.ts)要求原用户仍有权使用的 processing V4 Web Execution。
[会话内按需安装](../packages/platform-store/src/connection-manual-installations.ts)可在原执行结束后使用原会话，
仍须核对当前用户、授权、原 Web 执行、Host 会话、代次、可用的 Agent 关联和 ready Sandbox 等条件。
不能为授权而重放业务任务。两条路径均遵循[授权边界](../docs/prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)。

Platform DB 保存原执行绑定、短期非敏感确认与命令事实，confirm 保留原 confirmationRevision，
status 只读这些平台事实；它不表示 Connection 授权、token 可用或 MCP 安装已发布。
code、verifier、Token、Consumer secret 与 Runtime URL 不能作为浏览器命令字段。

Connection 也支持沿 Rehoboam 已部署的 PAT binding 合同运行。受信配置可在
`RuntimeOAuthConfigurationV1` 中增加非敏感的
`patBinding: { consumerId, bindingEndpoint }`；`bindingEndpoint` 必须是同一 issuer
origin 下固定的 `/api/v1/connection/pat-bindings`。Runtime Host 另从
`AGENT_INFRA_RUNTIME_CONNECTION_PAT_BINDING_SECRET_FILE` 读取 Host 专用、owner-only 的
binding service secret。Platform API/Worker 不读取或转交该 secret，也不保存 PAT；Host
按当前原用户＋Agent 创建 binding，浏览器只回跳 `binding_id`，随后由 Host claim 并把 PAT
写入既有受保护材料目录；claim 返回的 Connection `account.id` 必须与 Worker 审批返回的
部署批准主体映射完全一致，否则拒绝接收。该映射是签名的非敏感字段，不能来自请求或模型。
部署没有稳定主体映射时不可启用该 PAT profile。Platform DB 只保存 callback state hash。未配置 binding、secret
文件不可用、claim 返回的 consumer/expiry 不匹配时保持不可用，不能回退
`CONNECTION_TOKEN` 或其他 Agent 的 token。PAT binding 不提供 refresh-token fallback；过期后
必须重新确认并 claim。Connection 原生的 binding、确认、claim 和 revoke 合同由 Connection
维护，本平台只消费其已部署接口。

默认数据库确认 producer 可从 Worker 的受信 `connectionInstallation` 读取
`principalBindingsByAgent`，为 PAT 路线提供部署批准的原用户映射：

```ts
principalBindingsByAgent: {
  "platform-agent-id": {
    configuration: { ref: "approved-oauth-config", revision: "r1" },
    issuer: "https://connection.example.test/",
    principals: { "platform-user-id": "connection-principal-id" },
  },
}
```

绑定必须匹配同一 Agent 的批准配置引用、修订和 issuer。配置须使用实际获准的 canonical
ID，不从邮箱、Owner、请求、回调或 token 名称推导。映射按部署快照捕获，更新须推进对应
安装配置修订并受控重新装配；同一 issuer 下的用户映射冲突或不同用户共享同一 Principal
会关闭安装能力，不部分启用。自定义 `authorize` 与该映射不能同时配置。
默认 producer 先完成原 Core/Store 权限和 `finalCheck` 两次核对，再为原用户的 PAT 命令添加
已有签名字段 `connectionPrincipalId`；未找到精确绑定时拒绝，不回退共享或其他 Agent。
标准 OAuth 不添加该字段。此配置不签发 Connection 授权，也不发布 MCP 安装或运输 token。

Worker 的同源 `connectionInstallation` 可以只导出 `configuration`；默认确认 producer
读取 Platform DB 的这份事实，在 `finalCheck` 后再次核对原用户、权限、Execution、Pod、
代次与 profile/config。已 configured 的外部 `authorize` 接收合同仍可使用；缺失或漂移时
不发新安装请求。Worker drain 按原 Execution 有界领取 pending 的 `begin` 和 `confirm`
命令，并以 commandId、attemptId、attemptOwner 做 CAS；`begin` 的结果只保存已
校验的 authorizationUrl、期限和 callback state hash，`confirm` 仍必须先有用户的明确确认。
任何 sending/unknown 阻断同一安装的后续发送，进程崩溃或超时会把过期 sending 固化为
unknown；不因未知结果自动换 key 重发。callback 瞬时转交继续按
[工程 Spec §13.5.6](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)
实施，生产 Token/ConsumerInstance/真实保护门禁仍沿
[#851](https://github.com/AgoraIO-Extensions/agent-infra/issues/851) 保留。

### Workload 调谐

生产 Worker 必须在 `platformWorker.deploymentModule` 显式配置部署镜像中已打包模块的绝对路径或 `file:///` URL，例如仓库基础镜像中的 `file:///app/dist/deployment.mjs`。生产 Helm 同时要求 `platformWorker.configurationModuleSecretRef` 指向受信任的相邻 `configuration.mjs`，并要求 `platformWorker.runtimeAuthSecretRef` 指向 Worker 独占的签名私钥与服务 token；只读挂载与 Secret 名称不能证明模块已实际导入或业务流程已运行。发布前必须在最终镜像与实际挂载下确认模块可加载并导出下述工厂。缺少任一引用时生产 Helm 渲染失败；Kind 拓扑仅运行占位进程，不代表生产 Worker 可用。Worker 加载部署包导出的
`createPlatformWorkloadWorkerOptionsV1(signal: AbortSignal)`。部署包必须在装配前检查
signal，并把它传给数据库、网络和其他异步装配操作；取消后须停止继续创建资源并清理已经
创建的资源。收到 SIGINT 或 SIGTERM 后，Worker 会取消装配并停止已有循环；装配或停止未在
10 秒内全部完成时进程以状态 1 强制退出。该截止可能截断 60 秒 admission 排空，后续实例
依靠 Platform DB 中的持久化调谐状态恢复。

部署包装配 namespace-scoped Kubernetes client、ImageRegistryAdapter、Worker-only
Secret decryptor、资源和网络 Profile，
以及 RuntimeHost Client 的核心与 capability 探测。探测必须绑定传入的 Agent、
Workload revision 和固定 Service origin；`platform-adapter` 的核心探测必须满足
[Runtime 契约](../packages/contracts/src/runtime/)。
Worker 不从 API RPC 获取期望状态，也不加载 Runtime Driver。

受保护 Connection 安装的 Worker 接线由同一受信 `configuration.mjs` 可选导出
`connectionInstallationSupply = { ref: "approved-runtime-export", revision: "r1" }`。
两个非秘密引用均限 1–128 个字母、数字、点、下划线、冒号或连字符，首字符为字母或数字。
Worker 仅在已有完整批准的 Consumer profile 可用时捕获此来源，向 Agent StatefulSet 和
Session Runtime Pod 投射 `AGENT_INFRA_RUNTIME_CONNECTION_INSTALLATION_REVISION`，值为
exact JSON tuple `[ref, revision]`；供应引用与 Consumer 的 `source` 分别核对。不要在
`workloadInput.policy` 或 Agent env 中配置/覆盖该值，也不要在此配置 token 或供应路径。
非法来源阻止新业务；来源漂移不通过 Pod 就绪观察，原控制与清理仍可处理原资源。
此接线不供应 export、读取 token 或证明合法领取；Host 接收格式和真实启用条件见
[受保护安装交付](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1355-受保护安装交付)
及 [Host 安装说明](../apps/agent-runtime-host/README.md)。

同一受信 `configuration.mjs` 还可导出单个 Session 的非敏感 `connectionOAuthProvisioning` bundle；
Worker 仅把它交给原 Session receiver，按原 user、Agent、Sandbox/generation 和精确 Service
origin 选择，其他 Session/主体不继承。bundle 只包含标准 OAuth configuration、TLS/callback-only
SecretRef 与 API selector，不包含 Secret 内容、Token、授权码、PKCE 或实际 Connection mapping
receipt；默认未导出即关闭，实际 receipt 仍由 Host 的既有受控供应合同处理。

同一受信 `configuration.mjs` 可选导出 `connectionInstallation`，为 Worker 提供非敏感的
`RuntimeOAuthConfigurationV1` 和 `authorize(input, signal, finalCheck)` 函数。函数必须使用当前
认证用户与 Agent 的独立确认，调用并等待 `finalCheck`，然后返回与 `input` 完全一致且带有非空
`revision` 的批准结果。不得从该导出传入 Token、授权码、PKCE verifier、Consumer secret 或
普通文件路径；配置校验失败时安装保持不可用。

部署显式设置 `connectionInstallation.publishOAuth=true`，同时配置标准 OAuth（没有
`patBinding`）和完整批准的 `connectionInstallationSupply` 时，Worker 投射
`AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_PUBLICATION=true`。逐 Agent 配置使用同一开关，
每项仍须有对应的有效 profile、OAuth 配置和 supply；缺失条目不回退共享开关。
未选择该开关、PAT binding 或缺少 supply 时保持原路径。`workloadInput.policy` 与 Agent env
不能覆盖生成值；该标记只选择受保护 OAuth publication，不代表 receipt、ConsumerInstance、
Token 或真实 MCP 已获批。

已部署并批准 EP-1060 时，`connectionOAuthProvisioning.bindingRead` 可提供严格非秘密
`descriptor` 与 `serviceAuthSecretRef: { name, key }`。描述符包含登记稳定键、实际 client/DEVICE
实例、名称、完整配置 fingerprint 及同版本 MCP 合同；fingerprint 使用 Node 专用的
`runtimeOAuthConfigurationFingerprintV1` 对 strict 解析后的完整配置计算。
Secret 仅挂 initializer，复制为 Host 私有 `tls/registration.auth`；描述符写入
`bootstrap/registration.json`，仅该组合投射 `BINDING_READ=ep1060-v1`。Host 在读取 code 前
精确回读并核对实际 Principal 与原签名主体映射，随后只兑换一次，按实际 expiry 发布原事务。
UNKNOWN、错主体或实例、供应漂移均不回退；该路径不自动登记 Consumer、创建 Grant 或签收
真实 MCP。完整环境变量名和保护条件见 [Host 说明](../apps/agent-runtime-host/README.md)。

部署包必须显式提供 `templateModelBindings`，将标准模板 ID、实际镜像 Digest、必需 `driver` 与模型协议
绑定；当标准模板分布在多个 OCI repository 时，绑定还必须提供对应的固定 `imageRepository`，
省略该字段时沿用全局 `policy.imageRepository` 以兼容旧部署。支持标准 Agent 时还须装配 `modelCatalog` 和 `modelAccess`。升级已有部署包时需一起
补齐此字段，缺失会在 Worker 打开 Store 前拒绝启动。仅支持自定义 Agent 的部署包传入空
数组；标准 Agent 不会从模板名称或模型 ID 推断协议。绑定契约见
[标准模板模型绑定](../packages/model-catalog/src/projection.ts)和[通道选择](platform-worker/README.md#session-runtime-driver)。

迁移 `0012` 保存每个 Agent 的调谐进度、候选与已验证修订。Worker 在 Agent 行锁内
执行一个可重入步骤；多个 Worker 使用 `SKIP LOCKED` 处理不同 Agent。停止和停用
先关闭路由再缩容，升级先停止旧 Pod，再复用 PVC 启动候选。预检拒绝保留旧版本，
运行期候选失败则把已验证配置作为新的 Workload revision 调谐。新建失败清理完成后
才记录创建失败。Secret 明文只在 Worker 解密和 Kubernetes Secret 写入期间存在。

出网默认拒绝。只按受信部署配置放行[会话出网](../docs/development/session-sandbox-egress.md)和
[模板原生网络](platform-worker/README.md#标准模板原生通用出网)。Owner 不能提交任意网络规则。模型和 Connection 分别验明实际可达性与隔离。

## kind 拓扑验证

以下为独立的 CI 测试，会创建和删除集群资源。先核对目标和归属，与[固定本地环境](local/E2E-HARNESS.md)分开。

独立的生命周期与网络测试使用 kind v0.30.0、Kubernetes v1.33.4 和 Calico v3.30.3：

```bash
pnpm build
bash deploy/kind/workload.sh
```

脚本创建临时 registry 与独立 kind cluster，构建两个不同 Digest 的合成测试镜像，
验证真实 Kubernetes RBAC、NetworkPolicy、版本化 Secret、PVC、停止/重启、路由切换、
失败候选回滚和资源清理，退出时删除该次测试资源。普通 `pnpm test` 不启动 kind；
CI 的 Workload kind job 单独运行本测试。网络插件安装依据
[Calico kind 安装说明](https://docs.tigera.io/calico/3.30/getting-started/kubernetes/kind)。

### 部署拓扑

安装 `kind v0.30.0`、Helm 3、kubectl 和 Docker 后运行：

```bash
deploy/kind/topology.sh up
deploy/kind/topology.sh verify
deploy/kind/topology.sh down
```

脚本使用固定的 Kubernetes `v1.33.4` node image Digest、独立临时 kubeconfig 和唯一集群名
`agent-infra-topology`。fixture Secret 只包含不可用于真实系统的占位内容。验证只覆盖资源、存储、
网络入口和 RBAC，不覆盖 [M1 工程架构 Spec](../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md)
定义的生命周期状态机或产品 E2E。

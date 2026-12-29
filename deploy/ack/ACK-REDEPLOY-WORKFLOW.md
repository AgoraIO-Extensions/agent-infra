# ACK 重部署工作流

性能样本、分位数口径及后续测量方案见 [ACK 性能报告](ACK-PERFORMANCE-REPORT.md)。

本工作流为清空后重建 ACK 提供可重复的 Platform 部署、四模板真实 Runtime preflight、
API Agent 创建和入口验收入口；每次真实运行仍必须以当前 source/image/config receipt 为准。
每次运行都要回读空环境数据库、真实登录、当前 Agent 的多轮对话和自有入口结果，
脚本测试本身不替代这些外部证据。最近一次完整演练的范围与结果见
[`ACK-REDEPLOY-LESSONS.md`](./ACK-REDEPLOY-LESSONS.md)。
所有 kubeconfig、Secret、Cookie、浏览器 state 和真实环境输入留在仓库外。

入口脚本是 [`redeploy.sh`](./redeploy.sh)。它只接受 immutable image reference，渲染结果仍包含占位值时直接失败；每次运行把脱敏 receipt 写到外部 `ACK_EVIDENCE_DIR`，不会把会话正文或凭证写入仓库。

## 部署仓库交付与失败反馈

chart 与部署逻辑由本仓库提供，不再向部署仓库交付 chart 副本；部署仓库现有的自带 chart 在迁移完成时删除，见
[ADR-0061](../../docs/adr/0061-keep-deploy-logic-in-this-repository.md)。每次运行记录上游 exact source SHA、chart 逐文件 SHA-256、
同一次 full release 的 run/attempt 和镜像 manifest。`redeploy.sh` 默认使用所在 clean source checkout 的 chart；
使用其他 chart 目录时显式设置 `ACK_CHART_DIR`。source/image/config、ownership 和实际回读
门禁继续适用。`run-capsule.ts` 会清除继承的 `ACK_*` 变量，仅在父进程设置该路径不能证明
使用了指定的 chart。私有输入仍保存在仓库外，不将配置模块、凭据或浏览器状态混入 chart。
capsule 可显式设置 `ACK_CHART_DIR` 为包内私有目录，并将该目录列入 `directories`；入口保留完整 chart 的原目录路径。
Helm 运维内容的修正作为 chart 变更在本仓库提交，不改写镜像 manifest 的 source SHA。

已有环境的 values 回放须保留 raw user overrides 中显式 `null` 的含义，比较最终渲染与现场
manifest，避免默认调度条件重新出现；不能只依据合并后的 `helm get values -a`。部署前回读
namespace UID/owner、release 最新 revision 与当前发布窗口，进行真实 API server dry-run，
不得在另一运行尚未收敛时启动第二次 Helm 发布。
启用 ResourceQuota 时还须检查 migration Job 等后续 Pod 模板的 CPU/内存资源声明；Job 的
dry-run 不会替 Job controller 创建 Pod，不能覆盖 quota 对实际 Pod 的拒绝。迁移使用声明的
资源预算和有界 deadline，不能关闭 quota 绕过缺失声明。
受控 CA 输入在写入前执行严格证书链、用途和 hostname 校验，包含 CA key usage 与叶证书的
SKI/AKI 扩展；单个客户端兼容模式下的成功不能覆盖严格客户端的真实失败。

每次执行单独保存成功或失败 attempt。任一阶段失败后停止后续步骤，先核对写入状态并将
错误类别、根因或 unknown、修正和新增预检反哺流程与部署内容，再从入口执行完整
的新 attempt。保留原失败结果，不以临时补丁、后来恢复或 Helm 成功代替原 attempt 的结果。

## 收尾与定向变更

完成既定 clean rebuild 验收后保留冻结输入、成功及失败 attempt 回执；进入收尾不再执行
`all`、`destroy` 或重新生成验收 seed。后续私有身份 adapter 的最小修复按
[Directory 身份接入交接](ACK-IDENTITY-ADOPTION.md) 做独立候选和定向 adoption，
不以重建成功代替当前员工身份与权限检查。

性能数据交付与 live reserve 验收分开记录。用户签收“数据 + 已知缺口 + bounded plan”时，
保留原始确认链接与样本口径；不能勾选未执行的隔离、耗尽或 UID 清理检查。问题单先回读
实际状态再收口，诊断成功不能回填失败 attempt，未定位的根因明确保留 unknown。

## 镜像缓存准备

启用严格 ECI Session 缓存时，在私有 capsule 中设置 `ACK_IMAGE_CACHE_REQUIRED=true`。
先部署支持不可变镜像 `Never` 拉取观测的 Worker，再启用准入。发布计划、运维机 Kubernetes 身份、
完整容器集合与失败门禁见[镜像缓存](IMAGE-CACHE.md)。该配置不改变现有 namespace/源码归属。

## Connection Direct 接入

ACK 的 Connection 接入复用[工程 Spec §13.5.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)
的 Direct 默认方案和[现有安装流程](../README.md#platform-connection-安装确认)。
每个原用户或应用与 Agent 组合使用独立 token，由受保护 RuntimeHost 直接调用 MCP；
不以 Delegated 内部接口或自动创建 Consumer 为已有获准 Consumer 安装的前置。

网站入口通过 `platformApi.connectionWebPath` 指定已批准的控制台绝对路径，例如
`/connection/connections`；Chart 将其投射为 API 的 `AGENT_INFRA_CONNECTION_WEB_PATH`。
origin 仍取自批准的 Consumer profile，路径不能包含外部 origin、query 或相对导航。
默认空值不投射；路径和完整 profile 均通过服务端校验后，Web 才取得可用入口。
若受信配置模块已导出 Consumer profile/approval，模块还须导出
`connectionWebPath = process.env.AGENT_INFRA_CONNECTION_WEB_PATH`，才能消费该投射；
模块的显式配置仍优先，不以环境变量覆盖。

部署方先准备对应真实 Agent 的注册回执、API/Worker 安装配置、稳定主体映射和 Host 私有供应。
Consumer 注册使用实际返回的内部 Consumer ID，不能用业务 Agent ID 或 OAuth client ID 替代。
用户仍须在 Connection 独立确认账号绑定和 Action 授权。
PAT claim 返回的 `tokenId` 不是 ConsumerInstance ID；领取成功后若缺少 reader 所需的可信
安装 metadata，继续保持 `awaiting_verification`，不能伪造 descriptor 或启用模板。
Host 的进程保护和最终安装验证遵循[Host 接收边界](../../apps/agent-runtime-host/README.md#oauth-callback-内部认证)。

ACK Chart 可通过 `platformApi.connectionCallbackAuthSecretRef: { name, key }` 引用已有的
callback-only Secret，字段与主 Helm Chart 相同。Chart 用 API 镜像的非 root init container
将 Secret 投影复制到内存卷，生成 API UID 持有的 `0600` 普通文件，供现有 callback forwarder
读取。API 仅以只读方式挂载该文件；原始 Secret 只挂载给 initializer。省略引用时不增加安装
callback 的环境变量、volume 或 initializer。更新该 Secret 后须按受控部署流程重新 rollout。

该 Secret 只用于平台向 Host 转交原安装的 callback，不保存 Connection 服务 secret、用户
PAT 或 Worker 业务认证凭据，也不代替 Host callback HTTPS、安装绑定或当前授权检查。
完成配置后，先验一个真实 Agent 的原用户确认、Host 领取、reader 安装和获准 READ，再按
既有验收范围覆盖其他主体、Agent、模板、撤销和 unknown WRITE 不重放；配置或单测通过
不能作为真实 MCP/Provider 验收。

### Session OAuth 私有启动供应

受信 Session receiver 可显式选择 `oauthProvisioning`，包含一个原用户与 Agent 的非秘密
预注册 HTTPS OAuth 配置、精确 Session Service origin、TLS/callback-only SecretRef 和
同 namespace 的 API selector。该入口默认关闭，不把配置放入 Owner env，也不在 Worker
读取 Secret。只消费已批准证书与现有 Secret，不增加 CA/controller 或凭据权限。

Session Adapter 通过同镜像非 root initializer 将材料复制至 Host 独占内存卷，并增加独立
OAuth Service/NetworkPolicy 端口；Host 和 initializer 必须分别通过真实进程保护。源 Secret
不得挂给 Runtime/native/executor；Host 仅挂复制后的受保护子目录。API callback-only Secret
仍按前节配置，必须与 Host 复制的 callback-only 材料对应，不与 Worker 凭据共用。

该供应只证明启动材料接线，不能生成实际 Principal/ConsumerInstance 回执或用户授权。
实际回执及用户确认仍按工程 Spec §13.5.6 交付，缺失时保留未核实。更新配置走本工作流的
版本化私有输入与正式部署、生命周期和回读流程，不手工修改运行 Pod、Secret 或数据库。

## 搬迁私有输入包

在另一台机器检出已发布镜像对应的源码 commit，保持 checkout 干净，并安装 Node 24、pnpm、
kubectl、Helm 和 curl。先在源码目录执行：

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @agent-infra/web exec playwright install chromium
```

脱敏 capsule 模板见 [`capsule.example.json`](./capsule.example.json)。复制到仓库外的 0700
目录后，只填入同一 capsule 目录下的私有输入文件和实际 `sourceSha`；不要把 kubeconfig、
Secret、Cookie、storageState、数据库 URL 或普通会话正文写回仓库。准备完成后用同一入口执行：

```bash
node --experimental-strip-types deploy/ack/run-capsule.ts /private/ack/capsule.json all
```

将私有输入包完整复制到 Git 仓库外的 `0700` 目录，文件保持 `0600`，再执行：

```bash
node --experimental-strip-types deploy/ack/run-capsule.ts /private/ack/capsule.json all
```

`run-capsule.ts` 只解析输入路径，然后调用同一 checkout 的 `redeploy.sh`。它不复制部署逻辑，
也不修改镜像与源码约束。

仅修复部署工具而应用源码和镜像保持冻结时，可从已评审的工具 checkout 导入
`runCapsule`，显式传入应用源码的 clean immutable checkout 作为第三个 `sourceRoot` 参数。
该入口仍由应用 checkout 的 `redeploy.sh` 执行，保持原有源码、镜像、配置和归属校验。
回执分别记录工具 commit、工作树状态和模块 SHA-256，以及应用源码 SHA、输入包摘要和
目标 namespace UID；不得将工具版本冒充应用镜像来源。仓库外薄入口只转交这三个参数，
不修改校验或复制部署逻辑。NetworkPolicy 证据通过 capsule 内声明的
`ACK_NETWORKPOLICY_EVIDENCE_FILE` 交付，路径仍受私有输入包约束。

`capsule.json` 示例：

```json
{
  "schemaVersion": 1,
  "sourceSha": "0123456789abcdef0123456789abcdef01234567",
  "inputs": ["bootstrap.json", "requests.json", "jobs.json", "jobs/codex.json"],
  "directories": ["state", "evidence"],
  "environment": {
    "ACK_KUBECONFIG": "@CAPSULE_ROOT@/kubeconfig",
    "ACK_NAMESPACE": "agent-infra",
    "ACK_RELEASE": "agent-infra-ack",
    "ACK_VALUES_FILE": "@CAPSULE_ROOT@/values.fresh.yaml",
    "ACK_BOOTSTRAP_INPUTS_FILE": "@CAPSULE_ROOT@/bootstrap.json",
    "ACK_AGENT_REQUESTS_FILE": "@CAPSULE_ROOT@/requests.json",
    "ACK_EVIDENCE_DIR": "@CAPSULE_ROOT@/evidence",
    "ACK_PUBLIC_ORIGIN": "https://ack.example.test"
  }
}
```

示例只展示格式；完整输入包仍需后文规定的所有镜像 manifest、四份 job、容量/登录/credential
配置和 Agent 请求及浏览器蓝图。完整八 Agent 矩阵包含四个标准模板、两个自定义 ACP、
一个单服务自有入口和一个 web/api 多服务自有入口；后两者使用自己的入口验证配置。
要求业务 Session 使用 ECI 或集群 RuntimeClass 时，private values 必须显式设置
`sessionRuntimeScheduling.enabled=true` 和匹配镜像的 `architecture`；RuntimeClass 模式
还必须设置集群已提供的 `sessionRuntimeScheduling.runtimeClassName`，并满足
[Session Runtime 调度](./ACK-E2E-DEPLOYMENT.md#session-runtime-的-eci-调度)的集群版本与
handler 要求。
`plan` 的渲染结果应包含策略及绑定；最终按业务 Session Pod UID 回读实际 Node 标签和 imageID。
Worker 自身或独立 Runtime preflight 位于 ECI，均不能代替业务 Session 的节点证据。
`inputs` 显式列出需要解析路径的 JSON 模板。
模板中的 `@CAPSULE_ROOT@/relative/path` 指向包内路径；目标也在 `inputs` 中时，指向本轮生成
的 JSON 副本，否则指向包内原始文件或声明的输出目录。job 的 `worktree` 使用 `@SOURCE_ROOT@`。
证据与原始凭证不需要改写；运行后保留 `.resolved-*` 私有目录用于诊断。

`directories` 声明允许创建的输出目录，例如浏览器 state、API credential 和证据目录。
除这些目录内的预期输出外，所有引用必须事先存在；符号链接、越界路径、公开权限和未知
环境变量均被拒绝。`ACK_CUSTOM_AGENT_CONFIGS` 可使用路径 token 数组，入口会转换为既有脚本
接受的换行列表。旧 shell 中的 ACK 配置不参与此次运行；删除确认只接受调用方明确设置的
`ACK_CLEAN_CONFIRM` 和 `ACK_CLEAN_ALLOW_FOREIGN`，输入包不能内置这两个变量。

启用 Session reserve 时，capsule 在 `inputs` 中分别声明 `ACK_SESSION_RESERVE_PLAN_FILE` 和
`ACK_SESSION_RESERVES_FILE`，两个路径不能相同。计划使用现有 reserve 配置格式及 `sourceSha`，
明确指定 `enabled=true`、revision、预算、配置版本及每项 minimum/maximum；每个 profile 用
创建清单中的 `requestName` 替代 `agentId`，其 templateId 和 digest 必须匹配同源模板发布清单。
初始 reserve 文件为默认关闭的较低 revision。API/Worker 配置模块 fallback 可以保留，
但声明的挂载文件优先；两端都必须以同一份挂载文件为准。

`all` 在部署前检查计划来源和模板绑定，先发布模板/容量与身份，再签发凭证并 provision。
随后按本轮 source、请求正文和幂等键绑定的 ready Agent ID 生成 reserve 配置，刷新登录，
通过 `runtime-inputs` 发布到 API/Worker，并等待每个当前 profile 的 Store ready 数达到声明
minimum 后才进行浏览器验收。计划不改写，成功后的 reserve 输出回写到本轮 capsule，供
后续 `validate` 使用。清空重建使用同一原始输入包的空状态副本，不沿用历史 Agent bindings。
ready 数不代表原生会话或模型已就绪；性能验收仍须证明实际领取保持同一 Pod/PVC UID。
custom ACP 与 self-managed 入口保持原准备路径，不进入 reserve profile。

第三个参数可选择既有 `plan`、`deploy`、`bootstrap-login`、`runtime-inputs`、`provision`、`validate` 或
其他已声明阶段；所有原有 source/image、ownership 和破坏性清理门禁继续执行。不要把含凭证的
输入包或 `.resolved-*` 目录提交到 Git、PR 或共享文档。

每轮成功阶段只回写自己声明的生成输入：`bootstrap-login` 回写当前蓝图，
`template-preflight` 回写模板索引，`custom-preflight` 回写 capacity 索引及已声明的 profiles JSON，
`runtime-inputs` 回写 capacity、profiles、candidate profiles 和 bootstrap JSON，
`bootstrap-credential`/`provision` 回写凭证请求和创建清单，`all` 覆盖上述输出。
文件路径由环境变量绑定识别，支持平铺或分目录的输入包。声明在输出目录中的
`ACK_TEMPLATE_VALIDATIONS_FILE` 可以首次不存在；生成后自动作为 JSON 输入解析。
promotion 先比较 canonical 文件在本轮开始时的字节；期间被其他进程改动就以
`CAPSULE_OUTPUT_LOCAL_DRIFT` 失败，不能覆盖手工输入。回写前把本轮解析路径恢复为
`@CAPSULE_ROOT@`/`@SOURCE_ROOT@` 引用，不能依赖旧 `.resolved-*` 目录或原机器绝对路径。
receipt 返回本轮实际回写的相对路径；未声明的临时输出引用会失败。

`plan`、`bootstrap-inputs` 和 `all` 在任何配置或数据库写入前检查 API/Worker `configuration.mjs` 的活动 RuntimeHost 和四模板
digest 是否与当前 source-bound manifest 一致。配置仍指向旧 digest 时会生成固定的
`CONFIG_RUNTIME_DIGEST_MISMATCH` 或 `CONFIG_TEMPLATE_DIGEST_MISMATCH`，停在 preflight，
`deploy` 在 Helm 前再次检查。reserve readback 绑定同一个只读 Secret volume、
`configuration.mjs` subPath 以及 chart 的 `deployment.mjs` entrypoint；任一绑定缺失或跨 Secret
都拒绝。

清理计划的 installation ID 必须与待删除 namespace 的 `agent-infra.agora.io/bootstrap-id`
一致。它是 `bootstrap-inputs` 写入的安装归属；fresh 输入包中的新 installation ID 不能代替
旧环境的清理身份。cluster UID 和 namespace UID 仍须与现场完全一致。

对已授权丢弃数据的旧安装，先执行 `plan` 和 `cleanup-plan`，再使用同一份私有包：

```bash
ACK_CLEAN_CONFIRM=DELETE_ACK_ENV \
ACK_CLEAN_ALLOW_FOREIGN=DELETE_ALL_ACK_NAMESPACE \
node --experimental-strip-types deploy/ack/run-capsule.ts /private/ack/capsule.json destroy
node --experimental-strip-types deploy/ack/run-capsule.ts /private/ack/capsule.json all
```

确认旧 namespace 已删除后才开始 `all`。新安装使用新的 installation ID、登录状态、API
credential 和 Agent bindings。`bootstrap-plan` 检查新安装的 ownership，旧 namespace 还在时
会拒绝不同 installation ID；它应在删除后执行，不能为通过检查而收养旧安装。

已经执行的包保留本轮 `state`、`evidence` 和私有解析副本用于审计。准备下一次 fresh 重建时，
使用独立新包：清理输入绑定现场旧安装，新 ID 同时写入 bootstrap 输入和
`postgres.bootstrapInstallationId`，登录/credential/Agent 输出目录为空，创建使用新的幂等键。
不要覆盖已验收包的证据，也不要把旧 cleanup UID 当作当前安装。文档后续修订不改变
`capsule.json.sourceSha` 与已发布镜像的绑定；实际执行仍检出该运行源码。

上一轮演练的成功与失败因果、以及 fresh 环境的一键顺序，见 [`ACK-REDEPLOY-LESSONS.md`](./ACK-REDEPLOY-LESSONS.md)。

## 当前输入与已有环境部署

在目标机器准备 Node 24、`kubectl`、Helm、`curl` 和 Git。先从最终发布 commit 的 clean checkout 构建并发布 `web`、`platform-api`、`platform-worker`、`enterprise-directory-sync`、RuntimeHost 以及四个标准 Runtime 的 amd64 immutable manifest。自定义 Agent 也必须先取得部署批准的 OCI Digest；Tag 不能作为部署输入。

正式 ACK 发布应使用一个明确的 full release run，把 Platform、RuntimeHost、四个标准 Runtime、custom base 以及两组 indexes 绑定在同一源码和同一 workflow receipt bundle 中。先固定要发布的 clean commit，再从 `main` 触发 workflow；workflow 会 checkout `source_sha`，不会使用触发时后来移动的分支头：

```bash
SOURCE_SHA="$(git rev-parse origin/main)"
gh workflow run publish-images.yml --ref main \
  -f full_release=true \
  -f source_sha="$SOURCE_SHA"
```

`full_release=true` 的原始 `source_sha` 必须是 40 位小写十六进制 SHA，缺失、分支名或短 SHA
会在 checkout 前拒绝。回读 run 的 `headSha`、输入 `source_sha`、全部架构 receipts 和两个
index receipts；ACK 只消费这个 run 产生的 immutable bundle。

相同 source 的 full release 在同一 concurrency group 排队，不取消进行中的构建；不同 source
可以并行，并使用各自的 `release-<source_sha>` Tag。发起前先查同源 run：运行中就等待，已成功
就复用其完整 immutable bundle，避免重复 dispatch。不得混用不同 run 或 attempt 的 artifacts。

发布 smoke 是独立的诊断入口，会构建并推送隔离 Tag 的镜像；单独设置 `smoke=true` 不产生 Platform 收据：

```bash
gh workflow run publish-images.yml --ref main -f smoke=true
```

该命令为每个原生架构依次构建、探测并推送四模板、RuntimeHost 和 custom base，随后验证
六个双架构索引。标签固定为 `smoke-<run_id>-<attempt>`，不会更新 `main` 或 `latest`。
tag 发布仍由 tag push 显式触发，并保留原有 latest promotion 门禁；普通 `main` push 不再自动启动重复的 standard build。选择 workflow 的 `source_sha` 后必须回读 run 的 `headSha`、checkout source 和每份 receipt，不能把此时后来前进的 main 当作运行来源。
Platform 和 template 的架构收据及 index artifacts 均按 source + attempt 隔离，并只从同一 run 下载；失败后完整重跑 workflow，不能只重跑失败架构后混用旧 attempt 收据。
失败运行中的部分 artifact 只用于诊断；两个架构及索引全部成功后才接受发布结果。

GHCR 包的 source 关联与 `Manage Actions access` 是不同设置。关联名称或可见性不证明
workflow 能写入；已有包需明确允许本仓库 Actions Write，首次发布按组织创建包规则检查。
不要通过改为公开或替换凭据绕过问题。实际 push 是最终权限证据，失败日志只输出白名单类别。

`ACK_RUNTIME_IMAGE_MANIFEST` 直接使用 amd64 发布 artifact 中的 `runtime-host.json`，
读取 `images.runtimeHost`。旧的顶层 `repository`/`digest` 形状仍支持相同的 schema、
source 和架构校验；正式 `images` 存在且无效时不能回退旧字段。无需人工重写收据。

仓库外准备以下配置与发布 receipt：

```bash
export ACK_KUBECONFIG=/private/ack/kubeconfig
export ACK_VALUES_FILE=/private/ack/values.yaml
export ACK_SOURCE_SHA=0123456789abcdef0123456789abcdef01234567
export ACK_IMAGE_MANIFEST=/private/ack/platform-images.json
export ACK_RUNTIME_IMAGE_MANIFEST=/private/ack/runtime-host.json
export ACK_PUBLIC_ORIGIN=https://ack.example.test
export ACK_CA_CERT_FILE=/private/ack/ack-ca.pem
export ACK_AGENT_STATE_DIR=/private/ack/agent-state
export ACK_BROWSER_BLUEPRINT_DIR=/private/ack/browser-blueprints
export ACK_CUSTOM_AGENT_PROBE=platform-auth
export ACK_CUSTOM_AGENT_CONFIGS=$'/private/ack/custom-a.json\n/private/ack/custom-b.json'
export ACK_AGENT_REQUESTS_FILE=/private/ack/agent-requests.json
export ACK_TEMPLATE_VALIDATIONS_FILE=/private/ack/template-validations.json
export ACK_TEMPLATE_PREFLIGHT_JOBS_FILE=/private/ack/template-preflight-jobs.json
export ACK_TEMPLATE_IMAGE_MANIFEST=/private/ack/templates-amd64.json
export ACK_EVIDENCE_DIR=/private/ack/evidence/$(date -u +%Y%m%dT%H%M%SZ)
```

`ACK_VALUES_FILE` 从 [`values.ack.example.yaml`](./values.ack.example.yaml) 复制并替换所有镜像、Ingress、Corp ID 和 Secret **名称**。`ACK_IMAGE_MANIFEST` 和 `ACK_RUNTIME_IMAGE_MANIFEST` 必须是同一 `ACK_SOURCE_SHA` 生成的 `linux/amd64` Platform/Runtime manifest；Runtime manifest 可直接使用发布工作流的 `runtime-host.json`（读取 `images.runtimeHost`）；脚本会将 digest 逐项与渲染后的 Helm image 和 Runtime 输入绑定。curl 探针默认使用客户端 CA 库；私有 CA 的诊断路径可提供仓库外的 `ACK_CA_CERT_FILE`，但其成功不证明普通浏览器信任。公共入口签收还需完成[独立 TLS 验收](#公共入口-tls-验收与续期)。Secret 内容通过 E2E/private 配置在目标集群预先创建，不能写进 values 或 Git。已有数据库环境保持 `postgres.enabled=false`、`migrations.enabled=false`；全新环境必须先单独评审数据库和 migration，再开启这两个开关。

如果需要从现有 ACK 生成迁移 capsule，可先执行只读采集：

```bash
export ACK_KUBECONFIG=/private/ack/kubeconfig
export ACK_CAPTURE_DIR=/private/ack/input-capsule
deploy/ack/redeploy.sh capture-inputs
```

该命令固定同一 Helm release revision，读取合并 values、原始 user overrides、集群版本和渲染出的 Secret/ConfigMap 依赖，
在 `ACK_CAPTURE_DIR` 下以 `0600` 保存文件引用和脱敏 receipt，不写 ACK。它生成
`values.reuse.yaml`、`values.fresh.yaml`、`bootstrap-inputs.reuse.json` 和
`bootstrap-inputs.fresh.json`。fresh 配置会为新的 PostgreSQL 生成独立的管理员、Platform、
目录运行和目录迁移账号；不会错误复用旧环境中共用一个角色/数据库的 URL。旧 values 中被
当前 schema 拒绝的字段会被移除并记录在本地 receipt。采集仍不生成源码绑定的镜像 manifest，
部署前必须补齐同一个 `ACK_SOURCE_SHA` 的 Platform/Runtime amd64 manifest。

原始 overrides 中用于删除默认键的显式 `null` 会保留到 reuse/fresh values；只保存合并结果
会丢失该意图，再次渲染时可能重新引入默认的节点选择器等配置。非 null 的已解析值保持不变。

`ACK_AGENT_STATE_DIR` 必须是仓库外、当前用户拥有的既有 `0700` 目录。
创建成功即以 `0600` 原子写入 `agent-bindings.json`；它是私有操作状态，
包含原始 Agent ID，不是可分享证据。状态绑定目标 origin、源码 SHA 和创建请求哈希；
任何变化都拒绝复用。再次运行会读回已有 Agent 的状态而不重复 POST 创建；
未收到创建响应时只能用原 Idempotency-Key 重试，不生成新 key。

`ACK_BROWSER_BLUEPRINT_DIR` 包含 `codex.json`、`claude.json`、`opencode.json`、
`pi.json`，自定义 ACP 用 `custom-<request-name>.json`。
内容沿用 [浏览器旅程配置](../../tests/local-real-e2e/README.md#对话真实浏览器验收)，
`agentId` 可以省略；origin 必须与创建清单一致，两个主体的 storageState 必须各自是
`0600` 私有文件。全部请求的输入先在本机检查，再开始创建。

所有 Agent 就绪后，生成的配置写入私有状态目录下的 `browser/`，自动替换新 Agent ID，
保留提示词、主体和 acceptance 要求。后续 `validate` 会从相同映射重新生成，
并依次执行四模板和自定义 ACP 的同一会话多轮旅程。原始 ID 不进入公开 provision receipt。
旧 Agent 存在与否、当前授权和业务是否成功仍由真实 API 和浏览器检查确定。

自定义 `platform-adapter` Agent 使用当前 ID 绑定生成的 `custom-*.json` Platform 对话蓝图。
`validate` 必须读取同一源码、同一 Agent 的三轮浏览器 receipt，逐轮检查 SSE、完成状态、刷新恢复
和跨主体拒绝；不为这类 Agent 要求独立 HTML 入口。缺失、未完成或身份/来源不匹配的 receipt
都拒绝。

自定义 `self-managed` Agent 仍使用 [`custom-agent-web-probe.md`](../../tests/local-real-e2e/custom-agent-web-probe.md)
规定的私有 JSON；`ACK_CUSTOM_AGENT_CONFIGS` 只列出这类 Agent，数量必须匹配创建清单。
全部 custom 都为 `platform-adapter` 时不设置该变量。`platform-auth` 只适用于已经接入
Platform Auth 的自有入口；其他自有入口使用 `web`。每份配置必须声明来源 commit、不可变
Digest、configuration revision、期望内容 hash 和两个不同主体的私有授权文件。

清空后重建自有入口时，同一个 `ACK_CUSTOM_AGENT_CONFIGS` 可改为列出按 `requestName` 绑定的
私有配置。该模式用于仓库的签名身份示例，支持单服务和 web/api 多服务；一旦选择此模式，
所有 self-managed 请求都必须有自己的绑定配置，不能混入静态 URL 探针：

```json
{
  "schemaVersion": 1,
  "requestName": "own-web",
  "sourceSha": "0123456789abcdef0123456789abcdef01234567",
  "imageSourceSha": "0123456789abcdef0123456789abcdef01234567",
  "routeHostSuffix": "apps.example.test",
  "contentSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123",
  "issuer": "example-application-owner",
  "audience": "example-own-web",
  "signingKeyFile": "@CAPSULE_ROOT@/credentials/application-signing.pem",
  "browserCertificateFile": "@CAPSULE_ROOT@/certificates/application-leaf.pem",
  "expectedReply": "Hello from application service"
}
```

将该 JSON 加入 capsule 的 `inputs` 后，`self-managed-entry.ts` 会从本轮 Agent binding 和授权
API 回读当前入口，验证批准的 host suffix、同 Agent 的全部工作负载、Pod owner chain、Service、
EndpointSlice、Ingress 和实际 imageID。它不接受任意旧 URL 或仅在其他 Pod 中找到的 Digest。
应用签名私钥只由本地验证工具读取，生成两个短期应用身份；部署仅包含公钥、issuer 和 audience。
工具先用 Node 的正常 CA/hostname 校验执行受保护页面和身份反例，再以明确的 leaf SPKI pin
运行 Chromium 登录、按钮调用内部 API、刷新和拒绝无权主体的旅程。截图保存在私有证据目录。
这不是操作系统 CA 安装或通用浏览器信任验收；不能据此宣称公共 CA 已签发。

每次 HTTP 边界检查先写私有 `own-entry-*/boundary.json`，包含来源、Agent hash、各请求状态、
尝试次数与白名单连接错误码。ACK 对每项明确临时 DNS/连接错误最多等待两分钟；单次请求
最多十秒。TLS 错误、未知错误、任何已收到的 HTTP 响应或内容校验失败不重试，原身份
正反例全部保留。通用 custom Web probe 默认仍只请求一次。

示例源码和构建方式见 [自有入口示例](../../tests/fixtures/custom-agent-web/README.md#签名身份与多服务示例)。
受控本地测试不替代实际镜像发布、平台创建、入口和多服务调用证据。

`ACK_AGENT_REQUESTS_FILE` 是仓库外的 API 创建/重放清单。每项引用一个 `0600` Bearer credential 文件、一个 `0600` JSON body 文件和固定 `Idempotency-Key`；credential 需要创建和读取 Agent 的权限。body 可以是标准模板或自定义 Agent 的 `POST /api/v2/agents` 请求。脚本只输出 HTTP 状态、状态枚举和 Agent ID 的 SHA-256，不输出 Token、Secret 或响应正文；创建后会轮询 `/state`，直到 `available/ready` 或明确失败/超时。API 创建不需要 Web 审批；需要审批的 Web application 流程仍应由真实管理员完成并回读。

每项创建请求有五分钟总预算，覆盖保存模型配置时最多两分钟的真实验证。明确连接/超时错误，
以及正式 API 的 `503 DEPENDENCY_UNAVAILABLE` 或网关 `504`，只在剩余预算内重放原请求；URL、credential、
Idempotency-Key 和 JSON 字节不变。不能因客户端中断就认定服务器没有创建 Agent。
身份拒绝、幂等冲突、TLS/未知错误和无效响应不重试。失败或预算耗尽后停止后续创建，receipt
记录尝试次数、白名单错误和未执行数量；已有 binding 只读取原 Agent。就绪轮询的连接重试
使用原 `waitSeconds` 截止时间，`waitSeconds=0` 仍只观察一次，不延长资源就绪预算。

`ACK_TEMPLATE_VALIDATIONS_FILE` 是四个标准模板的私有 receipt 清单。每项同时引用同一
模板、image digest、configuration revision 和 model 的 validation candidate，以及产生它的
真实 Runtime preflight receipt；清单还固定 `ACK_SOURCE_SHA` 和至少 60 秒的剩余有效期。
`provision` 和 `validate` 在任何 Agent 写入或浏览器旅程前执行该门禁，拒绝缺失、过期、
simulation、失败、来源 SHA 漂移或 tuple 漂移。validation candidate 只能放入 API/Worker
Secret，清单和 preflight receipt 仍留在仓库外。

`all` 必须提供可读的 `ACK_TEMPLATE_PREFLIGHT_JOBS_FILE`，在 source/集群检查、bootstrap 或
部署前缺失或不可读即失败；已有 `ACK_TEMPLATE_VALIDATIONS_FILE` 不能代替 jobs 跳过真实预检。
`ACK_TEMPLATE_PREFLIGHT_JOBS_FILE` 使用以下私有清单；
每个 job 文件声明一个当前 source SHA、不可变 Runtime image、template/config/model tuple、
ECI placement，以及 grant private key、Runtime service token 和 Relay key 的私有文件路径。

job 可设置 `podReadyTimeoutSeconds`，默认 900 秒，接受 60–2700 秒的整数。该预算覆盖
ECI 调度、镜像拉取和容器就绪，独立于 `ACK_HELM_TIMEOUT`。等待失败仍清理本轮临时资源，
并保存私有 `pod-readiness-failure.json`，记录 source/image、预算和有界 Pod phase/容器 waiting
reason；这份失败记录明确表示模型调用尚未开始，不保存原始错误或凭证。

四个 job 的清单形状如下：

```json
{
  "schemaVersion": 1,
  "jobs": [
    "/private/ack/template-jobs/codex.json",
    "/private/ack/template-jobs/claude.json",
    "/private/ack/template-jobs/opencode.json",
    "/private/ack/template-jobs/pi.json"
  ]
}
```

`template-preflight` 会为每个 job 创建带 ownership label 的临时 ECI Pod，生成 HMAC boundary
attestation，执行真实 Runtime turn 和事件回读，写入私有 candidate/preflight receipt，随后
删除 Pod 和 Secret。镜像拉取、Runtime 启动、真实模型、完成事件或 cleanup 任一步失败都会
让流程失败；它不会复用历史 receipt。
每次执行先校验四份 job 与发布 manifest、kubeconfig、namespace 的绑定，再在
`ACK_EVIDENCE_DIR` 下创建独立 `template-run-*` 目录，生成绑定当前 worktree 的 job 副本。
原 job 的 `outputDirectory` 不用于本轮执行；新 checkpoint、receipt 和诊断日志均写入本轮
私有目录。重跑不会继承旧 Pod 的进度，也不覆盖旧证据或原始 job 文件。
模板校验使用同次生成的 `template-model-validation.receipt.json`；详细诊断
`template-model-preflight.receipt.json` 和 `runtime-capacity.receipt.json` 分别保留运行证据与实测容量，均保持私有。

当 Helm 为 Agent 或 Session 选择 ACS 时，普通 `template-preflight` 只接受标准 Codex 的
`paseo-sdk-pod` Job。Job 必须选择部署渲染的 Session 算力，并使用同一安装、源码、
linux/amd64 镜像清单与容量配置。普通 `runtime-inputs` 从 Ready API 与 Worker 实例
核对实际 SDK 绑定，发布同一份 Codex 验证记录。容量证据按已批准的配置摘要与
测量文件哈希选择，同一镜像在 ECI 与 ACS 上的测量分别保留。
完整四模板浏览器验收继续使用 `validate`。

`all` 在默认部署中执行 `template-preflight` 生成当前 source/image/config tuple 的四份新 receipts，
随后执行 `runtime-inputs`，并在部署前要求 bootstrap 与 capacity 私有输入。
`ACK_TEMPLATE_VALIDATIONS_FILE` 指定本次生成的清单，不提供 receipt-only 复用分支。
候选 TTL、剩余有效期及 source/image/config/目标绑定校验保持不变，过期或漂移仍失败。
该阶段复用
`ACK_BOOTSTRAP_INPUTS_FILE`，要求 API、Worker 的 configuration Secret 文件清单都声明
`template-validation-<templateId>.json` 四个键。Worker capacity key 必须与
`ACK_WORKLOAD_CAPACITY_FILE` 的 `workerSecretRef` 和 `profilesFile` 对应；候选文件同目录必须有
本轮生成的 `runtime-capacity.receipt.json`。自定义镜像仍需提供自己的实测容量证据。

`runtime-inputs` 校验本轮 source/image/config、实测资源和容量后，更新这些已声明的私有文件
和 configuration Secret。它先验证 cluster UID、namespace/Secret 归属、原配置字节及实际
Deployment mount，再带 resourceVersion 更新，回读 Secret 后让 API/Worker 加载新配置。
内容 hash 注解使相同输入无需再次更新或滚动；上次 rollout 中断时可用同一组仍有效的 receipts
重试并等待收敛。任何配置漂移、回读或 rollout 失败均停止后续 provisioning。
完成后还必须通过 Worker 的 mounted-capacity gate。此步骤不改变角色授权，也不代表真实模型
或完整重建验收已经通过。

`ACK_TEMPLATE_E2E_EVIDENCE_FILE` 是四个标准模板在同一部署上的真实 Web 旅程证据清单。每个条目必须绑定
`ACK_SOURCE_SHA`、该模板的 immutable image digest、configuration revision、Sandbox identity、Provider version、
Runtime event hash 和 final receipt hash，并分别通过 create、prompt、stream、completion、restart、recovery、
并发 Conversation、跨 Conversation native session、credential、workspace 和 event replay 检查。`validate`
在浏览器旅程之后读取该清单，使用 `four-template-e2e-receipt.mjs` 生成有界 receipt；缺失、漂移、`unknown` 或
失败都会阻止验收。模型 preflight、healthz、fixture、上游测试和单独的 Runtime Conformance 不能替代该清单。

每个模板的 `nativeCommands.compact` 和 `nativeCommands.goal` 均以同一已登录 Web Conversation 为入口。记录目录加载成功时的原 Session、generation、目录修订、命令及可调用性，将脱敏记录的 SHA-256 写入 `catalogHash`。目录读取失败或结果未知会阻止验收。

- `outcome=completed` 需要一次原生调用的 `invocationHash`、同一操作的 `terminalHash` 和刷新后同一结果的 `reconnectHash`。Codex 的 `/compact` 还须核对关联的 contextCompaction item 和 Turn 终态，以及刷新期间的调用计数。
- `outcome=discovery-only` 记录只展示的命令；`outcome=unavailable` 记录明确不可用的命令。两者的 `blockedSubmissionHash` 来自 Web 提交尝试、页面提示和请求观察，确认普通消息及原生执行的提交计数均为零。
- M1 Codex 要求 `compact=completed`、`goal=unavailable`（ADR-0039）。其他模板按原会话目录实测。证据正文保存在验收目录，汇总清单只含上述状态与摘要。

Custom `platform-adapter` 的第一份容量收据不能由 Platform Agent 反向产生，否则会形成“创建前
要求 capacity、测量又要求已创建 Agent”的循环。独立 CLI
[`custom-model-preflight.mts`](./custom-model-preflight.mts) 为获准 custom ACP 镜像测量单执行容量；
私有 job、执行与收据登记步骤见[隔离 custom 容量测量](#隔离-custom-容量测量)。显式设置
`ACK_CUSTOM_CAPACITY_JOB_FILE` 后，`all` 在 `runtime-inputs` 前执行 `custom-preflight`；也可先
单独运行该阶段。未声明 job 时不自动测量，缺失容量证据仍会阻止正式 `provision`。
这一步不创建 Platform Agent、业务 Session、用户 Grant、Service、Ingress 或数据库记录，
不能替代业务、浏览器、隔离或取消验收，也不能用 Pod Ready、fixture 或手工数据库行代签。

运行中的 API/Worker configuration Secret 禁止手工 `kubectl delete/create`。删除会让挂载窗口
变成 `FailedMount`，并可能令登录和首屏请求同时不可用；portable 流程只允许在同一 UID、同一
bootstrap owner 下原地 `replace`，再等待 rollout。缺失、UID/owner 漂移、回读不一致或 rollout
中断都 fail closed，不执行后续 provisioning。`all` 和 `runtime-inputs apply` 必须声明
`ACK_LOGIN_BOOTSTRAP_FILE`，缺失时在写入前拒绝。rollout 完成后先回读已发布的会话，再为每个声明主体从操作人提供的私有 OIDC storageState
选取目标主机的平台会话 Cookie，独立访问 `GET /api/v1/session` 两次，核对本轮身份候选。随后核对配置
Secret 的 UID、归属、版本及字节。任一步失败都不能产生 `loginVerified=true` 的成功回执。

失败回执包含白名单 `failureCode`、当前 `phase` 和 `mutationStatus`：`not-applied` 表示本次
尚未尝试配置写入，`attempted` 表示配置写请求已发起但未确认，`applied` 表示已确认配置写入。
后两种失败要求恢复检查。只读 plan 和输入未变的重跑可能为 `not-applied`，它不证明过去没有
故障。进程异常中断且没有输出时，shell 保留 `mutationStatus=unknown` 的失败回执。
每次执行单独保留 `runtime-inputs.<attempt>`，`runtime-inputs.json` 指向最新结果的副本；
恢复后的成功不会覆盖先前失败。实际浏览器完成 OIDC 登录的旅程需单独验收，保留对应证据。
`bootstrap-inputs` 同样会在写入前拒绝重建既有 Deployment 仍引用的缺失 Secret；该错误需要
核对现场与恢复计划，不能通过重跑 bootstrap 换一个 Secret UID 来绕过。

API 和 Worker 分别按渲染清单声明的副本数验证；Worker 仍必须为 1。现场副本数在写入前、
rollout 后或会话复验后漂移都失败。`plan`/`deployed` 快照区分渲染的 desired、副本声明和
现场 observed/updated/available/ready；没有现场对象或状态时记为 null。

Helm `deploy` 和 `runtime-inputs apply` 在变更前开启 API Deployment watch，
从初始 ADDED 事件覆盖到变更后回读的同一 resourceVersion，保留最小 available 副本数。
零可用副本、UID/副本漂移、watch 中断、无法覆盖终态版本或超时均留下失败/unknown 回执；
全新安装没有旧 API 时记为 `not-applicable-new-deployment`。Helm 采用的独立回执为
`api-rollout-deploy.json`，runtime-inputs 内嵌 `apiRollout`。
这些只是 Deployment 事件窗口证据，`httpAvailabilityVerified=false`；不能据此证明 HTTP
全程可用。两主体 session 的独立回读见下文 bootstrap-login 流程。

```bash
deploy/ack/redeploy.sh runtime-inputs
```

### 外部服务隔离验收的单模板发布

Issue #4438 的 `agent-infra-ext4425` 隔离环境可在独立 CLI 的最后一个参数显式使用
`--external-service-trial`，只采用具备本次完整真实预检、容量及清理证据的 Codex。
无该参数时仍要求四模板；既有 `--codex-trial` 仍只接受 `ack-community-m1-4403`，
两个模式不可同时选择，不接受任意 namespace。

操作人须独立提供 `ACK_TRUSTED_TRIAL_TARGET_FILE`，记录批准的 source、cluster UID、
namespace UID 和 installation ID。发布前回读现场并逐项比对；bootstrap 或预检记录
不能自行充当目标授权。仍执行登录、时效、资源、API/Worker 归属与 CAS、rollout 和
实际消费者回读，使用同一 publisher，不直接写数据库或手工修改配置 Secret。

该固定场景可在登录输入中只提供一个名为 `owner` 的真实主体，并将 `blueprints` 设为 `[]`。
单主体登录生成也须显式使用 `--external-service-trial`，提供与发布相同的
`ACK_TRUSTED_TRIAL_TARGET_FILE`；登录生成、候选检查和 rollout 后回读使用同一受信范围。
例如，在已有 source、origin 和目标授权环境中执行：

```bash
node deploy/ack/bootstrap-login.ts "$ACK_LOGIN_BOOTSTRAP_FILE" --external-service-trial
```

单主体候选保留 source/origin、十分钟时效、host-bound Platform Cookie、输出事务和部署后
真实会话回读，结果明确记录 `subjectCount=1`、`businessVerified=false`。不能复制 Cookie
或重复 UUID 补齐第二主体。默认、community 以及 owner/other 蓝图继续要求两个不同用户；
单主体输入带任何蓝图时拒绝。

同一真实用户可按受治理部署配置顺序验证管理员、普通员工、恢复管理员；每个阶段须确认
全部相关 API 副本已采用当前角色配置，再用同一身份的真实 Cookie 回读 roles 和正常管理路由。
不得使用调用方角色字段，或以携带 Authorization header 被拒绝代替普通员工权限负例。
这种权限验证不代签跨用户或个人外接 Runtime 的本人隔离。

该模式允许配置中保留 Claude、OpenCode、Pi 的 `{}` 空验证槽位（忽略前后空白），
它们保持未验证且字节不变；非空记录、已采用资格及未知模板验证键在写入前拒绝。
这只为外部服务配置与受理绑定提供隔离验收入口，不发布其他模板，也不代签四模板或正式 ACK 验收。

```bash
node --experimental-strip-types deploy/ack/runtime-inputs.ts plan \
  "$ACK_BOOTSTRAP_INPUTS_FILE" "$ACK_TEMPLATE_VALIDATIONS_FILE" \
  "$ACK_WORKLOAD_CAPACITY_FILE" "$ACK_REQUESTS_FILE" \
  "$ACK_RENDERED_MANIFEST_FILE" --external-service-trial
```

### 浏览器验收清单

清单结构如下，具体 body 和 credential 仍放在仓库外：

```json
{
  "schemaVersion": 1,
  "origin": "https://ack.example.test",
  "waitSeconds": 300,
  "requests": [
    {
      "name": "custom-agent-a",
      "bodyFile": "/private/ack/requests/custom-agent-a.json",
      "credentialFile": "/private/ack/credentials/agent-api.token",
      "idempotencyKey": "custom-agent-a-create-v1"
    }
  ]
}
```

在已有环境中，以下命令执行当前支持的部署、创建和入口检查；结果不代表完整重建验收：

```bash
deploy/ack/redeploy.sh all
```

`all` 在 Helm 写入前检查四个不同标准模板和至少两个自定义 Agent 的创建清单及蓝图，
缺项则拒绝。每份浏览器蓝图还须含至少两条 `followUpPrompts` 和覆盖全部轮次的
`expectedReplies`，用于识别后续轮截断。此数量校验不代表模型或自定义业务验收。`provision` 可单独处理清单子集。

上述八 Agent 输入包的 `all` 按以下顺序运行：

1. 确认 clean worktree `HEAD` 等于 `ACK_SOURCE_SHA`；在任何集群写入前检查镜像/配置来源、创建请求和 reserve 计划。
2. 检查 fresh 数据库配置，创建 namespace 与声明的私有依赖，逐个回读 ownership 和字节；启动数据库并验证账号/权限/数据库隔离。
3. `helm upgrade --install --wait` 执行迁移并部署 Platform，等待 API、Web、Worker、Directory rollout，保存来源、release 和实际 workload/Pod 镜像证据。
4. 四个标准 Runtime 各执行真实模型 preflight；声明 custom capacity job 时，在创建 Agent 前用隔离 Pod 实测并清理，生成本轮验证与候选容量；任一失败即停止。
5. 容量测量完成后立即 `bootstrap-login`，回读两个主体的 OIDC 会话并生成当前私有身份候选。
6. `runtime-inputs` 发布本轮身份、模板验证和容量输入，回读配置并等待 API/Worker rollout；随后检查实际挂载的容量配置。
7. `bootstrap-credential` 通过当前 session 签发 API credential；声明了 `personalRelayKeyFile` 时，自动安装缺失的个人 Relay Key 并回读，已有 Key 保留。
8. 按固定 Idempotency-Key 创建 Agent，回读 `available/ready`，为当前 Agent 生成六份对话配置与自有入口绑定。
9. 声明 reserve 计划时绑定本轮 ready Agent，再次回读当前会话后发布 reserve 配置，验证 API/Worker 消费并等待 minimum ready。随后检查 Web `200`、匿名 Agents API `401`；四模板和两个自定义 ACP 各运行至少三轮真实浏览器旅程，检查 SSE、完成终态、刷新恢复和跨主体拒绝。
10. 自有入口验证当前 Agent 的完整 Deployment/Pod/Service/EndpointSlice/Ingress 与 imageID，再执行 HTTP 身份正反例和浏览器登录、后端交互、刷新及无权主体拒绝。

若需要分步执行，使用 `plan`、`deploy`、`provision`、`validate`。
`plan` 不写集群；渲染配置仅保存在私有临时文件中，命令退出即移除。
对话 runner 的 `modelCallVerified=false` 表示它验证浏览器消费与持久化，不能独立证明模型调用。
完整验收还要把每轮 Execution hash 与同 Agent/Session、实际 imageID 下的 durable model
completed facts 匹配；preflight 的模型成功不能代替这些业务回合。刷新恢复也不代表已验证
长时间闲置后的 Session 重建。
该业务矩阵也不覆盖 ACK 网络策略的完整负向验收：普通节点 API allow/Web deny/恢复与 ECI
独立 deny/allow/恢复仍按 #3295 和 [Runtime 隔离预检](./RUNTIME-PREFLIGHT.md)核验。
ECI 节点归属、Pod Ready 和浏览器跨主体拒绝，均不能替代 NetworkPolicy 的真实拒绝流量证据。
`ACK_CA_CERT_FILE` 用于 curl；Node probe 信任私有 CA 时另设 `NODE_EXTRA_CA_CERTS`。
正式登录与 Node HTTP 边界使用正常 CA/hostname 校验；自有入口浏览器使用声明 leaf 的 SPKI
pin。Platform 对话 runner 保留其测试用 `ignoreHTTPSErrors`，结果不证明浏览器系统 CA 信任。
`all`/`validate` 的业务旅程成功不能代签下述公共入口 TLS 门禁。

## 公共入口 TLS 验收与续期

Platform 公共入口按 owner 声明的默认系统/浏览器信任或受控客户端信任模式验收。两种模式
都必须保持证书链、有效期和 hostname 校验，并完成真实新登录、Cookie 安全属性、session
回读和刷新验证。受控客户端通过不表示公网默认浏览器直接信任；指定 CA、公钥固定和测试用
忽略证书错误的 runner 各自只证明其声明范围。

| 路径 | 现有配置 | 能证明的范围 |
| --- | --- | --- |
| 指定 CA 的 HTTP/登录探针 | curl 的 `ACK_CA_CERT_FILE`、Node 的 `NODE_EXTRA_CA_CERTS` | 在显式提供的信任根下完成 TLS/hostname 与相应接口验证 |
| 自有入口浏览器探针 | 声明 leaf 的 SPKI pin | 固定公钥例外下的业务旅程，不证明默认信任链 |
| Platform 对话 runner | 测试用 `ignoreHTTPSErrors` | 浏览器业务流程，不证明证书有效或可信 |
| 普通 Chrome 与默认 CA 客户端 | 不导入本轮私有 CA、不添加临时信任例外、不关闭证书校验 | 公共入口的默认信任门禁；登录另需真实账号和 session 回读 |
| 明确声明的受控浏览器 | 新进程/隔离信任库导入交付 CA；不使用证书忽略或 SPKI 例外 | 在交付信任配置下完成 TLS/hostname 与登录验收，不证明公网默认信任 |

公共入口签收记录所选信任模式，并保留以下当前证据：

1. 以 `ACK_PUBLIC_ORIGIN` 的实际主机名和 SNI 检查服务端返回的证书：SAN 匹配、当前时间处于
   `notBefore`/`notAfter` 内、所需中间证书齐全。默认模式使用默认信任库，受控模式核对交付 CA
   的摘要、指纹和实际导入结果。记录校验时间、leaf/CA 指纹与结果；旧文件不能证明当前入口。
2. 使用全新浏览器进程和空会话完成真实 UI 登录，验证登录响应、session `200`、当前身份匹配、
   Cookie 的 `Secure`/`HttpOnly`/`SameSite` 属性及刷新后的 session。不得使用 `ignoreHTTPSErrors`、
   证书忽略启动参数、绕过拦截或 SPKI 例外。
3. 受控模式增加无 CA 拒绝及错误 hostname 拒绝；loopback 错误 hostname 对照必须标明范围，
   不能冒充 ACK Ingress 路由验收。记录必要的 DNS 映射和 HTTP 协议配置，回执不记录凭据、
   Cookie 值或响应正文，并清理临时客户端资源。

以下探针用于默认信任模式；其失败不否定已明确选择的受控客户端结果，也不能被受控结果
回填为默认信任通过。curl 和浏览器可能采用不同信任库，仍须分别验证。

```bash
env -u CURL_CA_BUNDLE -u SSL_CERT_FILE -u SSL_CERT_DIR \
  curl -q --fail --silent --show-error --connect-timeout 10 --max-time 30 \
  --output /dev/null --write-out '%{http_code}\n' "${ACK_PUBLIC_ORIGIN%/}/"
```

证书通过私有 values 的 `ingress.tlsSecret` 引用；当选择外部 CERT-A 交付时，`ACK_BOOTSTRAP_INPUTS_FILE` 中对应对象使用
相同 Secret 名、`secretType: "kubernetes.io/tls"`，`files` 的 `tls.crt` 指向 leaf 与所需中间链，
`tls.key` 指向匹配私钥。路径使用 `@CAPSULE_ROOT@`，材料留在仓库外的 `0700` 目录和 `0600`
文件中。采集 capsule 只保留当时的证书快照，不会签发或续期；每次移植/重部署前重新检查
域名、有效期、链和输入引用，过期或已进入声明的临期窗口时先由环境 owner 更新材料。

受控客户端包只含公共 CA、允许的 origin、摘要/指纹、有效期与导入说明，不含私钥。CA 使用
capsule 内显式文件引用。每次移植或轮换后在新隔离信任库导入，并重复正反例与真实登录。

### 选定 Agent 的独立 hostname

行为与证书归属见[工程 Spec §14.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#143-自有交互入口)。
本模式复用部署指定的集群级 ClusterIssuer；chart 的
`worker.hostnameCertificates.enabled` 默认 `false`，启用后只增加本 namespace 的 Certificate
`get/create` 权限。该值不选择 Agent、不改全局后缀、不渲染 Issuer 或 Certificate。

publisher 从与目标 Worker 镜像相同的 clean source 构建正式 producer：

```bash
pnpm --filter @agent-infra/platform-worker build
node apps/platform-worker/dist/hostnameRouteConfiguration.mjs declaration.json generated-hostname
```

`declaration.json` 是部署方批准的非秘密输入，结构见
[`hostname-route-configuration.schema.json`](./hostname-route-configuration.schema.json)：

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "namespace": "agent-platform",
  "hostnameRoutes": {
    "hostSuffix": "agents.example.com",
    "platformOrigin": "https://platform.example.com",
    "clusterIssuerName": "letsencrypt-http01-staging",
    "agentIds": ["agent-example"]
  }
}
```

producer 只生成新的本地目录，其中 `hostname-routes.json` 是规范声明，
`hostname-routes-plan.json` 给出每个 Agent 的唯一 root HTTPS origin、Certificate/TLS Secret 名称、
ClusterIssuer 引用和声明摘要。它不加载部署模块、kubeconfig 或凭据，不产生现场资源。
关闭声明只有 `{"schemaVersion":1,"enabled":false}`；不能用 Owner env 或生命周期请求选择 Issuer。

正式 Helm publisher 将声明作为新版本 `secrets.workerConfiguration` 的 `hostname-routes.json`
键，与原 `configuration.mjs` 和其余键一起保留；只读挂载目录为
`/var/run/agent-infra/deployment`。不修改模块字节，也不复用旧 AgentWorkload 预览：正常 Worker
与 `readPlatformAgentWorkloadDemandImagesV1` 都从同一加载入口消费声明。receipt 的
`configurationHash` 仍是模块原字节，另记录 `hostnameRouteConfigurationHash`；实际合并策略和
声明原字节进入 `imagePolicyHash`，声明变化后旧 policy/CAS 必须拒绝。
显式设置 `PLATFORM_WORKER_HOSTNAME_ROUTES_FILE` 时文件必须存在；默认路径缺失则不启用。

采用前核对当前 source/image/config、namespace UID、Helm revision、selected Agent 的真实 Owner
与生命周期状态、完整镜像集合（含保留快照）、存储 UID 和部署 policy/CAS。测试使用 staging
ClusterIssuer；共享生产额度不用于调试。Certificate 缺失可由正常 Worker 独立声明，只有 Ready、
当前 generation、有效期和精确 Secret metadata 绑定通过后才开放业务 Ingress。普通健康检查不签 TLS。

Ho 的正式步骤按现有发布队列执行：先 fresh 只读回读和渲染/dry-run，采用不可变 Worker 与声明，
再按正常 Owner 生命周期产生选定 Agent 的新修订；回读唯一 root Ingress、Certificate/Secret
UID/RV、issuer/SAN、Ready/有效期、原 PVC/快照和实际 HTTPS。完成正常登录、拒绝未登录与跨 Agent
访问、资源路径、SSE/WebSocket 及 CSRF 负例后才签收。不得禁用 TLS 校验或用平台同 host 替代。
回滚走 Helm 正式入口并保留稳定 Certificate/TLS Secret；撤回声明后由正常生命周期恢复原路由，
不以删除证书、重签或直接修改 DB/Ingress 代替回滚。

### 兼容的固定 apps 证书接缝

以下 default-off 接缝保留给既有固定 apps 路径部署，不是独立 hostname 模式的前置：

ACK chart 也提供 default-off 的 `certManager` CERT-B 接缝；精确 hostname、Issuer 与 TLS Secret
由私有环境 values 指定，例如 `apps.example.test` / `platform-apps-tls`。只有在已有 account Secret、非私密
`acmeAuthorizationRef`、exact-host DNS/SAN、具名 `renewalOwner` 和正式 source-lock 评审都具备时，
才可在私有 values 中将 `certManager.enabled` 打开；模板固定
`disableAccountKeyGeneration: true`，只引用已有 ACME account Secret，不生成或读取新的 account 私钥；
cert-manager 仍可能按 Certificate 语义在目标 TLS Secret 中生成/续期应用证书私钥。默认值不渲染
Issuer/Certificate，CERT-B 的 Ready、fullchain、fingerprint、expiry 和公网信任仍需独立验收。

复用现有 Issuer 时，显式设置 `certManager.issuer.create=false`；私有环境配置提供获准的
`certManager.issuer.name`，release 必须位于该 namespaced Issuer 所在的 namespace。
正式 lane 的 namespace/release、ClusterIssuer 和 Helm 发布边界见
[工程 Spec §4.1.1](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#411-正式-helm-native-部署单元)。
此模式只渲染精确 Certificate，不渲染、更新、接管或删除既有 Issuer，也不需要提供 account Secret 名称；
`acmeAuthorizationRef` 与 `renewalOwner` 仍必须具备。现有 Issuer 的 account、Ready 和 HTTP-01 solver
由正常 owner 入口单独核实：如果 solver 尚未覆盖 apps，只可在保留平台域名及其余原配置的条件下增加该精确域名。
模板不以 lookup 或本地渲染冒充现场授权、solver 就绪或证书已签发。原来的新 Issuer 模式保持兼容，
`issuer.create` 默认 true；未启用 CERT-B 或 database-only 时两种模式均不产 cert-manager 资源。
回滚 Certificate-only revision 不得接管或删除外部 Issuer；已有版本曾管理过 Issuer 的 release，
必须由正式 publisher 证明切换和回滚不会删除原资源，再允许采用此模式。

该接缝不安装 cert-manager CRD/controller，也不创建固定路径 Ingress、Worker `pathRoutes` 或 Store/Core
访问地址。启用前必须由环境 owner 证明 cert-manager `cert-manager.io/v1` CRD/controller、已有 account
Secret 和 account authorization 已就绪；source lock、selected Agent metadata、fresh CAS、field window
仍由正式 Helm owner/Ho 校验。Certificate Ready 本身不能签收 #4095 AC-1；固定 Host/Prefix、Workload、
页面/登录/资源/流式验收仍需沿现有 pathRoutes 正式流程完成。

ACK 环境 owner 在私有交接记录中明确证书供应/续期执行方、到期告警阈值、检查频率和轮换
窗口；不能把 default-off 接缝当作已签发证书。续期后按已授权的 Secret 更新流程发布，核对
实际入口的新证书，再重复所选信任模式的 TLS 正反例和新登录验证，并更新可移植包，防止下一轮部署恢复旧证书。
仅清理本次创建的 ACME challenge 资源；自有入口、Directory 信任和其他 namespace 保持原 owner。
公开回执只保留必要的脱敏校验结果，不包含私钥、ACME 账号材料、密码、Cookie 值或会话正文。

## 私有依赖供应

`bootstrap-plan` 和 `bootstrap-inputs` 分别预览和创建 namespace、Secret、ConfigMap，
它们是空环境恢复的第一阶段；数据库启动使用后续 `bootstrap-database`，schema migrations 随正常 `deploy` 执行。
`ACK_BOOTSTRAP_INPUTS_FILE` 指向仓库外的 `0600` JSON 文件，示意片段如下：

```json
{
  "schemaVersion": 1,
  "installationId": "11111111-1111-1111-1111-111111111111",
  "clusterUid": "22222222-2222-2222-2222-222222222222",
  "namespace": "agent-infra",
  "initializeDatabase": true,
  "objects": [
    {
      "kind": "Secret",
      "name": "agent-infra-api-configuration",
      "files": {
        "configuration.mjs": "/private/ack/api/configuration.mjs"
      }
    },
    {
      "kind": "ConfigMap",
      "name": "agent-infra-directory-source",
      "files": {
        "source.ts": "/private/ack/directory/source.ts"
      }
    }
  ]
}
```

实际清单必须包含渲染出的全部依赖及其必需键；上例仅说明结构，不是完整清单。
`clusterUid` 是目标集群 `kube-system` namespace 的 UID；`installationId` 是这次安装
自行生成并固定的 UUID。所有输入文件须是当前用户拥有的私有普通文件，禁止符号链接。
Secret 可选 `secretType` 为 `Opaque`、`kubernetes.io/tls` 或
`kubernetes.io/dockerconfigjson`。凭证始终放 Secret，ConfigMap 只放非秘密内容。

```bash
deploy/ack/redeploy.sh bootstrap-plan
deploy/ack/redeploy.sh bootstrap-inputs
```

工具先校验全部本地输入、集群 UID、namespace ownership 和已有对象，再创建缺失对象；
任何已有内容漂移均拒绝，不覆盖、收养或删除既有资源。每个写入后立即回读字节和 ownership。
依赖准备不重启 API/Worker；新版本化配置通过 `deploy` 切换挂载，声明的身份、模板验证和容量
更新通过 `runtime-inputs` 采用并验证 rollout。
重跑复用同一安装标识和输入；创建请求失去响应时，下一次回读实际状态再决定，不强制重建。
支持迁移前准备其他显式列出的运行时 Secret，但不会从 configuration 模块中执行代码
或猜测缺失凭证。分享 receipt 只包含数量及集群/namespace 哈希，不包含文件内容、路径或名称。

已有环境的 `preflight.sh` 只读检查依赖，不会在连接失败时创建 namespace。

### 配置模块与模型目录

`capture-inputs` 保存配置字节，`bootstrap-inputs` 校验文件/挂载/归属；两者都不会执行或
升级自有配置模块。更换 API/Worker 镜像后，须按对应 source 的
[API 配置契约](../platform-api/README.md)和 [Worker 配置契约](../platform-worker/README.md)
核对所需导出，不能从旧输入包、镜像发布成功或 Pod Ready 推断业务能力已接通。

需要平台会话模型选择时，API 可以使用显式 `modelSelection` reader，或配置 `modelDirectory`
由正式装配创建 reader；两种来源不能同时提供。`savedKeyCandidates` 读取已保存 Agent 默认
Key 的候选 metadata，与会话模型目录是不同入口，配置前者不会自动启用后者。
只有实际 Worker 已在同一受认证内部服务提供两个入口时，才可以在私有配置中复用同一
`{ baseUrl, serviceToken }` 输入；否则使用各自声明的服务配置，不能猜测端口或复制外部凭证。
同时核对 Worker 的实际监听配置、Service 和 NetworkPolicy，不将内部服务暴露给浏览器或 Agent。

该能力还依赖当前 Runtime Manifest、已验证部署和原生能力，reader 配置本身不保证可用。
部署后用真实授权主体回读目标 Agent 的能力与模型选项，再完成实际会话任务；直接 Runtime
模型请求或四模板 preflight 成功不能代替 API 能力投影。输入变更须进入新的私有 capsule，
并按现有归属/漂移及 rollout 规则执行，不能只修现场 Secret 或覆盖旧运行证据。

## 新环境的 API 凭证

### 创建 Agent 前的 Session 容量检查

`provision`（含 `all`）同时读取 `ACK_WORKLOAD_CAPACITY_FILE`。标准模板和
`platform-adapter` 自定义 Agent 的每个最终镜像都必须有唯一容量记录，绑定当前
`resourceProfileRef`、CPU/内存 requests/limits 与真实测量收据的 SHA-256。
`self-managed` 入口通过自己的业务探针验收，不使用 Platform Session 容量。

私有检查文件示例：

```json
{
  "schemaVersion": 1,
  "sourceSha": "0123456789abcdef0123456789abcdef01234567",
  "resourceProfileRef": "small",
  "resources": {
    "requests": { "cpu": "100m", "memory": "128Mi" },
    "limits": { "cpu": "1", "memory": "2Gi" }
  },
  "profilesFile": "/private/ack/execution-capacity-profiles.json",
  "workerSecretRef": { "name": "worker-configuration", "key": "execution-capacity-profiles.json" },
  "evidence": [
    {
      "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "file": "/private/ack/runtime-measurement.json"
    }
  ]
}
```

`resources` 必须与 Worker policy 一致，`profilesFile` 必须是 bootstrap 交付给 Worker 的同一
文件。工具在创建 Agent 前核对当前 Worker Pod 的实际挂载及装配输出，再比较本地文件与集群 Secret 字节；缺失、重复、资源不匹配、
全零证据哈希、收据字节变化或 Secret 漂移均失败。当前检查只支持单执行测量收据，
同时校验镜像、完整 CPU/内存资源、真实模型事实、完成状态、回复匹配和上限 1。
标准模板 preflight 自动生成 `runtime-capacity.receipt.json`；容量 profile 的证据哈希
指向该文件。自定义 ACP 可使用 `isolated-custom-runtime-capacity` 收据。
纯 Pod-ready、任意文件、缺少模型事实或把容量扩大到测量上限以上都不能通过。
更新配置后须等待 Worker rollout；已有 Agent 通过正式 lifecycle 重启重新生成 verified
capacity，禁止手工写数据库补齐。

在同一次 `all` 中新测量 custom 容量时，capacity 输入另声明 `candidateProfilesFile`，并把该
JSON 放入 capsule 的 `inputs`。它以 `{"schemaVersion":1,"profiles":[]}` 初始化，独立于
bootstrap 的 `profilesFile`。custom producer 只写候选文件；`runtime-inputs` 保留已发布的批准，
合并通过证据校验的新 profile 后，按原 Secret UID/resourceVersion 和字节基线发布，并同步两份
本地 profiles。候选不得改变已有批准或覆盖其他 Secret 键。已有测量输入可保留原单文件形式。
custom job 的 OCI manifest/config 与测量收据须保留原始字节，通过包内文件引用读取，不能列入
会重新序列化 JSON 的 `inputs`；只有需要解析路径的 JSON 模板进入该列表。

### 模板预检的镜像缓存

启用严格缓存准入时，预检核对现用策略及已渲染的目标策略。每份策略的无序镜像组只可绑定一个供应方缓存 ID，
缓存必须归目标安装或发布缓存控制器所有、处于 Ready、未在删除且剩余有效期超过 5 分钟。每个预检镜像须在目标策略中有单镜像组。
未启用严格准入且没有相应策略时，预检跳过缓存清单读取，Pod 启动回执保留实际命中或冷拉取结果。

### 保留标准镜像的容量测量

仍有运行需求的标准 Agent 可能继续绑定旧模板 digest。Worker 资源策略变化后，它的完整容量
key 是“该 digest + 当前 `resourceProfileRef` + 当前完整资源摘要”。旧策略 profile 不能改名、
重算 hash 或复制给新 key；零匹配时 Worker 不携带 `executionCapacity`，Session 停在
`capacity_mismatch`。

为该 digest 单独运行一次 `template-model-preflight.mjs`。job 沿用同一模板已获准的 driver、
protocol、模型、配置和完整资源、executor、存储、出口、placement 字段，只把
`imageReference`/`imageDigest` 换成该 digest；`operatorApprovalRef`、私有 `outputDirectory`
必须是新的，`sourceCommit` 与 `validationContext` 绑定本次发布 source 和目标。已部署 Codex SDK
与保留 Native Codex 并存的 ACS 部署，使用
`node --experimental-strip-types deploy/ack/template-model-preflight.mjs <job> --retained-native-eci`。
Job 使用原 ECI 配置。工具先核对已就绪 API 和 Worker 启动时采用的配置，再核对模板 digest、
完整资源、PVC 大小及存储类。配置须来自按内容命名的不可变 Secret，或使用只读 `subPath`
固定单文件并核对已采用的配置摘要。可变 Secret 的整目录挂载无法证明启动时使用的字节，
该命令会拒绝。发布前的测量继续由受保护的候选 API/Worker 配置派生证据，并先于正式部署。

在 `ACK_WORKLOAD_CAPACITY_FILE` 中声明该次输出：

```json
{
  "retainedTemplateMeasurements": [
    {
      "templateId": "codex",
      "imageDigest": "sha256:<retained digest>",
      "measurementDirectory": "/private/ack/retained-codex"
    }
  ]
}
```

`runtime-inputs` 读取目录中的 `runtime-capacity.receipt.json`、同次
`template-model-validation.receipt.json` 和 `owned-resource-identities.json`，要求 templateId、
sourceCommit、imageDigest、完成时间、模型操作数和实际目标一致，且台账属于该模板这一次运行、
五类临时对象都已按 UID 删除或确认不存在；再按模板容量的同一规则生成或复核 profile，并把收据加入 `evidence`。
当前四模板 digest、重复项、旧或漂移的 hash、缺少 executor/init 布局、清理未确认、缺证据、
多匹配以及已有批准的证据变化，都在写入前失败；已有批准不会被新测量替换。部署后的
mounted-capacity gate 同样复核这些 digest。

旧版 `template-model-preflight.mjs` 写出的台账没有 `templateId` 字段。只有字段集合与该旧格式完全
一致、五个对象都使用该模板派生的 `ack-preflight-<templateId>-<owner 前 8 位>` 名称，且同目录
`pod-startup.receipt.json` 记录相同 templateId、sourceCommit、imageDigest 和台账 Pod UID 的
SHA-256，`runtime-capacity.receipt.json` 的 ServiceAccount、NetworkPolicy、PVC UID 摘要也与
台账一致时，才把它视为该模板这一次运行的台账。显式写出其他值或 `null` 的 `templateId`、多余
字段、Codex executor 的 `sandbox-preflight-` 名称以及任一摘要不符仍然拒绝；不要给旧台账补字段。

该步骤只登记容量，不升级或切换 Agent 镜像。已有 Agent 仍须经正式 lifecycle 重新生成
verified capacity；真实业务、原生文件和恢复验收另行完成。

读取已选预检存档时，旧 profile 文件缺少 SDK 测量字段表示没有该类记录。相同安装下，已有唯一匹配完整容量 key
的 profile 且其证据仍通过容量校验时，调度器跳过该目标。受保护的 SDK 路径还须按已绑台账和原始证据判断复用。
缺少合格证据的目标进入待测列表，实际测量仍由获准的执行器发起。留存回执按输入顺序记录每个目标的结果，
失败结果保留固定码，已测结果保留证据摘要。

保留镜像预检按待测项顺序分派，结果沿用输入顺序。有 `preflightLocalPort` 契约的 runner 默认并发 2，
环境配置可通过 `retainedConcurrency` 指定 1 至 4。旧 runner 自选本地端口，始终串行。
临时对象清理失败后停止分派，等在途任务结束并取得各自结果。调度模块以端口契约和并发数为输入。

### 预览预检尝试诊断

预览调用方显式传入私有命令日志。标准输出和标准错误都必须指向当前用户拥有的同一份 0600 普通文件，
且文件只有一个硬链接。诊断通过已打开的文件描述符写入，并在写结束记录前重新核对文件身份和权限。

命令日志中的 `template-preflight-attempt` 每次记录模板、尝试号和 `started`。观察到子进程退出后再写
`passed`、`failed` 或 `interrupted` 与毫秒耗时。结束记录只从私有输出末尾 64 KiB 提取预定义阶段、
检查点、运行状态、模型操作耗时、HTTP 状态码和固定错误码。原始子进程输出保留在私有文件。
生产沿用既有尝试输出。

### 不可变配置 Secret 的后继计划

`runtime-inputs` 的 `plan`/`apply` 只原地更新可变配置 Secret，遇到 `immutable: true` 的挂载
Secret 会以 `RUNTIME_INPUT_SECRET_OWNER_INVALID` 停止。挂载对象已是不可变 Secret 时，使用
`successor-plan`，并以 `ACK_RUNTIME_INPUT_SUCCESSOR_FILE` 指定仓库外、尚不存在的私有输出：

```bash
ACK_RUNTIME_INPUT_SUCCESSOR_FILE=/private/ack/attempt/successor.private.json \
  node deploy/ack/runtime-inputs.ts successor-plan \
  "$ACK_BOOTSTRAP_INPUTS_FILE" "$ACK_TEMPLATE_VALIDATIONS_FILE" \
  "$ACK_WORKLOAD_CAPACITY_FILE" "$ACK_AGENT_REQUESTS_FILE" rendered.yaml
```

它执行与 `apply` 相同的模板采用、容量和 owner/UID/namespace 校验，并复用冻结的采用记录，
但不写 Secret、不改 Deployment、不提升本地文件。输出列出每个挂载 Secret 的名称、UID、
resourceVersion、消费组件、变化键、Deployment revision 和完整最终数据。发布器据此
创建新的不可变 Secret，通过 Helm 改绑并回读挂载字节；原 Secret 保持不变。

原模板候选过期后，`successor-plan` 仍复用已采用记录的前提是：每个挂载 Secret 中的记录都与候选、
preflight 字节及采用来源完全匹配，挂载数据与本地输入相同，Deployment 也已按当前数据完成 rollout。
除只提高总预算的下一 reserve revision 外，它还接受为保留镜像追加新测量的容量 profile：已发布
profile 文档的原有字节不变，只在列表末尾加入该镜像在当前完整 key 下的 profile；capacity 输入只在
`evidence` 末尾加入对应测量收据；其他暂存文件（含登录身份和 reserve）全部不变。当前模板镜像缺少
批准、合并 candidate profile、source 或其他字段漂移时仍要求新的候选；in-place `plan`/`apply`
不使用这两类例外。

### 隔离 custom 容量测量

该入口只测量 `platform-adapter` / ACP 的 `linux/amd64` child image；`self-managed` 不适用。
实际执行仍由现有 ACK owner 持有获准窗口、应用验证身份和私有输入。工具 checkout 与
`sourceWorktree` 必须属于同一仓库且保持干净，后者的 `HEAD` 必须等于被测应用的
`sourceCommit`。工具 revision、文件哈希和应用 source 分别记录，不能将旧镜像或收据重标为
当前源码。工具从该 checkout 的 client、Grant signer、contracts 和 platform-core 源文件装配
测量代码，并记录 bundle 哈希；不能依赖另一份 checkout 或旧构建目录的产物。

私有 job 使用 `schemaVersion: 1`、`scope: "isolated-custom-runtime-capacity"`，完整字段以
[`custom-capacity-inputs.mts`](./custom-capacity-inputs.mts) 为准：

| 字段 | 输入约束 |
| --- | --- |
| `sourceCommit`、`sourceWorktree` | 被测应用的 40 位 commit 与对应源码 checkout 的绝对路径 |
| `imageReference`、`imageDigest`、`parentImageReference`、`platform` | 获准 child 和 parent 的完整 `repository@sha256:…` 引用；`imageDigest` 为 child digest；平台固定为 `linux/amd64` |
| `childManifestFile`、`imageConfigFile`、`parentManifestFile` | 从获准 registry 按 digest 导出的原始 child manifest、child config 和 parent manifest 文件，不能重新序列化 |
| `recipeFile`、`recipeSha256` | 获准构建 recipe 的文件与完整字节 SHA-256 |
| `runtimeModuleSha256`、`modelConfigurationSha256`、`modelConfigurationPath` | 镜像内 Runtime 模块与模型配置的预期 SHA-256；配置路径位于容器 `/opt/custom-agent/` 下 |
| `customEnvironmentFile` | 私有 JSON 对象，只允许 `CUSTOM_*` 字符串键值，不允许覆盖 Runtime 身份或 Grant 配置 |
| `kubeconfig`、`namespace`、`imagePullSecret` | 获准集群输入与 namespace；可选 `imagePullSecret` 仅引用既有 Secret 名称 |
| `outputDirectory`、`operatorApprovalRef` | 本次尝试独立的私有输出目录与审批引用 |
| `resourceProfileRef`、`resources` | 与 Worker policy 相同；当前 requests 固定为 CPU `100m`、内存 `128Mi`，limits 为 CPU `1`、内存 `2Gi` |
| `modelOptionId`、`reasoningLevel`、`runtimeConfigVersion`、`expectedModelId` | 获准模型选项、推理级别、配置版本和真实模型 ID，必须与容器配置及完成事件一致 |
| `timeoutSeconds`、`placement` | 总测量期限为 60–1800 秒；显式提供 `nodeSelector` 与 `tolerations`，selector 必须含 `kubernetes.io/arch: amd64` |

主机输入文件使用绝对路径，保存在仓库外的 `0700` 目录中，文件由执行用户拥有并保持 `0600`；
不要使用符号链接。输出目录同样为仓库外 `0700` 目录，每次尝试使用新目录，不能覆盖已有
`measurement/`。源码 checkout 与镜像内 `modelConfigurationPath` 不属于私有文件输入。
OCI 文件校验使用原始字节 digest、config 的 `linux/amd64` 架构与 source label、ACP Runtime
Manifest、非 root 用户和 parent layer 前缀；mutable tag 或只填写 digest 字符串不能通过。
这些内容校验不能代替 owner 对镜像来源与执行窗口的批准。

准备依赖并由 owner 进入获准执行窗口后，可直接测量：

```bash
node --experimental-strip-types deploy/ack/custom-model-preflight.mts /private/ack/custom-capacity-job.json
```

命令为本次测量生成临时 Grant 签名密钥和 Runtime service token，
不接收标准模板 Relay Key。它复用 custom HTTP V3 client、Worker Runtime Grant V2 signer 和
共享 schemas，以独立 application principal 执行错误 token、跨绑定拒绝检查及一条要求回复
`READY` 的合成任务，不使用 V4 `keyBinding` 或 `executionSource`。事件读取沿用正式
`/v3/events/stream`，校验同一 execution、operation、attempt 和模型身份；同时回读容器内
Runtime/配置字节、通过内部服务认证获取的 RuntimeHost 实例标识与生效模型配置摘要、Pod UID、source label、
`status.containerStatuses[].imageID`、节点架构和实际 requests/limits。

所有测量操作共享总 deadline；SIGINT/SIGTERM 进入独立的有界清理。删除前重新验证
owner/source/scope，以 UID 和 resourceVersion 作为删除前置条件，等待本次 Pod/Secret 消失；
归属漂移时保留资源并失败。成功清理后才原子写入 `measurement/runtime-capacity.receipt.json`
和 `measurement/capacity-profile.json`，文件均为 `0600`。收据只签
`maximumConcurrentExecutions=1`，保留真实模型完成事实、回复摘要及工具/应用来源，业务验收
标志仍为 `false`。测量开始后的失败保留 `failure.json` 和已有 checkpoint；输入校验失败可能
只有白名单错误码。失败、unknown、超时、清理失败或中断均不能登记为成功，也不能重放旧
checkpoint；恢复前核对残留资源，再用独立目录开始新尝试。

正式接线使用以下阶段，未测量时执行一次 producer，已有本次完整成功结果时只登记：

```bash
export ACK_SOURCE_SHA=0123456789abcdef0123456789abcdef01234567
export ACK_KUBECONFIG=/private/ack/kubeconfig
export ACK_CUSTOM_CAPACITY_JOB_FILE=/private/ack/custom-capacity-job.json
deploy/ack/redeploy.sh custom-preflight
```

单独执行 `custom-preflight` 时，从工具 checkout 运行，`ACK_SOURCE_SHA` 指定获准被测应用的
commit，job 的 `sourceWorktree` 指向同仓库中固定该 commit 的干净 worktree；两者 revision
可以不同。该阶段不要求 Platform/RuntimeHost 发布 manifest，但仍要求已声明的 namespace、
capacity 和 Agent 请求文件，以及 producer 的工具/应用来源验证。`all` 与 capsule 继续遵守
原部署 source 契约：运行 checkout、`ACK_SOURCE_SHA` / `capsule.sourceSha` 必须一致。

该阶段校验 job 与当前 source、namespace、kubeconfig、Agent 请求、resource policy 和成功
收据的绑定，复用原 `validateCapacityBindings` 验证，再把该 digest 的唯一 profile 合入
`ACK_WORKLOAD_CAPACITY_FILE.profilesFile`，把原 receipt 文件路径加入 `evidence`。它保留其他
镜像记录，也不替换已合法登记的同 digest 收据；重复相同输入直接复用。profile 的
`conformanceEvidenceHash` 是 receipt **完整原始字节**的 SHA-256，包含末尾换行；不要重排
JSON、包装为其他对象或重算对象 hash。job 原始字节哈希保留审计；复用按排除本地文件路径的
批准字段哈希核对，允许 capsule 重新 materialize。source、镜像、配置哈希、资源或审批字段
变化后不能复用旧结果。私有环境与 kubeconfig 另按原始字节哈希核对；只移动路径、保留字节
可以复用，修改内容或旧收据缺少这两个哈希均拒绝，不能自动补填旧测量。

登记只写本地私有文件，以独占锁和逐文件字节比较防止并发覆盖。先写 profile，再登记 evidence；
中断后没有完整 evidence 的输入仍不能通过原 gate。保留本次成功测量后重跑只恢复登记，
不重新请求模型；失败或只有 checkpoint 的 `measurement/` 必须先由 owner 核对残留资源。
异常退出留下登记锁时，也须确认没有活动登记进程并核对私有文件后再移除锁。

capsule 的 `inputs` 需声明 job、capacity 索引和 profiles JSON，`directories` 声明本次输出
目录；环境增加 `ACK_CUSTOM_CAPACITY_JOB_FILE`。OCI manifests/config、recipe 和私有环境文件
保留原始字节，不加入会重新序列化的 `inputs`。`custom-preflight`、`runtime-inputs` 和 `all`
成功后均回写已声明的 profiles；receipt 保留在私有输出目录，路径恢复为 capsule 引用。

随后使用既有 `runtime-inputs` 发布 Worker capacity 配置，再执行 `provision`。只有该消费者
负责配置 Secret 与实际挂载验证；`evidence=[]`、缺失 profile、字节变化或容量扩大仍拒绝创建
Agent。真实测量、消费者验证及业务验收必须分别留证，文档和自动化测试通过均不表示真实 ACK
验收完成。

### 签发个人 API credential

Fresh 数据库可以先设置 `ACK_LOGIN_BOOTSTRAP_FILE` 并运行 `bootstrap-login`。`all` 在模型
preflight 后、`runtime-inputs` 前执行此步骤。操作人先为各主体独立完成目标平台的 OIDC 登录，
为每个主体提供私有 Playwright storageState 输入文件 `oidcStorageStateFile`。工具仅向目标主机
携带一个匹配的 `__Host-platform-session` Cookie。每次读取均建立独立的请求上下文，
通过 `GET /api/v1/session` 两次确认身份一致且各主体不同，写出单 Cookie 的 storageState、
身份候选和蓝图。HTTPS 使用系统信任或 `NODE_EXTRA_CA_CERTS`，禁止跟随重定向。
兼容回执字段 `loginVerified` 表示声明主体的已登录会话通过服务端回读。真实的新登录，
含重定向和 OIDC 回调，另由浏览器旅程验证。

```json
{
  "schemaVersion": 1,
  "origin": "https://ack.example.test",
  "identityFile": "/private/ack/login/identities.candidate.json",
  "identitySecretRef": {
    "name": "agent-infra-api-configuration",
    "key": "deployment-identities.json"
  },
  "subjects": [
    {
      "name": "owner",
      "oidcStorageStateFile": "/private/ack/login/owner-oidc-input.json",
      "storageStateFile": "/private/ack/login/owner-state.json"
    },
    {
      "name": "other",
      "oidcStorageStateFile": "/private/ack/login/other-oidc-input.json",
      "storageStateFile": "/private/ack/login/other-state.json"
    }
  ],
  "blueprints": ["/private/ack/blueprints/codex.json"]
}
```

输入文件和输出目录必须在 Git 仓库外，分别使用 `0600` 与 `0700` 权限。`origin` 必须等于
`ACK_PUBLIC_ORIGIN`。输入与输出路径须彼此独立。为完整验收，`blueprints` 应列出四模板和每个 custom platform-adapter
的蓝图；每份蓝图的 owner/other `stateFile` 必须对应本次声明的两个不同主体。
只替换它们的 `userId`，其余对话计划保持原样。

身份候选包含 `schemaVersion/sourceSha/origin/createdAt/subjects`，其中
`subjects.<name>.userId` 来自服务端 session。`runtime-inputs` 在发布前用私有 Cookie 再核对
当前 session，只把候选写入已声明的 API Secret `deployment-identities.json` 键并等待 API
加载。bootstrap 文件清单须事先声明这个键，其初始文件可以是 `{"subjects":{}}`。
部署自有 `configuration.mjs` 必须明确读取此文件，并仅把原本批准的主体名称映射到现有
`allowedPrincipals` 和 custom admission 规则；脚本不生成角色、授权列表或修改数据库。
身份候选十分钟后失效，需重新回读有效会话生成候选。

```bash
deploy/ack/redeploy.sh bootstrap-login
```

登录输出采用私有提交门禁：所有主体验证完成后，先在私有 generation 目录写完整恢复记录，
再独占创建 `identityFile.promotion` 符号链接门禁，逐项发布身份、浏览器状态和蓝图。
提交标记也在完整写入后原子发布；初始化中断不会发布空日志或不完整提交标记。门禁存在期间，会话导入和 `verifiedLoginCandidate` 均拒绝。
失败时只回滚本次仍可核实的输出；并发写入保留，无法恢复时门禁及私有备份继续保留，不能发布混合材料。
原始文件缺失会恢复为缺失。恢复记录/备份含敏感浏览器状态，只能留在原私有目录，禁止提交或打印。

进程退出后可显式恢复同一配置的声明输出，再重新执行登录；恢复拒绝仍存活的本机 writer、不同主机、
声明输出变化和不可信恢复记录，不通过删除门禁绕过检查：

```bash
node --experimental-strip-types deploy/ack/bootstrap-login.ts recover "$ACK_LOGIN_BOOTSTRAP_FILE"
```

该命令不发起登录、部署或授权，只按已保存 generation 恢复；并发冲突未解决时保持失败。
恢复先原子转移完整日志到含恢复进程 PID 的唯一 claim，只有取得 claim 的进程可回滚或退役门禁。
恢复进程中断后，下一进程只接管已退出进程的完整 claim；存活或被复用 PID、多份日志和未知路径均保守拒绝。
新日志名称和私有目录均绑定 generation，旧格式只读取已有完整日志。旧的空门禁、损坏日志或非声明私有目录的链接仍保守拒绝。
初始化或清理中断可能留下私有 `.prepared` 目录或 `.retired` 门禁；它们不是恢复权限，
不会被新运行扫描或用于覆盖输出。上述恢复覆盖进程中断，不承诺机器掉电后的文件系统持久性。

数据库、迁移和 Platform 就绪后，部署拥有者必须先通过浏览器 OIDC 登录生成一个新的
Playwright `storageState`。工具从已登录的目标平台会话读取当前身份。将下列私有请求文件
放在仓库外，storageState 和输出 credential 文件都必须是当前用户拥有、权限 `0600` 的普通文件：

```json
{
  "schemaVersion": 1,
  "origin": "https://ack.example.test",
  "storageStateFile": "/private/ack/login/owner-state.json",
  "personalRelayKeyFile": "/private/ack/credentials/owner-relay.key",
  "outputFile": "/private/ack/credentials/owner-create.token",
  "scopes": ["agent:create", "agent:read", "agent:use", "agent:manage"],
  "expiresAt": null,
  "idempotencyKey": "fresh-install-owner-credential-v1"
}
```

`personalRelayKeyFile` 可选；全新数据库中的标准模板 Web 验收必须声明它，复用已授权的个人
Relay Key 文件。Agent 默认 Relay Key 用于模板配置等路径，不能代替登录用户自己的 Web 执行 Key。
工具先读取同一登录主体的 `/api/v2/me/relay-key`；未设置时以 `expectedVersion=null` 写入并
回读 keyVersion，已设置时只保留并回读，不覆盖已有 Key，也不宣称其字节与输入相同。
冲突、非法状态或失败回读会停止后续 credential 签发。receipt 仅记录 installed/retained 和版本，
不含个人 Key、Cookie 或用户 ID。最终模型回合仍须验证实际执行成功。

运行 `bootstrap-credential` 随后 POST `/api/v2/me/api-credentials`，把一次性返回的
`papi_...` 材料原子写入 `outputFile`，receipt 只包含状态和 SHA-256。相同 key 重试时，
服务器返回 null 材料；只有本地已存在且权限正确的 credential 文件才允许继续。文件随后
作为 Agent 请求清单的 `credentialFile`，不会复制到 values、Secret、日志或浏览器 evidence。
此阶段只验证 credential 签发，不验证 Agent、模型或 Connection 业务成功。

```bash
deploy/ack/redeploy.sh bootstrap-credential
```

## 数据库与迁移顺序

全新环境在 private values 中显式设置：

```yaml
postgres:
  enabled: true
  adminUser: bootstrap_admin
  initialDatabase: postgres
  adminSecret: database-administrator
  initializationSecret: database-initialization
  bootstrapInstallationId: 11111111-1111-1111-1111-111111111111
migrations:
  enabled: true
```

管理员 Secret 的 `password` 来自私有文件；它不能复用 Platform 的数据库账号。
在私有供应清单设置 `initializeDatabase: true`，且 `installationId` 必须与 values 一致。
工具从渲染后的 Platform、目录迁移和目录运行 Secret 引用读取三条 URL，要求三个不同账号、
两个不同业务数据库及同一目标 PostgreSQL Service；目录迁移账号和目录运行账号连接同一
目录数据库，管理员与三个账号各自独立。数据库密码要求 16–256 个可打印 ASCII 字符。

工具自动生成 `initializationSecret`，无需在 objects 中手工供应 SQL。
初始化 SQL 使用 [PostgreSQL SCRAM verifier 格式](https://www.postgresql.org/docs/16/catalog-pg-authid.html)，
不含明文密码；SQL 与 verifier 仍属于私有材料，不能进入分享 receipt。
SQL 只在空 PGDATA 首次启动时执行，创建受限业务账号和数据库，撤销公共数据库连接和建表
权限。目录运行账号的具体表权限仍由现有目录 migration 授予。

```bash
deploy/ack/redeploy.sh bootstrap-inputs
deploy/ack/redeploy.sh bootstrap-database
deploy/ack/redeploy.sh deploy
```

配置了 `ACK_BOOTSTRAP_INPUTS_FILE` 的 `all` 会按上述顺序运行。
数据库阶段使用同一个 Helm release 的 `bootstrap.databaseOnly=true`，此时只部署数据库
及其配额，不运行 migration，也不启动 Platform。等待 TCP readiness 后，核对 namespace、
PVC、Pod ownership、镜像、账号 verifier/权限和数据库归属，再允许正常 `deploy` 显式切回
`databaseOnly=false`，执行迁移并启动平台。已有完整 Platform release 不会被降回数据库阶段；
遇到外部 PVC、账号漂移或验证失败会停止，不覆盖或清空数据。

本机隔离 PostgreSQL 17 的生成密码认证、跨数据库拒绝和运行账号权限负例，只证明相应
受控行为。目标 ACK 的数据库、fresh 登录/API credential 与完整业务矩阵分别记录，数据库
阶段成功不能代替后续业务验收，也不能代替数据备份恢复验证。

## 清理与恢复门禁

`clean` 保持拒绝执行；`destroy` 只在明确的双重确认下删除完整 ACK namespace。
它绑定精确集群与 namespace UID、namespace ownership labels 和当前清理计划，并要求
`ACK_CLEAN_CONFIRM=DELETE_ACK_ENV` 与 `ACK_CLEAN_ALLOW_FOREIGN=DELETE_ALL_ACK_NAMESPACE`。
该模式删除 namespace 内所有资源以及精确名称的 Session ECI admission 对象，完成后读回
namespace 已不存在；不会输出资源名称、UID、Secret 或数据库内容。执行前应保留外部备份
或确认数据可丢弃。

现在可以先生成只读清理计划：

```bash
deploy/ack/redeploy.sh cleanup-plan
```

`ACK_CLEANUP_PLAN_FILE` 只包含 namespace UID、cluster UID、installationId、release 和
ownership 预期；输出 receipt 对资源名称、UID 和节点只保存哈希。计划会读取 namespace 内
的 Deployment、StatefulSet、Pod、Job、Service、Secret、ConfigMap、PVC、Ingress、RBAC、
NetworkPolicy、Quota，以及 Session ECI 的 cluster-scoped admission 对象。任何外来资源、
UID 漂移或 ownership 缺失都会使 `deletionReady=false`。该命令不删除资源、不暂停业务、不
备份数据库。确认数据可丢弃后，使用同一份 `ACK_CLEANUP_PLAN_FILE` 执行：

```bash
ACK_CLEAN_CONFIRM=DELETE_ACK_ENV \
ACK_CLEAN_ALLOW_FOREIGN=DELETE_ALL_ACK_NAMESPACE \
deploy/ack/redeploy.sh destroy
```

## 从 session 记录沉淀的成功与失败

原 session 分别记录了早期 Codex 隔离启动失败，以及后续四个标准模板的真实回复及完成终态；
自定义 ACP 的对话与自有多服务入口也分别留下成功证据。仍有历史自定义 Agent 创建失败，
不能把已成功的目标扩写成所有记录都成功。
Platform Ready、单次回复与多轮通过分别记录。后续其他 session 的 ACP 或多服务结果
不得回填成此 session 的成功证据；这些记录也不是当前部署状态。

失败路径及脚本中的对应门禁：

- main 在发布期间多次前进，导致“最新镜像”与部署/运行时绑定混用。脚本要求 `ACK_SOURCE_SHA == HEAD`，并把每次镜像和 Helm 回读放入同一 receipt。
- Pod Ready、healthz、受控回显和旧会话不能证明业务成功。脚本强制四个新浏览器旅程，要求真实 SSE、落库终态、刷新回读和第二主体拒绝。
- Pi 曾出现首轮成功、下一轮只返回一个字符、再失败。当前入口要求同一会话至少三轮，各轮验证独立 Execution 与期望回复；受控 Chromium 覆盖第二轮截断失败，真实结果按当前运行逐轮记录。
- 标准 Codex Native 缺少 Worker 签名边界时拒绝启动。按 [Runtime 预检](./RUNTIME-PREFLIGHT.md) 核对同一标准 Workload 的装配、签名 readiness 和真实模型回合；原 namespace 失败与其他模板的证据分别记录。
- Fresh 数据库会生成新的 canonical Platform user ID。`allowedPrincipals`、API subject 映射和 custom admission 不能写死历史 UUID；`bootstrap-login` 读取当前 session，`runtime-inputs` 发布已声明的身份候选并滚动 API/Worker，随后签发新 credential。
- 标准 Workload 的 Codex boundary 输入由 Worker 在运行时根据当前 Agent ID 生成；私有 values 只打开部署策略开关。任何手工给 Agent Pod 加 `AGENT_INFRA_*` boundary 输入、复用旧 UID 或直接改 StatefulSet 都会破坏 ownership/attestation 验证。
- 运行时绑定曾指向旧 Digest，旧 Sandbox 进入 `RUNTIME_CONFIGURATION_INVALID`。浏览器结果要与当前 Agent、Session Pod UID、imageID、配置来源及 Execution model facts 联合验证，不能只读页面 receipt 排除旧 Sandbox。
- malformed execution-capacity profile、重复 `templateModelBindings` 和配额耗尽曾阻断全局 workload reconciliation。部署前应从 Worker configuration 中删除坏 profile、确保每个标准模板只有一个当前绑定，并核对 `ResourceQuota hard/used`；现场排查应只读取配额数值与有界故障码；不要导出完整事件消息。
- ACK registry 对不完整 OCI config 返回 `409`，镜像 mirror tag 写入返回 `405`；发布阶段使用受支持的 GHCR/workflow 路径和完整 Digest，不能把临时 Tag 写入 values。
- 真实 ECI image pull 可能在短窗口停留 `ContainerCreating`。这只能记为冷启动/镜像交付证据，不能直接判定模型失败；必须等待同一执行的完成事件或明确失败。
- 四模板 Agent 全部 ready 后，真实会话仍可能返回 `AGENT_STARTING`：更换模板 digest 却漏更新 capacity profiles 时，verified capacity 为空，Session 记录 `capacity_mismatch`。创建前使用上述容量检查，创建后仍要求新 Session 的真实回复和持久化终态。
- 自定义镜像未设置 Driver 默认值时，Agent Workload 的 `acp` 注入不能覆盖到 Session。Session 装配必须同样注入服务端选择的 Driver，同时保留镜像/Owner 管理的模型配置与会话专属 Secret。
- 浏览器写请求的直接 HTTP 探针必须携带目标 Origin。GET session 成功而 POST 返回 401 时先核对协议边界，不应先认定密码错误或重启丢 Cookie。
- CI run 的 `updatedAt` 不是执行心跳。应读取 job 的当前 step 与终态；长测试仍在运行时继续等待，不因顶层时间戳未变就取消重跑。

部署拥有者仍需提供已授权账号、模型 Key、集群访问和批准的镜像/身份策略。工作流使用这些
输入回读已登录会话并初始化新安装，不创建企业账号、改变审批规则或绕过内核隔离。可移植输入包
只解决路径与装配，迁移到新集群后仍须执行该集群的完整验收。

## 各环节性能回读

功能通过后仍需分别记录 CI/镜像发布、初始化与迁移、Pod 创建到 Ready、模型预检、Agent
创建、登录与 API 读取、首轮和后续轮的受理/首文本/完成，以及自有入口的实际交互耗时。
记录当前源码、镜像、采样窗口、样本数和冷/暖缓存是否已知，原始账号、地址、ID 和正文不进入
分享结果。CPU/内存样本要同时保留配置请求值与限制；低负载采样不代表峰值、CPU 限流或并发容量。

浏览器旅程已有 `browserClickToAcceptedMs`、`browserClickToFirstTextMs` 和
`browserClickToCompletedMs`。它们是客户端观察的总时间，不能通过相减推定真实排队、Session
准备或模型执行耗时。

同一页面时钟下另有分段。首轮记录点击到 Conversation 创建响应
（`browserClickToConversationCreatedMs`），以及创建响应到页面发出消息
（`browserConversationCreatedToMessageSentMs`）；后者是页面观察到的 Session 准备等待，
包含页面 500 毫秒的轮询粒度。每轮记录消息发出到 202（`browserMessageSentToAcceptedMs`）、
202 到观察到模型开始（`browserAcceptedToModelStartObservedMs`）和模型开始到首文本
（`browserModelStartObservedToFirstTextMs`）。分段都包含网络与 SSE 投递，不等于服务端排队、
Session 准备或供应商首 token 耗时，也不能与服务端或 Runtime 时间戳相减；缺失、重复或顺序
不合法时为 `null`。`modelDurationMs` 汇总当前 Execution 持久模型事实中已观察尝试的
`durationMs`，`modelDurationAttempts` 给出已观察尝试数和带耗时的尝试数，没有耗时时为
`null`。`queueDurationMs` 与 `sessionPreparationMs` 的服务端事实尚未暴露，原 `null` 保持未知并进入
后续性能 Issue。

[Core Web Vitals](https://web.dev/articles/vitals) 的 LCP 2.5 秒、INP 200 毫秒、CLS 0.1
目标针对按移动端/桌面分组的真实用户第 75 百分位；不能套作 API 或模型响应阈值，也不能由
少量自动化页面样本代签。服务延迟目标应按用户需求、负载与测量窗口制定，参见
[SRE 的 SLI/SLO 定义](https://sre.google/sre-book/service-level-objectives/)。
当前缺少可比负载、内部阶段归因或合理阈值的项目由 #3692 跟踪，不用增加等待预算冒充性能优化。

性能报告分别写数据、已试方案和下一步方案，参见[reserve 观察](./ACK-REDEPLOY-LESSONS.md#reserve-性能观察与后续方案)。
每组保留样本数、分位数方法与冷暖条件；多条件变化只作观察对比。`runtime.submit` 不能直接
命名为 native init 或 Provider TTFT，嵌套 prepare/route/host-read/persist 不能相加。
Driver duration 与 PostgreSQL、Worker、浏览器时钟分别记录；缺少独立计时仍标未知。
报告完成不等于 ≤3 秒、生产 p95 或两次干净重建通过，也不代签 #3779 的隔离、耗尽和清理。

### 原 SIG Core 隔离安装维护

发布 Worker 从受保护的 `main` 手动运行 `Maintain isolated ACK Codex trial`。各命令共用
`maintain-ack-4405` 队列，固定 ACK namespace `ack-community-m1-4405` 和 Helm release
`ack4519-d215`。本入口绑定原 namespace UID、`kube-system` UID 和 namespace 的
`agent-infra.agora.io/bootstrap-id`，可用 `status` 读取脱敏回执。

`repair-runtime-host` 将原受保护供给内已核实的 RuntimeHost overlay 应用到具名 Worker
Deployment 的 digest 环境值。执行器核对已部署 Helm revision、release 指纹、旧 digest、
正式 App 发布的 linux/amd64 回执，以及原挂载配置的字节摘要和 digest 断言。服务端 dry-run
须确认现场 Worker 的 spec 只有该字段发生变化。真实 patch 通过 Kubernetes JSON Patch 测试
Worker UID、resourceVersion 和原字段值，保留现场副本数、凭据引用和其他字段。安装身份、
原 Helm 记录和供给在 patch 前再次回读。执行器只查询绑定 revision 的紧邻后继，服务器明确返回
该具名 Secret 的 NotFound 才继续。后继存在、被拒绝或结果不可判定都会中止。真实 patch 前复查。
两次 patch 调用读取同一私有文件。rollout 回读允许
控制器更新 `deployment.kubernetes.io/revision`，并核对 Worker spec、UID 和其他元数据。
已应用相同 overlay 的重试只回读。

Helm revision 与历史保留原值。回执报告 `boundRevision`、`boundReleaseStatus`、原记录指纹、
Helm 值中的 `runtimeHostDigest`、现场 `liveRuntimeHostDigest` 和 `liveDiffersFromHelm`。
`successorRevision` 和 `successorState` 只反映紧邻记录，取值为 `present`、`not-found` 或
`unavailable`。绑定指纹不匹配或未确认历史保留时，后继状态为 `unavailable`。
`latestRevision` 为 `null`、`latestReleaseStatus` 为 `unknown`。如果绑定记录为 failed 或
pending，`status` 回读该记录与 Worker，写操作停止。全局 Helm 历史通过原发布工具核对。下一次正式部署或回退前，发布 Worker 须读取原受保护供给，把该 overlay 带入
仍使用这一 App 与 RuntimeHost 组合的正式 Helm 输入。切换到其他组合时，
须明确核对其官方镜像、配置断言与渲染值。正式操作完成后回读 revision、Worker digest 与原引用。

`qualify-codex` 复用单模板准备、隔离范围核对和真实模型资格工具。App 与 Codex 可以引用
不同的官方发布，资格输入中的 Codex digest 必须匹配已部署和活动 Worker 的原试验绑定。
原 Worker 可使用正式 GHCR 引用或固定内部镜像仓的同一已发布 amd64 digest。范围检查按原
引用核验已部署和活动 Worker，回执同时记录现场引用及正式发布的 source 和 digest。
资格使用独立 ECI Pod、用途凭据和临时工作区。检查现场 API Deployment 仍声明原 Codex
分流，并回读同一资源版本。真实测量启动前复查紧邻后继。沿原门禁从现场 Worker Pod spec
和它挂载的配置验证 NetworkPolicy
声明，同时拒绝 ACS 维护网络证据。子进程沿用模板工具的 Pod 就绪、模型测量与资源清理时限，
外层执行使用现有 90 分钟 workflow 作业预算。回执记录 `networkDataplaneVerified: false`。结果表示本次单模板实测。

原 SDK 恢复候选的接线合同使用受保护入口的独立测量用途，范围见
[工程 Spec §10.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#隔离环境的-sig-core-冷启动试验)。
先回读原业务绑定与 NetworkPolicy 声明，再核对候选的官方发布、架构和精确镜像仓引用。
候选资格只挂载测量临时卷。实际测量成功并完成原资源清理核对后，按下述受保护供给交付
本次候选采用所需的原始回执。公开回执只报告脱敏状态与绑定。

候选回执在有效期内交给原 `runtime-inputs` 以及批准的正式模板目录发布流程。采用需核对原
安装、目录基线、版本条件及 API/Worker 实际装配，再回读正式发布记录。中断后先核实原
发布操作及实际部署。已停止的原会话分配保持停止，等待原授权入口恢复。实际业务恢复与
回退回收由原恢复验收记录取证。

#### 受保护供给

`ack-4405-maintenance` GitHub Environment 只允许受保护 `main`，复用
`agent-infra-deploy` 临时执行器及其集群 CA。Environment variable
`KUBERNETES_OIDC_AUDIENCE` 使用现行 ACK API Server 的固定 audience。安装者应回读本仓库
不可变 ID 对应的 OIDC 主体
`repo:AgoraIO-Extensions@<组织 ID>/agent-infra@<仓库 ID>:environment:ack-4405-maintenance`，
核对 issuer、audience、Environment 和 main 限制后，绑定下列集群与 namespaced 权限。仓库
内没有凭据值，工作流从该主体可见的原安装具名 Secret `ack4405-maintenance` 读取私有材料；
供给需在原安装的私有配置渠道内投递和复核。

- `maintenance.json` 使用 `schemaVersion: 1` 和固定 `release`。 `target` 含
  `namespace`、`namespaceUid`、`clusterUid` 和 `installationId`。
- `app` 与 `codex` 各包含发布 `run`、`attempt`（正整数字符串）及 exact `source`。
  App 需含 Platform 和 RuntimeHost 的完整正式发布。Codex 需含实际被试验 Worker 选用的
  镜像；资格未知的其他候选保留原状态。
- `workerConfiguration` 的 `name` 是当前 Worker 挂载的原 Secret 名，`sha256` 是该
  Secret 内 `configuration.mjs` 原字节的 `sha256:<hex>` 摘要。
- `repair` 含已核实的 `revision`（正整数）、`releaseSha256`、`previousDigest`
  和 `runtimeHostDigest`。原安装发布者在具体维护窗口确认 history 保留完整，落实删除与裁剪冻结后，
  在受保护供给设置 `helmHistoryRetained: true`。此字段记录发布约定。执行器仍核对绑定状态、指纹、
  后继的 NotFound 及 Worker 写入处的 UID、资源版本和旧值。GitHub 队列只协调此 workflow，
  发布者须同时协调使用 `deploy/ack/redeploy.sh` 或其他原安装入口的写入，并在窗口结束后撤下该约定。`releaseSha256` 是同一 revision 具名 Helm history Secret 的
  `data.release` 原始编码字符串的 SHA-256，可从 `status` 回执取得。维修和资格操作要求
  该具名记录的状态为 deployed 且指纹仍匹配。
- 资格操作还读取 `codex-job.json`、`grant-key`、`service-token` 和 `relay-key`。
  沿用原模板资格 job 合同及已核实的原用途材料。执行器生成本次 kubeconfig、工作目录及
  凭据文件路径，覆盖输入中的对应路径。部署的原 Secret 引用继续由已部署 Helm 值提供。

最小权限按用途核对。集群读取包括两个具名 Namespace 和既有资格测量所需的 Node。
原 namespace 中允许读取四个部署、具名供给和 Worker 配置 Secret，以及隔离范围检查需要的
Pod、Deployment、ReplicaSet、StatefulSet、Job 和 Sandbox 列表。Helm 记录使用两个具名 Secret
的 `get`，即绑定记录和紧邻后继。原绑定为 `v29` 时，授权名称固定为
`sh.helm.release.v1.ack4519-d215.v29` 和 `sh.helm.release.v1.ack4519-d215.v30`。
维修与资格所需的持久 Secret 读取均以 `resourceNames` 限定。维修的持久资源写权限为具名
Worker Deployment 的 `patch`。Worker rollout 要求具名 Deployment 的 `get/list/watch`。

测量还需要创建、读取和清理其自有临时 Pod、Secret、PVC、ServiceAccount 和 NetworkPolicy，
执行 Pod/相关资源的 `wait` 所需的 `get/list/watch`，以及测量 Pod 的 `pods/exec` 和
`pods/portforward`。现有测量工具核对 ownership。首次启用须验证所列权限和原供给。
若既有授权无法限制临时 Secret 的读写范围，保留资格启用缺口用于现场核对。
私有文件和子进程输出留在该次执行器的私有临时目录，候选采用回执按以下合同交付。

#### 固定恢复候选的发布顺序

1. 开资格窗口前，发布 Worker 复核原安装、已停止的 C1、原 PVC、r30 指纹和 r31 缺失情况。
   首次资格由私有供给维护者预置下述具名回执 Secret。确认槽没有既有登记后，生成一次 UUIDv4
   `owner`。五类临时对象共用 `ack-preflight-codex-` 加 owner 前 8 位十六进制的物理名称，
   与冻结 RuntimeHost 从 Pod 名派生的 Agent ID 一致。归属标签和 scope 摘要使用完整 UUID。
   发现同名对象时在登记前停止，交原操作核对。
2. 在 `maintenance.json` 的 `recoveryQualification` 中登记 `schemaVersion: 1`、
   `owner`、ACK 映射后的具名 OIDC `actor`（上述主体加 `github:` 前缀）、
   `target`（含相同安装/namespace/集群 UID 和候选的 `sourceCommit`）、
   官方发布 `46897568586/1` 中核实的 `imageDigest`、`architecture: "linux/amd64"`、
   原具名回执的 `receiptUid` 与本窗口的 Unix 毫秒 `expiresAt`。在同一具名供给保留
   `codex-recovery-job.json` 及原用途材料。scope 由受保护供给提供，派发输入只选择命令。

   默认从官方 GHCR 拉取。若本次窗口使用原安装的固定内仓，原发布者先按
   [工作流 Spec §10.4](../../docs/architecture/SPEC-ai-native-development-workflow.md#104-标准镜像同步)
   核对官方 `Publish images` 的 `46897568586/1` 及其发布回执，确认来源提交与
   `linux/amd64` 官方引用
   `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:<digest>`。
   如需补同步，从受保护 main 运行 `Mirror images`，在 `references` 只填这一个完整引用，
   `publish_run_id` 和 `publish_attempt` 均留空。已有匹配执行时，沿用该执行。
   若目标缺少一层且同批 OpenCode 仓已持有该层，先核对该层属于上述官方 Codex manifest，
   再只读确认原内仓同项目的 OpenCode 仓中该层的摘要和长度。按[补同步输入说明](../release/docs/image-mirror.md#运行方式)
   设置 `reuse_from=agent-runtime-opencode`，并在 `reuse_layer` 填该层的完整摘要。
   `references` 仍只填官方 Codex 引用。先核对来源读取结果，再按当次配置和原停止规则选择 `source_mode`。
   核对成功执行的请求输入，并从同一 run/attempt 读取 `mirror-receipt-<attempt>`。
   确认回执 `status` 为 `passed`，`images` 只有一项，其 `name` 为 `agent-runtime-codex`，
   `digest` 与官方记录相同，`status` 为 `copied` 或 `present`。单摘要回执按名称和摘要
   对账，来源提交与官方完整引用以原发布回执和本次请求输入为准。用已获准的内仓只读方式读取
   `hub.agoralab.co/server/eep/agent-infra/agent-runtime-codex@sha256:<digest>`，
   核对目标 manifest 的摘要和平台。任一核验失败时停止开窗。
   核验完成后，在同一个 `recoveryQualification` 添加
   `"imageTransport": {"kind": "isolated-mirror", "pullSecretName": "<原安装已有引用>"}`。
   名称必须与原安装 Helm 声明及实际 Worker 的唯一拉取 Secret 引用完全一致。
   资格 job 保留官方 `imageReference`，内仓模式的 job 省略 `imagePullSecret`。
   用新的 scope 生成窗口和本次意图的 scope 摘要。

3. 用含该 scope 的私有 JSON 文件运行
   `node deploy/ack/isolated-recovery-qualification.ts <scope-file>` 生成窗口对象。
   原安装者先安装 ValidatingAdmissionPolicy 及 Deny binding，等 observedGeneration 匹配且
   typeChecking 无警告，再安装输出内的 Role/RoleBinding 和针对该策略对的具名只读授权。
   CREATE 的 Role 只覆盖五种资源，由准入限制身份、namespace UID、owner 和名称。
   临时 Secret 只按名称 get/delete，Pod/临时 PVC/ServiceAccount/NetworkPolicy 的
   list/watch 使用 `metadata.name`，Pod exec/portforward 也限该名称。
   保留上述原安装只读权限，资格窗口无需 Event 列表。执行器通过 SelfSubjectRulesReview
   检查当前身份在原 namespace 的有效规则，只接受上述原维护权限、身份自查和本窗定义的授权。
   不完整结果、额外具名读取及超出范围的列表或写权限都会阻止登记。
4. 从受保护 main 派发一次 `qualify-codex-recovery`。执行器复核原权限、原生策略状态，
   对五类对象执行允许名称和拒绝名称的服务端 dry-run，只有确认为同一策略对拒绝才继续。
   合成 Pod dry-run 用无需挂载令牌的 `default` ServiceAccount，因为真实具名账号此时尚未创建。
   执行器用原具名回执 CAS 锁定本次 run/attempt 后才解码、落盘或使用原模型用途材料。
   子进程复读同一 scope 和原登记，使用五个具名对象测量。清理用精确 GET 核对 namespace、
   名称、owner、UID 和当前 resourceVersion，按 UID/RV 前置条件发出一次删除。包括删除响应
   失败或对象仍在终止时，都用同名 GET 确认缺失：Pod 最多 10 分钟，因为 ECI 回收仍在拉取
   镜像的 Pod 可能超过 60 秒；其余四件各 60 秒。确认 Pod 缺失后，才按
   同样规则收回其余四件对象。五件资源均确认缺失且私有维护目录已移除后，原登记才可 CAS 成功回执。
   最终写入和回读使用原 OIDC 配置。配置和补丁通过只读文件描述符交给 kubectl。

   内仓模式下的 dry-run 还须由原策略拒绝两容器混用、缺失或错配拉取引用、
   额外拉取引用及 ServiceAccount 注入的拉取引用。启动与终态均核对两个容器的 Pod spec、
   状态报告的镜像引用及运行摘要，并复核拉取引用。发现不一致按步骤 5 和 6 收口。
   内仓成功回执仍用正式 `binding.imageReference`
   记录官方身份，并在三份证据中的 `runtime-capacity.receipt.json` 记录
   `imageTransport`、Pod 镜像引用和 scope 摘要。只有同一 operation 的具名回执为
   `passed`、三份证据通过正式读取且窗口已收口，才可继续采用。

5. 失败、未确认或超时时，从原私有渠道按回执 UID、`binding.operation` 和
   `binding.qualificationScope.owner` 回读具名回执及原五个对象。保留该登记和原名称，
   交原发布者按 UID/RV 核对残留；未确认的对象归属不能用于删除，也不能重派测量或换名。
6. 成功、失败、未确认或超时均须收口资格窗口。先撤窗口 RoleBinding 和相关临时写权限，
   确认这些授权已撤回，再撤下资格 Deny binding、policy、仅用于核验该策略的授权和供给中的
   scope。保留原安装及具名回执。只有确认成功回执和资格窗口已收口后，才进入 r31 采用。

独立恢复资格失败时，维护步骤可输出
`ACK_4405_QUALIFICATION_FAILED stage=<阶段> code=<固定码>`。阶段表示异常发生时受保护
执行器所在的边界。固定码来自模板预检合同或原生故障分类，如 `CHILD_EXIT`、`TIMEOUT`、
`ABORTED`、`SYNTAX_ERROR`、`TYPE_ERROR`、`NOT_FOUND` 或 `UNKNOWN`。
旧执行器受控的单行错误码仍可直接识别。

资源清理异常时，同一行可附加固定的 `cleanup=<资源种类>:<步骤>`，多项用逗号分隔。
若启动、执行或取证已经失败，原阶段和固定码仍是首错。只有清理失败时，阶段为
`cleanup`，资源清理固定码为 `PREFLIGHT_CLEANUP_FAILED`，仅私有目录清理失败时为
`PREFLIGHT_PRIVATE_CLEANUP_FAILED`。

| 阶段 | 下一步 |
| --- | --- |
| `input-preparation` | 核对私有输入、候选供给及资格窗口绑定。按固定码定位文件、格式或权限问题。 |
| `pod-startup` | 核对本次具名 Pod、窗口授权和已记录的清理结果。Ready 只反映启动状态。 |
| `runtime-submit` | 核对本次 Runtime 接收路径和具名回执。提交结果以正式回读为准。 |
| `terminal-evidence` | 核对本次终态、证据写入及具名回执交付。子进程退出 0 或缺失结果时仍以完整回执为准。 |
| `cleanup` | 关窗前核对具名临时对象的所有权及 UID、resourceVersion，再按窗口收口步骤处理。 |
| `preflight-unknown` | 子进程缺少可验证的阶段记录。核对具名回执和窗口收口状态，将执行阶段留为未知。 |

| 清理步骤 | 处置 |
| --- | --- |
| `create-unconfirmed` | 创建结果未确认。保留同名对象和本次归属记录，交原发布者核对。 |
| `initial-read`、`identity-drift` | 初次读取失败，或对象身份、归属发生变化。核对原 namespace、UID、owner 和 resourceVersion，保护同名替换对象。 |
| `delete-unconfirmed`、`readback-unconfirmed`、`absence-timeout` | 预算内未确认缺失。先按原身份精确回读，若 Pod 缺失仍未确认则保留四件依赖。 |
| `ledger-write`、`remove` | 核对本次具名对象和私有执行目录，按原资格窗口流程收口。 |

诊断只保留固定枚举，原始输出、路径、命令参数和输入留在私有执行边界。回执仍为
`claimed` 且缺少合格证据时，模型结果记为 `unknown`。下一次独立资格仍按下述流程审批
并绑定新 operation。第九次资格的历史状态以原回读为准。

原操作以 `claimed` 结束且模型提交 unknown 时，继续按该 operation 对账。历史上首次追加一条
独立资格时，原发布者复用步骤 1 的安装检查，确认旧窗口已收口，并核对原回执原值与槽
UID。原私有供给保留该槽与旧登记，生成新的完整 UUID owner 后从步骤 2 接续开窗。
通过原私有渠道在 `maintenance.json` 设置 `recoveryQualificationIntent`，字段为
`schemaVersion: 1`、`originalOperation`（旧 `run/attempt`）、`originalReceiptSha256`
（旧 `data["receipt.json"]` Base64 字符串的 SHA-256 十六进制小写值）、`receiptUid`、
`scopeOwner`（本次完整 UUID）和 `scopeSha256`（本次 `recoveryQualification` 生成的准入注解
`agent-infra.agora.io/qualification-scope`）。设置本次完整 UUID owner 和截止时间。原安装、
官方 amd64 候选和具名槽保持绑定。只有不同于旧 run 的新 workflow 首次 attempt 可登记。

新登记写同一 Secret 的固定键 `recovery-intent.json`，CAS 同时核对槽 UID、资源版本和原始
data。原 `receipt.json` 保留原值。该历史授权只允许一次追加，包含登记或交付响应不明的
情形。登记写和回读确认后才能交付用途材料。测量通过并确认本次资源已清理后才写成功证据。
交付响应不明时，在原受保护 `codex-recovery-adoption.json` 中按下述要求设置
`candidateOperation` 为待查的新 `run/attempt`，然后派发 `codex-recovery-status`。该查询
复核原回执、新记录原字节、已批准 scope、官方候选摘要和有效期。确认耐久 passed 后才可考虑采用。
按步骤 6 撤回权限，并从原供给移除活动 scope。保留 `recoveryQualificationIntent` 供查询
和采用时核对授权，也保留两条记录，用各自
`binding.operation` 查询。旧 operation 只反馈旧 claimed/unknown。原 C1 操作也继续按原
unknown 证据对账。

在独立资格 `47736802747/1` 也以 claimed/unknown 结束并关窗后，
[#4520 的新增授权](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520#issuecomment-7473480611)
允许原发布者在同一安装再发送一次合成资格请求。沿用步骤 1 至 6 和原受保护维护入口。
原资格 `47591911055/1`、第一追加 `47736802747/1`、具名 Secret UID 和两个 Base64 原值保持。

在原 `recoveryQualificationIntent` 字段集合中使用 `schemaVersion: 2`，并增加
`previousIntentOperation`（`47736802747/1`）与 `previousIntentSha256`
（`data["recovery-intent.json"]` Base64 字符串的 SHA-256 十六进制小写值）。
`originalOperation` 与 `originalReceiptSha256` 仍绑定 `receipt.json`，`receiptUid` 仍绑定原槽。
使用与前两次均不同的完整 UUID owner 和新的 scope 摘要。安装、namespace UID、候选及活动镜像
必须和两条旧记录相同。派发全新的 workflow run，仅允许 attempt 1。

该次登记和交付写入 `recovery-follow-up.json`。此前三次单次授权形成的三条记录保留原
Base64 值、槽 UID 与各自的 operation 和 scope 绑定，均按各自 operation 查询 claimed/unknown。

[#4520 当前授权](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520#issuecomment-7500455894)
取消后续独立资格的总次数配额。原发布者确认上一次窗口已收口后，沿用步骤 1 至 6。
每次继续使用 `schemaVersion: 2`，在 `previousIntentOperation` 和 `previousIntentSha256` 中
绑定最后一条已登记的 claimed 或已过期 passed 记录及其原 Base64 值的 SHA-256。`originalOperation`、
`originalReceiptSha256` 和 `receiptUid` 继续绑定最初记录及具名槽。每次使用全新的 run 的
attempt 1、新的完整 UUID owner 和新的 scope 摘要。候选、安装、namespace UID 与活动镜像
沿用旧绑定。已有正式计划或采用登记，以及仍有效的 passed，均阻止新登记。
只有 passed 已过期、无正式计划或采用登记且前次窗口已收口时，才可开启新独立资格。
旧 passed 的操作、证据、UID、时限和准备记录均保留。旧操作查询为 expired，继续使用其原回执对账。

从第四条起，每次按顺序写入 `recovery-intent.<序号>.json` 的一个新键。登记及交付均用 CAS
核对槽 UID、资源版本和全部已有数据，写后回读确认。确认登记后才交付用途材料，发送前复核
原 claim 与当前窗口。每条 operation 至多发送一次，失败或未知仍按步骤 5、6 对账和收口。
后续独立意图无需另行确认次数。查询使用待查的 operation，当前登记的查询与采用继续核对
该条批准描述。只有绑定一致、证据齐全且有效的 passed 才可进入采用。

在原安装的 [r30 首次装配](./ISOLATED-PUBLICATION-ASSEMBLY.md)完成后，发布者通过原私有
供给在 `ack4405-maintenance` 加入具名
`codex-recovery-adoption.json`。该文件包含 `schemaVersion: 1`、`executorSource`（首次冻结时
受保护 main 的完整 SHA）、`candidateOperation`（资格 workflow 的 `run/attempt`）、具名
`publicationId`、原 C1 的 `pvc.name` 和 `pvc.uid`，以及从原 Worker 策略读取的 `capacity`。
容量对象使用 `schemaVersion: 1`、`resourceProfileRef`、`resources`，按实际策略提供
`storageSize`、`storageClassName`、`workspaceSnapshotEgress` 和
`sessionRuntimePlacement`。App、RuntimeHost 和活动 Codex 继续核对 `maintenance.json`。
发布者确认原 C1 停止，原 PVC 绑定仍一致，开窗期间协调其他原目标写入者。

1. 在为两份新配置 Secret 授予精确 GET 前，从受保护 main 派发
   `maintain-ack-4405.yml` 的 `plan-codex-recovery`。首次运行按原 r30、r31 缺失、
   PVC 与候选绑定核验，并要求请求的 `executorSource` 等于本次运行的 `GITHUB_SHA`。
   `runtime-inputs` 用真实时钟生成拟采用的 schema v2 字节和容量。
   原 API 镜像用实际 model binding 计算 readiness 引用。读取目标 Kubernetes Server 版本，
   用原 Chart 本地渲染得到 API、Worker 两个新 Secret 名。准备运行先在原生步骤日志记录
   关联运行、源码、名称和摘要，再按原具名槽 UID、资源版本和完整 data 做 CAS 并回读，
   将采用字节、values 摘要和确切名称绑定到该 operation 的准备记录。
   使用已确认的 `frozen` 输出中的 `configurationSecrets`。准备响应不明时从
   `codex-recovery-status` 回读，执行器按原生运行、受保护源码和日志摘要核对实际已登记的
   准备字节后才输出名称。只有日志或无法核验来源时停止。
2. 沿原短时权限窗口，仅把 `configurationSecrets` 的两个确切名称加到原维护身份的
   Secret GET `resourceNames`。保留原 Helm 历史读取与其他原权限。从当时的受保护 main
   新开一次同名运行，沿用原请求文件和冻结准备记录。执行器核验本次 `GITHUB_SHA`，并独立核对
   原准备 run/attempt、原执行 SHA 和原生日志的准备摘要，再核对原候选、容量、配置字节、UID
   和有效期。复用已冻结的采用字节，以目标 Server 版本重新渲染并核对两个确切名称，通过
   Helm server dry-run 后在本次原生日志记录正式计划 run/attempt、实际 `planExecutorSource`
   和计划摘要，并 CAS 记录 `planned`、`validationRef`、r31 渲染指纹及正式计划来源。
   原准备记录和来源继续保留。旧准备记录只有规范化 JSON 的请求摘要，继续按该摘要和
   原生日志校验。请求原始字节从拥有该摘要的首次冻结或正式计划开始校验。
3. 私有供给维护者把计划的 `validationRef` 写入同一 `publicationId` 的原授权供给。原管理员
   从原同源入口确认该候选仍获批准后，创建 prepared 记录。所有后续操作沿用该计划。
   已有计划过期或漂移时停止并回读原操作。main 正常推进时保留原供给的
   `executorSource` 和批准引用。采用和状态查询各自核验本次受保护 main 提交，并在回执中
   区分首次冻结、正式计划和本次执行的完整 SHA。采用与状态查询从原生正式计划运行复核
   执行来源和已持久计划摘要。新格式的证明无法核验时停止，旧格式仍按原记录回读。
4. 在同一队列派发 `adopt-codex-recovery`。执行器从具名目标恢复计划中的验证字节，
   核对原批准引用、prepared 记录和剩余有效期。复读 r30 清单中的全部现场对象和 r31
   缺失状态，按原资源版本 CAS 标记采用尝试，并再次复读现场与 prepared。Helm 应用前核对
   渲染指纹，保持迁移和其他 hooks 关闭并保留 release 历史。
5. r31 回读应匹配计划。逐个 Ready API/Worker Pod 回读模板绑定、采用字节和容量，
   并核对 API readiness 引用。原 PVC UID 一致且回读通过后，沿同一 prepared 记录激活目录。
   已停止的原 C1 继续通过原授权入口恢复。响应不明时派发 `codex-recovery-status` 查询原计划
   或采用登记、r31 和原发布记录。已有采用尝试会拒绝再次写入。

准备记录按原 operation 绑定在具名槽，尚未形成正式计划时，过期后保留记录并按上文开启独立资格。
计划和采用仍使用原 Helm 权限约束、具名 PVC 读取和 API/Worker 读回授权。窗口结束时撤回新增权限。

#### 候选回执交付合同

原安装供给维护者通过原私有渠道预置 `ack-community-m1-4405` 内的具名 Secret
`ack4405-codex-candidate-receipt`，使用可变 `Opaque` 类型及与本安装一致的
`agent-infra.agora.io/bootstrap-id` 标签。受保护 main 上的 `ack-4405-maintenance` OIDC 主体
执行资格交付、计划和采用时，使用该命名空间内对该 Secret 的 `get`、`patch`，按
`resourceNames` 限定。只读状态命令和原正式 publisher 查询身份对此目标只需具名 `get`。
读取的原始字节写入发布进程私有临时文件供 `runtime-inputs` 消费。交付无需 Secret 的
`list`、`watch`、`create` 或 `delete` 权限，原 `ack4405-maintenance` 输入保持只读。

测量前固定原操作引用（workflow run 与 attempt）、安装与 namespace UID、候选来源和
`linux/amd64` Digest。证据按原验证生命周期确定有效期。完成后用目标 UID、resourceVersion
和原登记值进行 CAS，将成功候选验证文件、模板预检及容量回执的原始字节和摘要作为同一组
提交。交付只含原采用入口所需证据，凭据、完整测量输出与原始会话内容留在执行边界。

成功路径在清理执行器私有临时目录前，从具名目标回读并核对同一 UID、原操作引用、绑定和
各文件的原始字节摘要，匹配后才能报告交付成功。失败、错绑定、已过期或交付无法确认时
保持不可采用。异常退出后依原规则清理临时凭据；若写入结果不明，以原操作引用回读具名
目标核实原提交，禁止以新测量重发。发布侧读取时复核同一组绑定、摘要与有效期，再进入
原正式采用检查。已确认交付但后来过期的回执保留原操作和字节供核查，采用器拒绝过期证据。

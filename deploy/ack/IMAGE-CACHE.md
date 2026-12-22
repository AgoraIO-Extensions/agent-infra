# ACK Agent 镜像缓存

本流程把 GHCR 镜像准备移到发布和部署阶段。缓存是镜像层快照，不保存用户会话、凭据或 PVC，
不等于 Session reserve。严格缓存准入范围是 ECI Session Pod；ECS 上的 Agent 级 Workload
与 self-managed 服务不因此迁移到 ECI，也不宣称使用 ECI 缓存。

## 发布与部署

部署入口的缓存报告与验收口径以[工作流 Spec §10.1](../../docs/architecture/SPEC-ai-native-development-workflow.md#101-ack-镜像缓存部署)为准。
未启用严格 ECI 缓存准入时按该报告模式交付，不以覆盖不全或冷拉判失败；source/digest 校验保持。
下文的实时 Ready 检查、启用新镜像门禁与禁止冷拉要求，仅适用于显式启用严格缓存准入的路径。
缓存准备工具自身失败仍保留失败回执，不代表预热完成，也不自动改变业务部署模式。

生产 Plan 的 ImageCache 清单报告以选定的 Helm revision 为基准，按名称和规格列出声明的增减。
现场报告另列证据支持的历史保留数与未主动预热数。库存读取失败时沿用完整兼容渲染，仍用可读的清单对比声明，
现场统计记为未知。Registry 扫描继续核对冷拉模板的精确引用，引用来自 Helm 渲染文本。
发布后的实际覆盖和命中仍按下文的取证规则确认。

1. 正式 `Publish images` 成功后，独立 `ACK image cache plan` workflow 校验同 run/attempt 的
   发布索引回执。回执包含六个基础镜像，可按发布版本追加 adapter、receiver，并可带稳定版本的完整 latest 晋级记录。
   计划取六个基础镜像的 `linux/amd64` child digest，上传不可变 cache plan artifact；workflow 不取得
   云身份、Kubernetes 凭据或 registry pull secret，也不执行缓存创建或退休。受控 ACK 运维机或
   现有部署入口校验目标后消费该计划，在同一缓存池创建或复用缓存并等待 Ready。
2. 部署入口设置 `ACK_IMAGE_CACHE_REQUIRED=true` 后，从同源 Runtime/模板 manifest 和已批准的
   Custom 最终镜像请求生成清单，由受控 ACK 运维机使用既有 kubeconfig/RBAC 调用
   `ImageCache` CR，复用集群内 `imagePullSecret`，等待 Ready 并实时回读。发布后的预热
   不能替代这一步。
3. 严格准入模式下，`all`、独立配置初始化、预检、配置发布和 provision 均在启用镜像前检查缓存。
   每次均实时查询 CR，并在全部组就绪后再次回读。回执必须匹配完整镜像集合与 source；
   磁盘旧回执不能代替实时查询。没有成功的当前回执，不发布新镜像配置。
4. `deploy` 分两阶段：先保持现场旧准入不变完成 Helm/Worker rollout，核对全部 Worker Pod
   Ready、实际镜像 digest 且旧 Pod 已退出，再重新检查缓存并启用新准入。已有严格准入时
   遗漏开关直接拒绝部署，不能静默降级。
5. 在原 Session ECI 调度策略之外安装限定 namespace + `session-sandbox-v1` 标签的 CREATE
   准入。MAP 注入精确缓存 ID 并将全部普通及 init 容器设置为 `imagePullPolicy: Never`；VAP
   拒绝未知或不完整镜像集合。旧 Pod 不会被更新或重启。

显式缓存 ID 无效时，ECI 仍可能拉取镜像；仅配置 `eci-imc-id` 与 `eci-auto-imc=false` 不足以
保证严格模式。必须配合 `Never`，Worker 也必须先部署支持相同 immutable digest 的这项
更严格观测策略的版本；其他 Pod 身份和安全字段保持原校验。

当前/历史准入镜像集合会一起重新验证，避免旧 Agent 恢复和回滚版本失去缓存。每份计划最多
48 组，每组最多 8 个不同镜像；创建前统计本 owner 的 CR，达到 48 份则拒绝创建。
同一集群的运维预热必须串行执行，避免并发检查超出预算。本流程不删除活动缓存。
缓存不设置自动到期或 LRU，以免仍在使用的精确 ID 被淘汰。需要回收预算时，用下文的 `retire` 退休
既不是当前版本、也不是最新待升级版本的缓存；严格准入登记引用的版本要由运维核对所有活动 Agent、
保留 Session 与回滚输入后先移除准入登记，才会被退休。缓存创建和使用产生云资源费用，应把这两个上限纳入部署预算。

已有 Failed/ProviderFailed/Expired/UpdateFailed 对象最多使用一个独立 retry generation，不覆盖旧对象；第二次失败仍
停止并保留失败回执。修复权限、网络或容量后由运维处理该失败 generation，再显式重试。

带 workspace snapshot 或其他 init 容器时，额外提供 `ACK_IMAGE_CACHE_EXTRA_GROUPS_FILE`，
声明实际 Pod 的完整镜像组合；不能只缓存主容器或 custom base。格式与下方计划相同。
严格准入下，新 Custom 镜像经正常部署入口预热并登记后才可创建 Session；绕过部署入口直接通过 API
采用未登记镜像，会被准入拒绝，不自动退回冷启动。

### 迁移 Hook 使用的 Registry 拉取 Secret

首次切换 Registry 时，迁移 Hook 可能先于 Helm 创建常规 Secret。首装逻辑从已渲染的 Chart 取出
环境声明的 `images.pullSecret`，在工作负载命名空间创建该对象并回读 Helm 归属。后续发布由同一
Helm release 更新 Secret。旧环境缺少 `images.pullPrefix` 时，共享入口跳过拉取 Secret 的核对和创建。

工作负载命名空间与 Helm 历史命名空间相同时，Secret 的归属注解使用该命名空间。两者分离时，Secret 仍在
工作负载命名空间，归属注解使用调用方已校验的 Helm 历史命名空间。创建回执丢失时，只有从原命名空间读回同名
对象且类型、管理者与 Helm 归属全部匹配才可继续。现有异主对象会导致失败。读回只取类型和归属元数据，Secret
内容经标准输入传给 Kubernetes。

## 一次性运维身份配置

GitHub Environment `ack-image-cache` 只对受保护 `main` 开放，workflow 只生成同源不可变计划。
集群 kubeconfig 与 registry Secret 的读取和写前检查留在已有受控 ACK 运维身份；GitHub 托管 runner
不取得它们。集群内部署执行器属于受控运维身份，边界见[工作流 Spec §10.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。`kubectl -o jsonpath` 只在客户端过滤输出，不能证明 Secret 没有离开集群。

运维入口必须明确设置 `ACK_NAMESPACE`、`ACK_IMAGE_PULL_SECRET`，不能沿用已删除环境的名称。
`validate-target` 读取 namespace/registry Secret 的 metadata/type 并核验未删除；操作者既有权限
需要 namespace get 和批准 registry Secret 的按名称 get，不复制或轮换凭据，不输出 Secret 正文。
ImageCache 操作需要 create/get/list，显式退休另需 delete、MutatingAdmissionPolicy get/list 与
全集群 Pod list。缺引用或权限即停止，不创建 namespace 或使用默认目标回退。

普通发布触发计划生成；受控 ACK 运维机可通过 `ack-image-cache-prewarm.timer` 每 5 分钟轮询
成功的 plan workflow，下载同 run/attempt 的 artifact，再执行现有 `image-cache.ts` Kubernetes
backend。kubeconfig、`gh` 登录态和 registry Secret 都留在运维机；GitHub 托管 runner 与 GitHub Secret 不获得它们。
CR 只引用 Secret 名称；校验器不把凭据字节写入日志或回执。CR 查询失败、缓存未 Ready 或拉取 Secret 无效时停止，
不冷拉绕过。轮询器按 run/attempt 和私有状态目录幂等，串行等待 Ready；失败保留脱敏 receipt，
每轮下载到独立临时目录、校验后持久化计划并清理下载目录，下一轮复用同名 CR，不创建副本。正常部署仍使用原有部署身份，读取旧 VAP 并更新准入所需权限保持不变。

## 运维端执行

### 自动轮询（推荐）

在受控运维机安装 Node 24、`gh`、`kubectl`，并让 `gh auth status` 使用只读 Actions artifact
读取权限。将 service/timer 安装到机器，不把 token、kubeconfig 或 Secret 写入仓库：

```bash
sudo install -m 0644 deploy/ack/ack-image-cache-prewarm.service /etc/systemd/system/
sudo install -m 0644 deploy/ack/ack-image-cache-prewarm.timer /etc/systemd/system/
sudo install -d -o agent-infra-ack -g agent-infra-ack -m 0700 /var/lib/agent-infra/ack-image-cache
sudo systemctl daemon-reload
sudo systemctl enable --now ack-image-cache-prewarm.timer
systemctl list-timers ack-image-cache-prewarm.timer
```

`/etc/agent-infra/ack-image-cache-prewarm.env` 至少包含：

```bash
ACK_AUTO_PREWARM_STATE_DIR=/var/lib/agent-infra/ack-image-cache
ACK_KUBECONFIG=/etc/agent-infra/hzacsagentprod01-cucc.config
GH_CONFIG_DIR=/etc/agent-infra/gh
ACK_NAMESPACE=approved-ack-namespace
ACK_IMAGE_PULL_SECRET=approved-registry-pull
ACK_IMAGE_CACHE_SIZE_GIB=30
ACK_IMAGE_CACHE_TIMEOUT_MS=1800000
ACK_IMAGE_CACHE_CONCURRENCY=6
```

以 `agent-infra-ack` 用户在 `/etc/agent-infra/gh` 完成一次 `gh auth login`（只读 Actions
artifact 权限）后再启动 timer。轮询器只处理受保护 `main` 上成功的 `ACK image cache plan` run，校验单一未过期 artifact、
source/digest plan 和 workflow attempt，然后调用 `ensure`。日志只输出状态、run/attempt、
source 和 cache 数量；计划和 receipt 写入 0700 状态目录。`systemctl start ack-image-cache-prewarm.service`
可手动运行一次，`journalctl -u ack-image-cache-prewarm.service` 可查看结果。

GitHub workflow 绿灯仍只代表 plan artifact 成功；systemd 服务成功且 receipt 为 Ready 才代表
预热完成。启用严格准入的部署入口仍需实时 `check` 并通过准入，不能把轮询成功当作业务验收。

### 专用评审池双缓存续期

原有 `ack-image-cache-prewarm.service` 也可以执行 PR-Agent 专用池的受控续期。运维环境设置
`ACK_REVIEW_CACHE_INPUT` 和 `ACK_REVIEW_CACHE_KUBECONFIG` 后，入口优先进入专用模式，不读取 GitHub
计划、不下载新工件，也不执行普通发布缓存预热。`ACK_REVIEW_CACHE_MODE=status` 只读两组真实
`status.expireDateTime`，`ACK_REVIEW_CACHE_MODE=reconcile` 在任一组距离到期 30 天内准备下一代，停机跨过
到期后可用 `recover` 继续未完成代数。状态文件、选择指针和脱敏回执保存在受控目录，普通预热和专用续期共用
同一个已有锁，重入不会并行创建。

```bash
ACK_AUTO_PREWARM_STATE_DIR=/var/lib/agent-infra/ack-image-cache
ACK_REVIEW_CACHE_INPUT=/etc/agent-infra/review-cache-input.json
ACK_REVIEW_CACHE_KUBECONFIG=/etc/agent-infra/review-kubeconfig
ACK_REVIEW_CACHE_SELECTION=/etc/agent-infra/review-cache-selection.json
ACK_REVIEW_CACHE_MODE=reconcile
```

输入只包含评审池名、固定 runner 镜像摘要和当前 `job`、`action` 的受控引用。每一代使用确定的
`<pool>-job-gN`、`<pool>-action-gN` 名称，来源、owner、完整镜像集、Ready 100%、UID/ID 及有效期均实时回读。
两组都合格后，选择指针以当前代数 CAS 写入，失败保留旧指针和在途记录。渲染准入必须传入同一选择指针，入口
再实时读取两组 ImageCache，旧指针、错组、来源变化、非就绪和临期对象均拒绝切换并保留冷拉或托管回退。

使用 Node.js 24，在受控代码 checkout 中执行。先核对 `ACK image cache plan` 运行来自本仓
受保护 main、结论成功，回读其触发的 Publish images run/attempt 和 source。以下变量由本次
已批准部署填入，不能从未验证的 artifact 自动决定目标集群或 source：

```bash
# CACHE_PLAN_RUN_ID / CACHE_PLAN_ATTEMPT 指计划 workflow 的 run/attempt。
# ACK_SOURCE_SHA 指批准发布的源码 SHA，不是 workflow 代码的 SHA。
umask 077
mkdir -p "$CACHE_PLAN_DIR"
gh run download "$CACHE_PLAN_RUN_ID" --repo AgoraIO-Extensions/agent-infra \
  --name "ack-cache-plan-$CACHE_PLAN_ATTEMPT" --dir "$CACHE_PLAN_DIR"
export ACK_SOURCE_SHA ACK_KUBECONFIG ACK_NAMESPACE
export ACK_IMAGE_PULL_SECRET=approved-registry-pull
node deploy/ack/image-cache.ts validate-target \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-target.json"
node deploy/ack/image-cache.ts ensure \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-ready.json"
node deploy/ack/image-cache.ts check \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-checked.json"
```

`ensure` 创建或复用缓存并等待，`check` 只读且不会创建。失败回执包含安全错误码和已经完成的
组，不能用于严格模式启用新镜像。计划 artifact 不是 Ready 回执；即使预热成功，严格模式仍需通过正常部署入口
设置 `ACK_IMAGE_CACHE_REQUIRED=true`，从同源 manifest/Custom 请求生成完整计划并实时验证。
这一步会覆盖实际 Session 的 init/sidecar 镜像组合，并生成严格准入配置。单独运行 `ensure`
不会修改业务 Pod、Agent 配置或准入策略。

计划格式如下：

```json
{
  "schemaVersion": 1,
  "sourceSha": "0123456789abcdef0123456789abcdef01234567",
  "platform": "linux/amd64",
  "groups": [[
    "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  ]]
}
```

正式发布计划只选取同 source 发布回执中的 amd64 child digest；多架构 index 不作为缓存输入。
部署 manifest、Custom 镜像平台、Agent 配置和现有容量/模型准入仍由原 ACK 入口校验，
不以缓存成功替代。

### 退休旧缓存

退休只由受控运维入口在明确批准后执行，workflow 不自动删除旧缓存。先执行 `validate-target`，
再输出退休计划；仅显式设置确认值时删除计划中的对象，保留该回执与 Ready 回执。
不退休时每次发布新建 6 份缓存，
第 8 次发布后 owner 下的缓存达到 48 份，预热回执的 `reason` 变为 `CACHE_OBJECT_BUDGET_EXCEEDED`。
运维也可以用权限相同的 kubeconfig 对指定计划手动执行：

```bash
export ACK_SOURCE_SHA ACK_KUBECONFIG ACK_NAMESPACE ACK_IMAGE_PULL_SECRET
node deploy/ack/image-cache.ts validate-target \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-target.json"
# 先只生成回执，核对其中的待删除列表
node deploy/ack/image-cache.ts retire \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-retire.json"
# 核对无误后确认删除
ACK_IMAGE_CACHE_RETIRE_CONFIRM=RETIRE_OWNED_IMAGE_CACHES node deploy/ack/image-cache.ts retire \
  "$CACHE_PLAN_DIR/cache-plan.json" "$CACHE_PLAN_DIR/cache-retire.json"
```

`retire` 只处理 owner 为 `agent-infra-release-cache-v1` 的缓存，每个模板只保留当前版本和最新待升级版本。
模板指缓存中镜像的仓库（不含 digest），同一组镜像 digest 是该模板的一个版本：

- 最新待升级版本：当前计划中的缓存及其 retry generation；计划未覆盖的模板（例如部署入口生成的
  多容器镜像组合）保留最新创建的版本；
- 当前版本：任一 `*-session-image-cache` 严格准入登记引用的缓存 ID，以及镜像仍被集群中任一运行中
  Pod（活动 Agent、保留 Session 或预热探针）使用的缓存。多个环境运行不同版本时，各环境的当前版本都保留；
- 正在删除的对象不处理。

其余版本按创建时间从早到晚列为待删除；回滚到更早的版本时，由部署入口重新预热。读不出准入登记或 Pod 清单时直接失败，不删除任何对象。每次删除前
都会重新读回 owner、UID 和缓存 ID，并把 UID 作为删除前置条件。不在严格准入中的镜像失去缓存后
回退为直接拉取；仍需依赖严格准入的旧 Agent 要先恢复准入登记或保留其缓存，再执行 `retire`。

## 验收与恢复

未启用严格准入时，按[工作流 Spec §10.1](../../docs/architecture/SPEC-ai-native-development-workflow.md#101-ack-镜像缓存部署)
抽样核对同 Pod UID 的镜像身份，记录覆盖、命中、冷拉和缺失证据；以下完全命中及恢复门禁只用于严格准入模式。

回读同 Pod UID 的实际 imageID、ECI 节点、`SuccessfulHitImageCache` 及精确镜像的
`Pulled ... already present`。部分命中、仍有 `Pulling`、事件缺失或缓存失败都不能算验收通过。
同时验证未知镜像被 VAP 拒绝、无效缓存 + Never 得到 `ErrImageNeverPull` 而没有冷拉取。
Pod 就绪与真实 Agent/模型结果分别记录。

缓存失败时先修复缓存，不删除准入或改回 IfNotPresent 绕过用户选择的启动门禁。新镜像只在
缓存重新 Ready、回执和准入映射更新后启用。现有运行中的 Agent 不因本流程失败被重启。

GitHub 发布成功只触发计划生成；尚未运行运维预热或部署入口时，不代表缓存已创建。

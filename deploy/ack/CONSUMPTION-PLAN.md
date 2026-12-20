# 手工镜像消费计划

消费计划描述当前和保留的 Worker、Workload、Session、Custom、snapshot 及未领取 reserve 实际用到的
镜像集合。它使用冻结发布的镜像清单和配置，与 [ImageCache 预热流程](IMAGE-CACHE.md) 有独立的证据。
ImageCache 就绪无法证明消费者使用了其中的镜像。

## 计划和采集模块

- `consumption-plan.ts` 校验发布来源、三组镜像清单、渲染及配置摘要，同时校验集群、namespace、
  Helm release 和节点库存绑定。每个范围须有唯一完成证据，禁用范围必须无消费者。`PARTIAL`、截断、
  缺少镜像来源证据或重枚举后库存、配置和 CAS 变化时，无法生成成功计划。
- `consumption-live.ts` 用冻结 Chart 声明或正常 Store 枚举绑定现场 owner UID 链。滚动期间的旧运行时
  Pod 须匹配正常枚举的保留投影。基础设施旧镜像须原仓库相同，且其 digest 已列入冻结预热输入。
  `consumption-scheduling.ts` 根据节点、选择器、污点和容忍分类 ECS 与 ECI，证据不足时返回未知。
- `consumption-collector.ts` 从已核对的 Worker 模板为隔离采集器投影只读 Secret 和 ConfigMap。
  临时 Pod 使用独立标签、禁用 ServiceAccount token，并排除自动发布凭据。CPU 和内存
  requests/limits 分别为 1 核和 1 GiB。Pod 最多运行 180 秒，最多等待 60 秒后开始读取。
  创建结果未知时停止，已确认创建的 Pod 在退出时按原 UID 清理。清理失败也会阻止成功结果。
- `consumption-hash.ts` 保留对象键排序和数组原顺序的 JSON 哈希。计划仅保留镜像、身份与来源证据。
  ECI 按完整镜像组去重，预算计入保留的预热组。任一镜像组或总组数超出预算时整份拒绝。
- `consumption-diagnostics.ts` 定义 Worker 与主机共有的固定诊断格式。只转发允许的阶段、异常类型及
  格式化错误码，其他错误码记为 `UNRECOGNIZED`。诊断不包含异常正文、堆栈、路径、配置或 Store 数据。

## 固定 Worker 源码

`consumption-producer.ts` 在受保护的工具 checkout 组装实际的 `normal-consumption-worker.ts`。
预览核对派单仓库、受保护 main、工具 SHA 和 Chart 位置。生产核对审批工具 SHA 属于受保护 main 历史，
并使用同一工具 checkout 的 Chart 位置。发布文件的来源 SHA 应先由宿主核对，再交给组装模块。

工具与发布 App 各自回读 exact HEAD 和干净状态。esbuild 只读取与 Git 普通文件对象一致的源码。
Worker 的直接和传递投影模块在两份提交中的对象须相同，且选中路径前的解析候选须在两份提交和两份
工作树中都不存在。工具专用适配器和诊断从受保护工具提交读取。发布前由宿主调用返回的
`requireUnchanged()` 重验两个 checkout、已读取文件和模块解析候选。发现变化时拒绝使用计划。

采集程序从活动 Worker 镜像使用同一原生 Session 与 snapshot 投影，保留配置所用的解析器。
Worker 的产物通过 stdin 传输，诊断为固定格式。Store 连接强制只读、SQL 超时 5 秒，
加载器超时 55 秒。reserve 从只读快照获得状态，不使用领取或加锁路径，也不发起 Kubernetes 请求。

## 手工执行

从受保护的 App 工具 checkout 运行。将 `AGENT_INFRA_CHART_DIR` 指向该 checkout 的
`deploy/ack/chart`，将 `AGENT_INFRA_SOURCE_WORKTREE` 指向候选发布的 App checkout。
生产须提供已审核的 `AGENT_INFRA_PRODUCTION_EXECUTOR_SHA`。预览沿用受保护 main 工作流的
checkout 和提交绑定。将 `AGENT_INFRA_KUBECONFIG` 指向对应环境的私有 kubeconfig。
`DEPLOYMENT_ROOT` 指向私有部署 checkout 的 `agent-infra/` 目录，部署提交须在该仓库的
`origin/main` 历史中。发布文件由 `AGENT_INFRA_RELEASE_FILE` 明确选取；旧冻结格式继续
核对同一部署提交中的 lane、`source.lock.json` 和三组 release manifest。

```bash
node deploy/ack/cache-plan-cli.ts \
  --deployment-root "$DEPLOYMENT_ROOT" --deployment-commit "$DEPLOY_COMMIT" \
  --env "$DEPLOY_ENVIRONMENT" --output "$PLAN_PATH"
```

p1 的部署 checkout 允许原 bootstrap 写入的单个 namespace UID，须与已提交文件的余下字节及
现场 UID 一致。生产同址和分址都使用已核对的 App chart 和 [受保护加载器](runners/PRODUCTION-INSTALLER-SOURCE.md)。
加载器通过 `renderSelectedValues` 渲染已选 App。显式发布沿用原字节；旧冻结格式从已核对的选源生成等价发布文件。
两种文件均在私有目录复查和清理。分址时在 Helm
历史 namespace 渲染，在工作负载 namespace 绑定 Ingress、Worker、Pod 和节点库存。
p1–p5 使用 App 的预览渲染器和已核对的 App chart。未标记槽位的 p1 发布使用 lane 的共享镜像前缀，
显式标记 p1 的发布使用该槽位前缀。其余预览槽位使用各自的槽位镜像发布。部署 checkout 提供预览的
环境、配置和发布数据。镜像源、安装标签、域名或 namespace 不匹配时停止。

宿主只将 Worker 采集程序及请求经 stdin 交给隔离 Pod。两次库存核对、按 UID 清理、部署输入和
App 源码复核通过后，才以 `0600` 排他发布计划。输出路径须在工具、App 和部署 checkout 之外，
已有文件保持原样。`--diagnostics` 增加固定阶段和错误类别。命令输出计划摘要，私有计划只供部署
负责人使用。

预期配置摘要来自 Helm 渲染中 Worker 实际挂载的 Secret，包含 Helm 生成或转换的文件。宿主核对
同一 namespace 下活动 Worker 的配置挂载、Pod UID 和版本。采集器在读取库存前后按同一摘要核对
Pod 投影中全部非隐藏文件，宿主无需读取 Secret。旧配置显式指定外部 Secret 时，使用生成的 Worker
配置数据作为摘要基准。生产旧冻结发布使用外部 Secret 且没有伴随文件挂载时，摘要沿用原外部文件集合。
显式发布和 chart 管理的配置继续核对实际挂载的完整内容；生产手工入口以 `cachePlanWorkerConfiguration` 核对已挂载的伴随文件。

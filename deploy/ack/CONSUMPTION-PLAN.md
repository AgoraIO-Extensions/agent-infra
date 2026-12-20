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

手工宿主入口、私有输入冻结、渲染、集群复核、调用采集程序和排他发布仍由现有部署仓库入口负责。
生产分址仍须经过其受保护安装器。后续迁移这些宿主步骤时，调用方需保留安装器复核及排他写入。

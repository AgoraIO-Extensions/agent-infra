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

本段提供上述模块。手工入口的冻结渲染、Worker 打包、只读 Store 枚举和结果文件交付仍由现有手工
`cache-plan` 使用的宿主接线完成。运行须由部署负责人在正式窗口操作。将 App 源检出固定到发布提交，
指定所选环境的私有输入和 kubeconfig，输出使用仓库外的新文件。生产分址环境的渲染仍要求受保护的
安装器输入。配置、镜像身份或集群目标无法回读时应终止。采集器不会回退到业务 Pod。

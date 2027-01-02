# ADR-0070：预检 Pod 布局回读只比对决定安全与容量的字段

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 5 条（M7）；实现见
[#5507](https://github.com/AgoraIO-Extensions/agent-infra/issues/5507)。规则只在
[工程 Spec「预检 Pod 布局回读」](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#预检-pod-布局回读)维护，本 ADR 只记录
选择它的理由。[ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md) Consequences 中「两周内不删除检查」已由负责人同日撤销
（审计 Q3 第 9 条），文本修改见 [#5511](https://github.com/AgoraIO-Extensions/agent-infra/issues/5511)。

预检 Pod Ready 后，执行器把回读的 Pod 按渲染的完整 spec 逐项投影比对，为平台写入的值逐项归一化，任何差异都以
`EXECUTOR_LAYOUT_DRIFT_*` 拒绝。这项比对此前只在代码中，没有 Spec 条款。已知触发 3 次，都是平台写入的默认值：

- #4093：ECI 追加 not-ready/unreachable 的 `NoExecute` toleration，省略 `tolerationSeconds`；
- #4454：Kubernetes 读回时省略空的 `imagePullSecrets`；
- #5476：ACS 把一个容器的 ephemeral-storage request 提高到 Pod 30Gi 额度的余量并删除其 limit。生产部署 48252643806 因此失败，
  并耗掉了该 ACS tuple 的重试额度。

每次都要再写一条归一化。审计没有找到这项比对拦下真实缺陷的记录。

## 决定

1. 回读只比对决定安全或容量的白名单字段，清单在工程 Spec。白名单之外的字段不读取，平台默认值不再逐项归一化。
2. 白名单以审计列出的字段为基础：镜像 Digest、CPU 与内存的 requests/limits、Pod 与容器 `securityContext`、ServiceAccount 与 token
   挂载、卷、host 字段与 `runtimeClassName`、`env` 与 `envFrom`。另外保留：
   - 容器的 `command`、`args` 与 `lifecycle`：它们和镜像一起决定实际运行的进程和 executor 角色；
   - `volumeMounts`：它决定每个容器能看到哪个卷和工作区子路径，executor 只挂载不含凭据的子路径；
   - `enableServiceLinks`：开启后 Kubernetes 向容器注入额外的环境变量。
3. 漂移仍以 `EXECUTOR_LAYOUT_DRIFT_<类别>` 拒绝，类别沿用 #5475 的名称，错误码不含比对值。两次回读都先做白名单比对，再写启动
   回执或核对测量回执；否则同一处镜像漂移会先以 `STARTUP_RECEIPT_BINDING_INVALID` 或 `CAPACITY_MEASUREMENT_INVALID` 报告，部署
   报告看不到漂移类别。两种回执自身的核对不变。
4. 禁用值与渲染无关：容器不开启 `privileged`、`procMount` 为 `Default`、不增加 capability，渲染与实际 Pod 都不设置
   `runtimeClassName`，Pod 不开启 host 字段。预览测量使用所选 App 的渲染器；如果只比较渲染与回读是否一致，渲染自己声明的特权会
   被放行；渲染声明而实际 Pod 省略的 RuntimeClass 也会让测量归在与渲染不同的运行时配置下。
5. 放置门禁、ServiceAccount/NetworkPolicy/PVC 核对、就绪核对、App 渲染与受保护装配的比对和容量回执核对不变。唯一的例外是固定
   ECS 节点：完整 spec 比对原先顺带核对了 `kubernetes.io/hostname` selector，删除它以后，实际节点名的前缀匹配不足以证明测量
   发生在声明的机器上，因此改为要求实际节点名与声明的 hostname 完全相同。ECI 仍按 virtual-kubelet 前缀核对。
6. 比对由派单提交执行（[ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md)），合入后的下一次派发生效，
   部署已发布的 tag 也一样。

## Considered Options

- **保持完整 spec 比对，按需增加归一化**：每出现一种新的平台写入，就要失败一次生产部署再补一条规则，并且没有拦下过真实缺陷。
- **`env` 只比对 Secret 引用**：`env` 中还有 grant 公钥、模型配置、隔离方式、隔离范围与 executor 绑定，任一被改都会改变 Runtime
  接受谁签发的 grant 或以什么隔离方式运行；多出的变量也可能打开 Runtime 开关。`env` 完全由渲染决定，没有平台写入记录。
- **继续比对 ephemeral-storage**：ACS 按 Pod 额度改写它，比对它就要保留 ACS 专用归一化。容量费用只用 CPU、内存与 PVC 容量；
  容量回执仍按部署资源策略核对回读的资源。
- **删除回读比对，只保留 App 渲染与受保护装配的比对**：那项比对只证明提交给集群的对象正确，不能证明准入后实际运行的 Pod 没有
  host 字段、特权、额外的卷或改过的环境变量。

## Consequences

- #4093、#4454、#5476 三种写入，以及 `nodeSelector`、`tolerations`、`imagePullSecrets`、探针、拉取策略、端口协议、emptyDir 大小、
  PVC `readOnly`、ephemeral-storage 与其他非 CPU/内存资源键，都不再触发布局漂移。普通节点继承调度的放置门禁仍拒绝注入的 selector、
  toleration 与 RuntimeClass。
- 删除只服务完整 spec 比对的归一化：ACS ephemeral-storage 额度与默认值、资源与 emptyDir 的数量别名改写、默认 toleration 过滤、
  空 `imagePullSecrets` 补齐、容器额外字段的默认值表。`withoutAcsStorageDefaultV1` 与 `withoutAcsPodStorageAllowanceV1` 仍用于 runner、
  容量回执与 Worker 业务 Session 的资源核对，保留。
- `deploy/ack/workload-capacity.ts` 只按部署策略核对回执中的资源，没有完整 spec 比对，不改；当时私有入口从 App 源加载，后续[预检容量取源](../../deploy/ack/RUNTIME-PREFLIGHT.md#模板预检缓存状态)按入口区分。
- `EXECUTOR_LAYOUT_DRIFT_IMAGE_PULL_SECRETS` 与 `EXECUTOR_LAYOUT_DRIFT_CONTAINER_KEYS` 不再产生，但留在固定错误码列表中，与部署仓库
  报告保留容量失败时使用的固定列表一致。
- 原决策要求白名单变动先改工程 Spec。现在按[工程边界](../../AGENTS.md#engineering-baseline)判断需要更新的范围。

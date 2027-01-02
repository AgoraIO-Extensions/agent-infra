# 为预览槽位预置 Session ECI 准入

此入口用于发布负责人准备预览 namespace 后，由现有集群安装者预置该槽位的
`MutatingAdmissionPolicy` 和 `MutatingAdmissionPolicyBinding`。两件对象均为
`admissionregistration.k8s.io/v1`，名称为 `agent-infra-preview-<slot>-session-eci`。
模板、命名空间选择器及 Session Pod 限定沿用 [ACK Chart](chart/templates/session-eci-placement.yaml)。

## 安装身份和来源

沿用[预览部署安装](runners/PREVIEW-DEPLOY-INSTALLATION.md)所用的集群安装者身份、
受控本机和原 kubeconfig。该入口适用 Kubernetes 1.36 及以上和与服务端版本匹配的 kubectl。
普通预览部署身份读取平台对象，集群安装者负责写入。入口从当前操作系统用户的既有、仅所有者
可访问的 ACK 安装目录读取原 kubeconfig。该目录须只有一份配置文件，额外路径或多份配置会使
检查停止。使用 [预装入口](PREVIEW-INPUT-INSTALLATION.md#p3-版本化配置包) 已获准的本槽位配置包或同版恢复材料。
计划和执行都将 Kubernetes SelfSubjectReview 的实际用户名和排序后的 groups 与该文件
既有的摘要核对，并绑定原 kubeconfig 与描述文件摘要。入口同时核对配置版本、控制 namespace UID
和现役共享准入 policy UID。
首次写入前用 SelfSubjectAccessReview 核对这次所需的 `create` 和具名 `update` 权限。
已存在且完全匹配的对象只会被读取。批准窗口内保持目标槽位的唯一发布负责人和
无运行中的部署、替换或销毁。namespace 与两件集群对象分属不同 Kubernetes 请求，每次写入前
会重新读目标 namespace 和两件对象。

从按[仓库门禁](../../docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)合入公共 main 的干净 checkout 运行。p3 使用受保护配置包，其他槽位沿原来源合同。
本机使用 Node.js 24 和仓库固定的 pnpm 版本，先执行 `pnpm install --frozen-lockfile`。
入口核对公有 GitHub HTTPS 来源和受保护配置包的摘要，不读取私有 Helm Git、SSH 密钥或已知主机文件。
只从精确配置包读取所选槽位的 lane、安装标记、两份 Helm values 与证书叠层。
公共 Chart 和正式网络探针的 reader、placement parser 检查完整放置配置，包含维护工作负载。
只有显式启用 Agent 和 Session 的 ECI/amd64 放置、Agent 拒绝旧未放置配置且 Session 策略
由集群安装者管理时，才进入供应。

## 执行顺序

1. 由发布负责人按现有[部署工作流](../../docs/architecture/SPEC-ai-native-development-workflow.md#105-预览槽位部署与旧生产验收)
   为所选槽位运行 `prepare-namespace`，取得该次来源和真实 namespace UID。
   已批准的槽位替换使用阶段一回读的 `replacement-prepared` 和其新 UID。保留创建该
   namespace 的原始运行号和 attempt。入口核对受保护记录已绑定新 UID，以及创建它的
   原创建 attempt 已结束，且该运行的最近 attempt 已结束。若同一运行的后续 attempt 补齐
   绑定，继续保留原创建 attempt，受保护记录的 successor UID 作为绑定回执。
2. 在受控本机以 `umask 077` 建立独立的 0700 目录。建立另一个 0600 JSON 审批输入文件，
   写入 `slot`、`executorSha`、`sourceSha`、`privateSha`、`namespaceUid`、
   `installationId`、`branch`、`prepareAttempt`。
   `slot` 显式选 p2 到 p5，`executorSha` 为公共 checkout 的批准提交，`sourceSha`
   为创建所用的候选提交。p3 的 `privateSha` 取包内 `sourceSha`，同时填入包的 `configurationVersion`。
   原安装者在 plan、install 及写入前核对具名来源与本地包。其他槽位的 `privateSha` 为批准的私有 main 提交。`installationId`
   来自该提交所选槽位的安装标记，`branch` 为准备时提交的分支，`prepareAttempt` 的格式为
   `运行号/attempt`。
3. 保持同一 cluster-owner 窗口，在上述公有 checkout 执行以下命令。所有路径用解析后的绝对路径。
   检查计划报告的槽位、UID 和摘要，以及保护目录中记录的源和原对象 UID/resourceVersion，
   再使用该摘要执行。输入文件与计划在本机保护目录保留。两条命令使用同一原描述文件，
   p1 继续沿既有安装入口。

   ```bash
   export AGENT_INFRA_PREVIEW_CONFIGURATION_PACKAGE=/absolute/path/private/inbox/p3-configuration-package.json
   node deploy/ack/preview-session-admission.ts plan "$APPROVAL_FILE" "$PLAN_DIR" "$INPUT_DESCRIPTOR"
   node deploy/ack/preview-session-admission.ts install "$PLAN_DIR" "$APPROVED_PLAN_SHA256" "$INPUT_DESCRIPTOR"
   ```

4. 两件对象按原计划回读后返回 `supplied`。程序原子记录已确认的对象 UID，以 API 端的 UID
   和 resourceVersion 围栏更新。对象删除重建、归属未知、定义漂移或槽位切换会使执行停止。
   原对象与受保护替换记录的旧 namespace UID 和 installation ID 一致时，才可更新其归属。
   已保留 UID 的步骤可在同一排他窗口用原摘要续做。API 明确拒绝时，入口核对同一次 POST 或 PUT 的
   HTTP 状态码和完整 Kubernetes Failure Status，在本机计划目录记录拒绝码。原始诊断只在有界内存中读取。
   纠正拒绝原因后可按原计划续做。响应未知的更新只在原 UID 上回读预期归属并恢复回执。
   若旧版本仍可见，入口返回 `SESSION_ECI_REPLACE_UNKNOWN` 并停止后续写入。未知创建返回
   `SESSION_ECI_CREATE_UNKNOWN`。保留原目录及现场，由原安装者核对。
5. 随后由发布负责人在新回读的 namespace UID 上运行原网络探针的 render/assemble，
   取得对应实际网络行为证据，再进入正常部署。供应回执只确认两件准入对象。
   文件阶段升级如改变有效 NetworkPolicy 摘要，按当前 namespace UID 和新摘要重新采集实际行为证据。

## p2 与 p3 Agent Workload ECI

原安装者按上述受保护流程为每个槽位分别供应 `agent-infra-preview-<slot>-agent-workload-eci`
的 `ValidatingAdmissionPolicy` 和 `ValidatingAdmissionPolicyBinding`。p1 沿用既有入口，
p4、p5 和生产没有这个选项。预装只允许部署身份具名 GET，publisher 和部署身份都无权写这两件对象。

1. 发布负责人核对经独立评审已合入私有 main 的精确提交。所选槽位的 `agentWorkloadScheduling`
   须设置 `enabled: true` 和 `manageAdmissionPolicy: false`。p3 还须显式设置 `compute: eci`，
   p2 可沿用 Chart 的 ECI 默认值。核对三份叠层、lane 与安装标记都指向所选 namespace。
2. 新槽位先按上文取得 `prepare-namespace` 的 UID 和创建 attempt。既有 `ready` 槽位使用实际
   UID、同一安装 ID、原创建 attempt 和分支，`sourceSha` 取本次候选。保持发布、替换和销毁队列空闲。
3. 原安装者用本槽位的描述文件和独立的计划目录执行上文的 `plan` 与 `install`。在上文「执行顺序」第 2 步的审批
   JSON 中增加 `"admission": "agent"`，`slot` 只填 `"p2"` 或 `"p3"`。例如 p3 只供应
   `agent-infra-preview-p3-agent-workload-eci`。按批准摘要核对来源、安装身份、原对象 UID 和
   resourceVersion，回读两件对象的完整定义、Deny、策略引用和安装归属后才接受 `supplied`。
   Session 另用独立审批和计划目录，省略 `admission`。两份计划不能互换。
4. 来源、权限、槽位或安装身份不明、对象漂移和写入结果未知时停止，保留原计划与现场。
   只按上文的拒绝回执或同 UID 回读规则恢复，不能另起计划重发未知写入。
5. 两类准入就绪后，由原发布负责人按[网络探针流程](RUNTIME-PREFLIGHT.md#networkpolicy-证据)采集实际行为证据。
   p3 固定应用首次普通安装按[首次 Prepare 前的网络探针](#首次-prepare-前的网络探针)执行。
   已有候选的原探针路径在 `render`、`probe` 和 `assemble` 都传入 `ACK_NAMESPACE=agent-infra-preview-p3`、
   `ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION=p3` 和指向同一候选清单的 `ACK_RENDERED_MANIFEST_FILE`。
   p3 的 `evidence.json` 在 `namespace.platformAgentAdmissionSha256` 中绑定本槽位、namespace UID、
   安装 ID 和两件对象各自的 UID 与计划摘要。候选与回滚都要按实物再次比对。缺少摘要的旧证据、
   安装或对象身份改变时，停止使用原记录，按上述流程重新测量。准入回执不能替代网络证据。
6. 由受保护部署重新核对本次安装、两件对象及候选与回滚清单。已验证的数据库专用 revision
   可原地升级，保留原 Helm 历史和数据库。成功后核对 Helm revision 与部署回执。

## 首次 Prepare 前的网络探针

本节保留原安装的网络检查。只有[原安装与当前授权](../../docs/agents/development-harness.md#p3-单次发布的双侧核对)均核实后才可办理 p3 的 `install`。先核对 `prepare-namespace` 的创建
attempt、main 分支、应用 `510c6e9f731700ef4689ea7ead376f42ce6974b6`、安装 ID、集群、
实际 namespace UID 和两对 ECI 的安装回执。此时空间仍为 `initializing`，没有 Worker。
由原安装者分别核准探针镜像的可拉取完整引用（含真实 SHA-256）、权限和各节点容量。
使用批准的 kubeconfig 和独占窗口。此处不增加写权限或工作流次数。

本次接续由同一受派发布者在本机独立执行根办理。初领和每条新探针命令由本机发布程序
核对唯一有效派单、原账号及受审原件。执行根须有合入和受评两侧的完整历史。每轮用原意图
核一次本人，再现读关联 PR、同头全部同名 Gate 和受保护 main。初领还要读两份历史和三份文件。
因此初领用 9 读，放置计划中有 N 个节点时，探针另用 `4 × (3 + 6N)` 读。初领时只知道至少
需要一个节点。取得实际放置后按全部节点核算，每轮用当次响应扣除已耗，不能预留其他调用的余额。
余量不明或不足、原件或归属变化、派单撤回或到期即停新动作。已提交的请求沿原号核回，
失答不补发。独立清理只按原准范围办理，不需要重开探针窗口，也不授予切换或封包权。

1. 保留原准备包和回执。按[版本化配置包](PREVIEW-INPUT-INSTALLATION.md#p3-版本化配置包)
   在受保护 inbox 另备 0600 普通包 JSON，固定新版本、配置来源、安装标记、实际 UID、三层 values、
   两端配置模板、具名 `worker-network.mjs`、容量和材料描述。只缺 `.secrets/p3/evidence.json`。
   私有材料仍由原独立来源交付。核对批准的草稿文件 SHA-256 和干净的受审 main 执行器 SHA，
   本地 Git 须含固定应用。使用 Node 24、已安装的仓库依赖和 Helm。下列值来自本次审批。

   ```bash
   umask 077
   export ACK_NAMESPACE=agent-infra-preview-p3 ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION=p3
   export ACK_P3_INITIAL_PACKAGE="$APPROVED_DRAFT" ACK_P3_DRAFT_SHA256="$APPROVED_DRAFT_SHA256"
   export ACK_P3_EXECUTOR_SHA="$EXECUTOR_SHA" ACK_CLUSTER_ID NP_PROBE_IMAGE NP_PROBE_PULL_SECRET
   unset ACK_RENDERED_MANIFEST_FILE ACK_BOOTSTRAP_INPUTS_FILE ACK_ATOMIC_PEER_MANIFEST_FILE
   mkdir -m 700 "$RUN_DIR"
   node deploy/ack/networkpolicy-probe.mjs render --dir "$RUN_DIR" --run-id "$RUN_ID"
   ```

   使用解析后的绝对路径和新的 6 至 12 位小写字母数字 run ID。初装只核
   [已固定的 linux/amd64 子清单和 config](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-8005495298)。
   `NP_PROBE_IMAGE` 须等于受保护草稿的 `images.pullPrefix` 加上
   `/ack-4438-receiver@sha256:149a5a3398faae28915644e6cda909b01b2f7e3dbd30f03b1fed1cfd6e162621`，
   `NP_PROBE_PULL_SECRET` 须等于同槽 `images.pullSecret`，全程保持。探针不创建、读取或删除
   拉取项，不改变普通十镜像的路径。正式项、制品、用途及隔离未另行核准时不得应用清单。
   程序从固定应用提取 Worker
   模板、Service 和网络策略，在不提供应用镜像的情况下读取标签、选择器、放置和出站环境。
   具名模块按安装身份展开并内联容量，正式网络函数生成策略。投影只在内存中使用，
   不能部署，也不证明业务隔离。此时只生成探针清单，不会派发 Prepare。

   仅本次初装 ECI 探针在各节点目标 Deployment 的 `spec.template.metadata.annotations`
   和两类来源 Pod 的 `metadata.annotations` 中生成 `k8s.aliyun.com/eci-auto-imc: "false"`。
   每步探测前后及组装时用原有读回逐件比对 Deployment 和 ReplicaSet 模板、目标 Pod 与两类来源 Pod。
   只允许清单指定的拉取引用、镜像、命令、放置和安全配置，以及已知的 API 默认值。
   缺少关闭注解、开启自动缓存或出现 `k8s.aliyun.com/eci-imc-id` 等显式缓存选择均停止。
   每个 Pod 须运行就绪、无重启，归属链、UID 和运行实例保持一致。运行时 `imageID` 须明确对应
   同仓子清单或其已核 config，不能仅比摘要后缀。缺证、漂移或本步中断时停止测量，保留原目录清退。
   封包复核每步与本组运行记录及清理回执的对应。清理回执只覆盖探针对象。
   原生事件、实际取件渠道、缓存终态及费用由原组另核。

   仅本次 p3 首装临时 ECI 探针按 [#6177](https://github.com/AgoraIO-Extensions/agent-infra/issues/6177)
   核对容忍项。清单、摘要和两层模板保留首条 provider 容忍项，随后依次为 `node.kubernetes.io/not-ready`、
   `node.kubernetes.io/unreachable` 的 `Exists`、`NoExecute` 和数值 `tolerationSeconds: 300`。
   每个节点的目标和两个来源 Pod 须全部相符，或三者的后两项均仅含原序的 `key`、`operator`、`effect`。
   后一种形态下，这两类污点没有定时驱逐保证，不补秒数。实际形态绑定每个 Pod 的运行身份，
   混用或中途变化即停。原安装者仍须按下文的创建 UID 和末次资源版本条件清退并核空。

2. 保持上述环境。按原[探针计划](RUNTIME-PREFLIGHT.md#networkpolicy-证据)复核
   `run.json` 和每个 `manifests/n<索引>/`。对每个节点按获批操作应用目标 Deployment、
   两个来源 Pod 和原策略，确认就绪后依次记录。`retire-policy` 的 `--step` 指下一步。
   该命令只撤下本节点上一阶段测得的策略。回执须为 `absent` 且名称、UID 与上一阶段一致，
   才能按原许可应用下一条策略。deny 时只留临时拒绝策略，恢复时只留重建的原策略。

   ```bash
   node deploy/ack/networkpolicy-probe.mjs probe --dir "$RUN_DIR" --node "$INDEX" --step allow
   node deploy/ack/networkpolicy-probe.mjs probe --dir "$RUN_DIR" --node "$INDEX" --step nonWorker
   node deploy/ack/networkpolicy-probe.mjs retire-policy --dir "$RUN_DIR" --node "$INDEX" --step deny
   # 核实原策略撤下回执后，应用 policy-deny.yaml 并回读
   node deploy/ack/networkpolicy-probe.mjs probe --dir "$RUN_DIR" --node "$INDEX" --step deny
   node deploy/ack/networkpolicy-probe.mjs retire-policy --dir "$RUN_DIR" --node "$INDEX" --step recovery
   # 核实临时拒绝策略撤下回执后，重新应用 policy-original.yaml 并回读
   node deploy/ack/networkpolicy-probe.mjs probe --dir "$RUN_DIR" --node "$INDEX" --step recovery
   ```

3. 全部节点完成后在清理前 assemble，独立复核其 `evidenceSha256`、有效期和观测结果。
   `assemble` 从 `observedAt` 起算，默认及上限均为 7 天。获批期限更短时用
   `--valid-hours` 指定正小时数，可用小数。以实证中的 `expiresAt` 和原许可截止取早。
   沿原 UID 清理流程确认所有对象消失，保留清理回执。再将同一份证据原样加入草稿，
   `APPROVED_PACKAGE` 必须是同一 inbox 内的新路径。

   ```bash
   node deploy/ack/networkpolicy-probe.mjs assemble --dir "$RUN_DIR"
   node deploy/ack/networkpolicy-probe.mjs cleanup --dir "$RUN_DIR"
   node deploy/ack/networkpolicy-probe.mjs seal --dir "$RUN_DIR" \
     --evidence-sha256 "$EVIDENCE_SHA256" --out "$APPROVED_PACKAGE"
   ```

   切换、正常及中止清理都用原目录。清理核对原集群和空间 UID、运行标签、对象类型、名称及归属，
   比对已有探测记录。中止时尚未取样的对象以本次清单和运行标签列表确定 UID。逐件向服务端提交
   带 UID 和最后回读的资源版本前提的前台删除，再按名核实消失。任何同名替换、冲突、失联或
   结果不明均停止，保留原目录、请求记录和回执，由原组按原号核对。禁止重投、按名强删或换目录续跑。
   中止也要清理，清理不依赖草稿仍可用、探测通过或证据仍有效。缺少逐项回执不得封包。

4. 原安装者按原条件更新入口投递，核对回读版本和 seal 输出的整包 `packageSha256`。
   普通 deploy 在 GitHub 的 Prepare 镜像步骤前锁定此包。子运行、十镜像和自动 Mirror 通过后，
   Apply 先做初始化和材料持久化，再进入 Helm。pending 和 final
   各从真实挂载读取两端模块、网络声明及断言，核对受保护归档、实际镜像替换、准入对象、
   选择器、有效出站和可落节点，继续通过原完整门禁。不得事后替换证据或换包。

来源、归属、模板、权限、镜像或节点变化，证据缺项、过期或清理不明时立即停止发布。
保留受保护目录，由原负责人按原窗口处置遗留探针。不得用关闭配置的放置清单、占位镜像、
试部署或已装 Worker 填补输入。现场探测、清理及普通部署复核回执另行验收。

初装在镜像前预读、发布输入和 Apply 中均从同包实证取时限，与原 p3 截止取早，恰到即停新写。
Apply 在需要时先建立部署绑定，再做两次撤下状态读取。绑定、空间 hold、状态授权、初始标记、
证书恢复、空间 ready 和安装材料 Secret 每次新写前都再看时钟，包含已有绑定或标记时的继续步骤。
pending 和 final 在挂载复核前后沿用同一截止。Registry 拉取 Secret、模板预检及其资源创建和模型提交、
状态标记、证书恢复、数据库与业务 Helm 操作、Helm 测试各自在新写前复核。
已发出的请求、已经启动的 Helm 命令及控制器在途工作不能由此撤回。沿原运行号和 attempt
继续结果回读、已知归属的清理及状态对账。超时或结果不明时保留原记录，不重派、不补造成功回执。

携带本次实证的后续候选与撤下仍要求同一应用、同一受保护执行器和原 Prepare。
阶段变化时普通文件（包括实证字节）须保持一致。主线前移后能回读祖先运行，不代表新派发可复用它。
原恢复条件和派发限制继续适用。

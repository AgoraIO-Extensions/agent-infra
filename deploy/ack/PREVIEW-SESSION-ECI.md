# 为预览槽位预置 Session ECI 准入

此入口用于发布负责人准备预览 namespace 后，由现有集群安装者预置该槽位的
`MutatingAdmissionPolicy` 和 `MutatingAdmissionPolicyBinding`。两件对象均为
`admissionregistration.k8s.io/v1`，名称为 `agent-infra-preview-<slot>-session-eci`。
模板、命名空间选择器及 Session Pod 限定沿用 [ACK Chart](chart/templates/session-eci-placement.yaml)。

## 安装身份和来源

沿用 `agent-infra/runners/install.sh preview-deploy` 所用的集群安装者身份、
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

从经独立评审已合入公共 main 的干净 checkout 运行。p3 使用受保护配置包，其他槽位沿原来源合同。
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
   p3 的 `render`、`probe` 和 `assemble` 都传入 `ACK_NAMESPACE=agent-infra-preview-p3`、
   `ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION=p3` 和指向同一候选清单的 `ACK_RENDERED_MANIFEST_FILE`。
   p3 的 `evidence.json` 在 `namespace.platformAgentAdmissionSha256` 中绑定本槽位、namespace UID、
   安装 ID 和两件对象各自的 UID 与计划摘要。候选与回滚都要按实物再次比对。缺少摘要的旧证据、
   安装或对象身份改变时，停止使用原记录，按上述流程重新测量。准入回执不能替代网络证据。
6. 由受保护部署重新核对本次安装、两件对象及候选与回滚清单。已验证的数据库专用 revision
   可原地升级，保留原 Helm 历史和数据库。成功后核对 Helm revision 与部署回执。

# 为预览槽位预置 Session ECI 准入

此入口用于发布负责人准备预览 namespace 后，由现有集群安装者预置该槽位的
`MutatingAdmissionPolicy` 和 `MutatingAdmissionPolicyBinding`。两件对象均为
`admissionregistration.k8s.io/v1`，名称为 `agent-infra-preview-<slot>-session-eci`。
模板、命名空间选择器及 Session Pod 限定沿用 [ACK Chart](chart/templates/session-eci-placement.yaml)。

## 安装身份和来源

沿用私有 Helm 仓库 `agent-infra/runners/install.sh preview-deploy` 所用的集群安装者身份、
受控本机和原 kubeconfig。该入口适用 Kubernetes 1.36 及以上和与服务端版本匹配的 kubectl。
普通预览部署身份读取平台对象，集群安装者负责写入。安装前用 Kubernetes SelfSubjectReview
核对批准的安装身份，用 SelfSubjectAccessReview 核对初始供应所需的两种 `create` 权限及
换 UID 时的具名 `update` 权限。已存在且完全匹配的对象只会被读取。批准窗口内保持目标槽位的唯一发布负责人和
无运行中的部署、替换或销毁。namespace 与两件集群对象分属不同 Kubernetes 请求，每次写入前
会重新读目标 namespace 和两件对象。

从经独立评审已合入公共 main 的干净 checkout 运行。预先从公有仓库更新本地 main 对象，
并在现有私有 Helm checkout 获取独立评审后合入私有 main 的已批准提交。
本机使用 Node.js 24 和仓库固定的 pnpm 版本，先执行 `pnpm install --frozen-lockfile`。
入口从公有 GitHub HTTPS 和私有 Helm SSH 的 canonical remote 核对来源，忽略本地 Git URL 重写，
只从精确私有 Git 对象读取所选槽位的 lane、安装标记
和两份 Helm values。只有显式启用 Agent 和 Session 的 ECI/amd64 放置、Agent 拒绝旧未放置
配置且 Session 策略由集群安装者管理时，才进入供应。渲染调用本次公共 Chart，
原网络探针 reader 和 placement parser 检查其输出及回读。

## 执行顺序

1. 由发布负责人按现有[部署工作流](../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)
   为所选槽位运行 `prepare-namespace`，取得该次来源和真实 namespace UID。
   已批准的槽位替换使用阶段一回读的 `replacement-prepared` 和其新 UID。保留创建该
   namespace 的原始运行号和 attempt，重复查询不会改变原创建者。
2. 在受控本机以 `umask 077` 建立独立的 0700 目录。建立另一个 0600 JSON 审批输入文件，
   写入 `slot`、`executorSha`、`sourceSha`、`privateSha`、`namespaceUid`、
   `installationId`、`installer`、`branch`、`prepareAttempt`。
   `slot` 显式选 p1 到 p5，`executorSha` 为公共 checkout 的批准提交，`sourceSha`
   为创建所用的候选提交，`privateSha` 为批准的私有 main 提交。`installationId`
   来自该提交所选槽位的安装标记，`installer` 来自获准的集群安装身份，
   `branch` 为准备时提交的分支，`prepareAttempt` 的格式为 `运行号/attempt`。
3. 保持同一 cluster-owner 窗口，在上述公有 checkout 执行以下命令。所有路径用解析后的绝对路径。
   检查计划报告的槽位、UID 和摘要，以及保护目录中记录的源和原对象 UID/resourceVersion，
   再使用该摘要执行。输入文件与计划在本机保护目录保留。

   ```bash
   export AGENT_INFRA_KUBECONFIG="$INSTALLER_KUBECONFIG"
   export AGENT_INFRA_HELM_ROOT="$HELM_CHECKOUT"
   node deploy/ack/preview-session-admission.ts plan "$APPROVAL_FILE" "$PLAN_DIR"
   node deploy/ack/preview-session-admission.ts install "$PLAN_DIR" "$APPROVED_PLAN_SHA256"
   ```

4. 两件对象按原计划回读后返回 `supplied`。返回错误或丢失命令回执时保留原目录，
   在同一排他窗口核对现场并以原摘要续做。程序用保护目录中的对象 UID 追踪已确认的
   写入，以 API 端 UID 和 resourceVersion 围栏更新。原对象删除重建、归属未知、定义漂移
   或已切换槽位时停止，记录失败。既有对象只有在本入口记录的旧 UID 等于受保护替换记录
   且 installation ID 一致时才可更新归属。无法核对这些记录的旧对象须由原安装者重新核实。
5. 随后由发布负责人在新回读的 namespace UID 上运行原网络探针的 render/assemble，
   取得对应实际网络行为证据，再进入正常部署。供应回执只确认两件准入对象。
   文件阶段升级如改变有效 NetworkPolicy 摘要，按当前 namespace UID 和新摘要重新采集实际行为证据。

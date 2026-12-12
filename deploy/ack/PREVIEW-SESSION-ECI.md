# 为预览槽位预置 Session ECI 准入

此入口用于发布负责人准备预览 namespace 后，由现有集群安装者预置该槽位的
`MutatingAdmissionPolicy` 和 `MutatingAdmissionPolicyBinding`。两件对象均为
`admissionregistration.k8s.io/v1`，名称为 `agent-infra-preview-<slot>-session-eci`。
模板、命名空间选择器及 Session Pod 限定沿用 [ACK Chart](chart/templates/session-eci-placement.yaml)。

## 安装身份和来源

沿用私有 Helm 仓库 `agent-infra/runners/install.sh preview-deploy` 所用的集群安装者身份、
受控本机和原 kubeconfig。该入口适用 Kubernetes 1.36 及以上和与服务端版本匹配的 kubectl。
普通预览部署身份读取平台对象，集群安装者负责写入。入口从当前操作系统用户的既有、仅所有者
可访问的 ACK 安装目录读取原 kubeconfig。该目录须只有一份配置文件，额外路径或多份配置会使
检查停止。使用 [预装入口](PREVIEW-INPUT-INSTALLATION.md#输入) 已获准的本槽位原描述文件。
计划和执行都将 Kubernetes SelfSubjectReview 的实际用户名和排序后的 groups 与该文件
既有的摘要核对，并绑定原 kubeconfig 与描述文件摘要。入口同时核对描述文件的槽位、私有
main、控制 namespace UID 和现役共享准入 policy UID。
首次写入前用 SelfSubjectAccessReview 核对这次所需的 `create` 和具名 `update` 权限。
已存在且完全匹配的对象只会被读取。批准窗口内保持目标槽位的唯一发布负责人和
无运行中的部署、替换或销毁。namespace 与两件集群对象分属不同 Kubernetes 请求，每次写入前
会重新读目标 namespace 和两件对象。

从经独立评审已合入公共 main 的干净 checkout 运行。预先从公有仓库更新本地 main 对象，
并在现有私有 Helm checkout 获取独立评审后合入私有 main 的已批准提交。
本机使用 Node.js 24 和仓库固定的 pnpm 版本，先执行 `pnpm install --frozen-lockfile`。
入口核对公有 GitHub HTTPS 来源和既有私有 Helm checkout 的 `origin`，使用现有部署 SSH
密钥和已知主机文件，以描述文件原值核对仓库、公钥指纹和主机信任。Git URL 或 SSH 重写
无法改变已核对的来源。计划绑定该来源和主机信任摘要。
只从精确私有 Git 对象读取所选槽位的 lane、安装标记、两份 Helm values 与证书叠层。
公共 Chart 和正式网络探针的 reader、placement parser 检查完整放置配置，包含维护工作负载。
只有显式启用 Agent 和 Session 的 ECI/amd64 放置、Agent 拒绝旧未放置配置且 Session 策略
由集群安装者管理时，才进入供应。

## 执行顺序

1. 由发布负责人按现有[部署工作流](../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)
   为所选槽位运行 `prepare-namespace`，取得该次来源和真实 namespace UID。
   已批准的槽位替换使用阶段一回读的 `replacement-prepared` 和其新 UID。保留创建该
   namespace 的原始运行号和 attempt。入口核对受保护记录已绑定新 UID，以及创建它的
   原创建 attempt 已结束，且该运行的最近 attempt 已结束。若同一运行的后续 attempt 补齐
   绑定，继续保留原创建 attempt，受保护记录的 successor UID 作为绑定回执。
2. 在受控本机以 `umask 077` 建立独立的 0700 目录。建立另一个 0600 JSON 审批输入文件，
   写入 `slot`、`executorSha`、`sourceSha`、`privateSha`、`namespaceUid`、
   `installationId`、`branch`、`prepareAttempt`。
   `slot` 显式选 p2 到 p5，`executorSha` 为公共 checkout 的批准提交，`sourceSha`
   为创建所用的候选提交，`privateSha` 为批准的私有 main 提交。`installationId`
   来自该提交所选槽位的安装标记，`branch` 为准备时提交的分支，`prepareAttempt` 的格式为
   `运行号/attempt`。
3. 保持同一 cluster-owner 窗口，在上述公有 checkout 执行以下命令。所有路径用解析后的绝对路径。
   检查计划报告的槽位、UID 和摘要，以及保护目录中记录的源和原对象 UID/resourceVersion，
   再使用该摘要执行。输入文件与计划在本机保护目录保留。两条命令使用同一原描述文件，
   p1 继续沿既有安装入口。

   ```bash
   node deploy/ack/preview-session-admission.ts plan "$APPROVAL_FILE" "$PLAN_DIR" "$INPUT_DESCRIPTOR"
   node deploy/ack/preview-session-admission.ts install "$PLAN_DIR" "$APPROVED_PLAN_SHA256" "$INPUT_DESCRIPTOR"
   ```

4. 两件对象按原计划回读后返回 `supplied`。程序原子记录已确认的对象 UID，以 API 端的 UID
   和 resourceVersion 围栏更新。对象删除重建、归属未知、定义漂移或槽位切换会使执行停止。
   原对象与受保护替换记录的旧 namespace UID 和 installation ID 一致时，才可更新其归属。
   已保留 UID 的步骤可在同一排他窗口用原摘要续做。若 API 对本次创建返回明确拒绝，入口
   核对同一次 POST 的 HTTP 状态码与完整 Kubernetes Failure Status，支持标准 JSON 尾换行。
   两者相符时，入口原子记录拒绝码并返回 `SESSION_ECI_CREATE_REJECTED`。原始诊断只在有界内存中读取。纠正拒绝原因后，
   可按原计划重试尚未创建的对象。缺少可信写入或拒绝回执时，状态保持未知，入口返回
   `SESSION_ECI_CREATE_UNKNOWN` 并停止后续写入。此时保留原目录及现场，由原安装者核对。
5. 随后由发布负责人在新回读的 namespace UID 上运行原网络探针的 render/assemble，
   取得对应实际网络行为证据，再进入正常部署。供应回执只确认两件准入对象。
   文件阶段升级如改变有效 NetworkPolicy 摘要，按当前 namespace UID 和新摘要重新采集实际行为证据。

## p2 Agent Workload ECI

p2 复用上述保护路径供应 `agent-infra-preview-p2-agent-workload-eci` 对应的
`ValidatingAdmissionPolicy` 和 `ValidatingAdmissionPolicyBinding`。
原发布负责人先让私有 Helm 配置从独评合入的精确 main 提交显式启用 p2 Agent ECI 并设置
`agentWorkloadScheduling.manageAdmissionPolicy: false`，再协调现有集群安装者执行上述
`plan` / `install` 命令。在审批 JSON 增加 `"admission": "agent"`，`slot` 固定为 `"p2"`。
该选择只安装 Agent 策略和绑定，Session 供应沿用独立计划。

新槽位使用准备回执中的 UID。既有 `ready` p2 使用实际 UID、同一安装 ID、原 namespace 创建
attempt 和同一分支，`sourceSha` 取本次候选。安装窗口须保持槽位发布、替换和销毁队列空闲。
已有数据库专用 revision 的槽位可以这样原地部署，保留原 Helm 历史和数据库。
安装者按同一计划回读精确 UID、原对象版本和完整定义，无法确认的写入沿上述未知响应流程处理。
预览 writer 通过现有具名 GET 读取两件对象。该授权由既有输入预装创建，无需为 publisher 或 writer
添加集群写权限。成功回执之后由原发布负责人进行受保护部署，再核对 Helm revision 和部署回执。

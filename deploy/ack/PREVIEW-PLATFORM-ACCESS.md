# p1 平台对象安装

p1 原集群安装器负责以下六件集群对象。模板沿用当前 [ACK Chart](chart/Chart.yaml)。

| 对象 | 名称 |
| --- | --- |
| MutatingAdmissionPolicy 和 MutatingAdmissionPolicyBinding | `agent-infra-preview-p1-session-eci` |
| ValidatingAdmissionPolicy 和 ValidatingAdmissionPolicyBinding | `agent-infra-preview-p1-agent-workload-eci` |
| ClusterRole 和 ClusterRoleBinding | `agent-infra-preview-p1-operations` |

安装器先核对受保护的 Chart、p1 部署仓库输入和集群身份，再调用
`installP1PreviewPlatformAccess(target, chart, work, env, kube)`。传入 p1 的 `id`、`namespace` 和 `laneRoot`，
以及私有工作目录和同一身份与端点绑定的 kubectl 适配器。同步适配器直接返回标准输出，异步适配器返回 Promise。
每条命令都要成功才能继续，适配器在失败时抛异常。
投影只使用 p1 的两层 Helm values 和上述 Chart 模板，沿用旧安装器为固定六件对象设置的 Helm 参数。

安装逐件读取、创建或替换，再重新读取已安装对象。内容一致时不写入。只有安装器已持有且未删除的对象可以替换，
替换携带读取到的 `resourceVersion`。创建、替换或回读失败会终止本次调用，写入响应不明时不重放。
回读同时核对归属、内容以及已存在对象的 UID。Helm 持有的对象、错误目标和其他安装器的对象均拒绝。

`verifyP1PreviewPlatformAccess` 只读核对固定六件对象。普通预览部署仍用 `verifyPreviewPlatformAccess` 按槽位、Worker
配置、安装身份和网络策略证据执行原有只读验证。[runner 安装步骤](runners/PREVIEW-DEPLOY-INSTALLATION.md)
在两组准入及五个探针通过后，使用同一异步客户端完成这六件安装和回读。

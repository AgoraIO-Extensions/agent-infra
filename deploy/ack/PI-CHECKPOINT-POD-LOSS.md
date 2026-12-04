# 隔离 ACK 的 Pi 工作区检查点故障验收

本入口用于 [#4992](https://github.com/AgoraIO-Extensions/agent-infra/issues/4992) 的两个 Pod 丢失时点。
原发布方在 p1 隔离窗口完成同源部署、Apply/Verify，并回填 App 提交、Helm revision、namespace UID、
各实际镜像摘要和 [S3 Adapter 契约回执](../../docs/architecture/FILE-storage-deployment.md#会话工作区检查点)。
验收人员使用该窗口的现有受保护 Kubernetes 身份和 Platform DB 只读服务。
只读身份限定于本次精确查询使用的会话、执行和事件表，沿原凭据路径注入。
验收入口只请求已批准的权限，权限不足时交回原发布方。

## 提交与绑定

1. 选择专用 Pi Agent、具名测试主体和两个独立 Session。使用真实 Task API 提交每一轮一次并保存其 Task ID
   和固定幂等键。通过原 Task GET 或 SSE 取回关联的 Session 和 Execution，等待原 Runtime 投递。
   轮中样本先完成一轮，记录上一轮的已确认序号、合成文件哈希和原输出。被丢失的轮次须先产生可读的
   模型增量，再持续执行一段足以捕获边界的合成任务。轮末样本也用可持续执行的合成任务，
   让验收人员能够在完成前核实受理并布置检查点确认后的短暂等待。
2. 用原方的部署及精确只读证据制作单样本输入。按实际 Session allocation 填写
   `agentId`、`actorId`、`sessionId`、`sandboxId`、`sessionGeneration`、`resourceFence` 和旧 `podUid`。
   用正式发布回执填写 `namespaceUid`、`sourceSha`、`revision` 与 Host `hostImageDigest`。
   用原业务受理和检查点绑定填写 `executionId`、`baseSequence` 与本轮 `sequence`。
   `boundary` 为 `midturn` 或 `after-confirm`，数值字段用 JSON 整数。
3. 把输入保存为 0600 的 JSON，给每个样本准备独有 0700 回执目录。发布负责人将已有的 Kubernetes
   凭据路径通过 `AGENT_INFRA_KUBECONFIG` 传入，将已有 libpq 服务名和文件绝对路径通过
   `PGSERVICE`、`PGSERVICEFILE` 传入。由受保护执行位置运行固定源码中的 Node 24 入口。

   ```bash
   node deploy/ack/pi-checkpoint-pod-loss.ts "$binding_file" "$receipt_directory"
   ```

## 判定和取证

- 入口二次回读正式 p1 namespace UID、部署版本、原 Pod 及原执行，并核对 RuntimeHost 启动时的
  Downward API namespace 和 Pod UID。入口只操作已绑定的 Pi 检查点 Pod，旧 Pod 缺少该可信投影时停止。
  轮中要求真实 Runtime 文本增量和原执行所需序号高于当前确认的基序号。
  轮末要求 Platform 已持久确认本轮序号、原执行仍未上报终态，以及原 Host 在确认后的等待证明。
- 原容器专有的临时卷保存一次意图与一次确认，文件只含身份、序号与截止时间。Host 仅在原轮
  `saved` 回执后等待，最长 20 秒，超时即沿正常路径报告原终态。原边界已过、Pod 被替换、
  版本变化或证据不足时结束本次采样。确认期间只向旧 Pod 发一个带 UID 和 resourceVersion
  前置条件的无宽限删除请求。保留私有的 `delete-attempt.json` 和可用的 `delete-accepted.json`。
- 删除调用结果不明时按原 UID 和实际容器状态查询清楚，不重新发送。Kubernetes 接受请求仅证明提交。
  现场还须确认旧运行实例已消失，Worker 沿原 allocation 产生新 UID，生产恢复 init 与 Host 共同确认
  基线或本轮的链摘要和序号。保留新旧 UID、证据次序和实际工作目录文件的 SHA-256 及字节数。
- 在原 Task、原 Session 和原 Execution 上对账。轮中应报告 `evidence_missing`，在现行恢复预算
  届满后失败，恢复的已完成轮次数据完整。轮末应恢复原终态和原事件，Worker 确认原事件游标。
  任一时点都核对原业务投递只有一次，并用该样本的模型请求和合成副作用计数核对没有重放。
  若轮中在丢失前已确认本轮，或无法核实两侧证据时序，记录为未命中。
- 两时点分开记录样本和结果。归档包含的数据类别、缓存排除、超限和跨会话拒绝按主 Issue
  从实际部署另取回执。公开汇总只保留结果、版本、时序、计数和必要摘要。完整日志和回执留在
  受保护目录，禁止输出文件内容、会话正文、凭据或签名地址。

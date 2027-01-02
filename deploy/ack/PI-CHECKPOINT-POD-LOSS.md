# 隔离 ACK 的 Pi 工作区检查点故障验收

本页只记录原 p1 的 Pi 存储专项。不作为 [1.0 Codex 发布](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)前置。

本入口用于 [#4992](https://github.com/AgoraIO-Extensions/agent-infra/issues/4992) 的两个 Pod 丢失时点。
原发布方在 p1 隔离窗口完成同源部署、Apply/Verify，并回填 App 提交、Helm revision、namespace UID、
各实际镜像摘要和 [S3 Adapter 契约回执](../../docs/architecture/FILE-storage-deployment.md#会话工作区检查点)。
使用包含专用验收入口的同源 App、RuntimeHost 与 Worker 镜像，并新建本次的 p1 检查点 Pod。
故障注入由受保护 main 的 `Deploy preview` 执行 `accept`，与 p1 部署和销毁共用槽位队列。
它使用现有预览 Kubernetes 身份和发布方供应的专用 PostgreSQL 只读角色。
该角色仅能读取验收所需的 Agent 创建记录、Session、执行、Sandbox 和事件。
验收执行器按固定 SHA-256 校验 `psql` 和 libpq 发行包，并在 runner 的临时目录解包。
受保护执行器回读 p1 PostgreSQL 控制器、Pod UID 和容器，再经 Kubernetes API 为数据库 TCP 5432 建立仅限
runner 回环的临时隧道，并在使用前后复核身份。客户端在同一连接上按 p1 Service DNS 完成 `verify-full`
后才进行 SCRAM。发布方核准现场证书和专用登录。CA 和口令仅写入 runner 的 0600 临时文件，退出时清理。

## 部署装配

在隔离槽位的 Helm values 中，以 `postgres.tlsSecretRef.name` 引用同一 workload namespace 内
具有 `tls.crt`、`tls.key` 的服务端 Secret。证书 SAN 包含实际使用的 PostgreSQL Service DNS。
以 `postgres.tlsReadOnly.user`、`postgres.tlsReadOnly.database` 声明验收专用角色与 Platform 数据库。
PostgreSQL 16 及以上版本通过同一端口提供 TLS，并在原数据卷 HBA 规则前限制该角色只能从服务端
回环通过 TLS、使用 SCRAM 连接该库。由原数据库供应链创建专用角色并授予验收所需列的 SELECT，
回读普通客户端连接和专用身份的拒绝路径。撤除专用 HBA 之前先禁用该角色登录。
服务端证书 Secret、验收执行器只读登录 Secret 及
[API 文件存储凭据 Secret](../../docs/architecture/FILE-storage-deployment.md#生产部署装配)
分别沿各自的具名路径供应。

## 提交与绑定

1. 由原发布方登记专用验收应用主体和两个独立样本。按正式应用验收流程用该主体经 API 创建专用 Pi Agent，
   并通过真实 Task API 在两个独立 Session 中提交原执行。每轮仅提交一次，保存 Task ID 和固定幂等键。
   通过原 Task GET 或 SSE 取回关联的 Session 和 Execution，等待原 Runtime 投递。
   轮中样本先完成一轮，记录上一轮的已确认序号、合成文件哈希和原输出。被丢失的轮次须先产生可读的
   模型增量，再持续执行一段足以捕获边界的合成任务。轮末样本也用可持续执行的合成任务，
   让验收人员能够在完成前核实受理并布置检查点确认后的短暂等待。
2. 用原方的部署及精确只读证据制作单样本输入。按实际 Session allocation 填写
   `agentId`、`actorId`、`sessionId`、`sandboxId`、`sessionGeneration`、`resourceFence` 和旧 `podUid`。
   用正式发布回执填写 `namespaceUid`、`sourceSha`、`revision` 与 Host `hostImageDigest`。
   用原业务受理和检查点绑定填写 `executionId`、`baseSequence` 与本轮 `sequence`。
   `boundary` 为 `midturn` 或 `after-confirm`，数值字段用 JSON 整数。
3. 原发布方供应独立的 `agent-infra-preview-control/p1-pi-checkpoint-readonly` Opaque Secret。
   名称须与标签 `agent-infra.agora.io/preview-input` 的值一致。唯一数据键为 `pi-checkpoint-readonly.json`，
   包含 `schemaVersion: 1`、`host`、`port: 5432`、`database`、`user`、`password` 与服务端信任链
   `caCertificate`。主机限 p1 PostgreSQL Service DNS。供应后回读其 UID 与 resourceVersion。
4. 原发布方在受保护的 `p1-input-source` 中更新 `task-acceptance.json`，加入一个
   `piCheckpointPodLoss` 样本。其 `applicationId` 是部署登记的专用应用稳定 ID，与 `actorId` 相同。
   `binding` 使用第 2 步的运行绑定，`expiresAt` 为距执行至多 30 分钟的绝对 UTC 毫秒时间。
   `databaseSecret` 记录专用 Secret 的 `uid` 和 `resourceVersion`，两个字段均为字符串。
   用同源代码的 `previewPiCheckpointSampleSha256` 对只含此样本的 JSON 计算摘要，
   选择 `p1` 和 `accept`，将摘要填入 `pi_checkpoint_sample_sha256` 后发起队列请求。
   专用模式只准首次 attempt，且归档内不能同时指定 `recheck`。样本须与排队时的摘要精确匹配。
   归档绑定槽位、运行编号、attempt、私有提交和摘要，仅携带专用 Secret 的引用。
   受保护执行器核对样本和实际部署后单独读取绑定版本的 Secret。省略摘要时执行原四模板验收或原样本复核。

## 判定和取证

- 入口回读正式 p1 namespace UID、部署版本、原 Pod 及原执行，并核对 RuntimeHost 启动时的
  Downward API namespace 和 Pod UID。持久化的 Agent API 创建主体与 Session 主体均须精确匹配登记的
  应用类型和稳定 ID。旧 Pod 缺少可信投影时停止。
  轮中要求真实 Runtime 文本增量和原执行所需序号高于当前确认的基序号。
  轮末要求 Platform 已持久确认本轮序号、原执行仍未上报终态，以及原 Host 在确认后的等待证明。
- 原容器专有的临时卷保存一次意图与一次确认，文件只含身份、序号与截止时间。Host 仅在原轮
  `saved` 回执后等待，最长 20 秒，超时即沿正常路径报告原终态。原边界已过、Pod 被替换、
  版本变化或证据不足时结束本次采样。记录 `delete-attempt` 后，入口再次读回原执行、确认序号、
  旧 Pod、安装归属和有效时窗。条件仍成立时，才发出一次带旧 UID 和 resourceVersion 的无宽限
  删除请求。Kubernetes 确认受理时记录 `delete-accepted`，两项记录保留在本次运行的 p1 受保护日志。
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

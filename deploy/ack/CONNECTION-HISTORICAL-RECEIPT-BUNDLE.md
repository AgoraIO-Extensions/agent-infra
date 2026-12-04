# ACK 历史撤销回执 bundle

本入口装配 Connection 受控交付的原始签名文件。来源批准、验签及归档遵循
[Connection 历史回执合同 §3–4](../../docs/architecture/SPEC-connection-historical-revocation-receipt.md#3-受控交付与-platform-归档)。

## 准备和部署

1. Connection 发布负责人经受控渠道提供原始文件。部署负责人保留原字节与交付审计。
   文件名必须是 `chr-<小写 UUIDv4>.jws`，内容是原始 ASCII compact JWS，无空白或换行，每文件最多
   8192 字节。完整 bundle 不能为空，初始化上限为 4096 个文件和 1 MiB 正文，仍须满足 ConfigMap 容量限制。
2. 在受控目录计算摘要。使用本次发布的 API 镜像构建产物运行
   `node /app/dist/connection-historical-revocation-bundle.mjs digest <受控普通文件目录>`。
   SHA-256 的输入以 ASCII `connection-historical-revocation-bundle-v1` 和一个 NUL 字节开始，
   然后按文件名升序依次追加文件名、NUL、原始文件字节、NUL。摘要覆盖完整 bundle，用于完整性校验。
3. 通过已批准的交付入口，在 **API workload namespace** 预创建一个具名
   `immutable: true` ConfigMap。只在 `data` 中按文件名保存原始 JWS 字符串。生产受保护执行器的
   专用材料字段和具名创建流程见[生产部署 runbook](PRODUCTION-DEPLOY.md#历史撤销回执-bundle)。
   正文留在交付路径，Git、values、工单和日志只记录必要的引用、摘要和审计信息。
4. 在获准的部署配置中填写 `connectionHistoricalRevocationReceiptBundle.configMapName`
   和 `contentDigest`。预检只读核对目标 namespace、资源名称、不可变标记和完整摘要。
   Pod 初始化程序使用同一 API 镜像验证 ConfigMap 快照，通过后原子发布普通文件。API 只读挂载
   `/run/agent-infra/connections/history`，原始投影由初始化程序读取。

## 更新与回退

新增或移除文件时发布一个新名称的不可变 ConfigMap，核对完整新摘要，更新引用后走正常滚动发布。
保留运行中或可回退 revision 所引用的对象及其原始受控文件。回退复用该 revision 记录的对象与摘要。
Pod 重建时重新验证并生成临时目录；emptyDir 只存得到验证的副本。

## 信任启用

初次部署保持可选值 `null`，需要时再配引用。单独启用历史来源时，按合同批准后在 API 部署模块的
顶层配置 `connectionHistoricalRevocation`。其 `directory` 使用上述固定路径，另填
`schemaVersion: 1`、`sourceContract: "connection-historical-revocation-v1"`、`algorithm: "Ed25519"`、
获准的 `publisherId`、`sourceEnvironment`、`audience`、`approvalRevision` 与公开 JWK allowlist
`keys: [{kid, jwk: {kty: "OKP", crv: "Ed25519", x}}]`。缺少任一批准或实际发布版本证据时保持来源关闭。
完整配置示例和启用后的运维步骤见 [Platform 历史撤销回执运维](../../docs/development/connection-historical-revocation-runbook.md#部署配置及交付)。

本次交付使用隔离合成文件验证装配。生产信任、真实来源发布和归档由合同规定的负责人另行验收。

# Platform 历史撤销回执运维

操作与启用批准见[历史回执合同 §3–5](../architecture/SPEC-connection-historical-revocation-receipt.md#3-受控交付与-platform-归档)。
本入口随获准的动态手工安装例外装配。默认未配置，选择器、验签归档和失信登记关闭。

## 部署配置及交付

由启用复核中指定的部署负责人在 Platform API 挂载的配置模块顶层导出 `connectionHistoricalRevocation`。
每次批准记录唯一修订。发布者、环境、audience、公钥 ID 和公开 JWK 必须来自该修订。
以下值仅展示配置形状。

```js
export const connectionHistoricalRevocation = {
  schemaVersion: 1,
  sourceContract: "connection-historical-revocation-v1",
  algorithm: "Ed25519",
  publisherId: "approved-connection-publisher",
  sourceEnvironment: "approved-connection-environment",
  audience: "approved-platform-deployment",
  approvalRevision: "approved-revision",
  directory: "/run/agent-infra/connections/history",
  keys: [
    { kid: "approved-key-id", jwk: { kty: "OKP", crv: "Ed25519", x: "<approved-public-x>" } },
  ],
};
```

ACK 部署使用示例中的固定规范路径。API 镜像中的 `/var/run` 指向 `/run`，reader 要求配置路径
与解析后的路径一致。挂载与校验步骤见 [ACK 历史撤销回执 bundle](../../deploy/ack/CONNECTION-HISTORICAL-RECEIPT-BUNDLE.md#准备和部署)。

- 用绝对、无符号链接目录作为独立只读挂载。运行进程仅有读取权限，受控交付方从挂载外写入。
  交付方原子放置完整的 `<sourceReference>.jws` 文件。
- 交付方按批准记录核对该公钥属于对应发布者环境，保留发布、交付修订及公钥 ID。
  文件引用、部署审计和审批材料按受控运维流程传递。
- 运行环境只需要公开 JWK 和签名文件。凭据隔离遵循
  [工程 Spec §13.5.3](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)。

## 归档、失信和恢复

1. 当前系统管理员通过浏览器管理入口使用原 `authorizationId` 读取 selector。
   把 selector 交给 Connection 发布负责人并保留运维记录。
2. 文件按审批交付后，用原授权 ID 和发布引用归档。以响应的 `receiptId` 查阅
   `connection.installation.historical_revocation_archived` 审计。来源信息含公钥 ID、
   批准修订和 JWS 字节摘要。原命令和投递状态可继续读回。
3. 确认矛盾或密钥失陷时，在撤走文件或公钥前，通过同一当前系统管理员浏览器入口
   `POST /internal/platform/v1/connection-historical-revocation/distrust` 持久登记。
   请求范围由当前批准部署配置决定。矛盾文件逐个填写
   `{"schemaVersion":1,"kind":"reference","sourceReference":"<发布引用>"}`。
   密钥失陷填写 `{"schemaVersion":1,"kind":"kid","kid":"<公钥 ID>"}`。
   保存返回的 `distrustId`，核对 `connection.installation.historical_revocation_distrusted` 审计。
   如已完成解除，另按合同复核并补审计。
4. 由 Connection 重新核对并发布新引用。轮换时先核对新公钥的批准修订和公钥 ID，
   再交付文件并沿同一入口归档。审计用 `supersedesId` 关联前一份归档。
   后台巡检在该用户所有原安装均满足原解除门禁后才完成解除。

仓库测试使用隔离 PostgreSQL 和合成签名。真实发布者、公钥、回执、生产归档及生产固定解除
由正式启用流程分别验证。

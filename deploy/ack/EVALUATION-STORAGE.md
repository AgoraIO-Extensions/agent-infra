# ACK Eval 对象存储

在具有版本化 Skill MinIO 服务的目标 namespace，沿现有受保护 Helm 发布路径开启
`evaluationStorage`。生产部署政策、样本授权和评分费用验收沿用
[Eval 部署契约](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1841-部署批准与用途授权)。

| Helm 字段 | 输入 |
| --- | --- |
| `evaluationStorage.enabled` | 默认关闭 |
| `evaluationStorage.bindingId` | 本部署专用、稳定的 UUID v4 |
| `evaluationStorage.runtimeSecretName` | 同 namespace 中专用的运行 Secret 名称 |

通过受保护材料供给入口添加该 Secret。键 `runtime.json` 是一个 JSON 对象，包含
`schemaVersion`（数值 `1`）、`namespace`、`bindingId`、`accessKeyId` 和
`secretAccessKey`。namespace 和绑定 ID 必须与 Helm 一致。访问 ID 由 `eval-` 和
16 字节随机数的小写十六进制编码组成。密钥是 32 字节随机数的无填充 base64url 编码。
由发布者通过现有私有凭据供应链准备这份资料。Hook 用这些材料创建此前不存在
的专用 MinIO IAM 用户。环境 values 只声明 Secret 名称。

首次启用通过两次[受保护生产发布](./PRODUCTION-DEPLOY.md)完成：

1. 在私有部署仓库的 `.secrets/prod/secrets.json` 为专用 Opaque Secret 注册
   `runtime.json` 及其私有材料路径。保持 Eval 关闭，使用正常发布先应用
   `chartSecrets` 中的专用 Secret，并确保已有 Skill MinIO 可用。渲染器从私有
   材料读取字节，生成仅供当次发布使用的配置。
2. 保留同一 Secret，开启 Eval，再运行正常发布。现有 MinIO 初始化 Hook 在完整升级
   开始时读取已供给的材料并校验存储，在 `--wait` 等待 API/Worker 启动前完成。

发布前在私有发布评审中核对现行工作负载准入覆盖批准后的 Job 和消费者配置，
包括启用和回滚的清单。初始化 Job 从现有 MinIO Secret 读取管理员材料，核对
成功时输出 `EVALUATION_STORAGE_READY`。以目标 release 的 Hook 和 API/Worker rollout
成功作为发布完成证据。Eval 错误日志只输出固定错误代码。

API 和 Worker 现有私有配置模块调用同一工厂；它们读取相同的投影 Secret，
并核对 Pod namespace、绑定 ID、bucket versioning 及受限枚举：

```typescript
import { createAckEvaluationObjectStorageV1 } from "@agent-infra/object-storage";

const storage = await createAckEvaluationObjectStorageV1({
  maxObjectBytes: deployment.storage.maxObjectBytes,
  timeoutMs: deployment.storage.timeoutMs,
});
```

按工程 Spec，将实例传给现有 `apiInput.evaluation` 与
`workloadInput.evaluation`。部署显式提供对象大小和超时上限。固定
bucket 为 `agent-infra-eval`，前缀为 `eval/`。IAM 用户可以读当前对象和历史版本、
写对象、检查该 bucket 的 versioning、枚举该前缀下的版本、删除带版本号的对象。
MinIO 的 DELETE 授权使用带 `s3:versionid` 条件的 `s3:DeleteObject`。
管理操作、无版本删除、其他前缀、其他 bucket 和复制请求均拒绝。

Hook 对既有 bucket 核对部署及身份绑定，对 IAM 用户核对启用状态、策略和组。
收到绑定冲突、IAM 冲突或版本状态冲突时停止发布，按现行受保护发布流程核对
实际资源。创建后尚未成功写入绑定的 bucket 和未完成策略绑定的未知身份，需要
核查当次发布结果。重入时保留已验证资源。停用或回滚 Chart 时撤下 Eval 初始化和
运行输入，保留对象和已登记的身份供正式数据处置。凭据替换走独立发布变更。

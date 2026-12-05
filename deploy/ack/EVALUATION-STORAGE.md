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
的专用 MinIO IAM 用户。环境 values 声明 Secret 名称与部署绑定，现有受保护渲染器为每次发布注入材料。

首次启用通过两次[受保护生产发布](./PRODUCTION-DEPLOY.md)完成：

1. 在私有部署仓库的 `.secrets/prod/secrets.json` 为专用 Opaque Secret 注册
   `runtime.json` 及其私有材料路径。保持 Eval 关闭，使用正常发布先应用
   `chartSecrets` 中的专用 Secret，并确保已有 Skill MinIO 可用。渲染器从私有
   材料读取字节，生成仅供当次发布使用的配置。
2. 保留同一 Secret。通过现有 API 和 Worker 私有配置目录投放两份文件：
   `evaluation-storage-binding` 声明同一个经评审的 UUID，须匹配 Helm 的 `bindingId`；
   `evaluation-storage-runtime.json` 的字节须与暂存 Secret 的 `runtime.json` 相同。
   启用 Eval 后再运行正常发布，现有 MinIO 初始化 Job 在应用新的消费者配置前供给 Eval。
   更新该 Job 的精确发布准入形状后，方可使用启用后的清单。该阶段使用当前已有的
   Skill MinIO 和已暂存的 Secret。

启用后的 Job 仅投影两项 MinIO 管理材料和专用 Secret 的 `runtime.json`。
它从 Pod 元数据取得实际 namespace、部署绑定及目标材料的摘要。Chart 从受保护输入计算
SHA-256 十六进制前 48 位，仅供 Job 核对暂存字节和精确准入。Job 比对挂载材料后，
只读核对现有 Skill bucket 的 versioning，再供给并核验 Eval 存储。仅所有检查都通过时
输出 `EVALUATION_STORAGE_READY`。失败只输出固定错误代码。`EVALUATION_STORAGE_STAGING_MISMATCH`
表明应核对实际暂存 Secret 与目标发布的受保护输入。

API 与 Worker 分别从现行 `/app/deployment` 和 `/var/run/agent-infra/deployment` 挂载读取配置，
使用现有的 `AGENT_INFRA_OPERATIONS_NAMESPACE` 和 `PLATFORM_WORKER_NAMESPACE` 确认 Pod namespace。
两角色沿用现有 Pod 形状。启用时沿用 API 的 `operations.enabled`，以保留其可信 namespace。
私有配置模块分别调用同一工厂，工厂校验挂载输入、bucket versioning 和受限枚举：

```typescript
import { createAckEvaluationObjectStorageV1 } from "@agent-infra/object-storage";

const storage = await createAckEvaluationObjectStorageV1({
  component: "api", // Worker 配置用 "worker"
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
发布证据包括该次 Helm release 的 Job 成功和两个消费者 rollout。

Hook 和消费者从同一 S3 版本配置接口读取完整 XML。Eval 专用 bucket 使用无排除
规则的版本化配置。读到前缀或文件夹排除、无法识别的配置或未启用的版本化时，
保持未就绪，并保留现有配置供核对。

本地真实 MinIO 测试由仓库 meta 测试入口运行。显式设置
`PLATFORM_LOCAL_DOCKER_CONTEXT` 为已声明的本机 Docker context，再执行
`node --test tests/eval-minio-integration.test.mjs`。测试使用该 context 解析出的 Unix
端点，拒绝隐式 Docker host、context 或 TLS 覆盖。仓库 CI 通过同一入口执行。

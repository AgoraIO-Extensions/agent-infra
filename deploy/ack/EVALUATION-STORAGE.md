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
的专用 MinIO IAM 用户。

## 生产材料与两阶段启用

现有部署材料维护者通过原受保护入口提供
`agent-infra-deployer/production-deployer` 的固定字段
`data.evaluation-storage-runtime-v1`。该字段按 Kubernetes 约定保存标准 Base64，
解码后是原 `runtime.json` 字节，最大 1024 字节。GET 权限仍在整个 Secret 对象上，
执行器仅处理该固定字段及对象 UID。私有部署仓库的 `.secrets/prod/secrets.json`
在 `items` 同级保存 `evaluationStorageInput`，字段为：

| 字段 | 值 |
| --- | --- |
| `namespace` | `agent-infra` |
| `runtimeSecretName` | `agent-infra-evaluation-storage` |
| `bindingId` | 已批准的部署绑定 UUID v4 |
| `sha256` | 原 `runtime.json` 字节的已批准 SHA-256，64 位小写十六进制 |
| `enabled` | 首次发布为 `false`，第二次为 `true` |

执行器从已有保护身份读取材料，通过 stdin 传给生产渲染器。Plan 回执只记声明和
来源对象 UID，Apply 在首次部署写入前复核。私有渲染入口对每次生产渲染调用
`renderProductionEvaluationStorage(values, manifest, lane.namespace, { executorStdin: true })`，
从已固定的受保护公共源码加载模块。执行器提供
`AGENT_INFRA_EVALUATION_RENDERER_MODULE` 时可以直接使用该模块路径。
执行器会校验实际传给 Helm 的 `values-prod.yaml` 与 `values-generic-chart-prod.yaml`。
这两个文件只可省略 Eval 或保留默认关闭，生成的 JSON 负责提供部署绑定。旧 `items`、
角色文件和基准中遗留的完整旧材料均拒绝。无 Eval 声明的普通渲染无需读取保护来源。

手工 `production-secrets`、`production-caches`、`production-workloads` 从原批准 Git 提交取出渲染模块，
在安装器的私有临时目录内首次载入，然后调用 `prepareProductionEvaluationInstallation(directory)`。
该入口核对 `AGENT_INFRA_PRODUCTION_EXECUTOR_SHA`、工作树及实际字节，拒绝 chart
内的未跟踪文件和符号链接，并将已核准的 chart 字节复制到同一临时目录。

`renderValues(appRoot, rendererArgs)` 中的 `appRoot` 是私有 Helm 仓库的
`agent-infra/` 环境目录。它验证两份生产 values，通过原 stdin 协议向临时目录的
同一渲染模块交付材料。安装器和子进程按明确路径使用原工具检出已安装的 `yaml`，
依赖缺失会拒绝渲染。Helm 使用准备结果中的 `chart` 路径，安装前调用
`requireUnchanged()` 复核原工具检出和本次选择的 App。安装器结束后清理临时目录。

[手工 `cache-plan`](CONSUMPTION-PLAN.md) 使用同一受保护加载器，通过 `renderSelectedValues` 渲染固定 App，
从冻结发布输入中取得发布绑定。启用自动发布时，手工入口通过 `cachePlanWorkerConfiguration` 核对 Helm 最终挂载的伴随文件。

自动发布已选择 publication ID 时，沿用 `AGENT_INFRA_RELEASE_FILE` 并通过
`AGENT_INFRA_SOURCE_WORKTREE` 提供原发布回执所选的 App 检出。安装准备核对
发布回执、App 的 `HEAD` 和工作树，从该提交的 Git blob 读取 Worker companion。
它写入两份环境 values 之后的生成值，和正式执行器的保护层产生相同的 Worker 配置。
使用通用 chart 的缓存计划从渲染结果读取 Worker 实际挂载的配置 Secret，用于核对采集器看到的文件。
旧 chart 的无 Eval 默认缓存计划沿用原冻结输入。

Secret 安装准入在原具名范围内额外核对专用对象。目标使用获准声明，每个保留 revision
分别使用自身的 `helm get values` 和 `helm get manifest` 重建。对已存在的专用 Secret，
安装前核对 Helm 所有权与目标或合法保留材料的摘要。准入只消费名称、类型、可变性和保留
标记，摘要只供安装进程核对。独立 Verify 和 Rollback 继续读取所选 Helm revision。

渲染临时 Helm 文件留在现有受保护发布进程的私有目录，
执行器留存的预检清单和日志脱敏，凭据不进入版本库、基准归档或下载工件。

首次启用通过两次[受保护生产发布](./PRODUCTION-DEPLOY.md)完成：

1. `enabled: false` 时只生成具名、保留的 Opaque Secret，内含唯一的 `runtime.json`。
   使用正常发布暂存该材料，确保已有 Skill MinIO 可用。
2. 保持声明与已采用 Helm revision 的暂存 Secret 一致，将 `enabled` 改为 `true`。
   渲染器为现有 API 和 Worker 分别加入 `evaluation-storage-binding` 和
   `evaluation-storage-runtime.json`，后者使用与暂存 Secret 相同的字节。
   现有 MinIO 初始化 Job 在新消费者上线前核对实际挂载材料并供给存储。
   更新该 Job 的精确发布准入形状后，方可使用启用后的清单。

生产发布的私有渲染采用、真实材料供应和 Job 准入由发布负责人接续。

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

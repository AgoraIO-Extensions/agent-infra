# 安装日志存储与 ARC 对象元数据

受保护的安装端完成既有来源、集群和安装身份核验后，继续使用同一个 `historyInstallClient`。
日志存储将 `client.logStorage` 传给 `installRunnerLogStorage`。
它只接受既有存储命名空间的 `includeObject=None` 表格和具名日志记录的原 `dryRun=All` 请求，
保留各自媒体类型、字段管理者和原请求内容。安装模块继续核对库存完整性与每条记录的接纳结果。

ARC 使用同一客户端的 `arcMetadata.request`，仅核对 `arc-github-app` Secret
和 `ci-runner-egress` NetworkPolicy 的 PartialObjectMetadata。全量 ARC 安装沿用日志存储步骤时，
将该步骤的请求交给 `logStorage.request`。历史安装继续使用原 `request` 和原 Helm 接口。

各用途的本地 Unix socket 延迟启动，绑定同一 kubeconfig、上下文和服务器。
客户端检查原始目标及附属文件的稳定性，沿用原请求超时与取消，并在关闭时回收全部代理。
只向安装步骤交回必要的表格或具名对象字段。不了解的响应、嵌入对象或完整 Secret 都以原安装失败处理。
正式命令装配、集群实装及现场取证由上游流程接续。

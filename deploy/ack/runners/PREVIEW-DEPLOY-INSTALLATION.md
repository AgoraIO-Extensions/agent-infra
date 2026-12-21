# Runner 预览部署安装

使用原安装身份和 `AGENT_INFRA_KUBECONFIG` 运行正式入口。

```sh
node deploy/ack/runners/install.ts preview-deploy --deployment-root "$DEPLOYMENT_ROOT"
```

正式入口先核验选定配置、集群和安装身份，再由
[installPreviewDeployFromDeployment](preview-deploy-installation.ts) 装配 p1 输入。后续请求使用同一个客户端、
上下文和端点，且每次只携带一项 `--request-timeout=30s`。选定部署根无需是 Git 工作树。
调用端提供已选部署根、原来源复核和异步 kubectl，以及 `AGENT_INFRA_CHART_DIR` 和
`AGENT_INFRA_PREVIEW_EXECUTOR_SHA` 批准的 App chart。装配步骤从同一部署根核对生产与 p1 lane 的 kube-system UID，
从 p1 证书声明读取非生产域名和 issuer，从 p1 lane 读取镜像前缀，从 Worker session capacity 读取存储类。
证书的单域名、TLS 名称和备份槽须相符。可选的 release 镜像前缀须与同一 p1 仓库前缀相符。
装配步骤复核原件及两层 p1 values，在私有临时目录内使用专用工具环境，并在结束时清理。

[installPreviewDeploy](install-preview-deploy.ts) 供已核实安装身份和集群端点的调用端使用。调用端提供
p1 的部署声明、集群 UID、独立批准的 App main 完整提交与该工作树的 `deploy/ack/chart`。同时传入选定 p1
部署根、私有工作目录、Helm 环境和源与目标复核函数，以及用于绑定客户端的取消信号。
安装步骤先检查材料、图表目录的工作树状态及集群 UID，再按原顺序用同一 field manager 应用两组准入对象。

安装身份通过服务端 dry-run 观察命名空间范围、命名空间创建者、NodePort 与验收回执四个拒绝。每个拒绝须由
对应策略和绑定报告，且探针对象和消息精确匹配。ClusterIP 探针必须成功。准入传播最多观察 30 轮，每轮间隔一秒。
五项均通过后重新确认 App chart，并使用私有目录内的两层 p1 values 快照。安装步骤通过同一异步 kubectl 客户端调用
[平台六件对象安装](../PREVIEW-PLATFORM-ACCESS.md)，逐件读取、写入并复核。六件全部完成后才依次应用两份原 ClusterRole 和原 ClusterRoleBinding。

每次实际调用前后复核选定来源和文件，变化或取消时停止。写入失败或结果未知时停止，已发生的写入由原安装者核对。
正式入口失败时只显示固定错误码。集群取证由现场验收负责。

```sh
node --test tests/ack-runner-preview-deploy.test.mjs
node --test tests/ack-runner-preview-deploy-installation.test.mjs
node --test tests/ack-runner-preview-deploy-entry.test.mjs
```

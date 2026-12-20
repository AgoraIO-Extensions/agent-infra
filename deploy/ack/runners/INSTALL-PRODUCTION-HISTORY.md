# Runner 生产 Helm 历史安装入口

安装者从已获准的部署仓库 `agent-infra/` 目录提供生产 lane，并通过
`AGENT_INFRA_KUBECONFIG` 指定该安装身份的 kubeconfig。入口读取
`environments/prod/lane.json`，按其中的 UID 核对 `kube-system`。
UID 请求成功且安装身份经 `kubectl auth whoami` 核对后，才调用既有[历史安装步骤](STORAGE-INSTALLATION.md)。

```sh
AGENT_INFRA_KUBECONFIG=/path/to/installer-kubeconfig \
  node deploy/ack/runners/install.ts production-history --deployment-root /path/to/helm/agent-infra
```

kubectl、Helm 与元数据请求沿用同一 kubeconfig、context 和 HTTPS API 服务端。Helm 使用
`HELM_DRIVER=secret`，只执行原生 release 元数据查询。元数据请求通过本次安装的私有 Unix socket，
保持原 Table 库存查询及 PartialObjectMetadata 干跑补丁。命令结束、失败或收到 SIGHUP、SIGINT、SIGTERM 时回收代理。
诊断仅输出固定错误代码。检查遇到目标、来源或响应变化时停止，现场由原安装者核对已提交对象。

```sh
node --test tests/ack-runner-history-entry.test.mjs tests/ack-runner-storage-install.test.mjs
```

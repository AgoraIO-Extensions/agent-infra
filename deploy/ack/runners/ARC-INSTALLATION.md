# Runner ARC 安装

在已核准的部署根运行正式安装命令。`apply` 安装完整 ARC 和日志存储。`ci-runners` 只安装 CI 所需的集群清单和 scale set。

```sh
AGENT_INFRA_KUBECONFIG="$private_kubeconfig" \
  node deploy/ack/runners/install.ts "$arc_action" --deployment-root "$deployment_root"
```

`arc_action` 取 `apply` 或 `ci-runners`。入口在首次读取 kubeconfig 前固定所选部署声明及对应文件，在核验集群 UID 和安装身份前后
复核这些来源。核验通过后，在同一已绑定客户端执行本次动作。部署输入见 [ARC 安装输入](ARC-INPUTS.md)。

[install-scale-sets.ts](install-scale-sets.ts) 提供三个可独立调用的步骤。调用者从已核验的部署数据提供
生产集群 UID、集群清单、chart 仓库与原 Helm values，并将 kubectl、Helm 与 HTTP 绑定到同一 API 端点和安装身份。
所有部署数据保留在调用侧。步骤使用 stdin 传递清单和 values，只在私有临时目录保存固定摘要的 chart 包。

- `applyRunnerClusterManifest` 核对 `kube-system` UID 和默认 namespace 内 Kubernetes Service 的
  EndpointSlice，将完整 IPv4 地址与集群清单声明的全部 /32 比较。只有证据完整且一致才应用集群清单。
- `installCiRunners` 应用集群清单、取得固定版本的 scale set chart，再安装 `ack-eci`。
- `installRunnerScaleSets` 按原顺序应用集群清单、安装部署日志存储、取得 chart、升级 ARC 控制器、
  部署 scale set、镜像同步 scale set 和 CI scale set。所有升级保留原等待、超时和历史保留参数。

安装步骤使用具名元数据确认 GitHub App Secret 和 CI 出口 NetworkPolicy。CI 使用真实 Helm 渲染及客户端干跑，
核对 runner 容器的完整镜像摘要，以及 ImageCache 的唯一镜像和带摘要前缀的名称，才应用缓存和升级 scale set。
任何命令失败或响应不明都停止后续步骤。已成功的前序写入可能保留，由原安装者核对后决定是否续做。

专项使用 Helm 3.18.5、本地 [ARC 上游包](README.md) 和合成命令。真实集群 diff 和正式安装由原安装者在后续阶段完成。

```sh
ARC_SCALE_SET_CHART="$arc_archive" node --test --test-reporter=tap \
  tests/ack-runner-arc-entry.test.mjs tests/ack-arc-install/install.test.mjs
```

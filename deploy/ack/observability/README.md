# 监控节点发现

`node-targets.ts` 使用 Node.js 24 和 `kubectl` 生成监控 chart 的 `nodes` JSON 输入。目标的 kubeconfig 路径和 namespace 由部署环境提供。
按该环境使用的 exporter 选择一种方式。

```sh
node deploy/ack/observability/node-targets.ts --kubeconfig "$kubeconfig" --managed-namespace "$namespace"
node deploy/ack/observability/node-targets.ts --kubeconfig "$kubeconfig" --self-hosted-namespace "$namespace"
```

托管方式需要 `openssl`。发现 Ready 且未终止的 IPv4 exporter Pod 后，通过该 Pod 的本地端口转发读取证书链，使用叶证书的第一个 DNS SAN
及链尾证书。自建方式选取非虚拟的 Linux 节点，要求每个节点的 exporter Ready 且未终止，并使用第一个 InternalIPv4 和服务 Secret 的
`ca.crt`。两种方式均按节点名排序。发现失败时进程返回非零。

`../deployment-repository-layout.ts` 读取目录项和文件模式，返回回执可展示的路径列表。它识别越界的脚本、可执行文件和
`templates/`，保留[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)
规定的员工目录源及 API、Worker 环境配置模块。检查不读取文件内容或跟随符号链接。

## 监控 chart 渲染

使用部署环境保存的 release、namespace 和 values 渲染。现有安装对应的 release、namespace 和 Kubernetes 对象名沿用原值。

- `ack-resource-metrics` 消费节点发现的 JSON。环境 values 还需提供监控集群标识、工作负载 namespace、DNS egress 的 `dnsNamespace`、
  镜像、证书 Secret、历史 PVC 和 Grafana release。自建 exporter 提供 `selfHostedExportersNamespace`。
  托管 exporter 提供 `managedExportersNamespace` 和带端口的 `managedInventoryTarget`。
- `grafana` 从环境 values 读取域名、IngressClass、各镜像和 Secret 引用。通过 `--set-file` 提供部署环境使用的 dashboard JSON、
  datasource YAML 和 provider YAML。启用查询观测时同时提供配置 JSON、Worker 镜像及数据库 Secret 引用。
- `resource-exporters` 的上游依赖记录在 `Chart.lock`。在工作区外的 chart 副本中将固定版的依赖包放入 `charts/` 后渲染。
  环境 values 指定采集器名称和 namespace、唯一的工作负载 namespace 及三个 exporter 容器镜像的 registry 和摘要。

```sh
helm template "$metrics_release" deploy/ack/observability/ack-resource-metrics \
  --namespace "$metrics_namespace" -f "$metrics_values" -f "$nodes_json"
helm template "$grafana_release" deploy/ack/observability/grafana \
  --namespace "$grafana_namespace" -f "$grafana_values" \
  --set-file "dashboardJson=$dashboard_file" --set-file "datasourceYaml=$datasource_file" \
  --set-file "providerYaml=$provider_file"
helm template "$exporters_release" "$exporters_chart_copy" \
  --namespace "$exporters_namespace" -f "$exporters_values"
```

[合成渲染对照](../../../tests/ack-monitoring-render/README.md)逐字节比较迁移前后的输出。

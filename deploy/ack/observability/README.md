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

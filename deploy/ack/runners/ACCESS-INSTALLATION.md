# Runner 生产只读与预览访问安装

[install.ts](install.ts) 提供下列四个访问命令，并调用 [install-access.ts](install-access.ts) 的对应步骤。
原安装者传入已选部署仓库的 `agent-infra/` 目录，并经 `AGENT_INFRA_KUBECONFIG` 提供安装身份的 kubeconfig。
入口沿用[生产历史的目标和身份绑定](INSTALL-PRODUCTION-HISTORY.md)，从受保护生产 lane 取得 `kube-system` UID，
先核对 UID 与安装身份。每个访问步骤在写入前再次核对同一 UID。每条 kubectl 调用使用同一 HTTPS API 端点、context
和一份 30 秒请求超时。

| 函数 | 原安装命令 | 原权限 |
| --- | --- | --- |
| `installProductionRead` | `production-read` | 生产执行器的原 namespace、准入对象及生产工作负载读取 |
| `installPreviewStatus` | `preview-status` | 原预览身份具名读取 p1 到 p5 namespace |
| `installPreviewLogs` | `preview-logs` | 原预览身份只在 p1 日志 namespace 创建 Secret |
| `installPreviewCertificate` | `preview-certificate` | 原预览身份具名读取和更新 p1 证书备份 |

证书步骤先确保原控制 namespace，再只读取备份 Secret 的类型及安装标记。已有合规备份保留原内容。
备份缺失时创建同名空槽，读回类型和标记后才应用授权。读取、创建、读回或归属不符合要求时，停止后续授权。
创建响应不明确时由原安装者复核具名槽位。所有步骤沿用原 field manager 和清单，失败只报告固定错误码。

旧入口从部署提交 `4388829f` 与 `0d6c8eef` 的同一版本迁入。禁网专项以合成命令检查调用顺序和五份原清单的完整内容。
正式安装与集群 diff 由原安装者在既定现场阶段执行。

```sh
AGENT_INFRA_KUBECONFIG=/path/to/installer-kubeconfig \
  node deploy/ack/runners/install.ts preview-status --deployment-root /path/to/helm/agent-infra
```

```sh
node --test --test-reporter=tap tests/ack-runner-access-install.test.mjs tests/ack-runner-access-entry.test.mjs
```

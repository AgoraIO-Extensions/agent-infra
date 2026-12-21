# Runner scale set 渲染

`render-scale-set.ts` 用 Node.js 24 和 Helm 渲染部署、镜像同步及 CI 的 ARC scale set。传入部署环境保存的 release、namespace、values 文件和本地 chart 包。
部署 scale set 的镜像摘要取自该环境的 runner 镜像声明。

ARC 使用官方 `gha-runner-scale-set` 0.15.1。固定的 OCI manifest digest 为
`sha256:2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365`。
入口在渲染前核对本地 chart 包的 SHA-256。包单独取得，保存在工作区外。

```sh
node deploy/ack/runners/render-scale-set.ts --role deploy --chart "$chart_archive" \
  --release "$deploy_release" --namespace "$runner_namespace" --values "$runner_values" \
  --runner-image "$deploy_runner_image"
node deploy/ack/runners/render-scale-set.ts --role mirror --chart "$chart_archive" \
  --release "$mirror_release" --namespace "$runner_namespace" --values "$runner_values"
node deploy/ack/runners/render-scale-set.ts --role ci --chart "$chart_archive" \
  --release "$ci_release" --namespace "$runner_namespace" --values "$ci_runner_values"
```

部署和镜像同步以给定的 release 作为 `runnerScaleSetName`。CI 沿用环境 values，并可加 `--ci-preflight` 仅渲染
`AutoscalingRunnerSet`，供安装者与镜像缓存声明核对。三个命令的输出均为 YAML 清单，供后续同输入 diff 使用。

正式安装用 `install.ts apply` 或 `install.ts ci-runners`。目标和输入的复核见 [ARC 安装](ARC-INSTALLATION.md)。

[合成渲染对照](../../../tests/ack-monitoring-render/README.md)固定上游包、Helm 版本和输入，并打印匹配的清单摘要。

## 生产安装

`install.ts` 支持 `production-caches`、`production-workloads` 和 `production-secrets`。
每次运行选择一项，按[生产安装说明](PRODUCTION-INSTALLATION.md)传入已核准的部署根、发布与工具检出。

# Runner scale set 渲染

先按[部署目标与授权](../../../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)确认安装者与目标。选择对应的入口，表中各行是独立任务。

| 任务 | 入口与依赖 |
| --- | --- |
| 现有生产安装的试点 | [单次执行与核销](PILOT-EXECUTOR.md)、[固定版](PILOT-VERSION.md)、[批准与见证](PILOT-CUSTODY.md)、[专用镜像](PILOT-IMAGE-RELEASE.md) |
| 安装来源与权限 | [部署仓库来源](INSTALLATION-REPOSITORY.md)、[凭据与状态](SECRET-STATUS.md)、[权限核对](VERIFY-INPUT-RBAC.md)、[四个生产入口](FOUR-ENTRY-ACCESS.md) |
| ARC 安装 | [安装步骤](ARC-INSTALLATION.md)、[Helm](INSTALLATION-HELM.md)、[准入](ADMISSION.md)、[元数据](INSTALLATION-METADATA.md)、[存储](STORAGE-INSTALLATION.md) |
| 生产只读与预览 | [访问安装](ACCESS-INSTALLATION.md)、[预览部署](PREVIEW-DEPLOY-INSTALLATION.md)、[p1 配置投递](PREVIEW-INPUT-PROVISION.md) |
| 原生产分项安装 | [镜像缓存](PRODUCTION-CACHE-INSTALLATION.md)、[工作负载](PRODUCTION-WORKLOAD-INSTALLATION.md)、[发布 Secret](PRODUCTION-RELEASE-SECRET-INSTALLATION.md)、[Helm 历史](INSTALL-PRODUCTION-HISTORY.md) |

## 渲染对照

`render-scale-set.ts` 用 Node.js 24 和 Helm 渲染部署、镜像同步及 CI 的 ARC scale set。传入部署环境保存的 release、namespace、values 文件和本地 chart 包。
部署 scale set 的镜像摘要取自该环境的 runner 镜像声明。

ARC 使用官方 `gha-runner-scale-set` 0.15.1。固定的 OCI manifest digest 为
`sha256:2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365`。
入口在渲染前按[固定清单](scale-set-contract.ts)另核本地 chart 归档的 SHA-256。不能把 OCI manifest 摘要当作归档摘要。
离线对照使用已核准的原包，保存在工作区外。使用公开上游时，可在新的临时目录取得并核对版本及摘要。

```sh
set -eu
arc_dir=$(mktemp -d)
helm pull oci://ghcr.io/actions/actions-runner-controller-charts/gha-runner-scale-set \
  --version 0.15.1 --destination "$arc_dir"
arc_archive="$arc_dir/gha-runner-scale-set-0.15.1.tgz"
node --input-type=module -e 'import {verifyScaleSetArchive} from "./deploy/ack/runners/scale-set-contract.ts"; verifyScaleSetArchive(process.argv[1])' "$arc_archive"
```

确认 Helm 返回的 Digest 与上文一致、归档校验成功后，再按下例渲染。正式安装使用[安装输入](ARC-INPUTS.md)指定的来源。

```sh
node deploy/ack/runners/render-scale-set.ts --role deploy --chart "$arc_archive" \
  --release "$deploy_release" --namespace "$runner_namespace" --values "$runner_values" \
  --runner-image "$deploy_runner_image"
node deploy/ack/runners/render-scale-set.ts --role mirror --chart "$arc_archive" \
  --release "$mirror_release" --namespace "$runner_namespace" --values "$runner_values"
node deploy/ack/runners/render-scale-set.ts --role ci --chart "$arc_archive" \
  --release "$ci_release" --namespace "$runner_namespace" --values "$ci_runner_values"
```

部署和镜像同步以给定的 release 作为 `runnerScaleSetName`。CI 沿用环境 values，并可加 `--ci-preflight` 仅渲染
`AutoscalingRunnerSet`，供安装者与镜像缓存声明核对。三个命令的输出均为 YAML 清单，供后续同输入 diff 使用。

正式安装用 `install.ts apply` 或 `install.ts ci-runners`。目标和输入的复核见 [ARC 安装](ARC-INSTALLATION.md)。

[合成渲染对照](../../../tests/ack-monitoring-render/README.md)固定上游包、Helm 版本和输入，并打印匹配的清单摘要。

## 生产安装

`install.ts` 支持 `production-caches`、`production-workloads` 和 `production-secrets`。
每次运行选择一项，按[生产安装说明](PRODUCTION-INSTALLATION.md)传入已核准的部署根、发布与工具检出。

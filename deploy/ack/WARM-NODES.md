# 手工预热普通节点镜像

`warm-nodes` 供部署负责人在升级或切换前，以及普通节点扩容后手工执行。ECI 的 ImageCache 不覆盖普通 ECS 节点。
命令为每个可调度且已就绪的普通 amd64 节点创建一个临时 Pod，使用其 `nodeName` 固定节点。镜像清单合并该环境
ImageCache 已申明的镜像、当前 web 和目录同步 Deployment 的镜像，以及候选版本的 web 和目录同步镜像。
候选镜像先核对各自的发布仓库，再根据环境配置映射到实际拉取的镜像仓库。预热后仍按原流程核对 ECI 准入和正常消费者的缓存命中。

## 运行

在本仓库检出目录，使用 Node.js 24。`--deployment-root` 指向审核通过的部署仓库 checkout 内 `agent-infra/` 目录，
`--env` 选择其中的环境。命令从 `environments/<env>/lane.json` 读取目标集群 UID、namespace、Helm release、历史
namespace 和镜像拉取配置。示例中的 `DEPLOY_ENVIRONMENT` 为所选环境名。安装 ID 与 namespace UID 来自同一环境的 `material/installation.json`。
`AGENT_INFRA_KUBECONFIG` 指向该环境的私有 kubeconfig。

```bash
AGENT_INFRA_STATE_DIR="$HOME/.local/state/agent-infra/records" AGENT_INFRA_KUBECONFIG="$kubeconfig" \
  node deploy/ack/warm-nodes-cli.ts --deployment-root "$deployment_root" \
    --env "$DEPLOY_ENVIRONMENT" --timeout-minutes 60
```

使用部署仓库内 `lane.json` 的来源及 `releases/` 的三组发布清单，或用 `AGENT_INFRA_RELEASE_FILE` 指向已选定的
发布文件。三组清单须绑定同一源码提交。预览发布须绑定所选槽位，并通过该槽位的拉取仓库校验。旧 p1 发布文件
可沿用无槽位的格式与已配置的共享拉取仓库。
命令核对集群 UID、namespace UID、环境和安装标签。Helm 历史位于单独的 namespace 时还须回读一条已部署记录。对于尚未声明历史位置的旧生产配置，沿用操作环境中
由部署输入提供的 `AGENT_INFRA_HELM_HISTORY_NAMESPACE`。配置与操作环境同时声明时，两个位置须一致。保护规则核对生产
release 和 namespace，且只允许同址或既定的生产历史 namespace。预览根据固定槽位规则核对 namespace，
历史位置须与工作负载同址。

## 结果和清理

- `--timeout-minutes` 默认 60。节点发现不可用、节点未就绪、镜像未命中或到达等待时限时，命令可以返回
  `incomplete` 并正常退出。目标身份、发布来源、镜像 digest 或回执持久化校验失败时，命令退出码为 1。
  `SIGINT` 或 `SIGTERM` 停止等待，对已确认的 Pod 发出清理请求，退出码为 130。
- 命令在创建 Pod 前写入初始回执，在结束时收录节点、临时 Pod UID、逐镜像结果及清理状态。默认写入
  `$AGENT_INFRA_STATE_DIR/warm-nodes/`，未设置时为 `~/.local/state/agent-infra/warm-nodes/`。
  显式 `--receipt` 优先于状态目录，且会替换所选路径的原文件。按[本机回执规则](../../docs/agents/development-harness.md#本机状态与回执)指定新文件，权限为 `0600`。回执只保留结构化身份与镜像证据，供部署负责人在私有目录核对。
- 仅当 Pod 和节点 UID 与创建及发现时一致，且 Pod 中请求的镜像和运行时镜像 ID 均匹配同一仓库 digest，才记为命中。
  `NODE_DISCOVERY_UNAVAILABLE` 表示无法确认节点覆盖。`incomplete` 和空节点清单均无法证明全部节点已预热。
- 清理请求带 Pod UID 前置条件。遇到 `unknown-create-result` 或 `unavailable`，先只读核对回执记录的 Pod，
  确认实际状态后再处理。创建结果未知时命令不会重试创建或按名称删除。

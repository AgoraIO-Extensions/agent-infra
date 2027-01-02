# 普通部署升级前的 ImageCache 预热

普通部署应在 `deployOrdinaryWrite` 的同步预热回调内执行本命令。调用方已核对目标与审批，
并提供本次升级使用的 Helm 渲染、release 和 Helm 历史 namespace。执行器沿用已固定的 `yaml` 解析器。
[旧生产执行器](production-deploy.ts)按受保护派单提交取用该入口。不能据此推断任何版本已经预热。

```bash
node deploy/ack/prewarm-rollout-caches.ts \
  --rendered "$rendered_manifest" \
  --release "$release" \
  --release-namespace "$helm_history_namespace"
```

渲染路径和环境变量 `AGENT_INFRA_KUBECONFIG` 须为绝对路径。命令按真实 Pod 模板选择完全由 API
或 Worker 滚动部署所用摘要镜像组成的集群级 ImageCache，包含 init 容器的镜像。Helm release
归属使用独立的历史 namespace，缓存所有者使用渲染中的工作负载标签。

针对具名对象确认缺失后才创建一次。遇到已存在竞争则回读校验，读取遇到可重试错误允许重试一次。
创建结果未知时返回错误，每次回读都会核对归属、UID、删除态及完整规格。

缓存均已就绪、无符合条件的缓存、缓存构建失败或就绪等待超时均返回 0，允许升级继续。
默认等待 30 分钟，`--timeout-minutes` 可传 1–120 的整数。来源格式、读写、归属、身份或规格
核对失败返回 2，部署回调应停止升级。诊断只记录错误码、缓存名与已知阶段。

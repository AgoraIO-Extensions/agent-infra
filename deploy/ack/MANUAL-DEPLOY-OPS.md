# 手工刷新 Skill 扫描策略和执行 Helm 测试

部署负责人使用 Node.js 24 运行以下命令。将 `DEPLOYMENT_ROOT` 指向已审核的部署仓库 checkout 中的
`agent-infra/` 目录，`DEPLOY_ENVIRONMENT` 设为所选环境，`AGENT_INFRA_KUBECONFIG` 指向该环境的私有
kubeconfig。命令从部署仓库读取环境的 Helm release、namespace、历史位置及集群 UID，先核对
`kube-system` 的 UID。预览历史与当前槽位的工作负载同址。生产使用单独的历史 namespace 时，还须读到
一条已部署记录。操作环境提供的 `AGENT_INFRA_HELM_HISTORY_NAMESPACE` 用于读取历史配置时选择允许的当前生产历史位置。

## 刷新扫描策略

API 镜像升级后，从运行中的 API Pod 回读扫描器的引擎版本和规则集摘要。启用了 Skill Hub 的环境须让这两个字段
与实际扫描器一致，否则 Skill 发布会失败。参见 [ACK Skill Hub 装配](SKILL-HUB.md#api-与包供应)。

```bash
node deploy/ack/manual-deploy-ops.ts scanner \
  --deployment-root "$DEPLOYMENT_ROOT" --env "$DEPLOY_ENVIRONMENT"
```

命令核对已安装 namespace 的 UID、环境及安装标签，选择第一个 Running API Pod 并调用扫描器的
`describe()`。只有扫描器 ID、策略修订和最大回执年龄与本地策略完全一致，才可更新
`.secrets/<env>/config/worker/skill-admission-policy.json` 的 `engineVersion` 和 `rulesetDigest`。
值相同时文件保持原样。策略文件的实际路径须留在所选环境的 `.secrets/<env>/` 下，环境内的别名可以继续使用。
策略缺失、链接无效、越出该环境或无法读取时，命令返回 `MANUAL_SCANNER_POLICY_INVALID`。Pod 读取失败、
标识不匹配及无效摘要也会停止刷新。更新后在私有部署仓库核对并提交改动，按该环境的部署流程应用。

## 执行 Helm 测试

```bash
node deploy/ack/manual-deploy-ops.ts test \
  --deployment-root "$DEPLOYMENT_ROOT" --env "$DEPLOY_ENVIRONMENT"
```

集群及适用的 Helm 历史核对通过后，命令在 release 所在的历史 namespace 执行 `helm test --timeout 5m`。
Helm 的输出交给执行终端，退出码原样返回。此命令无需读取 namespace 安装材料或扫描策略。

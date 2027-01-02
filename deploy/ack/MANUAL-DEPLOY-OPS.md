# 手工部署运维

原发布链的维护工具按[部署目标与授权](../../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)选择。
下列操作会涉及配置更新、业务请求或状态写入。原链暂停时只按授权对账，不作为试点操作。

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

## 查看或恢复模板发布

从受保护的 App checkout 运行，`AGENT_INFRA_CHART_DIR` 指向同一 checkout 的
`deploy/ack/chart` 绝对路径。工作树须干净。p1 使用受保护 main 工作流的 checkout，
其余环境使用已在 `origin/main` 中的提交。生产环境已指定 `AGENT_INFRA_PRODUCTION_EXECUTOR_SHA` 时，
checkout 也须与该提交一致。

```bash
node deploy/ack/manual-deploy-ops.ts publication-status \
  --deployment-root "$DEPLOYMENT_ROOT" --env "$DEPLOY_ENVIRONMENT"

node deploy/ack/manual-deploy-ops.ts publication-resume \
  --deployment-root "$DEPLOYMENT_ROOT" --env "$DEPLOY_ENVIRONMENT" "$PUBLICATION_ID"
```

两个命令均核对集群、namespace 安装归属和已部署的 Helm revision，再从该 revision 选择已有的发布 ID。
单个 ID 放在最后一个参数，`--` 等带连字符的 ID 按字面查找。省略 ID 或传入空字符串时读取或处理
该 revision 的全部所选发布。空计划不调用发布传输。
传输仍依赖现有生产 TLS 通道，预览槽位上的非空计划会停止。输出仅包含发布 ID、状态和汇总计数。

`publication-status` 只读。`publication-resume` 使用已选 ID 的原授权和记录，沿用同一条发布路径。
传输写入结果不明时，读取同一 ID 的持久状态。恢复前应确认仍是原来的部署和发布 ID。

## 恢复 p1 部署状态

[手工工具](manual-deploy-ops.ts)保留 `reconcile-status` 子命令。它只接受 `--env p1` 与 `--deployment-root`，
要求受保护 `main` 上同一版本的干净检出、指向该版 `deploy/ack/chart` 的绝对路径、
[当前 workflow 事件与写入身份](preview-slot-writer.ts)。
[Deploy preview](../../.github/workflows/deploy-preview.yml)没有这个派发选项，也没有调用该子命令的步骤。
不能在本机拼装事件或改派 `deploy` 模拟恢复。部署过程中的[内部对账](preview-helm-write.ts)沿原操作进行。

命令核对集群与安装归属，再将实际 namespace UID 交给现有预览状态写入器。写入器确认原写入尝试
已结束，并核对上一次成功部署和当前 Helm revision 的状态。确认完全一致后才更新原状态 Secret。
原写入仍在运行时返回 `PREVIEW_STATE_UNAVAILABLE`。已部署来源变化或上一次部署失败时，
命令成功退出，状态保持原样。

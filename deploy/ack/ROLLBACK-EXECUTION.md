# 回滚检查与执行

受保护调用方可用 `deployRollback(target, args, io)` 执行回滚检查和写入。调用方提供已绑定的环境、安装 UID、
工作负载和 Helm 历史命名空间、固定部署 checkout、受保护 chart、kubeconfig 及命令执行接口。工作负载与历史同址时
使用同一命名空间。分址时先核对迁移后的历史含已部署 revision，安装和 Ingress 继续在工作负载命名空间核对。
集群 UID 读取非零退出即拒绝，即使输出与预期 UID 相同。原 Bash 仅比较该次读取的输出。

`args` 使用目标 revision 和可选的 `--check`。两条路径复用前置核对，按旧顺序检查目标及当前清单、生产域名、网络准入、
单 Agent 兼容和模板发布。清单与 values 暂存于本次私有目录。调用结果只包含目标、前一 revision 和检查模式。
`--check` 在发布检查后返回。正式回滚沿用确认位置，托管调用方必须传入批准所绑定的部署提交和前一 revision。
写前复核绑定及实际 Helm 历史后，依次撤销旧单 Agent 绑定、执行一次 Helm rollback 并运行 Helm test。
Helm rollback 保留 `--wait --timeout 15m --history-max 10`，Helm test 保留 `--timeout 5m`。
p1 先取得变更标记，再用相同版本执行 reconcile。回滚和 reconcile 同时失败时保留首个错误。

网络、单 Agent 兼容和批准复查沿用固定部署仓库的 `networkpolicy-gate.mjs`、`single-agent-release-deploy.mjs`
与其 SQL、`deploy-gate.mjs`。p1 继续用 `deployment-tools.mjs` 核对执行器来源，并调用受保护的
`preview-slot-writer.ts`。发布计划及检查仍由受保护发布入口处理。单 Agent 兼容覆盖保留历史中的 v0.1.7 格式。

托管生产的 Plan 调用此模块的 `--check`，Apply 完成外层审批与恢复检查后调用正式回滚。批准携带
`PLANNED_HELM_COMMIT` 和 `PLANNED_RELEASE` 所绑定的起始 revision，回滚实现会在撤权前重新检查这两项。
专用身份的只读工件描述符只交给网络门禁。写命令返回失败或结果未知时，外层仍读回 Helm revision，不重放写入。
预览入口的接线与单 Agent 五阶段的替换另行交付。

专项位于 `tests/deploy-rollback.test.mjs` 和 `tests/deploy-rollback-preflight.test.mjs`。离线新旧对照将
固定部署仓库的 `deploy.sh`、`scripts/deployment-release.mjs` 和 `scripts/deploy-gate.mjs` 放入仅含通用代码的临时目录，
用 `AGENT_INFRA_ROLLBACK_LEGACY_FIXTURE` 指向此目录。在禁止联网的测试进程中执行专项，测试会生成合成环境，
让两个入口使用同一组外部命令替身，并逐项比对执行参数、顺序和首处拒绝。

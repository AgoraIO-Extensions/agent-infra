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

网络及批准复查沿用固定部署仓库的 `networkpolicy-gate.mjs` 与 `deploy-gate.mjs`。p1 使用受保护派单的
`runPreviewSingleAgentRollback` 检查选定 revision 并在批准后撤权。首次读取时固定私有 kubeconfig 的
文件身份和原字节，批准前后及每次使用前复核。发现变化即停止，预览状态恢复同样须使用原配置。
兼容 SQL 仅通过私有标准输入完整传递一次。撤权结果未知时停止且不再执行 Helm。其他环境继续使用固定部署仓库的
`single-agent-release-deploy.mjs`。p1 的来源核对见 [p1 回滚执行器来源核对](PREVIEW-ROLLBACK-SOURCE.md)。
发布计划、发布检查和 p1 状态仍由受保护入口处理。保留 v0.1.7 历史兼容及其
[移除条件](SINGLE-AGENT-RELEASE.md)。

托管生产的 Plan 调用此模块的 `--check`，Apply 完成外层审批与恢复检查后调用正式回滚。批准携带
`PLANNED_HELM_COMMIT` 和 `PLANNED_RELEASE` 所绑定的起始 revision，回滚实现会在撤权前重新检查这两项。
专用身份的只读工件描述符只交给网络门禁。写命令返回失败或结果未知时，外层仍读回 Helm revision，不重放写入。
预览工作流和生产单 Agent 入口由各自交付段维护。

专项位于 `tests/deploy-rollback.test.mjs` 和 `tests/deploy-rollback-preflight.test.mjs`。离线新旧对照将
固定部署仓库的 `deploy.sh`、`scripts/deployment-release.mjs` 和 `scripts/deploy-gate.mjs` 放入仅含通用代码的临时目录，
用 `AGENT_INFRA_ROLLBACK_LEGACY_FIXTURE` 指向此目录。在禁止联网的测试进程中执行专项，测试会生成合成环境，
让两个入口使用同一组外部命令替身，并逐项比对执行参数、顺序和首处拒绝。

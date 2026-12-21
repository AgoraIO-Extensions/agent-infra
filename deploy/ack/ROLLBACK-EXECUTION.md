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
兼容 SQL 仅通过私有标准输入完整传递一次。撤权结果未知时停止且不再执行 Helm。
p1 的来源核对见 [p1 回滚执行器来源核对](PREVIEW-ROLLBACK-SOURCE.md)。
发布计划、发布检查和 p1 状态仍由受保护入口处理。保留 v0.1.7 历史兼容及其
[移除条件](SINGLE-AGENT-RELEASE.md)。

托管生产的 Plan 调用此模块的 `--check`，Apply 完成外层审批与恢复检查后调用正式回滚。批准携带
`PLANNED_HELM_COMMIT` 和 `PLANNED_RELEASE` 所绑定的起始 revision，回滚实现会在撤权前重新检查这两项。
专用身份的只读工件描述符只交给网络门禁。写命令返回失败或结果未知时，外层仍读回 Helm revision，不重放写入。

托管生产调用方通过 `io.productionSingleAgent` 提供派单来源复核和私有进程通道。
回滚编排只在选定托管生产路径时，从同一受保护执行器加载并调用
[`runProductionSingleAgent`](production-single-agent.ts)，p1 继续使用其归档里的预览适配器。
两处调用都使用本次选定的目标 revision、同一已核定的 kubeconfig、工作负载命名空间和 Helm 历史位置。
核验生产适配读取的当前 revision 编号与状态仍匹配本次选定的历史，并确认原目标仍保留且状态为
`deployed` 或 `superseded`。调用方的来源复核须绑定本次原派单的生产适配器和兼容 SQL 字节。
kubeconfig 的文件身份和内容在批准前后及每条子命令前复核。失败或结果未知时保留固定错误，停止后续 Helm 请求，
进程输出和标准输入留在私有通道。未提供该能力的既有调用仍使用固定部署仓库的 `single-agent-release-deploy.mjs`。
共用生产入口的切换由其原分工单独接入。

专项位于 `tests/deploy-rollback.test.mjs`、`tests/deploy-rollback-preflight.test.mjs` 和
`tests/production-single-agent-rollback.test.mjs`。离线新旧对照将
固定部署仓库的 `deploy.sh`、`scripts/deployment-release.mjs` 和 `scripts/deploy-gate.mjs` 放入仅含通用代码的临时目录，
用 `AGENT_INFRA_ROLLBACK_LEGACY_FIXTURE` 指向此目录。在禁止联网的测试进程中执行专项，测试会生成合成环境，
让两个入口使用同一组外部命令替身，并逐项比对执行参数、顺序和首处拒绝。

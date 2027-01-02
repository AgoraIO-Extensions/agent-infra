# 模板预检运行目录与临时材料

普通或留存预检在决定确需实测并完成原输入检查后，调用 `withTemplatePreflightRun`。
调用方传入环境、`current` 或 `retained` 和 `stateRoot`。
[命令输入](production-template-preflight-inputs.ts)透传 `AGENT_INFRA_STATE_DIR` 时，新建本机任务按[本机状态规则](../../docs/agents/development-harness.md#本机状态与回执)指定。
[运行目录函数](template-preflight-run.ts)未收到 `stateRoot` 时默认取 `~/.local/state/agent-infra`。受保护 runner 沿用本次工作目录。
路径仍为 `template-preflight/<环境>-<UTC 时间戳>`，留存批次追加 `-retained`。
同环境、同类型、同秒的目录已存在时拒绝复用。

回调内以 `stamp`、`grantPrivateKeyFile` 和 `runtimeServiceTokenFile` 填充
`prepareProductionMeasurement` 的材料。普通批次以 `inputDirectory` 和 `evidenceDirectory` 调用
`stageProductionMeasurements`，之后用 `evidenceDirectory` 运行已准备的任务。留存批次仍在证据目录内
使用自己的输出，已有调度器负责等在途任务完成。回调应等待所有使用材料的任务结算。

运行目录在 Git 工作树外，使用 0700，临时材料沿用 0600 和独占创建。
回调可用 `write` 在自己的运行目录中独占写入输入与证据。回调结束或初始化失败后，
仅删除本次创建的 `grant.pem` 和 `service-token`，保留目录、输入、证据及原有文件。
文件或目录被替换时停止对该目标的清理，并尽可能清理仍能核对的材料。
错误返回固定码，调用方不记录材料、目录引用或原异常。

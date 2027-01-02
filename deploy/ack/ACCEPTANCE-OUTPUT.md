# 交互式 accept 的证据与回执

受保护调用方把已选环境、HTTPS origin 和实际验收函数传给 `runAcceptanceOutput`。将回调提供的 `now` 传给验收执行器，将 `evidence` 传给浏览器步骤，并把同一取消生命周期的 signal 传给输出入口。每次调用只运行一次验收，等待执行器完成资源清理并返回最终公开回执。

新建本机任务按[状态与回执规则](../../docs/agents/development-harness.md#本机状态与回执)指定 `AGENT_INFRA_STATE_DIR`。只有调用方未传目录时，[程序](acceptance-output.ts)才默认取 `~/.local/state/agent-infra`。每次运行在 `acceptance/<env>-<UTC 时间戳>` 独占创建 0700 目录。浏览器和最终回执使用同一目录。同一环境同秒再次运行会在开始前返回固定错误，原有证据保持原样。

输出入口沿用验收执行器的主体、真人 Owner 核验、逐模板结果和最终通过状态。它以两空格缩进和末尾换行将公开回执原样写为 0600 的 `receipt.json`，标准输出依次写出相同 JSON 和 `receipt: <路径>` 行。调用方按返回值设置进程退出码，验收通过为 0，失败的已完成回执为 1。无法取得或发布完整回执时，入口抛出固定错误，调用方按失败退出。

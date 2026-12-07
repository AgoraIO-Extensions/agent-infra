# 按 Conversation 隔离 Codex 原生进程与文件边界

本 ADR 记录 #404 的历史 Codex 进程/文件修复。其“不改变部署与 Runtime Contract、
不引入平台统一 Sandbox”的范围结论已由
[Session-owned Sandbox ADR](0017-session-owned-sandbox-isolation.md)替代；以下原生平台实验
和仍适用的进程/文件防护保留，不能作为当前跨 Runtime、跨入口的 Sandbox 验收证据。

[#404](https://github.com/AgoraIO-Extensions/agent-infra/issues/404) 的真实 pinned Codex 双用户复现表明，
同一 Agent 的两个用户共用一个原生进程时，双向都能读到对方的合成私有文件。原生 read-only 沙箱允许
全盘读取，同一 `CODEX_HOME` 也让历史彼此可见，因此仅靠 Session 绑定、不同 `threadId` 或平台能力开关
都不能形成隔离。采用每个 Conversation 代次一个原生进程、一套持久目录。适用执行方式及文件边界由
[工程 Spec §10.9](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#109-codex-原生-conversation-隔离边界)定义。

进程边界是必需的：共享运行身份下，仅靠文件权限不能形成进程隔离。存储键由服务端
从可信 `agentId`/`conversationId`/`sessionGeneration` 派生，使路径不能被 wire 字段选择或穿越，并让恢复
后的会话回到同一目录。

Darwin 上不能用外层 `sandbox-exec`：pinned 版本在 macOS 通过 `/usr/bin/sandbox-exec` 执行工具，实测只要
外层 profile 含任何具有约束力的规则，内层 `sandbox_apply` 即失败；那会让工具普遍不可用，正好构成本票
禁止的假通过。因此 Darwin 采用 pinned Codex 自身的权限 profile，以 session flag 注入而不落盘：持久
`CODEX_HOME` 中出现配置或凭证文件仍然拒绝启动，配置来源也继续限定为 session flag。

Linux 的部署范围、准入及拒绝规则见
[工程 Spec §11.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)。
以正式镜像验证原生工具的本人正例、跨 Conversation 负例和原目录恢复；Darwin 的结果只覆盖本地 profile。

准入改为按进程执行：每个原生进程独立验证 provenance 与受限配置，Driver 打开时不再预启动进程。代价是
部署配置错误在首个 Turn 才暴露，收益是任一进程都不能借另一进程的准入结果获得信任。

历史 #404 的修复未改变当时的部署单元与 Runtime Contract，其验收只覆盖具名 Codex 版本和场景。
当前资源/授权契约与运行验收遵循上述 Sandbox ADR，不把历史门禁解除外推到新范围。

# ADR-0059：在仓库内定义 Codex Agent，并用 hook 约束其边界

本地开发由人发起的主会话驱动，多个会话并行时，规则只靠会话消息传递会在 compact 后丢失，
各会话也会重复取消部署或误判合入门禁。决定在 `.codex/agents/` 中定义实现、评审、发布、验收四个
Codex Agent，各自固定职责、模型和 skill；派出时必须显式指定 `agent_type` 并使用
`fork_turns: none`，Agent 自行从仓库、GitHub 与用户级共享信息读取上下文。四个 Agent 关闭 Codex memories
（`[features] memories = false`，2026-12-02 实测子 Agent 不再收到记忆摘要），用户级记忆里已废弃的流程约定不会带进
它们的上下文。仓库是公开的，Agent
定义只写与机器无关的内容，本机路径、账号与凭据位置保存在用户级 Codex 配置中。

Agent 文件里的 `sandbox_mode` 在用户全局为 full-access 时不阻止写入（2026-12-01 实测），因此边界由
`PreToolUse` hook 实现：hook 输入中的 `agent_type` 识别子 Agent，主会话没有该字段。Codex 只从受信任的
主仓库根目录加载项目级 hooks，不读取 worktree 中的副本（2026-12-02 实测），所以规则代码放在仓库
`scripts/dev-agents/`，由用户级 hooks 文件指向最新 main 的 checkout 调用，登记方式见
[开发 Harness](../agents/development-harness.md#codex-hooks)。
本仓库 agent-infra 的部署写操作只允许发布 Agent 执行，这一条对主会话同样生效。合入命令只允许评审 Agent 执行，
撤销已有 auto-merge 允许主会话和评审 Agent 执行。执行顺序与命令见
[工作流 Spec §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。

按命令匹配的 hook 只能防止误操作，刻意改写的等价命令可以绕过它（实测中被拒绝的 `rm -f` 被模型
改写为脚本完成）。生产与预览的真正保护仍是 GitHub Environment、分支保护与集群 RBAC；hook 不能
替代这些门禁，也不作为安全验收证据。

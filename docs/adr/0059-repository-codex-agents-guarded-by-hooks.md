# ADR-0059：在仓库内定义 Codex Agent，并用 hook 约束其边界

> 历史决定。角色与派工部分已由 [Orca 交付方式](../../AGENTS.md#交付方式)取代。现用检查见[开发 Harness](../agents/development-harness.md#codex-hooks)。

2026-12-01 至 02 日，本地并行会话会在上下文压缩后丢失分工，重复取消部署或误判合入条件。
当时的方案把实现、评审、发布、验收定义为四个仓库角色，分别指定职责、模型和技能。
子任务使用独立上下文并关闭记忆，以免沿用旧规则。本机路径、账号与凭据仍留在用户配置中。

当时实测全局 full-access 会使角色文件里的沙箱设置无法限制写入，
且 Codex 只加载受信任主仓库的项目 Hook。于是用户级 PreToolUse 调用主仓库的命令检查，
按角色限制部署、合入和撤销自动合入。[职责调整](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)与[仓库调度退役](https://github.com/AgoraIO-Extensions/agent-infra/issues/6186)后，当前合入职责见
[工作流 Spec §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。

按命令匹配的 hook 只能防止误操作，刻意改写的等价命令可以绕过它（实测中被拒绝的 `rm -f` 被模型
改写为脚本完成）。生产与预览的真正保护仍是 GitHub Environment、分支保护与集群 RBAC；hook 不能
替代这些门禁，也不作为安全验收证据。

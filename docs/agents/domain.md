# Domain Docs

仓库采用 single-context 布局。按当前任务读取对应资料。

- 领域概念与业务边界见 [CONTEXT.md](../../CONTEXT.md)。
- Runtime 与开发工作流用语见 [GLOSSARY.md](../../GLOSSARY.md)。
- [架构决策索引](../adr/README.md)按主题列出两处 ADR。重号时引用具体路径，核对状态与后续决定。
- 文档冲突按[权威来源](../../AGENTS.md#source-of-truth)处理。

## 按任务找入口

| 任务 | 实现与操作说明 |
| --- | --- |
| 开发协作 | [Issue 入口](issue-tracker.md)、[工作说明](issue-work-guidance.md)、[进度记录](issue-status-tracking.md)、[本机工具](development-harness.md)、[Orca 虚拟机](../../scripts/orca-vm/README.md) |
| Web、身份与目录 | [Web UI](../development/web-ui.md)、[身份解析](../../packages/identity/README.md)、[目录同步](../../packages/enterprise-directory/README.md)、[个人 API 查询](personal-api-read.md) |
| 运行与隔离 | [RuntimeHost](../../apps/agent-runtime-host/README.md)、[运行通道](../../packages/agent-runtime/README.md)、[Codex 隔离](codex-isolation.md)、[Sandbox 出网](../development/session-sandbox-egress.md) |
| 自定义 Agent | [迁移](custom-agent-migration.md)、[基础镜像](../../deploy/images/custom-agent-base/README.md)、[Skill Hub 源文件](../../skills/README.md) |
| 部署和排障 | [部署入口](../../deploy/README.md)、[容量](../development/platform-capacity-runbook.md)、[事件和指标](../../packages/observability/README.md)、[Connection 历史授权撤销](../development/connection-historical-revocation-runbook.md) |
| 本地联调 | [E2E 术语](local-e2e-glossary.md)、[整装](../../deploy/local/E2E-HARNESS.md)、[浏览器合成站点](../../tests/local-real-e2e/browser-acceptance-test-site.md) |

[原 POC 差距记录](poc-4109-capability-gaps.md)和[迁移验收记录](custom-agent-migration-acceptance-20261101.md)只用于追溯对应版本。

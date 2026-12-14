# Issue 工作指导

现行交付入口是 [deliver](../../.agents/skills/deliver/SKILL.md)。从 GitHub 回读正文、认领评论、原生依赖和在途 PR。
创建交付票时使用 [Implementation Issue 模板](../../.github/ISSUE_TEMPLATE/implementation.md) 和
[工作流 Spec §5.1](../architecture/SPEC-ai-native-development-workflow.md#51-issue-创建与确认)，
来源与认领见 [Issue Tracker](issue-tracker.md#agent-provenance)。

## 四类工作边界

| 类别 | 处理范围 | 进入实现前必须确认 |
| --- | --- | --- |
| Runtime/Worker/Core | Runtime Host、Worker、Core、原生命令、模型、Sandbox 和执行状态 | Runtime Contract 版本、授权/隔离、unknown/recovery 边界、负向测试和真实调用证据 |
| Deploy/E2E/Channels | Helm、ACK、local harness、E2E、企微、文件面和发布装配 | 当前镜像/配置来源、环境 owner、部署与登录门禁、真实资源回读；fixture 不能代替真实验收 |
| Platform/Web/Skill | Platform API、Web、Skill、目录和用户流程 | 服务端身份与授权、API/OpenAPI 契约、消费者边界、浏览器/可访问性证据 |
| Workflow/Observability | 开发流程、wayfinder、性能、观测、测试稳定性和状态治理 | 明确是实现、调查还是人工门禁；记录可复现窗口、指标和阻塞 owner |

## 通用执行顺序

1. 地图展开、认领与分批按 deliver 第 1–3 步。一个 Issue 由一个主会话负责，使用独立 worktree。
2. 实现与验证按[开发 Harness](development-harness.md)，用 [PR 模板](../../.github/PULL_REQUEST_TEMPLATE.md) 记录证据。
3. 合入、等待和后续派单按 deliver 第 4–5 步及巡检。现场 AC 按
   [工作流 Spec §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)签收。

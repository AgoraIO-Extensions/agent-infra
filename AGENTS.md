# agent-infra Repository Guidance

## Project Context

本仓库聚焦企业级 Agent 平台 M1。实现进度见 [README 的当前状态](README.md#当前状态)。

## Source Of Truth

按以下顺序读取与维护文档：

1. [Agent 平台 M1 PRD](docs/prd/PRD-agent-platform-M1.md)：产品范围、行为和验收标准。
2. [Connection M1 PRD](docs/prd/PRD-connection-M1.md)：Connection 的产品范围、授权和隔离标准。
3. [M1 工程架构 Spec](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md)：技术栈、部署单元、模块接口和工程约束。
4. [AI 主导开发工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md)：开发责任、人工检查点、Agent 分工和自动化边界。

PRD 是产品结论的权威来源，开发工作流 Spec 是交付流程的权威来源。工程 Spec 只对[Engineering Baseline](#engineering-baseline) 末段列出的六类边界有约束力，其余小节已冻结，只作参考。主 Issue 的 `AC-N` 规定一张票交付什么，只能在 PRD、这六类边界和 [Security](#security) 之内细化；与它们冲突的 AC 先修改 AC，或先按本节修正文档。代码与冻结的小节不一致时，以代码和 AC 为准，不为此改文档。PRD 与这六类边界相互冲突时，先指出冲突并修正文档。

[Connection M1 HLD](docs/architecture/HLD-connection-M1.md) 与 [Agent Runtime M1 HLD](docs/architecture/HLD-agent-runtime-M1.md) 已冻结，只作参考。Connection 的授权和隔离以 Connection PRD 和工程 Spec 的 Connection 授权边界为准，跨用户、跨 Agent、跨 Connection 的访问按 [Security](#security) 写负向测试。HLD 或 ADR 不能覆盖 PRD 或这六类边界，也不得以评审批准、开发 fixture、环境变量或兼容性开关绕过授权与隔离门禁。

本地 `archive/` 与 `research/` 已被 Git 忽略，只用于保留历史和调研证据，不是当前需求或架构依据。不要把其中的旧结论恢复到正式文档。

## Agent skills

### Issue tracker

Issues 与 specs 使用 `AgoraIO-Extensions/agent-infra` GitHub Issues；创建的 Issue/PR 必须带一个
`agent:*` 来源标签并记录 `Agent-Session-ID`；规划优先级使用 `priority:P0`、`priority:P1`、
`priority:P2`。参见 [Issue Tracker](docs/agents/issue-tracker.md)。
Issue 认领、交接和 Issue Gate 的会话一致性规则见[工作流 Spec §5.3](docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

### Triage labels

使用五个默认 canonical triage labels。参见
[Triage Labels](docs/agents/triage-labels.md)。

### Domain docs

采用 single-context 布局。参见
[Domain Docs](docs/agents/domain.md)。

## Codex Agents

### 交付方式

按[工作流 Spec §2](docs/architecture/SPEC-ai-native-development-workflow.md#2-基本原则)，关联任务沿用原负责聊天，优先用 Orca 子 Worker。
先按项目、Issue、PR 或版本查原负责人、Item、聊天、派单和工作区。只有无关新目标或用户明确要求才另开顶层聊天。
交付协调只管开发和评审。
上线负责人协调发布、部署问题和部署后的现场验收。需要改代码或配置时，开 Issue 交给交付协调安排修复。
角色之间只通过 GitHub 的 Issue、PR、评审和运行结果交接。评审与验收各用不同于实现的模型，彼此独立，都不读开发会话。
在途 PR、返工、异常恢复、送审验证和提交按[工作流 Spec §2.1 五项交付规则](docs/architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)执行。

| 任务工作区 | 职责 |
| --- | --- |
| `dev-<Issue>` | 交付协调为每张开发票派 Codex Worker，使用独立 worktree，实现、验证、开非 Draft PR，处理 CI 和返工。 |
| `review-<PR>` | 「独立评审」Bot 为每个 PR 派独立的只读 DeepSeek Worker，按 [CODING_STANDARDS.md](CODING_STANDARDS.md) 评审。实现用 DeepSeek 时由交付协调改派 Codex 或 Kiro。按派单回执核对实际模型。 |
| `release-<tag>` | 上线负责人按部署授权派 Codex 发布 Worker，负责部署写操作和私有 Helm 仓库的 PR。[HCI 供应方部署](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)另有分工。 |
| `accept-<tag>` | 部署成功后由上线负责人派验收 Worker，默认用 Kiro，实现用 Kiro 时改用 Codex。按[工作流 §10.2](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)取证。只在指定环境运行 `status`、`verify` 和业务 `accept`，集群只读。 |

- 同一任务同一角色的追问、返工和复审由原协调聊天用 `send --to dispatch:<原派单 ID>` 续做。新分工用
  `worker-start`。跨 Bot 交接优先投接收方原 Item 或已有聊天，首次联系投其主聊天。定时唤醒沿用负责聊天。
  派单、回读和收尾见 [Orca 工作区](.agents/skills/deliver/ORCA.md#派工与收尾)。保留在途旧聊天，归属或结果不明时先核对，不重派。
- 「独立评审」Bot 可在同一聊天接多个 PR。每个 PR 的 Item 单独关联 PR 和评审 Dispatch，换头续原派单。
  评审 Worker 只交回证据和结论。评审评论、讨论及[合入](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)由获授权的独立评审负责人处理。
- 手动推进见 [deliver](.agents/skills/deliver/SKILL.md)。不派旧的仓库子 Agent，不给已停用的 Bot 派任务。
  评审和验收不改实现、不推分支、不做部署写操作。Codex 的权限检查见[开发 Harness](docs/agents/development-harness.md#codex-hooks)。
- 按任务类型和两机运行中的开发会话数选择位置。开发优先放 129，评审和只读验收优先放本机。
  发布、监督及使用本机已登录浏览器或桌面的验收只放本机。计数与资源冲突时的让步见
  [#6017 第 5、7 条](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)，让步由交付协调执行。
  [#6040](https://github.com/AgoraIO-Extensions/agent-infra/issues/6040) 的脚本改动合入 main 前，开发会话上限和排队以 #6017 第 7 条的表为准，
  合入后以 [`coordinate-check.mjs` 的 `limits` 和 `placement`](scripts/dev-agents/coordinate-check.mjs)为准。
- 机器资源巡检只告警，不限制开会话。调度者协调清理 bot 的职责和清理后的安排见
  [#6017「已定 / 不做」](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)。
- 远程派单只写 Issue、PR、分支和提交，不传本机路径或凭据。远程会话只在自己的 worktree 提交，不 push、不用 `gh`。
  交付协调在本机取回提交。Git 推送和 GitHub 操作都在本机完成。
- 并行任务各从最新 `origin/main` 开独立 worktree，不叠加在途分支。同一文件可以并行修改，后合入方用
  `git merge origin/main` 解决冲突并复验。给在途任务留足两机和 CI 容量，不动它们的环境。共享仓库不用 `git stash`。
- 同票获准并行时，按 Issue 记录的分工给 `dev-<Issue>` 加工作区后缀，每个 PR 分别评审。
  保留在途 PR 的作者和 Issue 认领。独立认领按[工作流 §5.3](docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)处理。
  对应 PR 合入或验收结束后，先确认任务工作区干净且没有未推送的提交，再清理。
- 监督者只报告异常，信号阈值、去重和推送上限见 [`supervise.mjs` 的 `limits`](scripts/dev-agents/supervise.mjs)。
  交付协调、机器资源巡检、监督者、每日上线和上线周报的运行时间以 Orca 中各自的 automation 定义为准。
  每日上线的版本选择和故障处理见 [#6017「已定 / 不做」](https://github.com/AgoraIO-Extensions/agent-infra/issues/6017)。
- 本地只跑改动涉及的测试，全量测试交给 CI。按[本地验证](#本地验证)核对预检结果。
- 用户定下的长期规则当轮写入对应的权威文档、脚本或配置。相关 skill 和 bot 的 `SOUL.md` 写职责和指针。

### 何时停下来问人

只有四种原因可以等人（[ADR-0062](docs/adr/0062-blockers-declare-a-wait-condition.md)）：

- 不可逆操作需要用户确认：删除带 PVC 的资源、生产或预览 namespace、数据库数据。
- 只有用户本人能做的身份动作：需要用户手机或本人到场的 MFA、扫码和当面确认。
- 要增加 [M1 PRD](docs/prd/PRD-agent-platform-M1.md) 之外的能力，必须先问用户，不能按超时同意处理。
  上线负责人只能在 M1 PRD 内删减或延后试点范围。把决定发给用户后，24 小时内没有反对即生效，用户随时可以推翻。
  生效范围见 [#6015「已定 / 不做」](https://github.com/AgoraIO-Extensions/agent-infra/issues/6015)。
  切片内的 AC 取舍和其他未知不阻塞工作，按下文的答复期限规则给出推荐方案。
- 外部方的交付或回复，例如其他团队的接口、材料或权限。Codex 服务端拒绝（例如安全策略 403、请求被拦截）不是外部方，
  不登记人工事项：记在本地状态，继续其他可执行的工作。

本机已登录的浏览器或桌面会话里能完成的操作先用 Computer Use 自己完成，包括以用户身份批准、控制台登录与读取，以及外部方
信息里能在这些会话中查到的部分（用户 2026-12-13 决定，#5578）。工具中出现凭据时，只在普通本地状态记脱敏事件和必要的原路径引用，
无需登记人工事项。普通状态、通知和共享证据禁止写入凭据值、含密截图和用户会话正文。

确需等人时，按 [deliver 第 5 步](.agents/skills/deliver/SKILL.md#5-卡住)登记人工事项。
旧巡检停用期间，登记不代表用户已收到通知。人工事项的写法、外部依赖与一般答复期限按
[ADR-0064](docs/adr/0064-human-asks-are-written-for-the-user.md)执行。用户在对话里做的决定，当轮写进对应 Issue 正文的「已定 / 不做」。
已关闭 Issue 的现场 AC 需要人工参与时按[工作流 §10.2](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)汇总，不登记卡点。
问之前先查仓库文档、Issue 与 PR、用户级共享信息和本地状态。自行引入的审批、证明或改造条件撤回，沿原路继续。

主会话及其派出的 Agent 不以用户名义联系任何人：不给他人发企微、邮件或即时消息，不在 Jira 等外部工单里向他人提问或催办。
需要外部方时按 [deliver 第 5 步](.agents/skills/deliver/SKILL.md#5-卡住)先问用户是否保留这个依赖，保留后再登记外部方人工事项，
由用户联系。本仓库与部署仓库的 Issue、PR 和评审评论，以及给用户本人的通知不受此限。

## Repository Layout

- `apps/`：Agent 平台 Web、API、Worker、RuntimeHost 与目录同步的进程入口；Connection 服务源码在独立私有仓库维护。
- `packages/`：被多个真实调用方复用的配置、领域或 Adapter 模块。
- `tests/`：跨应用 smoke、契约、集成、端到端和负载测试入口。
- `docs/prd/`：正式产品需求，只写已确认的产品结论。
- `docs/architecture/`：工程架构和跨模块技术决策。
- `docs/agents/`：Agent 操作入口，只引用正式工作流，不重复定义流程状态。
- `README.md`：面向团队的仓库入口和文档导航。
- `AGENTS.md`：编码 Agent 的全仓工作规则。

新增代码目录遵循架构 Spec 中定义的 `apps/`、`packages/`、`migrations/`、`deploy/` 和 `tests/` 边界。不要创建没有实际实现的占位目录。

只有某个子项目出现稳定且不同的命令、语言或安全约束时，才在该目录增加嵌套 `AGENTS.md`。嵌套文件只写差异，不复制根文件。

## M1 Scope Discipline

- 不把 Roadmap 能力提前加入 M1。
- 不因历史稿存在某项需求就自动恢复该需求。
- 产品 PRD 不记录讨论过程、实现术语或未确认观点。
- 工程实现细节写在代码契约和 Issue 里，不进入产品 PRD。
- 修改一个系统的接口或数据归属时，检查另一份 PRD 和工程 Spec 是否需要同步。

## Engineering Baseline

- 自有代码保持全 TypeScript，Better-T-Stack 只用于初始化工程骨架；不修改上游代码，上游能力缺口按[工程 Spec §10.11](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1011-codex-上游原生补丁与执行屏障)记录。PR-Agent 直接使用官方 Action，遵循[工作流 Spec §7.3](docs/architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review)。
- Web 使用 React、TanStack Router 和 Vite。
- 后端使用 Hono 与 Node.js LTS。
- PostgreSQL 与 Drizzle 保存权威业务数据。
- 浏览器和内部接口使用 OpenAPI HTTP/JSON；对话增量使用 SSE。
- pnpm workspace 与 Turborepo 管理单仓库任务。
- Agent 平台与 Connection 使用独立模块、数据库账号和部署单元。

改变语言、权威数据归属、部署单元、身份传递、Connection 授权或 Agent Runtime Contract 这六类边界前，先更新工程 Spec。
ADR 只在一项决定同时满足三条时才写：难以逆转、有真实的权衡、未来的读者会疑惑为什么这样做。部署、流程和证据方面的调整不写 ADR，
写在对应 Issue 里。

## Module Boundaries

- `apps/*` 只负责进程启动、依赖装配和协议接入。
- 领域规则不能直接写在 Hono 路由、React 页面、Drizzle 查询或 Kubernetes Adapter 中。
- 平台产品状态以 Platform DB 为准，Kubernetes 只保存实际运行状态。
- Connection 凭证与外部账号属于 Connection；Agent、模型和浏览器不能获得原始凭证。
- 当前用户、组织、Agent 和 Connection 授权必须由服务端解析，不能信任调用方提交的身份字段。
- 只在存在两个真实 Adapter 时增加可替换接口，避免没有实际变化点的抽象。

## Documentation Rules

- 使用简洁、明确的中文，保留必要的英文技术名词。
- 一个结论只在一份权威文档中完整表述；其他文档使用相对链接引用。
- 修改文件路径或标题时，同步检查全部相对链接。
- 不提交聊天记录、调研过程、临时方案、个人路径或机器状态。
- `archive/` 和 `research/` 保持本地且不进入 Git 历史。

## 本地验证

测试范围见[交付方式](#交付方式)。提交前运行 `node scripts/dev-preflight.mjs plan`，按 receipt 执行 required 项并记录 skipped 的理由。`pnpm test:meta` 由 CI 运行，本地列入 `skipped`，理由为「由 CI 运行」。
验证命令、适用范围及本地 Docker 的用途见[开发 Harness](docs/agents/development-harness.md#验证计划)。

## Local E2E Harness

涉及本地 E2E、镜像装配、固定 kind 集群或 Platform/Runtime 部署时，先阅读
[本地 E2E Harness](deploy/local/E2E-HARNESS.md)，再使用
`node deploy/local/e2e-harness.mjs`。Harness 按当前 worktree 的 upstream 同步源码，
为基础设施镜像优先复用 GHCR Digest，为 Platform 业务镜像在本地构建；不要直接从脏工作树
执行 Compose/Helm，不要操作未声明的 Docker context、kind 集群、namespace 或保留入口。

## Security

- 不提交 Token、API Key、OAuth Secret、真实凭证或包含它们的示例。
- `.env` 只保留本地；需要说明配置时提交脱敏的 `.env.example`。
- 日志、错误、测试 fixture 和文档不得包含外部账号凭证或普通用户会话正文。
- 任何跨用户、跨 Agent 或跨 Connection 的访问都必须有负向测试。

## Git And Review

- 所有可能产生 PR 的工作遵循 [AI 主导开发工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md#2-基本原则) 的 `Issue -> 实现与验证 -> PR` 规则；创建任务分支、修改文件或提交代码前，必须先确认内容完整的 primary Issue。
- 开发 worktree 和验证计划遵循[开发 Harness](docs/agents/development-harness.md)：创建前 fetch `origin/main`、锁定并回读 exact SHA；验证用 `dev-preflight` 输出 required/skipped/reason receipt。通用 skill 不能覆盖本仓库的人工监督和 source provenance 门禁。
- 保持改动范围与当前任务一致，不顺手恢复本地历史材料或重构无关文档。
- 提交前检查 `git status`、完整 diff 和 `node scripts/dev-preflight.mjs plan`；按 receipt 执行适用命令。
- Commit 使用简洁的 Conventional Commit，例如 `docs: refine M1 architecture`。
- 未经用户明确要求，不执行 force push、历史重写或破坏性清理。

# agent-infra Repository Guidance

## Project Context

`agent-infra` 是企业级 Agent 平台。仓库已进入 M1 领域功能实现阶段，Platform 的 Agent 管理、配置、持久化和 HTTP Adapter 已实现；其他部署单元按工程架构 Spec 逐步实现。

## Source Of Truth

按以下顺序读取与维护文档：

1. [Agent 平台 M1 PRD](docs/prd/PRD-agent-platform-M1.md)：产品范围、行为和验收标准。
2. [Connection M1 PRD](docs/prd/PRD-connection-M1.md)：Connection 的产品范围、授权和隔离标准。
3. [M1 工程架构 Spec](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md)：技术栈、部署单元、模块接口和工程约束。
4. [AI 主导开发工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md)：开发责任、人工检查点、Agent 分工和自动化边界。

PRD 是产品结论的权威来源，工程 Spec 是实现边界的权威来源，开发工作流 Spec 是交付流程的权威来源。文档冲突时不要自行选择，先明确冲突并修正文档。

Connection 相关工作还必须遵守 [Connection M1 HLD](docs/architecture/HLD-connection-M1.md)。实现、测试、部署配置和文档都要先映射到适用的 HLD 条款；发现与 HLD、PRD 或工程 Spec 的偏差、缺失门禁或相互冲突时，先报告并按上述 Source Of Truth 顺序修正文档、完成评审后再实施。HLD 或 ADR 不能单独覆盖 PRD 或工程 Spec，也不得以评审批准、开发 fixture、环境变量、部署说明或兼容性开关绕过适用门禁。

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

主会话按 [deliver](.agents/skills/deliver/SKILL.md) 推进一个 Issue 或一张地图，派出
`.codex/agents/` 下的四个 Agent，边界见
[ADR-0059](docs/adr/0059-repository-codex-agents-guarded-by-hooks.md)：

| Agent | 何时派出 |
| --- | --- |
| `implementer` | 主 Issue 正文已有可验证的 `AC-N`，需要写代码并开 PR |
| `reviewer` | PR 已开出，需要独立评审、处理 PR-Agent 讨论并按[工作流 Spec §9](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)合入 |
| `releaser` | agent-infra 预览部署、Daily 生产发版或紧急修复发版；负责私有 helm 仓库 PR |
| `verifier` | 需要在真实环境按现场 AC 取证：Daily 验收会话的每日一轮，或未关闭的现场 Issue（交付物是现场操作，或为下游取证而保持开放） |

- agent-infra 部署写操作只由发布 Agent 执行。Agents Anywhere 的 HCI 部署职责见
  [工程 Spec §21.2.2](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。
- 现场 AC 不阻塞 Issue 关闭和依赖，由 Daily 验收会话每天集中验证，见[工作流 Spec §10.2](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
- 派单显式传 `agent_type`，`fork_turns` 用 `none`；消息只写 Issue 或 PR 链接和要执行的 skill，其余由 Agent 自己读取。
  Daily 验收会话派 verifier 时另写本轮要验的 AC 编号和环境；做生产冒烟时写「生产 accept 冒烟」，不带 Issue。它派 releaser 做生产发版时
  写「Daily 生产发版 <提交>」，排查生产部署链时写「Daily 排查生产部署链」，都不带 Issue；派 releaser 部署 p1 时照常写在等的 Issue。
- 同一个 Issue 同一时间只由一个主会话负责；跨会话的结论写进 Issue 评论、HLD 或 ADR。
- 要其他会话做事，用 `node scripts/dev-agents/state.mjs notify <issue> <内容> --from <本会话 ID>` 交给该 Issue
  的负责会话，不用 Codex 的会话间消息工具，也不等用户授权。只是让对方知道的事实写进该 Issue 的评论，不发通知。内容写当前
  完整状态，不写增量：同一发送方关于同一 Issue 只保留最新一条未读通知，同一 Issue 上的不同事情用 `--key <话题>` 区分；
  通知缺省 24 小时过期。
- 不同 Issue 的会话可以改同一个文件：各自在独立 worktree 从最新 main 开发，冲突由后合入方 `git merge origin/main` 解决。
  会话之间不申请、授予或等待文件写窗口。
- 进度、Issue 负责关系和卡点记录写进本地状态（`node scripts/dev-agents/state.mjs --help`）；compact 后的任务卡来自这里，巡检通知也按负责关系送到主会话。卡点的登记与排查按 [deliver](.agents/skills/deliver/SKILL.md#5-卡住)。
- 评审规则见 [CODING_STANDARDS.md](CODING_STANDARDS.md)；hook 登记见[开发 Harness](docs/agents/development-harness.md#codex-hooks)。

### 何时停下来问人

只有四种原因可以等人（[ADR-0062](docs/adr/0062-blockers-declare-a-wait-condition.md)）：

- 不可逆操作需要用户确认：删除带 PVC 的资源、生产或预览 namespace、数据库数据。
- 只有用户本人能做的身份动作：需要用户手机或本人到场的 MFA、扫码和当面确认。
- 需要改 AC 或产品范围的决定。
- 外部方的交付或回复，例如其他团队的接口、材料或权限。Codex 服务端拒绝（例如安全策略 403、请求被拦截）不是外部方，
  不登记人工事项：记在本地状态，继续其他可执行的工作。

本机已登录的浏览器或桌面会话里能完成的操作先用 Computer Use 自己完成，包括以用户身份批准、控制台登录与读取，以及外部方
信息里能在这些会话中查到的部分（用户 2026-12-13 决定，#5578）。工具记录里出现的凭据记在本地状态，不登记人工事项。

属于其中一种时，按 [deliver 第 5 步](.agents/skills/deliver/SKILL.md#5-卡住)登记人工事项，由巡检推送给用户；只在自己的对话里问，
用户收不到。人工事项的写法、外部依赖与答复期限按 [ADR-0064](docs/adr/0064-human-asks-are-written-for-the-user.md)：外部方的依赖先问用户
是否保留，用户保留后才登记外部方事项。用户在对话里做的决定，当轮写进该 Issue 正文的「已定 / 不做」一节。已关闭 Issue 上现场 AC 的人工步骤不是卡点，不登记人工事项，由 Daily 验收会话每天汇总给用户。
不属于时自己继续：问之前先查过仓库文档、Issue 与 PR、用户级共享信息和本地状态；
自己选的方案带来的审批、证明或改造条件撤回，沿原路继续；评审第 2 轮仍不通过由主会话决定，见 deliver 第 4 步。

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
- 工程实现细节进入架构 Spec、ADR 或代码契约，不进入产品 PRD。
- 修改一个系统的接口或数据归属时，检查另一份 PRD 和工程 Spec 是否需要同步。

## Engineering Baseline

- 自有代码保持全 TypeScript，Better-T-Stack 只用于初始化工程骨架；不修改上游代码，上游能力缺口按[工程 Spec §10.11](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1011-codex-上游原生补丁与执行屏障)记录。PR-Agent 直接使用官方 Action，遵循[工作流 Spec §7.3](docs/architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review)。
- Web 使用 React、TanStack Router 和 Vite。
- 后端使用 Hono 与 Node.js LTS。
- PostgreSQL 与 Drizzle 保存权威业务数据。
- 浏览器和内部接口使用 OpenAPI HTTP/JSON；对话增量使用 SSE。
- pnpm workspace 与 Turborepo 管理单仓库任务。
- Agent 平台与 Connection 使用独立模块、数据库账号和部署单元。

改变语言、权威数据归属、部署单元、身份传递、Connection 授权或 Agent Runtime Contract 前，先更新工程 Spec；实现阶段通过 ADR 记录已批准的架构变更。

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

## Current Validation Commands

修改仓库内容后，从仓库根目录按顺序执行：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm check-types
pnpm test
pnpm build
pnpm smoke
npx --yes markdownlint-cli2@0.23.2 README.md AGENTS.md ".github/**/*.md" "docs/**/*.md"
npx --yes --package=markdown-link-check@3.15.0 -c \
  "node .github/scripts/check-markdown-links.mjs \"\$(command -v markdown-link-check)\""
node .github/scripts/verify-workflow-policy.mjs
.github/scripts/run-actionlint.sh
git diff --check
```

部署镜像以 CI 构建为准：CI heavy validation 在 PR head 上构建受影响的部署镜像（「Build deployment images」），
PR Gate 要求它通过。本地 `pnpm docker:build` 只用于排查镜像问题，不是提交前的必跑项。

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

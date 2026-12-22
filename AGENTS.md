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

下文有关派工、通知和本地状态的旧规则与本节冲突时，以本节为准。旧流程在 [#6017] 中退役。

- 开发、评审、发布、验收分别开独立的 Orca 会话，一个任务一个会话，完成即关。会话之间只通过 GitHub 上的
  Issue、PR、评审和运行结果交接。评审和验收不读开发会话。
- 评审和验收都用与实现不同的模型。Codex 实现的 PR 交给不同的 Kiro 会话评审和验收，不派 `reviewer`、`verifier`。
- 交付协调按任务类型和两台机器的负载选择本机或 `10.90.0.129`，开发优先放在 129。
  发布、监督和需要使用本机已登录浏览器或桌面会话的验收只在本机进行。容量和阈值以 [#6017] 为准。
- 远程会话只在自己的 worktree 里提交，不执行 `git push`，不用 `gh`。Git 推送和 GitHub 操作都在本机完成。
- 其他工作可以并发，前提是不影响正在推进的任务。给这些任务留足本机和 129 的容量，不挤占 CI，不改动它们在用的环境。
- 本地只跑改动涉及的测试，全量测试交给 CI。预检规则调整见 [#6021](https://github.com/AgoraIO-Extensions/agent-infra/issues/6021)。
- 用户定下的长期规则要在当轮写进本文件、相关 skill 或 bot 的 `SOUL.md`，不能只通知会话。

[#6017]: https://github.com/AgoraIO-Extensions/agent-infra/issues/6017

### 过渡期的派工与协作

主会话按 [deliver](.agents/skills/deliver/SKILL.md) 推进一个 Issue 或一张地图，派出
`.codex/agents/` 下的四个 Agent，边界见
[ADR-0059](docs/adr/0059-repository-codex-agents-guarded-by-hooks.md)：

| Agent | 何时派出 |
| --- | --- |
| `implementer` | 主 Issue 符合[工作流 Spec §5.1](docs/architecture/SPEC-ai-native-development-workflow.md#51-issue-创建与确认)，需要实现改动并开 PR |
| `reviewer` | PR 已开出，需要处理 PR-Agent 讨论、独立评审并按[工作流 Spec §9](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)合入 |
| `releaser` | agent-infra 预览部署或紧急修复发版；负责私有 helm 仓库 PR |
| `verifier` | 需要在真实环境按现场 AC 取证：Daily 验收会话本次选中的 AC，或未关闭的现场 Issue（交付物是现场操作，或为下游取证而保持开放） |

- 本平台的部署写操作由发布 Agent 执行。验收 Agent 可运行 `status`、`verify`、限定环境的业务 `accept`，集群只读。
  HCI 部署职责见[工程 Spec §21.2.2](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。
- 现场 AC 随 Issue 关闭后由 Daily 验收会话验证，规则见[工作流 Spec §10.2](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
- 派单显式传 `agent_type` 和 `fork_turns: "none"`。普通派单只写 Issue 或 PR 链接和要执行的 skill，Daily 等 p1 部署也写在等的 Issue。
  指定验收另写本轮 AC 编号和环境，Daily 派现场验收时同时附预留编号。紧急修复的派单独立于 Issue：给发布 Agent，写明要交付的修复及生产故障或安全问题。
- 同一个 Issue 同一时间只由一个主会话负责；跨会话的结论写进 Issue 评论。
- 主会话的监督和跨角色接续复用已经核实的同一事实，交回时带证据和等待条件。纯等待使用已有共享信号、相关事件或明确复查期限，
  不通过反复读取聊天、Issue 日志、PR、CI 或混合命令绕过等待。通知或到期接续只读取匹配增量；首次核实、事实变化、读取异常、
  明确门禁以及工作流 §7.3、§9 的原生核实与独立评审照常执行。当前负责主会话处理原生 PR 运行结果后，按
  [共享 PR 等待](docs/agents/development-harness.md#共享-pr-等待)明确确认该事实。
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
- 需要改试点切片范围的决定。切片内的 AC 取舍和其他未知不是等人的理由：可以按 deliver 第 5 步问用户，但必须写推荐答案和
  答复期限（缺省 24 小时），到期没有答复就按推荐执行，并写进该 Issue 正文的「已定 / 不做」。
- 外部方的交付或回复，例如其他团队的接口、材料或权限。Codex 服务端拒绝（例如安全策略 403、请求被拦截）不是外部方，
  不登记人工事项：记在本地状态，继续其他可执行的工作。

本机已登录的浏览器或桌面会话里能完成的操作先用 Computer Use 自己完成，包括以用户身份批准、控制台登录与读取，以及外部方
信息里能在这些会话中查到的部分（用户 2026-12-13 决定，#5578）。工具中出现凭据时，只在普通本地状态记脱敏事件和必要的原路径引用，
无需登记人工事项。普通状态、通知和共享证据禁止写入凭据值、含密截图和用户会话正文。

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

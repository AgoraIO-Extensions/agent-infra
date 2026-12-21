# agent-infra AI 主导开发工作流 Spec

## 1. 文档目的

本文定义本仓库的本地开发、评审、确定性 CI 和人工合并条件，不改变产品 Platform Worker、
Agent Runtime 或 Connection 的运行职责。

## 2. 基本原则

- 所有开发工作按 `Issue -> 实现与验证 -> PR` 执行。创建任务分支、修改文件或提交代码前，
  必须确认内容完整的 primary Issue；不得事后补建 Issue 或用占位 PR 追认实现。
- 人确认范围与授权，使用本地 Agent 实现、验证和评审。PR 不要求人工事前评审或 Approve，
  合并仍须满足 required checks、conversation resolution 和分支保护。
- 维护者可按 [§7.2.1](#721-ci-豁免) 使用 `ci:skip` 明确豁免单个 PR 的 CI；AI 不能自行豁免。
- GitHub Issues、PR、原生 Actions 结果和分支保护是交付事实来源。
- 仓库不运行无人值守开发 Agent；Codex Worker、gh-aw Issue-to-PR、自动 repair、授权周期、
  Blocker Reconciler 和 Workflow Outcome 通知/自动重开 Issue 链路均退役。
- 本地验证、受控 fixture 与真实外部验收分别记录；未执行、失败或跳过不能描述为完成。

本地开发可使用仓库定义的 Codex Agent（实现、评审、发布、验收），定义与派单规则见
[`AGENTS.md`](../../AGENTS.md#codex-agents) 和 [ADR-0059](../adr/0059-repository-codex-agents-guarded-by-hooks.md)。
GitHub Issue、依赖、PR、CI 和 Project 仍是事实源；本地记录不替代权威状态或人工门禁。

## 3. 需求与文档依据

产品范围以 PRD 为准，实现边界以工程 Spec 为准，开发流程以本文为准。Issue、ADR 和本地
Skills 只能细化这些约束。发现需求冲突或验收不明确时，先与负责人确认。

## 4. 身份与配置

- `CODEOWNERS` 使用 `@AgoraIO-Extensions/agent-infra-owners` 进行责任路由。人工 Approve 不是
  合并前置条件；现场 AC 由 Daily 验收会话验证，见 [§10.2](#102-现场-ac-签收与版本回归)。
- Issue Gate 直接使用 GitHub Actions 原生 job 结果，不调用 Check Run 写接口。
- `main` 唯一的 required status check 是 GitHub Actions App `15368` 的 `PR Gate`。
  GitHub 另行要求所有 review thread 已解决。看到 `All comments must be resolved` 时，处理并解决相应讨论。
- 删除无人值守开发和旧 Reviewer 专用 Secret、Variable、workflow 与运行配置。PR-Agent
  凭证及普通 CI/Auto-merge 的必要凭证保留。

## 5. Issue 契约

### 5.1 Issue 创建与确认

Implementation Issue 包含唯一的 `Problem`、`Scope`、`Acceptance criteria`、`Validation` 和
`Blocked by` 二级标题。验收标准使用唯一且稳定的 `AC-N`，写清可观察结果和验证方式。
只能在已部署环境、真实账号或外部系统上取证的 AC 是现场 AC，写成
`- [ ] **AC-N:** （现场）…`；现场 AC 不是关闭条件，验证规则见 [§10.2](#102-现场-ac-签收与版本回归)。
创建时使用[仓库模板](../../.github/ISSUE_TEMPLATE/implementation.md)，来源按 [Issue Tracker](../agents/issue-tracker.md#agent-provenance)。
负责人确认内容后再实现。

### 5.2 实现标签

标签定义见 [Triage Labels](../agents/triage-labels.md)。`ready-for-agent` 表示任务已清晰且适合
本地 Agent 协助；它不触发任何自动执行。`ready-for-human` 用于标记需人工处理或验证的任务。
标签、Issue 编辑和依赖完成均不会自动创建 branch/PR 或修复代码。

### 5.3 Issue 认领与交接

Issue 的当前认领会话默认取正文 provenance 块中的 `Agent-Session-ID`。没有 provenance 块的
Issue 初始认领为空；第一条有效交接评论必须使用 `Handoff-From: none`。之后按评论创建时间顺序
应用有效交接，当前认领只有一个会话。会话 ID 逐字比较，不做前缀、大小写或其他归一化。

交接评论必须包含且只能包含一个以下机器可读块，块外写当前状态、在途 PR 和下一步：

```text
<!-- agent-claim:start -->
Claimed-By-Session: <新会话 ID>
Handoff-From: <当前认领会话 ID 或 none>
<!-- agent-claim:end -->
```

交接只有在评论作者获准，评论没有被编辑（`updated_at` 等于 `created_at`），块格式合法且
`Handoff-From` 等于当时认领时才生效。作者获准是指 GitHub API 返回的 `author_association`
为 `OWNER`、`MEMBER` 或 `COLLABORATOR`，或评论与原 Issue 的作者均为 `User` 且 API 返回的
不可变用户 ID 逐值相同；后一种核对不依赖 Actions token 对私有组织成员身份的可见性。
只比较 API 的实际作者身份，不采信评论正文、用户名相似性或自报来源；缺失、非法 ID、Bot 或
其他作者不能凭 `CONTRIBUTOR` / `NONE` 取得交接权。读取身份或评论失败时 fail closed。
无效评论不改变认领；认领会话需要并行拆成 GitHub sub-issue。会话 ID 仅作追踪标识，不得包含
凭证或会话正文。

### 5.4 依赖

GitHub native issue dependencies 是依赖权威，正文 `Blocked by` 作为投影。负责人和本地 Agent
维护依赖，确认前置任务完成后再开始实现；不再运行后台依赖图协调器或恢复授权。前置 Issue 关闭即满足依赖，
其未验证的现场 AC 不阻塞下游。下游的设计取决于只有现场才能得到的事实时，把该事实单列为
`wayfinder:research` Issue，或保留为未关闭的验收 Issue，照常作为前置。

## 6. 本地实现与验证

使用隔离工作区，遵守产品 PRD、工程 Spec、目录权限和任务范围。开发 worktree 必须由
[开发 Harness](../agents/development-harness.md) 在 fetch `origin/main` 后按 immutable SHA 创建，
或由原生 worktree 工具创建后立即用同一 SHA 回读；没有 provenance receipt 不能开始实现。
验证通过 `node scripts/dev-preflight.mjs plan` 选择 required checks，并记录 source SHA、
required、skipped 和 reason；跳过不等于通过。开发、重试和修复由人或其监督的本地 Agent 执行，
GitHub 不自动生成 Patch、维护 checkpoint 或推送修复。

本仓库不适用要求后台 implementer/merger subagent、无人值守修复或自动合并的通用开发 skill。
例外是仓库 `.codex/agents/` 定义的四个 Codex Agent：它们由人发起的主会话派出，按
[ADR-0059](../adr/0059-repository-codex-agents-guarded-by-hooks.md) 的边界工作，评审 Agent 按
[§9](#9-合并) 执行原生合入。用户执行 `/deliver setup` 登记的巡检 heartbeat 可为仍负责未关闭 Issue 的主会话开出接替会话，视同由人发起。
适用条件为原会话已归档或找不到（#5175），或者 Codex 主会话租约已过期且有超过 2 小时未读的通知（#5317）。
巡检先等待 30 分钟，重新核对有效认领与本地负责关系，开会话前再次复查。接替会话沿用原 goal，按
[§5.3](#53-issue-认领与交接) 认领原会话负责的 Issue。封禁只提示用户（#5226）。执行细节见
[开发 Harness](../agents/development-harness.md#codex-hooks)。其他例外必须先更新本 Spec 并取得负责人确认；skill 的默认行为
不能改变本仓库的 Issue → 实现与验证 → PR 流程。

## 7. Pull Request

### 7.1 PR 内容

PR 正文包含唯一的主 Issue 引用：非现场 AC 均有证据时使用 `Closes #<primary issue>`，合并即关闭 Issue；
仅交付部分代码时使用 `Refs #<primary issue>`，合并不关闭 Issue。两种写法均通过相同的 Issue Gate，
说明问题、最终改动、AC evidence、验证结果和必要的人工验证。primary Issue 必须在 PR 之前创建；
Issue 可以在 PR 创建前后处于 open 或 closed，
只要它仍是有效的非 `wontfix` Issue。一个 Issue 可以由多个 PR 交付，后续 PR 继续引用同一 primary
Issue。文档和普通代码 PR 使用同一规则。

### 7.2 基础 Gate

| 原生 job / required check | 条件 |
| --- | --- |
| `CI` | 确定性构建、静态检查和测试通过，或按 §7.2.1 明确豁免 |
| `Issue Gate` | 唯一主 Issue 存在、非 wontfix，创建时间早于 PR；带 `agent:*` 标签的 PR 还必须使正文 provenance 的 `Agent-Session-ID` 与主 Issue 当前认领会话逐字一致；写 `Closes` 时，主 Issue 中除现场 AC 外的每条 AC 在 PR 验收表中为 `pass`，表中没有的已在 Issue 中勾选（在 Issue 中勾选后编辑 PR 正文即可重跑） |
| `PR Gate` | 汇总当前 PR head 的 CI、secret scan、适用的 Workload kind 和默认分支的 Issue Gate 认领检查。Summary 记录路径跳过或明确豁免的理由 |

`ready-for-human` 仅作为需要人工处理或验证的 label，不生成 required check，也不阻塞合并。

PR 创建、重新打开或推送新提交时，GitHub 按各 workflow 的
`on` 配置运行 [CI](../../.github/workflows/ci.yml) 和
[Issue Gate](../../.github/workflows/pr-gates.yml)；编辑或转为可评审时只运行 Issue Gate。CI 中没有依赖 Draft
状态的检查。PR 正文变化只影响 `PR Gate` 读取的主 Issue 引用与认领，由
[PR Gate refresh](../../.github/workflows/pr-gate-refresh.yml) 以 `pull_request_target` 运行默认分支代码处理：
当前 head 最近一次 CI 的 `PR Gate` 尚未开始时不处理，已开始或已结束时等该运行结束，只重跑 `PR Gate` 这一个
job，其余 job 保留上一次的结果；`PR Gate` 没有成功或失败结果时不重跑。修改 base 分支后推送新提交，或关闭
再打开 PR，以重新校验。
从旧 main 分出的 PR 也可以在原有 head 上运行属性测试。

Issue Gate 的认领检查读取主 Issue 评论的全部分页；交接评论读取失败时 fail closed。认领不一致时
失败描述说明当前会话和交接方法，并按固定类别计数被忽略的认领评论，不输出评论正文或用户名。
没有 `agent:*` 标签的人工 PR 跳过认领检查。
检查读取实时 PR，若已不是触发时的 head 则失败，
不把旧事件的结果当成新 head 的验证。

#### 7.2.1 CI 豁免

具有 PR 标签管理权限的维护者可添加 `ci:skip`，豁免该 PR 的 `CI` workflow 中的仓库检查与
Workload kind。标签使用 GitHub 原生权限管理；AI 不得自行添加豁免标签。被豁免的检查 job 以原生
`skipped` 结束；`CI` 汇总 job 仅报告已豁免并满足 required check，不作为测试通过的证据。

新提交触发 CI 时回读当前标签。添加或移除 `ci:skip` 由独立的 `CI waiver` workflow 处理：它以
`pull_request_target` 运行默认分支代码，不 checkout 或执行 PR head，只对同仓 PR 生效；先取消当前
head 正在执行的 CI，再重跑该 head 最近一次 CI。重跑时 `Check CI exemption` 回读实时标签，因此重跑
旧运行也不能复用已撤销的标签。当前 head 尚无 CI 运行时不处理，由即将开始的运行自行回读。
移除 `ci:skip` 后恢复正常检查，标签保留期间的新提交继续豁免；只操作当前 head 的运行。
读取标签失败时执行完整 CI。豁免后，PR 仍须通过 secret scan、Issue Gate 和 GitHub 的讨论解决检查。
main push、独立 Connection E2E 和现场验收各自执行原有检查。

#### CI runner 选择

同仓 PR 按仓库变量 `PR_CI_RUNNER` 选择机池：未设置或 `github-hosted` 使用 GitHub 托管 runner；`self-hosted`
使用 ECI；`overflow` 在托管 runner 饱和且 ECI 没有积压时使用 ECI，否则使用托管 runner。维护者添加或移除
`ci:self-hosted` 时，系统对当前 head 的 CI 重新调度，并读取实时标签；带该标签的 PR 始终使用 ECI。
Fork PR 使用托管 runner。

`overflow` 的判定读取本仓库最近 15 个进行中或排队运行的 job：有托管 job 排队超过 3 分钟，或本仓库托管 job
进行中与排队合计达到 20 个（组织为 GitHub Free，托管 runner 全组织最多 20 个 job 并发），视为饱和；有 ECI job
排队超过 120 秒视为 ECI 积压。ECI runner 为计算型 4 核实例，合约测试用时与托管 runner 相当（约 18 分钟），
但每个 job 都要从 github.com 完整拉取仓库，跨境连接常被重置；托管模式的一次 CI 要经过约四次托管排队，因此只在
等待已经明显时溢出。读取失败或超过 45 秒时使用托管 runner。判定和计数
写入 `Check CI exemption` 的 Step Summary。`PR_CI_RUNNER` 为 `self-hosted` 或 `overflow` 时，`Check CI exemption`
本身运行在 ECI，不在托管队列中等待；ECI 镜像没有 `gh`，标签和运行状态用 `curl` 与 `jq` 读取。
Secret scan 与 `PR Gate` 使用同一次选择的结果。

同仓 PR 作者本来就能修改自己分支中的 workflow 并把 job 指向 ECI，选择 ECI 不扩大其能力。ECI runner 由 ARC
按需创建，每个 job 使用一个新 pod，用完即删；pod 不挂载凭证，网络只放行集群 DNS 与公网地址，私有网段、
Kubernetes API、Platform API 与云元数据服务不可达。机池定义在部署仓库的 `agent-infra/runners/`。运行默认分支
代码的特权 PR job 由 workflow 规则校验强制使用托管 runner，只有 [§7.3](#73-automated-pr-review) 的固定入口
可以使用受组织策略保护的专用组。

`ci:skip` 独立控制 CI 豁免。main push 在每次运行时读取仓库变量 `MAIN_CI_RUNNER`，
取值 `self-hosted` 时普通任务进入 ECI。两种机池下，Docker、kind、需要 PostgreSQL 容器的后端测试及浏览器
集成测试都使用 GitHub 托管 runner。ECI 模式将桌面和移动浏览器用例分开执行。
`github-hosted` 或未设置时使用托管 runner。机池标签的映射由共享 runner 选择工作流维护。

#### 7.2.2 Daily Gate 与回归样本

PR 对受影响的会话排队和 SSE 资源计数运行小样本性质检查和变异测试。Daily Gate 定时验证
触发时的 main SHA，也支持手动验证 main 历史中的指定 SHA。它运行完整回归测试、构建、smoke、
扩大样本的性质检查和代码变异测试。业务断言失败时保存 source、target、seed 和最小输入，
相同输入复现后判定失败。修复 PR 把该样本加入 `tests/properties/corpus.json`。
Daily 回执绑定受测 SHA、验证器 SHA、run 和 attempt；每个 release candidate 需要自己的
受测 SHA 对应的成功回执。Daily 的结果用于发布。

### 7.3 Automated PR Review

- PR-Agent 按[官方 GitHub Action 用法](https://docs.pr-agent.ai/installation/github/#run-as-a-github-action)
  直接读取 PR 并发布 `/review` 和 `/improve` 评论，关闭 `/describe`。配置全部保留在 workflow
  YAML 中，使用固定 digest 的官方 Action 镜像，不修改上游 runtime。
- 同仓、非 Bot、open 且非 Draft PR 在 `opened`、`reopened`、`ready_for_review` 自动运行。
  仓库 OWNER、MEMBER 或 COLLABORATOR 可以在 open PR 下发送准确的 `/review` 或 `/improve`
  评论请求评审。其他命令、参数和 Bot 评论不触发。连续 push 不自动重跑模型。当前完整 head 没有对应运行时，由能发有效评论的评审 Agent 请求
  `/review`，否则交主会话由有权限者请求。当前 head 已有对应请求或运行时沿用它，等结果再处理讨论。
  CI 只提供独立的检查结果。
- 官方 Action 通过 API 获取 PR，不 checkout 或执行 PR 代码，不加载 PR 的配置文件或 wiki
  配置。保留既有模型、API Secret、超时与 context 上限，写权限只用于原生评论和 Review。
- 评审默认在 GitHub 托管 `ubuntu-24.04` 上运行。仅当仓库变量 `PR_AGENT_ISOLATED_RUNNER`
  为 `1` 且匹配原评审事件、真人发送者和受保护的 main workflow ref 时，才进入隔离组
  `agent-infra-pr-review`。自动触发面的 PR base 也须为 main。未设置、其他值或已获准评审的事件不满足隔离条件时，
  使用原托管入口。评审组必须由组织限制为
  `AgoraIO-Extensions/agent-infra/.github/workflows/pr-agent-review.yml@refs/heads/main` 直接定义的 job。
- 隔离组使用 ARC 的 Kubernetes 容器钩子，要求固定摘要的 job 容器。原生 Docker Action 使用同一固定摘要，
  显式指定镜像的 `/entrypoint.sh`，因钩子会覆盖镜像默认入口。评审和容器检查都先在 job 容器执行固定步骤，
  让无共享卷的 Kubernetes 钩子同步 runner 生成的事件文件，并检查文件非空，再启动 Docker Action。
  策略校验固定事件、runner group、job 容器、Action、配置和权限，评审凭据只绑定到实际评审的 Action 步骤。
  隔离评审的 `TIKTOKEN_CACHE_DIR` 固定指向该镜像内的 LiteLLM 分词表目录。更新镜像摘要时一并验证禁网分词加载。
- 容器检查须先将变量设为 `2`，再由有仓库写权限的真人在受保护的 main 上手动运行同一 workflow。
  该运行使用空权限、不传凭据，在 job 容器检查入口可执行，并在固定摘要的 Action 容器内确认接收到非空事件文件。
  此模式的普通评审继续走托管。真实评审回执和独评仍按 [§9](#9-合并) 核对。
  隔离和回退现场验证通过前保持托管默认。删除开关或设为 `0` 即将新评审切回托管，已调度的评审继续原执行。
- PR-Agent 不维护自定义 Analysis/Publisher、primary Issue 输入、增量 scope、receipt、Coverage、
  recorder/shadow、代理或派生镜像。原生 token 裁剪、文件过滤、分块、空结果与失败提示均由
  上游负责；评论存在不代表完整覆盖，也不保证每种超限情况都能发布“请拆分 PR”。
- PR-Agent 是辅助评审，不提供 required Coverage Check。移除分支保护中的
  `Automated Review Coverage` required context，不把失败改写为成功；CI、Issue Gate 和
  required conversation resolution 保持原样，人工 Approve 不是合并条件。
- PR-Agent 不 Approve、不 Merge、不修改 branch/label，也不解决自己的线程。PR-Agent
  原生讨论由评审 Agent 逐条处理：值得改的退回实现，不改的回复理由后标为已解决；其他作者的讨论
  留给人处理。评审 Agent 在合入前确认 PR-Agent 对当前 head 的评审已完成，合入顺序见 [§9](#9-合并)。
  不接入自定义 repair 或 Workflow Outcome 通知。
- 迁移时移除旧 required context 并回读剩余 Check 的 App 绑定。工作流替换合入后，用默认分支
  重新启用 `pr-agent-review.yml`，再使用后续测试 PR 核验自动 Review/Suggestions 和两个评论命令。实现 PR 的静态检查不替代
  hosted 发布证据。

### 7.4 人工处理标记

自动化不能覆盖真实环境、视觉、权限或外部系统验收时，写成主 Issue 的现场 AC（[§5.1](#51-issue-创建与确认)），
由 Daily 验收会话验证；需要人工处理时在 PR 正文写清内容并添加 `ready-for-human`。该标签表示事后人工处理或验证的可见标记，不触发 workflow，不产生 required
check，也不会因添加、移除或新 commit 阻塞合并。事后复核记录不改变人工 Approve 的可选性质。

## 8. 失败处理

CI 或实现验证失败时由负责人、本地 Agent 查看原生日志和评论，修复后重新提交或重跑。
不通过后台 Worker 自动重试、修复、创建 blocker、发布派生终态 Check 或发送专用终态通知。
合入后发现问题由负责人创建或重开 Issue，决定修复或回退，不自动改动 Issue 生命周期。

## 9. 合并

当前 head 通过分支保护规定的检查（CI 可按 §7.2.1 豁免）且所有讨论解决后，才允许合并。
人工事前评审和 CODEOWNER approval 都不是合并条件。同仓库、目标为默认分支的非 Draft PR
由独立评审 Agent 等待当前完整 head 的 PR-Agent 评审，按 [§7.3](#73-automated-pr-review) 处理讨论，
再完成同一 head 的 Standards 和 Spec 独立评审。
required checks 尚未通过时，主会话等待并在检查通过后唤醒同一评审 Agent。等待期间不登记 auto-merge。
评审 Agent 合入前回读当前完整 head、评审 PASS、讨论状态和全部 required checks。确认条件均满足后，
执行 `gh pr merge <PR> --squash --match-head-commit <已评审的完整 head SHA>`。
PR 写 `Closes` 且主 Issue 仍有未勾选的现场 AC 时，评审 Agent 在执行合入命令前给主 Issue 加 `acceptance:pending`。
GitHub 校验 expected head、required checks 和 required conversation resolution。head 变更时按新 head 复核。

主会话与评审 Agent 可用 `gh pr merge <PR> --disable-auto` 撤销已有 auto-merge。
`auto-merge.yml` 在检测到未解决讨论时异步撤销遗留或人工登记。异步撤销只提供补充防护，
精确 head 的合入保障由上述原生命令提供。

### 9.1 PR #5218 历史合入的单次处置

按 [§6](#6-本地实现与验证)，负责人于 2026-12-07 批准本次处置，见 [#5280](https://github.com/AgoraIO-Extensions/agent-infra/issues/5280)。
处置仅适用于 [PR #5218](https://github.com/AgoraIO-Extensions/agent-infra/pull/5218)，受评 head 为
`01cb1a898f12bde042e7f6c82475be0f00b3c363`，合入提交为 `033017939090a1b3ce729306c544be78fb4204f0`。
原独立只读评审通过后，由 Kiro 协调会话执行合入，属于 §6 和 §9 的执行者角色偏差。保留该历史事实及原验收 FAIL 记录。

本条款生效后，独立验收可沿用 AC-1 至 AC-5 的开发结论，并凭现存证据复核签收
[#5214 AC-6](https://github.com/AgoraIO-Extensions/agent-infra/issues/5214#issuecomment-7453339518)。
复核包括[独立评审及讨论处理](https://github.com/AgoraIO-Extensions/agent-infra/pull/5218#issuecomment-7453241722)、
[同一 head 的 CI](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/47610336482/attempts/3) 和必需检查，
以及[原生固定 SHA 合入证据](https://github.com/AgoraIO-Extensions/agent-infra/issues/5214#issuecomment-7455050886)。

后续合入按 §6、§9 的角色、guard 及其他门禁执行。
[#4520](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520) 的实际资格、采用、恢复、回退与回收按原 AC 取证。
旧资格和 C1 unknown 只按原操作查询，保留原记录、UID 与绑定。该历史处置沿用当时一次新测量的预算。

[#4520 后续授权](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520#issuecomment-7473480611)
另批准原发布者在同一具名隔离安装追加一次合成资格测量，前两次资格登记和 unknown 保留。
原发布者在 [#5309](https://github.com/AgoraIO-Extensions/agent-infra/issues/5309) 正常交付、评审、
合入及签收后，沿原受保护维护入口派发全新 run 的 attempt 1，至多发送一次请求，按
[隔离安装操作说明](../../deploy/ack/ACK-REDEPLOY-WORKFLOW.md)收口。后续评审、合入角色以及
隔离安装的身份与权限沿用现行规则。

[#4520 当前授权](https://github.com/AgoraIO-Extensions/agent-infra/issues/4520#issuecomment-7500455894)
取消后续独立资格的总次数配额。保留先前三次单次授权及对应 claimed/unknown 记录。
原发布者在前次窗口收口后，沿同一受保护入口和同一具名安装登记全新 run 的 attempt 1 和唯一 scope。
每条 operation 至多发送一次，失败或未知按[隔离安装操作说明](../../deploy/ack/ACK-REDEPLOY-WORKFLOW.md)
对账和收口。后续独立意图无需另行确认次数，继续执行原资格窗口、来源与正式采用门禁。

## 10. 安全与验证

本节的发布与部署流程适用于 agent-infra 自身的生产与预览部署。
Agents Anywhere 的 HCI 供应方部署遵循[工程 Spec §21.2.2](SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。

每份 Release Candidate 记录目标环境或槽位、精确的 App source SHA、镜像 digest、合入 PR 的
head 和检查回执，以及该 App SHA 的 Daily 回执。Squash 合并通过 GitHub 的 merge commit
关联 PR head。缺少 Daily 结果时，发布请求复用进行中的运行或触发指定 SHA 的 Daily。

Release Queue 使用 GitHub Actions concurrency。生产 `deploy`、`rollback`、`accept` 和卷维护
`agent-volume-apply` 共用一组，新请求可替换同组尚未开始的请求。预览写操作按槽位使用
`queue: max`，包括该槽位的 `accept`。运行中的写入执行到结束，只读查询独立执行。
获得槽位后完成该命令所需的镜像准备、验证、审批和环境操作。队列状态从 Actions run 和取消原因回读。
主会话在等待该环境时继续推进其余工作。

- `pull_request_target` 使用默认分支可信代码，不 checkout 或执行 PR head。
- GitHub 对 public 仓库默认阻断 `pull_request_target`。本仓库用仓库级 Actions 事件策略，只为
  `pr-gates.yml`、`pr-gate-refresh.yml`、`auto-merge.yml`、`ci-waiver.yml` 和 `pr-agent-review.yml` 显式允许
  `pull_request_target`、`pull_request_review`、`pull_request_review_comment` 与 `issue_comment`。
  新增、改名或删除使用这些事件的 workflow 时，同步更新该策略，并用 hosted 运行验证。
- [§7.3](#73-automated-pr-review) 的无凭据容器检查只在验证期间为
  `.github/workflows/pr-agent-review.yml` 增加 `workflow_dispatch`。先为该精确路径启用独立的仓库级事件策略，
  只允许 `pull_request_target`、`issue_comment` 和 `workflow_dispatch`。回读路径、活动状态和允许事件后，
  再将该路径从共用策略移出，保持其他工作流的事件限制。
  组织评审组继续限制工作流路径和 main，工作流沿用 §7.3 的受保护 main、真人、验证模式、空权限、无凭据和固定摘要要求。
  在 GitHub Actions 回读实际运行的工作流路径、ref、事件与 job，核对允许样本确实由指定组执行、拒绝样本未进入该组。
  允许样本以实际 job 执行回执为准，启动前被拒绝时保留原生失败回执。
  验证结束或异常时恢复原开关和事件策略并回读。先将该路径恢复到共用策略并确认生效，再撤除独立策略。
- Actions 固定完整 commit SHA，Docker Action 固定 image digest；凭证只传给必要步骤。
- Secret 不写入日志、Summary、评论或 Artifact；产品和生产凭证不进入开发自动化。例外只有
  [§10.3](#103-生产部署执行器) 的集群内部署执行器、
  [§10.3.2](#1032-外部服务管理验收接收端恢复) 的集群内专用验收材料，以及
  [§10.4](#104-标准镜像同步) 的镜像同步推送凭据。边界以各节为准。
- 修改 workflow、凭证或 required-check 来源后，必须在默认分支生效后验证真实 GitHub 行为。
  本地 fixture 与实现 PR 的静态检查不能替代 hosted 验证。

### 10.1 ACK 镜像缓存部署

独立的 `ack-image-cache.yml` 只消费本仓成功的正式 `Publish images` 运行的同 attempt
发布回执，校验不可变镜像引用、架构和 source 后输出缓存计划 artifact。执行代码固定为受保护
默认分支，不执行发布输入所指向的历史代码。计划 job 不取得云身份、Kubernetes 凭据或
registry 拉取凭据，其成功只表示计划生成成功。workflow 不执行缓存创建或退休，不取得集群
kubeconfig、Secret get 权限或 registry 凭据；`kubectl -o jsonpath` 是客户端输出过滤，不能作为
Secret 未离开集群的证明。

受控 ACK 运维机或 [§10.3](#103-生产部署执行器) 的部署执行器使用既有 kubeconfig 和 Kubernetes RBAC 消费计划，通过 ImageCache CR
创建/复用缓存并等待 Ready；私有 registry 凭据只引用集群内既有 imagePullSecret。写入前由该
运维入口核验 namespace 与 registry Secret 的类型、身份及删除状态，不向 GitHub 传递 Secret。
退休必须显式确认，规则与权限见 [ACK 镜像缓存](../../deploy/ack/IMAGE-CACHE.md#退休旧缓存)。已批准的
Custom 最终镜像与 init 容器组合由原部署入口生成有界不可变计划，不经 GitHub 传递生产材料。
部署入口每次启用镜像前核对冻结发布的 source、架构与不可变 digest，并按精确镜像组在部署回执中
报告 ECI ImageCache 与 ECS 适用节点的覆盖情况，包括未覆盖的消费者与镜像组、缓存 ID、Ready
及到期状态；缓存覆盖的来源不可确认或证据缺失须明确记录，不能用 Pod Ready 或截断库存代替覆盖证据。
未启用严格 ECI 缓存准入时，缓存未完成、失败、过期或覆盖不全不阻止启用新镜像，也不使部署
或验收失败；冷拉如实记录。source/digest 校验不放宽，来源不符或错 digest 仍拒绝采用或判验收失败。
普通生产 Helm 发布另报告实际声明的自动预热组。完整镜像绑定供运行时选择与 Registry 准入使用，
主动预热组由选定 Helm 基准与现场库存确定，见 §10.3。
启用严格准入时，仍须按[工程 Spec 的 ECI 缓存准入约束](SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)
实时核对精确完整镜像集合、缓存 ID、Ready 与到期时间；缓存未就绪或失效不启用新镜像，
保持 `Never` 且不能回退冷拉，既有 Pod 不受创建准入策略影响。GitHub 发布后尚未执行部署预热时，
不能宣称无人值守预热已完成。

缓存 Ready 不代表 Pod 实际使用缓存。部署后抽样按同 Pod UID 核对 Worker/Session 的期望镜像与
实际 imageID 一致，分别记录缓存 ID、命中证据或冷拉以及启动结果；缺失证据如实标未知，
错 digest 仍算失败。未启用严格准入时不以完全命中作为验收条件；严格准入的失败条件仍按工程 Spec。
缓存不是 Session reserve，不包含用户凭据、会话、PVC 或原生进程状态。

### 10.2 现场 AC 签收与版本回归

现场 AC（[§5.1](#51-issue-创建与确认)）不是 Issue 的关闭条件，也不阻塞依赖（[§5.4](#54-依赖)）。
代码合入且非现场 AC 均有证据时关闭 Issue；此时仍有未验证的现场 AC，Issue 带 `acceptance:pending` 关闭。
PR 合入时由评审 Agent 添加（[§9](#9-合并)），手动关闭时由关闭者添加。交付物本身就是现场操作、没有代码改动的
Issue（例如运维清理、部署配置）在操作完成并取证后关闭，不使用该标签；需要部署写操作（例如回滚演练、销毁后重建）
才能取证的验证也按这类 Issue 处理。这类 Issue 与为下游取证而保持开放的验收 Issue（[§5.4](#54-依赖)）统称未关闭的现场 Issue，
由负责会话派验收 Agent 验证。不新建只做现场验收的 Issue，现场 AC 写在交付该能力的 Issue 中。

Daily 验收会话是负责人开启、专门执行现场验收的主会话，由该对话上的 Codex Desktop 定时任务在北京时间 10:00–22:00
每小时叫醒一次，每次按当前状态判断，设置见 [deliver](../../.agents/skills/deliver/DAILY.md)。当日候选是当天第一次唤醒时最近一次
成功的定时 Daily Gate 的受测提交，当天不再更换。生产有 [§10](#10-安全与验证) 所列运行中或排队的写入时，本次结束。
按 [release 第 1 步](../../.agents/skills/release/SKILL.md#1-读目标状态) 查完整队列、实际写入 attempt 与 Helm 回读。
最后一次确认的版本变更为 rollback 时暂停发版，直到确认后续 deploy 成功。版本或顺序待核实则先补读。
在检查生产是否包含候选之前，按 [release 的写入阶段核对](../../.agents/skills/release/SKILL.md#核对生产写入阶段)读取维护队列、
实际写入 attempt 和受保护 Verify 的已采用版本、App、镜像、安装、revision 与运行阶段。已采用兼容阶段时，即使当日候选已包含
或跨日更新，继续同一版本和 App。确认健康及原门禁通过后，发布 Agent 另起 `deploy` 显式请求启用，各自走 Plan、审批、Apply、
读回和 Verify。以独立 Verify 回读的启用阶段判定这次升级已完成。生产未包含当日候选且没有待启用的兼容部署时，按冻结提交
派发布 Agent，沿用已有 tag 以及对应发布与镜像同步回执。
部署链失败或候选发布、同步失败时派发布 Agent 排查，同一失败 attempt 只派一次。
输入已修正且完整 attempt 记录能证明生产 Plan 失败后未执行 Apply 时，沿用原发版授权和目标，用失败之后的独立 Verify
及实际采用结果重新判断，操作见 [release 排查部署链失败](../../.agents/skills/release/SKILL.md#3-排查部署链失败)。
若历史中已有失败 Apply，按同次受保护回执和完整 attempt 顺序核对版本连续性与原操作边界。核验安装、实际 Helm 历史、原采用来源
和失败之后的独立 Verify。用成功 Apply 的原采用回执锚定同一安装和 Helm revision 存储对象。原记录缺少该证据，
或可能提交的版本、密钥基准、预检采用或标准模板激活仍待核实时，继续排查。历史测量效果按
[工程 Spec §10.4.1](SPEC-agent-infra-M1-engineering-architecture.md#1041-标准模板验证生命周期)保留其未知状态。
仅 [#5758](https://github.com/AgoraIO-Extensions/agent-infra/issues/5758) 固定的历史窗口适用一次性确认。
成功锚点 `49325066018/1` 缺原生采用快照时，可从 ACK 审计及原受保护执行原件独立证实同一安装、r176 历史对象
和连续性。适用的失败 Apply 仅为 `49489674128/1`、`49535013176/1`、`49666752955/1` 的组合，仍须核对所有相关
attempt 及末次 Plan 失败 `49718697384/1` 的修正。原失败、原件、已发生的效果和历史未知均保留。读面必须按
[工程 Spec §10.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1044-旧生产-apply-的效果与终态)核验旧操作的效果、终态与
仅适用于该三次普通回读的替代证明边界。
仅在用户明确委托本次例外、委托覆盖当日冻结提交且既有发布授权和暂停条件满足时，为同一个获原审批的指定新 Plan 按
[§10.3.4](#1034-plan-与-apply-的分工)确认前后各执行一次独立 Verify，并在首个部署副作用前消费一次。
缺少本次委托时 Daily 只报告原失败与证据缺口。
旧执行器、其他 attempt、回滚、基线或来源漂移及任一证据不明均不能用此例外继续。其他历史失败和普通发布沿用原标准。
实施经独立评审后由同一 Issue 交付。实施及现场证据齐备前保持停止。

次日冻结新候选且生产尚未进入兼容阶段时，按新候选重新派发 Daily 发版。发布 Agent 复用同一失败的诊断，
为新候选复核输入后按原门禁继续。已有兼容部署时沿用已采用的同一版本和 App。
发版完成、失败、暂停，或北京时间 18:00 仍未完成时，
在已核实的当前生产版本上继续验收，同一生产版本每天冒烟一次。生产和 p1 分别按北京时间首个符合条件的时段全量核对，
同日后续时段根据实际证据选择受影响的现场 AC，次日重新全量核对。只能在预览验证的现场 AC 仍在 p1 验证。
其他主会话仅在[根规则](../../AGENTS.md#codex-agents)所列紧急修复场景派发布 Agent 发生产版本，照常走 Release Queue。
每个验收轮：

1. 同一已核实生产版本每天冒烟一次。仅在无已受理或受理未知的原冒烟请求，且完整生产队列无进行中或排队的写入时，
   才派 `accept` 冒烟。受理未知先核实原请求和副作用。每次运行生产 `accept` 前同样核对队列。
   核对后仍被新请求取代的尚未开始的运行，按上文 Release Queue 规则由原请求方从取消原因回读后重新提交。
2. 查询 `is:issue is:closed label:acceptance:pending` 的完整待验清单。按实际版本、来源和 revision、AC 要求及所需提交
   （含 sub-issue 的交付 PR 合入提交）、相关前置、阻塞、证据及其有效期核对。Daily 在派非实现者的验收 Agent 前运行
   [验收选择入口](../../.agents/skills/deliver/DAILY.md#选择与接续)。已确认仍有效的原证据逐项保留来源，在本轮结果标为沿用。
   资料读取不全时保留未知和待办。未部署或前置能力未就绪时保留原因，不算失败。p1 未包含所需提交时沿用
   [release 第 4 步](../../.agents/skills/release/SKILL.md#4-部署) 和原发布检查，在满足条件的下一次唤醒中验证。
   同一 AC 在派单前按 Issue、AC 和环境预留；跨会话或换日接续前对账在途、暂停、受理未知和可能的副作用。
   使用原日记录和时段证据。沿用项不计入本轮取证，已移除项不计为通过。增量选择沿用已有发布和冒烟条件。
3. 通过的 AC 勾选并附证据。失败的 AC 标为「失败，转 #<新 Issue>」：新 Issue 链接原 Issue、部署版本和失败证据，
   优先级按影响确定，安全类现场 AC 失败时为 `priority:P0`；原 Issue 不重开，
   是否回滚按[失败处理](#8-失败处理)和 [§10.3](#103-生产部署执行器) 决定。
4. Issue 的现场 AC 均已通过或转出新 Issue 后，移除 `acceptance:pending`。
5. 例行汇总留在 Daily 会话和时段证据。需要人参与的步骤写明做什么、在哪做、截止时间，只按既有通知边界提醒新出现且需本人处理的事项。
   已关闭 Issue 上的现场 AC 不阻塞任何 Issue，不登记为卡点；其他卡点的人工事项仍按
   [ADR-0062](../adr/0062-blockers-declare-a-wait-condition.md) 推送。

可在正式预览槽位验证的现场 AC，使用同一槽位的 `status`、`accept` 与回执签收。明确要求生产部署、生产数据或生产运行结果的
AC，在 ACK 生产 lane（namespace/release 均为 `agent-infra`）验证。CI、单元测试、本地
Harness、kind 和 fixture 用于开发验证。决定见 [ADR-0063](../adr/0063-field-acceptance-does-not-block-closing.md)。

验收前回读部署回执与实际运行版本，核对目标提交包含所需修复。生产验收记录具名正式版本与
Helm revision。预览验收记录槽位、本仓库分支的 source SHA 与该次部署的 Helm revision。

维护者从受保护的 `main` 手动运行 `Deploy preview`。`deploy` 接受本仓具名分支中已合入 main 的 exact SHA，
在 GitHub 托管 runner 上准备并验证镜像。受保护的 `preview-inputs` 身份投递私有 main 中所选槽位的配置与部署材料，
`preview` 身份读取本次运行的配置包，用按下述规则选定的公有执行器完成 bootstrap、模板预检、部署和回读。
所有命令都运行[派单提交](#103-生产部署执行器)的执行器，派单提交只须在受保护 main 的历史中。`deploy` 按 [§10.3](#103-生产部署执行器)
「源码传输」的同一规则，只从本次所选的 exact SHA 加载 chart、预检 Pod 渲染与 `template-validation.mjs`；缺失、越出检出、导入失败或
不兼容时，执行器以 `PREVIEW_APP_SOURCE_UNSUPPORTED`、预检工具以 `PREFLIGHT_APP_SOURCE_UNSUPPORTED` 拒绝。`accept`、`prepare-namespace`、`destroy` 与
`status` 不从 App 源提交加载模块。
输入投递记录所读私有 main 的提交，本次运行的后续步骤都使用这一提交。之后私有 main 的改动不涉及该槽位的
对应路径时继续，涉及时拒绝，须重新派发。对应路径按 [§10.3](#103-生产部署执行器)「部署输入」的生产路径清单换成该槽位的文件与目录。
空槽可先选择 `prepare-namespace`，填写同样的分支和 exact SHA。来源通过只读验证后，既有输入 publisher
只投递所选槽位的 lane 和安装身份。执行器持同槽位写锁，只创建具名 namespace 或回读同一安装，
并用真实 namespace UID 写入准备回执。此阶段不触发镜像构建、替换或销毁，不部署业务、数据库或 PVC。
准备回执和 `status` 的 `incomplete` / `namespacePrepared` 表示此槽位尚不能验收。
随后由部署负责人按现有网络探针流程采集该 UID 的新鲜证据，提供给正常 `deploy`。
部署重新校验集群、namespace UID、证据有效期及适用的网络行为。证据缺失、过期或绑定不符时停止业务写入。
原发布方可用同一入口[只读核对 p3 输入来源](../../deploy/ack/PREVIEW-INPUT-INSTALLATION.md#p3-输入来源只读核对)。

p2 或 p3 启用 Agent Workload ECI 时，私有 Helm 配置须显式声明 `agentWorkloadScheduling.manageAdmissionPolicy: false`，
p3 还须显式声明 `agentWorkloadScheduling.compute: eci`。既有集群安装者按[预览准入供应](../../deploy/ack/PREVIEW-SESSION-ECI.md#p2-与-p3-agent-workload-eci)
为明确选择的槽位独立供应 `agent-infra-preview-<slot>-agent-workload-eci` 的验证 Policy 和 Binding。
发布身份只读核对同一安装的外置归属和候选要求的完整定义，核对失败在数据库迁移和业务 Helm 写入前停止。
实际网络行为证据仍须独立核验。已验证的数据库专用 revision 可作为原地升级的回滚目标。
p1 沿用原安装者归属合同。p4、p5 和生产各自保留原准入合同。

已完成引导的槽位遇到失败首装并且 Helm 历史已为空时，维护者可在同一受保护 `deploy` 填写 `recovery_target`。
该输入固定 namespace UID、原状态 Secret UID 和 resourceVersion，且不能与 `replace` 同用。
执行器用原 `preview` 身份只读核对同一安装、原失败 Apply、历史来源和槽位内完整的业务与 PVC 清单。
派发前确认最新 main 提交的 CI 已通过，并将该完整 SHA 作为本次候选，由原流程验证。
输入投递和镜像准备沿原权限与来源门禁。
正常部署的首笔槽位写入前重新核对历史与本次来源、槽位业务清单及允许保留对象的存在状态和版本，任何漂移或必查项不可读均拒绝。
准入保持 `freshDestroy=false`，回执单独记录历史及本次来源、目标和 attempt。操作和拒绝条件见[预览输入与准入](../../deploy/ack/PREVIEW-INPUT-INSTALLATION.md#空历史失败首装恢复)。

配置包绑定运行编号和 attempt。普通部署失败或已记录销毁目标后失败，选择 `Re-run all jobs`，重新投递本次 attempt 的配置。
显式恢复出现部分写入或响应未知时，先回读原运行和同一目标，再决定是否重新派发。
若首次尝试在保存 `preview-destroy-target` 之前失败，重新发起一次显式销毁以确认当前目标。
运行摘要记录 source SHA、Helm revision 和日志分片数，完整命令输出保存在槽位专用的集群日志 Secret。
新槽位的[非 Git 部署材料](../../deploy/ack/PREVIEW-DEPLOY-MATERIALS.md)由获准的预览输入装配身份
投递到具名控制 Secret。部署 writer 在核实本次归档后读取原值，只投影该槽位批准的文件和版本。
镜像 Prepare 和输入 publisher 不读取该源。企微消息和 Connection 关闭时，
部署按所选配置实际启用的功能取材，仍校验 OIDC、身份映射、权威目录和基础安装凭据。
私有安装材料显式固定 namespace UID 时，部署只接受该 UID 对应的现场 namespace。槽位已销毁时，配置所有者须先更新或移除固定值。省略 UID 的槽位沿用正常的重建和证书恢复流程。
同一分支再次部署会原地升级并保留数据。其他分支占用所选槽位时默认拒绝。首装未留下 Helm revision 时，读取 namespace 创建时登记的分支指纹。旧安装仅登记创建运行时，从该运行的受保护 Prepare 回执恢复指纹，原运行重试也可用固定的派发输入确认分支。无法确认归属时，部署在写入前停止。首装在初始化期间中断时，同分支或显式替换可在原 UID 上补齐部署身份读取 Helm 历史所需的 RoleBinding。显式替换经核实无历史且状态 Secret 缺失时，先补建该 UID 的首装状态记录，再按既有销毁流程处理。维护者在 `deploy` 对不同分支勾选 `replace` 后，执行器核对旧目标 UID、归属和 Helm 历史，将本次替换绑定到旧 UID、安装 ID 及已批准的新分支和 source。按原销毁流程保存证书和清空旧数据后，先创建空 namespace 并输出 `replacement-prepared` 和新 UID。此时 `status` 为 `incomplete`，待取证期间不装配业务资源。维护者取得新 UID 的有效网络证据并投递新私有配置后，从同一分支和 source 发起新的 `deploy`，不再勾选 `replace`。只有原替换运行可续做已绑定的旧 UID 销毁或凭旧销毁回执补建空 namespace。替换清理或补建期间不要求为旧 UID 重新采集网络证据。首次尝试未绑定、材料仍固定旧 UID 或槽位已经换人时，须重新核对目标。

维护者选择 `accept` 后，执行器读取所选槽位当前已部署的 Helm revision 与来源运行，核对原部署 attempt
的公开镜像制品，再由槽位配置的一名具名、已授权的主验收主体执行四模板业务验收。
主体验证须匹配槽位的实际 OIDC origin 和已部署的身份。
逐模板核对正式 Task 的原业务主体、Agent Owner 与当前权限、
模型完成及持久化回复、实际运行镜像与发布 digest；主体、Owner、版本绑定或任一模板业务结果缺失时验收失败。
「新建 Agent」是额外覆盖路径，不替代上述四模板核验。记录本次可靠受理的新 Agent 及后续
执行证据，回执绑定所选槽位、source SHA 和 Helm revision。
使用既有的 `agent-infra-preview-control/<slot>-input-source` Secret 投递验收输入。
`oidc-acceptance.json` 与 `task-acceptance.json` 分别写入归档中的
`environments/<slot>/oidc-acceptance.json` 与 `.secrets/<slot>/material/task-acceptance.json`。
Secret 中提供的键优先。p1 保留历史私有 main Task 输入回退。p2–p5 的 Task 输入须通过具名控制 Secret 提供，
OIDC 样本可来自所选槽位的受保护配置。缺 Task 输入、OIDC 样本或所选证书数据时，在建立验收 claim 前拒绝。
保留原 Task 的定位信息只存入本次安装的具名 Secret。
每收到一项受理回执，执行器即在该 Secret 中登记原 Task。同一运行重试或通过受保护输入
`recheck.run` 和 `recheck.attempt` 复核时，只读取已有样本；缺少受理记录的模板保留未验收。
公开回执记录源码、revision、实际业务主体数、通过的模板数和四模板结论；业务主体计数与 Owner
证据分离沿用 [§10.3](#103-生产部署执行器) 的回执口径。

隔离 p1 的 [Pi 检查点故障验收](../../deploy/ack/PI-CHECKPOINT-POD-LOSS.md) 通过 `accept` 的
`pi_checkpoint_sample_sha256` 显式选择，仍使用 p1 原写入队列和身份。首次 attempt 的派发摘要须精确匹配
受保护材料中的专用样本，且该次材料不能同时指定 `recheck`。配置包沿原运行编号、attempt、私有提交
和摘要校验。专用样本只携带独立只读数据库 Secret 的 UID 和 resourceVersion，并将两项纳入派发摘要。
凭据只由核对完样本和实际部署的受保护 `preview` 执行步骤读取，无需经过共享投递源、配置包或 Registry 准备。
执行器经过仅绑定本机回环的 Kubernetes API 隧道访问具名 p1 PostgreSQL，核对目标 Pod，
在同一 TLS 连接上按服务 DNS 完成 `verify-full` 后使用专用角色做 SCRAM 认证。
省略摘要时继续原四模板验收或原样本只读复核。

维护者选择 `destroy` 并输入所选槽位名确认后，执行器按现场 namespace UID 销毁该槽位。

`status` 根据 `slot` 读取 p1–p5 中选定的槽位，默认 p1。查询身份缺少所选槽位的读取权限时报告失败。p1–p5 共用受保护的部署、验收与销毁入口。所选命令需要的槽位配置、身份权限、Registry、证书、OIDC 或业务材料缺失时，工作流报告该槽位未就绪。配置投递和读取核对所选槽位、运行编号、attempt、私有提交和归档摘要。槽位 namespace 不存在时返回
`empty`；部署完成后返回占用分支名的 SHA-256 指纹、source SHA、提交与来源部署运行链接、Helm revision、
创建时间和控制器的就绪副本数。维护者可用 `printf '%s' "$branch" | shasum -a 256` 核对分支。
部署写入期间、最新 Helm 尝试未完成或槽位初始化中返回 `incomplete`，销毁中的 namespace 返回 `terminating`。
OIDC 读取受限于具名槽位对象，公开日志与 Summary 只记录上述字段。

受保护预览部署可为已授权的浏览器候选安装[具名合成验收站点](../../deploy/ack/PREVIEW-BROWSER-ACCEPTANCE.md)。
所选槽位的私有配置和集群中独立的 host 登记须一致。站点与 Platform/OIDC 路由分别校验，站点只接收
登记的 Sandbox 和 operator 来源地址，仅暴露具名 run 路径。槽位 writer 复用同次发布中已验证的
Node 24 API 镜像摘要，并投影受保护执行器源码的固定程序。具名站点随同一次槽位写入部署和销毁，
从同一 Helm chart 渲染，仅绑定实际通过校验的 Platform revision。Platform 的 Helm 历史只保存
Platform 发布资源。升级开始写入时，槽位 writer 按 namespace UID 和具名资源所有权退役旧站点及读权限；
当前登记仍有效且 Platform 完成验证后，才装配本次站点。失败恢复继续核对已验证 Platform 的来源、UID 和
历史快照；回滚不会重新安装旧站点、旧接入规则或旧 operator 权限。过期或撤销的站点不能提供新证据。
写入完成前验证实际 namespace UID、容器与程序、HTTPS、路由和实例；任一校验失败须保留未完成状态。
验收人员按槽位读取具名合成证据，槽位状态、公开日志和 Summary
不承载证据全文。真实 Sandbox 浏览器结果仍按[工程 Spec §11.5](SPEC-agent-infra-M1-engineering-architecture.md#115-browser-capability-边界)验收。

#### 预览浏览器站点供应顺序

1. 维护者在原受保护 `Deploy preview` 选择登记前来源采样，提交所选槽位和原部署要求的 App exact SHA。
   该分支进入同一槽位写队列。在原 `preview-inputs` 身份下复用
   `preview-deployment-inputs.ts` 核实该槽现有 Platform origin、输入来源和安装身份，
   只投递采样所需的具名材料，不要求站点配置、登记、证书或 operator。执行器、App 及镜像
   仍沿原受保护来源、镜像发布回执与实际摘要门禁。采样开始前核实已可用的原 Platform 入口。
2. 部署验证端的取样在复用 `preview-writer.yml` 的受保护部署 runner 发起，核实与正常站点
   部署后验证使用同一网络放置。原 `preview` writer 在相同安装内负责合成候选放置。复用
   `prepare-template-preflight.ts` 的受信布局投影和 `template-model-preflight-runner.mts`
   的实际放置回读，在模型阶段之前切出网络采样。HTTPS 复用
   `preview-browser-acceptance-evidence.ts` 的严格 TLS 校验和有界读取。生产模型预检、
   `status`、通用 NetworkPolicy TCP 探针和托管镜像资格各沿其原用途。
   三条采样路径和控制器日志匹配按
   [工程 Spec §11.5](SPEC-agent-infra-M1-engineering-architecture.md#预览浏览器站点登记前的入口来源采样)
   取证。控制器日志由原有获准读取者对账，部署 runner、采样 Pod 与后续站点 operator
   不需要新增入口控制器日志访问权。原读取权限不足时保留未知。
3. writer 在同一槽位和原 namespace UID 围栏内，仅按 run/attempt 建立受原准入限制的具名
   临时 Pod 和所需的探针输入、NetworkPolicy。核对清单、所有权和实际对象 UID/RV 后受限启动，
   由执行器在固定期限内停止采样、回读取证并清理。Pod 设置执行上限，临时对象记录过期时间
   及原操作归属。清理各对象使用其实际 UID/RV 前置条件。超时、部分写入或响应未知时，先按
   同一原操作回读目标、对象和日志，确认原运行已结束再收口。对象归属或版本无法证实时保留
   待处理，不换名重建或删除。采样阶段保持当前 Helm revision，并保留原 namespace、站点、
   PVC 及数据库。所需准入调整仅覆盖本次采样对象及原身份，禁止扩大云权限。记录仅存受保护
   回执，公开输出保留脱敏状态。
4. 只对可区分且通过核验的来源提交所选槽位的私有配置，使用精确地址及原有效期合同。
   原 ACK 安装者可先预留 operator 名称，回读私有 main 已独立审合后，才正式签发短期
   operator 并供应同槽登记。所选私有提交、已核实来源、安装和短期用途须一致。
   初样缺失、共享出口或配置漂移时保留未完成，不提交占位来源。
5. 经原已登记站点路径运行正式 `deploy`。writer 核对同一登记、配置来源、当前 UID 和已验证
   Platform 发布，再部署站点。正式验证 runner 核对实际 HTTPS 入口和站点实例，获授权会话
   再取得该候选 Sandbox 的 Browser 正例与独立规则外来源的拒绝回执，均按工程 Spec 的事实
   边界签收。回滚和失效沿本站点原退役流程。

生产验收用部署配置中登记的专用应用主体，经正式 API 创建 Agent 和提交任务。每个标准模板首次预置一个
固定验收 Agent，按同一主体、请求和模板专属的固定 `Idempotency-Key` 重放，记录原 Agent ID。
后续验收复用原 Agent。验收前通过
[标准模板自动发布流程](SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)
将已有 Agent 升级到本次发布的模板版本，逐模板核对发布结果与 Agent 实际采用的版本。版本无法确认时停止
该模板验收。核对通过后，通过正式 Task API 在该 Agent 上新建会话，完成执行并回读结果。

专用应用流程须由私有部署执行器负责人交付并独立评审：支持应用凭据、固定 Agent 重放及
应用业务主体与人类 Owner 证据的分离核验后才启用。接线或必要证据缺失时，不签收该流程，
也不以文档修订替代实际执行器交付。

[验收资源](../../CONTEXT.md#验收资源)以创建时的权威主体记录识别。Agent 使用保存的 API 创建主体，
会话使用保存的会话主体，两者均精确匹配部署登记的应用类型和稳定 ID。平台按
[PRD §12.2](../prd/PRD-agent-platform-M1.md#122-会话历史)仅向人类用户列出本人的默认会话。
验收资源的回收期限可按部署数据政策单独配置，配置接入见 [#4983](https://github.com/AgoraIO-Extensions/agent-infra/issues/4983)。
[#4423](https://github.com/AgoraIO-Extensions/agent-infra/issues/4423) 修复前逐次创建的历史验收资源，
沿 [#4978](https://github.com/AgoraIO-Extensions/agent-infra/issues/4978) 记录的流程清理。

两种环境均记录实际镜像 digest，逐项关联适用的样本、Execution 和可回读结果。分支或槽位后续
升级时，保留已签收的版本与回执及其当时的实际主体数。验收资源清理须走主 Owner 已获授权的正式入口。
需要其他 Owner 权限的资源保留，由其 Owner 按正式流程处理。

之后的版本只做一次回归冒烟，不因升级重新执行已签收 AC 的整套矩阵。最小冒烟包含：

1. 在该部署通过正式业务验收入口新建 Session，完成一次执行并回读 `completed` 和结果；
   生产使用 `Deploy production` workflow 的 `accept` 命令，预览使用目标槽位的 `accept`。
2. 按该 Issue 已批准的场景、权限和样本约束，执行一条关键路径并保存可回读结果。

升级冒烟按上述环境规则记录本次部署的版本标识、Helm revision、Session/Execution、关键路径和结果，
原 AC 的签收记录和证据继续绑定当时的部署。冒烟不代替尚未完成的 AC；失败时按
[失败处理](#8-失败处理)记录回归并安排修复或回退，不宣称该版本冒烟通过。

### 10.3 生产部署执行器

生产 lane（namespace/release 均为 `agent-infra`）的部署由本仓库的部署 workflow 触发，
在 ACK 集群内的临时 self-hosted runner 上运行派单提交的执行器，加载命令需要的 App 源模块和部署仓库的环境配置。
输入提交按下文「源码传输」与「部署输入」选定。决策背景见
[ADR-0055](../adr/0055-deploy-production-from-an-in-cluster-runner.md)；部署逻辑与部署仓库的分工见
[ADR-0061](../adr/0061-keep-deploy-logic-in-this-repository.md)；执行器与输入提交的选择见
[ADR-0065](../adr/0065-deploy-pins-the-app-executor-and-plan-inputs.md)，编排与 App 模块的拆分见 [ADR-0069](../adr/0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md)。

- **执行位置**：runner 由集群内的 runner controller 按需创建，运行在专用 namespace，以仓库级
  runner 注册到本仓库，只接受部署 workflow 使用的专用标签。组织当前套餐不能建立自定义 runner group，
  所以本仓库任何 workflow，包括 fork PR 中新增的 workflow，都可能被调度到该 runner；隔离不依赖
  runner group，而依赖下面的凭据规则。仓库设置要求所有外部贡献者的 PR workflow 经维护者批准后才运行。
  runner namespace 的 NetworkPolicy 放行集群 DNS、Kubernetes API Server 与公网地址（Helm 部署仓库、
  GitHub、Registry 和工具下载源都在公网）。标准模板自动发布另放行 `agent-infra-runners` 中
  `agent-infra-deploy` runner 到 `agent-infra` 中由原发布 Service selector 选中的 API Pod，
  仅允许发布 TLS 专用端口。该端口复用原发布 Service、TLS 证书与 CA，现行操作为 `GET status-automatic` 和
  `POST activate-automatic`。Session 算力恢复与普通生产部署核对各使用同一端口上的具名只读操作。
  原 Worker 发布端口、其他 Pod 端口、节点、VPC 内服务和云元数据服务继续拒绝。
  CI 的 ECI 机池不与它共用 namespace 或标签。
  执行器属于 [§10.1](#101-ack-镜像缓存部署) 所说的受控 ACK 运维身份。
- **凭据**：runner Pod 不挂载 kubeconfig、ServiceAccount token 或任何生产 Secret。job 向 GitHub
  申请固定 audience 的 OIDC token，直接作为 Kubernetes API Server 的 bearer token；API Server 信任
  GitHub Actions OIDC issuer，以 token 的 `sub` 作为用户名。本仓库的 `sub` 含组织与仓库的不可变 ID，
  RBAC 只授权 `repo:AgoraIO-Extensions@<组织 ID>/agent-infra@<仓库 ID>:environment:production`
  这一身份；它只在受保护 `main` 上、经 `production` Environment 规则放行的 job 中出现，PR 与 fork 的
  job 得到其他身份，没有生产权限。执行器切换为专用身份时，两阶段均使用原 OIDC 凭据向 API Server
  声明固定 ServiceAccount `agent-infra-deployer/production-deployer`。集群仅授权上述受保护主体代行这一个
  ServiceAccount，部署操作按 ServiceAccount 的 RBAC 执行。Apply 在访问集群前须回读计划绑定的身份。切换完成须撤销第一期 OIDC 的直接部署授权。
  Helm 部署仓库只读 deploy key、验收冒烟所需的模型 Relay key 与测试账号保存为集群内 Secret，
  只有该身份能读取；它们不写入 GitHub Secret、日志、Summary 或 Artifact。GitHub 托管 runner
  仍不取得这些凭据。
- **标准模板自动发布**遵循[工程 Spec §10.4.2](SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)。
  受保护的生产 job 使用上述 Kubernetes 身份，在生产 workload namespace 内具名 `get` 现有发布授权
  Secret 和发布 CA ConfigMap。两项引用来自受保护、已采用的生产配置，授权 Secret 保持 Helm 外部管理。
  job 仅在调用进程内存中读取原材料并签名，按发布 CA 验证服务证书及主机名。签名材料不得写入磁盘、
  环境变量、命令参数、日志或回执。专用 ServiceAccount 仍不得创建 `pods/exec`。两阶段均通过 TLS 查询
  同一发布记录的状态与准备情况。Apply 经原部署审批且回读已部署 revision 的目录绑定后才能请求准备与激活
  （[§10.3.3](#1033-标准模板自动发布)）。API 继续核对发布绑定、有效期和撤销状态，管理员准备的记录另核对批准人。
  Worker 经原路径报告就绪并续做。
  连接或校验失败时发布操作失败。激活结果未知时按原 publication ID 查证。
  首次采用使用同版本配置发布安装专用端口。升级前，仅当已部署 Helm revision 的配置与 manifest 均未声明专用端口，
  且仍使用第一期 OIDC 身份时，才沿原 `exec` 路径核对既有记录。部署后从新 revision 核对专用端口，
  验证生产 runner 能访问该端口且无法访问 Worker 发布端口，普通 PR 和 fork 无法读取材料，再切专用身份。
  专用身份只走 TLS 路径。端口已声明时，网络或认证失败须终止发布操作。
- **Session 算力恢复存量**按[工程 Spec 只读投影](SPEC-agent-infra-M1-engineering-architecture.md#生产-session-算力恢复存量只读投影)
  增加专用 TLS 操作。沿原生产调用身份、具名读取、计划绑定及适用的原审批，限制到原计划的受影响资源。
  执行器沿该合同核对脱敏的实装进程证据。专用身份仍禁止 `pods/exec`，不得转交凭据、借用管理员身份
  或扩展 RBAC 和网络访问范围。
  Plan 只读，Apply 在原队列中写入前重查；原生回滚及失败恢复同样核对实际目标。只有两项权威空存量
  结论在实际移除时仍有效，才能撤去所涉及的恢复条件；不可读、跨副本不一致或漂移按工程合同处理。
  原审批理由和生产写入队列保持不变，审批无法代替存量事实。实现和采用在后续受保护源完成，本规则
  交付的是工程合同，接口、私有配对、生产测量、ACS 发布及现场验收各有独立证据。
- **普通生产部署核对**按[工程 Spec §10.4.3](SPEC-agent-infra-M1-engineering-architecture.md#1043-普通生产部署只读核对)
  使用发布 TLS 通道。普通部署 Plan 和 Apply 写前审批复核读取两套迁移账本与在途 Execution 数量。
  普通 Apply 后 Verify 和独立 Verify 核对目标 revision 所有预期 Ready Worker 的实装配置与容量证据。
  专用身份只走受限操作，未采用该能力、认证失败或实装证据不符时停止。数据库单项不可读沿原审批规则。
  首次采用该能力沿原发布流程，确认具名 revision 支持该能力后再切专用身份。
- **生产网络挂载核对**按[工程 Spec §10.4.3](SPEC-agent-infra-M1-engineering-architecture.md#1043-普通生产部署只读核对)
  使用原发布 TLS 通道及受保护生产 OIDC 身份，签发独立的固定只读用途。普通部署和 Session 恢复的凭据用途不能用于此操作。
  请求核对受保护派单提交及源码树、锁定的部署仓库提交、原生工作流与 Job、run/attempt、安装、namespace UID、release、实装与历史 revision，
  以及本次清单摘要。服务端按原生 Plan 或 Apply 校验准确任务、一次性挑战、有效期和防重放。
  - 普通升级和原子恢复两方向在 `deploy` 的 Plan 和 Apply 使用，`diff` 仅使用 Plan。绑定已选 App 源、适用 tag、
    本次精确候选清单和 Helm 原规则选出的恢复 revision 及库存清单。两个方向明确各自目标和配对清单。
    Apply 绑定同次成功 Plan 的候选和恢复基线，按原审批规则完成复核，另核当次门禁实际渲染的摘要。
  - 显式回滚绑定原生 `rollback` 的 Plan 或 Apply，核对当前 Helm 历史 revision、派单目标 revision 与各自库存清单摘要。
    Apply 回读同次成功 Plan 及原 `production-approval` 批准，写入前重新比对两端绑定和现场实装。
    当前历史 revision 为 `failed` 时仍须独立核实实际运行的安装及其来源，无法证明时停止。
  沿用原审批、请求预算、网络与 RBAC。适用时专用身份缺少受限证明即停止。后续采用须核实实际运行的 App 和受保护执行器支持，
  按原发布流程完成采用和身份切换。既有发布或恢复仍按原已授权入口和条件推进。
- **部署后发布续做**。已有 `deploy` 支持按原正式运行 ID 和 attempt 恢复已应用 Helm、
  已通过 smoke、在模板发布阶段失败的运行。[§10.3.3](#1033-标准模板自动发布) 中已准备、激活未完成的运行也属此类。
  Plan 从 GitHub 回读同 attempt 成功准入的
  Candidate、Plan、Apply 和原审批结果，核对制品完整性及原执行身份。原制品未保存逐模板计划时，
  用同一规划器、原部署入口和两份相邻 Helm revision 的实装值与渲染策略重建。原历史、制品、
  基线、验证与容量归档、当前 revision 或实装资源有偏差时，须在首次激活前拒绝。
  恢复沿用生产写入队列、`production` Environment、当前生产身份和原审批条件，并在 Apply
  写入前重新核对。逐条使用原 TLS 发布授权与持久记录，先读全批状态，再仅接续尚未激活的原记录。
  已进入 active、partial 或 completed 的记录由原 Worker 按既有授权处理或读取结果。
  首次激活前须比对实际 Pod 模板和不可变配置。恢复沿用适用执行身份的远程验证能力，逐个就绪 API Pod
  用已部署 App 的注册与挂载验证材料计算就绪引用，并以固定、参数化只读事务回读已批准绑定与当前目录。
  Prepared 的当前目录必须指向原前代，已激活的记录必须指向原目标。所有副本须一致，读取范围仅限原计划各项。
  恢复仅执行缺失阶段和最终远程验证，复用原 Helm、smoke 与模型测量证据。当前身份缺少远程
  验证能力时，在首次激活前停止。回执保留全批已查询的状态、逐条接续结果及最终验证是否执行。
- **发布通道的回滚恢复**。回滚沿用原历史资格、`production-approval` 和唯一生产写入队列。若目标早于
  专用端口，Plan 将恢复范围及需要滚动 API 一并纳入原审批。Apply 先通过现有 TLS 端口完成前置核对，
  执行正式 Helm rollback 并确认回滚后的 revision 已部署。专用端口随旧声明移除时暂停生产发布。在同一
  已批准窗口内，集群安装者使用既有安装身份与 kubeconfig 执行已评审的基础设施恢复步骤；这些步骤迁入本仓库之前位于部署仓库。
  该步骤只在原代理 ConfigMap 补 TLS 监听、在原 API Deployment 的 TLS sidecar 补容器端口并等待滚动就绪，
  随后在原 ClusterIP Service 补端口。保留回滚目标的 App source、tag、publication ID、原镜像、其余容器字段、
  业务配置和 PVC。
  写入前按已部署 manifest、live UID 与资源版本核对三个对象。服务端 dry-run 必须确认差异仅为上述字段。
  中断时以同一 revision 回读，续做缺失字段。目标不匹配或 TLS、原记录状态及越权拒绝核对失败时继续暂停，
  保留回滚结果和专用身份。专用身份按已部署 manifest 和已评审的通道字段核对实时对象，并通过 TLS 查询
  同一记录，验证通过才继续发布。下一次正式部署将通道写入新 revision，保留原历史记录。
- **源码传输**：workflow 文件、job 门禁、Environment 与 OIDC 身份来自**派单提交**，即从受保护 `main` 派发时
  GitHub 记录的 exact SHA。执行器启动从 GitHub 官方 codeload 下载派单提交的归档，
  使用 GitHub API 核对请求 SHA 及归档完整 tree 后执行代码，使用固定 runner 镜像内的
  Node.js 24，避免初始化依赖 Git smart-HTTP 与 setup-node 下载。派单提交只须在受保护 main 的历史中，
  不要求仍是 main 的最新提交；派发后 main 前进不影响本次运行。
  编排、预检账本、门禁与回执始终由派单提交中的执行器完成，部署链的修复合入 main 后对下一次派发生效。
  执行器只从要部署的 App 源提交加载依赖 App 的纯渲染与校验：`deploy`、`diff`、`verify` 加载 chart（`deploy/ack/chart`）、
  预检 Pod 的规划与渲染（`deploy/ack/template-model-preflight.mjs`）与 `deploy/ack/template-validation.mjs`，`accept` 只加载 chart。
  App 源提交带 `version` 时为该 tag 的源提交，不带时为生产已部署 revision 的源提交；`deploy` 的 `resume` 不带 `version`，
  同样取已部署 revision 的源提交。App 源提交必须在受保护 main 的历史中，按下述 App source 校验通过后才加载其中的模块。
  模块路径上的每一级都须是 App 源检出中的普通目录或文件，交给 Helm 的 chart 只含普通文件与目录；执行器为 App 源安装依赖后
  导入两个脚本，核对派单提交调用的函数。模块缺失、越出检出、导入失败或缺少所需函数时以固定错误码拒绝，不改用派单提交中的同名模块：
  执行器为 `DEPLOY_APP_SOURCE_UNSUPPORTED`，受保护预检工具为 `PREFLIGHT_PROTECTED_APP_UNSUPPORTED`。部署仓库私有入口从
  `$AGENT_INFRA_CHART_DIR/..` 运行的发布与 Eval 渲染入口仍来自派单提交。私有入口在渲染时从 App 源检出加载标准模板镜像仓库准入
  `deploy/ack/standard-template-registry-preflight.ts`，预检结果复用时加载容量匹配 `deploy/ack/workload-capacity.ts`，并要求该目录是
  App 源提交的干净检出；私有入口修改前，这两项门禁随 App 源提交，其修复随新 tag 生效，改为派单提交见
  [#5530](https://github.com/AgoraIO-Extensions/agent-infra/issues/5530)。
  受保护预检工具使用 App 源提交渲染的预检 Pod，并按 [§10.3.4](#1034-plan-与-apply-的分工) 与受保护装配比对。
  `status` 与 `rollback` 不从 App 源提交加载模块，`rollback` 的发布检查使用派单提交的 chart。
  派单提交须能读取已发布 App 源的上述模块。不同派单提交的执行器先后读写同一份集群内状态，
  例如预检结果库、密钥基准与部署日志；改变这些格式时，须让较旧的执行器拒绝新格式。
  App source 的已验证签名提交从 GitHub API 取得原始签名 payload，重建 commit object 后必须匹配
  请求 SHA；归档索引生成的完整 Git tree 必须匹配该 commit 的 tree，再进入迁移检查与验证。
  不具备可验证签名 payload 的 source 沿用 Git fetch 和 exact HEAD 核对；任何校验失败均拒绝采用。
  生产 Apply 写入、执行 `verify` 并回读已部署的 Helm revision。业务验收按 [§10.2](#102-现场-ac-签收与版本回归) 单独发起。
  独立 `accept` 使用当前 deployed revision 的源码和发布回执。生产按 [§10.2](#102-现场-ac-签收与版本回归)
  在 OpenCode、Codex、Claude Code 和 Pi 的固定验收 Agent 上验收。应用身份绑定存于私有部署配置。
  通过正式 API 和已授权审计回读核对 Task 的原应用主体、当前权限、模型完成、持久化回复以及实际运行镜像与发布 digest。
  人类 Owner 按现行授权从 Agent 配置核对，关联其有效的 OIDC 登录证据，过期时续期。业务应用主体与 Owner 核验分别记录。
  回执绑定实际版本、App source SHA 和 Helm revision。`subjectCount` 只计通过正式 Task API 核验的业务主体；
  本流程的新回执须实际核验一个业务主体并上报 `subjectCount: 1`，`primarySubjectVerified` 对应该主体。
  缺少业务主体或实际使用多个业务主体时验收失败，不能改写实际计数。真人 Owner 的身份、OIDC 与授权
  由私有执行器单独核验和记录，保留适用的登录证据摘要，不计作第二个业务主体。
  公开结果记录实际通过的模板数及四模板逐项结论。主体、Owner、版本绑定或任一模板业务结果缺失时验收失败。
  跨主体隔离继续按产品 PRD 和工程 Spec 执行自动化负向验证，使用测试所需的隔离身份与授权。
- **部署输入**：Plan 使用运行时回读到的 Helm 部署仓库 `main` 提交；派发时指定 `helm_commit` 的使用该提交，
  它必须在 `main` 的历史中。Plan 把所用提交记入计划，Apply 及其写入前复核都使用这一提交，不改取之后的 `main`。
  从所用提交到当前 `main` 的改动不涉及生产路径时继续，涉及时拒绝，须重新派发生成新 Plan；Plan 核对一次，
  Apply 在写入前再核对一次。分支和不在 `main` 历史中的提交一律拒绝。生产路径为 `agent-infra/values-prod.yaml`、
  `agent-infra/values-generic-chart-prod.yaml`、`agent-infra/environments/prod/`、`agent-infra/.secrets/prod/`、
  `agent-infra/releases/`，以及迁移完成前仍由部署仓库提供的 `agent-infra/values.schema.json`（渲染入口读取的 values
  约束）、`agent-infra/deploy.sh` 与 `agent-infra/scripts/`；目录包含其下全部文件。这三项在迁移完成、部署仓库不再提供后
  移出清单，此后 schema 只来自「源码传输」选定的本仓库 chart。预览槽位按同一规则核对，清单中带 `prod` 的四项换成
  该槽位的 `values-<slot>.yaml`、`values-generic-chart-<slot>.yaml`、`environments/<slot>/` 与 `.secrets/<slot>/`，
  其余各项作为共享路径不变。部署仓库变更合入 `main` 前按该仓库规则完成独立评审，
  合入即批准日常配置部署。本仓库的 `version` 只接受 `vX.Y.Z`：tag source 必须在 main，
  且成功的同 attempt `Publish images` 回执完整、可读，所有渲染镜像均已同步到内部 Registry。
  创建正式 tag 即批准日常版本发布，符合下方审批条件的变更另经审批 Environment。空版本从生产已部署 revision 的
  `deploymentRelease` 读回版本与镜像。已有部署时，缺少或无效的 `deploymentRelease` 会阻止 `diff`、`deploy`、
  `verify` 与 `accept`，即使指定了 tag。历史生产回执具备完整来源和镜像清单时仍可沿用，tag 字段可以缺省。
  较新的 failed/pending revision 须先由部署 owner 处置。
  `deploy` 和 `diff` 有一项例外。已有 deployed revision 且其上的每一条 revision 均为 `failed` 时，
  仅当最新一条的 Helm manifest 可读且与 deployed revision 逐字节一致，才可把该 failed revision 作基线（#5590）。
  `pending`、历史或 manifest 不可读、内容不一致时均拒绝采用，历史不可读也不能当作首次安装。
  该路径上的发布通道核对另读 Helm status 和历史，要求最新 revision 为该 failed 副本且只有一个 deployed revision，
  再核对 manifest 与发布配置。读失败或校验不符时拒绝（#5597）。
  计划绑定生产 revision、发布回执及执行器生成的镜像绑定与保留模板发布，Apply 重新解析且必须一致。
  写入前重新校验基线、审批及最新 revision 的编号和状态，并核对发布 run、attempt、版本和源 SHA；
  不一致时停止本次写入。
  环境输入依次为 `values-prod.yaml`、`values-generic-chart-prod.yaml` 与渲染输出。渲染输出在迁移到本仓库之前
  仍由部署仓库 `scripts/render-values.mjs` 生成；域名授权与公共仓库变量由环境目录提供。
  所选 App source 在部署仓库没有 `.secrets/prod/release-config/<App source SHA>/image-bindings.json` 时，
  `diff` 与 `deploy` 在渲染前由执行器生成该文件：底稿取已部署 revision 所采用密钥基准中该 revision App source 的同名文件，
  `digests` 换成发布回执中四个模板、RuntimeHost 与 Worker 的 digest，其余字段不变；API 与 Worker 绑定保留底稿各行，
  并为 digest 等于底稿当前值的每一行追加一行只换 digest 的副本，已有相同行时不重复。
  底稿不可读或格式不符（六个 digest 或任一行 `imageDigest` 不是 `sha256:<64 位十六进制>`）、回执缺少镜像或渲染的 digest
  不在内部 Registry 时以固定原因失败，不改用其他版本或基础目录的绑定文件。生成的文件随 Apply 进入密钥基准；部署仓库已提交的文件照常使用。
  `diff` 与 `deploy` 在同一时机补齐保留模板发布：在部署仓库 `environments/prod/lane.json` 的
  `images.retainedTemplateReleases` 之后，依次追加已部署 revision 所采用密钥基准中
  `release-config/<该 revision App source SHA>/retained-template-releases.json` 记录的发布，以及该 revision
  `deploymentRelease` 的 `templates-amd64` 发布；已列出的发布和本次 App source 跳过，原有条目与
  `images.requiredRetainedTemplateBindings` 不变。追加的发布在本次检出中写入与手写文件同格式的
  `releases/templates/<commitSha>.json`，部署仓库已有该文件时照常使用。追加的发布按同一顺序记入本次 App source 的
  `release-config/<SHA>/retained-template-releases.json`，该文件随 Apply 进入密钥基准，下一版本由此沿用。
  已部署 revision 的 `deploymentRelease` 不带密钥基准元数据时不作为补齐的底稿，与密钥基准不可读、记录或待追加的发布格式不符、
  本次记录路径已存在时一样以固定原因失败；前一种情况须先完成一次带基准的部署，例如 `rollback` 到带基准的 revision。
  `diff` 与 `deploy` 在同一时机按 [§10.3.3](#1033-标准模板自动发布) 选择标准模板自动发布 ID 并写入执行器的渲染输入，部署仓库手写的 ID 不再生效；
  Apply 用 Plan 固定的同一组输入重新选择，结果须与 Plan 相同。`verify`、`rollback` 与续做不补齐，也不选择发布 ID。
  生产 `diff` 和普通 `deploy` 用受保护 chart 渲染取得完整候选缓存输入。执行器按选定 revision 的存储清单和完整
  现场库存核实历史配对，通过现有生产 values 通道传递本次预热选择。Apply 在任何写入前重新取证并复核 Plan 的校验摘要。
  公开回执记录候选与基准清单的精确增减，另列现场保留、未主动预热或未知的数量或状态，现场命中另行取证。
  首次安装、早于此契约的 App chart 和任一严格准入的路径沿用已有渲染。已有 release 上的基准或库存不可读时，
  沿用已有完整渲染并在回执标为未知。Apply 沿用 Plan 已选的兼容路径，即使恢复库存读取。现场同名对象归属或规格冲突、
  已选复用证据漂移和原有校验失败时拒绝写入。
  Operations 配置继续使用内容哈希不可变 Secret，
  全新安装先以 `bootstrap.databaseOnly=true` 创建数据库与 bootstrap Secrets，再完整 upgrade 执行
  migration Hooks。部署计划读取该环境在集群中保存的模板验证与容量结果，核对发布来源、目标环境、
  模板及保留镜像的 digest、完整容量配置和证据内容。已有生产结果须与当前 revision 的实装配置匹配方可导入。
  Apply 在既有审批后按 [§10.3.4](#1034-plan-与-apply-的分工) 补齐缺失或失效的测量并写入。
  运行期间的真实补测按[工程 Spec 测量提交与恢复](SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
  每次运行登记新的尝试，并在既有受保护 `preflight-results` 记录其终态；之前的尝试失败或结果不明时在上限内重测，
  结果只由测量它的运行在正式完整 diff 通过后采用。旧发送者到新协议的切换已按工程合同完成。
  真实验证、容量采用与适用网络证据沿原门禁。
- **部署仓库目录**：本仓库在 Helm 部署仓库只使用顶层目录 `agent-infra/`；集群内 runner 与监控的部署输入分别位于
  `agent-infra/runners/` 与 `agent-infra/observability/`。`environments/` 与 `.secrets/`
  只含 `prod` 与 preview 槽位 `p1`–`p5`；测试 namespace、探针和一次性验收 lane 的输入不提交到部署仓库。
  执行器取得「部署输入」固定的部署仓库提交后在回执中列出不符合的条目，不改变部署结论。
- **部署仓库内容**：私有 helm 仓库的 `agent-infra/` 目录只保存环境数据（`values-*.yaml`、`environments/` 下的环境声明，以及 runner 与监控的
  values 和各集群声明）、`.secrets/`，以及两类环境适配代码：员工目录源 `environments/<env>/directory-source/`，以及 chart 挂载给 API 与
  Worker 的环境配置模块：`.secrets/<env>/config/{api,worker}/` 下的 `configuration.mjs` 及同目录辅助模块。部署逻辑、chart，以及 runner 与监控的安装逻辑
  都由本仓库提供，执行器运行按「源码传输」选定的本仓库提交中的实现。`deploy.sh` 各命令与 `scripts/*.mjs` 改写为 TypeScript；
  验收用的 `acceptance-display.sh` 与 `accept-viewer.sh` 可保持 shell，`verify-source.mjs` 与 `scripts/vendor/` 随自带 chart 删除。
  迁入的代码，以及本仓库 `preview-*.ts` 与 chart 中的同类字面量，不写域名、namespace、IngressClass、Registry 前缀或
  预览槽位等环境取值，改从部署仓库的环境数据读取，p1–p5 都能配置。执行器访问部署仓库所需的凭据位置、执行器身份，
  以及用来核对部署仓库声明的生产目标，仍固定在受保护代码中。预览槽位的 namespace（`agent-infra-preview-<slot>`）、
  控制 namespace（`agent-infra-preview-control`）与预览槽位使用的 IngressClass 同样固定在受保护代码中：控制 namespace
  保存读取部署仓库的凭据（`<slot>-input-source`），在读到部署仓库数据之前就要用到；preview Environment 身份下的
  status、access 命令按访问审查读不到部署仓库数据；核对 namespace 属于所选槽位的规则本身也只能由受保护代码给出。生产与各预览槽位均渲染本仓库的 chart，回滚使用 Helm 存储的 manifest。
  - **迁移**按命令分批进行，依次为渲染输入、只读命令、写命令、预检和验收、手工运维命令，最后删除部署仓库入口与
    自带 chart，并迁移 runner 与监控。每批先在 p1 跑通，再在生产成功运行一次，然后删除部署仓库中的旧代码。不设新旧
    双跑期，渲染以离线逐字节对比证明新旧一致。迁移完成前，尚未迁移的命令与安装步骤仍由部署仓库
    `agent-infra/deploy.sh`、`scripts/`、`runners/` 和 `observability/` 提供；`deploy.sh` 与 `scripts/` 不再增加功能，
    生产发版必需的缺陷修复与迁移后的删除除外。
  - 迁移后的代码能读取 Helm 历史中所有保留 revision 的部署仓库数据格式；某种旧格式不再被保留的 revision 使用后，
    删除对它的兼容。
  - 生产执行器已移除旧 release 首次迁移。部署仓库的 `release-migration.json` 随旧渲染脚本清退。
    v0.1.7 的 revision 移出 Helm 历史后，删除 v0.1.7 兼容分支与单 Agent 发布绑定及本节对应规则。
  - 迁移完成后，目录检查同时列出两类环境适配代码以外的可执行文件，仍只写入回执。
- **密钥基准**：部署计划与审批复检以「部署输入」固定的部署仓库提交中的 `.secrets/prod/` 预渲染。
  Apply 通过审批并核对输入仍是 Plan 绑定的那一份后，将变更同步到执行器 namespace 的专用 Secret。
  逐文件核对集群回读与基准字节一致后，正式渲染读取回读副本。独立验证按 Helm revision 记录的基准摘要与目录布局读取集群副本，同时恢复该次部署来源的环境配置。专用 Secret 保存当前及可回滚 revision 的基准。
  预检证据、已采纳的模板验证与实测容量结果独立保存。同步回执只列变化的相对路径和 SHA-256，
  删除项记录原内容摘要。
- **命令**：开放 `diff`、`deploy`、`verify`、`status`、`accept` 冒烟、`rollback` 与 [§10.3.2](#1032-外部服务管理验收接收端恢复) 的 `receiver-permission-check`。具名 Agent 卷回收不在部署 workflow 中，见 [§10.3.5](#1035-具名-agent-卷回收维护)。
  `deploy` 按 [§10.3.3](#1033-标准模板自动发布) 在同一次运行内完成标准模板发布。
  `destroy` 继续由部署负责人人工执行。其余运维命令（`publication-status`、`publication-resume`、
  `reconcile-status`、`scanner`、`warm-nodes`、`cache-plan`、`test`）同样由部署负责人人工执行，
  迁入本仓库后也不加入执行器。
- **审批模式**按开发和正式发版阶段配置。以下情况都经过 `production-approval`。开发阶段
  将 required reviewers 留空，正式发版前将部署负责人配置为 required reviewer。两个 Environment 都只允许 `main`。
  批准后、写入前重新做只读检查；出现计划阶段没有、因而未获批准的新情况时拒绝写入：
  1. 本次部署的 App source 含数据库尚未应用的迁移，或数据库已应用的迁移比该 source 新；
  2. `rollback`，且目标只能是 release history 中状态为 deployed 或 superseded 的 revision，
     完成后仅当被回滚的版本确有部署仓库提交时，才在部署仓库 revert 该提交；
  3. 本次部署会滚动 API 或 Worker，且部署前只读检查到进行中（submitted 或 processing）的会话执行。
     检查只报告数量，不输出 Session 或 Execution 标识；检查失败按需要批准处理。
- **并发**：同一时间只允许一次生产写入运行。部署、回滚、验收与 [§10.3.5](#1035-具名-agent-卷回收维护) 的 Agent 卷回收 Apply
  使用同一队列 `deploy-production`。
- **回执**：常规部署运行把派单提交（即运行的执行器提交）、实际从 App 源提交加载的模块、Helm 部署仓库提交、发布 tag（有记录时）、App source SHA、Helm revision、`verify` 与 `accept` 结论，
  以及标准镜像改从内部 Registry 拉取后的逐镜像 Registry 核对与 ImageCache 状态写入 Summary 和 Artifact，不含 Secret、Session 标识
  或会话内容。本仓库的 Actions 日志、Summary 与 Artifact 公开可见，所以部署入口的原始输出（渲染、
  diff、Pod 与节点地址、内部主机）只保存在集群内的日志 Secret。步骤失败时，回执的该步骤记录、Summary 与 run
  日志另列该步骤输出中的错误码：只取位于输出行首（可带 `Error:` 类前缀、`deploy.sh:` 这类带扩展名的脚本名前缀，或私有模板预检的精确前缀 `template-preflight:`；其他 `word:` 形式不算前缀）、其后为冒号或行尾的
  `ABC_DEF` 形大写 token，每行最多一个，不取其后文本，也不取赋值、引号或结构化字段中的值；按出现顺序最多 3 个，
  没有时为 `none`。生产 `deploy` 和 `accept` 的失败步骤另在回执的 `stageCode`、Summary 与 run 日志记录固定阶段码。
  阶段码由执行器按调用边界或已绑定的验收回读结果选取，独立于从输出提取的错误码。阶段码只标识失败阶段或观察到的结果，
  例如缺少模板结论、缺少已核验业务主体或有模板失败。生产验收阶段码本身不能证明 Task 有无受理。阶段码及处置见
  [生产部署手册](../../deploy/ack/PRODUCTION-DEPLOY.md#生产失败阶段码)。
  输出由执行器直接捕获的 `preflight-manifest` 失败时同样记为失败步骤，其原始输出仍不进入任何日志；预览
  写入的结果行沿用同一规则。基准同步的公开回执另列变化文件的相对路径、
  SHA-256 与字节回读结论；执行器生成镜像绑定时另记底稿 revision、其 App source 与文件 SHA-256；补齐保留模板发布时另记来源 revision、追加的 App source 与记录文件 SHA-256；选择标准模板发布 ID 时另记各模板的 ID 与镜像有变化的模板。日志 Secret 位于执行器专用的日志 namespace，部署凭据保存在独立 namespace。独立 `accept` 仅在已授权验收 Agent 上创建业务 Task，
  `status`、`diff`、`verify` 继续只读。

生产 `deploy` 在通过适用的写入审批与写前复核后、正式 Helm 升级前，按正式渲染清单预热 ImageCache。
从 API 和 Worker 的 Deployment 提取带不可变 digest 的镜像引用并取并集。仅选中镜像列表非空且每个镜像引用均在该集合中的
ImageCache。没有选中项时直接进入升级。选中项经核对后复用，确认缺失时带本次 Helm release 的归属信息创建。

准备完成后，Ready 轮询的默认预算为 30 分钟。选中项全为 Ready 时进入 Helm 升级。若有缓存进入失败状态或轮询超时，
记录结果后继续。读取无法确认目标，或发现对象身份、Helm 归属或缓存规格冲突时，在 Helm 升级前停止。
并发创建时重新读回核对，其余创建失败在升级前停止。

其余非严格缓存由原部署流程处理，Helm 升级前无需等它们 Ready。上述预热仅适用于生产 `deploy` 的写入阶段。
镜像来源与 digest 校验、严格缓存准入及非严格模式的冷拉规则见 [§10.1](#101-ack-镜像缓存部署)。
现场 AC 签收与回归冒烟仍按 [§10.2](#102-现场-ac-签收与版本回归)。

#### 10.3.1 原 SIG Core 隔离安装维护

发布 Agent 可从受保护 `main` 触发原 #4405 安装的具名维护 workflow。该 workflow 复用
集群内执行器和 exact source 验证，使用独立的 OIDC Environment、固定 namespace 和
独立队列。它核对原安装身份、发布镜像、当前 Helm revision 和挂载配置，在原安装执行
RuntimeHost digest 单字段修复或既有 Codex 单模板资格验证。修复用具名 Worker 的 UID、
资源版本和旧值作写入条件。回执分别记录 Helm 历史与现场值，正式部署或回退前核对原供给的
单字段 overlay。凭据和原安装材料经集群内具名供给进入执行器。入口、操作权限和现场启用步骤见
[原 SIG Core 隔离安装维护](../../deploy/ack/ACK-REDEPLOY-WORKFLOW.md#原-sig-core-隔离安装维护)。

#### 10.3.2 外部服务管理验收接收端恢复

发布 Agent 从受保护 `main` 派发具名 `restore-ack-4438-receivers.yml`，目标为原
`agent-infra-ext4425` 中的两个专用 Adapter。复用 [§10.3](#103-生产部署执行器)
的 ACK 临时执行器、精确源码校验和 OIDC，使用独立的 `ack-4438-receivers` Environment、
专用 Kubernetes 身份和单一写队列。`main` 的已评审代码和具名声明是候选的唯一来源。
从安装绑定核对原 namespace UID 后才能计划。执行器只接受该对接收端的固定操作，
不会取得部署仓库、产品账号或其他环境的凭据。工作流策略限制这个 Environment
和执行器标签的使用位置。

发布 Agent 是恢复与清理的操作 owner。原集群安装者沿现有 runner 安装路径装配专用
Environment、准入、RBAC 和集群内专用材料。保护边界由受保护分支、经 API 核对的
OIDC 主体、有效授权和拒绝式准入共同提供。旧 `production` OIDC 仍有直接集群管理员
授权时，本入口保持停用。启用前由原生产权限负责人或集群安装者收窄旧身份在此验收范围
的有效授权，取得真实身份对具名对象写入及材料访问的拒绝回执。普通 runner、PR、fork、
其他 Environment 和生产专用受托身份同样不得取得该写权或材料。

**节点拉取材料。** 原集群安装者是唯一供应者，沿
[既有 Harbor 拉取供应通道](https://github.com/AgoraIO-Extensions/agent-infra/issues/4506)
从受保护的私有 Helm 原路径消费认证配置，核对 Registry 入口、认证来源和正式同步前缀
摘要。对具名仓库核验实际 `pull` 授权和固定 manifest digest。缺失通道、上游授权或摘要
核对失败时停止并保留脱敏结果。安装者在进程内从同源配置选取一个认证条目，经受保护
标准输入供给原 namespace 中的 `aa4438-mock-runtime-pull`。创建声明必须设置
`immutable: true`，类型为 `kubernetes.io/dockerconfigjson`。目标配置的唯一顶层键为
`auths`，内含精确接收端仓库路径的单条认证。
该路径约束 kubelet 选择哪条凭据。Registry 的实际授权范围以原供应通道的核对结果为准。
原值只留在原保护通道及节点拉取所需的 Secret 内，禁止写入工作流输入或环境、进程参数、
日志或制品。保持默认 ServiceAccount 和其他工作负载配置。

安装者从实时用量和资源版本计算 `secrets` 所需的最小增量，保留一份拉取材料、两侧认证、
TLS 和签发或轮换临时 Secret 的实际缺位。已计入使用量的对象只计一次。
先取得下文规定的材料隔离证据，再核对同名对象，用合成材料做服务端 dry-run。
满足两项条件后，安装者才可向集群提交真实材料。创建原生响应与后续具名读回均由安装者
核对 `immutable: true`、类型和同一 UID。写入回执固定创建 UID、资源版本及
原 namespace UID，并关联制品来源和同步回执摘要。
同名对象缺原生创建证据、归属不符或发生替换时停止。后续清理只在原安装者核对使用状态
与归属后，按创建 UID 作删除前置条件。发布 Agent 只接收脱敏回执。
恢复执行器仅核对具名材料绑定与安装回执。恢复身份的 RBAC 禁止读取和写入该 Secret。

**授权与准入。** Secret 的 `GET`、`LIST` 和 `WATCH` 由授权层限制，这三类请求绕过
Kubernetes 准入。接收端通过原只读卷接收各自应用认证材料，拉取材料依
[工程 Spec 的固定 Pod 声明](SPEC-agent-infra-M1-engineering-architecture.md#923-外部服务接入契约)
仅供节点拉取。安装者在原专用恢复身份、旧及现用生产身份和相关无权路径核对新增 Secret 的
具名 GET、namespace 集合 LIST/WATCH 及按 `metadata.name` 筛选的 LIST/WATCH。
用实际有效授权和受控准入对照证明无权主体无法写入或替换该 Secret，也无法让非受审
工作负载引用、挂载或间接消费它。这些现场核对须在首次向集群提交真实拉取材料前通过，
可在 Secret 尚缺时使用权限审查和不含真实值的服务端 dry-run。回执绑定原 namespace UID、
核对的身份和当前生效的隔离策略。意外允许、无法核实或隔离条件漂移时，安装者停止供应。此现场次序约束真实材料供应，工程及工作流合同可先行评审合入。
实际 A/B Pod 按原受审 Deployment 的派生关系核对，合成探针只沿下文的固定准入。
现有 [#4630](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630)
和原恢复启用门禁适用于上述核对，现场未通过时入口保持停用。

生产执行器在受保护 `main` 的 `production` Plan 提供 `receiver-permission-check`。
执行器依次核对直接 OIDC 和固定生产 ServiceAccount 的 API 身份、接收端原安装绑定，
然后执行固定服务端 dry-run 和 Secret 自身授权审查，审查范围包含新增具名拉取材料。
Secret 读权核对只调用授权审查 API，结果随正式生产 Plan 回执保存。
命令与回执口径见
[专用接收端恢复清单](../../deploy/ack/external-service-acceptance/README.md#生产身份拒绝核对)。

**原安装接续。** 当前 18 项安装沿原单一写入窗口接续。计划分别核验原安装包、原三份 CREATE
投影与独立历史响应、后续原生写入、初始和最终来源索引、探针日志及 18 项现场读取。
保持原件及摘要。原 Policy 仍接受旧镜像时，按原固定运行制品接续核对旧声明与经发布和
同步回执确认的新镜像绑定。已完成镜像接续时，核对该次原生写入回执及当前声明。
本次新增差异限两侧 Deployment 的固定拉取引用及其具名 Deployment Policy 中相应的精确断言。
按原 UID、资源版本、generation 和完整旧 spec 在原位更新该 Policy。
存在临时探针、原件不完整、漂移、同名替换或越界差异时在首写前停止。
改后留存原生写入与读回，核对同一 UID、新 generation 已观测且零 warning、
其余 17 项及原 Deny Binding，保留原最终交接与 `finish` 的历史证据。
回应丢失或归属不明时停用入口并按原审计对账。只有上述证据齐全才登记新绑定并派发 `status`。

具名 workflow 提供恢复、状态查询和按原恢复回执清理。恢复和清理共用同一写队列。
计划冻结原 namespace UID、公开源码、运行制品、具名对象和已存在对象的写入条件。
写入前重新核对，存在漂移或归属不明时停止。恢复中断后先回读固定目标与原运行
记录的资源，再续做缺失步骤。现场回执绑定实际的 workflow run、attempt 和资源写后
读回。执行器按原创建 UID 清理恢复对象，再读回原共享路由。执行器没有 namespace、
配额、PVC 或数据库写权限。

**同放置冷启动。** 发布 Agent 在正式恢复前组织验收。原集群安装者在原单一写入窗口，
用既有安装身份逐个创建、读取和按 UID 清理工程 Spec 的固定合成 Pod。准入须同时核对
原安装者身份、原 namespace UID、固定 Pod 名、精确声明、同一已同步镜像及唯一拉取引用。
每轮仅从受审源生成的原四个候选 ECI 放置中选择一个，逐个回读实际节点并覆盖四处。
探针仅在这一用途下使用节点拉取材料。先核对固定合法声明获准，以及其他请求身份、
错误镜像、Secret、命令、放置、额外卷或变更 ServiceAccount 等合成负例被拒绝。其他工作负载无法凭探针名、标签或自报归属借用材料。

每轮保存实际放置、`imageID`、Ready 状态与拉取结果。按 Pod IP 和固定 TCP 8080 健康路径，
从原 Ingress Controller 取得允许对照，并验证其他来源入站拒绝。出站沿同放置的原网络受控
对照验证同一获准测试目标在允许态可达、在接收端拒绝策略下不可达。探针的固定脚本只探测
受审声明从原 Ingress Controller 具名 Service 回读并冻结的目标及端口。若无法证明两侧有效策略等效、允许对照
失败或无法取得实际就绪证据，保持恢复入口停用。每轮清理时以原生创建 UID 为删除前置条件，
确认对象缺失后再推进下一轮。同名对象归属不明或被替换时停止。
OCI 同步、ECI 拉取与启动、真实网络结果及 A/B 恢复与 TLS/API 回执各自验证。
固定对象、装配门禁和交接见
[专用接收端恢复清单](../../deploy/ack/external-service-acceptance/README.md)。

#### 10.3.3 标准模板自动发布

改变标准模板镜像的 `deploy` 在同一次运行内由执行器完成发布的准备与激活，不需要人工批准、Web 管理员入口或逐 ID 追加的发布绑定，
也不另设准备或前进运行。生产 `deploy` 本身即授权该版本官方模板的自动发布：受保护 `main` 派单、已评审的版本与部署仓库输入、
「审批模式」的 `production-approval`、唯一生产写入队列与受保护执行器身份。理由见
[ADR-0072](../adr/0072-deploy-completes-one-template-publication-per-run.md)，发布执行规则见
[工程 Spec §10.4.2](SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)。

- **发布 ID**：`diff` 与 `deploy` 为部署仓库 `automaticTemplatePublication.publicationIds` 列出的模板选择 ID。镜像 digest 相对已部署
  revision 有变化的模板取 `<版本>-<模板>`，版本中的 `.` 换成 `-`，例如 `v0-1-26-codex`；没有变化的沿用已部署 revision 的 ID。部署仓库
  未启用自动发布、设置了 `bootstrapPrepareIds` 或 `successorOf`、首次安装时沿用部署仓库的值。
  所选 App 源提交的发布模块早于本规则且无法按常设发布身份推导绑定时，也沿用部署仓库的值，本节授权不适用。同一版本重跑得到同一 ID
  并沿用已有记录，不产生第二个发布；不同版本得到不同 ID。
- **常设发布身份**：集群安装方在现有发布授权 Secret 中一次性供给部署级常设发布身份，包括服务主体、签名密钥、授权修订、有效期、安装身份与
  完成状态读取者，之后不再为新 ID 追加绑定。API、Worker 与执行器按已部署 Helm revision 的模板目录推导每个发布 ID 的绑定；Secret 中已有的
  逐 ID 绑定照常优先使用。执行器对该 Secret 仍只有具名 `get`。Plan 的门禁与 Apply 写入 Helm 前的完整复检先读每个 ID 的记录：新 ID 的
  可读记录须为 prepared，未变化的 ID 也可已开始，均按原 ID 接续；没有可读记录时须能由常设身份推导出与本次目录一致、未过期的绑定，只有
  逐 ID 绑定的 ID 不能由本次 `deploy` 准备。不满足时以 `PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE` 停止。
- **准备与激活**：Helm 升级与 smoke 通过后，执行器以常设身份经既有 TLS 签名通道请求准备每个新 ID。API 只接受其已部署目录中的 ID 与目标，
  按模板当前就绪状态计算验证引用，以当前目录中该模板的发布为前一发布 ID；准备记录与审计事件记录派单运行与 attempt、审批结果和版本，
  同 ID 重试保留首次准备的事实。随后执行器按工程 Spec §10.4.2 以 CAS 激活，激活被拒绝时不换 key 重试。确认准备的 5 分钟是同一个截止
  时间，状态与准备请求的耗时和重试间隔都计入；截止前未确认（含截止后才返回的结果）时以 `PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED`
  停止，不激活。重跑同一版本时，已部署的同一 ID 若尚无记录或仍为 prepared，`deploy` 按原 ID
  继续准备与激活；已准备、激活未完成的运行也可按「部署后发布续做」接续。执行器只在进程内存中使用签名材料，不写入磁盘、日志、回执或 Artifact。
- **停止发布**：生产不提供按 ID 的撤销。需要停止某个发布时，集群安装方把该 ID 列入常设身份的 `revokedPublicationIds`，或移除常设身份，
  API 随即拒绝相应发布的请求。跨模板镜像的 `rollback` 仍按既有规则拒绝，修复以新版本前进发布。
- **管理员入口**：管理员 prepare 与 revoke 路由只供 [§10.3.1](#1031-原-sig-core-隔离安装维护) 的隔离安装，生产不再渲染
  `publicationAdminIngress`。常设身份推导的发布不列操作人，管理员会话不能准备、撤销或读取它。
- **通知与回执**：Apply 写入前在公开日志列出本次发布的 ID。公开回执记录各模板的发布 ID 与有变化的模板；授权材料与原始渲染只经受保护渠道。

#### 10.3.4 Plan 与 Apply 的分工

生产 `deploy` 中只依赖 Plan 固定输入的离线检查都在 Plan 完成，问题在审批前报出；`diff` 运行同一组检查。固定输入指
Plan 绑定的执行器提交、App 源提交、发布回执、部署仓库提交与生产 revision。之后新增的同类检查同样放在 Plan。
决定见 [ADR-0065](../adr/0065-deploy-pins-the-app-executor-and-plan-inputs.md)。Plan 完成以下检查：

1. 解析版本、发布回执与生产已部署 revision，按 [§10.3](#103-生产部署执行器)「源码传输」取出所选 App 源提交并核对其 chart；
2. 按「部署输入」固定部署仓库提交，完成「部署仓库目录」检查；
3. 生成环境输入与渲染输出，渲染 chart；需要补测时，这份渲染只用于预检和本节的离线检查，不是正式发布清单；
4. 模板预检中不写集群的部分：用 App 源提交的模块渲染预检 Pod，以及受保护预检工具将它与受保护装配比对。生产测量 job 仍由部署仓库的预检入口构造，
   预检命令批迁入本仓库之前，这一项在 Apply 第 4 步登记补测意图之前完成，迁移后在 Plan 完成；
5. 镜像绑定：渲染中各模板与组件引用的镜像与发布回执一致；
6. 本次部署所需的镜像缓存组数量不超过上限；
7. 按 [§10.4](#104-标准镜像同步) 核对渲染引用的每个 digest 都已存在于内部 Registry；
8. 读取集群中保存的模板验证与容量结果，核对可导入的已有结果，标出需要补测的项；需要补测的项按测量合同核对切换边界与尝试上限；
9. 测量齐备时生成正式完整 diff；需要补测时不生成正式完整 diff，只报告预检状态、需要补测的项与镜像核对结果；
10. 按「审批模式」判断是否需要批准。

Plan 回执的 `offlineChecks` 按完成顺序列出本次 Plan 完成的检查：`deployment-repository`（第 2 项）、`executor`
（第 1 项，解析版本、发布回执与 revision 之后才确定 App 源提交并核对其 chart）、`render`、`image-bindings`、`cache-groups`
（第 3、5、6 项，由同一次预检渲染完成）、`preflight-results`（第 8 项）、`registry`（第 7 项）、`diff`（第 9 项，仅在
测量齐备时）与 `approval`（第 10 项）。每项在完成时记入，某项失败时回执保留已完成的项，失败步骤的错误码按
[§10.3](#103-生产部署执行器)「回执」列出；内部 Registry 缺少渲染引用的 digest 时以 `DEPLOY_IMAGE_REGISTRY_MISSING` 结束。

依赖集群现场状态或正式发布清单的门禁不是上述离线检查，不前移。Plan 照常执行其中能执行的部分，但它的结论不能代替
Apply 写入前的检查：「审批模式」的批准后只读复检，「Session 算力恢复存量」在首次相关写入前按原 Plan 重查，
生产 revision 与发布回执的写前回读，以及针对正式发布清单的门禁与依赖检查，例如
[历史撤销回执 bundle](../../deploy/ack/PRODUCTION-DEPLOY.md#历史撤销回执-bundle) 的完整依赖复核。现场事实或正式清单
与 Plan 不一致时，按各自规则在写入前停止。

Apply 不重做执行器在 Plan 完成的第 3、5–7 项，按顺序执行：

1. 核对执行器提交、App 源提交、发布回执、部署仓库提交、生产 revision 与部署身份仍是 Plan 绑定的那一份，部署仓库
   `main` 之后的改动按「部署输入」处理；任一不一致时拒绝写入，须重新派发；
2. 按「审批模式」做批准后、写入前的只读复检，并按上段重查依赖现场状态的门禁；
3. 按「密钥基准」同步并回读集群副本；
4. 备齐结果：取 Plan 核对通过的已有结果；Plan 标出需要补测时，先按「部署输入」引用的测量合同回收遗留的预检 Pod，
   再真实补测，并重新核对测量门禁。每个 tuple 登记本运行的新尝试，之前的尝试失败或结果不明时在上限内重测。受保护
   预检工具在为一项测量登记尝试之前用 App 源提交的模块渲染预检 Pod 并与受保护装配比对（上文第 4 项），不一致时以
   `PREFLIGHT_PROTECTED_APP_DRIFT` 停止，不为该项登记尝试、不提交模型请求。比对逐项进行，同次 Apply 中先完成的
   其他测量的尝试留在账本，未采用的结果在重跑时重测。本步尚不把结果采用到预检结果库 `production-preflight-results`；
5. 用同一输入和测量结果生成正式发布清单，执行正式完整 diff，再重做第 2 步的写前复检并确认密钥基准。有补测时这次
   复检使用关闭模板发布的预检渲染，不含 [§10.3.3](#1033-标准模板自动发布) 的发布核对；没有补测时为完整复检。通过后才把
   第 4 步的已有结果与本运行的补测结果持久采用到预检结果库；此前任一检查失败时停止，预检结果库保持原状。采用不表示
   发布已可激活：写入 Helm 前仍须通过完整复检（含 §10.3.3 的发布核对）与上段针对正式清单的门禁和依赖
   检查，再写入 Helm，按 §10.3.3 准备并激活，执行 `verify` 并回读已部署的 Helm revision。写入 Helm 前失败时，
   正式写入不开始，已采用的结果保留，之后的运行按测量合同复用。

部署仓库提供的私有入口迁入本仓库之前，Apply 调用的 `preflight-manifest`、`gate`、`preflight` 与 `deploy` 仍在内部
执行渲染及其中的镜像绑定、缓存组检查和内部 Registry 核对，这些检查不是上述重做：`preflight-manifest` 为第 4、5 步
重新生成同一输入的预检渲染，`gate` 内的检查属于「审批模式」的批准后只读复检，`preflight` 内的检查属于测量合同，
`deploy` 内的检查属于正式发布清单的门禁。「不重做」只指执行器自己在 Plan 完成的检查；这些入口随各自命令批迁入
本仓库后再按本节划分。

预览槽位的写入没有 Plan 与审批，按同一划分：写入 job 在创建 registry pull Secret、补测与 Helm 写入之前完成预检渲染
及其中的镜像绑定、缓存组与内部 Registry 核对，补测后的正式渲染按正式清单门禁再核对一次。槽位初始化先于这次渲染，
因为渲染绑定槽位的 namespace UID。p2、p3 采用[§10.2](#102-现场-ac-签收与版本回归)的外置 Agent Workload ECI 准入时，
安装者的独立计划先于槽位部署，部署执行器在引导和 Helm 写入前只读验证所选安装，不能代为供应或修复准入对象。

`deploy` 的续做另有「部署后发布续做」的规则，与本节不同之处以它为准。

依 [§10.2](#102-现场-ac-签收与版本回归)使用 #5758 的一次性确认时，发布 Agent 沿用原派单和受保护工作流。
前后独立 Verify 都须绑定同一实际安装、采用与健康基线，第二次 Verify 在指定 Plan 工件固定后进行。
同一原生 attempt 的 Candidate 与 `production-approval` 继续按原依赖和权限核对。Apply 写前重新核对指定 Plan、
批准、来源与镜像、两次 Verify、工程 Spec §10.4.4 要求的旧请求证据、现场及队列。在首次部署副作用前完成一次消费，包括早于预检测量准备中
的旧 Pod 回收。消费确认后各原门禁在原写入点继续生效，完成部署后仍执行独立 Verify。
消费通过既有具名保护对象的一次条件写入进行，精确绑定原 Plan、同一安装及原生 Apply。只有原调用从权威提交结果
确认自身成功且再次复核通过时可继续。其他执行上下文按权威读面确认已消费、未消费或未知，读回不授予写入资格。
并发失利、中断、记录删除或恢复、权威读面不明时停止并保留失败排查及原回滚暂停规则。
证据映射和条件提交见 [#5758 设计](PRODUCTION-BASELINE-CONFIRMATION-5758.md)。

#### 10.3.5 具名 Agent 卷回收维护

具名 Agent 卷回收按已获批的批次删除已停止 Agent 的数据卷，是与版本部署无关的一次性运维。发布负责人从受保护 `main`
派发独立的 `maintain-agent-volumes.yml`，不经部署 workflow。决策见
[ADR-0071](../adr/0071-move-agent-volume-reclamation-to-a-maintenance-workflow.md)。

- **执行器**：复用 [§10.3](#103-生产部署执行器) 的集群内临时 runner、派单提交的源码传输与凭据规则。Plan 与 Apply 使用
  `production` Environment，沿用同一 OIDC 主体与 RBAC，不另设集群授权。执行器不读取 Helm 部署仓库，不从 App 源提交加载模块，
  只从独立评审锁定的 App 源码装配原 Worker CLI。
- **批次**：仅接受已获用户明确批准的批次。Plan 冻结当前有效生产身份、执行器来源、本 workflow、原 CLI 源码、批准清单和
  原保留策略的 SHA-256 及生产安装。
- **Plan 与 Apply**：Plan 与 Status 只读。用户确认 Plan 的原生制品后，Apply 单独派发并引用它。Apply 的派单提交必须等于该 Plan
  记录的执行器提交，不一致时拒绝，须重新 Plan 并取得确认；「源码传输」对 main 最新提交的放宽不替代这一绑定。Apply 经
  `production-approval` 后，首写前重读并复核上述绑定，按原批准范围执行。
- **并发**：Apply 与 `deploy`、`rollback`、`accept` 共用唯一生产写入队列 `deploy-production`；Plan 与 Status 各自独立运行。
  生产队列状态同时回读本 workflow 排队或运行中的 Apply；已结束的回收不计入部署版本与最近一次写入。
- **回执**：公开回执与 Summary 只含阶段、计数和摘要，不含凭据、Session 标识或回收目标。
- **工作流策略**限制 `production` 与 `production-approval` 两个 Environment、执行器标签与该队列的使用位置；Environment 名称按 GitHub 规则不区分大小写比较。

材料、命令和现场签收见 [Agent 卷回收操作说明](AGENT-volume-reclamation-deployment.md#已获批生产批次)。

### 10.4 标准镜像同步

正式 `Publish images` 成功后，独立的镜像同步 workflow 把同 attempt 发布回执中的 `linux/amd64`
子 manifest 复制到部署批准的内部 Registry；也可以手动触发，补同步指定的 digest 集合，例如当前
生产与保留模板绑定的 digest。

预览槽位从受保护 main 手动运行 `Prepare preview images`，默认选择 p1。父部署运行与子构建的槽位须一致。
执行器先确认源码属于本仓具名分支。独立测试镜像可使用包含触发时 main 的分支提交。正式部署使用已合入 main 的提交。独立的 GitHub 托管 runner 按冻结的 source SHA 构建十个
`linux/amd64` 镜像。复用镜像须核对先前受信运行生成的镜像名、source SHA 和 manifest digest。
已结束运行中，只要来源校验和该镜像的构建作业成功，即可使用匹配回执。其他镜像构建失败时仍可复用此镜像。
没有匹配的构建回执时重新构建。同一 source SHA 和镜像的作业共用写队列，保留各槽位的候补构建。
构建步骤只读取公开源码，发布步骤用 GitHub 包权限写入 GHCR。

预览运行成功后，镜像同步 workflow 从 GitHub 核对该运行的仓库、工作流、触发方式及受保护 main
历史中的执行器 SHA。来源回执须匹配该执行器 SHA 和构建运行的具名槽位。十个镜像回执须匹配该来源和各自的成功构建作业。
部分重跑按各作业实际执行成功的 attempt 取件。对应回执缺失则同步失败。
来源回执标明所选槽位，子构建继承父部署的选择。同步作业将十个镜像写入 Registry
前缀下的 `preview/<slot>/<镜像名>`，生成带槽位的 v2 回执。部署准入核对候选目标与发布回执的槽位一致。
`Prepare preview images` 的受保护作业在来源核对后，从部署仓库所选槽位的 `lane.json` 读取发布镜像前缀。
它生成绑定 run、attempt、槽位和 source SHA 的前缀指纹。同步 workflow 核对生产作业及制品摘要，再比对
实际写目标。新作业缺少配置回执或目标不一致时，在 Registry 登录前停止。历史回补按来源运行固定的 workflow 和源码识别回执格式。
旧无槽位回执使用原仓库，已有 p1 专仓回执使用 p1 专仓。写锁内补齐使用当次配置归档的前缀指纹。
新部署在修改槽位前使用私有拉取身份逐一核对目标仓库的十个 manifest digest。
已安装版本按当次发布回执恢复。生产、保留模板与 PostgreSQL 等共享基础镜像使用原仓库。
预览构建的自动同步、按运行号补同步以及各槽位的镜像回收共用 Registry 写入队列。槽位写手取得部署队列后按准入回执重新核对十个镜像，补齐排队期间被销毁回收的 manifest，再执行 Apply。

同步 job 运行在 [§10.3](#103-生产部署执行器) 同一 runner controller 管理的另一组临时
self-hosted runner scale set 上，以固定标签 `agent-infra-mirror` 与部署执行器区分。
身份隔离沿用该节的凭据边界，runner 不挂载 kubeconfig 或任何集群 Secret。GitHub 托管 runner 不能使用：内部 Registry
对海外来源解析到不接受推送的只读副本，改用主库入口后单个镜像 30 分钟内仍未完成上传。

启动沿用 §10.3 的官方固定 SHA 归档、API commit/tree 校验和镜像内 Node.js 24。
crane、gh 从官方 API 的固定 release asset 下载，并按固定 SHA-256 校验。镜像同步复用部署执行器的 HTTPS 下载器，
单次连接最多 10 秒，每次尝试最多 240 秒，速率低于 1 KiB/s 持续 20 秒即提前中止，最多尝试 4 次。
每次重试保留已接收字节并请求 Range 续传，服务端拒绝续传时清空临时文件后重新下载。下载或校验失败以具名错误结束，
通过后才向后续步骤提供工具路径。Registry 凭据的用途见下述镜像操作范围。

同步 job 默认按配置顺序经国内 GHCR 拉取代理读取镜像。配置为空时读取发布权威 GHCR 原地址。代理地址仅保存在
受保护 Environment Secret 中。代理只负责传输，期望 digest 始终来自发布回执。复制后逐字节核对，代理返回被改写的
内容即失败。一个代理不可读或复制失败时，按原顺序尝试下一个。

受保护 main 上的手动镜像同步与来源只读核查都支持按次选择来源。默认的
`configured` 使用配置顺序，`ghcr` 只从发布权威 GHCR 原地址读取，`configured-1` 到 `configured-4`
只使用当次解析并去重后的对应位置。显式指定位置时，空配置、位置缺失或完整配置校验失败均在请求来源和登录目标前拒绝。
选中位置失败时按原规则停止在该来源。自动同步和槽位写手沿用配置顺序。各模式沿用同一套 producer、
attempt、制品和摘要校验、身份、来源读取预算与目标写入规则。日志和回执的 `sourceMode` 记录所选配置位置，
各行的 `source` 按本次来源列表中的顺序计数，单项读取时为 1。
只读核查使用独立回执，发布恢复以对应同步作业的正式镜像回执和目标回读为准。发布 Agent 依据当次读取证据和原停止规则
判断能否继续原发布链。操作步骤见[标准镜像同步](../../deploy/release/docs/image-mirror.md#核查来源读取)。

受保护 main 的手动 `references` 补同步只在单个完整官方标准运行时摘要引用下接受成对输入
`reuse_from` 和 `reuse_layer`。`reuse_from` 选择同内仓项目的另一标准运行时逻辑名，
`reuse_layer` 选择同一原始 `linux/amd64` manifest 中的唯一指定层。同步先校验所选来源的
原始 manifest 字节与官方摘要、平台和层成员关系，再用已有 Registry 身份在目标仓尝试 OCI 挂载。
供层仓是只读来源。仅 HTTP 201 表示挂载成功。其他结果沿用既有会话处理与复制回退，读写共 75 分钟，
挂载另计最多 2 分钟。目标已存在并与官方摘要一致时记为 `present`。复制须通过目标回读才记为
`copied`，同次正式镜像回执仍只含一个目标。输入与对账步骤见[标准镜像同步](../../deploy/release/docs/image-mirror.md#运行方式)。

- 复制必须逐字节保留 manifest，复制后回读 digest 与发布回执一致；会改写 manifest 或重新包装
  index 的工具不能使用。
- 单个 project 的 Registry 机器账号保存在受保护 Environment Secret 中，只传给镜像复制、写锁内所选槽位的镜像补齐和显式销毁后的清理步骤。
  复制和补齐需要拉取与推送。清理需要读取及删除目标仓库中具名的 Harbor artifact，执行器将删除目标限定在所选槽位专仓和当次安装的 digest。
  它是本仓库 GitHub 侧唯一的生产相关凭据；同步 workflow 不取得 kubeconfig 或集群 Secret，
  GHCR 只用 workflow 自身的只读 token。
- 生产 lane 的标准镜像从内部 Registry 按同一 digest 拉取。部署执行器在 `diff` 前核对本次渲染引用的
  每个 digest 都已存在于内部 Registry，缺失即失败，不回退到 GHCR。Custom Agent 镜像的 Registry
  准入不在本节范围。
- 显式销毁预览槽位时，首次尝试在写入前记录当次安装及其保留的 Helm 成功版本实际采用的镜像。清理端核对安装时的物理仓库前缀指纹、镜像名和摘要。重试核对原目标。确认 namespace 已移除后，执行器持有槽位写锁，按该安装的仓库和 digest 回收仅带自身摘要标签的 manifest，并逐项回读。缺少已安装版本的所选槽位专仓引用时，镜像清理为空。生产、保留模板和其他槽位使用各自的仓库。分支替换只清理原槽位的数据。

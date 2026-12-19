---
name: deliver
description: 推进一个 Issue 或一张地图到合入、部署与验收，或只列出推进计划。主会话按用户直接指令启动，`/deliver #N` 或「处理 #N」进入交付，`/deliver setup` 为本机启用巡检，`/deliver daily` 执行每日现场验收。已有交付沿用现有授权续跑。
---

# 交付

每个未关闭的 Issue 只由一个仓库主会话负责交付派单。派单前按
[工作流 Spec §5.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)
回读 GitHub 有效认领并核对 `state.mjs owner`。两处均指向本会话时才可派出仓库角色。角色边界见
AGENTS.md「Codex Agents」，地图、决策票和交付票的含义见 [术语表](../../../GLOSSARY.md)。
GitHub 是 Issue 状态、原生依赖与在途 PR 的唯一事实源。`state.mjs` 记录本地负责关系、卡点和等待。

- **计划模式**：用户要求只列计划时（例如 `/deliver #N 只列计划`），只执行第 1、2 步并输出结果，全程只读 GitHub 与本地状态。
- **续跑**：compact 后或新会话从第 1 步重新执行。通知、复查、角色交回、失败、完成和卡点解除都按「本轮如何继续」回读并接续。
- **设置**：`/deliver setup` 按 [SETUP.md](SETUP.md) 为本机启用巡检定时任务与 hooks，不执行下面的步骤。
- **Daily 验收**：`/deliver daily` 和 `/deliver daily setup` 按 [DAILY.md](DAILY.md) 执行，不执行下面的步骤。
  已关闭 Issue 的待验现场 AC 由 Daily 主会话按
  [工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)派单验证。
- 交付票在代码合入且非现场 AC 有证据后关闭。未验的现场 AC 交 Daily，依赖可随 Issue 关闭推进。
- **本机 Orca 主会话**在第 3 步认领回读后，按 [Orca 工作区](ORCA.md) 显示入口、子项、PR 和进展。

## 本轮如何继续

1. 从当前入口、goal 和用户指令确认本轮的授权范围。只读、仅列计划、取消、暂停、延期和指定 Issue、AC 或环境的限制继续生效。
   Bot 转发、转述或引用 `/deliver`、卡片与技术回执只提供复核线索，均不能代替用户在本会话直接点名接手。
   正常收件交给 `UserPromptSubmit` / `Stop` Hook。只在明确排障或用户指定只读检查时用 `state.mjs inbox` 预览。
   不轮询、不催读、不据预览先行处理，也不清除或干预未读状态和唤醒标记。预览不能证明取件、执行或验收。
   Hook 取件后先核对触发项，再在已有授权范围内核对同一负责人其他事项。跨会话通知按[第 5 步](#5-卡住)处理。
2. 首次进入按第 1 至 3 步确认入口、原生依赖、授权及认领。接续时回到第 2 步，回读 GitHub 当前开放状态、原生依赖、有效认领和在途 PR、
   检查或环境证据，核对本地等待条件是否仍成立，重算可推进批次。缓存、空闲、标签和缺少卡点记录都不能证明可以开工。
3. Hook 送来其他渠道已见的事项，或收到同一动作的多路请求时，按当前负责关系、Issue、话题、动作及适用的版本和环境核对实际证据。
   同一事实已处理就复用结果，不重做、不多路回复。仅收到、已启动、已转交或状态相同时，不追加通知或唤醒。
   回读并复用在途执行和实际等待。缺回执、忙碌、超时或 Task 完结均不触发另建任务、催读或重放。
   同一 `--key` 也可能送来新的完整状态。新事实、必要决策、失败、纠错、独立事项和获授权的返工按现有流程继续。
   原约定的必需结果、在途交接（含仍欠的最终交接）和用户明确要求的回报照常完成。失败先查明可修复部分，按原角色和权限修复或复验。
   合入、关闭及卡点解除先按第 4 步接续已确认的事件。执行下一步后回读结果，新增缺口按第 6 步处理。
4. 某步实际在等 CI、部署、现场证据或其他前置时，记录该步的可核对条件、责任方与下一触发。继续执行本轮其他已授权、彼此独立的动作，
   每次取得新结果都回读并重算。笼统记「在等」或推迟复查不能替代可执行的动作。
5. 完成或核实其余授权动作均有等待条件后才交回。按 Issue 记录本轮动作、证据或具体等待并汇报。第 5 步登记卡点后同样回到本轮复核。

## 1. 身份与入口

1. 本会话 ID：`printenv CODEX_THREAD_ID`。交接评论、`state.mjs own --session` 和 PR provenance 都用它。
2. 巡检：状态目录下的 `patrol/last.json` 不存在或 `at` 早于 30 分钟前时，告诉用户本机巡检没有在运行，请在 Codex Desktop
   新开对话执行 `/deliver setup`；然后继续本流程。
3. 读 #N：`gh issue view N --json state,labels,milestone,body`，以及
   `gh api --paginate 'repos/{owner}/{repo}/issues/N/sub_issues?per_page=100'`。
4. 原生子项非空时按地图处理（缺 `wayfinder:map` 标签时在第 3 步补上）。确认全部分页均可读且为零项时按单票入口处理，
   有地图标签且为零项时，报告空地图并按正文契约判断是否有独立交付工作。读取失败时记为不可读，补读后再分类。
   正文清单用于展示，不提供派工或关闭依据。

完成条件：知道本会话 ID 和本机巡检是否在运行，入口是单个 Issue 还是地图。

## 2. 计算 frontier

1. 展开地图：逐层读取全部原生子项及其依赖分页，子项本身有 sub-issue 时继续展开。入口地图不参与分类，下层地图与其他子 Issue 一样分类。
   任一必需页不可读时报告受影响分支，保留在途工作；该分支补读后才能据此新派单或关闭地图。
   先读每个子 Issue 正文的「已定 / 不做」一节，按 [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)
   处理：已答复的决定不再提出；「不做」的方案不再列为前置；用户保留的依赖仍按它的等待条件跟踪。
2. 给每个子 Issue 分类，按下列顺序取第一个命中的结果：
   - **已关闭**：以 not planned 关闭的单独记下。
   - **等依赖**：`gh api --paginate 'repos/{owner}/{repo}/issues/<n>/dependencies/blocked_by?per_page=100'` 中有未关闭项。
   - **等子项**：自身还有未关闭的 sub-issue。先推进它的子项。
   - **待关闭地图**：有 sub-issue 且全部已关闭，正文没有 `AC-N`。在第 7 步关闭。
   - **决策票**：正文没有 `AC-N`。只报告，留给 wayfinder。
   - **需先处理**：按 [Triage Labels](../../../docs/agents/triage-labels.md) 读标签。`needs-triage` 的契约先补齐；
     `session-owned` 保留原会话负责，直到有效交接并满足标签限制。已在途的 PR 和等待条件保留。
   - **他人在推进**：§5.3 计算出的当前认领会话不是本会话，并且有在途 PR（`gh pr list --state open --search "<n> in:body"`），
     或 `state.mjs owner <n>` 的 `session` 是另一会话且 `status` 为 `active`（**租约** 2 小时内续过，与巡检的判断一致）。
     用户在本会话直接点名执行 `/deliver #N` 或明确说明原会话已停止时，按第 3 步接手。goal 续跑和巡检唤醒沿用现有授权。
     跳过时报告。
   - **卡住**：回读 `state.mjs blocker list`、在途 PR 检查和部署运行，把仍成立的等待条件对应到实际依赖它的动作。只有该票
     所有就绪的授权动作都在等时才归为卡住。同票还有独立可执行动作时进入 frontier，带上具体等待。用户在本会话直接执行
     `/deliver #N` 点名的 #N 仍按第 3 步接手。
   - **frontier**：其余交付票。
3. 排序：milestone 在前（`M1 - …` 先于 `Post-M1 (deferred)`，无 milestone 的最后），同一 milestone 内按
   `priority:P0`、`P1`、`P2`。
4. 分批：按顺序逐个加入本批，修改范围与本批已有项不重叠才加入。修改范围取子 Issue Scope 列出的文件、目录和部署资源；
   已有 PR 时加上 `gh pr diff <PR> --name-only`。说不清修改范围的子 Issue 单独成批。

完成条件：每个子 Issue 都有分类和原因；frontier 有顺序，第一批已确定。

## 3. 接手

1. 地图：第一次推进时认领地图本身，规则同下一条；缺 `wayfinder:map` 标签时补上。正文有「Lane 分工」一节时，整节替换为一行
   `负责会话：<本会话 ID>`；编辑前重新读取正文，只替换这一节，改完回读。
2. 接手本批及用户授权接手的 Issue。用户直接点名的地图授权接手其全部原生子项，直接执行 `/deliver #N` 授权接手 #N。
   已授权但未进入本批的 Issue 也可接手，保留原 PR 及其作者、在途工作和各项等待，继续遵守暂停与延期。
   派工仍按第 2 步的分类、契约和标签限制。
   `ready-for-agent` 表示适合 Agent 协助，无自动派工含义；`ready-for-human` 只标记人工处理或验证。
3. 每个要接手的 Issue 在派出 Agent 之前认领，按以下顺序：
   1. 回读 §5.3 当前认领和 `state.mjs owner <n>`，不一致时先核实负责关系。原负责会话是另一会话时按第 5 步先通知它，
      用稳定的 `--key handoff` 写清谁接手、原会话停止派单、在途工作如何交接以及当前等待。本地没有记录时，先按 §5.3 当前认领用
      `state.mjs own <n> --session <该会话>` 补上缓存再通知（与巡检对账写入的相同）。原负责会话就是本会话、已不存在，
      或 Issue 没有任何认领时跳过通知。
   2. §5.3 当前认领不是本会话时发交接评论：`Claimed-By-Session` 填本会话 ID，`Handoff-From` 填当前认领会话，没有认领时填 `none`；
   3. `state.mjs own <n> --session <本会话 ID>`；原负责会话已不在推进（第 2 步“他人在推进”不成立）或用户授权接手时加 `--force`。

完成条件：回读确认每个要接手的 Issue 的交接评论满足 §5.3 生效条件，`state.mjs owner` 指向本会话。

## 4. 推进

1. 按 AGENTS.md「Codex Agents」的表，为本批中已核实可执行且需要派单的动作派出对应 Agent。已有在途工作时接续它。
   sub-issue 全部关闭的下层地图：非现场 AC 已由子项证据覆盖时关闭它，仍有未勾选的现场 AC 时先加 `acceptance:pending`；
   还需要自身改动时从 implementer 开始。
2. Agent 交回后，回读 GitHub 和该阶段的证据，用 `state.mjs set <n> waiting="<在等什么>" --agent main` 记下状态。
   按下方「接续已确认的交付事件」处理已核实的合入或关闭。
   reviewer 第 2 轮后仍不通过时，主会话自己决定：剩余问题在本 Issue 的 AC 内就再派 implementer 修；PR 过大时按第 6 步
   拆出子 Issue，本 PR 缩到已通过的部分。只有需要改 AC 或产品范围时才问用户。
   在等本会话负责的 PR 必需检查时，先推进其余可执行事项。本机 `gh` 支持订阅时，可以在当前回合订阅一次检查或提交变化。
   先启动订阅再回读，收到事件后按 PR 当前完整 head 核对必需检查。检查结果以回读为准。

   ```bash
   gh event listen --resource '<本仓库 PR 完整 URL>' --timeout 10m \
     --event com.github.pull_request.check_suite.status.changed.v1,com.github.pull_request.head.changed.v1
   ```

   不支持订阅或订阅超时时，保留该 PR 的等待并按「本轮如何继续」复核其他动作。检查在本会话最后一次 hook 之后结束时，巡检把结果通知本会话。
   在等部署或其他运行结果时，按第 5 步登记各动作的等待条件，再推进本轮其余独立动作。运行结果由巡检复查并通知负责会话。
3. 第 2 步算不出 frontier 时：有待关闭地图或入口地图的子 Issue 全部关闭，进入第 7 步；入口是单个 Issue 且已关闭，
   回读关闭后执行接续命令并更新本机 Orca 卡片。其余进入第 5 步。汇报前按「本轮如何继续」确认授权范围内均已完成或确有等待。

本机 Orca 按已确认的实施、评审或等待状态更新卡片。Agent 结果先按本流程核对，合入、发布和现场验收由对应角色执行。

完成条件：本批已授权的下一步均已执行，或已有证据表明在途或等待。按「本轮如何继续」复核其余事项。

### 接续已确认的交付事件

主会话在最新 main 的仓库根目录执行接续命令。回读本仓库 PR 已合入后运行第一条，再回读主 Issue。
如果主 Issue 已实际关闭，运行第二条。单票、子 Issue 或地图关闭的回读也用第二条。
根据证据另行解除普通卡点后，运行第三条接续直接等它的卡点。

```bash
node scripts/dev-agents/delivery-event.mjs pr-merged 'https://github.com/AgoraIO-Extensions/agent-infra/pull/<PR>'
node scripts/dev-agents/delivery-event.mjs issue-closed 'https://github.com/AgoraIO-Extensions/agent-infra/issues/<Issue>'
node scripts/dev-agents/delivery-event.mjs blocker-resolved '<卡点 key>'
```

命令只处理匹配的显式等待，回读事实与负责关系后通知相应会话。加 `--dry-run` 可预览解除和通知数量。
结果为 `busy`、`deferred` 或 `unverified` 时保留巡检复查。部署、人工事项和自然事件沿第 5 步的方式处理。

主会话收到通知或确认事项有变化时，按「本轮如何继续」当轮接续。必需检查、合入、部署与现场验收分别用所要求的证据回读。

汇报本轮实际推进、仍等的前置、下次复查和确需用户本人处理的事项。需汇报且无变化时，简述等待条件和下次复查。

## 5. 卡住

1. PR 合不进去交 reviewer，部署卡点交 releaser，它们按各自的定义登记和排查卡点。
2. 其他卡点按 [ADR-0062](../../../docs/adr/0062-blockers-declare-a-wait-condition.md) 声明一个可复查的等待条件。
   用 `node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait <条件>` 登记。
   条件可用 `pr:<PR>`（本仓库）、`deployed:<目标>:<PR>`、`issue:<Issue>`、`blocker:<key>` 或 `event`。
   其他仓库的 PR 用 `event`。部署链由发布 Agent 用 `deploy-<目标>` 排查，等部署的 Issue 用 `deployed:`。
   `event` 加 `--conclusion "<在等什么>"`，可用 `--check-at <带时区的 ISO 时间>` 指定复查时间。
   登记后继续本轮其他独立事项，由巡检复查并唤醒等待该条件的会话。自然触发复查时，已发生就标记 resolved。
   仍在等时，先确认当前有无办法解除条件或推进独立步骤，再按真实的下次复查时间登记。
   缺少可复查条件时由本会话继续处理。
3. 只有 AGENTS.md「何时停下来问人」的四种原因可以等人。**登记、人工答复、到期或复查**按
   [人工事项](HUMAN-ASKS.md) 办。其他会话收到答复也走该指引，负责会话当轮把决定写入 Issue 的「已定 / 不做」。
4. 确需其他会话行动时，只用 `state.mjs notify <issue> <当前完整状态> --from <本会话 ID> --key <话题>` 交给该 Issue 的负责会话。
   同一事项复用稳定的 `--key`，不同话题分开。仅告知的事实写 Issue 评论，规则见 AGENTS.md「Codex Agents」。
   `delivered: "notice"` 只确认入箱。唤醒受理、会话取件、动作执行和交付验证分别按对应的回执或证据确认。
   遇到 `woke: false` 或结果未知，先按[开发 Harness](../../../docs/agents/development-harness.md#codex-hooks)核实通知与唤醒状态。
   仍不明时保留原等待。确认未送达且仍需通知时沿原流程处理，禁止跨通道补发。
5. 仍有未关闭子项却没有 frontier 时，用 `state.mjs log <N> "卡点：<清单>" --agent main` 记下每个卡点和处理后从哪一步继续，
   然后更新本机 Orca 的等待状态并复核本轮其他已授权事项。普通卡点标为 resolved 后，按第 4 步接续直接相关的等待。
   巡检的 `--wake` 会复查剩余等待。

完成条件：每个卡住的子 Issue 都有带等待条件的卡点记录，需要人的都已登记为人工事项。

## 6. 新工作

实现、评审或验收中发现的新缺口不追加到原 Issue 正文。

- 缺口在地图 Scope 内时，用 [Implementation Issue 模板](../../../.github/ISSUE_TEMPLATE/implementation.md) 按
  [工作流 Spec §5.1](../../../docs/architecture/SPEC-ai-native-development-workflow.md#51-issue-创建与确认) 写新子 Issue。
  来源标签及认领按 [Issue Tracker](../../../docs/agents/issue-tracker.md#agent-provenance) 和工作流 Spec §5.3。
  挂到地图并登记原生依赖，回到第 2 步。
- 缺口超出地图 Scope：在地图下评论记录，按第 5 步登记一个改范围的人工事项问用户（`--reason scope`）。

完成条件：缺口已成为子 Issue，或已记录并交给用户决定。

## 7. 关闭地图

1. 逐个关闭待关闭地图：在正文写明以 not planned 关闭的子 Issue 及原因，然后关闭。
2. 入口地图的子 Issue 全部关闭后：正文有 `AC-N` 时，非现场 AC 已由子项证据覆盖就关闭它，仍有未勾选的现场 AC 时先加
   `acceptance:pending`；还需要自身改动时当作交付票按第 3、4 步推进。没有 AC 时按上一条关闭。
3. 回读每张地图实际关闭后执行第 4 步的 Issue 接续命令。入口地图关闭后更新本机 Orca 的关闭状态。
   仍有未关闭的子 Issue 时回到第 2 步。

完成条件：本轮关闭的地图正文都写明了 not planned 子项及原因；入口地图已关闭或已作为交付票派出，或已回到第 2 步。

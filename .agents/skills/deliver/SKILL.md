---
name: deliver
description: 推进一个 Issue 或一张地图到合入、部署与验收，或只列出推进计划。主会话按本节入口授权启动，`/deliver #N` 或「处理 #N」进入交付，`/deliver setup` 为本机启用巡检，`/deliver daily` 执行每日现场验收。已有交付沿用现有授权续跑。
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

1. 按当前入口、goal 和用户指令确认授权。只读、计划、取消、暂停、延期及指定 Issue、AC 或环境的限制继续生效。
   启用 Orca 交付 Bot 时，协调 Bot 统一受理请求并选择负责会话。仓库收到转述、卡片或技术回执时，按第 1 至 3 步核对授权、
   §5.3 有效认领、本地负责关系、在途角色、PR 和等待。已有事项由原负责会话继续派出仓库角色并沿原入口回传结果。
   只在首次获授权、无人负责且确认没有在途工作时，由协调 Bot 选定的唯一仓库主会话认领执行。读取不全先补读。
   转述、超时、租约到期或巡检延迟本身都不授权接手，也不触发第二次派单。
   手工 `/deliver`、用户直接授权和非 Bot 入口仍按第 1 至 3 步处理。巡检接替遵守
   [工作流 Spec §6](../../../docs/architecture/SPEC-ai-native-development-workflow.md#6-本地实现与验证)。
2. 首次按第 1 至 3 步核对入口与依赖；续跑回读当前开放状态、原生依赖、有效认领、在途 PR、检查或环境证据及实际等待，
   重算可推进批次。空闲、标签、缓存和缺少卡点记录都不能作为开工依据。
3. 工作中的主会话收到工具前置 Hook 的未读提示后，执行提示里的 Bash 命令取件。收齐当前批正文后按提示确认，
   有后续批次或分段时继续，收齐一条再按原授权核对。只收到首尾预览、中途失败或缺少回执时，重新执行取件命令。
   无法使用工具前置 Hook 时由 `UserPromptSubmit` / `Stop` 兜底。仅在明确排障或用户指定只读检查时用
   `state.mjs inbox` 预览。预览和取件提示均不改变未读或唤醒状态。继续沿 Hook 取件，避免轮询、催读或凭预览先行处理。
   取件后按负责关系、Issue、话题、动作及适用版本和环境核对证据。确切匹配时复用已核实的事实、已处理结果及原在途安排。
   发布回执只证明写入对应收件箱，收件回执只证明收到对应版本；实际复查、完成接续和下游状态按各自证据确认。
   时间、近期活动、相同话题或 PR 编号单独不能成为复用依据。新事实、纠错、用户明确要求的回报、失败和未完成交接继续处理。
4. 按第 4 步接续已确认的事件，再推进所有独立且已授权的可执行事项。按第 5 步记录其余实际等待的条件、责任方和下一触发，
   复用专用等待及通知去重。取得新结果后回读并重算。完成或核实余项均有具体等待后，按 Issue 汇报证据、等待和原约定的结果。

## 1. 身份与入口

1. 本会话 ID：`printenv CODEX_THREAD_ID`。交接评论、`state.mjs own --session` 和 PR provenance 都用它。
2. 巡检：状态目录下的 `patrol/last.json` 缺失或早于 30 分钟时，核对已有调度，含 Orca 已承接的调度及 [SETUP.md](SETUP.md) 中的兼容登记。
   有调度时沿用它。读不全时记录未知并继续交付，延迟或未知均不并开定时器。确认没有在用调度时才提示用户可执行 `/deliver setup`。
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
   - **他人在推进**：有效认领、本地负责关系或在途角色、PR、等待指向其他会话时，按「本轮如何继续」保留原负责关系。
     已获用户明确交接授权，或按工作流 Spec §6 正式接替时，按第 3 步交接并重新分类；其余保留原负责人并报告。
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
   3. `state.mjs own <n> --session <本会话 ID>`。本地仍指向原负责会话时，仅在用户已明确授权交接或按工作流 Spec §6 正式接替、
      且上一步交接已回读生效后加 `--force`。

完成条件：回读确认每个要接手的 Issue 的交接评论满足 §5.3 生效条件，`state.mjs owner` 指向本会话。

## 4. 推进

1. 按 AGENTS.md「Codex Agents」的表，为本批中已核实可执行且需要派单的动作派出对应 Agent。已有在途工作时接续它。
   sub-issue 全部关闭的下层地图：非现场 AC 已由子项证据覆盖时关闭它，仍有未勾选的现场 AC 时先加 `acceptance:pending`；
   还需要自身改动时从 implementer 开始。
2. Agent 交回后，复用已核实且仍适用的阶段证据；首次取证、事实变化、错误或明确门禁时回读 GitHub 和该阶段证据，用 `state.mjs set <n> waiting="<在等什么>" --agent main` 记下状态。
   按下方「接续已确认的交付事件」处理已核实的合入或关闭。
   reviewer 第 2 轮后仍不通过时，主会话自己决定：剩余问题在本 Issue 的 AC 内就再派 implementer 修；PR 过大时按第 6 步
   拆出子 Issue，本 PR 缩到已通过的部分。只有需要改 AC 或产品范围时才问用户。
   等 CI 或 PR-Agent 时，主会话与评审 Agent 复用同一份
   [PR 等待](../../../docs/agents/development-harness.md#共享-pr-等待)。从最新 main checkout 执行
   `node scripts/dev-agents/pr-wait.mjs <Issue> <PR> <完整 head> <ci|review> <run:ID:attempt|comment:ID>`。
   当前回合有空等一次事件时可加 `--listen`。已有监听、未到复查时间或当前回合可以推进独立动作时，使用共享结果并交回。
   按通知上匹配的完整 head、工作流、run 和 attempt 核对变化，再交回原评审 Agent 继续。必需检查与评审结果仍按工作流确认。
   当前主会话核实原生运行结果并完成对应处理后，执行同一入口加 `--handled <原生 conclusion>` 并回读确认结果。
   已核实的结果和处理动作随交回证据复用；纯等待共用信号和复查时间，不循环读取角色聊天、Issue 日志、PR 或 CI，也不混合命令取数。
   事件或延时接续只查看匹配增量，首次核实、真实变化、异常处置以及 §7.3、§9 的原生取证和独立评审仍按原规则执行。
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
   先复用已核实的事件、专用等待和去重。到点或收到补提醒后，已发生就标记 resolved，并推进独立事项。
   收到自然事件复查通知并核实等待未变时，用原卡点、原 Issue 和相同结论重报一次，省略 `--check-at`，记录已复核并保留原等待。
   没有具体新触发时等事件或 24 小时兜底复查。新证据可更新等待，用户指定的时间、明确的复查窗口和期限按实际安排处理。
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

---
name: deliver
description: 推进一个 Issue 或一张地图到合入、部署与验收，或只列出推进计划；`/deliver setup` 为本机启用巡检定时任务与 hooks；`/deliver daily` 执行每日现场验收。主会话收到 `/deliver #N`、「处理 #N」、`/deliver setup` 或 `/deliver daily` 时使用。
---

# 交付

主会话自己执行本流程，派出的 Agent 及其边界见 AGENTS.md「Codex Agents」，地图、决策票和交付票的含义见
[术语表](../../../GLOSSARY.md)。GitHub 上的 Issue 状态、原生依赖与在途 PR 是唯一事实源；
`node scripts/dev-agents/state.mjs` 只记负责关系、卡点和在等什么。认领规则见
[工作流 Spec §5.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

- **计划模式**：用户要求只列计划时（例如 `/deliver #N 只列计划`），只执行第 1、2 步并输出结果，全程只读 GitHub 与本地状态。
- **续跑**：compact 后或新会话从第 1 步重新执行，以 GitHub 当前状态为准。
- **设置**：`/deliver setup` 按 [SETUP.md](SETUP.md) 为本机启用巡检定时任务与 hooks，不执行下面的步骤。
- **Daily 验收**：`/deliver daily` 和 `/deliver daily setup` 按 [DAILY.md](DAILY.md) 执行，不执行下面的步骤。
- 现场 AC 不阻塞关闭和依赖：交付票的代码合入、非现场 AC 有证据后即关闭，未验的现场 AC 由 Daily 验收会话处理，本流程不等它们。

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
   - **卡住**：`state.mjs blocker list` 中有在等它的未解决卡点，或它的 PR 检查、部署运行仍在进行。本轮不派单；用户在本会话
     直接执行 `/deliver #N` 点名的 #N 仍按第 3 步接手。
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
   已授权但未进入本批的 Issue 也可接手，保留原有在途 PR 和等待条件，派工仍按第 2 步的分类、契约和标签限制。
   `ready-for-agent` 表示适合 Agent 协助，无自动派工含义；`ready-for-human` 只标记人工处理或验证。
3. 每个要接手的 Issue 在派出 Agent 之前认领，按以下顺序：
   1. 原负责会话是另一会话时先通知它。`state.mjs owner <n>` 指向它时直接
      `state.mjs notify <n> "<本会话 ID> 接手 #<n>，你停止推进它" --from <本会话 ID>`；本地没有记录而 §5.3 当前认领是另一会话时，
      先 `state.mjs own <n> --session <该会话>` 补上缓存（与巡检对账写入的相同），再通知。原负责会话就是本会话、已不存在，
      或 Issue 没有任何认领时跳过；
   2. §5.3 当前认领不是本会话时发交接评论：`Claimed-By-Session` 填本会话 ID，`Handoff-From` 填当前认领会话，没有认领时填 `none`；
   3. `state.mjs own <n> --session <本会话 ID>`；原负责会话已不在推进（第 2 步“他人在推进”不成立）或用户授权接手时加 `--force`。

完成条件：回读确认每个要接手的 Issue 的交接评论满足 §5.3 生效条件，`state.mjs owner` 指向本会话。

## 4. 推进

1. 按 AGENTS.md「Codex Agents」的表，为本批每个子 Issue 派出它所处阶段的下一个 Agent。
   sub-issue 全部关闭的下层地图：非现场 AC 已由子项证据覆盖时关闭它，仍有未勾选的现场 AC 时先加 `acceptance:pending`；
   还需要自身改动时从 implementer 开始。
2. Agent 交回后，用 `state.mjs set <n> waiting="<在等什么>" --agent main` 记下状态，回到第 2 步重新计算并派出下一批。
   reviewer 第 2 轮后仍不通过时，主会话自己决定：剩余问题在本 Issue 的 AC 内就再派 implementer 修；PR 过大时按第 6 步
   拆出子 Issue，本 PR 缩到已通过的部分。只有需要改 AC 或产品范围时才问用户。
   在等本会话负责的 PR 的必需检查时不必登记卡点，结束本轮即可：检查在本会话最后一次 hook 之后结束时，巡检把结果通知本会话。
   在等部署或其他运行结果时，按第 5 步登记卡点后结束本轮，不在 goal 回合里轮询；条件满足时巡检叫回本会话。
3. 第 2 步算不出 frontier 时：有待关闭地图或入口地图的子 Issue 全部关闭，进入第 7 步；入口是单个 Issue 且已关闭，
   汇报结果并结束；其余进入第 5 步。

完成条件：本批每个子 Issue 都已派出 Agent，或已记下在等什么。

## 5. 卡住

1. PR 合不进去交 reviewer，部署卡点交 releaser，它们按各自的定义登记和排查卡点。
2. 其他卡点登记时声明一个等待条件（[ADR-0062](../../../docs/adr/0062-blockers-declare-a-wait-condition.md)），巡检按它复查，
   满足时解除并叫回本会话；登记后结束本轮，不在回合里轮询 CI、部署或其他运行：

   ```bash
   node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait pr:<PR>        # 本仓库的 PR 合入、关闭或不再受阻
   node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait deployed:<目标>:<PR>  # PR 已部署到 production 或 p1–p5
   node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait issue:<Issue>  # Issue 关闭
   node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait blocker:<key>  # 另一个卡点解除
   node scripts/dev-agents/state.mjs blocker open <key> --agent main --issue <n> --wait event \
     --conclusion "<在等什么>" [--check-at <带时区的 ISO 时间>]                                              # 自然触发
   ```

   其他仓库的 PR 用 `event`。等部署的 Issue 登记 `deployed:`，不挂在 `deploy-<目标>` 上：后者只是发布 Agent 排查部署链的记录。自然触发到复查时间时巡检叫回本会话核对（规则见
   [开发 Harness](../../../docs/agents/development-harness.md#codex-hooks)）：已发生就 resolved，仍在等就带新的 `--check-at` 重新登记。
   说不出等待条件的不是卡点，由本会话继续处理。
3. 人工事项：只有 AGENTS.md「何时停下来问人」的四种原因可以等人，内容按
   [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md) 写给用户本人。外部方的依赖先登记为用户的决定
   （`--who user --reason scope`，请求写“是否保留对 <外部方> 的依赖”），用户保留后再登记外部方事项。满足 ADR-0064
   到期按推荐执行的三个条件时写明答复期限，到期按推荐执行；缺任一条件写 `--deadline none`。`--action` 写那句业务语言的请求
   （80 字以内，不以编号、哈希或运行 ID 为主）；推荐答案、不做会怎样、考虑过的绕过方式（以及为什么不能自己绕过）与是否可回退
   用下面的选项登记，编号、链接等细节写进该 Issue 的评论。可回退时答复期限缺省 24 小时，不可回退、身份动作和不可逆操作没有期限：

   ```bash
   node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> \
     --who user --action "<用户要做的一件事>" --reason irreversible|identity|scope \
     --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" \
     --reversible yes|no [--deadline <带时区的 ISO 时间>|none]
   node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> \
     --who "<外部方>" --action "<外部方要交付或回复什么>" --reason external \
     --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" \
     --reversible yes|no [--deadline <带时区的 ISO 时间>|none]
   ```

   用户可以在任意会话答复：收到答复的会话执行 `node scripts/dev-agents/state.mjs answer human-<n> "<答复原文>" --from user`，
   人工事项随之标为 resolved，等它的 Issue 的负责会话收到含答复原文的通知。负责会话（包括自己收到答复时）当轮把答复写进该 Issue
   正文的「已定 / 不做」一节。
   用户本人的事项有答复期限时，到期巡检叫回本会话（“已到答复期限，按推荐执行”），并在给用户的推送里写明已按推荐执行、回复可否决。
   本会话按推荐答案继续，执行 `node scripts/dev-agents/state.mjs answer human-<n> "按推荐默认执行：<推荐答案>" --from <本会话 ID>`
   记下，当轮写进该 Issue 正文的「已定 / 不做」一节并标明用户可以否决；用户否决时按否决回退。没有答复期限的事项（不可逆操作、
   身份动作和其他不可回退的决定）不按推荐执行，一直等用户答复：到复查时间只叫回本会话核对，登记 24 小时后再提醒用户一次。
   外部方事项沿用原有的提醒间隔，到答复期限也不按推荐执行。
   缺项或原因不符时登记被拒，这件事由本会话自己处理。巡检把登记的事项推送给用户，不需要本会话另行汇报；到复查时间
   （可用 `--check-at` 指定）叫回本会话核对。处理完后 `state.mjs blocker update human-<n> resolved --conclusion "<结果>"`。
   已关闭 Issue 上现场 AC 的人工步骤不登记，由 Daily 验收会话汇总给用户。
4. 需要其他会话做的事，用 `state.mjs notify <issue> <内容> --from <本会话 ID>` 交给该 Issue 的负责会话；内容写当前完整状态，
   规则见 AGENTS.md「Codex Agents」。
5. 仍有未关闭子项却没有 frontier 时，用 `state.mjs log <N> "卡点：<清单>" --agent main` 记下每个卡点和处理后从哪一步继续，
   然后结束本轮。卡点标为 resolved 后，巡检的 `--wake` 会把本会话叫回来。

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
3. 仍有未关闭的子 Issue 时回到第 2 步。

完成条件：本轮关闭的地图正文都写明了 not planned 子项及原因；入口地图已关闭或已作为交付票派出，或已回到第 2 步。

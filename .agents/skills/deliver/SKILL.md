---
name: deliver
description: 推进一个 Issue 或一张地图（带 sub-issue 的 Issue，标签 `wayfinder:map`）到合入、部署与验收，或只列出推进计划。主会话收到 `/deliver #N`、「处理 #N」「推进 #N」时使用。
---

# 交付

主会话自己执行本流程，按 AGENTS.md「Codex Agents」派出 `.codex/agents/` 的四个 Agent。
GitHub 上的 Issue 状态、原生依赖与在途 PR 是唯一事实源；`node scripts/dev-agents/state.mjs`
只记负责关系和在等什么。认领规则见[工作流 Spec §5.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)。

续跑（compact 后或新会话）从第 1 步重新执行，以 GitHub 当前状态为准。

## 1. 身份与入口

1. 本会话 ID：`printenv CODEX_THREAD_ID`。交接评论、`state.mjs own --session` 和 PR provenance 都用它。
2. 读 #N：`gh issue view N --json state,labels,milestone,body`，以及
   `gh api --paginate repos/AgoraIO-Extensions/agent-infra/issues/N/sub_issues`。
3. 有 sub-issue 就是**地图**；没有就是**单个 Issue**，把 #N 当作唯一子项进入第 2 步。
   地图缺 `wayfinder:map` 标签时补上（计划模式除外）。

完成条件：知道本会话 ID，入口是单个 Issue 还是地图。

## 2. 计算 frontier

1. 展开地图：逐层读取 sub-issue，子项本身有 sub-issue 时继续展开。地图本身不进 frontier。
2. 给每个子 Issue 分类，按下列顺序取第一个命中的结果：
   - **已关闭**：以 not planned 关闭的单独记下。
   - **等依赖**：`gh api repos/AgoraIO-Extensions/agent-infra/issues/<n>/dependencies/blocked_by` 中有未关闭项。
   - **决策票**：正文没有 `AC-N`。只报告，留给 wayfinder。
   - **他人在推进**：§5.3 计算出的当前认领会话不是本会话，并且有在途 PR（`gh pr list --search "<n> in:body" --state open`）
     或 `state.mjs owner <n>` 指向另一个会话。跳过并报告。
   - **frontier**：其余交付票。
3. 排序：milestone 在前（`M1 - …` 先于 `Post-M1 (deferred)`，无 milestone 的最后），同一 milestone 内按
   `priority:P0`、`P1`、`P2`。
4. 分批：按顺序逐个加入本批，修改范围与本批已有项不重叠才加入。修改范围取子 Issue Scope 列出的文件、目录和部署资源；
   已有 PR 时加上 `gh pr diff <PR> --name-only`。说不清修改范围的子 Issue 单独成批。

**计划模式**：用户要求只列计划（例如 `/deliver #N 只列计划`）时，输出每个子 Issue 的分类与原因、frontier 顺序和第一批，
到此结束。计划模式只读 GitHub 与本地状态。

完成条件：每个子 Issue 都有分类和原因；frontier 有顺序，第一批已确定。

## 3. 接手

1. 地图：第一次推进时认领地图本身，规则同下一条。正文有「Lane 分工」一节时，整节替换为一行
   `负责会话：<本会话 ID>`；编辑前重新读取正文，只替换这一节，改完回读。
2. 本批每个子 Issue 在派 implementer 之前认领：当前认领会话不是本会话时，按 §5.3 发交接评论
   （`Claimed-By-Session` 填本会话 ID，`Handoff-From` 填当前认领会话），然后
   `state.mjs own <n> --session <本会话 ID>`。
3. 用户点名的地图视为授权接手它的全部子项；第 2 步已排除他人在推进的子 Issue。

完成条件：回读确认本批每个子 Issue 的交接评论满足 §5.3 生效条件，`state.mjs owner` 指向本会话。

## 4. 推进

1. 本批每个子 Issue 按所处阶段派出下一个 Agent：
   正文有 AC、还没有 PR → implementer；PR 已开 → reviewer；已合入在等部署 → releaser；部署完成 → verifier。
2. 派单显式传 `agent_type`、`fork_turns: "none"`，消息只写 Issue 或 PR 链接和要执行的 skill。
3. Agent 交回后，用 `state.mjs set <n> waiting="<在等什么>" --agent main` 记下状态，回到第 2 步重新计算。
   等 CI 或部署时结束本轮，巡检通知会把会话叫回来。

完成条件：本批每个子 Issue 都已派出下一阶段的 Agent，或已登记在等什么。

## 5. 卡住

1. PR 合不进去：`state.mjs blocker open pr-<PR> --agent main --issue <n>`。返回已有人排查时只登记在等；
   由本会话排查时运行 `node scripts/dev-agents/pr-blockers.mjs <PR>`，以输出的实际原因为准处理，并用 `state.mjs blocker update` 写回结论。
   部署卡点交 releaser。
2. 转去推进 frontier 中的其他子 Issue。
3. frontier 为空、地图仍有未关闭子项时，向用户汇报一次：每个卡点、需要谁处理、处理后从哪一步继续。然后结束本轮。

完成条件：每个卡住的子 Issue 都有卡点记录或在等说明。

## 6. 新工作

- 缺口在地图 Scope 内：按 to-tickets 格式新建子 Issue（Problem、Scope、`AC-N`、Validation、Blocked by、provenance 与
  `agent:*` 标签），挂到地图，补原生依赖，回到第 2 步。
- 缺口超出地图 Scope：在地图下评论记录，问用户。

完成条件：缺口已成为子 Issue，或已记录并交给用户决定。

## 7. 关闭地图

1. 下层地图先关闭，规则相同。
2. 子 Issue 全部关闭后：地图正文有 `AC-N` 时派 verifier，用子 Issue 的证据逐条验收。
3. 地图没有 AC 或全部 AC 通过时关闭地图，评论列出以 not planned 关闭的子 Issue 及原因。

完成条件：地图已关闭，或评论列出了仍未满足的子项与 AC。

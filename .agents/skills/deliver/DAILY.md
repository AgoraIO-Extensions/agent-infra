# Daily 验收

**Daily 验收会话**每天执行 Field Acceptance，规则见
[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
它是主会话，按 [SKILL.md](SKILL.md) 的身份规则派 Agent，只处理带 `acceptance:pending` 的已关闭 Issue，不认领其他 Issue。

## 设置

`/deliver daily setup`：负责人在 Codex Desktop 新开一个专用对话执行，这个对话只用于 Daily 验收。

1. 本对话 ID：`printenv CODEX_THREAD_ID`。本对话不能调用 `automation_update` 时停下，请用户在 Codex Desktop 新开对话再执行。
2. 用 `automation_update` 查看是否已有名为 `agent-infra Daily 验收` 的任务；有则 `mode: "update"` 沿用原 id，否则 `mode: "create"`。
   写入 `kind: "heartbeat"`、`destination: "thread"`、`targetThreadId` 为本对话 ID、`status: "ACTIVE"`，在北京时间 10:00–22:00
   每个整点运行（`rrule: "FREQ=HOURLY;BYHOUR=10,11,12,13,14,15,16,17,18,19,20,21,22;BYMINUTE=0;BYSECOND=0"`），prompt 为 `执行 /deliver daily`。
3. 回读任务：状态 ACTIVE、目标为本对话，下次运行时间是北京时间 10:00–22:00 之间的下一个整点。
4. 告诉用户：不要归档这个对话，归档会删除挂在它上面的定时任务。

完成条件：回读一致，向用户汇报下次运行时间。

## 每次唤醒

`/deliver daily`：每小时被叫醒一次，每次执行一次验收轮，并按第 6 步汇总。旧生产冻结期间不发版，也不在旧生产上验收（[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)）。

## 验收轮

1. **待验 AC**：读取全部分页结果
   `gh api --paginate 'repos/{owner}/{repo}/issues?state=closed&labels=acceptance%3Apending&per_page=100' --jq '.[] | select(.pull_request == null) | {number, title, body, closed_at}'`。
   每个 Issue 的待验 AC 是标为 `（现场）`、未勾选、也没有标「失败，转 #」的 AC。
2. **分组**：按 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)读 p1 的实际运行版本，
   把每条待验 AC 分到下列一组。「所需提交」是该 Issue 及其全部 sub-issue 的交付 PR 合入提交；都没有交付 PR 时，以 AC 写明的
   版本为准，没写的不受版本限制。
   - **p1**：AC 可在预览验证，且 p1 版本已包含所需提交；
   - **未部署**：AC 可在预览验证，但 p1 尚未包含所需提交；
   - **未就绪**：AC 只能在生产验证。旧生产冻结期间不验，到期由 `acceptance-expiry.yml` 移除标签。
3. **p1 部署**：未部署组有 AC、且 p1 无进行中或排队的写入时，派 releaser 按 release 第 4 步部署 p1，
   派单写在等的 Issue。
   p1 仍缺所需提交时，之后每次唤醒照此再派；部署完成后的唤醒中验证这些 AC。
4. **验证**：按 Issue 为 p1 组派 verifier，派单写 Issue 链接、本轮要验的 AC 编号和环境 p1，按 acceptance skill 验证。
5. **失败**：verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作)的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 确定优先级；原 Issue 有所属地图时挂到同一地图。然后把原 Issue 的该 AC 标为「失败，转 #新 Issue」，原 Issue 不重开。
   原 Issue 不再有待验 AC 时，移除 `acceptance:pending`。verifier 报告未就绪的 AC 不算失败，下一次验收轮再验。
6. **汇总**按[通知用户本人](../../../docs/agents/development-harness.md#通知用户本人)发送一条消息。列出
   本轮通过、失败（附新 Issue）、未部署和未就绪的数量，
   以及每个需要用户参与的步骤：做什么、在哪做、截止时间。这些步骤不登记为卡点。另列出尚未答复的人工事项
   （`state.mjs blocker list` 中未解决的 `human-*`）：请求、推荐答案、已等多久与 key，写法按
   [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)，并写明答复方式：用户在任意会话说出答复，
   由该会话执行 `node scripts/dev-agents/state.mjs answer <key> "<答复原文>" --from user`。
   再列出工作目录已不存在的负责会话：读状态目录下的 `patrol/last.json`（最近一次巡检结果），对 `findings` 中 key 以 `workdir-`
   开头的每条写明会话（`sessions`）、目录（`state`）和它负责的 Issue（`text` 中「本会话负责」之后列出的 Issue）；没有这类发现时不列。
   这些条目也不登记为卡点。

完成条件为每条待验 AC 都有通过、失败转出、未部署、未就绪或等用户之一的结果。记录本轮汇总的发送结果，未发送时保留待办并在当前对话说明。

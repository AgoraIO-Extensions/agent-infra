# Daily 验收

**Daily 验收会话**每天按生产状态发版并执行 Field Acceptance，规则见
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

`/deliver daily`：每小时被叫醒一次，每次都按当前状态判断。发版可以重复派单，由发布 Agent 按 release skill 续做。

1. **读状态**：
   - 生产队列与版本按 [release 第 1 步](../release/SKILL.md#1-读目标状态)核对完整队列、`status`、`deployed`、
     `findings` 及实际写入 attempt。记录已部署版本或回读缺项，并确定最后一次可确认的版本变更是部署还是回滚。
   - 当日候选：本对话当天第一次读状态时，取最近一次成功的定时 Daily Gate 的受测提交，即
     `gh run list --workflow daily-gate.yml --branch main --event schedule --status success --limit 1 --json displayTitle` 标题末尾的提交，
     并在回复里写明。当天之后的唤醒沿用它，即使又有 Daily Gate 通过，第二天再重新选。
2. **发版**：生产忙时结束本次。否则按顺序取第一个符合的情况：
   - 固定历史仍为 `chain-failed` 且队列给出 `baselineConfirmation` 时，核对本次用户是否明确委托执行 #5758 的生产基线确认，
     委托须涵盖当日冻结提交。缺少这份明确委托时报告原失败和待核证据，进入第 3 步。普通 Daily、旧修正和 #5758 的设计或软件
     交付均不带现场委托。已获明确委托且生产未暂停、冻结提交与当前采用已核实后，派现有 releaser，
     派单写「Daily 生产发版 <冻结提交>，仅本次 #5758 生产基线确认」，按
     [release 固定历史确认](../release/SKILL.md#5758-生产基线确认) 核对同次修正、两次 Verify、来源和原审批。
   - `chain-failed` 已记录 [release 第 3 步](../release/SKILL.md#3-排查部署链失败)的同一失败 attempt 输入修正，且
     完整队列给出 `failure.beforeApply` 或 `failure.applyReconciled` 时，继续下面的回滚、版本和阶段核对。其余 `chain-failed` 派
     「Daily 排查生产部署链」，同一失败 attempt 只派一次。本次发版记为失败，进入第 3 步。
   - 最后一次确认的版本变更为 `rollback` 时暂停发版，直至核实后续成功的 `deploy`（例如紧急修复）。在汇总里写明，进入第 3 步。
   - 版本或写入顺序待核实则先按 release 第 1 步回读生产，记录未就绪。发版与生产验收等待证据，继续核对 p1。
   - 按 [release 核对生产写入阶段](../release/SKILL.md#核对生产写入阶段)用当日冻结提交和当前生产 Verify 回执取结果。
     缺证据时由 releaser 补读，已有 Verify 运行时等待。未就绪时记录原因，继续核对 p1。
   - `investigate` 仍按上面的失败 attempt 去重。本次先记录结果，进入第 3 步。
   - `recheck-input` 时派「Daily 生产发版 <当日候选>」，请 releaser 按原失败结论复核该候选输入。同一候选已有复核在途时等待，
     原失败 attempt 的排查沿用既有结论。
   - `continue` 或 `publication` 已给出兼容版本时，继续该版本和 App，跨日也沿用。派单写「Daily 生产发版 <已采用的兼容 App 提交>」。
     另起启用部署后，以实际 Verify 确认启用。18:00 前等待部署，18:00 后在已核实的当前版本上继续验收轮。
   - `complete` 表示发版已完成，进入第 3 步。
   - 当日候选 tag 的发布运行已失败，或对应的同步运行只有失败、没有成功也没有仍在运行的（按
     [release「核对生产镜像同步」](../release/SKILL.md#核对生产镜像同步)读取；发布刚成功、还没有同步运行时算作仍在进行）：派 releaser，派单写「Daily 生产发版 <当日候选>」，由它找到失败运行并排查，同一个
     失败运行只派一次。本次发版记为失败，进入第 3 步。
   - 其余情况：派 releaser，派单写「Daily 生产发版 <当日候选>」。北京时间 18:00 之前结束本次，等发版结束；18:00 之后进入第 3 步，
     在当前版本上验收。
3. **验收**：今天还没在当前生产版本上做过验收轮时执行验收轮；做过时只执行验收轮中只能在预览验证的 AC 的部分。汇总写明发版结果。

## 验收轮

1. **冒烟**按 [release 第 1 步](../release/SKILL.md#1-读目标状态)核对完整生产队列。
   没有排队或进行中的生产写入且生产就绪时，派 verifier 执行一次「生产 accept 冒烟」。
   否则本轮跳过冒烟，汇总写明原因。
2. **待验 AC**：读取全部分页结果
   `gh api --paginate 'repos/{owner}/{repo}/issues?state=closed&labels=acceptance%3Apending&per_page=100' --jq '.[] | select(.pull_request == null) | {number, title, body, closed_at}'`。
   每个 Issue 的待验 AC 是标为 `（现场）`、未勾选、也没有标「失败，转 #」的 AC。
3. **分组**：按 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)读生产和 p1 的实际运行版本，
   把每条待验 AC 分到下列一组。「所需提交」是该 Issue 及其全部 sub-issue 的交付 PR 合入提交；都没有交付 PR 时，以 AC 写明的
   版本为准，没写的不受版本限制。
   - **生产**：AC 可在生产验证，且生产版本已包含所需提交；
   - **p1**：AC 只能在预览验证，且 p1 版本已包含所需提交；
   - **未部署**：所需提交尚未部署到 AC 要求的环境。
4. **p1 部署**：未部署组有只在预览验证的 AC、且 p1 无进行中或排队的写入时，派 releaser 按 release 第 4 步部署 p1，
   派单写在等的 Issue。
   p1 仍缺所需提交时，之后每次唤醒照此再派；部署完成后的唤醒中验证这些 AC。
5. **验证**：按 Issue 为生产组和 p1 组派 verifier，派单写 Issue 链接，以及本轮要验的 AC 编号和各自的环境，按 acceptance skill 验证。
   生产组逐个派发，上一个交回后再派下一个。
6. **失败**：verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作)的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 确定优先级；原 Issue 有所属地图时挂到同一地图。然后把原 Issue 的该 AC 标为「失败，转 #新 Issue」，原 Issue 不重开。
   原 Issue 不再有待验 AC 时，移除 `acceptance:pending`。verifier 报告未就绪的 AC 不算失败，下一次验收轮再验。
7. **汇总**按[通知用户本人](../../../docs/agents/development-harness.md#通知用户本人)发送一条消息。列出当天的发版结果（版本与运行编号，或失败原因）、冒烟结果，
   本轮通过、失败（附新 Issue）、未部署和未就绪的数量，
   以及每个需要用户参与的步骤：做什么、在哪做、截止时间。这些步骤不登记为卡点。另列出尚未答复的人工事项
   （`state.mjs blocker list` 中未解决的 `human-*`）：请求、推荐答案、已等多久与 key，写法按
   [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)，并写明答复方式：用户在任意会话说出答复，
   由该会话执行 `node scripts/dev-agents/state.mjs answer <key> "<答复原文>" --from user`。
   再列出工作目录已不存在的负责会话：读状态目录下的 `patrol/last.json`（最近一次巡检结果），对 `findings` 中 key 以 `workdir-`
   开头的每条写明会话（`sessions`）、目录（`state`）和它负责的 Issue（`text` 中「本会话负责」之后列出的 Issue）；没有这类发现时不列。
   这些条目也不登记为卡点。

完成条件为每条待验 AC 都有通过、失败转出、未部署、未就绪或等用户之一的结果。记录本轮汇总的发送结果，未发送时保留待办并在当前对话说明。

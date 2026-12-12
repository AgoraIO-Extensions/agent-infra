# Daily 验收

**Daily 验收会话**每天先把最近一次通过 Daily Gate 的提交发到生产，再执行一轮 Field Acceptance，规则见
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
   - 生产是否忙：按[验收轮第 1 步](#验收轮)的命令核对，任一生产写入（deploy、rollback、accept，以及 `maintain-agent-volumes.yml` 的 agent-volume-apply）进行中或排队即为忙。
   - 部署链：`node deploy/release/queue-status.mjs --target production` 的状态是否为 `chain-failed`。
   - 生产版本：逐页读取全部生产运行（不带 `status` 筛选，带筛选的查询最多返回 1000 条），取最近一次成功的 `deploy` 或 `rollback`：
     `gh api --paginate 'repos/{owner}/{repo}/actions/workflows/deploy-production.yml/runs?per_page=100' --jq '.workflow_runs[] | select(.conclusion == "success" and (.display_title | test("\\| (deploy|rollback)$"))) | {id, run_attempt, display_title}'`
     输出的第一条。读取失败或找不到时按 `rollback` 处理，不发版。
     它是 `deploy` 时读该运行的回执：`gh run download <运行编号> -n deploy-apply-receipt-<attempt> -D <临时目录>`，取
     `deploy-receipt.json` 的 `sourceSha`（`passed` 不能为 `false`）。它是 `rollback`，或回执读不到时，改用
     [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)的 `status` 运行读到的版本。
   - 当日候选：本对话当天第一次读状态时，取最近一次成功的定时 Daily Gate 的受测提交，即
     `gh run list --workflow daily-gate.yml --branch main --event schedule --status success --limit 1 --json displayTitle` 标题末尾的提交，
     并在回复里写明。当天之后的唤醒沿用它，即使又有 Daily Gate 通过，第二天再重新选。
2. **发版**：生产忙时结束本次。否则按顺序取第一个符合的情况：
   - `chain-failed`：派 releaser，派单写「Daily 排查生产部署链」，同一个失败运行只派一次。本次发版记为失败，进入第 3 步。
   - 最近一次成功的版本变更是 `rollback`：不发版，等出现新的成功 `deploy`（例如紧急修复）。在汇总里写明，进入第 3 步。
   - 生产版本包含当日候选（`git merge-base --is-ancestor <当日候选> <生产源提交>` 成立）：发版已完成，进入第 3 步。
   - 当日候选 tag 的发布运行已失败，或对应的同步运行只有失败、没有成功也没有仍在运行的（按
     [release skill 第 4 步](../release/SKILL.md#4-部署)读取；发布刚成功、还没有同步运行时算作仍在进行）：派 releaser，派单写「Daily 生产发版 <当日候选>」，由它找到失败运行并排查，同一个
     失败运行只派一次。本次发版记为失败，进入第 3 步。
   - 其余情况：派 releaser，派单写「Daily 生产发版 <当日候选>」。北京时间 18:00 之前结束本次，等发版结束；18:00 之后进入第 3 步，
     在当前版本上验收。
3. **验收**：今天还没在当前生产版本上做过验收轮时执行验收轮；做过时只执行验收轮中只能在预览验证的 AC 的部分。汇总写明发版结果。

## 验收轮

1. **冒烟**：对 `queued`、`in_progress`、`waiting`、`pending`、`requested` 逐个运行
   `gh run list --workflow deploy-production.yml --status <状态> --json displayTitle -q '[.[] | select(.displayTitle | test("\\| (deploy|rollback|accept)$"))] | length'` 和
   `gh run list --workflow maintain-agent-volumes.yml --status <状态> --json displayTitle -q '[.[] | select(.displayTitle | test("\\| agent-volume-apply$"))] | length'`。
   全部为 0 时，派 verifier 执行一次生产 `accept` 冒烟（派单写明「生产 accept 冒烟」）；否则本轮跳过冒烟，避免替换排队中的写入，
   并在汇总里写明。
2. **待验 AC**：读取全部分页结果
   `gh api --paginate 'repos/{owner}/{repo}/issues?state=closed&labels=acceptance%3Apending&per_page=100' --jq '.[] | select(.pull_request == null) | {number, title, body, closed_at}'`。
   每个 Issue 的待验 AC 是标为 `（现场）`、未勾选、也没有标「失败，转 #」的 AC。
3. **分组**：按 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)读生产和 p1 的实际运行版本，
   把每条待验 AC 分到下列一组。「所需提交」是该 Issue 及其全部 sub-issue 的交付 PR 合入提交；都没有交付 PR 时，以 AC 写明的
   版本为准，没写的不受版本限制。
   - **生产**：AC 可在生产验证，且生产版本已包含所需提交；
   - **p1**：AC 只能在预览验证，且 p1 版本已包含所需提交；
   - **未部署**：所需提交尚未部署到 AC 要求的环境。
4. **p1 部署**：未部署组里有只能在预览验证的 AC、且 p1 没有进行中或排队的部署时，派 releaser 把 main 部署到 p1，派单写在等的 Issue。
   p1 仍缺所需提交时，之后每次唤醒照此再派；部署完成后的唤醒中验证这些 AC。
5. **验证**：按 Issue 为生产组和 p1 组派 verifier，派单写 Issue 链接，以及本轮要验的 AC 编号和各自的环境，按 acceptance skill 验证。
   生产组逐个派发，上一个交回后再派下一个。
6. **失败**：verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作)的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 确定优先级；原 Issue 有所属地图时挂到同一地图。然后把原 Issue 的该 AC 标为「失败，转 #新 Issue」，原 Issue 不重开。
   原 Issue 不再有待验 AC 时，移除 `acceptance:pending`。verifier 报告未就绪的 AC 不算失败，下一次验收轮再验。
7. **汇总**：用用户级共享信息里给人的发送命令发一条消息，列出当天的发版结果（版本与运行编号，或失败原因）、冒烟结果，
   本轮通过、失败（附新 Issue）、未部署和未就绪的数量，
   以及每个需要用户参与的步骤：做什么、在哪做、截止时间。这些步骤不登记为卡点。另列出尚未答复的人工事项
   （`state.mjs blocker list` 中未解决的 `human-*`）：请求、推荐答案、已等多久与 key，写法按
   [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)，并写明答复方式：用户在任意会话说出答复，
   由该会话执行 `node scripts/dev-agents/state.mjs answer <key> "<答复原文>" --from user`。
   再列出工作目录已不存在的负责会话：读状态目录下的 `patrol/last.json`（最近一次巡检结果），对 `findings` 中 key 以 `workdir-`
   开头的每条写明会话（`sessions`）、目录（`state`）和它负责的 Issue（`text` 中「本会话负责」之后列出的 Issue）；没有这类发现时不列。
   这些条目也不登记为卡点。

完成条件：每条待验 AC 都有通过、失败转出、未部署、未就绪或等用户之一的结果，用户已收到本轮汇总。

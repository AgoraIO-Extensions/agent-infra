# Daily 验收

**Daily 验收会话**每天对已部署版本执行一轮 Field Acceptance，规则见
[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
它是主会话，按 [SKILL.md](SKILL.md) 的身份规则派 Agent，只处理带 `acceptance:pending` 的已关闭 Issue，不认领其他 Issue。

## 设置

`/deliver daily setup`：负责人在 Codex Desktop 新开一个专用对话执行，这个对话只用于 Daily 验收。

1. 本对话 ID：`printenv CODEX_THREAD_ID`。本对话不能调用 `automation_update` 时停下，请用户在 Codex Desktop 新开对话再执行。
2. 用 `automation_update` 查看是否已有名为 `agent-infra Daily 验收` 的任务；有则 `mode: "update"` 沿用原 id，否则 `mode: "create"`。
   写入 `kind: "heartbeat"`、`destination: "thread"`、`targetThreadId` 为本对话 ID、`status: "ACTIVE"`，每天北京时间 10:00 运行一次，
   prompt 为 `执行 /deliver daily`。
3. 回读任务：状态 ACTIVE、目标为本对话，下次运行时间是北京时间 10:00。

完成条件：回读一致，向用户汇报下次运行时间。

## 每日一轮

`/deliver daily`：

1. 列出待验项：`gh issue list --state closed --label acceptance:pending --limit 200 --json number,title,body,closedAt`。
   没有待验项时汇报一句并结束。
2. 读实际运行版本：按 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)读生产和 p1。
   逐项找出交付 PR 的合入提交，分成「生产已包含」「只能在 p1 验且 p1 已包含」「尚未部署」三组。
3. p1 组里有 Issue 而 p1 不包含所需提交：派 releaser 把 main 部署到 p1，记下运行编号，本轮按已包含的部分继续。
4. 先派 verifier 在生产执行一次 `accept` 冒烟，再为前两组的每个 Issue 派 verifier，按 acceptance skill 验证。
5. verifier 报告失败时：按 [SKILL.md 第 6 步](SKILL.md#6-新工作)的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   优先级按影响确定，涉及跨用户、跨 Agent 或跨 Connection 隔离时为 `priority:P0`；原 Issue 有所属地图时挂到同一地图。
   然后把原 Issue 的该 AC 标为「失败，转 #新 Issue」，原 Issue 不重开。
6. 汇总给用户：用用户级共享信息里给人的发送命令发一条消息，列出本轮通过、失败（附新 Issue）、尚未部署的数量，
   以及每个需要用户参与的步骤：做什么、在哪做、截止时间。这些步骤不登记为卡点。

完成条件：每个待验项都有通过、失败转出、等部署或等用户之一的结果，用户已收到本轮汇总。

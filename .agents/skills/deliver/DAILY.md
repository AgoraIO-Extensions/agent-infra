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

1. **冒烟**：对 `queued`、`in_progress`、`waiting`、`pending`、`requested` 逐个运行
   `gh run list --workflow deploy-production.yml --status <状态> --json displayTitle -q '[.[] | select(.displayTitle | test("\\| (deploy|rollback|accept|retirement-apply)$"))] | length'`。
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
4. **p1 部署**：未部署组里有只能在预览验证的 AC 时，派 releaser 把 main 部署到 p1。这些 AC 在部署完成后的下一轮验证。
5. **验证**：按 Issue 为生产组和 p1 组派 verifier，派单写 Issue 链接，以及本轮要验的 AC 编号和各自的环境，按 acceptance skill 验证。
   生产组逐个派发，上一个交回后再派下一个。verifier 报告某个生产写入运行被 `accept` 替换时，派 releaser 按原输入重新提交该写入。
6. **失败**：verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作)的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 确定优先级；原 Issue 有所属地图时挂到同一地图。然后把原 Issue 的该 AC 标为「失败，转 #新 Issue」，原 Issue 不重开。
   原 Issue 不再有待验 AC 时，移除 `acceptance:pending`。verifier 报告未就绪的 AC 不算失败，下一轮再验。
7. **汇总**：用用户级共享信息里给人的发送命令发一条消息，列出冒烟结果，本轮通过、失败（附新 Issue）、未部署和未就绪的数量，
   以及每个需要用户参与的步骤：做什么、在哪做、截止时间。这些步骤不登记为卡点。

完成条件：每条待验 AC 都有通过、失败转出、未部署、未就绪或等用户之一的结果，用户已收到本轮汇总。

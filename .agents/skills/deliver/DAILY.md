# Daily 验收

旧 Daily 验收定时任务已按[工作流 §6](../../../docs/architecture/SPEC-ai-native-development-workflow.md#6-本地实现与验证)停用。
下文保留旧设置供核对，不恢复定时任务。部署后的验收分工与仍适用的汇总规则见
[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。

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

`/deliver daily`：每小时被叫醒一次，每次执行一次下方的验收轮。旧生产冻结期间不发版，也不在旧生产上冒烟或验收（[工作流 Spec §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)）：
选择输入的 `environments.production` 写 `state:"paused"`，运行身份取冻结基线（`deploy/release/production-baseline-history.ts`
的 `revision`、`version` 与 `sourceSha`），每条生产 AC 的 `evidence` 附一条引用该冻结说明的证据。只能在生产验证的 AC 由
`acceptance-expiry.yml` 在 Issue 关闭 7 天后移除标签。

## 验收轮

1. **读完整待验清单**：读取全部分页结果。
   `gh api --paginate 'repos/{owner}/{repo}/issues?state=closed&labels=acceptance%3Apending&per_page=100' --jq '.[] | select(.pull_request == null) | {number, body}'`。
   每次都纳入标为 `（现场）`、未勾选且未标「失败，转 #」的全部 AC。读每个 Issue 全部子项的原生分页和交付 PR 合入提交。
   各 AC 按原要求归属生产或 p1。提交与版本核对沿用 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)。
2. **核对选择输入**：先读 p1 的完整队列、部署回执、最近有效的 status／Verify、
   Helm revision 与原来源，沿用回执中的已采用版本和实际安装。采用证据存在漂移、历史重叠或读取不全时先按 release 规则补核，
   仍无可靠证据则把受影响环境标为 `unknown`。复查原结果或在途记录指向的前置、阻塞、证据及到期。
   用 GitHub 或原系统的只读回读、现有回执和事项目标核对。无证据时保留未知。此步在派 verifier 前完成。
3. **运行选择入口**，输入和输出见 [选择与接续](#选择与接续)。仅对本次命令新返回的 `dispatch` 派 verifier。
   p1 所需提交确实未部署时，仍按原队列及受理核对和 [release 第 4 步](../release/SKILL.md#4-部署) 处理，
   写明在等的 Issue。环境不明、暂停、在途或已满足时按原状态继续。
4. **派单和回填**：逐条用返回的 Issue、AC 编号、环境和预留编号派单。生产一次只派一个 Issue。
   已受理、暂停、受理未知、以及证据回填，按下文记录。生产来源不明且可能属于生产的未结请求也占用生产派单顺序。一个生产 Issue 已回填后，队列和证据仍有效时可用同一时段输入再次选择，
   继续下一项。发生版本或队列变化、清单变更或证据到期时先重读输入。
5. **签收与失败**：按 [验收第 4 步](../acceptance/SKILL.md#4-记录结果) 处理本次新取证的 AC。
   verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作) 的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 定优先级，原 Issue 有所属地图时挂到同一地图。原 AC 标为「失败，转 #新 Issue」。原 Issue 不重开。
   Issue 无待验 AC 时移除 `acceptance:pending`。环境或依赖未就绪不计失败。
6. **汇总**留在 Daily 会话及当时段的 `summary.md`。列出新验证结果、沿用及其来源、未部署、未就绪、未知和在途。
   等用户的步骤写明做什么、在哪做和期限。仅按[通知用户本人](../../../docs/agents/development-harness.md#通知用户本人)
   的既有边界提醒新出现且必须本人处理的事项，已关闭 Issue 的人工步骤不登记为卡点。会话汇总继续列出
   `state.mjs blocker list` 中未答复的 `human-*`（请求、建议、已等多久、key 和答复方式），以及
   最近一次巡检 `patrol/last.json` 中工作目录已不存在的负责会话、目录和负责的 Issue。

本时段完成后保留所有未就绪、在途、暂停和未知项，按它们各自的来源和条件下次接续。

### 选择与接续

在最新 main checkout 运行，使用原状态目录、当天 `daily/orca/YYYY-MM-DD.json`、现有时段证据目录及其
`summary.md` 和 `all-results.json`。以北京时间当日首次符合条件的清单做全量核对，之后按 Issue、AC 和环境选择变化项。
日期与时段由 `observedAt`（带时区，换算为北京小时）核对；时段目录用原日记录指向的目录，保留其现有命名。
换日后生产和 p1 各自重新完整核对；未完成请求继续受原预留保护。

```bash
node scripts/dev-agents/daily-acceptance.mjs select 2026-01-02-10 "$snapshot_file"
node scripts/dev-agents/daily-acceptance.mjs record "$reservation_id" "$receipt_file"
node scripts/dev-agents/daily-acceptance.mjs reconcile 2026-01-02 "$legacy_proof_file"
```

快照 JSON 写入当前时段脱敏证据目录，字段如下。下表中的版本、队列和证据取本轮已核实的值。

| 字段 | 内容 |
| --- | --- |
| `observedAt`、`evidenceDir` | 本轮证据核对时间与该时段目录。目录相对状态根为 `daily/orca/YYYY-MM-DD-HH-<时段会话标识>`，也可用其绝对路径。 |
| `complete` | 只有待验 Issue、AC、子项和交付 PR 分页完整时才用 `true`，包括已确认的空清单。任一清单读取失败保留已知项并写 `false`。 |
| `environments.production`、`environments.p1` | `state` 为 `ready`、`not-ready`、`paused` 或 `unknown`，已核实的运行身份写完整 `sourceSha`、正整数或十进制字符串 `revision`，以及脱敏 `source`（稳定的原回执来源及实际安装标识）。生产必须写具名 `version`。p1 有具名版本时写实际值，没有时写 `null`，用完整 `sourceSha` 标识版本。 |
| `items[]` | 每条写整数 `issue`、整数 `ac`、`environment`、不含勾选及签收附注的原 AC 要求 `requirement`。写全 `commits`，元素为 `{repository, sha}`。无交付时用空数组，明确的版本要求仍保留在 `requirement`。 |
| `items[].state` | `ready`、`not-deployed`、`not-ready`、`waiting-user`、`paused` 或 `unknown`。部署不包含提交时保留祖先关系或回执依据，阻塞须写当前证据。 |
| `items[].evidence[]` | 每条相关前置、阻塞、暂停及可复查证据用 `{id, value, reference, expiresAt?}`。用稳定的事实标识、结论、原来源和实际到期，环境级阻塞也附到受影响的 AC。经回读确认无相关前置时用空数组。 |

例如 p1 的合成实际运行身份是
`{state:"ready", sourceSha:"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", revision:17, version:null, source:"fixture-installation"}`。
生产回读用同样的 revision 格式，并提供实际版本号。

无关队列项、采集时间、会话标识及数组排序不写入单项证据。对未就绪项，每轮从原来源复查阻塞事实，用原引用或明确变化的新引用。
读取失败、过期证据未补齐或无法确认原副作用时写 `unknown`，保留前次原件。临时路径和会话标识只用于定位记录。

入口在原日记录预留本次返回的 `dispatch`，并把同一预留留在原时段证据中。这份返回仅消费一次。派单成功后用 `record` 交
`{state:"accepted", reference:"原派单受理证据"}`。暂停或受理未知时分别用 `paused` 或 `unknown` 和原引用。
若中断、丢失返回、进程报错、重复会话接续或不确定是否受理，先按 `holds` 查原预留、受理对象、工作流运行和实际副作用。
没有核实之前继续保留原请求。仅在权威读回证明原请求从未启动且无未核实副作用时可提交
`{state:"not-started", reference:"未启动的权威证据"}`，随后重新选择。时间流逝、换人或换日不能用作证明。

收到同一派单的完整结果后，用 `record` 交 `{state:"completed", reference, results}`。
`results` 对每个预留 AC 写 `ac`、实际 `sourceSha`、`revision`、`version`、`source`、`evidenceSource`、`result`
（`pass`、`fail`、`not-deployed`、`not-ready` 或 `waiting-user`）及已知 `validUntil`。p1 原回执无具名版本时，回填可保留 `version:null`。
证据缺项、版本不符、证据在预留前已经到期，或先前业务副作用尚未核实时保留原请求，核实实际结果后才能标为完成。
原验收 Agent 明确证实所选版本变更且未做验收时，按未启动证据续做。仅由回执重建的索引采用最近一次原时段取证。
同一时段重新读取到版本或验收条件变化时，在途行仍保留原请求编号和原运行身份。先对账原请求，再按当前版本和条件选择。
旧时段回填保留原件和来源。较新预留恢复后，早于其原观测时间的快照不能派单或更新当前清单。
日记录缺失、日记录与时段回执有冲突，或者原时段逐项结果缺失或与预留不符时，核对原派单、验收回执及副作用后，
用对应编号执行 `record`，在同一份原始回执输入中加 `"reconcile":true`。
对账确认完成时须提交原预留的全部逐项结果，入口把无法直接回填的证据附在原请求上并单独存档。
仅剩部分时段行或多份预留存在歧义时，从原派单回读完整预留对象，在回执输入中附原 `reservation`。
`holds` 中的 `slotResults` 指向原时段的 `evidenceDir`。其中有请求编号时按该编号对账。`all-results.json` 缺失而原时段汇总仍有完整预留范围时，
用已核实的原 `reservation` 和实际回执执行 `record`，附 `"reconcile":true`。文件残损或格式错误时保留原件，从原派单、时段备份或已核对的回执恢复原结构后再回填。
旧汇总仅余在途计数且无法确定对应请求时，入口返回 `incomplete`。先核实并恢复该时段的原记录，禁止以清空文件、删除汇总区或其他请求的终态解除待核。
原时段逐项行明确已派出但缺少编号时，按该 AC 保留待核。从原派单或时段原件恢复编号及预留范围，然后核对实际回执。
汇总生成区的边界残损时保留可读的原预留，范围不全时保留未知。
边界残损的旧式计数须与原生标题及至少一侧标记一起核对。写回前从核实的原时段证据恢复生成区边界。
同一时段的多个原预留分别回填。同一时段有完整副本时，核对其结构化回执与汇总中的原引用。副本变动后重新核对。
对账核对原日记录及其副本、所有时段预留和残存逐项行的编号、范围及预留时间。原日记录丢失时，选作恢复来源的跨日副本也参加核对。只有证明覆盖该编号全部已知副本和逐项范围时才更新预留。发现更宽或不一致的记录时保留待核，先从原受理
和原验收记录复查完整范围。副本变更后重新核实。只有原受理证据明确证明该编号从未启动时，才可解除残存预留。

旧在途对象保留原字段。对 `holds` 中来自 `activeVerifications`、`unconfirmedRequestsToday` 或
`priorUnconfirmedRequestsToday` 的旧项，先核对原请求和副作用。完成对账之后用 `reconcile` 交
`{field, key, token, state, reference}`，其中前三项从该条 hold 逐字复制，`state` 为有终态证据的 `completed`
或有未启动证据的 `not-started`。生产 accept 的原受理未知防护继续对生产生效，p1 单独按自身证据判断。
入口读取或写入报错时按原日记录和时段文件核对。旧对账只约束当时核实的请求；同一位置出现变化后重新对账。
快照不全时入口返回 `incomplete`，保留已知及新发现的未知待办，直至取得完整清单。
入口按日记录核对原时段的结论、部署身份和证据来源。新请求待核期间保留原结论，但暂停沿用。旧格式、缺失或变动的原证据需要重新核对。沿用项在逐项结果中有 `reusedFrom`、原 `evidenceSource`、
`verifiedThisWake:false` 和 `verificationDispatched:false`，汇总单列。移除项从当前清单及本时段统计移出，保留历史时段供对账。

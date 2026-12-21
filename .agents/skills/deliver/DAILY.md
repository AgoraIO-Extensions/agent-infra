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
3. **验收**：进入本步的每个时段都执行下方的选择入口，再按输出派现场验收。汇总写明发版结果。

## 验收轮

1. **冒烟**沿用日记录的 `productionSmokeToday` 和受理未知请求。每天在同一已核实生产版本上做一次「生产 accept 冒烟」。
   派单和实际运行前均按 [release 第 1 步](../release/SKILL.md#1-读目标状态) 核对完整生产队列。
   有排队或进行中的写入、队列不全、生产未就绪或前次受理未知时，保留原因与待核项。
   已确认被取代且尚未启动的请求，由原请求方按 Release Queue 回读取消原因后续做。
2. **读完整待验清单**：读取全部分页结果。
   `gh api --paginate 'repos/{owner}/{repo}/issues?state=closed&labels=acceptance%3Apending&per_page=100' --jq '.[] | select(.pull_request == null) | {number, body}'`。
   每次都纳入标为 `（现场）`、未勾选且未标「失败，转 #」的全部 AC。读每个 Issue 全部子项的原生分页和交付 PR 合入提交。
   各 AC 按原要求归属生产或 p1。提交与版本核对沿用 [acceptance 第 2 步](../acceptance/SKILL.md#2-确认部署包含所需提交)。
3. **核对选择输入**：先读现有生产及 p1 的完整队列、部署回执、最近有效的 status／Verify、
   Helm revision 与原来源，沿用回执中的已采用版本和实际安装。采用证据存在漂移、历史重叠或读取不全时先按 release 规则补核，
   仍无可靠证据则把受影响环境标为 `unknown`。复查原结果或在途记录指向的前置、阻塞、证据及到期。
   用 GitHub 或原系统的只读回读、现有回执和事项目标核对。无证据时保留未知。此步在派 verifier 前完成。
4. **运行选择入口**，输入和输出见 [选择与接续](#选择与接续)。仅对本次命令新返回的 `dispatch` 派 verifier。
   p1 所需提交确实未部署时，仍按原队列及受理核对和 [release 第 4 步](../release/SKILL.md#4-部署) 处理，
   写明在等的 Issue。环境不明、暂停、在途或已满足时按原状态继续。
5. **派单和回填**：逐条用返回的 Issue、AC 编号、环境和预留编号派单。生产一次只派一个 Issue。
   已受理、暂停、受理未知、以及证据回填，按下文记录。生产来源不明且可能属于生产的未结请求也占用生产派单顺序。一个生产 Issue 已回填后，队列和证据仍有效时可用同一时段输入再次选择，
   继续下一项。发生版本或队列变化、清单变更或证据到期时先重读输入。
6. **签收与失败**：按 [验收第 4 步](../acceptance/SKILL.md#4-记录结果) 处理本次新取证的 AC。
   verifier 报告失败时，按 [SKILL.md 第 6 步](SKILL.md#6-新工作) 的格式新开 Issue，正文链接原 Issue、部署版本和失败证据，
   按 §10.2 定优先级，原 Issue 有所属地图时挂到同一地图。原 AC 标为「失败，转 #新 Issue」。原 Issue 不重开。
   Issue 无待验 AC 时移除 `acceptance:pending`。环境或依赖未就绪不计失败。
7. **汇总**留在 Daily 会话及当时段的 `summary.md`。列出发布和冒烟结论、新验证结果、沿用及其来源、未部署、未就绪、未知和在途。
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

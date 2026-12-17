---
name: release
description: 发布 agent-infra 到预览或生产，排查部署卡点，记录版本覆盖的 Issue。发布 Agent 收到部署派单或私有 helm 仓库改动时使用。
---

# 发布

agent-infra 自身部署按第 1–5 步执行，环境写入使用本仓库的 GitHub Actions 部署 workflow。
规则见[工作流 Spec §10](../../../docs/architecture/SPEC-ai-native-development-workflow.md#10-安全与验证)。
需要等待运行结果时，记录后交回主会话。
私有 helm 仓库改动从[私有 helm 仓库](#私有-helm-仓库)一节开始。

## 1. 读目标状态

```bash
node deploy/release/queue-status.mjs --target <production|p1–p5> --json
node scripts/dev-agents/state.mjs blocker list
```

生产按完整队列读取 `status`、`active`、`deployed` 和 `findings`。有排队或运行中的
`deploy`、`rollback`、`accept`、`agent-volume-apply` 即为忙。读取不完整时先补读。
`chain-failed` 用于排查部署链；`idle` 只说明队列状态，`lastWrite` 只用于定位最近报告的终态。

生产版本先核对 `deployed` 指向的运行与实际 attempt 的成功 Apply 回执。
遇到回滚、失败重跑可能遮住前次结果、执行时段重叠、回执不可读或 `findings` 要求回读时，
通过生产 `status` 命令读实际 Helm revision 和 source SHA。用 `actions/runs/<run>/attempts/<attempt>` 和同次 jobs、回执
核对版本变更的结果和时间，包括可能被重跑遮住的前次 attempt。运行创建顺序无法确定重跑后的执行顺序。
已回读到运行版本但仍无法确认回滚之后有成功 deploy 时，保留 Daily 暂停。

完成条件：记录队列状态、实际版本证据或缺项，以及等待该目标的 Issue。

## 2. 选择动作

- `queued` 或 `running`：不触发、不取消、不重跑。给在等的 Issue 记一条
  `state.mjs log <issue> "等待 <目标> 下一次部署" --agent releaser`，交回主会话。
- `chain-failed` 且完整队列给出 #5758 的 `baselineConfirmation`：先核对本次 Daily 主会话传入的明确现场委托与冻结提交，
  按 [#5758 生产基线确认](#5758-生产基线确认) 处理。缺委托时报告当前失败和缺项，交回主会话。
- `chain-failed`：先检查第 3 步是否已为同一失败 attempt 记录输入修正。已有有效结论、且本次派单允许写生产时，按第 4 步重新判断。
  其余情况执行 `state.mjs blocker open deploy-<目标> --agent releaser --issue <派你来的 Issue>`，由巡检通知派你的主会话。
  生产按完整队列的 `failure` 登记，加 `--failure-attempt <run>/<attempt> --failure-window <startedAt>/<endedAt>`。
  已有记录时从 `blocker list` 取本次核对的 `registration`，加 `--expect-registration <登记标识>`。
  同一失败沿用结论。只有确认另一次失败的实际执行开始晚于原失败结束时才接手。旧记录缺时段时先查该次原生 attempt，
  用原编号、时段和登记标识补齐。时段不明或登记已变化时重新读回。
  返回 `investigate: false` 时沿用现有排查，登记后交回。首次接手时进入第 3 步。
- 派单是「Daily 生产发版 <提交>」：生产为 `idle` 时进入第 4 步，为该提交发版或续做。派单是「Daily 排查生产部署链」：进入第 3 步记录结论并交回。
  Daily 派单没有 Issue，登记 `deploy-production` 卡点时不带 `--issue`。
- 生产只在收到「Daily 生产发版」或写明原因的紧急修复（生产故障、安全问题、修复阻塞 Daily 发版的部署链）时部署；其他生产部署请求
  给在等的 Issue 记一条 `state.mjs log <issue> "等 Daily 发版" --agent releaser`，交回主会话。
- 预览 `idle` 且有待部署的交付，或生产收到上一条允许的派单时，进入第 4 步。
- 有可核对的实际部署回执且还有 Issue 在等时，进入第 5 步。
- 主会话为交付物本身是现场操作的 Issue 派来一个具体写操作（例如回滚演练、销毁后重建）：目标 `idle` 时按该 Issue 的 AC
  运行对应的部署 workflow 命令，不可逆的操作须在 Issue 中有用户的明确批准；然后进入第 5 步。

## 3. 排查部署链失败

1. 用 `queue-status` 给出的失败 job、步骤和错误码，在代码里找含义：`git grep -n <错误码> -- deploy .github`。Daily 发版中
   失败的是候选 tag 的发布或同步运行时，用第 4 步找到的运行编号，`gh run view <运行编号> --log-failed` 读失败的 job、步骤和错误码。
2. 按原因处理：
   - 输入问题（版本、Helm 提交、镜像未同步）：修正输入后按原派单范围处理。生产 `deploy` 的首个 attempt 仅 Plan 失败、
     且同一 attempt 的完整 jobs 证明后续 job 全部跳过时，沿用现有 `deploy-production` 卡点记录结论。
     执行 `node scripts/dev-agents/state.mjs blocker update deploy-production located --failure-attempt <run>/<attempt> --expect-registration <登记标识> --conclusion "已修正生产 Plan <run>/<attempt> <完整目标 SHA>。<原因和实际修正>"`。
     队列对已启动 Apply 的失败给出 `failure.applyReconciled` 时，在同一命令的结论使用 `已修正生产 Apply`，完成同次失败的排查和修正。
     SHA 使用原派单冻结的合法候选，兼容已采用时使用同一 App。写权限按第 2 步核对。允许发版的派单回到第 4 步取得新的独立 Verify。
   - 需要改代码：交回主会话，写明错误码、失败位置和建议，由主会话派实现 Agent；
   - 需要人（凭据、权限、外部系统）：`state.mjs blocker update deploy-<目标> waiting --conclusion "<原因>"`，生产加同一
     `--failure-attempt <run>/<attempt> --expect-registration <登记标识>`，交回主会话。
   - 卡在部署目标以外的资源或入口：另登记一个带等待条件的卡点（`--wait`，见 deliver 第 5 步），交回主会话。
3. 预检或审批类错误：只有能指出被挡住的 AC、现行规定或权限边界时才算卡点；不是这样的条件，沿原路径继续部署。
4. 同一个错误码连续失败两次就停止重试，写结论后交回。

完成条件：卡点记录里有结论，或者已经回到第 4 步。

## 4. 部署

- **预览**：普通部署取 main 上最近一个 CI 成功的提交，不要求是最新 main：
  `gh run list --workflow CI --branch main --event push --status success --limit 1 --json headSha`。正式部署只要求来源在
  派单时 main 的历史中（`deploy/ack/preview-source.ts`）；派单另要求 Daily 等来源证明时，取同时满足的最近提交。
  填 `recovery_target` 的空历史失败首装恢复不适用这一条：按[恢复规程](../../../deploy/ack/PREVIEW-INPUT-INSTALLATION.md#空历史失败首装恢复)
  先确认最新 main 的 CI 已通过，再用该提交的完整 SHA 派发。

  ```bash
  gh workflow run deploy-preview.yml -f slot=<槽位> -f command=deploy -f branch=main -f source_sha=<SHA>
  ```

  全程使用派单所选槽位。部署完成后按第 5 步逐一核对各交付 PR 的合入提交。

- **生产**：开发阶段由你确定版本号。
  1. Daily 使用派单冻结的提交。紧急修复使用包含修复的已发布版本，或在包含修复的最新 main 提交上创建正式 tag。
     按[核对生产写入阶段](#核对生产写入阶段)读取实际采用结果，再决定是否发布或续做。Daily 回滚后暂停发版，直至确认后续成功
     `deploy`。版本或写入顺序待核实时先补读，部署链失败先按第 3 步排查。
  2. 结果为 `publication` 时，`git fetch --tags` 后用 `git tag --points-at <提交> 'v*'` 找候选 tag。
     普通升级和兼容首段若还没有 tag，复核队列和派单来源后在冻结提交打 tag 并推送，交回主会话等镜像。
     兼容已采用时沿用回执上的版本。已有 tag 时按[核对生产镜像同步](#核对生产镜像同步)续做。

  3. 部署链改动先上预览槽位。提交生产部署命令前，按第 1 步核实生产实际的源提交，与候选执行
     `git diff --name-only <生产源提交>..<版本提交> -- deploy/ack deploy/release '.github/workflows/deploy-*.yml' '.github/workflows/*images*.yml'`。
     读不到生产源提交时按有改动处理。有改动时，先在一个空闲的 p2–p5 槽位用该版本的提交部署一次：
     `gh workflow run deploy-preview.yml -f slot=<槽位> -f command=deploy -f branch=main -f source_sha=<版本提交>`。
     空闲指 `queue-status --target <槽位>` 为 `idle`、没有未解决的 `deploy-<槽位>` 卡点，也没有 Issue 在等该槽位验收；不用 p1。
     提交后记录运行编号并交回主会话，下次派单按其结果续做：
     - 成功：部署生产。
     - 因槽位被其他分支占用或未就绪而拒绝：换下一个空闲槽位重新部署。
     - 其他失败：按第 3 步排查该槽位，不部署生产。
     - p2–p5 都不空闲或都已拒绝：在回执中写明各槽位的原因，直接部署生产。

  4. 派发正式生产 `deploy` 前（含同版本配置发布和预览后续做），仅用已有获准的交付记录或已有的受保护回读，
     按[ACK Runtime 隔离预检](../../../deploy/ack/RUNTIME-PREFLIGHT.md#networkpolicy-执行证据门禁)分别核对升级目标与适用的 Helm 原子恢复目标（最近一次成功 revision）。
     核对实际生效的回执与各方向算力、清单绑定及回执时效。升级用 `evidence.json`，恢复优先用已单配的
     `rollback-evidence.json`，未单配则沿用升级回执并核对其是否覆盖恢复方向。仅凭历史文件同名无法确认适用，回执须匹配本次版本与方向。
     已确认回执过期或绑定不符时，按[第 3 步](#3-排查部署链失败)处理输入问题，只修正受影响方向，保留有效方向。
     修正后再派发，原有效期与门禁照常适用。首装无恢复版本时仅核对本次目标。材料不足或检查不适用时沿原规则派单。
     核对沿用现有权限及 Secret 读取和脱敏输出范围，复用已有材料。正式 Plan 与 Apply 照原规则检查。

  5. 用[核对生产写入阶段](#核对生产写入阶段)的同一提交、当前 Verify 运行编号和已通过的镜像同步运行编号再次判断。
     执行 `deploy` 结果中的 `command`。普通升级沿用 `unchanged`。兼容首段和启用分别显式传
     `sdk_session_write_phase=compatibility` 或 `sdk_session_write_phase=enabled`，`revision` 固定刚核对的采用基准。
     两段各走独立 Plan、生产审批、Apply、读回和 Verify。`helm_commit` 留空，表示使用 Helm 部署仓库当前的 main。
     独立 `verify`、`rollback` 和故障恢复 `resume` 沿各自的入口，省略阶段。

完成条件：部署运行已提交，运行编号记入每个在等 Issue 的本地状态，然后交回主会话。生产部署先上了预览槽位时，
回执同时写明槽位、预览运行编号和生产运行编号；直接部署生产时写明原因。

### 核对生产写入阶段

先更新本地 `origin/main` 和 tag。按第 1 步回读完整生产队列和最近的实际版本变更。使用该变更后成功的独立生产 `verify` 运行，版本和阶段均留空。
需要刷新时由发布 Agent 使用现有入口执行 `gh workflow run deploy-production.yml -f command=verify`，交回运行编号等待回执。
运行源必须支持回报已采用阶段。核对写入之后最新的 Verify attempt、Helm 实际 revision、运行中的 API 和 Worker。
最新 Verify 在运行、失败或与 Apply 回执冲突时，等待证据。Verify 重叠时，使用这些核验都结束后另起的成功 Verify。
旧 Apply 回执缺字段或已过期时，可用新的受保护 Verify 补读，并核对已有字段。被队列替换的部署或回滚只有在取消原因和
首个 attempt 的完整 jobs 都能证明未执行 Apply 时才可续做。重复唤醒先查已有运行和队列。
已查明的 Plan 输入失败需有第 3 步的修正结论，并用在该失败结束后启动的独立 Verify 确认实际采用结果。缺页、重跑遮盖前次结果或
时序相交时继续补读。读取镜像之后再次核对队列、失败 attempt、修正结论和 Verify。
混合失败历史中，`failedDeploys` 列出从当前成功写入基线起的失败。较早的失败仍按原工作流运行和回执追溯。
已启动 Apply 的 attempt 需要同次原始 Plan、Apply、完整 jobs 和前后采用快照。成功 Apply 应有原采用快照，
且 revision 存储对象在其实际 Apply 步骤中建立。随后用独立 Verify 核对同一安装、Helm 历史与实际版本。
Helm、密钥基准、预检采用、历史回执或
模板激活一旦可能提交且结果未核实，继续排查。按工程 Spec §10.4.1 保留先前测量的未知结果和原采用约束。

```bash
node deploy/release/production-release.ts <冻结完整提交> <生产 Verify 运行编号> [<镜像同步运行编号>]
```

收到符合第 2 步的紧急修复派单时，在参数最前加 `--emergency`。回滚后先确认实际写入顺序，
并使用回滚完成后的 Verify。在兼容阶段，紧急修复的派单来源与兼容 App 必须一致。

- `wait` 表示忙、回滚暂停或证据不足。采用基准、镜像、安装、健康或阶段不一致时重新取证。
- `investigate` 转第 3 步。保留失败运行和已采用目标。原发布的 `resume` 只完成原发布恢复。
- `recheck-input` 给出原失败 attempt 和新冻结候选。先核对本次有效派单和候选来源。依据原失败结论复核新候选的输入和可取得的
  原门禁证据，确认原失败条件已修正后，按第 3 步为同一失败 attempt 更新结论，使用新候选的完整 SHA 和实际修正。再运行本入口。
  当日继续使用当日冻结来源。兼容已采用时沿用该 App 的同源续发规则。
- `continue` 给出已采用兼容版本及其 App，Daily 继续派它，跨日保留同一目标。紧急修复仍遵循本次派单的来源边界。
- `publication` 表示要核对精确版本的发布和镜像同步。已有兼容版本时要求同一版本、App、发布 attempt 和镜像。
- `deploy` 的命令仍须经过第 4 步的预览与网络证据检查。双准入基线首次更换 SDK 时，候选需在冻结 App 本身具备
  兼容处理能力，镜像可追溯到该次发布。首段保留原 Session 默认算力及双准入。启用从健康采用的兼容 revision 发起。
- `complete` 表示当前实际采用的版本已包含所查提交，且当前阶段没有待启用的兼容部署。

### #5758 生产基线确认

[#5758 的固定历史](../../../docs/architecture/PRODUCTION-BASELINE-CONFIRMATION-5758.md)仍显示原链失败。整段历史核验后，
队列回执提供 `baselineConfirmation`。只有收到本次用户明确委托且派单涵盖冻结提交时走此路径。队列标识、已登记修正、
普通 Daily 派单与离线软件交付均不授予例外委托。

当前正式读面无法取得这三次旧回读的原发送记录、兑换决定和逐笔下游终态。旧 GitHub 工件保留范围和原件身份，ACK API 审计
记录集群对象请求，旧兑换服务的 challenge 与 JTI 仅保存在当时的进程。指定 Plan 在缺证时拒绝，原失败继续显示。只有取得
可关联到原 attempt、范围和同一安装的独立原件，才能重新判断。新的审批、Verify 或重跑均无法补齐这段旧证据。

现有 releaser 复核该派单，并按原生作业及 Plan 回执确认末次失败只运行到 Plan。按第 3 步的登记格式绑定该 attempt、
实际时段和本次冻结提交的修正。随后使用现有生产 `verify`，
把 `baseline_confirmation` 设为 `observe`。向原发布判断入口传入派单冻结的完整提交，和经核实的 ACK 集群与区域。
还没有镜像运行编号时保留对应的空位置参数。普通续发仍用原命令。

```bash
node deploy/release/production-release.ts --daily-baseline-5758 <派单冻结提交> <候选完整提交> <Verify运行编号> <镜像同步运行编号或空字符串> <ACK-cluster-id>:<region>
```

Plan 完成后用同一 `verify` 和 `observe` 取得独立读回；原候选与审批照常执行。等不到完整权威证据时 Apply 停止。
中断后使用现有 `status`，将 `baseline_confirmation` 设为
`status:<原 Apply run>:<ACK-cluster-id>:<region>`，只核实同一原生作业的消费结果及既有效果。
结果为 `consumed`、`rejected` 或 `unknown`，均不允许重跑当次 Apply。后续按原链失败或回滚暂停处理。

### 核对生产镜像同步

1. 按冻结候选查 `publish-images.yml` 的 tag push 运行，核对 tag、源 SHA、发布 run 和最新执行 attempt。
   成功且同 attempt 的发布回执可读才查同步；进行中等结果，失败按第 3 步交回或排查。
2. 逐页读 `mirror-images.yml` 的运行（`gh api --paginate 'repos/{owner}/{repo}/actions/workflows/mirror-images.yml/runs?per_page=100'`）。
   手动同步的标题为 `workflow_dispatch | mirror-images | main | <发布 run> | <发布 attempt>`。
   自动同步的标题为 `workflow_run | mirror-images | main | <发布 run>`，从对应同步运行的实际 attempt 的 jobs 核对
   `mirror publication <发布 run> attempt <发布 attempt>`，用
   `actions/runs/<同步 run>/attempts/<同步 attempt>/jobs?per_page=100` 读完整分页。
   发布 attempt 为 1 时可按自动标题定位；发布重跑时用具名 job 排除其他发布 attempt。
3. 核对匹配的同步 job 成功，并读取同次 `mirror-receipt-<同步 attempt>` 的 `status: passed`、源 SHA 和镜像结果。
   匹配的运行还在进行或刚发布成功、同步还未出现时交回等待。只有匹配的失败时按第 3 步排查；
   分页、job 或回执不可读时记待核实。其他 tag 或发布 attempt 的成功无法为本候选取证。
   `queue-status` 的 `images` 面向最新发布的巡检信息，候选以本节的完整证据为准。

## 5. 部署完成后

1. 核对本次目标的实际部署回执。预览沿用同一槽位，按回执的 source SHA 对每个等待的 PR 检查
   `git merge-base --is-ancestor <合入 SHA> <部署源 SHA>`；私有仓库交付按回执记录的部署仓库提交核对。
   生产按第 1 步回读。仍缺提交的 Issue 继续等待，已覆盖且未关闭的现场 Issue 记为
   `state.mjs set <issue> waiting="验收 <目标>" --agent releaser`，已关闭的现场 AC 由 Daily 验收会话处理。
2. 已解除的卡点执行 `state.mjs blocker update deploy-<目标> resolved --conclusion "<运行编号> 成功"`。
   生产先复读完整队列，确认实际采用成功的 deploy 在当前失败结束后另起，且写入队列无在途项。用当次核对的失败 run、attempt
   和登记标识，加 `--failure-attempt <run>/<attempt> --expect-registration <登记标识> --success-started-at <成功 deploy 的 startedAt>`。
   成功来源以该次受保护回执和队列里的实际 attempt 为准。时段不明或登记已变化时复读，保留较新的失败排查。
3. 生产部署或回滚后，按[通知用户本人](../../../docs/agents/development-harness.md#通知用户本人)发送版本号、运行编号与覆盖的 Issue。
   交回主会话时附发送结果。

## 私有 helm 仓库

- 私有 helm 仓库的 PR 由发布 Agent 负责，评审 Agent PASS 后才合入。Draft 用标题前缀 `[DRAFT]` 表示。
- `agent-infra/` 目录遵循[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)「部署仓库内容」的范围和冻结规则。
- Agents Anywhere 的 HCI 部署走私有 helm 仓库的入口和验证流程，职责见
  [工程 Spec §21.2.2](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。

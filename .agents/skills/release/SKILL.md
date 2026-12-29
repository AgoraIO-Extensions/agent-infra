---
name: release
description: 发布 Worker 收到上线负责人的派单时使用，处理预览或生产部署、失败排查、版本覆盖和私有 helm 仓库改动。
---

# 发布

先区分本次派单的目标。试点沿用[试点工作流](../../../.github/workflows/deploy-pilot.yml)和
[试点单次执行与核销](../../../deploy/ack/runners/PILOT-EXECUTOR.md)，由原上线负责人按现有职责安排。
下列第 1–5 步适用于预览、旧生产的授权检查和故障处理。环境写入使用本仓库的 GitHub Actions 部署 workflow。
规则见[工作流 Spec §10](../../../docs/architecture/SPEC-ai-native-development-workflow.md#10-安全与验证)。
先核对原 Orca Item、聊天、Dispatch、工作区、目标和授权范围。等待、结论和下一步记回原 Item，
沿原派单交回上线负责人。已有请求或受理未知时只核对原请求，不能重复派发。
按[工作流 §10.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)保留旧生产冻结。
冻结期间不派旧生产发版，也不在旧生产上验收。
私有 helm 仓库改动从[私有 helm 仓库](#私有-helm-仓库)一节开始。

## 1. 读目标状态

```bash
node deploy/release/queue-status.mjs --target <production|p1–p5> --json
```

生产按完整队列读取 `status`、`active`、`deployed` 和 `findings`。有排队或运行中的
`deploy`、`rollback`、`accept`、`retirement-apply`、`agent-volume-apply` 即为忙。读取不完整时先补读。
`chain-failed` 用于排查部署链；`idle` 只说明队列状态，`lastWrite` 只用于定位最近报告的终态。

生产版本先核对 `deployed` 指向的运行与实际 attempt 的成功 Apply 回执。
遇到回滚、失败重跑可能遮住前次结果、执行时段重叠、回执不可读或 `findings` 要求回读时，
通过生产 `status` 命令读实际 Helm revision 和 source SHA。用 `actions/runs/<run>/attempts/<attempt>` 和同次 jobs、回执
核对版本变更的结果和时间，包括可能被重跑遮住的前次 attempt。运行创建顺序无法确定重跑后的执行顺序。
已回读到运行版本但仍无法确认回滚之后有成功 deploy 时，保留 Daily 暂停。

生产失败或需核对既有修正时，运行 `node deploy/release/production-correction.ts show`。
核对失败 run、attempt、实际时段、纠正阶段、目标 SHA 和 `registration`。没有登记时标识为 `none`。
登记只用于核对同一次失败，不能授权发版。读不全或与实际队列冲突时保留原记录，在原聊天核实。

在原 Item 记录队列状态、实际版本证据或缺项，以及等待该目标的 Issue。

## 2. 选择动作

- `queued` 或 `running` 时不触发、不取消、不重跑。交回原运行编号和等待条件。
- `chain-failed` 且完整队列给出 #5758 的 `baselineConfirmation` 时，先核对本次明确的现场委托和冻结提交，
  按 [#5758 生产基线确认](#5758-生产基线确认)处理。缺委托时交回当前失败和缺项。
- 其他 `chain-failed` 按第 3 步排查。已有同一失败的有效修正且本次派单允许写生产时，按第 4 步重新判断。
- 生产只在收到「Daily 生产发版 <提交>」或写明原因的紧急修复派单（生产故障、安全问题、修复阻塞 Daily 发版的部署链）时部署。
  `idle` 时按第 4 步为该提交发版或续做。「Daily 排查生产部署链」只排查并交回结论。其他请求交回上线负责人等待发版。
- 预览 `idle` 且有待部署的交付时，进入第 4 步。有实际部署回执且还有 Issue 在等时，进入第 5 步。
- 交付物本身是现场操作的 Issue 收到具体写操作派单时（如回滚演练、销毁后重建），目标 `idle` 时按该 Issue 的 AC
  运行对应的部署 workflow 命令，不可逆的操作须在 Issue 中有用户的明确批准。然后进入第 5 步。

## 3. 排查部署链失败

1. 用 `queue-status` 给出的失败 job、步骤和错误码查 `git grep -n <错误码> -- deploy .github`。
   候选 tag 的发布或同步失败时，用第 4 步找到的运行编号执行 `gh run view <运行编号> --log-failed`。
2. 生产失败由原发布 Worker 使用第 1 步读到的标识登记。命令核验实际 Worker 和完整生产队列，提取该 attempt 的实际时段。

   ```bash
   node deploy/release/production-correction.ts register <run>/<attempt> <registration或none>
   ```

   同一失败沿用原结论。旧记录缺时段时先用原编号和标识登记，按原生 attempt 补齐，保留原结论和时间。
   另一次失败必须在前次失败结束后开始。锁被占用、时段不明或登记变化时重新读回，保留原排查。
3. 输入问题（版本、Helm 提交、镜像未同步）修正后，在原 Item 写明原因和实际修正。生产仅在完整队列确认首个
   `deploy` attempt 的 Plan 失败且后续 job 全部跳过（`failure.beforeApply`），或已启动的 Apply 失败得到
   `failure.applyReconciled` 时，分别用 `Plan` 或 `Apply` 记录。#5758 另遵循[生产基线确认](#5758-生产基线确认)。
   用登记返回的最新标识和原派单冻结的完整 SHA，兼容已采用时沿用同一 App。

   ```bash
   node deploy/release/production-correction.ts correct <run>/<attempt> <registration> <Plan|Apply> <完整目标SHA>
   ```

   获准发版的派单回到第 4 步，用失败结束后另起的独立 Verify 核实采用结果。
4. 需要改代码时交回错误码、失败位置和建议，由项目经理安排开发 Worker。需要人工或外部资源时，按
   [等待条件](../../../AGENTS.md#何时停下来问人)在原 Item 写清责任人、证据、等待条件和恢复动作，交回上线负责人。
   预检或审批类错误须指出被挡住的 AC、现行规定或权限边界，否则沿原路径继续。同一错误码连续失败两次就停止重试并交回结论。

## 4. 部署

- **预览**：普通部署取 main 上最近一个 CI 成功的提交，不要求是最新 main：
  `gh run list --workflow CI --branch main --event push --status success --limit 1 --json headSha`。正式部署只要求来源在
  派单时 main 的历史中（`deploy/ack/preview-source.ts`）；派单另要求 Daily 等来源证明时，取同时满足的最近提交。
  填 `recovery_target` 的空历史失败首装恢复不适用这一条：按[恢复规程](../../../deploy/ack/PREVIEW-INPUT-INSTALLATION.md#空历史失败首装恢复)
  先确认最新 main 的 CI 已通过，再用该提交的完整 SHA 派发。

  p3 具名发布只走原许可的 `deploy/ack/p3-release.mjs`，核对双侧身份、预留和回执，保留原安装范围和停用状态。
  其他普通预览按下方命令派发。

  ```bash
  gh workflow run deploy-preview.yml -f slot=<槽位> -f command=deploy -f branch=main -f source_sha=<SHA>
  ```

  全程使用派单所选槽位。部署完成后按第 5 步逐一核对各交付 PR 的合入提交。

- **生产**：开发阶段由你确定版本号。
  1. Daily 使用派单冻结的提交。紧急修复使用包含修复的已发布版本，或在包含修复的最新 main 提交上创建正式 tag。
     按[核对生产写入阶段](#核对生产写入阶段)读取实际采用结果，再决定是否发布或续做。Daily 回滚后暂停发版，直至确认后续成功
     `deploy`。版本或写入顺序待核实时先补读，部署链失败先按第 3 步排查。
  2. 结果为 `publication` 时，`git fetch --tags` 后用 `git tag --points-at <提交> 'v*'` 找候选 tag。
     普通升级和兼容首段若还没有 tag，复核队列和派单来源后在冻结提交打 tag 并推送，交回上线负责人等镜像。
     兼容已采用时沿用回执上的版本。已有 tag 时按[核对生产镜像同步](#核对生产镜像同步)续做。

  3. 部署链改动先上预览槽位。提交生产部署命令前，按第 1 步核实生产实际的源提交，与候选执行
     `git diff --name-only <生产源提交>..<版本提交> -- deploy/ack deploy/release '.github/workflows/deploy-*.yml' '.github/workflows/*images*.yml'`。
     读不到生产源提交时按有改动处理。有改动时，先在一个空闲的 p2–p5 槽位用该版本的提交部署一次：
     `gh workflow run deploy-preview.yml -f slot=<槽位> -f command=deploy -f branch=main -f source_sha=<版本提交>`。
     只选 `queue-status --target <槽位>` 为 `idle` 的槽位，核对原 Item 和聊天，确认没有未解决的故障、占用或等待验收的 Issue。
     不用 p1。提交后记录运行编号并交回上线负责人，下次派单按其结果续做。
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

部署运行提交后，在原 Item 关联运行编号和等待的 Issue，交回上线负责人。生产部署先上了预览槽位时，
回执同时写明槽位、预览运行编号和生产运行编号。直接部署生产时写明原因。

### 核对生产写入阶段

先更新本地 `origin/main` 和 tag。按第 1 步回读完整生产队列和最近的实际版本变更。使用该变更后成功的独立生产 `verify` 运行，版本和阶段均留空。
需要刷新时由发布 Worker 使用现有入口执行 `gh workflow run deploy-production.yml -f command=verify`，交回运行编号等待回执。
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

原发布 Worker 复核该派单，并按原生作业及 Plan 回执确认末次失败只运行到 Plan。按第 3 步的登记格式绑定该 attempt、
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
   `queue-status` 的 `images` 只用于定位最新发布，候选以本节的完整证据为准。

## 5. 部署完成后

1. 核对本次目标的实际部署回执。预览沿用同一槽位，按回执的 source SHA 对每个等待的 PR 检查
   `git merge-base --is-ancestor <合入 SHA> <部署源 SHA>`；私有仓库交付按回执记录的部署仓库提交核对。
   生产按第 1 步回读。仍缺提交的 Issue 在原 Item 继续等待。
2. 生产有未解除的失败登记时，复读完整队列，确认队列无在途写入，实际采用成功的 `deploy` 在当前失败结束后另起。
   核对当次受保护回执和实际 attempt，再用失败编号和最新登记标识结束该次排查。

   ```bash
   node deploy/release/production-correction.ts resolve <失败run>/<attempt> <registration>
   ```

   时段不明或登记变化时复读，保留较新的排查。
3. 部署或回滚结果留在原 Item 和聊天，交回版本号、运行编号、实际来源、覆盖的 Issue 和未决事项。
   部署成功后由上线负责人另派独立[验收 Worker](../acceptance/SKILL.md)执行验收。保留未签收的现场 AC，
   已关闭的 Issue 只处理带 `acceptance:pending` 的项。只有新出现且需要用户本人操作的事项才按[等待条件](../../../AGENTS.md#何时停下来问人)处理。

## 私有 helm 仓库

- 私有 helm 仓库的 PR 由发布 Worker 负责，按原评审授权取得 PASS 后才合入。Draft 用标题前缀 `[DRAFT]` 表示。
- `agent-infra/` 目录遵循[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)「部署仓库内容」的范围和冻结规则。
- Agents Anywhere 的 HCI 部署走私有 helm 仓库的入口和验证流程，职责见
  [工程 Spec §21.2.2](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。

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
node deploy/release/queue-status.mjs --target <production|p1>
node scripts/dev-agents/state.mjs blocker list
```

完成条件：知道目标是 `idle`、`queued`、`running` 还是 `chain-failed`，并列出在等这个目标的 Issue。

## 2. 选择动作

- `queued` 或 `running`：不触发、不取消、不重跑。给在等的 Issue 记一条
  `state.mjs log <issue> "等待 <目标> 下一次部署" --agent releaser`，交回主会话。
- `chain-failed`：执行 `state.mjs blocker open deploy-<目标> --agent releaser --issue <派你来的 Issue>`；部署链失败由巡检通知派你的主会话。返回 `investigate: false` 说明已有人在查，登记后交回；否则进入第 3 步。
- 派单是「Daily 生产发版 <提交>」：生产为 `idle` 时进入第 4 步，为该提交发版或续做。派单是「Daily 排查生产部署链」：进入第 3 步。
  Daily 派单没有 Issue，登记 `deploy-production` 卡点时不带 `--issue`。
- 生产只在收到「Daily 生产发版」或写明原因的紧急修复（生产故障、安全问题、修复阻塞 Daily 发版的部署链）时部署；其他生产部署请求
  给在等的 Issue 记一条 `state.mjs log <issue> "等 Daily 发版" --agent releaser`，交回主会话。
- 预览 `idle` 且有未部署的已合入 PR，或生产收到上一条允许的派单：进入第 4 步。
- 最近一次写入成功且还有 Issue 在等：进入第 5 步。
- 主会话为交付物本身是现场操作的 Issue 派来一个具体写操作（例如回滚演练、销毁后重建）：目标 `idle` 时按该 Issue 的 AC
  运行对应的部署 workflow 命令，不可逆的操作须在 Issue 中有用户的明确批准；然后进入第 5 步。

## 3. 排查部署链失败

1. 用 `queue-status` 给出的失败 job、步骤和错误码，在代码里找含义：`git grep -n <错误码> -- deploy .github`。Daily 发版中
   失败的是候选 tag 的发布或同步运行时，用第 4 步找到的运行编号，`gh run view <运行编号> --log-failed` 读失败的 job、步骤和错误码。
2. 按原因处理：
   - 输入问题（版本、Helm 提交、镜像未同步）：修正输入后回到第 4 步；
   - 需要改代码：交回主会话，写明错误码、失败位置和建议，由主会话派实现 Agent；
   - 需要人（凭据、权限、外部系统）：`state.mjs blocker update deploy-<目标> waiting --conclusion "<原因>"`，交回主会话。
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
  gh workflow run deploy-preview.yml -f slot=p1 -f command=deploy -f branch=main -f source_sha=<SHA>
  ```

  一次部署覆盖所有在等的已合入 PR。

- **生产**：开发阶段由你确定版本号。
  1. Daily 派来的提交：同一提交会被重复派单，每次按当前状态续做。`git fetch --tags` 后用 `git tag --points-at <提交> 'v*'` 找版本。
     - 没有 tag：先按本条最后一项核对，满足后确定版本号，在该提交上打 tag 并推送，交回主会话等镜像。
     - 有 tag：读该 tag 最近一次发布运行
       `gh run list --workflow publish-images.yml --branch <tag> --limit 1 --json databaseId,attempt,status,conclusion,updatedAt`。
       失败时按第 3 步排查该运行，仍在运行时交回主会话。成功时读同步运行
       `gh run list --workflow mirror-images.yml --limit 50 --json databaseId,displayTitle,status,conclusion,createdAt`，只看对应该次
       发布 attempt 的运行：自动同步的标题以 `| <发布运行编号>` 结尾、且创建时间不早于发布运行的 `updatedAt`；手动补同步的标题以
       `| <发布运行编号> | <attempt>` 结尾。其中有成功的就部署该版本；有仍在运行的，或发布刚成功、还没有对应同步运行时，交回主会话；
       只有失败的同步运行时按第 3 步排查该运行。不用 `queue-status` 的 `images`，它只描述最近一次发布。
     - 推送 tag 和提交部署命令之前各核对一次，任一项不满足就不执行、交回主会话：没有生产写入进行中或排队（命令见 Daily 验收轮第 1 步），
       最近一次成功的版本变更（deploy 或 rollback）不是 `rollback`，生产版本（读法见 Daily 每次唤醒第 1 步）仍不包含该提交。
  2. 紧急修复：已有发布且镜像同步成功的版本（`queue-status` 的 `images.mirror` 为 `succeeded`）包含修复时直接部署；否则在包含修复的
     main 最新提交上打 `vX.Y.Z` 并推送 tag，等 Publish images 与 Mirror images 成功后再部署。

  3. 部署链改动先上预览槽位：提交生产部署命令前，按 [Daily 每次唤醒第 1 步](../deliver/DAILY.md#每次唤醒)「生产版本」读出生产实际的源提交
     （最近一次成功的 `deploy` 读其回执；是 `rollback` 或回执读不到时读 `status` 运行的版本），与该版本的提交执行
     `git diff --name-only <生产源提交>..<版本提交> -- deploy/ack deploy/release '.github/workflows/deploy-*.yml' '.github/workflows/*images*.yml'`。
     读不到生产源提交时按有改动处理。有改动时，先在一个空闲的 p2–p5 槽位用该版本的提交部署一次：
     `gh workflow run deploy-preview.yml -f slot=<槽位> -f command=deploy -f branch=main -f source_sha=<版本提交>`。
     空闲指 `queue-status --target <槽位>` 为 `idle`、没有未解决的 `deploy-<槽位>` 卡点，也没有 Issue 在等该槽位验收；不用 p1。
     提交后记录运行编号并交回主会话，下次派单按其结果续做：
     - 成功：部署生产。
     - 因槽位被其他分支占用或未就绪而拒绝：换下一个空闲槽位重新部署。
     - 其他失败：按第 3 步排查该槽位，不部署生产。
     - p2–p5 都不空闲或都已拒绝：在回执中写明各槽位的原因，直接部署生产。

  ```bash
  gh workflow run deploy-production.yml -f command=deploy -f version=<vX.Y.Z>
  ```

  `helm_commit` 留空，表示使用 Helm 部署仓库当前的 main。

完成条件：部署运行已提交，运行编号记入每个在等 Issue 的本地状态，然后交回主会话。生产部署先上了预览槽位时，
回执同时写明槽位、预览运行编号和生产运行编号；直接部署生产时写明原因。

## 5. 部署完成后

1. `queue-status --target` 显示最近一次写入成功（accept 不算写入）、`deployed` 给出这次部署的源提交后，把这次部署覆盖的未关闭现场 Issue
   （交付物是现场操作，或为下游取证而保持开放）逐个更新为 `state.mjs set <issue> waiting="验收 <目标>" --agent releaser`。
   已关闭 Issue 的现场 AC 由 Daily 验收会话处理，不用记。
2. 有卡点记录时执行 `state.mjs blocker update deploy-<目标> resolved --conclusion "<运行编号> 成功"`。
3. 生产部署或回滚后，用共享信息里的企业微信命令通知用户：版本号、运行编号、覆盖的 Issue。
4. 交回主会话：列出第 1 条记下的 Issue，由主会话派验收 Agent。

## 私有 helm 仓库

- 私有 helm 仓库的 PR 由发布 Agent 负责，评审 Agent PASS 后才合入。Draft 用标题前缀 `[DRAFT]` 表示。
- `agent-infra/` 目录遵循[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)「部署仓库内容」的范围和冻结规则。
- Agents Anywhere 的 HCI 部署走私有 helm 仓库的入口和验证流程，职责见
  [工程 Spec §21.2.2](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。

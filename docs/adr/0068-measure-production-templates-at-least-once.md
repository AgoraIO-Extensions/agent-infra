# ADR-0068：生产模板测量改为至少一次，失败或未知的尝试在之后的运行按上限重测

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 2 条（M1 + M4 + M6，M5 降级）；实现见
[#5505](https://github.com/AgoraIO-Extensions/agent-infra/issues/5505)。本 ADR 取代
[ADR-0066](0066-retry-a-production-measurement-once-after-a-model-dependency-failure.md)，并取代
[ADR-0067](0067-drop-the-per-version-preflight-cutover-declaration.md) 中已有记录、scoped `unknown` 与 unknown range
继续阻断的部分。规则只在
[工程 Spec「受保护生产预检的测量提交与恢复」](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
维护，本 ADR 只记录选择它的理由。
2026-12-11 起执行器取派单提交（[ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md)），本 ADR 的执行器规则自其合入后的派发起生效，不再按 tag。

自 #5203 起，生产 Apply 的每项真实模型测量按语义 tuple 只提交一次：Runtime 受理后结果不明即保持 `unknown`，该 tuple
不能再测，版本随之无法部署。2026-11-25 至 12-11 共有 205 次失败的 `deploy-production` 运行，这套保护没有拦下过真实缺陷，
也没有观察到重复发送；它造成的失败却最难恢复：

- 部署 48463324858 中模型中继返回 502，v0.1.24 从此不可部署（#5486）。
- `renewCompleted` 的 21 分钟复用余量与校验、采用的有效期要求互相矛盾，形成死区（48261603603，#5474）。
- #5203 合入后旧私有入口缺受保护工具协议，部署 47605907913 以 `DEPLOY_PREFLIGHT_SOURCE_UNSUPPORTED` 停止。

ADR-0066 只为模型依赖故障放开一次重试，`unknown` 仍让版本作废。

## 决定

以下只适用于旧生产链的受保护模板测量，不适用于[具名 p3 试跑](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)或业务操作。

- 每次运行为每个 tuple 登记新的尝试。之前的尝试失败、结果不明或通过后未被采用，都由之后的运行重测。
- 同一 tuple 在任意 24 小时内最多登记 10 次尝试，按登记次数计，与结果无关；达到上限时 Plan 与 Apply 以
  `DEPLOY_PREFLIGHT_ATTEMPT_LIMIT` 停止。
- 结果只由测量它的运行在正式完整 diff 与写前复检通过后采用，复检此时不含模板 publication 是否已准备，沿用 #4916
  的原顺序，管理员再用这次测量准备 publication。该准备时序后由 [ADR-0072](0072-deploy-completes-one-template-publication-per-run.md) 修订。其他运行不能采用或恢复它。
- 补测前按 label 回收遗留的预检 Pod；本运行的预检资源在测量结束后照常清理，发送后也不保留接收端。
- 删除原发送者闭合证明、仅用于恢复的 Plan 状态（`reconcile-only`、`recheck-original`）、`renewCompleted` 与 21 分钟
  复用余量，以及读取并恢复未采用测量的路径。
- 保留真实测量、与 App source、镜像 Digest 和配置的精确绑定、写入成功归档时的候选新鲜度校验，以及成功窗口后的
  终态等待。
- Runtime 校验 grant 签名（M5）作为安全属性保留，改为每个版本在 CI 中验证一次；账本不再保存接收端探测状态。

## Considered Options

- **保留一次性提交，继续补恢复路径**：#5203 之后已有 7 个补丁 PR，约增加 12,900 行，r170 之后生产 `deploy` 没有成功过。
- **只放开依赖故障**（ADR-0066）：`unknown` 仍让版本作废，一次进程中断就足以触发。
- **在同一次 Apply 内重试**：重试决定由私有部署脚本控制，需要改动
  [工作流 Spec §10.3「部署仓库内容」](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)
  冻结的私有脚本。重跑一次 `deploy` 就能重测。
- **不设上限**：中继长时间故障时，反复重跑会成倍增加真实模型调用。
- **在部署后 `verify` 中验证 M5**：需要一个在线的预检接收端，以及额外的执行身份与清理；CI 中的 Runtime Host 测试
  覆盖同一属性，且失败的提交不能进入 `main`。

## Consequences

- 该方案允许后续获准的独立 `deploy` 在上限内重测，原尝试仍记实。适用条件见
  [生产部署说明](../../deploy/ack/PRODUCTION-DEPLOY.md#模板测量失败)。
- 前一次尝试的模型效果可能晚于新尝试产生；验证提示词固定且禁用工具，叠加的只有一次模型调用的成本。
- 每次尝试都留在账本中。账本与成功归档共用 1 MiB 的 Secret，写满时以 `PREFLIGHT_ATTEMPT_STORE_FULL` 停止。
- 账本改为新格式，不含本变更的执行器解码时以 `PREFLIGHT_ATTEMPT_STORE_INVALID` 拒绝，符合
  [ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md) 的要求。按当时的执行器选取方式，第一次写入新格式后，不含本变更的 tag 不能再执行
  `deploy`，无需补测时也一样，因为它们写入成功归档前要解码账本以计算剩余空间；本变更的执行器同样拒绝更新的格式。
  回到旧 revision 使用 `rollback`。
- 已有的 `unknown`、scoped `unknown` 与 unknown range 作为历史保留，不再阻断测量。
- 上述随 tag 生效的方式已由 ADR-0069 取代，较早派单的重跑仍须核对原执行器。

# ADR-0066：模型依赖故障的生产模板测量可重试一次

状态：2026-12-10 负责人在地图 [#5446](https://github.com/AgoraIO-Extensions/agent-infra/issues/5446) 中确认；
[工程 Spec「受保护生产预检的测量提交与恢复」](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
第 3、4 条随本变更评审，实现见 #5486。

生产 Apply 的每项真实模型测量按语义 tuple 定位，Runtime 受理后只有一次提交机会；结果不明时保持 `unknown`，
已受理或终态失败都不能重试。部署 48463324858（v0.1.24）中，模型中继约 110 秒后对 codex ECI 测量的模型请求返回
`502 Bad Gateway`，Runtime 以 `unknown` / `dependency_unavailable` 结束回合。预检 runner 的 120 秒回合上限先到期，
runner 退出时没有记录终态，30 秒的执行授权随之过期。该 tuple 从此只能保持 `unknown`，v0.1.24 无法再部署，
预检 Pod 也留在生产。一次中继故障就让整个版本作废，而模板本身没有问题。

## 决定

1. **成功窗口不变，窗口外继续等终态。** 回合仍须在 120 秒成功窗口内完成并匹配预期回复才算通过。窗口到期而回合
   未结束时，受保护 runner 继续续期原执行授权并读取原事件，直到 Runtime 给出终态，最多再等 11 分钟，覆盖已批准
   模型中继最长 600 秒的响应等待。取得的终态，包括 Runtime `unknown` 和超出窗口后才完成的回合，按已确认失败保存，
   记录 Runtime 状态、模型失败码与是否超出窗口，然后按失败路径清理资源。
2. **模型依赖故障可在同一 tuple 重试一次。** 原尝试的终态证据满足以下任一条件即为模型依赖故障：
   模型操作以 `dependency_unavailable` 失败或未知；或成功窗口到期时回合仍在运行，且没有其他模型失败码。
   下一次 Plan 不再以 `DEPLOY_PREFLIGHT_ORIGINAL_FAILED` 停止，Apply 经 CAS 预留一次新测量并关联原尝试。
   重试须沿用原尝试的调用主体与授权修订。每轮测量最多一次依赖重试；提交前失败的有界重试不变，两者共用已有的
   两个历史位置。
3. **其余规则不变。** 终态等待结束仍无终态时保持 `unknown`，资源保留。非依赖失败、第二次依赖失败仍阻断该 tuple，
   不能换 key、目录或 Job 重发。

## Considered Options

- **把成功窗口拉长到覆盖中继最长等待**：复用余量按每项测量的最长耗时计算，窗口拉到 11 分钟后，余量会超过测量
  1 小时有效期的一半，已完成测量几乎都要重测，每次部署的真实模型调用更多。
- **只把终态记清楚，不重试**：结果明确，但版本仍无法部署，一次中继故障照样让整个版本作废。
- **换 tuple、目录或 Job 重发**：绕过原调用的结果，Spec 第 4 条明确禁止。
- **在同一次 Apply 内立即重试**：生产测量的重试决定由受保护工具交回私有部署脚本，运行内重试需要同时改私有
  部署仓库。重试放到下一次 deploy，由发布者重跑一次即可。

## Consequences

- 一次中继故障或一次慢模型回合不再让版本永久无法部署。公开日志给出 `TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE`
  或 `TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW`，发布者重跑一次 deploy。
- 重试会再发一次验证请求，第一次的模型效果可能已经产生。验证提示词固定且禁止工具，叠加的只有一次模型调用的成本。
- 测量失败的 Apply 最多多等约 11 分钟；通过的测量耗时与复用余量不变。
- 账本出现依赖重试历史后，不含本变更的执行器解码时以 `PREFLIGHT_ATTEMPT_STORE_INVALID` 拒绝，符合
  [ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md) 对旧执行器读到新格式的要求。执行器跟随 App 版本后，
  源提交含 ADR-0065 实现、但不含本变更的 tag 在这之后不能再执行 `deploy`、`diff`、`verify` 或 `accept`。
- v0.1.24 已有的 `unknown` 记录不受影响：其执行授权已过期，原结果无法核实。

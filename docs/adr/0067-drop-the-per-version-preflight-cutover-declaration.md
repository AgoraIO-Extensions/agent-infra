# ADR-0067：旧预检切换已完成，新版本的测量不再需要切换声明

状态：2026-12-11 负责人要求彻底修复发布失败，并授权按同日生产部署链过度设计只读审计 Q3 第 1 条推进；实现见
[#5504](https://github.com/AgoraIO-Extensions/agent-infra/issues/5504)。规则只在
[工程 Spec「受保护生产预检的测量提交与恢复」](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
第 6、7 条维护，本 ADR 只记录选择它的理由。已有记录、scoped `unknown` 与 unknown range 继续阻断的部分已被
[ADR-0068](0068-measure-production-templates-at-least-once.md) 取代。
2026-12-11 起执行器取派单提交（[ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md)），本 ADR 的执行器规则自其合入后的派发起生效，不再按 tag。

受保护预检按语义 tuple 记录每项测量。启用新协议时，旧发送者可能已经提交过与待测 tuple 重叠的测量，所以原第 7 条要求先对账：
私有部署仓库的切换声明 `agent-infra/environments/prod/template-preflight-cutover.json` 逐项写明 tuple 的旧发送者结论，执行器核对
声明、旧运行的制品与日志、实时旧接收者清单和旧入口的拒绝后，才把结论记入 `preflight-results`。

切换在生产 `retirement-apply` 运行 `47792421334/1` 完成，边界为 `production-legacy-retirement-47792421334-1`，v0.1.24 的 Apply
已把六项 tuple 以该边界记入账本。实现却把它变成每个版本都要做的事：账本中没有记录的 tuple 都要求声明，声明又绑定执行器提交
（`0a1e7acac`）和当时的六个 tuple key。新版本的 tuple 都没有记录；执行器跟随 App 版本
（[ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md)）后，执行器提交也每版都变。部署 48749119234（v0.1.25）
因此在 Plan 以 `DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED`（受保护日志 `PREFLIGHT_CUTOVER_INVALID`）停止。同日审计统计，
生产停在 r170 之后的 15 次 `deploy` 失败中没有一次拦下真实缺陷，切换也从未拦下真实缺陷。

## 决定

切换按已完成处理。账本中有带该边界的记录时，没有任何记录且不在 unknown range 内的 tuple 视为无旧尝试，Apply 在登记意图前
记 `no-prior-attempt`。执行器不再读取私有切换声明，也不再核对旧运行、旧日志或实时旧接收者。原先已有记录、scoped `unknown`
与 unknown range 继续阻断的做法已被 ADR-0068 修订。账本没有该边界记录时仍拒绝。

切换要防的风险已经消除：

- 两项具名旧接收者已在 `47792421334/1` 删除，退场记录作为 scoped `unknown` 留在账本中。
- 自 2026-12-06 起，私有预检入口以 `PREFLIGHT_PRODUCTION_TOOL_REQUIRED` 拒绝缺少新协议的工具；新协议的执行器在 Plan
  要求私有入口报告受保护工具，Runtime 测量还要求 Apply 写下的保护文件。
- 切换时可能与待测 tuple 重叠的旧测量已经对账，结果和 `unknown` 留在账本中继续生效。tuple 含 App source 与镜像 Digest，
  旧发送者只测量它部署的版本，新版本的 tuple 没有旧尝试可对账。

## Considered Options

- **每个版本手写一份私有声明**：每版都要一个私有部署仓库 PR，声明与执行器提交、tuple key 一一绑定，漏写或写错即无法部署。
- **App source 的发布晚于边界、且发布以来的生产运行历史中没有可能的旧发送者时自动记录**（#5504 最初方案）：每次部署都要
  分页读取 GitHub 运行并比对提交，读不到或无法归类的运行都会阻断发布；上述三点已经排除旧发送者，这些读取只增加失败点。
- **保留实时旧接收者清单与旧入口拒绝的复核**：切换时已经核对，具名旧接收者已删除；每次部署重复这些检查同样只增加失败点。

## Consequences

- 新版本不再需要私有切换声明；私有仓库中的声明文件不再被读取，删除它由私有部署仓库另行处理。
- 账本被替换或清空时边界记录随之消失，所有无记录的 tuple 都会被拒绝；恢复须经评审的变更，审批、私有声明或环境变量都不能代替。
- 新记录沿用已有的三字段 `no-prior-attempt` 格式，含 ADR-0065 实现的较旧执行器仍能解码。
- 原执行器跟随 App 版本时，更早的 tag（含 v0.1.25）仍要求声明。后续派发按 ADR-0069 取执行器。
- 删除 `deploy/ack/production-preflight-cutover.ts`、`deploy/ack/production-preflight-legacy-evidence.ts` 及只服务它们的执行器与测试代码；
  具名退场、原发送者闭合恢复与账本的 `unknown` 处理不受影响。

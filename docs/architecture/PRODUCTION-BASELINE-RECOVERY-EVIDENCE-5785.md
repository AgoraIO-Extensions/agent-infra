# 生产恢复证据核对

本页记录 #5785 所涉旧生产链的离线证据和当时的接续条件。历史约束见 [工程 Spec §10.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1044-旧生产-apply-的效果与终态) 和 [#5758 确认设计](PRODUCTION-BASELINE-CONFIRMATION-5758.md)。原材料不足以进行生产消费。[旧链暂停](SPEC-ai-native-development-workflow.md#部署目标与授权)期间不执行下列恢复步骤。

## 原生 Actions 时间线

历史读取要求原来的 15 次和 49956852088/1 全部出现，并核对 attempt、Plan、跳过作业、产物和执行器。成功锚点为 49325066018/1。部署修正仍指向 49718697384/1。验证 49956852088/1 时，三个跳过作业报告的开始时间比结束时间晚一秒，与实际执行 Plan 的时间字段分别核对。第一份独立 Verify 必须晚于新增验收 attempt 的终点。

| 验收 run | 回执 ZIP | 公开回执可确认 |
| --- | --- | --- |
| 49443420597/1 | 16834713022 | r176，accept 退出 1，0 个 subject，具名日志引用。原核验定位到创建任何 Agent 或 Task 前的主体检查 |
| 49462625882/1 | 16844185132 | r176，accept 退出 1，0 个 subject，具名日志引用。原队列观察未能确定业务执行停止点 |
| 49478174823/1 | 16850642032 | r176，accept 退出 1，1 个 subject，3 个模板通过，具名日志引用 |
| 49699318331/1 | 16954734013 | r176，accept 退出 1，1 个 subject，Claude 和 Pi 通过。原核验逐项确认四模板均收到 HTTP 202 |
| 49956852088/1 | 17072837575 | r176，accept 退出 1，Plan 作业 153982093415 执行，Claude 和 Pi 通过，具名日志引用。其余模板的受理与终态仍需各自原件 |

49443420597/1 的受保护日志由原验收人核为
`TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED`。其冻结执行器在两项只读主体检查任一失败时抛出该错误。
原日志仍不能区分这两项，后续复查的 HTTP 401 属于后续请求。49462625882/1 只保留队列和公开回执核对，实际停止点、受理、事务、异步及裁剪影响待补证。49699318331/1 的四项受理分别绑定原 Session 和 Execution。其两笔失败的终态记录不能挪给新增验收。
[49443420597 主体核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/5637#issuecomment-7721976710) ·
[冻结主体检查](https://github.com/AgoraIO-Extensions/agent-infra/blob/f3d5be717a693bfe8623683a2f55da77a1126c47/deploy/ack/task-acceptance-provision.ts#L108-L118) ·
[49462625882 队列观察](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630#issuecomment-7723489395) ·
[49699318331 原受理核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7733546240)

49956852088/1 的 Plan 步骤为 2026-12-17 02:10:11–02:23:51 UTC，执行器为
`a054697715152b0a82ff8ccac145ec3c497e8fec`。ZIP 的 SHA-256 为
`10d7de4bdf969267d2045907034268d0fe69e15af395aa8f30b57e723604965d`。
冻结执行器在 Plan 中调用业务验收，失败后仍可能写日志并按 UID 与资源版本条件裁剪旧日志。
[新增 attempt](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/49956852088/attempts/1) ·
[已公开的验收证据](PRODUCTION-BASELINE-CONFIRMATION-5758.md#新增验收运行)

## 写入域和剩余原件

| 域 | 已核对与接续条件 |
| --- | --- |
| 安装、Helm、采用 | 用原成功 Apply、权威历史 UID 和资源版本、原 r176 归档与挂载、运行镜像及两次独立 Verify 绑定。需要完整历史审计才能排除删除重建、裁剪和替换。 |
| #4630 暂存历史 | r161–166 是有条件删除，r170 是同 UID 更新，r171–176 是创建。逐对象核对正式批准计划原字节、两侧 namespace UID、原版本、摘要及目标审计结果。部署和回滚配置、归属对象及审计须独立证明未改签且未采用暂存记录。公开评论提供摘要，仍缺受保护计划原件和权威观察。[退役保全](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630#issuecomment-7714785663) · [刷新回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630#issuecomment-7724291352) |
| 三次 Apply 的预检结果 | 首笔停在专属历史分支追加的 gate，之前一次结果 PATCH 仍有歧义。后两笔进入 deploy 后在末次普通回读 403 停止，额外 PATCH 与其完整命令边界冲突。两次 GET 用 Kubernetes 审计时间与独立请求时钟排序，至少需要对象 UID、版本、服务端响应及完整提交链。 |
| 普通回读 | 实际入口的历史适配器无权威普通回读记录。须取得逐笔请求及下游事务，或在全部实际版本、时段、副本、调用方、路由、两库、重试、子事务、异步分支闭合等效证明。末次 403 只约束对应兑换。已受理请求的最终持久效果、旧返回来源及实际采用仍缺证。 |
| 业务验收、两库和异步终态 | 各次缺独立请求、调用方和实际目标绑定。回执中的 subject 和模板计数只确认已有业务行为，无法对未返回的调用、两库或派生任务作证。逐次需要权威提交、回滚、重试及异步终态记录。 |
| 受保护对象、日志 | 回执引用要与审计中的写入和 UID/RV 相配。持续覆盖需要原日志保存、读取、枚举、条件删除及其终态。原件已裁剪或归属不明时停止。 |
| 生产测量 | 恢复筛选绑定 r176 已采用的同源结果，重测从原归档恢复。测量账本接受原 Plan 绑定的同一次执行追加。最终提交同时校验 UID、资源版本、预算和提交回读，冲突后停止。新归档仅纳入当前结果和原采用的 r176。 |

## 复跑

```bash
node --test --test-name-pattern='fixed history|production queue|release and Daily|staging' \
  tests/production-baseline-confirmation.test.mjs tests/production-baseline-staging-history.test.mjs
node --test --test-name-pattern='#5785' \
  tests/production-deploy-1.test.mjs tests/production-deploy-2.test.mjs tests/production-deploy-3.test.mjs \
  tests/ack-preflight-attempts.test.mjs
```

原生公开 ZIP 可以逐个按上表工件编号读取。例如
`gh api --cache 5m repos/AgoraIO-Extensions/agent-infra/actions/artifacts/17072837575/zip > receipt.zip`。
先用 `shasum -a 256 receipt.zip` 核对，再用 `unzip -p receipt.zip deploy-receipt.json` 读取。
正反例使用合成 Kubernetes 和 Actions 原生形态，只证明软件路径和拒绝边界。

受保护 Plan、Apply 写前和一次消费后分别重读同一历史。验收日志先保存，再枚举主位置和适用的回落位置。重取按对象 UID、资源版本和创建时间核对连续性。冻结执行器保留最多 30 份，按创建时间和名称排序，仅接受与排序结果和 UID、资源版本前置条件一致的普通日志删除。原证据日志保留。每笔已受理请求须绑定唯一的 Worker 结果及两库记录。通过结果须在保存前已观察到，依赖的数据库事务须早于该观察，独立可证的异步清理可晚于 Plan。

暂存刷新需要同一批准文件下的完整批次。批准范围取原计划文件，计划复核和两个完成回执给出批次时段；每次写入核对 ACK 记载的主体、授权决定、请求和响应。v161–166 逐条条件删除，v167–169 核对前后不变，v170 原位更新，v171–176 先创建带计划标记的空 Secret，再用预留对象的 UID 和资源版本写入正式载荷。前后完整 Secret 清单须包围实际写入，现存对象须核对原生读回和写后计划标记。目前可读取原生时间线和可归属的 ACK 事实。缺少普通回读、验收事务或暂存批次原件时，恢复入口拒绝生成可消费的 Plan。

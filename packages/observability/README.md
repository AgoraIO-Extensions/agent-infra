# Platform 运行观测边界

`startObservability` 输出 Pino JSON 日志；配置 OTLP/HTTP 地址后，同时导出 OpenTelemetry Trace 和 Metric。未配置地址时，导出明确禁用，运行日志仍可用。输入只接受固定的阶段、结果和故障代码，以及受限关联元数据；正文、附件、思考、凭证和原始错误不属于输入契约。

每次启动持有独立的 Trace 与 Metric provider；并发实例和关闭后重启分别导出到各自配置的 OTLP 地址，不注册进程全局 provider。`status().enabled` 只表示本实例已配置并创建导出器，不代表 collector 已收到数据；`status().state` 区分 `active`、`closing` 和 `closed`。关闭开始后新 `record` 不再读取输入或调用 provider，并计入 `droppedLogs`；导出失败由 `exportFailures` 单独报告。

| 指标 | 单位 | 标签 | 计数边界 |
| --- | --- | --- | --- |
| `agent_platform_operations_total` | 次 | `service`、`stage`、`outcome`，可选 `operation` | 阶段拥有者确认结果后调用一次 `record`；重放消费者须先按持久操作、尝试和事件标识去重。 |
| `agent_platform_operation_duration` | ms | `service`、`stage`、`outcome`，可选 `operation` | 阶段拥有者提供一次已确认耗时；缺失时不记录。 |
| `agent_platform_resource_count` | `1`，当前数量 | `service`、`kind` | 阶段拥有者从权威运行状态采样后调用 `observeResource`；同种类只保留最新值，不按事件增量累加。 |

`observeResource` 只接受非负安全整数和固定 `kind`：`sse_connections`、`sse_pending_events`、`task_waiting`、`outbox_pending`。未收到快照的种类不会输出零值；收到明确的零值才输出零。每个实例最多保留上述四种最新值，样本超过三个 Metric 导出间隔后停止观测，下一次可信采样才恢复。该 Gauge 使用 delta 聚合以避免 SDK 在无新观测时继续导出过期值；现有阶段计数器保持原聚合方式。真实 API/Worker 必须定期从各自权威状态采样，包内不读取 Store、SSE 或 PostgreSQL。过期停止输出只表示本进程没有新样本，不能证明下游查询后端已经删除旧时间序列。

`service`、`stage` 和 `outcome` 均为封闭集合。`operation` 只在 `operationRef` 属于封闭集合 `operationalMetricOperations`（队列发现、`drain.*` 投递分阶段、Sandbox 调谐与 SSE 入口）时出现，用于按投递分阶段统计耗时（#3378）；其他操作引用不进入指标。请求、Trace、Agent、Conversation、Execution、其他操作和尝试引用只进入受控日志与 Trace，不作为指标标签。请求、Trace、Agent、Conversation 和 Execution ID 仅接受平台生成的 UUID；操作与尝试引用须来自可信持久事实，包内仅接受 1-128 字符、字母或数字开头且其余为字母、数字、`.`、`_`、`:`、`-` 的值。格式校验不证明引用来源可信；外部请求头和任意文本不得作为观测关联值。不符合格式的关联值会被省略，非法阶段、结果或耗时会被丢弃并计入 `status().invalidRecords`。

`record` 只记录调用方已确认的阶段结果。`durationMs` 进入耗时直方图；当前 Span 在采集时创建并结束，其自身时长不是该阶段的实际耗时。业务 `traceId` 仍是受控关联属性；持久会话 outbox 另存有界的 W3C `traceparent`（仅 ID 与 flags）。Worker 对合法 context 建立独立的 root span，并用 SpanLink 关联发起请求，不把异步等待计算进 API span；缺失或格式错误的 context 会忽略并开新的 root span。context 永远不作为身份或授权依据，重试共享原持久 context 但由 attempt/operation 区分。

Conversation Worker 在已有 dispatch use case 返回决定后记录一次带实测耗时的 `task_dispatch`：`accepted` 为 `completed`，`busy` 为 `waiting`，`retry` 为带 `TASK_UNAVAILABLE` 的 `failed`，`unknown` 为 `unknown`，`rejected`/`stale`/`already_completed` 为 `rejected`。已排期的重试另带 `protocolCode`，取值是写入 Store attempt event 的同一个有界原因码（例如 `RUNTIME_ROUTE_STALE`、`SESSION_SANDBOX_UPDATING`），只进入日志与 Trace，不作为指标标签（#3960）；Store 或转移失败未排期的重试不带原因码。`operationRef` 只使用 Store 提供的固定 operation 名称；item ID 不进入日志或指标标签。dispatch 抛出异常时记录 `failed`，遥测采集失败仍由 Worker 原有错误处理和重试语义决定。未装配 observability 时不产生该阶段记录。

Conversation Worker 在已有 durable queue discovery 返回至少一个会话任务后记录一次 `task_wait/completed`，耗时是该次 Store discovery 的实测等待时间，`operationRef` 固定为 `conversation.queue.find`；空页面、只有 sandbox maintenance 的页面和下一次 poll 的 timer sleep 不产生事件。Store discovery 失败记录一次带 `TASK_UNAVAILABLE` 的 `task_wait/failed`，然后继续抛出原错误交给既有 discovery/retry 处理。该阶段只记录批次等待，不写入 item、Conversation 或 execution ID；遥测采集失败不会改变 Worker 的投递、重试或停止语义。

Workload Worker 在部署装配完成或失败时记录一次 `workload` 启动结果；每次既有 reconciliation Store 写回前的状态步记录一次带实测耗时的 `workload` 结果。正常状态步为 `completed`，带 `failureCode` 的 `rejected`、`cleaning` 或 `failed` 状态为 `failed`，分别使用固定的 `WORKLOAD_RECONCILIATION_FAILED` 或 `WORKLOAD_HEALTH_CHECK_FAILED`；Store/调谐依赖不可用使用 `WORKLOAD_UNAVAILABLE`。阶段和代码是封闭集合，Agent、request 和 trace 关联只进入受控日志/Trace，不进入指标标签；采集异常不会改变原有调谐、写回、重试或关闭语义。

Platform API 与 Conversation Worker 的 queue sampler 只消费 Store-owned 的 bounded resource snapshot。Store 在 read-only transaction 中设置 `statement_timeout = 2000ms`，返回两个 durable queue counts 和本次读取的 `queryDurationMs`；时长被限制在 `0..2000ms`，输出不包含 SQL、参数或业务正文。成功读取记录一次 `dependency/completed`，固定 `operationRef=platform.resource_snapshot`；连接、取消、超时、非法计数或其他读取失败记录一次带 `DEPENDENCY_UNAVAILABLE` 的 `dependency/failed`，耗时同样有界。Store 的数据库适配边界还对 API/Worker 使用的 postgres.js 查询统一计时；超过阈值时记录一次 `dependency/completed`、固定 `operationRef=store.query` 和有界耗时，查询结果、异常和事务语义保持不变。平台 API 还从真实 SSE stream 入口采样 `sse_connections` 与写入中的 `sse_pending_events`，只统计当前进程，连接关闭和写入完成均幂等扣减；未建立或无积压时只有可信的零值才输出。Worker 的 `conversation.queue.find` 阶段保留固定 operationRef 和有界 duration，并额外输出兼容的 `conversation.queue.find.slow` 摘要；不记录 SQL、参数、ID 或正文，不把慢查询写入高基数标签。慢查询阈值默认 250ms，可由 `AGENT_INFRA_SLOW_QUERY_THRESHOLD_MS` 配置，范围为 1–2000ms。PostgreSQL checkout pool active/idle/waiting 没有可信的 postgres.js 公开计数，因此本票不输出这些 kind；后续 Aliyun 或其他数据库适配沿用 Store seam。

## HTTP 与已持久事件 Adapter

`@agent-infra/observability/http` 的 `createHttpObservability(telemetry)` 是 Hono middleware，须在路由前注册。每个请求生成独立的 UUID `requestId`、`traceId`，并在配置的观测实例中生成 server-owned W3C `traceparent`；`currentRequestMetadata()` 在该请求的 await 链内返回同一只读上下文，请求结束后及其后续异步任务返回 `undefined`。`traceParent` 是内部非枚举字段，不会进入业务响应；接入方的 `requestMetadata` 须消费该上下文，不能另行生成或采信外部 header。

HTTP 只记录一次响应头建立阶段的结果与实测耗时：2xx/3xx 为 `completed`，4xx 为 `rejected`，5xx 或未被应用处理的异常为 `failed`。不读取 URL、header、body 或原始 error。流式响应返回后的传输耗时、连接数、积压与断流须由实际流入口另行采样；本 middleware 不声称这些数据已获得。

`@agent-infra/observability/worker` 的 `createObservedConversationEvents({ transaction, telemetry }, options)` 保持 Core `ConversationEventUseCaseV1` 的输入、决定和错误契约。它复用原事务 Port，由 Core 校验输入、既有事实及持久返回值后才观测。每个 `accepted` 记录一次 `result_persist/completed`，只表示事件保存已确认，不表示任务业务成功；连续正文与思考增量通过 `persistBatch` 在一个事务内保存时，整批只记录一次 `operationRef=drain.persist_batch` 的结果与耗时（#3378）；`replayed`、`stale` 不重复记录。保存或持久返回值确认失败记录受限 `PERSISTENCE_UNAVAILABLE`，再抛出原 Core 错误；采集失败不改变原决定、事务或 cursor ACK。

模型/工具只记录同一事务历史中该 operation/attempt 的首个持久 `completed`、`failed` 或 `unknown`，不在内存中新增去重权威。恢复确认未知结果、Connection 元数据修订及同事件重放不再计数；合法新 attempt 单独计数。`intent`、`started` 不冒充终态，耗时只使用事实中已提供的值；未获得的时间、原始故障、工具/模型名与 Connection 内容均不补值或进入观测输出；模型用量仅按下列指标约定消费。

`recordModelUsage` 导出 `agent_platform_model_tokens_total`，仅使用 `service` 和固定 `kind=input/output/cached_input` label；缓存输入是输入的子集，不能将三种值相加为总 Token。模型/工具名、主体、操作引用与正文不进入该指标或新增日志/Trace。只读取提供的非负安全整数，缺失字段不补零，已知零可观测。

原事件消费者在同一锁定事实历史中按 operation/attempt/usage 字段判断首次出现，事务确认后才调用该方法。重放、stale 和持久失败不新增；未知恢复可补首次获得的字段，已观测字段和原终态不重计。新 attempt 单独统计，消费者重建仍从原历史去重，不维护额外缓存。指标表示首次持久确认的已知字段观测，不作账单权威；进程退出与 exporter 故障可能丢失遥测，不能宣称跨进程 exactly-once 导出。旧仅提供 `record` 的调用方保持兼容，完整正式进程 telemetry 对象直接支持用量消费。

Issue #962 提供基础消费者 Adapter。实际进程装配、collector、[获准模板](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)及 Connection 验收、SSE/资源采样、查询与告警继续按各自 Issue 的实际证据验收；用量消费不证明真实 Codex 或 Connection 全链通过。

Trace 队列最多保留 512 个 Span，每批最多导出 32 个；Trace 和 Metric 各最多并发一个 OTLP 请求，导出超时为两秒，`close()` 最多等待五秒。关闭超时后不再发起新的导出，状态保持 `closing`，直到 SDK shutdown 真正结束才变为 `closed`；此前已发出的请求仍受各自的导出超时约束。日志目的地阻塞或报错时，后续日志会丢弃并计入 `status().droppedLogs`。同步采集异常计入 `status().captureFailures`，导出回调只记录失败次数和时间，不记录原始错误。故障计数需要独立的进程健康入口；故障中的 exporter 无法可靠导出自己的故障指标。

## 分阶段耗时统计

[阶段时延工具](../../tests/stage-latency.mjs)汇总受理、认领、授权、准备、路由、提交、事件持久化、首字、终态和渠道送达各阶段的 n/p50/p90/max。
用获准的只读身份，在同一环境选择目标 Worker 和数据库。下例从仓库根目录运行，需要 Bash、jq 和已选定的只读 PostgreSQL service。
在[本机记录目录](../../docs/agents/development-harness.md#本机状态与回执)下新建独立子目录，仅保留分析所需的受限字段。

```bash
set -euo pipefail
umask 077
sample_dir=$(mktemp -d "${RECORDS:?}/stage-latency.XXXXXXXX")
kubectl --kubeconfig "${ACK_KUBECONFIG:?}" -n "${NAMESPACE:?}" logs \
  "deployment/${WORKER_DEPLOYMENT:?}" --since=30m |
  jq -Rc 'fromjson? | objects | select(.msg == "operation" and (.executionId | type == "string")) |
    {msg,executionId,time,durationMs,stage} + (if has("operationRef") then {operationRef} else {} end)' \
  > "$sample_dir/worker.log"
PGSERVICE="${PGSERVICE:?}" psql -X -v ON_ERROR_STOP=1 -tA -v minutes=30 \
  -f tests/stage-latency.sql > "$sample_dir/facts.json"
node tests/stage-latency.mjs --logs "$sample_dir/worker.log" --facts "$sample_dir/facts.json"
```

多副本时单个 Pod 的日志只覆盖部分执行，按原实例和时间窗口核对覆盖面。对外只报告脱敏汇总。

受理→认领取首次授权开始时间，包含等待 Sandbox 就绪的时间；`terminal_persist_lag` 是 Runtime 产生终态事件到 Platform 保存它的间隔。

# ADR-0057：官方 SDK 优先，以 Hermes 为基线统一消息渠道行为

## 状态

设计随 [#4590](https://github.com/AgoraIO-Extensions/agent-infra/pull/4590) 合入，关联 [Spec #4580](https://github.com/AgoraIO-Extensions/agent-infra/issues/4580) 与
[文档任务 #4582](https://github.com/AgoraIO-Extensions/agent-infra/issues/4582)。
本 ADR 修订 [ADR-0033](0033-in-flight-messages-wecom-ordering-and-streaming-progress.md) 的企微默认模式、
附件合并窗口、`/new`、流式收口与主动最终结果取舍；既有 Web 默认、持久等待和 supplementary 幂等责任保留。
[契约任务 #5075](https://github.com/AgoraIO-Extensions/agent-infra/issues/5075) 更新长连接展示，并修订
[ADR-0026](0026-show-model-reasoning-as-conversation-content.md) 的企微投影。

## 背景

企微已有官方 SDK，但输入合并、忙时消息与回复生命周期仍分散在平台自有逻辑中，未来渠道容易重复维护。
Hermes 提供相近的交互行为，然而其 Adapter、共享 Base、busy 与 stream consumer 依赖宿主配置及会话设施，
不能直接视为独立稳定的 TypeScript 渠道 SDK。移植行为需要持续维护，不能承诺零维护。

## 决策与权威

- 保持 TypeScript。当前企微继续精确固定 `@wecom/aibot-node-sdk@1.0.7`，连接、认证、ACK 与媒体协议优先交给官方 SDK。
  SDK 不负责平台业务授权、Conversation/Execution 和最终交付判断；不另写一套底层 WebSocket 协议。
- 企微绑定的传输模式在绑定或配置时确定，Worker 按当前绑定运行，不提供长连接与回调之间的运行时热切换。
  更换模式按绑定变更处理，并重新完成对应的协议与能力验证。
- SDK 未覆盖的交互行为按下述固定 Hermes 源码移植到 Platform Core 的同一 Channel 内部模块。
  入口负责协议接入与装配，Store 提供用例事务，不新增空 workspace package、渠道微服务或第二套执行器。
- 企微先采用，未来获准 IM 复用共用行为并分别核查成熟 SDK 与真实能力；本次不接入新渠道。
  不引入 Python sidecar、完整 Hermes Runner、OpenClaw 宿主兼容层或其他未经确认的渠道快捷命令。

产品以 PRD 为准。下表列出设计来源与操作入口，适用范围见[文档依据](../../AGENTS.md#source-of-truth)。

| 来源 | 内容 |
| --- | --- |
| [平台 PRD §10.3、§10.5](../prd/PRD-agent-platform-M1.md#103-企微会话) | IM/Web/API 默认、个人当前会话模式、停旧清队、历史与用户结果去向 |
| [工程 Spec §12.5](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#125-执行中消息的补充指令与排队)、[§14.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#142-企微) | 策略/持久批次、跨轮次前驱、旧内容关闭、累计流、唯一最终结果及能力门禁 |
| [Runtime HLD §8.1（冻结参考）](../architecture/HLD-agent-runtime-M1.md#81-消息与命令幂等) | 原子受理/stop、lease/fence、取消屏障、未知接受结果与真实终态 |
| [企微部署](../architecture/WECOM-text-deployment.md#共用执行与回复) | 装配、固定提示、分传输的窗口/主动能力证据和验收资源 |
| [CONTEXT](../../CONTEXT.md#渠道会话) | 渠道绑定、渠道会话、忙时模式等领域词汇 |

## 固定来源与采用范围

Hermes 基线为提交 `ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea`。下表是行为来源映射，
不是已完成移植、上游测试通过或真实企微验收的声明：

| 来源 | 采用或对照内容 |
| --- | --- |
| [wecom/adapter.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/adapter.py#L112) | 长片段判定、文本/附件静默默认值及合并；具体阈值统一见工程 Spec §14.2.4 |
| [platforms/base.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/platforms/base.py#L2419) | 共享合并、刷新定时器、flush 所有权与 dispatch 取消竞态；上游没有持续输入下的总等待保证，平台需另行固定并验证上限 |
| [session_busy_controls.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/session_busy_controls.py#L45)、[run_busy.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py) | interrupt/steer/queue 与 reset；平台 `/busy` 参数接口由 PRD 确定，不宣称复刻上游全部聊天命令 |
| [streaming.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L20)、[stream_consumer_transport.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer_transport.py#L425) | 每 Turn 固定回复上下文、累计帧、pending ACK 跳帧、final 收口/取消竞态；乐观成功及异常主动回退不直接采用 |
| [send_queue.py](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/send_queue.py#L14) | 普通/控制发送预算；上游常数是实现策略，真实供应商额度须另验 |
| [官方 SDK 1.0.7 发布元数据](https://registry.npmjs.org/@wecom%2faibot-node-sdk/1.0.7)、[官方仓库](https://github.com/WecomTeam/aibot-node-sdk) | 固定 SDK 公共接口、ACK/stream/媒体能力；方法存在不证明当前目标可主动发送 |

未选用的替代方案：Chat `4.45.0` 与 `@agentor/chat-wecom@0.1.3` 在模拟协议中缺少 native stream、
最终发送 ACK 和逐消息回复上下文；修补这些缺口仍需自行维护。
其[固定源码](https://github.com/DemoMacro/agentor/blob/6248fcc6b09821cfc2fb7bc50ef16eec1526e756/packages/chat-wecom/src/adapters/bot-websocket.ts)
仅作为该版本的选型依据，不否定未来升级后的重新评估。
官方 `@wecom/wecom-openclaw-plugin@2026.10.30` 依赖 OpenClaw 宿主路由、回复与 runtime，
其[固定发布包](https://registry.npmjs.org/@wecom/wecom-openclaw-plugin/-/wecom-openclaw-plugin-2026.10.30.tgz)
不构成可直接接管本平台 Channel 的独立 SDK。

## 企微长连接回复生命周期

固定 Hermes 提交沿用上文。对照配置为流式开启、企微 `low`、`show_reasoning=false`、
`thinking_progress=false`、`stream_keepalive_enabled=false`。`low` 关闭工具进度、中途助手说明、
长任务周期通知与忙时回执明细。普通忙时回执和 steer 回执仍启用。中文文案以固定上游中文 locale 对照。
独立回调和自建应用沿各自传输契约验证，Web、Task API 和 Runtime 持久事件沿原契约验证。

下表记录固定源码、上游可观察结果和平台目标。实跑输出来自固定提交的 Gateway/企微 Adapter、
合成输入与受控发送或时钟。只归一化 ID、时间戳及资源名，保留次数、内容、final 标志和相对顺序。
表中平台目标需按各自实现与实测结果核实。

| 切片与场景 | 固定上游依据及结果 | 平台可观察预期 |
| --- | --- | --- |
| 正常文本 · 首 token 前 | [企微 seed 与 typing](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L321-L370)。实跑第一帧为 `finish=false`、内容 `<think></think>`，尚无正文。typing 调用不产生额外帧 | 获准受理且达到执行顺序后原消息出现一次原生等待，不额外发普通消息；首个正文 token 后用同一 req_id 与 stream_id 累计更新 |
| 正常文本 · 累计、慢 ACK 和 final | [帧及 ACK](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L89-L143)、[收口与上限](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L235-L343)。实跑正文依次为 `答案🙂`、`答案🙂。`，相同 final 追加 U+200B | 前一 ACK 未回时跳过或合并中间帧，恢复后只发最新累计正文；有界等待后最多一次 final。沿用 20,480 字节上限、UTF-8 码点边界与现有 85 中间帧预算，长连接为相同 final 保留 U+200B 所需的 3 字节 |
| 正常文本 · 思考隐藏 | [独立 reasoning 路由](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_turn_runner.py#L550-L560)、[Agent 增量清洗](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/agent/stream_delivery.py#L362-L396)、[Gateway 再过滤](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer_think.py#L18-L101)、[固定标签](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/agent/think_scrubber.py#L18-L29)。实跑分片 `<Th`、`ink>隔离样本</th`、`ink>答案🙂`，只有 `答案🙂` 进入正文 | 按工程 Spec §14.2.4 累计已确认可见的正文并暂存歧义后缀。跨片段确认闭合块后继续累计标签后的正文，普通文字在可判定或收尾时释放。独立推理摘要和原始推理不进入用户帧 |
| 正常文本 · 完成正文清洗 | [完成规则](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/agent/agent_runtime_helpers.py#L422-L442)、[完成态调用](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/agent/turn_final_response.py#L297-L303)、[终帧取值](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer.py#L776-L790)。实跑 `请使用 <think> 标签` 原样进入中间帧，终帧为 `请使用 标签` | final 和主动发送取完成态清洗后的权威正文。按工程 Spec §14.2.4 隐藏已匹配的嵌套及交错块，再按固定源码顺序清洗边界处未闭合思考块、孤立思考标签及支持的工具调用标记；原流终帧用完成正文覆盖增量投影 |
| 正常文本 · 工具、无更新和长暂停 | [企微档位](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/adapter.py#L848-L866)、[档位默认](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/display_config.py#L18-L76)、[保活与重复过滤](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L197-L233)。关闭保活时不会靠重发文本刷新窗口 | 首帧后等待、工具运行和正文暂停均不生成计时、阶段、重复帧或额外说明；连接心跳不产生聊天消息，下一段可见正文恢复累计更新 |
| 控制与终态 · 入队、变位、出队 | [普通文字 queue 分流](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_inbound.py#L824-L847)、[持久入队](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_inbound.py#L1320-L1350)、[FIFO 推进](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py#L117-L141)。实跑普通文字 queue 的忙时出站为空；处理位次变化与推进没有对应文案。上游独立 [`/queue` 命令](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py#L1216-L1230)的 depth 属于命令回执 | 普通文字 queue 静默入队；具备活跃执行且进入通用 queue 回执分支的非文字消息和明确失败的 steer 可按部署说明发一条排队回执。位次变化无出站，出队直接建立原生等待。排队超时和取消按平台实际状态提示 |
| 控制与终态 · 补充、打断 | [分支处理与回执](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py#L875-L945)、[30 秒抑制](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py#L1026-L1062)、[执行结束清零](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/session_state.py#L59-L62)、[中文 locale](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/locales/zh.yaml#L740-L767)。实跑先确定分支，再发一次中文回执。引导成功为“⏩ 已引导至当前运行。你的消息将在下一次工具调用后送达。”，转排队为“⏳ 已排队至下一回合。当前任务完成后我会回复。”，打断为“⚡ 正在中断当前任务。我很快就会回复你的消息。”。实跑同会话在第 0 秒发首条，第 10 秒同一执行省略回执，第 20 秒新执行发首条 | 按部署说明在可靠受理并明确分支后回复，成功补充不另起正文，待核实沿原操作恢复。30 秒只抑制同一活跃 Execution 的普通回执，随执行结束清零；上游引导的工具时机或打断后的快速回复承诺改用平台已知事实 |
| 控制与终态 · 完成、空结果、失败 | [空流收尾](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer.py#L1002-L1028)、[失败及空响应区分](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_turn_persistence.py#L120-L161)。实跑常规空流只有 seed 和 `finish=true` 的 `✅`；重开段无正文时依是否已开泡选择空终帧或静默 | 正常答案收口一次。成功空结果用协议占位关闭已经打开的常规流，不计为答案正文，也不主动补发占位；有已确认结果文件时沿 File Authority 处理。失败用平台已持久的分类和恢复指引结束等待，不把模型故障当作成功空答 |
| 控制与终态 · 交互、取消、停止与 `/new` | [交互边界](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer.py#L405-L459)、[取消收尾](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/stream_consumer.py#L1100-L1117)、[忙时控制](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/run_busy.py#L1193-L1215)、[新会话文案来源](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/gateway/slash_commands_session.py#L289-L362)。上游切段释放等待，审批后只发送一次最终结果，澄清答复后可开新流。停止或重置后确认，重置可附宿主元数据 | 仅覆盖已有交互边界。等待用户期间关闭生成指示。只有可重开流的澄清类继续生成时才重开；审批类边界在结束后仅走获准的结果路径。取消/停止在获准路径收尾。`/new` 发一条与真实停止状态匹配的确认，不再发旧轮业务内容，新轮按前驱门禁等待 |
| 长任务 · 安全截止和结果去向 | [330 秒定义及计算](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L300-L319)。keepalive 关闭实跑中，流龄 329 秒提交原流 final，330 秒拒绝原流 final 并返回回退判定 | 观察供应商截止较短与本地 330 秒各自命中，并检查重启不重置。按工程 Spec 从安全截止前 30 秒开始收口检查，已就绪的业务终态优先，窗口说明先提交时原流不再发业务终态。下列临界用例固定预期。只向已验证且仍授权的目标交付一次尚未发送的原任务结果，否则提示回平台查看 |
| 长任务 · 不确定交付与复核 | [ACK 超时与版本冲突](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L112-L128)、[final 处理](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/plugins/platforms/wecom/streaming.py#L241-L258)。上游允许部分乐观成功或回退 | ACK 缺失、断线或竞争无法证明未提交时保持 `unknown`，晚 ACK 和重启复用原决策。不得调用另一发送路径补发；授权、租约、轮次与文件发布状态每次发送前复核 |

思考边界对照经过固定版本的 Agent 增量清洗、Gateway 和企微 Adapter，在发送入口捕获帧并回已受理 ACK。
输入、出站正文和终帧用 JSON 字符串表示，省略固定的 `<think></think>` 首帧。测试在每段增量后观察出站。

| 合成输入分片 | Hermes 实跑出站正文 | 平台目标出站正文 | Hermes 实跑终帧 |
| --- | --- | --- | --- |
| `["前文", "<ThInK>隔离样本</think>", "正文🙂"]` | `["前文", "前文正文🙂"]` | `["前文", "前文正文🙂"]` | `"前文正文🙂\u200b"` |
| `["前文<Th", "InK>隔离样本</think>正文🙂<thought>隐藏</THOUGHT>尾段"]` | `["前文", "前文正文🙂尾段"]` | `["前文", "前文正文🙂尾段"]` | `"前文正文🙂尾段\u200b"` |
| `["İstanbul<Th", "InK>隔离样本</think>正文"]` | `["İstanbul", "İstanbul正文"]` | `["İstanbul", "İstanbul正文"]` | `"İstanbul正文\u200b"` |
| `["前文</th", "ink> <think>隔离样本</think>后文"]` | `["前文", "前文后文"]` | `["前文", "前文后文"]` | `"前文后文\u200b"` |
| `["前文</think> <Th", "InK>隔离样本</think>正文"]` | `["前文", "前文正文"]` | `["前文", "前文正文"]` | `"前文正文\u200b"` |
| `["前文\n  ", "<Th", "ink>隔离样本", "</think>正文"]` | `["前文\n  ", "前文\n  <Think>隔离样本", "前文\n  <Think>隔离样本正文"]` | `["前文\n  ", "前文\n  正文"]` | `"前文\n  正文"` |
| `["前文<think>隔离样本", "</think>正文"]` | `["前文<think>隔离样本", "前文<think>隔离样本正文"]` | `["前文", "前文正文"]` | `"前文正文"` |
| `["请使用 <think> 标签", "说明规则"]` | `["请使用 <think> 标签", "请使用 <think> 标签说明规则"]` | `["请使用 "]` | `"请使用 标签说明规则"` |

平台在跨片段缩进和行内跨片段闭合的用例中，终帧分别为 `"前文\n  正文\u200b"` 和 `"前文正文\u200b"`，因为同正文已在流内发出。其余终帧与上游一致。

同一固定链路的嵌套对照如下。平台三例中间帧均为 `["前文", "前文后文"]`，终帧均为 `"前文后文\u200b"`。

| 合成输入分片 | Hermes 实跑出站正文 | Hermes 实跑终帧 |
| --- | --- | --- |
| `["前文<think>外层样本甲<think>内层样本乙", "</think>外层样本丙", "</think>后文"]` | `["前文<think>外层样本甲<think>内层样本乙", "前文<think>外层样本甲<think>内层样本乙外层样本丙", "前文<think>外层样本甲<think>内层样本乙外层样本丙后文"]` | `"前文外层样本丙后文"` |
| `["前文<think>外层样本甲<thought>内层样本乙", "</thought>外层样本丙", "</think>后文"]` | `["前文<think>外层样本甲<thought>内层样本乙", "前文<think>外层样本甲<thought>内层样本乙外层样本丙", "前文<think>外层样本甲<thought>内层样本乙外层样本丙后文"]` | `"前文后文"` |
| `["前文<think>外层样本甲<thought>内层样本乙", "</think>相交样本丙", "</thought>后文"]` | `["前文<think>外层样本甲<thought>内层样本乙", "前文<think>外层样本甲<thought>内层样本乙相交样本丙", "前文<think>外层样本甲<thought>内层样本乙相交样本丙后文"]` | `"前文相交样本丙后文"` |

部分闭合与字符等价用例保留原始帧。部分闭合同名块在平台中间帧只出 `"前文"`，终帧保留 `"前文仍待闭合"`。
原始行首未闭合标签被另一范围覆盖时，平台中间帧只出 `"前文"`，同正文终帧为 `"前文\u200b"`。
Unicode 等价标签单段用例在平台发 `"前文后文"`，拆分用例先发 `"前文"` 后发 `"前文后文"`，同正文终帧均追加 U+200B。

| 合成输入分片 | Hermes 实跑出站正文 | Hermes 实跑终帧 |
| --- | --- | --- |
| `["前文<think>外层样本<think>内层样本", "</think>仍待闭合"]` | `["前文<think>外层样本<think>内层样本", "前文<think>外层样本<think>内层样本仍待闭合"]` | `"前文仍待闭合"` |
| `["前文<think>外层\n<thought>内层", "</think>相交样本丙"]` | `["前文<think>外层\n", "前文<think>外层\n相交样本丙"]` | `"前文相交样本丙"` |
| `["前文<reaſoning>合成样本</reasoning>后文"]` | `["前文<reaſoning>合成样本后文"]` | `"前文后文"` |
| `["前文<reaſ", "oning>合成样本", "</reasoning>后文"]` | `["前文<reaſ", "前文<reaſoning>合成样本", "前文<reaſoning>合成样本后文"]` | `"前文后文"` |

完整工具块内的未闭合边界随工具块清除。闭合的属性标记及自闭合标记保留块外正文，真实未闭合的行首属性标记仍保留截尾边界。
下表记录固定 Hermes 的原始结果。本组平台对照针对权威终帧。

| 合成输入分片 | Hermes 实跑出站正文 | Hermes 实跑终帧 | 平台目标终帧正文 |
| --- | --- | --- | --- |
| `["前文<tool_call>工具样本<think>外层\n<thought>内层", "</think></tool_call>后文"]` | `["前文<tool_call>工具样本<think>外层\n", "前文<tool_call>工具样本<think>外层\n</tool_call>后文"]` | `"前文后文"` | `"前文后文"` |
| `["前文<think>外层\n<thought type=\"sample\">内层</thought>", "</think>后文"]` | `["前文<think>外层\n<thought type=\"sample\">内层", "前文<think>外层\n<thought type=\"sample\">内层后文"]` | `"前文后文"` | `"前文后文"` |
| `["前文<think>外层\n<thought/>内层", "</think>后文"]` | `["前文<think>外层\n<thought/>内层", "前文<think>外层\n<thought/>内层后文"]` | `"前文后文"` | `"前文后文"` |
| `["前文<think>外层\n<thought type=\"sample\">内层", "</think>隐藏尾段"]` | `["前文<think>外层\n<thought type=\"sample\">内层", "前文<think>外层\n<thought type=\"sample\">内层隐藏尾段"]` | `"前文隐藏尾段"` | `"前文"` |

属性开标签和带空白闭标签的交错样例，平台两例中间帧均为 `["前文", "前文后文"]`，同正文终帧均为 `"前文后文\u200b"`。

| 合成输入分片 | Hermes 实跑出站正文 | Hermes 实跑终帧 |
| --- | --- | --- |
| `["前文<think>外层\n<thought type=\"sample\">内层", "</think>隐藏尾段", "</thought>后文"]` | `["前文<think>外层\n<thought type=\"sample\">内层", "前文<think>外层\n<thought type=\"sample\">内层隐藏尾段", "前文<think>外层\n<thought type=\"sample\">内层隐藏尾段后文"]` | `"前文隐藏尾段后文"` |
| `["前文<think>外层\n<thought>内层", "</think>隐藏尾段", "</thought >后文"]` | `["前文<think>外层\n", "前文<think>外层\n隐藏尾段", "前文<think>外层\n隐藏尾段</thought >后文"]` | `"前文隐藏尾段</thought >后文"` |

同一固定上游通过 Agent、Gateway 和企微 Adapter 实跑以下合成分片。平台列记录实际发送入口的正文目标，
首帧空 think 与终帧相同正文的 SDK 标记沿用上文规则。闭标形似文本位于真实思考块内时保持隐藏，
行内残缺属性只在权威完成释放字面正文，原文行首残缺开标沿用未闭合截尾。

| 语法边界 | Hermes 实跑中间帧 | Hermes 实跑终帧 | 平台中间帧 | 平台终帧正文 |
| --- | --- | --- | --- | --- |
| 带属性的形似闭标 | `["前文<think>思考开头", "前文<think>思考开头</think mode=\"sample\">隐藏尾段", "前文<think>思考开头</think mode=\"sample\">隐藏尾段后文"]` | `"前文后文"` | `["前文", "前文后文"]` | `"前文后文"` |
| 带斜杠的形似闭标 | `["前文<think>思考开头", "前文<think>思考开头</think/>隐藏尾段", "前文<think>思考开头</think/>隐藏尾段后文"]` | `"前文后文"` | `["前文", "前文后文"]` | `"前文后文"` |
| 行内残缺属性双引号 | `["前文 <thought note=\"字面说明 ", "前文 <thought note=\"字面说明 后文"]` | `"前文 <thought note=\"字面说明 后文\u200b"` | `["前文 "]` | `"前文 <thought note=\"字面说明 后文"` |
| 行内残缺属性单引号 | `["前文 <thought note='字面说明 ", "前文 <thought note='字面说明 后文"]` | `"前文 <thought note='字面说明 后文\u200b"` | `["前文 "]` | `"前文 <thought note='字面说明 后文"` |
| 完整属性引号内的形似行首开标，带孤立闭标 | `["前文示例 <think note=\"a>\n", "前文示例 <think note=\"a>\n后文"]` | `"前文示例 <think note=\"a>\n后文\u200b"` | `["前文示例 "]` | `"前文示例 普通后文后文"` |
| 完整属性引号内的形似行首开标 | `["前文示例 <think note='a>\n"]` | `"前文示例 <think note='a>"` | `["前文示例 "]` | `"前文示例 普通后文"` |
| 原文行首残缺属性，带闭标 | `["前文\n<think note=\"x>隐藏", "前文\n<think note=\"x>隐藏后文"]` | `"前文"` | `["前文\n"]` | `"前文"` |
| 原文行首残缺属性，无闭标 | `["前文\n  <think note='x>隐藏"]` | `"前文"` | `["前文\n  "]` | `"前文"` |

固定 Hermes 和平台终帧对照覆盖原文行首、范围投影和已完成的属性引号。形似闭标的引号内出现闭标时，
平台仅发送 `前文` 和 `前文后文` 两个累计正文帧；固定 Hermes 在中间帧仍输出思考样本和尾段。

| 原文语法与清洗组合 | Hermes 实跑终帧 | 平台终帧正文 |
| --- | --- | --- |
| 已结束属性引号，缺少标签结束符 | `"前文"` | `"前文\n<thought note=\"a>b\" 字面后文"` |
| 先前完整引号有角括号，当前残缺引号没有 | `"前文"` | `"前文\n<thought note='a>b' suffix=\"字面后文"` |
| 同行前置思考块删除 | `"前文"` | `"前文\n<thought note=\"x>字面后文"` |
| 同行前置工具块删除 | `"前文"` | `"前文\n<thought note=\"x>字面后文"` |
| 外层思考范围覆盖原文行首的残缺开标 | `"前文隐藏尾段"` | `"前文"` |
| 完整工具包含被覆盖的原文行首 | `"前文后文"` | `"前文后文"` |
| 形似闭标的完整引号含闭标 | `"前文隐藏\">隐藏尾段后文"` | `"前文后文"` |
| 缺少结束符的形似闭标，其引号含闭标 | `"前文\"隐藏尾段后文"` | `"前文后文"` |
| 缺少结束符的开标，其引号含完整标签对 | `"前文\n<thought note=\"\" 普通后文\u200b"` | `"前文\n<thought note=\"<think>字面</think>\" 普通后文"` |

属性赋值与普通撇号的实跑对照在同一固定 Hermes 链路取得。平台中间帧继续累计已确认的字面内容，
属性值中可能成为标签的后缀在确认前暂存。

| 语法边界 | Hermes 实跑中间帧 | Hermes 实跑终帧 | 平台中间帧 | 平台终帧正文 |
| --- | --- | --- | --- | --- |
| 普通撇号之间有完整思考块 | `["前文 <thought isn't a tag ", "前文 <thought isn't a tag  user's 正常后文"]` | `"前文 <thought isn't a tag  user's 正常后文\u200b"` | `["前文 <thought isn't a tag ", "前文 <thought isn't a tag  user's 正常后文"]` | `"前文 <thought isn't a tag  user's 正常后文"` |
| 普通撇号之间有真实闭标 | `["前文<think>隐藏开头", "前文<think>隐藏开头</thought isn't a tag ", "前文<think>隐藏开头</thought isn't a tag  user's 正常后文"]` | `"前文 user's 正常后文"` | `["前文", "前文 user's 正常后文"]` | `"前文 user's 正常后文"` |
| 未加引号的形似闭标后持续送出普通正文 | `["前文 </think note=示例", "前文 </think note=示例，接下来是第二段清楚的正文。"]` | `"前文 </think note=示例，接下来是第二段清楚的正文。\u200b"` | `["前文 </think note=示例", "前文 </think note=示例，接下来是第二段清楚的正文。"]` | `"前文 </think note=示例，接下来是第二段清楚的正文。"` |
| 完整引号的形似闭标后持续送出普通正文 | `["前文 </think note=\"样本\"", "前文 </think note=\"样本\"普通后文，明天温度继续上升。"]` | `"前文 </think note=\"样本\"普通后文，明天温度继续上升。\u200b"` | `["前文 </think note=\"样本\"", "前文 </think note=\"样本\"普通后文，明天温度继续上升。"]` | `"前文 </think note=\"样本\"普通后文，明天温度继续上升。"` |
| 暂存残缺值内可能形成标签的后缀 | `["前文 </think note=\"字面", "前文 </think note=\"字面\"> 后文"]` | `"前文 </think note=\"字面\"> 后文\u200b"` | `["前文 </think note=\"字面", "前文 </think note=\"字面<think>示例</think>\"> 后文"]` | `"前文 </think note=\"字面<think>示例</think>\"> 后文"` |

在带空白赋值的单引号值内出现闭标时，Hermes 实跑终帧为 `"前文’'>隐藏尾段后文"`，平台终帧为 `"前文后文"`。

合法属性名的以下样例在固定 Hermes 的 Agent、Gateway 和企微 Adapter 实跑。平台中间帧均为
`["前文", "前文后文"]`，终帧正文为 `"前文后文"`。Hermes 的增补平面样例在 Unicode 字符前分片，
平台另外在每个 UTF-16 位置分片，包含该字符的两个码元之间。

| 语法边界 | Hermes 实跑中间帧 | Hermes 实跑终帧 |
| --- | --- | --- |
| U+00B7 用作开标属性名续字符 | `["前文<think a·b=\"sample\">思考样本", "前文<think a·b=\"sample\">思考样本后文"]` | `"前文<think a·b=\"sample\">思考样本后文\u200b"` |
| U+203F 用作开标属性名续字符 | `["前文<think a‿b='sample'>思考样本", "前文<think a‿b='sample'>思考样本后文"]` | `"前文<think a‿b='sample'>思考样本后文\u200b"` |
| 中点属性值引号内的闭标 | `["前文<think>隐藏", "前文<think>隐藏</thought a·b=\"示例\">隐藏尾段", "前文<think>隐藏</thought a·b=\"示例\">隐藏尾段后文"]` | `"前文\">隐藏尾段后文"` |
| 下连线属性值引号内的闭标 | `["前文<think>隐藏", "前文<think>隐藏</thought a‿b='示例'>隐藏尾段", "前文<think>隐藏</thought a‿b='示例'>隐藏尾段后文"]` | `"前文'>隐藏尾段后文"` |
| 增补平面字符用作属性名首字符 | `["前文<think ", "前文<think 𐐀=\"sample\">隐藏", "前文<think 𐐀=\"sample\">隐藏后文"]` | `"前文<think 𐐀=\"sample\">隐藏后文\u200b"` |
| 增补平面字符用作属性名续字符 | `["前文<think attr", "前文<think attr𐐀=\"sample\">隐藏", "前文<think attr𐐀=\"sample\">隐藏后文"]` | `"前文<think attr𐐀=\"sample\">隐藏后文\u200b"` |

属性识别向前扫描原文，对同时属于 XML 名称和分隔空白的字符只保留可达语法状态。
已识别的引号继续保护其中的字面标签，原文位置继续用于终帧清洗。

长任务临界用例使用固定时钟、健康发送链路、明确 ACK，且已验证原目标主动能力。供应商截止晚于本地 330 秒，
流龄 300 秒时已有部分正文且终态未就绪。平台预期以当前累计正文和窗口结束说明发送唯一的原流收口帧，
流龄 310 秒就绪后发送一次主动业务结果。若终态在流龄 300 秒的收口决策前已提交，则原流直接发送业务终帧，
没有窗口说明或主动业务结果。供应商可用截止更早时，对其截止执行同样的提前量和竞争规则。

后续正常文本、控制与终态、长任务各按表中对应行比较同一组合成输入的出站 trace。
固定 SDK 对 ACK 的可区分性及实测提醒见[企微部署](../architecture/WECOM-text-deployment.md#共用执行与回复)。
实际原生等待和安全窗口在当前绑定上取证，真实客户端证据与软件对照分别记录。

## 平台保留差异

| Hermes 基线或实现选择 | 平台取舍及原因 |
| --- | --- |
| pairing/allowlist/profile、可共享线程 | 公司身份、Agent 使用权及群/线程按发送者隔离仍由平台服务端解析；Connection 独立授权不变，见 [Connection PRD §6](../prd/PRD-connection-M1.md#6-principalconsumer-与授权) 与 [HLD](../architecture/HLD-connection-M1.md) |
| shared durable admission 与 legacy 内存 pending 并存 | 复用 Platform DB 的唯一 Execution FIFO、stop 与跨轮次前驱；不用纯内存接受替代可靠受理 |
| 换行、缩进与 think 开启标签跨分片时，基线将思考正文短暂发到企微 | 平台继续识别仅含缩进的当前行，在中间帧隐藏该块并保留闭合后正文。例外仅适用于上表边界。[取舍记录](https://github.com/AgoraIO-Extensions/agent-infra/issues/5076#issuecomment-7409185813) |
| 完整的行内 think 开标签到达时，上游先发出有歧义的内容，匹配闭标签可能在后续片段才到达 | 依[平台 PRD §10.3](../prd/PRD-agent-platform-M1.md#103-企微会话)先显示已确认可见的前文。暂存后缀直至能判定，过滤确认的思考块，完整交付其余普通正文。字面文字可在收尾交付。上表保留上游实跑帧及平台时机差异。[契约核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/5076#issuecomment-7413347214) |
| 上游非嵌套配对可能在内层闭合后提前显示外层内容，或在交错闭合时保留重叠内容 | 按工程 Spec §14.2.4 在中间帧和终帧隐藏已配对范围的并集，保留范围前后的正文。[契约核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/5076#issuecomment-7414275102) |
| 本地媒体缓存与宿主凭证 | File Authority 及 Worker-only 加密凭证继续生效，不向模型或 Runtime 交付原始渠道凭证 |
| final ACK 超时/版本冲突的乐观成功，普通被动异常尝试主动发送 | 无可靠受理证据保留 unknown，不盲目重发；同一业务回复的被动/主动 final 互斥 |
| 流式安全阈值、可选 keepalive 及进程内发送预算 | 不充当官方窗口或群聊主动能力证明；窗口与业务期限分离，实际能力须绑定目标及配置修订验证 |
| 短消息重定向、按下次工具调用承诺送达与上游子代理／压缩状态 | 平台使用已确认的 stop 屏障、已验证的 supplementary 接受状态和持久 FIFO；回执只描述这些可核实事实。不以内部模型进度推断送达时机 |
| 首次忙时引导、启动卡滞的分钟提示与 `/new` 的模型/宿主提示 | 平台已有 `/busy` 用法与分类失败提示；不加上游宿主专有命令、准备耗时或随机提示。等待中的停旧与待核实保留平台固定说明 |
| 收口窗口和回复字节预算 | 平台为确保仍可告知结果去向，沿用安全截止前 30 秒的收口提前量；相同 final 预留零宽字符字节，原生 seed 纳入现有 85 个中间帧总预算。供应商不支持主动路径时指向平台保存的结果 |
| 非 TUI 默认 interrupt | 仅改变企微及后续 IM 默认；Web 补充优先、API 有界等待和现有部署单元不变 |

## 验证与维护后果

按固定输入/输出 trace 对照合并、忙时控制、累计流和 final 行为；时间、随机 ID 和路径规范化，
批准的平台差异单独断言。升级同时审阅 shared Base、busy、consumer 与企微 plugin，联动修复不能只移植一半。
复制或实质移植代码时保留上游 [MIT 版权及许可](https://github.com/NousResearch/hermes-agent/blob/ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea/LICENSE)，SDK 与第三方依赖另核许可。

文档评审只解除权威冲突。后续实现需通过持久事务、崩溃恢复、跨主体负向和固定协议对照检查；
长连接、显式机器人回调和自建应用分别按部署说明留真实私聊/群聊、主动范围、时窗及限额证据；每种传输使用各自的绑定或验收环境，不要求同一安装运行期间热切换。
模拟通过不表示已部署或终端送达。
连接移交/回退保留原输入、前驱和发送账本，不能让旧代码清空新状态后继续处理。

# p3 后置普通差异

[差异校验](preview-ordinary-diff.ts)描述同一受保护 `deploy` 入口在初装成功后另行核准的一次普通配置差异。1.0 只在实登后、Codex 启用前确有需要时办理，不能和初装合成一次写入。差异记录固定上一笔成功 Apply 的 run/attempt、创建者、namespace 与 installation UID、Helm revision、应用 SHA、普通包、材料和 manifest 摘要、普通 diff digest、用途以及严格的 start/end 窗口。摘要和 digest 都从前后实际包内容重新计算，调用方提交的摘要不能单独放行。

配置来源写入前使用旧来源的 UID/RV 做条件回读。来源写回后，deploy-input binding 保存新的来源 UID/RV。独占预留、投递和 Apply 前各自重新解析记录、检查来源身份和时间窗。任何过期、前序不匹配、来源替换、缺字段、重绑定、重叠或回执不完整都会 fail-closed。

普通差异最多有一个 `ordinary` 阶段。批准记录在后续采用和撤下的包中原样保留，直到独立回收完成。
普通阶段不能夹带候选采用，候选采用或撤下也不能夹带普通文件变化。
[原阶段解析](preview-p3-sequence.ts)与[发布守卫](p3-release.mjs)仍有不同的前序要求，不能假设省去或插入一段就能通过。
原多款顺序只供历史回读。按 [#6045](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045) 完成 Codex 撤下后，
独立核实恢复、普通差异收回和末版临时授权撤销，不进入其他模板。

正常和中止收尾都必须回读原 UID、写回后实际 RV 和原创建者条件，确认回收结果。原 RV 只用于来源写入前的 CAS，写回成功后采用新的实际 RV，避免要求一个已经消耗的版本号。模块只做离线结构与回读校验，不连接 Harbor、私有远端、真实集群或凭据。实际 Helm revision、Apply 回执、业务停点和现场回退仍需独立发布与验收会话取证。

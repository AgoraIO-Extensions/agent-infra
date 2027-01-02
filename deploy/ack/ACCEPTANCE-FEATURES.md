# 文件与 Skill 验收

`createAcceptanceFeatures` 由原 `accept` 调用方装配。传入已核实的 Owner、所选环境和模型设置、现有请求与会话接口，以及同一份取消控制。材料适配器从该环境读取 FileLimits 和附件名单，按指定的 `0600` 权限更新附件名单。

- `ensureFeatureAgent` 查完分页并核实同名 Agent 的独有归属。已有 Agent 清理旧 Skill 后按当前状态启动。没有可复用 Agent 时，先查同名申请。新申请沿用候选预览的幂等键并等待审批。原 p3 组合模式使用同次通过的 Codex Agent，见[组装说明](ACCEPTANCE-JOURNEYS.md)。
- `filesJourney` 按原顺序处理部署、Agent、Web 渠道三级 FileLimits。Agent 未在附件名单时，仅更新本次已选配置并返回待提交和重新部署的结果。上传从已就绪的会话读取有效限制，使用绑定当前文件和路径的未过期授权。文件可用后才发送带附件的消息。
- `skillsJourney` 生成合成 Skill，以 `PRIVATE` 发布并安装到当前 Owner。在 Agent 当前版本按原修订号绑定，校验已同步的原版本和只读应用回执。Agent 滚动就绪后打开会话，核对持久回复。

结果沿用原阶段、时长、SSE 诊断和布尔判定。受理状态未知时保留原请求语义，取消后停止后续请求。由外层验收流程收集结果和清理会话。

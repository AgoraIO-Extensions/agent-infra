# Task 验收与原任务回查

生产 Task 验收读取当前 Helm 存储中指定 revision 的已部署 values。OIDC 证据绑定有效的公开 origin 和真人 Owner，运行镜像绑定发布的四个模板 digest 与该 revision 的 ImageCache。执行器传入 lane、发布、身份和日志存储位置。

正常生产验收先以真人 Owner 的凭据回读自己和验收 Agent 的归属，再以专用应用凭据核对授权并执行 OpenCode、Codex、Claude 和 Pi 的 Task。每个结果都要具备对应 Execution 的真实模型事件、持久回复、运行镜像和原始授权记录。回执的 `subjectCount` 与 `primarySubjectVerified` 表示业务主体检查结果。真人 Owner 的身份核对仍作为独立检查，现场签收仍按原验收规则记录。

回查使用原运行和尝试号，只读取部署身份权限范围内的原 Plan 回执。原 202、提交键、Agent、Session 和 Execution 的哈希必须同时对应选定版本、revision 和 OIDC 回执。原样本的第二主体记录仍可读取。属于其他主体的 Task 保留失败原因，其内容不通过当前凭据读取。

新 Task 的接纳响应不确定时保留原提交键。预览检查点先持久化已确认的 202 和原句柄，再开始轮询。只有本轮已确认接纳且未完成的 Task 可以在取消预算内提交取消。公开结果只包含模板结论、哈希和受限错误阶段，原始句柄留在保护范围内。

本段提供 `runProductionTaskAcceptance` 的可调用路径，并复用现有预览检查点和 Task 旅程。生产命令入口、私有输入装配、运行日志写入及发布现场验证仍需接续。

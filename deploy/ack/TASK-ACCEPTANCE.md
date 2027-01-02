# Task 验收与原任务回查

旧生产链的 Task 冒烟受[部署范围](../../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)约束。它读取当前 Helm 存储中指定 revision 的已部署 values。OIDC 证据绑定有效的公开 origin 和真人 Owner，运行镜像绑定发布的四个模板 digest 与该 revision 的 ImageCache。执行器传入 lane、发布、身份和日志存储位置。

[原 Task 套件](task-acceptance-evidence.ts)先以真人 Owner 的凭据回读自己和验收 Agent 的归属，再以专用应用凭据核对授权并执行 OpenCode、Codex、Claude 和 Pi 的 Task。每个结果都要具备对应 Execution 的真实模型事件、持久回复、运行镜像和原始授权记录。回执的 `subjectCount` 与 `primarySubjectVerified` 表示业务主体检查结果。真人 Owner 的身份核对仍作为独立检查，现场签收仍按原验收规则记录。

回查使用原运行和尝试号，只读取部署身份权限范围内的原 Plan 回执。原 202、提交键、Agent、Session 和 Execution 的哈希必须同时对应选定版本、revision 和 OIDC 回执。原样本的第二主体记录仍可读取。属于其他主体的 Task 保留失败原因，其内容不通过当前凭据读取。

新 Task 的接纳响应不确定时保留原提交键。预览检查点先持久化已确认的 202 和原句柄，再开始轮询。只有本轮已确认接纳且未完成的 Task 可以在取消预算内提交取消。公开结果只包含模板结论、哈希和受限错误阶段，原始句柄留在保护范围内。

## 生产命令

下列命令由[旧生产执行器](production-deploy.ts)在已部署 revision 和发布来源核实后调用。它会创建真实业务 Task，不能用作状态查询。

```bash
node deploy/ack/production-task-acceptance-command.ts \
  --deployment-root /path/to/selected-deployment --env prod
```

入口从所选部署目录读取 lane、安装绑定与 OIDC 原据，从调用方提供的私有文件读取所选发布及 Task 输入。
沿用生产执行器已提供的 kubeconfig、Helm revision、运行与尝试号、部署身份和状态目录。
集群 UID、分址 Helm 历史和工作负载 namespace 安装须一致，业务请求才会开始。

Task 阶段结束时，stdout 依次输出一行回执 JSON 和原格式的 `receipt: <绝对路径>`。
回执位于 `AGENT_INFRA_STATE_DIR/acceptance/prod-task-*/receipt.json`，本次回执目录权限为 `0700`，文件权限为 `0600`。
`SIGINT` 和 `SIGTERM` 触发 Task 旅程取消并保留失败回执。通过退出 `0`，Task 失败退出 `1`，前置目标检查失败退出 `2`。
调用方继续使用受保护的运行日志接收回执，并在验收后回读部署 revision。

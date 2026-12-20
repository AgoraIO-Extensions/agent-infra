# accept 附件材料

附件流程在服务端核对当前功能 Agent 归属后，以本轮已选部署根、环境、Agent ID 和取消 signal 创建 `createAcceptanceFeatureFiles`。适配器提供 FeatureFiles 使用的三个回调。

- `readDeployment()` 读取所选环境的 `.secrets/<env>/config/api/file-deployment.json`。支持生产 `prod` 和预览 `p1` 至 `p5`。名单须为当前用户拥有的 0600 普通文件。
- `readLimits()` 在确认名单已有当前 Agent 且自读取以来保持一致后，读取同环境的 `environments/<env>/file-limits.json`。附件流程校验并采用策略。
- `writeDeployment(input, 0o600)` 对照初始名单，只接受把当前 Agent 追加到首个服务一次的更新。使用同目录私有锁与原子替换，在提交前再次核对文件内容、身份和访问权限。源文件变化、锁冲突、目标异常和取消均按固定错误结束。

名单更新遵守平台读取限制。首个服务最多 1024 个 Agent，写入的 UTF-8 JSON 含缩进与末尾换行，大小最多 1 MiB。超过任一上限时，适配器以 `ACCEPTANCE_FILE_DEPLOYMENT_LIMIT_EXCEEDED` 拒绝更新，名单保持原样。

名单更新后，本轮附件流程停在名单阶段。由原负责人提交环境改动，完成部署后再执行验收。适配器只访问本地所选材料，错误只包含固定代码。

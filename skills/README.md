# Skill Hub project sources

[镜像固定包](../deploy/runtime/skills/README.md)由部署交付。仓库的[发布](../.agents/skills/release/SKILL.md)和[验收](../.agents/skills/acceptance/SKILL.md)指引供开发协作使用。
这两类文件都不能当作 Hub 已安装或新会话执行成功的证据。

这里保存可提交到 Skill Hub 的项目快照源。它们不是固定 Runtime `extraRoot` 包；发布必须通过已授权的 Skill Hub 项目快照流程，生成不可变 ZIP、manifest、来源证明、扫描回执和签名。

- [`agent-builder`](agent-builder/README.md) 的[操作说明](agent-builder/SKILL.md)从 Compose 或授权代码仓库生成 Dockerfile 与受限 multi-service YAML，并经 Pull Request、镜像 Digest 和平台 API 创建或升级 Agent。

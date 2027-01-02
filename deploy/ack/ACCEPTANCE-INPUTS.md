# 交互式验收的只读输入

[交互式验收命令](ACCEPTANCE-COMMAND.md)把部署根、已选环境、原命令参数和环境变量交给 `readAcceptanceInputs`，
并启用 `sourceSelection`。若 p2–p5 或生产实际需要浏览器，通过 `sourceSelection.browser`
传入独立核验的浏览器工作树与完整提交。p1 使用受保护 main 的派单工作区，并核对同一通用 chart、
完整 HEAD 和干净工作树。无需浏览器的兼容路径可省略浏览器位置。原直接传 `worktree` 的调用契约保留。

模块要求 `--env` 与已选环境相符，只从该根读取对应 values、模板配置和部署身份记录。
已有身份记录若包含 `origin`，必须与本次 HTTPS 源一致。只在显式绑定且无需停止 Agent 时核定
`source.bindingSourceSha`。已指定发布文件时从发布的 source 获取，文件错误即拒绝。
没有发布文件时才读取所选环境旧 lane 的 source。p1 的派单提交可以与发布提交不同。
调用方应在登录及授权写入前调用 `source.verifyCurrent()`，复查选定的 values、工作树和绑定来源。
验收编排仍由当前受保护执行器运行。

`selection` 保留[原多模板默认值](ACCEPTANCE-COMMAND.md#codex-与原有验收工具)、模板子集、文件及 Skill、浏览器、保留、仅停止和显式绑定的参数。
正式运行使用该选择与 `relayKey`，模型配置由模板会话消费。功能验收仍使用 Codex 的模型配置。
仅停止时无需选取模型。

`identity.state` 区分已绑定与待绑定。已绑定的 `boundOwnerId` 来自部署记录。
OIDC 的普通运行使用该身份作为预期值，显式绑定使用原 `AGENT_INFRA_OWNER_USER_ID`。
预期身份仍须由登录适配核验。待绑定结果只能交给独立的显式绑定流程。
兼容登录从原凭据引用读入账号，OIDC 跳过兼容凭据。托管模式传递原 run、attempt 和 kubeconfig 引用，
实际浏览器、连接和取消仍由已有模块管理。

凭据和 Relay Key 引用接受绝对的自有私有 JSON 文件和可选 JSON Pointer。合法的 `~0`、`~1`
和数组位置沿用。拒绝重复键、无效指针、权限错误及叶文件链接。错误仅返回固定码。
账号、Relay Key、身份和文件引用只供调用方使用，禁止记录到日志或回执。
本模块不执行登录、绑定、网络操作、验收或回执写入。

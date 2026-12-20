# 交互式验收步骤组装

`createAcceptanceJourneys` 为 `runAcceptance` 组装模板、浏览器和文件或 Skill 步骤。
受保护入口为两者传入同次验收的环境、HTTPS origin、已绑定 Owner、所选步骤和取消上下文。
省略模板选项时按运行器默认顺序验收 Codex、Claude、OpenCode 和 Pi。只验收文件或 Skill 时传空模板列表。
模板与功能 Agent 只读取各自参与的模型。浏览器步骤启用时传入所选 App 工作树和本次私有证据目录。

模型候选、会话、文件和 Skill 操作使用已验证的 Owner 传输。Agent 创建、启动和就绪回读
使用本次临时 API 凭据，通过同一 origin 的普通 HTTPS 传输处理。步骤沿用同一 Owner 原对象、
运行时间戳和取消上下文。浏览器只处理本次模板验收的对应 Agent，并交回该模板的浏览器结论。

文件步骤核实本次功能 Agent 后，从调用方提供的 `filesForAgent` 获取已有文件输入接口。
只验 Skill 时不访问附件名单或 FileLimits。验收签收、临时凭据撤销、已授权 Agent 清理和最终回执
由验收运行器与受保护入口按原规则处理。

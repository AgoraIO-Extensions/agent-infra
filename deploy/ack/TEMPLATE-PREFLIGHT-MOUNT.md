# 模板预检的 SDK 挂载核验

可信调用方将已选 SDK 计划、来源、最终渲染和本地结果读取器传给 `verifyTemplatePreflightMount`。未选 SDK 时传入 `kind: "no-sdk"`，函数直接返回。

SDK 调用须明确声明是否来自受保护 Apply。受保护 Apply 传入已核 proof 的来源及账本的 `includes` 和 `completed`。同一份 profiles 字节用于核查所有纳入计划的留存目标及最终挂载。任何纳入计划的目标未获完成证明时拒绝。涉及受保护原据的测量由调用方提供既有 authority。只有同源结果时使用 `same-source`，现有校验器仍拒绝缺少原据授权的留存记录。

单独核验挂载使用 `mode.kind: "archive"`，传入绝对归档路径和所选容量输入摘要。核对唯一归档、来源、容量摘要及 profiles 原字节。所读每份容量、验证和候选证据也必须与归档中对应条目的原字节匹配。

运行状态核验使用 `mode.kind: "live"`，沿用本地结果。把此函数调用作为 `verifyTemplatePreflightLive` 的 `verifyMount` 回调。挂载失败时，运行核验在读取 profiles、写入普通回读或读取 Worker 之前结束。保留现有四类 SDK 错误，其余失败只返回 `PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID`。

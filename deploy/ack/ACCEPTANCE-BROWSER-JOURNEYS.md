# Owner 浏览器验收

`acceptance-browser-journeys.ts` 提供[交互式 `--browser`](ACCEPTANCE-COMMAND.md) 的可调用流程。调用方按所选模板传入
API 结果、选定的 App 工作树、受信 HTTPS 来源、私有证据目录和验收取消对象。OIDC 路径传入由
`signInEmployee` 核验的 Owner。流程在打开页面前核对员工来源及 Owner 角色。兼容路径传入调用方已验证的会话 Cookie
和解析地址，由流程创建独立 Chromium。

API 未通过的模板停在 `open`。通过后，在新页面发送一次原 READY 请求。仅采纳选定 Agent 的创建回执和本次
会话的消息受理回执。截图前核对当前页面和本次执行的持久化回复，并确认 UI 显示 READY。失败回执保留阶段、
已知 HTTP 状态及脱敏错误。成功截图以私有权限写入 `<模板>-owner.png`。

每个模板结束时关闭为它创建的页面。独立浏览器由本流程关闭，已核验 Owner 的浏览器和原页面由调用方管理。
本地专项使用合成 Owner、浏览器请求和回执，与共用执行器接线及现场验收分开。

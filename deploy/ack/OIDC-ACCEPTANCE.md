# 真人 OIDC 验收接口

`signInEmployee` 从验收输入接收应用 origin、预期员工 ID 和浏览器入口。每位员工有独立的 Chromium 上下文。可由本机 Chrome 启动，也可由宿主传入的 `desktop` 启动。引导登录完成后，通过浏览器内的同源会话请求核对员工 ID。

`oidcAcceptanceTransport` 为现有验收会话提供 `request`、`authenticatedHeaders` 和 `openEvents`。HTTP 请求和事件流留在已核验的 Chromium 上下文。应用请求拒绝跨源和跳转，Cookie 由浏览器管理。事件传输接收主帧响应，现有解析器按已确认的 `Last-Event-ID` 和原超时预算续传。

读取可以取消。同一页面上的其他请求仍可继续。已经发出的写入按生命周期等待结果，浏览器与宿主资源由 `closeAcceptanceBrowsers` 关闭。

[交互式登录](ACCEPTANCE-LOGIN.md)按所选环境装配浏览器和桌面。合成验证由独立 Chromium 上下文和本机回环服务提供，使用 `AGENT_INFRA_TEST_REAL_OIDC_BROWSER=1` 启用浏览器专项。

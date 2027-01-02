# 受控 Browser Capability 验收站点

发布方用 Node.js 24 从固定源码启动。每个实例服务一个小写 UUID 格式的合成 run。
CLI 默认绑定 `127.0.0.1:8080`，端口 `0` 用于随机分配本地端口，
`SIGINT` 和 `SIGTERM` 会关闭监听。

```sh
node tests/local-real-e2e/browser-acceptance-test-site.ts "$run_uuid" "${port:-8080}"
```

受信调用方可以给 `createBrowserAcceptanceTestSite(runId, record, options)` 传入
同步 operator 回执函数，并自行启动返回的 Node HTTP server。
CLI 将相同回执按 JSON Lines 写到 stdout，首行 `listening` 包含 `runId` 和实际 `port`。
托管时将允许的测试用户和 sandbox 访问范围绑定到部署方的现有受控入口。
网页地址为 `<部署方核实的 HTTPS origin>/runs/<run-uuid>`，保留原路径及响应头。
run 和页面 marker 都是公开关联值，访问授权由该入口提供。
只部署到隔离候选验收，使用合成输入和合成文件；重启会清空动作与结果状态。

| 路径（相对 `/runs/<run-uuid>`） | 流程 | operator 回执（均含 `runId`、`event`） |
| --- | --- | --- |
| 基础页、`GET /value` | 点击 **Show test value**，显示本 run 随机值 | `click` 含 `clickCount`、`valueSha256` |
| `GET /files`、`GET /files/download` | 核对截图中的 **Page marker**，下载固定的 `download.txt` | `files-opened` 含 `marker`；`download` 含 `marker`、`bytes`、`sha256`、`resultPath` |
| `POST /files/upload`、`GET /files/uploads/<id>` | 选择文件即上传。只收一个名为 `sample` 的 `text/plain` 文件，最多 16 KiB，multipart 请求最多 32 KiB。201 返回 `Location` 和 `ETag`，用相同引用和 `If-Match` 回读 | `upload` 含 `marker`、实际文件的 `bytes` 和 `sha256`、`resultPath`、结果表示的 `etag` |
| `GET /handoff`、`POST /handoff/<marker>/complete` | 每次打开分配一实例，每 run 最多 128 页。人工输入 `synthetic-` 加 32 位小写十六进制字符。页面清除字段，只发空 POST，随后在同一页面显示完成 marker | `handoff-opened` 含 `pageMarker`；`handoff-completed` 含 `pageMarker` 和 `completionMarker` |
| `GET /form`、`POST /form/submit`、`GET /form/results/<id>` | 按钮发实际空 POST，201 返回 `Location`、`ETag` 和 `X-Result-SHA256`。GET 原引用或携带原标签作 `If-Match` 回读 | `submission` 含 `action`、HTTP `status`、`postAttempts`、`readAttempts`；成功提交后记录 `resultPath`、`sha256`、`etag`；回读记录是否携带条件头 `conditional` |

取消或未确认的用例使用全新 run，动作后再次打开 `/form`，从独立回执核对
`postAttempts: 0`。中断用例通过受信调用方的 `options.isSubmissionReadable`
控制函数使结果 GET 暂时返回 503。恢复后对原 `Location` 回读并核对摘要、ETag 和仍为 1 的
`postAttempts`。一个实例只允许一次成功上传或提交，每个接管页面只允许完成一次。
重复成功动作的同类请求返回 409，错误 `If-Match` 返回 412。
未知路径或其它 run 返回 404，已知路径上的其它方法返回 405。

```sh
node --test tests/local-real-e2e/browser-acceptance-test-site.test.ts
pnpm --filter @agent-infra/web exec playwright install --only-shell chromium
BROWSER_ACCEPTANCE_CHROMIUM=1 node --test tests/local-real-e2e/browser-acceptance-test-site.test.ts
```

HTTP 和 Chromium 测试核对 fixture 的网页及 operator 回执。#4758 和 #4759 仍需部署方提供
实际 HTTPS origin、受控网络许可与合成样本，并由验收方在已部署候选的普通 Web 会话核对
Browser Capability、文件授权、接管与交回、确认与取消，以及原操作恢复。

# 本地浏览器开发入口

此测试工具让正式 Web、Platform API 和 Worker 使用受控开发身份联调。它不实现产品
身份服务，不创建账号、业务数据或 Workload，也不证明真实登录、模型、Connection 授权或
GitHub PR 首通。真实验收仍使用部署 IdentityAdapter 和专用测试账号。

## 配置与启动

先启动本机 Web 和 API。在仓库外创建仅当前用户可读的配置文件，使用独立开发主体的
受控 token 文件和浏览器信任的本地 TLS 证书。不能恢复已撤权的主体，不能复用或修改
已有恢复任务。token 只由此工具读取，不写进 Web 构建、URL、日志或浏览器存储。

```json
{
  "schemaVersion": 1,
  "mode": "controlled-development",
  "port": 3511,
  "browserHostname": "127.0.0.1",
  "apiOrigin": "http://127.0.0.1:3508",
  "webOrigin": "http://127.0.0.1:3001",
  "tls": {
    "certFile": "/absolute/local-development/tls.crt",
    "keyFile": "/absolute/local-development/tls.key"
  },
  "accounts": [
    {
      "name": "owner",
      "label": "开发 Owner",
      "tokenFile": "/absolute/local-development/owner-token"
    },
    {
      "name": "admin",
      "label": "开发审批管理员",
      "tokenFile": "/absolute/local-development/admin-token"
    }
  ]
}
```

配置、TLS 私钥及 token 文件必须是当前用户拥有的普通文件，权限不向其他用户开放
（例如 `0600`）；不接受文件符号链接。上游仅接受显式 loopback IP 的 HTTP/HTTPS origin，
无路径、凭证和查询参数。HTTPS 上游使用 Node 默认的证书验证。

使用 Node 24 从仓库根启动：

```bash
node tests/local-real-e2e/local-browser.ts /absolute/local-development/config.json
```

打开 `https://127.0.0.1:3511/__local/login` 选择开发身份；退出入口为
`/__local/logout`。Web 部署可将登录与退出链接指向这两个同源地址，并持续显示受控开发
标识。本工具不需要修改现有 Vite 代理；页面和资源经同一个 HTTPS origin 转发。
HMR WebSocket 不转发，修改 Web 后重新加载页面。

登录前工具用服务端 token 查询正式 `/api/v1/session`，仅成功后建立最多一小时的
HttpOnly、Secure、SameSite=Strict opaque 会话。切换或退出撤销旧会话并整页跳转到
`/agents`。退出、切换或会话到期会结束该会话已有的 API/SSE 连接。真实身份仍由 API 和
Worker 在操作时重新解析。已认证 API 的写请求还会消耗会话绑定的一次性 CSRF cookie，
并在响应中轮换下一枚 token。

申请仍必须填写模型配置。开发用的模板、模型端点、模型、推理档位和合成模型凭证必须
来自同一受控部署；此工具不注入、改写或替换业务请求，也不替用户提交申请。不要把真实
凭证改成合成值后报告真实模型成功。

按 `Ctrl+C` 只停止此浏览器入口并清除内存会话；不停止 Web/API/Worker，不删除数据。

## 验证

测试使用临时本机 HTTP 服务、临时合成 token 和 OpenSSL 生成的一日 TLS 证书；不连接
现有后端、不读取部署凭证、不创建业务数据。TLS 客户端明确信任该测试证书。

```bash
node --test tests/local-real-e2e/local-browser.test.ts
```

覆盖配置和私密文件权限、实际登录会话校验、Cookie 属性、匿名与伪造身份、Host/Origin/
CSRF 拒绝、调用方身份头与上游 Cookie 隔离、切换与退出、禁止上游重定向，以及 SSE 的
即时转发和断连取消。测试通过仅证明受控开发入口行为。

## 对话真实浏览器验收

登录入口完成后，使用专用配置运行对话旅程：

```bash
node tests/local-real-e2e/conversation-browser.mjs /absolute/local-development/conversation.json
```

对话旅程配置只保存 origin、Agent ID、测试提示词和两个浏览器主体的私有
`storageState` 文件路径；它不保存 token 正文：

```json
{
  "origin": "https://127.0.0.1:3511",
  "agentId": "agent-under-test",
  "prompt": "请返回一段可核对的结果",
  "acceptance": {
    "requireThinking": true,
    "requireResultFile": true,
    "requireSkillMetadata": true,
    "requiredSkillName": "workspace-summary",
    "requireToolOperation": true,
    "requiredToolId": "workspace-summary"
  },
  "owner": {
    "userId": "controlled-owner",
    "stateFile": "/absolute/local-development/owner-state.json"
  },
  "other": {
    "userId": "controlled-other",
    "stateFile": "/absolute/local-development/other-state.json"
  }
}
```

`acceptance` 是可选的真实链路门禁；开启后，旅程会在同一 Execution 的持久事件上
强制检查 `reasoning.delta`、`result.file`、`execution.operation` 和当前 Skill metadata。
`requireBrowserOperation` / `requireBrowserHandoff` 也可用于 Browser 任务。它们只接受
真实 API/SSE 回读，不把 Web fixture 或菜单渲染当作通过；证据文件只保存计数、哈希和
状态，不保存消息正文、Cookie 或凭证。

两个 `storageState` 必须由同一受控部署登录流程生成、属于当前用户且权限为 `0600`；
不得把 token、Cookie 或真实消息正文提交到仓库。

没有可用服务端点时，可先运行 Node 24 的配置 smoke；它只检查配置、私有文件权限和
Playwright state JSON，不启动浏览器、不访问网络，输出中的主体和 Agent 标识仅为 SHA-256：

```bash
node tests/local-real-e2e/conversation-browser.mjs --check-config \
  /absolute/local-development/conversation.json
```

输出包含 `endpointChecked: false`，不能作为页面、SSE、模型或 Connection 验收证据。

该旅程会在 Owner 浏览器中创建会话、提交文本、读取 SSE，并在回答完成后刷新页面。
它记录浏览器实际消费到的 `text.delta` 与终态 `execution.status` 帧，要求文本帧按顺序出现在
`completed` 帧之前。文本与终态分属不同网络数据块时，页面必须在终态前显示增量文本。
两者合并在同一数据块时，探针在交付数据前无法要求页面已经渲染；它等待当前回复实际显示，
并在 receipt 中明确记录 `delivery.mode=coalesced`、`renderedBeforeTerminal=false`。
这种结果不证明终态前的增量显示。两种模式都继续检查回复正文、持久化事件、刷新恢复与窄屏
布局。第二个独立浏览器主体同时请求
会话详情和 `/events` 订阅，两者必须得到 `403` 或 `404`，页面不得保留另一个主体的正文。

输出目录中的 `evidence.json` 只保存主体、会话、执行和事件 ID 的 SHA-256，以及状态码和
帧类型，不保存 token、消息正文或原始凭证。桌面和移动截图会遮盖用户消息与 assistant 正文，
只保留布局和状态证据。`modelCallVerified` 与 `connectionVerified` 默认为 `false`；受控浏览器
旅程的通过不能替代真实模型调用或 Connection 授权证据。

`apps/web/tests/conversation-live.spec.ts` 是 Playwright 的合成 fixture 测试：它在浏览器
内延迟返回两帧 SSE，专门验证提交防重、增量渲染、刷新恢复和权限失效 UI。fixture 通过不
代表部署后端、模型或 Connection 已经可用。

## 同一会话多轮检查

为配置添加后续提示词和逐轮期望答案，可在同一个 Conversation 内顺序运行 3–5 轮：

```json
{
  "prompt": "仅回复 FIRST-OK",
  "followUpPrompts": ["仅回复 SECOND-OK", "仅回复 THIRD-OK"],
  "expectedReplies": ["FIRST-OK", "SECOND-OK", "THIRD-OK"]
}
```

这些字段补充到前述完整配置中。多轮必须提供与轮数一致的期望答案；比较时只移除两端
空白，不输出答案正文。第一轮创建 Conversation，后续轮只向该 Conversation 提交消息，
每轮要求独立 Execution、对应 SSE 增量、完成状态、持久化回复、页面刷新恢复及跨主体拒绝。
第二轮失败就停止，不能把第一轮结果报告为多轮通过。

输出增加 `requestedTurnCount`、`completedTurnCount` 和 `turns`。
每轮保存失败阶段及浏览器点击到受理、首个文本帧、完成帧的毫秒数；
模型、排队、Sandbox 准备耗时未采集时为 `null`，不把浏览器总耗时当模型耗时。
`modelCallVerified` 和 `connectionVerified` 仍为 `false`，多轮检查不证明真实模型或 Connection。

受控本机服务配合真实 Chromium 的回归命令如下，只验证工具接线和失败检测：

```bash
ACK_BROWSER_FIXTURE_TEST=1 node --test tests/ack-multiturn-browser.test.mjs
```

该回归使用合成响应、临时浏览器主体和 loopback 服务，不访问 ACK、不验证真实 OIDC 登录或模型。

## 四模板浏览器发布回执

以下保留多模板套件的输入和原始回执格式。它不定义[1.0 支持范围](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)。
不能为 Codex 单款验收补跑其他模板，或用缺项、占位结果生成整套通过的回执。

`runBrowserConformanceSuite({ commit, deployment, deploymentRelease, runTemplate })`
接收从目标 Helm revision 独立取得的 `deploymentRelease`。其中
`manifests["templates-amd64"]` 提供同批发布的四个预期镜像。
`commit` 对应发布源码，`deployment` 指定 Chromium、Playwright 版本和能力修订。

`runTemplate(template, { deployment, signal })` 为每个模板运行同一套浏览器旅程，
从实际部署及会话回读 `template`、`imageDigest`、`release`（发布的 `source` 和可选
`version`）、浏览器版本、能力修订及检查证据。生成的 V2 回执用
`validateBrowserConformanceReceipt(receipt, deploymentRelease)` 复核。
历史 V1 回执使用单参数调用，沿用原单镜像规则。

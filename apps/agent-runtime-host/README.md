# Runtime Host Connection 安装接收

先区分[实际运行通道](../../packages/agent-runtime/README.md)与[按需关联、使用者授权](../../docs/prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)。
下文的 Skill Hub 投射、[受保护候选的固定 Skill](../../deploy/runtime/skills/README.md#paseo-固定-connection-结果包)和 Connection 安装各自核验。

## Skill Hub Applied 装配

Runtime Host 只消费 Worker 生成的 `AGENT_INFRA_RUNTIME_SKILL_HUB_BINDING`。该环境值是受
部署控制的有界 JSON，包含 Agent/Agent Version、配置修订、generation、Skill projection 和
对应的 `synced` `SkillHubSyncBindingV1`（含 Applied receipt）。Host 启动时重新校验这些字段，
并只从固定只读挂载 `/opt/agent-infra-skill-hub` 构造 `.agents/skills/<name>` 目录；不接受
Web、Owner、URL、调用方路径或单独的 projections。环境值缺失或任一 revision、generation、
digest、grant、身份或重复项不一致时，Skill directory 保持不可用并 fail closed。

Worker 必须在写入并确认 Applied receipt 后再把该 envelope 放入 Workload Desired；部署配置
不得自行拼接或覆盖 binding。受控 projection fixture 不能证明真实会话已加载或执行 Skill。

Host 启动时可消费部署批准的私有文件 export，随后使用已有标准 MCP reader。
完整信任、秘密保护、发布与失败规则以
[工程 Spec §13.5.5](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1355-受保护安装交付)
为准。这里只说明当前文件交付格式，不提供 Connection 签发或登录接口。

## 来源与格式

受控 Runtime 启动配置中的 `AGENT_INFRA_RUNTIME_CONNECTION_INSTALLATION_REVISION`
为非秘密 JSON `[supplyRef, supplyRevision]`；两项均是最多 128 字符的引用标识，允许字母、
数字、点、下划线、冒号和连字符，首字符为字母或数字。完整 Consumer 快照继续通过
已有 `AGENT_INFRA_RUNTIME_CONNECTION_CONSUMER_FILE`/`REVISION` 接收；安装供应选择
不能补齐或覆盖该快照。Worker/Platform 不读取或运输 export 的 token。

源目录固定在当前 `dataDirectory` 下的
`codex-driver.json.native/conversations/standard-mcp-export/<exportKey>`。
`exportKey` 是 `[supplyRef, supplyRevision]` 经 `JSON.stringify` 后 UTF-8 字节的 SHA-256
小写十六进制；不接受额外路径或 URL。源与目标均属于原 native/tool 共享拒绝树。

- `manifest.json`：最多 8,192 bytes，字段仅为 `schemaVersion: 1`、`delivery`（供应
  `{ ref, revision }`）、`configFingerprint`、Consumer 的 `source`，以及 1–32 个唯一
  64 位小写十六进制 `installationKeys`。完整目标及来源必须与受控配置一致。
- `bindings/<installationKey>.json`：现有版本 1 安装 metadata，上限 65,536 bytes；
  不含 `scope` 或 `token`，使用原 principal 与 Pod Agent 复算安装 key。字段规则复用
  [Runtime 校验器](../../packages/agent-runtime/src/standard-mcp-client.ts)。
- `materials/<materialKey>.token`：分离的原样 material，上限 4,096 bytes，仍须满足
  现有 token 字符/长度限制。材料 key 复用安装 key、credentialRef 与 credentialRevision。

供应方在获准的秘密边界交付文件：目录由 Host UID 持有且为 `0700`，文件为 `0400` 或
`0600`，不使用路径别名、符号链接、硬链接或特殊文件。供应修订不可变；相同修订不能换
成其他内容。metadata 与文件名不构成 Connection 身份、独立确认或当前授权证明。

## OAuth access Token 发布

发布信任边界见
[工程 Spec §13.5.6](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。
Worker 在部署显式设置 `connectionInstallation.publishOAuth=true` 且同源标准 OAuth
配置和批准 installation supply 都有效时，投射 `AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_PUBLICATION=true`。
未选择该开关、PAT binding 或缺 supply 时保留既有路径。Host 收到这个受控标记后，
复用已配置的 `AGENT_INFRA_RUNTIME_CONNECTION_INSTALLATION_REVISION` 选择单次发布回执，
路径固定为 `codex-driver.json.native/conversations/standard-mcp-oauth/publications/<exportKey>.json`。
`exportKey` 使用上文同一 supply ref/revision 的算法，不从登录请求或 callback 选择来源。
目录及文件复用上述私有 UID、权限、链接和真实保护要求。

回执为上限 65,536 bytes 的非秘密 JSON，字段仅包含：

- `schemaVersion: 1`、原 `authorizationId`、`confirmationRevision`。
- `clientId`、`configurationFingerprint`，后者为解析且已替换 DCR client 的实际
  `RuntimeOAuthConfigurationV1` 经 `JSON.stringify` 后 UTF-8 字节的 SHA-256。
- `connectionPrincipalId`：供应方按实际服务合同核实的已绑定 Connection 主体，必须与
  原安装签名授权一致；注册时计划的用户不是实际登录者证明。
- 原安装 `scope` 和原 Execution `reference`，不跨 Pod、generation 或授权使用。
- `delivery: { ref, revision }`、完整版本 1 `metadata`；两系统主体与实际 ConsumerInstance
  的映射须由批准供应边界核实，metadata 中的平台 principal 不能替代该映射。

该文件承接已核实回执，不执行远端身份核实或生成批准。不存在回执时，换码结果仍为
`awaiting_verification`；已提供但不匹配时不读取 code/verifier、不交换 Token。确认兑换的
私有材料持久成功后，Host 才发布 access Token，refresh Token/verifier 不进入 export。
metadata 的期限不能超过实际领取期限，同一供应或凭据修订不可换内容。

export 的 `.oauth-publication.json` 只保存原事务 key、安装/材料 key、metadata 摘要与
供应引用，receiver 和 reader 每次使用均核对原私有事务的提交状态与同一内容。显式选择
OAuth 发布时，缺少 sidecar 或原事务不回退 legacy export。

发布期间 export 中的 `.publish.lock` 阻止接收；失败或崩溃留下的锁不按 PID/时间删除，
不得自动重发兑换来补造结果。所有 payload、sidecar、原事务与目录持久确认及最终检查
之后成功解除锁才提交；提交后的 cleanup sync 失败不回滚该事实，重启若锁恢复则拒绝，
无锁也只核实同一提交结果。成功只提交同一 export，不热改已有 reader 或 Thread；
原接收器仍在受控重新装配时核对供应修订。受限 phase 不宣称 Grant、真实 MCP 或 Provider
验收。刷新产生的新材料仍需新的批准修订与受控接收，不改写已发布快照。

## OAuth callback 内部认证

选择 `AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_FILE` 的 Host 还须在既有私有 TLS 目录
`codex-driver.json.native/conversations/standard-mcp-oauth/tls/` 接收 `callback.auth`。
该文件仅保存部署批准的 callback-only 服务凭据，使用现有 16–4,096 字符、无空白的
可打印 ASCII 材料格式；不含末尾换行。目录与文件的 UID、权限、链接和真实进程保护
要求复用上述私有接收边界，配置只在启动时捕获，变更须受控重新装配。

callback 凭据只认证专用 HTTPS `/internal/runtime/oauth/v1/callback`；Worker serviceToken
与 installation JWS 继续认证 begin/confirm/status/refresh。两类凭据不得相同，也不跨路由兼容。
缺失/非法 callback 材料关闭 OAuth 安装能力，普通业务/控制入口保持；回跳仍须满足
原 state、主体/执行/代次、配置和秘密保护校验，成功不发布可用 MCP 安装。
平台固定 callback 与其 SecretRef 装配须按
[工程 Spec §13.5.6](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)
实施，本说明不提供 Token 上传或 Consumer 登记接口。

若批准配置包含 `patBinding`，Host 还必须设置
`AGENT_INFRA_RUNTIME_CONNECTION_PAT_BINDING_SECRET_FILE`，指向同一受保护边界中的
owner-only binding service secret。Host 只向固定的 Connection binding endpoint 发起
create/claim，并在浏览器 callback 只接收不透明 `binding_id`；PAT 不进入 Platform DB、
Worker、日志或响应。`binding_id` 在平台状态中只以 SHA-256 形式关联，claim 返回的
Connection `account.id` 还必须等于 Worker 审批签入的稳定 Connection principal ID；该映射
不能由请求或模型选择。`consumerId`、token 形式和 expiry 不匹配时保持不可用。PAT profile
没有部署批准的稳定主体映射时保持关闭。
该路线没有 refresh-token fallback，
过期后重新进行用户确认；显式撤销仍调用 Connection 的 revoke endpoint。

## Session OAuth bootstrap

部署可通过 Session receiver 的 `oauthProvisioning` 提供单个批准的非秘密 configuration
bundle、TLS SecretRef 与 callback-only SecretRef。Secret 仅挂同镜像非 root initializer，
`runtime-oauth-provisioning-cli.mjs` 在真实保护检查后复制至 Host 独占 Memory volume；Worker 不读取
秘密，native/executor 不挂源或私有卷。Host 使用固定 `bootstrap/configuration.json` 并核对
同目录绑定与原主体、Agent、Sandbox/generation；`tls` 文件仍按前述边界读取。

第一版仅支持已批准的精确 Session Service HTTPS origin、独立端口与预签发证书，不为动态
Sandbox 自动签证书，不在未认领 reserve 供应用户材料。实际 OAuth 绑定回执不由 initializer
生成；缺失时仍保持未核实。完整合同见工程 Spec §13.5.6。

显式选择 `AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_BINDING_READ=ep1060-v1` 时，Host 从该私有
`bootstrap/registration.json` 读取获准 descriptor，从 `tls/registration.auth` 读取独立的
Connection 登记服务凭据；不得复用 callback 或 Worker 凭据。此模式要求显式 OAuth publication
及 supply 修订。Host 先精确回读本人确认后的 client/Principal/DEVICE 绑定，再读取 code 并兑换
一次，按真实 token 期限生成既有 publication 回执。UNKNOWN、任何错配或供应变化拒绝兑换，
失败不自动重试或回退静态回执。initializer 只复制这些输入，不生成未来用户绑定或授权。
缺少源 Secret、坏配置或保护不满足时只关闭 OAuth；initializer 退出不代表安装成功，Host
仍须核对完整私有启动绑定，普通模型与原控制不因安装供应失败而被阻断。

## MCP schema 版本

工具输入和获准结果 schema 未声明 `$schema` 时，按 JSON Schema 2020-12 校验；显式
`https://json-schema.org/draft/2020-12/schema`（可带尾部 `#`）使用同一版本。另支持显式
`http://json-schema.org/draft-07/schema`（可带尾部 `#`）以兼容旧合同；旧 tuple schema
需要显式声明 draft-07。未知版本或非标准 `$async` validator 拒绝，不静默回退。嵌入 schema resource 可声明同一
版本，未知或不同版本拒绝；const/default/enum/examples 中的 JSON 数据不改作 schema。

仍限制 schema 字节数、节点与深度，本地 `$ref` 仅允许指向同一 resource 的已识别 schema/boolean 位置，
拒绝将数据、注释或未知 keyword 中的未定义目标改作 schema。拒绝原 profile 未批准的
`$dynamicRef` / `$recursiveRef`；不会联网加载 schema。此校验不扩大工具或 Grant 权限，
结果不满足批准合同仍保持原 unknown。依据见
[MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/index#json-schema-usage)
与 [Ajv 版本说明](https://ajv.js.org/json-schema.html#json-schema-versions)。

## 启动与故障

`assembleRuntimeHost` 打开原 Store 后、装配客户端前调用
`receiveProtectedStandardMcpInstallation`，先确认真实进程保护，再校验固定来源并发布。
material 持久确认先于 metadata 切换；切换后确认失败不承诺旧绑定仍在。已配置来源失败
使该客户端保持不可用，stop/status 和原事实读取保留；不回退旧安装或其他 token。
已配置清单之外的残留绑定不再可选，已有 Thread 工具快照和 unknown 占用保持。

接收使用专用 `.receive.lock` 排斥并行安装，不承担业务状态或授权职责。崩溃留下的锁不按
PID/时间自动删除；须由原受控恢复流程确认安装写权与同一引用的发布结果后处理。
删除文件或重启不表示服务端已撤销；Host 不运行来源监听、刷新或业务重发循环。

该源码入口不证明合法供应已部署。实际供应输出、公开且部署匹配的服务合同、两主体/两
Agent 的真实 token 与 Linux/Runtime/Connection/Provider 验证继续沿
[#851](https://github.com/AgoraIO-Extensions/agent-infra/issues/851)；通过前不启用实际 token。

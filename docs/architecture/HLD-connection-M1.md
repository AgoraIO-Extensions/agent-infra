# Connection M1 高层设计

## 1. 状态与权威

本文已冻结（2026-12-21，留档 tag [`docs-freeze-2026-12-21`](https://github.com/AgoraIO-Extensions/agent-infra/tree/docs-freeze-2026-12-21)），只作参考；与代码不一致时以代码和主 Issue 的 `AC-N` 为准，授权与隔离边界见 [AGENTS.md](../../AGENTS.md#source-of-truth)。

记录的是[独立 Connection 的 GitHub Pilot](../prd/PRD-connection-M1.md#10-首个-github-pilot-验收)，
不用于界定平台单账号上线试点或其他 Provider 的测试范围。
[Connection PRD](../prd/PRD-connection-M1.md)与[平台 PRD §9](../prd/PRD-agent-platform-M1.md#9-connection-集成)
规定产品行为。客户端身份传递、安装交付与跨系统授权见[工程 Spec §13](SPEC-agent-infra-M1-engineering-architecture.md#13-connection-架构)。
服务端代码与发布契约在[独立仓库](SPEC-agent-infra-M1-engineering-architecture.md#5-单仓库结构)。
[平台 Web 的 OIDC 登录](../prd/PRD-agent-platform-M1.md#11-依赖与边界)与[Connection 自行确认的 LDAP Principal](../prd/PRD-connection-M1.md#6-principalconsumer-与授权)分别处理。
同一邮箱、Owner 身份或 Agent 关联不能代替使用者授权。

Connection 是独立系统、独立部署单元、独立数据库和独立授权权威。Agent Platform 通过各 Agent 的 Consumer 使用 Connection，不是其代理、issuer、Grant store、Provider executor 或审计权威。旧 Platform Tool Gateway、delegated assertion 和 Platform policy fence 不属于当前架构。

## 2. 设计目标

1. Connection 独立拥有 Principal、Consumer、ConsumerInstance、Actor、Grant、Provider、Action、Credential、ActionCall、Effect、Dispatch 和审计。
2. Direct MCP Client 只需配置 Connection endpoint，并通过 Connection OAuth 或获准 PAT 访问。
3. Provider Credential 始终留在 Connection 受控执行路径中。
4. 所有调用在 Connection 内经过当前身份、Grant、Action、Credential、Provider 和幂等状态检查。
5. 已明确的 Provider 失败与无法确认副作用的未知结果稳定区分。
6. 跨主体、跨 Consumer、跨 Instance、跨 Actor 和跨 Connection 访问 fail closed。

## 3. 系统上下文

```mermaid
flowchart LR
    U[Employee] --> CW[Connection Web]
    U --> MC[Direct MCP Client]
    CW --> CA[Connection API]
    MC --> CA
    CA --> LDAP[Company LDAP]
    CA --> CD[(Connection DB)]
    CA --> K[Provider Adapter]
    K --> GH[GitHub]
    AR[Agent Platform MCP Client] --> CA
    AP[Agent Platform] --> PD[(Platform DB)]
    AP -->|受限 Consumer 登记与原操作核实| CA
```

Platform 不通过自身 API 代理 MCP 调用，不读取 Connection DB，不传递 Provider Credential，不签发 Connection 授权证明。Platform 只保存自身 Agent、登记关联与交付事实、Execution、工具事实和受信采集得到的关联引用。

Runtime callback/client 准备层的范围见 [Runtime HLD §9.1](HLD-agent-runtime-M1.md#91-codex-独立-connection-consumer-profile)。
其 bootstrap/provenance 投影和内部 slot 不替代本 HLD 的 token 绑定与服务端校验；
准备层通过不构成 ConsumerInstance 或 Direct MCP conformance。

Direct MCP Client 使用已注册 Consumer 的标准 MCP OAuth Authorization Code + PKCE 流程或获准 PAT。Connection 从 token 的签名/hash 与持久绑定解析唯一 Principal、Consumer、ConsumerInstance 和 Actor（如适用），每次调用校验 issuer、audience、scope、期限、当前实例/主体状态及 recovery generation。客户端不能仅提交实例标识或主体字段取得权限；无效、撤销或无法唯一解析的 token 在调用前拒绝。凭据保管与 Agent 选择遵循 [工程 Spec §13.5.3](SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)。

安装公钥与 DPoP/mTLS 不是所有标准 MCP/token 客户端的通用前置。只有部署批准的 Consumer profile 明确选择 sender constraint，且两端具备互操作能力时，才另行绑定安装公钥并在授权码兑换、刷新及每次请求验证持有证明、请求绑定和重放；该 profile 缺少证明时拒绝，不能回退为普通 token。标准 token 路径仍必须通过主体/实例隔离、受保护保管、期限、撤销与恢复验证。

## 4. 部署与模块

- `connection-web`：中文登录、Connection 管理和授权确认页面。
- `connection-api`：OAuth Authorization Server、MCP/API、浏览器 API、Catalog、Grant、调用、恢复和审计。
- `connection-core`：Principal、Consumer、Grant、ActionCall、Effect、Dispatch、撤权和未知结果领域规则。
- `connection-store`：Connection PostgreSQL 的事务、唯一约束、加密 Credential 和审计 Adapter。
- `openconnector-adapter`：固定来源、固定版本、经过 allowlist 审查的 Provider/OAuth/executor 叶子实现。
- `connection database`：Connection 唯一权威；Platform 数据库不建立 Connection 状态或审计投影。

领域模块不依赖 Hono、Drizzle、Kubernetes、MCP SDK 或 Provider client。协议层只负责认证材料解析、Schema 校验和结果映射。

## 5. 身份与 OAuth

### 5.1 Principal

Connection 使用部署批准的 LDAP profile，以 `issuer + stable uid` 映射 Principal。LDAP 必须使用 TLS；客户端校验证书链和服务端 hostname，拒绝匿名 bind，并为 bind、查询和响应设置 deadline。DN、filter 和用户名输入必须按 LDAP 语法转义，禁止字符串拼接注入。密码只存在于单次验证过程，不进入持久化、Token、Cookie、日志、错误、审计或模型上下文。邮箱、显示名和登录名不能作为授权键。[原 LA3 Pilot 的限定例外](../adr/0005-use-one-account-backed-connection-authority.md)仅记录当时的批准范围。该例外要求固定到该具名环境的专用 private endpoint、批准的网络路径和明确的环境配置，并由具名 Security/SRE Owner 记录风险接受。禁止动态 endpoint、TLS downgrade 或 fallback，并在启动门禁中拒绝进入其他环境。

Principal 状态由 Connection 自己复核。LDAP 不可用、结果非法、Principal 撤销或 recovery generation 不匹配时，敏感操作 fail closed。

登录入口按请求来源、规范化账号和部署环境分别实施限速、指数退避与并发上限，并设置有界窗口和自动恢复期限；失败响应使用统一的状态、时序和消息，不区分账号不存在、密码错误或 Principal 已撤销。未认证来源不得仅通过重复提交目标账号触发无界冻结或必须人工恢复的账号锁定；账号维度只允许有界短期退避，连续失败记录脱敏安全审计。

### 5.2 Consumer 与 Instance

Direct MCP Consumer 按获准客户端边界独立注册。Connection 为每次 OAuth client installation 或 PAT binding 创建独立 ConsumerInstance，并将签发的凭据绑定到该实例与当前 Principal；调用方不能选择已有的其他实例。ConsumerInstance 可单独撤销。OAuth access token 绑定 Principal、Consumer、ConsumerInstance、audience、scope、签发时间、过期时间和 recovery generation；服务端保存并在每次调用校验该 generation，generation 变化立即使旧 token 失效。定义 Actor 的 Consumer 还须由 token 或受信服务端 session 解析唯一 Actor；无法解析时拒绝，调用方不得自报 Actor。只有选用 sender constraint 的 profile 另验安装公钥持有证明，规则见第 3 节。

Platform 按 [Platform PRD §9.1](../prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)
为启用 Connection 的每个 Agent 使用专用 Consumer：由 Platform 自动登记，或由 Owner 在
Connection 创建后手工关联。受限机器登记、手工关联核实、真实回执、长期关联与逐用户/安装的
OAuth client 准备只在
[工程 Spec §13.5.7](SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)
定义；获准 v2 登记后端的服务凭据保管例外沿同节及 §13.5.3，v1 无秘密合同保持。
登记认证及 Agent 服务凭据都不成为 MCP 或用户 Grant 权限，Connection 的当前身份、
实例与授权检查不变。
仅在原 OAuth 事务回读合同尚未获准使用且各项例外条件仍有效时，Platform 的动态手工安装可按工程 Spec
[§13.5.1 的 M1 限时例外](SPEC-agent-infra-M1-engineering-architecture.md#1351-字段与配置来源)，
用 EP-1060 实例回读和一致性约束代替主体映射核对；Connection 侧的行为和检查不变。该例外以
Connection 实例绑定不变式为外部前提：DEVICE 实例只接受首个批准它的 Principal。该前提不在
EP-1060 已发布合同中，核实范围、证据、对 Connection 新提交的只读比对和不成立时的处理见该例外第 1 项；
Connection 的发版和部署不因该例外受限。旧安装封闭后按同一身份重新授权的 Platform 条件见
[工程 Spec §13.5.7 同主体重新授权](SPEC-agent-infra-M1-engineering-architecture.md#同主体重新授权)。
Connection 继续独立校验新实例、凭据和当前 Grant。

Platform 会话授权入口及授权后可用时机遵循 [Platform PRD §9.1](../prd/PRD-agent-platform-M1.md#91-owner-按需关联与用户-oauth)；
安装命令的会话级受信投递、期限和隔离遵循[工程 Spec §13.5.6–§13.5.7](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。
Connection 仍独立负责主体、Consumer、Instance、Grant、凭据保管和撤销，平台不把授权入口或
安装投递路径变成 Connection 代理。
原 Host 退役后，Connection 在自身可信域读取原登记生命周期并签名发布非秘密历史回执，
供 Platform 离线验签和运维归档。发布器、授权和签名密钥边界见
[Connection 逐安装撤销历史回执合同](SPEC-connection-historical-revocation-receipt.md)。
换码前首次固定经 Platform Worker 处理两阶段 confirm 的结果提交，不赋予 Host 写 Platform Store 的
入口；命令、提交回执与未知结果的唯一合同见
[工程 Spec §13.5.6](SPEC-agent-infra-M1-engineering-architecture.md#1356-标准-oauth-安装供应)。

Connection OAuth 使用 Authorization Code + PKCE。客户端提供的 `state` 对 Connection 保持 opaque，授权响应必须原样返回并由客户端校验；Connection 使用独立生成的一次性、短期、高熵服务端交互标识，将 BrowserSession、Principal、Consumer、ConsumerInstance、原始授权事务和精确受控 `redirect_uri` 绑定并原子消费。authorization code 必须绑定同一 Principal、client、ConsumerInstance、`redirect_uri`、PKCE challenge、audience 和 scope，并在兑换时原子消费。Refresh token 只保存 hash，采用轮换与重放检测；检测到旧 token 重用或执行 revoke 时撤销整个 token family，并记录脱敏审计。BrowserSession 只用于 Web 管理，不可调用 MCP Action。BrowserSession 必须使用 host-only `__Host-` Cookie，并设置 `Secure`、`HttpOnly`、`SameSite=Strict` 和 `Path=/`，不得设置 `Domain`；除按下文独立校验的 Provider OAuth callback 外，所有使用 BrowserSession 的状态变更请求，包括 OAuth 授权确认、Grant、Connection、账号、Provider/Action、管理员角色和未知结果人工处理，都必须校验 CSRF token、exact Origin，并结合 Fetch Metadata 拒绝跨站请求。

作为 GitHub OAuth Client 时，Provider callback 使用独立的一次性、短期、高熵服务端 state，原子绑定发起 BrowserSession、Principal、Provider、原始事务和精确受控回跳地址；callback 不依赖 BrowserSession Cookie、CSRF token、Origin 或 Fetch Metadata。Callback 只能完成原 Provider OAuth 事务，不创建 Grant，不接受调用方提交的 Principal、Connection 归属或任意跳转地址；state 缺失、重复、过期或绑定不一致时 fail closed。

Connection PAT 只对经过注册和批准的 Consumer 开放。每个 PAT 必须绑定唯一 Principal、Consumer、ConsumerInstance、audience、scope、签发时间、过期时间和 recovery generation；定义 Actor 的 Consumer 还必须绑定唯一 Actor，无法唯一解析时拒绝调用。PAT 仅以 hash 持久化，支持单独轮换和撤销，并执行与 OAuth access token 相同的 Principal/Consumer/Instance/Actor/Grant/Action 检查；PAT 不包含 Provider Credential。

Agent PAT binding 复用获准 Consumer 的固定 HTTPS callback 与服务认证。创建 binding 时绑定原授权事务，用户在 Connection 中确认当前 Principal；callback 只携带不透明 binding 引用，不在 URL 返回 PAT。只有相同 Consumer 的受认证客户端可单次领取，跨 Consumer、重复、过期或取消的领取拒绝；服务认证凭据不能作为 MCP PAT 使用。PAT 与 TOKEN ConsumerInstance 单独撤销，不影响其他实例，也不删除 Provider Credential。客户端将该绑定与自己的可信主体/Agent 消费用途对应，细则见工程 Spec §13.5.3。

## 6. Catalog 与授权

Catalog 是只读投影，只包含 Provider、immutable ActionVersion、输入/输出 Schema、effect、required scope 和发布状态。Catalog 不包含 Principal、Connection、Grant、Credential、调用或审计。

Grant 绑定：

- 当前 Principal；
- Consumer；Consumer 定义 Actor 或实例级授权时，还须绑定由 Connection 解析的对应范围；
- Connection；
- 用户确认的精确 ActionVersion 集合；
- 当前 Grant revision、签发和过期信息。

Connection OAuth 不自动创建 Grant。Owner、Client、Agent 或 Platform 不能替 Principal 创建、扩大或替换 Grant。能力增加必须由 Principal 在 Connection 中重新确认，撤权由 Connection 线性化并立即阻止新调用。

Grant 与 token/ConsumerInstance 分别管理。相同 Principal/Consumer 的获准实例可复用 Grant，每次调用仍验证各自当前 token 和实例；单独撤销一个 token 不撤销其他实例，撤销 Grant 则阻止全部使用该 Grant 的新调用。不同 Agent 的权限差异由明确的 Consumer/Actor/Grant 配置表达，token 名称或客户端映射不成为 Connection 的授权 selector。

## 7. MCP/API 调用流程

```mermaid
sequenceDiagram
    participant C as Direct MCP Client
    participant A as Connection API
    participant D as Connection DB
    participant P as Provider

    C->>A: OAuth access token / PAT + Action + arguments + idempotencyKey
    A->>D: 验证 token 与实例绑定、期限、撤销及 profile 要求的 proof
    A->>D: 解析 Principal/Consumer/Instance/Actor/Grant
    A->>D: 校验 ActionVersion、Credential、Provider、Schema、幂等
    A->>D: 持久化 ActionCall/Effect/Dispatch
    A->>P: 使用 Connection Credential 执行 Provider Action
    P-->>A: 成功、明确失败或未知传输结果
    A->>D: 持久化结果/待确认/审计
    A-->>C: 脱敏结果、错误和真实调用关联引用
```

Connection 只接受 Action ID、ActionVersion、参数和业务幂等键，以及由当前有效 token 认证出的调用上下文。Principal、Consumer、ConsumerInstance 和 Actor 均由 Connection 服务端解析并验证；无法验证 token/实例绑定、profile 必需 proof、唯一主体或发现调用方身份字段与认证上下文不一致时，必须在创建 ActionCall 和访问 Provider 前拒绝；目标 Connection、外部账号和 Credential 由当前有效 Grant 的受信绑定唯一确定。创建或替换 Grant 时，数据库唯一约束或等价原子事务保证同一 Principal、Consumer、Actor（如适用）、实例范围（如适用）和 ActionVersion 最多对应一个当前有效 Connection；切换 Connection 由 Principal 明确确认并原子终结旧绑定。没有匹配、存在多个匹配或绑定不完整时 fail closed，禁止按默认值、最近使用或调用方字段猜测。

## 8. 幂等与线性化

每次 ActionCall 保存 `requestId`、`idempotencyKey`、`callId`、ActionVersion、Principal、Consumer、ConsumerInstance、Actor、解析出的 Connection、参数摘要、状态和 trace correlation。`idempotencyKey` 必须在 `Principal + Consumer + ConsumerInstance + Actor` 命名空间内由数据库唯一约束原子串行化；定义 Actor 的 Consumer 必须解析出非空 Actor，未定义 Actor 的 Consumer 使用不可空且不可与真实 Actor 冲突的 consumer-level 稳定哨兵，禁止以可重复的 `NULL` 参与唯一键。仅当 ActionVersion、Connection、参数摘要及全部主体绑定完全一致时复用原调用，任一字段不同则拒绝且不得返回其他主体的调用信息。

所有需要访问 Provider 的 Action 都先持久化 Dispatch 意图；WRITE Action 还必须在同一事务中持久化 Effect。每次 Provider 访问前，Connection 都必须重新检查 Principal、Consumer、ConsumerInstance、Actor、Grant、Connection、Credential、Action、ProviderRelease、repository policy 和 deadline。该事务必须锁定上述对象的当前状态或使用覆盖其 revocation revision/fence 的 CAS，并原子地转换 Dispatch 状态；零行更新或 CAS 冲突必须拒绝且不得访问 Provider。所有 Consumer/Instance/Actor 停用、Grant revoke、Connection disconnect、Credential/Action/Provider 停用路径必须使用同一组锁或原子推进相应 revocation revision/fence，且只能在该撤权事务提交后确认成功。这样撤权与所有 Dispatch 才能形成确定提交顺序，并保证已确认的撤权不会被并发旧状态放行。

Connection 不能回滚已提交的外部副作用。取消、撤权和重启只改变后续调用资格，不抹除既有 ActionCall、Effect、Dispatch 或审计。

## 9. Provider Pilot

首个 GitHub ProviderRelease 只发布：

| ActionVersion | Effect | 约束 |
| --- | --- | --- |
| `github.get_current_user` | READ | 返回脱敏账号和稳定 numeric ID |
| `github.list_my_repositories` | READ | 只允许受控仓库范围 |
| `github.create_pull_request` | WRITE | 绑定稳定 repository/head/base 和幂等约束 |

只使用专用测试账号和一个受控 private 仓库。repository allowlist 必须绑定 GitHub immutable numeric repository ID 及固定 owner，不能只按名称或 `owner/repo` 字符串匹配；仓库重命名、转移、ID 不一致或身份无法确认时，WRITE Action 拒绝执行。GitHub OAuth App 不提供单仓库 scope；部署必须明确选择支持仓库级授权的 GitHub App/fine-grained 方案，或仅在启动门禁证明两个专用测试账号没有其他 private repository 时使用经典 `repo` scope。无论采用哪种方案，都必须持续以 immutable numeric repository ID allowlist 限定调用目标，无法证明授权范围时禁止启用 Pilot。不得请求或接受 `user:email`、`workflow`、`delete_repo` 等额外权限。Connection 必须在 OAuth 回调、Token 刷新和每次 Provider 调用前校验实际 scope；scope 缺失或扩大时 fail closed。OAuth scope、repository numeric ID、Action Schema 和 Provider endpoint 固定并可回读。其他 Provider/Action 不进入首个 Pilot。

## 10. 明确失败与未知结果

- 只有能够证明请求未被 Provider 接受的确定性业务或协议拒绝，Connection 才返回脱敏终态失败并记录 `PROVIDER_FAILED` 或等价稳定错误。
- 超时、连接中断、响应丢失、无法确认提交语义的 `5xx`，或 Connection 无法保存 Provider 终态时，进入 `RESULT_PENDING/UNCERTAIN`。
- 未知 WRITE 不自动重试，不重新创建 POST；首次提交前生成并持久化高熵关联标记及 repository、head、base、ActionVersion 和参数摘要，只沿原 `callId` 对账。对 GitHub `create_pull_request`，该标记必须作为脱敏的受控 provenance marker 写入首次请求的 PR body（或等价的 Provider 可回读字段），且必须在首次提交前持久化；不得写入凭证或其他敏感信息。
- 对账最多运行配置的期限；仅当 Provider 结果包含原关联标记、全部不可变请求字段一致且候选唯一时才能自动确认成功，零候选、多个候选、标记缺失、字段冲突或超时均进入人工处理/最终未知状态。
- `NEEDS_MANUAL_REVIEW`、`UNRESOLVED`、Provider revoke 和管理员处理均保留审计。

Provider revoke attempt 必须不可变地绑定断开时的 `CredentialVersion`、受保护的旧 Credential 引用、Connection 和请求上下文。重新连接或凭证轮换只能创建新的版本，不能改写旧 attempt 的目标；旧 Credential 在撤销完成或进入明确终态前按保留策略受控保存，终态确认后销毁并记录审计。

## 11. 审计与跨系统关联

Connection 审计保存 Principal、ConsumerInstance、Actor、Connection、ActionCall、Effect、Dispatch、Provider 结果、撤权和人工处理。Platform 只保存自身执行事实。

关联必须来自同一次受信执行采集：Platform 先绑定当前 Execution、工具操作和 attempt，再从经过 Connection 认证的原请求/响应取得 Connection 生成的调用引用。Platform 只能将引用标记为已核实、未核实或缺失，不能以相同字符串、traceId、时间或模型自报证明关联。

两侧查询分别授权。关联引用不授予 Connection 记录访问权；无权主体不能通过关联探测对方对象是否存在。

## 12. 安全与启动门禁

业务路由缺少 PostgreSQL、LDAP、Credential 加密密钥、OAuth 配置、Provider allowlist 或审计写入能力时 fail closed。部署不允许匿名降级、动态 Provider endpoint、Credential 通过请求传入、直连 OpenConnector Runtime Server 或跨库读取 Platform 状态。

管理员 bootstrap 必须通过受信部署身份完成，使用一次性高熵凭据；目标 Principal 必须从受保护的部署配置读取，调用方不得提交、覆盖或选择目标 Principal。服务端以原子事务执行单次消费并排除并发重复请求，成功或失败均写入脱敏审计。bootstrap 完成后永久关闭 bootstrap endpoint 和凭据，浏览器会话、普通 Principal、Provider 回调和重放请求均不能触发 bootstrap。

日志、错误、测试 fixture、审计和结果不得包含密码、OAuth token、Provider Credential、Cookie、私钥、完整请求正文或模型内部思考。

## 13. Pilot 验收与成功声明

验收覆盖两名独立 Principal、两个专用 GitHub 账号、一个受控 private 仓库、Direct MCP OAuth、三项 Action、真实 PR、幂等、跨主体隔离、撤权、Provider revoke、未知结果、Credential 边界和调用关联。

成功声明只适用于具名环境、固定版本、记录的 Consumer/Instance、主体、账号、仓库和任务范围；不代表其他 Consumer、Provider、模板或广泛生产上线。

工程 Spec §13.5.1 的 M1 限时例外期内，涉及 Platform 动态手工安装的成功声明须注明：两系统主体对应按该例外的一致性约束和人工核对确定，未经 Connection 授权事务回读核实。

## 14. 历史迁移说明

旧 Platform delegated Consumer、Tool Gateway、delegated assertion、PlatformPolicyFence、workload-to-Actor 和 Platform 代签 Connection 授权不属于当前 Direct MCP 架构。历史代码、旧 Schema 和旧 Issue 只用于迁移审计与负向回归，不得作为新实现入口。

# Connection 逐安装撤销历史回执合同

本合同定义 M1 原 Host 退役后的历史核对，承接
[工程 Spec §13.5.1 第 6 项](SPEC-agent-infra-M1-engineering-architecture.md#1351-字段与配置来源)、
[§13.5.7](SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)及
[Connection HLD §5.2](HLD-connection-M1.md#52-consumer-与-instance)。
两侧凭据与数据库仍按
[工程 Spec §13.5.3](SPEC-agent-infra-M1-engineering-architecture.md#1353-secretref权威与交付边界)
隔离。回执只用于已有的运维归档和解除固定检查；适用
[工程 Spec §13.5.7 同主体重新授权](SPEC-agent-infra-M1-engineering-architecture.md#同主体重新授权)
的全新安装不消费历史回执。M1 不新增 Connection 查询 HTTP API、自动撤销流程或普通用户状态。

## 1. Connection 发布

Connection 管理员通过 Connection 域内受控发布入口提交原对象选择器。入口逐次核验当前
身份、发布权限及环境和对象范围，并审计操作者、选择器、核对结果和发布引用。
发布器以本域获准的只读身份从保留的登记、OAuth client 和 ConsumerInstance 权威记录
一致读取。它不得接受人工提交的状态、绑定关系、核对时间或待签名的 JSON。
原 Host 退役、原 Consumer/profile inactive 或已无法用原服务凭据认证 EP-1060，
不阻止这条独立管理读取。inactive 本身不能证明撤销。

发布器按原 `connectionAgentId` 和 `registrationKeyHash` 确认唯一历史登记，沿不可变的
原登记关系核对原 Consumer、client 和实例。选择器中已有的 Consumer、client、实例均须
与该记录相符。若 Platform 当时未收到登记结果，缺少的标识仅能由该历史登记补齐。
只按当前 profile、client 名称、时间相近的事件或某个已撤销 client 不能建立唯一关系。
登记键 hash 沿用 Platform 的 [EP-1060 hash 规则](../../packages/contracts/src/runtime/connection-install-node.ts)
（`connectionRegistrationKeyHashV1`）。Connection 只能使用本域原记录中按该规则生成的 hash，
或在本域从原键重算并核对。

仅在同一一致性读中确认原登记、原 client、原实例均已确定撤销，且这三个原对象无法恢复为
有效或被重新分配给其他安装时，发布器才生成 V1 回执。读取时刻由 Connection 服务端记录。
缺失原始绑定、匹配多个记录、查不到历史、未知或仍活跃均保持未决，无 V1 回执。
一次性 client 已兑换或单独撤销时，仍须分别确认登记与实例撤销。

## 2. V1 签名格式

文件是一条 ASCII [JWS Compact Serialization](https://www.rfc-editor.org/rfc/rfc7515)。
三段均使用无填充、规范 base64url，无 BOM、空白或末尾换行。文件最多 8192 字节。
受保护 header 只允许以下三个字段，`alg` 使用 [RFC 9864](https://www.rfc-editor.org/rfc/rfc9864)
的全指定 `Ed25519` 标识：

| 字段 | 值 |
| --- | --- |
| `typ` | `connection-historical-revocation+jws` |
| `alg` | `Ed25519` |
| `kid` | 预先批准的 Connection 历史发布公钥 ID |

签名使用 JWS 的原始编码载荷。两端可使用现有 JOSE 实现。Platform API 已依赖
[`jose` 6.2.12](https://github.com/panva/jose/tree/v6.2.12)，该版本支持 Ed25519 和 compact JWS 验签。
公钥使用 [RFC 8037](https://www.rfc-editor.org/rfc/rfc8037) 的公开 JWK，严格形状为
`{ "kty": "OKP", "crv": "Ed25519", "x": "<base64url>" }`，`x` 为 32 字节公钥的规范无填充
编码。签名私钥只供 Connection 域内获准发布器使用，每个 Connection 环境独立生成和保管，
不得与 OAuth 签名密钥或其他用途复用。Platform 只配置公钥。公钥、回执及引用均不授予
查询、登记、撤销、OAuth 或 MCP 权限。

header 和载荷解码后均为无 BOM 的严格 UTF-8 JSON 对象。两者均拒绝重复键、缺字段、
未知字段、错误类型和版本降级。载荷仅包含下表字段。标识按原值精确比较，无大小写折叠或其他规范化。

| 字段 | 值及校验 |
| --- | --- |
| `schemaVersion` | 整数 `1` |
| `sourceContract` | `connection-historical-revocation-v1` |
| `publisherId`, `sourceEnvironment`, `audience` | 部署批准的 Connection 发布者、Connection 环境和目标 Platform 部署标识，各自精确匹配 |
| `sourceReference` | 发布器为该不可变回执分配的 `chr-<小写 UUIDv4>`，与请求引用及文件名精确匹配 |
| `observedAt` | UTC 核对时间，真实日期且格式为 `YYYY-MM-DDTHH:mm:ss.sssZ`，不得晚于 Platform 当前时间 |
| `connectionAgentId` | 原 Connection Agent 标识，匹配 `^[a-z0-9][a-z0-9-]{2,79}$`，与 Platform 原关联相同 |
| `registrationKeyHash` | 原登记键的 64 位小写十六进制 SHA-256，与 Platform 原登记相同 |
| `consumerId`, `instanceId` | 同一历史登记内的原 Consumer 和实例，各自匹配 `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`，与 Platform 已持久确认的值相符 |
| `clientId` | 同一历史登记内的原 client，匹配 `^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$`，与 Platform 已持久确认的值相符 |
| `registrationState`, `clientState`, `instanceState` | 均为 `"revoked"`，分别证明原登记、原 client 及原实例撤销 |
| `uniqueRegistrationBinding` | 布尔值 `true`，由发布器根据第 1 节的持久关系确认 |

EP-1060 从 32 个随机字节生成无填充的 base64url `clientId`，首字符可以是 `-` 或 `_`。
历史回执 V1 的 `clientId` 语法兼容原先以字母或数字开头的合法值，长度仍为 1–128 个字符。
权威读取结果、选择器中的已知 `clientId` 和签名载荷均保留原值并精确比较。

`kid`、`publisherId`、`sourceEnvironment` 和 `audience` 各自匹配 `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`。
不同 Connection 环境和 Platform 部署不得共用同一组部署身份。同一发布者、来源环境和
audience 下的 `kid` 固定指向同一公钥，轮换须用新 ID。回执不含原登记键、凭据、个人标识、
Platform 内部命令或用户资料。

## 3. 受控交付与 Platform 归档

部署负责人按环境批准并维护发布者、来源环境、目标 audience、合同版本、固定算法、
公钥 allowlist 及只读挂载。Connection 管理员把已发布的原始文件经受控运维渠道交给
部署负责人，由后者按 `<sourceReference>.jws` 交付到单一批准的 API 挂载目录。
发布方与交付方均保留引用、发布/交付修订及公钥 ID 的审计，不在普通日志或工单贴回执全文。
引用一经发布，不得改绑、覆盖或复用。交付使用完整文件原子发布，运行进程只读，
只有受控交付方能写入目录。

Platform 仅按严格校验的引用在固定目录打开单个普通文件。拒绝绝对路径、分隔符、点路径段、
百分号编码、URL、符号链接和非普通文件；打开和读取同一文件句柄，禁止越出批准目录。
打开及读取均须有界，读取最多 8193 字节以检测 8192 字节上限，超时、缺失或超限保持未决。
不接受上传文件、附件、请求路径或远程地址，且不联网取回执或公钥。

Platform 先以固定算法、严格 header 和本地批准的 `kid` 验签，再比对签名载荷中的发布者、
来源环境、audience、合同、引用、观察时间、原对象及状态。禁止通过 header 选择远程或内嵌公钥，
无批准或来源配置无效时关闭读取。通过后，将已核验的非秘密事实和验签来源交给现有
`ConnectionHistoricalRevocationSourceV1` 消费路径。

Platform 系统管理员沿现有受审计归档入口提交 `authorizationId` 和 `sourceReference`。
服务端以当前浏览器会话及角色进行授权，从 Store 解析原对象，在提交前重新检查管理员权限。
同一事务锁定原安装，校验原授权、安装及关联修订和原登记/撤销命令的 CAS，
确认原安装已封闭，或仍在准备中且原投递授权已过期或被取代。两种情况均须排除可领取的
命令或在途投递，且回执观察时刻须不早于原投递最后可能送达的时刻。
仍在准备中的安装须在归档事务同时封闭原投递资格。
成功则追加原命令核对事实及操作审计，保留原命令的 `unknown` 和投递历史。归档和审计保存
`sourceReference`、`sourceContract`、`publisherId`、`sourceEnvironment`、`audience`、
验签公钥 `kid`、部署信任批准修订与原始 compact JWS 字节的 SHA-256 摘要，供定位受影响归档。
来源信息由验签器产生。相同来源引用、JWS 摘要、目标及规范化事实，且证据仍可信时，重试返回原归档 ID。
修订变动、同一目标给出不同事实或同一引用出现不同内容时，拒绝结清，保留原归档和审计。

未配置、加载失败、验签失败、来源或对象错配、早于原投递界限及其余无法确认的情形均不得结清。
归档不触发远端写操作或签发 MCP 许可。解除固定仍走原运维入口，只要还有一个原安装可能持有
有效远端 client，固定就继续保留。

### 归档证据失信与重新核实

确认来源矛盾或收到受控通报确认密钥失陷后，部署负责人须通过获准的运维操作将失信范围
和操作审计持久记录在 Platform Store。回执矛盾按发布来源及受影响的各引用登记，
密钥失陷按发布来源及 `kid` 登记，受影响的签名证据停止用于新增归档和解除固定。
单次无效提交只拒绝该请求。
同时按受影响范围撤下相应文件或公钥信任，保留原归档和审计。

API 归档、管理员解除固定入口和完成解除的巡检均读取同一份持久信任状态。归档与解除事务
按来源锁定并复核信任状态，与失信登记串行化。失信登记一旦提交，任何使用该证据的归档
或解除均须按未决处理，已受理但仍在等待的解除也适用。证据缺少可核验的来源身份或不能
确定其可信状态时，同样按未决处理。移除 API 回执文件或公钥配置不会代替 Store 的判断。
涉及已完成解除的决定，另行复核并追加审计。

恢复时由 Connection 重新核对同一原登记并使用仍获批准的可信公钥发布新引用。Platform
系统管理员沿同一归档入口提交新引用，事务从原安装及原命令重新解析对象，并核对当前修订、
投递界限及新签名来源。通过后追加与原归档关联的新证据和审计。原归档及失信记录继续保留，
旧证据仍不参与结清。巡检根据新证据及其他原安装状态按原门禁继续处理。

## 4. 操作顺序与启用复核

1. Platform 系统管理员以当前浏览器会话走受控运维入口，使用原 `authorizationId` 请求
   `GET /internal/platform/v1/connection-manual-installations/{authorizationId}/revocation-selector`。
   Platform 消费端切片从归档使用的同一 Store `readRevocationTarget` 投影
   `connectionAgentId`、`registrationKeyHash`、`consumerId`、`clientId` 和 `instanceId`，
   附带批准的 `sourceEnvironment`、`audience`。三个原 ID 未确认时分别返回 `null`。
   读取前后重验系统管理员权限，响应禁缓存并按管理员运维规则记审计。
   当前安装状态 GET 单独提供状态，选择器读取由后续消费端切片接通。
2. 系统管理员通过受控运维渠道向 Connection 发布负责人交付该投影。Connection 管理员用
   自己获准的域内入口启动第 1 节读取；发布后将引用交给 Platform 系统管理员，并按第 3 节
   交付文件。两侧均只处理选择器/hash，操作者无需提取或公开原登记键。
3. Platform 系统管理员使用受控浏览器入口向
   `POST /internal/platform/v1/connection-manual-installations/{authorizationId}/revocation-receipt`
   提交 `{ "schemaVersion": 1, "sourceReference": "<已交付的引用>" }`，以返回的 `receiptId`
   核对归档与审计。普通用户、Owner 或个人 Bearer 不能借此读取选择器或归档。

启用前，Connection 发布负责人、Platform 管理运维负责人和部署负责人须复核双方实际发布
版本、原历史记录及唯一关系的具体来源、两侧角色约束、签名/验签方式、公钥集合与密钥归属、
环境与 audience 隔离、只读挂载、失信登记与解除事务的联动和责任人，记录批准修订及验证证据。
新增或轮换公钥须先获同一部署批准，保留仍获准核验旧回执的公钥。
撤销公钥时按第 3 节登记失信并移出可信集合。
发布合同、信任配置或交付方式变化时重新复核。缺少任一批准或实际版本证据时保持关闭。

## 5. 实现切片与取证

| 切片 | 验收样例（使用合成对象） |
| --- | --- |
| Connection 发布端 | 对 `example-agent` 的原登记，在 Host 已退役、profile inactive 时，仍能从一致的历史关系核实三态撤销并发布。相同选择器对应活跃、未知、缺少原历史、重复绑定、错 Consumer 或人工填报时无回执。 |
| Platform 消费端 | 当前系统管理员读取选择器，按原引用验真并归档一次。原登记响应丢失时可补齐同一登记关系内的缺失 ID。篡改、错环境/audience/对象、未批准的公钥、裸 JSON、超限、路径逃逸、已失权及投递修订变化均无法结清。可信回执重试返回原归档 ID，冲突保留原审计。 |
| Platform 消费端与解除巡检 | 原安装凭公钥 A 的回执归档且解除已请求，巡检完成前将 A 登记为失信。管理员入口与并发巡检都将该安装视为未决并保留固定。Connection 重新核实原登记并用获准公钥 B 发布新引用，管理员追加新证据及审计后，巡检仅在全部原安装满足原门禁时解除。原归档、失信记录和原命令 `unknown` 可回读。 |

### EP-1060 原生 clientId 互操作样例

在隔离 PostgreSQL 中，分别为真实 EP-1060 登记的 client ID 生成器提供以下合成字节。
每组恰好 32 字节，首字节之后的 31 字节均为零。

| 首字节（十六进制） | 原 `clientId` |
| --- | --- |
| `f8` | `-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` |
| `fc` | `_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` |

对每组执行实际登记 POST 和原键撤销 DELETE。发布端从权威持久记录读取并确认原三态撤销，
按原选择器签发包含该 `clientId` 的测试回执。Platform 的管理员选择器投影同一个原值；
验签和对象核对通过后，沿原归档入口归档。两个首字符均须确定性覆盖，
全程使用原生生成值，不加人工前缀或通过随机重跑换 ID。

同一原登记的反例仅把已知 `clientId` 改成另一条合法向量。发布端拒绝该选择器；
消费端用签名有效且其余事实相同的合成回执，在首次归档前核对并因原对象不匹配拒绝。
空值、超长值和非法字符继续拒绝。这些样例只用于开发互操作取证。

正式启用另行取证。核验实际发布版本和公钥交付、原历史权威可读性、管理员入口、
真实回执归档与读回、历史 `unknown` 保留以及原固定解除门禁。真实撤销、OAuth 和 MCP READ
在对应业务验收中取证。

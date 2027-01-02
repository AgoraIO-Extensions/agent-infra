# 通用企业目录快照契约

Platform 只消费本契约；独立同步服务是可替换的部署配套。上游 Adapter 将企微或企业内部接口转换为员工引用、邮箱、有效性和部门关系，来源名称不授予任何权限。V1 保留 `wecom` 专属格式，V2 及 V3 使用通用契约；其他来源使用稳定的小写标识（最多 64 字符，可含数字与连字符）；不得用接口 URL 或凭据作为来源名称。

启用新来源前，先升级所有快照读取方，使其接受通用来源标识；旧读取方只接受 `wecom`，不会自动兼容新来源。回滚到旧读取方前须恢复其可识别且仍有效的来源，不能修改快照标签掩盖来源变化。

默认入口装配企微 Adapter；部署可通过 `DIRECTORY_SOURCE_MODULE=file:///...` 加载本地可信模块，模块导出 `sourceId` 和实现 `fetchComplete()` 的 `source`。只允许本地 file URL，不从远程加载代码；企业 URL、凭据和协议转换留在该独立部署模块中。配置模块时无需提供企微凭据。其他上游必须先明确有效成员及部门关系语义，再提供 `DirectorySource` 并显式传入 `sourceId`。缺少字段不意味着必须新增字段，但必须有可信语义依据，不能默认所有返回成员有效。同步服务不能写入 Platform 业务授权。

默认企微来源的 `enterprise-directory-sync` 使用独立数据库和企微通讯录读取权限，抓取配置根部门及其全部子部门的员工详情。每个部门成功返回、成员关系一致且部门图完整后，服务才将一份快照作为单条数据库记录发布。失败不会修改已发布版本；读取时仍按 `validUntil` 拒绝过期版本。

数据库读写由 `enterprise-directory-store` 的 Drizzle Adapter 完成；迁移 Job 使用独立迁移账号按 `migrations/enterprise-directory/` 的 Drizzle journal 执行。每次抓取前从 PostgreSQL sequence 取得递增扫描代次；发布事务拒绝已被较新代次超越的结果，读取按代次选择当前快照，防止旧扫描晚完成后夺回权威。迁移入口要求 `DIRECTORY_RUNTIME_DATABASE_ROLE` 指定已存在、与迁移账号不同的运行数据库角色，并在迁移后授予该角色 `enterprise_directory` schema 的 `USAGE`、`snapshots` 表的 `SELECT/INSERT` 和扫描 sequence 的 `USAGE`，不授予删改或迁移 history 访问。迁移账号须能创建独立的迁移 history schema。部署方仍须分别配置迁移与运行账号凭据。

V1 内部接口为 `GET /internal/directory/snapshot`，Zod 源与生成的 OpenAPI 3.1 分别由 `@agent-infra/contracts/enterprise-directory` 和 `@agent-infra/contracts/openapi/enterprise-directory.v1` 发布；仅经带证书校验的 HTTPS 和 `Authorization: Bearer <部署密钥>` 调用。V1 成功返回 `schemaVersion: 1`（仅企微）；[V2 和 V3 路由](../../apps/enterprise-directory-sync/src/service.ts)分别为 `/internal/directory/v2/snapshot` 和 `/internal/directory/v3/snapshot`，返回对应的 `schemaVersion`。三者均包含 UUID `revision`、`source` 来源标识、`rootDepartmentId`、毫秒时间戳 `fetchedAt` 和 `validUntil`、`complete: true`、`departments` 与 `members`。`fetchedAt` 是抓取完成时间，`validUntil` 最迟为抓取开始后 24 小时；扫描超过一天时拒绝发布。无有效快照返回 503，认证失败返回 401；响应禁止缓存。调用方必须验证 Schema、完整性和时效，不能保留旧版作为权限来源。

服务在 HTTP 与数据库边界将版本化 wire DTO 显式映射为目录领域快照，读取方再次验证完整性和时效。`/readyz` 只在持久快照有效时返回 200，并附 `fetchedAt`、`validUntil` 供部署告警核对。同步成功日志只对已发布版本记录版本、时间、耗时及聚合计数：部门/成员总数、相对实际前版的成员新增/移除/部门关系变化、inactive、缺失/无效/重复邮箱与不可唯一关联人数。首版 `baselineRevision` 和变更计数为 `null`；这些不可关联计数可能重叠，`unmappableMembers` 按人去重。被较新代次超越的扫描不输出发布计数；失败日志仅记录 `source_unavailable`、`invalid_snapshot` 或 `store_unavailable` 等受限原因及耗时。日志不记录成员标识、邮箱或企微凭据。部署方须对持续 503 和同步失败配置采集与告警。

成功抓取后以下次失效时间为基准，提前 4 小时启动下一次完整扫描；失败每 5 分钟重试，旧版过期后仍拒绝读取。较旧的并发扫描若被超越，只记录 `snapshot_superseded`，不会声明其已发布，也不会改变当前版。

`members` 含来源 `userId`、`email`、可选的可信 `displayName`、来源侧 `active` 和 `departmentIds`。`displayName` 只用于展示和搜索，不能作为身份或授权键；旧快照可以省略它，调用方应使用 `displayNameForDirectoryMember` 的邮箱本地部分回退。
[网页 OIDC 解析](../../apps/platform-api/src/oidc-employee-directory.ts)先按受信 issuer 和 subject 查绑定。
仅在没有原绑定、部署允许邮箱关联且 issuer 已验证邮箱时，才用 `resolveActiveMemberByEmail` 匹配当前快照中的唯一有效员工。
缺失、重复或停用均拒绝。已有绑定按稳定员工与平台 ID 核对，不凭展示名、历史快照或请求字段补身份。
企微发送者须从受信渠道解析，敏感操作还须检查[当前平台权限](../identity/README.md)。

生产部署须提供独立的运行数据库账号、迁移账号、专用企微通讯录读取凭据、至少 32 字节随机内部读取密钥以及匹配 Service DNS 名称的 TLS 证书。企微应用必须被批准读取完整目标组织及邮箱；普通新建自建应用可能不返回邮箱，接口成功本身不能证明权限范围完整。真实目录权限、两名员工、停用、组织变化及跨用户映射需在受控环境分别验证；本包的受控测试只覆盖协议和失败路径。

本服务不保存 Platform 授权、登录凭据、机器人消息或 Connection 凭证。

V1 `/internal/directory/snapshot` 不会把其他来源伪装为企微：当前快照不是企微时返回 503。升级后的客户端及存储兼容历史 V1/V2；无展示名的快照对企微使用 V1、其他来源使用 V2，不改历史数据。

V3 `/internal/directory/v3/snapshot` 增加可选员工展示名；V1/V2 响应继续省略该字段，供严格校验的旧读取方使用。持久快照包含展示名时使用 V3 存储；新读取方兼容历史 V1/V2。部署先升级同步服务及所有存储读取方，再让来源 Adapter 提供姓名，并把需要姓名的 Platform reader 切换到 V3；回滚旧同步服务前须确认当前持久快照仍可由旧读取方解析。

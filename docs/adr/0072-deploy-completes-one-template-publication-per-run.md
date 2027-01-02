# ADR-0072：一次 `deploy` 完成一次标准模板发布，发布由部署本身授权

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 6 条（M14）；2026-12-13 负责人决定发布流程不再需要人工管理员批准、
两步验证或外管逐 ID 追加绑定，覆盖 12-11 决定中保留管理员批准的一条。实现见
[#5509](https://github.com/AgoraIO-Extensions/agent-infra/issues/5509)。规则只在
[工作流 Spec §10.3.3](../architecture/SPEC-ai-native-development-workflow.md#1033-标准模板自动发布)与
[工程 Spec §10.4.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)维护，本 ADR 只记录理由。
本 ADR 限于[旧生产执行器](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)，取代 [ADR-0052](0052-automate-template-publication-with-purpose-bound-service-authority.md) 中「真实管理员批准精确目录发布」与
「在切换目录前准备」两点。

改变模板镜像的版本此前要多次运行：

- 每个版本在部署仓库手写 `automaticTemplatePublication.publicationIds` 与 `publicationAdminIngress.publicationIds`。
- 外管发布授权维护方为每个新 ID 追加签名绑定，其 `validationRef` 来自本版本已采用的测量；active 系统管理员要经已上线的 Exact 入口准备，
  而 `deploy` 又要求写入 Helm 前记录已准备。于是先部署入口，再跑一次测量后有意失败的 `deploy`，追加绑定、管理员准备后再部署一次。
- 绑定错误时还要走 `publication_prepare` 与 `publication_forward`，两个阶段各有 Plan、审批、Apply 与 `verify`。

审计期间这一机制造成 21 次失败（链路缺陷 10、规则 5、手工输入 3、未知 3），没有拦下真实缺陷。人工批准核对的内容（版本、目录、目标
digest）在受保护的生产 `deploy` 中已经由派单、评审过的版本与部署仓库输入、`production-approval` 和唯一写入队列确定。

## 决定

1. 执行器按版本选择发布 ID：镜像有变化的模板取 `<版本>-<模板>`，未变化的沿用已部署 revision 的 ID。部署仓库只决定参与发布的模板。
2. 受保护的生产 `deploy` 即授权该版本官方模板的发布。集群安装方在现有发布授权 Secret 中一次性供给部署级常设发布身份；API、Worker 与
   执行器按已部署 Helm revision 的模板目录推导每个 ID 的绑定，不再逐 ID 追加。
3. Helm 升级与 smoke 通过后，执行器以常设身份签名请求准备。API 只接受其已部署目录中的 ID 与目标，自行计算验证引用、以当前目录取前一
   发布 ID，在发布记录与审计中记录派单运行、attempt、审批结果与版本；执行器随后以 CAS 激活。
4. 生产不提供按 ID 的撤销：停止发布改为把 ID 列入常设身份的 `revokedPublicationIds` 或移除常设身份，修复以新版本前进发布。管理员
   prepare 与 revoke 路由只留给隔离安装，生产不再渲染 `publicationAdminIngress`。
5. 删除 `publication_prepare`、`publication_forward` 输入、只服务两阶段的执行器代码，以及工程 Spec §4.1.1 的 `--no-hooks` 例外。
6. 保留部署绑定的专用服务身份、只在进程内存中使用的签名材料、日志与回执不写凭据、CAS 激活与按原 ID 对账、审计，以及存量 Agent 的
   逐批升级语义。

## Considered Options

- **保留管理员批准，在 Helm 升级后等待其准备**：每个版本仍需人工操作与追加绑定，等待超时就要续做；人工核对的事实部署已经确定。
- **执行器为每个新 ID 生成密钥并写入授权 Secret**：生产身份要取得该 Secret 的写权限，执行器还要在 Helm 写入前计算 API 的验证引用，
  并改变「签发方由受信部署身份 Adapter 提供」与「执行器只具名读取」两条规则。
- **保留手写发布 ID，只合并准备与前进**：每个版本仍要修改部署仓库，入口仍要提前部署一次才能上线。

## Consequences

- 集群安装方须在合入后第一次含模板变化的生产 `deploy` 之前供给常设发布身份；缺少时 Plan 与 Apply 在写入 Helm 前以
  `PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE` 停止。Secret 中已有的逐 ID 绑定照常优先使用，但只能接续已准备的记录。
- 更换常设身份的 `authorizationRevision` 或让它提前到期，会停止按原修订准备、尚未完成的发布。
- Platform DB 为发布记录增加保存运行事实的列（单向迁移），含本变更的版本经既有迁移审批上线。
- 常设身份签名的请求只能作用于 API 自己已部署目录中的 ID 与目标；持有该密钥不能选择任意镜像或 Agent。
- 同一版本的 ID 固定；准备未确认时重跑同一版本会按原 ID 继续。对较旧版本重新 `deploy` 会复用它原来的 ID，原记录已被取代时不能再次发布，
  回到旧镜像须发布新 tag。
- 私有部署仓库中手写的发布 ID、`publicationAdminIngress`、`publication-admin-prepare.json` 与 `publication-forward.json` 不再被读取，
  清理由私有部署仓库另行处理。
- 原现场项要求合入后第一次含模板变化的生产 `deploy` 在一次运行内完成发布（#5509 AC-7）。

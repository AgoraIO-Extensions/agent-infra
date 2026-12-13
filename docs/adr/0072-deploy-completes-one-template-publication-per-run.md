# ADR-0072：一次 `deploy` 完成一次标准模板发布，发布 ID 由版本推导

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 6 条（M14）；实现见
[#5509](https://github.com/AgoraIO-Extensions/agent-infra/issues/5509)。规则只在
[工作流 Spec §10.3.3](../architecture/SPEC-ai-native-development-workflow.md#1033-标准模板自动发布)与
[工程 Spec §10.4.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1042-标准模板自动发布)维护，本 ADR 只记录理由。

改变模板镜像的版本此前要多次运行：

- 每个版本在部署仓库手写 `automaticTemplatePublication.publicationIds` 与 `publicationAdminIngress.publicationIds`。
- 管理员准备要求新 ID 的 Exact 入口已经上线、绑定已经追加，而绑定的 `validationRef` 来自本版本已采用的测量；`deploy` 又要求写入 Helm 前
  记录已准备。于是先部署入口，再跑一次测量后有意失败的 `deploy`，管理员准备后再部署一次。
- 绑定错误时还要走 `publication_prepare` 与 `publication_forward`，两个阶段各有 Plan、审批、Apply 与 `verify`。

审计期间这一机制造成 21 次失败（链路缺陷 10、规则 5、手工输入 3、未知 3），没有拦下真实缺陷。

## 决定

1. 执行器按版本选择发布 ID：镜像有变化的模板取 `<版本>-<模板>`，未变化的沿用已部署 revision 的 ID。部署仓库只决定参与发布的模板与
   是否启用管理员入口。
2. 同一次 `deploy` Apply 在测量采用后等待外管发布授权维护方追加绑定，写入 Helm，等待 active 系统管理员准备，再以专用服务身份激活。两段
   等待各最多 25 分钟。
3. 管理员准备从切换目录前移到切换目录后、激活前。Exact 入口属于 Helm release，新 ID 的入口在本次升级前不存在。存量 Agent 仍只在管理员批准后
   经激活升级；新建 Agent 在切换后使用新目录，与之前相同。
4. 删除 `publication_prepare`、`publication_forward` 输入、只服务两阶段的执行器代码，以及工程 Spec §4.1.1 的 `--no-hooks` 例外。
5. 保留 active 系统管理员批准与运维资格、授权期限与绑定核对、部署绑定的专用服务身份，以及只在进程内存中使用的签名材料。

## Considered Options

- **保留切换前准备，同一运行内先做一次只改管理员入口的 Helm 写入**：要用已部署版本的 chart 重新渲染并限定写集，基本就是原 `publication_prepare`；
  每个版本多一次生产写入与 Web 滚动。
- **保留手写发布 ID，只合并准备与前进**：每个版本仍要修改部署仓库，入口仍要提前部署一次才能上线。
- **由执行器生成绑定与签名材料**：部署执行器会取得签发发布服务身份的能力，越过受信部署身份 Adapter 的边界。

## Consequences

- 管理员在 Helm 升级后 25 分钟内没有准备时运行失败：新版本已服务新建 Agent，存量 Agent 仍在原镜像。管理员按原 ID 准备后按「部署后发布续做」
  接续；续做需要当前身份的远程验证能力。
- 同一版本的 ID 固定。已准备记录的绑定与之后的测量不符时不能换 ID，须发布新版本；对较旧版本重新 `deploy` 会复用它原来的 ID，原记录已完成时
  不能再次发布，回到旧镜像须发布新 tag。
- 一次 Apply 最多多等待 50 分钟，仍在 Apply job 的 300 分钟上限内。
- 私有部署仓库中手写的发布 ID、`publication-admin-prepare.json` 与 `publication-forward.json` 不再被读取，清理由私有部署仓库另行处理。
- 合入后第一次含模板变化的生产 `deploy` 须在一次运行内完成发布（#5509 AC-7）。

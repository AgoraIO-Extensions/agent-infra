# 预览部署的非 Git 材料

1.0 只投递获准的 Codex 范围。先核[原安装、预留与许可](../../docs/agents/development-harness.md#p3-单次发布的双侧核对)和
[普通预检](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)。
历史多模板材料和已停用的签件按原号保留，不能删项、改签或挪用其他模板的额度。
需整组输入的旧程序不能直接承接单款任务。

此供应路径沿用 [工作流 Spec §10.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#105-预览槽位部署与旧生产验收)。
配置与候选由 p3 版本化配置包选定，材料 Secret 仍独立供应，包只保留安装身份，不包含材料 Secret 的原始内容。
新槽位的 Git 配置只提交配置和具名材料引用。p1 历史的 Git 材料仍可被原安装读取。

## 受保护配置引用

`environments/<slot>/deploy-materials.json` 包含 `schemaVersion: 1`、`slot`、`namespace`、
`installationId`、可选 `namespaceUid`、UUID `version` 和 `files`。`files` 含接收路径与对应格式，
路径相对 `.secrets/<slot>`，格式为 `text`、`json`、`pem` 或 `role-passwords`。每文件最多 128 KiB，映射总计 768 KiB。
部署材料不会写入 Git 已提供的目标。`secrets.json` 继续提供业务 Secret 的
具名文件映射。`material/relay-key` 等现有固定入口可声明为独立材料。角色文件限于已支持的凭据 JSON
和 File Exchange 已声明的密钥、存储凭据和服务令牌文件。配置模块、环境文件或安装身份不能由材料覆盖。
`role-passwords` 只用于 `material/postgres-initialization.sql`。在同槽位 `environments/<slot>/postgres-initialization.json`
提交 `adminRole` 和 `platform`、`directoryMigration`、`directoryRuntime` 三个角色对象。每个角色对象只含 `role`
和 `database`，目录 migration 与 runtime 使用同一数据库。inbox 对应值为 Base64 编码的 JSON，键固定为
`PLATFORM`、`DIRECTORY_MIGRATION` 和 `DIRECTORY_RUNTIME`。公有执行器使用固定的低权限角色和数据库语句生成初始化 SQL，
从原密码计算 PostgreSQL SCRAM verifier。初始化会话关闭语句及错误详情日志，并在重新连接后重设这些选项。
内置 PostgreSQL 的初始化 Secret 只含 `01-roles.sql`。写入 PGDATA 前，执行器使用最终渲染的管理员、
Platform、目录迁移和目录运行数据库 Secret 引用复算脚本，并核对目录运行角色、目标 Service、挂载与脚本内容。
管理员密码以容器收到的原始字节校验。三个 PostgreSQL 客户端按原样读取数据库名，URL 中的用户名和密码按客户端规则解码。
初始化完成后在 `postgres` 中记录安装 ID。
新安装的 PostgreSQL startup probe 读取该标记，首次 SQL 失败后以相同数据卷重启也无法通过探针。

## 供应身份与权限

使用已有的经过集群 UID 校验的 ACK 预览输入安装者权限。该权限原先通过 runner 安装入口的
`preview-inputs` 分支设置控制 Secret。获准的控制材料维护者从受保护的 public main 使用扩展的具名
材料供应命令，读取已批准私有提交和现有 private inbox `0600` 文件。命令只创建或按 UID 与
resourceVersion 替换 `agent-infra-preview-control/<slot>-deploy-material-source`，验证已保存版本并退出。
同一命令按原安装者权限创建并回读该源的具名 Role/RoleBinding，只授予本仓受保护 `preview` Environment
身份对该 Secret 的 `get`。`preview-inputs` 和镜像任务没有该授权。`status`、`access`、`accept`、`destroy`
的程序路径不读取原值；其中 `status` 与部署沿用同一个 `preview` Environment 身份。

```bash
AGENT_INFRA_KUBECONFIG=/absolute/path/authorized-kubeconfig node deploy/ack/preview-deploy-materials.ts \
  provision p2 "$approved_config" "$private_commit" "$inbox_file"
```

私有配置目录为已批准提交的 `agent-infra` 子目录。命令核对私有 helm SSH origin、受信远端 `main` 的当前提交、所选槽位的干净配置和受信集群 UID，并从已批准的 Git 对象读取配置引用。inbox 文件为 `files` 所列的接收路径到规范 Base64 的
JSON 映射。命令与状态只输出是否成功。供应方保管业务材料，不发送到 GitHub 输入、日志、Artifact 或任务目录。

## p3 首装原件的离线核对

仅由原安装者在受保护本机核对[本次 p3 分供](https://github.com/AgoraIO-Extensions/agent-infra/issues/6069#issuecomment-8019519026)。
只读入口不调用 `provision`、Git、集群或 Registry，不修补读取权限，不创建或投影材料，不接收认证参数。
来源和授权须由原端独立确认。使用原审批已固定的索引和 SHA-256，禁止现场重算一个摘要代替审批。

```bash
node deploy/ack/preview-material-audit.ts check-p3 "$APPROVED_INDEX" "$APPROVED_INDEX_SHA256"
```

索引只引用本机原件和已核准的元数据。索引、安装描述、配置包和原交付均在原安装者的 private inbox 直属目录。
使用原用户主目录下的规范绝对路径，目录为 0700，文件为单链接 0600。不得把材料、摘要或原件路径写入共享证据。

| 索引字段 | 从原件核对的内容 |
| --- | --- |
| `schemaVersion`、`slot`、`purpose`、`pullPrefix` | 固定为 1、p3、`node-pull` 和已批准项目的基础路径。 |
| `node`、`application` | 分别给出原批准的 `name`、`key`、`path`。节点键为 `.dockerconfigjson`，应用另有 `purpose: application`。核对 lane 选择和清单中唯一的对应关系。 |
| `descriptor`、`installerSha256`、`installerGroupsSha256`、`controlUid` | 原安装描述文件及安装者、组和控制空间身份。两份准入计划必须绑定同一描述原文和安装者配置摘要。 |
| `configuration`、`configurationUid`、`packageSha256`、`clusterUid`、`installationId` | [19 份配置的首包](PREVIEW-INPUT-INSTALLATION.md#p3-版本化配置包)、其控制源 UID、原压缩包摘要、kube-system UID 和安装标识。 |
| `delivery`、`materialVersion`、`supply` | 原 v1 inbox 文件和材料版本。供应回执引用包含 `path`、`sha256`、控制材料源 `uid` 和 `resourceVersion`。 |
| `prepare` | 原 `namespace-prepared` 成功记录的 `path`、`sha256`、`attempt`（运行号/尝试号）和实际 `namespaceUid`。 |
| `session`、`agent` | 各给出[独立准入计划](PREVIEW-SESSION-ECI.md)的 `directory`、`planSha256` 和按策略、绑定排列的 `uids`。逐件核对原 `.uid` 回执。 |

供应回执核对原记录中的 `state`（`PREVIEW_DEPLOY_MATERIAL_PROVISIONED`）、`sourceSha`、控制材料源
`namespace`、`name`、`uid`、`resourceVersion`、原 `binding` 以及独立回读的 `readback`（21 个登记路径到原字节 SHA-256）。
只保留命令成功标志或映射摘要时，缺逐项依据，不能从待核交付反填。离线核对不证明当前线上状态或认证权限。

命令只输出 `nodeUnique`、`deliveryMatches`、`applicationIndependent`、`deploymentBound` 和 `reason`。
无法判定的分项为 `null`。缺原件时按部位返回 `*_MISSING` 或 `*_INCOMPLETE`，内容、绑定、审批或 UID 不符时拒绝。
中断或原件变化后不沿用结果。退出码 0 只表示原分供核对一致，仍返回 `V1_WITHOUT_NAMESPACE_UID` 与
`deploymentBound: false`。准备 UID 不写回 v1。本命令不要求正式节点项、Pod、运行时或清退记录，不能用于认证、建项或部署放行。

## p3 首次领取节点拉取项

只由原安装者在已核准的首装窗口使用。原受保护启动方应在加载
[`provision p3` 命令](preview-deploy-materials.ts)前，在同一进程调用一次
[`provideInitialNodeIntake`](preview-initial-node-intake.ts)。例如，原启动方可使用 Node 的
`--import` 预加载其受信接入模块。命令本身不选择模块、签发权限或创建服务。直接启动而没有原端接入时，
即使文件齐全也会在开读节点项前停止。

在获审的 `acquire` 环境中，启动方固定接入模块及以下参数。最后六项依次为安装描述、Session 安装目录与获审计划摘要、
Agent 安装目录与获审计划摘要、原安装者的私有日志目录。省去这六项将进入后续整包供应。

```text
node --import <受信接入模块> deploy/ack/preview-deploy-materials.ts \
  provision p3 <私有配置目录> <私有提交> <节点单项收件路径> \
  <安装描述> <Session目录> <Session计划摘要> <Agent目录> <Agent计划摘要> <原日志目录>
```

这是有写入的安装入口。安装者核集群身份和配置源。只有原材料方办理签发登记和撤回，受保护启动方仅接入
供方的三个同步函数。每份原答须绑定同一安装、集群与实际命名空间 UID、两版、两份计划、节点映射和目标镜像。

1. `project(operation)` 核原项目内网 Harbor 同仓只拉的当期授权版本、指定子清单在库且无回源。
   安装者按原受审许可、授权和交付期限中最早截止执行。缺证、失联、撤回或到期即停止新用。
2. `lookup(operation)` 独立查原交付记录。仅在未领取、授权版本一致且节点原文摘要和交付位置已固定时，
   调用一次 `take(operation, challenge)`。供方按原号核有效签发，只受理一次并保留本次随机值。
   再次 `lookup` 只交原号，查回同一原答及随机值才开读。并发失败者不能借用成功者的回执。
3. 供方保留已领记录供对账。原安装者在开读、预留、创建、保全前各用 `project` 核同一签发仍有效，
   核单项原文和目标仓库，按原流程预留、创建一次并保全真实创建响应。
   应用及试跑材料在后续完整供应时另交。沿用既有准入及隔离，对照实际引用和原写者两次读回。
4. 撤回、失联或结束时，原启动方调用注册返回的断开函数。领取、创建和写者核收分别记实。
   失答、在途、已领或结果不明时只按原号对账。空日志不能作为再领、补建或重复撤下的依据。

[隔离测试](../../tests/preview-registry-bootstrap.test.mjs)以合成原端预加载并启动同一个命令。
实际签发、领取和收尾以[本次首装](https://github.com/AgoraIO-Extensions/agent-infra/issues/6069)的原号记录为准。

### p3 两次中止后的独立测量

下文记录[原接替](https://github.com/AgoraIO-Extensions/agent-infra/issues/6178)的版本与审批条件。原四款实测安排已被[Codex 单款决定](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)取代，不续用旧时限或许可。
`p3-remaining-6045.json` 对应原创建与唯一领取，`p3-measurement-6045.json` 只对应第二组。
两组永久停新。原方案另以 `.github/p3-next-measurement-6045.json` 记录新组，核对两段历史、受评与实合、门禁和主线。
缺件、撤回或失效时不回退。

原安装者在受信装配中按创建组、第二组的顺序分别给出原稿、运行目录和当时的失败答复。
答复只核原持有人保留的语义，不能由中断标记推断或补造标准错误输出。分别核首次采样前的控制流、
创建身份、四份条件删除和核空结果，第二组还要核原目录身份和未闭的首次探测。
原供方按创建组查回已领事实，保留同一未交整供收件位。原四款许可和核对结果只作历史对账，不能改签为 Codex 的当期许可。
发布方仍须核实两组停新、无在途、无未决撤回。任一未知即停。

原设计只允许新组在固定独立目录排他进入一次。更换运行号、输入或目录不产生新资格。四节点实测、逐次撤策、
组装及清退核空后，封包原址和字节用于配置写及整供前核对。配置写答和同件回读齐备后才可整供。
消费进程只读查回该次交付，失答只对账。旧目录及原件保持只读，实际办理另需当期许可和各方实核。

## 部署核对

受保护 writer 验证自己的 GitHub slot、run、attempt 和私有 Git commit 归档后，按安装 ID、已固定的
namespace UID、配置引用摘要和版本读取同槽位源。Git 归档仍精确绑定整库 commit、slot、run、
attempt 和归档摘要。具名长期材料独立绑定所选槽位已核准的路径、格式、业务 Secret 映射、
初始化模板和集群 UID。其他槽位的 Git 变更不会要求重签已有材料。首次部署可省略固定 namespace UID，由正常 bootstrap
绑定到实际 namespace。材料只在该次 runner 的受保护目录以 `0600` 文件使用，随该次工作目录清理。
在写入边界检查源对象 UID 和 resourceVersion 未变，失败或漂移不发布成功。新槽位缺源时报告未就绪。

p3 使用[安装者投递的版本包](PREVIEW-INPUT-INSTALLATION.md#p3-版本化配置包)，不读取私有 Git。
仍使用私有 Git 来源的槽位中，镜像准备通过受信 SSH 的 `git archive` 只读取所选 lane 文件，非 p1 输入发布器按远端归档逐路径读取。部署输入只含列明的环境配置和应用配置文件。
新槽位的 `deploy-materials.json` 必须列出 `secrets.json` 的全部引用、Relay 密钥及已声明的应用私有材料。
材料源须与描述文件的路径集合完全一致。启用 Skill Hub 时才要求 Skill 包准入签名材料。启用内置 MinIO 后，
即使仅使用 File Exchange，也必须提供其具名存储 Secret 的两个键。基础内部签名、OIDC、目录及数据库材料仍为必需。
写入投递 Secret 前，发布器用同一路径的 include/exclude 检查被声明的 Git 路径冲突。归档不包含被检查的材料内容。
每个返回归档核对远端 commit，发布时再校验 `main`。部署归档包含所选槽位的 NetworkPolicy 证据及可选
enforcer 配置。空槽首装先按工作流 Spec §10.5 运行 `prepare-namespace`。用其准备回执里的真实 UID，
沿 [NetworkPolicy 操作入口](ACK-REDEPLOY-WORKFLOW.md) 的已批准探针取证，随后按所选槽位发布证据。
准备归档只含 `environments/<slot>/lane.json` 和 `.secrets/<slot>/material/installation.json`。
只完成空槽准备的安装仍可显式销毁。执行器先核对原写手、namespace UID 与安装身份，再使用同槽位已批准的部署绑定
检查无 Helm 安装和业务资源，有意外对象或库存不可读时停止。证书回执和 namespace 删除继续绑定原 UID。
正常部署在业务写入前重新校验该 UID；若替换安装后 UID 已变，需要对新 UID 重新取证。验收归档包含所选证书描述，用来验证 OIDC origin。非 p1 的具名 Task 通过 `accept` 的控制输入供给，
其余命令不接收该值。p1 保留原有部署和验收归档合同。

IngressClass 来自所选槽位的有效保护配置，Chart 渲染和 Worker 回读均与该值比对。启用内置 PostgreSQL 时，
`images.postgres` 固定为所选环境的共享原仓库 PostgreSQL digest。预览 Registry 拉取检查继续核对该槽位的发布镜像。
预检按最终启用的 Operations 和所选 Worker 配置的 `readCluster` 核对同槽位预置的集群角色及绑定。
禁用集群读取时，预检只读确认安装者的同槽位绑定已移除，绑定仍存在或不可读均阻止升级。预览 Helm 只管理 namespace 内的
Operations 资源，并核对 Worker 实际挂载的配置来自所选槽位。使用 Prometheus 认证投影时，认证文件不得覆盖配置文件。

预览槽位配置 `platformApi.oidcClientSecretRef` 时，API 目录快照 Adapter 从
`/var/run/agent-infra/directory-snapshot/read-token` 读取同槽位 `secrets.directoryRuntime` 的 `read-token`。
该键为必需的 API 专用只读投影，文件模式 `0440`。目录 TLS 密钥及其他键仍由目录服务使用。

非 p1 部署可选的 `config/worker/browser-conformance-candidate.json` 使用候选 Scope schema，
在归档时与所选 namespace、请求 source SHA 和有效期核对。部署 release 文件由 Chart 派生，
Worker 根据实际 Prepare run/attempt、当前用户和模板 digest 复核。原始
`browser-conformance-candidate.json` 只挂载给 Worker。

具名 Claude Paseo 浏览器候选使用已安装槽位的普通受保护预览部署。把 `claudePaseo` 加到
上述 Worker Scope，填入 `slot`、`clusterUid`、`namespaceUid`、`installationId`、
`agentId`、`configurationRevision`、`templateId: claude`、`transport: paseo-sdk-pod`、
`imageDigest` 与 `browserDeclarationSha256`。沿用 Scope 外层的 `namespace`、`source`、
`releaseRun`、`attempt`、`validUntil` 与 `userIds`。这些值必须对应同一已选 Preview
Prepare 发布和已获准的 Agent 当前修订。测试者须持有该 Agent 的使用权限，并列在 Scope。
部署身份按当前正式目录只读核对目标。先回读该 Agent 已获准的镜像摘要与正式 Claude Native
目录，须和所选 Prepare 中的 Claude 摘要一致。仍使用旧摘要时，先完成下述单 Agent 标准模板发布。
当前修订和镜像回读一致后再签发候选 Scope。`browserDeclarationSha256` 是按 Runtime
Browser declaration schema 解析并以 JSON 序列化后的 SHA-256。选用已包含本能力的 App 和执行器，
分别沿普通预览的来源资格核对精确提交和同源回执。

原多模板预检执行 Claude Native 校验，以下为独立的浏览器候选路径，不用于 1.0。具名 Claude Paseo 使用同一安装的独立单 Agent
测量，经正式模型和容量校验后派生 API/Worker 的只读配置。正式部署以原 Helm revision、
预检归档及安装回读为准。交接时提供槽位与 namespace UID、App SHA、Prepare run/attempt、
目标 Agent 与配置修订、Claude digest、采用归档和正式部署回执。候选只适用于原安装的
同槽升级。退出候选时从受保护配置移除整个 Worker `browser-conformance-candidate.json`，
用原普通部署验证正式绑定。已受理操作沿原 Session/fence 核对。参见
[工程 Spec §10.4](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#具名-claude-paseo-浏览器隔离候选)。
同槽撤销使用该节规定的撤销完成证据。只提交材料或完成 Helm rollout 时，发布仍待核实。
候选 App 必须启用 `worker.nativeMetadataGateway.enabled`。API 通过该内部网关用安装专用凭据登记决定，
Worker 从固定标记读回部署完成回执。原始 Scope 仅挂载到 Worker，派生绑定分别挂载到 API 的
`/app/deployment` 和 Worker 的 `/var/run/agent-infra/deployment`。部署前通过原受保护配置流程安装
`<namespace>-candidate-marker` 和 `<namespace>-candidate-operations` 两份准入策略及同名绑定。
前者限制完成标记写入，后者限制决定登记的关闭和更新。使用包含候选决定接口及两个读取端的 App 源码。

续办继续使用普通 `deploy` 命令、原槽位、分支、App SHA 和同一仍生效的受保护 Scope。部署按
原 namespace UID、安装与发布围栏识别原计划、实际 Helm 修订、已提交回执和登记状态，回读原预检归档。
只有当前 Scope 和已核实证据仍匹配，才补全同一次采用。回执已发布且登记已打开时，读取原核实运行。
回退到旧 App 前，先用支持该接口的 App 撤下候选，确认原 Host 授权失效和槽位状态 `deployed`，
再用去掉候选材料的正常部署路径更换 App。
槽位状态的 `sourceRun` 提供实际 Helm 安装运行，供普通验收读取该次 Prepare 制品。
核实由后续运行完成时，槽位另保留 `verificationRun`。

### p3 具名 Paseo stdio 候选

从已核准且可用的 p3 普通安装开始。先核对同一 Preview Prepare 发布、正式目录和目标 Agent 当前修订。
由原安装者沿[版本包流程](PREVIEW-INPUT-INSTALLATION.md#p3-版本化配置包)核对
`environments/p3/operator/paseo-stdio-candidate.json`。本次按[逐版复用和撤下](../../docs/agents/development-harness.md#p3-逐版复用和撤下)核对启用条件。
同一份材料只选择一个目标。1.0 中 `templateId` 和 `provider` 均须为 `codex`。

| 对象 | 内容 |
| --- | --- |
| `scope` | `schemaVersion: 1`、`namespace: agent-infra-preview-p3`、精确 App `source`、Prepare `releaseRun` 和 `attempt`、毫秒时间戳 `validUntil`、获准员工 `userIds` |
| `target` | `slot: p3`、实际 `clusterUid`、`namespaceUid`、`installationId`、`agentId`、数字 `configurationRevision` 与 `runtimeRevision`、正式镜像 `imageDigest` |
| `target` 的运行参数 | 旧 Schema 还接受其他模板，不能用这些枚举推断授权。使用 `transport: paseo-sdk-pod`、`paseoVersion: "0.17.4"`、`sessionLayout: session-sandbox` |
| 可选 `readOnlyConnectionAction` | `schemaVersion: 1`、已核准的 `serviceRef`、`contract: {ref, revision}`、`effect: READ`、带精确版本的 `actionId`、原发现工具的 `executeToolSha256` |

文件不填写 `installedRun` 或 `installedAttempt`，由单一部署写入者按实际安装运行派生。
动作仅投影给 Worker。摘要使用 `paseoReadOnlyExecuteToolDigestV1` 对原发现
`execute_action` 声明计算。Connection 安装、工具发现、执行授权、原操作和审计按原业务门禁核对。

原 Claude 候选另有 Worker 的具名浏览器 Scope 和 `browser_declaration`，在 stdio 目标中填写同一
作用域的 `browserScopeSha256`。该摘要使用原 Claude target 与去掉 `claudePaseo` 的 Scope 计算。
Codex 的选择文件省略该浏览器投影。原发布请求中核定的构建声明仍随共享镜像来源核对。

写入者先验证正常目录与网络，再在原预检 Job 中测量所选正式镜像和具体 Provider。预检检查
Session 的私有内存挂载、固定转接文件以及实际模型日志，保留同次容量与安装归档。
候选采用需要 API 和 Worker 的挂载与生效值、成功的 Helm 修订、同一次安装回执及决定登记均一致。
状态输出的候选摘要、有效期和 `sourceRun` 可用于对应正式载荷，另核准入登记已打开。
离线渲染及预检回执用于核对装配。实际原生工具调用和授权由 [#5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 现场核验。

撤下时按已核准的配对版本移除选择文件，经[原受保护发布入口](../../docs/agents/development-harness.md#p3-逐版复用和撤下)核对同槽部署。候选登记先关闭，新决定立即拒绝，原决定排空前写入保持未完成。
按原 Worker Pod 和容器退出、原 Session 集合及授权失效回读确认撤下。待状态恢复为 `deployed` 且
当前部署已无候选回执，再在新会话核对正式路径。保留原 release 证据，已有会话仍使用原记录进行读回和停止。
任何未知结果保留在原发布或原操作上，沿原状态重查。只有已安装的同一精确归档与运行符合门禁时才可补全采用。
File Exchange 根据已投影的 `storage.credentialsFile` 读取对应文件，省略时由预览的 API 进程
通过同一 S3 SDK client 解析部署身份的凭据链。缺少凭据的 API 在进入 Ready 前拒绝启动。需要 SDK 凭据链的预览探针从当前 API 的健康响应读取固定确认状态；
缺少确认的旧镜像无法通过该探针。固定文件分支仍沿用正常健康响应。
File Exchange 配置声明的 checkpoint 凭据和私钥路径由同一具名材料源供给。配置引用的自定义公开签名和
运行密钥可从批准的 Git 归档取得，并校验为 Ed25519 公钥。新槽位启用 File Exchange 时按实际配置读取签名、
存储及服务材料。存储的业务访问由原 File Exchange 操作验证。

## 单 Agent 标准模板发布前序

1. 选用已通过正式预检及采用的同槽 Claude Native 目录和对应的 Prepare。回读目标 Agent 当前配置，
   取实际 Agent ID、模板、配置修订和当前镜像摘要。目标准备镜像从同一 Prepare 的 Claude 条目取得。
2. 通过受保护的私有配置提交 `environments/<slot>/operator/single-agent-template-release.json`。
   顶层 `sourceSha` 使用本轮普通预览 App 的完整提交。`binding` 包含 `schemaVersion: 1`、新的非空字符串 `revision`、
   `target`、`operatorIds` 及可选 `expiresAt`。`target` 包含 `schemaVersion: 1`、本次 `releaseId`、
   `agentId`、`templateId`、`expectedConfigurationRevision`、`expectedImageDigest` 与 `targetImageDigest`。
   `operatorIds` 是恰好包含一个已获准且当前有效的系统管理员用户 UUID 的数组。
3. 在受保护的 API `configuration.mjs` 中接入 `standardTemplateReleaseInput`。从
   `/app/deployment/standard-template-target.json` 读取 `target`，有目标文件时导出
   `{ target, loadReleaseBinding }`。由 `loadReleaseBinding` 使用同一 API 的 `PLATFORM_DATABASE_URL`
   只读查询 `deployment_ops.single_agent_template_release`，核对登记的完整 `source_sha` 与本轮 App 提交相同，
   并核对完整 `binding.target` 与挂载文件一致后返回 `binding`。文件缺失时省略该输入。登记缺失或不符时拒绝操作。
4. 沿受保护 `Deploy preview` 的 `deploy` 入口发布普通目标，使用相同槽位、分支和 `source_sha`。安装器从
   同一渲染的 API/Worker `PLATFORM_DATABASE_URL` Secret 引用、PostgreSQL StatefulSet `POSTGRES_USER` 与
   管理员 Secret 引用中取得绑定，并校验本槽 PostgreSQL Service。安装器在 Helm revision 验证后登记发布资格。
   记录实际普通部署回执与原 `releaseId`。数据库连接及角色由安装输入决定。
5. 由原获准且当前有效的系统管理员通过现有获批的认证 API 回环入口向
   `POST /internal/ops/standard-template-releases/<releaseId>/apply` 提交 `{"schemaVersion":1}`，带本次操作的
   `Idempotency-Key`。目标由已部署绑定决定。若响应未知，使用同一个键和相同的 JSON 请求字节调用
   `POST /internal/ops/standard-template-releases/<releaseId>/result` 查询。结果无法核实时保持未知。
   从原安装 Ready API 使用同一 `PLATFORM_DATABASE_URL` 和
   [现有 Agent 配置回读](preview-verify.ts)，用精确的 `agentId`、`templateId` 和读取截止时间调用
   `readStandardTemplateReleaseAuthority`。核对 `configurationRevision` 和标准 Claude 来源的
   `imageDigest` 与正式发布结果和选定 Prepare 匹配。
6. 从受保护配置移除 `operator/single-agent-template-release.json`，使用原普通 `deploy` 入口完成收口。
   安装器按同一 PostgreSQL 安装和原已部署目标撤销登记。回读确认原登记已撤销、现行 revision 已移除临时
   API 目标挂载，再按具名
   候选流程用实际当前 Agent 修订、Claude 摘要、namespace UID 和准备回执签署 Worker Scope。

此操作沿 [工程 Spec §10.4](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级)
和 [ADR-0013](../../docs/adr/0013-isolate-standard-template-release-authority.md) 的单 Agent 发布授权。

## 模板模型预检失败

普通预览测量失败仍报告 `PREVIEW_PREFLIGHT_MEASUREMENT_FAILED`。在预览日志查看该模板当次尝试下的
`TEMPLATE_PREFLIGHT_FAILED stage=<阶段> code=<分类>` 行。阶段说明执行器或 runner 在哪里观察到失败。

| 阶段 | 检查范围 |
| --- | --- |
| `input-preparation` | 作业输入、配置或签名材料 |
| `pod-startup` | Pod 就绪及其身份、镜像、运行配置回读 |
| `port-forward` | 父子进程握手、端口转发建立、提交前授权时钟探测 |
| `runtime-submit` | 提交意图、Runtime 提交或提交响应 |
| `terminal-evidence` | 事件和终态读取、模型操作事实、正式测量写入或回读 |
| `cleanup` | 预检资源或私有工作文件清理 |
| `unknown` | runner 或预检进程退出时缺少可信的阶段记录 |

分类来自[固定白名单](template-preflight-failure-codes.mjs)。信号中止报告 `ABORTED`，
执行器等待预检进程超时报告 `TIMEOUT`，其他没有有效诊断的子进程失败报告 `CHILD_EXIT`。
分类行不含预检进程原始输出、路径、模型响应或凭据。公开结果沿用现有步骤错误码字段。

**历史诊断。** [#6073](https://github.com/AgoraIO-Extensions/agent-infra/pull/6073) 当时为 p3 首装增加了独立观察。仅在到达该分支时，
runner 才在提交意图落盘后从模型 Pod 逐解析器核 A、AAAA、CNAME、有效期及逐地址 TLS、SNI 和证书。
当时的别名、解析失败、超时、对端、Pod 或策略漂移均报 `PREFLIGHT_NETWORK_DRIFT`。
该版清理前核私有 `initial-model-egress.receipt.json` 和原意图，在原 run/attempt 的受保护日志核
`initial-model-egress` 的安装、版本包、策略、Pod、执行和证书摘要。`unavailable` 保留未知。
探针随后关闭连接，不能证明 Runtime 的实际连接。

`1d7d97f5` 的默认写入器在 pending 通过前即报 `PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN`。
后续观察即使通过仍报 `PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED`，保留 `modelConnection=unproven`，
未交出该轮模型请求。不要在后续版本按这份探针回执判定放行。

`64d2e246` 也曾在 pending 通过前拒绝。该版单独核对首装和具名 runner 时，两者均在 V4 请求前报
`PREVIEW_INITIAL_DISPATCH_ORDER_UNPROVEN`。这些旧拒绝不能证明更早的取件或写入未受理。

**历史诊断（`19779f8a`）。** 依[工程 Spec §10.4.1](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)
区分本机停派、原运行取消和业务撤权。按原 run/attempt、作业及 Execution 核对最早失败步骤和已受理效果。

1. 先核原发布组的当次用途和原签发及材料方的试跑授权。由[原材料引用](#受保护配置引用)核同一安装与实际 UID、
   配置和材料版本，回到原签发端核本款模型和版本、原付款归属、当期用权、有效期与撤权。
   [原 21/21 项](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810#issuecomment-7943382500)只证当时供应和绑定，
   [材料投影](preview-deploy-materials.ts)检查绑定和来源变化，均不证明本次可以交付 Key。缺证停在发送前，不取员工申请补证。
2. 若已通过 pending 并走到 `runtime-submit`，[runner](template-model-preflight-runner.mts)写入独占意图后复核实例与策略。
   首装分支未交付 Key，[`submitInitialTurn`](preview-initial-measurement.ts) 在发出 V4 请求前固定报
   `PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE`。这说明该分支尚未接通，不能据此认定原授权已撤销。
3. [两层返回和原件核对](preview-template-preflight.ts)与业务受理分开。按原意图、Runtime 原答和同回合事实逐笔核操作、
   尝试、结果及用量，分别核终态与每件资源的清理。外层即使记下 `"submitted":"accepted"`，也不能凭它证明模型受理或结清。
   后续 `readInitialAccount` 固定抛错，外层还要求已结和非空用量，均按实现缺口处理。用量未报或费用待核不抹去已证结果。
4. `"submitted":"unknown"`、`unavailable`、零退出码或取消请求均不能单独证明效果。受理、结果或清理未明只在原权限内按原号核回，
   停止新请求。外层不换包、换号或换目录补派，内层不因转发中断重启，不重交 V4 或先续权再查，不用浏览器采样或历史归档补证。

**1.0 的 p3 首装**按[普通 V4 模型预检](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)只核 Codex。
[签件解析](preview-initial-trial.ts)、[安装核对](preview-initial-measurement.ts)和[批次执行](preview-template-preflight.ts)
仍包含原四款校验，不是单款投递入口。按原安装、UID、配置和材料版本核 `initialTrialSha256`、原授权和实际付款人。
不能从已有文件、Key 摘要或 V4 Grant 推定用权。实际装配未核清或无法按单款执行时报告阻断，不起额外作业。

原 [runner](template-model-preflight-runner.mts) 的独占意图、实例、出站策略、授权与期限复核保留。
Codex 预检限一次 V4 Turn。按原操作与尝试核实受理、结果、用量、费用和清理，失答只查原号。
员工个人及 Agent 默认用途另按原申请核对。预检不能签收员工 Web 新会话的 Paseo 效果。

`terminal-evidence` 区分绑定的 Runtime 终态（`TEMPLATE_PREFLIGHT_RUNTIME_*`）、模型事实
（`TEMPLATE_PREFLIGHT_MODEL_FACT_*`）、回复不匹配（`TEMPLATE_PREFLIGHT_REPLY_MISMATCH`）、
事件读取、重放或绑定校验失败，以及证据读写失败。
另有授权的 Claude 历史排查可从原生 Claude Pod 的原轮次中读取已有传输诊断，细分已观察到的模型事实 unknown。
只有会话、轮次、模型配置和单个主模型请求的事实一致，且仍在原读证据时限内，才报告
`TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_UPSTREAM_HTTP_5XX`（观察到上游 HTTP 5xx）、
`TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_TRANSPORT`（传输异常）或
`TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN_RESPONSE_VALIDATION`（响应类型或流校验失败）。
诊断缺失、读取失败或归属不明时保留 `TEMPLATE_PREFLIGHT_MODEL_FACT_UNKNOWN`。
`TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED` 表示观察到 Runtime 错误事件，终态仍待确认。
这些分类无法单独确认模型供应方受理情况。提交、终态和清理以原测量证据为准，
证据缺失时保持未知。重试遵循原提交意图与端口转发恢复条件及既有授权。诊断升级不授予再次提交旧未知请求的权限。

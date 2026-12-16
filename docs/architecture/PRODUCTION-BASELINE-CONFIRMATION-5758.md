# 生产基线一次性确认设计

[#5758](https://github.com/AgoraIO-Extensions/agent-infra/issues/5758) 的 AC-1 设计。适用边界由 [工作流 Spec §10.2](SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)、[§10.3](SPEC-ai-native-development-workflow.md#103-生产部署执行器)、[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级) 和 [§21.2.1](SPEC-agent-infra-M1-engineering-architecture.md#2121-正式-lane-发布流程) 约束。独立评审后按同一 Issue 交付软件。当前生产继续按既有规则拒绝这组未清的失败。

## 固定历史

成功锚点为 `49325066018/1`。它部署 `v0.1.27`、App `9bd93116ca254e8368b7b343166cfc07552f4eb5`、发布 `49096863855/1`，Helm 由 175 变为 176。旧窗口末次为 `49718697384/1`，其 `v0.1.28` Plan 失败，Candidate、Approve、Apply 跳过。仍须按既有失败排查流程核实该次失败归属和新 Plan 的修正。[生产部署运行列表](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/deploy-production.yml) · [旧回执核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7785441872)

| 失败 Apply | 原件和已知效果 | 权威证据仍缺 |
| --- | --- | --- |
| `49489674128/1` | Apply job `152357025216`、ZIP `16855219706`，执行器 `1b41aef155bfda315596464ecc029418b69f8ddd`，私有输入提交 `8b398ab2d45a84b81768b55cf7b6f43cf69d0b78`。Plan 和 Candidate 已过，Apply 的 diff 和外层 gate 已过。内层完整 gate 的普通回读失败，未到预热、Helm 或部署后 Verify。原受保护日志将失败定位到结果库写入前。 | 当时安装与 Helm 存储对象的身份，普通回读各次请求与网关及子执行者的终态，源域对已生效效果的归属。 |
| `49535013176/1` | Apply job `152514273040`、ZIP `16878296710`，执行器 `8fe7fd186f5eea6874fca37afb1204574b89337f`，冻结私有提交 `f7735e3a4b55a268351237527ff6bac0a911d931`。外层 gate 和 diff 通过，部署脚本在最终预写 gate 的普通回读兑换 HTTP 403 退出。已有登记的 scope 与受保护日志。 | 结果库及流水账的精确变化，原失败兑换及可能接受的其他请求的终态，以及历史安装与 revision 对象绑定。旧恢复标记只记录当时的 release 观测。 |
| `49666752955/1` | Apply job `152983728068`、ZIP `16939443117`，执行器 `d0f767bfa1ab6df2fdda40eb1124e06272559102`，冻结私有提交前缀 `e4f379f6`。最终 gate 的普通回读兑换 HTTP 403，日志显示未到预热、Helm、激活或 Verify。两次登记 scope 有原件 `16939203828`、`16939443080`。 | 两次登记及请求与下游接受、拒绝或终止的完整对应，结果库影响，及历史安装与 revision 对象绑定。旧恢复标记只记录当时的 release 观测。 |

三份 ZIP 按原件记录重算并匹配 GitHub 摘要。按表中顺序，原件 SHA-256 分别为 `befe8730c7b1c393c0c9dacff9ccb714349b9c687f5c7633326378e49e2bf6f6`、`b0895e8161d9bb24dfdb2bf62eede0bfbb50907f095499fb179e3d06fcf0515b`、`b411bf240c677f3d49e55732bca21861c81bc438deffbba1f03368ef4fa22106`。它们均指向同一 `v0.1.27`、App 与发布来源，也记录 176 → 176、预检复用、密钥基准更新与删除均为空且读回通过、标准模板 `changed=[]`。这些是当时的观测和已登记的效果。旧受保护日志与 scope 是实际历史写入，作为原件保留。历史安装及 Helm 对象身份与逐域终态仍记未知。[49489674128/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7728234860) · [49535013176/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7733546240) · [49666752955/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7752776173)

以下六次运行的 Plan 失败，Candidate、Approve、Apply 均跳过。按实际时间依次为 `49487135308/1`、`49488449033/1`、`49494946195/1`、`49592147065/1`、`49686859449/1`、`49718697384/1`。窗口还包括 `49443420597/1`、`49462625882/1`、`49478174823/1`、`49699318331/1` 的 accept 失败，以及 `49665316902/1` 的独立 Verify 成功。队列按实际 attempt 时段回查这些运行和每个 job。验收可能产生业务测试效果，须由冻结执行器和回执确认其未触及本次采用或安全相关写入域。窗口内的 Verify 早于第三次失败，不满足确认前 Verify 的时间下界。[生产部署运行列表](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/deploy-production.yml) · [发布队列](../../deploy/release/queue-status.mjs)

## 权威证据

从现有发布队列读取 GitHub Actions 的权威仓库、工作流路径及 ID、受保护 main、原事件和命令、作业和原件。按冻结的执行器提交和完整 attempt job 表校验真实入口、运行者、作业实际起止、结论与工作流定义。完整读取所有页和每次 attempt，并以 artifact ID、attempt 名称、原件摘要、内层仓库、源提交、输入和目标交叉核对下载内容。以实际起止和接受写入区间排序，较晚低编号的重跑也纳入。锚点至此次 Apply 的队列和证据窗口持续重读。缺页、重复冲突、可写区间重叠、无法排序、取消后是否已提交不明、新增不明写入或回滚均停止。普通状态和每日排查登记只归属失败及修正，不承担写入证明。[生产部署工作流](../../.github/workflows/deploy-production.yml) · [发布队列](../../deploy/release/queue-status.mjs) · [生产发布决定](../../deploy/release/production-release.ts)

当前基线由现有受保护执行器直接读取。记录生产目标、ACK 安装标识与 namespace UID、完整 Helm 历史及其存储对象身份、各相关 revision 的状态和顺序、当前选中 revision 的对象 UID 和版本、清单摘要及部署值。以部署值与清单校验 App、Worker、镜像、发布来源与实际 Session 写入阶段。到 API 与 Worker 的 Deployment、当前 ReplicaSet、Pod 归属及运行镜像，核对全部预期副本健康且同一模板，不接受混合滚动或欠副本。用受保护发布与镜像回执锁定实际采用来源，独立 Verify 的前后读回逐项相同。兼容阶段锁定已采用版本及同一 App，启用按原流程另起 Plan。历史无法恢复的对象身份保留未知，当前确认也不为旧成功或失败补发采用快照。本例要求实际采用仍为已交叉核验的 176 和锚点发布来源。观察到安装更换、历史缺口或当前实际采用漂移时停止。[当前采用模型](../../deploy/ack/production-adoption.ts) · [普通回读](../../deploy/ack/ordinary-production-readback.ts) · [生产执行器](../../deploy/ack/production-deploy.ts)

### 旧执行的写入域

为每个旧 attempt 用其受保护 Plan、Apply、日志、scope 和冻结的执行器追踪所有可写分支，再按各域权威原件闭合请求与效果。记录原 attempt、job、目标、操作或请求 ID、已接受的子工作、原执行者及对应权限、终态和生效版本。有正向控制流及全套入口记录可证明从未提交时，记录未提交。请求已发送或可能已受理时，须有目标端对同一 ID 的最终提交、拒绝或撤销证据，覆盖其派生任务和重复投递。仅有进程退出、HTTP 403、时限过期、空列表或当前读回匹配时，仍须取得完整接受边界或有权威的终态和防迟到机制。已提交且终止的操作须在当前基线中逐项确认其效果及兼容性，保留原分类。

| 写入域 | 权威提供方、关联标识与核验点 |
| --- | --- |
| 普通回读和执行者 | 对照 Apply 原保护日志、scope 原件、脚本分支，与登记和兑换服务、Kubernetes API 及下游服务中现有可读的审计或持久状态。关联 scope、purpose、阶段、请求标识、保护作业身份和目标安装。对各次提交确认服务端决定和所有下游工作终止。现有受保护普通回读提供 scope 与分副本结果，不能凭该结果推断旧请求完整终态。详见 [普通回读实现](../../deploy/ack/ordinary-production-readback.ts)。 |
| Helm、迁移、预热及子工作 | 以原 `deploy.sh` 和保护日志定位 gate、预热、迁移和 Helm 提交边界。对照 Helm 实际历史对象、Kubernetes 作业及 Pod UID、父对象 UID 与审计。若可能触及 Platform 或 Directory 迁移，以所属数据库迁移账本及挂钩作业终态核对实际应用版本、作业身份和用户可见安全影响。当前迁移检查只证明当前状态时，必须另有原提交未受理或实际已终止的证据。预热的作业、缓存镜像及其他冻结输入触及的子执行者同样逐项闭合。详见 [部署脚本](../../deploy/ack/deploy.sh) · [迁移作业](../../deploy/ack/chart/templates/migrations.yaml)。 |
| 密钥基准及运行输入 | 读保护 Secret 的对象 UID、`resourceVersion`、历史摘要和当前摘要，绑定安装、旧执行请求及各 retained revision 的输入摘要。由对象历史或 API 审计核对原写入结果、CAS 条件及迟到时会否仍能应用。只读回匹配不能覆盖可能生效的旧写。回执仅用摘要和操作引用。详见 [密钥基准读回与同步](../../deploy/ack/secret-baseline.ts)。 |
| 预检测量、结果及采用 | 由现有预检 attempt ledger、结果 Secret、生产采用快照和归档核对安装、快照、tuple、运行 attempt、结果 ID 与 CAS 版本，证明采用能力终止及迟到结果不可能被新 Plan 采用。若能证明只剩纯测量未知且按工程 Spec §10.4.1 永远不能写入或被采用，该测量保留未知。已受理的结果发布、可改变批准结果的存储写或可复用的授权仍待证实终止。详见 [预检 attempt](../../deploy/ack/preflight-attempts.ts) · [预检结果](../../deploy/ack/preflight-results.ts)。 |
| 历史回执及其他保护对象 | 以 Kubernetes API 的 namespace、对象 UID、摘要及授权请求终态核对不可变历史投影与旧日志、scope 的实际创建。用冻结的历史执行器判断适用性。可能提交的历史对象须有创建、拒绝或未到入口的证据，必要时读取当时对象和保留引用。详见 [历史回执部署](../../deploy/ack/production-historical-receipt-deploy.ts)。 |
| 标准模板发布和激活 | 由 Platform 发布目录及发布记录提供 publication ID、模板、源版本、原 run/attempt、输入绑定、受理工作和最终状态。对开始前的 active publication、可能的 prepare、partial、activate 和目标读回按 ID 核对现有效果。原 `changed=[]` 与无调用须与原控制流和受理边界吻合。若可能有 prepared、partial 或外部步骤延迟启用，当前 active 一致也不足以放行。详见 [生产发布执行器](../../deploy/ack/template-publication-deploy.ts) · [目录读回](../../deploy/ack/production-publication-read.ts) · [工作流 §10.3.3](SPEC-ai-native-development-workflow.md#1033-标准模板自动发布)。 |

这些入口提供当前对象、原件或部分操作状态。是否仍保留有完整覆盖的旧服务端记录、原操作终态和同次安装历史，需要独立的现场事实。遇到来源只提供当前读回、记录已过保留期、请求无法归属或未知域时，确认缺证并停写。实现可以校验事实的来源、身份、关联、时序和完备性，不能补造旧事实。

## 绑定指定 Plan 和一次写入

1. 发布 Agent 沿用原 release 或 Daily 派单、目标和修正要求。对旧历史 验证完整边界、逐域效果及终态后，用现有 `verify` 命令取得第一次成功的独立 Verify。其开始晚于相关 attempt 和可写工作的终态，其前后实际采用相同。Daily 保持当前冻结和排查去重，单凭队列空闲或 Verify 成功继续拒绝。
2. 用现有受保护 `deploy` 的只读 Plan 冻结确认材料。材料绑定凭证版本、固定旧历史及原件摘要、当前实际基线、第一次 Verify 的完整原件身份、本次原有授权来源、工作流 run/attempt、Plan job、执行器、App、镜像发布及镜像回执、私有 Helm 提交、阶段、预期 revision 和全部冻结输入摘要。唯一指定的 Plan 由该合法派单的实际原生 run/attempt、Plan job 和原件确立。队列若观察到替换或竞争的确认 Plan 则停止，不按运行编号或先抢到写入资格选择。现有 Candidate 检查继续按原顺序运行。
3. Plan 原件固定后，在现有独立读工作流取得第二次成功的 `verify`。其实际开始晚于 Plan 原件完成，前后读回与第一次 Verify 及 Plan 的实际基线完全一致。通过同仓同工作流原生 run/attempt、Verify 作业和原件摘要绑定。只接受窗口内唯一可归属的结果，后续冲突、无法排序或重叠的 Verify 停止。用现有 `production-approval` 的 Approve 呈现指定 Plan 和确认理由。Apply 从 GitHub 读回同一 attempt 的实际 Plan、Candidate、受保护 Approve 及适用的原生审核记录，并核对 Plan 原件 ID、摘要、冻结输入和作业依赖。Approve 须审批已经固定的 Plan，第二次 Verify 须在 Apply 写前复读之前完成。两者均绑定同一冻结基线，任一项缺失、尝试无法归属或写前出现漂移则停止。[原审批与 Apply](../../.github/workflows/deploy-production.yml)
4. 受保护 Apply 在镜像与源输入复读后，在第一个可改变部署状态或权威数据的动作之前，再读完整队列、两次 Verify、原审批、当前实际采用与各域终态和防迟到边界。检查应先于预检 ledger 写、密钥基准、结果采用、历史对象、预热、Helm、迁移与发布等入口，包括早于 `deploy.sh` 的写入分支。保留现有审批原因复核、镜像、网络、回滚及兼容与启用检查。如果现有动作只能先写再取得所需证据，该分支停写。受保护日志和 scope 仍按原范围登记。[Apply 顺序](../../deploy/ack/production-deploy.ts) · [原部署门禁](../../deploy/ack/PRODUCTION-DEPLOY.md)
5. 使用既有受保护生产执行身份，按本票固定历史和生产目标使用一个持久、服务端原子创建的消费记录。键不包含候选、Plan、attempt 或日期。记录带当前安装和基线、指定 Plan 原件摘要、两次 Verify 原件、审批引用和该 Apply 唯一执行身份。候选存储是现有受保护 namespace 中可精确读回的 immutable ConfigMap，沿用已有对象创建模式，但需验证现有身份具备该记录的 `get` 和 `create` 能力、原生 create-only 语义以及消费记录的保留边界。要能权威辨别创建、身份变化、清理或还原后的状态。缺证时拒绝。消费记录写入是部署效果开始前的提交点。只有同一仍存活的 Apply 收到自己的明确创建成功且原样按 UID 读回、最后一次门禁复读通过时，才能进入原写入路径。[现有原子创建与原件读回](../../deploy/ack/production-historical-receipt-deploy.ts)
6. Apply 完成后保留其原有读回和独立的部署后 Verify。结果仍进入既有状态、失败与排查路径。历史失败、旧原件、旧效果和未知状态继续如实显示。

### 并发与中断

Apply 建立消费记录前，无部署副作用的重入只适用于同一指定 Plan，且权威队列、请求终态和存储同时证明此前从未提交消费，原审批和证据仍有效。GitHub rerun 的新 attempt、替换 Plan、跨 Plan 或变更冻结输入均无法使用旧确认。已有其他可写运行或保护信息发生漂移时停止。通过成功创建和本人执行身份区分并发调用，服务端已存在的记录只供核对。

创建返回超时、冲突或执行中断时，状态入口据存储读回固定键、对象 UID、绑定摘要和受保护作业状态。读到匹配记录即可证明确认已消费。部署效果是否已提交按原权威读回核实。即使读回证明本次超时已落盘，任何新执行上下文都不能继续写。若读回缺失且未证明原请求从未提交或无法迟到，或记录权限、连续性、时序及身份不明，保持未知并停止。消费后门禁失败或 writer 崩溃仍视为已消费，后续走现有排查或回滚暂停。记录应保留并能审计，遇到 namespace 或记录替换、删除、状态回退或不可读时，关闭例外。当前存储和授权无法提供上述保证时，完整合成设计仍可验证，现场继续拒绝。

## 离线验证与现场缺口

AC-2 至 AC-5 的实现验证由现有 release CLI、Daily 判定、队列读取和 workflow 的 Plan、Apply、独立 Verify 入口贯穿。固定三份真实旧回执的脱敏形态仍须拒绝。合成权威来源覆盖正式受保护入口完整成功一次，检查确切请求顺序和副作用计数。

- 时间线反例覆盖错仓库或工作流、漏页、原件及 attempt 错配、较晚低编号重跑、重叠或同秒不明、未确认的取消和回滚、最新 Plan 修正缺失。
- 写入域反例分别覆盖无权威终态、失去请求归属、迟到提交、未决模板激活、密钥基准和结果 CAS 漂移、迁移重复及可再次采用的旧预检。另覆盖只剩不可采用的纯测量未知仍如实保留。
- Apply 反例覆盖审批未绑定已完成 Plan、Verify 顺序或基线错配、混合副本、候选来源或输入变更、镜像回读后的漂移、同 Plan 双执行、跨 Plan 竞争、提交前中断、已写但响应丢失、消费后中断与权威记录不可读。用独立进程验证消费，不依赖进程内状态。
- 保留 [#5755](https://github.com/AgoraIO-Extensions/agent-infra/issues/5755) 的正常核对，普通升级、兼容后同 App 启用、仅 Plan 失败、取消和回滚对照。回执分列通过、跳过、失败及缺少的现场事实。

三次旧 Apply 仍缺可独立验证的逐域终态、接受边界与迟到影响证据。当前安装、完整 Helm 历史与实际采用、两次独立 Verify、指定 Plan 原审批，以及消费记录的权限、持久性和权威读回亦须按正式入口核实。设计评审和离线通过均不授予生产准入。

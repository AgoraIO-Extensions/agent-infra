# 生产基线一次性确认设计

[#5758](https://github.com/AgoraIO-Extensions/agent-infra/issues/5758) 的 AC-1 设计。适用边界由 [工作流 Spec §10.2](SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)、[§10.3](SPEC-ai-native-development-workflow.md#103-生产部署执行器)、[工程 Spec §10.4](SPEC-agent-infra-M1-engineering-architecture.md#104-模板与自定义镜像升级) 和 [§21.2.1](SPEC-agent-infra-M1-engineering-architecture.md#2121-正式-lane-发布流程) 约束。独立评审后按同一 Issue 交付软件。当前生产继续按既有规则拒绝这组未清的失败。

## 固定历史

成功锚点为 `49325066018/1`，Apply job `151810553950`，实际 `Apply` 步骤为 2026-12-14 16:35:39–17:25:46 UTC。旧 Apply 原件 `16788533439` 缺少 `productionAdoption`。该运行部署 `v0.1.27`、App `9bd93116ca254e8368b7b343166cfc07552f4eb5`、发布 `49096863855/1`，Helm 由 175 变为 176。旧窗口末次为 `49718697384/1`，其 `v0.1.28` Plan 失败，Candidate、Approve、Apply 跳过。仍须按既有失败排查流程核实该次失败归属和新 Plan 的修正。[生产部署运行列表](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/deploy-production.yml) · [成功 Apply 原件](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/49325066018/artifacts/16788533439) · [旧回执核对](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7785441872)

| 失败 Apply | 原件和已知效果 | 权威证据仍缺 |
| --- | --- | --- |
| `49489674128/1` | Apply job `152357025216`、ZIP `16855219706`，执行器 `1b41aef155bfda315596464ecc029418b69f8ddd`，私有输入提交 `8b398ab2d45a84b81768b55cf7b6f43cf69d0b78`。Plan 和 Candidate 已过，Apply 的 diff 和外层 gate 已过。内层完整 gate 的普通回读失败，未到预热、Helm 或部署后 Verify。记录证明第二次 gate 退出，结果库是否已经提交仍须独立核验。 | 当时安装与 Helm 存储对象的身份，普通回读各次请求与网关及子执行者的终态，源域对已生效效果的归属。 |
| `49535013176/1` | Apply job `152514273040`、ZIP `16878296710`，执行器 `8fe7fd186f5eea6874fca37afb1204574b89337f`，冻结私有提交 `f7735e3a4b55a268351237527ff6bac0a911d931`。外层 gate 和 diff 通过，部署脚本在最终预写 gate 的普通回读兑换 HTTP 403 退出。已有登记的 scope 与受保护日志。 | 结果库及流水账的精确变化，原失败兑换及可能接受的其他请求的终态，以及历史安装与 revision 对象绑定。旧恢复标记只记录当时的 release 观测。 |
| `49666752955/1` | Apply job `152983728068`、ZIP `16939443117`，执行器 `d0f767bfa1ab6df2fdda40eb1124e06272559102`，冻结私有提交前缀 `e4f379f6`。最终 gate 的普通回读兑换 HTTP 403，日志显示未到预热、Helm、激活或 Verify。两次登记 scope 有原件 `16939203828`、`16939443080`。 | 两次登记及请求与下游接受、拒绝或终止的完整对应，结果库影响，及历史安装与 revision 对象绑定。旧恢复标记只记录当时的 release 观测。 |

三份 ZIP 按原件记录重算并匹配 GitHub 摘要。按表中顺序，原件 SHA-256 分别为 `befe8730c7b1c393c0c9dacff9ccb714349b9c687f5c7633326378e49e2bf6f6`、`b0895e8161d9bb24dfdb2bf62eede0bfbb50907f095499fb179e3d06fcf0515b`、`b411bf240c677f3d49e55732bca21861c81bc438deffbba1f03368ef4fa22106`。它们均指向同一 `v0.1.27`、App 与发布来源，也记录 176 → 176、预检复用、密钥基准更新与删除均为空且读回通过、标准模板 `changed=[]`。这些是当时的观测和已登记的效果。旧受保护日志与 scope 是实际历史写入，作为原件保留。历史安装及 Helm 对象身份与逐域终态仍记未知。[49489674128/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7728234860) · [49535013176/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7733546240) · [49666752955/1 原件](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666#issuecomment-7752776173)

以下六次运行的 Plan 失败，Candidate、Approve、Apply 均跳过。按实际时间依次为 `49487135308/1`、`49488449033/1`、`49494946195/1`、`49592147065/1`、`49686859449/1`、`49718697384/1`。窗口还包括 `49443420597/1`、`49462625882/1`、`49478174823/1`、`49699318331/1` 的 accept 失败，以及 `49665316902/1` 的独立 Verify 成功。队列按实际 attempt 时段回查这些运行和每个 job。验收可能产生业务测试效果，须由冻结执行器和回执确认其未触及本次采用或安全相关写入域。窗口内的 Verify 早于第三次失败，不满足确认前 Verify 的时间下界。[生产部署运行列表](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/deploy-production.yml) · [发布队列](../../deploy/release/queue-status.mjs)

## 权威证据

从现有发布队列读取 GitHub Actions 的权威仓库、工作流路径及 ID、受保护 main、原事件和命令、作业和原件。按冻结的执行器提交和完整 attempt job 表校验真实入口、运行者、作业实际起止、结论与工作流定义。完整读取所有页和每次 attempt，并以 artifact ID、attempt 名称、原件摘要、内层仓库、源提交、输入和目标交叉核对下载内容。以实际起止和接受写入区间排序，较晚低编号的重跑也纳入。锚点至此次 Apply 的队列和证据窗口持续重读。缺页、重复冲突、可写区间重叠、无法排序、取消后是否已提交不明、新增不明写入或回滚均停止。普通状态和每日排查登记只归属失败及修正，不承担写入证明。[生产部署工作流](../../.github/workflows/deploy-production.yml) · [发布队列](../../deploy/release/queue-status.mjs) · [生产发布决定](../../deploy/release/production-release.ts)

### 原采用与当前安装

从 GitHub 原生作业和原件取得成功 Apply 的执行器、原发布及真实写入时段。经现有 ACK 集群审计 Logstore 的只读路径，从该集群的 API Server 审计中取 Helm 存储 namespace 和 r176 存储对象的具名创建与写入记录，核对 ACK 资源标识、实际认证主体、服务端分配的 namespace 和对象 UID、对象版本、审计 ID、请求与完成时段。原受保护 Apply 日志提供 Helm 操作及可关联的请求信息。只有能把服务端事件唯一归属到原作业时才接受。继续核对该集群和 namespace 的生命周期、对象创建与更新、删除、裁剪、恢复，直到本次 Apply 写前。控制面恢复或审计源更替须用已授权读面的管理事件核实，不能只查工作负载 namespace。取全相关主体的事件，核对保留窗口、分页、采集覆盖和恢复记录。若仅能读取当前对象、存在其他可能的执行者或缺少足以关联的事件字段，停止。[现有 ACK/SLS 审计核验路径](../../deploy/ack/SESSION-RESERVE-UNKNOWN-RECOVERY.md#0-启用前检查) · [ACK API Server 审计](https://www.alibabacloud.com/help/en/ack/ack-managed-and-ack-dedicated/security-and-compliance/work-with-cluster-auditing)

发布负责人经上述现有只读身份取得受控查询引用和原件。Apply 须在现有获权的可信读面独立核验原始记录及其最新覆盖边界，摘要用于固定读取结果。无法在现有权限下验证来源与连续性时停写。旧采用快照仍缺失，独立证据只证明本例所需的历史安装、r176 对象身份及连续性。

当前基线由现有受保护执行器直接读取。记录生产目标、ACK 安装标识与 namespace UID、完整 Helm 历史及其存储对象身份、各相关 revision 的状态和顺序、当前选中 revision 的对象 UID 和版本、清单摘要及部署值。以部署值与清单校验 App、Worker、镜像、发布来源与实际 Session 写入阶段。到 API 与 Worker 的 Deployment、当前 ReplicaSet、Pod 归属及运行镜像，核对全部预期副本健康且同一模板，不接受混合滚动或欠副本。用受保护发布与镜像回执锁定实际采用来源，独立 Verify 的前后读回逐项相同。兼容阶段锁定已采用版本及同一 App，启用按原流程另起 Plan。旧原件和其他历史未知照实保留。本例要求实际采用仍为已交叉核验的 176 和锚点发布来源。安装 UID 或 Helm 对象替换、历史裁剪或缺口、当前采用漂移均停止，即使两次 Verify 看到相同清单和发布。[当前采用模型](../../deploy/ack/production-adoption.ts) · [普通回读](../../deploy/ack/ordinary-production-readback.ts) · [生产执行器](../../deploy/ack/production-deploy.ts)

### 旧执行的写入域

为每个旧 attempt 用其受保护 Plan、Apply、日志、scope 和冻结的执行器追踪所有可写分支，再按各域权威原件闭合请求与效果。记录原 attempt、job、目标、操作或请求 ID、已接受的子工作、原执行者及对应权限、终态和生效版本。有正向控制流及全套入口记录可证明从未提交时，记录未提交。请求已发送或可能已受理时，须有目标端对同一 ID 的最终提交、拒绝或撤销证据，覆盖其派生任务和重复投递。仅有进程退出、HTTP 403、时限过期、空列表或当前读回匹配时，仍须取得完整接受边界或有权威的终态和防迟到机制。已提交且终止的操作须在当前基线中逐项确认其效果及兼容性，保留原分类。

三版冻结执行器在预检复用时先执行写前 gate，再读同一结果 Secret 比较序列化结果。有变化才按该版本提交 PATCH。命令失败会退出，成功则要求再过 gate。历史回执路径即使结果未变也会在创建前额外调用 gate。后两次回执的 diff、gate、deploy 顺序及部署内部 gate 失败与已发出的结果 PATCH 不相容。首笔的 diff、gate、gate 无法独立判明结果。只有完整原回执、保护日志和两次 scope 证明阶段及失败，且独立权威审计同时证明锚点已提交的 UID 和版本、冻结比较前后的最新读回及请求终态完整，才可排除已成功或仍可能生效的发布。首笔才能据此定位到历史回执分支的创建之前。缺响应元数据、无法排序、出现额外请求或缺少实际采用依据时停写。尾部日志须与原回执核对，作业结束、HTTP 状态或审计空列表均不足以证明未提交。

原成功 Apply 的实测采用可由同一版本条件 JSON Patch 同时提交测量账本及结果归档。复核原 Plan 的键与工具，以及首次同一对象读回的账本切换边界。随后逐笔核对原生读写间隔内同一 UID、版本及完整内容，并用原 Plan 和原认证主体核对每次登记的资格、归属、测量终态和采用时效。每次变更后的读回和下次变更前的读取是两份先后可证的请求。原执行器在原子采用后还独立读回并比较完整结果库。模板采用绑定候选执行标识和有效期，保留容量由已采用归档内的容量档及非当前镜像证明。结果一致时没有再次提交 merge PATCH。只有发布的首快照、Helm revision 176 的原归档与挂载内容吻合，且原状态足以证明全部效果和请求已终止，才能继续确认。受保护审计缺少这些原件时停写。

由发起方与目标端的全量记录闭合请求集合。已受理的请求要沿相同 operation ID、UID 与父子关系逐一核对事务、Hook、Job、重试、outbox、调谐和派生事务。已受理后丢响应、父进程退出、入口检查过代际仍有可提交子事务，以及旧请求本就没有代际，都继续视为未决。若用现有防迟到条件代替终态，条件须在目标域最终持久提交点原子拒绝该原请求，并证明无已越过检查的在途事务。生产队列只串行化既有受保护作业。外部请求和子工作仍需各域自己的权威证据。

| 写入域 | 权威提供方、关联标识与核验点 |
| --- | --- |
| 普通回读和执行者 | 经 GitHub Actions 的 run 工件列表和具名 artifact 读面验证登记，绑定仓库、run/attempt、purpose、phase、规范化 `scope.txt`、名称、实际 ID 与 ZIP 摘要。用冻结执行器重算 scope 和名字。由 Kubernetes 中原 Apply 具名引用的受保护日志 Secret 确认调用区间。逐笔交叉核对兑换服务及各下游的 challenge、请求、受理和终态，或按下节验证限定的替代证明。scope 或部分副本响应无法确认全部请求的终态。 |
| Helm、迁移、预热及子工作 | 以原 `deploy.sh` 和保护日志定位 gate、预热、迁移和 Helm 提交边界。对照 Helm 实际历史对象、Kubernetes 作业及 Pod UID、父对象 UID 与审计。若可能触及 Platform 或 Directory 迁移，以所属数据库迁移账本及挂钩作业终态核对实际应用版本、作业身份和用户可见安全影响。当前迁移检查只证明当前状态时，必须另有原提交未受理或实际已终止的证据。预热的作业、缓存镜像及其他冻结输入触及的子执行者同样逐项闭合。详见 [部署脚本](../../deploy/ack/deploy.sh) · [迁移作业](../../deploy/ack/chart/templates/migrations.yaml)。 |
| 密钥基准及运行输入 | 读保护 Secret 的对象 UID、`resourceVersion`、历史摘要和当前摘要，绑定安装、旧执行请求及各 retained revision 的输入摘要。由对象历史或 API 审计核对原写入结果、CAS 条件及迟到时会否仍能应用。归档中可读取原摘要与当前基准一致分别验证。回执仅用摘要和操作引用。详见 [密钥基准读回与同步](../../deploy/ack/secret-baseline.ts)。 |
| 预检测量、结果及采用 | 由现有预检 attempt ledger、结果 Secret、生产采用快照和归档核对安装、快照、tuple、运行 attempt、结果 ID 与 CAS 版本，证明采用能力终止及迟到结果不可能被新 Plan 采用。若能证明只剩纯测量未知且按工程 Spec §10.4.1 永远不能写入或被采用，该测量保留未知。已受理的结果发布、可改变批准结果的存储写或可复用的授权仍待证实终止。详见 [预检 attempt](../../deploy/ack/preflight-attempts.ts) · [预检结果](../../deploy/ack/preflight-results.ts)。 |
| 历史回执及其他保护对象 | 以 Kubernetes API 的 namespace、对象 UID、摘要及授权请求终态核对不可变历史投影与旧日志 Secret 的实际创建。用冻结的历史执行器判断适用性。可能提交的历史对象须有创建、拒绝或未到入口的证据，必要时读取当时对象和保留引用。详见 [历史回执部署](../../deploy/ack/production-historical-receipt-deploy.ts)。 |
| 标准模板发布和激活 | 由 Platform 发布目录及发布记录提供 publication ID、模板、源版本、原 run/attempt、输入绑定、受理工作和最终状态。对开始前的 active publication、可能的 prepare、partial、activate 和目标读回按 ID 核对原版与新版的效果、调谐者、续做、重试和事务终态。原 `changed=[]` 与无调用须与原控制流和受理边界吻合。若可能有 prepared、partial 或外部步骤延迟启用，当前 active 一致也不足以放行。详见 [生产发布执行器](../../deploy/ack/template-publication-deploy.ts) · [目录读回](../../deploy/ack/production-publication-read.ts) · [工作流 §10.3.3](SPEC-ai-native-development-workflow.md#1033-标准模板自动发布)。 |

这些入口提供当前对象、原件或部分操作状态。是否仍保留有完整覆盖的旧服务端记录、原操作终态和同次安装历史，需要独立的现场事实。遇到来源只提供当前读回、记录已过保留期、请求无法归属或未知域时，确认缺证并停写。实现可以校验事实的来源、身份、关联、时序和完备性，不能补造旧事实。

### 普通回读的替代证明

[#5762](https://github.com/AgoraIO-Extensions/agent-infra/issues/5762) 对工程 Spec §10.4.4 的设计补充限于固定历史中三次失败 Apply 的普通回读。逐笔路径仍使用原权威记录。替代路径只在缺少兑换及下游终态时证明这部分的影响边界。即使该子条件成立，每笔未能观察到的兑换和任务终态仍记未知，保留已知效果、已记录的失败及冲突。原件引用、安装及 r176 连续性、其他写入域、末次失败修正和指定 Plan 的授权、Verify、一次消费要求适用于两条路径。现行执行器仍要求逐笔资料并拒绝缺证的生产历史。 [工程 Spec §10.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1044-旧生产-apply-的效果与终态) · [#5758 软件交付回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/5758#issuecomment-7796154562)

1. 先用独立原件建立完整覆盖范围。以原生作业、逐次登记和实际执行区间锚定冻结调用者，再对照部署对象及逐副本镜像、配置和生命周期历史，绑定当时的安装、Helm revision、实际渲染、API 和 Directory 副本及其重启、替换和可服务时间。用路由、端点与权限变更的原始记录核对从所有调用者到每个可达接收端及下游的实际身份、配置和分支，包括中间代理、错路由、并发、重试、混合副本和任何旧旁路。覆盖从最早可能发出请求，到最后一次可能服务、完成或采用返回值的时段。只有当前端点清单或旧执行器自身的声明时拒绝。 [冻结登记](https://github.com/AgoraIO-Extensions/agent-infra/blob/d0f767bfa1ab6df2fdda40eb1124e06272559102/deploy/ack/production-action/register.ts#L35-L66) · [冻结接收端装配](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/apps/platform-api/src/deployment-entry.ts#L544-L584)
2. 按每一条可达路径及该路径的每个有效时段分别验证下表两项条件。某一路径的无写入能力证据与另一路径的无采用能力证据不能拼成通过。对同一路径不同时段也不得拼接。用步骤 1 的完整覆盖范围分别对账两项证明，防止它们共同遗漏一路或一段。缺记录、证据冲突、无法独立重建范围或任何一项仍不明时拒绝。

| 同一路径、同一有效时段 | 原始证据核验 |
| --- | --- |
| 接收端及下游无法改变发布或安全状态 | 以各实装镜像及其源码、实际路由配置和有效身份权限核清认证、发现和兑换的成功、拒绝、重试及异常分支。逐项追到 Worker 观测读取、Platform 数据库、Directory 服务和其数据库。核对实际角色、连接目标、事务和 savepoint、函数实现及权限、回退、回调和异步派生。对涉及发布、预检采用、密钥、身份或访问控制的写能力，以及不能证明隔离的子工作，保留阻断。原生校验和真实授权拒绝必须按生效点与范围解释。源码里的只读事务只说明该分支的设计，须同安装事实交叉印证。 |
| 所有旧调用者和子执行者无法再采用该路径的返回值 | 追踪旧 helper、私有 gate、其所有并发调用者、下游子执行者、缓存或中间产物和可重试消费者，直至原决策和最终持久提交点。逐路径以原进程、调用链、目标审计及事务或工作终态证明无待投递或可再次采用的结果。依赖既有代际、许可或时效条件时，证明它在最终提交点原子生效，并排除已越过检查的在途事务、已经采信返回值的旧调用者、迟到响应与延迟重试。只能证明入口关停、父作业结束或当前未变时拒绝。 |

按固定历史表的三个冻结执行器分别核查发送端，核对差异后再按实际镜像查接收端。以下是从公开源码能复核的分支和提交边界。

- 接收端的 challenge 和 JTI 在各进程内保存。错误副本可返回 421，发现和兑换可能并发。单笔 403 或超时不足以闭合其他副本、已受理的同批请求与下游事务。核对实际 Pod 生命周期、路由和签发、过期与重启边界，区分未被受理、已进入下游、响应尚可投递以及已被调用者采用。 [旧接收端](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/apps/platform-api/src/ordinary-production-readback.ts#L116-L297) · [第一次发送端](https://github.com/AgoraIO-Extensions/agent-infra/blob/1b41aef155bfda315596464ecc029418b69f8ddd/deploy/ack/ordinary-production-readback.ts#L183-L214) · [第二次发送端](https://github.com/AgoraIO-Extensions/agent-infra/blob/8fe7fd186f5eea6874fca37afb1204574b89337f/deploy/ack/ordinary-production-readback.ts#L229-L264) · [第三次发送端](https://github.com/AgoraIO-Extensions/agent-infra/blob/d0f767bfa1ab6df2fdda40eb1124e06272559102/deploy/ack/ordinary-production-readback.ts#L206-L242)
- Worker 观测读取包含独立时钟读取和 Platform 事务，后续 gate 状态读取与 Directory 请求并行。Directory 从其数据库运行 `SECURITY DEFINER` 函数。核查真实连接、角色、函数及实际副本的下游事务和权限。客户端提前退出或读回 `null` 仍需独立关闭两库及派生工作的影响。 [Platform 读取](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/packages/platform-store/src/conversation-execution.ts#L464-L556) · [Directory 入口](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/apps/enterprise-directory-sync/src/service.ts#L42-L63) · [Directory 事务](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/packages/enterprise-directory-store/src/index.ts#L86-L99) · [Directory 函数与授权](https://github.com/AgoraIO-Extensions/agent-infra/blob/9bd93116ca254e8368b7b343166cfc07552f4eb5/packages/enterprise-directory-store/src/index.ts#L124-L140)
- 原 helper 返回结果可驱动私有 gate 的 journal、滚动及审批判断，须继续追到所有实际消费者和对应提交点。只看到公开调用契约时，私有消费者的实际布置和终止仍未知。 [冻结调用契约](https://github.com/AgoraIO-Extensions/agent-infra/blob/d0f767bfa1ab6df2fdda40eb1124e06272559102/deploy/ack/PRODUCTION-DEPLOY.md#L302-L324)

### 新增验收运行

每次新增验收均按其冻结执行器及完整作业边界核验。逐个核对实际调用、派生请求、可达受保护对象，以及诊断日志的具名保存和裁剪。日志引用需与相应 namespace、对象 UID、版本及审计记录交叉核对。核实本次是否写入、是否枚举历史对象、哪些对象可被裁剪、条件删除有无提交、原件及读取历史是否仍连续。保留可证实际效果，权威读面无法确认的部分继续阻断。

`49956852088/1` 是原窗口之外的缺证对照。原生 Plan 运行了业务验收并失败，Candidate、Approve 和 Apply 均跳过。冻结的 `accept` 在 Plan 内调用业务验收，且失败退出仍进入日志保存，可能执行旧日志裁剪。当前元数据与已知日志引用无法证明这些效果的实际范围或原件连续性。其业务及保护对象影响仍待核，该运行留在固定历史之外并继续阻断。 [新增运行与取证边界](https://github.com/AgoraIO-Extensions/agent-infra/issues/5758#issuecomment-7794309891) · [冻结验收入口](https://github.com/AgoraIO-Extensions/agent-infra/blob/a054697715152b0a82ff8ccac145ec3c497e8fec/deploy/ack/production-deploy.ts#L2694-L2728) · [冻结日志保存及裁剪](https://github.com/AgoraIO-Extensions/agent-infra/blob/a054697715152b0a82ff8ccac145ec3c497e8fec/deploy/ack/production-deploy.ts#L3348-L3393) · [失败后保存](https://github.com/AgoraIO-Extensions/agent-infra/blob/a054697715152b0a82ff8ccac145ec3c497e8fec/deploy/ack/production-deploy.ts#L3482-L3491)

## 绑定指定 Plan 和一次写入

1. 发布 Agent 沿用原 release 或 Daily 派单、目标和修正要求。对旧历史按工程 Spec §10.4.4 验证完整边界、逐域效果及防迟到证据后，用现有 `verify` 命令取得第一次成功的独立 Verify。其开始晚于相关 attempt、可写工作的终态及可证的采用能力终止边界，其前后实际采用相同。Daily 保持当前冻结和排查去重，单凭队列空闲或 Verify 成功继续拒绝。
2. 用现有受保护 `deploy` 的只读 Plan 冻结确认材料。材料绑定凭证版本、固定旧历史及原件摘要、当前实际基线、第一次 Verify 的完整原件身份、本次原有授权来源、工作流 run/attempt、Plan job、执行器、App、镜像发布及镜像回执、私有 Helm 提交、阶段、预期 revision 和全部冻结输入摘要。唯一指定的 Plan 由该合法派单的实际原生 run/attempt、Plan job 和原件确立。队列若观察到替换或竞争的确认 Plan 则停止，不按运行编号或先抢到写入资格选择。现有 Candidate 检查继续按原顺序运行。
3. Plan 原件固定后，在现有独立读工作流取得第二次成功的 `verify`。其实际开始晚于 Plan 原件完成，前后读回与第一次 Verify 及 Plan 的实际基线完全一致。通过同仓同工作流原生 run/attempt、命令 `verify` 的原生 `Plan` 作业及 `Plan` 步骤、`deploy-plan-receipt-<attempt>` 工件和摘要绑定。Candidate、Approve 与 Apply 均须跳过。只接受窗口内唯一可归属的结果，后续冲突、无法排序或重叠的 Verify 停止。用现有 `production-approval` 的 Approve 呈现指定 Plan 和确认理由。Apply 从 GitHub 读回同一 attempt 的实际 Plan、Candidate、受保护 Approve 及适用的原生审核记录，并核对 Plan 原件 ID、摘要、冻结输入和作业依赖。Approve 须审批已经固定的 Plan，第二次 Verify 须在 Apply 写前复读之前完成。两者均绑定同一冻结基线，任一项缺失、尝试无法归属或写前出现漂移则停止。[原审批与 Apply](../../.github/workflows/deploy-production.yml)
4. 受保护 Apply 核准 Plan、候选和原批准。镜像与源输入复读后，在只读阶段核对队列、两次 Verify、当前实际采用及各域终态和防迟到边界。一次消费在所有部署副作用前完成，早于 `bindProductionMeasurement` 的 `reclaimStalePreflightPods`，也早于 Secret 同步、ledger、结果采用、历史对象、预热、Helm、迁移和发布。密钥无变化而跳过写回调、回收错误被捕获时仍执行相同门禁。原审批复核、网络、发布、回滚和兼容门禁在原时点再次执行。受保护证据沿原路径登记，拒绝或消费未明时只留本次诊断证据，日志保留清理不得在消费前发生。
5. 复用执行器已有 `get` 与 `patch` 的具名对象 `agent-infra-deployer/production-secret-baseline`，以服务端原子条件 PATCH 增加本例的固定消费注解。保护 Secret 数据与归档字节。Plan 冻结同一安装与此对象的 namespace UID、对象 UID、`resourceVersion`、当前和归档摘要。写前验证 ACK/SLS 原件覆盖其自冻结起的连续性，排除已受理而未终止的早先请求、删除、替换、恢复或清除旧消费。以同一 JSON Patch 比较对象 UID 和冻结版本并写入注解。先验证该精确版本没有消费标记。版本变化、值已存在或任何恢复记录出现时不在本 Plan 中更新对象版本重新争抢。注解绑定固定历史、安装、指定 Plan ZIP 摘要、前后 Verify、原批准及唯一的 Apply job。同一对象版本最多有一个调用可以成功推进。具名读取或 PATCH 受拒时停止。[密钥基准具名权限](../../deploy/ack/PRODUCTION-DEPLOY.md) · [现有条件提交](../../deploy/ack/secret-baseline.ts) · [Kubernetes 条件 PATCH](https://kubernetes.io/docs/reference/using-api/api-concepts/#updates-to-existing-resources)
6. Apply 完成后保留其原有读回和独立的部署后 Verify。结果仍进入既有状态、失败与排查路径。历史失败、旧原件、旧效果和未知状态继续如实显示。

### 并发与中断

消费只允许指定 run/attempt 的原生 Apply job。用 GitHub API 核对该 job 的仓库、受保护 main、冻结执行器、依赖和实际作业状态。用原 GitHub OIDC 与 Kubernetes 请求认证确认 Plan 所绑定的生产主体，适用时匹配代行前后的主体。原调用在发请求前生成唯一随机关联值，在指定 Apply 步骤的原生作业日志留其摘要与冻结版本，原值随具名 PATCH 的请求关联标识传递。可用现有 Kubernetes PatchOptions 的具名 `fieldManager` 与 ACK 审计 `requestURI` 关联，字段管理状态本身不作证。匹配审计中的真实请求、该关联值摘要、认证主体、响应状态、对象 UID 与写入版本，排除重复及 dry-run。收到响应时再核对 API Server 返回的审计 ID。正在运行的写入方以原生 job 元数据、同一调用的实际请求与 API Server 结果核对服务端事件。中断后通过原生 job 日志和 ACK 审计独立复核；日志或审计字段实际不可读时保留未知。查证审计事件只取必要元数据，无需采集 Secret 正文。[Kubernetes 审计事件](https://kubernetes.io/docs/reference/config-api/apiserver-audit.v1/#audit-k8s-io-v1-Event)

只有原调用进程收到自己的明确成功响应，按同 UID 和响应版本具名读回标记，服务端事件和原生作业独立绑定且末次写前复核通过，才能进入原写入路径。标记自带身份、时段匹配或内容相同均不足以证明归属。历史回执创建异常后的内容复用规则不适用于消费。

消费前如果存在更早的请求，须证实其未提交、无在途请求且原冻结 UID/版本、批准和证据仍有效。新 attempt、换 Plan、跨 Plan、改冻结输入均无消费资格。排除仍可进入普通路径的旧执行器和已准入的旧 job，发现仍有旧作业可写或普通路径能使用本例证明时停止。该证明只允许在本例受保护入口完整校验。

超时、冲突或中断后，独立状态入口交叉核对 GitHub 原生作业、具名对象的 UID 与当前和历史版本、ACK/SLS 审计的受理和最终结果。可用原作业已留存的请求关联摘要查验丢响应的操作。能唯一归属的权威提交记已消费，即使该标记后来被删除或恢复覆盖。明确拒绝且完整排除其他提交时记未消费。其余记未知。空值、只有晚到快照、记录保留不连续或未排除迟到写时不得再次提交。状态读取只汇报结果。消费后尚未写入、外部请求结果未知或后续门禁失败，均按原流程排查和读回实际效果。

## 离线验证与现场缺口

AC-2 至 AC-5 的实现验证由现有 release CLI、Daily 判定、队列读取和 workflow 的 Plan、Apply、独立 Verify 入口贯穿。固定三份真实旧回执的脱敏形态仍须拒绝。合成权威来源覆盖正式受保护入口完整成功一次，检查确切请求顺序和副作用计数。

- 时间线反例覆盖错仓库或工作流、漏页、原件及 attempt 错配、较晚低编号重跑、重叠或同秒不明、未确认的取消和回滚、最新 Plan 修正缺失。
- 写入域反例分别覆盖无权威终态、失去请求归属、迟到提交、未决模板激活、当前密钥基准与归档摘要不一致、结果 CAS 漂移、迁移重复及可再次采用的旧预检。另覆盖只剩不可采用的纯测量未知仍如实保留。
- Apply 反例覆盖审批未绑定已完成 Plan、Verify 顺序或基线错配、混合副本、候选来源或输入变更、镜像回读后的漂移、同 Plan 双执行、跨 Plan 与 attempt 竞争、提交前后丢响应、消费后未写入、外部提交前后中断、标记删除或恢复、权威记录不可读、旧执行器试图走普通路径。单独覆盖回收 Pod 抛错、密钥基准无变化回调未执行。用独立进程验证消费，不依赖进程内状态。
- 保留 [#5755](https://github.com/AgoraIO-Extensions/agent-infra/issues/5755) 的正常核对，普通升级、兼容后同 App 启用、仅 Plan 失败、取消和回滚对照。回执分列通过、跳过、失败及缺少的现场事实。

三次旧 Apply 仍缺可独立验证的逐域终态、接受边界与迟到影响证据。仍缺原成功 Apply 唯一归属的安装与 r176 对象审计及连续性证据。当前安装、完整 Helm 历史与实际采用、两次独立 Verify、指定 Plan 原审批，以及消费记录的权限、持久性和权威读回亦须按正式入口核实。设计评审和离线通过均不授予生产准入。

### 替代证明的离线对照

在仓库根目录用 Node 24.19.0 执行以下两段。第一段使用现行代码和合成工件，对照逐笔路径与额外运行。第二段使用下面的合成证据行检验设计判定，实际运行组件不会读取这些行。上节的冻结源码用于核对路径与最终提交点。合成行中的 GitHub、路由、数据库与调用者事实由用例给定，其完备性与生产身份均未在现场验证。

```bash
node --test --test-name-pattern='receiver decisions and downstream completion' \
  tests/production-baseline-consumption.test.mjs
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { historicalActionsLists, readBaselineHistory } from "./deploy/release/production-baseline-history.ts"
import { actionsFixture } from "./tests/support/production-baseline-actions.mjs"

const { api, artifacts } = actionsFixture()
const { runs, maintenance } = historicalActionsLists(api)
assert.equal(readBaselineHistory(runs, maintenance, api, artifacts).state, "requires-physical-evidence")
assert.throws(() => readBaselineHistory([...runs, {
  id: 49956852088, run_attempt: 1, head_branch: "main",
  display_title: "workflow_dispatch | deploy-production | accept",
  status: "completed", conclusion: "failure",
  run_started_at: "2026-12-17T02:09:31Z",
  updated_at: "2026-12-17T02:24:00Z",
}], maintenance, api, artifacts), /additional production attempt can affect/)
console.log("fixed history requires evidence; additional acceptance rejected")
JS
```

第二段把原生作业、历史部署与路由提供的独立清单冻结为只读对照。三份待核材料分别是覆盖记录、接收端与下游的写入边界、调用者与最终提交域的采用边界。每份材料各自逐行比对固定清单、来源和结论，包含运行、路径与时段，也核对实际版本、配置、副本、调用者、路由、事务域和最终提交点。源码与原件的核验方法见上节。用例只修改待核材料，结论保留逐笔未知。最后一组复用真实历史的已知缺证边界。

```bash
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"

const window = Object.freeze(["49489674128/1", "49535013176/1", "49666752955/1"])
const paths = [
  ["api-a", "direct", "worker-observations", "platform", "worker read"],
  ["api-a", "direct", "platform", "platform", "platform transaction"],
  ["api-a", "direct", "directory", "directory", "directory transaction"],
  ["api-b", "retry", "worker-observations", "platform", "worker read"],
  ["api-b", "retry", "platform", "platform", "platform transaction"],
  ["api-b", "retry", "directory", "directory", "directory transaction"],
  ["api-b", "wrong-route", "directory", "directory", "receiver rejection"],
  ["api-b", "retry", "async", "directory", "child completion"],
]

// Synthetic inventory from independent job, rollout, route and commit-domain records.
const frozen = Object.freeze(window.flatMap(run => paths.flatMap(
  ([replica, route, step, database, commit], index) => ["first", "late"].map(period =>
    Object.freeze({
      run, path: index, period, replica, route, step, database, commit,
      version: "frozen-app", config: "frozen-config", caller: "frozen-apply-job",
    })))))
const sources = Object.freeze({
  coverage: ["deployment-and-route-record", "observed"],
  writesExcluded: ["receiver-and-database-record", "write-excluded"],
  reuseExcluded: ["caller-and-commit-domain-record", "reuse-excluded"],
})
const independentRecord = (row, [authority, finding]) => ({ ...row, authority, finding })
const complete = () => ({
  coverage: frozen.map(row => independentRecord(row, sources.coverage)),
  writesExcluded: frozen.map(row => independentRecord(row, sources.writesExcluded)),
  reuseExcluded: frozen.map(row => independentRecord(row, sources.reuseExcluded)),
  attempts: [...window], acceptanceClosed: true,
})
const coordinate = ({ run, path, period }) => JSON.stringify([run, path, period])
const check = (facts) => {
  const verified = (name) => {
    const records = facts[name]
    const byCoordinate = new Map(records.map(row => [coordinate(row), row]))
    return records.length === frozen.length && byCoordinate.size === frozen.length &&
      frozen.every(row => isDeepStrictEqual(
        byCoordinate.get(coordinate(row)), independentRecord(row, sources[name])))
  }
  const ordinary = isDeepStrictEqual(facts.attempts, window) &&
    Object.keys(sources).every(verified)
  return { ordinary, stop: !ordinary || !facts.acceptanceClosed, terminal: "unknown" }
}
const all = (facts, change) => {
  for (const name of Object.keys(sources)) facts[name] = change(facts[name])
}
const cases = [
  ["complete", () => {}, true, false],
  ...[
    ["replica", row => row.replica === "api-b"],
    ["retry", row => row.route === "retry"],
    ["wrong route", row => row.route === "wrong-route"],
    ["Platform", row => row.database === "platform"],
    ["Directory", row => row.database === "directory"],
    ["asynchronous branch", row => row.commit === "child completion"],
  ].map(([name, remove]) => ["missing " + name, facts => {
    facts.writesExcluded = facts.writesExcluded.filter(row => !remove(row))
  }, false, true]),
  ["protected write reachable", facts => {
    facts.writesExcluded[0].finding = "protected-write-reachable"
  }, false, true],
  ["late adoption possible", facts => {
    facts.reuseExcluded[1].finding = "result-still-adoptable"
  }, false, true],
  ["same registration, different paths", facts => {
    facts.writesExcluded = facts.writesExcluded.filter(row => row.replica === "api-a")
    facts.reuseExcluded = facts.reuseExcluded.filter(row => row.replica === "api-b")
  }, false, true],
  ["same path, different periods", facts => {
    facts.writesExcluded = facts.writesExcluded.filter(row => row.period === "first")
    facts.reuseExcluded = facts.reuseExcluded.filter(row => row.period === "late")
  }, false, true],
  ["both proofs miss an independently observed route", facts => {
    for (const name of ["writesExcluded", "reuseExcluded"])
      facts[name] = facts[name].filter(row => row.route !== "wrong-route")
  }, false, true],
  ["all materials omit one row", facts => all(facts, rows => rows.slice(1)), false, true],
  ["all materials move one row outside its window", facts => all(facts, ([first, ...rest]) =>
    [{ ...first, period: "foreign" }, ...rest]), false, true],
  ["all materials omit the first run", facts => all(facts, rows =>
    rows.filter(row => row.run !== window[0])), false, true],
  ["all materials retain one unrelated row", facts => all(facts, ([first]) =>
    [{ ...first, run: "49956852088/1" }]), false, true],
  ...Object.entries({
    authority: "another-authority", version: "different-app", config: "different-config",
    caller: "different-job", replica: "different-pod", route: "another-route",
    commit: "before-final-check",
  }).map(([field, value]) => ["wrong " + field, facts => {
    facts.reuseExcluded[0][field] = value
  }, false, true]),
  ["contradictory duplicate", facts => facts.reuseExcluded.push({
    ...facts.reuseExcluded[0], finding: "result-still-adoptable",
  }), false, true],
  ["out of window", facts => facts.attempts.push("49956852088/1"), false, true],
  ["additional acceptance outcome unknown", facts => { facts.acceptanceClosed = false }, true, true],
  ["observed historical evidence gap", facts => {
    all(facts, () => [])
    facts.acceptanceClosed = false
  }, false, true],
]
for (const [name, vary, ordinary, stop] of cases) {
  const facts = complete()
  vary(facts)
  assert.deepEqual(check(facts), { ordinary, stop, terminal: "unknown" }, name)
  console.log(name, ordinary ? "ordinary satisfied" : "ordinary rejected", stop ? "stop" : "other gates remain")
}
JS
```

逐笔原入口测试通过 1 项。现行历史判断对固定列表返回 `requires-physical-evidence`，加入额外验收即拒绝。27 组设计对照中，2 组满足普通回读子条件，其中 1 组因新增验收效果未知停止，其余 25 组拒绝。合成全量行只满足普通回读的子条件，其他写入域及授权等门禁仍待原流程独立验证。对照中任一范围、写入隔离、结果采用或时段冲突都不能成立。额外验收效果未知即使普通回读子条件成立也停止。真实历史仍缺独立副本及路由覆盖、旧调用者与在途工作无法采用结果的证据，也缺现行逐笔入口所需的原件。两段离线验证均无法替代这些事实。

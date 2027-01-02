# 从当前可信状态建立发布基线的可行性

[#5783](https://github.com/AgoraIO-Extensions/agent-infra/issues/5783) 的独立设计评审稿。依据主线 `4bc58f1ceff6288f090b7dacf10d88483f3c000f` 和原设计中引用的冻结执行器。按已公开的脱敏材料，**当时的材料不足以建立新的生产基线**。下文的条件用于判断一项独立的当前基线提案能否成立。下文的「现行」指评审所用版本。此提案未替代[原一次性确认设计](PRODUCTION-BASELINE-CONFIRMATION-5758.md)，不能据此[恢复旧链或启动试点](SPEC-ai-native-development-workflow.md#部署目标与授权)。

## 现行约束与待评估方案

现行规则要求证实成功锚点所采用的原安装、Helm r176 存储对象及其连续性，并核对所有相关旧运行的效果和终态。普通回读的设计替代证明只适用于固定三次失败 Apply 的这个写入域，须在每条实际可达路径及其有效时段共同证明下游无相关写入能力、旧调用者和在途操作无法采用返回值。仓库中的当前执行器仍要求逐笔资料。纯测量未知只有按现行预检合同可证永远无法影响采用时才可保留。 [工程 Spec §10.4.4](SPEC-agent-infra-M1-engineering-architecture.md#1044-旧生产-apply-的效果与终态) · [工程 Spec §10.4.1](SPEC-agent-infra-M1-engineering-architecture.md#1041-标准模板验证生命周期) · [工作流的部署目标与授权](SPEC-ai-native-development-workflow.md#部署目标与授权)

待评估方案从一组独立可证的**当前状态与生效边界**出发。假设能独立识别当前安装和实际采用，确认所有持久影响均已纳入并符合现行安全条件，且旧操作和结果无法再改变这些事实，则只依赖原历史逐笔还原的追溯信息可以保留为未知。历史中的失败、矛盾和已知效果仍须如实记录。历史对象曾否被替换与当前对象身份是两道不同判断。若历史连续性会决定归档的安装身份、迁移或权限的来源、某个操作归属或兼容性，仍须取得该项历史原件或等效的独立绑定。对现行 §10.4.4 仍要求的历史事实，方案成立也须经另行决定才可能缩减其要求。[当前安装和采用读取](../../deploy/ack/production-adoption.ts) · [现行执行器](../../deploy/ack/production-deploy.ts)

## 逐域证据与停止条件

| 域 | 可保留为追溯未知的条件 | 必须核实的当前影响、迟到写入和旧结果采用 |
| --- | --- | --- |
| 原安装、r176 与 Helm | 独立确认当前安装、回滚对象及依赖均已绑定后，且可证明原对象身份不参与任何恢复、内容引用或操作归属时，可保留原快照缺失和某次确切创建事件未知。 | 用 ACK 资源与 Kubernetes 集群、namespace UID 和安装标识定位当前安装。用 Helm 存储对象 UID、版本、revision、内容摘要和发布回执互证实际采用与可用回滚对象。核实所有可操作同一安装、Helm 存储和控制域的执行者、REST 请求、已启动的 hooks、清理或恢复。仅有 revision 数字、同一内容、历史断页或可能恢复旧对象时停止。 |
| 运行版本及副本 | 精确旧滚动次序可以未知，前提是业务和调谐边界已完整核实，旧副本再收到或完成关联工作的可能性已排除。 | 对照部署清单、发布及镜像回执、Deployment、ReplicaSet、Pod、实际镜像 Digest、配置、就绪和服务端点，覆盖 API、Worker、Directory、旧副本和滚动过程。混合副本、仍可路由的旧处理者、镜像或阶段漂移均停止。以独立副本读回和实际发布源排除仅观察到期望状态。 |
| 密钥基准与权限 | 无需重建早期未采用的原值或请求正文，前提是当前和保留 revision 的有效引用与密钥摘要可核，旧能力和已受理写均已闭合。 | 用具名 Secret 的 UID、版本和摘要、实际引用的归档，以及认证和授权控制面的主体、代行、RBAC、数据库角色和外部凭证事实独立核对。覆盖延迟提交、复制、恢复、轮换、权限重新生效及回滚读取旧密钥。密钥正文不进入证明。仅有当前摘要一致、角色清单或吊销请求时停止。 |
| 预检、账本和归档 | 旧测量可留下未知，条件是按 §10.4.1 已证明只能影响追溯，且旧结果、句柄和采用权限均不可再影响当前或后续发布。 | 读取同一安装的结果库 UID、版本、账本切换标记、tuple、attempt、归档及实际挂载。核对受保护登记、终态、原子采用、旧与新协议写入者及所有归档消费者。旧结果即使未改当前 Helm，也可能被后续 Plan 复用。结果已提交而归属、兼容性、有效采用或已越过 CAS 检查的影响仍不明时停止。 |
| 模板准备、发布和激活 | 已核对真实 active revision，且准备、激活与调谐均已闭合时，可保留已结束且无激活能力的中间输出未知。 | 用发布目录、目标域事务和消费者实际采用核对 publication ID、模板、镜像、配置、发布源和目标。检查 prepared、partial、激活、外部回调、重试、回滚和缓存。相同 active 状态不足以排除尚可激活的旧事务。 |
| 迁移、Platform 与 Directory 数据库 | 已独立核对两个库当前兼容状态、迁移账本和全部持久影响后，已闭合任务的逐行输出可以未知。 | 以实际连接目标、数据库身份和有效权限、迁移账本、目标事务的提交或回退记录及 Hook 原件核对两库。纳入迁移重试、外部触发、子事务、数据库队列及跨库部分完成。仅有 schema 相同、一个库终态或 Kubernetes Job 结束时停止。 |
| 任务与异步分支 | 无持久影响且不能产生后续工作的旧尝试可以保留未知输出。 | 用各调度者与目标域的原提交、受理、租约、去重键、重试和终态记录互证。逐个下钻 outbox、回调、队列、Job、Pod、控制器和子事务，验证父子身份和最终提交点。入口禁用前已经获准的工作、复投和外部调用仍须闭合。 |
| 普通回读与业务验收 | 可保留单笔回读结果或业务诊断细节未知，条件是原请求与全部下游都无相关持久影响，旧结果不能改动之后的发布、安全或业务状态。 | 用原 scope 和实际进程、路由、两库入口及权限核实覆盖和终态。区分错误副本、403、旧返回值和已受理的其他请求。验收另核业务派生效果及目标域提交，走过 Plan 的验收仍可能写。身份、访问或业务副作用无法约束时停止。 |
| 日志、历史回执及其他受保护对象 | 诊断正文可保留未知，前提是其保存、裁剪和当前保留范围可证，缺失内容也不再是其他域的唯一证据。 | 按冻结入口识别每个日志和历史对象的 namespace、UID、版本、摘要、条件创建或裁剪和可写主体。用实际影响核对被删除对象、依赖它的取证和归档引用。若裁剪范围不明、原件覆盖因裁剪中断，或还有待提交的保护对象写入，继续停止。 |

以上权威边界沿用现有资料中的事实分类。当前具名读面、实际部署和挂载、部分原生回执、当前结果库和账本均可提供各自的观测。已受理旧事务的最终状态、历史对象是否曾被替换、原路由和所有异步分支的覆盖，需要相应权威记录。若这些记录已经缺失，当前对象不能反推出该历史事实。 [旧写入域和权威提供方](PRODUCTION-BASELINE-CONFIRMATION-5758.md#旧执行的写入域) · [密钥基准](../../deploy/ack/secret-baseline.ts) · [预检账本](../../deploy/ack/preflight-attempts.ts) · [发布目录读回](../../deploy/ack/production-publication-read.ts) · [迁移作业](../../deploy/ack/chart/templates/migrations.yaml)

## 证据怎样闭合

1. **确定目标和有权写入者。** 由原生作业和受保护原件识别原命令、run、attempt、job、执行器、目标、请求标识及认证主体。从独立的实际路由、有效身份和目标域权限反向列出能写此安装及其共享服务的所有入口。包括旧或新 job、控制器、钩子、代行、外部 provider 与下游角色。按实际有效时段核对副本、配置、入队、接收、重投和排空，覆盖已经离开父进程的工作。总结清单与实际入口对不齐时，保留缺口。 [生产工作流](../../.github/workflows/deploy-production.yml) · [队列读取](../../deploy/release/queue-status.mjs)
2. **核对受理和最终提交。** 用发起记录和目标端的实际状态交叉绑定同一原请求、派生标识、对象或连接及终态。已提交的效果须和当前实际状态、版本、权限及兼容性对上。已拒绝须定位到能阻止该变更的生效点。若用域内已有条件排除旧写，须能说明哪个最终提交点会以同一事务或原子条件拒绝它。若旧请求已经越过检查，须另证该请求已提交、回退或永久终止。入口吊销、空队列、静默期、父作业终止不能单独证明该点。 [现行效果与终态要求](SPEC-agent-infra-M1-engineering-architecture.md#1044-旧生产-apply-的效果与终态)
3. **单独关掉旧结果的采用能力。** 从签发、兑换和过期，跟到响应交付、缓存、日志或归档引用和所有旧调用者及派生任务的最终采用点。可能出现某次回读无法自己写库，但返回值已经进入可写的旧 gate、调谐或发布分支。旧进程停机后，仍要核客户方缓存、重放、已采用的返回值和跨进程的重试。只有来源可枚举、终态及最终采用边界可证时，这些逐笔返回值的内容才能保留未知。 [普通回读替代证明](PRODUCTION-BASELINE-CONFIRMATION-5758.md#普通回读的替代证明)
4. **验证跨读面没有未解释的变化。** 每域保存原生对象标识和提交版本或事务位置，交叉绑定同一安装、发布源、已收敛的实际状态和最后可提交边界。持续覆盖第一次读取至实际使用前，重读原生版本、对象和写入者身份，处理缺页、时钟边界不确定、相同内容的替换、恢复和先变后还原。多个读面若无法建立可比的先后，用权威提交记录或各域独立边界闭合。仅两次获知同一内容时继续停止。 [Plan 与 Apply 的分工](SPEC-ai-native-development-workflow.md#1034-plan-与-apply-的分工)

可以缩减的是已证无关的旧细节。能证明安装和当前采用、每个持久影响、最后可能提交的一刻以及结果无法再采用，才有条件把缺失历史限制在追溯范围内。若把对象或安装更换视作新起点，仍需证明旧工作接触不到新对象及沿用的数据库、目录、权限和共享归档，也要核对迁移后实际带入的状态。身份替换本身不能证明隔离。

### 结果库缺逐笔记录时的窄范围判断

缺请求正文时，原标识、发起关系、目标提交、终态和实际效果仍可交叉核对，这种情况下正文可以保留为未知。连标识、发起记录或终态都缺失时，不能从发起方和结果库两边同时删掉一笔，就按剩余清单认定覆盖完整。逐笔路径依赖独立的完整清单，缺一侧就停止，除非另有覆盖整个目标及全部旧操作的权威限制。

预检结果库的 UID 与普通 `resourceVersion` CAS 只约束一次写入。冻结的 `mutateRecords` 在写入冲突或响应不明后读回同 UID 对象，可能按新版本重试。合成对照在版本 13 连续两次读到空，第一次 PATCH 冲突后重读版本 14 并写到 15。该对照说明机制，三次旧 Apply 的实际写入仍按原证据核实。全局发布队列、两次相同内容和一次 409 都无法说明旧调用者是否还有取得新版本并写入的能力。 [冻结版本条件和重读](https://github.com/AgoraIO-Extensions/agent-infra/blob/4bc58f1ceff6288f090b7dacf10d88483f3c000f/deploy/ack/preflight-attempts.ts#L345-L395) · [原函数合成对照](https://github.com/AgoraIO-Extensions/agent-infra/issues/5783#issuecomment-7844868951)

一种可评估的窄条件，是由**现有目标端已经生效的权威记录**证明以下事实。它们在合成例中成立，现有生产材料尚无此证明。

1. 以同一安装、namespace、具名对象和 UID 确认范围。由目标端写入策略与实际身份、代行和旧调用链独立对账，覆盖旧执行器、旁路、排队重试与派生工作。旧主体在该目标唯一可用的提交权限只绑定一个已经退出的精确版本。发行与授权域各自证明旧主体无法取得可提交新对象版本的授权，重试和其他身份入口也受同一范围限制。以目标和发行域的策略生效记录核对该限制在观测至实际使用前持续有效，期间可能重新开放时停止。
2. 目标服务端在最终可见的提交点原子校验该身份和精确旧版本。即使请求已经越过入口或开始执行，也须在这个提交点与版本切换串行化。已经提交的影响须纳入当前状态。无法证实旧操作必经该点时，须另有该操作的终态或同等权威边界。用原生版本连续性证据证明从观测到实际使用均未回到旧版本，覆盖删除、恢复、等值替换、缺页和跨读面变化。这里按对象的实际历史确定版本是否仍可接受，无需假设版本字符串可排序。
3. 由现有归档、发布记录和实际采用独立固定同一对象当前版本及内容，核对所有持久影响已纳入该事实。由实际读、重试和回滚入口核实旧结果无从重取，也须独立覆盖已经在缓存、在途响应和下游任务里握有旧值的消费者。核对结果引用不能在目标采用点重新生效，并核对所有可派生的目录、业务和异步写权限已闭合。若旧结果还能用于其他可写域，结果库的版本约束只能关闭本对象，不能据此继续。

在这些条件均成立时，可以把该结果对象中未知旧请求的标识、受理和逐笔终态保留为未知。可证结论限于当前内容已经独立核实且该类旧操作不再改变它或由其派生写入。旧请求是否曾成功或失败仍无法从当前状态推断。现有 CAS 及当前读面无法独立证明旧身份权限只限旧版本、不可重取、所有最终提交路径都重验，以及所有旧消费者与派生写都关闭。现实材料缺任一项时保持拒绝。这一条件只用于本设计比较。 [原结果库和采用证据边界](PRODUCTION-BASELINE-CONFIRMATION-5758.md#旧执行的写入域)

## 对固定历史的判断

| 运行 | 已有公开事实 | 即使当前读回一致仍会停止的原因 |
| --- | --- | --- |
| 成功锚点 `49325066018/1` | 原采用快照缺失。原设计记录 v0.1.27、App `9bd93116`、发布 `49096863855/1` 和 Helm 175 → 176。 | 当前安装与采用仍需独立绑定。历史连续性未知可能影响对象身份、归档引用或回滚，现有资料不能把它限定为追溯。 |
| `49489674128/1` | diff 和外层 gate 通过，内层 gate 失败，未到预热、Helm 或部署后 Verify。原冻结顺序仍允许此前结果库有提交。 | 要用结果库具名身份、当时读写及终态证明结果是否提交或仍可迟到，并核对已有提交是否纳入当前采用、旧结果可否再次采用。缺证时无法把结果写入可能性归为诊断。 |
| `49535013176/1` | 部署内部最终预写 gate 的普通回读兑换报 403。原冻结命令顺序有助于限定结果写入口，终态仍需与权威记录核对。 | 一次 403 无法闭合同批、重试、另一副本及已进入 Platform 或 Directory 的请求。旧结果及业务派生工作仍要分别核终态和采用，日志保存也须按实际效果核对。 |
| `49666752955/1` | 最终 gate 的普通回读兑换报 403。原记录显示未到预热、Helm、激活或 Verify，并保留两次 scope。 | 两个 scope 分别与实际发起、回读、下游请求及终态绑定。不能用一笔 403 为另一笔或派生任务作证，也不能把未证结果采用或日志影响当作已关闭。 |
| 新增验收 `49956852088/1` | 固定窗口之外。失败的 Plan 执行业务验收，Candidate、Approve、Apply 跳过。失败路径仍可保存日志并触发裁剪。 | 业务事务和派生效果、日志具名保存或裁剪、被影响的审计与证据覆盖仍待核。干净的部署版本观测不能吸收验收可能改变的业务或保护对象。 |

三次旧回执都记录过 176 → 176、预检复用、密钥基准更新和删除为空及模板 `changed=[]`。原诊断日志和 scope 写入按已知效果保留。新增验收只有在独立闭合业务效果和日志保留之后，其未留存的诊断细节才可以作为追溯未知。各旧运行还缺足以证明原安装和 Helm 对象连续性、结果库实际写入与采用、全部普通回读路径及派生事务的权威证据。公开源码能说明这些可能的边界，脱敏结果不足以排除它们。 [固定历史与三次原件结论](PRODUCTION-BASELINE-CONFIRMATION-5758.md#固定历史) · [新增验收与冻结入口](PRODUCTION-BASELINE-CONFIRMATION-5758.md#新增验收运行) · [#4666 已公开记录](https://github.com/AgoraIO-Extensions/agent-infra/issues/4666)

独立于设计可行性，现有工作流仍要求匹配既有发布授权，检查队列、冻结候选、暂停或回滚状态和末次 Plan 失败的修正，核实同一受保护 Plan、独立 Verify、原批准及首次副作用前的原门禁。兼容阶段继续绑定同一已采用 App 和版本。现行 #5758 特例还须有用户明确委托且委托覆盖当日冻结提交，并按其规则逐项核验历史材料、两次 Verify 与一次消费。评审结果本身只表明设计得到评估。 [工作流的部署目标与授权](SPEC-ai-native-development-workflow.md#部署目标与授权) · [工作流 Spec §10.3.4](SPEC-ai-native-development-workflow.md#1034-plan-与-apply-的分工) · [原一次性确认绑定](PRODUCTION-BASELINE-CONFIRMATION-5758.md#绑定指定-plan-和一次写入)

## 离线对照

用 Node 24.19.0 分别原样执行两段完整 Bash。第一段保留逐笔发起标识与终态，只有原请求正文未知。模型中的固定路由清单、提交边界、发起记录、保留结果、消费者范围和观测分别代表独立原件。待核记录逐项与固定范围对账。模型以有限的合成输入检验观察与结论的关系，时序用版本和终态表示。它不推断真实系统的原件覆盖、时钟、授权规则或服务端原子性，也不需要外部连接。日志观测版本代表裁剪覆盖的对象集合。在模型中缺该版本表示受影响的范围未知。

```bash
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"

// The route inventory and source journal model independent native records.
const inventory = [
  ["helm", "release", "apply"],
  ["results", "preflight", "apply"],
  ["template", "catalog", "publisher"],
  ["migration-platform", "platform", "hook"],
  ["migration-directory", "directory", "hook"],
  ["async", "platform", "outbox"],
  ["redeem", "directory", "receiver"],
  ["accept", "business", "accept"],
  ["diagnostics", "logs", "retention"],
]
const submitted = [
  ["result-1", "results"],
  ["hook-1", "migration-platform"],
  ["hook-2", "migration-directory"],
  ["async-1", "async"],
  ["accept-1", "accept"],
  ["log-1", "diagnostics"],
]
const oldEpoch = 7
const commitBoundaries = inventory.map(([route, store, principal]) =>
  [route, store, principal, "commit", oldEpoch + 1])
const retainedResults = [["old-read", "redeem"]]
const resultConsumers = [["old-read", "redeem", "private-gate"]]
const observed = ["installation-a", "helm-r176-uid", 176, "app-a", "image-a",
  ["api-rs-a", "worker-rs-a"], "credentials-a", "results-a", "catalog-a",
  "platform-ledger-a", "directory-ledger-a", "logs-a"]
const observedVersions = new Map([["results", 7], ["migration-platform", 9],
  ["migration-directory", 4], ["accept", 3], ["diagnostics", 6], ["async", 2]])

function fixture() {
  return {
    before: structuredClone(observed),
    after: structuredClone(observed),
    routeRecords: structuredClone(inventory),
    committers: structuredClone(commitBoundaries),
    deliveries: submitted.map(([id, route]) =>
      [id, route, "commit", observedVersions.get(route)]),
    storedResults: structuredClone(retainedResults),
    consumers: resultConsumers.map(entry => [...entry, "commit", oldEpoch + 1]),
  }
}
function sameRows(left, right) {
  return isDeepStrictEqual(left.map(row => JSON.stringify(row)).sort(),
    right.map(row => JSON.stringify(row)).sort())
}

function deniesOldGeneration([, , , boundary, generation]) {
  return boundary === "commit" && Number.isInteger(generation) && generation > oldEpoch
}

function compare(evidence) {
  if (!isDeepStrictEqual(evidence.before, observed) ||
      !isDeepStrictEqual(evidence.after, evidence.before)) return "observation"
  if (!sameRows(evidence.routeRecords, inventory)) return "routes"
  if (!sameRows(evidence.committers.map(row => row.slice(0, 3)), inventory) ||
      !evidence.committers.every(deniesOldGeneration))
    return "committers"
  if (!sameRows(evidence.deliveries.map(row => row.slice(0, 2)), submitted) ||
      evidence.deliveries.some(([, route, event, version]) =>
        event !== "commit" || version !== observedVersions.get(route)))
    return "deliveries"
  if (!sameRows(evidence.storedResults, retainedResults) ||
      !sameRows(evidence.consumers.map(row => row.slice(0, 3)), resultConsumers) ||
      !evidence.consumers.every(deniesOldGeneration)) return "adoption"
  return "bounded"
}

const cases = [
  ["complete", () => {}, "bounded"],
  ["changed observation", e => { e.after[1] = "different-uid" }, "observation"],
  ["matching snapshots of the wrong installation", e => {
    e.before[0] = e.after[0] = "installation-b"
  }, "observation"],
  ["omitted writer", e => { e.committers.pop() }, "committers"],
  ["omitted asynchronous path", e => {
    e.routeRecords = e.routeRecords.filter(([route]) => route !== "async")
  }, "routes"],
  ["omitted database receipt", e => {
    e.deliveries = e.deliveries.filter(([id]) => id !== "hook-2")
  }, "deliveries"],
  ["sender stopped with late write", e => { e.deliveries[0][2] = "in-flight" }, "deliveries"],
  ["committed after observation", e => { e.deliveries[0][3]++ }, "deliveries"],
  ["old writer still admitted at commit", e => { e.committers[0][4] = oldEpoch }, "committers"],
  ["only the ingress rechecks", e => { e.committers[0][3] = "ingress" }, "committers"],
  ["old result still usable", e => { e.consumers[0][4] = oldEpoch }, "adoption"],
  ["old result consumer omitted", e => { e.consumers.pop() }, "adoption"],
  ["accept effect unknown", e => { e.deliveries.find(([id]) => id === "accept-1")[2] = "unknown" }, "deliveries"],
  ["log retention range unknown", e => { e.deliveries.find(([id]) => id === "log-1")[3] = null }, "deliveries"],
]
for (const [name, alter, expected] of cases) {
  const evidence = fixture()
  alter(evidence)
  const actual = compare(evidence)
  assert.equal(actual, expected, name)
  console.log(name, actual)
}
JS
```

| 合成变化 | 推导 | 预期和实测 |
| --- | --- | --- |
| 发起标识和目标终态齐备，原请求正文未知 | 对象身份、提交域、终态、效果版本与旧结果消费者均对齐。 | `bounded` |
| 末次 UID 变化，或前后同时换到另一安装 | 真实对象移动或观测目标与独立安装身份不符。 | 两组均 `observation` |
| 移除一个写入者，保留同一快照 | 固定清单中的提交者缺证。 | `committers` |
| 移除异步分支或一个数据库终态 | 固定路由缺项或已发起工作无法闭合。 | `routes`、`deliveries` |
| 结果写仍在途，或已提交版本比观察更新 | 同一可见状态可对应尚未结束的写入或未纳入的新效果。 | 两组均 `deliveries` |
| 旧主体可在提交点继续写，或只在入口重查 | 较早获准的提交仍可穿过最终写入边界。 | 两组均 `committers` |
| 旧结果仍待采用，或遗漏消费者 | 有影响的结果仍可进入发布判断。 | 两组均 `adoption` |
| 验收效果未知，或日志裁剪影响未知 | 业务和保护对象的影响分别须闭合，其他域的观测相同仍不足。 | 两组均 `deliveries` |

实测 14 组，退出 0。对照中 1 组支持有限的合成结论，13 组在各自缺证或冲突处停止。用只比较前后快照的判定执行同一对照时，在同快照错安装处实际返回 `bounded`，预期为 `observation`。补查观测身份后，遗漏写入者仍实际返回 `bounded`，预期为 `committers`。两个断言均退出 1。生产判断仍取决于上文各域的权威原件。

第二段只取同一结果对象，夹具不提供任何旧请求标识、发起清单或逐笔终态。固定输入分别代表独立的安装与发布读回、完整的旧主体和路径清单。待核事实来自目标端的原子提交规则、旧令牌的版本范围、发行者的可重签权限、从观测到使用的对象版本连续性，以及独立的读取、采用和派生写权限。提交与发行规则在此例中绑定同一对象和同一有效区间。空权限集合表示合成权威记录枚举后确认无权限。缺少一条记录表示缺证。版本字符串仅作等值比较。模型假定这些资料已经由独立权威读面证实，不从模型输出推断现实中的策略、记录完备性或时间覆盖。

```bash
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"

const target = ["installation-a", "agent-infra-deployer", "results", "uid-a"]
const originalVersion = "rv-13"
const mounted = [target, "rv-15", "known-archive"]
const oldWriters = ["old-apply", "delayed-worker"]
const oldReadPaths = ["archive", "retry", "rollback"]
const oldConsumers = ["private-gate", "cache-worker"]
const oldFollowups = ["directory", "outbox"]

function evidence() {
  return {
    before: structuredClone(mounted),
    after: structuredClone(mounted),
    commitRules: oldWriters.map(writer => [writer, target, originalVersion, "atomic"]),
    tokenVersionScopes: oldWriters.map(writer => [writer, target, [originalVersion]]),
    versionHistory: [[target, "observe-through-use", ["rv-15"]]],
    effectivePolicies: [[target, "observe-through-use", ["commit-policy", "issuer-policy"]]],
    issuerRules: oldWriters.map(writer => [writer, target, []]),
    readableVersions: oldReadPaths.map(reader => [reader, target, []]),
    adoptionGrants: oldConsumers.map(consumer => [consumer, target, []]),
    followupGrants: oldFollowups.map(worker => [worker, target, []]),
  }
}

function sameScopedRows(actual, actors, values) {
  const rows = actual.map(row => JSON.stringify(row)).sort()
  const expected = actors.map(actor => JSON.stringify([actor, target, ...values])).sort()
  return isDeepStrictEqual(rows, expected)
}

function bound(input) {
  return isDeepStrictEqual(input.before, mounted) &&
    isDeepStrictEqual(input.after, input.before) &&
    isDeepStrictEqual(input.versionHistory, [[target, "observe-through-use", [mounted[1]]]]) &&
    isDeepStrictEqual(input.effectivePolicies, [[target, "observe-through-use",
      ["commit-policy", "issuer-policy"]]]) &&
    mounted[1] !== originalVersion &&
    sameScopedRows(input.commitRules, oldWriters, [originalVersion, "atomic"]) &&
    sameScopedRows(input.tokenVersionScopes, oldWriters, [[originalVersion]]) &&
    sameScopedRows(input.issuerRules, oldWriters, [[]]) &&
    sameScopedRows(input.readableVersions, oldReadPaths, [[]]) &&
    sameScopedRows(input.adoptionGrants, oldConsumers, [[]]) &&
    sameScopedRows(input.followupGrants, oldFollowups, [[]])
}

const cases = [
  ["no per-request facts", () => {}, true],
  ["old versions renewable", value => {
    value.issuerRules[0][2].push("rv-15")
  }, false],
  ["late write beyond the check", value => { value.commitRules[0][3] = "ingress" }, false],
  ["retry policy omitted", value => { value.issuerRules.pop() }, false],
  ["uncovered old writer", value => { value.commitRules.pop() }, false],
  ["one writer omitted from every presented scope", value => {
    value.commitRules.pop()
    value.tokenVersionScopes.pop()
    value.issuerRules.pop()
  }, false],
  ["old archive still readable", value => { value.readableVersions[0][2].push("rv-13") }, false],
  ["old read path omitted", value => { value.readableVersions.pop() }, false],
  ["already held old result can be adopted", value => {
    value.adoptionGrants[0][2].push("held-result")
  }, false],
  ["old consumer omitted", value => { value.adoptionGrants.pop() }, false],
  ["derived work still writable", value => { value.followupGrants[0][2].push("write") }, false],
  ["derived work omitted", value => { value.followupGrants.pop() }, false],
  ["final guard applies to a different UID", value => {
    value.commitRules[0][1] = [...target.slice(0, 3), "uid-b"]
  }, false],
  ["snapshot restored to the old version", value => {
    value.before[1] = value.after[1] = originalVersion
  }, false],
  ["old version visible between equal snapshots", value => {
    value.versionHistory[0][2] = ["rv-15", originalVersion, "rv-15"]
  }, false],
  ["missing continuous version history", value => { value.versionHistory = [] }, false],
  ["issuer reopened during observation", value => {
    value.effectivePolicies[0][2].push("temporary-issuer-policy")
  }, false],
  ["old token scope includes current version", value => {
    value.tokenVersionScopes[0][2].push("rv-15")
  }, false],
  ["current content lacks independent adoption", value => {
    value.before[2] = value.after[2] = "unconfirmed-archive"
  }, false],
]
for (const [name, change, expected] of cases) {
  const input = evidence()
  change(input)
  const actual = bound(input)
  assert.equal(actual, expected, name)
  console.log(name, actual ? "bounded" : "stop")
}
JS
```

| 第二段合成变化 | 推导 | 实测 |
| --- | --- | --- |
| 无旧请求标识或终态，其他独立依据完备 | 旧主体只可能在同一已退出版本原子提交，不能更新授权、重取或再采用旧结果，且无派生写。当前内容独立核实。 | `bounded` |
| 可新签版本、授权范围含当前版本、发行记录缺项、提交规则遗漏旧写入者或三份材料共同漏掉同一写入者 | 旧调用方仍可取得新条件，或者待核材料与独立写入者清单不符。 | 五组 `stop` |
| 只在入口核查，或最终校验绑定另一 UID | 已接受请求或真实目标不受所给提交约束。 | 两组 `stop` |
| 旧归档可读、读取路径缺项、已握有的旧结果可采用或消费者缺项 | 存在再取、再采用或未覆盖的可能。 | 四组 `stop` |
| 派生工作仍可写，或派生路径缺项 | 其他存储或执行者仍可能产生影响。 | 两组 `stop` |
| 对象已恢复到旧版、相同观测之间曾回到旧版、缺连续版本记录、观测期间曾恢复签发能力或当前内容未获独立绑定 | 无法证明旧条件持续失效，或当前内容未证。 | 五组 `stop` |

实测 19 组，退出 0。若只保留同一 UID、前后相同内容和独立当前归档的比较，在允许重新签发当前版本的对照中实际返回 `bounded`，预期为 `stop`，断言退出 1。有限正例只支持这一目标内的缺失逐笔事实仍可保留为未知。

# 试点批准与登记见证

仅供原发布岗、原配置独评方和原集群安装方在试点内分权操作。须先独立检查声明、实权与拒绝路径，现场安装和切换由上线负责人安排。
批准只覆盖当前目标和用途。旧私有评审只证来源，首个候选号永久作废。不得在私有 Helm 或公开代码中记录批准流水。

## 信任边界

[受控客户端](pilot-control.ts) 兼容系统管理的 `/etc/agent-infra/pilot-control` 下既有的 control.json、client.json。
前者固定 API 地址、CA 和工具摘要、集群和材料空间 UID、
安装标识、两份记录的 UID、初装时独立核实的 initialTip 和四种用途的独立登录及完整组。
initialTip 含初始 sequence、sha256 和 originSha256，原生查询同时校验此历史前缀，不能用一条另起的新链覆盖作废号。后者为唯一 control 上下文，使用同目录的受限 tokenFile。
不接受命令行指定的配置、普通作业环境、动态认证插件、共享管理员或本机历史副本。每次核实登录、组和集群，按实际身份查权。

仅在 Darwin 上，[受控读取](../pilot-authority.ts) 对代码固定的控制根逐次核对系统单跳。
`/etc` 须是 root 控制的单一链接，目标原文只能为 `private/etc` 或 `/private/etc`。
程序只沿 `/private/etc/agent-infra/pilot-control` 逐级核实物理目录并打开原件。
目录须由 root 持有、组和其他人不可写，拒绝额外链接、可替换的 ACL、错属主和多重硬链接。
首装同一命令复读时核对文件身份及原文字节。客户端用核过的物理配置，配置中的 tokenFile 保留原逻辑路径，
调用前核实该路径与受检实件相同。其他平台和独立的 PILOT_AUTHORITY_DIR 沿用原物理目录规则。
校验失败即停，不搜索副本，不改配置或重写旧批。路径兼容不能证明原批准、全量历史、未决状态或独占窗口。

| 用途 | 权限边界 |
| --- | --- |
| custodian | 原配置独评方保管两类记录，只能具名 GET、按原资源版本更新。不得控制执行授权 |
| installer | 原安装方只能读取前两类记录，独立核当次派发、维护试点执行租约和核销授权。不得批准版本或推进见证 |
| writer | 原维护者仅使用判定所需的只读视图。部署材料写入另核指定版本许可 |
| observer | 仅独占执行程序的局部只读投射。不能据此读取版本内容、维护记录或领取另一次授权 |

后两种用途都没有管理权。控制对象只保存核验需要的限制和整体验证值，不保存原包、逐项私有清单或登录材料。
[角色生成](pilot-control.ts) 只描述这两份记录及临时执行租约的限定操作。给角色加规则不能消除其他绑定。
原权限方须在安装前核对全部直接、组、代行、令牌、挂载、备份、工作负载、准入和原生管理权限，
确认两套身份不能互相代行，执行程序不能修改保管输入，且实际控制点独立于原写者及其备份。
两份文件、两个会话、同一管理员或模拟的权限判断无法证明隔离。未满足时不安装、不制包、不投递。

## 首次装配

在受保护的受审检出内以非 root 身份运行。日常各端只装配本人的控制客户端。
初装不能调用依赖实际对象 UID 的按次 render。以下命令只说明获准后的步骤，开发和独评仅在隔离环境使用合成材料。

### 独立只读核查

各原岗可在原生 Darwin arm64 的受审检出根目录，按[选定 Node 24](#选定-node-24)核实运行时，再执行以下命令。

```sh
/usr/bin/env -i "${PILOT_NODE24:?}" deploy/ack/runners/pilot-initial-run.ts check
```

只接受 `check` 一个参数。无需受管偏好、外部 fd 3、变更号或预置文件。即使提供了通道也不使用。
程序不查现场、不读凭据、不生成提案或意图、不发送请求。其余动作仍按原入口执行，失败后不会改走核查。

标准输出为一份 JSON。**退出码 2 表示报告已生成，仍有未核条件，不能写入。**
运行环境、参数或启动失败时退出码为 1，不产生可用报告。不要将输出转交为后续动作的输入。
`readOnly` 为 true，`writeAuthorized` 为 false。`counts` 按检查项计数，`checks` 逐项列明产生方、读取者、
原因和受影响的动作。每个动作须在办理前由原岗另核对应事实。

| status | 含义 |
| --- | --- |
| checked | 本次已核运行环境或实测字节。没有独立核准值时只可供比对 |
| missing | 缺必要文件或本入口没有可独立验证的原件。不能由此推定现场不存在、零登记或无未决 |
| inaccessible | 本次实际尝试读取或复核受阻 |
| conflict | 路径、文件身份、集合或两次测量不一致，不报告该项摘要 |
| not-run | 前提未证，未作相应查询。实际状态未知 |

`measurement` 给出[受测范围与算法](pilot-initial-measure.ts)。`program` 按本次匹配文件报告件数及摘要，
`node` 报告运行版本和实际可执行文件摘要，读取受阻时另一项继续。计算方式见下节。
两项均复核文件身份。缺独立核准清单时，不能由当前可见文件推断受审版本完整或已获准。

| 时点 | 原始依据和读取者 | 本入口的边界 |
| --- | --- | --- |
| 原请求和目标 | 各岗核原业务决定和受保护部署声明。安装方以本人权限核目标、CA、完整组和凭据用途 | 管理岗读数不能证明安装方读权。目标、CA 或授权未证时不联网 |
| 计划受理前 | 原权限方证实同目标权限生效、未回号、撤销及替代。管理者核原机账号和目录、旧批与未决。保管方核独立批准、禁号与登记全史 | 未证原件及最新性，不认定可首次办理。首装变更号独立于后续登记号 |
| pool | 安装方以本人只读权限核工作流、作业、步骤、注册全表与单查两遍，按 ARC 原始分配和业务账核销。权限方核旧写权和在途 | 无独立原观察不作结论。仅保留下文指定三笔例外 |
| prepare、create 前 | 权限方证明同目标跨目录唯一生效、连续独占覆盖排他落盘和服务端接收 | 只核给定号或同目录排他都不能证明该条件，不生成写许可 |
| 每件及恢复 | 原执行者和独立审计方核意图、实发、非试算 201、终态和完整前缀 | 未知只核原号，不重发。丢号只读核原请求，不能唯一恢复即停 |
| 交还前 | 保管方、写方、安装方各核双记录，安装方另核 17 件及原租约，按原审计清账 | 未逐项证实时不交还 |

四个空间分别报告。`kube-system` 对应 `clusterUid`，`agent-infra-deployer` 对应控制及计划外层的
`namespaceUid`，`agent-infra-runners` 对应 `runnerUid`，`agent-infra` 对应 `businessUid`。
包内 `binding.namespaceUid` 和旧池 `access.namespaceUid` 均指业务空间，还须核生产标记和安装标识。

`legacyAuditFilter` 仅说明[旧审计工具](../production-baseline-audit.ts)对原 17 件的过滤范围。最多匹配
4 件集群级和 11 件材料空间对象，漏掉运行空间两个 ServiceAccount。现有投影不保留完整创建请求和响应，
不能从对象引用补 UID 或 resourceVersion。某个身份曾查询受拒只能说明当次不可访问。
本次未查审计项目，`auditLog` 内启用状态、留存字段、条数及独立审计岗读权均为 `null`。

### 由原岗直接取证

原操作端为 Darwin arm64，原权限系统能分别证明当前授权和原件时，用[首装入口](pilot-initial-run.ts)。
不要求专人投放控制文件。原岗的受控启动环境须已核准下列取用方式，并自动提供原系统的查询通道。
现场尚未证实这些条件。缺独立依据即停，不能从本机文件缺失、对象查无、签名未过期或装后的双记录推定起点。
不得为通过检查而添加证书、配置管理策略或另起签发端。下文固定目录命令仅适用于已有的受控输入。
两条路径均不会在失败后自动改走另一条。

命令格式为 `node deploy/ack/runners/pilot-initial-run.ts <动作> <原变更号> [件名]`。
使用下节核准的 Node 24 绝对路径和清空继承变量的环境。变更号只定位原操作，角色、地址、证据、工具选路和公钥均不从参数读取。

| 原岗 | 动作 | 取用和停止条件 |
| --- | --- | --- |
| 安装方 | pool | 本人认证、目标和旧池核销。须同时核实独立的原始分配、业务核账、现况和全部未决，不前置装后读权 |
| 管理者 | prepare | 已有同批 pool 证据后自动启动离线子进程。只在原操作目录排他写原格式提案 |
| 管理者 | inspect、create、verify、reconcile | 仅这四个动作使用原 AGENT_INFRA_KUBECONFIG。按原顺序逐件办理，只有 create 带原件名。沿用原管理工具约束 |
| 保管方、写方、安装方 | readback | 各用本人身份核实授权和双记录；安装方另验原 Lease、独立清账和全部 17 件。任何一岗未确认均不交还 |

[本机授权读取](pilot-initial-auth.ts)只查询固定管理域 `io.agora.agent-infra.pilot` 的两份公开原文。
分别是 `PilotInitialAuthority` 的原权威公钥及证书摘要、当前序号、授权摘要和撤销记录，
以及 `PilotInitialAuthorization` 的有签名授权。两项均须受[系统管理约束](https://developer.apple.com/documentation/corefoundation/cfpreferencesappvalueisforced(_:_:))。
这只证明普通调用者不能改值。原权威还必须能独立保证当前序号、撤销状态和证据尖端不可回退。
程序核对原权威身份、证书和公钥、签名、具体用途、目标、角色、主机和非 root 账号、动作、有效期及原号。
调用者读权与保管方、安装方、独立审计方各自的作证权分开核对，所有签名键须不同。证书链有效或 TLS 成功不授予作证权。

实际测量覆盖当前 Node 可执行文件，以及 `deploy/ack`、`deploy/release` 下的 TS 和 MJS、
`packages/contracts/src`、`packages/image-registry/src` 下的 TS、根 package.json 和 pnpm-lock.yaml。
代码摘要按相对路径排序，取每个路径与文件 SHA-256 的二元数组，再对整个数组的紧凑 JSON 取 SHA-256。
原受审检出、运行时及其依赖的保护须保持有效。未证明读权或实际字节不符时不能接受计划。

原入口从父进程继承独占双向匿名通道 fd 3。[查询](pilot-initial-channel.ts)逐帧使用四字节大端长度和唯一的 UTF-8 紧凑 JSON，
每帧至多 16 MiB。帧、管道和父进程退出码本身均不能授权。原系统分别以已核准的 P-256 证书和 SHA-256 对原文签名，
应答绑定本次新挑战、前次请求摘要、授权原文字节、进程用途、操作、有效期和当前代。
三方原文字节按保管、安装、审计顺序分别取摘要，与管理域授权的合计摘要核对。
先核[登记全史、禁号、旧批及未决](pilot-initial-source.ts)，再按原字段顺序投影计划和当前依据。
已有计划须按原字节取回；无版本旧批仅允许原号 reconcile。每件回执从[独立非试算 201 审计](pilot-initial-records.ts)核出，
不能用提案、一次 GET、本机回执或最后一个序号代替完整审计。

只有原工具确实不适用且原授权预先选定时，pool 和 readback 才使用[固定 HTTPS](pilot-initial-https.ts)。
只消费本次已验的内存原件，不跟随重定向，不重新打开凭据。集群只允许具名 GET 和向对应集合 POST
SelfSubjectReview、SelfSubjectAccessReview。403、求值错误和不确定结论一律不能作为预期拒绝。
仅安装者在 pool 使用可独立证明只读范围的原用户凭据。核本人和仓库后，两次取足运行、尝试、逐作业及步骤、
注册全表与单查，逐项比较。单查 404、总数相同或仅首尾列表相同都不足以核销。

[离线进程](pilot-initial-offline.ts)自行读取授权，独立挑战并验签，写前再次挑战。
同一原件、历史、审计前缀、pool、现况、主机和目录身份必须持续一致。
写前必须有[原权威的连续独占依据](pilot-initial-operation.ts)，覆盖原号、持有人、目录设备与 inode、
本次动作、计划和对应件，且在文件和目录同步完成前不可提前释放。两次读数相同不能证明中途没有回退或撤权。
缺此保证不写。落盘后再核同一连续区间和实际字节，失联、冲突或无法确认时报 PILOT_INITIAL_PROPOSAL_UNKNOWN，
保留原件，不重新准备或续发。管理意图后的未知沿用 PILOT_INITIAL_RESULT_UNKNOWN，只核原号，不重发。

### 选定 Node 24

在仓库根目录操作。各端分别从已核准的 Node 24 安装中选取可执行文件，先按受信发行包或包管理器记录核实来源、
文件归属和完整性。将其绝对路径赋给当前 shell 的 `PILOT_NODE24`，例如已有受信 Homebrew Node 24 时可用
`PILOT_NODE24=/opt/homebrew/opt/node@24/bin/node`。不要假定该路径或 /usr/local/bin/node 存在，
也不要使用 PATH 中的默认 node。以下检查须成功并显示正式 24.x.y 才继续，后续沿用同一文件。

```sh
pilot_check_node24() {
  case "${PILOT_NODE24:?}" in /*) ;; *) return 1 ;; esac
  test -f "$PILOT_NODE24" && test -x "$PILOT_NODE24" || return 1
  /usr/bin/env -i "$PILOT_NODE24" -e '
    console.log(process.versions.node)
    if (!/^24\.\d+\.\d+$/.test(process.versions.node)) process.exit(1)'
}
pilot_check_node24
```

### 独立核清起点

1. 原配置独评方在私有边界按原记录固定 initial-bar.json，只含 version、checkSha256、reviewSha256、
   decisionSha256。分别指真实候选、查重记录、阻断记录和永久禁用决定。此号未经登记，未产生原操作，
   不生成 reserved 或 void，不写入业务事件，不占序号。不能把未知结果归入这个类别。
2. 独立核全目标安装的既有事件和未决写入。initial-history.json 保存 installation、namespaceUid、
   clusterUid、custodian、origin、events、sequence、sha256。[起点](pilot-origin.ts) origin 重复前四项，
   另含 count、head、unresolved、inventorySha256、cutoverSha256、barredSha256 和上述三份依据的摘要。
   inventorySha256 指向独立全量清点原件，cutoverSha256 固定下述交接记录。barredSha256 覆盖版本原串 UTF-8。
   unresolved 必须有完整证据支持的空数组。仅当确无既有登记时 count 为 0、head 为 null、events 为空，
   sequence 为 0，sha256 为 origin 的非零整体摘要。首笔真实登记沿用该摘要作为前驱。
   有原登记时按原序保留所有记录及其原始摘要，count 和 head 对齐原末项。不能截断、重排或补造缺失流水。
3. 原安装方按下节核旧共用池。原管理者从分别保管的原件交叉核准 initial.json，包括 control、operator、
   change、runnerUid、directory、notBefore、expires、historySha256、cleanupSha256。
   change 为此次初装变更的唯一原号，与禁号及部署尝试无关。operator 仅固定既有受控管理主体的 username 和 groups，
   不得兼任运行角色、写者或配置保管者。control 无尚未产生的 approvalUid 和 journalUid。
   initialTip 固定 sequence、sha256、originSha256。末项是 origin 的独立整体摘要，非空历史也须固定它。
   两份原件摘要分别覆盖 initial-history.json 和 initial-cleanup.json。整体摘要沿原字段顺序取紧凑 JSON UTF-8。
   不能用同目录自填值、同备份的旧副本或单个操作者的自述代替独立原件。

### 一次性管理客户端

原发布岗直接沿用自己的 ACK kubeconfig。无需另交入口、书面索引或另备限权管理账号。
仅下文的 inspect、create、verify、reconcile 接收 AGENT_INFRA_KUBECONFIG。禁止把它交给安装方、
其他日常角色、部署作业或其他环境。pool 和三方验读仍用各自的系统控制客户端，prepare 离线。

新 initial.json 另含 version（数字 2）、device、inode 和 manager。用 Node 24 的
`fs.lstatSync(directory)` 取原机唯一 0700 物理目录的 dev 和 ino 数值，分别填入 device 和 inode。
manager 只含 context（配置当前上下文原名）、binary（下列三个位置之一的绝对路径）和 sha256（可执行文件字节的 64 位小写十六进制摘要）。
control.kubectlSha256 仍仅供原控制客户端使用。用 `/usr/bin/shasum -a 256 "$binary"` 核对独立可信来源后固定摘要。

- 管理端只接受 kubectl 正式版 `v1.33.4` 和 `v1.36.1`，不接受其他补丁或构建后缀。
  按 [Kubernetes 版本偏差规则](https://kubernetes.io/releases/version-skew-policy/#kubectl)，
  客户端和各 API Server 最多相差一个小版本。ACK 1.36 使用 v1.36.1，保留 v1.33.4 对 1.33 的配对。
  v1.33.4 自查成功不能证明支持 1.36。程序不自动选版或安装，也不要求新增现场查权。
- 共享位置沿用 /opt/homebrew/bin/kubectl（实文件或解析到 /opt/homebrew/Cellar/kubernetes-cli/
  内的受审链接），或 /usr/local/bin/kubectl（物理实文件）。文件须可执行、由 root 持有，
  Homebrew 路径也允许本人持有，组和其他人不可写。程序先核路径、文件和计划摘要，再核客户端版本，不从 PATH 回落。
- Homebrew 安装先核官方公式及对应瓶包校验和，再核受信安装中解出的实际文件摘要。
  Kubernetes 官方独立客户端按精确版本和目标架构对照
  `https://dl.k8s.io/release/<version>/bin/<os>/<arch>/kubectl.sha256`（版本带 v）。
  核对 `/usr/bin/env -i "$binary" version --client -o json` 的版本、构建与来源相符，固定实际文件的完整 SHA-256。
  不得把瓶包、其他架构或隔离测试文件的摘要作为现场实件摘要。
- 指定本人 0600 单链接配置的物理绝对路径，原件保持不变。当前上下文须唯一选中计划的 HTTPS 地址、
  内嵌 CA（核 control.caSha256）和静态内嵌客户端证书与私钥或 token。拒绝代行、代理、跳过 TLS、
  外部文件、动态插件和默认配置回落。须核实际登录名、完整组及 kube-system、材料、运行和业务空间 UID。
  管理身份另有权限或管理组不单独导致拒绝。仍须核实现场工具、服务端兼容、真实权限、准入和审计。

| 停止位置 | 核查事项 |
| --- | --- |
| shell 报缺变量 | 先设置 PILOT_NODE24，管理动作另须设置 AGENT_INFRA_KUBECONFIG。命令尚未启动 |
| Node 检查失败或 env 启动失败 | 核绝对路径、执行权限和版本。路径不存在可报 127，不可执行可报 126，均未进入 CLI |
| PILOT_INITIAL_TOOL_UNAVAILABLE | 核 kubectl 文件、链接、可执行性及版本命令，专用位置另核账号、ACL 和发布摘要。不能据此推断 API 权限 |
| PILOT_INITIAL_PERMISSION_DENIED | 所需权限自查明确不允许。逐件核实际身份、目标和授权 |
| PILOT_INITIAL_UNCONFIRMED | 包括共享工具摘要不符、配置或目标不符、准入失败和无法判明的 API 错误。不能归为缺权 |
| PILOT_INITIAL_RESULT_UNKNOWN | 意图落盘后异常，仅按原号查账，不重发 |

### 新版管理端的专用位置

两个共享位置已占用时，原发布岗可在本人主目录内预置受审的官方客户端。仅适用于原生 Darwin arm64 进程和
新版计划的四个管理动作。不替换 Homebrew 或 Docker 链接，不需要全局安装。程序不下载、不安装、不自动搜索或回落。
在核准 Node 24 后，可用以下命令算出唯一候选。把输出的完整绝对路径写入原计划 manager.binary，不写波浪号或变量。

```sh
/usr/bin/env -i "${PILOT_NODE24:?}" -e '
  const { uid, homedir } = require("node:os").userInfo()
  if (!uid || uid !== process.getuid() || uid !== process.geteuid()) process.exit(1)
  console.log(homedir + "/.local/state/agent-infra/tools/pilot-initial/kubectl-v1.36.1")'
```

- 使用系统账号主目录，不采信 HOME 或 PATH。真实和有效 UID 须相等且非 root。主目录以上各级由 root 持有，
  从主目录到专用文件各级均须本人持有，路径逐级为物理目录，不允许软链接。文件须为本人可执行的普通文件，
  硬链接数为 1，不带特殊权限位。建议专用目录和文件均为 0700。
- 各级目录和文件均不得允许组或其他人写入。程序用系统 /bin/ls 核查 ACL，允许常见的保护性拒绝条目，
  拒绝可写入、删除、替换或改权的授权和无法辨明的结果。条件不符即停，不为通过核验而修改系统权限。
- 仅认可官方 `darwin/arm64` 的 `v1.36.1`、`clean`、提交 `756939600b9a7180fc2df6550a4585b638875e67`。
  先核实文件与[官方 SHA-256](https://dl.k8s.io/release/v1.36.1/bin/darwin/arm64/kubectl.sha256)
  `9092778abaef3079449da4cd70ded0e4be112480c93efcdeace3155968d1d133` 一致，再固定 manager.sha256。
  程序在版本命令前核三者一致，每次调用前重核账号、路径、权限、文件身份和内容。换件或无法核实时停止，
  已落意图只按原号查账，不重发。
- 计划在离线准备前选定。不得通过换工具位置修订已有提案或续写旧批。pool、prepare 和三方验读对专用位置只核计划结构，
  不按各自账号查找管理端文件，控制客户端仍使用原位置和独立摘要。

### 共用池和专用执行分别核销

[旧池查验](pilot-cutover.ts)用原安装方的 initial-cleanup.json 绑定目标 installation、clusterUid、
材料 namespaceUid、业务 businessUid、issuer、workflowId、完整 attempts、交接时刻 through、inventorySha256、
以及真实专用执行 previous。逐次从原始记录区分旧任务的目标、注册、绑定、授权终态和清理。无法归属的记录不忽略。

- 普通路径的 attempts 按实际次序列出每个原生 run 和 attempt、job、head、runnerId、started、ended、conclusion、
  before 和 after 的原 Helm revision、outcome、settledAt、receiptSha256。
  access 保存原池、安装及业务空间、注册、绑定和清理回执的独立摘要。只有确证未领取专用授权、
  无在途请求、无待清项，才能写 dedicated 为 not-issued，inFlight 和 pending 均为空。
  检出失败、Git 失败、超时或未进入 Helm 均不足以推导这些结论。
- cutover-current.json 交叉核 scopeSha256、clusterUid、businessUid、installation、authorityClosedAt、
  observedThrough、observedAt、expires、revisionNow、comparisonSha256 和 unsettled。原权限方先核原授权
  确已结束或收回，实际部署、注册、绑定、对象和迟到写均已对账。缺证、错目标、存在未决项或观测已过期即停。
- previous 只保留同一安装的专用使用号和真实的撤除记录。旧池运行不补写专用 Pod、Lease 或撤权。
  已有专用执行时只核原租约及其末项，不再首装。已证专用使用为零时，初始 Lease 不设置 holderIdentity、
  不填 operation，保留 cutoverSha256。不能从空列表推断从未部署。

#### 三笔旧作业的历史缺口

[核销决定](https://github.com/AgoraIO-Extensions/agent-infra/issues/6053#issuecomment-8217912612)
只允许在原试点安装、原 `agent-infra-deploy` 池用[已核事实](https://github.com/AgoraIO-Extensions/agent-infra/issues/6053#issuecomment-8216452147)
及首装前复查替代下表三笔缺少的历史清理和收权凭据。三笔必须各出现一次，均保留 failure、unchanged 和原 revision。

| run/attempt | job | runnerId | 原版 | 失败步骤 | 原因（cause） |
| --- | --- | --- | --- | --- | --- |
| 51192937202/1 | 158116391325 | 6582 | v0.1.30 | 2 | checkout-failed |
| 51192937202/2 | 158139876827 | 6583 | v0.1.30 | 7 | git-failed-subcommand-unknown |
| 51248173800/1 | 158300770783 | 6589 | v0.1.31 | 7 | source-timeout |

1. 原权限方在原系统只读根独立留存 `cutover-8217912612.json`。核 decision、facts（上述两条原评论编号）、
   target、inventorySha256、through、registrations、intervals、closure。target 固定原仓库、工作流路径与编号、
   原安装和签发主体、集群及材料、业务、运行空间 UID、旧池名、原 AutoscalingRunnerSet UID 和 ARC 池编号。
   registrations 将 job 与注册号、执行器原名、原注册和业务核账摘要对应。按表序逐笔查 intervals 中临时集到原池的所有权、
   监听器目标及连续记录。按原始材料划定互不重叠的区间，须覆盖本次作业开始及唯一分配时刻。
   按 run 和执行器原名、临时集名及绑定原件对回原生作业，不能按今天的同名对象补证。
   多份独立原件可联合还原，已消失的 EphemeralRunner 或 Pod 无须补 UID。同名、相近时刻或自填摘要不足以建立关联。
2. 原安装方在 initial-cleanup.json 的 review 固定 decision（8217912612）、runnerUid、poolUid、scaleSetId
   和原权限方上述独立原件的 originalSha256。仅三笔的 access 用 failure 代替 cleanupSha256，
   保存 runnerName、step、cause 和均为 unknown 的 cleanup、withdrawal。不得填入推测时间。
   原注册、绑定、业务核账 settledAt 和 receiptSha256 仍须可证。保管方将完整范围摘要固定在登记起点。
   缺 review 走原路径，原凭据损坏不会转用其他路径。混用、重号、错配或原件不全均停。
3. 仅有三笔时 closure 为 null，cutover-current.json 不填 authorityClosedAt。其余每笔均须原完整清理凭据。
   有普通记录时 closure 须保留原收权记录的 jobs、authorityClosedAt、sourceSha256。其覆盖范围是原整池，
   或有独立证明的全部普通记录。不得事后缩界。收权不得早于覆盖范围最后一笔结束或晚于 through，
   现况中必须核对同一时刻。全部记录均须在 through 前或当时完成核账。
4. 原权限方在 cutover-current.json 的 review 绑定 originalSha256、change、planSha256、独占窗口 exclusive、
   本次完整旧作业枚举 native 和注册列表 registry。按 [checkReview](pilot-cutover.ts) 交叉核对全量 all
   和按表序的三项 jobs，每项都核目标和 revision（destination）、所有旧主体的直接、组、代行、令牌和工作负载写权（authority）、
   旧编号单查与完整列表正对照、活跃分配、执行单元和监听器（activity）、在途和迟到写（writes）、独立登记全史清点、
   起点及未决（history）。每份观测均需受控原始来源摘要 sourceSha256、observedAt、expires。
   comparisonSha256 覆盖该现况文件去掉此字段后的紧凑 JSON，沿原字段顺序取 UTF-8。不能从计划反推独立原件。
5. 在原方核准的独占窗口内重新取证，through 不晚于 observedThrough，各观测时间介于 observedThrough
   与汇总 observedAt 之间。首装还须覆盖本轮计划，所有窗口含起点、不含终点，取最早截止。
   目标缩容至零、作业已结束、旧注册查无、17 件按名查无，均不能代证实际清理、所有写权终止或零登记。
   运行数和副本字段缺失不填零，无法独立查清必要现况、存在冲突或未决即停。已有公开事实不足以证明三笔全部关联。

#### 原生查验与逐次复核

原安装方先核原生工作流、完整派发和全部尝试、实际目标及每次终态。成功只报 PILOT_SHARED_POOL_SETTLED。
首次启动及后续按次检查仍须重新读取，不能以首次核销替代当前证据。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin "${PILOT_NODE24:?}" deploy/ack/runners/pilot-initial-install.ts pool
```

pool、prepare、inspect、create、verify 在各自调用内固定首读现况，试算后落意图前及落意图后发送前均在查权后复核。
同次换入另一份仍有效的现况也停止。跨次可由原权限方重新查全量并交付新鲜原件，保留稳定起点和原提案字节。
离线 prepare 不查询原生作业，不能用 pool 的成功字符串代替受控核对。必须保证独占一直覆盖到服务端接收。
意图后结果未知仅按原号 reconcile，不重投。日常仍须重新查验，不沿用首装窗口。

### 按原名逐件限创

旧池核销通过后，由原管理端执行 prepare。[离线准备](pilot-initial.ts)仅在既有受控 0700 目录排他写 0600 的 pilot-initial.json。成功报
PILOT_INITIAL_PROPOSAL_ONLY。它不创建身份或授予权限。保管和审批入口不接收普通调用方的路径、对象和登录参数。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin "${PILOT_NODE24:?}" deploy/ack/runners/pilot-initial.ts prepare
```

原权限管理者在有效窗内先用 inspect 初查。使用[逐件受控入口](pilot-initial-install.ts)复核同一提案、原生主体、组、目标和有效窗口。
在独占窗口内逐件核集合 create 与具名 get，17 件均用原文服务端 dry-run，特别核第 10–17 件
Role 内容和 RoleBinding 绑定是否获准。第 1、2、8、9 件由程序锁定名称和正文，不要求拒绝无关名称。
[具名保护](pilot-initial-policy.ts) 仅覆盖第 3–7、10–17 件，按空间、资源和名称对所有主体匹配，
禁止删除，仅保管方可更新两份记录、安装方可更新 Lease。证书准入及绑定维持原用途。
这 13 件另做同名试算，只改首装标记，保留其他注解。核对前置策略与绑定正文、UID、版本，
只接受指定对象、策略、绑定和专用原因一致的完整拒绝。未生效、泛拒或无法归因均停在意图前。
试算后和实际发送前复核原件、前缀、目标、登录、所需权限和时间窗。不得整包 apply。

在原发布岗的 shell 中将 AGENT_INFRA_KUBECONFIG 设为上述已核原件的绝对路径，变量无需导出。
仅此管理函数传入该路径。分别按下述时机调用四个动作，不要连跑。

```sh
pilot_initial_record() {
  /usr/bin/env -i AGENT_INFRA_KUBECONFIG="${AGENT_INFRA_KUBECONFIG:?}" \
    "${PILOT_NODE24:?}" deploy/ack/runners/pilot-initial-install.ts "$@"
}
pilot_initial_record inspect
```

固定顺序为前置准入及其绑定、登记见证、空批准记录、初始 Lease、两个局部账号、CSR 准入及其绑定、
四个角色、四个对应的受限绑定。只能用上一步核实的下一件标识，格式为小写 kind、点和公开对象名。
每件发送前排他落盘原变更号、计划摘要、完整提案摘要、件名与内容摘要，条件创建一次，立即按原名回读。
不接受替换、删除重建或重投。每次按原审批固定本件 slot，不能自动取下一件续写。

```sh
pilot_initial_record create "$slot"
```

正常收到响应后，等本件独立审计回执到齐，再按原名严格核实一次。前 16 件各用
`pilot_initial_record inspect`，末件用管理端 `pilot_initial_record verify` 最终确认，合计 17 次。
原命令保持兼容。无需逐件连跑 reconcile 和 verify，审批、查权和提交次数均不减。

异常或过窗时仅用 `pilot_initial_record reconcile` 按原号查账，仍需有效的独立观测。
无回执不重发，保留已核前缀与未决意图。查账退出成功、NEXT 或查到账目齐全都不能放行、续写或交还。

原权限方在独立受保护位置保管 initial-pins.json，固定 change、planSha256、proposalSha256、receipts、observedAt、
expires、unsettled 和 next。必须先查完整原记录和未决事项。仅在确证下一件从未发送时指定 next，
有未决时或全部完成后为 null。receipts 只含已创建并回读的连续前缀。每件由[回执核对](pilot-initial-records.ts)
核独立的原生 ResponseComplete 非试算创建事件（code 为 201，dryRun 为 false）、审计号、user、
groups 全组、变更号、目标、件名、正文 bodySha256、完整提案 proposalSha256、UID、
资源版本与时间。只有准入策略控制器确实只更新 status 时，才能另凭独立审计绑定 statusUpdate 的
createdResourceVersion 和 auditSha256，且仍须核 UID、当前版本、完整 spec 和类型检查。
由独立审计方核原请求 URI 无 dryRun、请求正文与本件逐字段相同、响应和实读相符。
不得从计划、试算 201、同名 GET 或本机回执反推原创建。持久化的逐件意图、回执和独立记录不能共同回退。

无版本旧批只能在原目录按原号 reconcile，沿用原 control.kubectlSha256 与 /usr/local/bin/kubectl，
核原提案、原意图和原回执字节，不补组、不转新版、不续写。不要迁移、复制、回滚或另起目录。
排他文件只在同一物理目录内有效，不能检测全部原件同时回退。连续性不明或目录丢失时禁止重新准备或发送。

以下下一步仅适用于有效窗内的正常流程。异常或过窗遵循上述查账限制。

| 结果 | 下一步 |
| --- | --- |
| PILOT_INITIAL_NOT_INSTALLED_NEXT | 核确无历史意图及存量后，仅可处理所列第一件 |
| PILOT_INITIAL_PARTIAL_NEXT | 前缀与独立回执一致，只允许所列未发送的下一件 |
| PILOT_INITIAL_AWAITING_ORIGINAL | 仅表示收到响应并按名回读。等原权限方核实创建后的原件 |
| PILOT_INITIAL_RESULT_UNKNOWN 或 PILOT_INITIAL_UNCONFIRMED | 退出 1。保留原记录，只按原名及独立回执查证。暂时查无、冲突、替换和迟到不明均不补发 |
| PILOT_INITIAL_RECORDS_CONFIRMED | 已逐项核实管理端记录。固定两份记录的实际 UID，再由安装方独立固定原租约与完整核销原件 |

只有有效窗内 17 份连续回执齐备、没有未决且管理端全部确认，配置独评方（保管）、原维护者（写包）和原安装方才分别用本人身份执行以下命令。
每方核主体与组、实际授权和两类记录；安装方还核全部声明及独立 UID 和资源版本、Lease 和核销原件。
在这 17 件中，本次生成的 `pilot-control-installer` 角色只允许对第 3、4 件 Secret
（`pilot-installation-witness`、`pilot-version-approvals`）执行 `get`，对第 5 件 Lease
（`pilot-deployment-execution`）执行 `get` 和 `update`。
交还时须按原授权独立核实另 14 件（第 1、2、6–17 件）的具名读权依据，并由原安装方本人逐件 GET 全部 17 件。
缺少依据或任一件读不到都不能交还。不得推定读权已授予或何时生效，不新增首件前读权检查或扩权。
成功仅报 PILOT_INITIAL_ROLE_VERIFIED，三方均通过才可交还。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin "${PILOT_NODE24:?}" deploy/ack/runners/pilot-initial.ts verify
```

### 首笔预留登记前的停点

交还后、首笔预留登记前，须分别取得 [capacity 容量证明](PILOT-EXECUTOR.md) 和
[四流程六作业兼容实证](FOUR-ENTRY-ACCESS.md)。原安装方和执行方须提供权限收紧后可归因到实际目标、身份和作业的独立证据。
当前没有既有独立等价证明，须停在首笔之前。容量不能替代兼容实证，不能先登记或扩大 reserved 权限。
空批准、仅预留和已见证未批准均不许可四入口动作。完整批准后的检查、安装、验读和按原意图核查只验证后段，
不能倒推首笔条件成立。

## 初始化与变更

仅在原材料空间安装两份专用的 Opaque Secret，分别为 pilot-version-approvals 和 pilot-installation-witness。
每份只含 data.record，按 UTF-8 JSON 的标准 Base64 保存，解码总量不超过 1048576 字节。
两份原件都须固定 installation、clusterUid、namespaceUid、custodian。独立保管方先核全量旧记录，保留所有作废项，
将原始连续事件逐项迁入 events，记录 sequence 和末项 sha256。缺清点原件或链条断档时拒绝。独立核准项存入 approvals，
结构见 [Approval 与变更校验](pilot-custody.ts)。独评方按[冻结规则](PILOT-VERSION.md)核准原件后才能允许对应动作。
本机先核实具名位置、UID、独立管理与全量历史，不得从新空库启动。

每笔变更只给出独立变更 UUID 定位同目录中以该 UUID 加 .change.json 命名的受保护原件。变更含 change、operation、
installation、kind、uid、resourceVersion、previousSha256、nextSha256、notBefore、expires。两个摘要覆盖整个旧记录与
预期新记录的紧凑 JSON 字节。custody.json 的 directory 指向原保管方独立、不可与写者共同回退的 0700 操作目录。
kind 为 reserve 时先保留版本和原操作，无需未来应用或整包审批。event 追加原文 record，复核唯一前序和合法状态变化。
预留项权限由原独评方独立固定。writer 需要 reserved、status 和必要的 void。有真实历史需要迁入时才需 migrate。
writer 与 custodian 各有一条 calculate，records 只有相同的 inventory 摘要。
写方在有真实旧链且本地记录为空时一次迁入。确无登记则跳过迁入，核齐独立起点后追加首笔真实 reserved，等待保管方见证。
双方完成[选版前复算](PILOT-VERSION.md)后，只有受保护主线已选版且两份独立输出一致，
才能用 approve 固定审定内容、目标前缀摘要 prefixSha256 和允许应用范围。revoke 或 supersede 保持历史，停止新的使用。每项权限限定角色、动作和
独立原件摘要，证据不足时不发许可。按版批准与按次派发分别取证，不增加每日人审。

```sh
node deploy/ack/runners/pilot-custody.ts check "$change"
node deploy/ack/runners/pilot-custody.ts apply "$change"
node deploy/ack/runners/pilot-custody.ts reconcile "$change"
```

check 只读，成功退出 0 并报 PILOT_CUSTODY_CHECKED。apply 在保管方核准后排他记录意图，按原 UID 和资源版本
只尝试一次条件替换，完整回读成功报 PILOT_CUSTODY_CONFIRMED。失败或未知退出 1，只报 PILOT_CUSTODY_UNCONFIRMED。
中断、冲突或迟到写只允许 reconcile 按原号查证。旧值、替换件和任何不一致均不能确认，禁止重试或换号。
本机历史和独立见证必须逐项一致才可执行下一动作。保管方按 [写端次序](PILOT-INPUT.md)
分别处理 submitted、observed、confirmed。每次从自己的前序、原始批准及原操作证据复算下一项，
完成条件更新和独立回读后才更新写方只读的 witness.json。写方读取见证本身不推进记录。
writer 的 pilot-intent、pilot-submit 核同一创建许可，pilot-observe、pilot-confirm、pilot-status 核原操作查询许可。
这些动作的 records 为 plan 与 permit 两个摘要。submitted、requireTip、requireOriginal、observed、confirmed
只预先绑定 [creationIntent](pilot-creation.ts) 计算的 intent，不在批准时预填 UID。
observed 和 confirmed 的 UID 由受控客户端从创建后的独立审计取出，再由保管方推进时复核。
不得从当前 Secret 的 UID 反推此前丢失的创建响应。

## 离线核对

`node --test --test-name-pattern='^initial check:' tests/ack-pilot-initial.test.mjs` 验证独立只读命令、实件摘要、
换件拒绝及旧过滤器覆盖。另用原双向通道和隔离偏好传输对照两项都缺、只缺第一项、只缺第二项及两份无效原文。
四组旧 pool 命令均须在首次挑战前停止。测试不查询真实受管偏好。

`node --test --test-name-pattern='direct initial:' tests/ack-pilot-initial.test.mjs` 验证直接取证。
完整用例要求原生非 root Darwin arm64 和已有的受审管理客户端位置。合成管理域在启动前固定授权原文及签发身份，
通过独立进程和通道提供公开记录。其他测试进程分持各自的临时签名键。正式入口和子进程执行实际解析、代码测量、
验签、授权及文件操作。只替换系统查询的外部传输、原记录应答、客户端的外部调用与远端网络，TLS 使用隔离回环端点。
管理工具文件及合成配置按实际路径核对，管理命令的版本和 API 响应由替身返回。不安装系统输入或访问现场。
核父子各自拒绝联合换证、跨批、过期、回退、截断、权限变化及写入中断，另核 17 件字节与三岗实读范围。

```sh
node --test tests/ack-pilot-initial.test.mjs tests/ack-pilot-custody.test.mjs tests/ack-pilot-registration.test.mjs
```

替身只在合成环境模拟系统管理的挂载及原生客户端。核对真实保管程序的条件更新、权限分离、作废、失联与恢复。
测试不能证明生产管理边界、备份独立性、剩余容量或执行器隔离。

用非 root 的 Node 24 运行 `node --test --test-name-pattern='control path:' tests/ack-pilot-initial.test.mjs`。
macOS 上只读系统链接和物理祖先元数据，两个下级目录及文件位于隔离临时区，模拟 root 属主。
批量测试模拟 ACL 输出，原生用例另用系统工具核临时目录及文件的 ACL。
同一组原件经普通目录和 Darwin 路径比对，离线 prepare 使用独立 CLI 进程。外部身份、审计和 API 为合成替身。
非 Darwin 主机模拟系统单跳，跳过 macOS 原生 ACL 用例。

旧池用例见[首装回归](../../../tests/ack-pilot-initial.test.mjs)和[合成原件](../../../tests/support/pilot-cutover-fixture.mjs)。
以首件 NEXT 为核销后的检查点。诊断分列正反试算、意图、模拟发送、立即回读和重发。两条完整路径均应有 17 件
正试算、13 件负试算、17 次模拟发送和回读、三方通过。意图后换证应保留意图且不发送，丢响应只按原号查账，重发均为零。

原生隔离回归按[回环工具准备](../review-runners/README.md#离线验证和现场交接)核验 controller-tools
envtest 归档的官方 SHA-512，分别用 Kubernetes 1.33.0 配 kubectl v1.33.4、1.36.0 配 v1.36.1。仅用临时 HOME、回环
API Server、etcd、OpenSSL 和合成身份。测试映射受控挂载和工具位置，模拟缺席的策略状态控制器，
不以其状态写入证明真实控制器完成类型检查。现场仍须独立确认。

首装入口 `tests/ack-pilot-initial.test.mjs` 同时注册三项原生测试。未设置 PILOT_NATIVE_VERIFY 和
PILOT_TEST_KUBECTL 时，这三项显式跳过。以下命令单独运行原生组；保留同一环境并将末尾文件换成
`tests/ack-pilot-initial.test.mjs` 可连同首装回归一起运行。

```sh
/usr/bin/env -i HOME="$isolated_home" TMPDIR="$isolated_tmp" PATH=/usr/local/bin:/usr/bin:/bin \
  PILOT_NATIVE_VERIFY=1 KUBEBUILDER_ASSETS="$kube_assets" PILOT_TEST_KUBECTL="$binary" \
  "${PILOT_NODE24:?}" --test tests/support/pilot-initial-admission.mjs
```

专用位置回归在 macOS 非 root 隔离环境中将 `PILOT_TEST_ARM64_KUBECTL` 指向已核验的上述官方发行文件，
用清环境运行 `tests/ack-pilot-initial.test.mjs`。测试在独立临时目录使用真实文件和 ACL，模拟系统账号、
沙箱以上的系统目录归属、架构、版本返回和 API。该回归不执行 arm64 发行件，也不证明现场已经预置。

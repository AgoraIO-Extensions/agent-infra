# 试点固定配置交付

[#6053](https://github.com/AgoraIO-Extensions/agent-infra/issues/6053) 仅允许试点在原材料 namespace 内按核准版创建独立的不可变 Secret。
**当前停在真实占号、制包和投递之前**。首候选号永久作废。原维护权限未证明可创建，生产共享身份仍有宽读权，
当次部署程序的独占、限时、可撤回身份尚无现场证据。不能通过新增 Role、改变共享授权、换命名空间或改用其他环境绕过。
本变更不创建身份、控制面服务、存储或权限，不提供真实选版值。

## 先证明隔离

1. 上线负责人须核查原集群、工作负载和材料 namespace UID、安装标识、原维护者、现有命名冲突、
   可用单对象容量及新旧两版共存所需的对象数、字节预算和准入限制。服务器必须能在批准窗口内按原号授权一次创建。
   Kubernetes 的 CREATE 先做集合授权，不能只靠 RBAC 的 resourceNames 限名。原维护者只能在本次范围内创建和具名核对。
2. 盘点所有可直接和间接读取的主体，含完整组、跨 namespace 绑定、代理与代行、令牌签发、现有和新建 Pod、
   控制器、挂载、环境变量、镜像拉取、存储卷、运维与备份路径。已有绑定即使从不使用也要计算。
   [准入声明](pilot-input-policy.ts) 拒绝保留名前缀下未经许可的创建、覆盖和删除，限制 Pod 和 ServiceAccount 对这类材料的引用。
   它不能拦截 GET、list、watch，不能排除既有挂载或其他控制器。创建前须证明无绕过授权且保护连续生效，
   包括原命名空间不能删除重建、准入不能被写者或读者改动、旧版不得回收。其他业务有依赖或无法列全时停止。
3. 原部署 OIDC 和生产 ServiceAccount 都不得直接读取版本。只给当次受保护部署程序具名 GET 当版的权限。
   [读写授权判定](pilot-input-policy.ts) 要求服务端将独立审批、当前活动窗口和经过鉴别的程序连接绑定，
   同主体另一进程、错误程序、共享令牌、缺少原绑定或使用旧授权均须拒绝。
   权限检查必须覆盖每次真实请求，不能由工作流自报连接标识或程序名。
4. 原有控制面须能在正常结束、取消、程序消失、显式撤销和窗口到期时使原授权失效。
   最晚失效时间由服务端的 expires 限定，不依赖客户端清理。核对原授权标识和 UID，仅撤销原授权，替换件不动。
   用原授权上下文复核到期及撤销后具名 GET 被拒，留原生授权和审计记录。未确认时只查询原操作，不能推断已失效。

本仓库提供声明生成、判定逻辑及客户端核查，没有部署鉴权插件。
如既有边界不能对程序连接作独立鉴别、收窄已有读权或核对撤销，必须另行决定最小基础设施调整。
不能把下列接口当成 ACK 已有能力。原生 OIDC 证明作业，单一 audience 或同一作业的短期令牌无法证明进程。
准入、抽样拒绝和合成测试均不能替代以上现场条件。

格式、来源、占号、作废、见证及离线命令见[固定版离线核验](PILOT-VERSION.md)。

## 原发布方选版前补核

在[原顺序第 2 步](PILOT-EXECUTOR.md#首次和次日的顺序)选版前，由同一受信发布方运行一次。
未选版也先补核。独立复算、应用评审、批准、准入或审计到齐后再进同一入口。
原调用者在只读工具检出使用 Node 24、原 Git/SSH 只读环境、原控制客户端和安装客户端。
原机须能以非 root 写者读取固定控制文件，系统 /usr/bin/python3 支持标准库 fcntl.flock。
不新增定时器。即时通知、逐笔保护证据和回调绑定尚未核实，若有通知只唤醒本命令，不解析其正文。

```sh
node deploy/ack/runners/pilot-sync.ts reconcile --deployment-root "$DEPLOYMENT_ROOT" --records "$RECORDS"
```

DEPLOYMENT_ROOT 为原冻结部署根，RECORDS 为原登记的 0700 物理根，含逐号流水和操作 UUID 子目录。
沿用下文的 PILOT_AUTHORITY_DIR、AGENT_INFRA_KUBECONFIG 和 AGENT_INFRA_SOURCE_WORKTREE。
原计划只按操作目录中的唯一摘要匹配，不从环境接收版本、计划、起点、远端或授权。
原调用者须保证工具、物理目录和控制挂载连续，保留全部原件，不在其他机器并行写。
下例在原受控的非交互 Bash 4.2 以上会话运行。关闭跟踪和作业控制，用 lastpipe 让接收端在调用者作用域执行。
fd 3 只接匿名管道，普通回执走标准错误。候选只在调用方数组里使用，不打印、不导出、不传命令参数。

```bash
set +x
set +m
set -o pipefail
shopt -s lastpipe || exit 1
pilot_reconcile() {
  local -a codes=(0 0)
  candidates=()
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin SSH_AUTH_SOCK="$SSH_AUTH_SOCK" \
    PILOT_AUTHORITY_DIR="$PILOT_AUTHORITY_DIR" AGENT_INFRA_KUBECONFIG="$AGENT_INFRA_KUBECONFIG" \
    AGENT_INFRA_SOURCE_WORKTREE="$AGENT_INFRA_SOURCE_WORKTREE" \
    /usr/local/bin/node deploy/ack/runners/pilot-sync.ts reconcile \
    --deployment-root "$DEPLOYMENT_ROOT" --records "$RECORDS" 3>&1 1>&2 |
    mapfile -t candidates || codes=("${PIPESTATUS[@]}")
  producer_status=${codes[0]}
  receiver_status=${codes[1]}
  if (( receiver_status )); then
    candidates=()
    return "$receiver_status"
  fi
  return "$producer_status"
}
pilot_reconcile
```

调用后在同一 shell 检查 producer_status 和 receiver_status，启用 errexit 时把调用放在 if 条件中。
接收失败清空数组并返回接收端错误，仍保留生产者状态。接收成功时原样返回生产者状态。
即使生产者停在选版前，也可核对已交接的 candidates 数组。须同时核对 handedOff 和数组长度与回执计数，
部分写出不能算交接成功。未接私有管道时 handedOff 为 false，普通回执仍可见，原操作是否接续只由既有放行依据决定。

- 原 writer 客户端核控制对象 UID、身份、集群与安装，重放独立见证，并逐号比对本机。
  以事件顺序首个 confirmed 的原批准、计划、独评、范围、v2 意图及独立 201 审计和 UID 定位。
  旧固定值、本地分支、禁号、冻结主线和当前头均不补起点。缺首件报 no-start，历史冲突报 history 或 witness。
- 按原计划仓库摘要约束 SSH 地址。临时对象库只抓 main，沿第一父链逐对核文件模式、模板、引用和别名目标。
  不动冻结检出。后来的确认只核销自身，未核区间下次重扫。私有行只含 repositorySha256、installationId、
  helmCommit，接收者用三者去重。普通回执 candidates 为本次候选数，handedOff 只证明管道写出，未接通为 false。
  unrelated、impactUnknown、historyUnknown 分列无关、影响待核及后续确认待核，main-history 表示来源或起点断链。
  SSH 只证明可见落地历史。observedOnly 表示未关联本次有效实选核准的候选数，不据观察签批或创建。
- 新版须由[独立保管方](PILOT-CUSTODY.md)按最终提交和获准快照同链的原计划核齐双方复算，保管方独占复算原件。
  写者比对同号 inventory、原批准与独评，核原 verify 的 plan、selection、approval 三摘要。
  原控制根 github 仅供原只读客户端查询受保护应用 main、祖先关系和实际选版 blob。
  选版原件和创建许可必须同指应用与批准主线。缺选版、批准或同链证据分别停在 selection、approval、source。
  每个安装动作前后、报告确认和复用前，重读本次应用 HEAD 和选版 blob。即使选版相同，HEAD 变化也停在 selection。
  发送后发现变化，保留原操作、尝试和审计，恢复受审检出后仅按原号查证。
  已确认版只核原确认和当次实选，跨应用须明确批准同仓主线同版。后续仍按原顺序逐次核发布、镜像、作业、
  临时授权和收权。部署端只取指定版，不访问私有 Git。
- 同机在固定 control.json 上排他并实测第二次独立打开受阻，否则停在 exclusive。锁内复读双方登记。
  已准备摘要一致时跳过 prepare。仅亲自成功追加意图的本次进程在原窗口等独立见证投射，复查后调用一次 submit。
  submitCalls 统计入口调用，实际 CREATE 以服务端审计为准。等待期间保管方仍须独立条件推进、回读和投射。
  witness-submitted、witness-observed、witness-confirmed 表示相应见证未核齐。超时、目录变更或退出即丧失首发资格。
- 提交子进程须退出 0 并返回 PILOT_INPUT_AWAITING_AUDIT 才算收到了待审计回执。提交前明确拒绝报 submit-rejected，
  异常退出或回执不符报 submit-unverified，均停止本次执行。原写端将发出后的拒绝和响应丢失统一报结果未知，
  此时只核原尝试和独立审计，无法证明成功创建时报 submit-unknown，不能据此推断已创建或未发送。
- 原意图重入只核原号。attempt-unknown 或 audit 须核原尝试及原审计，缺件不补发。
  即使响应丢失，有原尝试、唯一审计和有效查询许可才可自动续 observe、confirm。具名内容、资源版本或 UID 不符即停。
  创建必须发生在原写窗口内。窗口结束后仍需版本批准有效且未撤回，另核独立的 pilot-status 查询窗口和原许可摘要。
  审计到齐但查询窗口未开时停在 observe，待原查询许可有效后复入，不延长创建权。
  confirmed 与 reused 分别统计双方新确认和已确认复用，成功退出 0。其余退出 1，保留待核回执，禁止改名、覆盖或重投。
  撤回或取代后停止供用。下文分步命令说明原入口职责，不用手动 submit 恢复本流程。

## 安装与对账

继续使用[原安装身份和目标](SECRET-INSTALLATION.md)。以下各命令分开执行，只有原授权方核准对应阶段后才能继续。
计划中的 installer 是配置原维护者，对应 control.json 的 writer。控制记录中的 installer 是原集群安装方。
原维护者在提交和原操作核对时须能具名 GET。其本人用 SelfSubjectAccessReview 验权，另按完整主体和组对安装方、
保管方、观察身份、原部署 OIDC 和部署 ServiceAccount 做拒绝检查。一次性读者只在另行核定的取包窗口持有读权。
PILOT_INPUT_PLAN 仅指向两个仓库之外、原维护者持有的 0700 私有目录内的 0600 普通文件。
[计划结构](pilot-input-installation.ts) 含 binding、installer、operation、helmMain、capacityBytes、files、
aliasTargets、references、sha256、scopeSha256、namespaceUid、notBefore、expires。
operation 为原操作 UUID，files 为 P，references 为 R，sha256 为 H，scopeSha256 为 D。
外层 namespaceUid 属于材料空间，binding 内的 namespaceUid 属于原业务空间。时间为 Unix 毫秒，左闭右开。
计划必须位于上述原操作目录。AGENT_INFRA_SOURCE_WORKTREE 指向经核准的公开应用检出，提交时按原权限方
给出的 approvedAppSha 和 approvedMainSha 核对固定应用、主线祖先及选版 blob。应用 SHA 只出现在后续放行依据，不回写产生它的提交。
部署根、唯一 SSH origin、私下核准的最终提交和原计划必须可回读。不能将材料写入普通工作目录。

PILOT_AUTHORITY_DIR 只定位原权限方控制、安装者不可写的只读原件目录。
[读取适配](../pilot-access.ts) 要求本机非 root 身份，物理目录及祖先由系统管理，拒绝可替换路径和可写副本。
文件须由系统管理、仅授权组可读，拒绝符号链接和硬链接。权限方须从独立来源固定以下材料，
不能复制安装者自填的期望值来满足接口。当前未证明现场已有这些只读原件或见证，缺失时停止。

- 原操作 UUID 加 .review.json 保存独评核准的 installer、planSha256、sha256、scopeSha256。
  planSha256 覆盖完整计划的原始 UTF-8 字节。原权限方须从私下独评记录核对计划，发布方不能单独修改依据。
- 原操作 UUID 分别加 .pilot-prepare.json、.pilot-create.json、.pilot-status.json 对应独立放行原件。
  字段按 [PilotGrant](../pilot-access.ts)，约束用途、固定配置、H、D、计划摘要、材料空间 UID、原操作和窗口。
  创建阶段另核 approvedAppSha 和 approvedMainSha。只读恢复可由原权限方重新核准查询窗口，不能扩大为重提。
  原响应缺失时 createdUid 只能由该操作的独立创建审计提供，审计不可得时必须保持未知。
- Kubernetes SelfSubjectReview 只核登录主体和组。另用 SelfSubjectAccessReview、SubjectAccessReview、
  服务器准入和原生状态验证权限。任何身份的任意自填字段、标签或单独的拒绝回包都不能代替独评。

```sh
node deploy/ack/runners/install.ts pilot-policy --deployment-root "$DEPLOYMENT_ROOT"
```

此命令只在私有目录写出受限准入声明提案。原权限方独立核对声明与保护范围后，
在其获准的安装边界内处理。声明固定原写者、原名、操作及计划摘要，禁止变更和删除。
安装者不能有修改或删除这些约束的权限。原写者在该空间的 Secret 创建仅限该名，其他主体不得创建保留前缀的对象。
若原写者在此还有其他创建职责、原角色缺少创建权或收窄会影响其他业务，停止安装。

```sh
node deploy/ack/runners/install.ts pilot-prepare --deployment-root "$DEPLOYMENT_ROOT"
```

准备复核已安装准入和完整包，只在私有目录排他保存该版的摘要。上线负责人另核现有授权、独立审查声明并确认服务端实际生效。
不得通过这里的程序变更控制面或共享权限。若无法执行现有的身份核查、授权审查、准入回读及服务端拒绝探针则停止。

```sh
node deploy/ack/runners/install.ts pilot-intent --deployment-root "$DEPLOYMENT_ROOT"
```

先持久化 submitted 意图，成功只报 PILOT_INPUT_AWAITING_WITNESS，不提交对象。
[独立保管方](PILOT-CUSTODY.md)核定这一项，条件推进、回读并将最新链头只读投射到 witness.json。
每次等待见证都须按此顺序完成。投射不能由本机写者生成，双方未一致时下一步拒绝。

```sh
node deploy/ack/runners/install.ts pilot-submit --deployment-root "$DEPLOYMENT_ROOT"
```

提交前按原计划重建，复查受限授权和准入，拒绝同名对象。仅匹配已见证的新协议意图时，
在原操作目录排他写入版号加 .attempt 并同步落盘，随后只允许一次原名 CREATE。该目录须保留完整且不能回退。
旧协议、已占用或不确定时不能重提。成功将响应 UID 和资源版本留在 .created，报 PILOT_INPUT_AWAITING_AUDIT。
保留所有前版。禁止 apply、patch、删除或重试。失联后只按原操作对账。

原权限方只在能独立核实唯一成功的原生创建事件时，按[审计投射](pilot-creation.ts)在受保护 control 根下
提供原操作 UUID 加 .creation.json。取原 API 审计的 auditId、stage、verb、响应 code、创建时刻 createdAt、
user、namespace、resource、name、响应 UID 和 resourceVersion，联合固定的 clusterUid、namespaceUid、
原操作与计划摘要。仅保留这些核对字段，不投射请求正文。缺原事件、缺响应元数据或不能排除重建均保持未知。
静态批准、写者回执和现存对象的 UID 均不能替代该原件。

```sh
node deploy/ack/runners/install.ts pilot-observe --deployment-root "$DEPLOYMENT_ROOT"
```

独立审计、已有原响应与首次具名回读一致，才记录 observed。收到 PILOT_INPUT_AWAITING_WITNESS 后等独立见证。

```sh
node deploy/ack/runners/install.ts pilot-confirm --deployment-root "$DEPLOYMENT_ROOT"
```

重新核对同一原件和完整内容，记录 confirmed 并再次等待独立见证。只有两端最新历史都确认后，执行端才可取用。
不能把下列只读查询的成功用于推进历史。

```sh
node deploy/ack/runners/install.ts pilot-status --deployment-root "$DEPLOYMENT_ROOT"
```

按原操作核对目标、审批、提交意图、创建 UID、名称、不可变属性、内容和独立预期。已知 UID 必须一致。
丢失创建响应时只接受原操作的独立创建审计 UID，不能从后来 GET 的对象反推。缺件或不能排除重建时保持未知。
PILOT_INPUT_CONFIRMED 只表示原写端核对通过。撤权后，原维护者可检查本身份及未绑定程序的受检主体是否仍有权限。

```sh
node deploy/ack/runners/install.ts pilot-revoked --deployment-root "$DEPLOYMENT_ROOT"
```

PILOT_UNBOUND_ACCESS_DENIED 只说明受检请求被拒。专属会话失效、其他主体和间接访问仍需按上文独立核查。

## 按版复核与每日部署

原私有方按最终合入提交独立复算。历史评审、同树提交和操作者提供的副本不能产生当次许可。
独立核准按版绑定用途、目标、内容、创建操作和授权范围。原批准仅指向一个应用时只能匹配该应用。
只有明确核准受保护主线同版复用且仍在有效期内、没有撤回或替代时，新应用才能使用同版。
[原发布 Worker](PILOT-EXECUTOR.md#首次和次日的顺序)按核准版本派发，无新增逐次人工审批、输入或定时器。

- 私下按操作查核批准与撤回，跨版本按安装核对历史、作废号及最新序号和链头。两类证据均需写者之外独立保管，
  不能从同机备份推断有效。未核齐时不推进下一项，不把未知当成未提交。
- 每次使用都重新核对受保护来源、实际 tag、应用与镜像、唯一运行尝试和作业、独占执行单元和进程。
  useOperation 是本次使用的独立 UUID，与原创建 operation 分离。旧授权、读取凭据、回执和未决操作均不可复用。
  原权限方须在作业外按安装串行确认首次领取及完整前序。已撤权或服务端到期与执行资源确已撤除分别取证。
  原执行单元和绑定的 UID 未核销、迟到写未排除或记录不全时，不发下一次。
- [执行边界核对](../pilot-execution.ts) 在读取前及验全后要求独立观察的完整尝试列表、runner、受审镜像、
  Pod UID、容器、隔离进程、实际读者、程序摘要、原授权和撤回状态逐项相符。普通执行器不能取得整包。
  身份和来源不能由同一作业自报。授权失效、执行单元替换、共享挂载、撤回不明或观察中断均拒绝。
- [正式来源](../pilot-current-source.ts) 必须使用[独立保管入口](PILOT-CUSTODY.md)，缺证拒绝。原本机记录和原生作业数据无法满足上述要求。
  独立保管身份、两类记录、临时规模集及监听器、局部身份投射和受限签发仅获准在试点验证后使用。
  试点的定向安装不变更原池或生产映射，不在普通执行器上安装读取材料。

## 受保护读取

独评通过后，受保护应用 main 只能提交 deploy/ack/pilot-selection.json 中一条紧凑 JSON 记录，
按 version 和 sha256 顺序写两个字符串，可选一个末尾 LF。真实值由独立审批产生，本仓库不提供示例选版。
选版不含后来才产生的应用 SHA、镜像、作业、操作或授权。

[Deploy pilot](../../../.github/workflows/deploy-pilot.yml) 只传 tag。发布步骤核对真实 tag、主线祖先、唯一发布、
amd64 制品和本次唯一部署作业。部署程序按已发布应用提交的 Git blob 读取固定选版，核对发布记录整体摘要、真实目标、
受保护工作流、运行、尝试和数值 job。原部署 OIDC 仍独立核验受保护派发。取包身份不成为部署身份。

正式流程使用[单次执行与核销](PILOT-EXECUTOR.md)中的隔离模板。取包身份只在独立的部署容器内申请，
不把密钥挂到普通 Runner 或预检上。旧目录、同名文件、作业主体或客户端自填的授权均不作为正式依据。
实际无法核实隔离和受限签发时停止。

1. 原权限方独立核实创建 UID、原操作、计划摘要、版本和 H、D、目标及本次执行证明。
   取包许可另含 useOperation、当前 witness、程序、起止时间及 execution，后者绑定 workflowSha、run、attempt、job、tag、sourceSha
   和完整发布记录字节的 releaseSha256。证书 CN 采用 [pilotReaderSubject](../pilot-access.ts)
   的计算规则，证书有效期不得超出许可窗口。API Server 核验证书，程序只接受对应的精确身份及认证组。
2. [专属授权适配](pilot-reader-access.ts) 只为原材料空间的当版原名产生 GET 声明。
   原权限方在证明隔离后才可按次绑定并独立保管创建时的授权标记、UID 和 resourceVersion。
   取包者不应具有部署权限。原维护、运维、预览和其他作业均不得读包，业务只获得渲染结果。
3. 取包客户端不继承原部署凭据。领取只允许一次，独立权限方在领取后收权，程序复核同一取包身份不再能 GET 后才进入 Helm。
   取消、到期、程序消失的清理属于原权限方。只按原绑定的标记、UID 和 resourceVersion 条件撤销，
   未知只读回原名及有效授权，发现替换件不得处理。客户端清理不能代替服务端失效。
4. 读取中断丢弃半包，禁止自动重读、回退 Git、最新配置或旧版。PILOT_INPUT_VERIFIED 只代表验全及读权复核。
   只在独立临时 Chart 中写展开后的普通文件，包、授权凭据和审批记录不得作为 Helm 值或 Chart 文件保留。

## 取包绑定的核对与撤回

仅在原权限方已能独立核对原操作、登录主体及原授权时，才可使用下列[核对与撤回适配](pilot-reader-access.ts)。
PILOT_WITHDRAWAL_DIRECTORY 定位原权限方的 0700 操作记录目录，PILOT_AUTHORITY_DIR 下命令名加 .json
仅定位对应的 grant 和原始 receipt。后者包含 owner、uid、resourceVersion、marker，必须与原操作的当前证据相符。
这些命令不创建授权，不签发身份，不删除 Secret。角色绑定不能单独承担限时或进程隔离。

```sh
node deploy/ack/runners/install.ts pilot-reader-verify --deployment-root "$DEPLOYMENT_ROOT"
node deploy/ack/runners/install.ts pilot-reader-withdraw --deployment-root "$DEPLOYMENT_ROOT"
node deploy/ack/runners/install.ts pilot-reader-reconcile --deployment-root "$DEPLOYMENT_ROOT"
```

verify 在当前独立批准、见证、运行中的原任务和原执行单元、有效续租、未领取、无撤回意图、
原生角色和绑定及具名权限前后复核一致时才报 PILOT_READER_BOUND。撤回、已领取、过期、替代或残缺时拒绝。
原批准失效不会授予读权，也不妨碍原安装方撤除已核明的原绑定。只允许对原绑定按 UID 和资源版本提交一次条件撤回。未知时保留原意图，reconcile 只回读原绑定及主体权限。
PILOT_READER_WITHDRAWN 仅表示原绑定已消失且该次具名 GET 被拒，执行资源撤除另核。
各命令成功退出 0，拒绝或未知退出 1，只输出固定结论。现有正式来源未接通时不能取得成功结论。

## 兼容与停止点

保留生产 OIDC、原业务空间 Helm 历史和两个数据库的容器内历史查询。即使无差异也要查询两库，
有差异时先备份并校验。[升级与回滚](PILOT-EXECUTOR.md)按部署实现核实，Codex 预检位于两轮升级之间。
取包收权不撤销这些职责。
不能直接套用限制原历史和容器内查询的旧角色。

试点有一个生产作业，原部署和获准批次卷维护各有两个，均读取部署身份选择。
另一个运维作业独立承担身份维护、日志读取和诊断，不读取该选择。
[四入口核对](FOUR-ENTRY-ACCESS.md) 仅涉及已核准的生产职责。旧部署、运维和卷维护保持停用，
不变更同池其他工作流和权限。任何需要扩大授权、影响其他业务或新增设施的操作均停止。

## 隔离验证

使用 Node 24 和已构建的试点依赖。测试使用临时合成仓库、合成身份及本地服务替身，不接触现场。

```sh
node --test --test-concurrency=1 tests/ack-pilot-sync.test.mjs tests/ack-pilot-input.test.mjs tests/ack-pilot-preflight.test.mjs tests/ack-pilot-deploy.test.mjs
```

补核用例以合成 Git 和真实命令验证。替身提供 SSH 传输、原件挂载、应用只读 API、集群与服务端准入、
审计、独立见证、作业和临时身份。许可预置，创建后服务端收回写权。实测计数见[隔离断言](../../../tests/ack-pilot-sync.test.mjs)。
现场仍须分别核首笔确认、来源保护、私有管道、实际选版、窗口内见证和即时唤醒。合成结果不代表首装或现场验收。

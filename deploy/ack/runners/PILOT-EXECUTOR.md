# 试点单次执行与核销

[1.0 正式试点](https://github.com/AgoraIO-Extensions/agent-infra/issues/6001)在现有生产安装上原地升级。
[部署实现](../pilot-deploy.ts)先核实已有 `deployed` 修订和迁移备份，使用待验证配置升级，
完成 Codex 真实预检后再升级以采用目录并执行 `helm test`。首次升级由 `--atomic` 保护，
成功后若预检、采用或测试抛错，程序尝试回到首次升级前的修订。须核实实际回滚结果，不据失败码断言恢复。

程序选择 `--template codex` 只限定预检对象。[正式采用](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978)
还要核实新会话经 Paseo 使用内置 Codex，按[模板验收](../../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)
验证原生命令和带参 Skill。共享镜像完整性检查保留，不追加其他模板的业务预检。p3 授权和专用包不进入正式试点。

仅用于 [Deploy pilot](../../../.github/workflows/deploy-pilot.yml)。[原发布 Worker](../../../AGENTS.md#交付方式)从受保护 main 只传 tag，
沿用 production 环境、生产 OIDC 和串行队列。没有新定时器、人工审批或外部监听服务。
部署交接与消费均按原生产环境的 PRODUCTION_DEPLOY_IDENTITY 选择身份。空值沿用直接 OIDC，
service-account 沿用同一 OIDC 的受限部署映射，其他值拒绝。两种部署身份都不能读取版本包。
配置按[独立保管规则](PILOT-CUSTODY.md)核准，按次重新核发布和执行程序。未达到下列前提时不安装或切换。

## 安装方与配置独评方

配置独评方只维护按版本的批准、撤回和跨版本见证。安装方使用另一受限身份和固定控制客户端，只有两份记录的具名读权。
本机受控安装记录中 executor.json 固定 operation、original、run、attempt、tag、runtime、notBefore、expires、
directory、binding、leaseUid 和 approvalHash。operation 是本次唯一使用号，original 是原创建号。approvalHash
是保管方批准项按原始字段顺序紧凑 JSON 的 UTF-8 整体摘要。directory 为原安装方 0700 目录。只使用核实过的原件。
GitHub 查询凭据仅从同一受控边界的 github 文件给原只读客户端，不能由作业选择或通过命令参数传入。

首次由原发布岗沿用现有 ACK 配置，在既有范围内安装两类专用记录、具名的执行 Lease、受限身份及准入。
Lease 使用原材料空间的 pilot-deployment-execution，承载当前使用号、状态、活跃授权、核销明细和已结束的使用号。
首用须独立核全量历史，状态 clean，previous 保留完整核销项；首次空列表只允许经独立证明没有旧授权和迟到写时使用。
绑定原生 UID，资源版本条件替换，每步回读。Lease 只管理执行和撤除，不选择配置版本或替代核准。
实际初装、保护 UID、审批原件、防回退和急停由上线负责人安排，软件不会从空状态推断可首次启动。

## 首次和次日的顺序

1. 原管理者先走[首装准备和三方核对](PILOT-CUSTODY.md)，首号由独立禁用原件保护，不补造登记流水。
   初装用专用的逐件入口，不提前运行按次 render。原安装方使用下文 capacity 检查实际余量及前次清理。
   另核[四入口兼容](FOUR-ENTRY-ACCESS.md)、直接和间接授权。未通过不进入配置交付。
2. 首次使用新配置时，先预留、按实际历史核对或迁入、登记和独立见证，再做[两方复算](PILOT-VERSION.md)。
   双方一致才上受保护主线选版，绑定最终应用与主线提交后做独立批准、准入和[一次提交](PILOT-INPUT.md)。
   每次追加等见证，创建后核审计和原操作。已确认版本在原目标、用途、应用范围和时效内且未撤回时可复用。
3. 按受保护主线和已发布应用核[发布与 Mirror](PILOT-IMAGE-RELEASE.md)。备料及原件核对前置，
   原发布方 check、隔离端 build、原发布方 publish 和 verify，完成回执交接。
4. 原安装方在派发前运行 ready，复核同一主线、发布、Mirror、独立批准、专用镜像及同时余量。
   检查通过后由原发布 Worker 从受保护 main 以单 tag 派发一次。按真实 run、attempt 和唯一排队 job 走下文完整检查。
5. 次日须先实核前次运行终态、拒权与清理，不能复用旧使用号、作业、单元、授权和回执。
   重新核当日应用、发布、Mirror 与镜像。配置不变时不重复登记和写包，不新增逐次人工审批。
   窗口失效、主线变化、回执缺失或前次未决时停在相应步骤。

## 派发前核对

安装方通过既有受控核销记录提供 execution-clean.json，含 installation、issuer、cutoverSha256、
uid、resourceVersion、observedAt、expires、previousSha256。按实际已清理 Lease 的 UID 和资源版本、
完整 previous 数组的紧凑 JSON UTF-8 摘要固定。有专用前序时另含末项 operation。
无专用前序时只核原交接摘要，不填部署号。共用池的每次尝试和真实目标按[原交接范围](PILOT-CUSTODY.md)复查。先由原权限管理边界核清原生结果与全部历史，
不能从待核本机租约自行导出作为证据。过期、前序缺损、无原记录或尚有迟到写时拒绝。
原安装方在同一受控根提供 capacity.json 和 ready.json。两者只需 directory、leaseUid 和 runtime，
前者 runtime 只需 runnerUid，后者使用已核实的本次完整镜像配置。不得带派发后才产生的运行、作业或使用号。
两项只读，不创建资源或授权，不生成派发。缺原件时不得临时拼造运行号。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-executor.ts capacity
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-executor.ts ready
```

capacity 不依赖已发布镜像或包。ready 要求已核实的专用镜像及配置。两者都核下述前三项与前次清理，
分别成功报 PILOT_EXECUTOR_CAPACITY_CONFIRMED 和 PILOT_EXECUTOR_READY_CONFIRMED。
首次 render、inspect、check、start 均在派发后。inspect 和 start 都重新读原生排队作业，不采信派发前的静态结果。

## 派发后完整查验

以下命令分别调用[受限安装入口](pilot-executor.ts)。文中的环境与路径是接口说明，不包含现场输入。
在系统管理的只读工具检出内以固定 Node 24 命令和清空继承变量的环境调用，不加载工作区插件、启动参数或用户配置。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-executor.ts inspect
```

inspect 仅使用原生身份、授权查询和只读资源，不提交安装、不触发工作流。check 另做服务端 dry-run。
[判定程序](pilot-install-check.ts) 要求受保护的 arc-evidence.json 绑定集群、runner 空间、采样时刻和失效时间。
全部步骤须在同一窗口完成。已知不足退出 2 并报对应阶段的 INSUFFICIENT，缺证或未知退出 1 并报 UNKNOWN
或 PILOT_EXECUTOR_UNCONFIRMED。满足退出 0，只报 PILOT_EXECUTOR_INSPECT_CONFIRMED 或相应命令的固定结论。

1. 核实原控制器 Deployment UID、镜像摘要、代数、就绪及有效监听参数。核原执行空间对应的现有
   AutoscalingRunnerSet UID 与状态。未声明单空间时还须有原安装方独立获取的有效监听范围，不能用控制器存在替代。
2. 原安装方通过既有 App 具名元数据固定 Secret 名称、UID、空间、App ID、安装 ID 和授权仓库。
   原 App 保管方用现有只读途径取 repos/AgoraIO-Extensions/agent-infra/installation 的原生响应，在独立受控目录提供
   app-installation.json。核对 repository、path、observedAt、expires 及 installation，不向安装程序传 App 私钥。
   交叉核对原仓库安装授权、未暂停、仓库 runner 管理读写能力及完整注册列表，拒绝同名存量或分页不全。
   若现有只读客户端无法获取 App 安装详情，按缺证停止，不借管理员或增加通用凭据。实际定向注册与注销还要分别回读。
3. 分别读取 arc-systems、agent-infra-runners 的 ResourceQuota 和完整已用量。另需原容量查询提供同一时段、
   可同时调度的独立可用槽位 slots，逐项列出 cpu、memory、pods。只有配额而没有实际库存时为未知。
   本模板给监听器 250m、256Mi，给一个双容器执行单元合计 3 CPU、6Gi。需能同时放入两个 Pod，
   共 3250m、6400Mi。它们是待核的资源请求，不是生产容量实测。未识别的资源维度或范围按未知停止。
4. 原生 GitHub 分支保护、主线祖先、工作流、仓库、派发、完整尝试作业列表、唯一排队任务、实际 tag、
   发布记录与 amd64 镜像、发布应用选版和独立授权须逐项吻合。Git 工作区或分支名不足以授权。
   旧收权、清理、撤销或原操作结论未核清时不启动。

## 专用镜像与入口

[正式专用镜像](PILOT-IMAGE-RELEASE.md)须在本次派发前完成产出和原摘要回读。
runtime.imageOperation 定位独立核对的回执，workerImage 和 programSha256 必须与之相符。
[合成复核](PILOT-IMAGE-REVIEW.md)只检查装配和依赖，不能用于正式取用。

[专用镜像](pilot-execution.Dockerfile) 只接受受审、固定摘要的 PILOT_BASE、pilot-tools、pilot-code、pilot-app
构建上下文。原安装方在私有受控边界准备已校验的 kubectl、Helm、CA、指向局部投射的 client.json、
不含凭据的 control.json，以及受保护执行代码和发布应用的已构建依赖。应用须有可核的只读 Git 检出，
不含凭据、私有部署仓库、包或控制令牌。不得使用未筛选的开发工作区。镜像和入口摘要由独立发布记录固定。
镜像不继承共用执行器的启动权限，不修改原镜像或共用池。
普通 Runner 仅检出受保护的交接代码，按锁准备验签和解析依赖，不检出或构建发布应用。
专用镜像内的应用和预检依赖必须由隔离构建提供。镜像探针须在支持 import.meta.main 的 Node 24.2 及以上
24 系版本，以固定路径运行并返回退出码 0 和唯一 PILOT_IMAGE_CHECKED 回执。无回执、运行失败或错误版本均停止。

[运行模板](pilot-runtime.ts) 限原仓库的 agent-infra-pilot，最小 0 最大 1。仅启动本次原生规模集及其监听器，
不替换控制器，不重装其他池。一个 Pod 内 runner 和 pilot 分离 PID、用户、目录和挂载。原单用户模板不满足。
runner 只持有本 Pod 具名读取和标准输入连接所需、绑定实际 UID 的短期身份，不能 exec 或读取工作容器的材料。
原工作流用[固定交接程序](../pilot-handoff.ts)校验派发后通过一次性标准输入交给已启动的受审进程。
只传复核原生产 OIDC 所需的任务上下文和发布证明，不传脚本、工作目录或取包凭据。部署容器重新验签，
只接受自己的固定应用、实际发布及独立核准。连接中断不自动重连。

部署程序作为独立 PID 1、UID 1002 运行。私有工作目录为内存卷，专用身份的局部投射只挂在部署容器。
[进程核对](pilot-process.ts) 从受审镜像读取当前进程、程序摘要、启动实例及已解除目录链接的公开 CSR 记录。
安装方必须限制本次具名 Pod 的 exec 只准指定容器和固定核对命令，不得有通用容器执行能力。
[本次申请](../pilot-projection.ts) 只在私有目录生成新密钥，CSR 仅含受限取包身份和 client auth，
请求 600 秒。原安装方比对原生作业、ARC 所有者链、Pod UID、容器、进程和 CSR 原始字节。
[请求检查](pilot-csr.ts)限定 P-256、SHA-256、唯一 UTF-8 CN，拒绝额外组织、扩展、属性和无效签名。
只在 issuing 阶段将核准的公开申请原文、UID、资源版本绑定到 Lease。审批准入核原申请名、局部投射主体、
审批者、原始字节、UID、资源版本、时长和单一用途，发放后清空临时申请字段。审批角色限定原生单一名称及客户端 signer。
原安装方须先验证准入已生效、无类型警告、错误主体和替换申请实被拒绝。不能使用通用签发。
本次授予的 Role 仅有原材料空间指定版本的 GET。领取后先撤回并核实原身份无法再读，再展开和执行部署。
证书及私钥在进入原部署逻辑前移除。程序中断仍依赖服务端证书时效，不能将进程退出当作权限已撤回。

## 操作次序与异常

下列操作由原发布 Worker 和原安装方按各自权限执行。每次调用只接受一个动作，均使用上面的固定环境和命令前缀。
各动作不要求新增人工审批。render 与 permissions 只在原受控目录排他生成声明文件，不能直接整包 apply。

1. render 生成限定角色、独占身份及定向规模集声明。原权限方先核实应用授权、控制器既有权限、限定的准入、
   客户端证书签发及撤回能力，再运行 inspect 和 check。start 原子占用原 Lease 后只尝试创建本次规模集。
2. 原生任务进入运行后，permissions 根据真实 Pod 名和本次使用号生成临时授权。
   install-rights 检查既有准入，拒绝无限制 bind 或 escalate，按需逐件条件创建并回读。
   不得向普通主体授权申请、代行、读取控制记录或发放证书。若需要集群级通用授权，停止并交回差额。
3. bridge 只投射本次具名连接身份，短期 TokenRequest 绑定实际 Pod UID。
   临时只读投射对象限原 runner 空间并绑定该 Pod，不包含配置包、私有仓材料或部署凭据。
   原生会话和容器同时匹配后，issue 核实一次请求并限名发放。monitor 在本次调用中核对接收、取消、
   进程退出或超时，执行撤回，不建立常驻进程。未确认接收时禁止进入后续部署。
4. 异常时 withdraw 只撤销原绑定。记录已存在时只能核对。发布结束后 finish 先核注销权、原运行结果、
   连接投射，再按 UID 和资源版本条件撤除原规模集，复查执行 Pod、EphemeralRunner、监听器和 GitHub 注册均已消失，
   按原回执清理临时角色并记录核销。历史已确认版本与安装见证保留。
5. 响应丢失、并发冲突、控制器失联、迟到写或替换件均不重投。reconcile 只读原状态，不能确认时保留未决状态。
   授权到期和资源确已清理必须分别证明。没有原生 UID 的中断、部分安装、缺前序或无法排除重建时由原安装方按原记录核对，
   不接受新使用号覆盖，不自动清空。原始证据不可得时保持暂停。

## 发权前中断

先按原 executor.json 及其原使用号执行下列第一条。仅在前一条证实可撤除且撤除已获准时，才可使用第二条。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-executor.ts reconcile
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-executor.ts abort
```

- starting 表示已占用租约，未确认创建闭环。started 表示已记下原规模集 UID。创建成功响应单独落盘。
  响应未知时只能回读；必须另由原管理方从唯一原生创建审计投射受保护的使用号加 .scale.json。
  [核对程序](pilot-executor.ts)要求 auditId、stage 为 ResponseComplete、verb 为 create、code 为 201、
  user、clusterUid、namespaceUid、namespace、resource、name、operation、uid、resourceVersion、
  createdAt 和 templateSha256。模板摘要覆盖原始声明的紧凑 JSON 字节。现存对象或同名标签不能替代创建证据。
- reconcile 仅核对，不重投或改租约。原任务已终止且未成功、执行单元与所有者链或已留存原件可核、
  具名读绑定不存在、实际读权被拒、尚无发放意图，已有临时权限和连接对象也能按原件核清时，
  报 PILOT_EXECUTOR_ABORTABLE。仍在分配、未能确定执行单元、原响应和审计均缺、部分安装、连接投射未决、
  已进入签发或可能迟到时退出 1。只查原件，不换号、不自行撤除替换件。
- abort 再核上述事实，按原资源版本将执行租约条件切到 aborting，先封住发放再按原 UID 和资源版本撤除。
  未确认的撤除不重复发送。reconcile 处于该阶段只报 PILOT_EXECUTOR_CLEANUP_PENDING，
  要等原注册、监听器、执行单元、连接、临时授权和实际拒权都核清，才能由原 abort 继续核销。
  成功只记 not-issued 和实际撤除的 UID，不补造读授权或撤权回执。已激活的使用号仍走 withdraw 和 finish。
  无论何种路径，下一次均须有新的独立核销原件。

## 合成复核

```sh
node --test tests/ack-pilot-initial.test.mjs tests/ack-pilot-executor.test.mjs tests/ack-pilot-custody.test.mjs
node --test --test-concurrency=2 tests/ack-pilot-*.test.mjs tests/ack-four-entry-access.test.mjs
node --test tests/ack-pilot-database.test.mjs
```

最后一组的完整恢复测试需要非 root 用户和同一版本的 initdb、pg_ctl、createdb、psql、pg_dump、pg_restore。
测试自行创建临时数据库，禁用 TCP，通过本地 Unix socket 恢复两个副本并验证无差异时不重复备份。
合成程序和接口替身不代表真实 ARC、签发、Pod 隔离、注销、容量和恢复已经验收。

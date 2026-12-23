# 试点固定版离线核验

[#6053](https://github.com/AgoraIO-Extensions/agent-infra/issues/6053) 的离线工具只核验本地固定输入和独立依据。
不启用投递或部署，不连接集群。首候选永久作废，真实占号、制包和投递仍暂停。

在 Node 24 及冻结依赖下，以下测试仅在临时目录构造合成仓库、原件、见证和历史。

```sh
node --test tests/ack-pilot-version.test.mjs tests/ack-pilot-registration.test.mjs
```

## 选版前独立复算

仅在[首装和预留](PILOT-CUSTODY.md)已完成、原维护者的登记和独立见证一致后使用。
此步骤核原生当前许可，需要受控客户端。原配置独评方和原维护者各自在其受信边界下从同一固定提交独立读取，
不要求应用提交、应用选版、预期 H/D、整包文件或已有写权。

受保护 control 根下的原操作 UUID 加 .inventory.json 提供 root、directory 和 plan。
root 指向各自已核的固定部署根。directory 为各自独占的仓库外 0700 目录。
plan 只含 binding、installer、operation、helmMain、capacityBytes、files、aliasTargets、references、
namespaceUid、notBefore、expires，按此顺序和下文编码的 binding 顺序，紧凑 JSON UTF-8，无末尾换行。
预留权限 inventory 为该 plan 的 SHA-256。两方须先独立核定私有路径和用途，不能从待核整包生成预期清单。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-measure.ts "$operation"
```

[复算程序](pilot-measure.ts)按冻结文法从固定 Git 对象展开，只在内存中编码并核真实用途和容量。
分别排他生成原操作 UUID 加 .writer.measured.json 和 .custodian.measured.json，权限 0600。
成功仅报 PILOT_MEASURED_NO_AUTHORIZATION。失败报 PILOT_MEASUREMENT_UNCONFIRMED，退出 1。
输出只在各自的受控通道交接，含主体、版号、原操作、安装、最新见证、inventory、H、D、
配置中目标镜像前缀 UTF-8 摘要和完整计划摘要。完整计划按上述 plan 原序末尾追加 sha256 和 scopeSha256。
两份输出须由各自的独立保管途径装入批准端的受保护 control 根，不接受同一写者自备两份文件。
只在双方核齐后提交受保护主线选版文件。确认应用与 main 原生提交后再绑定独立许可，复算本身不产生发布授权。

## 选版后核验

[离线核验入口](pilot-version-check.ts) 的静态核验使用以下定位信息。

- DEPLOYMENT_ROOT 是选定的私有部署根，AGENT_INFRA_SOURCE_WORKTREE 是已核准的公开应用检出。
  原权限方核实受保护主线与评审记录后才可出具选版依据。
- PILOT_INPUT_PLAN 定位仓库外的原操作目录内的私有 JSON，目录为 0700，文件为 0600。
  计划采用入口的 PilotPlan 结构，绑定最终私有合入提交、目标、核准 main 快照、安装身份、操作 UUID、
  已核实的可用容量、原文件、别名源、逐条用途及 H、D。容量按解码后单版字节计，值不得大于 1048576。
- PILOT_AUTHORITY_DIR 定位[原权限方提供的独立只读原件](../pilot-authority.ts)。
  目录及祖先由系统管理且组和其他用户不可写，文件由系统管理，仅授权组可读，不接受调用者所有的副本、
  可写路径、链接或缺失原件。执行者使用非 root 身份。原权限方必须只提供唯一当前见证，不能让执行者挑选旧快照。
- 原操作 UUID 加 .review.json 绑定 installer、planSha256、sha256、scopeSha256，分别核对原维护者、
  完整原计划 UTF-8 字节摘要、H 和 D。原操作 UUID 加 .selection.json 绑定 operation、approvedAppSha、approvedMainSha、
  version 和 sha256。私下选版原件只接受这五个字段，拒绝重复键。按上述顺序紧凑 JSON UTF-8 编码，
  无 BOM 或末尾换行，再取 SHA-256。传输排版及字段顺序不影响复算。应用提交中的 deploy/ack/pilot-selection.json 是 100644 普通文件，紧凑 JSON
  按 version、sha256 顺序写两个字符串，可选一个末尾 LF。只能在独评及受保护主线评审后公布这两项。

```sh
node deploy/ack/runners/pilot-version-check.ts --static-only
```

静态核验成功退出 0，仅输出 PILOT_STATIC_MATCH_NO_AUTHORIZATION。失败退出 1，
仅输出 PILOT_VERSION_CHECK_FAILED。核验前后均不写文件。计划采用 Unix 毫秒时间，包含 notBefore，
不含 expires。两者必须是非负安全整数且前者严格小于后者。进入核验及完成核验时均须在窗口内。
外层 namespaceUid 是原材料空间 UID，不能和业务空间或集群 UID 混同。离线只检查其格式和经独评固定的原文，
目标实况由原安装方另核。选版原件还须有 approvedMainSha，核对应用仓地址及原应用提交至核准 main
再至本地 origin/main 的祖先关系。这些检查不证明远端分支保护或实际授信。

## 当前授权和见证的停止点

不带参数的正式检查、登记变更和登记状态结论均需独立的当前查询。[正式查询](../pilot-current-source.ts) 使用[独立保管入口](PILOT-CUSTODY.md)，
未装配或不能核实真实保管时拒绝。缺证、超时、撤销或冲突时均不能授权、占号、作废、提交、
确认或报告仍在登记中。允许保留原记录和只读静态核对，不能把未知当作未发生。

- 原私有评审和同树提交只能证明来源。原独评方基于最终合入值核此次用途和版本，原权限方另保管新的审批原件及当前撤销状态。
  角色名、同账号其他会话、本地目录或恢复的历史副本都不能证明当前许可。
- [查询与条件推进合同](../pilot-current.ts) 仅向写端之外的权威来源传原操作号、动作和一次随机挑战。
  核原始授权、唯一匹配、当前动作、窗口、记录摘要和最新链头。登记前不要求最终包审批。
  每次查询必须重新判定，不得让调用者选择实现。测试替身只在隔离子进程或测试模块加载器中装配。
- 见证位置须独立于本机及备份，且仅原权限方可推进。推进者从自身历史核实完整前缀与下一事件，
  在旧 UID、资源版本、序号及摘要均一致时只推进一项，回读同一位置和新资源版本。
  返回未知只能按原位置核对。仍见旧值不能排除迟到写，不能重投。无独立记录、无唯一推进者或无法排除共同回退时保持停用。

## 私下定版和独评

原发布方在恢复获准后仅为一次待审候选生成 128 位安全随机数。version 是 pv1- 加 32 位小写十六进制。
使用原受保护登记处，以完整 version 跨历史、并发、作废记录原子占号。冲突即停，登记未知只查询原号原操作，
缺少可靠登记能力时不占号。确认未发起写入的候选如变更规则、用途、清单、别名或内容，须先永久作废再重新独评、
复算、核容量和受保护主线选版。已发起写入或结果不明时不得换号、补写、覆盖、删除或重投。

[版本登记](pilot-registration.ts) 复用同一受控安装记录根下的原操作目录。PILOT_VERSION_REQUEST
仅定位原操作目录的 version.json，内容只有 version 和 operation。目录名等于操作 UUID。
原权限方须在独立只读位置提供 witness.json，包含最新 sequence 和 sha256，不能由登记者自行指定最新状态。
每项按序排他追加，保存序号、前项 SHA-256 和事件，落盘后复验完整链。版本和操作一一对应。
登记、原操作核对和后续每个阶段均须独立核对最新序号及原始记录摘要。不可用空库代替历史，整体回退也要与外部见证比较。

```sh
node deploy/ack/runners/pilot-registration.ts reserve
node deploy/ack/runners/pilot-registration.ts status
```

首号在启用登记机制前已永久禁用，禁止补造操作号或登记作废事件。
按[受保护起点](PILOT-CUSTODY.md)核实实际历史。只有原件明确证实无登记、无未决，且独立见证的
零序号对应非零起点摘要时，才跳过迁入并以该摘要为首笔真实登记的前驱。全零值、空目录和缺证均不成立。
有真实链时保留原序号、原操作及摘要。仅空目录可按原 legacy.json 事件数组执行一次 migrate。
已有记录只比对，断档、并发、回退或迁入中断只查原操作。
同一入口的 void 只允许已登记且未产生提交意图的原操作，作废后不可复用。
产生提交意图后先等独立见证。[提交入口](PILOT-INPUT.md)只对匹配的新协议意图排他占用一次尝试，
尝试记录不可随本机快照恢复或清除。旧意图、是否发送不明、原记录缺损时只核原操作。
原审计的 UID 及核对结果沿原历史逐项追加，每项再次等独立见证。

私有独评方和原维护者分别按最终合入的完整私有提交复算，验证该提交在获准的 origin/main 历史中。
同树的评审提交不能替代最终合入值。按固定提交读取 Git blob，禁止读取工作区内容。
SSH 地址只接受 ssh://git@HOST/ai/helm.git 和 git@HOST:ai/helm.git。HOST 长度 1 至 253，
按点分为 1 至 63 字符的 ASCII 小写字母、数字和连字符标签，首尾不能是连字符。
只对第一种写法的 ASCII 字节取 SHA-256。拒绝端口、其他用户、大小写变化、尾斜杠、空白及其他 URL 写法。

- P 是以 Chart 根为基准的完整最小逻辑路径集合。R 是材料清单每次使用的三元组，依次是项目名、键名、相对材料路径。
  每个项目和键的组合只能出现一次。必须核准每次用途，重复使用同一路径仍算不同用途。
  项目、普通键和普通路径段均以 ASCII 字母、数字、下划线或连字符开头，后续还可用点。
  仅下述三项中的一条独立核准用途可在普通键前加一个点，键和项目分别限 240 字节。
  路径只在固定的 prod 材料根及 Chart 根级 .helmignore 保留原有隐藏位置，不放开其他隐藏层级。
- 仅在原 prod 受众和材料种类内，逐项私下核准超出原材料子范围的三个互异文件。它们必须是同版必需的 100644 普通文件，
  不能作别名、别名目标或仅解析源。禁止按目录、数目或清单自行放行。两端都要按私下核准的精确集合验证路径和实际引用。
- 其他普通文件限 100644 和 100755。别名只允许同一提交、同一 prod 材料树内一跳相对路径，
  逐段解析并查清单。已有独立用途的目标在 P 中列一次，仅解析源不进包。空文件、空目标、未用的源及未引用的多余材料均拒绝。
  排除实际旧预检和容量生成物，保留核准的同名静态资源。原文逐字节保留，禁止补换行、去空白、转码或改写 BOM、CRLF。
  结构化输入还须通过语义检查。

## 确定性编码

[编码和校验](../pilot-version.ts) 使用 U 表示四字节无符号大端整数，L 表示 U 字节长度后跟原字节。
文本字段均为 ASCII，SHA-256 和 Git SHA 分别为 64 和 40 位小写十六进制文本。排序按原字节升序。

1. 固定包以 pilot-prod-v1 加一个零字节开头，依次写 L(version)、L(repositorySha256)、L(helmCommit)、
   L(clusterUid)、L(namespaceUid)、L(installationId)、U(逻辑文件数)。
2. 按路径序写 L(逻辑路径) 和一字节类型。普通为 0，别名为 1，后者再写原始链接 blob 的 32 字节二进制 SHA-256。
   每项最后是 L(展开原文)。不压缩，无尾码。H 是首字节至最后一个文件末尾全部 N 字节的 SHA-256。
   逻辑文件和仅解析源合计至多 1024 项，展开总量至多 4194304 字节。单对象唯一 data.package 为标准带填充 Base64，
   长度为 4 × ceil(N / 3)，对象 data 按解码后 N 字节计，须同时满足 1048576 和获准容量上限。
3. 独立核准的私有摘要 D 覆盖以下包外编码。先写 pilot-chart-secrets-v1 加一个零字节，再写 L(version)、
   L(helmCommit)、L(H)、U(P 项数)、逐个 L(排序后的路径)、U(R 项数)、按三列依次排序后每条的三个 L 字段。
   D 为这一串字节的 SHA-256。原始清单、R、P、D、单项信息及真实配置都不得公开。
4. 写端先按原计划及独立 D 核 P、R，再检查 Git 类型及别名，最后按材料清单重算 R、D 和 H。
   读端先按受保护选版及独立授权验证 H，再解析封装并重算 D。读端无 Git 模式信息，原始类型与链接目标须在私有独评和写端核准。

登记查询只读。追加后仅输出 PILOT_VERSION_AWAITING_WITNESS，下一步必须独立回读。
历史缺损、回退或争用退出 1 并输出 RUNNER_INSTALL_PILOT_RECORD_UNKNOWN。见证必须由权限方从已确认历史独立维护。
原权限方逐项核对后才能推进见证，不能直接信任待核本机上报的最新摘要。

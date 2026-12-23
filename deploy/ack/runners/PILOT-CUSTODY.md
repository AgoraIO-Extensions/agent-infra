# 试点批准与登记见证

仅供原配置独评方和原集群安装方在试点内分权操作。须先独立检查声明、实权与拒绝路径，现场安装和切换由上线负责人安排。
批准只覆盖当前目标和用途。旧私有评审只证来源，首个候选号永久作废。不得在私有 Helm 或公开代码中记录批准流水。

## 信任边界

[受控客户端](pilot-control.ts) 从系统管理的 /etc/agent-infra/pilot-control 读取 control.json、client.json。
目录及祖先均由系统控制，拒绝链接和执行者可替换的原件。前者固定 API 地址、CA 和工具摘要、集群和材料空间 UID、
安装标识、两份记录的 UID、初装时独立核实的 initialTip 和四种用途的独立登录及完整组。
initialTip 含初始 sequence 和 sha256，原生查询同时校验此历史前缀，不能用一条另起的新链覆盖作废号。后者为唯一 control 上下文，使用同目录的受限 tokenFile。
不接受命令行指定的配置、普通作业环境、动态认证插件、共享管理员或本机历史副本。每次核实登录、组和集群，按实际身份查权。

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

[首次装配工具](pilot-initial.ts)与按次 render 分开。先由原权限管理者核定受控目录中的三份外部原件，
再在已受审的只读软件检出中执行。以下命令只说明获准后的步骤。开发、独评与普通 Runner 不操作现场。

- initial.json 由原权限管理者保管，含不带 approvalUid 和 journalUid 的 control、directory、notBefore、
  expires、firstVoid、sequence、sha256、historySha256、cleanupSha256。control.initialTip 必须匹配 sequence 和 sha256。firstVoid 指向首个永久作废的
  version 和 operation。sequence 与 sha256 锚定已经独立核过的最后一项。后两个整体摘要分别覆盖下列原件
  保持字段顺序的紧凑 JSON UTF-8 字节，事先从各自的保管途径核准，不能从候选文件一起认领。
- initial-history.json 由配置独评方按既有完整记录给出，结构与下述见证原件一致。
  保留首号作废及历次确认、作废事件。缺历史、断档、未决事件或两份历史不能独立于写者及其恢复副本时停下。
- initial-cleanup.json 由原安装方根据原生运行、注册、绑定和清理记录给出，含 installation、namespaceUid、
  clusterUid、issuer、operation、previous、observedAt、expires。operation 是清理核对原号。
  仅在确证本试点从无运行、授权、迟到写或待清资源时允许首次空 previous。既有安装不得走初始化覆盖。
  两份原件均只传达原权限方已核的事实，不能据此推断实际身份隔离。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-initial.ts prepare
```

该动作不需要集群登录，只在独占 0700 目录排他产生 0600 的 pilot-initial.json，报 PILOT_INITIAL_PROPOSAL_ONLY。
原管理者先审查具名角色、局部账号、CSR 准入、两个记录及首次 Lease。此提案既不包含登录凭据，也不申请或授予权限。
原管理者沿现有受控安装边界分步核实原件和真实主体，先确保控制记录与准入受保护再开放对应受限角色。
不能用自授、管理员兜底、整体 apply、覆盖旧记录或重装恢复。只要不能独立保管、需要额外权限或有中断，
就停止相应步骤，按原名核对每一项。由原方从实际创建回执另行固定两个记录的 UID 和执行 Lease 的 UID、资源版本。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-initial.ts verify
```

配置独评方、原维护者、原安装方分别以各自受限身份运行。均核主体及完整组、授权矩阵、两类记录及原生 UID。
仅安装方另核两套局部账号、角色、准入、原 Lease 和[核销原件](PILOT-EXECUTOR.md)。
成功仅报 PILOT_INITIAL_ROLE_VERIFIED，不能用一次成功代替三方核对。缺件、越权、替换或不一致均退出 1，
报 PILOT_INITIAL_UNCONFIRMED。装配通过后先用安装方 capacity 做无派发的只读检查，再按下文预留、迁入和登记。

## 初始化与变更

仅在原材料空间安装两份专用的 Opaque Secret，分别为 pilot-version-approvals 和 pilot-installation-witness。
每份只含 data.record，按 UTF-8 JSON 的标准 Base64 保存，解码总量不超过 1048576 字节。
两份原件都须固定 installation、clusterUid、namespaceUid、custodian。独立保管方先核全量旧记录，保留所有作废项，
将原始连续事件逐项迁入 events，记录 sequence 和末项 sha256。空记录、断档或缺原件一律拒绝。独立核准项存入 approvals，
结构见 [Approval 与变更校验](pilot-custody.ts)。独评方按[冻结规则](PILOT-VERSION.md)核准原件后才能允许对应动作。
本机先核实具名位置、UID、独立管理与全量历史，不得从新空库启动。

每笔变更只给出独立变更 UUID 定位同目录中以该 UUID 加 .change.json 命名的受保护原件。变更含 change、operation、
installation、kind、uid、resourceVersion、previousSha256、nextSha256、notBefore、expires。两个摘要覆盖整个旧记录与
预期新记录的紧凑 JSON 字节。custody.json 的 directory 指向原保管方独立、不可与写者共同回退的 0700 操作目录。
kind 为 reserve 时先保留版本和原操作，无需未来应用或整包审批。event 追加原文 record，复核唯一前序和合法状态变化。
预留项权限由原独评方独立固定。writer 需要首次 migrate、reserved、status 和必要的 void，
writer 与 custodian 各有一条 calculate，records 只有相同的 inventory 摘要。
写方用该原号将旧事件一次迁入空记录目录，和保管方全历史核齐后再排他追加新 reserved，等待保管方见证。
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

```sh
node --test tests/ack-pilot-custody.test.mjs tests/ack-pilot-registration.test.mjs
```

替身只在合成环境模拟系统管理的挂载及原生客户端。核对真实保管程序的条件更新、权限分离、作废、失联与恢复。
测试不能证明生产管理边界、备份独立性、剩余容量或执行器隔离。

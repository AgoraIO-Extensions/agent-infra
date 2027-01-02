# 标准镜像同步

`Mirror images` workflow 把正式发布的标准镜像按原 digest 复制到部署批准的内部 Registry。边界规则见
[工作流 Spec §10.4](../../../docs/architecture/SPEC-ai-native-development-workflow.md#104-标准镜像同步)，
本文只写操作。

## 一次性配置

在仓库 Settings → Environments 新建 `internal-registry-mirror`，Deployment branches 只允许 `main`，
并添加以下 Environment Secret：

| Secret | 内容 |
| --- | --- |
| `MIRROR_REPOSITORY_PREFIX` | 目标仓库前缀，形如 `<registry-host>/<project>/agent-infra`，不带协议和末尾 `/` |
| `MIRROR_REGISTRY_USERNAME` | 单个 project 的机器账号。镜像同步需要拉取、推送，槽位清理需要读取及删除该安装在所选槽位专仓中的 artifact |
| `MIRROR_REGISTRY_PASSWORD` | 该账号的密码或 token |
| `MIRROR_SOURCE_PREFIXES` | 按优先级用逗号分隔的国内 GHCR 拉取代理前缀，形如 `<mirror-host>/agoraio-extensions/agent-infra`；为空时直连 GHCR |

前缀和代理地址也作为 Secret 保存，使公开日志里只出现掩码，代理不会因出现在公开仓库而被滥用。
代理只传输字节，digest 以发布回执为准，复制后逐字节核对。

job 的 `runs-on: agent-infra-mirror` 使用 ACK 集群内另一组临时 runner scale set 的固定标签。
调度与凭据边界见[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)；
runner 不挂载集群凭据。该组上线前，触发的运行会排队等待 runner。

## 运行方式

- **自动**：本仓库 `main` 上的 `Publish images` 成功后触发。workflow 校验同一 run/attempt 的发布回执，
  复制模板、RuntimeHost、Custom 基础镜像和（存在时）Platform 镜像的 `linux/amd64` 子 manifest。
  smoke 发布记为 skipped。
- **重跑一次发布**：手动运行，填写 `publish_run_id` 与 `publish_attempt`。
- **补同步**：手动运行，使用 `references`，值为空格或逗号分隔的
  `ghcr.io/agoraio-extensions/agent-infra/<name>@sha256:<digest>`，最多 200 个。用于当前生产与保留模板
  绑定的 digest。

手动运行还可填写 `source_mode`。默认的 `configured` 按配置顺序读取，空配置直接读取 GHCR。
`ghcr` 仅对当次运行选择发布权威 GHCR 原地址。`configured-1` 到 `configured-4` 固定读取当次配置中解析并去重后的一个位置。
提交前先核查同一镜像的同一对象，按核查结果选序号。配置变更后重新核查。空配置、位置缺失或完整配置不合法时直接失败。
所选来源耗尽原重试后即停止该镜像的复制。每种模式均沿用原写队列、目标绑定和复制预算。

受保护 main 上单个标准运行时补同步可同时填写 `reuse_from` 和 `reuse_layer`。先对照官方发布回执
核实 `references` 中唯一的完整 `linux/amd64` 摘要引用，再核对原 manifest 的精确层摘要，
并从同项目供层仓只读确认该层已存在。两个仓库须为不同的标准运行时仓
（`agent-runtime-host`、`agent-runtime-codex`、`agent-runtime-claude`、
`agent-runtime-opencode` 或 `agent-runtime-pi`）。`reuse_from` 只填供层仓逻辑名，
`reuse_layer` 只填一个小写的完整 `sha256:<digest>`。提交时留空 `publish_run_id` 和
`publish_attempt`，`references` 只填目标。一般补同步将两个复用字段同时留空。

同步只写目标仓，供层仓在原内仓项目内按逻辑名定位。进度 `mirror_mount_result` 的
`mounted` 表示目标已挂载该层，`fallback` 表示继续按原来源读取。最终以同一 run/attempt
的单项正式镜像回执和目标内仓回读为准。回执须为 `passed`，唯一镜像须为所选目标及其官方摘要，
结果为 `copied` 或 `present`。

正式发布与手动补同步写到 `<前缀>/<name>:sha256-<digest>`。预览来源回执标明槽位时，
十个发布镜像写到同一项目的 `<前缀>/preview/<slot>/<name>:sha256-<digest>`。
父部署、构建与镜像同步回执绑定同一槽位。[发布前缀](../../ack/preview-registry-target.ts)按[对应槽位的输入来源](../../../docs/architecture/SPEC-ai-native-development-workflow.md#104-标准镜像同步)核对。
同步作业检查同一次来源运行的授权回执及前缀指纹。按运行号补同步时，历史无槽位回执使用原仓库，已有 p1 专仓回执使用 p1 专仓。
复制前已存在且字节一致的记为 present，复制后回读字节并核对
digest，不一致记为失败。复制已存在的相同内容具有幂等性。受理未知时只核原操作，不据此追加派发。Summary 和 `mirror-receipt-<attempt>` artifact 记录来源模式枚举以及每个镜像的结果和耗时。来源地址和凭据只由受保护步骤使用。

## 时间预算

| 镜像作业阶段 | 上限 | 依据 |
| --- | --- | --- |
| 下载并核对受信源码 | 7 分钟 | 两次下载各最多 4 次尝试，每次分别限 60 秒和 20 秒。含 14 秒重试等待，共 5 分 34 秒，余量用于解包和 Git tree 校验 |
| 安装工具 | 35 分钟 | 两个工具各最多 4 次、每次 240 秒，每个工具的重试间隔合计 7 秒。共 32 分 14 秒，余量用于校验和解包 |
| 校验发布回执并生成计划 | 35 分钟 | 代码总限 33 分钟。预览最多读取 12 份回执，API 和解包上限合计 28 分钟。元数据查询每次限 30 秒，首次 7 次，第二次 attempt 含 9 次，两者分别最多 3 分 30 秒和 4 分 30 秒。预留 2 分钟退出和落盘 |
| 登录、同步并写回执 | 90 分钟 | 两次登录各 5 分钟，Registry 读写共 75 分钟，挂载另给 2 分钟，余 3 分钟用于进程退出、清理和写回执 |
| 上传镜像回执 | 5 分钟 | 上传现有 attempt 回执 |
| 镜像作业 | 175 分钟 | 7 + 35 + 35 + 90 + 5 = 172 分钟，另留 3 分钟 |

预览每份 ZIP 的按名查询和下载各限 60 秒，两次解包调用各限 10 秒。历史来源有时还要读取固定提交的
`preview-source.ts`。每多一轮 producer attempt 增加一次元数据查询和一次 job 查询。所有查询和下载仍须在 33 分钟内
走完校验。达到总限时停止并报告 `MIRROR_PLAN_TIMEOUT`。作业预算从 runner 开始执行计时。

预览 Prepare 上限 360 分钟。checkout 和 Node.js 各 5 分钟，冻结来源 30 分钟，两次上传各 5 分钟，
解析镜像 305 分钟，余 5 分钟。冻结步骤从本地来源检查开始计 29 分钟，覆盖来源验证、历史运行查询和需要时的派发，
余 1 分钟写来源回执和结束步骤。

解析镜像包括 25 分钟构建回执回读、275 分钟子运行等待及 5 分钟收尾。等构建最多 80 分钟，包含依次执行的 plan 10 分钟、
registry_target 10 分钟、build 45 分钟，另有 10 分钟供排队以及 5 分钟供轮询和完成状态回读。等镜像最多 210 分钟，
包含 175 分钟作业、30 分钟触发和排队以及 5 分钟状态与回执回读。两段等待实际用时合计最多 275 分钟。
构建等待用满 80 分钟时，镜像仍有 195 分钟（175 分钟作业、15 分钟调度和 5 分钟回读）。
等待包含 API 调用和手动补派。超限时父流程报告 `PREVIEW_CHILD_TIMEOUT`。
晚到的镜像回执仍可由父流程重试按来源和 producer 校验后复用。
当自动同步已核实为同一 Prepare run 和 attempt 的真实失败时，`deploy` 和
`sample-browser-source` 的共享准备阶段可在父流程重试中采用该 Prepare 已有的受保护 main 手动补同步成功回执。
执行器按实际产出回执的 job 和 attempt 核对来源、槽位及十个镜像。没有合格回执时，
重试保留 `PREVIEW_CHILD_FAILED`。发布 Worker 仍负责核对正式回执、来源资格及实际 Registry 恢复。
`sample-browser-source` 的 writer 在 attempt 大于 1 时核对并清理原采样对象，随后报告
`PREVIEW_SOURCE_OPERATION_UNCONFIRMED`。首次执行实际采样须在新父运行中使用其选定 Prepare 的成功自动同步回执。

预览 writer 从已准入的 digest 补齐镜像，135 分钟覆盖源码 7 分钟、安装 35 分钟、登录与同步 90 分钟及 3 分钟余量。
生产发版流程先从发布队列确认已同步的版本，生产部署作业直接消费该版本的已发布镜像。

日志在每个镜像开始时记录逻辑名称和 `processing`，结束时记录 `present`、`copied` 或 `failed` 及耗时。
正式 Publish 的 `agent-runtime-host` 目标缺失时，执行器至多预读同批下一标准运行时 60 秒，核对两份原始 manifest、平台和最大共同数据层后，向 host 尝试一次 OCI 挂载。
只有 HTTP 201 表示复用成功，202 关闭本次上传并沿原复制回退；预读计入 75 分钟总预算，挂载共用额外 2 分钟上限。
预读未命中或失败会输出脱敏的 `mirror_prefetch` 状态及 source 序号，固定状态包括 `not_applicable`、`source_unreadable`、`source_timeout`、`manifest_invalid`、`platform_invalid`、`no_common_layer`、`mounted` 和 `fallback`。
达到共享复制总时限时，实际耗时的镜像保留 `MIRROR_TOTAL_TIMEOUT`，尚未开始的镜像记为
`MIRROR_NOT_STARTED`，两者均写入进度行和镜像回执。该失败状态会阻止部署。
`mirror_copy_diagnostic` 记录镜像名、来源和尝试序号、观测到的方向与阶段，以及已批准的对象摘要。
每次尝试最多输出一条复制诊断和一条回读诊断。目标拒绝上传时，上传会话无法对应到批准的对象则记为 `unknown`。
无可归因的终止证据时，方向和阶段也记为 `unknown`。`processRead` 仅表示子进程读取活动。
镜像是否复制成功以目标 manifest 的原始字节核对及正式回执为准。
预览发布仍使用对应成功作业、producer attempt 和完整十镜像回执确认同步。回执缺失或镜像结果不完整时无法确认成功。

修改复制诊断时，使用[发布镜像核定](../../deploy-runner/check-archive.sh)的 `crane` 0.22.1 运行合成 Registry 回归。
测试只访问临时回环端口。未传入 `MIRROR_TEST_CRANE` 时，依赖真实客户端的用例会跳过。

```sh
MIRROR_TEST_CRANE=/absolute/path/to/crane node --test tests/image-mirror-crane.test.mjs
```

## 核查来源读取

调查复制停止时的来源情况，由发布 Worker 在 Actions 中选择 **Check approved mirror sources**，从受保护的
main 手动填写成功 Publish images 或 Prepare preview images 的运行号、精确 attempt 和一个计划内的镜像名。
可加最多三个 SHA-256 摘要，用空格或逗号分隔。摘要必须属于已按原始字节核验的镜像 manifest 的 config 或层。
作业核对同一次 producer 的制品。`source_mode` 默认使用 `configured`，按配置顺序检查，空配置时读取 GHCR。
选择 `ghcr` 时只检查发布权威 GHCR 原地址。选择 `configured-1` 到 `configured-4` 时，按本次配置解析并去重后的顺序固定检查一项。
对照同一次作业的日志和回执核对 `sourceMode`，例如 `configured-2` 表示配置位置 2。各行的 `source` 记录本次来源列表中的顺序，
单项检查和单项复制都从 1 计数。

读取阶段总限五分钟，单次读取限一分钟。累计最多读取 256 MiB，含认证、跳转和错误响应正文。单个 manifest 或对象最多读取 64 MiB。
受控 HTTPS GET 使用既有 GHCR 只读身份。GHCR 对象允许一次既有 CDN 跳转，跳转时省略认证头。
其他来源的认证需要与来源同源的受支持 token 端点。超出认证或跳转范围时，结果记录 `auth_restricted`
或 `redirect_blocked`，完整性为 `unknown`。

Summary 和 `mirror-source-check-<attempt>` 仅记录执行与来源运行标识、已批准的镜像及摘要、来源模式、来源序号、阶段、
字节数、耗时和固定分类。`verified` 要求完整读取且 SHA-256 一致。截断、超限、期限和取消产生
`incomplete`，未读完整的响应完整性为 `unknown`。复制完成、部署和恢复继续以正常镜像同步回执为准。
核查记录的是当次来源情况。发布 Worker 依据当次回执判断原发布链可继续的步骤，同一错误码连续失败两次后保持停止。

固定版 crane 的合成 Registry 测试分别核对 OCI manifest 与 blob 的 GET 路径和供层复用。

```sh
MIRROR_TEST_CRANE=/absolute/path/to/crane node --test tests/image-mirror-source-check.test.mjs tests/image-mirror-layer-reuse.test.mjs
```

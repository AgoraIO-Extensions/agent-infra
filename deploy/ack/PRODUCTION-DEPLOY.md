# 生产部署执行器

`Deploy production` workflow 在 ACK 集群内的临时 runner（标签 `agent-infra-deploy`）上运行派单提交的执行器，
加载命令需要的 App 源模块和 Helm 部署仓库的环境配置。命令对应的模块和私有入口的两项门禁例外见
[工作流 Spec §10.3「源码传输」](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

## 运行

```bash
gh workflow run deploy-production.yml --ref main -f command=diff
gh workflow run deploy-production.yml --ref main -f command=deploy -f version=v1.2.3 -f helm_commit=<部署仓库 main 历史中的 40 位提交>
gh workflow run deploy-production.yml --ref main -f command=rollback -f revision=<Helm revision>
```

| 命令 | 计划（只读） | 写入 |
| --- | --- | --- |
| `status` | release history 与 Pod | 无 |
| `receiver-permission-check` | [接收端的生产身份拒绝核对](external-service-acceptance/README.md#生产身份拒绝核对) | 无 |
| `diff` | 下一次 deploy 的变更，若待测则显示预检状态与镜像核对结果 | 无 |
| `verify` | Worker 已加载的容量元组与 profile | 无 |
| `accept` | 业务验收冒烟 | 由已授权的主验收主体通过正式 Task API 创建并核对业务样本 |
| `deploy` | 审批检查（迁入本仓库前为 `deploy.sh prod gate`）与 diff | 审批后写入、执行 `verify` 并回读已部署 revision |
| `rollback` | 校验目标 revision 与历史单 Agent 兼容性 | 批准后复核并按需撤销旧单 Agent 授权，再执行 `helm rollback`；仅当被回滚的版本确有部署仓库提交时，部署负责人随后在部署仓库 revert 该提交 |

生产 `accept` 在确认选定 release 和已部署 revision 后，从当前受保护执行器启动
[Task 验收命令](TASK-ACCEPTANCE.md#生产命令)。所选部署目录继续提供环境、安装绑定和 OIDC 证据。
执行器转发取消信号，读取本次私有回执，按实际退出码判断并复核验收后的部署 revision。

生产 `rollback` 的 Plan 和 Apply 都使用受保护派单内的生产单 Agent 适配器。Apply 在审批后复核同一目标、
私有 kubeconfig 和本次使用的输入，再判定是否需要撤权。兼容 SQL 只经私有标准输入传递，撤权失败或结果未知
时停止且不重放。旧历史兼容、错误回执和回读规则见[回滚检查与执行](ROLLBACK-EXECUTION.md)。

`version` 留空保留生产当前版本；正式 tag 必须已发布并同步到内部 Registry。`verify` 带 `version` 时，
该 tag 的发布须正是生产已部署的发布，否则以 `DEPLOY_VERSION_INVALID` 停止。
遇到较新的 failed/pending revision，按
[工作流 Spec §10.3「部署输入」](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)
核对 Helm 历史。`deploy` 和 `diff` 仅在最新 failed revision 是已部署 manifest 的完整副本且中间 revision 均失败时可采用该副本。
遇到 pending、不可读或内容不符时由部署 owner 处置，Apply 仍须通过写前校验。
`helm_commit` 为空时取运行时读到的部署仓库 `main`。Apply 使用 Plan
记录的部署仓库提交，之后 `main` 的改动按
[Spec §10.3「部署输入」](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)处理。
哪些情况需要批准、批准后的复检和并发规则见 Spec §10.3；需要批准时，Apply 等待 `production-approval` Environment 的审批。GitHub 只保留一个排队中的
运行，更新的运行会替换它。
`deploy` 与 `diff` 的 Plan 回执用 `offlineChecks` 列出已完成的离线检查，Summary 显示为 `Offline checks` 一行；
受保护装配渲染不一致时，Apply 的补测步骤在为该项登记尝试之前以 `PREFLIGHT_PROTECTED_APP_DRIFT` 停止；
同次 Apply 先完成的其他测量的尝试留在账本，未采用的结果在重跑时重测。
Plan 与 Apply 的分工见[工作流 Spec §10.3.4](../../docs/architecture/SPEC-ai-native-development-workflow.md#1034-plan-与-apply-的分工)。

生产回执的 `deploymentRepositoryLayout` 列出固定部署仓库提交中越界的目录和可执行项。Summary 的
`Deployment repository layout` 行展示排序后的路径和数量，合规时显示 `ok`。此项只进入回执和 Summary。

生产 Plan 按命令安装以下工具。请求数按安装器对固定来源发起的下载计数，不含重试和重定向。

| 生产入口 | 安装工具 | 工具下载请求数 | 相比完整安装少下载的归档字节 |
| --- | --- | ---: | ---: |
| `status` | Helm、kubectl | 2 | 58,490,822 |
| 独立 `accept` | Helm、kubectl、gh | 3 | 43,458,850 |
| 完整安装，例如普通 `deploy` 的 Plan | Helm、kubectl、gh、helm-diff、pnpm | 5 | 0 |

字节数取自固定版本的公开归档大小。gh 为 15,031,972 字节，helm-diff 为 34,673,986 字节，
pnpm 为 8,784,864 字节。既有生产运行记录了 helm-diff 的归档大小。
[生产运行 49270560791/1](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/49270560791/job/151587461383)

两个入口仍需从 GitHub 下载并校验派单执行器、访问 Helm 和 kubectl 镜像、通过 OIDC 访问集群、
从私有 Helm 仓库读取部署配置，以及上传正式回执。独立 `accept` 还需从 GitHub 下载 gh、
获取并校验 App 源码，并访问验收所需的业务服务。必要工具的下载或校验失败会终止 Plan。

`deploy` 未指定 `resume` 时，Plan 可在部署计划开始前上传已校验的 `gh.tgz` 与 `helm-diff.tgz`。
`deploy-tool-archives-<attempt>` 保留一天，上传上限一分钟。Apply 按 Plan 给出的 ID 和摘要尝试读取，
核对 run、attempt、派单提交及两个工具各自的固定 SHA-256。读取与校验共用 30 秒预算，ZIP 下载和两份归档的读出量各限 50 MiB。
归档缺失或校验失败时，Apply 通过原有的固定摘要、重试与断点续传路径直接下载。

在下一次正式的普通发布中，查看 Plan 的 `Upload verified deploy tool archives` 和 Apply 的
`Read verified deploy tool archives`、`Install deploy tools`。安装日志中的 `hit (2 archives)` 表示省去两次 GitHub release asset
请求，`miss` 记录回退原因。分别记录归档上传、读取和工具安装耗时，再与近期普通发布的安装耗时对照。

`deploy` 首次使用集群内的预检结果库时，先将当前 Helm revision 中四个模板的验证记录和 Worker 容量配置与部署输入逐项核对。
执行器在 Apply 中将核对通过的历史证据导入 `agent-infra-deployer/production-preflight-results`。
后续 `diff`、`deploy` 与 `verify` 从该 Secret 读取并复核模板和保留镜像的测量结果。
计划报告 `required` 时，Apply 在审批后补测，随后重新检查门禁并生成完整 diff。测量失败会终止发布。
发布回执中的 `import`、`reuse` 和 `measured` 分别表示采用已有结果、复用集群结果和完成新测量。
每次完整升级还将本次验证通过的结果保存在该 Helm revision 的 values 中。回滚后，
`verify` 能恢复对应 revision 的证据，即使共享 Secret 已轮换旧快照。

旧预检切换已于 `47792421334/1` 完成。预检结果库带切换边界 `production-legacy-retirement-47792421334-1` 的记录时，
新版本的测量直接可测，不需要私有部署仓库的切换声明，`agent-infra/environments/prod/template-preflight-cutover.json`
不再读取。规则见
[工程 Spec「受保护生产预检的测量提交与恢复」](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
第 6、7 条、[ADR-0067](../../docs/adr/0067-drop-the-per-version-preflight-cutover-declaration.md) 与
[ADR-0068](../../docs/adr/0068-measure-production-templates-at-least-once.md)。

需要签收业务 AC 时，单独运行 `gh workflow run deploy-production.yml --ref main -f command=accept`。
它绑定当前已部署的版本与 Helm revision，复用该环境主验收主体仍有效的 OIDC 登录证据。
回执显示已验证的实际主体数、通过的模板数及四模板业务结论。

## 回滚前置核对

回滚使用 Helm 保存的清单。通过集群与安装目标核对后，从 Helm 历史命名空间查询最近十个 revision。
目标必须在结果中，状态须为 `deployed` 或 `superseded`，并与当前 revision 不同。当前取历史结果的
最后一条，状态须为 `deployed` 或 `failed`。历史中以字符串记录的目标 revision 保留原编号，读取当前
清单时要求当前 revision 为安全正整数。历史和两份清单都在调用方确定的 Helm 历史命名空间读取，线上
Ingress 则从工作负载命名空间读取。同址的历史配置使用工作负载命名空间。

当前 release 所属 Ingress 正在承载的生产域名，都必须出现在目标 revision 的 Ingress 清单中。
`--check` 跳过确认和预览变更标记。实际回滚时，p1 在查询历史前确认并进入变更状态，生产在域名
核对后、读取当前清单前确认。网络准入、单 Agent 和发布检查随后使用选中的 revision 和清单，执行器在
写入前复核批准绑定和现场 revision。清单按受保护日志边界处理。

## 生产独立 diff

预检的当前模板与保留模板均已就绪，且 App chart 与锁定的部署仓库声明 `1 verified-copy` 时，派单执行器运行正式
`diff`。它使用同一生产身份复查集群 UID，分址时先确认 Helm 历史含已部署 revision，再核对工作负载 namespace 和安装绑定。
正式 UID 命令非零即停止。正式渲染使用校验复制的环境、通用 chart、生成和 Worker 四层 values，按顺序执行严格 Helm lint、
template、适用的 placement 校验和镜像校验。

`helm plugin list` 非零即停止。列举成功且缺少 diff 插件时才运行 `helm upgrade --dry-run=server`。同址带
`--install`，分址指定 Helm 历史位置并传入 `workloadNamespace`。插件退出 0 或 2 时取变更摘要，其他退出码为失败。
公开回执只记录摘要、镜像检查结果和错误码，原始 Helm 输出进受保护日志。

该路径仍调用锁定的部署仓库中的 `template-placement.mjs` 和 `image-registry.mjs`。标准模板 Registry 准入由
[受保护派单命令](PRODUCTION-TEMPLATE-REGISTRY.md)对同一完整清单执行，锁定部署提交提供准入输入，已校验 App 提供清单和 YAML 解析。
清单与 kubeconfig 的本轮绑定也用于门禁、Diff、预检执行和正式写入。确认 kubeconfig 发生变化后，执行器保留本机回执和日志。

预检判定未就绪且已经选中正式契约时，派单执行器运行只读 pending gate。该分支同样复查集群 UID、分址历史和安装，
保护已由 release 服务的生产域名。它使用校验后的四层 values 生成 pending 清单，经既有镜像门禁后检查候选与 Helm 原子恢复
revision 的网络要求。最后从锁定部署仓库的 `deploy-gate.mjs` 读取当前 revision 和原门禁结果。
`networkpolicy-gate.mjs` 及专用身份与普通 scoped 读回使用的文件描述符沿用原边界。正式 UID 命令非零时在查历史前停止。
历史 chart 的独立 diff 沿用私有入口，包括相应的 pending gate。

生产 `deploy` 选中同一正式契约后，在 Plan 和 Apply 的普通只读调用点也使用上述 guard 与渲染。
已就绪的 gate 在候选与原子恢复网络检查后，从 Helm 读当前 values，调用派单提交的发布计划组件。
发布计划非空时执行只读发布 `check`，然后由既有 gate 脚本返回当前 revision 和审批输入。
pending gate 校验镜像回执，保持原发布抑制。内部 `diff` 沿用镜像回执和 Helm 插件比较。
历史契约、历史回执或 Session 恢复的渲染仍由各自原入口处理。

正式普通 Apply 使用派单执行器的单 Agent 检查、准备与发布。它复核封存的部署环境、选中发布、App chart 和本次私有渲染。
生产旧声明仍已退役。只有实际 Helm 历史中的受管绑定才会触发撤权，完整事务经私有 stdin 传给受保护命令。
命令失败时记录固定错误码，原始结果不进入日志，未知结果不重放。

普通写入与当前、留存预检共用执行器的 Registry Secret 引导。启用 Registry 镜像前缀时，审批后按工作负载
namespace 及选定 Helm 历史位置核对归属。创建结果未知时按原归属读回，不重复创建。预检测量入口仍沿用原流程。

同址首装先完成原数据库安装。随后同步运行派单提交的预热命令，使用已选 App chart 生成并核对的清单、原 release
和 Helm 历史 namespace。预热程序和撤权 SQL 都使用启动时核实的派单树。执行器目录、元数据、暂存树或工具有变化时停止。
外来缓存或读取失败也会阻止正式升级。
缓存失败或等待到期时沿用旧预热的提示语义。预热返回成功后才执行正式 Helm 升级及测试，再激活发布并完成单 Agent 发布核对。

普通 Apply 部署完成且选中正式契约时，由派单执行器运行 `verify`。先核对集群 UID，读取命令非零即停止本次复核。
通过后按原顺序核对分址历史、安装和部署清单，调用锁定部署仓库的 `template-preflight.mjs --verify-live`。
适用时由原 scoped 读回验证所选 revision 的 Worker 证明，文件描述符和受保护日志边界沿用原合同。
失败后仍记录外层 revision 读回，保留前后复核及 adoption 校验。

## Worker 网络策略预检

双准入下 Worker 镜像变化时，执行器按[工程 Spec §10.1](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)
自动核对新旧 Worker 与回滚候选的来源、调用链及模板，无需登记版本摘要。
遇到 `ACS_WORKER_SOURCE_UNPROVEN` 时按阶段排查。`publication-source` 核对发布制品、镜像 digest 和历史 revision。
`worker-mapping` 检查构建入口、导入导出与策略传参。若渲染器有变化，`renderer` 或 `renderer-output` 提示检查隔离运行能力与同一输入的模板结果。
`ACS_WORKER_NETWORK_TEMPLATE_MISMATCH` 则需比较实际配置与环境。保留失败现场，不跳过节点、放置或探针检查。

## 模板测量失败

每次需要补测的 `deploy` 为每项测量登记新的尝试；测量失败或结果不明时，重跑 `deploy` 即可重测。同一项测量
24 小时内最多尝试 10 次。Apply 补测前先回收遗留的预检 Pod，回执的 `preflightPodReclaim` 给出删除与失败的数量。规则见
[工程 Spec「受保护生产预检的测量提交与恢复」](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
与 [ADR-0068](../../docs/adr/0068-measure-production-templates-at-least-once.md)。
回合须在 120 秒内完成；超时后执行器继续等待 Runtime 终态，最多 11 分钟，并把该尝试记为失败。

| 原因 | 处理 |
| --- | --- |
| `TEMPLATE_REAL_MODEL_DEPENDENCY_UNAVAILABLE` | 模型中继或上游不可用；确认中继恢复后重跑 `deploy` |
| `TEMPLATE_REAL_MODEL_TURN_OVER_WINDOW` | 回合超过 120 秒才结束，且没有其他模型失败；重跑 `deploy` |
| `TEMPLATE_REAL_MODEL_TERMINAL_UNCONFIRMED`、`ACK_TEMPLATE_PREFLIGHT_<阶段>_RENEWAL_TIMEOUT`、`ACK_TEMPLATE_PREFLIGHT_<阶段>_ABORTED` | 没有取得 Runtime 终态，该尝试记为没有证据的失败；重跑 `deploy` |
| `DEPLOY_PREFLIGHT_ATTEMPT_LIMIT` | 该项测量 24 小时内已尝试 10 次；先查明失败原因，最早一次尝试满 24 小时后再重跑 |
| `DEPLOY_PREFLIGHT_ADOPTION_UNCONFIRMED` | 完整 diff 之后的采用没有确认，预检结果库保持原状；受保护日志为 `PREFLIGHT_ATTEMPT_CANDIDATE_EXPIRED` 时，本运行的候选在写入前已不足 60 秒有效期。重跑 `deploy` 会重新测量 |
| `DEPLOY_PREFLIGHT_STORE_INVALID` | 预检结果库或其账本不可读。受保护日志为 `PREFLIGHT_ATTEMPT_STORE_INVALID` 时，账本由更新的执行器写入，本版本不认识其格式；改用包含该格式的版本部署，回到旧版本用 `rollback` |
| `DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED` | 受保护日志为 `PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED`：预检结果库缺少切换边界记录（例如被替换或清空），停止发布并由部署负责人核查，重跑或重新批准不能解决 |

## 新版本的镜像绑定

部署仓库已提交 `agent-infra/.secrets/prod/release-config/<App source SHA>/image-bindings.json` 时，执行器照常使用该文件。
文件不存在时，`diff` 与 `deploy` 在渲染前于本次检出中生成，新 tag 不再需要为镜像绑定提交部署仓库 PR；
标准模板发布 ID 见下文「标准模板发布」。生成规则见
[工作流 Spec §10.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)「部署输入」。

生成时，回执的 `imageBindings` 记录底稿 revision（`baseRevision`）及其 App source（`baseSourceSha`）、生成文件的 SHA-256 与
API、Worker 行数，Summary 显示为 `Image bindings` 一行；使用部署仓库文件时不记录。Apply 在自己的检出中重新生成，
内容与计划不同则以 `DEPLOY_RELEASE_MOVED` 停止。Apply 把该文件同步进密钥基准，`secretBaseline.updated` 列出其路径与摘要；
`verify` 和下一次生成从基准读回该文件，专用 Secret 为可回滚的 revision 保留其基准。

| 原因 | 处理 |
| --- | --- |
| `DEPLOY_IMAGE_BINDINGS_BASE_UNAVAILABLE` | 已部署 revision 没有采用含其绑定文件的密钥基准，或专用 Secret 已不含该基准；在部署仓库提交该 tag 的绑定文件 |
| `DEPLOY_IMAGE_BINDINGS_BASE_INVALID` | 底稿不是可用的绑定文件，例如六个 `digests` 或任一行 `imageDigest` 不是 `sha256:<64 位十六进制>`；在部署仓库提交该 tag 的绑定文件 |
| `DEPLOY_VERSION_UNPUBLISHED` | 发布回执缺少镜像；重新发布该 tag |
| `DEPLOY_IMAGE_REGISTRY_MISSING`，Summary 的内部 Registry 一行列出 `missing <镜像>@<digest>` | 先将该 digest 同步到内部 Registry |

## 新版本的保留模板发布

`diff` 与 `deploy` 在渲染前于本次检出中补齐 `agent-infra/environments/prod/lane.json` 的 `images.retainedTemplateReleases`：
已部署 revision 的模板发布及其沿用的保留发布追加在部署仓库所列条目之后，并写入对应的
`agent-infra/releases/templates/<SHA>.json`。新 tag 不再需要为保留上一版本的模板发布提交部署仓库 PR；部署仓库已列出的
发布和已提交的文件照常使用。补齐规则见
[工作流 Spec §10.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)「部署输入」。

有追加时，回执的 `retainedTemplates` 记录来源 revision（`baseRevision`）、追加的 App source（`releases`）与
`.secrets/prod/release-config/<App source SHA>/retained-template-releases.json` 的 SHA-256（`sha256`），Summary 显示为
`Retained templates` 一行；没有追加时不记录。Apply 在自己的检出中重新补齐，记录与计划不同则以 `DEPLOY_RELEASE_MOVED`
停止。Apply 把该记录同步进密钥基准，`secretBaseline.updated` 列出其路径与摘要，下一版本从已部署 revision 的基准读回。
已核验的基准中没有该记录时不沿用任何发布；绑定仍需要的保留发布缺失时，部署前的标准模板 Registry 准入拒绝。

| 原因 | 处理 |
| --- | --- |
| `DEPLOY_RETAINED_TEMPLATES_INVALID` | 已部署 revision 的模板发布格式不符；或其 `deploymentRelease` 不带密钥基准元数据，不能作为补齐的底稿；或其密钥基准不可读、基准中的记录格式不符；或部署仓库已提交本次 App source 的记录文件。第一种在部署仓库提交该发布的 `releases/templates/<SHA>.json` 并列入 `lane.json`；第二种先完成一次带基准的部署，例如 `rollback` 到带基准的 revision；第三种由部署负责人核查密钥基准；第四种删除部署仓库中的该记录文件 |

## 具名 Agent 卷回收

Agent 卷回收不在本 workflow 中运行。发布负责人从受保护 `main` 派发
[`maintain-agent-volumes.yml`](../../.github/workflows/maintain-agent-volumes.yml)，规则见
[工作流 Spec §10.3.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#1035-具名-agent-卷回收维护)，命令与材料见
[Agent 卷回收操作说明](../../docs/architecture/AGENT-volume-reclamation-deployment.md#已获批生产批次)。它的 Plan 与 Apply 使用下文
「一次性配置」中的 `production` 与 `production-approval` Environment；Apply 与 `deploy`、`rollback`、`accept` 共用 `deploy-production` 队列。

## 续做已应用部署的模板发布

原正式运行在 Helm upgrade 和 smoke 成功后中断于激活时，部署负责人可按原运行续做。

```bash
gh workflow run deploy-production.yml --ref main -f command=deploy -f resume=<原运行ID>/<原attempt>
```

恢复输入只接受原运行和 attempt。Plan 使用原 GitHub 制品、原审批、受保护运行日志及原 Helm
revision 证明部署来源，回读现有服务和模板发布状态。Apply 沿相同审批条件复检，并用原发布 ID
接续仍为 prepared 的记录。回执分别记录原 Helm 与 smoke、模型测量的来源、各模板的持久状态及
最终远程 verify。模板发布仍在处理或部分完成时，回执保留实际状态，业务签收按原验收流程进行。

原生制品过期、历史被替换、当前部署或发布凭据有偏差时停止。预写核验比对实装 Pod 模板与不可变配置，
在所有就绪 API Pod 上核对挂载验证材料、同 App 算法计算的就绪引用和数据库的当前目录。
这些查询限定到原发布记录。远程 verify 仍读取运行中的 Worker 配置。生产身份缺少现有远程
验证能力时，在激活前停止。中途结果不明时保留已查到的全批状态及尚未接续项。

下文「标准模板发布」中已准备、激活未完成的运行同样按此续做。

## 标准模板发布

改变标准模板镜像的 `deploy` 在同一次运行内由执行器完成发布，不需要管理员操作，规则见
[工作流 Spec §10.3.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#1033-标准模板自动发布)。发布 ID 由版本推导，例如
`v0.1.26` 的 Codex 为 `v0-1-26-codex`，新 tag 不再为发布 ID 提交部署仓库 PR。Apply 开始写入前在运行日志列出本次发布的 ID；Helm 升级与
smoke 通过后，执行器准备每个新 ID 并激活，再执行 `verify`。

### 部署级常设发布身份

集群安装方在第一次用含本规则的版本部署之前，一次性在 `agent-infra` namespace 的现有发布授权 Secret（生产值中
`automaticTemplatePublication.secretRef` 指向的 `publications.json`）顶层增加 `deployment` 对象，保留 `schemaVersion` 与已有的
`publications` 行不变：

| 字段 | 要求 |
| --- | --- |
| `deploymentRef` | 生产安装身份，等于各模板验证回执的 `adoption.target.installationId` |
| `principalRef`、`issuer`、`keyVersion` | 新的发布服务主体与签名密钥标识，均匹配 `^[A-Za-z0-9._~:-]{1,128}$` |
| `keyBase64` | 新生成的 32–128 字节随机密钥的标准 base64，不复用任何已有行的密钥 |
| `authorizationRevision` | 本次授权的修订标识，格式同上；更换后，按原修订准备、尚未完成的发布不再被接受 |
| `expiresAt` | ISO 8601 时刻，按准备的发布需要持续的时间设定；准备后的记录沿用准备时的值，常设身份提前到期后记录也不再被接受 |
| `completedStatusReader` | `principalRef`、`issuer`、`keyVersion`、`keyBase64` 与 `expiresAt`；主体与密钥都不同于上面的发布主体 |
| `revokedPublicationIds` | 可选的 ID 列表，列出的发布不再被接受 |

材料只经集群安装方的受保护渠道写入，不进入 GitHub、部署仓库、日志或回执。写入后，以 `SECRET_NAME`、`SECRET_KEY` 取 `secretRef` 的
`name` 与 `key`，用当前 kubeconfig 在管道中核对结构，只输出结论：

```bash
kubectl -n agent-infra get secret "$SECRET_NAME" -o jsonpath="{.data.${SECRET_KEY//./\\.}}" \
  | base64 -d | node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")).deployment ?? {};
    const ref = (v) => typeof v === "string" && /^[A-Za-z0-9._~:-]{1,128}$/.test(v);
    const key = (v) => typeof v === "string" && Buffer.from(v, "base64").length >= 32 && Buffer.from(v, "base64").length <= 128;
    const r = d.completedStatusReader ?? {};
    const ok = ["deploymentRef", "principalRef", "issuer", "keyVersion", "authorizationRevision"].every((k) => ref(d[k])) &&
      key(d.keyBase64) && Date.parse(d.expiresAt) > Date.now() && ["principalRef", "issuer", "keyVersion"].every((k) => ref(r[k])) &&
      key(r.keyBase64) && Date.parse(r.expiresAt) > Date.now() && r.principalRef !== d.principalRef && r.keyBase64 !== d.keyBase64 &&
      (d.revokedPublicationIds === undefined || Array.isArray(d.revokedPublicationIds));
    console.log(ok ? "deployment publication identity: ok" : "deployment publication identity: invalid");'
```

也可以从受保护 `main` 派发 `production-ops.yml` 由生产 OIDC 身份完成同一供给：

```bash
gh workflow run production-ops.yml --ref main -f task=publication-identity
```

它读取现有授权 Secret，取全部已有行共同的 `deploymentRef`，在内存中生成两组新密钥，按原 `resourceVersion` 条件写回并回读，
只输出 `ok` 与到期时间；已有有效的 `deployment` 时不改动。

`task=read-log` 和 `task=diagnose` 使用派发者提供的 RSA 公钥（`recipient` 输入为 SPKI DER 的 base64）封装密文，
私钥只在派发者本机使用。

- `read-log` 将指定部署日志加密后作为 `production-ops-<attempt>` 制品交付，保留 1 天。
  从本次运行下载后，对其中唯一的 `<日志名>.sealed.b64` 文件做 base64 解码，再解密封装。
  公开日志不输出密文分片。日志为空或上传未返回有效制品 ID 和大小时任务失败。
- `diagnose` 将生产 namespace 的 Helm revision 状态、工作负载就绪、Warning 事件与未就绪 Pod 日志
  加密后以 `SEALED` 行写入运行日志。

### 停止发布

生产没有按 ID 的撤销入口。要停止某个发布，集群安装方把它的 ID 加入 `deployment.revokedPublicationIds`，或移除 `deployment` 对象；API
随即拒绝相应发布的请求。修复以新版本前进发布，跨模板镜像的 `rollback` 仍被拒绝。

| 原因 | 处理 |
| --- | --- |
| `PRODUCTION_PUBLICATION_AUTHORITY_UNAVAILABLE` | Helm 未写入：没有与本次目录一致、未过期的常设发布身份，该 ID 已撤销，或该 ID 只有逐 ID 绑定却没有已准备的记录；按上文供给或续期后重跑同一 `version`，已采用的测量复用 |
| `PRODUCTION_PUBLICATION_PREPARE_UNCONFIRMED` | Helm 已升级，5 分钟内（请求耗时计入）没有确认准备，存量 Agent 仍在原镜像；查明 API 状态后重跑同一 `version`，执行器按原 ID 继续准备与激活 |
| `DEPLOY_PUBLICATION_IDS_INVALID` | 部署仓库 values 中的发布设置不可读，或无法从发布回执的版本选择发布 ID；核对 `values-prod.yaml` 与 `values-generic-chart-prod.yaml`，或改用正式 tag |
| 激活时 `PRODUCTION_PUBLICATION_CHANNEL_UNAVAILABLE` | API 拒绝激活：授权过期、ID 已撤销，或绑定在准备后改变；核对后按上节续做，绑定已改变时同一版本不能换 ID，须发布新 tag |

## 历史撤销回执 bundle

Connection 发布负责人按[历史回执合同](../../docs/architecture/SPEC-connection-historical-revocation-receipt.md#3-受控交付与-platform-归档)
交付原始签名文件。现有部署材料的维护方经获准入口更新
`agent-infra-deployer/production-deployer` 的
`data.connection-historical-revocation-receipt-bundle-v1`。待生产受保护的 runner 实际采用专用读取和
旧凭据投影后再填入该字段。Secret GET 的 Kubernetes 授权粒度仍是整个对象，执行器只处理每次命令
投影出的固定字段。保留其他数据字段，正文及 Base64 编码仅留在受控路径。

该字段是标准 Base64 编码的 UTF-8 JSON，无 BOM，解码后最多 256 KiB。JSON 外层只包含整数
`schemaVersion: 1` 与 `files`。后者按完整 `chr-<小写 UUIDv4>.jws` 文件名映射到
不带空白或换行的原始 compact JWS 字符串。拒绝重复键、其他字段、二进制输入或空 bundle。
包的文件和总量限制、摘要计算与 API 初始化使用同一校验。部署配置只保存批准的 ConfigMap
引用和 `contentDigest`。

沿正常生产 `deploy` 执行。Plan 核对引用、摘要和现有资源，保留独立受保护审计日志。
Plan 绑定目标 namespace UID、引用、批准摘要和首次交付所用字段的字节指纹。Apply 用同一
受保护配置和已绑定的身份在准备写入前重验。普通依赖与必需键从部署入口的完整 Helm 清单检查，
包含发布入口 TLS 与投影卷。测量已齐时，Plan 和 Apply 都直接检查正式清单。若 Plan 回执
显示 `preflight: required`，Apply 按[工作流 Spec §10.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)
同步基准并补测，再执行正式 diff 并复核完整依赖。正式依赖失败时，原准备与审计记录保留，
预检结果 Secret 和历史回执 ConfigMap 均未写入，正式 rollout 未开始。清单只在执行器的临时
私有目录中读取，外部普通依赖只投影资源身份和键名。
若已存在同名、不可变且摘要完全相同的 ConfigMap，直接复用，无需重交旧字节。
首次交付只创建这一具名不可变对象并立即读回。更新以新的对象名称和摘要发布。保留旧对象及
仍适用的引用，旧 revision 可沿正式 rollback 复用原包。

部署负责人按实际配置的 direct OIDC 或专用 ServiceAccount 核对有效权限。已有包需目标
ConfigMap 的具名 `get`，首次交付还需在生产 workload namespace 创建 ConfigMap 的权限。
权限不足时由获准维护方经原评审路径处置。应用进程的 API 权限保持原约束。

交付只提供回执文件。Platform API 需另有批准的来源、环境、audience、公钥 allowlist 和
批准修订，方可经现有管理员入口离线验签并归档。

使用合成数据验证生产入口和容器时，先构建当前工作树，然后用已核对的本地 API 镜像 ID 运行
聚焦测试。测试会逐字节核对镜像里的初始化与 reader 产物，使用声明的 Docker context 和临时卷。

```bash
pnpm build
HISTORY_RECEIPT_TEST_IMAGE='sha256:<已核对的 API 镜像 ID>' \
HISTORY_RECEIPT_TEST_DOCKER_CONTEXT='<本地 Docker context>' \
node --test --test-name-pattern='exact API image reads the signed bytes' tests/production-deploy.test.mjs
```

## 正式普通生产部署

已选中 `1 verified-copy` 的普通生产 Apply 使用派单提交的编排。写入步骤沿用 Plan 固定的部署仓库、
已校验的 App chart、四层 values 和缺项清单。再次核对集群、安装、现役生产域名、镜像、diff 和容量，
检查升级与原子恢复的网络门禁，完成单 Agent 和发布预检后，再按本次批准文件复查 revision 和审批理由。

写入按顺序准备单 Agent 绑定并核对或首装拉取 Secret。同址且首次安装时先用 `bootstrap.databaseOnly`
启动数据库。分址时使用 Helm 历史命名空间和显式工作负载命名空间。预热后按原限时执行带 Hooks 的原子升级
和 `helm test`，回读已部署的 Helm values 后复核并激活发布，随后完成单 Agent 发布和外层 Verify。
写入结果未知时沿失败路径读取 revision，保持审批绑定供后续核对。

本路径仍调用固定部署仓库中的放置、镜像、容量匹配、网络及批准复查脚本。标准模板 Registry 准入、单 Agent、预热与 Registry Secret
引导由派单提交执行。容量匹配继续使用已校验的 App 源。发布计划、发布传输和普通 Verify
继续使用受保护入口。历史绑定、恢复、基准确认和其他命令沿各自的既有路径执行。

## 普通部署只读核对

此能力采用[工程 Spec §10.4.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1043-普通生产部署只读核对)。
生产环境在原发布 TLS 通道启用 `ordinaryProductionReadback.enabled`，并以当前安装的 namespace UID 设置
`ordinaryProductionReadback.namespaceUid`。执行器核对 Helm manifest 与实际 Worker Deployment 的
`agent-infra.agora.io/ordinary-readback-installation` 注解。Worker 通过现有具名 Deployment 读取为实际进程记录
revision，API 在真实取证时查询同一安装的完整 Worker 集合。注解属于 Deployment 元数据，单独变化无需滚动 Worker 或 API。
Helm 回滚时，执行器用归档 revision 核对同一份 manifest 和 values。Worker 证据对应内容 revision，Verify 回执记录实际已部署的 revision。
执行器通过现有发布 Service 的 4443 端口取证。版本化 Content-Type 选择普通核对用途，原代理配置无需改动。
环境声明以 `ordinaryProductionReadback.directoryTokenSecretName` 引用具名 Secret，现有部署凭据管理负责提供
`directory-token`。这一凭据仅挂载到 API 和 Directory 进程。目录快照凭据只用于原快照入口。

派单执行器在当前 GitHub Actions job 登记本次核对的范围摘要。Plan 登记本次运行选定的 App 源与 tag，Apply 读回已成功 Plan 的
选择，并按实际送审的 render 逐次登记。API 独立读回原生运行、作业和登记工件，核对安装、revision、候选或 Worker 集合。
工件只保存摘要，原始渲染材料保留在受保护执行器。
派单执行器通过匿名只读 fd 3 将本 job 的登记凭据交给私有入口。私有 gate 只把该描述符交给受信公共 helper。
独立 Verify 由派单执行器先读集群 UID，命令失败即停止。通过后核对固定环境、namespace 和 Helm 历史位置，再调用既有
`template-preflight.mjs --verify-live`。容量规划沿用已校验的 App 源。专用身份的 Worker
核对仍由公共 helper 完成，只有该 helper 接收 fd 3。正式普通部署后的 Verify 使用同一保护边界。
公共 helper 将工件 SDK 放在独立进程，向调用方输出单一 JSON，失败时写入固定的错误类别。

私有环境声明在适用的普通调用链已配对后设置 `lane.json` 中的 `ordinaryProductionReadback: 1`。
配对沿下列接口转交原命令的受保护输入。

- 普通 `deploy-gate.mjs` 在 `AGENT_INFRA_ORDINARY_READBACK_ENTRY` 存在时调用
  `node "$AGENT_INFRA_ORDINARY_READBACK_ENTRY" gate <absolute-render> <current-revision>`。
  使用返回的 `platformMigrationTime`、`directoryMigrationTime` 和 `activeExecutions` 走原 journal 比较、
  滚动和审批逻辑。单项 `null` 沿原不可读语义。成功使用该投影时在 gate JSON 写入 `ordinaryReadback: 1`。
  计算工作负载滚动时忽略 Worker Deployment 元数据上的只读核对注解，其余发布比较照常。
  正式 gate、preflight 写前和 deploy 写前的调用都使用同一读取。专用身份的现有安装缺少入口或调用失败直接退出。
  全新安装只在已确认 release 和数据库都未初始化时沿原 bootstrap 条件继续。
- 独立 Verify 和普通部署后的运行核验使用派单执行器的 `template-preflight-verify.ts --verify-live`。
  它读取本次选定的部署根及私有渲染。设置 `AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY` 时，它核对当前测量目标与
  profile 并生成普通回读输入，再调用
  `node "$AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY" verify <absolute-deployed-manifest> <revision> <absolute-expected-capacity>`。
  预期容量文件只包含 `policy` 和 `profiles`。其中 `policy` 使用原容量 tuple、namespace、ingress
  和选定 Session 放置，`profiles` 使用预检采用的完整集合。临时文件限本运行私有目录。公开执行器自行检查具名 Worker、
  实际运行镜像、挂载和进程证据，写入仅含 revision 和就绪副本数的 Verify 回执。调用失败即 Verify 失败。
- 普通部署写前使用同一派单执行器的 `--verify-capacity-mount` 核对正式渲染、归档及已采用尝试。
  挂载拒绝在后续审批和写入前停止。只读核验按需使用派单根冻结锁安装依赖，复用本次已完成的根依赖准备。
- Plan、Apply、Diff、Verify 及发布恢复的缓存查询使用本次受保护派单的 `template-preflight-cache-status.ts`。
  查询沿用同一配置、已有结果和容量判定，强制选项只投影本次待测项。发布恢复继续只读原部署的已采用结果。
- 使用已选 App 渲染协议时，Apply 在原有网络检查、审批和引导之后，调用派单的 `production-template-preflight.ts`
  完成普通与留存实测。两类实测复用本次已核对的部署根、私有清单、目标和测量授权。历史回执、基准确认和 SDK
  过渡可同时使用这条路径。旧渲染协议仍通过 `deploy.sh prod preflight` 和 `deploy.sh prod preflight-retained`
  兼容测量，部署仓库继续提供环境和既有读取接口。

首次安装此能力沿原身份和部署流程。已验证具名 revision 后，由专用身份采用流程处理切换。

安装工作负载准入和缓存准入时，公共安装入口使用同一正式 chart 与渲染输入。启用普通核对的候选需要保留既定发布
Service 的 443、4443、TLS 引用和发布应用身份，Directory 材料由受保护配置提供。工作负载安装器使用 Helm 的 dry-run 核对下一个
revision 的来源和安装，固定 Worker Deployment 的顶层普通核对注解只接受活动、候选及正式回滚窗口内的已核对内容值。
回滚窗口按最近十条历史计算，包含失败记录。窗口内的回滚记录可以引用更早的内容 revision。数据库引导归档提供初始 PostgreSQL
及已启用的对象存储，Worker 来自随后的完整 revision。归档对象省略 namespace 时沿已核对的 Helm release namespace 解析。
安装前再次确认选定输入、namespace 和保留 Helm 历史。发现漂移时使用当前正式输入重新准备。

### 生产网络挂载核对的部署仓库配对

受保护执行器沿[工程合同](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#1043-普通生产部署只读核对)
在网络门禁需要实装证明时使用独立的固定只读用途。部署仓库的生产专用身份路径须将原网络门禁的主清单和配对清单交给
派单提交的公共网络门禁。普通升级以候选清单为主，设置 `ACK_NETWORK_MOUNTS_DIRECTION=upgrade`。原子恢复方向调换主清单
和配对清单，设置 `atomic-recovery`。显式回滚以派单目标库存清单为主、历史当前清单为配对，设置 `rollback`。
继续使用 `ACK_RENDERED_MANIFEST_FILE` 和 `ACK_ATOMIC_PEER_MANIFEST_FILE`。执行器自行回读 Helm 并核对两者，以实际运行的
安装绑定 TLS。

专用身份的包装器沿既有制品通道只向受保护验证进程继承文件描述符 3。具名公开验证器负责消费注册和 TLS 证明。
具名子流程不能把描述符转交候选配置、渲染器或应用提供的代码。是否需要证明由公共门禁核对目标、现场仍可写路径及原子恢复目标
后决定。包装器不能提前依据清单中的 ECI 声明跳过，也不能走旧 App 或旧执行器的核对入口。缺少配对、安装能力或当前实装证明时，
专用身份返回 `ACS_WORKER_MOUNT_UNPROVEN`。执行器逐个对照 Worker 的 Helm 库存清单和已发布镜像，并在
Apply 对照 Plan 记录的成员和进程代次。后续采用走原受保护发布流程。

## 读取结果

Summary 和 Artifact `deploy-plan-receipt-*`、`deploy-apply-receipt-*` 记录发布 tag、提交、revision、计数和结论。
回执的 `executor` 记录派单提交 `dispatchSha`；执行器总是派单提交，所以 `sha` 与它相同，`relation` 为 `dispatch`。
`deploy`、`diff`、`verify`、`accept` 另以 `appModules` 列出本次实际从 App 源提交 `sourceSha` 加载的模块，Summary 显示为
`App source modules` 一行：`accept` 只有 `deploy/ack/chart`；`deploy`、`diff`、`verify` 安装 App 源依赖并导入成功后，再加上
`deploy/ack/template-model-preflight.mjs` 与 `deploy/ack/template-validation.mjs`。
Apply 只运行 Plan 输出 `executor_sha` 记录的执行器提交，不一致时以 `DEPLOY_EXECUTOR_CHANGED` 拒绝。
`diff` 与 `deploy` 还记录部署入口在比较或写入前的内部 Registry 核对：每个渲染 digest 的镜像名（不含
Registry 主机）、digest 与状态；任一 digest 缺失时该步骤失败，不写集群。`deploy` 与 `status` 记录本 lane
ImageCache 按状态的库存计数。生产 `deploy` 在 Helm 升级前有限预热，选组、轮询预算和停止条件见
[工作流 Spec §10.3](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

ImageCache Ready 记录缓存对象的就绪状态。Pod 实际命中按同一 Pod UID、精确镜像 digest 和启动事件核对，缺少证据时记为未知。
业务就绪按现有 `verify` 与 `accept` 回执判断。严格缓存准入、来源与 digest 校验及非严格模式规则见
[工作流 Spec §10.1](../../docs/architecture/SPEC-ai-native-development-workflow.md#101-ack-镜像缓存部署)。

Apply 回执的 `secretBaseline.updated` 与 `removed` 记录相对 `.secrets/prod/` 的路径和 SHA-256。
执行器生成镜像绑定时，回执另有 `imageBindings`，见[新版本的镜像绑定](#新版本的镜像绑定)；补齐保留模板发布时另有
`retainedTemplates`，见[新版本的保留模板发布](#新版本的保留模板发布)。
首次同步记录所有基准文件，后续仅列变化。写入响应丢失时，执行器一次读回核对本次更新。
回读确认后保留变化摘要。若仍无法确认，回执标记 `writeOutcome: unknown`，路径与摘要表示尝试写入的变更。
采用基准的 Helm revision 记录整套文件的 SHA-256。单独运行 `verify` 时，执行器从专用 Secret
还原该 revision 的基准及模板目录布局，并从该 revision 记录的私有仓库提交恢复环境配置。专用 Secret 在更新前，按摘要保留最近十个 revision 中仍可回滚的
基准。gzip 合计超过 Secret 容量时，对历史基准尝试 Brotli 压缩，保留同一份历史及摘要。
两种历史编码均可读取。压缩后仍超限时该次同步失败，原有副本仍可读取。
集群副本缺失或摘要不符时验证停止。接入基准前的 revision 沿用原有的实装容量核对。
`readbackVerified` 表示已成功读回并核对全部基准字节。运维机可在对应部署仓库提交上，用运维 kubeconfig
把集群副本与本地文件逐字节核对。下面的命令兼容新旧存储格式，在内容一致时返回 0。

```bash
set +x
set -o pipefail
file=material/installation.json
kubectl -n agent-infra-deployer get secret production-secret-baseline -o json |
  node -e '
    try {
      const { data } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const compressed = Object.hasOwn(data, "files.gz");
      if (compressed === Object.hasOwn(data, "files.json")) throw new Error();
      const packed = Buffer.from(data[compressed ? "files.gz" : "files.json"], "base64");
      const json = compressed
        ? require("node:zlib").gunzipSync(packed, { maxOutputLength: 12 * 1024 * 1024 })
        : packed;
      const file = JSON.parse(json)[process.argv[1]];
      if (typeof file !== "string") throw new Error();
      process.stdout.write(Buffer.from(file, "base64"));
    } catch {
      process.exitCode = 1;
    }
  ' "$file" | cmp -s - "agent-infra/.secrets/prod/$file"
```

### 生产失败阶段码

生产 `deploy` 的 Plan 与 Apply 和独立 `accept` 在失败步骤中记录 `stageCode`。Summary 与 run 日志在原 `error codes` 后显示
独立的 `stage code`。按下表找到失败边界，再用同一 run 和 attempt 的受保护日志核对具体原因。

| 阶段码 | 核对项 |
| --- | --- |
| `DEPLOY_STAGE_INPUT` | 派发输入 |
| `DEPLOY_STAGE_EXECUTOR` | 执行器源码、验证器依赖与 Plan 绑定 |
| `DEPLOY_STAGE_CONNECTION` | 执行身份与部署凭据 |
| `DEPLOY_STAGE_REPOSITORY` | 私有环境仓库提交、lane 配置与回读合同 |
| `DEPLOY_STAGE_RELEASE` | Helm 历史、版本、发布回执与镜像绑定 |
| `DEPLOY_STAGE_APP_SOURCE` | App 源码与依赖 |
| `DEPLOY_STAGE_RENDER_INPUTS` | 渲染覆盖与模板发布 ID |
| `DEPLOY_STAGE_RENDER` | `preflight-manifest` 调用与渲染结果 |
| `DEPLOY_STAGE_IMAGE_CACHE` | ImageCache 选择与 Apply 写前复核 |
| `DEPLOY_STAGE_PREFLIGHT_RESULTS` | 预检存储、受保护派单的缓存状态与现有证据 |
| `DEPLOY_STAGE_MEASUREMENT` | 测量账本、工具与测量准备 |
| `DEPLOY_STAGE_TEMPLATE_PREFLIGHT` | `deploy.sh preflight` |
| `DEPLOY_STAGE_RETAINED_PREFLIGHT` | `deploy.sh preflight-retained` |
| `DEPLOY_STAGE_RECOVERY_EVIDENCE` | 历史撤销回执与 Session 恢复证据 |
| `DEPLOY_STAGE_GATE` | `deploy.sh gate`、Registry 核对与门禁回读 |
| `DEPLOY_STAGE_DIFF` | Helm diff 准备、`deploy.sh diff`、Registry 核对与 diff 回读 |
| `DEPLOY_STAGE_APPROVAL` | Plan 输出或 Apply 写前批准与来源复核 |
| `DEPLOY_STAGE_BASELINE` | Secret 基准同步与验证 |
| `DEPLOY_STAGE_RESULT_PUBLISH` | 预检结果或历史回执写入 |
| `DEPLOY_STAGE_UPGRADE` | 正式部署或兼容部署入口、Registry 核对与 rollout 输出 |
| `DEPLOY_STAGE_VERIFY` | `deploy.sh verify` 或实装核对 |
| `DEPLOY_STAGE_REVISION` | 最终部署 revision 和版本回读 |
| `DEPLOY_STAGE_PUBLICATION_RESUME` | 模板发布续做的原回执及恢复进度 |
| `ACCEPT_STAGE_INPUT` | 授权材料与回执绑定输入 |
| `ACCEPT_STAGE_RELEASE` | 当前实装版本与验收前后 revision |
| `ACCEPT_STAGE_COMMAND` | 受保护的生产 Task 验收进程退出 |
| `ACCEPT_STAGE_RECEIPT` | 缺失、不可读、不匹配或总体结论不通过的业务回执 |
| `ACCEPT_STAGE_NO_TEMPLATE_RESULTS` | 本次回执缺少四个标准模板的任何结论 |
| `ACCEPT_STAGE_NO_SUBJECTS` | 有模板结论但已核验的业务主体数为零 |
| `ACCEPT_STAGE_TEMPLATE_FAILED` | 已核验业务主体，但至少一个模板缺少通过证据 |
| `DEPLOY_STAGE_LOG_STORAGE` | 专用日志 Secret 保存或权限 |

验收结果按无模板结论、无已核验主体、模板失败的顺序分类。若同一回执同时缺少模板结论和主体，
公开步骤记录 `ACCEPT_STAGE_NO_TEMPLATE_RESULTS`。请按同一次运行的受保护回执确定原 Task 受理状态，再决定如何接续。

部署入口的原始输出保存在集群内，用运维 kubeconfig 读取：

```bash
kubectl -n <回执中的命名空间> get secret deploy-log-<run id>-<attempt>-<plan|apply> \
  -o jsonpath='{.data.output\.log\.gz}' | base64 -d | gunzip
```

执行器通常保留 30 份输出，优先保留本次回执的日志。只有既有独占 `deploy-production` 队列执行裁剪；
独立读运行保存本次日志并留待独占队列清理。
部署日志专用命名空间为 `agent-infra-deploy-logs`，旧回执使用 `agent-infra-deployer`。过渡期两个位置共用
保留数量。专用命名空间已创建但日志安装未就绪时，执行与原运行重查暂停。
执行器未确认本次专用日志保存成功时，回执标记失败。已完成的业务步骤请按原 run 和 attempt 核对。
部署负责人恢复日志安装后，可按原 run 和 attempt 重查保留的输出。

## 一次性配置

- GitHub Environment `production`：部署分支只允许 `main`，不设审批人；Environment variable
  `KUBERNETES_OIDC_AUDIENCE` 为 API Server 信任的 OIDC client ID。集群安装专用 RBAC 后，将该
  Environment 的 `PRODUCTION_DEPLOY_IDENTITY` 设为 `service-account`。计划与应用均使用
  `agent-infra-deployer/production-deployer`。首次切换前留空沿用原 OIDC 身份；其他值会在访问集群前报错。
  计划绑定本次身份。应用阶段发现变量已改变时，须重新运行计划。
  用具名 release 验证部署、回滚权限及拒绝回执，并撤销旧绑定后才完成收窄。
- GitHub Environment `production-approval`：部署分支只允许 `main`。开发阶段将 required reviewers 留空，正式发版前配置部署负责人。
- 收窄部署身份时，由安装方在执行器 namespace 预建空的 Opaque Secret
  `production-secret-baseline`，清单省略 `data` 与 `stringData`。执行器对该名称只需 `get` 和 `patch`。
- 集群侧的 runner controller、两组 runner scale set、runner namespace 的 NetworkPolicy、OIDC 身份的
  RBAC 与部署 Secret 在 runner 安装逻辑迁入本仓库之前，由 Helm 部署仓库的 `agent-infra/runners/` 安装，说明见该目录的 README。

启动校验、模块来源和随新派单生效的范围见
[工作流 Spec §10.3「源码传输」](../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

## 复制已有 Helm 历史

在独立历史命名空间运行 Helm 之前，先由运维负责人准备专用命名空间并核对其 Secret 读取权限。
release 记录含当时的 values、Secret 和 Hook 清单。复制范围是该 release 的全部保留 revision。
在同一发布窗口暂停对该 release 的写入，使用批准的运维 kubeconfig 生成计划。

```bash
history_args=(--kubeconfig "$AGENT_INFRA_KUBECONFIG" --release "$RELEASE"
  --workload-namespace "$WORKLOAD_NAMESPACE" --history-namespace "$HISTORY_NAMESPACE")
node deploy/ack/copy-helm-history.ts "${history_args[@]}"
node deploy/ack/copy-helm-history.ts "${history_args[@]}" --apply "$PLAN_SHA256"
```

生产 Session 准入由平台接管时，将 `--platform-session-placement` 加入上述
`history_args`，并在后续归属命令中沿用。私有生产配置使用
`sessionRuntimeScheduling.enabled=true` 与 `manageAdmissionPolicy=false`。
运维维护 `agent-infra-session-eci` 的变更准入策略和同名 Binding，以及
`agent-infra-session-network-compute` 的验证准入策略和同名 Binding。

工具逐版核对两对声明。旧 revision 可以完整缺少验证准入对。工具使用服务器 dry-run
比较默认化后的实际规格和当前归属，把对象 UID 与规格绑定到计划摘要，再从目标历史副本省略由平台维护的对象。
保留历史跨过 ECI-only 到 ECI/ACS 的准入演进时，将 `--allow-eci-to-acs-placement` 加入同一组参数。
工具以唯一已部署归档核对现场四个对象。旧 `agent-infra-session-network-compute` 只允许该验证表达式的算力集合为 ECI，
其余规格仍须一致。复制、核验、归属与恢复均使用同一组参数。
原存储保留完整清单，平台沿用现场对象及原 Helm 归属注解，支持在新存储产生 revision 前放弃切换。
运维在生产窗口用具名只读权限复核两对规格，并用受控 Session 的 server-side dry-run 核对调度。
后续回滚使用专用存储中的 revision，平台继续维护两对准入。原存储记录可供核查和切换前恢复。

第一条只读，输出 revision、状态、待复制数及 `planSha256`。审核后将该摘要填入第二条。
工具保留源记录，为缺少显式命名空间的旧清单和 Hook 补上业务命名空间，保留已有的跨命名空间引用，
并按 API discovery 区分集群资源。每条记录先创建空占位，复核目标命名空间 UID，再按占位的 UID 和 resourceVersion 写入并逐字节回读。

复制中断后，以原参数重新运行第一条。计划摘要一致时，用原摘要继续，已核对的记录会跳过。
内容冲突、运行中的 revision 或计划变化均须查明后再继续。工具只写目标历史 Secret。
原存储在正式切换前仍是权威来源。

### 刷新尚未采用的暂存副本

源历史推进后，部署负责人在原发布窗口确认私有配置仍使用业务命名空间中的 Helm 历史，并暂停该 release 的写入。
使用原冻结复制批准的摘要及当时独立保存的脱敏回执。回执包含两侧 namespace UID、原源每条 revision 的状态、
UID、resourceVersion 和 `.data.release` 字符串 SHA-256。接管平台准入时，还包含四个原准入对象的名称、
UID、resourceVersion 和规范化规格摘要。工具以原回执及候选副本字节重算旧批准摘要，并用仍保留的原源记录 UID
确认同一安装。证据不足或已开始改签时停止。

```bash
node deploy/ack/copy-helm-history.ts "${history_args[@]}" \
  --refresh-from "$ORIGINAL_PLAN_SHA256" --refresh-proof "$ORIGINAL_COPY_RECEIPT" \
  --refresh-plan "$REFRESH_PLAN"
```

回读计划中的每条 revision 与两侧摘要。`retire` 记录已经离开权威保留集，需要按现行不可逆操作授权，
先按计划 UID、resourceVersion 和摘要核对并保护原记录，再由运维从暂存位置单独退役。
工具在这些记录仍存在时暂停所有刷新写入。刷新仅允许在同一受保护的窗口使用已复核的计划和摘要。

```bash
node deploy/ack/copy-helm-history.ts "${history_args[@]}" \
  --refresh-plan "$REFRESH_PLAN" --apply "$REFRESH_PLAN_SHA256"
node deploy/ack/copy-helm-history.ts "${history_args[@]}"
```

响应中断时保留原计划并重复 apply。空占位后，工具再核对源、目标和归属才填充记录。
工具逐字节回读已写记录，遇到 UID、resourceVersion、
历史、平台准入或归属漂移时停止。源记录仍可用作正式切换前的权威历史。专用存储开始采用后，
使用正式发布入口的恢复路径，暂停刷新操作。

### 接续对象归属

复制或刷新完成后，在同一暂停写入的窗口准备实际对象的 Helm 归属。部署负责人使用上述运维
kubeconfig 和同一 release 参数，在受保护的本地目录保存原始计划。计划文件只包含
对象定位、UID、原 Helm 归属与历史摘要。命令会核对全部保留 revision 的复制结果，
通过 API discovery 区分集群和业务对象。仅当前仍由该 release 管理的存量对象会进入计划。
旧 revision 中已消失的对象和未由 Helm 标注归属的临时 Hook 无须改签。

```bash
node deploy/ack/helm-object-ownership.ts "${history_args[@]}" --plan "$OWNERSHIP_PLAN"
node deploy/ack/helm-object-ownership.ts "${history_args[@]}" --plan "$OWNERSHIP_PLAN" --apply "$OWNERSHIP_SHA256"
```

第一条输出的 `planSha256` 用于第二条。每次改签会核对原对象 UID、resourceVersion
和当前归属，只更新 `meta.helm.sh/release-namespace`。中断后继续使用原文件和摘要，
已改签的对象会跳过。若在发布前放弃切换，用相同文件恢复原归属，可重复执行：

```bash
node deploy/ack/helm-object-ownership.ts "${history_args[@]}" --plan "$OWNERSHIP_PLAN" --restore "$OWNERSHIP_SHA256"
```

源或目标历史已经变化、对象被替换或现有归属不符时，工具会停下并保留现场。
确认工作负载目标和执行器权限后，在同一窗口切换部署配置。产生新 revision
以后的发布回滚使用正式部署入口和已选历史位置。

# 开发 Harness

开发 worktree 的 source 必须是本次运行前刚刚回读的 `origin/main` exact commit。仓库内的
`dev-preflight` 是开发 source provenance 和验证计划的唯一入口；通用 skill 只能作为说明，不能
覆盖本仓库的门禁。

## 创建 worktree

```bash
node scripts/dev-preflight.mjs worktree /absolute/path/to/worktree fix/3472-example
```

命令会按顺序 fetch `origin/main`、捕获 immutable SHA、从该 SHA 创建 branch/worktree，并回读
worktree `HEAD`。任一步失败都不能进入实现阶段。命令输出的 JSON 是本次开发的 provenance
receipt，应和 Issue、branch、PR 一起保存；它不包含凭证或工作区正文。

原生 worktree 工具创建后，必须立即执行：

```bash
node scripts/dev-preflight.mjs verify /absolute/path/to/worktree <source-sha>
```

没有这个回读结果，不能声称 worktree 基于最新 main。

## 验证计划

```bash
node scripts/dev-preflight.mjs plan
```

按 receipt 的 `required` 执行检查，记录 `sourceSha` 和 `skipped` 中每项的 reason。
跳过的项目不能作为通过证据。`impact` 是[共享判定入口](../../scripts/validation-scope.mjs)给出的本地影响范围，
`fullReason` 说明采用完整本地计划的原因，`gates` 列出 PR 仍需满足的门禁和评审要求。
CI 的全量验证范围见[工作流 §2.1](../architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)。

- 只改[受检文档](../../scripts/markdown-files.mjs)时，本地仅要求空白检查、Markdown lint 和链接检查，`skipped` 为空。
  随运行时镜像安装的 Skill 文件还须验证镜像。
- 只改能确定独立的工程检查及其测试时，执行 `pnpm check` 和 receipt 列出的 `node --test` 命令。
  [判定模块](../../scripts/validation-impact.mjs)检查脚本依赖，并沿引用关系收集受影响的测试。无法确定依赖或找不到测试时跑全量。
  `pnpm test:meta` 由 CI 运行，本地列入 `skipped`。

receipt 要求 Markdown 检查时，在仓库根目录执行下列命令。新 worktree 或锁文件变化后，先运行
`pnpm install --frozen-lockfile` 安装链接检查所需的解析依赖。

```bash
git diff --check
npx --yes markdownlint-cli2@0.23.2
npx --yes --package=markdown-link-check@3.15.0 -c \
  "node .github/scripts/check-markdown-links.mjs \"\$(command -v markdown-link-check)\""
```

预检和两项 Markdown 检查共用上述路径规则。链接检查验证本地目标。
其余检查按 receipt 使用仓库的 `pnpm` 脚本和 [CI 的工作流检查命令](../../.github/workflows/ci.yml)。

`pnpm docker:build` 用于本地排查镜像问题。纯文档 receipt 省略该命令，其他 receipt 把它列为跳过项。
CI heavy validation 在当前 PR head 构建全部部署镜像，PR Gate 通过 CI 汇总结果核对。

本机 Node 主版本与 `.node-version` 不一致时，receipt 多一个 `node` 字段（期望与实际版本、切换方式），stderr 同时提示。
CI 用 `.node-version` 的版本；带 `node` 字段时的本机检查结果不能记为通过，按 `node.fix` 切换版本再重跑，例如用 nvm 时：

```bash
nvm install "$(cat .node-version)" && nvm use "$(cat .node-version)"
node scripts/dev-preflight.mjs plan   # 不再带 node 字段
```

## Secret 扫描

- 本地提交前（可选、推荐）：执行 `git config core.hooksPath .githooks` 为当前 clone 启用
  `.githooks/pre-commit`。hook 在检测到 `gitleaks` 时扫描 staged 变更；未安装时给出提示并以 CI 为准。
- CI：`.github/workflows/secret-scan.yml` 使用 `.gitleaks.toml`，PR 扫描 `base..head`，main push
  扫描 `before..after`；gitleaks 版本和 sha256 固定在工作流内。
- `.gitleaks.toml` 只 allowlist 已审计的合成测试夹具和历史误报；真实凭证不得加入 allowlist，
  必须先轮换、再从历史中移除。
- `.scratch/`、`.tmp-*` 和根目录 `status.md` 已被 `.gitignore` 忽略；不要把机器状态、会话日志或
  个人路径加入提交。
- GitHub 原生 secret scanning + push protection 仍是 provider 已知格式凭证的第一道门禁；本地和
  CI 扫描覆盖仓库配置与自定义规则，不替代原生门禁。

## Codex hooks

[工程入口](../../scripts/checks/hook.mjs)只处理本仓库的 `PreToolUse`。Orca 在原聊天和 Item 中负责
[交付协作](../../AGENTS.md#交付方式)。Hook 不派工、更新认领、接收通知或改变工作树。

在 `$CODEX_HOME/hooks.json` 中合并下面一项。用本机已核实的 main 绝对路径替换占位符。
保留其他项目的设置。开发分支和待合入的候选不能成为受信入口。

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "timeout": 90,
      "command": "node <已核实的 main checkout>/scripts/checks/hook.mjs" }] }]
  }
}
```

1. 升级前先暂停受影响的写入，确认原有入口和配置可恢复。核对受保护 main 的合入版本和实际文件，
   保留原有个人提醒的收件人、去重记录和未决操作。核对下文工作区指引。
2. 在原端替换本项目的旧 Hook，移除本项目的启动、收信和结束回调。用 Codex `/hooks` 确认新命令，
   在实际会话回读已加载的路径和版本。不能自行写入受信摘要。用无副作用的命令验证放行和拒绝，
   例如 `git status --short` 和 `git commit --dry-run -m invalid`。只在验证通过后恢复受限操作。
3. 核验失败时保持暂停，恢复上一次已核实的保护并复查。不要恢复旧派单、重启巡检或重放结果未知的操作。

[命令检查](../../scripts/checks/guard.mjs)防止常见误操作。受保护分支、CI、环境和访问控制继续生效。

- 通过预检创建工作区，禁止强推。提交遵守 Conventional Commits。创建 PR 时用 `--body-file`，
  核对最新 main、冲突、落后提交数、Issue Gate、认领和 AC。仅维护者能加 `ci:skip`。
- 合入前按[工作流 §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)确认同头检查与讨论。
  [身份校验](../../scripts/checks/authority.mjs)核对本机原生聊天、线程、活动派单、有效 Issue 认领、
  本仓 PR 和当前完整提交。只有获授权主会话可以按精确 head 合入或撤销既有自动合入。
- 一般部署写入限上线负责人原聊天派出的本机 `release-<tag>` Worker。业务 `accept` 限另派的
  `accept-<tag>` Worker。两者均核当前派单、创建人、工作区与实际原生绑定。身份、时效或唯一性不明就停。
  原有只读操作仍开放。接收端的 `operation=status` 可查询，恢复和清理限发布 Worker。
  P3 写入另受下文的许可、字节、时窗和独占预留约束。

## 工作区保护

在有完整本机记录的原仓库运行 `node scripts/checks/worktrees.mjs`，机器读取可加 `--json`。检查需要 Git、gh 和 lsof。
[检查](../../scripts/checks/worktrees.mjs)只列保留原因和候选项，不删除目录、分支或集群资源。
保留最近七天活动过的 Codex 会话末轮目录所在工作树，包含目录下的子路径。刚恢复的会话没有新回合时，同时保护启动目录和前一段的末轮目录。
即使没有进程，原聊天再启动仍会用到它。锁定、在途、脏树、未推提交或信息不全时都保留。
在执行已获授权的清理前，另核原 Orca 聊天与 Worker、占用、GitHub 认领及 PR、分支、提交与现场状态。
核不清或与授权范围不符就停。释放 Worker 不代表工作区可以删除。

## 通知用户本人

由原负责聊天在同一 Item 维护待办。只有新出现且确实需要本人行动的事项才用本机
`~/.local/bin/orca-notify --action <稳定事项编号>`，脱敏正文从标准输入传入，以「需要你：」开头。
已由原负责人管理的 `human-*` 沿用原待办和去重记录，其他会话不重复提醒。
先用本机入口的 `--check` 只读核对原 Orca Mobile 收件聊天。偏好静默、投递未知或未核清旧记录时不补发。
进度、CI、发布结果和例行汇总留在原聊天。失败保留待办，受理不代表已读。

## 工程诊断

PR Gate 的跳过理由见对应 GitHub Actions Summary。复现性质测试时，在对应提交使用
`PROPERTY_SEED=<seed> node scripts/gate-properties.mjs full`，或用 `node tests/properties/run.mjs <样本文件>` 回放。
用 `node deploy/release/queue-status.mjs <Actions 运行编号>` 核对单次运行及候选。
目标队列、生产纠正来源、实际部署与验收见[发布检查](../../.agents/skills/release/SKILL.md)。

### p3 单次发布的双侧核对

[#6045](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045) 的软件先独立合入。原上线负责人核实受信主线入口已更新、原组只读准备已结束，
再从原发布组创建唯一的本机 Codex 发布子 Worker，等待单独的许可 PR。原工作流、CI、队列、Environment、RBAC 和
[发布回执](../../.agents/skills/release/SKILL.md)仍逐项核查。旧单、重试、续办及 #6047 的对照提示均无发布权。

1. 正式 Worker 在本仓工作树根目录用普通 Bash 工具单独执行一次 `true # agent-infra p3 6045 binding`。
   原 PreToolUse 先判定，再在附加提示中给出 `p3 binding` 与指纹。Shell 自身不生成指纹。
2. 上线负责人在原派单聊天中从受审主线根目录执行 `node deploy/ack/p3-caller.mjs --verify-source`。
   [核对程序](../../deploy/ack/p3-caller.mjs)从本机 Orca 的 `status` 核实调用者，按 `worker-list`、`dispatch-show`、
   `agent show`、`task-list` 和 `worker-show` 核对唯一在场位置、创建聊天、发布 Run、当前 Task 和 Dispatch。
   派单方须是实际创建者，Worker 须是实际受派者。只读投影当前原生绑定的 `adopted_native_id` 并反查唯一聊天，
   Worker 侧还须等于回调 `session_id`。终端创建回执中的 Orca 会话号不能填在线程位置。
3. 指纹为以下有序数组经 `JSON.stringify` 后 UTF-8 字节的 SHA-256 小写十六进制，无尾换行。
   依次取 `creator_orca_session_id`、`run_id`、`task_id`、`id`（Dispatch）、`assignee_orca_session_id`、
   `adopted_native_id`、`worktreeId`、`assignee_handle`、`dispatched_at`（UTC 原串）。
   双侧结果须相同。无提示、`unverified`、多项、缺页、超时或冲突均停止。仅共享指纹和核对结论。
   原负责主会话用 `node --test tests/p3-release.test.mjs` 复算[合成向量和声明](../../tests/p3-release.test.mjs)。
4. 原上线负责人核对原组、正式用途及[交接范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-7961847925)。
   许可 PR 只首次添加 `.github/p3-release-6045.json`，按 [reviewedPermit](../../deploy/ack/p3-release.mjs) 的
   `expected` 字段顺序用两空格缩进和一个尾换行，`bindingSha256` 取本次双侧实核值。走[同头核验与合入](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。
   每次从 GitHub 重新读取受保护 main 和唯一新增记录，核对合入 PR、受评 head 的 PR Gate 及同一文件 blob。
   从首次合入时间和派单开始时间的较晚者起计 24 小时。删去记录即撤销，变更或恢复旧记录、任务结束、撤权或改绑均拒绝。
5. 只在原受保护 `deploy-preview.yml` 的原生 API 入口按 [p3Request](../../deploy/ack/p3-release.mjs) 的固定参数逐步提交。
   应用固定为 `510c6e9f731700ef4689ea7ead376f42ce6974b6`。仅 `deploy` 必填
   [核定的 457 字节构建声明](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7989977840)，按
   `BrowserCapabilityDeclarationV1Schema` 解析后用 `JSON.stringify` 一次定序。核对原 Prepare、父运行、attempt、十镜像计划、
   Pi、Claude、OpenCode 的声明摘要和实际镜像与修订。Codex 镜像省略摘要。[具名 Scope 与撤下](../../deploy/ack/PREVIEW-DEPLOY-MATERIALS.md)独立核验。
6. 每步独占预留在 `~/.local/state/dev-agents/agent-infra/p3-6045/`。只用原生响应的 `workflow_run_id` 定位同次运行，
   按原队列与首次 attempt 回读成功后才继续。若进程中断、编号缺失或写入结果未知，保留预留，只对账，禁止重投或手填回执。

#### 原 p3 来源检查的下载失败接续

[#6061](https://github.com/AgoraIO-Extensions/agent-infra/issues/6061) 仅适用于
[51348330462/1](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/51348330462/attempts/1)。
[重跑](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)沿用原派发提交与工作流，
attempt 递增，无法通过[首次检查绑定](../../deploy/ack/preview-source-check.ts)。接续使用合入修复后的受保护 main，
每笔运行仍用各自预留的执行头，应用版本、派单和许可沿用上文。最晚北京时间 2026-12-24 21:38:29 失效。

1. 原发布组核对已加载的守卫、原许可、任务、队列和原件。原检查的 `.intent` 和 `.run` 只读保留。
   守卫按原生运行及首次 attempt 核对原执行头、发起者、全部十项作业、来源准入成功及下载步骤失败，
   核实安装、投递、检查、镜像和 Apply 均未执行。
2. 仅此一次，原 `check-input-source` 请求的单一标准输出重定向只把末名换成
   `check-input-source.51348330462-1.run`。守卫独占创建同干名 `.intent`，绑定原运行、attempt 和新派发头。
   任一文件已存在、回读有冲突或结果未知时停止并对账。
3. 新编号的首次 attempt 成功后，核对同次检查作业的 `PREVIEW_INPUT_SOURCE_CHECK_OK`、槽位、运行和 attempt。
   原失败与新成功均须可回读，才按原顺序继续 `prepare-namespace` 和 `deploy`。后续每步重新核对，失败不追加接续。

#### p3 逐版复用和撤下

[核准的顺序和固定末名](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7997074572)
沿用上述任务、许可、截止和同一份构建声明。普通初装仍为 `deploy.run`。后续仅依次为
`codex`、`withdraw-codex`、`claude`、`withdraw-claude`、`pi`、`withdraw-pi`、`opencode`、`withdraw-opencode`。
每次仅用 `deploy.<前一成功部署运行号>-1.<阶段>.run` 及同干名独占预留。核对全部旧原件、首次 attempt、
实际 Apply、安装版本和修订。名称只区分原件。其他普通配置改版和最终撤权另行逐版核准。

**目前停在首款采用的来源更新及预留之前。** 当前可查的成功回执无法保证撤下时主线仍可选中原 Prepare，
排队、原操作对账、回读和撤权也缺完整上界。安装者和守卫均拒绝新增采用，不能用手填数据或评论解除。
原组核对[分段时间](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7996992434)时，
以停止新增业务并完成原操作对账和本款 Scope 到期两者的较晚者为撤下最早时刻。撤下及各项收尾必须严格早于
各自外层截止。[时间计算](../../deploy/ack/preview-p3-sequence.ts)只用于排除不足的排程，不赋权。

- 原安装者沿[版本包流程](../../deploy/ack/PREVIEW-INPUT-INSTALLATION.md)保留普通原件，复算拟采用与专用撤下
  两个不同版本并按[具名配置](../../deploy/ack/PREVIEW-DEPLOY-MATERIALS.md#p3-具名-paseo-stdio-候选)分别渲染。
  撤下用新版本移除选择，Claude 同时移除具名 Scope。来源更新和输入投递分别对账，已上传不等于已生效。
- 受保护预检与投递对照前次目标绑定及配置包。后续只允许当前主线真实选择命中原 Prepare、attempt、
  Registry 和十镜像，必须有匹配的自动 Mirror。原 PR Gate 与 Daily 准入逐次核，Daily 首 100 项之外、
  过期或待完成均不补派、不等待。ensure 仅核现存目标摘要和平台。投递后任何不明只对账。
- 原 writer 核实际安装、版本、修订、两角色与登记。已证采用后，业务失败也须按时撤下，仍需满足技术前提。
  旧签发端退出、原 Host 集及失效终验均需证据，Claude 分别核两集合及组合。独立 Kiro 只在原产品入口核验
  本人、旧会话和新会话回退。未核清不进下一款。

## 部署与镜像同步 runner 镜像

合入后，从对应 main 提交的 [CI runner image 工作流](../../.github/workflows/ci-runner-image.yml)
成功运行的 Summary 读取 `Published deployment runner` 回执。`deploy-<完整提交>` 用于定位该次发布。
以回执中的 `ghcr.io/agoraio-extensions/agent-infra/ci-runner@sha256:<digest>` 为准，从公开包拉取
`linux/amd64` 镜像。用同一提交的测试脚本再次以镜像默认用户离线核对缓存。

```bash
docker pull --platform linux/amd64 "$image_ref"
docker run --rm --pull=never --platform linux/amd64 --network none \
  --entrypoint bash -i "$image_ref" -es < deploy/deploy-runner/check-archive.sh
```

分别检查私有部署仓库中 `agent-infra-deploy` 和 `agent-infra-mirror` 的 runner Pod 模板。
确认目标为 `linux/amd64`，runner 以默认非 root 用户启动，缓存环境变量沿用镜像值，
卷挂载不覆盖 `/opt/runner-action-archives` 或其父目录，缓存只来自镜像层。
采用后分别回读新 runner Pod 实际使用的镜像摘要。镜像已构建以成功的发布回执和按摘要复核为证，
私有配置已采用以各机池模板和 Pod 镜像摘要为证，现场 runner 命中以两组新 runner 的任务日志为证。
在生产 Plan、Apply 和镜像同步的自然运行中，核对 `Set up job` 的 Runner 调试输出
`Copied action archive`，其原始路径须对应 `actions_upload-artifact/<完整提交>.tar.gz`。
可读取 Runner job telemetry 时，核对同一 action 的 `use cache True`。同时核对工作流原有回执。

更新 action pin 时，从固定官方 codeload 地址取得新提交的原始 `tar.gz`，独立计算字节数和 SHA-256。
在同一 PR 同步生产 Plan、Apply、镜像同步的 `uses` 及其工作流策略、
[Runner Dockerfile](../../deploy/deploy-runner/Dockerfile) 的地址、目标文件名和校验值，
以及[离线检查](../../deploy/deploy-runner/check-archive.sh)的提交、字节数、校验值和官方上传入口。
按新发布回执更新两个机池的镜像摘要。遇到 cache miss 或复制失败时，上游 Runner 会按原路径下载
action 归档。执行器源码和 artifact 服务继续依赖网络。
[Runner 2.338.2 的归档读取逻辑](https://github.com/actions/runner/blob/v2.338.2/src/Runner.Worker/ActionManager.cs#L1228-L1314)

回退时，在私有部署仓库把受影响机池的镜像引用恢复为原官方摘要
`ghcr.io/actions/actions-runner@sha256:4037925f16bd0626196684aff1853dabd242675c82efe08f0a2d376694738d19`，
按原变更流程发布配置并回读新 Pod 的镜像摘要。回退后的 runner 继续从上游下载 action 归档。

### 部署工具归档

部署 Runner 镜像在 `/opt/deploy-tool-archives` 以只读原文件保存官方 Linux amd64 版
gh 和 helm-diff。两份原始归档合计 49,705,958 字节，占用两个新增镜像层。
发布前的离线检查以默认 runner 用户验证原 Action 与两份工具归档的权限、大小、
SHA-256 和归档入口。发布后按回执摘要复跑上面的离线命令，再用 `docker image history`
核对两个新增层对应的文件。

普通 Plan 完整命中时省去两次 GitHub 文件下载和本次 Plan 工具工件的上传。
Apply 根据自己镜像的校验结果复用本机归档、同次 Plan 工件或官方直连下载。
精简命令只验证它实际需要的工具归档。安装器日志给出本机命中数或固定缺失原因。
离线回归核对下载请求和安装内容。现场采用后，从自然运行的作业日志核对命中，
再比较 Runner 冷启动与工具安装的合计耗时，包含冷拉镜像时新增两层的代价。

新的镜像摘要由发布 Worker 在私有部署仓库单独用于 `agent-infra-deploy`。回读实际 Pod
镜像摘要并确认卷未覆盖工具目录及其父目录。同步机池 `agent-infra-mirror` 独立采用镜像摘要，
CI 机池使用独立的 CI runner 镜像。需要回退部署工具缓存时，
恢复部署机池上一个已验证的镜像摘要，按原流程发布配置并回读 Pod。

升级工具时，从官方发行页获取原文件并独立计算字节数与 SHA-256。同一 PR 更新
[镜像来源与构建校验](../../deploy/deploy-runner/Dockerfile)、
[非 root 离线检查](../../deploy/deploy-runner/check-archive.sh)、
[安装摘要、归档入口与直连资产](../../deploy/ack/install-deploy-tools.sh)和对应工作流策略。
新旧执行器各自使用自身工具摘要，镜像归档缺失、损坏或版本不符时走原有回退流程。

同步工具使用同一镜像目录下独立的 `mirror-crane.tgz` 和 `mirror-gh.tgz`。
同步机池采用后回读实际 Pod 的镜像摘要，并在正式同步的安装步骤核对每个工具的缓存命中日志。
回退时恢复同步机池上一个已验证的镜像摘要，缺失或未通过校验的工具归档仍从原固定资产下载。

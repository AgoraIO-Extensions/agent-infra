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

若已由原生工具按同一已回读的 SHA 创建 worktree，立即执行以下核对，无需再建一棵。

```bash
node scripts/dev-preflight.mjs verify /absolute/path/to/worktree "$source_sha"
```

`source_sha` 取创建前 fetch 后锁定的完整提交。`verify` 只比较所给 SHA 和 worktree HEAD，不会 fetch，也不校验目录是否干净。

## 验证计划

```bash
node scripts/dev-preflight.mjs plan
```

按 receipt 的 `required` 执行检查，记录 `sourceSha` 和 `skipped` 中每项的 reason。
跳过的项目不能作为通过证据。`impact` 是[共享判定入口](../../scripts/validation-scope.mjs)给出的本地影响范围，
`fullReason` 说明采用完整本地计划的原因，`gates` 列出 PR 仍需满足的门禁和评审要求。
CI 的全量验证范围见[工作流 §2.1](../architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)。

- 只改[默认受检文档](../../scripts/markdown-files.mjs)且不含 `deploy/runtime/skills/` 时，本地仅要求空白、Markdown lint 和链接检查，`skipped` 为空。
  [路径分类](../../scripts/validation-impact.mjs)将整个 `deploy/runtime/skills/` 视为运行时输入，即使只改其中的 README，也要按实际回执验证。
- `apps/`、`packages/`、`tests/`、`scripts/`、`skills/` 下的说明不在默认 Markdown 扫描范围。它们仍按所在路径选择本地检查，
  例如 `packages/` 触发完整本地计划。默认链接检查通过不能证明这些说明中的引用有效。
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

两项 Markdown 检查按默认范围选取文件。链接检查验证本地目标和 Markdown 锚点。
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
  核对最新 main、冲突、落后提交数、Issue Gate、认领和 AC。`ci:skip` 的使用见[工作流 §7.2.1](../architecture/SPEC-ai-native-development-workflow.md#721-ci-豁免)。
- 合入与撤销权限见[工作流 §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。
  [身份检查](../../scripts/checks/authority.mjs)复核本机原生线程、仓库实例、有效认领期和 PR 来源，拒绝 Worker。
  普通主会话在原 Git 工作区执行。研发 Bot 可由原 Home 或完整群席进入本仓库执行合入，
  主票与 PR 须指向同一在办 Item、原席和本代直接派单。原 Worker 正常完成不解除创建者的责任。
  [Hook](../../scripts/checks/hook.mjs)核对 `refs/remotes/origin/<PR 来源分支>` 直接指向当前完整 head，
  不能用主树 HEAD 或本地同名分支代替。受信检查不代办 PR-Agent、必需检查和讨论核实。
- 一般部署写入限上线负责人原聊天派出的本机 `release-<tag>` Worker。业务 `accept` 限另派的
  `accept-<tag>` Worker。两者均核当前派单、创建人、工作区与实际原生绑定。身份、时效或唯一性不明就停。
  旧生产有 `status`、`diff`、`verify`，预览只提供其中的 `status`。接收端的 `operation=status` 可查询，
  恢复和清理限原发布 Worker。Hook 的命令分类不扩大[派单范围](../architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)。
  p3 发布写入另受[专用入口](#p3-单次发布的双侧核对)限制。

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
`PROPERTY_SEED="$seed" node scripts/gate-properties.mjs full`，其中 `seed` 是原整数种子。已有样本用 `node tests/properties/run.mjs "$sample_file"` 回放。
用 `node deploy/release/queue-status.mjs "$run_id"` 核对单次旧生产、卷维护或预览运行及候选。
目标队列、生产纠正来源、实际部署与验收见[发布检查](../../.agents/skills/release/SKILL.md)。

### p3 单次发布的双侧核对

[原组的授权与现场范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)、
[迁移后执行版本和防重要求](https://github.com/AgoraIO-Extensions/agent-infra/issues/6202)分开核对。
沿用原安装、应用、账户、已完成的准备和预留。核查派单不产生新的签发、投递或部署许可。
原预留交接证据确实无法补齐时，只有独立证据同时排除已生效、迟到生效和重复投递，才可按原决定替代预留一次。
新旧不可并用，不增加首投次数。不能证明时保留原号查效，不能将本机未发送视为远端未受理。

1. 原发布 Worker 在工作树根目录单独执行 `true # agent-infra p3 6045 binding`。
   指纹来自已加载的 PreToolUse 附加提示，Shell 本身不产生证明。
2. 原派单方从受信主线执行 `node deploy/ack/p3-caller.mjs --verify-source`。
   [双方](../../deploy/ack/p3-caller.mjs)分别核对创建者、Run、Task、Dispatch、实际执行者、原生线程、
   工作区和派发时刻。不能拿 Orca 会话号代替原生线程。只交换指纹和结论，缺失、`unverified` 或不同即停。
3. [发布程序](../../deploy/ack/p3-release.mjs)在本地受保护入口核对实际调用方、
   [首装范围](../../deploy/ack/preview-p3-scope.ts)、受审与实合版本、时窗及原件。
   `submit` 由程序独占预留、构造请求并保存原生答复。禁止直接派发 workflow、重定向补写回执或复用旧许可。
   `received` 只表示收到运行编号。失答时 `reconcile` 核原编号或原步骤名。撤回时立即停新，
   按[原运行取消与对账](../../deploy/ack/p3-cancel.mjs)核实撤回依据、已受理效果和终态，`cancel` 只接原运行号。
   本机停派、远端取消完成和业务撤权分别确认。

#### 原 p3 来源检查的下载失败接续

[#6061](https://github.com/AgoraIO-Extensions/agent-infra/issues/6061)只解释[原来源检查失败](https://github.com/AgoraIO-Extensions/agent-infra/actions/runs/51348330462/attempts/1)及一次接续。
[受保护入口](../../deploy/ack/p3-release.mjs)把原检查、接续和空间准备作为历史配对核实。
保留各自的意图、执行头和首次 attempt，不再执行该接续，也不能用[重跑](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)或空目录补齐原件。
[交接](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-7961847925)、[构建声明](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7989977840)、[旧顺序](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7997074572)与[时限](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045#issuecomment-7996992434)只供核对原记录。

#### p3 逐版复用和撤下

[首装预检](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)只核 Codex 的普通 V4 路径。
员工实登后按原申请核对本人及 Codex Agent 的付费用途。
[原四模板计划](../../deploy/ack/ACCEPTANCE-COMMAND.md#p3-四模板付费用途准备与接续)不能用来准备单款。
[普通配置差异](../../deploy/ack/PREVIEW-ORDINARY-DIFF.md)仅在确有需要时单独核准。

采用前核对同一 Prepare、Mirror、实际成功 Apply、安装、配置版本与剩余时间，
按[授权的启用与撤下](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045)核实配套撤下依据及可执行的恢复路径。
已采用后即使业务失败也须按授权撤下。沿原操作对账，独立核实原授权失效、新会话回退和末版临时权限收回，
不再转入其他模板。原会话和未决记录保留。
[现有阶段解析](../../deploy/ack/preview-p3-sequence.ts)保留多模板顺序。若程序要求额外阶段、旧签件或缺少单款收尾能力，
先交原开发核实，不能手工改动阶段、预留或回执。

## 本机状态与回执

新任务的脱敏记录放在 `~/.local/state/agent-infra/records/`（目录 `0700`）。保留
`dev-preflight` 的 `verify`、`plan` 输出时由调用方脱敏后写入，命令本身只输出回执。
凭据仍在原受控位置，记录只引用路径。不要把临时构建、私有输入或用户正文放进记录目录。

仅对新建的本机 [ACK 验收与 p3 申请计划](../../deploy/ack/ACCEPTANCE-COMMAND.md)、
[透传该变量的模板预检](../../deploy/ack/TEMPLATE-PREFLIGHT-RUN.md)和
[普通节点预热](../../deploy/ack/WARM-NODES.md)，在对应命令前设置
`AGENT_INFRA_STATE_DIR="$HOME/.local/state/agent-infra/records"`，不全局导出。
预热显式 `--receipt` 优先，选择该目录下未用过的文件。已开始的操作仍按原目录和编号对账。

以下实现仍固定使用 `~/.local/state/dev-agents/agent-infra/` 下的原记录，不受该变量控制。

| 读取或保留的状态 | 对应程序 |
| --- | --- |
| `p3-6045/` 的派发预留和原生回执 | [p3-release](../../deploy/ack/p3-release.mjs) |
| `p3-6045-first-network/` 的共享记录，私有部分仍在原受控位置 | [preview-initial-network](../../deploy/ack/preview-initial-network.ts) |
| `p3-6045-ordinary-<摘要>` 的装后独占记录 | [preview-p3-post-install](../../deploy/ack/preview-p3-post-install.ts) |
| `blockers/deploy-production.json` 与同一旧根下的 `.blocker-deploy-production.lock/` | [production-correction](../../deploy/release/production-correction.ts) |

保留预留和锁，不在旧目录另建任务状态。目录缺失或交接不明时先查原件，不能用空目录、软链接或新预留推定没有在途操作。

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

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
- 同时修改受检文档和角色 TOML，仍须运行上述三项检查，receipt 同时列出应用构建和本地 Docker 构建等跳过项。
- 只改能确定独立的交付脚本及其测试时，执行 `pnpm check` 和 receipt 列出的 `node --test` 命令。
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

## 适用性

交付协调和上线负责人按 [AGENTS.md「交付方式」](../../AGENTS.md#交付方式) 在原负责聊天下派子 Worker。
[`coordinate-check.mjs`](../../scripts/dev-agents/coordinate-check.mjs) 只给建议。`sessions` 中的 `kind: "worker"` 表示先查重再派工。
复审事件的 `bot`、`chat` 指向原负责人，有 `item` 和 `dispatch` 时按该 Item 交回，由原聊天核对派单后续做。
旧评审聊天保留原绑定。授权范围和停用的旧流程见
[工作流 Spec §6](../architecture/SPEC-ai-native-development-workflow.md#6-本地实现与验证)。
下文涉及旧巡检、接替和通知的说明仅供核对既有记录。当前任务按 [deliver 第 3 步](../../.agents/skills/deliver/SKILL.md#3-接手)交接。

## 共享 PR 等待

在途 PR 的接续按[工作流 Spec §2.1](../architecture/SPEC-ai-native-development-workflow.md#21-五项交付规则)执行。
下文说明原负责会话如何核对 `scripts/dev-agents/pr-wait.mjs` 的已有记录。脚本的监听与缓存期限不改变工作流的复查时间。
先按当前 Issue 认领和工作流核对
PR 的完整 head，选原生 CI 或已经关联到此 PR 的 PR-Agent 运行。已知运行时给完整 run ID 和 attempt。
新发的评论请求也可按 GitHub 评论 ID 等运行出现。以下为合成示例，从最新 main checkout 执行：

```bash
node scripts/dev-agents/pr-wait.mjs 42 43 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ci run:123:1 --listen
node scripts/dev-agents/pr-wait.mjs 42 43 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa review comment:777
```

同一 PR 对同一资源最多共享一条本地监听。加 `--listen` 时本轮最多监听一次（60 秒），先附着再首次读，
已有监听的调用直接返回可用状态。当前回合可以继续独立工作时省略该参数。相关 head 或 check suite 事件、
巡检原本读到的同一 CI 运行，或能关联同一 head、run 和 attempt 的 PR-Agent 输出可以提早触发回读。
同一 head 的新评审输出缺少运行身份时，只有一项等待的 head 在每个复查期限内最多合并核查一次。结果以对应运行的回读为准。
套件完成若先于首读返回，按首读核实的套件核对该事件。重复信号共用回读结果。
评论触发或默认分支运行可能没有 PR check suite 事件。共享记录保留 20 分钟的复查时间。
已知 run 和 attempt 的首次登记使用同一次共享读取锁获取当前运行，包括识别更高 attempt；不让上一 attempt 的缓存制造 unknown。
下一轮现有巡检或同一入口到期回读，读取当时的 GitHub 状态。无对应信号、断线、提前回读仍排队、普通 GitHub CLI 缓存和重复访问
都保留原复查期限。采用 PR 读取时间较新的提交证据。巡检只处理早于本轮 PR 读取登记的等待，按已回读的
主 Issue 认领把变化写入原收件箱，由主会话交回原评审角色。旧记录一天后过期。

旧格式的评论运行没有评论 ID，按调用方已经核对的运行 ID 和 attempt 等待。新格式从运行显示名称关联评论 ID，
按请求最多查三页运行。范围仍不完整时，结果交回负责会话核对。按请求发现运行后，按同一 run ID 和 attempt
接续仍共用一条等待。PR-Agent 运行使用的默认分支 SHA 无法证明它
评审的 PR head。输出中的 `pending`、`reading`、`request-pending` 或任何完成状态只用于安排下一次回读。
遇到失败、取消、未知、head 或 attempt 变化时，按返回状态复核原生对象与 PR 当前提交。原角色按
工作流 §7.3 和 §9 核对 PR-Agent 实际输出、讨论和 CI 门禁。GitHub 返回 401 或用量限额错误时暂停共享读取并报告。
巡检同一轮的停止规则也适用于共享 PR 等待。

当前负责主会话回读原生运行、核实实际结果并完成对应处理后，使用以下命令确认。结果只代表所处理的运行，不替代独立评审或合入门禁。

```bash
node scripts/dev-agents/pr-wait.mjs 42 43 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ci run:123:2 --handled failure
```

确认命令回读当前认领、PR 主 Issue 和完整 head、原生工作流、run ID、attempt、终态结果。
PR Gates 和旧式自动评审的 PR 关联字段可能随推送变化；确认要求运行自身的固定 head 证据，新式自动评审也可使用运行标题中的完整 head。
评论触发的 PR-Agent 运行需要已核对的 `comment:ID` 绑定；先登记 run 时要补核评论。已核对请求的同一 run 有新 attempt 时，
以指定 `run:ID:attempt` 确认；同一评论存在多个已核实尝试时要求显式指定 run 和 attempt。已开始更高 attempt 时，指定旧 attempt 的确认使用该尝试的原生记录，原尝试凭据继续独立有效。尚未绑定、旧显示名称缺少评论 ID、结果不符或身份不足时保留待核实事项。
原生 CI 和可绑定到同一 PR head 的 PR Gates（`gate`）结果还核对该 attempt 的原生 job，普通必需检查只在工作流、run、attempt、
check run ID 和结果均匹配时消除对应通知。确认后返回 `handled` 及匹配身份，记录跟随当前本地与 GitHub 认领期；其他 run、attempt、
结果、取消、独立检查、其他评审动作及 head 失效都继续按自身证据处理。
收件、活动、时间、相似文字、发布或预览回执并不形成确认。仍在负责的开放 PR 上，缺少结构化凭据的旧检查通知跨等待轮保留；并发发布和确认用同一结果锁核对，
保留组合通知里的其他事项及连续尝试中未取件的独立结果；唤醒前在收件箱锁内再次检查本轮实际触发的事项仍未处理。主会话实际处理前仍可收到结果通知。不能核实确认或读取失败时如实留待处理。

核对共享等待记录时，按事件或复查期限只读匹配的变化。交接证据按
[AGENTS.md「交付方式」](../../AGENTS.md#交付方式)留在 GitHub。独立评审与合入按
[工作流 §7.3](../architecture/SPEC-ai-native-development-workflow.md#73-automated-pr-review) 和
[§9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)核实原生结果。

旧回合的 Bash 工具仍可正常首读。已登记并读到排队状态后，Hook 可拦下可确定的独立重复轮询并给出共享入口。
需要即时取证时显式加 `--method GET`。明确用于轮询的旧独立命令，以及混合命令里的受支持状态投影，
首次出现时可收到迁移提示，命令照常执行。
成功读取需要完整原生状态，工具开始执行及部分输出都不会更新共享状态。

## 通知用户本人

交付巡检、生产部署与回滚通知、Daily 汇总使用用户级共享信息中指定的发送命令，从 stdin 传入脱敏正文。
命令成功只表示发送请求已被接受。会话接收不代表手机已读。
没有可用命令或发送失败时，保留待办并在当前对话说明原因，恢复后沿同一方式发送。

### 安装个人通知入口

源码入口是 `scripts/dev-agents/orca-notify`。Node.js 版本见仓库根目录的 `.node-version`。
巡检使用受限 PATH 时，入口依次查找 PATH 和 Homebrew 的系统安装位置。Node.js 安装在其他位置时，
在调用环境把 `ORCA_NOTIFY_NODE` 设为该可执行文件的绝对路径。

将原收件绑定记入本机状态目录的 `orca-mobile/receiver.json`。目录和文件权限使用 `0700`
和 `0600`。默认状态目录为 `~/.local/state/dev-agents/agent-infra/`。以下值均为虚构示例，
配置只保存在本机。

```json
{
  "thread": "11111111-1111-4111-8111-111111111111",
  "chatId": "22222222-2222-4222-8222-222222222222",
  "workspaceId": "33333333-3333-4333-8333-333333333333::/example/orca-worktree"
}
```

`thread` 是原 Codex 线程 ID，`chatId` 是原 Orca 聊天 ID，`workspaceId` 是同一聊天绑定的
本机 Git worktree 完整 ID。沿用现有状态目录、收件箱、唤醒标记和 `orca-mobile/action-receipts.json`。
待核历史回执留在原处，只有来源再次提交时才处理当前内容。巡检在 `patrol/human-occurrences.json`
记录每轮实际观察到的事项状态、出现编号及该次投递的确认。重试沿用该编号，已由 hook 读取的事项会静默。
巡检确认状态变化或事项恢复后复发时，新编号需要独立确认。hook 只读取当前编号对应的巡检通知。

切换前，从稳定 checkout 运行 `scripts/dev-agents/orca-notify --check`。该检查只读，
用退出码和路由说明当前配置是否可用。它只显示设备配对数量和推送注册数量。推送注册只能说明设备的
注册状态，会话受理也只能说明本机已经接收。手机阅读状态由用户在手机上查看。

已有入口时，将其原文件或符号链接原样保存在同一目录的 `orca-notify.previous`，保留符号链接的
原目标。然后将 `~/.local/bin/orca-notify` 指向稳定 checkout 的 `scripts/dev-agents/orca-notify`，
用同一个 `--check` 回读安装结果。回退时用保存的入口替换该链接，再对恢复的入口运行 `--check`。
保留收件配置及既有状态目录供之后切换。整个切换和回退只使用只读检查验证收件绑定。

## Codex hooks

Codex 只从受信任的主仓库根目录加载项目级 `.codex/hooks.json`，不读取 worktree 中的副本（2026-12-02
在 Codex Desktop 内置 `codex-cli 0.171.0-alpha.13.2` 上实测），因此仓库的 hook 入口登记在用户级
`$CODEX_HOME/hooks.json`，指向一个保持在最新 main 的 checkout：

```json
{
  "hooks": {
    "SessionStart": [{ "matcher": ".*", "hooks": [{ "type": "command", "timeout": 30,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }],
    "PreToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "timeout": 90,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "timeout": 30,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "timeout": 30,
      "command": "node <最新 main checkout>/scripts/dev-agents/hook.mjs" }] }]
  }
}
```

登记后在 Codex 中用 `/hooks` 确认一次。入口只处理 origin 为本仓库的 checkout，内部出错时放行。例外：会话的工作目录已不存在（例如所在的 worktree 已被清理）而它在 `owners.json` 中仍负责 Issue 时，入口按 hook 自己所在的 checkout 处理它的事件：每个事件续租约，`UserPromptSubmit` 与 `Stop` 照常注入通知、清除唤醒标记和执行 Stop 提醒，其余事件不做其他处理，也不在已删除的目录里运行任何命令：

- `PreToolUse`：执行 [`guard.mjs`](../../scripts/dev-agents/guard.mjs) 的规则。`gh pr create` 前会 fetch main，
  检查冲突与落后提交数，并按 Issue Gate 的同一套规则检查 `--body-file` 正文，写 `Closes` 时的条件见
  [工作流 Spec §7.2](../architecture/SPEC-ai-native-development-workflow.md#72-基础-gate)。CI 的 Issue Gate 执行同一条检查
  （实现在 `.github/scripts/pr-gates.mjs`），不经过这个 hook 的会话同样受约束。
  用 `node` 运行 `scripts/dev-agents/state.mjs` 时，若这份文件与 hook 所用的 `state.mjs` 内容不同，会被拒绝并给出 hook 所用
  文件的绝对路径：共享状态目录只由 hook 所用的版本写入，main 上的修复在 hook 所用的 checkout 更新后就对所有会话生效，不必等
  各会话自己的 checkout 更新。规则只读 node 的入口脚本，不读脚本参数：入口是 Node 选项之后的第一个词；选项是否单独取值按
  当前 Node 的 `node --help` 判断（`--require`、`--report-filename` 等跳过它的取值，`--no-warnings` 这类开关不取值），`node --help`
  没有列出的选项之后、命令又可能运行 state.mjs 时拒绝。相对路径按 hook 的工作目录解析，并像
  node 进程那样从物理目录、先跟随链接再处理 `..`；入口本身是链接时也比较链接指向的文件；`cd -P` 按系统的 realpath 解析；`cd`（可带 `--`、`-P` 等选项）只作用于同一条 `&&` 链上它之后的命令；`sh -c` 从外层的目录开始，里面的 `cd` 不影响外层。入口含变量，或相对路径之前的目录切换不一定生效时同样拒绝：
  带 `cd` 的命令链遇到 `;`、换行、`&`、`||` 或 `|` 之后，`||`、`|` 之后的 `cd`，`cd -`、`pushd`、`popd`，以及 `( … )`、
  `{ … }`、`!` 和 `if`、`while` 等关键字开始的命令。只检查以 `node` 开头的命令，`$( … )`、`case`、函数和 `eval` 里的调用不检查。
  设置 `DEV_AGENTS_STATE_DIR` 也不例外；试运行分支上的 `state.mjs` 走测试（测试进程自带临时状态目录）。
  通过守卫后，受支持的 Bash 工具边界可为本仓库当前负责会话提示有效未读。入口验证 Hook 的会话、回合和角色，
  并用会话记录核对根线程。空箱静默；同一回合并发只提示尚未提示的版本。执行 `true # agent-infra inbox` 向 Hook
  取件，正文过长时分段。收齐正文后，按返回格式提交其中间和末尾两段回执。Shell 命令自身不读写收件箱。
  回执绑定会话、回合、通知版本和当前负责关系；过期或已确认的回执不重放下一批。通知变更后旧回执无法确认新版本。
  回执确认只表示收件，复查仍走原流程。提示未采用、取件中断或只见预览时可明确重取，未确认的通知保留给原有回合 Hook。
  旧通知格式仍可取件，无法核实角色、会话来源或工具边界时沿用原有回合 Hook。
  [Codex PreToolUse](https://developers.openai.com/codex/hooks/#pretooluse)。
- `SessionStart`：输出本会话的任务卡和按原授权续推的指引。工作分支仍提供上下文，本地负责关系用于列出待核对项。启动时按下文的刷新规则刷新 checkout。
- `UserPromptSubmit`、`Stop`：
  - 把巡检写给本会话的未读通知注入上下文，每条只送达一次。
    通知用结构化 Issue 编号和当前本地负责关系列出触发项及同一负责人其他待核对项。根据本轮授权回读 GitHub、
    有效认领、在途工作和实际等待条件，再推进独立的下一步。详见 [deliver 的回合接续](../../.agents/skills/deliver/SKILL.md#本轮如何继续)。
  - 交付接续通知的发布回执按负责会话及其负责期间、Issue、事件动作和等待登记版本复用。
    同一事实可覆盖发布时该 Issue 已登记的匹配等待，其他 Issue 各自验证。旧格式回执在原有效期内可复用，
    条件是匹配负责会话、Issue、事件动作及解除时间，且负责关系和等待登记都早于解除。同秒无法确认顺序时保留本次通知。
    PR 合入回读含完整提交时，写入同一 Issue 的合入结果可同时撤回同一负责期间
    对该提交的纯派评审提醒。缺少完整提交或负责记录、混有其他原因、合入写入失败时保留原提醒。
    收到复查通知后，仍以当前等待登记的复查记录确认已复核。
  - 距上次检查不少于 10 分钟时按刷新规则刷新 checkout。`AGENTS.md`、`.agents/`、`.codex/`、
    `CODING_STANDARDS.md` 或工作流 Spec 有变化时，注入一句提示、变化的文件和改动它们的提交标题（最多 5 个），请主会话
    重读其中与当前步骤相关的部分。
  - `Stop` 时，本轮最后一条回复像是在等用户，而本会话负责的 Issue 没有未解决的人工事项（用户本人或外部方的，巡检都会推送
    给用户），本轮也没有用 Codex 的提问工具问用户，就提示它登记或自己继续。
  - 完整唤醒消息与同一线程的 token 匹配且实际注入了负责事项时，按 Codex 回合 ID 记录收尾核对。
    首次 `Stop` 只对当前仍负责、通知仍有效且本轮没有更新事项状态、日志或等待条件的触发项提醒一次。
    核对只读本地状态，回执只保留回合和事项标识、期限及状态版本。普通 prompt、旧 token 和未送达通知的唤醒均不登记核对。
  - `Stop` 有上述任一内容时请求再跑一轮；`stop_hook_active` 为真时只在又有未读通知时再请求一轮，只注入这些通知（见下文）。

刷新规则（hooks 与 `patrol.mjs --refresh` 共用）只处理干净的（未追踪文件也算改动）、处于 detached HEAD 或停在本地 `main` 的
checkout：fetch 只写 `origin/main`，之后重新读取一次，分支、提交或工作区变了就不再改动；HEAD 没有 origin/main 之外的提交时
切到最新 origin/main 的 detached HEAD。停在其他分支、有未提交改动或 fetch 失败时不改动，本地 `main` 分支本身从不移动。
Codex Desktop 在 checkout 所在项目新建对话时会把它切到本地 `main`，新会话启动时的刷新会先把它恢复为最新 main 的 detached
HEAD。这一步运行的是本地 `main` 里的 hook，所以本地 `main` 至少要包含这条刷新规则：更早的版本在分支上直接返回，
[Setup](../../.agents/skills/deliver/SETUP.md) 的 A 节会把落后的本地 `main` 更新一次。git 没有带条件的 checkout，刷新最后一刻
同一 checkout 上并发的 git 操作由 git 自己的 checkout 保护（不丢提交与未提交改动），刷新不撤回它们。

巡检用 `node scripts/dev-agents/patrol.mjs [--wake] [--notify '<shell 命令>'] [--dry-run]`。它只读 GitHub 与集群状态，
只写本地状态，`--wake` 时另给停着的负责会话排不带内容的唤醒，磁盘可用空间不足时执行一次清理（见下文全局一项）；不派单、不触发部署：

- 本仓库的 open Agent PR，每个 PR 一条发现 `pr-<n>`：超过 12 小时没有动静的 Draft、与 main 冲突、GitHub 判为 `BEHIND`
  （要求分支最新时落后 1 个提交即是）或落后超过 20 个提交（规则与 `pr-blockers.mjs` 共用）、正文或评论写明已被替代却未关闭、负责会话已归档或找不到；有 `pr-<n>` 卡点在等它时并入诊断结果。
  由 implementer、reviewer、releaser 或 user 处理的项发给 PR 主 Issue 的负责会话（user 项由它决定是否登记人工事项），由 GitHub
  处理的项（检查仍在运行、仍在计算可合并状态）不发；PR 发现不推送给人。
  - 目标为 main、不是 Draft、不来自 fork 的 PR，当前 head 的必需检查（按 main 的分支保护）全部通过，而这个 head 还没有独立评审结论
    （commit 为该 head 的 review，或写明完整 head SHA 的评论；PR-Agent 的不算）时，发现写明 PR 与 head，请负责会话按
    [工作流 Spec §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并) 派独立评审；巡检不派评审。同一 head 只发一次，推送新 head
    后按新 head 再发。检查与评审随 PR 列表的同一次读取取回。带 `--wake` 时，负责会话没在跑回合就按 `state.mjs notify` 的规则排一条不带内容的唤醒。
  - 当前 head 的必需检查结束后，发现写明 PR、完整 head、决定结果的检查以及可用的工作流、run、attempt 和结论；会话不需要先登记卡点。
    处理确认、不同尝试与结果的去重依据统一见[共享 PR 等待](#共享-pr-等待)，最后一次 hook 活动不形成已处理凭据。带 `--wake` 时给仍有本轮待处理事项的负责会话排唤醒。
    需要派评审时只发上一条；有 `pr-<n>` 卡点（包括本轮解除的）或等待条件为 `pr:<n>` 的卡点在等这个 PR 时按既有卡点路由处理。
    检查与运行身份随 PR 列表读取；部署运行只有经卡点（`deployed:` 或 `deploy-<目标>`）才和 Issue 关联，仍按卡点解除唤醒。
- 本地状态中未解决的卡点（见 [ADR-0062](../adr/0062-blockers-declare-a-wait-condition.md)）：
  - 内置卡点：`pr-<n>` 按 `pr-blockers.mjs` 重新诊断，`deploy-<目标>` 用与 `queue-status.mjs --target` 共用的队列和写入顺序判定重新读取，`github`
    按全局条件。PR 已关闭或没有阻塞项、部署目标最近一次写入（accept 不算）成功且没有进行中的写入时标为 resolved。磁盘不作为卡点：
    `state.mjs blocker open disk` 被拒并说明由巡检清理，之前登记的 `disk` 卡点由下一轮巡检标为 resolved。排查超时的提醒
    随所在卡点的发现一起发：open Agent PR 的 `pr-<n>` 卡点并入该 PR 的发现，`deploy-<目标>` 随部署链发现，其他卡点发给等待它的会话。
  - `deploy-<目标>` 记下登记它的会话（`CODEX_THREAD_ID`）和登记时的 `--issue`。部署链失败只通知这个会话，失败的运行或它重跑的次数（attempt）变化时再通知；
    失败、被取消且没有排队、镜像同步未成功或需要 status 回读时，带 `--wake` 的巡检同时唤醒它，只排队或运行过久时只写通知；
    它不负责任何未关闭 Issue（例如派出的发布 Agent）时，通知登记时那个 Issue 的负责会话；那个会话也不在（包括该 Issue 已关闭）
    时不再通知别的会话。更早登记、没有记下这两项的卡点，通知第一个等待 Issue 的负责会话。其他等待方（包括用 `deployed:<目标>:*`
    等这个目标的 Issue）只在卡点解除或自己的等待条件满足时被叫回。
  - 其他卡点按登记时声明的等待条件（`--wait`）复查：`pr:<n>`（只指本仓库的 PR，其他仓库的 PR 用 `event`）与 `pr-<n>` 同样判断，
    `deployed:<目标>:<PR>` 在目标最近一次成功 deploy 的 Release Receipt 源提交包含该 PR 的合入提交时（accept、之后的 destroy、回执未知或 PR 未合入都不算），
    `issue:<n>` 在 GitHub 明确返回该 Issue 已关闭时、`blocker:<key>` 在被引用的卡点存在且已解除时标为 resolved；编号不存在、是 PR、
    本轮没读到或被引用的卡点不存在时保持等待，并记入本轮错误。写入解除结果时，若卡点在巡检读取后被重新登记（`updatedAt` 或等待条件
    变了），保留新的登记，巡检报告也不列为已解决。巡检每轮的 GitHub 读取对同一请求只发一次，失败的也不重发（PR 合入提交与 compare 另走
    `gh api --cache 5m`）；任一读取遇到 401 或配额耗尽后，本轮不再发出读取，未读的卡点记入本轮错误。等部署的 Issue 用 `deployed:`，不挂在 `deploy-<目标>` 上。
    `event` 由 `--check-at` 或登记后 24 小时触发。通知只列该会话负责的等待 Issue，同一 Issue 距上次不足 24 小时不再写同一复查，
    交接后也沿用这段去重。完整人工事项按[人工事项](../../.agents/skills/deliver/HUMAN-ASKS.md#到期与复查)处理。有效答复期限
    一旦到达，按原有期限通知继续处理；未解除时每 24 小时最多提醒负责会话一次。显式人工复查按 Issue 和复查时间记一次回执，
    交接沿用回执。旧格式无法区分明确与默认时间，存量时间只复查一次，已有且仍有效的旧投递回执计作这一次。
    人工通知在取件时核对事项、当前触发条件与负责关系。答复或期限变更后，旧到期指令失效。人工复查与到期通知按各 Issue 保留未读及有效期，
    交接后只交付新负责会话接手的 Issue。
  - 没有等待条件的卡点不推送给用户，每天给它的负责会话写一条补登记通知。巡检写入本轮的解除结果后重新读取卡点，本轮或之前已解除、
    已补登记的卡点不再提醒。
- GitHub 读取按轮复用完整的预览 workflow 分页结果，各槽位单独判断。认领缓存用每批最多 50 个 Issue 和每次最多
  100 个评论节点的 GraphQL 查询复核，超出节点用额外的有界查询。计数、最新评论或缓存节点变了，或节点未能确认时，
  逐票用 REST 读取完整评论。接替前的强制 fresh 回读仍走权威评论读取，缓存只保留认领字段。
- 巡检按需取部署证据。排队、失败和版本回读判断仍需要完整工作流分页，失败通知仍需对应 job、步骤和日志中的错误码。
  生产卡点沿用写入顺序和成功时段判断，显式 `deployed:` 等待仍要读实际写入回执、PR 合入提交和 compare。
  `queue-status`、Daily、发布与验收可照常读取完整排查结果。
- 用 `node --test tests/dev-agents-patrol-run-github.test.mjs tests/dev-agents-patrol-run-owners.test.mjs` 复查隔离计数。
  五个预览目标、两轮、无显式部署等待的同一组模拟输入，`gh` 进程由 32 次降至 6 次，排队发现一致。12 个 Issue、
  120 个未变缓存评论节点的一轮由 3 次读取降至 2 次，逐票评论读取由 2 次降为 0 次。测试只使用模拟 GitHub、临时状态和会话替身。

- 人工事项（`human-*` 卡点，见 [ADR-0062](../adr/0062-blockers-declare-a-wait-condition.md) 与
  [ADR-0064](../adr/0064-human-asks-are-written-for-the-user.md)）：推送内容依次为请求（带 Issue 与原因）、推荐答案、不做会怎样、
  是否可回退与答复期限、key 和答复方式（在任意会话执行 `state.mjs answer <key> "<答复>"`：记下答复原文与来源，标为 resolved，
  并通知等它的 Issue 的负责会话；不存在、已解决或不是 `human-*` 的 key 被拒）。
  - 用户本人的，推送一次；到期时再推送一次：有答复期限的写明已按推荐执行、回复可否决，以及否决方式（在任意会话说出否决，由该会话用
    `state.mjs notify` 交给负责会话）；没有答复期限的（不可逆操作、身份动作和其他不可回退的决定）在登记 24 小时后提醒，不按推荐执行。
  - 外部方的，首次推送一次，之后每 72 小时没有更新再推送一次；答复期限不改变这个间隔，到期也不按推荐执行。
  - 没有按 ADR-0064 写全（缺推荐答案、不做会怎样、考虑过的绕过方式或是否可回退，请求超过 80 字或主要由编号、哈希、运行 ID 组成），
    或没有声明等待条件的 `human-*` 卡点不推送，每天给它的负责会话写一条补登记通知，写明缺了什么。
- 负责会话被服务端封禁（最新 rollout 的最后一次 turn 以封禁错误结束）：给人一条提示，写明会话和它负责的 Issue，
  Issue 集合变化时再发；不做其他处理，它负责的 PR 与卡点发现也不逐条转给人。
- 负责会话的工作目录已不存在（rollout 最后一个回合的工作目录被删除，例如所在的 worktree 已被清理）：给该会话一条通知，写明目录、
  它负责的 Issue 和处理方式（`cd` 到仍存在的 worktree，或从最新 main 新建一个），同一目录只发一次；目录仍不存在时每轮巡检结果都保留
  这条发现，并在 [Daily 汇总](../../.agents/skills/deliver/DAILY.md#验收轮)列出。
- 生产与 p1 的部署：失败、被取消且没有排队、镜像同步未成功，或排队超过 60 分钟、运行超过 90 分钟的写入。目标有未解决的
  `deploy-<目标>` 卡点时随卡点发给登记方（见上文）；没有时只记入巡检结果，不发给会话，也不推送给人，生产部署链失败由
  [Daily 验收会话](../../.agents/skills/deliver/DAILY.md#每次唤醒)自己读取后派发布 Agent。
- 全局：GitHub 凭证失效或配额用尽，磁盘清理后可用空间仍不足 50 GiB，macOS 的 launchd 环境设置了 `CODEX_CLI_PATH`
  （第三方 bridge 借它接管 Desktop 的 app-server，`codex_app` 工具和 Chrome 扩展会失效）。
  - 磁盘不作为卡点：可用空间不足 50 GiB 时，巡检从它的 checkout 执行一次 `cleanup.mjs --apply`（只删除安全项，见下文清理一节；
    `--dry-run` 与本轮 GitHub 不可用时不执行），巡检结果的 `cleanup` 写明删除、删除失败与保留的项，以及清理前后的可用空间。各会话照常
    新建 worktree、构建镜像和启动本地集群，不为磁盘登记卡点或人工事项。清理后仍不足 50 GiB 时给人一项，不发给会话：按 ADR-0064
    写明请求、清理结果、剩下要人确认的项（清单保留的项与删除失败的项，例如有未提交改动或未合入的 worktree，最多列 10 项）、
    推荐步骤、不做会怎样、巡检为什么不能自己删、不可回退且没有答复期限。用户还没收到这一项时清理本身失败（例如 git 或 gh 调用报错），
    同样给人一项，写明失败原因与推荐步骤（运行 `cleanup.mjs` 查看清单和报错），可回退且没有答复期限；已经送达后某一轮清理失败时保留原项。
    可用空间回到 50 GiB 以上后撤回：本项从巡检结果中消失，
    送达记录遗忘，再出现时重新送达；没有执行清理的一轮（`--dry-run`、GitHub 不可用，或送达后清理失败）保留已送达的记录。
- Codex 唤醒：有未 resume 的唤醒仍在 Codex 队列里（读不到队列时按仍在算），或用 `codex://` 深链接打开线程 5 分钟后的巡检读到
  唤醒仍在队列里（只计 active 或 idle 的 Codex 会话）：给人一项，按 ADR-0064 写明请求、等待的会话（带它负责的 Issue）、唤醒排上的
  时间与是否打开过深链接、推荐步骤（在 Codex Desktop 打开这些线程，Codex CLI 的线程用 `codex resume <线程 ID>` 重新打开）、不做会
  怎样、可回退且没有答复期限；等待的会话变化时再发。没有在等的唤醒后撤回：本项从巡检结果中消失，送达记录遗忘，再出现时重新送达。
  巡检不启动 daemon、不重启 Codex Desktop、不改 Desktop 的启动环境，也不写 `queue_1.sqlite`。

发现按 Issue 的负责会话写成通知。负责会话以[工作流 Spec §5.3](../architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)
的认领链为准，本地 `owners.json` 是它的缓存：

- 每轮读取缓存中的 Issue、卡点在等的 Issue 和 open Agent PR 的主 Issue：是否关闭，以及正文与全部认领评论。认领评论缓存在
  `cache/claims-<n>.json`，只存 §5.3 判断用的字段（评论数、最新一条评论的 node ID，以及每条认领评论的 node ID、交接块的两个值、
  作者关联、作者类型与 ID、创建与更新时间），
  不存评论正文，旧格式的缓存文件在下一轮删除；评论数与最新一条评论不变、且同一次读取回读到每条缓存评论的更新时间都没变时用缓存，
  有新评论（包括删掉一条再发交接）、评论被编辑或删除时重读。`--dry-run` 不写缓存。
- 认领链与缓存不一致时按认领链发通知并修正缓存。例外：缓存中的会话比认领链指向的会话更能推进（active 胜过 idle，idle 胜过
  blocked、已归档、找不到或非 Codex 的会话）时，继续按缓存发通知、不发起接替，并提示该会话按 deliver 第 3 步补发交接评论。
  读到的 Issue 没有有效认领时视为未认领：缓存中的会话仍能推进（active 或 idle）就继续负责，并提示它补发首次交接评论
  （`Handoff-From: none`）；否则从缓存删除，不发起接替。巡检报告的 `owners.corrected` 只列实际写入的修正。
- 已关闭的 Issue 从缓存删除，不参与通知、唤醒、接替和封禁提示；不负责任何未关闭 Issue 的会话不收全局广播。只有 GitHub 明确回答
  已关闭或不存在（`NOT_FOUND`）的 Issue 才算未打开；部分响应中没有读到的 Issue、认领评论读取失败的 Issue 只影响它自己：本轮按缓存
  发通知，记入本轮错误。整次读取失败时本轮按缓存发通知，不做接替、封禁提示和唤醒，记入本轮错误。
- 会话状态（active、idle、blocked、gone、unknown、missing）只有一套判断，`state.mjs owner <n>` 输出负责会话与它的状态。
  缓存里没有该 Issue 时，`state.mjs owner <n>` 与 `state.mjs notify <n>` 先从 GitHub 读取一次它的 §5.3 认领并写入缓存。
  存活按租约判断：hook 在每个事件（SessionStart、PreToolUse、UserPromptSubmit、Stop）为当前会话续约，写
  `leases/<会话 ID>.json`，租约时间即最后一次 hook 事件的时间；2 小时内续过为 active，否则为 idle。排进队列的消息和通知
  不续约。状态目录里还没有任何租约时（hook 未登记），Codex 线程按 rollout 中最后一个回合事件的时间判断（排队不写回合
  事件，末尾最多读 64 MiB），找不到回合事件时为 idle；读不了 rollout 时沿用上一轮巡检读到的回合时间（`patrol/turns.json`），没有时按 rollout 的最新写入时间，读取出错不改变会话状态；有了租约后，没有租约的线程为 idle。过期的租约不删除，仍负责 Issue 的会话显示 idle 而不是 unknown。Kiro 等非 Codex 会话用
  `state.mjs renew --session <id>` 续约，从未续约时为 unknown；巡检只唤醒 Codex 线程。

巡检只将以下几类合成一条消息，经 `--notify` 命令发给用户本人。发送方式见[通知用户本人](#通知用户本人)。

- 人工事项、封禁提示和全局条件。
- 接替没有生效：请求或对话超时，或者同一 Issue 24 小时内第二次需要接替。会话按 rollout 文件名中的线程 ID 识别，续写分段
（`<线程 ID>_<分段 ID>.jsonl`）和压缩的 `.jsonl.zst` 都算，活动时间取其中最近的修改时间。同一事项同一状态对每个会话、对人都只送达一次，状态变化或
消失后再出现时重新送达；GitHub 仍在计算可合并状态（`UNKNOWN`）的 PR 本轮跳过，已送达记录保留；这期间 PR 卡点也不会被判为已解除。最近一次结果写在本地状态目录的 `patrol/last.json`。

巡检每轮重算发现。会话还没读到的巡检通知，状态变化时被新状态替换；发现消失或不再发给这个会话时撤回，撤回与遗忘送达记录用同一条规则：
只撤回本轮读到的范围、不在 `UNKNOWN` 等待中的项。只撤回 active 或 idle 会话的通知，已归档、找不到或被封禁的会话的通知留到接替完成时
转交；其他会话经 `state.mjs notify` 写的通知不撤回。`--dry-run` 的报告列出将写入与将撤回的通知和将唤醒的会话，不写任何文件。

卡点标为 resolved 后（巡检自己解除，或会话执行 `state.mjs blocker update <key> resolved`），巡检给在等它的 Issue 的负责会话各写一条
解除通知，只写卡点、解除结论和该会话负责的等待 Issue，不指定要做的工作。解除后 24 小时内可发布给本轮首次核实的 Issue。
超过该窗口只核对已入箱的未读份额，保持各自有效期，避免重新发布或延长有效期。跳过
已关闭的 Issue，以及已归档、找不到或不是 Codex 线程 ID 的会话。普通解除通知沿用解除后有活动时跳过的规则；
已核实的交付接续按精确发布回执去重，会话活动不影响通知资格。单项巡检解除使用 `resolved-<卡点>`，
同一组接续使用 `resolved-delivery:<事件>`。单项等待关联多个 Issue 时，分轮核实只合并同一登记中仍未读的 Issue，
按实际投递或交接范围生成正文并保留各自有效期。转交收件箱与发布回执共同提交，回执绑定接手方的负责期间、Issue 和解除版本。
普通通知也保存绑定接手负责期间的转交回执。发布同发送方、Issue 和话题的纠正时，同时记录已观察到的旧版本；
即使纠正已取走或 Issue 再次交接，旧版本仍可按该记录撤回。普通通知和自然事件复查的转交回执也绑定原箱的具体份额；
接手方尚未取件的份额可再次转交，已取件时原箱残留不会重新入箱。实际复查仍独立记录。
转交写入失败时，原箱保留该未读份额，后续巡检核对当前认领后重试。仅有旧格式或没有实际转交时，
保留通知并由巡检判断后续投递。后续独立登记保留各自通知。复查与补登记通知的 key 分别是
`check-<卡点>` 和 `unclassified-<卡点>`，同 key 的未读通知被新的替换，24 小时后过期；卡点重新
登记、解除或该会话不再负责等它的 Issue 时，未读的那条按上一段撤回。

对于自然事件，巡检按卡点登记、原通知、会话和 Issue 记录复查状态。通知仍在有效收件箱时显示待收件。hook 实际取走对应通知时才记录
收件时间。取件写入失败时保留未读供原命令重试或下一次回合 Hook 处理；收件箱更新已生效时，从已准备的记录恢复对应的收件时间。
过期、撤回、转移、缺失和旧版收件都没有收件证据。解除或更改登记后，旧通知失效。等待事实与复查时间相同时，保留原登记和收件记录。
等待事实或复查时间变化时写入新登记，按新登记核对通知及去重，已到复查窗口时当轮通知。时区统一后按毫秒比较。一个会话后来加入其他等待 Issue 时，每张票原有的未读复查和有效期照常保留。巡检和收件 hook 都检查本地登记与负责关系。未读原通知随实际交接的 Issue 转交，
沿用原登记与过期时间。接手会话自己的复查通知与回执继续独立记录。

当前负责会话收件并完成核对后，用同一 Issue、卡点及结论重报一次，省略 `--check-at`，登记此次已复核，并保留原复查时间及 24 小时兜底。
其他 Issue 的未读、收件及复查状态单独跟踪。使用 `--wake` 时，已收件至少 30 分钟且未复核、登记仍在等待且 Issue 的当前认领明确归原会话时，
巡检可以给停着的原会话补一条内部提醒。
每次原通知在其有效期内最多补一次，写入后沿用现有唤醒合并和发送结果未知保护。巡检只保存脱敏标识和时间，复查状态额外保留 24 小时
供回读。首次到点和收件补提醒使用相同的行动指引。

通知要等会话下一次有动作时才注入，已经停下的会话收不到。`--wake` 补上这一点：本轮给一个会话写了解除、复查或补登记通知，或需派评审、
检查已结束的 PR 发现，或需要它处理的部署链发现（见上文 `deploy-<目标>`）时，按下一段 `state.mjs notify` 的规则给它排一条不带内容的唤醒，一轮每个会话最多一条；排唤醒失败记入本轮错误，
重排条件取决于发送路径；未 resume 的唤醒不记入错误，由之后一轮的 Codex 唤醒一项报给人。排队期间状态变动时，
会话的 hook 注入当时有效的通知。

旧流程用 `state.mjs notify` 写入本地通知，当前会话交接只用 [GitHub](../../AGENTS.md#交付方式)。
旧通知以发送方、Issue 和可选的 `--key <话题>` 为键，同键新通知替换未读旧通知，因此每条记录写完整状态。
通知缺省 24 小时（`--ttl <小时>`，最长 168）后过期丢弃。话题与内容一样经凭证检查才写入本地状态。
`notify` 的通知和巡检按 Issue 负责关系发的通知记下它们关于哪些 Issue。`state.mjs own <n> --session <新会话> --force` 换掉负责会话时，原会话
关于 #n 的未读通知转给新会话：只关于 #n 的从原会话移走，同时关于原会话其他 Issue 的两边都留；新会话自己发给原会话的不转回，留在原会话。
命令输出的 `moved` 是转过去的条数；转交失败时负责关系照样生效，输出带 `moveError`。
负责会话停着时，巡检与 `state.mjs notify` 共用一套规则。唤醒只包含入队时的未读条数、标记 token 和原有提示。

- 本机标准安装的 macOS Orca 可直接用于唤醒，巡检进程可以在 Orca 外运行。先确认 Codex rollout 来自 Orca 主线程，再以线程 ID
  执行 `orca agent show <线程 ID> --environment local --json`。Orca 1.4.309 返回 `agent_provider_id` 时，按固定格式
  提取唯一 Orca 地址。用同一本机运行时按地址回读，确认聊天只有一个在场位置，且为本机 Codex chat。再只读核对 Orca
  `agent-session-domain.db` 里的当前绑定。清空聊天可能保留历史别名，每次都重查当前绑定。发送使用 `orca agent send`
  和 `--environment local`，每条 CLI 调用限时 5 秒。
- 发送前找不到可确认的 Orca 聊天时，走原有 `codex queue --resume` 路径。没有匹配的本机应用或版本时也走 Codex 路径。
- 已核实的 Orca 聊天正在跑回合时，由 hook 收取通知。刚通过最后一次 `Stop` 的线程可能仍显示 `working`。这时以本地 Stop 标记
  和 rollout 为准。如果 Stop 后没有新的进行中回合，仍可排唤醒。

Orca 唤醒的标记位于状态目录的 `notice-wakes/<Codex 线程 ID>.json`，以 `transport: "orca"` 标识。先写 `sending`，再在
启动 CLI 前核对原线程绑定。该次检查无法确认绑定时，将同一标记改回 Codex 路径再排唤醒。收到有效回执后再次核对原线程绑定，
绑定一致才更新为 `accepted`。发送中改绑或回读不明时记为
`unconfirmed`，保留可用的请求 ID。Orca 1.4.309 的 `agent send` 按聊天 ID 入队，无法传入预期的 Codex 线程 ID。
两次核对之间仍可能清空并复用该聊天 ID。见 [Orca CLI](https://orca.dev/docs/cli/reference#agents-by-id)。

受理后消息可能仍在 Orca 内等待。只有原线程的 `UserPromptSubmit` 收到同一 token 才确认消费并清除标记。其他线程收到可从标记确认的
Orca 唤醒时，本仓库的 hook 会在读取通知前拦截，缺失工作目录的既有例外也适用。普通 prompt 仍可取走该线程的未读通知，旧 token 保留新标记。
见 [Codex UserPromptSubmit](https://developers.openai.com/codex/hooks#userpromptsubmit)。

核查 Orca 唤醒时，`refused` 表示明确拒绝，`unconfirmed` 或留存超过 5 分钟的 `sending` 表示结果未知。标记保留时间、Orca 聊天 ID
以及可核实的请求 ID，通知仍按原期限保留。拿到请求 ID 时，可用 `orca agent wait <requestId> --timeout 5 --environment local --json`
只读核查。没有请求 ID 时，在对应的聊天查看原唤醒 token 是否已出现。仍待确认时，在原会话开始普通回合即可让 hook 注入有效通知。
只有独立确认唤醒已处理完或确实未受理，且发送已结束时，才可手动清理同一 token 的标记。Orca 路径上的标记不会因为 Codex 队列为空、
发来新通知或旧通知过期而重排，也不会转投 Codex 队列。

Codex 路径仍按原有规则管理唤醒标记。匹配同一 token 的回合会清除标记。唤醒仍在
Codex 队列里（只读查询 `$CODEX_HOME/queue_1.sqlite`，不写入）时不再排第二条，不论等多久。`codex queue` 失败、超时或被杀时
唤醒可能已经入队，标记保留为待核实；发送中途进程退出、超过 5 分钟的发送标记同样处理。`codex queue` 只在控制 socket
（`$CODEX_HOME/app-server-control/app-server-control.sock`）存在时带 `--remote`；它以 0 退出、但 stderr 说明消息已入队而线程
未能 resume 时，按线程来源（rollout 第一行 `session_meta` 的 `originator`）处理：Codex Desktop 的根线程（不是 subagent）执行一次
`open "codex://threads/<线程 ID>"`（`CODEX_OPEN_BIN` 可替换 `open`），让 Desktop 打开并订阅该线程、取走排着的唤醒，成功即记为
已排唤醒（标记记下打开的时间，`notify` 输出 `opened`），失败记为未 resume；其他线程（Codex CLI 等）不打开深链接，记为未 resume。
未 resume 的唤醒不算排上（`notify` 输出 `unresumed`，原因以 warning 的第一行开头），消息留在队列里，巡检把它报给人（见上文发现
列表的 Codex 唤醒一项）。未 resume 的唤醒仍在队列里或读不到队列时同样不排第二条，它开始的回合照旧清除标记。
唤醒不在队列里时，rollout 记录了标记之后开始的回合、且该回合仍在进行（读不到 rollout 时按仍在进行算）就等该回合的 hook，不重排；
该回合已结束而标记仍在（它的 hook 没有运行或没有清除标记）时标记已陈旧，没有记录（被用户在 Codex Desktop 移除，或没有入队）时唤醒已丢失，这两种都由下一条通知重排一条。
用户自己输入开始的回合在唤醒已不在队列时也清除标记。读不到队列时不重排。负责会话正在跑回合（rollout 末尾最多读 64 MiB，
最后的回合事件是开始；更长的回合按仍在运行处理）时
不排唤醒，由工具前置 Hook 提示取件，或由 `Stop` 注入：`Stop` 已请求过再跑一轮（`stop_hook_active`）时，只在又有未读通知时再请求一轮注入它们；
`Stop` 不再请求时记下会话已停，之后到达的通知不等 rollout 写入回合结束就排唤醒。内容在回合里由 hook 注入，
因此排队期间状态变了也不会送达旧内容。负责会话已归档、找不到或不是 Codex 会话时不排唤醒，通知留在本地。
`state.mjs inbox [--session <id>]` 列出某会话未读、未过期的通知，在 Codex 会话里省略时取本会话。已经排进 Codex 队列的旧消息
由用户在 Codex Desktop 处理。

旧巡检的接替记录仅供对账（见[适用性](#适用性)）。旧流程先把请求写进 `patrol/takeover-waiting.json` 等 30 分钟。
租约过期且通知积压时，原因写「租约过期且有积压通知」。
等待期间按下列规则复查。
其间有会话按 §5.3 认领了这些 Issue（例如用户刚开的会话执行了 `/deliver #N`），原会话不再算失效，请求随之取消。30 分钟内
有过 §5.3 认领（交接评论或 Issue 创建）的 Issue 不进请求，认领满 30 分钟后再纳入。写入前巡检重新读取这些 Issue 的认领（不用评论缓存）与本地
负责关系，只有读到 Issue 正文、Issue 作者的类型与 ID 和认领评论才算读到：仍全部归原会话、30 分钟内没有新认领时，才把请求移进 `patrol/takeover.json`，否则本轮继续等待；重新读取失败时
本轮不移；某一轮读不到 Issue 时，已移进 `takeover.json` 但还没开出对话的请求退回 `takeover-waiting.json`。移进的请求包括：原会话、原因、Issue 列表，以及给新会话的完整 prompt（沿用原会话的 goal，列出原会话积压的未读通知摘要，最多 10 条，接手方式按
[deliver](../../.agents/skills/deliver/SKILL.md#3-接手)）。heartbeat 开对话前先执行 `patrol.mjs --takeover-check <原会话>` 再核对一次，退出码为 0 时它输出一行 JSON，heartbeat 只用其中的 prompt 以 `create_thread` 新开对话，再执行
`patrol.mjs --takeover-done <原会话> <新对话>` 记下；新会话认领这些 Issue 后请求完成，原会话未读的通知在完成的那一轮转给接手这些 Issue 的会话。请求处理期间，这个会话的 PR 与卡点
发现不转给人。请求移进 `takeover.json` 或对话开出 60 分钟后仍未被接手，或同一 Issue 24 小时内第二次需要接替，转给人一项。

旧 heartbeat 的登记方式见 [Setup](../../.agents/skills/deliver/SETUP.md)，不重新登记巡检或改用系统定时器。
机器资源不足时，调度者安排清理 bot 的依据见 [AGENTS.md「交付方式」](../../AGENTS.md#交付方式)。

清理用 `node scripts/dev-agents/cleanup.mjs [--kubeconfig <文件>]`：它扫描 worktree、本地分支与对应 PR 的状态，以及集群中的
namespace 和 PVC，默认只输出清单。`--apply` 只删除没有未提交改动、3 天内没有切换或提交、对应 PR 已合入（或提交已在
main 中的 detached checkout）的 worktree，已合入 PR 且提交一致的本地分支，以及目录已不存在的 worktree 记录；未归档、7 天内
有活动的 Codex 会话最后一个回合的工作目录（等于或位于该 worktree 内）始终保留，因为工作目录不存在时 Codex 启动不了它的 hook。这些安全项
不逐次等用户确认。旧巡检在可用空间不足 50 GiB 时执行 `--apply`（见上文全局一项）。namespace 与 PVC 只列出，删除需要人确认，
生产与预览 namespace 不会出现在清单中。

本地状态（进度、Issue 负责关系、卡点记录）用 `node scripts/dev-agents/state.mjs --help` 查看用法，目录默认
`~/.local/state/dev-agents/agent-infra`，只写脱敏内容。

PR Gate 的跳过理由见该 PR 的 GitHub Actions Summary。复现性质测试时，在对应提交使用
`PROPERTY_SEED=<seed> node scripts/gate-properties.mjs full`。也可以用 `node tests/properties/run.mjs <样本文件>` 回放失败输入。
用 `node deploy/release/queue-status.mjs <Actions 运行编号>` 回读单个运行及候选。
从 [release 第 1 步](../../.agents/skills/release/SKILL.md#1-读目标状态)查看目标队列和实际部署。
脚本的发现文案供巡检定位，预览源按 release 第 4 步选，PR 覆盖按第 5 步逐一核对。

### p3 单次发布的双侧核对

[#6045](https://github.com/AgoraIO-Extensions/agent-infra/issues/6045) 的软件先独立合入。原上线负责人核实受信主线入口已更新、原组只读准备已结束，
再从原发布组创建唯一的本机独立 Codex 发布任务，等待单独的许可 PR。原工作流、CI、队列、Environment、RBAC 和
[发布回执](../../.agents/skills/release/SKILL.md)仍逐项核查。旧单、重试、续办及 #6047 的对照提示均无发布权。

1. 正式 Worker 在本仓工作树根目录用普通 Bash 工具单独执行一次 `true # agent-infra p3 6045 binding`。
   原 PreToolUse 先判定，再在附加提示中给出 `p3 binding` 与指纹。Shell 自身不生成指纹。
2. 上线负责人在原派单聊天中从受审主线根目录执行 `node scripts/dev-agents/p3-caller.mjs --verify-source`。
   [核对程序](../../scripts/dev-agents/p3-caller.mjs)从本机 Orca 的 `status` 核实调用者，按 `worker-list`、`dispatch-show`、
   `agent show`、`task-list` 和 `worker-show` 核对唯一在场位置、创建聊天、发布 Run、当前 Task 和 Dispatch。
   派单方须是实际创建者，Worker 须是实际受派者。只读投影当前原生绑定的 `adopted_native_id` 并反查唯一聊天，
   Worker 侧还须等于回调 `session_id`。终端创建回执中的 Orca 会话号不能填在线程位置。
3. 指纹为以下有序数组经 `JSON.stringify` 后 UTF-8 字节的 SHA-256 小写十六进制，无尾换行。
   依次取 `creator_orca_session_id`、`run_id`、`task_id`、`id`（Dispatch）、`assignee_orca_session_id`、
   `adopted_native_id`、`worktreeId`、`assignee_handle`、`dispatched_at`（UTC 原串）。
   双侧结果须相同。无提示、`unverified`、多项、缺页、超时或冲突均停止。仅共享指纹和核对结论。
   独评用 `node --test tests/dev-agents-p3-release.test.mjs` 复算[合成向量和声明](../../tests/dev-agents-p3-release.test.mjs)。
4. 原上线负责人核对原组、正式用途及[交接范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-7961847925)。
   许可 PR 只首次添加 `.github/p3-release-6045.json`，按 [reviewedPermit](../../scripts/dev-agents/p3-release.mjs) 的
   `expected` 字段顺序用两空格缩进和一个尾换行，`bindingSha256` 取本次双侧实核值。走[同头独评与合入](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。
   每次从 GitHub 重新读取受保护 main 和唯一新增记录，核对合入 PR、受评 head 的 PR Gate 及同一文件 blob。
   从首次合入时间和派单开始时间的较晚者起计 24 小时。删去记录即撤销，变更或恢复旧记录、任务结束、撤权或改绑均拒绝。
5. 只在原受保护 `deploy-preview.yml` 的原生 API 入口按 [p3Request](../../scripts/dev-agents/p3-release.mjs) 的固定参数逐步提交。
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

新的镜像摘要由发布 Agent 在私有部署仓库单独用于 `agent-infra-deploy`。回读实际 Pod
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

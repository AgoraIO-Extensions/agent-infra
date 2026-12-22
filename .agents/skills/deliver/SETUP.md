# 本机设置

旧巡检已按[工作流 §6](../../../docs/architecture/SPEC-ai-native-development-workflow.md#6-本地实现与验证)停用。
下文仅供核对旧配置，不执行巡检设置或恢复定时任务。当前手动交付见 [deliver](SKILL.md)。

旧巡检的 heartbeat 挂在 Codex Desktop 的专用对话上。
巡检的行为和 hooks 的入口见[开发 Harness](../../../docs/agents/development-harness.md#codex-hooks)。

## 1. 探查

只读，逐项记下结果：

- 工具：本对话能否调用 `automation_update`、`list_projects` 和 `create_thread`。不能调用时停下，请用户在 Codex Desktop 新开对话再执行 `/deliver setup`。
- 本对话 ID：`printenv CODEX_THREAD_ID`。
- main checkout：已有 hooks 指向的 checkout 位置；它是否干净、是否停在 `origin/main` 的 detached HEAD；本地 `main` 分支是否落后
  `origin/main`（`git merge-base --is-ancestor refs/heads/main refs/remotes/origin/main` 成立且两者不同）。命令一律写完整引用，
  避免名为 `origin/main` 的本地分支遮住远端跟踪引用。
- hooks：`$CODEX_HOME/hooks.json`（默认 `~/.codex/hooks.json`）里 `SessionStart`、`PreToolUse`、`UserPromptSubmit`、`Stop`
  是否都指向 `<checkout>/scripts/dev-agents/hook.mjs`。
- 定时任务：`automation_update` 查看是否已有名为 `agent-infra 巡检` 的任务，记下 id、目标对话和状态。
- 命令：`command -v node gh git codex` 都有结果。`codex` 用于唤醒。
- 按用户级共享信息确认发给用户本人的命令，只读检查它是否可用以及是否从 stdin 读取正文。见[通知用户本人](../../../docs/agents/development-harness.md#通知用户本人)。
- 旧任务：macOS 上 `launchctl list | grep -i agent-infra` 列出的巡检或唤醒任务。
- 状态目录：`node <checkout>/scripts/dev-agents/state.mjs --help` 第一行给出的目录。

完成条件：每一项都有结果。

## 2. 逐节确认

按下列顺序逐节问用户，一节得到回答再问下一节。每节先给推荐答案，让用户一个字就能接受；探查结果已经符合推荐的节直接跳过。

- **A. main checkout**：推荐仓库同级目录下的 `agent-infra-main`，干净，停在 `origin/main` 的 detached HEAD。已有 checkout 停在
  分支上时，推荐 `git switch --detach refs/remotes/origin/main`；有未提交改动时只报告，不改动它。本地 `main` 落后时，推荐 checkout 已 detached
  后更新一次本地 `main`：Desktop 新建对话会切到本地 `main`，运行的是其中的 hook，它包含刷新规则才能把 checkout 恢复为最新
  main。本地 `main` 有 `origin/main` 之外的提交时只报告。
- **B. hooks**：推荐按开发 Harness 的四个入口登记，合并进已有 `hooks.json`，保留其他条目。
- **C. 巡检**：推荐 heartbeat，每 15 分钟一次，目标为本对话。
- **D. 通知**使用用户级共享信息指定且可用的发送命令，从 stdin 接收脱敏正文。没有可用命令时省略 `--notify`，保留待办并在当前对话说明原因。
- **E. 旧任务**：推荐在首次 heartbeat 巡检成功后卸载并停用（`launchctl disable`，登录后也不再加载，plist 原样保留）探查到的
  旧巡检和唤醒任务。

完成条件：每节都有用户确认的答案。

## 3. 写入

已有的条目原地更新，不重复创建。

1. A：checkout 不存在时从本仓库的 origin `git clone`，再 `git switch --detach refs/remotes/origin/main`。确认更新本地 `main` 时，在 detached
   的 checkout 中执行 `git fetch -q --show-forced-updates --no-write-fetch-head . refs/remotes/origin/main:refs/heads/main`：
   git 只接受快进，本地 `main` 在确认期间有了新的独有提交，或被其他 worktree 检出时会拒绝，此时只报告。
2. B：合并写入 `hooks.json`，写完回读确认是合法 JSON，原有其他条目仍在。
3. C：调用 `automation_update`。已有任务用 `mode: "update"` 和原 id，否则用 `mode: "create"`；`kind: "heartbeat"`、
   `destination: "thread"`、`targetThreadId` 为本对话 ID、`name: "agent-infra 巡检"`、`rrule: "FREQ=MINUTELY;INTERVAL=15"`、
   `status: "ACTIVE"`。使用下面的 prompt。D 有可用命令时，用指定命令替换 `<发送命令>`，由巡检把脱敏正文从 stdin 传给它。
   否则从 prompt 中移除整个 `--notify '<发送命令>'` 参数。

   ```text
   运行 node <checkout>/scripts/dev-agents/patrol.mjs --refresh --wake --notify '<发送命令>'，汇报输出的第一行。
   即使退出码为 0，也要检查输出的“通知”行。若有需要人处理的事项未发送，保留待办并在当前对话补充脱敏后的原因。
   若 <状态目录>/patrol/retire-launchd.txt 存在且本次巡检退出码为 0，对其中每行的 label 执行
   launchctl bootout gui/$(id -u)/<label> 和 launchctl disable gui/$(id -u)/<label>，再删除该文件。
   先读 <状态目录>/patrol/takeover-waiting.json（文件不存在视为空）。逐项核对带 creation 且未回写对话 ID 的请求。
   <原会话ID> 取该项的键，<创建操作ID> 取 creation.id。在本巡检对话中按该操作 ID 与 creation.startedAt 找到原巡检回合，
   核对原 create_thread 调用与结果。
   - 确认已创建，<原对话ID> 取原调用返回的 threadId 或 clientThreadId。执行以下命令。
     node <checkout>/scripts/dev-agents/patrol.mjs --takeover-done <原会话ID> <原对话ID> <创建操作ID>
   - 有证据确认未调用或确认调用未产生对话时，执行以下命令。
     node <checkout>/scripts/dev-agents/patrol.mjs --takeover-not-created <原会话ID> <创建操作ID>
   - 结果未知（包括原回合不可读、调用超时或缺少回执），保留原操作供后续核对，不得再次调用 create_thread。
   再读 <状态目录>/patrol/takeover.json。逐项处理没有 dispatchedAt 和 completedAt 的请求。
   先运行 node <checkout>/scripts/dev-agents/patrol.mjs --takeover-check <原会话ID>。退出码为 0 才可尝试创建。
   保存返回 JSON 的 creationId 作为 <创建操作ID>，用 list_projects 找到 <checkout> 所在的项目，
   用 create_thread 在该项目新建一个 worktree 对话，prompt 原样使用这行 JSON 的 prompt。
   当轮也按同一规则核对。取得原对话 ID 就回写，确认未调用（例如项目查找失败或工具不可用）或确认没有对话才释放，
   结果未知时保留原操作，留给后续巡检核对。
   然后结束本轮。其它发现已按负责关系通知到各会话。
   ```

4. E：确认卸载且探查到旧任务时，把它们的 label 逐行写入 `<状态目录>/patrol/retire-launchd.txt`。

完成条件：A、B、C 已写入并回读一致；E 的文件已写入或无需写入。

## 4. 验证

1. 用 `automation_update` 回读任务：状态 ACTIVE、目标为本对话，rrule 和 prompt 与第 3 步一致。
2. 手动运行一次 prompt 里的巡检命令：退出码为 0（2 表示有读取失败，按输出的“未完成”项排查后重跑），
   `<状态目录>/patrol/last.json` 的 `at` 是本次运行时间。按 prompt 检查“通知”行并报告发送问题。

完成条件：两项都通过。向用户汇报写入了什么，并说明首次 heartbeat 会在 15 分钟内于本对话运行，成功后按 E 卸载旧任务。

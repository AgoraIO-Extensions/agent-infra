# 交互式验收命令

从受保护派单的 App 工作区执行，传入已选部署根和环境。安装与集群复核使用调用方提供的
`AGENT_INFRA_KUBECONFIG`。命令在首次目标核对前固定该路径对应的文件，并在每次目标核对及交付 Owner
前检查同一文件。支持 `p1` 至 `p5` 和 `prod`。

```bash
node deploy/ack/acceptance-command.ts --deployment-root "$deployment_root" --env "$environment"
```

默认执行 Codex、Claude、OpenCode 和 Pi。用 `--templates codex,pi` 选择子集，
用 `--templates none --features files,skills` 单独验文件与 Skill。`--browser` 追加浏览器会话，
且需要模板旅程。`--keep-agents` 保留本轮 Agent。`--stop-agents` 只停止所选环境中符合原前缀、
属于当前 Owner 的独有 Agent。`--task-api` 仍由独立 Task 命令运行。

模板的候选预览与提交共用该申请的幂等键与 Owner Web 会话。管理员按正常 Web 流程审批，命令轮询原申请，
并在发起会话前核对同一 Agent 已就绪。p3 同时验四个模板与功能时，文件或 Skill 使用同次通过的 Codex Agent。
申请提交结果未知时，从 Owner 的申请历史核对原操作。具体行为见[模板申请与就绪](ACCEPTANCE-TEMPLATE-AGENT.md)。

p1 固定用受保护 main 派单工作区与通用 chart。p2–p5 和生产在 OIDC 登录或模板浏览器验收需要 Playwright 时，
由受保护调用方传入独立的 `AGENT_INFRA_SOURCE_WORKTREE` 与 `AGENT_INFRA_SOURCE_SHA`。
命令复核完整提交、工作树和浏览器依赖位置。发布来源单独用于显式绑定。普通兼容登录和仅停止可无需浏览器工作树。
派单工作区需要仓库根依赖与 `@agent-infra/contracts` 的依赖。Playwright 由调用方在核定浏览器工作区预先准备。
登录所需引用见[只读输入](ACCEPTANCE-INPUTS.md)，
生产托管桌面见[登录和桌面](ACCEPTANCE-LOGIN.md)。

`--bind-identities` 在原私有部署记录中明确绑定 Owner。首次绑定或换人时只原子更新原文件、输出固定提醒并结束，
待部署后再验。同一 Owner 的显式兼容登录复用本次已核身份。`--stop-agents` 同时指定绑定时只走已绑定 Owner 的停止流程。
读取验收输入前固定部署身份文件。登录与交付 Owner 前复核同一份身份文件、来源与安装目标，
拒绝读取之后发生的变更。信号取消后等待已发写入和回收结束。

开始验收后将回执写入 `$AGENT_INFRA_STATE_DIR/acceptance/<env>-<time>/receipt.json`，默认状态目录为
`~/.local/state/agent-infra`。stdout 保留 JSON 和 `receipt:` 路径。结果失败、取消或显式绑定更新时退出 1。
参数、安装或所选目标复核失败时退出 2 并输出固定错误。结果字段和回收见[运行与回执](ACCEPTANCE-RUN.md)。

## p3 四模板付费用途准备与接续

同一已绑定 OIDC 员工在 p3 执行 `--prepare-p3-applications`。该命令仅登录及核对输入，
将四份申请名称、幂等键和确切申请与 Agent ID 固定在状态目录的 `p3-applications/plan.json`。
计划目录和文件仅本机 Owner 可读写。stdout 只给计划摘要和数量，重读同一计划返回相同摘要。
发布角色在受保护渠道按计划中的四个 Agent ID 分别核实默认付费用途，员工个人用途单独核实。
配置交付后，同一员工以 `--use-p3-applications <准备返回的完整摘要>` 接续。两阶段使用同一状态目录、
同一 `--browser` 与 `--features` 选择，部署安装身份、入口、员工绑定与所交 Key 必须匹配。
用途配置可正常更新。计划绑定原目录和预先创建的各阶段记录。保留原件至验证结束，
将计划复制到其他路径或缺少阶段记录时，命令会拒绝接续。

接续先以原员工读取原申请，并用原键预览候选以核实当前用途和可用性。首次提交前持久标记已尝试。
回执丢失时按原申请 ID 只读核对。读不到已尝试的申请时保持未知，等待原记录可核实。
审批与原 Agent 回读沿用正常 Web 流程，并核对已获批选项和档位。会话、可选浏览器以及文件和 Skill
验收分别记录首次尝试和成功。
已有成功标记的步骤在续接回执中以 `resumed` 标示。已完成或结果未知的业务步骤都不会重发。
该模式保留四个 Agent，并照常撤销临时凭据。

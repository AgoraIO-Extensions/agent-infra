# agent-infra

[![CI](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush)

企业级 Agent 平台 M1 的产品、工程设计与单仓库实现。

## 文档

- [企业级 Agent 平台 M1 产品需求](docs/prd/PRD-agent-platform-M1.md)
- [Connection M1 产品需求](docs/prd/PRD-connection-M1.md)
- [M1 工程架构 Spec](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md)
- [#670 共享契约与最终装配 ADR](docs/adr/0015-m1-shared-contract-assembly-convergence.md)
- [Magic 对齐的 Skill Hub 与 Worker 装配 ADR](docs/architecture/ADR-0019-magic-aligned-skill-hub.md)
- [Agent Runtime M1 HLD](docs/architecture/HLD-agent-runtime-M1.md)
- [Connection M1 HLD](docs/architecture/HLD-connection-M1.md)
- [ADR: Platform 服务与 Kubernetes Workload Plane 分离](docs/adr/0001-separate-platform-services-from-kubernetes-workload-plane.md)
- [ADR: Platform Secret 使用项目内置密文存储](docs/adr/0002-store-platform-secrets-as-application-ciphertext.md)
- [ADR: Wire Contract 使用 Zod authoring 与标准发布产物](docs/adr/0003-zod-authored-wire-contracts.md)
- [ADR: 将 Execution 有效模型选择绑定到 Runtime submit](docs/adr/0004-bind-execution-model-selection-to-runtime-submit.md)
- [ADR: Connection 使用单一账号级权威](docs/adr/0005-use-one-account-backed-connection-authority.md)
- [ADR: 独立部署 Connection Web](docs/adr/0006-deploy-connection-web-independently.md)
- [AI 主导开发工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md)
- [M1 历史里程碑 #144](https://github.com/AgoraIO-Extensions/agent-infra/issues/144)

## 当前状态

本仓库包含 M1 Platform 的 Web、API、Worker 和 RuntimeHost 实现，以及 ACK 重建入口。
本地整装、ACK 重建演练和真实环境上线验收各有独立证据。上线验收按具名环境、实际部署版本和业务回执签收。
[现场验收规则](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)

| 部署单元 | 目录 | 当前能力 |
| --- | --- | --- |
| Web | `apps/web` | Agent 列表、申请与审批、Owner 配置，以及支持历史回读与流式回复的对话页 |
| Platform API | `apps/platform-api` | Agent 管理、配置、Conversation、审计 HTTP API 与 SSE；真实 Store/Registry/模型/Secret 和部署身份装配 |
| Platform Worker | `apps/platform-worker` | 持久 Workload 调谐、Secret 与模型候选验证、受控网络与就绪探测，以及持久任务认领与投递循环 |
| Agent RuntimeHost | `apps/agent-runtime-host` | HTTP/SSE Host、持久 store、Codex/Claude Driver 与不可变 Codex 镜像入口；只读 Workload 就绪授权 |

Connection 服务源码已迁至独立私有仓库 `AI/agora-connector`，本仓库不再提供其服务端脚手架。
Agent 平台保留 Connection consumer 集成与共享调用契约；独立部署、运行身份和数据边界见
[工程架构 Spec](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#5-单仓库结构)。

## 本地验证

持续运行的申请、审批、配置和 Workload 装配由 Platform slice 提供；部署拓扑和
Workload 交付见 [Kubernetes 交付拓扑](deploy/README.md)。真实身份、模型和独立
Connection 仍需部署输入与端到端验收，健康检查和组件测试不替代真实业务闭环。

使用 Node.js 24 和 pnpm 11。在开发 worktree 根目录运行 `node scripts/dev-preflight.mjs plan`，
按回执执行适用检查。本地 `pnpm docker:build` 只用于排查镜像问题，部署镜像以 CI 构建为准。
[开发验证规则](docs/agents/development-harness.md#验证计划)

### Codex 原生恢复验证

Linux 原生运行先按[工程 Spec §11.2](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)
核对目标 Pod 与配置签名。Darwin 本地验证使用固定上游的权限 profile；Linux 隔离验收使用实际
受支持的 Pod 装配。

Codex Driver 的部署端 `path` 必须位于当前 Agent PVC，Driver 使用其旁的
`<path>.native/conversations/<key>/home` 保存原生 Session，同级 `workspace` 保存工作区；`<key>` 由服务端从 Agent、Conversation 与 sessionGeneration 派生。
部署必须同时保留映射文件和这两个目录。进程退出仅清理临时 HOME、schema 与 scratch；
持久目录不得与父进程 HOME、CODEX_HOME 或 cwd 重叠，不得包含个人配置、凭证文件或工作区 `.codex` 配置。
POSIX 部署中三个目录必须归 Runtime UID 所有，且不能授予 group/other 权限；新目录以 `0700` 创建。
该路径不属于 HTTP Contract。

CI 下载并校验固定 Codex `0.153.0` 的 release archive SHA-256，再由正式 Bridge
校验版本和协议 schema 指纹。开发者在隔离的 `PATH` 中准备同一版本后执行：

```bash
AGENT_INFRA_CODEX_NATIVE_TEST=1 pnpm --filter @agent-infra/agent-runtime test
```

这组测试通过真实 Driver/Bridge 创建合成 Turn，确认原生已记录输入后关闭进程以停止 Turn 并落盘，
再跨正常关闭与异常退出恢复原 Session、Turn、合成历史及工作区，检查幂等和缺失/损坏数据。
测试不使用模型凭证，不证明模型调用成功。普通 `pnpm test` 保留模拟 conformance，
未设置上述变量时跳过原生进程测试；CI 必须执行两者。
Pod/PVC 调谐、多人运行上下文隔离和真实环境验收仍由对应交付任务承接。

## 开发工作流

本地开发与评审、确定性 CI、人工验证和合并规则见
[AI 主导开发工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md)。

开始工作前请阅读 [AGENTS.md](AGENTS.md)。

### 日常使用

1. 每台机器先在 Codex Desktop 新开一个对话执行 `/deliver setup`，登记 hooks、hooks 指向的 main checkout 和巡检，
   见 [Setup](.agents/skills/deliver/SETUP.md)。需要每日发版与现场验收时，由负责人另开一个专用对话执行 `/deliver daily setup`。
   这两个对话不要归档，归档会删除挂在上面的定时任务。
2. 每项新任务在 main checkout 所在的项目里新开对话，交代 `/deliver #N` 或「处理 #N」。不要从停在旧分支的 checkout
   启动：会话从启动目录读取规则和 Agent 定义。主会话认领 Issue 后按 [deliver](.agents/skills/deliver/SKILL.md) 派出
   各阶段的 Agent，开发 worktree 由实现 Agent 用 `dev-preflight` 从最新 main 创建。
3. 不必盯着 CI 或部署：巡检把进展、卡点和冲突写成通知，在会话下一次有动作时注入；需要本人处理的事项推送给人。
4. 卡住时直接问原因：PR 合不进去看 `node scripts/dev-agents/pr-blockers.mjs <PR>`，部署没有推进看
   `node deploy/release/queue-status.mjs --target <production|p1>`。
5. 规则更新前开的旧会话，收尾手上的 Issue 后不再接新任务。

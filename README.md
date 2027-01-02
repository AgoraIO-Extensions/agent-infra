# agent-infra

[![CI](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/AgoraIO-Extensions/agent-infra/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush)

企业级 Agent 平台 M1 的产品、工程设计与单仓库实现。

**[1.0 只保障 Codex](docs/prd/PRD-agent-platform-M1.md#4-标准模板)**。目标是在正式 Web 新会话经 Paseo 使用内置 Codex。
验收要看[原线程上的 `/compact` 和带参 Skill 的实际效果](docs/prd/PRD-agent-platform-M1.md#10-模板验收)。
[预览验证](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810)、[正式采用](https://github.com/AgoraIO-Extensions/agent-infra/issues/5978)
与[单账号上线](https://github.com/AgoraIO-Extensions/agent-infra/issues/6001)分别记录。

## 文档

| 要解决的问题 | 从这里开始 |
| --- | --- |
| M1 要交付什么 | [平台 PRD](docs/prd/PRD-agent-platform-M1.md)与[Connection PRD](docs/prd/PRD-connection-M1.md)。[平台试点范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/6015)只覆盖其中一部分。 |
| 哪些约束有效 | [文档依据](AGENTS.md#source-of-truth)与[工程架构 Spec](docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md)。工程 Spec 仅约束六类边界。 |
| 设计为何改变 | [架构决策索引](docs/adr/README.md)按主题列出原决定和后续修订。[Runtime HLD](docs/architecture/HLD-agent-runtime-M1.md)与[Connection HLD](docs/architecture/HLD-connection-M1.md)已冻结，供查阅设计背景。 |
| 怎样开发与验证 | [AGENTS.md](AGENTS.md)、[工作流 Spec](docs/architecture/SPEC-ai-native-development-workflow.md)、[开发 Harness](docs/agents/development-harness.md)与[本地 E2E](deploy/local/E2E-HARNESS.md) |
| 从哪里找到接口与操作说明 | [领域和模块导航](docs/agents/domain.md)、[部署与验收入口](deploy/README.md)与[术语表](GLOSSARY.md) |

早期交付记录见 [M1 历史里程碑 #144](https://github.com/AgoraIO-Extensions/agent-infra/issues/144)。

## 当前状态

下表列出仓库中的进程入口。各环境的开放范围与实际版本按[部署目标与授权](docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)分别核对。
本地整装、ACK 重建演练和真实环境上线验收各有独立证据。上线验收按具名环境、实际部署版本和业务回执签收。
[现场验收规则](docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)

| 部署单元 | 目录 | 当前能力 |
| --- | --- | --- |
| Web | `apps/web` | Agent 列表、申请与审批、Owner 配置，以及支持历史回读与流式回复的对话页 |
| Platform API | `apps/platform-api` | Agent 管理、配置、Conversation、审计 HTTP API 与 SSE；真实 Store/Registry/模型/Secret 和部署身份装配 |
| Platform Worker | `apps/platform-worker` | 持久 Workload 调谐、Secret 与模型候选验证、受控网络与就绪探测，以及持久任务认领与投递循环 |
| RuntimeHost | [apps/agent-runtime-host](apps/agent-runtime-host/) | HTTP/SSE、会话映射与恢复。仓库仍保留多模板实现，SDK、原有 Driver 和预览候选按[实际绑定](packages/agent-runtime/README.md)区分。 |
| 企业目录同步 | [apps/enterprise-directory-sync](apps/enterprise-directory-sync/) | 从企业数据源同步组织目录，提供受控读取 |
| Agents Anywhere Adapter | [apps/agents-anywhere-adapter](apps/agents-anywhere-adapter/README.md) | 对接外部执行目标，按供应方部署边界接入 |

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

此处验证原 Codex Native 的进程与持久目录恢复，不能代签 Paseo 正式采用。工作目录必须属于原会话，
保留映射和该会话的原生状态，具体隔离要求见[原生隔离检查](docs/agents/codex-isolation.md)。
[会话存储与回收](docs/adr/README.md#会话执行与存储)另按实际存储形态验证。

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

1. 从最新 main 读取[交付方式](AGENTS.md#交付方式)。在 Orca 原负责聊天说明 Issue 或 PR 编号，先核对
   [当前认领](docs/architecture/SPEC-ai-native-development-workflow.md#53-issue-认领与交接)、在途 PR 和已有 Worker。
2. 同一工作续原 Worker，新分工由原聊天派子 Worker。开发按[开发 Harness](docs/agents/development-harness.md)
   创建独立工作区并执行验证计划。
3. 在 GitHub 查看变更、讨论和检查。将 `pr` 设为 PR 编号，用 `gh pr checks "$pr" --required` 查看必需检查，
   结合[合入规则](docs/architecture/SPEC-ai-native-development-workflow.md#9-合并)判断是否可以合入。
   查询部署时先按[工作流 §10](docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)选对入口。

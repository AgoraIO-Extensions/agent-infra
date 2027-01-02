# ADR-0071：删除具名旧预检接收者退场，具名 Agent 卷回收移到独立维护 workflow

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 7 条（M3、M11）；实现见
[#5508](https://github.com/AgoraIO-Extensions/agent-infra/issues/5508)。规则只在
[工作流 Spec §10.3.5](../architecture/SPEC-ai-native-development-workflow.md#1035-具名-agent-卷回收维护)维护，本 ADR 只记录选择它的理由。

`deploy-production.yml` 除版本部署外还承载两项一次性运维：

- 具名旧预检接收者退场（`retirement-plan`、`retirement-apply`）只覆盖 #5209 固定的两项 Pod UID，已在生产运行 `47792421334/1` 完成，
  切换边界 `production-legacy-retirement-47792421334-1` 记入预检结果库。审计期间它造成 8 次失败（`RETIREMENT_EXECUTOR_CHANGED` 7 次、
  `PREFLIGHT_ATTEMPT_WRITE_UNCONFIRMED` 1 次），没有拦下真实缺陷。
- 具名 Agent 卷回收（`agent-volume-plan`、`agent-volume-apply`、`agent-volume-status`）按 #4985 批准的批次删除已停止 Agent 的 PVC，与版本
  部署无关。它保护用户数据，「仅已批准批次」必须保留。

两者占用部署 workflow 的 5 个命令和 3 个输入，部署执行器还要为它们跳过日志、渲染与验证依赖。

## 决定

1. 删除具名退场的命令、输入、执行器模块和预检结果库中只服务它的写入方法。账本中已有的切换边界与退场记录作为数据保留并照常解码，
   测量仍要求切换边界记录（[工程 Spec「受保护生产预检的测量提交与恢复」](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#受保护生产预检的测量提交与恢复)
   第 5–7 条不变）。
2. Agent 卷回收移到 `maintain-agent-volumes.yml` 与独立入口 `deploy/ack/agent-volume-maintenance.ts`。命令名、批准批次、回收语义与专用
   回执不变。
3. Plan 与 Apply 使用 `production` Environment。GitHub OIDC 的 `sub` 只含仓库与 Environment，所以沿用生产执行器的同一 Kubernetes 主体与
   RBAC，不新增或放宽集群授权。
4. Apply 经 `production-approval`，与 `deploy`、`rollback`、`accept` 共用 `deploy-production` 并发组。原入口的 Agent 卷 Apply 报告
   `approval_required=false` 并跳过审批；负责人把审批列为保留项。开发阶段 required reviewers 为空时不增加等待。
5. 入口不读取 Helm 部署仓库。原 Plan 绑定部署仓库 `main` 提交，只是因为复用了部署执行器的连接步骤；批准清单、保留策略与材料来自集群内
   具名 Secret，生产安装由 namespace、PostgreSQL、Worker 与数据库 Secret 的 UID 绑定。去掉后，部署仓库中与回收无关的提交不再使已确认的
   Plan 失效，执行器也不再读取部署仓库 deploy key。

## Considered Options

- **留在部署 workflow，只删退场**：部署执行器仍要为一次性批次保留命令、输入和分支，部署链与回收的改动互相影响。
- **新建专用 Environment 与身份**：需要集群侧新增 RBAC 绑定与材料授权，作为现场前置；回收批次已基本完成，收益不抵成本。
- **保留部署仓库提交绑定**：维护入口要复制部署仓库的克隆、历史与生产路径检查，只增加失败点，不保护任何回收输入。

## Consequences

- 部署 workflow 只剩 `status`、`diff`、`deploy`、`verify`、`accept`、`rollback` 与 `receiver-permission-check`。
- 原入口完成的 Agent 卷 Plan 不能用于新入口的 Apply：Plan 绑定 workflow 与派单提交，须在新入口重新 Plan 并确认。
- 部署 workflow 历史中已有的 `retirement-*` 与 `agent-volume-*` 运行保持原样，`deploy/release/queue-status.mjs` 仍按原命令名归类这些历史运行；
  它同时读取新 workflow 排队或运行中的 Apply，生产写入在队列中时不报 `idle`。
- 私有部署仓库的 `legacy-preflight-retirement.json` 不再被读取，删除它由私有部署仓库另行处理。
- 原现场项要求在生产验证只读 `agent-volume-status`（#5508 AC-7），操作权限见[部署范围](../architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)。

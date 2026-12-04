# 已停止标准模板 Agent 的数据卷回收

部署负责人按[工程 Spec §10.1](SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)操作。
使用已部署版本的 `dist/agentVolumeReclamation.mjs`，提供明确的 `KUBECONFIG`、
`PLATFORM_DATABASE_URL` 和具名 `DEPLOYMENT_OWNER`。用受控环境注入连接信息。

1. 准备部署策略 JSON，包含 `namespace`、对应 Worker 的 `namespaceRef` 和显式的
   `retainedAgentIds` 数组。另备本次验收范围内 Agent ID 的 JSON 数组。
2. 执行 `node dist/agentVolumeReclamation.mjs dry-run policy.json agent-ids.json`。
   预演只读，列出已核实 Agent ID、命名空间、PVC 名称、UID 和 `resourceVersion`。
   现场存在未结运行、旧 Skill 恢复引用、对象版本无法确认或不满足停止资格时保留。
   同一已停止 Agent 的零副本控制器可以继续声明旧卷。任何实际 Pod 引用或其他控制器声明均阻断。
3. 把本次候选交用户确认，将获准的每一项原样保存为独立的受保护 JSON 文件。
   逐项执行 `node dist/agentVolumeReclamation.mjs execute policy.json approved-target.json`。
   执行使用原 UID 和 `resourceVersion` 作删除前置条件。
4. 逐项执行 `node dist/agentVolumeReclamation.mjs inspect policy.json approved-target.json`。
   保留 `journal: completed` 和 `pvc: null` 的回执。审计保存在 Platform DB 的
   `agent.volume.reclamation.started` 与 `agent.volume.reclamation.completed` 事件中。
   如果结果不明，沿原目标查询并保留仍在场的卷。重复执行已完成的原目标只回读回执。

Kubernetes 预演和执行读取目标 PVC，并在同 namespace 分页列出 PVC，检查 `dataSource` 和
`dataSourceRef` 的克隆来源。只要同 namespace PVC 仍保有来源指针，就保留源卷。入口还列出
Pod、StatefulSet、Deployment、ReplicaSet、DaemonSet、Job 和 CronJob。若 API discovery
列出 `agents.x-k8s.io`，亦须读取同 namespace 的 `Sandbox` 声明。无法确认已注册 API、
完整 PVC 列表或完整模板时保留目标。预演和执行都需要同 namespace PVC 的 `get` 和 `list` 权限，
执行另需在精确获准的 PVC 名称上有 `delete` 权限。
预演使用只读数据库事务。执行需能锁定 Agent 和应用管理行、读取资格所需证据及追加审计。
给临时身份的权限限于本次窗口，按仓库正式发布流程提供并收回。

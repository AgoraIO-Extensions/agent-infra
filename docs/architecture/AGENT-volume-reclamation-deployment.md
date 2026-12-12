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

## 已获批生产批次

具名入口在工作流接线合入且受保护材料供应完成后启用。发布负责人从受保护 `main`
运行 [Maintain production Agent volumes](../../.github/workflows/maintain-agent-volumes.yml)，规则见
[工作流 Spec §10.3.5](SPEC-ai-native-development-workflow.md#1035-具名-agent-卷回收维护)。本入口只接受 #4985 原批次，清单为 84 项，
批准 SHA-256 为
`0fcb1ae75d058c1ddede6f601a314eacd0bd5988844535c8673835e6b4764ed9`。

- `agent-volume-plan` 使用 `agent_volume_reference=4985/<批准清单 SHA-256>`。冻结生产安装、
  API Server 回读的当前有效生产身份、受保护执行器和固定 Worker CLI 源码，以及批准清单和
  原保留策略各自的逐字节 SHA-256。原保留策略摘要为
  `070abbd967c1805ab5ea31d72cd90422bf186bfdab16060e13ce4af273ab0bf3`。
  逐项预演和读取审计，出现漂移、保护项或未知时 Plan 失败并保留计数。
  保留成功 Plan 的原生 run、attempt、制品 ID 和 ZIP SHA-256。Plan 制品为 `agent-volume-plan-receipt-<attempt>`。
- `agent-volume-apply` 使用 `agent_volume_reference=4985/<run>/<attempt>/<制品 ID>/<ZIP SHA-256>`。
  使用上述成功的 Plan，经 `production-approval` 后沿唯一生产写入队列执行。Apply 须与该 Plan 从同一 `main`
  提交派发；之后 `main` 前进时须重新 Plan 并确认。
  首写前重读 API Server 身份、执行器来源和目标安装，重新计算原清单和原保留策略的
  SHA-256，与原 Plan 的绑定逐项比对。任一摘要或绑定漂移即拒绝。原 CLI 再逐项复核
  资格、引用、UID 与 `resourceVersion`。
  已提交审计但响应未知的项先读原目标，仍在场时保留，原目标与同名对象均不存在时可补记完成。
  同名新 UID、仍有引用或保留规则命中的对象保持原状。单项目标未知时仍对账其他可确认项，
  Apply 结束时按实际结果报告未知计数。
- `agent-volume-status` 使用与 Plan 相同的清单引用，只读回原 PVC 状态和原操作审计。
  公开回执只含阶段、计数和摘要。检查 `completed` 计数；`retained`、`changed` 和
  `unknown` 仍须逐项核实。原清单与审计用于 #4985 的独立现场验收。

```bash
gh workflow run maintain-agent-volumes.yml --ref main -f command=agent-volume-status -f agent_volume_reference=4985/<批准清单 SHA-256>
gh workflow run maintain-agent-volumes.yml --ref main -f command=agent-volume-plan -f agent_volume_reference=4985/<批准清单 SHA-256>
gh workflow run maintain-agent-volumes.yml --ref main -f command=agent-volume-apply -f agent_volume_reference=4985/<run>/<attempt>/<制品 ID>/<ZIP SHA-256>
```

已部署应用版本是生产安装状态。维护执行器使用受保护 `main` 的经审源码，并从独立评审
锁定的 App 源码装配原 Worker CLI。执行资格由该入口的源码、有效权限和具名受保护材料
共同确定。此前独立装配的 CLI 只提供只读预演证据。

只有本次获批维护入口可为回收用途读取材料，使用[生产部署执行器](SPEC-ai-native-development-workflow.md#103-生产部署执行器)
的 `production` Environment 身份，不读取 Helm 部署仓库。生产部署负责人在 `agent-infra-deployer` namespace 的 `production-deployer`
Secret 供应固定 `agent-volume-reclamation-4985.json` 键。其中 `schemaVersion` 为 1，
`namespaceUid` 绑定原生产安装，`approvedReceipt` 和 `policyJson` 分别保存原预演回执和
原保留策略的逐字节文本。

Kubernetes 的具名 Secret `get` 权限覆盖整个对象。执行器仅投影上述固定材料键和生产
`agent-infra` namespace 内已部署 Worker 配置引用的具名数据库 Secret 的固定 `url` 键。
数据库认证仅在同一次受保护执行器的进程内存中用于连接现有数据库。隧道仅允许对该生产
安装的具名 PostgreSQL Pod 执行回环 `portforward`。连接只沿用 Worker URL 中的身份、数据库和既有
传输模式（未指定、`disable`、`require` 或 `verify-full`）。`verify-full` 按原数据库主机名校验证书。
数据库驱动原始通知不写入工作流输出。

缺少所需权限时，由生产部署负责人经正常的受保护配置，按具名对象配置并回读最小权限。
Secret 读取仅授予上述具名对象的 `get`，不授予通配或跨 namespace 的批量读取。CLI 所需
的其他读取和精确卷写入按下述边界授权。公共 CI 和 Worker ServiceAccount 的权限保持原样。

Kubernetes 预演和执行读取目标 PVC，并在同 namespace 分页列出 PVC，检查 `dataSource` 和
`dataSourceRef` 的克隆来源。只要同 namespace PVC 仍保有来源指针，就保留源卷。入口还列出
Pod、StatefulSet、Deployment、ReplicaSet、DaemonSet、Job 和 CronJob。若 API discovery
列出 `agents.x-k8s.io`，亦须读取同 namespace 的 `Sandbox` 声明。无法确认已注册 API、
完整 PVC 列表或完整模板时保留目标。预演和执行都需要同 namespace PVC 的 `get` 和 `list` 权限，
执行另需在精确获准的 PVC 名称上有 `delete` 权限。
预演使用只读数据库事务。执行需能锁定 Agent 和应用管理行、读取资格所需证据及追加审计。
给临时身份的权限限于本次窗口，按仓库正式发布流程提供并收回。

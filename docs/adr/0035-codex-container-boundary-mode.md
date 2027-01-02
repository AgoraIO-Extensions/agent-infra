# ADR-0035：ACK Codex 使用专属 Runtime Pod 作为容器隔离边界

## 状态

标准 Codex Native 的专属 Pod 部署模式。下述凭据条款须结合[同会话限定例外](0051-accept-non-dumpable-credential-holder-for-standard-mcp.md#后果)阅读。
适用范围、签名准入和拒绝规则以
[工程 Spec §11.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)
为准。

实现合入不代表生产启用已获批准，也不代表 ACK 验收完成。生产启用前仍须完成
Owner/架构评审和下述验收；具名非生产环境的实测不能代替这些门禁。

## 背景

Paseo 的 Docker 部署采用专属容器作为 Agent 边界，并把 Codex 的 `sandbox_mode` 留给
Provider。Worker 为标准 Runtime Workload 和 Session Sandbox 装配专属 Pod、工作区、
ServiceAccount、NetworkPolicy 和 Secret，具备同样的拓扑前提。

## 决策

新增 Worker-owned standard Runtime Pod `container-boundary` isolation mode：

1. 只有部署配置显式设置 `policy.codexContainerBoundaryEnabled: true` 时，平台 Worker
   才为标准 Agent-level Workload 或业务 Session Sandbox 注入；自定义 Agent、共享 Pod、
   Owner env 和请求字段不能选择或覆盖它。Agent scope 使用 Agent ID，Session scope 使用
   可打印的 Agent/Session 组合并保持与 attestation 输入一致。
   Worker 使用本次 Runtime service token 对 Agent/Session scope 生成 HMAC attestation，Host
   必须验证该 attestation；两个普通环境变量本身不构成准入证明。
2. Codex 使用 `sandbox_mode=workspace-write` 和固定的官方 lane 配置。
3. 该模式只适用于专属 Runtime Pod。Pod 必须继续满足 non-root、read-only rootfs、drop
   ALL、no-new-privileges、RuntimeDefault、独立工作区/PVC、专属 NetworkPolicy 和 Secret。
4. Relay Key、模型 loopback token、Connection/MCP/Browser 凭证仍不得进入原生工具子进程；
   `AGENT_INFRA_*` 仍由 Codex shell 环境排除。跨 Sandbox 的模型、Connection、平台文件和
   Browser 调用仍保留原有 intent/授权屏障。
5. 专属资源、安全上下文或签名输入缺失时拒绝启动；私有 lane 不能采用该模式。部署验收
   必须看到真实 Codex readiness 通过。Pod Ready 只说明容器就绪。

## 验收

- 在目标 ACK 节点使用与生产一致的标准 Workload Pod 安全上下文，真实 Codex app-server Turn 和
  `exec_command`/文件编辑成功。
- 同一 Pod 内工具不能读取平台服务凭证；另一 Session 的 Pod/PVC/Service/网络目标不可达。
- Web 和企微各完成一轮真实 shell 与文件编辑，多轮对话和重启恢复通过。
- 验证错误或缺失签名、私有 lane 和跨主体/Agent/Session 的拒绝；网络隔离按实际 NetworkPolicy 执行证据核实。

## 取舍

Kubernetes 专属 Session Pod 和 Codex Provider sandbox 共同承担文件与进程隔离。它适合 ACK 当前节点能力，不能推广到共享 Runtime Pod、没有
独立工作区的部署或缺少 NetworkPolicy/Secret 归属证明的环境。

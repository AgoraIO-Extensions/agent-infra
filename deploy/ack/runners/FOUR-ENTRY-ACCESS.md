# 四个生产入口的权限核对

仅限试点、原部署、运维和已批准批次的卷维护。保留原生产 OIDC 映射，原部署和卷维护的 Plan、Apply
继续绑定同一身份和原审批。运维独立验证实际主体，不能通过切换身份变量改变它。其他三个入口保持原停用状态。
先在合成环境完成验证、评审和门禁，现场切换由上线负责人另行安排。

[安装适配](four-entry-access.ts) 只处理原材料空间内已有的、唯一绑定到上述生产 OIDC 主体的专用 Secret Role。
拒绝更改 ClusterRole、共享 Role、不明绑定、其他主体或其他业务。规则变更仅做收窄。现有权限若来自其他位置，
或存在集群级、组、代行、挂载等绕过路径，应停止并交回受影响的绑定和最小差额，不能增加另一个 Role 代替收窄。

## 准备

原权限方独立核对现有登录、集群及三个 namespace UID、原 Role 的名称、UID、resourceVersion 和完整规则摘要，
唯一 RoleBinding 的名称、UID 和 resourceVersion，以及确需保留的原日志名称清单。核准记录字段见
[Approved](four-entry-access.ts)。窗口使用 Unix 毫秒。在只读授权目录中按命令名加 .json 定位，
记录中的 action 必须与命令相同。operation 是原操作 UUID，witness 对应独立见证的当前序号和摘要。
每一动作须按原操作号向[独立来源](../pilot-current-source.ts)重新核对当前动作、完整计划、窗口及未撤回状态。
[独立保管](PILOT-CUSTODY.md) 未核实前四个动作均拒绝，不能用本机文件解除。原安装者只能读取原件，不能提供任意替代文件。
使用原 AGENT_INFRA_KUBECONFIG 和受保护部署根。FOUR_ENTRY_RECORD_DIRECTORY 指向本次受控的 0700 操作目录。
目录和窗口不能由不同会话随意替换。权限方须先排除历史回退并确认当次授权未被撤销。

## 检查和条件更新

以下动作互不自动触发，未放行时不能写入。检查使用具名读取、权限审查和服务器 dry-run，不持久化集群对象。

```sh
node deploy/ack/runners/install.ts four-entry-check --deployment-root "$DEPLOYMENT_ROOT"
```

必须核实业务空间的原位 Helm 历史、两库历史查询和所需备份、维护身份、诊断、专用日志及原批次材料的访问能力。
权限审查以真实执行主体为对象，不能用管理员的结果代替。还须由原权限方核对实际组、所有其他绑定以及已存在的间接访问。
命令检查不能替代这项完整核查。以下更新只可在核验通过且针对本次变更的独立安装放行有效时执行。

```sh
node deploy/ack/runners/install.ts four-entry-install --deployment-root "$DEPLOYMENT_ROOT"
```

工具按原 UID 和资源版本仅尝试一次限定 Role 的条件替换，保留既有元数据。
只允许读取原固定输入、基准、预检结果及逐项核准的历史日志，后两种可变状态沿用原具名 patch。
不允许列材料空间、读取试点包、创建或删除材料。新日志只进入原专用日志空间。
不搬迁 Helm 历史，不改变两库查询、审批、卷维护批次或其他空间的角色。

```sh
node deploy/ack/runners/install.ts four-entry-verify --deployment-root "$DEPLOYMENT_ROOT"
node deploy/ack/runners/install.ts four-entry-reconcile --deployment-root "$DEPLOYMENT_ROOT"
```

verify 核实际生效权限，reconcile 还要求原操作的提交意图。中断、结果未知、原件冲突或残余宽权时只读核对。
不得重发更新、自动恢复宽权限或处理替换件。原安装方须保留原操作记录，拒绝、失败和未知都不能作为继续投递的依据。

## 同池作业的核查边界

[离线用例](../../../tests/ack-four-entry-access.test.mjs) 按 f41a1fa31cdfe548958325aad3b4d237307a067c
核对同池的其他作业。下表中的流程均沿用原文件、原环境、原入口和职责，不生成它们的授权或更改执行器。

| 工作流 | 作业 | deploy/ack 下的入口 | 职责 |
| --- | --- | --- | --- |
| assemble-ack-4405-publication | assemble | isolated-publication-assembly.ts | 组装发布材料 |
| deploy-preview | status | preview-status.ts | 预览状态 |
| deploy-preview | precheck_browser_site | preview-deployment-inputs.ts | 浏览器站点预检 |
| maintain-ack-4405 | maintain | isolated-maintenance.ts | 隔离环境维护 |
| prepare-preview-images | registry_target | preview-registry-target.ts | 查询预览镜像目标 |
| preview-writer | publish_inputs | preview-deployment-inputs.ts | 预览输入 |
| preview-writer | apply | preview-deploy.ts | 预览变更 |
| renew-ack-4405-directory-tls | renew | isolated-directory-tls.ts | 目录证书续期 |
| restore-ack-4438-receivers | receiver | external-service-acceptance/executor.ts | 恢复接收器 |

按上述环境的既有 OIDC 映射，仅做拒绝性审查。测试检查直接 GET、list、watch、Pod 使用、令牌、角色绑定与代行。
同一环境下多个程序可能共用主体。声明和合成结果不能证明执行器隔离或实际无权。现场须由原权限方单独核对
完整登录组、实际访问、间接路径、其他授信及独占进程，缺一则不切换。已停用入口不派发，旧记录不删除。

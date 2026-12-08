# Agents Anywhere HCI 供应方执行器

执行器遵循[工作流 Spec §10.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#105-agents-anywhere-hci-供应方发布)
与[工程 Spec §21.2.2](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。
目标为 `static-spaces/prod`、`shanghai3s-bgp`、`sh3-static-spaces-prod`、
`agents-anywhere-prod`。调用方通过正式 workflow 提供操作、私有候选 commit 和候选摘要。

## 受保护输入

由已有获准执行设施在通过 workflow、Environment 和实际操作审批后，为本次作业提供
`/run/agent-infra/hci-supplier` 的只读挂载。文件归 root 所有，仅获准的非 root 运行用户可以读取材料。
候选、发布回执、窗口等文件来自取材设施对原生审批和发布渠道的回读。普通仓库 job 不得取得该挂载。
环境规则、作业调度隔离及材料取用范围须在接入时由对应负责人实证。

| 输入 | 内容 |
| --- | --- |
| `authorization.json` | 仓库、workflow、Environment、`run`、`attempt`、执行器 SHA、命令、私有 SHA、候选摘要、期限和固定 target；绑定供应方 owner、namespace UID、原生配置摘要、具名材料引用、目标 Kubernetes TLS origin 与存储规格；最终校验字段绑定 Adapter TLS origin、实例和获准的 discovery 主体与目标清单摘要 |
| `private-config.git` | 现行私有 main 的只读镜像；候选在合入提交的 `agents-anywhere/publisher-candidate.json`，commit 由实际 Git 对象补入候选后再校验摘要 |
| `release-evidence.json` | 现有私有仓 PR、GitHub Publish、PR Gate、同源 Daily 的受保护回读；另含供应方确认的实际 Chart 加载、原生材料途径、上游秘密排除和 Demeter 授权的证据引用 |
| `supplier-window.json` | 写入时回读同一 owner、候选、namespace、目标、排他窗口 ID 和有效期；包含 Portal、原流水线、直接运维三个渠道的占用回执 |
| `closed-failures.json` | 经供应方 owner 对账后正式关闭的旧窗口记录，由旧 task UUID 索引；包含对应的目标、revision、失败阶段及对账证据引用。计划时没有可关闭的失败记录可用空对象 |
| `portal-service-user`、`portal-service-password` | 已获准机器身份的文件引用。仅对 TLS 验证的 `https://cicd.agoralab.co` 发送，Portal 仍按现场主体及 project/env 角色检查 |
| `kubernetes-ca.pem`、`kubernetes-client-cert.pem`、`kubernetes-client-key.pem` | 经 HCI 批准的机器证书材料，使用专用 TLS transport。确切集群通过版本和 namespace UID 回读确认 |
| `accounts.json`、`employee-grant.json`、`worker-token` | 现有受保护材料引用解析后的文件，仅在供给、比对或已批准的业务发现检查中读取 |

根目录和输入文件须避免可写替换。取材设施对既有源进行认证，输入格式本身不授予权限。候选
`published`、`prChecks`、`daily` 绑定对应证据对象的规范 JSON SHA-256。私有仓批准记录同时绑定实际合并
commit 与回读的私有 main。实际 Portal/Demeter Chart 加载和秘密保护的证据须先由供应方核验。

候选在创建 task 前固定两项规范 JSON SHA-256：

- `taskConfigurationDigest` 对 `{ release, settings }` 求摘要，分别对应 `task_info.release` 和
  `deployment_dryrun_params`。按固定 Portal 版本，以批准的 release/cluster 登记、制品、Chart 及 Portal
  release version 生成预期配置。Portal 对同一 release 和 app version 的相同配置复用已登记版本。
  新配置在该 release 和 app version 没有历史时从 `0.0.1` 开始，有历史时递增最新版本的补丁号。
  Chart 元数据、集群注入值和所有实际配置字段都参与比较。
- `allowedChangesDigest` 对获准的 `{ diff, updates, manifests }` 字符串求摘要。发布负责人用已评审的基线和
  目标渲染对照，按固定 Demeter/Helm 输出格式确定允许的变化。内容包括原生资源保留和允许的 Adapter 变更，
  并须有上游秘密排除证据。固定 Helm 升级先保存 `manifests`，再为目标资源写入版本注解。
  `meta.helm.sh/release-version` 取任务 Chart 元数据的 `version`，两个 appVersion 注解都取
  `appVersion`。审批对照在 `diff` 和 `updates` 中保留这些值。用同一个正式 task 的首次回读来生成候选会破坏批准顺序。

两项摘要按所有 JSON 对象键排序、保留数组顺序编码。候选材料缺少可独立核实的配置或变更内容时停止。
Portal 返回的 `gitRepositorySpec.gitCredential` 也会拒绝继续，现场接入仍须按工程 Spec 核实上游秘密边界。

持久状态由获准执行设施挂载到 `/var/lib/agent-infra/hci-supplier/journal`。
该目录跨临时 runner 保留，使用同一支持原子硬链接和目录同步的持久文件系统。每个前序版本只接受一个后继，
写入者绑定真实 run 和 attempt。供应方接入时验证重启与不同 runner 之间读到同一写入意图。
记录版本 2 保存创建后已验证的任务绑定和进入 `ready` 时的首次任务详情摘要。旧格式保留原记录，
执行器报告不兼容，由原窗口对账。

## 执行与回读

首次生产写入需要经评审绑定的 Chart 0.2.8 发布回执。绑定未就绪时，执行器在预留任务和写请求之前拒绝操作。
状态查询和已有提交意图的对账仍可读取原记录。

`prepare` 在唯一供应方窗口核对现场及 Portal 权限，再使用固定的 Secret/PVC 工厂；API 只允许具名材料流程所需
操作。Kubernetes 创建、Helm Secret 列表与 Pod/ReplicaSet 读取分别由原身份和现行准入核验。Helm label selector
用于定位目标发布记录。授权证据须如实记录 Secret 列表和资源创建的实际 namespace 范围。

`plan` 和 `apply` 沿同一加锁候选和持久 task 运行。写入前重新核对完整授权，绑定已批准的 Kubernetes 和 Adapter HTTPS origin。
目标集群的任务标识或状态无法确认时停止写入。首次预检在同一 task 回读 Portal 的 `dryrun-successful`，
并核对 Demeter 等待确认时的 `Running`、目标集群 Helm 步骤 `Succeeded` 和三项获准变更内容。
首次返回的时间戳只用于实际结果绑定。校验通过后原子保存摘要及 `ready`，apply 重读相同详情才写提交意图。
未知提交沿原 task 与 Helm release 回读，已记提交意图只对账。
`verify` 验证真实 Helm revision、Chart 版本、原生配置摘要、目标清单、原生 API Ready、Adapter 的
Deployment 与实际 Pod 镜像、操作 PVC Bound，以及 Pod 容器使用的具名 Secret 和操作 PVC 挂载。实际 Pod
须关闭 ServiceAccount Token 自动挂载，两个批准目录下均不得有覆盖文件的额外挂载。
用同一 Worker 认证查询 Adapter 的 manifest 和 discovery，只记录是否通过，
不启动模型或执行任务。

托管预检用短期 GitHub job token 只读确认该 Environment 存在且仅许可 main 分支。
预检无法确认时结束作业，不进入供应方 runner。发布前须确认 runner 调度及敏感内网隔离、
机器凭据和供应方证据挂载已经实装。
当前现场批准和首次发布由供应方 owner 与发布 Agent 核验。

### 原生工作负载保留证据

进入 `ready` 前，执行器从当前 Helm release 读取历史清单，并直接 GET 固定
namespace 中的原生 API Deployment、PostgreSQL StatefulSet 和 Redis StatefulSet。
Portal 的脱敏 `diff`、`updates` 和 `manifests` 继续按批准摘要校验，执行器以任务预检摘要绑定这份批准。
完整历史侧和实际 Helm 清单只在原获准受保护路径逐对象、逐字段核对。预检目标保留原生 Secret、
ConfigMap、Kong 和其余原生资源业务字段；现有免 OIDC Ingress 只追加获准的四条 Adapter 路由。
私有预检清单、目标和准入后的拟写对象必须来自同一原 task、候选、排他窗口和 Helm revision，
并与已批准预检绑定。现场原生工作负载是副本数和完整拟写对象的比较基线。七项允许的顶层
发布注解分别按原任务解析出的 AppSuite、固定集群与 Helm 归属、任务有效 Helm 版本核对，
其余字段按现场对象完整核对，含 UID、resourceVersion、完整 spec、归属和未知元数据字段。
拟写结果的 generation 按 Kubernetes v1.16.14 的准入策略精确校验。顶层注解改变时 Deployment
为现场 generation 加一，StatefulSet 因 spec 保持一致而沿用现场 generation。
[Deployment 策略](https://github.com/kubernetes/kubernetes/blob/v1.16.14/pkg/registry/apps/deployment/strategy.go#L89-L101) ·
[StatefulSet 策略](https://github.com/kubernetes/kubernetes/blob/v1.16.14/pkg/registry/apps/statefulset/strategy.go#L72-L87)
持久记录只保存摘要。apply 在写提交意图前重读并核对同一证据。
没有原生证据的旧 `ready` 记录不可推进提交，已有提交意图仍沿原任务对账。

固定 DevPlat `v2.7.15` 的 Portal 响应返回历史清单与目标清单的差异。它另用 visitor 前的清单执行
`kubectl apply --dry-run=server`，回读只保留成功状态。正式提交另读现场对象并生成 Helm 三方补丁。
原获准供应方通道当前缺少可核实的完整历史、目标与经实际准入的拟写证据。受保护执行入口返回
`HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE`。任务响应、候选文件和 Helm 配置摘要均不能充当这份证据。
现有 runner 继续仅依赖 Node 执行状态查询、对账及缺证拒绝。接入完整证据时，受保护 runner 需从仓库锁定依赖
装配 `yaml` 解析器。比较入口在证据齐备时才加载它。
[固定预检与提交](https://bitbucket.agoralab.co/projects/IPT/repos/devplat/browse/3rd/helm/pkg/action/upgrade.go?at=0aa97388c4c50cce61bbc947a0974d1e6a7c8473#357) ·
[固定准入检查](https://bitbucket.agoralab.co/projects/IPT/repos/devplat/browse/src/demeter/apiserver/apiset/appsuite/v2/release/apply.go?at=0aa97388c4c50cce61bbc947a0974d1e6a7c8473#769) ·
[固定三方补丁](https://bitbucket.agoralab.co/projects/IPT/repos/devplat/browse/3rd/helm/pkg/kube/client.go?at=0aa97388c4c50cce61bbc947a0974d1e6a7c8473#525)

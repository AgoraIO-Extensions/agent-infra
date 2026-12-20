# 单 Agent 发布绑定的历史兼容流程

临时绑定只适用于 v0.1.7，仍需兼容此前写入 Helm 历史的目标和数据库登记。删除这一流程前须完成
[#5068](https://github.com/AgoraIO-Extensions/agent-infra/issues/5068) 的现场验收，并确认 v0.1.7 已离开所有相关环境的保留历史。

## 执行器输入

`reconcileSingleAgentRelease(lane, phase, argument, io)` 接收正式执行器已经校验的环境和命令适配器。执行器负责锁定
工作负载 namespace、release、Helm 历史 namespace 和对应安装，保持原有同址或分址保护，并从受保护的环境配置传入
本地 PostgreSQL Service、数据库名、应用角色和管理员角色。数据库仍使用 chart 的默认 PostgreSQL 端口，
候选 Helm 值只用于核对目标。

Helm 和 kubectl 适配器使用同一个已批准的 kubeconfig，命令成功返回标准输出，失败抛异常。调用方继续负责部署队列、
环境身份、原审批、确认提示和其他门禁。调用方在每次部署阶段从已校验的发布件读取源提交。旧环境 pin 存在时使用已
锁定的 lane 来源。对应批准取自受保护环境目录的 `operator/single-agent-template-release.json`。文件缺失时传
`undefined`，只有源提交匹配的记录可以投影为单 Agent 目标。

部署以执行器独占的私有目录为参数，在各阶段复用其中的最终合并 `values.json`、`rendered.yaml`、
原始 `current-values.json` 和 `single-agent-release-plan.json`。回滚两阶段使用目标 revision 字符串，并分别读取 Helm 历史，
确保撤权前重新核对。命令输出、批准内容和数据库 URL 均留在受保护的执行器边界。

## 托管生产适配

普通生产写入和托管回滚接线使用 `runProductionSingleAgent(target, action, run)`。调用方先核对生产 checkout、
安装与 kubeconfig，再传入同一 release、工作负载 namespace 和已选 Helm 历史 namespace。适配按生产 lane
检查这些目标，并将同一 kubeconfig 显式传给 Helm 与 kubectl。传输层通过私有 stdin 执行 SQL，返回退出状态与
捕获的标准输出。日志不可写入传输参数、SQL 内容或原始输出。适配只返回固定错误码和空标准输出。

普通写入每阶段传入原执行器的封存发布件复核回调，如 `staged.validateSelection`，以及原渲染工作目录。
有效发布来源优先于旧 lane pin。回滚仅传目标 revision，按保留的 Helm 历史检查和撤销。
生产渲染已退役环境中的 `operator/single-agent-template-release.json`，该路径上的文件和链接均不读取。
合法或无效的残留不影响新发布，也不能为候选渲染或已安装值提供目标授权。现存 Helm 历史仍可触发撤销。

只有相应阶段发现受管历史目标时，才读取受保护的 `.secrets/prod/material/platform-database-url`，并按 Helm
顺序读取 `values-prod.yaml` 与 `values-generic-chart-prod.yaml` 中的 `postgres.adminUser` 声明。
URL 必须指向工作负载 namespace 对应的 Chart PostgreSQL Service 和原端口。
数据库和应用角色取自该 URL。渲染和已安装值只参与对照。数据库 URL 的链接不得越出受保护 Secret 输入目录。
核对结束及数据库命令前后复核 URL 入口、文件身份和内容。发现漂移即停止，已发出的命令不重放。
两份生产 values 必须都是原位普通文件，并在核对完成及发出 SQL 前确认未被替换或修改。
没有受管绑定的历史与首次安装阶段无需该材料。

## p1 回滚适配

`runPreviewSingleAgentRollback(target, action, start)` 接收原执行器锁定的 p1 部署根、release、namespace、集群 UID、
安装 ID、namespace UID、kubeconfig 及目标 revision。两个阶段各自核对 p1 lane、私有安装标记和实时身份，
撤权前再次核对集群和安装。回滚约束、审批和正式入口由原执行器继续负责。

只有发现受管历史时，适配才打开 p1 的数据库输入。按 Chart 默认值、p1 环境值、通用覆盖及最后的证书配置
核对数据库与管理员配置。数据库 URL 来自受保护 Secret 清单指定的材料文件。历史值只核对数据库目标，
不能改写 SQL 的数据库或角色。URL、values、映射、安装标记和 kubeconfig 在使用前后复核。
证书覆盖不得以内联值替换受保护的数据库或管理员 Secret。

回滚检查阶段无 SQL。需要撤权时，兼容事务只走私有 stdin，标准输出和标准错误由调用边界捕获。公开结果返回
固定错误码及空标准输出。命令异常、输入漂移和未知结果均中止，已尝试的撤权不会重放。

## 阶段顺序

| 阶段 | 判定和动作 |
| --- | --- |
| `check` | 核对合并后的目标投影。有批准时继续检查最终渲染的 StatefulSet、API 的数据库 Secret 引用及本地数据库 URL。 |
| `prepare` | 检查 Helm 最后一条记录和最后成功的 values。已有授权时在升级前撤销，核对可能复用的批准 revision，再记录下一 Helm revision。首次数据库首装预留 revision 1。 |
| `publish` | rollout 和 smoke 通过后核对 revision、计划、源发布件、已安装投影及数据库，再写入授权。写入结果未知时仅尝试撤权并报失败。 |
| `rollback-check` | 拒绝含旧文件授权的目标，验证目标、当前和失败升级前最近成功 revision 的数据库条件。该阶段只读。 |
| `rollback` | 批准及其他回滚门禁通过后重跑同一检查。如果当前或最近成功 revision 保留旧授权，在 Helm 回滚前撤销。 |

历史 SQL 事务沿用原有锁、所有权、ACL 与批准 revision 校验。历史安装没有预览 SQL 要求的登记基线，
所以保留独立兼容事务。数据库和角色变量经 psql 字面量引用，动态标识符用 PostgreSQL 的 `format('%I', ...)` 引用。
发现旧文件内嵌授权、数据库目标未确认、命令失败或撤权结果未知时，执行器须中止并沿用原失败处置流程。

生产共用入口接线另行交付。可用 `node --test tests/{production-single-agent,single-agent-release-deploy}.test.mjs` 运行合成专项。
对照模式从 `AGENT_INFRA_SINGLE_AGENT_LEGACY_FIXTURE` 取固定脚本目录，按部署提交 `4388829f` 核对文件摘要，
使用合成 lane、替身命令和不含真实材料的输入。

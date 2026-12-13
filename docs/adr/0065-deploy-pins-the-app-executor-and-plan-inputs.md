# ADR-0065：部署执行器跟随 App 版本，派单与 Plan 的提交固定，离线检查在 Plan 完成

状态：2026-12-08 负责人在地图 [#5446](https://github.com/AgoraIO-Extensions/agent-infra/issues/5446) 中确认（Q2–Q5）；
工作流 Spec §10.3 随本变更评审，实现依次见 #5441、#5442、#5443。
本 ADR 部分取代 [ADR-0061](0061-keep-deploy-logic-in-this-repository.md) 的「执行提交」。
2026-12-11 负责人在 [#5443](https://github.com/AgoraIO-Extensions/agent-infra/issues/5443) 修订决定 3 的实施顺序：
生产测量 job 仍由部署仓库的预检入口构造期间，「受保护装配比对」在 Apply 登记补测意图之前执行，预检命令批迁移后
再移到 Plan；部署仓库私有入口内部的渲染与 Registry 检查在各自命令迁移前照常运行。现行划分只在
[工作流 Spec §10.3.4](../architecture/SPEC-ai-native-development-workflow.md#1034-plan-与-apply-的分工) 维护。
2026-12-11 [ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) 修订决定 1：编排、预检账本、门禁与回执取派单提交，只有 chart、预检 Pod 渲染与 `template-validation.mjs` 从 App 源提交加载；决定 2、3 不变。
2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 9 条，撤销原 Consequences 中上线后暂缓删除检查、
待 #5444 统计后再决定清理的规则；#5444 由该审计取代，文本修改见
[#5511](https://github.com/AgoraIO-Extensions/agent-infra/issues/5511)。检查的删除或简化
由 #5504、#5505、#5507、#5508 各自完成。

2026-12-05 至 12-08，生产 `deploy` 失败 16 次、成功 5 次，生产停在 v0.1.22。按执行器的错误行归类，多数失败来自
部署规则本身，而不是要部署的内容有问题：

- **执行器与 App 版本错开**，约 7 次。执行器取本仓库最新 main，部署的却是冻结的 tag。`template preflight failed`
  连续 5 次，原因是执行器用 `agentId:name`、v0.1.24 用 `name` 生成原生 Claude scope（#5436）；
  `DEPLOY_PREFLIGHT_SOURCE_UNSUPPORTED`、`DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED` 各 1 次。
- **派单后 main 前进即拒绝**，8 次。具名退场要求本仓库 main 的最新提交仍等于派单提交
  （`RETIREMENT_EXECUTOR_CHANGED` 7 次），而 main 一天合入几十个 PR；部署仓库 main 在派单之后移动也拒绝
  （`DEPLOY_HELM_COMMIT_NOT_MAIN` 1 次）。
- **离线可查的问题在审批后才暴露**。渲染与受保护装配比对属于 Apply 的模板预检步骤，一次失败要走完 Plan、审批和
  Apply 才能看到。

## 决定

1. **执行器跟随 App 版本。** `deploy`、`diff`、`verify`、`accept` 使用要部署的 App 源提交中的执行器：带 `version`
   时为该 tag 的源提交，不带时为生产已部署 revision 的源提交。预览槽位的 `deploy` 与 `accept` 按同一规则，分别取本次
   所选的 source 与槽位已部署 revision 的 source。`status`、`rollback`、具名退场、Agent 卷运维等不渲染
   App 的命令继续使用派单提交。App 源提交必须在受保护 main 上，codeload 下载与 commit、tree 校验不变。规则自第一个
   源提交包含该实现的 tag 起生效，更早的 tag 和不含该实现的预览 source 沿用派单提交的执行器。
2. **固定派单与 Plan 的提交。** 本仓库执行器只要求派单提交在受保护 main 的历史中，不再要求它仍是 main 的最新提交。
   Plan 与 Apply 分两次派发的具名退场与 Agent 卷回收，Apply 仍须与所确认 Plan 使用同一执行器提交。
   部署仓库方面，Apply 使用 Plan 记录的提交；Plan 之后 main 的改动不涉及生产路径时继续，涉及时拒绝并要求重新 Plan。
   预览槽位按同一规则，路径换成该槽位的文件与目录。
3. **离线检查在 Plan 完成。** 渲染、受保护装配比对、镜像绑定、缓存组上限、内部 Registry 镜像存在性等不写集群的检查
   在 Plan 完成，审批前报出。Apply 只做真实补测与写入，并核对输入仍是 Plan 绑定的那一份。前移的是只依赖 Plan 固定
   输入的离线检查；依赖集群现场状态的写前复检，以及补测后针对正式发布清单的检查，仍在 Apply 写入前执行。

生产路径清单、Plan 的检查清单与 Apply 的步骤只在
[工作流 Spec §10.3](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器) 维护。

## Considered Options

- **执行器保持取最新 main，在 CI 对已发布 tag 做兼容渲染**：渲染需要部署仓库的环境数据与密钥，CI 读不到这些私有
  输入，渲染不完整，证明不了新执行器能部署旧 tag。
- **保留「部署仓库 main 一动即拒绝」**：Apply 只使用 Plan 记录的提交，main 上不涉及生产路径的改动不会进入本次部署，
  为它们拒绝只会让运行重来。涉及生产路径的改动仍然拒绝，因为继续会部署已被后来的合入取代的生产配置。

## Consequences

- 部署某个 tag 时使用该 tag 自己的执行器，包括它的已知缺陷。执行器的修复随新 tag 进入 `deploy`、`diff`、`verify`、
  `accept`，需要时按[工作流 Spec §10.2](../architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)
  的紧急修复发版；`status`、`rollback` 等命令仍用派单提交，修复合入 main 后即生效。
- workflow 文件、job 门禁、Environment 与身份仍来自派单提交，部署步骤由 App 源提交中的执行器完成，两边支持的派发输入
  可能不同。App 源提交中的执行器遇到不支持的输入时拒绝运行。
- 不同版本的执行器会先后读写同一份集群内状态，例如预检结果库、密钥基准与部署日志。改变这些格式时，须让较旧的
  执行器拒绝新格式，不能误读。
- 运行期间本仓库 main 前进不再使部署或具名退场失败。部署仓库 main 上涉及生产路径的改动仍要求重新 Plan；
  `values.schema.json`、`deploy.sh` 与 `scripts/` 在迁移完成、部署仓库不再提供后，从生产路径清单移除。
- Plan 要在审批前完成渲染和各项离线检查，耗时变长；离线可查的失败在审批前报出，不必等审批和 Apply。需要补测时，
  Plan 只报告预检状态与镜像核对结果，正式完整 diff 在 Apply 补测后生成。Apply 发现输入与
  Plan 绑定不一致时拒绝写入，须重新派发。
- 三项改动依次在 #5441、#5442、#5443 实现，实现前仍按原规则运行。

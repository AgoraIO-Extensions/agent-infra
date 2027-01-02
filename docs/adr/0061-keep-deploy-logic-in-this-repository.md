# ADR-0061：agent-infra 的部署逻辑由本仓库提供

[整批迁移计划已取消](https://github.com/AgoraIO-Extensions/agent-infra/issues/5072#issuecomment-7917863400)。
已合入部分随原链保留。试点使用既有生产安装和核准的私有 chart、values，
按[部署目标与授权](../architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)执行。
下文保留原 [#5072](https://github.com/AgoraIO-Extensions/agent-infra/issues/5072) 对
[ADR-0055](0055-deploy-production-from-an-in-cluster-runner.md#按-tag-部署与-chart-分工) 的修订及取舍，不能据此删除私有入口或 chart。
Agents Anywhere 的 HCI 供应方部署职责见[工程 Spec §21.2.2](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#2122-agents-anywhere-供应方部署)。
「执行提交」（执行器运行所在受保护 main 提交的部署逻辑，部署仓库 main 只作数据输入）已被
[ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md) 部分取代：`deploy`、`diff`、`verify`、`accept`
改用要部署的 App 源提交中的执行器，部署仓库输入固定到 Plan 记录的提交；部署仓库只作数据输入不变。
2026-12-11 起执行器部分由 [ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) 修订：编排取派单提交，只有 chart、预检 Pod 渲染与 `template-validation.mjs` 从 App 源提交加载。

ADR-0055 规定 agent-infra 的部署仓库目录只提供环境配置、私有渲染入口与密钥，但没有检查来维持这条边界。2026-11-18，部署仓库 PR #169
把旧 lane 约 1.77 万行的发布脚本收为 221 行的 `deploy.sh`。执行器与 chart 迁入本仓库后，执行器仍调用部署仓库的
`deploy.sh prod <command>`，新的部署能力继续加在 `deploy.sh` 与 `scripts/` 中。到 2026-12-04，这部分回到 1021 行的
`deploy.sh` 加 93 个文件，约 7400 行逻辑、1.1 万行测试。部署逻辑因此要在两个仓库分别评审。部署仓库没有 CI，
测试失败要靠人工运行才能发现（[#5043](https://github.com/AgoraIO-Extensions/agent-infra/issues/5043)）。执行器、
chart 与部署逻辑的版本对应也只能靠测试夹具和文档维持。

原计划把 agent-infra 的部署逻辑迁入本仓库。`deploy.sh` 的各命令与 `scripts/*.mjs` 改写为 TypeScript，连同测试并入 `deploy/ack/`，
`verify-source.mjs` 与 `scripts/vendor/` 不迁移；
runner 与监控的通用安装逻辑一并迁入，并删除部署仓库 `agent-infra/` 目录自带的 chart。
该目录只保存环境数据、密钥，以及两类**环境适配代码**：员工目录源，以及 API 与 Worker 的环境配置模块。
这两类代码对接公司内部系统和账号，本身就是环境
配置。迁入的代码不写环境取值，一律从部署仓库读取，预览槽位 p1–p5 都能配置；执行器自身的凭据位置、身份与
生产目标校验仍固定在受保护代码中。执行器运行所在受保护 main 提交的
部署逻辑（所用提交的选择已由 ADR-0065 部分取代，见状态说明），部署仓库 main 只作数据输入。后续仓库分工见
[工作流 Spec §10.3](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

## Considered Options

- **只迁门禁、预检与验收，`deploy.sh` 与渲染留在部署仓库**：`deploy.sh` 是最大且改动最频繁的部分，也是各命令的
  入口。新能力仍会加在那里，两个仓库的版本对应问题也还在。
- **不迁，只给部署仓库加 CI**：能及时发现测试失败，但评审仍分在两个仓库，版本仍要两边对齐。
- **原样迁入 bash 与 `.mjs`，以后再改写**：会把 bash 带进全 TypeScript 的本仓库，执行器也仍要先调 shell 再解析输出。

## Consequences

原计划把通用逻辑的修改和测试集中到本仓库。代码与 Actions 日志公开，环境取值、内部域名和员工目录源
保留在部署仓库，原始输出留在受控环境中。原方案以生产与 p1 均渲染本仓库 chart、
回滚使用 Helm 存储的 manifest 为删除私有 chart 的前提。

原迁移期只接受发版必需的私有脚本修复，目标是最终只执行员工目录源及 API、Worker 两类环境适配代码。
该目标未整体实施。核对历史运行时须区分派单提交、App 模块与实际采用的私有输入，
参见 [ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) 及[工作流 §10.3](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

# ADR-0061：agent-infra 的部署逻辑由本仓库提供

> 保留部署逻辑归属与凭据边界。当前合入职责见[工作流 §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)。

状态：工作流 Spec §10.3 随本变更评审；迁移见 [#5072](https://github.com/AgoraIO-Extensions/agent-infra/issues/5072)。
本 ADR 取代 [ADR-0055](0055-deploy-production-from-an-in-cluster-runner.md#按-tag-部署与-chart-分工)「按 tag 部署与 chart 分工」一节中的部署仓库分工。
本决定适用于 agent-infra 自身的生产与预览部署及私有 helm 仓库的 `agent-infra/` 目录。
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

决定把 agent-infra 的部署逻辑迁入本仓库。`deploy.sh` 的各命令与 `scripts/*.mjs` 改写为 TypeScript，连同测试并入 `deploy/ack/`，
`verify-source.mjs` 与 `scripts/vendor/` 不迁移；
runner 与监控的通用安装逻辑一并迁入，并删除部署仓库 `agent-infra/` 目录自带的 chart。
该目录只保存环境数据、密钥，以及两类**环境适配代码**：员工目录源，以及 API 与 Worker 的环境配置模块。
这两类代码对接公司内部系统和账号，本身就是环境
配置。迁入的代码不写环境取值，一律从部署仓库读取，预览槽位 p1–p5 都能配置；执行器自身的凭据位置、身份与
生产目标校验仍固定在受保护代码中。执行器运行所在受保护 main 提交的
部署逻辑（所用提交的选择已由 ADR-0065 部分取代，见状态说明），部署仓库 main 只作数据输入。分批、冻结、兼容与直接删除的规则见
[工作流 Spec §10.3](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)。

## Considered Options

- **只迁门禁、预检与验收，`deploy.sh` 与渲染留在部署仓库**：`deploy.sh` 是最大且改动最频繁的部分，也是各命令的
  入口。新能力仍会加在那里，两个仓库的版本对应问题也还在。
- **不迁，只给部署仓库加 CI**：能及时发现测试失败，但评审仍分在两个仓库，版本仍要两边对齐。
- **原样迁入 bash 与 `.mjs`，以后再改写**：会把 bash 带进全 TypeScript 的本仓库，执行器也仍要先调 shell 再解析输出。

## Consequences

部署逻辑的修改走本仓库 PR。按[工作流 Spec §9](../architecture/SPEC-ai-native-development-workflow.md#9-合并)，
按当前工作流核对检查、讨论与合入权限。合入后这些代码何时带着生产凭据运行，按
[ADR-0069](0069-deploy-runs-the-dispatch-executor-with-app-render-modules.md) 的生效规则：编排、预检账本、门禁与回执自合入后的下一次派发起运行新代码，部署已发布 tag 也一样，部署仓库私有入口自行从 App 源检出加载的门禁除外；chart、预检 Pod 渲染与 `template-validation.mjs` 取所选 App 源提交，其修复随包含它的新 tag 生效。
本仓库的代码与 Actions 日志公开，所以环境取值、内部域名与员工目录源都不进入本仓库，部署入口的原始输出继续只写入
集群内日志。生产与 p1 只渲染本仓库的 chart，回滚使用 Helm 存储的 manifest，删除部署仓库自带的 chart 不影响二者。

迁移期间，尚未迁移的命令仍由部署仓库提供，但 `deploy.sh` 与 `scripts/` 不再增加功能，生产发版必需的缺陷修复除外。迁移完成后，执行器只执行部署仓库中的两类环境适配
代码，再往部署仓库加脚本也不会被调用；执行器的目录检查见 §10.3。

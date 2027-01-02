# ADR-0069：部署编排取派单提交，只有依赖 App 的渲染与校验从 App 源提交加载

状态：2026-12-11 负责人批准同日生产部署链过度设计只读审计 Q3 第 3 条（M8）；实现见
[#5506](https://github.com/AgoraIO-Extensions/agent-infra/issues/5506)。本 ADR 修订
[ADR-0065](0065-deploy-pins-the-app-executor-and-plan-inputs.md) 决定 1，ADR-0065 决定 2、3 不变。规则只在
[工作流 Spec §10.3「源码传输」](../architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)维护，本 ADR 只记录选择它的理由。

ADR-0065 决定 1（#5442，PR #5484）让 `deploy`、`diff`、`verify`、`accept` 整体运行要部署的 App 源提交中的执行器。
它消除了执行器与 App 版本错开（此前 7 次失败，例如 #5436 原生 Claude scope），但部署链自身的修复从此按 tag 冻结：

- v0.1.25 含 #5484，却不含 #5488；
- #5504 删除逐版本切换声明，要等包含它的新 tag 才对生产生效；
- 切换声明绑定执行器提交，执行器跟随 App 后每个版本都要重写（[ADR-0067](0067-drop-the-per-version-preflight-cutover-declaration.md)）。

同日审计统计，生产自 r170（2026-12-06）以来 `deploy` 成功 0 次、失败 15 次，没有一次拦下真实缺陷；每次修复都要等新 tag
才生效，拉长了恢复时间。

## 决定

1. 所有命令的编排、预检账本、门禁与回执都由派单提交中的执行器完成。部署链修复合入 `main` 后对下一次派发生效，部署已发布的
   tag 也一样。部署仓库私有入口自己从 App 源检出加载的门禁模块是例外，私有入口修改前仍随 App 源（见 Consequences）。
2. 执行器只从所选 App 源提交加载依赖 App 的纯渲染与校验：`deploy`、`diff`、`verify` 加载 chart（`deploy/ack/chart`）、
   预检 Pod 的规划与渲染（`deploy/ack/template-model-preflight.mjs`）和 `deploy/ack/template-validation.mjs`，`accept` 只加载 chart。
   App 源提交的选择与 App source 校验（受保护 main 历史、签名 payload、tree 核对）不变。
3. 模块路径上不能有符号链接，交给 Helm 的 chart 只含普通文件与目录；两个脚本须能导入并提供派单提交调用的函数。
   App 源提交的模块缺失、越出检出、导入失败或接口不兼容时，以固定错误码拒绝，不改用派单提交中的同名模块；回执只列出实际加载的模块。
4. 受保护预检工具继续把 App 源提交渲染的预检 Pod 与自己的受保护装配比对（#5437），测量使用 App 源提交的渲染结果。
5. 预览槽位按同一拆分：`deploy` 从本次所选 source 加载上述模块，`accept` 不从 App 源加载模块。

## Considered Options

- **保持 ADR-0065 决定 1**：部署链修复按 tag 冻结，r170 之后的每次恢复都要先发新 tag。
- **回到 #5484 之前，执行器与 chart 都取派单提交**：执行器按最新 main 渲染旧 tag，#5484 之前因此失败 7 次。
- **在 CI 对已发布 tag 做兼容渲染**：ADR-0065 已排除，CI 读不到渲染所需的私有输入。
- **去掉受保护装配比对，只用 App 渲染**：比对拒绝换名、换 Agent、跨主体 scope、伪造 attestation 与换签名公钥的预检 Pod，
  是跨 Agent 隔离检查，不能删。

## Consequences

- 编排、账本、门禁与回执的修复合入后，重新派发即生效，不需要新 tag，下文私有入口加载的两项门禁除外；chart、预检 Pod 渲染与
  `template-validation.mjs` 的修复随包含它的新 tag 生效。
- 派单提交必须能读取仍要部署的已发布 App 源的这三个模块。`main` 修改预检渲染时，受保护装配须继续接受这些 tag 的渲染
  （如 #5437 的 scope 契约识别），否则这些 tag 的补测以 `PREFLIGHT_PROTECTED_APP_DRIFT` 停止。
- 部署仓库私有入口从 `$AGENT_INFRA_CHART_DIR/..` 运行发布与 Eval 渲染入口。执行器把 App 源 chart 复制进一个只替换 `chart`、
  其余条目指向派单提交 `deploy/ack` 的目录，私有入口不需要修改。
- 原私有入口在渲染时从 App 源检出加载标准模板镜像仓库准入 `deploy/ack/standard-template-registry-preflight.ts`，
  预检结果复用时加载容量匹配 `deploy/ack/workload-capacity.ts`，并要求该目录是 App 源提交的干净检出。执行器无法在不弄脏检出、
  不绕过这项核对的前提下替换它们，所以这两项门禁的修复在私有入口修改前仍随新 tag 生效。改为从派单提交加载由
  [#5530](https://github.com/AgoraIO-Extensions/agent-infra/issues/5530#issuecomment-7727120323) 评估，未按该票整体切换。
  本仓库的[生产 Registry 准入](../../deploy/ack/PRODUCTION-TEMPLATE-REGISTRY.md)和[预检容量校验](../../deploy/ack/RUNTIME-PREFLIGHT.md#模板预检缓存状态)
  已按派单提交取源。回查时先分清实际调用的是哪一个入口。
- 删除 `deploy/ack/app-executor.json`。含该文件的 tag（v0.1.25、v0.1.26）中的执行器不再运行；本变更合入前派发的运行重跑时
  仍按 ADR-0065 运行。
- ADR-0067 与 [ADR-0068](0068-measure-production-templates-at-least-once.md) 中按 tag 生效的执行器规则，改为自本变更合入后的派发起生效。
  ADR-0065 对集群内状态格式的要求不变，「较旧的执行器」现在指较早派单提交的重跑。
- 预览 `deploy` 在所选 source 与派单提交不同时，另为该 source 安装依赖，供 App 模块加载。
- 公开回执分别记录派单提交、App 源提交与从 App 源加载的模块；部署后发布续做接受这种回执。

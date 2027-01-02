# 生产模板预检实测命令

下文的普通和留存批次属于旧生产链，与[单账号上线试点](runners/PILOT-EXECUTOR.md)分开。不作为 [1.0 Codex 发布](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)前置。

[旧生产 Apply](PRODUCTION-DEPLOY.md) 在既有租约内完成跳过判定、确认受保护 Plan 和尝试上限后，可调用：

```bash
node deploy/ack/production-template-preflight.ts \
  --deployment-root "$deployment_root" --env prod --rendered "$rendered_manifest"
```

部署根和最终渲染来自本次 Apply 的私有工作目录。命令核实派单执行器、Plan 回执、所选 App、
Kubernetes 身份和安装标记，再使用原部署输入解析与镜像投影。环境、源和临时材料须与同一次派单对应。
普通四模板与显式 ACS 的单项 Codex 都按渲染确定。双准入的 SDK 留存依据继续通过原计划和尝试账本读取。

命令仍提交原受保护的一次测量。它在打开运行目录前检查所选元组是否获计划许可、是否可尝试、是否已由
本次 Apply 注册。之前的 Apply 仍按原尝试规则处理。本次命令失败后交还固定错误，供原调用方处理。
缓存、运行目录、证据核验和整批采用沿用现有实现。成功回执包含采用时间、模板和退出时的清理警告。

留存实测在同一命令加 `--retained`。可加 `--force` 或设置
`AGENT_INFRA_PREFLIGHT_FORCE_RETAINED=1` 跳过普通留存容量复用。SDK 留存仍依据所选安装的
验证采用、历史原据和尝试账本判断。所有留存目标可以复用时，命令返回零份回执。

留存命令先核对整批所需目标及其 Plan 许可，再由既有调度器提交一次。实际启动和写证据前重新核对
来源与安装。每项完成后立即保存容量和逐项结果，随后按资源配置散列形成私有回执。
某项失败时停止启动新项，等待已启动项收尾。已保存的结果和各项固定失败码保留在归档与回执中，
命令退出 2 并返回固定错误。成功输出只含状态与写入的分组回执数。
同一 Apply 的留存测量只可提交一次，包括未写回账本或仅完成部分目标的情况。

两条实测路径共用受保护输入、固定选择的部署数据和账本，各自核实待执行目标。
普通及留存采用、复用使用[同一派单容量校验器](RUNTIME-PREFLIGHT.md#模板预检缓存状态)。
运行与挂载核验复查派单和 App 来源，沿用各自原有的容量元组、挂载和账本判定。
受保护运行核验在输出声明和诊断前再次复核来源。无 SDK 的挂载核验仍可在无归档与无需读集群时完成。
正式生产入口接线、最终远端归档与采用复核由原 Apply 调用方负责。

## 代码和证据入口

- [目标检查](TEMPLATE-PREFLIGHT-TARGET.md)与[运行目录](TEMPLATE-PREFLIGHT-RUN.md)决定作用范围和临时材料的归属。
- [普通批次](TEMPLATE-PREFLIGHT-CURRENT-RUN.md)按[实测任务](TEMPLATE-PREFLIGHT-MEASUREMENT.md)检查候选，成功后[整批采用](TEMPLATE-PREFLIGHT-ADOPTION.md)。
- [留存准备](TEMPLATE-PREFLIGHT-RETAINED-PREPARATION.md)、[调度与失败](TEMPLATE-PREFLIGHT-RETAINED.md)、[留存归档](TEMPLATE-PREFLIGHT-RETAINED-STORAGE.md)按目标保留结果。
- [只读核验](TEMPLATE-PREFLIGHT-VERIFY.md)区分[挂载检查](TEMPLATE-PREFLIGHT-MOUNT.md)和[运行容量](TEMPLATE-PREFLIGHT-LIVE.md)，不能代替实际测量或验收。

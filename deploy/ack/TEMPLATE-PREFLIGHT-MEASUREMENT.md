# 生产模板预检的任务与容量证据

生产入口可调用 `template-preflight-measurement.ts` 中的函数。调用方传入已选部署的模板发布、Worker 绑定、安装上下文与策略。镜像解析使用该部署已有的拉取映射，当前与留存任务分别绑定自己的 digest。所选 App 的准备器校验计算、transport 和资源散列。

- `prepareProductionMeasurement` 准备一个任务。普通任务整批交由 `stageProductionMeasurements` 调用所选 App 的准备器。
- `runProductionMeasurement` 在启动前复算候选，只运行受保护执行器现有的 `--production-job`。调度器提供并发槽位，工具负责尝试登记和恢复。任何失败都返回 `stopAdmission`，调用方据此停止接纳新任务。
- 成功结果含原始容量回执字节和 profile。采用前校验任务、来源、安装、镜像、时间、模型操作和资源绑定。留存还校验归属和清理证据。SDK 历史证据与台账的绑定由归档调用方继续完成。

状态目录须位于 Git 工作区之外，文件只写入本次私有状态目录。子进程日志权限为 `0600`，调用方仅报告固定失败码。凭据、调用参数和原始回执留在保护范围内。

# Runner 生产安装源码加载

[loadProductionEvaluationInstaller](production-installer-source.ts) 供已核准生产目标和安装身份的入口使用。
传入本次调用的私有工作目录，以及受保护的工具 chart 路径、完整工具提交和可选渲染模块路径。使用既有
`AGENT_INFRA_CHART_DIR`、`AGENT_INFRA_PRODUCTION_EXECUTOR_SHA` 和 `AGENT_INFRA_EVALUATION_RENDERER_MODULE` 输入。
工具提交须在该检出所记录的 `origin/main` 历史中，且检出干净。工作目录由调用端创建和清理。
[加载器](production-installer-source.ts)也检查进程环境。存在 Git 工作树、对象库、索引或配置覆盖变量时，
报 `DEPLOY_EVALUATION_INSTALLER_SOURCE_INVALID`。例如 `GIT_CONFIG_GLOBAL` 指向空文件、`GIT_CONFIG_NOSYSTEM` 只作隔离也会触发。
核对原受控启动环境，不改动来源检查或机器的全局 Git 配置。

加载器核对固定 App 模块及 chart 的检出类型、路径和 Git 对象字节。该工具检出安装的 `yaml` 须位于
同一 `node_modules` 内，版本须与冻结提交的声明一致。App 的 `prepareProductionEvaluationInstallation`
准备渲染目录和 chart，两个入口都从本次私有目录使用同一份 `yaml` 快照。调用结果提供
`installer.requireUnchanged()`，供安装器在授予权限前复核。

`AGENT_INFRA_SOURCE_WORKTREE` 和 `AGENT_INFRA_RELEASE_FILE` 绑定已选业务 App。它与工具检出各自校验。
调用方另传只作数据来源的部署目录。选源渲染仅通过异步 `installer.renderSelectedValues`。

入口按用途选择需要的接口。

| 安装步骤 | 加载方式 | 接线接口 |
| --- | --- | --- |
| 生产 Cache | `{ workloadAdoption: true }` | `workload.renderSelectedProductionWorkloadCandidate` |
| 生产工作负载 | `{ workloadAdoption: true }` | `workload.prepareSelectedProductionWorkloadAdoption` |
| 生产发布 Secret | 默认渲染路径 | `installer.renderSelectedValues` |
| 手工生产 Cache Plan | `{ cachePlan: true }` | `installer.renderSelectedValues` 与 `installer.cachePlanWorkerConfiguration` |

加载器将两个工作负载方法绑定到同一渲染器。手工模式独立提供 Worker 实际挂载配置的校验，并在调用前后复核工具与 App。
安装步骤继续负责已选值、模板输入层、历史、集群和授权验证。

```sh
node --test tests/ack-runner-production-installer-source.test.mjs
```

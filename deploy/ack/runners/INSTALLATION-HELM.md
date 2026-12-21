# Runner 安装的 Helm 命令

正式入口核验 UID、安装身份和上下文后，可通过
[绑定客户端](history-install-client.ts) 的 `installation` 选择一次安装动作，
并提供该动作的来源复核函数。客户端复用同一 kubeconfig、context、HTTPS 端点、身份和取消信号。
[installationHelm](installation-helm.ts) 核对每条 Helm 命令的原 argv 和 stdin，由私有子进程设置
`HELM_DRIVER=secret`。生产工作负载只取得 kubectl 调用。

- `production-caches` 只读固定 release 的 history 和 revision manifest，历史 namespace 使用同次核验的同址或分址位置。
- `production-secrets` 使用同次暂存 chart、获准部署根的两个值层以及生成的 JSON stdin。
  历史读取固定在专用 namespace，只允许原带 release 过滤的 list、history、manifest 和 values。
- `apply` 与 `ci-runners` 使用已选 OCI 仓库及原固定摘要。适配器把归档绑定到本次安装创建的私有目录。
  `apply` 保留控制器和 deploy、mirror、CI scale set 的原参数，`ci-runners` 只使用 CI 所需的渲染和升级。
  各步骤使用同次选定的原 values，原安装步骤继续核对 scale set 归档摘要及集群准备顺序。

客户端在启动前和子进程关闭后复查目标、来源及已校验的命令材料。失败诊断只保留原准入探测所需的固定信息。
未知结果不重放。授权创建发出后，来源漂移时只能在原目标读取该授权对象，核对本次尝试后按 UID 和
resourceVersion 清退。

生产缓存进程保留 60 秒、32 MiB。生产 Secret 渲染和读取保留 128 MiB。ARC 升级继续使用
`--atomic --wait --timeout 5m`。取消升级时先通知 Helm，最长等待原有 5 分钟回退窗口，进程仍未退出时强制终止。
普通 kubectl 请求只带一份 30 秒参数，缓存具名拒绝探测单独用 10 秒。创建命令受安装动作的资源和探测范围约束。
生产历史元数据、状态查询和日志元数据沿用各自的接口和限制。

```sh
node --test --test-reporter=tap tests/ack-runner-installation-{helm,process}.test.mjs
```

专项使用源仓库的实际安装步骤、合成输入及禁网替身。

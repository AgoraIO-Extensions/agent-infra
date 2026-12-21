# Runner 安装的 Helm 命令

正式入口核验 UID、安装身份和上下文后，用
[installationHelm](installation-helm.ts) 为当前动作装配 Helm 调用。
绑定客户端在私有进程闭包中继续提供同一 kubeconfig、context、HTTPS 端点、身份和 `HELM_DRIVER=secret`。
闭包继承安装入口的工作目录，并用该次安装的信号停止进程。适配器逐条传递原 argv 与 stdin。

- `production-caches` 只读固定 release 的 history 和 revision manifest，历史 namespace 使用同次核验的同址或分址位置。
- `production-secrets` 使用同次暂存 chart、获准部署根的两个值层以及生成的 JSON stdin。
  历史读取固定在专用 namespace，只允许原带 release 过滤的 list、history、manifest 和 values。
- `apply` 与 `ci-runners` 使用已选 OCI 仓库及原固定摘要。适配器把归档绑定到本次安装创建的私有目录。
  `apply` 保留控制器和 deploy、mirror、CI scale set 的原参数，`ci-runners` 只使用 CI 所需的渲染和升级。
  各步骤使用同次选定的原 values，原安装步骤继续核对 scale set 归档摘要及集群准备顺序。

来源及目标在进程前后复核。失败或结果未知后不重放，错误不带原始诊断和材料。
后续接线为进程闭包保留原 Helm `--timeout 5m` 以及足够承载生产清单的输出通道。
生产工作负载沿用原接管调用。生产历史元数据、状态查询和日志元数据各自沿用原接口。

```sh
node --test --test-reporter=tap tests/ack-runner-installation-helm.test.mjs
```

专项使用源仓库的实际安装步骤、合成输入及禁网替身。

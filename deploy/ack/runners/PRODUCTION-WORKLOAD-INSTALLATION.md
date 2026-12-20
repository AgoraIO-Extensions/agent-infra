# Runner 生产工作负载准入与授权

`installProductionWorkloads` 供已核对目标集群、API 端点及安装身份的入口调用。调用方使用[受保护安装器](../EVALUATION-STORAGE.md)
提供工作负载模块、部署根、已选生产发布的输入和同一集群的 Kubernetes 调用。步骤等待 `prepareSelectedProductionWorkloadAdoption`
按待部署模式渲染候选并完成历史取证，得到 Worker 注解表达式、变量和状态复核方法。历史来源沿用安装器选定的同址或分址 Helm 历史。

TypeScript 生成器固定 Deployment、StatefulSet、Job 和 Pod 的十个旧目标，保留 Helm Hook 生命周期、身份、CEL 和按对象名的拒绝规则。
发布 Service 沿用已迁入的准入组。已存在的绑定须归属当前生产 namespace，并按其 UID 和 resourceVersion 撤权。
随后安装准入，使用服务端 dry-run 验证四类工作负载和发布 Service 分别返回预期拒绝，最后应用和逐条回读旧 Role。
Service 探针使用客户端生成的同一合成对象完成有限次数的服务端重试。

在撤销已有绑定前以及授予访问前后复核 namespace UID 和接管证据。新绑定带独立的创建标记。响应不完整或结果不明时按名称读回；
观察到本次标记、角色和身份都吻合时，再按读回的 UID 和 resourceVersion 执行撤权。候选清单在内存中生成策略，只将准入和角色对象发送给 API。

```sh
node --test --test-reporter=tap tests/ack-runner-production-workload-install.test.mjs
node --test --test-reporter=tap tests/ack-runner-workload-parity/render.test.mjs
```

第二条命令需要 Helm 3.18.5 和本地已取回的 Git 对象。它从固定的公开 chart 树和合成 values
核对部署仓库 `bebdd76704782017f7d15ca5a65c0182b47c1ebf` 原生成器的 6 组输出与 66 组拒绝。
安装入口接线和真实集群 diff 由安装者在后续阶段执行。

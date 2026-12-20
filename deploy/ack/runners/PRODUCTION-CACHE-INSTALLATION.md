# 生产 ImageCache 授权安装步骤

`installProductionImageCacheAccess` 供已核对集群身份、API 端点和安装身份的入口调用。调用方提供同一端点的 Kubernetes 与 Helm 命令，
以及[受保护安装器](../EVALUATION-STORAGE.md)加载的工作负载模块、部署根和已选生产发布的输入。步骤等待 `renderSelectedProductionWorkloadCandidate`
按待部署模式渲染，随后复查已批准的 chart、工具和环境输入。Helm 命令只在选定的历史 namespace 使用 `HELM_DRIVER=secret`。允许同址和分址读取历史，
分址历史必须带现有的安装标记。ImageCache 的 Helm 归属仍按原准入中的受保护目标核对。

步骤读取全部留存的 Helm revision，并把它们与目标候选声明合并。相同名称必须有完全相同的批准内容。
授权对象按原角色、绑定、审批参数和准入规则生成；缓存读取和删除按名称限定，工作负载关联读权限仅限获准对象的名字。
安装步骤的唯一 ImageCache 创建请求为服务端 dry-run 探针。

撤销旧绑定前，回读并核对工作负载 namespace、历史和受保护渲染来源。撤销以绑定的 UID 和 resourceVersion 为前置条件。
写入参数、准入和角色后，要求 API 返回本次摘要对应的拒绝，再读回完整授权合同。授予前后重新核对 namespace、历史和来源；
授予后发现变化时，用新绑定的前置条件撤权。每次创建都有唯一标记。响应异常时按名称读回该标记，
确认属于本次写入后按读回的 UID 与 resourceVersion 撤权。返回值仅包含 revision、缓存名及具名的集群读取权限。

```sh
node --test --test-reporter=tap tests/ack-runner-production-cache-install.test.mjs
```

专项使用合成输入对照部署仓库 `4388829f2c39c7e76c6ee96e355e331f3af6b261` 的完整授权对象与拒绝场景，
以及受保护渲染、授权次序和回收。实际入口接线和集群 diff 在后续阶段执行。

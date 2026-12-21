# 生产标准模板镜像仓库准入

在受保护生产工作流的派单工作区根执行只读命令。

```sh
node deploy/ack/production-template-registry.ts \
  --deployment-root "$deployment_root" prod "$complete_manifest" "$kubeconfig"
```

命令通过锁定部署提交的 `registryAdmissionInputs` 获取当前和留存镜像、必须保留的绑定及 Secret 引用。
未启用的环境沿用原跳过回执。已启用的环境继续由选定的干净 App 提供渲染和 YAML 解析。
完整清单包含已渲染的命名 Secret 时直接核对其键。缺少该对象时只以原 kubeconfig 查询指定命名空间
和 Secret 的键名。准入检查不发 Registry 请求。回执仅含结论、固定失败分类和适用的源提交。

准入判定加载 `GITHUB_WORKSPACE` 中已验证派单提交的实现。命令核对受保护 main 的生产派单、
`RUNNER_TEMP/executor-commit.json` 中工作流已验证的提交与树、Git 索引和干净工作区。
普通检出的 HEAD 也须匹配，工作流校验过的 codeload 归档可以没有 HEAD。来源、文件或依赖缺失时以固定输入错误退出。

生产执行器在已核验 App 的预检清单和正式渲染两处调用本命令。每次传本轮锁定的部署根和 kubeconfig，以及其他门禁消费的
原始完整清单。执行器在建立连接和首次保存 Helm 输出时分别固定 kubeconfig 与清单的文件身份和原字节，
在使用前后复核。清单或 kubeconfig 发生变化时返回 `DEPLOY_PRODUCTION_RENDER_INPUTS_CHANGED` 并停止后续步骤。
准入调用前后还复核派单来源和锁定部署提交的部署数据适配。

首次到达准入时，执行器按派单锁文件安装根 `typescript` 和 `@agent-infra/image-registry` 的源码依赖（含 `jsonc-parser`），
并构建 `@agent-infra/contracts/workload`。命令执行派单的 TypeScript 源码，使用已选 App 的 YAML 解析完整清单。
仍由过渡部署入口完成的历史或恢复步骤继续遵循各自选定的命令路径。

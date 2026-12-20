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

正式预检清单和渲染接线时，调用方须为派单检出准备根 `typescript`、`@agent-infra/image-registry`
的源码依赖（包括 `jsonc-parser`）及构建后的 `@agent-infra/contracts/workload`。
现有生产 `buildExecutorVerifierDependencies` 的过滤范围为根、contracts 和 platform-core，
接线时需把 image-registry 纳入锁文件安装。门禁直接运行其 TypeScript 源码，使用已构建的 contracts。
选择 App 后仍由它自己的依赖提供 YAML。现有生产入口和部署仓库的数据提取按主 Issue 分段接续。

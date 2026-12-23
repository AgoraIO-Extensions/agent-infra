# Runner secrets 安装步骤

使用原安装身份和 `AGENT_INFRA_KUBECONFIG` 运行正式入口。

```sh
node deploy/ack/runners/install.ts secrets --deployment-root "$DEPLOYMENT_ROOT"
```

入口在首次 kubectl 调用前从已选部署根的本地 Git 配置核定唯一的 SSH origin，并在各次调用前后复核同一来源。
日志库存和 dry-run 只使用同一已绑定客户端的日志元数据通道。

已核验集群 UID、安装身份和上下文的入口调用
[installRunnerSecretsFromDeployment](secret-installation.ts)。调用端提供获准的部署根、仓库地址和以下已选原路径，
并用同一集群和身份绑定 kubectl 及日志元数据请求。

- `githubAppJson` 对应 `ARC_GITHUB_APP_JSON`。
- `githubAppKey` 对应 `ARC_GITHUB_APP_KEY`。
- `deployerKey` 对应 `DEPLOYER_DEPLOY_KEY`。
- `knownHosts` 对应 `DEPLOYER_KNOWN_HOSTS`。
- `acceptanceJson` 对应可选的 `DEPLOYER_ACCEPTANCE_JSON`，未设置或为空字符串时省略。

部署根只读取 `environments/prod/lane.json` 和 `runners/cluster.yaml`。安装器核对 UID、凭据文件及两份 Secret 的完整内容，
再检查 API 端点并应用集群清单。日志存储的准入、库存和授权准备成功后，依次写入 `arc-github-app` 和 `production-deployer`。
日志库存沿用 Table 投影及服务端 dry-run 的 PartialObjectMetadata 回读。

每条 kubectl 请求含一份 30 秒请求超时。安装器在请求前后复核所选来源和目标并检查取消。发生失败或写入结果未知时，
不重放写入。日志存储沿用自身原有的失败收尾，已经成功的前序步骤可能保留。安装材料只通过 stdin 传递，失败输出为固定错误。
实际集群安装与取证由安装者按原分工执行。

```sh
node --test --test-reporter=tap tests/ack-runner-secret-installation.test.mjs
node --test --test-reporter=tap tests/ack-runner-secret-entry.test.mjs
```

## 试点独立版本

[试点固定配置交付](PILOT-INPUT.md) 规定准备、一次创建、只读核对、按版读取和撤权检查。
本页原有安装动作不写试点版本。不得在共享的部署 Secret 上附加试点数据。

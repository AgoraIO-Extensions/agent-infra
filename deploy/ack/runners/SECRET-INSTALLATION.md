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

## 试点离线输入的隔离验证

[#6053](https://github.com/AgoraIO-Extensions/agent-infra/issues/6053) 尚无核准的正式离线通道。
现有共享对象还有安装状态查询和其他材料供应程序整对象读取，禁止向其增加包、指针或核准信息。
受保护的 [Deploy pilot](../../../.github/workflows/deploy-pilot.yml) 仍只接收 tag，使用原生产 OIDC 和原 Git 入口。
工作流没有离线开关。OIDC 能认证作业，无法单独证明材料只交给本次部署进程，也无法在中断后查询交付结果。

合成验证使用 [安装入口](install.ts)、[部署入口](../pilot-deploy.ts) 和[模拟外部边界](../../../tests/support/pilot-input-fixture.mjs)。
使用 Node 24 和已构建的试点依赖运行以下测试。

```sh
node --test tests/ack-pilot-input.test.mjs tests/ack-pilot-preflight.test.mjs tests/ack-pilot-deploy.test.mjs
```

接入前，上线负责人须分别核实以下条件。缺证时停止，不能用测试边界、作业临时目录、标准输入或其他环境替代交接。

1. 在现有权限内证明交付用途、目标及唯一标识、获准维护者、全部能读取完整内容的主体和适用容量。
   需要按版本具名读、按原标识和前版条件原子切换、保留已确认版、按原操作只读对账。
2. 独立核准应用与 Helm 完整提交、私有仓库来源和当次 main 的可信快照。核定 prod 目标、安装标识、
   全部必需文件与静态依赖、仅用于展开别名的源路径和材料引用。脚本只读固定提交的 Git 对象，
   校验其为核准 main 的祖先，拒绝来自工作目录、跨范围或多跳的别名。清单和内容不得写入普通工作区。
3. 以受保护来源独立核定计划摘要和压缩包预期摘要，并证明接收者与本次工作流 SHA、运行号、尝试、
   部署程序和唯一进程相符。不能从交付对象反推核准值。授权证据结构见 [PilotApproval](../pilot-input.ts)。
4. 在 [维护流程](pilot-input-installation.ts) 的模拟中，准备阶段核对只读快照、完整解码和容量，
   仅在私有目录排他保存摘要。提交前重建并比对，持久记录操作号、计划摘要和预期摘要后只尝试一次。
   响应丢失、竞争或中断后仅用原操作查询，逐项核对目标、版本变化、前版链、活动摘要、载荷和原绑定。
   记录残缺、乱序或证据不一致时保持未知，不重放、不覆盖、不切回旧版。
5. 模拟按所有字段解码后的字节数计量。可用候选上限为核准容量减去其他字段、全部保留版和切换后指针。
   余量再扣除含绑定及清单的压缩包。外层 Base64 长度用于传输计量。模拟对象的容量与压缩率均不能用于现场放行。

真实来源授权和交接程序仍需核实并另行接入。现场发布和验收由上线负责人安排，不重跑历史作业。

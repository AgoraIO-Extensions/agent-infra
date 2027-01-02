# ACK 通用 chart 渲染核对

下文说明仓库内 ACK chart 的渲染与旧链兼容性。它与[通用拓扑 chart](../README.md#通用-helm-chart)分开。
[试点](runners/PILOT-EXECUTOR.md)使用核准的私有 chart 与 values，不沿用旧生产 Plan 或预检批次。

`deploy/ack/chart` 包含可复用的工作负载、配置 Secret、目录源、证书、ImageCache 和 Hook 模板。
主机名、内部服务地址、凭据、镜像 Digest、批准记录及专用开关的取值由私有 Helm 仓库的环境配置提供。
配置文件和渲染结果可能包含 Secret，不得提交到公共仓库，也不能直接输出到 CI 日志。

## 默认配置与回归测试

```bash
node --test tests/ack-*.test.ts
```

默认关闭 chart 自建 Secret、配置模块、目录源、证书和 ImageCache；原有外部 Secret 引用继续有效。
生产形状 fixture 使用保留域名和合成数据，覆盖这些资源及 Connection 安装的正反向门禁。
它不替代真实生产 release 的等价核对。配置模块必须显式导出所需配置；无法静态核对的
`export *` 会被拒绝，避免间接覆盖 API/Worker 的共享安装声明。

`worker.executorInstanceStartupApprovedImages` 由环境提供精确 Digest 清单；每条启动批准仍需
`verificationRef`，清单之外的批准不能渲染。默认空清单不会批准任何镜像。
启用 Session ECI 调度时，chart 使用同一架构配置生成准入策略与 Worker 的放置期望；
由平台单独维护准入策略的环境也向 Worker 投影该配置。`worker.piSessionPlacement` 仅用于读取旧 values。
`worker.nativeMetadataGateway.agentCallbacks` 默认保留公共 chart 的 Agent 回调策略，旧 Worker 环境须显式记录兼容取值。
迁移 Job 可显式提供 deadline 与通用 resources，未提供 resources 时使用对应组件的资源声明。

## 受保护执行器的渲染契约

生产 Plan 与 Apply 先固定部署仓库环境提交及发布回执，再选用该 App 提交的 chart 和 Worker
`template-publication.mjs`。在 App chart 标注 `agent-infra.agora.io/production-values-renderer: "1"` 时，
`production-deploy.ts` 调用 `renderSelectedProductionValues`。输入包括已选环境目录、发布回执的
run、attempt、来源和镜像清单、发布仓库前缀、所选 App 的 Worker 模块，以及已核准的绑定与保留列表。
对这个路径，所选版本必须有自己的镜像绑定文件。Apply 只在最终 Helm 写入前加入密钥基准 SHA、
基准的作用域和所用环境提交三项已核准的元数据。

生成层为 UTF-8 JSON 单行，末尾一个换行。缺项清单按模板顺序以换行分隔，末尾无换行。
预检模式省略模型验证及容量回执，缺项清单为空。选择性模式可以报告缺少的 Claude、OpenCode、Pi
验证回执。Codex 验证和 Worker 容量回执仍是必需输入。公开渲染器的严格模式要求全部回执。
已登记绑定仍从原选定目录读取。旧 digest 仍随 Worker 绑定和 ImageCache 进入原 Registry 门禁，
`images.requiredRetainedTemplateBindings` 继续由同一门禁校验。

生产预检实际执行 Helm lint 和 template，依次读取环境层、通用层、生成层和执行器的 Worker
覆盖层。独立历史 namespace 仍使用原工作负载 namespace 参数。完整清单先交现有 Registry 门禁，
再交 ImageCache 选择及模板预检。切换前的 App chart 继续走其兼容入口。已选公开路径中的提交、
回执、绑定或渲染错误停止该调用。

其他生产命令通过固定环境提交的 `deploy.sh` 消费生成层。新版 App 要求脚本头部声明
`# agent-infra-production-values-contract: 1 verified-copy`。环境脚本缺少匹配的声明时，执行器以
`DEPLOY_PRODUCTION_RENDER_CONTRACT_UNSUPPORTED` 结束。配对时执行器显式传入
`AGENT_INFRA_PRODUCTION_VALUES_CONTRACT=1` 和两个绝对路径
`AGENT_INFRA_PRODUCTION_VALUES_FILE` 和 `AGENT_INFRA_PRODUCTION_MISSING_VALIDATIONS_FILE`，
以及 `AGENT_INFRA_PRODUCTION_RENDER_INPUT_SHA256`。执行器先清除继承的这些变量。
每次调用重新生成两份 `0600` 普通文件，存放在发布回执旁的同一个
`production-render-*` 目录内，文件名分别为 `values.json` 和 `missing-validations`。缺项文件可为零字节。
执行器从 Plan 固定的环境提交读取 `deploy.sh` blob，核对实际脚本的字节。环境提交或消费者发生变化时
须重新生成 Plan。执行器在渲染前核对所选 App 的 chart、完整 Worker 覆盖层、绑定以及实际环境输入。
配对脚本在消费时调用执行器的 `production-render-protocol.ts`。该入口一次读取四层、缺项清单和发布回执，
以执行器给出的摘要核对路径、层序和字节，再把核过的字节写入本次命令的私有临时目录。
缺少或改动任一输入会在 Helm 前终止。Helm 按原顺序使用核对后的四层，缺项仍交原模板安置检查，发布步骤仍读取
本次生成层。历史 App 继续使用其兼容入口。
现场切换和端到端结果由发布回执取证。

预览由 `preview-helm-write.ts` 调用 `renderPreviewChart`，依次使用所选槽位的环境层、通用层、
生成层、证书层和可选来源层。生成层与清单进入 Helm、Registry 和网络门禁。槽位、发布回执及
环境输入不一致时终止该调用。Registry 前缀与证书身份随槽位选择。

## 发布输入的读取与复核

`deployment-release-inputs.ts` 的 `selectDeploymentReleaseInputs` 接收受保护调用方选定的
环境 checkout 根目录、环境名、发布 Registry 前缀、可选的预期 App SHA 和调用环境变量。
该入口读取 `AGENT_INFRA_RELEASE_FILE` 指定的发布原件，并返回 `releaseSha256`（原件字节
的 SHA-256）、以下读取方法及 `confirm()`。仅在已确认历史文件路径时传入
`allowLegacy: true`；若发布文件已指定，其缺失或校验失败均终止。

- `deploymentRelease()` 返回原回执的完整对象，包括未参与渲染的历史元数据。
- `environmentLane()` 返回该环境的 lane，回执只覆盖 source，专仓预览还投影本槽 Registry
  前缀与标准模板仓库。历史预览 lane 同样校验共享或所选槽位的专仓路径。保留 namespace、
  集群 UID 和其余环境字段。历史共享仓保留留存绑定，且不允许标准模板指向预览专仓。专仓不允许留存绑定。
- `releaseManifest("templates-amd64")` 返回发布清单原对象，校验 App 提交、平台、应有模板及
  镜像仓库和 digest。预览原件还按已安装发布契约完整核对十个镜像，包括 custom-agent-base。
  历史路径从同一 checkout 的 `releases/` 读取。
- `deploymentTools()` 返回 `{ worktree, toolsSha }`。生产及 p2–p5 取选定 App 工作树；
  p1 继续核对受保护 main 派单、工作树、版本及 chart。生产调用方另用
  `resolveProductionPreflightSource` 验证派单执行器身份。
- `imageConfigurationDirectory()` 和 `imageConfigurationModule(role)` 复用生产兼容层，
  并沿用预览的发布 digest、Registry 与路径标记投影；模块只按文本读取。配置文件的真实路径
  必须在所选环境内，版本目录和绑定文件必须属于所选 App，允许同一范围内的历史文件别名。

同一个调用过程保留此对象，并在执行及读回前调用 `confirm()`。该方法复查发布和 lane 原件的
身份及字节、已读取的清单与配置、已选版本目录的设备号与 inode、已选工具工作树与版本。
源或目标无效返回
`DEPLOY_RELEASE_INVALID`，发生输入漂移返回 `DEPLOY_RELEASE_INPUT_CHANGED`；镜像清单沿用
渲染器的 `CACHE_RELEASE_SOURCE_MISMATCH`、`CACHE_RELEASE_INCOMPLETE`、
`CACHE_RELEASE_DIGEST_INVALID`、`IMAGE_REPOSITORY_NOT_PUBLISHED`。预览清单错误为
`PREVIEW_INSTALLED_RELEASE_INVALID`，专仓错误为
`PREVIEW_RENDER_REGISTRY_INVALID`，工作树错误沿用预检来源错误。

[整批迁移已取消](../../docs/adr/0061-keep-deploy-logic-in-this-repository.md)。[生产预检取源](production-preflight-source.ts)从派单提交核对 Registry 准入与容量校验器。
固定环境 Git 提交、受保护生产派单、实际目标和 Registry 准入仍由各自现有调用方复核。

## 生产 release 等价核对

在 clean checkout 中，使用固定的私有环境版本、release revision、Kubernetes 版本和具名 kubeconfig。
按[实际采用的渲染器](#受保护执行器的渲染契约)生成该环境的 values，再只读获取该 release 的普通 manifest、Hook 和 metadata。
使用同一 release 名称及 namespace 渲染公共 chart，核对前后 metadata 的 revision 未发生变化。

```bash
umask 077
helm get manifest "$RELEASE" -n "$NAMESPACE" --kubeconfig "$KUBECONFIG_FILE" > "$BASELINE_MANIFEST"
helm get hooks "$RELEASE" -n "$NAMESPACE" --kubeconfig "$KUBECONFIG_FILE" > "$BASELINE_HOOKS"
helm template "$RELEASE" deploy/ack/chart -n "$NAMESPACE" --kube-version "$KUBE_VERSION" \
  -f "$PRIVATE_ENV_VALUES" -f "$PRIVATE_CHART_OVERRIDES" -f "$PRIVATE_GENERATED_VALUES" > "$CANDIDATE_MANIFEST"
```

将 baseline manifest 与 Hook 以 YAML 文档分隔符合并到受控文件后执行：

```bash
node deploy/ack/compare-chart.ts "$BASELINE_WITH_HOOKS" "$CANDIDATE_MANIFEST"
```

比较器忽略 YAML 键顺序和资源文档顺序，保留数组顺序，比较全部字段，包括 Secret data、
Hook 和注解；重复资源或无效 YAML 会失败。输出只包含资源计数及发生差异的资源标识。
差异须为零，或逐项记录并取得确认。私有证据保留源码版本、release revision、输入与输出摘要及比较结果。
整个流程不执行 upgrade、apply 或部署入口切换。

## 仓库外的部署输入

域名路由 Owner 输入验证器使用独立评审的 target 文件，不从待验证 bundle 推导允许的目标：

```bash
node deploy/ack/domain-route-owner-input.ts "$OWNER_BUNDLE" "$SOURCE_SHA" "$EXPECTED_CAS" "$REVIEWED_TARGET"
```

target 包含 `agentId`、HTTPS `origin`、不同的 `platformOrigin` 与 `tlsSecretName`。
验证器继续核对精确 hostname/SAN、Agent/path、source SHA、CAS、证书交付与元数据引用。
JSON Schema 只校验文档形状；部署前必须执行语义验证器。

个人 Relay Key 的 billing URL 由可信部署配置提供；仅接受 HTTPS 的固定 `/v1/sub2api/billing`
路径，禁止 userinfo、query、fragment 和重定向。Owner 请求不能提供该地址。
Connection GitHub E2E 使用受保护的 `connection-e2e` GitHub Environment 变量
`CONNECTION_E2E_ENDPOINT` 指定 HTTPS `/mcp` 地址；启用工作流前须由环境负责人配置。

可选值 `workloadNamespace` 指定业务对象、Hook、ServiceAccount 与集群资源引用所在的业务命名空间。
默认沿用 Helm 的 release namespace。渲染独立历史存储方案时，将 `helm template -n` 设为历史
namespace，将 `workloadNamespace` 设为原业务 namespace。Helm 归属注解仍指向 release namespace。
迁移已安装的 release 还需单独处理保留历史、旧 Hook 和对象归属，见 [#4630](https://github.com/AgoraIO-Extensions/agent-infra/issues/4630)。

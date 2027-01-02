# Codex Pilot 运行装配

标题中的 Codex Pilot 是原镜像名称。[单账号上线试点](../../docs/architecture/SPEC-ai-native-development-workflow.md#部署目标与授权)使用独立入口。
[1.0](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)只支持通过 Paseo 发布的 Codex。先核对[实际运行通道](../../packages/agent-runtime/README.md)。
下文保留原 Native、直连适配、其他模板和多镜像套件的装配说明。它们不增加 1.0 的联调、预检、排障或验收任务。

[固定 Skill 与镜像安装](skills/README.md) · [Codex 上游接口与回调版本](vendor/codex/README.md)

模型输入遵循[工程 Spec §10.7](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。
Host 不读 Platform DB、ModelCatalog 或部署解密 keyring。启用 Connection 时，只有[受保护客户端](../../apps/agent-runtime-host/README.md)
可按安装读取调用凭据，Provider 原始凭据留在 Connection。

## 固定镜像

`apps/agent-runtime-host/Dockerfile` 在构建时安装 Codex `0.153.0`，支持
`linux/amd64` 与 `linux/arm64`。固定资产、SHA-256 与 LICENSE/NOTICE 的来源记录在
[`codex-release.json`](../../packages/agent-runtime/src/codex-release.json)。安装程序验证压缩包、
解压后的可执行文件和法律文件，最终镜像保留 `/opt/codex/share/` 中的来源与法律信息。
安装程序同时生成标准 Codex 模板的模型目录 `/opt/codex/share/models.json`：内容就是固定
commit 的 `codex-rs/models-manager/models.json`，平台不追加、不改写任何条目
（[ADR-0030](../../docs/adr/0030-source-standard-template-models-from-relay.md)）。内置目录与生成
结果的摘要固定在
[`codex-models.json`](../../packages/agent-runtime/src/codex-models.json)，任一不符
即构建失败；正式入口按同一摘要复验该文件，官方 lane 以 `model_catalog_json` 加载它，使固定
Codex 只用进程内目录、不向模型端点请求 `/models`。Owner 选择的模型不在内置目录中时，固定 Codex
使用默认回退元数据和默认指令；模型与档位能否使用由保存时的真实请求判定，见
[Platform API 部署说明](../platform-api/README.md#标准模板的模型与推理档位)。升级 Codex 后，用
[`codex-models.mjs`](codex-models.mjs) 重新生成摘要。
安装仅接受该官方 release，不接受派生二进制。新文件先在同级临时目录完整校验，再替换原安装；
替换失败时恢复原目录；替换成功后清理旧目录失败只输出警告，不撤销已生效的新安装。
目录和二进制固定为 `0555`，元数据为 `0444`，镜像内统一归 root 所有。
正式入口在启动原生进程前复验摘要、ELF 架构、精确文件清单及从根目录开始的不可写目录链，
拒绝软链接、可写文件或 root Runtime。Bridge 再验证版本与协议 Schema。启动不下载依赖。

正式启动使用 `sh ./start-runtime-host.sh`（镜像内为 `/app/start-runtime-host.sh`）。launcher
在启动 Node 前拒绝 `LD_*`、`DYLD_*` 及 Node preload/诊断环境变量，将 core dump 的软、硬上限
均设为零，并传入 `--disable-sigusr1`。所有 Driver 装配在读取私有配置前复验实际进程保护；直接运行
`node dist/index.mjs` 不能替代正式入口。生产入口固定使用 `/usr/local/bin/node` 和可信 `PATH`，
不消费 Workload 提供的可执行路径。在仓库根目录先执行 `pnpm --filter @agent-infra/agent-runtime-host... build`，
再用 `pnpm --filter @agent-infra/agent-runtime-host dev` 启动。[开发脚本](../../apps/agent-runtime-host/package.json)向启动器传入当前 Node 绝对路径。
需要监听源码时另开 `pnpm --filter @agent-infra/agent-runtime-host build --watch`。Worker 同样在创建 Workload 前拒绝上述 loader 环境或 Secret 名称。

### p3 Paseo stdio 候选入口

在获准的 p3 Codex 新会话中，Host 用 `/opt/paseo/stdio/p3-launch.mjs` 的
`preparePaseoP3StdioLaunch` 在独占的 Session Pod 挂载中准备 `/run/paseo-stdio/p3.sock`，
就绪后用 `paseoP3StdioDeclaration()` 在同一固定 Paseo SDK 会话中声明唯一服务。
镜像内的固定启动命令清空进程环境、固定 cwd，再进入只转发字节的 relay。Host 以实际运行
布局、当前原许可及原控制连接管理一次接入，收到 `{ instance, stream }` 后继续核验同一会话、
执行、调用与原操作。业务凭据和授权由 Host 的原客户端处理。撤回、失联或 p3 字节通道
任一方向到达 EOF 时，结束本次接入及 relay。等待返回的 `closed` 后再按新的原许可准备新一轮。

Codex 使用 SDK 的精确工具 `toolPolicy`。按[通道核验](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-codex-候选的通道核验)
核实原许可、固定发行版、目录、真实工具帧、应答及撤回。其余 Provider 的扩展和工具限制只用于维护已有绑定。

## 自动发布

[Publish images](../../.github/workflows/publish-images.yml) 当前生成 `linux/amd64` 镜像。
[索引发布器](../release/publish-image-indexes.mjs)只接受该架构的唯一 manifest，并回读比对原 digest。
普通 `main` push 不触发这条发布链。

| 入口 | 索引标签 | 发布内容 |
| --- | --- | --- |
| `v*` tag push | 对应 Git tag | 基础设施与 Platform 两组 |
| `full_release=true` | `release-<source_sha>` | 固定完整源码 SHA，在同一 run 与 attempt 核对两组回执 |
| 单独 `smoke=true` | `smoke-<run_id>-<attempt>` | 只发布基础设施组，不能作完整发布回执 |

基础设施组包括 RuntimeHost、Codex、Claude、OpenCode、Pi、[自定义父镜像](../images/custom-agent-base/README.md)、
Agents Anywhere Adapter 和隔离接收端。Platform 组包括 Web、API、Worker 和目录同步。
当前工作流在构建与索引阶段绑定多个镜像。保留共享来源、安装和隔离检查，遇到额外业务前置交回原开发处理。
具体环境从部署回执确定所用子集。

稳定版本 `vMAJOR.MINOR.PATCH` 的版本索引通过后才提升 `latest` 并回读。
预发布、smoke 和按 SHA 的发布不提升 `latest`。实际部署固定不可变 digest。
镜像发布不登记模板、不提升 readiness，也不代表业务通过。

## 镜像安装层重复构建验证

发布入口仍执行两次无缓存构建并比较 OCI Digest。生产安装层在同一 `RUN` 中清理 npm
日志/缓存、Node 编译缓存、apk/apt 日志与索引、ldconfig 辅助缓存和 fontconfig 生成缓存，避免
inode、时间与进程相关内容进入镜像层。fontconfig 缓存记录构建时目录 mtime，导出时间戳归一后
运行时本就判定失效；动态链接仍使用 `/etc/ld.so.cache`。

已有明确归属且支持 OCI exporter 的 Docker context 和 Buildx builder 时，可独立验证实际
Dockerfile 的生产安装命令；该检查不构建业务部署、不推送 Registry，也不替代完整发布验收：

```bash
IMAGE_RELEASE_TEST_DOCKER_CONTEXT=your-owned-context \
BUILDX_BUILDER=your-owned-builder PLATFORM=linux/amd64 \
  node --test --test-concurrency=1 tests/image-installation-reproducibility.test.mjs
```

`PLATFORM=linux/arm64` 可独立验证另一架构的构建，不产生工作流发布回执。需要构建代理时显式设置
`IMAGE_RELEASE_TEST_BUILD_PROXY`；需要缩小反馈范围时用 `IMAGE_RELEASE_TEST_IMAGES` 选择
`agent-runtime-host,platform-api,platform-worker,enterprise-directory-sync,web,custom-agent-base`
中的镜像。未声明 context 时普通测试跳过该集成检查，实际发布的双构建门禁继续保留。

## 部署输入

正式单账号的传输选择、存量核查和退出范围见 [Codex 单账号采用与旧路径盘点](CODEX-PASEO.md)。

以下 `AGENT_INFRA_*` 输入只能由受信部署装配。Owner 与 HTTP 请求不能选择 Driver、原生路径、
endpoint 或 credential。`AGENT_INFRA_RUNTIME_DRIVER=codex` 只指定 Driver，`fake` 仅用于独立测试。
Paseo 使用 `AGENT_INFRA_RUNTIME_TRANSPORT=paseo-sdk-pod` 和核准的会话绑定。
[p3 使用普通 V4 模型投影](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#p3-首装的普通预览模型预检)，不要把下文的原生 V2 示例用作 p3 输入。
Linux Codex Native 须显式选择已准入的执行边界，适用模式以
[工程 Spec §11.2](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)
为准；模式、专属资源或 Worker 签名绑定缺失时拒绝启动。

| 环境变量 | 内容 |
| --- | --- |
| `AGENT_INFRA_RUNTIME_AGENT_ID` | 当前 Agent ID；Grant 必须绑定该 Agent |
| `AGENT_INFRA_RUNTIME_DATA_DIR` | 当前 Agent PVC 的绝对挂载路径，镜像默认为 `/var/lib/agent-runtime` |
| `AGENT_INFRA_RUNTIME_TRANSPORT` | 正式单账号采用后，Worker 为新 Codex 会话投影 `paseo-sdk-pod`。旧会话按原绑定恢复 |
| `AGENT_INFRA_RUNTIME_MODEL_CONFIG` | 按实际 Driver 和通道解析。单账号 SDK 使用无凭据的 V4 模型投影，原 Native V2 示例见下文 |
| `AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_*` | 仅旧 V2/V3 配置按模型选项引用。V4 不注入这组变量，Relay Key [按 Execution 绑定](../../docs/adr/0016-bind-relay-key-to-execution.md#决策) |
| `AGENT_INFRA_RUNTIME_WORKER_ID` | 受信 Worker 身份；Codex 必填，或由下述 readiness binding 提供 |
| `AGENT_INFRA_RUNTIME_READINESS_BINDING` | 可选的 `WorkloadReadinessBindingV1` JSON，精确绑定 Worker、Agent、revision、fence 与镜像 Digest |
| `AGENT_INFRA_RUNTIME_ISOLATION_MODE` | Linux Codex Native 必填。标准专属 Pod 使用 Worker 签发、Host 校验的 `container-boundary` 与 Provider `workspace-write`；[独立 executor 方案已停止](../../docs/adr/0041-propose-credential-free-codex-session-executor.md#状态)。SDK Pod 使用自身的签名作用域。 |
| `AGENT_INFRA_RUNTIME_SERVICE_TOKEN` | Worker 到 RuntimeHost 的服务认证凭证 |
| `AGENT_INFRA_RUNTIME_GRANT_KEY_ID` | 已批准的 Grant 签名公钥标识 |
| `AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY` | Ed25519 PEM 公钥 |
| `AGENT_INFRA_RUNTIME_GRANT_ISSUER` | 预期 Grant issuer |
| `AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_ORIGIN` | 固定 Worker current-confirmation origin；只接受受信部署注入的 `http://` origin |
| `AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN` | Host→Worker current-confirmation 服务凭证；不从请求字段读取 |
| `AGENT_INFRA_RUNTIME_NATIVE_METADATA_DEPLOYMENT_MODULE` | 可选 `file:` URL；若提供则导出 `createRuntimeNativeMetadataReadAssembly({ environment, host, current })`，负责额外部署绑定。未提供时 Host 使用仓库内建的 Ed25519 proof verifier 和 durable original-Execution→native-Session resolver；两者都不能接受调用方 URL、主体、Host scope 或 native session 字段 |
| `PORT` | HTTP 监听端口，默认为 `3003` |

Native metadata 的 Host 读取只有在 Worker origin、service token、Grant public key、issuer、
worker ID 和 key ID 可组成固定 assembly 时才会装配；缺失、依赖不可达或 durable binding
无法确认时保持 `503 unavailable`。如果显式部署模块存在，它必须通过同一 Host/Worker
contract 返回 assembly；模块失败不会回退到未验证的请求字段。

原 Codex Native V2 的模型配置示例，不含凭据。

```json
{
  "schemaVersion": 2,
  "configVersion": "active-revision-1",
  "defaultModelOptionId": "codex-default",
  "defaultReasoningLevel": "medium",
  "modelOptions": [
    {
      "modelOptionId": "codex-default",
      "endpoint": "https://approved-model.example/v1",
      "model": "gpt-5.2",
      "reasoningLevels": ["medium", "high"],
      "credentialEnvironmentVariable": "AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_CODEX_DEFAULT"
    }
  ]
}
```

模型选项、凭证传递、原生路由与失败处理遵循
[工程 Spec §10.8](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#108-codex-原生模型传输边界)。

`host.json` 与 `codex-driver.json` 位于该 Agent 数据目录；Driver 使用 #403 的
`codex-driver.json.native` 持久目录装配，已结束 Turn 的 journal 归档在
`codex-driver.json.journals`（[HLD §8.2](../../docs/architecture/HLD-agent-runtime-M1.md#82-事件去重)）。
关闭进程不删除这些业务数据，损坏或丢失状态仍按
[HLD §7.3](../../docs/architecture/HLD-agent-runtime-M1.md#73-重启恢复) 拒绝替代恢复。

`codex-driver.json` 的 `schemaVersion` 2 引入 journal 归档，新镜像启动时原地升级版本 1
状态并归档已结束 Turn。不含归档支持的旧镜像拒绝版本 2 状态，因此镜像回滚只能在新镜像首次
启动该数据目录之前进行；之后回滚须先发布同样支持版本 2 的镜像。

## 就绪证明与历史 Session 迁移

设置 readiness binding 后，`POST /internal/runtime/v1/readiness` 同时验证服务认证与独立的
`readiness.read` 签名证明；两处 Worker ID 若同时配置必须一致。该入口遵循
[工程 Spec §9.3](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#93-服务端授权上下文)，
只返回就绪状态，不创建业务 Session，也不授予执行权限。

旧 Session 只有在部署方核实历史来源和 Platform 已提交的迁移审计后，才能使用独立 Ed25519
信任根签发的映射建立原主体关联。Host 校验完整旧执行集合及当前 Workload 绑定，保留原
native Session、操作摘要与已知结果；没有证明时继续拒绝恢复。启动时先在隔离副本中验证迁移，
通过后才打开原 journal 并应用；无效执行集合不会触发原文件的启动恢复写入。
签名映射不是业务或控制 Grant，后续操作仍须单独授权。

| 环境变量 | 内容 |
| --- | --- |
| `AGENT_INFRA_RUNTIME_LEGACY_MIGRATION_FILE` | 签名 envelope 文件的绝对路径 |
| `AGENT_INFRA_RUNTIME_LEGACY_MIGRATION_PUBLIC_KEY_FILE` | 独立 Ed25519 PEM 公钥文件的绝对路径 |
| `AGENT_INFRA_RUNTIME_LEGACY_MIGRATION_KEY_ID` | 映射签名 key ID |
| `AGENT_INFRA_RUNTIME_LEGACY_MIGRATION_TRUST_ROOT_UID` | 必须为 `0` |

映射与公钥须由部署方挂载在 Agent 可写数据目录外，使用 root 所有、Runtime 不可改写的普通
文件及目录链；Kubernetes 挂载使用普通文件 `subPath`，不用软链接。签名私钥不进入 Host。

需要离线预检时，在构建后的 Host 目录执行 `node dist/legacy-migration-cli.mjs`，消费上述输入、
Agent 数据目录、Grant issuer 和 readiness binding，并设置
`AGENT_INFRA_RUNTIME_LEGACY_CANDIDATE_FILE` 为原数据目录之外尚不存在的绝对文件路径。
默认 `AGENT_INFRA_RUNTIME_LEGACY_BOOTSTRAP_MODE=candidate` 仅生成可审查候选及摘要，
不改写原 journal，也不启动 Driver 或监听器。运行前通过正常生命周期停止 Agent，并清退所有
使用原 PVC 的 Pod。显式选择 `offline-commit` 时，该隔离部署的全部 Platform API 与 Worker
入口必须持续停机，直到 Job 完成且移除；本地锁不能替代这个停机窗口。提交只允许原子补充
主体关联，重放不得改变原 Session 和执行记录。

## 镜像验证

`deploy/release/runtime-probe.mjs` 的 Codex 正向装配随退役实现迁移。迁移后以受支持的签名
边界验证正式 Host 启动；旧默认装配不得作为正向回执。新增负例覆盖已停用模式、缺失边界及签名
无效时在原生进程启动前拒绝。适用范围见
[工程 Spec §11.2](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#112-adapter-部署与-registry-边界)。

probe 以镜像内容 ID 启动 non-root 容器，根文件系统只读且外部网络关闭，在容器内通过正式环境
入口、HTTP/SSE 和真实 pinned Codex 访问合成模型替身。验证默认与 Execution 模型选择、授权、
幂等、重启读取、401/403/503、redirect、错误 content type、流内失败、异常流、取消与递归落盘
脱敏。另一次运行覆盖可执行文件校验失败。probe 不保存模型请求正文、Native ID、原生协议帧
或凭证。

CI 保存 `codex-runtime-probe-<commit>` artifact，其中 `imageId` 保存 Docker 回读的镜像内容标识，
运行环境提供 OCI manifest/index Digest 时保存为 `imageDigest`；不将 Docker 镜像 ID 当作 OCI config Digest。
probe 只接受 clean checkout；存在未提交修改时直接失败，不写入可被误用的通过证据。成功证据中的
`sourceDirty` 固定为 `false`。
现有 `build-images.mjs` 在任何发布前执行同一 probe，并在 image manifest 旁保存
`.runtime-probe.json`，绑定该 clean commit、已核验镜像 Digest 与 Codex/config 版本。
CI 的镜像构建步骤生成 `.ci-images/build.json`，并以本次生成的
`--build-manifest .ci-images/build.json` 执行 probe，要求其 `source.commit`
匹配当前 commit，并直接运行 `agent-runtime-host` 记录的 `imageId`。对应
`imageId` 必须相同；缺失或不匹配的构建记录不能回退到 Compose Tag。

### FileBridge origin 资格

同一 probe 还以镜像自己的正常入口验证 Runtime 文件交换（#3230）。容器没有网络：部署推导的集群内
origin `http://agent-infra-api.<namespace>.svc:3000` 经 `--add-host` 解析到容器 loopback，由隔离的
Platform 文件 fixture 按 Platform API 合同核对路径、认证与请求形状；模型是同一容器内的本地替身，
不访问外部模型。每个 Driver 验证：

- 启动期拒绝半配置、带路径、凭据、查询、片段或尾斜杠的 origin，明文 IP、非 HTTP、显式默认端口与
  大写主机，以及过短或含空白的 token，拒绝前不联系 origin。
- 会话 Sandbox 装配（Worker 按分配派生的文件交换 token；Codex 另以真实 init 与 executor 进程运行
  session executor 隔离）与 Agent Workload 装配（runtime-auth token；Codex 为容器边界隔离）各完成
  一次附件读取和 `sandbox:` 结果写回；交换只携带原始 V4 Grant 与该装配的精确凭据。
- 平台拒绝、交换重定向、数据面重定向、超长与摘要不符的附件都在模型调用前失败，重定向不被跟随，
  Host 输出不含凭据；Codex executor 收到 FileBridge 变量时拒绝启动。
- 每个阶段（被拒绝的启动、Session init 与 executor、两种 Host 装配）结束时，入口及其全部后代进程
  （含各自进程组中的原生 Runtime）都已退出、阶段端口拒绝连接，下一阶段才启动。正常路径只发送
  SIGTERM；有界等待内不能证明时强制清理并确认退出，资格仍失败，后续阶段不再启动。

角色只取镜像标签：标准模板按 Worker 模板绑定选择 Driver（`opencode` 为 `acp`），共享 RuntimeHost
镜像依次验证四个 Driver。evidence 的 `fileBridgeOrigin` 记录角色、origin、各 Driver 的检查，以及
镜像内 Codex release pin 与 RuntimeHost 入口摘要。

已发布的不可变镜像可以单独取得资格。`image_ref` 为获准的完整 GHCR 仓库和 `@sha256:` 摘要，
`role` 按镜像取 `runtimeHost`、`codex`、`claude`、`opencode` 或 `pi`。`image_sha` 取镜像 OCI revision，
`tool_sha` 取提供工具的已合入完整提交。先确认选定的 Docker context 和私有证据路径。

```bash
docker --context "$docker_context" pull --platform linux/amd64 "$image_ref"
DOCKER_CONTEXT="$docker_context" node deploy/release/runtime-probe.mjs --file-bridge-qualification \
  --role "$role" --image-source "$image_sha" \
  --platform linux/amd64 --namespace "$namespace" \
  "$image_ref" "$evidence_file"
```

checkout 必须干净；镜像来源必须在该 checkout 的历史中，镜像内 Codex release pin 必须等于镜像来源提交
中的 pin；Docker 回读的 digest、平台、OCI revision/source 标签与角色必须等于输入。probe 不拉取或发布
镜像，不创建集群 Workload，也不读取 Secret。Docker 无法执行该平台时以
`cannot execute <arch> on this Docker daemon` 失败。资格只证明该 digest 的 FileBridge 文件交换行为，
不代替现场启用、业务文件验收或原生 shell 能力。

现场 linux/amd64 digest 在 GitHub 托管的 `ubuntu-24.04` runner 上用手动触发的
`Qualify runtime FileBridge origin` workflow（`.github/workflows/qualify-runtime-file-bridge.yml`）执行同一
CLI，每次一个镜像与角色：

```bash
gh workflow run qualify-runtime-file-bridge.yml --ref main \
  -f tool_source_sha="$tool_sha" \
  -f image="$image_ref" \
  -f image_source_sha="$image_sha" \
  -f role="$role" -f namespace="$namespace"
```

- workflow 只在 `main` 上运行。输入在 checkout 前按固定格式校验，只经环境变量进入脚本，错误信息不回显
  输入；工具来源必须是 `origin/main` 的祖先，并以该提交的干净 checkout 运行。
- job 只有 `contents: read` 与 `packages: read`：用 workflow token 经 stdin 登录 GHCR，在确认 runner 与
  Docker 均为 linux/amd64 后只拉取输入的 digest，随即登出；不构建、不打 tag、不发布镜像。namespace
  只用于 fixture 的 Service DNS 名称。
- 同一输入组合同时只运行一次，job 60 分钟、拉取 15 分钟、资格 40 分钟后超时。
- artifact `runtime-file-bridge-qualification-<run_id>-<run_attempt>` 包含 CLI 的 `evidence.json`、
  `qualification.log`、`receipt.json` 与 `SHA256SUMS`。receipt 记录 run、attempt、workflow 提交、
  输入、各步骤结果、工具来源 commit/tree、Docker daemon 与镜像身份；只有 CLI 成功且 evidence 的工具来源、
  镜像引用、digest、来源提交与来源仓库、角色、平台、namespace，以及 `fileBridgeOrigin` 的镜像引用与
  origin（`http://agent-infra-api.<namespace>.svc:3000`）都等于本次输入时为 `passed`，否则 job 失败并仍
  上传 receipt。

本验证不代表 #404 多人隔离验收、#194 完整 Pilot 或生产上线，也不执行镜像发布与共享环境部署。

## Claude 与 OpenCode Paseo 文件资格

发布负责人从已评审的候选取得无凭据的 Worker `RuntimeModelProjectionV4`、公开镜像发布回执和已批准的
Browser 声明。投影须为准备部署的 Agent 配置修订，使用对应模板、该镜像 digest 和 `paseo-sdk-pod`。
工作流是公开入口，只提交经审阅可公开的投影。调用方从各候选的 OCI revision 确定
`IMAGE_SOURCE_SHA`，从包含本工具的干净 main 提交确定 `TOOL_SOURCE_SHA`。

对 Claude 和 OpenCode 各执行一次现有工作流，分别设置 `ROLE=claude` 和 `ROLE=opencode`。

```bash
gh workflow run qualify-runtime-file-bridge.yml --ref main \
  -f tool_source_sha="$TOOL_SOURCE_SHA" -f image="$IMAGE_REFERENCE" \
  -f image_source_sha="$IMAGE_SOURCE_SHA" -f role="$ROLE" \
  -f namespace="$TARGET_NAMESPACE" -f paseo_projection="$(cat "$PUBLIC_PROJECTION_JSON")"
```

探针读取该镜像的声明和实际架构，从相同不可变镜像启动 Host 和独立进程空间的 Paseo companion。
两者只共享隔离 loopback，使用正式的会话工作区、请求与 socket 挂载方向。
原 V4 投影经 Worker 使用的校验与转换生成配置，配置原字节交给 Host，回执核对 Host 实际报告的版本。
模型探针在同一隔离网络把当前选项的 hostname 解析到 loopback，使用本次生成、只供探针 Host 信任的
TLS 证书。Hosted runner 只解析镜像 Browser 声明中的获准域名，保留公网地址和解析时间。
探针在隔离容器回读这些映射和唯一的 `lo` 接口。生产 Browser 守卫仍校验公网地址，readiness 使用
现有 Playwright 拦截页面。合成模型请求数、DNS 映射和临时 TLS 信任边界随结果留证。
真实站点、Relay、模型与容量沿各自的现场和预检入口取证。

文件探针先验证缺 Browser 绑定时拒绝文件，再调用镜像的签名 Browser readiness，校验同 digest 与同会话的
`files`。探针用有效授权读取合成附件并获取已确认发布的结果，随后复用这个 Host 会话引用验证错会话和错主体
都会收到明确拒绝。验算读取和写回的字节摘要、
原终态，以及重启 Host 后取得同一操作的事件和文件结果。恢复期间要求模型和文件交换请求数不增加。
原始结果保留合成会话绑定、认证 readiness 回执、各负例实际拒绝码、原操作与结果标识，
以及重启前后事件的摘要与计数。Host 与 companion 的共享目录使用 Docker 管理卷。
回执单独记录清理结果。Host 与 companion 的错误、超时、未知结果或清理失败使本次资格失败。

Hosted CI 的 `Build deployment images` 从当前提交构建两个正式模板 target，并为开发探针注入
经校验的合成 Browser 声明。`paseo-file-development-<head>-<run>-<attempt>` 制品记录两个镜像的
本地不可变身份与同一隔离探针结果。正式登记只读取下文受保护 main 资格工作流的原产物。

采用时核对原生运行属于本仓库受保护 main 的 `qualify-runtime-file-bridge.yml`，以及当前 attempt 的
`completed/success`。保存 GitHub 当前 run/attempt 返回的元数据和同一次的原始 artifact，核对
GitHub artifact 摘要与制品内 `SHA256SUMS`。下列命令读取经核对的原始文件和原受保护输入。

```bash
gh api "repos/AgoraIO-Extensions/agent-infra/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT" \
  > "$EVIDENCE_DIR/run.json"
gh run download "$RUN_ID" --repo AgoraIO-Extensions/agent-infra \
  --name "runtime-file-bridge-qualification-$RUN_ID-$RUN_ATTEMPT" --dir "$EVIDENCE_DIR"
(cd "$EVIDENCE_DIR" && shasum -a 256 -c SHA256SUMS)

pnpm install --frozen-lockfile
pnpm --filter '@agent-infra/model-catalog...' --filter '@agent-infra/platform-core...' build

node deploy/release/paseo-file-qualification.mjs \
  "$EVIDENCE_DIR/evidence.json" "$EVIDENCE_DIR/receipt.json" "$EVIDENCE_DIR/run.json" \
  "$PUBLIC_PROJECTION_JSON" "$APPROVED_BROWSER_DECLARATION" \
  "$PROTECTED_BROWSER_SCOPE" "$PUBLISHED_BROWSER_RELEASE" "$REVIEWED_PROVIDER_ROW" \
  > "$EVIDENCE_DIR/provider-row.json"
```

`PROTECTED_BROWSER_SCOPE` 是同槽现有合格 `browser-conformance-candidate.json`，
`PUBLISHED_BROWSER_RELEASE` 是它所绑定的原公开发布回执。已有 `REVIEWED_PROVIDER_ROW` 须由独立的证据
支持同一 Driver、digest、配置版本的四项 `conformance`、`probe`、`recovery` 和 `result`。
转换器以原运行时间核对认证 Browser readiness，以采用时刻核对当前 scope。它同时核对发布
run/attempt、候选 digest、Browser 声明、V4 fingerprint 与专项回执，
拷贝已有四项结果并补附件、结果文件两项。按原私有配置评审和受保护部署流程，将输出登记在既有
`providerCapabilityEvidence`，确认同一绑定只有一行。沿现场验收再次核对获准 Owner、
实际部署与 Browser scope，使用普通会话文件入口取得实际站点证据。

## Claude Native 核心验收

本节保留原目录中 Claude Native 的兼容性验证。原 Paseo 候选另见[历史绑定](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#四模板-paseo-stdio-预览绑定)。

Claude 静态绑定 `AGENT_INFRA_RUNTIME_DRIVER=claude`，只消费共享 Runtime 配置 V3 中
`anthropic-messages-v1` 的 active 选项。目录明确 `bearer` 或 `api-key`；模型值使用实际
模型名。Owner 的个人 Claude 配置不能作为部署默认值。配置、预检和投影规则见
[工程 Spec §10.7](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。

官方 SDK、原生 CLI 与各平台文件摘要固定于
[claude-release.json](../../packages/agent-runtime/src/claude-release.json)，镜像构建和 Driver
启动均检查实际安装内容。Query 的来源、采用方式与许可证见
[第三方声明](../../packages/agent-runtime/THIRD_PARTY_NOTICES.md)。
每个 Conversation/generation 使用独立 Query、工作区、配置与个人记忆。相邻 Turn 切换
模型选项时先排空旧 Query，再恢复原 native Session；中断的活跃 Turn 保持 `unknown`，
不能重投。补充指令、附件、结果文件及 Connection capability 保持关闭。

共享及专属测试使用真实固定版本 CLI 与合成模型服务；CI 在 non-root、只读根、无外网的
Linux 容器再次运行。Messages 预检必须验证完整流式工具调用；当前固定版本要求
`count_tokens` 成功，未证明原生 fallback 的端点缺失不能豁免。仅允许原生客户端的网关
若拒绝标准 Messages 预检，候选必须拒绝并保留旧 active 修订。

经授权的真实模型验收可从 `apps/agent-runtime-host` 目录运行：

```bash
node ../../deploy/runtime/messages-conformance.mjs \
  --settings /secure/test-settings.json --model claude-opus-5 \
  --output /secure/claude-conformance.json
```

配置文件按 Claude `settings.json` 的 `env` 结构提供 `ANTHROPIC_BASE_URL` 与
`ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。探针不修改该文件，只使用合成 canary，
验证双用户并行读写、各自记忆和重启后的正负对照。真实负向向量明确记录为
`symlink-escape`：探针创建并核验指向另一用户现有 canary 的工作区别名，用 SDK 历史将
实际 Read 与结果逐项关联；口头拒绝不能通过，任意越界读取成功或 canary 泄漏均判失败。
直接绝对路径拒绝另由同版本原生 CLI 的确定性测试覆盖，不将别名测试报告为直接路径的
真实模型验收。默认要求干净源码；`--allow-dirty`
仅用于开发诊断，结果明确标记，不能用作交付验收。报告保留版本、源码及原生文件摘要、
配置版本、实际模型和布尔结果。原生记录和临时目录在结束时清理。

真实 Driver 本地通过不能代替当前源码对应镜像的验收。镜像验证仍须记录实际 image
Digest、source label、non-root/只读根/可写挂载，以及同一镜像运行探针的结果；不能仅靠
传入 `--image-digest`、`--source-commit` 声明完成验证。完整模板的文件和 Connection
验收仍由其独立任务负责。

## Generic ACP 与 OpenCode 核心验证

本节仅验证原 OpenCode 直连 ACP 绑定。`acp` 是模板的 `driver` 字段值，不能据此推断 Provider。
原 [Paseo stdio 候选](../../docs/architecture/HLD-agent-runtime-M1.md#311-paseo-stdio-预览候选)要求内置
`opencode`，旧自定义 ACP 和直连 ACP 的结果不能用于验收该候选。

直连路径通过 `AGENT_INFRA_RUNTIME_DRIVER=acp` 绑定，由 Generic ACP Driver 消费
共享模型配置 V3 的 `anthropic-messages-v1` 选项。平台选项映射为原生
`anthropic/<model>`，reasoning 经 ACP 的 `effort` 配置精确设置并复验；每 Turn 的
Messages 传输只允许选中的模型、reasoning、endpoint 和 credential。Files、Connection
与补充指令 capability 保持不可用。

镜像安装 `/opt/opencode/bin/opencode`，版本、来源和每平台校验值只在
[opencode-release.json](../../packages/agent-runtime/src/opencode-release.json) 维护。
Host 启动校验 SDK 版本和可执行文件 SHA-256。部署者可用
`AGENT_INFRA_OPENCODE_EXECUTABLE` 指定同一校验值的本地二进制路径，不能借此运行其他版本。

Session 数据位于 Agent 数据目录的 `acp-driver`；每 Conversation 使用独立原生配置、
工作区和 `.memory/MEMORY.md`。只允许该工作区内经真实路径检查的 read/edit 工具；
终端、任意命令、外部目录、MCP 和项目配置加载保持关闭。未知 Turn 和真实 Session
恢复失败的边界统一见 [HLD 重启恢复](../../docs/architecture/HLD-agent-runtime-M1.md#73-重启恢复)。

有本地已校验二进制时，从仓库根目录运行：

```bash
OPENCODE_EXECUTABLE=/opt/opencode/bin/opencode pnpm exec vitest run \
  packages/agent-runtime/src/acp-runtime-driver.test.ts \
  packages/agent-runtime/src/acp-session.test.ts \
  packages/agent-runtime/src/opencode-native.test.ts \
  packages/agent-runtime/src/runtime-driver-conformance.test.ts
```

`opencode-native.test.ts` 使用真实原生进程和合成 Messages 服务，证明模型/工具/恢复
行为；它不替代真实模型、双用户与 Pod 的验收。共享 conformance 在显式提供
`OPENCODE_EXECUTABLE` 时加入 OpenCode；CI 在固定 Linux 镜像中执行该分支，并要求
non-root、只读根文件系统、禁网和独立可写临时目录。

真实模型与双用户探针复用上述 `messages-conformance.mjs`，增加 `--runtime opencode`
及 `--executable /opt/opencode/bin/opencode`。OpenCode 使用自身 `export` 命令读取测试
Session，将实际 read 调用、结果、记忆和恢复后的上下文逐项关联；仅保存布尔验收结果，
不输出原生历史或配置凭证。

OpenCode 真实模型验收须分别运行 `--negative-target workspace` 和
`--negative-target memory`，保存两份通过报告。每份都从独立测试状态完成双用户
正向读写、原 Session 重启恢复、上下文检查及指定目标的双向负向调用。分开运行可避免
前一次工具拒绝影响模型对另一测试目标的调用选择；缺少任一报告均不能声明隔离验收通过。

## Pi RPC 核心 Driver

本节保留 Pi 直连 RPC 验证。内置 Pi Provider 的命令与工具请求见原[候选矩阵](../../docs/architecture/HLD-agent-runtime-M1.md#paseo-stdio-候选的命令与-skill)。

直连路径通过 `AGENT_INFRA_RUNTIME_DRIVER=pi` 绑定，消费与 Claude、Generic ACP 相同的
Messages V3 配置。版本、源码和 CLI bundle 校验值以
[pi-release.json](../../packages/agent-runtime/src/pi-release.json) 为准；采用方式与许可证见
[第三方来源](../../packages/agent-runtime/THIRD_PARTY_NOTICES.md)。镜像构建和 Driver 启动均
核对来源；不修改上游 Pi。

每个 Conversation/generation 使用独立的 `pi-driver` 持久目录、配置、workspace 和
确定的 `native/session.jsonl`。相同选择的连续 Turn 复用持续 RPC；选择改变或通道失效时
先退役原进程，再加载原 session file，并复验 provider/model/thinking。真实模型凭证
只留在 Host 的共享 Messages 传输中，原生进程只获得短期本地传输凭证。

`prompt` 与 `abort` ACK 不代表完成或停止。终态由 `agent_end`、`get_state`、
`get_messages` 核实，原生 session file 同步落盘后才发布。恢复时以提交前持久 checkpoint
核对历史前缀、唯一新 user 消息和明确终止原因；无法证明的执行保留 `unknown`，不重投。
已确认终态同时持久保存原生历史 checkpoint；重启前读取官方 session context，拒绝
完整行截断、上下文替换或缺失。已保存的事件游标稳定重放，损坏文件不被新 Session 替换。

原生工具仅开放 read/write/edit，复用官方工具的 filesystem operations，在路径解析及
文件名 fallback 之后由镜像内可信扩展校验实际访问目标；启动必须收到该策略的
就绪信号。显式关闭项目授权、扩展/技能/模板/上下文自动发现以及自动重试和压缩。
`.memory/MEMORY.md` 仅从当前 workspace 读取。supplement、文件传输、结果文件和
Connection capability 保持关闭；本项交付不代表完整模板整装通过。

共享真实模型探针使用 `messages-conformance.mjs --runtime pi`，无需 `--executable`。
协议回归为 `pi-runtime-driver.test.ts`；`pi-native.test.ts` 与共享
`opencode-native.test.ts` 使用真实 Pi CLI 和合成 Messages 服务，不能替代真实模型验收。
CI 在固定 Linux 镜像中运行同一 conformance，并沿用 non-root、只读根文件系统和明确
可写挂载；完整验收须绑定干净源码、镜像 Digest、实际模型及双用户/重启证据。

## Paseo stdio 镜像组件

### p3 具名预览

[#5810](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810) 只验证[上文的 Codex 通道](#p3-paseo-stdio-候选入口)。
核对[原生启动、工具请求与实际往返](https://github.com/AgoraIO-Extensions/agent-infra/issues/5957)，
[Host 复核原授权与原操作](https://github.com/AgoraIO-Extensions/agent-infra/issues/5817)。分别记录组件、镜像和现场结果。
以下原方案的进程、双向句柄和启动门证明不作为 p3 前置，原证明仍记为未通过。

### 原启动证明路径

四模板从 `paseo-stdio` 阶段复制同一只读程序。受信启动方核对源码 revision 与程序 SHA-256，
以空环境、工作目录 `/` 和固定命令
`/usr/local/bin/node --disable-sigusr1 /opt/paseo/stdio/relay.mjs` 启动原生 MCP 子进程。

原方案要求在 `runPaseoPodCompanion` 的 `launch` 处接入。受信启动方沿原启动链交付 Harness 与
relay 的 pidfd、原 Harness 端的 stdio 描述符、私有启动管道的写端以及已经建立的原 Host
控制连接。`preparePaseoStdioPeer` 核对原进程、固定启动及原 stdin/stdout。匿名管道的
两端必须指向同一内核管道且读写方向匹配；Unix stream socketpair 的两端必须由内核相互确认。
relay 保留 Harness 交付的 stdin/stdout，启动管道仅暂用 fd 3。受信启动方在启动期间保持
工具隔离并核验部署方的隔离证据。

原 Harness 保护生效后，companion 一次性激活固定 Unix listener。relay 在内存保护生效后
可连接。完成 Host 绑定后，companion 再次核实隔离、原许可及内核对端，关闭启动管道并放行
字节。正常结束时，原许可仍有效的 Host 可以读完已认证连接留下的尾部字节。Host 控制连接
任一方向结束或原许可撤销时封闭字节流，包括尚未交付的缓冲数据。撤销时 companion 用
pidfd 终止已核实实例，原启动方负责回收子进程。当前普通 companion 入口继续使用原有装配。
[组件测试](paseo/stdio-peer.linux.mjs)由测试进程交付上述句柄，未证明实际 Provider 能交付这些句柄。

### 组件验证

以下是原多目标组件套件，只用于对照镜像内容和进程边界。RuntimeHost 类型检查覆盖镜像控制组件的 TypeScript 源码。构建时使用锁定的 TypeScript
编译器生成运行文件，再按四个最终目标回读相同程序。取得同一架构下的本地镜像 ID 后执行：

```bash
node deploy/runtime/paseo/verify-stdio-images.mjs \
  "$docker_context" "$source_sha" "$codex_iid" "$claude_iid" "$opencode_iid" "$pi_iid"
```

验证从各最终目标回读来源和摘要，在独立 Linux PID namespace 中以 UID/GID 1000、
只读 rootfs、drop ALL、no-new-privileges 和默认 seccomp 跑组件测试。固定程序覆盖双向
字节、半关闭、背压及异常退出。进程归属用受信测试 Harness 验证。真实 Provider 的启动和
工具边界按所选路径分别核验。

# 固定 workspace-summary 包

[workspace-summary](workspace-summary/SKILL.md) 是第一方有界说明，不是 Codex 官方内置 Skill。它只描述已经获准的文本读取；安装不增加工具、网络或文件权限。

`workspace-summary.manifest.json` 位于包外。v1 只允许一个 `SKILL.md`，以原始 bytes 的长度和 SHA-256 组成完整库存。全包摘要输入为 UTF-8 JSON：键顺序 `domain`、`files`，无额外空白，末尾恰一个 LF：

```json
{"domain":"agent-infra.skill-package.v1","files":[["SKILL.md",1373,"af9ba615c92dcf53c6d5742b3d6043e4452b4499e0cdb561f4748033881472b2"]]}
```

Dockerfile 在固定 `/opt/codex/agent-infra-skills` 安装包与 manifest，在 `/opt/codex/share/workspace-summary-build.json` 保存实际 `SOURCE_COMMIT`、manifest 与全包摘要。新镜像启用 `AGENT_INFRA_RUNTIME_INSTALLED_SKILL=workspace-summary-v1`；旧未配置镜像保留不支持行为。Codex 启动先核完整库存、只读 owner/mode、不可替换祖先、build 绑定和官方安装，再把 concrete descriptor 与原 configVersion 交给 Driver。任一校验失败均脱敏拒绝，不返回空成功。

## 镜像安装验收

在已授权的隔离资源窗口，用 Node 24 执行以下命令；镜像必须是当前干净 head 的实际 image ID，配置版本来自该部署，session ID 与窗口资源归属一致：

```sh
node tests/runtime-installed-skill-image.ts "$image_id" "$test_image_id" "$(git rev-parse HEAD)" \
  "$config_version" "$evidence_path" "$session_id"
```

默认 `runner` 保持正式部署层；专用 `installed-skill-test` target 复用同次 builder 工具/源码，仅整根复制同次 runtime 的 `/opt/codex`。分别取得两个 target 的实际 image ID，不重新安装或挂载候选包。脚本核对两层完整库存 bytes/owner/mode 与同一 source revision，在测试层直接调用原 configuration reader，记录真实 immutable descriptor、configVersion 和源码摘要；不新增生产 export，也不启动原生进程。

检查读取真实镜像内容、来源标签、官方 provenance 和模式，并以镜像默认 `node` 用户在一次性可写 overlay 中尝试写入、删除、替换和换包，证明 UNIX owner/mode 拒绝操作。容器无网络和业务挂载，退出即清理。报告区分 image ID 与可用的 OCI/Registry digest，不把准备值当成实际 digest。

该检查只证明安装。原生 config/set/list、完整来源准入、Skill 加载、工具效果、授权、API/Web 与四 Runtime 验收仍归后续消费者；不得用安装或目录 metadata 代签。

## 固定 Codex 的只读工具往返

在已经声明的 Docker context，以包含本次 Runtime 修复的不可变镜像执行：

```sh
docker --context "$docker_context" run --rm -i --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 \
  --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --tmpfs /var/lib/agent-runtime:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  --entrypoint node "$image_id" --input-type=module \
  < tests/codex-workspace-read.native.mjs
```

探针使用实际安装与 Driver、新建的原生 Thread、真实文件 I/O 和 client-tool 回执。随机内容只写入
该 Conversation 的控制文件，第一轮模型输入不含它；第二轮必须取得相同的工具结果并完成，
Driver journal 不得保存正文或路径。模型端点和 Host 当前授权回调是受控 fixture，不读取业务
凭据。此探针只验证原 Native 读取路径，[正式采用](../../../docs/prd/PRD-agent-platform-M1.md#10-模板验收)还要核实新 Web 会话、实际授权、原生加载与带参执行效果。

## Paseo 固定 Connection 结果包

`connection-result@1.0.0` 是第一方固定部署包。源文件为
[SKILL.md](connection-result/SKILL.md)。Runtime 包内的
[manifest](../../../packages/agent-runtime/src/paseo-fixed-skill.manifest.json)
供镜像装配和验证共用。当前清单只有一个 `SKILL.md`，全包摘要采用上文的库存编码。
[校验器](../../../packages/agent-runtime/src/paseo-fixed-skill.ts)核对正文的原始字节长度、文件与全包 SHA-256、
清单及其中的四款固定版本映射。保留原清单的完整性校验，不为 [1.0](../../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)启动另外三款。

含该候选的 Runtime 镜像把包、清单和构建收据装配在 `/opt/agent-infra-paseo-skills`。
包目录与文件归 root 所有，目录为 `0555`，文件为 `0444`。该目录独立于
workspace-summary、Hub、工作区、个人 HOME 和默认发现目录。
`verifyPaseoFixedSkill(template, sourceRevision)` 供已选中的受保护 Paseo stdio
预览绑定核验和读取固定描述。调用方从已验证的镜像发布来源取得 Git SHA，
与包内收据比对。镜像摘要和包内自报的 Git SHA 均不能充当独立的预期源码修订。
未取得可信修订时拒绝装配。目录声明和授权边界见
[工程 Spec §11.4](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#114-原生命令与已安装-skill-边界)
及[运行时证据](../../../packages/agent-runtime/README.md#原生命令与-skill-的证据)。
这份候选包及其只读授权不随预览结果进入正式试点。

`format` 仅允许 `brief` 或 `bullets`，只决定结果的呈现方式。平台仍需在当前
原生执行中逐次核实唯一获准的只读动作、原输入合同和实际回执。动作不明确、
未获授权或结果未知时停止。固定目录是部署来源，独立于 Hub Version、
Agent Version 绑定与 Worker Applied。

[现有多目标 Linux 镜像套件](../paseo/verify-stdio-images.mjs) 在同一源码修订的
Codex、Claude、OpenCode 和 Pi 目标上核对实际原生发行物、固定位置、库存和
运行 UID/GID 的不可改写性。托管 CI 的 `paseo-file-development` artifact 内
`stdio.json` 记录来源提交、各目标 image ID 和每个安装结果。安装证据只确认
镜像内容，原生发现、加载、工具效果和现场验收分别取证。

修改固定包时应分配新包版本，更新清单、资源摘要及 Runtime 核验中的清单原始字节长度和 SHA-256。
多目标套件的构建验证按原输入运行，不把四款现场业务验收列为 Codex 发布条件。
回退时在受保护部署中撤下候选选择，或恢复与原配置修订匹配的已审核镜像。
已接受的执行继续沿原冻结绑定读回，不原地替换或重放。

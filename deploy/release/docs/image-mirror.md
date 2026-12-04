# 标准镜像同步

`Mirror images` workflow 把正式发布的标准镜像按原 digest 复制到部署批准的内部 Registry。边界规则见
[工作流 Spec §10.4](../../../docs/architecture/SPEC-ai-native-development-workflow.md#104-标准镜像同步)，
本文只写操作。

## 一次性配置

在仓库 Settings → Environments 新建 `internal-registry-mirror`，Deployment branches 只允许 `main`，
并添加以下 Environment Secret：

| Secret | 内容 |
| --- | --- |
| `MIRROR_REPOSITORY_PREFIX` | 目标仓库前缀，形如 `<registry-host>/<project>/agent-infra`，不带协议和末尾 `/` |
| `MIRROR_REGISTRY_USERNAME` | 单个 project 的机器账号。镜像同步需要拉取、推送，p1 清理需要读取及删除该安装在 p1 专仓中的 artifact |
| `MIRROR_REGISTRY_PASSWORD` | 该账号的密码或 token |
| `MIRROR_SOURCE_PREFIXES` | 按优先级用逗号分隔的国内 GHCR 拉取代理前缀，形如 `<mirror-host>/agoraio-extensions/agent-infra`；为空时直连 GHCR |

前缀和代理地址也作为 Secret 保存，使公开日志里只出现掩码，代理不会因出现在公开仓库而被滥用。
代理只传输字节，digest 以发布回执为准，复制后逐字节核对。

job 的 `runs-on: agent-infra-mirror` 使用 ACK 集群内另一组临时 runner scale set 的固定标签。
调度与凭据边界见[工作流 Spec §10.3](../../../docs/architecture/SPEC-ai-native-development-workflow.md#103-生产部署执行器)；
runner 不挂载集群凭据。该组上线前，触发的运行会排队等待 runner。

## 运行方式

- **自动**：本仓库 `main` 上的 `Publish images` 成功后触发。workflow 校验同一 run/attempt 的发布回执，
  复制模板、RuntimeHost、Custom 基础镜像和（存在时）Platform 镜像的 `linux/amd64` 子 manifest。
  smoke 发布记为 skipped。
- **重跑一次发布**：手动运行，填写 `publish_run_id` 与 `publish_attempt`。
- **补同步**：手动运行，只填写 `references`，值为空格或逗号分隔的
  `ghcr.io/agoraio-extensions/agent-infra/<name>@sha256:<digest>`，最多 200 个。用于当前生产与保留模板
  绑定的 digest。

正式发布与手动补同步写到 `<前缀>/<name>:sha256-<digest>`。预览来源回执标明槽位时，
十个发布镜像写到同一项目的 `<前缀>/preview/<slot>/<name>:sha256-<digest>`。
父部署、构建与镜像同步回执绑定同一槽位。受保护 Prepare 作业从部署仓库读取所选槽位的发布镜像前缀，
同步作业检查同一次来源运行的授权回执及前缀指纹。按运行号补同步时，历史无槽位回执使用原仓库，已有 p1 专仓回执使用 p1 专仓。
复制前已存在且字节一致的记为 present，复制后回读字节并核对
digest，不一致记为失败。重复运行是幂等的。Summary 和 `mirror-receipt-<attempt>` artifact 记录每个镜像的结果和
耗时，不含前缀或凭据。

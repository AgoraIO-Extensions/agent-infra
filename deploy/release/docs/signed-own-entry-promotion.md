# Signed own-entry artifact promotion

[Publish signed own entry](../../../.github/workflows/publish-signed-own-entry.yml)从 `main` 手动派发。
[默认模式](../../../tests/fixtures/custom-agent-web/README.md)构建一个镜像。`promote_existing=true` 则只复制已发布的自有入口镜像。
两种操作共享按源码提交排队的并发组，均由原获准发布者先查重。结果未知时只查原操作。

## 推广已有制品

将 `source_sha` 设为已合入 `main` 的镜像源码完整提交。`origin_run_id` 是本仓库**原单镜像构建**的成功运行号，
不能填本次推广号或全量发布号。工作流从原运行回读 attempt，获取 `signed-own-entry-amd64-<sourceSHA>-<originAttempt>`。
原构建、镜像源码与本次推广的工作流提交分别核对。

```sh
gh workflow run publish-signed-own-entry.yml --ref main \
  -f source_sha="${source_sha:?}" -f promote_existing=true -f origin_run_id="${origin_run_id:?}"
```

[复制程序](../promote-signed-own-entry.ts)核对原工作流、运行与 attempt、发布回执的原始字节和源码绑定，
再按回执核对 `custom-agent-web-signed` 的 digest、`linux/amd64`、源码标签、`self-managed` manifest 与入口。
目标固定为 `agent-runtime-codex` 仓库的 `ownentry-<源码前12位>-<原运行号>-<原attempt>`。
确认该标签不存在后才可写，认证或网络失败不能视为不存在。
原 c549 样例的运行 `43741080676/1` 和 `45cf…` digest 仅标识历史制品，不能用于新源码。

复制前独占写入 `COPY_STARTED` intent，后续失败保留它；本次推广只允许首次 attempt。
只有 tag 与 immutable target 的 manifest、config 和全部 layer descriptors 均与来源一致，才写出
`VERIFIED` receipt。回执在 Actions artifact
`signed-own-entry-promotion-<推广运行号>-<推广attempt>` 中保留，包含两侧仓库/digest、config/layer hashes、
原发布证据与本次 workflow/run 身份。不上传凭据、环境值或镜像 layer 内容。

promotion 证明内容相同，不证明部署、Owner 授权或 cache 可用性，也不按仓库名推断 Runtime 角色。
同一 c549 的正常 Owner 升级、完整 main/init/sidecar/materializer 投影、Registry policy、
配置/CAS、snapshot/PVC 保留和严格 TLS/prefix 验收仍走原正式流程。

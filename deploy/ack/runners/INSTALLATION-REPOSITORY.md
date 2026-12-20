# Runner 安装的部署仓库来源

[installationRepository](installation-repository.ts) 从已批准的 `agent-infra` 部署目录读取本地仓库的唯一 origin。
`preview-inputs` 的仓库投影和 `secrets` 使用返回的同一 SSH 地址，并把 `requireUnchanged` 接入原安装客户端的来源复核。
观察输入的更新、清空及状态查询无需这项 Git 核定。

选择必须是对应 Git 工作树直接下的 `agent-infra`。该目录自身不能另有 `.git`。
普通检出使用 `.git/config`，且不接受另指共享目录的 `commondir`。linked worktree 核对原 gitfile、
共享目录和反向指针，再使用共享目录里的原始 `config` 路径。校验拒绝链接和有歧义的指向。
配置不能声明裸仓库或将工作树指向别处。启用 `extensions.worktreeConfig` 时，
另核对本工作树的 `config.worktree` 中的布局选项。仓库地址仍只取共享配置。
Git 从已核验的只读描述符查询 `remote.origin.url`。全局和系统配置、外部 include 及 URL 改写不参与选择。
唯一匹配的旧 `git@host:ai/helm.git` 拼写转换为 `ssh://git@host/ai/helm.git`。

安装过程中复核原路径、文件身份及原先不存在的上述路径。同地址改写或替换也使来源失效。失败只返回固定错误，查询只使用本机 Git。
正式 CLI 仍负责原集群、上下文和安装身份检查，后续接线与现场另行交付。

```sh
node --test tests/ack-runner-installation-repository.test.mjs
```

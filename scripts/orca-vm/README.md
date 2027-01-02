# Orca SSH 开发环境

`ssh-dev-host` 配方连接已有的 SSH 开发机，使用 Orca 默认的 linked worktree。
配方先通过 SSH 校验开发机上的基础 checkout，再把连接和仓库路径交给 Orca。

[远程开发分工](../../AGENTS.md#交付方式)适用于这个配方。远端只在原工作树提交，本机取回后推送并操作 GitHub。
配方连通不授予 PR 权限，远程派单不传本机路径或凭据。

## 准备

1. 在开发机上用该主机自己的 GitHub SSH 身份准备
   `~/orca/repos/agent-infra`，将 `origin` 指向本仓库。安装 Codex 并在开发机上完成登录。
2. 在开发机上准备 [`.node-version`](../../.node-version) 指定的 Node.js，以及
   [`package.json`](../../package.json) 的 `packageManager` 指定的 pnpm。两者可放在 SSH
   非交互环境的 `PATH` 中。若主机使用 nvm，给该 Node 版本安装 pnpm，并将 nvm 保持在
   `~/.nvm` 或用 `NVM_DIR` 指定安装目录。setup 在目标 worktree 内选择版本并运行
   `pnpm install --frozen-lockfile`。
3. 在桌面端准备 OpenSSH 和 Node.js，并通过可信渠道核对主机密钥，将其写入桌面端的
   `known_hosts`。使用直连的 DNS 名称或 IP。SSH 预检使用 OpenSSH 默认密钥、桌面的 SSH
   agent 或下方指定的私钥文件路径，远端 Git 继续使用开发机自身的身份。
4. 在桌面端创建仓库外文件 `~/.config/agent-infra/orca-ssh.json`。Orca 桌面端和 CLI 读同一文件。

   ```json
   {
     "host": "dev.example.test",
     "username": "developer"
   }
   ```

   可选字段包括默认值为 `22` 的整数 `port`、桌面端绝对路径 `identityFile`，
   以及远端绝对路径 `projectRoot`。省略 `projectRoot` 时使用开发机自己的
   `~/orca/repos/agent-infra`。配置只填连接信息和路径。

## 验证

在桌面端的目标分支运行静态检查。

```bash
orca vm recipe doctor ssh-dev-host --repo-path . --json
```

`destroy: none` 是持久开发机的预期警告，删除 Orca 工作区会保留主机。
要验证实际 SSH 连接，请在获准的开发机上加 `--provision` 重跑上述命令。在该环境的
目标 worktree 中运行以下命令检查工具、登录、Git、setup 与磁盘。

```bash
orca vm env doctor --run-setup --json
```

Orca 的 **Run on** 选项从主 checkout 读取配方。分支上的配方可通过上述静态检查验证。

## 可选的主机缓存

主机缓存默认关闭。只在明确受信的开发机上，将维护策略保存在该机用户目录下的
`~/.config/agent-infra/orca-cache.mjs`。脚本须先核实专用磁盘可用，再在 stdout 输出一行
绝对缓存基目录，诊断写 stderr。在该机的仓库中启用本地设置。

```bash
git config --local orca.managedCache true
```

setup 用该目录的 `store` 和 `cache` 子目录运行锁定安装。脚本缺失、运行失败或
返回无效路径时，setup 停止安装。磁盘挂载点和缓存维护策略由开发机维护。

## 可选的工作区隔离

在受信的 SSH 开发机上，先用专用磁盘准备独立的 Docker context，例如专用 Colima profile。
使用 Linux Docker Engine 28 或更新版本、Docker buildx 和宿主 tar。沿用上节的
`orca-cache.mjs` 磁盘检查，确保它输出一个已存在的目录。工作区命令统一以 `--check` 调用该脚本，只检查挂载、checkout 和路径。
主机配置的过期缓存清理仍由上节的 setup 调用执行。
在 SSH 开发机上创建 `~/.config/agent-infra/orca-docker.json`，填入指向该专用引擎本地
Unix socket 的 context 名。这个文件的存在会启用隔离，适用于该用户在此主机上的本仓库工作区。

```json
{
  "context": "colima-agent-infra"
}
```

现有 setup 先执行宿主锁定安装，再初始化工作区开发容器及独立 PostgreSQL。
同一个 worktree 切换分支后保持数据库身份。Linux 依赖保存在该工作区开发容器中，
Node.js 或 pnpm 版本变更会重建开发容器。镜像构建仅使用工具链 Dockerfile。
宿主继续负责 Git、Codex 与登录。源码同步读取 Git 索引中普通文件的当前工作区内容，
包括未提交的编辑。用 `git add -N -- path/to/new-file` 纳入新文件。
环境文件、账号配置、常见密钥文件、符号链接及宿主依赖均排除。请将凭据保存在仓库外。

在 SSH 开发机的目标 worktree 使用以下命令。

| 命令 | 行为 |
| --- | --- |
| `node scripts/orca-vm/workspace.mjs up` | 初始化或恢复容器，同步源码并锁定安装 Linux 依赖 |
| `node scripts/orca-vm/workspace.mjs status` | 输出容器状态及 API、Web 对应的宿主回环地址 |
| `node scripts/orca-vm/workspace.mjs sync` | 把编辑和删除同步进容器，适用于开发服务监听源码的场景 |
| `node scripts/orca-vm/workspace.mjs exec -- node --version` | 在开发容器内运行 `--` 后的命令，此例查询 Node 版本 |
| `node scripts/orca-vm/workspace.mjs down` | 停止本工作区容器，保留数据库和 Linux 依赖 |
| `node scripts/orca-vm/workspace.mjs clean --volumes` | 删除本工作区容器、网络和数据库卷，销毁其中的数据 |

编辑源码后运行 `sync`。切换分支或修改锁文件后运行 `up`，并按需要重启服务。
删除工作区前先执行 `clean --volumes`。工作区删除后将丢失 Git 元数据中的资源归属记录。
主机仍由同一个 SSH 配方管理。若进程被强制终止并遗留 `orca-workspace.lock`，
先确认该 worktree 的操作已经结束，再在 `git rev-parse --absolute-git-dir` 返回的目录
下用 `rmdir` 移除这个空锁目录，之后重试原命令。

### 开发服务和双工作区验证

在同一 SSH 主机的两个临时 worktree 中分别运行 `./scripts/orca-vm/setup.sh`。
用 `status` 核对两组地址互异。以下命令使用仓库现有的本地拓扑 API fixture。
容器内的 `PLATFORM_DATABASE_URL` 指向当前工作区的私有数据库。
构建使用单任务并发，适合两个工作区共用内存有限的开发机。

```bash
ws() { node scripts/orca-vm/workspace.mjs "$@"; }
ws exec -- pnpm build --concurrency=1
ws exec -- pnpm --filter @agent-infra/platform-store migrate
```

在各 worktree 的独立终端启动 API 和 Web。停止前台进程可用 Ctrl-C。

```bash
ws exec -- env PLATFORM_API_DEPLOYMENT_MODULE=/workspace/tests/fixtures/platform-api-local-deployment.mjs \
  node apps/platform-api/dist/index.mjs
ws exec -- pnpm --filter @agent-infra/web dev --host 0.0.0.0
```

API 启动后，在各 worktree 中运行集成检查。它请求容器内 API 的健康、会话和审计端点，
并查询私有 PostgreSQL 中的迁移表。它适用于使用上述 fixture 和工作区数据库的开发环境。

```bash
ws exec -- node scripts/orca-vm/verify.mjs
```

在 SSH 开发机上用 `status` 给出的 API 地址请求 `/healthz`，用 Web 地址打开页面。
桌面端可以用现有 SSH 连接转发到工作区的动态端口。为两组服务选择不同的本地端口。

```bash
ssh -N -L "127.0.0.1:13001:127.0.0.1:$web_port" "$ssh_target"
```

在两个终端中复用下面的 `sql` 函数。在第一个工作区写入数据，第二个工作区的查询结果
应为空。第一个工作区 `down` 后再 `up`，应仍能查到原行。最后在第一个工作区
`clean --volumes`，再次检查第二个工作区的容器状态和服务地址。

```bash
sql() { ws exec -- sh -c 'psql "$PLATFORM_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "$1"' sh "$1"; }
# 第一个 worktree
sql "CREATE TABLE orca_probe(value text)"
sql "INSERT INTO orca_probe VALUES ('workspace-a')"
sql "SELECT value FROM orca_probe"
# 第二个 worktree
sql "SELECT to_regclass('public.orca_probe')"
```

PostgreSQL 使用仅本工作区成员可达的内部网络及开发用 trust 认证。
适用范围是受信主机上的开发和测试数据。依赖 Docker 创建独立容器的其他集成测试继续使用
各自原有的入口。专用引擎的基础镜像和构建缓存由主机维护。

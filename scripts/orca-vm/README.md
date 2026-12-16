# Orca SSH 开发环境

`ssh-dev-host` 配方连接已有的 SSH 开发机，使用 Orca 默认的 linked worktree。
配方先通过 SSH 校验开发机上的基础 checkout，再把连接和仓库路径交给 Orca。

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

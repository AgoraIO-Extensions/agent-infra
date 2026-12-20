# ARC 安装输入

已核验的安装入口把 `apply` 或 `ci-runners`、选定部署根的绝对规范路径、获准的 OCI chart 仓库和已绑定 API 端点与安装身份的调用
交给 [installRunnerScaleSetsFromDeployment](scale-set-installation.ts)。调用侧提供受保护的 `protectedSource(path, error)` 文件读取器、
选源与安装目标的复核函数，以及取消信号。

两个动作从选定部署根的 `environments/prod/lane.json` 读取 `kube-system` UID，并读取 `runners/` 下的 `cluster.yaml`、
`values-ci-runner.yaml`、`ci-runner-image-cache.yaml`。完整 `apply` 另读 `values-controller.yaml`、`values-runner.yaml` 和
`deploy-runner-image.txt`。清单与 values 的文本原样传给安装步骤。部署 runner 镜像沿用旧命令只去除末尾 LF 的规则。

在第一次调用前读取所需文件并核对规范路径。每次实际调用前后复核来源和所选文件的身份，任一变化或取消都停止后续命令。
原 [ARC 安装步骤](ARC-INSTALLATION.md) 核对目标集群、确认准入输入、按原顺序安装。仅完整 `apply` 包含部署日志存储、控制器、
部署与镜像同步规模集。未知的命令结果由安装步骤原样停止，已发生的前序操作留给安装者核实。

```sh
node --test --test-reporter=tap tests/ack-arc-install/inputs.test.mjs
ARC_SCALE_SET_CHART="$arc_archive" node --test --test-reporter=tap tests/ack-arc-install/install.test.mjs
```

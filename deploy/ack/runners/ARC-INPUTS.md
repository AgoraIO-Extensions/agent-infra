# ARC 安装输入

用 [prepareRunnerScaleSetsFromDeployment](scale-set-installation.ts) 预先选择 `apply` 或 `ci-runners` 的输入。调用侧提供部署根的
绝对规范路径、受保护的 `protectedSource(path, error)` 文件读取器、调用侧来源复核和取消信号。准备返回选定的
`kubeSystemUid`、`requireUnchanged` 和一次性的 `install`。

在首次目标查询前把 `requireUnchanged` 接入目标客户端。用返回的 UID 核对已选集群，并核对原安装身份。完成这两项后调用
`install(bind)`，其中 `bind` 使用已绑定客户端的安装能力。准备器把本次动作、已选的 OCI 仓库、values、所需镜像与同一复核函数
一起交给 `bind`。已有目标绑定的调用者也可以用 `installRunnerScaleSetsFromDeployment`，按相同顺序完成准备和安装交接。

两个动作从选定部署根的 `environments/prod/lane.json` 读取 `kube-system` UID，并读取 `runners/` 下的 `cluster.yaml`、
`values-ci-runner.yaml`、`ci-runner-image-cache.yaml` 和 `arc-chart-repository.txt`。仓库声明是原位普通文件，内容为单行
无认证信息的规范 OCI 仓库地址，末尾恰好一个 LF。路径段用小写字母和数字，段内可用单点、一个或两个下划线或连续连字符分隔。
完整 `apply` 另读 `values-controller.yaml`、`values-runner.yaml` 和
`deploy-runner-image.txt`。清单与 values 的原始文本送入安装步骤。部署 runner 镜像沿用旧命令只去除末尾 LF 的规则。

准备阶段完成读入并复核路径、目录和文件身份。每次实际调用前后用同一选择复核，任一变化或取消都停止后续命令。
原 [ARC 安装步骤](ARC-INSTALLATION.md) 核对目标集群、确认准入输入、按原顺序安装。仅完整 `apply` 包含部署日志存储、控制器、
部署与镜像同步规模集。命令结果未知时原安装步骤停止，本次选择拒绝再次安装，已发生的前序操作留给安装者核实。

```sh
node --test --test-reporter=tap tests/ack-arc-install/inputs.test.mjs
ARC_SCALE_SET_CHART="$arc_archive" node --test --test-reporter=tap \
  tests/ack-arc-install/selection.test.mjs tests/ack-arc-install/install.test.mjs
```

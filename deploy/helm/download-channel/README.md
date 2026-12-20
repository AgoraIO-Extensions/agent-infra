# CI 下载通道

独立的 Helm Chart。客户端为隔离的 CI runner 提供下载服务，出口端终止通道并按固定名单转发 CONNECT。合入代码不会部署资源或切换 runner。示例使用保留域名和虚构镜像，只能离线渲染。

## 从指定提交重建

选用与私有配置一同记录的 Git 提交及 Chart 版本。使用 Helm 3，以下示例在仓库根目录执行，只读本地文件，不访问集群。离线单测另需仓库指定的 Node.js、已安装的工作区依赖、tar、Bash 和 Python 3。

```sh
set -eu
out=$(mktemp -d)
chart=deploy/helm/download-channel
git archive HEAD "$chart" | tar -x -C "$out"
source_dir="$out/$chart"
helm package "$source_dir" -d "$out"
package="$out/download-channel-1.0.0.tgz"
tar -tzf "$package"
for role in client egress; do
  values="$source_dir/examples/$role.yaml"
  helm lint "$source_dir" --strict -f "$values" -n "sample-$role" \
    --set-string "target=$role" --set-string release=test-release
  helm template sample "$package" -f "$values" -n "sample-$role" \
    --set-string "target=$role" > "$out/$role-install.yaml"
  helm template sample "$package" -f "$values" -n "sample-$role" \
    --set-string "target=$role" --is-upgrade > "$out/$role-upgrade.yaml"
  cmp "$out/$role-install.yaml" "$out/$role-upgrade.yaml"
done
node --test tests/download-channel.test.mjs
```

Helm 3 lint 使用模拟 release 名 `test-release`。实际渲染必须逐端指定 `target`、release、namespace 和该集群的 `--kube-version`。分别按 Kubernetes 1.19、1.21 的接口分界选择 Ingress 和 PodDisruptionBudget 版本。不要跳过 schema 验证。

## 环境输入和依赖

每端各维护一个完整的私有 values 文件，和打包目录分开存放。字段见 [客户端示例](examples/client.yaml)、[出口示例](examples/egress.yaml) 和 [校验规则](values.schema.json)。禁止把私有文件、渲染结果和 Secret 内容放进 Chart。按原有安装保留各端的名称、命名空间和选择器。

- 两端都要声明 `role`、`release`、`namespace`。部署参数必须与声明匹配。每端至少两副本，设置实际的 Service 端口、Pod 注解、固定摘要的主镜像。客户端和出口的 `host`、`path` 以及两边的 `policyPort` 必须逐一相同。单端渲染无法检查另一份输入。
- 客户端必须使用独立命名空间。NetworkPolicy 覆盖该命名空间所有 Pod，只接收指定 runner 和本服务的连接，出站只开放同服务端口、集群 DNS 及排除私网等地址后的公网 TCP 443。需要支持 NetworkPolicy 的 CNI 和已有的 runner 出站隔离策略。额外的 runner 策略仅补充前往此服务的放行，Kubernetes 多条允许规则会叠加。
- `client` 指定 Pod 标签、集群 DNS 后缀、本地通道及现有 Secret 的名称，Secret 必须包含 `auth`、`fingerprint`。客户端镜像需提供 Linux amd64、Python 3.11+、sh、curl、gzip 和 sha256sum。初始化优先经同服务下载，冷启动才直连固定上游，校验归档与解压文件的固定 SHA-256 后才安装。
- `egress` 指定策略镜像、健康端口、入口控制器类别和注解前缀、连接及读写超时（毫秒），并列出独立的出口服务地址和端口。需要现有 DNS、受信任的 TLS 终止、支持 HTTPS GET 升级与相应注解的控制器、兼容的传输服务器、HAProxy 和受认证的上游代理。预置的身份 Secret 包含 `users.json`、`server.pem`，用户规则仅准许转发到本机策略端口。代理 Secret 包含 `username`、`password`。Chart 只引用两者。
- `client.runner` 指定 runner 命名空间、标签、网络策略名称、固定仓库、对象下载任务、日志别名、一次性提示目录前缀和四个不可变 ConfigMap 的名称。调整这些字段或客户端地址可能改变脚本字节。

## 接入与回退

1. 先核对固定提交、Chart 版本、私有配置版本、两端 Kubernetes 版本和外部依赖。用打包产物逐端渲染安装与升级清单，按资源类型、命名空间、名称对齐后逐对象比较，保留所有脚本换行与 `checksum/config`。比较失败就停止。真实清单只留在受控目录。
2. 先经部署仓库原有流程安装出口，再安装客户端，验证就绪后才接入 runner。通道只允许 `github.com:443` 和 `release-assets.githubusercontent.com:443`，不解密 GitHub TLS。不要设置全局代理。
3. runner 继续以只读、可执行的方式挂载 `curl` 键和一个版本的 `git` 键，放在系统命令之前。镜像保留系统 curl、Bash、Python 3 和 Git。curl 仅选择 GitHub Release 下载。指定仓库的 PR 检出先直连，特定暂时性失败才重试一次。认证、证书、权限等错误不触发切换。
4. 已有挂载保留原版本。gitV1 提供基础重试，gitV2 另支持指定任务的一次性对象下载和同一检出 120 秒内的一次恢复，gitV3 在恢复时遇到通道拒绝连接也能回到直连。对象下载不重放标准输入。新脚本须使用新名称，不能覆盖已有不可变 ConfigMap。
5. 回退先恢复 runner 原挂载并等待使用新挂载的任务结束，再按相反顺序恢复客户端和出口的已有版本及对应私有输入。保留旧 ConfigMap、外部 Secret、入口和出口依赖，避免中断其他使用者。Chart 不管理这些外部资源的生命周期。

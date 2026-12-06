# 预览浏览器验收站点

部署负责人沿 [工作流 Spec §10.2](../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)
在所选预览槽位启用合成站点。省略 `environments/<slot>/browser-acceptance-site.json` 时原流程保持不变。
站点的 origin 和证书需有实际登记。站点和业务 API 使用独立 HTTPS origin。

## 受保护输入

`browser-acceptance-site.json` 只含 `schemaVersion: 1`、`slot`、`origin`、`accessRule`、UTC `expiresAt`、
可选 `namespaceUid` 和 `runs`。每条 run 含 `template`、合成 UUID `id`、`readDelayMs`（0 到 30000）。
Claude 和 OpenCode 各有独立 run。Codex 和 Pi 可各加一条。每条 UUID 都须唯一。有效期最多八小时。

同槽位 `lane.json.browserAcceptanceSite` 登记 `origin`、`accessRule`、`controllerNamespace`、
证书 `issuer`（具名 ClusterIssuer）、`sandboxCidrs`、`operatorCidrs` 和具名 `operatorUser`。每组最多八条，IPv4 为 `/24` 到 `/32`，
IPv6 为 `/64` 到 `/128`。核对应为 `new-magic-nginx` 控制器实际看到的浏览器 Sandbox 出口、授权测试人员和
部署验证端来源，核对控制器 namespace 中 `app.kubernetes.io/name=ingress-nginx` 的入口路径。
TLS 使用该命名空间的 `browser-acceptance-site-tls`；实际 DNS、证书授权和来源由发布负责人取证。

集群准入维护方使用 [现有集群 UID 验证的材料安装者](PREVIEW-DEPLOY-MATERIALS.md) 和独立确认的登记文件。
文件含 `schemaVersion: 1`、`slot`、`namespace`、`clusterUid`、可选 `namespaceUid` 和上述 lane 登记字段。

```bash
AGENT_INFRA_KUBECONFIG=/absolute/path/authorized-kubeconfig node deploy/ack/preview-browser-acceptance-control.ts \
  configure p2 /absolute/path/approved-private-config <private-commit> /absolute/path/registration.json \
  /absolute/path/original-input-descriptor.json
```

p2–p5 的 configure 引用[输入预装时使用的原 0600 描述文件](PREVIEW-INPUT-INSTALLATION.md#输入)。
命令核对该槽位获准的 StorageClass 与实际资源策略，并将此值写入同一不可变登记。p1 沿用原参数。
供应命令校验私有 main 提交、独立登记和现场集群。先安装并回读仅覆盖具名 fixture Ingress、Certificate 和
RoleBinding 的准入与读权限，再配置同槽位既有准入的窄范围例外，最后发布
`agent-infra-preview-control/browser-acceptance-<hostname-sha256-prefix>` 不可变 ConfigMap。
名称后缀为 hostname UTF-8 SHA-256 前 40 字符。每个 host 只能绑定一个槽位。
具名控制对象记录供应时获准的私有 main 提交，Ingress 准入绑定同时记录已发布登记的实际 UID。
输入预装器沿该提交和登记的 StorageClass 核对原槽位准入。其它槽位可沿当前 main 和各自的描述文件预装，
包括私有 main 已前进到待执行的站点轮换时。
主部署工作流在准备镜像前
以只读方式核对登记与现场 UID；配置投递绑定同一 run、attempt 与获准站点配置，writer 写入前再次核对登记。
配置或登记固定的 UID 都须与实际匹配，跨分支替换在销毁前拒绝。
初次安装可省略两个固定 UID，执行器在创建后用实际 UID 绑定运行及回执。

撤销使用同一命令的 `revoke` 操作和原登记文件。可使用仍属于私有 main 历史的原批准提交。
撤销时先使登记失效，再按资源所有权、UID 和 resourceVersion 退役固定资源，先移除只读绑定和入口，最后恢复原准入规则。
改变 host、UID 或 operator 主体时，先撤销已有登记，再供应新登记。

站点由现有槽位 writer 负责，资源标有 `agent-infra-preview-writer`，并记录实际 namespace 所有者。
历史 Platform 回滚只恢复已验证的 Platform 发布；曾启用的站点失效或尚未重新装配时，整个槽位保持 `incomplete`。

入口只公开 `/runs/<uuid>` 与该次 run 的具体子路径。来源范围由 Ingress 执行，网络策略仅接收具名
Ingress 控制器的 TCP 8080 并禁止站点外联。run UUID 用于证据关联。发起实际普通 Web 验收前，从候选
Sandbox 正向核实访问，从规则外来源核实拒绝。部署验证端按系统 TLS 信任链核对 hostname 和实际实例。

## 具名 operator 证据

部署时为登记的 operator 绑定同槽位 `browser-acceptance-site-reader` Role。安装命令提供该槽位具名
namespace 的最小读取权限。使用可信的公有源码 checkout 和此只读身份。

```bash
node deploy/ack/preview-browser-acceptance-evidence.ts p2 /absolute/path/kubeconfig /absolute/path/evidence.jsonl
```

命令仅读取当前槽位的状态记录、具名 StatefulSet、Pod 和 `site` 容器日志，写入一个新建的 0600 文件。
校验实际 Pod、容器、启动实例、namespace UID、Helm revision、两组源码引用和运行镜像，再输出合成样本的计数、
文件长度和摘要、页面 marker 与提交回读。Pod 替换、容器重启、过期、回滚到此前版本、缺少授权或日志截断时拒绝。
暂不可读的样本须沿原 Location 和 ETag 读取，保留原 POST 次数。不得将证据写入公共工作流日志或 Artifact。

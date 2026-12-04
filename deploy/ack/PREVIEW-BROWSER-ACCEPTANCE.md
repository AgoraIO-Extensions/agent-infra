# 预览浏览器验收站点

部署负责人沿 [工作流 Spec §10.2](../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)
在所选预览槽位启用合成站点。省略 `environments/<slot>/browser-acceptance-site.json` 时原流程保持不变。
站点的 origin 和证书需有实际登记。站点和业务 API 使用独立 HTTPS origin。

## 受保护输入

`browser-acceptance-site.json` 只含 `schemaVersion: 1`、`slot`、`origin`、`accessRule`、UTC `expiresAt`、
可选 `namespaceUid` 和 `runs`。每条 run 含 `template`、合成 UUID `id`、`readDelayMs`（0 到 30000）。
Claude 和 OpenCode 各有独立 run。Codex 和 Pi 可各加一条。每条 UUID 都须唯一。有效期最多八小时。

同槽位 `lane.json.browserAcceptanceSite` 登记 `origin`、`accessRule`、`controllerNamespace`、
证书 `issuer`（具名 ClusterIssuer）、`sandboxCidrs` 和 `operatorCidrs`。每组最多八条，IPv4 为 `/24` 到 `/32`，
IPv6 为 `/64` 到 `/128`。核对应为 `new-magic-nginx` 控制器实际看到的浏览器 Sandbox 出口、授权测试人员和
部署验证端来源，核对控制器 namespace 中 `app.kubernetes.io/name=ingress-nginx` 的入口路径。
TLS 使用该命名空间的 `browser-acceptance-site-tls`；实际 DNS、证书授权和来源由发布负责人取证。

集群准入维护方在 `agent-infra-preview-control` 下维护具名、不可变 ConfigMap。名称为
`browser-acceptance-` 加 hostname UTF-8 SHA-256 的前 40 字符。`data["registration.json"]` 含
`schemaVersion: 1`、`slot`、`namespace`、`clusterUid`、可选 `namespaceUid` 和上述 lane 登记六字段。
该对象由获准的准入身份管理，预览 writer 仅需读取该具名对象。host 对应唯一对象，跨槽位请求无法借用。
已有安装可固定 UID；初次安装可省略该项，执行器在有 UID 的 namespace 上绑定运行及回执。

入口只公开 `/runs/<uuid>` 与该次 run 的具体子路径。来源范围由 Ingress 执行，网络策略仅接收具名
Ingress 控制器的 TCP 8080 并禁止站点外联。run UUID 用于证据关联。发起实际普通 Web 验收前，从候选
Sandbox 正向核实访问，从规则外来源核实拒绝。部署验证端按系统 TLS 信任链核对 hostname 和实际实例。

## 具名 operator 证据

为已授权的 operator 在同槽位绑定 `browser-acceptance-site-reader` Role，并提供既有的具名 namespace 读权限。
在可信的公有源码 checkout 上使用该只读身份。

```bash
node deploy/ack/preview-browser-acceptance-evidence.ts p2 /absolute/path/kubeconfig /absolute/path/evidence.jsonl
```

命令仅读取当前槽位的状态记录、具名 StatefulSet、Pod 和 `site` 容器日志，写入一个新建的 0600 文件。
校验实际 Pod、容器、启动实例、namespace UID、Helm revision、两组源码引用和运行镜像，再输出合成样本的计数、
文件长度和摘要、页面 marker 与提交回读。Pod 替换、容器重启、过期、回滚到此前版本、缺少授权或日志截断时拒绝。
暂不可读的样本须沿原 Location 和 ETag 读取，保留原 POST 次数。不得将证据写入公共工作流日志或 Artifact。

# 预览浏览器验收站点

本页是独立的浏览器候选与合成站点验证。不作为 [1.0 Codex 发布](../../docs/prd/PRD-agent-platform-M1.md#4-标准模板)前置。

部署负责人沿 [工作流 Spec §10.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#105-预览槽位部署与旧生产验收)
在所选预览槽位启用合成站点。省略 `environments/<slot>/browser-acceptance-site.json` 时原流程保持不变。
站点的 origin 和证书需有实际登记。站点和业务 API 使用独立 HTTPS origin。

## 登记前来源采样

登记前先在所选槽位原有 Platform HTTPS 入口，分别取证部署验证端、候选 Sandbox 网络放置
和获授权测试操作者。固定目标、回执绑定和可登记条件见
[工程 Spec §11.5](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#预览浏览器站点登记前的入口来源采样)。

使用现有 Deploy preview 的 `sample-browser-source`，沿原部署规则填写 `slot`、`branch`
和完整 `source_sha`。该命令复用同槽队列、原输入发布身份和部署 writer。私有
`environments/<slot>/operator/preview-source-sampling.json` 指定本次获准的 `operator`、
`operatorUser`、`operatorPublicKey`、实际 `controllerNamespace` 和 `templates`。
材料发布端使用所选 source 的 `browser-conformance-candidate.json` 验证测试用户授权，
并核对 `reserve-operator` 原预留用户名和公钥是否一致。预检将授权中已完成、已确认的
Prepare run 和 attempt 交给原镜像准备入口。该入口读取同一候选的发布回执及镜像摘要。
具名 Claude Paseo 候选还须在 Deploy preview 的 `browser_declaration` 输入提供该 Prepare run
使用的同一份声明 JSON，按原 `BrowserCapabilityDeclarationV1Schema` 序列化。采样核对该声明与原候选授权及发布镜像。
原安装者先按[槽位输入安装与升级](PREVIEW-INPUT-INSTALLATION.md#执行与回读)更新具名资源准入。
原 writer 创建、解除门控、取证和清理采样 Pod。具名 `system:kube-scheduler` 可为同安装中已解除门控、
Pending、未绑定节点且无容器状态的采样 Pod 新增 `kubernetes.io/preferred-scheduling-node`，
或重放原值。该值须是符合 ECI 布局的 `virtual-kubelet-…/1`，更新保留其余字段。
真实放置和来源仍由原流程回读。此转换来自具名调度器请求的 dry-run 复现，原 EciBinder 失败的调用方和内因仍待证。

原获准读取者使用该次 writer 的 run、attempt 和日志分片数分别导出两个 0600 挑战文件。
通过原保护材料入口，将每份挑战仅交给该路径的执行者。通过该次受保护回执核对
读取者输出的槽位、run、attempt、路径和完整 `sha256`，再作为独立参数传给发起命令。有效期取挑战与
候选授权的较早截止时间，并绑定已核实的入口、地址和地址族。

```bash
node deploy/ack/preview-source-sampling.ts challenges "$slot" "$run" "$attempt" "$log_parts" \
  operator "$reader_kubeconfig" "$operator_challenge"
node deploy/ack/preview-source-sampling.ts challenges "$slot" "$run" "$attempt" "$log_parts" \
  outside "$reader_kubeconfig" "$outside_challenge"
node deploy/ack/preview-source-sampling.ts operator "$slot" "$run" "$attempt" "$operator_challenge_sha256" \
  "$operator_challenge" "$operator_dir" "$operator_receipt"
node deploy/ack/preview-source-sampling.ts outside "$slot" "$run" "$attempt" "$outside_challenge_sha256" \
  "$outside_challenge" "$outside_operation_dir" "$outside_receipt"
```

获准操作者从实际验收网络使用 `$operator_dir` 中的原预留密钥发起请求，可在签发证书前完成。
从独立规则外网络运行 `outside`，用该路径固定的 0700 目录保存操作。两条路径各在相同目录保留
此前标记的请求记录。失响应时保留原操作目录和挑战。TLS 校验后确实发出请求时，操作者可在挑战有效期内
把持久化的发起签名导出到尚不存在的回执路径，由原获准读取者与实际请求窗口内的控制器日志对账。
若只有发起意图，原请求保持未确认。已知不合规的 HTTP 响应或超限响应按失败处理。以下命令只读原操作记录，不发送请求。

```bash
node deploy/ack/preview-source-sampling.ts recover-operator "$slot" "$run" "$attempt" "$operator_challenge_sha256" \
  "$operator_challenge" "$operator_dir" "$recovered_operator_receipt"
```

读取者在对账时使用实际收到的回执路径。正常发起使用 `$operator_receipt`，恢复后使用
`$recovered_operator_receipt`。将对应路径设为 `$receipt_for_reconciliation`。

```bash
node deploy/ack/preview-source-sampling.ts "$slot" "$run" "$attempt" "$log_parts" \
  "$reader_kubeconfig" "$controller_pod" "$receipt_for_reconciliation" "$output_file"
```

对账核对现有 NGINX 默认访问日志和控制器实际覆盖的 Ingress，使用目标上游及 Service endpoint
验证无 Host 字段的访问行。输出为 0600 文件，逐条保留实例、路径、时间和来源地址。遇到跨副本重复、
窗口内重启、路由歧义或读取权限不足时保留未确认。部署 runner 的实测实例和本地地址随样本记录，
采用前须与实际站点验证端重新比对网络放置。现有 `status` 和 `configure` 用于状态回读及已批准登记的供应。

来源核验后走原私有配置评审，再由原安装者签发短期 operator 并供应登记。原 writer
部署站点后，仍需收集实际部署验证端、普通 Web 候选会话 Browser 正例和规则外拒绝。
先后顺序和临时资源收口见
[工作流 Spec §10.5](../../docs/architecture/SPEC-ai-native-development-workflow.md#预览浏览器站点供应顺序)。

### 清理已结束采样的临时放置

先确认所用受保护 `main` 的 SHA 已包含清理实现。Deploy preview 每次 dispatch 冻结本次执行器 SHA。
从旧运行的 Actions 回执确认原 `sample-browser-source` 的槽位、冻结 SHA、run ID、attempt 和终态。
按旧运行保护日志回读原具名 Pod、NetworkPolicy 和 ConfigMap 的实际 UID/RV、安装归属和布局。
若原日志停在释放意图，核对同 UID/RV 的 Pod 仍有完整 scheduling gate、处于 Pending 且未分配节点、
没有容器状态。若门控已解除，提前核对原挑战已过期，以及 Pod 仍为 Pending、没有分配节点或出现
容器状态。若已有终态，核对对应的删除意图和对象快照。证据缺失、矛盾或对象漂移时保留对象。

由原发布 Worker 从受保护 `main` 派发 **Deploy preview** 的 `cleanup-browser-source`，
`original_sampling_attempt` 填旧采样运行与尝试。仅在原槽位确为 p2 且已获准清理时使用下例。
其他获准普通槽位须把 `p2` 换为原槽位的字面值。[命令检查](../../scripts/checks/guard.mjs)不能从变量排除 p3，p3 不用这个入口。

```bash
gh workflow run deploy-preview.yml --ref main -f slot=p2 -f command=cleanup-browser-source \
  -f original_sampling_attempt="$original_run/$original_attempt"
```

清理 run/attempt 由本次 dispatch 生成，原 run/attempt 仅用于读取旧回执和定位原对象。
重跑旧 run 会继续使用旧冻结执行器。清理发布槽位、安装身份及重建原放置所需的容量和网络配置，
并用原执行器按记录的 App SHA 重建清单。原 ConfigMap 中的摘要和原 Worker 网络配置摘要必须同时匹配。
对于已解除门控、仍未调度的 Pod，writer 在原保护日志命名空间持久化核实过的清理快照，再按当前
UID/RV 删除 Pod。回读确认原 Pod 已不存在后，才按原 UID/RV 删除 NetworkPolicy 和 ConfigMap。
仍有完整调度门控时，保留 Pod 至两个辅助对象收口后再删除。
用同一原目标重试后，核对本次保护日志中的 `sampling-cleanup-complete`，并按原日志所列具名对象
逐一回读 Pod、NetworkPolicy 和 ConfigMap 均已不存在。保留原失败日志。

清理回执仅证明原具名 Kubernetes 对象的清理。云实例的历史及当前状态仍需独立核验。
原采样结论以原运行记录为准。失败或过期的样本不能登记来源。新的首次采样仍需通过当前来源、
镜像、Scope、短期挑战和独立规则外网络对照门禁。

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
  configure p2 "$approved_config" "$private_commit" "$registration_file" \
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

## 准备短期 operator

原 ACK 预览安装者从已审合的公共源码执行本节，沿工作流的具名站点供应边界和[工程 Spec §11.5](../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#115-browser-capability-边界)的隔离候选只读范围。
先确认同槽位写队列空闲，核对实际 `kube-system` UID、工作负载 namespace UID、原安装者和实际入口来源。
使用 Node.js 24、kubectl 与 OpenSSL。为本次安装选择尚不存在的 private inbox 子目录。

```bash
umask 077
node deploy/ack/preview-browser-acceptance-control.ts reserve-operator "$slot" "$operator_dir"
```

命令只输出新用户名。用该名称和已核实来源完成该槽位私有配置的批准流程。
在 private inbox 根目录创建 0600 的独立登记 `$operator_registration`，在原登记字段上增加
`issuerUser`（原获准安装者在 Kubernetes `auth whoami` 中的用户名），并填写本次实际
`namespaceUid`。原 configure/revoke 登记使用同一组字段，省略 `issuerUser`。

```bash
export AGENT_INFRA_KUBECONFIG
node deploy/ack/preview-browser-acceptance-control.ts prepare-operator "$slot" "$lane_root" "$private_sha" \
  "$operator_registration" "$input_descriptor" "$operator_dir"
node deploy/ack/preview-browser-acceptance-control.ts configure "$slot" "$lane_root" "$private_sha" \
  "$registration" "$input_descriptor" "$operator_dir"
```

p1 的两条命令都省略 `"$input_descriptor"`。p2–p5 使用原预装 0600 描述文件，额外比对原安装者用户名及组的摘要。
安装者的 kubeconfig 用于读取绑定和提交 Kubernetes 原生客户端 CSR。新身份只有 CN，签发请求为两小时。
准备命令固定私有 main、实际集群、namespace UID、原安装 ID、已核实来源与发行者，检查该用户名和
`system:authenticated` 的已有授权，随后比对 CSR 的 UID、修订、CSR 字节与 signer 并审批。
只采纳 API 返回的匹配客户端证书，并用其独立 kubeconfig 执行 `auth whoami` 和授权复核。
配置后本身份只具名 GET 目标 namespace，writer 部署后才可读取具名 fixture 和唯一状态记录。
配置及取证检查非 fixture Secret、Deployment 写入和跨槽读取的授权拒绝。授权规则回读不完整时命令失败。

同一目录保留请求、CSR UID、审批和证书回执。生成的目录为 0700，文件为 0600。
`operator.json` 为取证使用的 kubeconfig。回执包含实际证书起止时间与指纹，证书可用时间以回读为准。
若创建或审批响应未知，沿完全相同的参数复跑原准备命令。命令沿已保存的 UID 回读原对象。
审批前保存原对象修订、实际发行者和本次审批标识，只采纳相匹配的结果。
找不到原对象或本次审批结果时继续报告未知。批准的对象等待 signer 时报告 `PREVIEW_BROWSER_OPERATOR_SIGNING_PENDING`。保留原对象与本机回执，
由同一发布维护者查明未完成的签发或审批。原目录不能用于重新创建、换槽或延长有效期。

验收后先按原 `revoke` 命令撤销站点并移除读绑定，再使用同一目标核验撤销或过期。

```bash
node deploy/ack/preview-browser-acceptance-control.ts check-retired-operator "$slot" "$lane_root" "$private_sha" \
  "$operator_registration" "$input_descriptor" "$operator_dir"
```

p1 省略 `"$input_descriptor"`。证书未到期时会使用原 operator 认证并核对已撤的权限。过期时按原回执核对有效期，
同时回读原绑定已撤。Kubernetes 客户端证书的认证持续至到期。保留脱敏回执后，由发布维护者按本地凭据规程
清理本次 inbox 目录独占的密钥和 kubeconfig。原 kubeconfig、原发行者、预装描述文件及其他安装不在清理范围内。

## 具名 operator 证据

部署时为登记的 operator 绑定同槽位 `browser-acceptance-site-reader` Role。安装命令提供该槽位具名
namespace 的最小读取权限。使用可信的公有源码 checkout 和此只读身份。
短期 operator 使用上一步目录中的 `operator.json`。

```bash
node deploy/ack/preview-browser-acceptance-evidence.ts p2 /absolute/path/kubeconfig /absolute/path/evidence.jsonl
```

命令仅读取当前槽位的状态记录、具名 StatefulSet、Pod 和 `site` 容器日志，写入一个新建的 0600 文件。
校验实际 Pod、容器、启动实例、namespace UID、Helm revision、两组源码引用和运行镜像，再输出合成样本的计数、
文件长度和摘要、页面 marker 与提交回读。Pod 替换、容器重启、过期、回滚到此前版本、缺少授权或日志截断时拒绝。
暂不可读的样本须沿原 Location 和 ETag 读取，保留原 POST 次数。不得将证据写入公共工作流日志或 Artifact。

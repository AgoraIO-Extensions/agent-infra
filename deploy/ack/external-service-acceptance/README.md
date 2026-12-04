# 外部服务管理验收接收端恢复

本目录对应原外部服务管理验收。协议见
[工程 Spec §9.2.3](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#923-外部服务接入契约)，
执行授权见[工作流 Spec §10.3.2](../../../docs/architecture/SPEC-ai-native-development-workflow.md#1032-外部服务管理验收接收端恢复)。

## 固定目标

在现有 `agent-infra-ext4425` 复用 `new-magic-nginx` IngressClass 和
`letsencrypt-http01` ClusterIssuer。安装者回读并登记原 namespace UID，确认
现有 DNS 指向原入口且集群内无其他 Ingress 占用两个主机。运行时从安装绑定
回读 UID；namespace 同名重建时暂停恢复，由安装者核实原目标。

| 资源 | 具名范围 |
| --- | --- |
| Deployment、Service、Ingress | 各为 `aa4438-mock-a` 和 `aa4438-mock-b`，逐侧绑定 |
| Ingress 主机 | `aa4438-mock-a-ext4425.agent-infra.agoralab.co` 与 `aa4438-mock-b-ext4425.agent-infra.agoralab.co` |
| Certificate | `aa4438-mock-tls`，SAN 恰好为这两个主机 |
| TLS Secret | `aa4438-mock-tls`，由 cert-manager 签发和续订 |
| 应用 ConfigMap | `aa4438-mock-receiver`，只保存公开代码，以内容摘要核对 |
| NetworkPolicy | `aa4438-mock-receiver`，只选中两个专用 Deployment 的 Pod。入站固定原 Ingress Controller 的 namespace、Pod selector 及接收端 TCP 端口，出站默认拒绝，仅按需放行固定集群 DNS 目标和端口 |
| 认证 Secret | `aa4438-mock-a-auth` 与 `aa4438-mock-b-auth`，安装者逐侧装配 |

服务仅使用 ClusterIP。每个 Ingress 只转发到同侧 Service；共享双 SAN
证书让原两个主机都可用标准 TLS 验证。入站来源绑定 `new-magic-infra` namespace
中 `new-magic-ingress-nginx-controller` Deployment 的 Pod selector，装配时回读
其 selector 及 `new-magic-nginx` IngressClass 归属。cert-manager 按原机制创建和回收
HTTP-01 挑战对象及签发用临时私钥 Secret。恢复输入不包含任何共享 Relay、
aa4439、生产 Sub2API 或其他 Agent 的资源。

## 一次性装配

1. 集群安装者沿 [ACK 部署执行器的安装路径](../PRODUCTION-DEPLOY.md#一次性配置)
   使用已评审公共 main 的独立装配声明。以现有 ACK runner scale set、
   Kubernetes API CA 和 OIDC audience 为基线，配置只允许 main 的
   `ack-4438-receivers` GitHub Environment。OIDC 主体使用本仓库的组织和仓库
   不可变 ID，沿 API Server 当前映射规则绑定这一 Environment。安装者将
   原 namespace UID 固定在装配准入和工作流的受保护绑定中。
2. 安装者检查现有配额能同时容纳两个认证 Secret、一个 TLS Secret 和一个
   证书签发或轮换的临时 Key Secret。缺少余量时暂停装配，由集群安装者核定
   最小配额增量；不释放其他对象的存量。
3. 安装者经原集群内私有材料入口装配两份不可变 Secret，各含独立的合成服务
   凭据、已批准的测试主体映射及授权引用。凭据只读挂载给同侧容器，容器不挂载
   ServiceAccount token。供给不得引用共享 Relay 认证或真实模型密钥。授权主体从
   原验收 Owner 的受保护交接中确认，不能仅依请求字段准入。恢复执行器只读公开
   绑定，不读取认证、TLS 或其他 Secret。
4. 安装者部署拒绝式准入和专用 RBAC。创建权限由准入限制名称及资源规格；
   `resourceNames` 用于可具名授权的读、改、删。准入校验原 namespace UID、
   同侧 Service selector、路由目标、证书引用、固定运行镜像和容器规格、同侧
   挂载及限定的 NetworkPolicy。禁止借具名 Deployment 使用其他 Secret、增加
   能力或开启集群身份。先实测同侧合法部署及错名称、错 namespace、错路由、
   越界挂载的拒绝。专用执行器不具备 RBAC、准入、配额、Secret 或 Pod exec 写权。
5. 启用前由原生产权限负责人或集群安装者收窄旧 `production` OIDC 的有效授权。
   以实际 workflow 和 API Server 识别的身份取得拒绝回执，覆盖旧生产 OIDC、
   生产受托 ServiceAccount、其他获准 Environment 和普通 runner、PR、fork 路径。
   对能认证的无权身份，用服务端 dry-run 证明对清单中专用对象的具名创建、更新、
   patch 和删除被拒绝。用实际身份向 API Server 提交 SelfSubjectAccessReview，
   回读两个认证 Secret 和 TLS Secret 的具名 `GET`，以及覆盖它们的 `LIST` 和
   `WATCH`（含全量和具名筛选）均未获授权。记录身份、目标、操作及拒绝结论，
   全程只检查授权，不请求 Secret 内容。需要同时核对这些
   身份不能改写保护规则、代行专用身份或通过其他 Pod 挂载或读取这些材料。
   缺少授权或准入拒绝证据时保持停用。仅能在 GitHub 侧被挡下的路径，保留实际
   无法取得专用主体的证据。
6. 绑定位置信息、实际执行策略的网络组件及版本、Ingress Controller 的来源
   selector、接收端端口和有效 NetworkPolicy。按
   [工程 Spec §10.1](../../../docs/architecture/SPEC-agent-infra-M1-engineering-architecture.md#101-workload-形态)
   排除 flannel ECS 放置，检查其他会选中专用 Pod 的策略，避免合并后放宽访问。
   启用前以同一放置和有效策略取得真实数据面回执。用原 Ingress Controller
   到声明端口验证正例，并验证非该 Controller 的来源直连被拒及专用 Pod 到
   可达的未放行目的地出站被拒。负例用允许态对照确认目标可达，单独超时不算证据。
   恢复后回读两侧实际 Pod 放置，并从原 Ingress 复核两主机的 HTTPS 路由。
   放置、策略或入口来源变化时重验。

## 恢复与交接

- 发布 Agent 从 `restore-ack-4438-receivers.yml` 选择 `restore`、`status` 或
  `cleanup`。恢复和清理使用同一写队列，状态查询只读。执行器验证来自受保护 main
  的精确提交和完整 Git tree。接收端代码以该源码制成不可变 ConfigMap，运行
  镜像复用本仓采用的固定 Node 基础镜像摘要。回执绑定应用代码摘要、镜像摘要、
  源码检查、计划及运行身份。固定制品在 ACK 可用后才继续现场验收。
- 计划记录每个固定对象缺失或已存在的状态。应用前重新核对 namespace、
  入口、issuer、安装绑定和原对象。创建使用服务端的不存在条件，更新绑定 UID、
  `resourceVersion` 和已审同源归属，不接管同名资源。不确定的写入先回读；
  重试只续做原候选中可确认属于此恢复的对象。
- 执行器在创建时记录两个 Deployment、Service、Ingress 及 Certificate、
  ConfigMap、NetworkPolicy 各对象的种类、名称和创建 UID，绑定原 namespace UID
  与创建运行。安装者在独立的受保护回执中分别登记两个认证 Secret 的创建 UID、
  本票归属，以及 cert-manager 签发的 TLS Secret UID 与原 Certificate UID 的
  可核验签发关系。写入回执只引用安装者证据，执行器不读取 Secret。
- 现场回执逐对象绑定实际写入的 GitHub Actions run ID、attempt 和写入返回的
  UID、`resourceVersion`，保留随后现场回读的 UID、`resourceVersion` 及就绪结果，
  让验收可对账写入与就绪状态。续做若引用先前创建，应保留对应原 run 和 attempt。
  验证方从受控网络按两个精确主机名验证证书链、SAN、认证 manifest 和 v1 授权
  查询，核对实例、测试主体、授权版本及两侧的独立收件。通过原受保护渠道向
  验收 Owner 交付各自的认证引用和只读收件查询方式。发布回执保留脱敏摘要，
  收件只含工程 Spec 规定的字段。

## 按原恢复回执清理

- 发布 Agent 用 `cleanup` 引用原恢复回执的 run ID 和 attempt。执行器从受信
  workflow 的原运行取得回执，核对 namespace UID、源码与制品绑定和对象归属。
  清理前留存 TLS 结果及脱敏收件，并由安装者确认材料的独立归属证据。清理只用
  原创建回执中的 UID 作为 API 删除前置条件。缺少创建证据或归属、UID 漂移时停止。
- 恢复对象清理后，安装者沿原材料入口按原创建归属和 UID 前置条件回收认证
  Secret。原 Certificate 删除后，若 TLS Secret 仍存在，安装者核对原签发
  归属并按记录的 UID 删除。材料清理完成前不得重新恢复。完成后发布 Agent
  再次回读原共享路由和版本。保留原 namespace、PVC 和业务数据。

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
| NetworkPolicy | `aa4438-mock-receiver`，只选中两个专用 Deployment 的 Pod，禁止访问外部服务 |
| 认证 Secret | `aa4438-mock-a-auth` 与 `aa4438-mock-b-auth`，安装者逐侧装配 |

服务仅使用 ClusterIP。每个 Ingress 只转发到同侧 Service；共享双 SAN
证书让原两个主机都可用标准 TLS 验证。cert-manager 按原机制创建和回收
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
   越界挂载和典型无权身份的拒绝，再解除装配阻塞。专用执行器不具备 RBAC、
   准入、配额、Secret 或 Pod exec 写权。

## 恢复与交接

- 发布 Agent 从具名 workflow 选择恢复或状态查询。执行器验证来自受保护 main
  的精确提交和完整 Git tree。接收端代码以该源码制成不可变 ConfigMap，运行
  镜像复用本仓采用的固定 Node 基础镜像摘要。回执绑定应用代码摘要、镜像摘要、
  源码检查、计划及运行身份。固定制品在 ACK 可用后才继续现场验收。
- 计划记录每个固定对象缺失或已存在的状态。应用前重新核对 namespace、
  入口、issuer、安装绑定和原对象。创建使用服务端的不存在条件，更新绑定 UID、
  resourceVersion 和已审同源归属，不接管同名资源。不确定的写入先回读；
  重试只续做原候选中可确认属于此恢复的对象。
- 现场回执记录两个 Deployment、Service、Ingress 及 Certificate 的 UID 和就绪
  结果。验证方从受控网络按两个精确主机名验证证书链、SAN、认证 manifest 和
  v1 授权查询，核对实例、测试主体、授权版本及两侧的独立收件。通过原受保护
  渠道向验收 Owner 交付各自的认证引用和只读收件查询方式。发布回执保留脱敏
  摘要；收件中不包含凭据、请求正文或普通会话正文。
- 清理前留存原恢复回执、对象 UID、源码与制品绑定、TLS 结果和脱敏收件。发布
  Agent 在同一写队列核对原回执，按 UID 前置条件移除本次创建的专用对象。安装者
  沿原材料入口回收本次创建且 UID 匹配的认证 Secret；证书删除后，原 TLS Secret
  仍存在时按签发所有权及 UID 单独核对和回收。原共享路由和版本再次回读。
  发现归属或 UID 漂移即停止；保留原 namespace、PVC 和业务数据。

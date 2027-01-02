# 按 Execution 绑定标准模板 Relay Key

## 状态

已确认产品与工程契约，归属 [#886](https://github.com/AgoraIO-Extensions/agent-infra/issues/886)。按[执行契约](../../packages/contracts/src/runtime/host-v4.ts)核对实现，真实链路按实际部署取证。

## 决策

标准模板保留既有 ModelCatalog、固定 Driver、模型选项和单一任务循环。Relay Key 按 Execution 交付，不注入长期 Agent Pod。受理时将供应方实例和配置版本、付费主体、Key 用途、授权引用和版本同 Execution 一起固定。Worker 按当前授权和原绑定解密版本化 Secret，再按执行交付 Host。

产品规则以 [Platform PRD 第 8 节](../prd/PRD-agent-platform-M1.md#8-标准模板的模型配置)为准；版本、交付、恢复与旧 V2/V3 配置迁移以[工程 Spec §10.7](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)为准。设计背景见[Runtime HLD §5](../architecture/HLD-agent-runtime-M1.md#5-platform-conversation-contract)。

## 取舍与兼容

个人 Key 使同一 Agent 的 Web、企微和个人 API 调用按实际发送者在 Relay 的权限与额度执行；代价是执行期交付与旧版本密文保留。沿用旧 Pod 静态 Key 会把不同使用者的调用归到同一付费主体，且无法保证替换后旧任务固定 K1。只把个人 Key 存入 Agent env 也不能满足隔离或重启恢复。

此前 [ADR 0009](0009-bind-model-profiles-to-runtime-configuration.md) 中的每选项 Secret 绑定仅记录旧 V2/V3 实现；其目录 profile、固定 Driver 和不可猜测协议的决策继续适用。本决策替换静态凭证交付部分，不重写历史配置或把旧版本默认为新格式。模板按[发布范围](../prd/PRD-agent-platform-M1.md#4-标准模板)完成真实验证后才能开放该项申请，Relay 模型列表可见不等于一次实际调用成功。

## 维护与退出

优先在现有 Store/Worker/Host/Driver 边界与版本化 Contract 中实施，复用原有授权、调谐、幂等和停止屏障。Key 交付、恢复和隔离须有跨用户、Agent、Execution、渠道及版本的负向证据；完成迁移前旧配置不接纳新业务执行。可选供应方接缝及接入条件见[工程 Spec §10.7](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#107-标准模板模型配置)。

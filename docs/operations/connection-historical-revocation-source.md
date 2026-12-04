# 历史逐安装撤销的只读来源

Platform 系统管理员通过已有的归档入口提交原安装及来源引用。适配器读取原登记，仅在
登记、OAuth client 与 ConsumerInstance 均已撤销时返回脱敏回执。Core 和 Store 核对
当前管理员、原命令、安装及关联修订，并在同一事务追加归档与审计。解除固定仍逐安装检查。
适用 [工程 Spec §13.5.1 第 6 项](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1351-字段与配置来源)、
[§13.5.7 原 Host 退役后的逐安装核对](../architecture/SPEC-agent-infra-M1-engineering-architecture.md#1357-agent-关联与-oauth-安装准备)
及 [Connection HLD §5.2](../architecture/HLD-connection-M1.md#52-consumer-与-instance)。

## 来源合同与发布核对

- Connection 正式仓库 `AI/agora-connector` 提交
  `85721836e2b3a56fe3a48e322f804b27e39e8288` 的
  `packages/connection-contracts/openapi.json` 定义
  `GET /connection/v1/agents/{agentId}/oauth-clients/{registrationKey}`（EP-1060），
  使用 Agent 服务凭据认证。核对 `apps/connection-api/src/agent-management-routes.ts` 的
  GET 路由、`packages/connection-store/src/oauth-repository.ts` 的认证和查询，
  以及 `migrations/connection/0092_agent_oauth_registrations.sql` 的
  `(consumer_id, registration_key)` 主键。确认只读分支使用认证所得
  Consumer 查询该登记键，并返回原 client 和 instance 的真实状态。
- Connection 负责人须在启用前书面确认目标环境实际运行的 Connection 不可变发布版本、
  HTTPS origin、信任链、GET 路由和上面的语义。协议里的 `registrationVersion: 1`
  表示合同版本，运行版本从发布记录回读。若当前运行版本与已核实提交不同，逐项核对上述
  文件和约束的差异，并以批准的受控样本确认同 Consumer 同键的三态、错键 `UNKNOWN`
  与其他 Consumer 凭据拒绝。启用前在发布记录留存非秘密证据、核对人和对应环境；
  Connection 版本、路由、证书信任或凭据归属变更时重新核对。
- 目标环境的 Platform 发布负责人复核配置模块、出口、TLS 信任和每份文件与原
  Connection Agent、Consumer 的归属。缺少权限、原 Consumer 证据或获准凭据的安装保留未决。
  原登记响应丢失时，先由 Store 核实历史关联的 Consumer，再由 GET 补齐该键的 client 和 instance。

## 私有接线

在目标环境的 `PLATFORM_API_CONFIGURATION_MODULE` 中，使用候选 Platform API 镜像的
`/app/dist/index.mjs`，具名导出以下函数。示例 ID、域名与路径均为占位符。

```js
import {
  createConnectionHistoricalRevocationSourceV1,
  historicalRevocationEp1060ContractV1,
} from "/app/dist/index.mjs";

export const connectionHistoricalRevocationSource =
  createConnectionHistoricalRevocationSourceV1({
    publicOrigin: "https://connection.example",
    approvedContract: historicalRevocationEp1060ContractV1,
    credentials: [{
      connectionAgentId: "original-connection-agent",
      consumerId: "original-consumer",
      file: "/run/connection-history/original-consumer",
    }],
  });
```

使用现有私有 Secret 渠道向 API 容器提供凭据。文件必须是 API 进程 UID 所有、权限
`0600` 的普通文件，内容为精确的原 Consumer 服务凭据。对于用符号链接投递的 Secret，
使用该环境现有的私有材料准备步骤提供 API 专用普通文件。关联配置只包含非秘密 ID
和文件路径。文件与映射不共享给 Web、Worker、Runtime 或 Provider。
默认使用 Node 的信任库。需要私有 CA 时，将已核准的单个 CA 证书 PEM 作为 `ca` 传入。
配置模块在预期的 CA 无法读取时应把具名导出设为 `undefined`，无效的 CA 会使工厂返回
`undefined`。

来源引用格式为 `ep1060:<原登记键的 SHA-256 摘要>`。使用 Store 已保存、按现有
`connectionRegistrationKeyHashV1` 域分离算法生成的 `registration_key_hash`。
来源只向固定的已批准 HTTPS origin 发出一笔 GET，禁止重定向，端到端 HTTP 期限 10 秒，
响应上限 32 KiB。受信任的原登记配置必须指向同一 origin 和原 Agent 的登记路径。
没有顶部具名导出、合同不匹配、文件无效、认证失败、无法唯一绑定或三态未齐时，归档仍待核实。

开发验证使用隔离 TLS 和现有归档事务测试。生产启用由发布负责人在已完成核对的窗口执行。
回退时移除具名导出和此功能专用的 Secret 挂载，已写入的归档与审计继续保留。

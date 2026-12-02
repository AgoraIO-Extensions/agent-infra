# Agents Anywhere 设备发现

此 Adapter 将 Agents Anywhere 2.2 的账号、Connector 和 Runtime 目录映射到外部服务发现接口。
它使用供应方已经批准的员工账号关联，每次查询都用该账号的授权读取 `/api/v2/auth/me`，
再查询本人的 Connector 和各设备上的 Runtime。工作站离线时保留设备和 Runtime 引用。

在供应方环境中用 Node.js 24 启动，监听回环地址，HTTPS 入口转发至该端口。

```sh
pnpm --filter @agent-infra/agents-anywhere-adapter... build
PORT=8080 node apps/agents-anywhere-adapter/dist/index.mjs /run/agents-anywhere/accounts.json
```

供应方可从仓库根目录构建同一入口的容器镜像。

```sh
docker build -f apps/agents-anywhere-adapter/Dockerfile -t agents-anywhere-adapter .
```

通过 Kubernetes Service 提供服务时，设置 `BIND_HOST=0.0.0.0`，将供应方 HTTPS 入口转发到容器的 8080 端口。
将账号配置只读挂载到 `/run/agents-anywhere/accounts.json`，并在配置指定的路径挂载 Worker 与员工授权文件。
执行实例还需将持久卷挂载到配置中的 `operationDirectory`，并允许容器用户（UID 1000）写入。

配置文件示例使用虚构的标识。

```json
{
  "instanceId": "workstations",
  "origin": "https://agents-anywhere.example.test",
  "workerTokenFile": "/run/secrets/platform-worker-token",
  "accounts": [
    {
      "subjectId": "platform-employee",
      "userId": "agents-anywhere-employee",
      "grantFile": "/run/secrets/linked-employee-grant.json"
    }
  ]
}
```

`subjectId` 取自 Platform 用户记录，`userId` 取自本人已认证的 Agents Anywhere 账号。
`grantFile` 由供应方持有，包含签发该授权的 `origin` 和该员工的 `accessToken`。
Worker 使用单独的服务凭据。管理员在平台「外部服务」登记 Adapter 的 HTTPS 地址和 Worker 凭据，
选择测试并启用。已有账号关联的变更和撤销在下次发现请求时生效。

如需把同一 Adapter 登记为 Relay 模型授权服务，供应方还应只读挂载
`modelAuthorizationsFile`。该文件由供应方维护当前的主体映射和不可变授权版本，格式如下；Adapter
每次请求重新读取它，不保存 Key 或普通会话正文：

```json
{
  "schemaVersion": 1,
  "instanceId": "workstations",
  "subjects": [
    {
      "subjectId": "platform-employee",
      "personal": [{"ref": "sub2api-key-ref", "displayName": "Personal Relay", "version": "key-v7"}],
      "agentDefault": []
    },
    {
      "subjectId": "agent-id",
      "personal": [],
      "agentDefault": [{"ref": "sub2api-agent-ref", "displayName": "Agent Relay", "version": "agent-v3"}]
    }
  ]
}
```

The file is the supplier's authorization boundary: its `ref` and `version` must be mapped to the
approved Sub2API account and endpoint outside this repository. It is an authorization-directory
input, not proof of a real Sub2API call, execution, or billing settlement; those remain field gates.
When it is configured, the manifest
advertises `model-authorization`, and the Adapter serves the platform's `/v2/model-authorizations`
and `/v3/model-authorizations` contracts. Without it, the capability remains disabled and those
routes return `404`.

## 个人任务派发

供应方可为账号增加 `projects` 映射，将已获准设备的稳定引用对应到该账号在 Agents Anywhere 的项目 ID。
顶层 `operationDirectory` 指定由 Adapter 独占、可写且跨进程重启保留的本地目录。
示例中可设置 `"projects": {"qa-mac": "qa-project"}` 和 `"operationDirectory": "/var/lib/agents-anywhere-adapter"`。
项目的工作路径及设备上实际运行的 Runtime 类型由供应方回读。配置好项目与操作目录后，能力清单增加 `execution`。

Worker 向 `POST /v1/executions` 提交纯文本首轮任务，通过 `POST /v1/executions/result` 查询原操作。
Adapter 用 SQLite 保存操作指纹和原生会话引用。部署应让同一实例的所有请求使用同一份数据库。
原生创建回包丢失时保留待核实状态。Connector 明确回报工作目录并与获准项目匹配时，回执标记为已核实。

当供应方时间线已有后续任务，Adapter 只返回原任务消息范围内可确认的答案。原任务的运行或终态缺少依据时，
协商 V2 的 Worker 收到 `result_pending_unknown` 和已经核实的原 Session、工作区回执，保存受理事实后沿原 Execution 继续核实。旧客户端收到 HTTP 409 与 `outcome_unknown`。

结果查询可同时声明接受 `application/vnd.agent-infra.runtime-result.v2+ndjson` 与 `application/json`。
完成的答案在协商成功时使用 V2。第一行 JSON 对象包含原 Execution、Session 和工作区回执、UTF-8 正文字节数
`textBytes` 及完整正文的 `sha256`；其后每行是一个 JSON 字符串，最多 16,384 个 UTF-16 单元。
每条记录以换行结束。Worker 按顺序核对归属、字节数和摘要，再按原会话的正文事件契约分段保存。
仅接受 JSON 的客户端使用原 V1 回执。供应方尚未升级时，Worker 仍接收原 V1 JSON 格式。

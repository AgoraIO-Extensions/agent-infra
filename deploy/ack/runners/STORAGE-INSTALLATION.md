# Runner 日志与生产 Helm 历史存储

`install-storage.ts` 提供 `installRunnerLogStorage` 和 `installProductionHelmHistory` 两个独立步骤。安装入口先按生产环境声明
核对集群身份和 API 端点，再为步骤提供绑定同一端点、身份的 `kubectl` 与 HTTP 调用。历史步骤还需要同一端点的 Helm 调用，保留传入的
`HELM_DRIVER=secret`，且只返回 `helm get metadata` 的结果。步骤从本仓库读取策略和角色清单。

HTTP 调用原样发送步骤指定的方法、路径、内容类型和唯一 `Accept` 值。库存查询使用 Kubernetes Table 和 `includeObject=None`。
校验已存对象时只发送元数据干跑补丁，只接受 `PartialObjectMetadata`。端点拒绝类型协商、返回其他对象类型或库存不完整时，
立即结束验证。安装入口不能重试为默认 JSON，不能把命令响应、HTTP 响应或 Helm 的内部诊断写入日志。

- 日志步骤核对专用 namespace 所有权、准入拒绝、库存和每条记录的干跑结果，再授予原角色并标记就绪。失败时尝试移除就绪标记及
  固定身份的 RoleBinding，即使移除标记失败也继续撤权。
- 历史步骤重装时按旧 RoleBinding 的 UID 和 resourceVersion 撤权。恢复授权前核对专用 namespace 所有权、绑定与角色、准入拒绝、
  库存、Helm revision 元数据和精确角色规则。新授权持有 namespace 的 owner UID。授予前后各核对一次 namespace，
  授权后发现归属变化时按新 RoleBinding 的 UID 和 resourceVersion 撤权。

两个步骤的 namespace、角色和身份沿用现有集群合同。实际安装与集群 diff 由安装者在对应阶段执行。

```sh
node --test --test-reporter=tap tests/ack-runner-storage-install.test.mjs
```

专项使用合成命令和响应，按部署仓库 `4388829f2c39c7e76c6ee96e355e331f3af6b261` 的原轨迹验证授权与拒绝顺序。
新版从 HTTP 直接请求 Table 和 PartialObjectMetadata，并直接生成同名角色绑定。原来的库存命令、注解命令和绑定草稿进程在比较时
分别对应库存读取、元数据干跑与生成绑定对象。

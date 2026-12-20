# Runner 准入策略渲染

`render-admission.ts` 在 Node.js 24 下将一个策略组输出为 Kubernetes JSON List。它保留现有 Policy、Binding、
对象名和 CEL 校验。输出供离线对照及后续安装流程读取。

```sh
node deploy/ack/runners/render-admission.ts log-admission
node deploy/ack/runners/render-admission.ts production-history-admission
node deploy/ack/runners/render-admission.ts production-publication-service-admission
node deploy/ack/runners/render-admission.ts preview-deploy-admission < "$preview_policy_input"
node deploy/ack/runners/render-admission.ts preview-resource-admission < "$preview_policy_input"
```

三个固定目标的策略组沿用受保护的生产 namespace 和身份。两个预览策略组从标准输入读取一份 JSON。输入来自选定槽位的
部署环境声明，包含 `slot`、`host`、`imagePrefix`、`storageClass` 和 `issuer`。其中 `host` 必须以对应槽位前缀开头，
`imagePrefix` 使用 Registry 主机、可选端口和仓库路径，尾部省略斜线。

- p1 输出原有部署范围、namespace 创建者、资源范围策略及对应 Binding，继续使用固定的 IngressClass、拉取 Secret 名和部署身份。
- p2–p5 同时提供现有安装描述中的 `installationId`、`clusterUid`、已生成时的 `namespaceUid` 以及槽位专用的
  `pullSecret` 名。渲染复用受保护安装器的准入策略，镜像 release 前缀由 `imagePrefix` 和槽位推导。
  旧 p1 部署范围依赖共享部署身份的匹配，切换时沿用安装器既有的策略交接顺序。

准入组以外的字段会使渲染失败。运行失败时返回非零且标准输出为空。

```sh
node --test --test-reporter=tap tests/ack-runner-admission.test.mjs
```

专项将旧部署仓库提交 `4388829f2c39c7e76c6ee96e355e331f3af6b261` 的五份通用策略替换为同样的合成环境值后，
比较 14 个对象的摘要。比较仅规范化对象键顺序，保留列表顺序和 CEL 字符串。集群 diff 与实装由安装者另行完成。

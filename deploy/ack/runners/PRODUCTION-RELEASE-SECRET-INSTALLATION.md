# Runner 生产发布 Secret 授权安装

原 runner 安装者在绑定 Kubernetes API 端点和安装身份后调用
[installProductionReleaseSecrets](install-production-release-secrets.ts)。调用侧从受保护的部署数据提供集群 UID、
批准的 Secret 清单、注册表读取名称、部署根和已选生产发布的输入。步骤等待核验过的 App 安装器
用 `renderSelectedValues` 按正常发布模式渲染，再复查两个 namespace UID 和受保护输入，随后将生成值传给 Helm。

安装器核对生产工作负载 namespace 和专用 Helm 历史 namespace。它将候选与所有留存 revision 中批准的
Secret 投影为名称、类型、不可变和保留属性。Evaluation Secret 沿用现有契约核对候选、历史与现有对象。
普通 Secret 的现有对象只回读具名元数据。注册表例外只保留具名 GET。

安装器按原 UID 和 resourceVersion 条件撤销旧绑定，依次应用并回读准入策略、绑定及 Role。
单条服务端 dry-run 拒绝必须匹配固定探针、策略、绑定和本次规则摘要，才继续检查具名对象并授权。
绑定写入前后复查两处 namespace UID、留存 revision、来源和授权对象。
绑定新建响应不明时只按名称读取；证实匹配本次写入后按 UID 和 resourceVersion 撤回。并发替换的绑定必须通过自己的前置条件。

回执只有 namespace、release、Secret 名称及是否保留，以及注册表读取名称。失败只返回
`RUNNER_RELEASE_SECRET_INSTALLATION_FAILED`。调用方将渲染结果和命令输出保留在受保护调用内。
实际接线与集群验证在后续阶段由原安装者执行。

```sh
node --test --test-reporter=tap tests/ack-runner-production-release-access.test.mjs
```

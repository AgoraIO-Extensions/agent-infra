# Runner p1 预览输入配置

原 runner 安装者可在已绑定安装身份与 Kubernetes API 端点的入口调用
[installPreviewInputs](provision-preview-inputs.ts)。从独立核验的部署数据提供 p1 的
`kube-system` UID 和获准 Helm 仓库地址。入口先核对集群 UID，只接受 p1。
调用端捕获命令输出，并通过 stdin 传递对象。调用成功时无输出，失败只报告
`PREVIEW_INPUT_PROVISION_FAILED`，不附带响应或输入内容。

- `{ kind: "repository" }` 确保控制 namespace，使用模板从既有具名来源投影
  `helm-repository`、`helm-deploy-key` 和 `known-hosts`。来源应匹配获准地址。
  轮换保留原来源的两项验收字段。已有捆绑包仅回读，缺失时创建空对象供原 publisher 使用。
  核对两件对象归属及 UID 后才应用原具名授权。
- `{ kind: "observer-update", file }` 使用绝对路径的 0600 普通文件更新独立观察输入，
  核对原 p1 数据库目标、内容和对象 UID、resourceVersion。
- `{ kind: "observer-clear" }` 将已归属的观察对象更新为空内容。观察对象不存在时结束。
  两个观察动作只操作具名观察对象。

更新使用读回的 UID 和 resourceVersion。遇到冲突、归属变化或异常响应，入口停止后续写入。
响应结果未知时，由原安装者检查原具名对象后决定是否续做。已成功的前序步骤可能保留。
namespace 与 runner 授权沿用部署仓库的原 p1 安装路径。真实接线和现场验证由安装者在后续阶段完成。

本地离线专项使用合成材料及 kubectl 命令替身。

```sh
node --test --test-reporter=tap tests/ack-runner-preview-input-provision.test.mjs
```

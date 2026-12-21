# Runner p1 预览输入配置

使用原安装身份和 `AGENT_INFRA_KUBECONFIG` 运行正式入口。

```sh
node deploy/ack/runners/install.ts preview-inputs --deployment-root "$DEPLOYMENT_ROOT"
```

默认投影从已选部署根的本地 Git 配置读取唯一获准的 SSH origin。设置
`P1_PI_CHECKPOINT_READONLY_FILE` 为私有观察文件的绝对路径可更新观察输入，设置
`P1_PI_CHECKPOINT_READONLY_CLEAR=1` 可清空。两个变量互斥，观察动作无需 Git。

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
namespace 与 runner 授权沿用部署仓库的原 p1 安装路径。集群取证由现场验收负责。

安装入口用同一个 [受保护客户端](history-install-client.ts) 完成原集群 UID 和安装身份核对后，可调用
`installPreviewInputs(target, action)`。调用固定 kubeconfig、context 和 HTTPS 端点。UID 与 namespace、授权步骤使用
30 秒请求超时，具名敏感读取与写入使用原 20 秒请求超时。客户端复核输入源，观察文件在步骤间发生变化或收到取消信号时停止，
响应未知的写入不重放。

本地离线专项使用合成材料及 kubectl 命令替身。

```sh
node --test --test-reporter=tap tests/ack-runner-preview-input-provision.test.mjs
node --test --test-reporter=tap tests/ack-runner-preview-input-entry.test.mjs
```

# Runner 安装凭据与状态查询

[installRunnerSecrets](install-runner-secrets.ts) 和 [readRunnerStatus](runner-status.ts) 由已核验的安装入口调用。
部署仓库地址、集群 UID 和材料原路径来自受保护输入，kubectl、Helm 与准备步骤沿用同一集群端点和原身份。
两条入口先核对 `kube-system` UID。

安装入口从原路径读取 GitHub App JSON、App 私钥、部署私钥、`known_hosts` 与可选验收 JSON。
私有文件须为调用者持有的 0600 普通文件。公开的 `known_hosts` 由获准来源提供，不接受组或其他用户可写的文件。
所有材料均须使用绝对路径。仅 macOS 的系统目录 `/etc`、`/tmp` 和 `/var` 可通过标准别名访问。
材料须为有效 UTF-8 文本，且含非空白内容，无 NUL 字节。App JSON 和可选验收 JSON 拒绝 BOM。App JSON 只投影两个安全整数 ID，
可选验收 JSON 保留已知结构及原字节。

两个具名 Opaque Secret 的完整材料先在内存中验证和构造。集群清单和日志存储准备由原安装步骤完成，
随后用原 field manager 与冲突处理顺序写入 `arc-github-app` 和 `production-deployer`。材料只通过 stdin 交给 Kubernetes，
写入只回执对象名称。失败或响应未知时停止，并由原安装者核对具名对象后续做；先前已成功的写入可能保留。

用正式安装入口执行只读查询。部署目录只用于读取受保护生产 lane。调用者使用已核准的安装身份和 kubeconfig。

```sh
AGENT_INFRA_KUBECONFIG="$kubeconfig" node deploy/ack/runners/install.ts status --deployment-root "$deployment_root"
```

[受保护客户端](history-install-client.ts) 复核集群 UID 和安装身份，Helm 与 kubectl 使用同一 kubeconfig、context 和 HTTPS
端点。输出依次为 `arc-systems` 和 `agent-infra-runners` 的 Helm 表格、Runner 运行对象和控制器 Pod 表格，再逐行显示两个
具名 Secret 的名称和键名。缺失显示 `missing`，查询结果不确定显示 `unknown`。输出不包含键值或 Secret 查询的原始诊断。

只读状态无需 Git 或安装操作。读取失败、取消或输入源漂移时，整个报告不会输出。现场安装者的核验另行执行。

```sh
node --test --test-reporter=tap tests/ack-runner-status-entry.test.mjs tests/ack-runner-secret-status.test.mjs
```

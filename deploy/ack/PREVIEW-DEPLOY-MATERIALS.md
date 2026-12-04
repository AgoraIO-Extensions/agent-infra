# 预览部署的非 Git 材料

此供应路径沿用 [工作流 Spec §10.2](../../docs/architecture/SPEC-ai-native-development-workflow.md#102-现场-ac-签收与版本回归)。
新槽位的 Git 配置只提交配置和具名材料引用。p1 历史的 Git 材料仍可被原安装读取。

## 受保护配置引用

`environments/<slot>/deploy-materials.json` 包含 `schemaVersion: 1`、`slot`、`namespace`、
`installationId`、可选 `namespaceUid`、UUID `version` 和 `files`。`files` 含接收路径与对应格式，
路径相对 `.secrets/<slot>`，格式为 `text`、`json`、`pem` 或 `role-passwords`。每文件最多 128 KiB，映射总计 768 KiB。
部署材料不会写入 Git 已提供的目标。`secrets.json` 继续提供业务 Secret 的
具名文件映射。`material/relay-key` 等现有固定入口可声明为独立材料。角色文件限于已支持的凭据 JSON
和 File Exchange 已声明的密钥、存储凭据和服务令牌文件。配置模块、环境文件或安装身份不能由材料覆盖。
`role-passwords` 只用于 `material/postgres-initialization.sql`。在同槽位 `environments/<slot>/postgres-initialization.sql`
提交非敏感 SQL 模板，用 `'@@PASSWORD_PLATFORM@@'` 等完整字面量标记需要注入的密码。inbox 中对应值为
Base64 编码的 `{ "PLATFORM": "<password>" }`，模板名和密码键须完全匹配。原值不能提供 SQL 语句。

## 供应身份与权限

使用已有的经过集群 UID 校验的 ACK 预览输入安装者权限。该权限原先通过 runner 安装入口的
`preview-inputs` 分支设置控制 Secret。获准的控制材料维护者从受保护的 public main 使用扩展的具名
材料供应命令，读取已批准私有提交和现有 private inbox `0600` 文件。命令只创建或按 UID 与
resourceVersion 替换 `agent-infra-preview-control/<slot>-deploy-material-source`，验证已保存版本并退出。
同一命令按原安装者权限创建并回读该源的具名 Role/RoleBinding，只授予本仓受保护 `preview` Environment
身份对该 Secret 的 `get`。`preview-inputs` 和镜像任务没有该授权。`status`、`access`、`accept`、`destroy`
的程序路径不读取原值；其中 `status` 与部署沿用同一个 `preview` Environment 身份。

```bash
AGENT_INFRA_KUBECONFIG=/absolute/path/authorized-kubeconfig node deploy/ack/preview-deploy-materials.ts \
  provision p2 /absolute/path/approved-private-config <private-commit> /absolute/path/private/inbox/<file>
```

私有配置目录为已批准提交的 `agent-infra` 子目录。命令核对私有 helm SSH origin、完整提交、所选槽位的干净配置和受信集群 UID。inbox 文件为 `files` 所列的接收路径到规范 Base64 的
JSON 映射。命令与状态只输出是否成功。供应方保管业务材料，不发送到 GitHub 输入、日志、Artifact 或任务目录。

## 部署核对

受保护 writer 验证自己的 GitHub slot、run、attempt 和私有 Git commit 归档后，按安装 ID、已固定的
namespace UID、私有 commit 和版本读取同槽位源。首次部署可省略固定 namespace UID，由正常 bootstrap
绑定到实际 namespace。材料只在该次 runner 的受保护目录以 `0600` 文件使用，随该次工作目录清理。
在写入边界检查源对象 UID 和 resourceVersion 未变，失败或漂移不发布成功。新槽位缺源时报告未就绪。

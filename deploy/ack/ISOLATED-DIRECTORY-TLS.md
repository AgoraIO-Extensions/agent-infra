# 原 SIG Core 安装 Directory 叶证书更新

此入口用于 `ack-community-m1-4405` 的原 Helm release `ack4519-d215` revision 29。
发布 Worker 沿[原隔离安装维护](ACK-REDEPLOY-WORKFLOW.md#原-sig-core-隔离安装维护)
的 GitHub Environment、OIDC 主体和写入队列运行。
与同一安装使用其他发布入口的负责人协调窗口，暂停并行写入与 Helm 历史裁剪。
原 Directory 替换期间可能暂时不可用。实例继续按原配置执行后台同步。

## 准备私有供给

沿原签发渠道使用原 CA 和 Directory Key 签发单张叶证书。保留原 subject、两个服务名
对应的八个 DNS SAN、服务器用途及扩展。新证书当前应已生效，结束日期应早于或等于
原签发 CA 的结束日期。在原安装的受保护私有配置渠道准备 `ack4405-maintenance`
的三个键，保留该 Secret 的其他供给。

- `directory-old-leaf.pem` 使用原 runtime Secret 中 `tls.crt` 解码后的精确字节。
- `directory-new-leaf.pem` 使用已签发的单张叶证书 PEM。
- `directory-tls.json` 使用下表字段。原 CA 私钥和 Directory Key 留在各自原位置。

| 字段 | 当前绑定 |
| --- | --- |
| `schemaVersion`, `release`, `revision`, `dnsName` | `1`, `ack4519-d215`, `29`, `agent-infra-directory` |
| `helmHistoryRetained`, `releaseSha256` | 窗口内确认历史保留后填 `true`。指纹为具名 v29 Secret 中 `data.release` 编码字符串的 SHA-256 |
| `target` | `namespace` 为原 namespace。记录其 `namespaceUid`、`kube-system` 的 `clusterUid` 和 namespace 的 `agent-infra.agora.io/bootstrap-id` 标签值 `installationId` |
| `directory`, `api` | 从具名 `agent-infra-directory` 和 `agent-infra-api` Deployment 读取 `uid` 与 `specSha256` |
| `runtimeSecret` | `ack4519-directory-runtime-37c5bb09-r2` 的 `uid` 与 `baselineSha256` |
| `ca` | `ack4519-directory-ca-native-oidc` 的 `uid`、公开 `tls.crt` 完整解码字节的 `sha256`、原签发 CA DER 的 `signerSha256` |
| `replicaSet`, `oldPod` | 原 Directory ReplicaSet 和该 ReplicaSet 管理的原 Pod，各记录 `name` 和 `uid` |

摘要使用 `sha256:<64 位小写十六进制>`。在合入源码根目录，以 Node.js 24 运行下列
只读命令。从原管理员 kubeconfig 操作，将 `ack_kubeconfig` 设为原 kubeconfig 路径，私有材料沿用原路径。
对 API Deployment 使用同一条 spec 计算命令并替换名称。

```bash
kubectl --kubeconfig "$ack_kubeconfig" -n ack-community-m1-4405 get deployment agent-infra-directory -o json |
  node --input-type=module -e '
    import { directoryTlsDigest } from "./deploy/ack/isolated-directory-tls.ts";
    import { readFileSync } from "node:fs";
    console.log(directoryTlsDigest(JSON.parse(readFileSync(0, "utf8")).spec));
  '
kubectl --kubeconfig "$ack_kubeconfig" -n ack-community-m1-4405 get secret ack4519-directory-runtime-37c5bb09-r2 -o json |
  node --input-type=module -e '
    import { directoryTlsSecretBaseline } from "./deploy/ack/isolated-directory-tls.ts";
    import { readFileSync } from "node:fs";
    console.log(directoryTlsSecretBaseline(JSON.parse(readFileSync(0, "utf8"))));
  '
```

## 运行和核对

在原 Environment 对应的 OIDC 主体上核对既有具名 Namespace、Helm v29/v30、Deployment
及维护供给读取，以及原 namespace 的 Pod/ReplicaSet 读取。新增权限限于该 namespace
内具名原 runtime Secret 的 `get/patch`、具名公开 CA Secret 的 `get`，以及窗口内
私有供给中指定的旧 Pod 的 `delete`。分别以 Kubernetes RBAC 的 `resourceNames`
绑定这些名称。换一轮证书时重新核对 Pod 名和 UID。操作完成后经原私有渠道撤下临时授权与
该次供给。执行器使用唯一叶证书 Patch 和带旧 Pod UID、resourceVersion 的普通删除请求。
补充授权无需 `pods/exec`、`pods/portforward`、`deletecollection` 或其他资源写权限。

从合入后的受保护 main 手动触发以下固定入口。

```bash
gh workflow run renew-ack-4405-directory-tls.yml --ref main
```

作业上限为 15 分钟。源码下载与完整 Git tree 校验限时 2 分钟，工具安装限时 3 分钟，
依赖安装限时 5 分钟。原受保护环境中，同一 `pnpm-lock.yaml` 的冻结安装曾用时 4 分 25 秒。
前三步共预留最多 10 分钟，作业余下约 5 分钟用于证书处理和对象回读，其中就绪轮询的
固定等待间隔最多占 4 分钟。工具安装沿用 runner 自带的 Node.js 24 和 OpenSSL，只下载固定
版本与 SHA-256 的 kubectl 和 pnpm，并独立核对解包后的 kubectl 官方二进制摘要。
每件工具最多 2 次 HTTPS 下载，每次最多 40 秒，低于 64 KiB/s 持续 10 秒即中断，
两次尝试之间等待 1 秒。下载耗尽或摘要不符时查看工具标识、阶段和退出状态。
若源码、工具或依赖安装失败或超时，后续证书步骤会跳过；以该次 GitHub Actions 步骤状态为准。

回执中的 `certificateUpdate: confirmed` 表示已回读同一 runtime Secret 和新证书字节，
其他数据和用户元数据的摘要与原值一致。Kubernetes 维护自身的资源版本和字段管理记录。
`oldPodOperation` 记录删除请求或回读发现的状态。`replacementReady: true` 与
`replacementPodUid` 表示执行器已核对原 Pod 离场和同一 ReplicaSet 管理的新 Pod 就绪。
写入阶段此时成功结束，`leafAdoption: awaiting-api-tls` 交给原发布 Worker 完成严格 TLS 回读。
部署 runner 沿用现有网络隔离，访问原 Directory 的 TLS 证据来自这两个 API 副本。

响应丢失时按同一 Secret、旧 Pod 名和 UID 读取真实结果。若日志为 `unknown`，
先用原只读渠道核对这两个对象，再在同一绑定和私有材料下手动重新触发。保留原输入，避免
重复签发或删除已经替换的新 Pod。确认两个 API 的 TLS 前，原发布验收保持待核对。

## 从两个原 API 副本验证

从原发布者已获授权的 Kubernetes 运维渠道列出两个具名 API Pod，确认它们均 Ready 且由
原 `agent-infra-api` Deployment 的活动 ReplicaSet 管理。在其中每个 Pod 运行一次
[只读 HTTPS 回读脚本](verify-isolated-directory-tls.mjs)。将 `api_pod` 设为该具名 Pod，
`leaf_sha256` 设为新证书 DER 的 `sha256:<hex>` 摘要。
脚本使用该实例配置的 CA 和原服务名校验 TLS，仅输出校验结果、叶指纹是否匹配及 HTTP 状态。

```bash
kubectl --kubeconfig "$ack_kubeconfig" -n ack-community-m1-4405 \
  exec -i "$api_pod" -c platform-api -- node --input-type=module - "$leaf_sha256" \
  < deploy/ack/verify-isolated-directory-tls.mjs
```

两个副本均须报告 `tlsVerified: true`、`leafMatches: true` 与 `status: 200`。
只收到其中一个结果、仍提供旧证书或请求失败时，保留 TLS 待核对状态。

之后从原 Web/Dex 用具名管理员完成正常 OIDC 登录，确认回调成功及当前管理员权限。
另用原 C1 Owner 登录，确认原只读范围。将两个 API 的 HTTPS 观察、登录结果和 C1
读取结果记入原恢复验收 Issue。证书、供给、快照和凭据正文保留在原私有边界。

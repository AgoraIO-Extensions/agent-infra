# PR-Agent 隔离机池渲染

渲染入口使用 Node.js 24、Helm 3 和本地 ARC 0.15.1 官方 chart 包。输出为同一组可审阅的 Kubernetes
清单，包括隔离边界、控制器和 scale set。入口校验原始包的 SHA-256，复用已有 ARC CRD，全程只渲染。
部署环境负责保存输入、现有 GitHub App Secret 引用和经核对的镜像摘要。

| Chart | OCI manifest digest | 归档 SHA-256 |
| --- | --- | --- |
| `gha-runner-scale-set-controller` | `c2497a6dedaaa723322abfe9ea2f5a81b9b8fbb90b38e45d7835b6c7629a3aae` | `248807b8ff55fd1a5cc7bb5250558092a162637cfb875ba041eddeeaa51cd747` |
| `gha-runner-scale-set` | `2ae7e43db61047aa3c4182e73c8f58ace35e796fa07d41b64fb3c39e81e1f365` | `233b3c53a7c5ebe91f24ca87736f4b76caf1ae2079482a1d036da828cbe247b1` |

```sh
node deploy/ack/review-runners/render.ts \
  --config "$review_inputs" \
  --controller-chart "$arc_controller_archive" \
  --scale-set-chart "$arc_scale_set_archive" > "$review_manifest"
```

输入为 JSON。测试中的合成输入可用于离线重现渲染。字段如下。

| 字段 | 含义 |
| --- | --- |
| `name` | GitHub 组织专用组和 scale set 的共同名称，以 `-review` 结尾。派生注册和作业命名空间。 |
| `githubOrganization` | GitHub 组织名称。 |
| `registrationSecretName` | 注册命名空间内已有的独立 GitHub App Secret 名称。 |
| `controllerImage` | ARC 0.15.1 控制器镜像，使用 `@sha256:…`。监听器继承该摘要。 |
| `runnerImage` | 具有官方 `k8s-novolume` v0.9.1 钩子的 runner 镜像，使用 `@sha256:…`。也是钩子的文件系统初始化镜像。 |
| `dnsNamespace`、`dnsPodLabel` | 注册 Pod 使用的集群 DNS 命名空间和 `k8s-app` 标签值。 |
| `apiEndpoints` | 注册 Pod 必需的 Kubernetes API IPv4 地址和端口，包括 CNI 实际匹配的 Service 与后端地址。每项含 `address` 和 `port`。 |
| `privateCidrs` | 集群、节点、VPC、内网服务及构建缓存的 IPv4 网段，包括内部使用的公网地址。 |
| `registrationHttpsCidrs` | 注册 Pod 使用的 GitHub HTTPS 公开地址范围。 |
| `jobHttpsCidrs` | 作业容器使用的 GitHub 和模型服务 HTTPS 公开地址范围。 |
| `jobDnsAddresses` | 作业使用的一至三个公开 IPv4 DNS 解析器。 |
| `jobImageCaches` | 可选。仅含 `job` 和/或 `action` 两项，分别指定专用 ImageCache 的 `name`、Kubernetes `uid` 和云侧 `id`。无配置默认禁用。 |
| `jobImageRegistryHost` | 可选。专用作业拉取 PR-Agent 镜像的分发主机，使用小写多段 DNS 主机名。端口、协议、路径、凭据、通配符、标签和表达式均会被拒绝。 |

## 隔离边界

- 控制器只监听注册命名空间。GitHub App Secret 只作为 ARC 注册引用。专用 runner 身份在作业命名空间中拥有
  官方钩子需要的 13 项权限，可处理临时 Pod 和 Secret。作业身份不绑定角色，Pod 和 ServiceAccount 都关闭 token 挂载。
- 两个命名空间启用 Kubernetes Baseline Pod Security，阻止 privileged、宿主网络和 hostPath。作业准入额外限定创建者、
  固定摘要镜像、无 Kubernetes Secret 或其他环境引用、只用 `emptyDir`、非 root、截止时间和清理标签。
- 默认拒绝入站流量。作业出口仅允许指定公网 DNS 和 HTTPS。注册命名空间另开放专用 DNS 和明确列出的 Kubernetes API
  地址。渲染在任何公开地址范围与内部、元数据或 API 地址交叉时失败。
- 控制器、监听器、runner 和作业使用 ACK ECI 的独立容器实例。准入拒绝作业直接指定节点，要求 ECI 调度和禁用 ECI
  自动镜像缓存，默认同时拒绝显式缓存 ID。显式专用缓存的条件见下文。实际使用的 ECI 落点须通过网络行为验证。相关集群现状与取舍见 [ADR-0049](../../../docs/adr/0049-run-agent-workloads-where-networkpolicy-is-enforced.md)。
- 每个临时 runner 接一个任务，scale set 上限为 2，空闲为 0。官方钩子按 `runner-pod` 标签清理该次作业的 Pod 和临时
  Secret。作业 Pod 到 960 秒停止运行，Quota 限制残留对象数量。runner 或控制器异常失联时，发布 Agent 先核对
  GitHub 上的在途任务与同标签的 runner，再清除已经结束任务的残留 Pod 和临时 Secret。

## 专用监听器调度

专用监听器显式容忍 `node.kubernetes.io/not-ready` 和 `node.kubernetes.io/unreachable` 两类
`NoExecute` 污点。这两项保留原 ECI 调度限制，并使准入后的容忍项与 ECI 实际 Pod 一致，避免 ARC 将差异
判为配置漂移并重建监听器。省略 `tolerationSeconds` 表示 Kubernetes 不会仅因这两类污点经过固定时限而驱逐
监听器，其他调度条件与污点仍各自生效。参见 [Kubernetes 污点和容忍](https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/)。

现场在同一专用组和规模集上核对监听器 UID 稳定、消息会话可用且空闲 runner 为零，再验证无评审凭据的工作流。
如需回退，先让新评审走托管并等在途专用评审结束，再暂停专用控制器。恢复上一版已核对的清单，或使用上一版渲染器
生成清单，保留原规模集和注册身份。只替换 JSON 输入时，新渲染器仍会生成这两条容忍项。
旧模板可能重现监听器循环，专用评审保持停用，直至原规模集重新通过上述核对。

## 专用作业的镜像拉取

默认保留上游镜像引用。显式配置 `jobImageRegistryHost` 时，渲染增加 Kubernetes 1.36 及以上的
`admissionregistration.k8s.io/v1` MutatingAdmissionPolicy 和绑定。发布前核对分发主机可由 ECI 免密拉取，
且 `pragent/pr-agent` 路径下的完整索引及 linux/amd64 清单与上游一致。主机配置保存在私有环境输入。

专用 hook 在作业命名空间创建的作业 Pod 和 Docker Action Pod 匹配固定引用后，仅改写主容器的镜像主机。
最终准入要求配置的主机、原仓库路径及原完整索引摘要，继续校验固定的文件系统初始化镜像及已有隔离规则。
GitHub 工作流与官方 Docker Action 保留上游引用。注册侧镜像和作业 NetworkPolicy 沿用现有输入。

切换或回退分发主机前，先用下文的托管回退让新评审走托管，等在途专用评审结束。回退时移除
`jobImageRegistryHost` 并重新渲染，删除专用 `-job-image` MutatingAdmissionPolicyBinding 和
MutatingAdmissionPolicy，恢复对应的验证策略。只删除改写绑定时，验证策略仍会拒绝原镜像引用。
用两类专用 Pod 的服务端 dry-run 核对恢复后的原始镜像，再按现场验收安排后续操作。

## 专用作业的显式镜像缓存

默认关闭。启用前由发布 Agent 核实缓存来源仅服务于评审、公开且固定摘要的镜像内容、完整镜像引用、
供应商的只读快照和消费者隔离语义，以及是否会被其他机池自动匹配或复用。ImageCache 为集群级资源，
owner 标签与显式 ID 只能限制本机池选择，不能保证其他池不引用该缓存。尚未证明跨池边界时保持默认关闭，
不创建或接入共享缓存。控制器、监听器和临时 runner 继续关闭缓存。

专用来源由受控运维入口独立准备，两类 Pod 分开绑定：job 为实际拉取的 PR-Agent 镜像与
`fs-init` 的 runner 镜像，Action 只有实际拉取的 PR-Agent 镜像。配置分发主机时以最终拉取引用为准。
每组的 ImageCache 名称以 `<name>-job-` 或 `<name>-action-` 开头，标签
`agent-infra.agora.io/cache-owner` 为输入的 `name`，注解 `k8s.aliyun.com/imc-enable-reuse` 为
`"false"`，不用 flash 临时快照或 pull secret。两组不得共享缓存 ID 或 UID。

选用上述缓存时，渲染命令额外指定 `--cache-kubeconfig "$review_kubeconfig"`。渲染器通过该目标的
Kubernetes API 实时查询指定 ImageCache，拒绝源、UID、ID、完整镜像集不符、删除中、非 Ready 100%、
缺失有效期或剩余时间不足 960 秒的材料。配置中不能自报状态或提供任意镜像。私有目标、引用与凭据均保存在发布环境。

专用 job namespace 的准入以实时 ImageCache 为参数，限定原 hook 身份、无 token 的 job ServiceAccount、
固定镜像和清理标签。拒绝请求自行携带缓存 ID（包括已验证 ID）、缓存选择标签、其他组的 ID 与自动匹配；继续由原验证策略核对
全部隔离字段。Ready 状态改变、来源字段失配、源对象消失或有效期自然不足时，有效的原请求不注入缓存 ID，保留原冷拉路径。
变更准入在 CREATE 阶段使用 API server 维护的 managedFields 时间作提前筛选，预留两秒边界余量；缺时钟时直接冷拉。
最终验证仍以 API server 生成的 creationTimestamp 核对剩余完整有效期。已经选择的源在准入过程中失效时失败关闭。
缓存选择只在 CREATE 注入，UPDATE 不可新增或更换缓存 ID；原有 RBAC、模板与工作流保持。

启用或回退前，先让新评审走托管并等在途专用评审结束。缓存准入分阶段生效，不能把整组清单的一次 apply 当成原子切换。

1. 启用时保持 `-job-pods` 原禁缓存验证。先安装每组 `-cache-job` / `-cache-action` 的
   ValidatingAdmissionPolicy 及 Binding，回读配置，并以原 hook 身份提交仅预填本组选择标签、无缓存 ID 的服务端 dry-run，
   核对专用验证策略已拒绝该样本。原通用禁缓存验证仍拒绝任何预填 ID。
2. 再安装每组 MutatingAdmissionPolicy 及 Binding，核对已配置组的官方无凭据 Pod 服务端 dry-run
   因注入 ID 而被原 `-job-pods` 拒绝，证明专用变更已生效。
3. 最后放宽 `-job-pods` 至渲染后的策略。已配置组的官方样本须注入已核对的 ID，未配置组须冷拉，预填 ID 和标签的样本须拒绝，
   再按原现场流程开展有界测试。

回退先移除 `jobImageCaches` 与 `--cache-kubeconfig`，重新渲染并恢复 `-job-pods` 禁止缓存 ID 的验证。
保持专用策略和绑定就位，通过服务端 dry-run 确认预填选择被通用策略拒绝；若原有效源仍就绪，其正常注入也应被通用策略拒绝；
随后移除各 MutatingAdmissionPolicyBinding，再移除 ValidatingAdmissionPolicyBinding 与对应策略。
确认两类 Pod 保留原镜像和 `eci-auto-imc=false`、拒绝显式 ID 后，按原现场流程恢复评审。
只停止配置或删除 ImageCache 对象不会自动移除对应准入，发布时须核对旧绑定已删除。
缓存回收由原受控运维入口处理。

## 专用缓存逐代续期和恢复

ImageCache 的有效期以 ACK 返回的 `status.expireDateTime` 为准。受控维护入口可以在正常维护周期内调用
`renew.ts`，默认在任一组距离真实到期日 30 天时开始准备下一代。入口不安装 timer，也不读取 GitHub
Issue、PR 内容或工作流身份。它只接受独立保存的维护输入，其中包含评审池名称、固定 runner 镜像摘要和
当前 `job`、`action` 两组的 `name`、UID 与云侧 ID。

```json
{
  "schemaVersion": 1,
  "name": "example-review",
  "runnerImage": "registry.example.invalid/arc/runner@sha256:<digest>",
  "caches": {
    "job": { "name": "example-review-job-<generation>", "uid": "<uid>", "id": "imc-<id>" },
    "action": { "name": "example-review-action-<generation>", "uid": "<uid>", "id": "imc-<id>" }
  }
}
```

入口使用确定性的 `<pool>-job-gN` 和 `<pool>-action-gN` 名称。每组只创建一次，云侧失败时最多使用一个
`-retry1` generation；重入会回读已有对象，不会重复创建。两组都通过来源、owner、完整镜像集合、无
pull secret、Ready、100% 和新的真实有效期检查后，才将两个引用写入可重装的 selection 文件。提交回调失败
会保留 `committing` 状态，下一轮可以重做同一个提交。当前 selection 在提交前保持不变，在途评审不会被删除或
重启。

受控入口示例：

```sh
node deploy/ack/review-runners/renew.ts \
  --action renew \
  --input "$REVIEW_CACHE_MAINTENANCE_INPUT" \
  --kubeconfig "$REVIEW_KUBECONFIG" \
  --state "$REVIEW_CACHE_STATE" \
  --selection-output "$REVIEW_CACHE_SELECTION" \
  --output "$REVIEW_CACHE_RECEIPT"
```

原有 `ack-image-cache-prewarm.service` 可以在同一受控维护周期调用续期入口。设置专用输入后，轮询器只执行
`status` 或可恢复的 `reconcile`，不会读取 GitHub 计划、下载新工件或运行普通发布缓存预热；状态、选择指针和回执
均写入受控状态目录。专用入口使用独立 kubeconfig 和固定本地输入，缺少任一引用、目标或回执路径会失败关闭。

```bash
ACK_AUTO_PREWARM_STATE_DIR=/var/lib/agent-infra/ack-image-cache \
ACK_REVIEW_CACHE_INPUT=/etc/agent-infra/review-cache-input.json \
ACK_REVIEW_CACHE_KUBECONFIG=/etc/agent-infra/review-kubeconfig \
ACK_REVIEW_CACHE_SELECTION=/etc/agent-infra/review-cache-selection.json \
ACK_REVIEW_CACHE_MODE=reconcile \
node deploy/ack/image-cache-auto-prewarm.ts
```

选择文件是准入重装指针。渲染发布清单时显式传入它，入口会先校验池名称、代数、两组 UID/ID，再以指针中的两组
引用实时读取 ImageCache；文件写入使用当前代数比较并交换，指针已被其他受控维护周期推进时保留当前选择并返回脱敏失败原因。

```sh
node deploy/ack/review-runners/render.ts \
  --config "$review_inputs" \
  --cache-selection "$REVIEW_CACHE_SELECTION" \
  --cache-kubeconfig "$review_kubeconfig" \
  --controller-chart "$arc_controller_archive" \
  --scale-set-chart "$arc_scale_set_archive" > "$review_manifest"
```

`--action status` 只读当前两组并输出下一次续期时间，`--action recover` 在再次进入续期窗口后继续处理已保存的在途 generation。
`current` 表示尚未进入窗口且没有替换，`preparing` 或 `ready` 表示下一代仍在受控准备，`switched` 表示
selection 已提交。`blocked` 和 `failed` 只输出脱敏 reason 与下一次安全处理方式。任何一组来源变化、错组、
非 Ready、有效期不足或目标占用都会停止换代并保持当前选择。可用 `--controlled-drill` 标记受控演练结果，
现场验收必须单独记录，不把演练当作现场生效证据。

## 离线验证和现场交接

使用固定归档运行合成测试。`review_hook_zip` 指向 v0.9.1 官方 `k8s-novolume` 发布 ZIP，
`kube_assets` 指向包含 Kubernetes 1.36 测试版 `kube-apiserver` 与 `etcd` 的目录。
完整验证缺少任一输入即失败。清理测试将固定钩子的 Kubernetes 请求发送到本地替身。准入测试使用仅监听回环地址的本地 API
和服务端 dry-run，验证原生作业与 Action 的 Pod 形态，并拒绝普通和初始化容器的 root、升权、额外 capability 和 seccomp
覆盖。配置分发主机的测试将固定钩子生成的两类 Pod 请求送入本地 API，核对最终镜像、隔离范围、拒绝样本和回退。
显式缓存测试在同一本地 API 安装合成 ImageCache CRD，核对实时来源、精确缓存选择、来源失效、伪造、
其他 namespace 和关闭恢复。测试使用临时 HOME 和 kubeconfig。

```sh
ARC_REVIEW_VERIFY=1 \
  KUBEBUILDER_ASSETS="$kube_assets" \
  ARC_REVIEW_CONTROLLER_CHART="$arc_controller_archive" \
  ARC_SCALE_SET_CHART="$arc_scale_set_archive" \
  ARC_REVIEW_HOOK_ZIP="$review_hook_zip" \
  node --test tests/ack-review-runner-inputs.test.mjs
```

现场试点由发布和验收 Agent 按主 Issue 安排。注册前先确认新命名空间专用、现有控制器不监听注册命名空间、Kubernetes
支持 `admissionregistration.k8s.io/v1` 的 ValidatingAdmissionPolicy、ACK CNI 能执行这些 NetworkPolicy，并核对
ECI 运行形态及同节点访问限制、镜像内容与固定钩子版本。先准备命名空间、RBAC、网络和准入，再创建控制器、注册引用
与 scale set。现场使用允许和拒绝样本核对实际 GitHub 调度、作业容器、Action、私网、节点本机服务与元数据隔离、
清理和原托管回退。

回退时先将 `PR_AGENT_ISOLATED_RUNNER` 设为 `0`，让新评审回到托管。已开始的评审在原机池结束，确认在途任务和
残留对象清空后再退役专用资源。

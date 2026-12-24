# p3 首装材料的当期只读核对

[当期核对范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/6069#issuecomment-8020475115)只涉及这次读取期间的两个具名控制源。
[核对函数](preview-current-materials.ts)只接收进程内的受限读接口，当前仅接入[隔离测试](../../tests/preview-current-materials.test.mjs)。
没有 CLI、生产读适配器、认证、发现查询、权限修补、供应、材料投影或 Registry 调用。不得用原供应程序的同版分支代替读取。

## 原生输入与独立批准

原安装端须已有可信的安装者和组依据、控制空间 UID、集群 UID 以及两份准入计划共用的客户端配置摘要。
核对函数消费既有身份结果，按原安装描述校验用户名及排序后组列表的摘要，不发起身份查询。
接口提供的身份结果、受保护目录和文件元数据、独立批准摘要、读取所属的客户端上下文均须由原端保证。
测试中的进程内替身不能证明这些条件在现场成立。

原[准入程序](preview-session-admission.ts)在安装时发起身份查询，留下的计划摘要和对象回执无法证明当前调用者身份。
当前缺少可在同一受保护上下文中复用的真实读取适配器，也未核实独立批准索引或原件是否留存。
不能用计划中的历史摘要代替当前身份，不能为通过本核对重新认证。缺任一项均在首次对象读取前停止。

原端独立持有的批准摘要固定本次只读索引的完整字节。索引只选定原件、用途及对照基准。
禁止从待查控制源或待查交付反填批准。当前实现不签发批准，不生成索引、回执或 UID。

| 索引依据 | 核对内容 |
| --- | --- |
| `schemaVersion`、`slot`、`purpose`、`pullPrefix`、`node`、`application` | 版本 1、p3、`node-pull`、原项目、两种用途各自的名称、键和路径。应用用途固定为 `application`。 |
| `descriptor`、`installerSha256`、`installerGroupsSha256`、`controlUid`、`clusterUid` | [原安装描述](PREVIEW-INPUT-INSTALLATION.md)、既有身份和组、控制空间与集群。 |
| `configuration`、`configurationUid`、`packageSha256`、`installationId` | 原 19 份配置包及其控制源 UID。按原包编码核摘要、来源提交、版本和安装标识。 |
| `delivery`、`deliverySha256`、`materialVersion` | [原供应输入](PREVIEW-DEPLOY-MATERIALS.md)的完整 inbox 原文、独立批准的原文摘要和 v1 材料版本。 |
| `prepare` | 原成功输出的 `path`、`sha256`、实际 `namespaceUid` 和独立批准的原创建 `attempt`。原输出没有运行号或安装标识。 |
| `session`、`agent` | 各自原审批 `approval` 的 `path` 和 `sha256`、原 `directory`、`planSha256`、策略与绑定的 `uids`，按[原准入流程](PREVIEW-SESSION-ECI.md)核对。 |

缺少上述独立依据、原件不全或格式不明时停止，不猜测旧格式。索引、原安装描述、配置包和原交付限原安装者 inbox。
所有原件限该用户主目录内的规范绝对路径、0700 父目录和单链接 0600 文件，不接受路径或文件身份复用。
两套原审批须逐件匹配各自的计划、策略与绑定回执。用原计划中的配置源 UID 与包绑定的组合摘要关联同一次安装。

## 首包的安装标记与两份绑定

按[本次批准的样本范围](https://github.com/AgoraIO-Extensions/agent-infra/issues/6069#issuecomment-8021707870)，
[首包](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-7995040471)在业务空间创建前已投递。
[组包程序](https://github.com/AgoraIO-Extensions/agent-infra/blob/510c6e9f731700ef4689ea7ead376f42ce6974b6/deploy/ack/preview-configuration-package.ts#L279-L319)
将原安装标记的字节编码到 `files[".secrets/p3/material/installation.json"]`。本次[核对](preview-current-materials.ts#L224-L234)要求标记恰有四个字段。
其中 `schemaVersion` 为 `1`，`environment` 为 `p3`，`namespace` 为该槽的 `agent-infra-preview-p3`，
`installationId` 来自原安装标记，须与包顶层和材料声明一致。

- [原供应 v1](https://github.com/AgoraIO-Extensions/agent-infra/issues/5810#issuecomment-7943382500) 的
  [材料绑定（`572a9a97`）](https://github.com/AgoraIO-Extensions/agent-infra/blob/572a9a97fa574260644f4823cddfff6914336da3/deploy/ack/preview-deploy-materials.ts#L124-L127)
  仅在 `deploy-materials.json` 已声明业务 `namespaceUid` 时将其写入 `data["binding.json"]`。
- [首包配置绑定（`510c6e9f`）](https://github.com/AgoraIO-Extensions/agent-infra/blob/510c6e9f731700ef4689ea7ead376f42ce6974b6/deploy/ack/preview-configuration-package.ts#L229-L240)
  仅在包顶层已有 `namespaceUid` 时将其写入 `data["configuration-binding.json"]`。本次两份绑定都没有业务 UID，也都不生成 `createdAt`。

两件 Secret 各自的 `metadata.uid`、`metadata.resourceVersion` 和 `metadata.creationTimestamp` 属于对象元数据。
[首次生成安装材料](installation-material.ts#L79-L85)可写入 `createdAt`，[按已有空间补建安装标记](preview-installation.ts#L292-L320)也可写入该字段。
这两种生成规则[不适用于本次首包](https://github.com/AgoraIO-Extensions/agent-infra/issues/6069#issuecomment-8021805690)。
[准备回执](https://github.com/AgoraIO-Extensions/agent-infra/issues/6030#issuecomment-8000357169)中的业务 UID 只与两套准入及批准值核对，
不回填首包、安装标记或 v1 绑定。即使在原配置各处补入同一业务 UID，也须在读取控制源前拒绝。

## 读取顺序和判定

1. 核独立批准、原安装描述、配置包、用途、准备和两套准入，再检查原交付的 21 个路径和逐项规范 Base64。
   原 v1 映射摘要只涵盖路径、格式、引用及适用的初始化配置。另核节点选择唯一、应用引用独立、节点字节未被混用。
2. 复核原件身份和内容后，只在同一控制空间依次读配置源、材料源、材料源、配置源。
   配置源按批准的 UID、安装标记、绑定及完整压缩包核对。材料源按自身归属标记、类型、v1 绑定、完整路径集及每项字节核对。
   两个源各自检查 UID、资源版本和删除状态，前后完整回读须一致。遇到拒绝、异常、漂移或中断即停，不重试。
3. 最后再核身份、原件和目录，全部稳定才返回 `currentConsistent: true`。只返回分项判定和固定原因，失败不保留先前的成功判定。
   不输出原件、路径、逐项摘要或内部标识。两个源的前后核对仅覆盖本次观察窗口。

原供应程序只输出成功标志。该标志无法还原逐项历史回执，缺少独立历史 UID 也不能推定材料源一直是同一件。
因此即使当期一致，仍返回 `history: "unknown"` 和 `deploymentBound: false`。
结果不证明正式认证、库存、保护已生效或现场通过，也不触发后续操作。

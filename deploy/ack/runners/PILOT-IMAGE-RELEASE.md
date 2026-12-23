# 试点专用执行镜像的产出与核对

[原发布方入口](pilot-image-release.ts)只处理试点部署容器。它在试点工作流派发之前运行，不依赖待创建的池。
现有 [CI Runner 镜像工作流](../../../.github/workflows/ci-runner-image.yml) 构建 CI 和共用部署 Runner；
[应用镜像清单](../../release/image-manifest.mjs)也不包含这个目标。不要重跑它们来制作专用镜像。
沿用[双构建比对](../../release/build-images.mjs)、[只读容器探针](../../release/custom-base-image.mjs)
及按原摘要复制、回读的方法，不借用预览的入口、仓库、身份或材料。

## 顺序与职责

1. 配置独评方先核准不可变配置及使用范围。受保护的应用提交只固定非敏感版号和整包校验值。
   按原流程取得实际 tag、应用提交及发布镜像证明。原发布方先确认配置已按[原操作](PILOT-INPUT.md)交付并核验。
2. 从将派发的最终受评 main 提交固定执行代码。原发布方在受控入口运行 check，查受保护远端、发布和[独立保管](PILOT-CUSTODY.md)。
   应用与执行代码可以是不同提交。核准的应用须在该 main 历史中，不能拿 PR 头、当前目录或最新分支替代。
3. 公开备料端只取得公开原件和锁定依赖。独立核对后把材料单向交给隔离构建端。
   客户端、容器引擎、BuildKit 和其基础镜像解析均须先从外层断网，再执行 build。构建端不持有 GitHub、
   Registry、集群或私有部署凭据。核准的镜像可能包含受限控制元数据，只允许原批准的私下分发范围。
4. 原发布端核对交接原件，再按一次发布意图向已获准的专用位置 publish。verify 通过后，
   原安装方将受保护回执接入[定向执行](PILOT-EXECUTOR.md)，然后才可按原 main、单 tag 和串行队列派发。
   结果不写回应用提交和应用发布清单。main 或应用发布变化时重新核定输入。每日核对沿原职责自动执行，不增加逐次人工审批。

[独评合成镜像](PILOT-IMAGE-REVIEW.md)使用合成选版和临时应用提交，只能作验证。正式入口拒绝该选版，
既不接收任意现成镜像或目录，也不采信本地标签、镜像配置 ID 或调用者声明的“已验证”。

## 派发前只读复核发布

配置交付已确认后，原发布方在受保护工具检出运行[发布核验](pilot-publication.ts)。
通过受保护 control 根的 publication.json 固定 original、workflowSha、sourceSha、tag、mirrorRun、
mirrorAttempt、notBefore、expires 和 directory。original 指原配置创建号，镜像同步工作流的运行号和尝试是正整数。
directory 是本次私有临时目录。仅用原发布只读客户端和当前独立批准，不要求部署作业、离线库、专用镜像或临时执行器。

```sh
/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node deploy/ack/runners/pilot-publication.ts
```

核受保护远端 main 与固定提交完全相同，解开 tag、核祖先、唯一成功 Publish 及尝试，复算同一发布结果。
另读实际 Mirror 的工作流、原生尝试和唯一成功作业。核对应发布运行和尝试、已校验归档的 mirror-receipt、
12 个 linux/amd64 子清单逐项同名同摘要且状态为 copied 或 present，目标前缀摘要须与配置独立复算值一致。
只读回执证明该次同步记录，不能代替部署时实际可拉取的验证。成功退出 0，
只输出 PILOT_PUBLICATION_VERIFIED、releaseSha256 和 mirrorSha256，后者覆盖原始 Mirror 回执字节。
失败退出 1，报 PILOT_PUBLICATION_UNCONFIRMED。不以 Publish 成功替代 Mirror，不生成镜像计划或触发部署。

镜像 check、publish、verify、派发前 ready 和派发后的执行端均重取两份来源。
排队时和实际运行时按固定派发提交及当前受保护主线祖先关系复核，不允许换用其他同步尝试或修改回执。
运行中的安装方向原生来源核对，普通 Runner 不获得控制对象的读权限。

## 公开原件和离线材料

备料端使用已批准的公开来源和受信工具。只带出固定的公开 Git 对象、锁文件、基础镜像、工具、包库和校验记录。
不可复制开发检出、共享 Docker 配置、带登录信息的 .git 或用户 HOME。备料端不执行候选源码、生命周期脚本和镜像入口。
以下命令供原备料方在已有批准内使用。先核对两个 SOURCE 值对应的公开提交、锁内容、允许的注册表和原始完整性字段。
使用空的受控目录。TOOLS 保存公开下载的原件，ASSETS 是全新目录，STORE 为本次空的专用 pnpm store。
两个提交各自的锁文件只按 SHA 从公开仓导出，不带 .npmrc、项目插件或工作区脚本。

```bash
set -euo pipefail
umask 077
mkdir "$ASSETS" "$STORE" "$WORK" "$WORK/home" "$WORK/pnpm"
(
  cd "$TOOLS"
  sha256sum -c - <<'SUMS'
29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634  kubectl
9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5  helm-v3.18.5-linux-amd64.tar.gz
34e198cb1e43237517ecedfd31f9ae26a6c0a3e5366ce58a2d05f4b21fb5f19a  pnpm.tgz
SUMS
)
cp "$TOOLS/kubectl" "$TOOLS/pnpm.tgz" "$ASSETS/"
tar -xOzf "$TOOLS/helm-v3.18.5-linux-amd64.tar.gz" linux-amd64/helm > "$ASSETS/helm"
tar -xzf "$ASSETS/pnpm.tgz" --strip-components=1 -C "$WORK/pnpm"
for SOURCE in "$WORKFLOW_SHA" "$APP_SHA"; do
  [[ $SOURCE =~ ^[0-9a-f]{40}$ ]]
  lock="$(mktemp -d "$WORK/lock.XXXXXXXX")"
  git --no-replace-objects show "$SOURCE:pnpm-lock.yaml" > "$lock/pnpm-lock.yaml"
  sha256sum "$lock/pnpm-lock.yaml"
  (cd "$lock" && env -i PATH="$PATH" HOME="$WORK/home" COREPACK_ENABLE_NETWORK=0 \
    node "$WORK/pnpm/bin/pnpm.mjs" --config.ignore-scripts=true --config.ignore-pnpmfile=true \
    --config.store-dir="$STORE" fetch)
done
tar -C "$STORE" -cf "$ASSETS/store.tar" v11
(cd "$ASSETS" && sha256sum kubectl helm pnpm.tgz store.tar)
```

- 工具来源和包校验值见[原安装器](../install-deploy-tools.sh)。kubectl 为 v1.36.6 的 Linux/amd64 二进制，
  Helm 为 v3.18.5 归档，pnpm 为 11.20.0 归档。原件核验后还要固定提取出的 Helm 二进制摘要。
- 备料系统须匹配目标 Linux/x64 和 libc。两份锁依赖都要齐全，按锁的 integrity 核实包原件。
  当前 Rolldown 1.2.2 的 GNU 与 musl 绑定各有独立完整性值，目标只加载匹配自身 libc 的绑定。
  有索引不能证明文件已齐全。原始 store 只允许已核包，不含本机登录、项目插件或构建副作用缓存。
- 原安装方独立保管两个提交、两份锁及上述摘要。移交后重算，校验值不可从刚收到的包中自取。
  基底为已核准的完整 repository@sha256 引用。分别在断网客户端和指定 builder 中预置并核对相同的
  Linux/amd64 单平台基底，不用浮动 tag，不把 OCI 索引摘要当作子清单。使用已核实可用的 Node 24、
  git、tar、OpenSSL 和本地 Docker 工具。任何一端材料不足均退回备料端，不在断网端联网补齐。
- 仅在原授权覆盖时才可预备。若没有现成可独立隔离的构建器，最小差额是原发布侧一套仅试点可用、
  能离线解析该基底并导出和导入 OCI 的构建上下文。若无现成专用目标，最小差额是原 Registry 下
  限试点的私有路径、仅原发布方可按摘要写入及核对、原执行侧可按摘要拉取。不得改共享池或给通用写权。
  两项均需另行确认后才可使用。撤回时停用该路径的发布及取用许可，隔离构建器由原管理方收回；
  未决记录和已确认版保留，不删除原业务镜像或改应用工作流。

## 受控输入

沿用 /etc/agent-infra/pilot-control 下系统管理、执行者无权替换的原件。
[计划结构](pilot-image-release.ts)由原权限方按操作号固定为 pilot-image-操作号.json。
操作号只定位，不允许提交替代路径、命令、摘要或环境覆盖。各端使用一致的规范路径和计划字节。

- purpose 为 pilot-execution-v1。writer 对应原 writer 真实登录。builderUid 和 writerUid 分别约束两端非 root 账户。
  notBefore、expires、readUntil 为 Unix 毫秒，左闭右开。readUntil 只延长原操作查证，不延长发布和使用。
- [source](pilot-image-binding.ts) 包含镜像操作 operation、已确认配置的 original、installation、
  workflowSha、sourceSha、tag、releaseSha256、mirrorRun、mirrorAttempt、mirrorSha256、version、sha256。releaseSha256 覆盖原发布程序复算的
  完整紧凑 JSON。approvalHash 和 controlSha256 分别绑定原配置批准项和控制记录，均按原字段顺序取紧凑 JSON 摘要。
- [inputs](pilot-image-source.ts) 固定基底 base、唯一专用目标 repository、明确命名的 context 和 builder、
  公开 checkout、assets、store 和原保护记录根 directory。store 必须为 assets 下的 store.tar。
  两端的 directory 各自为不可与写者备份共同回退的 0700 目录。storeSha256 及 inputs 中的 kubectlSha256、
  helmSha256、pnpmSha256、dockerSha256、skopeoSha256 是独立核验的文件 SHA-256。
- 构建端只装配控制元数据、ca.crt、只读 buildx 配置和工具。镜像客户端引用 /run/pilot-observation/token，
  不复制原发布端的客户端凭据。发布端沿用原 GitHub 只读来源和原生身份核查。原 Registry 写入和只读核对分别由
  pilot-image-publish.json、pilot-image-pull.json 定位同一获准主机的独立受限认证。权限覆盖范围和撤销能力须先核实。

## 执行与中断

仅从对应受评提交的受保护工具检出运行。以下动作在各自端单独执行，不能串成失败自动重试。
不得在开发或独评会话执行任何真实发布动作。

```bash
pilot_image_action() {
  /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin /usr/local/bin/node \
    deploy/ack/runners/pilot-image-release.ts "$1" "$OPERATION"
}
```

1. 原发布方运行 `pilot_image_action check`，核当前授权、原始选版、主线祖先和唯一发布。成功只报 PILOT_IMAGE_SOURCE_CONFIRMED。
2. 独立断网端运行 `pilot_image_action build`。只从已核 Git 对象导出源码，从已核包库离线构建两套依赖，
   实际加载目标原生绑定，再附上无远端、无旧历史的应用 Git 对象。两次无缓存构建须得到同一份
   [单平台 OCI 清单](pilot-image-oci.ts)，逐件校验配置和层。按配置 ID 在断网、非 root、只读容器执行
   [真实入口及预检依赖检查](pilot-image-check.ts)。成功只报 PILOT_IMAGE_BUILT。
3. 隔离端交回操作目录内的 delivery.oci.tar 和 built.json。原权限方独立核实构建出处、两次摘要、传递字节和原操作，
   在受保护边界提供 pilot-image-操作号.transfer.json，含 operation 和 buildSha256，后者覆盖原始紧凑 built.json。
   传递只限原操作，不将普通目录或与归档同时提供的校验文件视为独立授权。
4. 原发布方在独立 0700 操作目录接收原件，回执为 0600。只运行一次 `pilot_image_action publish`。
   先落排他意图，再用 Skopeo 按完整摘要复制。Registry 必须支持仅摘要写入、按摘要取回、保持清单字节，
   允许原执行侧取得相同的全部层。不能改用标签和其他路径。成功或丢失响应后只按原摘要回读。
5. 中断后运行 `pilot_image_action reconcile`，匹配只报 PILOT_IMAGE_CONTENT_PRESENT，不补写或批准。
   原件、归档记录、意图、版本或目标不明时停止。原操作目录必须跨恢复保留，不能用空目录重启。
   `pilot_image_action verify` 另查当前有效性并用受限读身份回读整包。只有得到 PILOT_IMAGE_AVAILABLE
   才可由原安装方独立核实并将 pilot-image-操作号.verified.json 装入其受保护目录。
6. executor.json 中 runtime.imageOperation 取原镜像操作，workerImage 取回执的完整 repository@sha256 值，
   programSha256 取实际入口文件摘要。运行前核回执与原应用、发布、版本、原操作及工作流的绑定；
   运行时仍核真实 Pod imageID 和程序。不可达、撤回、过期、替换或证据不符均拒绝。
   传递与核验沿原受控流程自动完成，无新增逐日人工审核。

成功退出 0。构建与来源拒绝退出 1 并报 PILOT_IMAGE_REJECTED，提交或对账不明退出 1 并报 PILOT_IMAGE_UNCONFIRMED。
验证只用 `node --test tests/ack-pilot-image-release.test.mjs tests/ack-pilot-executor.test.mjs`。
合成 API、构建器和 Registry 接口不能证明真实基础镜像、网络隔离、签发、拉取或上线可用。

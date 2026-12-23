# 试点专用镜像离线复核

现有 CI 的[镜像清单](../../release/image-manifest.mjs)和[构建选择](../../release/ci-image-build.mjs)
没有 [pilot-execution.Dockerfile](pilot-execution.Dockerfile)。工作流策略通过不能证明此镜像已构建。
下列步骤只在获准的断网 Linux/amd64 复核机使用，不切换 Docker context、不推送、不运行部署入口。

## 备料

- 从送审分支取得完整固定提交，使用含 .git 的干净检出。主机须有 Node 24、pnpm 11.20.0、Git、tar、OpenSSL，
  以及与该锁文件和架构匹配的离线包缓存。工作目录、HOME 和 Docker 客户端配置均应独立且无凭据。
- 使用独立的 Docker context 和支持命名构建上下文的 BuildKit builder，两者均须在外层禁止出网。
  构建参数中的网络限制只约束 RUN，不能阻止解析基础镜像。pnpm 的离线参数也不能替代网络隔离。
- PILOT_BASE 使用已审定的 Linux/amd64 单平台镜像完整引用，包含 @sha256: 和 64 位小写十六进制摘要。
  可先检查[原上游 Runner 引用](../../deploy-runner/Dockerfile)的本地镜像是否满足条件。须有
  /home/runner/externals/node24/bin/node、/usr/bin/git、/usr/bin/openssl、install 和适用的系统 CA，
  UID 1002 必须可执行。不能用浮动标签、自动下载或私有镜像替代缺件。
- CACHE 指向只含公开工具的本地绝对目录，包含名为 kubectl 的 v1.36.6 Linux/amd64 可执行文件和
  helm-v3.18.5-linux-amd64.tar.gz。工具 SHA-256 与[原安装脚本](../install-deploy-tools.sh)一致。
  [复核工具](../../../tests/support/pilot-image-review.mjs)会先校验两份原件，再提取 Helm 并生成合成 CA、
  不可路由的控制地址和无令牌客户端配置。缺件、错码或已存在的输出目录均停止。

## 生成三个命名上下文

以完整送审提交设置 REVIEW_HEAD。工具仅从该提交导出受跟踪的公开源文件。pilot-code 提供执行器、
平台 Worker 及预检依赖。pilot-app 使用独立的无远端合成 Git 仓，只有该仓写入合成选版。
pilot-tools 只含两项工具和三份合成文件。所有输入均在新建的仓外临时目录下，不使用开发工作目录作为 Docker 上下文。

```bash
set -euo pipefail
test "$(git rev-parse HEAD)" = "$REVIEW_HEAD"
test -z "$(git status --porcelain)"
[[ $PILOT_BASE =~ ^[a-z0-9][a-z0-9.:-]*(/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}$ ]]
test "$(uname -sm)" = "Linux x86_64"
test "$(pnpm --version)" = 11.20.0
export TURBO_TELEMETRY_DISABLED=1 COREPACK_ENABLE_NETWORK=0
work="$(mktemp -d)"
stage="$(cd "$work" && pwd -P)/contexts"
node tests/support/pilot-image-review.mjs prepare "$stage" "$REVIEW_HEAD"
node tests/support/pilot-image-review.mjs tools "$stage" "$CACHE"
for tree in "$stage/pilot-code" "$stage/pilot-app"; do
  pnpm -C "$tree" install --offline --frozen-lockfile --ignore-scripts \
    --filter agent-infra --filter @agent-infra/platform-worker... --filter @agent-infra/image-registry...
  pnpm -C "$tree" --filter @agent-infra/model-catalog... --filter @agent-infra/image-registry... \
    --filter @agent-infra/agent-runtime... --filter @agent-infra/platform-core... run build
done
```

## 本地构建与只读复验

用已指定的 REVIEW_CONTEXT 和 REVIEW_BUILDER。两个上下文准备命令应各输出 PILOT_REVIEW_CONTEXT_READY。
容器验证只加载模块、解析本地 Git blob、核对工具、文件、用户和两库迁移元数据。没有令牌或集群连接。

```bash
image="pilot-review:$REVIEW_HEAD"
docker --context "$REVIEW_CONTEXT" buildx build --builder "$REVIEW_BUILDER" \
  --platform linux/amd64 --network=none --pull=false --no-cache --load --tag "$image" \
  --build-arg "PILOT_BASE=$PILOT_BASE" \
  --build-context "pilot-tools=$stage/pilot-tools" \
  --build-context "pilot-code=$stage/pilot-code" \
  --build-context "pilot-app=$stage/pilot-app" \
  --file "$stage/pilot-code/deploy/ack/runners/pilot-execution.Dockerfile" "$stage/empty"
docker --context "$REVIEW_CONTEXT" run --rm --pull=never --network=none --read-only \
  --cap-drop=ALL --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --entrypoint /home/runner/externals/node24/bin/node "$image" deploy/ack/runners/pilot-image-check.ts
```

[镜像检查](pilot-image-check.ts) 在构建末尾及上面的只读容器中均须退出 0 并输出 PILOT_IMAGE_CHECKED。
缺少执行器自己的 apps/platform-worker 时，实际预检模块无法导入。可在已装依赖的检出中运行
`node --test tests/ack-pilot-image.test.mjs` 复核缺件及补齐对照，该测试不调用 Docker。
只有本地镜像构建和容器复验均成功才可记录合成镜像验证完成。不得发布、部署或登记这个合成镜像。

[正式镜像](PILOT-IMAGE-RELEASE.md)仍须由原安装方独立固定执行器及实际应用的不同提交、受保护选版、真实工具和控制引用，
核对构建上下文无凭据、无私有部署文件或开发缓存，另核[进程隔离、权限和核销](PILOT-EXECUTOR.md)。

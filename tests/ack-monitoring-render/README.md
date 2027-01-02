# Runner 与监控 chart 离线渲染对照

测试用 Node.js 24 和 Helm 3.18.5，对部署仓库提交 `18d6a425eff9fb14055ff01e9e0686e981db3707` 的原模板和本仓库模板
使用同组的合成 values、release 与 namespace。测试在临时目录使用独立 Helm 配置和不存在的 kubeconfig，逐字节核对非空清单并打印匹配的
SHA-256。

## 准备原模板

将 `helm_repository` 设为部署仓库的本地 Git 克隆路径，用 Bash 取出固定版通用模板和两份上游依赖包。
只将通用默认值写入临时目录。集群 values、安装入口与 Secret 均不作为测试输入。

```bash
set -euo pipefail
source_sha=18d6a425eff9fb14055ff01e9e0686e981db3707
legacy_charts=$(mktemp -d)
for name in ack-resource-metrics grafana resource-exporters; do
  chart_path="agent-infra/observability/$name"
  git -C "$helm_repository" ls-tree -r --name-only "$source_sha" -- "$chart_path" |
    awk '/\/Chart\.(yaml|lock)$/ || /\/values\.schema\.json$/ || /\/templates\// || /\/charts\//' |
    while IFS= read -r path; do
      output="$legacy_charts/${path#agent-infra/observability/}"
      mkdir -p "$(dirname "$output")"
      git -C "$helm_repository" show "${source_sha}:$path" > "$output"
    done
done
git -C "$helm_repository" show "${source_sha}:agent-infra/observability/resource-exporters/values.yaml" |
  awk '!/^[[:space:]]*(registry|sha|digest|namespace|namespaces):/' \
    > "$legacy_charts/resource-exporters/values.yaml"
cat > "$legacy_charts/ack-resource-metrics/values.yaml" <<'YAML'
historyRetentionHours: 2
historyRetentionSizeGB: 1
selfHostedExportersNamespace: ""
platformClientIssuer: ""
includeAcceptanceFixture: false
YAML
cat > "$legacy_charts/grafana/values.yaml" <<'YAML'
queryObserver:
  configJson: ""
  image: ""
  databaseSecret: ""
YAML
```

## 执行对照

将 `arc_archive` 设为[固定版 ARC 上游包](../../deploy/ack/runners/README.md#渲染对照)的绝对路径。
两项输入独立，缺旧模板不能用本次候选冒充原版。只核 ARC 时，使用[安装步骤的独立测试](../../deploy/ack/runners/ARC-INSTALLATION.md)。

```sh
ARC_SCALE_SET_CHART="$arc_archive" LEGACY_MONITORING_CHARTS="$legacy_charts" \
  node --test --test-reporter=tap tests/ack-monitoring-render/render.test.mjs
```

对照覆盖 3 类 runner、CI 的单对象预检、2 种监控采集、Grafana 查询观测开关和两份 exporter 依赖。
安装者使用真实环境输入另行执行集群 diff。

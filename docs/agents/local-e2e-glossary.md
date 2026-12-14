# Local E2E 术语

## `sourceRevision`

同步后的当前 worktree `HEAD` 的 commit SHA。Harness 同步当前分支配置的 upstream。
本地与 upstream 同步时沿用当前提交，本地领先时保留本地提交，落后时快进到 upstream，
双方分叉时中止运行。[同步与来源固定规则](../../deploy/local/E2E-HARNESS.md)

## `imageBundle`

一次 sourceRevision 对应的镜像集合和不可变 OCI Digest。tag 只帮助发现候选，部署记录和
准入使用 Digest。

## `HarnessRun`

由固定 Compose project、kind cluster、namespace 和 Helm release 组成的一次本地运行。资源
必须带 ownership，清理只作用于当前 HarnessRun。

## `E2E gate`

分层门禁：source/build、deploy/readiness、browser/business 和 conversation。前一层通过不
能替代后一层；测试 fixture 只属于测试层，不构成真实部署或模型验收。

## `deployment adapter`

部署拥有的 `configuration.mjs`。它把 env/Secret 文件和真实目录、Registry、ModelCatalog、
Kubernetes、签名等 factory 组装成 API/Worker 的固定导出契约，不承载产品业务规则。

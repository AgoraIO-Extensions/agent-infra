# Runner 预览部署安装

[installPreviewDeploy](install-preview-deploy.ts) 供已核实安装身份和集群端点的调用端使用。调用端提供
p1 的部署声明、集群 UID、独立批准的 App main 完整提交与该工作树的 `deploy/ack/chart`。
安装步骤先检查材料、图表目录的工作树状态及集群 UID，再按原顺序用同一 field manager 应用两组准入对象。

安装身份通过服务端 dry-run 观察命名空间范围、命名空间创建者、NodePort 与验收回执四个拒绝。每个拒绝须由
对应策略和绑定报告，且探针对象和消息精确匹配。ClusterIP 探针必须成功。准入传播最多观察 30 轮，每轮间隔一秒。
五项均通过后重新确认 App chart，调用原 p1 平台安装步骤一次，再依次应用原两份 ClusterRole 和原 ClusterRoleBinding。

写入失败或结果未知时立即停止。先前成功的步骤可能保留，由原安装者核对后决定如何继续。
正式入口接线和集群取证由后续阶段负责。

```sh
node --test tests/ack-runner-preview-deploy.test.mjs
```

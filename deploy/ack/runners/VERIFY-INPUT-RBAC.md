# Runner 输入权限校验

[verifyInputRbac](verify-input-rbac.ts) 使用已核实的专用生产执行器身份验证自身权限。
入口先核对身份，再按原顺序用 Kubernetes 自身权限审查确认输入 Secret 的允许项和拒绝项。
命令行沿用 `AGENT_INFRA_KUBECONFIG` 以及以下可选参数。

- `--workload-read` 检查具名工作负载、Service、PVC 和相关只读范围。
- `--helm-history` 检查专用命名空间的 Helm 历史权限和跨命名空间拒绝。
- `--release-workloads` 复用生产工作负载策略的种类和名称，检查 Helm 工作负载及 Hook。
- `--release-secrets <文件>` 使用受保护的安装回执校验具名发布 Secret 及只读 Registry Secret。
- `--release-caches <文件>` 使用受保护的安装回执校验有限的缓存名称及具名集群读取权限。

校验只提交自身权限审查，不读取或修改被审查的资源。结果与请求不一致、评估失败或规则不完整时立即停止。
入口只输出已通过的范围和固定错误代码。真实身份与现场验证由原执行器责任方完成。

```sh
node --test tests/ack-runner-verify-input-rbac.test.mjs
```

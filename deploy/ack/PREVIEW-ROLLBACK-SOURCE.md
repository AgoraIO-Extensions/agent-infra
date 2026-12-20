# p1 回滚执行器来源核对

`deployRollback` 在集群读取、确认提示和 p1 状态标记前验证执行器。调用方传入受保护派单的
GitHub 环境和已绑定的 Chart。环境必须来自本仓库的受保护 main，并包含完整派单提交。回滚仍使用既有槽位和队列。

完整 checkout 要求 Git HEAD 等于派单提交且工作区干净。受保护预览执行器使用的无 HEAD 归档沿用原工作流生成的
`RUNNER_TEMP/executor-commit.json`。回执须匹配同一派单提交、存在的 Git tree 和干净的归档 index。
已有 HEAD 不匹配时直接拒绝。没有有效的归档回执时拒绝无 HEAD 工作区。

两种形态均从绑定的 Git 对象核对 Chart 和实际消费的 App 文件。Chart 须含原有的文件集合，
回滚标记、发布核对及 p1 网络门禁使用原位普通文件。网络门禁的证据解析、Agent 准入及凭据检查依赖
也核对实际字节。Git index 隐藏的内容差异会拒绝。Chart 别名仅在解析为同一
受保护 Chart 时可用，后续命令仍使用固定路径。Chart 外不被执行器消费的忽略文件无需移除。

合成验证保留部署提交 `a4f91081` 的 17 组旧来源检查，以及既有 Bash 回滚及顺序对照。新版额外拒绝
被 index 隐藏的 Chart 修改、跟踪链接、Chart 内附加文件、归档回执和 index 漂移。只读回滚检查继续无标记，
正式回滚仍沿用原确认、changing 和同版本 reconcile。

# 验收安装目标复核

受保护调用方选定部署根、环境和绝对 kubeconfig 路径后，在准备登录或发出任何验收请求前调用
`verifyAcceptanceTarget`。它只接受 p1–p5 或 prod，从所选环境定义读取工作负载、release 和集群标识。
p1 兼容没有显式 `environment` 的旧环境定义。生产 Task 命令仍只接收 prod，并沿用其原历史位置覆盖参数。

检查按原顺序读取 kube-system UID、分址生产 release 的已部署 revision、当前命名空间 UID、
环境和安装标记。同址直接读取当前命名空间。两个 Kubernetes 调用和可选的 Helm 查询都使用同一 kubeconfig。
匹配的输出也要求命令成功退出，任何失败都使用固定错误码。失败前不会创建 Task 回执或请求业务服务，
Task 命令保留原退出状态和回执格式。正式交互式入口在共享命令组装时接入这个检查。

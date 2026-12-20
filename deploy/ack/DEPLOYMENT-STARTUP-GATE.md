# 手工检查部署启动

部署负责人可用固定 App checkout 的 chart 检查 API 或 Worker 的启动，输入使用已审核的候选配置。
准备 Node.js 24、锁定的 App 依赖、Helm 和本机 Docker。镜像须已在本机按 digest 准备好。
命令从部署 checkout 中所选环境的 lane 读取 release、工作负载及 Helm 历史位置。传入部署使用的
Kubernetes 版本和已生成的 values 文件，重复 `--values` 按实际渲染顺序给出。例如依次提供
环境覆盖、通用 chart 覆盖和候选输入。预览专用的覆盖文件同样按部署顺序提供。

```bash
node deploy/ack/deployment-startup-cli.ts \
  --deployment-root "$DEPLOYMENT_ROOT" --env "$DEPLOY_ENVIRONMENT" \
  --head "$APP_COMMIT" --kube-version "$KUBE_VERSION" --component worker \
  --values "$ENVIRONMENT_VALUES" --values "$GENERIC_CHART_VALUES" \
  --values "$CANDIDATE_VALUES" --objects "$EXTERNAL_OBJECTS" --out "$STARTUP_RECEIPT"
```

API 使用 `--component api`。镜像来自渲染的 Deployment，`--image` 可额外核对预期 digest 引用。
App checkout 须干净并与 `--head` 匹配，渲染前后核对 chart 内容。values、可选的外部对象 JSON
及合成 probe 文件须由当前用户持有，权限为 `0600` 或更严格的只读权限。外部对象 JSON 是实际需要的
Secret 或 ConfigMap 对象数组。工作负载只取自本次渲染。命令通过渲染或显式输入查找配置对象，缺项或同名权威冲突时停止。
回执路径须在两个 checkout 之外，且尚未存在。

程序按渲染的环境变量及 volumeMount 建立本地投影，保留只读目录和单文件 subPath 的区别。
API chart 的可写 `/tmp` 使用容器已有的 tmpfs。根文件系统只读，容器断网，且 Docker 不拉取镜像。
只把数据库 URL 换成容器回环地址的端口 1。
通过条件是镜像原部署工厂完成配置，随后原入口收到该地址的 `ECONNREFUSED` 并退出为 67。
配置错误、先于配置完成的数据库错误、意外退出或超时均失败。回执记录 App 提交、覆盖文件和
渲染摘要、镜像 digest 及受控阶段。Worker 批准以计数输出。环境值、配置、原始进程日志和对象内容
留在此次受控运行中。

临时目录权限为 `0700`，投影、合成文件、见证脚本和 env-file 权限为 `0600`。
Docker 参数引用 env-file 路径，拒绝无法无损表示的换行、回车和 NUL。此次容器和临时文件退出后清理。
镜像的原用户须能读取私有投影。成功仅证明该输入下的配置阶段和隔离的数据库拒绝，现场验收另行取证。

## 离线回归与镜像用例

合成用例加载 App chart 渲染的真实 Worker 配置，核对嵌套批准、源模块相对导入及接收器判定。
启动结果和 Docker 命令边界使用替身核验。真实镜像用例继续仅在 `EXECUTOR_MOUNT_IMAGE_TEST=1`
时运行，并须用 `EXECUTOR_MOUNT_WORKER_IMAGE` 指定原先固定、已在本机准备好的 Worker digest。
镜像组覆盖启动开关关闭、开启、缺少 base 挂载三种情况。缺失反例通过
`--omit-base` 只去掉 `/app/dist/executor-base-configuration.mjs` 对应的 subPath。
`--fixtures` 可为合成用例提供只读 `/probe` 文件 JSON。

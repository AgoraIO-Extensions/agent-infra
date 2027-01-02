# 模板预检只读核验

受保护执行器使用 `template-preflight-verify.ts` 的 `--verify-capacity-mount` 或 `--verify-live`。
命令行用 `--deployment-root` 传已选部署根，调用者也可直接向命令函数传入已核定部署根。
指定 `--env`。生产挂载核验要求绝对 `--rendered`，运行核验的普通回读也需要它。

挂载核验复用预检的取源、计划、证据读取和采纳账本。未选 SDK 时不读容量归档或运行目标。
SDK 核验使用已验证派单树的挂载模块。有本次实测证明时，核对账本已采用的同运行尝试及容量证据。
直接身份 Apply 复用已有效的证据时无需启动新实测。挂载模式读取
`AGENT_INFRA_PREFLIGHT_ARCHIVE_FILE` 并对照归档原字节。运行模式使用已选本地证据。

运行核验复用共同的命名空间、安装和 App 来源检查。挂载通过后才核对当前容量，留存缺项只报告。
生产普通回读要求绝对 `--ordinary-readback-input` 和已选的
`AGENT_INFRA_ORDINARY_READBACK_VERIFY_ENTRY`。专用服务账号缺少普通回读输入时退出。
其余允许的直接验证使用同一 kubeconfig 检查 Ready Worker 的实际容量。预览环境从所选清单读出 Web Ingress 类作对照。

当前仍复用所选部署仓库的 `deployment-release.mjs`、`image-registry.mjs`、`template-placement.mjs`
及 SDK 计划所需的 `standard-template-registry-gate.mjs` 读取入口。在[原生产执行器](production-deploy.ts)中按实际命令和发布版本核对调用路径。

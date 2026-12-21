# Runner 生产授权安装接线

每次运行 `install.ts` 时选择一种生产安装动作。入口在首次读取 kubeconfig 和核验集群 UID、安装身份前后，复核同一配置和部署声明，再调用
[installProductionFromDeployment](production-installation.ts)。调用端传入已选部署根、同一端点的 kubeconfig、
已核验 UID 和所选发布的环境。传入的受保护客户端提供 kubectl、按本次选择绑定 Helm 的方法、取消信号以及目标和部署数据复核。
安装器在原调用端复核之外，按[生产渲染器](../production-render-values.ts)的选取规则固定本次清单所指的材料、安装材料、
角色与操作配置、目录源，以及需要的发布覆盖和镜像绑定。历史镜像绑定只在同一发布选择允许时使用。
材料可使用原有目录范围内的别名，复核同时覆及别名和实际文件。只保留用于比对的身份和摘要。

`AGENT_INFRA_CHART_DIR`、`AGENT_INFRA_PRODUCTION_EXECUTOR_SHA` 核对工具检出。可选的
`AGENT_INFRA_EVALUATION_RENDERER_MODULE` 必须指向该检出的原模块。
`AGENT_INFRA_SOURCE_WORKTREE`、`AGENT_INFRA_RELEASE_FILE` 核对所选业务 App 和私有发布文件。
三个动作都用原受保护加载器在本次私有工作目录准备渲染器。目录随动作结束或失败清理。

```sh
KUBECTL_KUBERC=false node deploy/ack/runners/install.ts "$production_action" --deployment-root "$deployment_root"
```

`AGENT_INFRA_KUBECONFIG` 指向本次使用的私有 kubeconfig。`production_action` 取下列一个命令。

- `production-caches` 将本次所选历史位置交给 Helm 适配器。沿用 lane 的同址默认、分址声明和获准的明确覆盖。
  留存历史和获准工作负载候选共同决定 ImageCache 授权。
- `production-workloads` 使用同一候选和历史接管契约。普通历史取证与服务端干跑使用原生工具与调用端核验的同一
  kubeconfig。运行进程固定 `PATH`，使用 `KUBECTL_KUBERC=false`，移除会改变客户端目标的环境覆盖。
  旧入口选择的 Helm 历史位置须与 lane 的同次选择一致。本步骤沿用原有 Helm 路径与权限。
- `production-secrets` 使用专用 Helm 历史和已批准的 `.secrets/prod/secrets.json`。唯一注册表读取例外取自
  lane 的 `standardTemplateRegistry.credentialsSecretRef.name`。Helm 适配器收到获准的部署根，以及重新核验后返回本次
  私有暂存 Chart 的回调。安装器根据已加载的渲染器确定回调返回的来源。

安装器在绑定前后及调用 Helm 前后复核安装目标、批准的部署数据和渲染器来源。受保护适配器沿用原工作目录、标准输入、
驱动、超时与取消边界。目标、部署输入或来源发生变化时停止继续安装。原步骤保留具体拒绝证明，以及按具名绑定、UID、resourceVersion
和本次授权标记进行的核查与撤权。来源漂移后，只有目标仍核验成功的本次绑定收尾可继续。未知写入不会重放。
来源在具名确认回包期间变化时，仍保留该响应供原步骤核对本次绑定。发布 Secret 在授权对象的最终回读期间继续核对工具依赖，
发现变化时由原步骤按原条件撤权。
创建成功返回的 UID 与 resourceVersion 一经确认，后续具名回读须同时复核本次标记和这两个字段。发现任一变化时停止撤权。
成功回执中的授权标识缺失或无效时，停止撤权。
仅创建结果未知时，首次匹配本次授权标记的具名回读可确定这两个字段。
原始响应和安装材料留在调用内。CLI 失败时输出固定错误码。现场安装和验证遵循原发布分工。

```sh
node --test --test-reporter=tap \
  tests/ack-runner-production-{entry,installation,installation-inputs}.test.mjs
```

本地专项使用合成输入、真实 Helm 模板与受限命令替身。

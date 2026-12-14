# Orca 工作区

在本机 Orca 主会话实际推进 `/deliver #N`，并按第 3 步回读 GitHub 认领和本地负责关系后，更新当前工作区。
只列计划时止于 [第 2 步](SKILL.md#2-计算-frontier)。远端、无法确认工作区、未认领和非 Orca 会话继续用主交付流程。

## 更新与回读

从主会话所在的仓库运行脚本。入口始终用 `/deliver #N` 的编号，`items` 填本轮已完成认领回读的 Issue，
以及到这一步已从 GitHub 核对主 Issue 引用的交付 PR。单个 Issue 的 PR 也用 `items`，同一个 Issue 有多个交付 PR 时逐个列出。

```bash
node scripts/dev-agents/deliver-orca.mjs <<'JSON'
{"entry": 123, "phase": "implementing", "items": [{"issue": 124, "pr": 125}]}
JSON
```

在认领完成、PR 回读、阶段变化或结束本轮前同步一次，按入口或本轮进展填写 `phase`。

| 值 | 时机 |
| --- | --- |
| `implementing` | 准备派出或已派出 implementer |
| `reviewing` | 正推进独立评审 |
| `waiting` | 主流程已记录所等条件，本轮交回或结束。卡片只显示「等待」 |
| `closed` | 从 GitHub 回读入口确已关闭。脚本重新核对入口的认领链与关闭状态，按 `acceptance:pending` 显示是否仍待现场验收 |

地图子项结束后继续按入口当前批次的进展更新。入口地图关闭前使用前三种状态。关闭时可以省略已关联的子项，脚本保留既有引用。

脚本使用 Orca 的当前工作区解析结果，核对本地执行主机、项目、路径和工作区身份。它用原生引用追加并回读 Issue 和 PR，
卡片短评只写空白或本入口已有的交付短评。遇到用户留言或其他交付短评时返回 `references-only`，保留原短评与看板列。
`synced` 表示引用和卡片已回读。CLI 超时、不可用、返回异常或回读不符时继续交付，等下一次正常检查点再同步。
工作区显示和 Task 结果仅供查看，接手、合并、发布和现场 AC 签收仍按仓库门禁执行。工作树、角色派单和通知走主流程。

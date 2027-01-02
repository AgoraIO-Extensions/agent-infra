# 普通模板预检的整批采用

普通实测全部结算后，由持有现有部署执行租约的调用方把所选 App、受保护渲染、已核对安装、
私有运行证据目录和本批准备及成功结果传给 `adoptCurrentTemplatePreflight`。
[旧生产批次](PRODUCTION-TEMPLATE-PREFLIGHT.md)按四款采用。此处的单 Codex 例外只适用于渲染确认的 ACS 路径。
每个结果须来自同一批准备的任务和一次已成功的执行，凭据引用也须与准备时一致。

运行证据目录保留原 `template-validations.json` 与 `template-validation.json`。证据完整落盘后才独占发布，
已有的同字节文件可供同批重试使用。
所选 App 验证整批并按安装重新打开候选和预检回执。采用记录引用原字节摘要，
全部记录共享一个采用时刻。任何模板拒绝或有效期不足都会停止整批。

容量仍由既有存储接口处理。模块先备妥整批验证记录和原字节，容量接受并回交同一批
`currentEvidence` 后才发布验证记录。回交和发布前分别核对原始字节。
原字节保存在 `evidence/template-validation/<模板>/candidate.json` 和 `preflight.json`；
采用记录保存在 `config/api/template-validation-<模板>.json`。
按来源保存时这两类文件都在 `release-config/<提交>` 下，采用记录直接位于该目录的 `api`。

归档使用 0600 并保留原路径格式。写入异常时恢复可核对的既有文件，回滚未完成时保留恢复副本
并报固定失败。归档全部提交后若暂存清理失败，成功结果会携带固定的 `cleanupWarnings`。
重试使用已核对的同批原始结果即可。回执与错误禁止输出路径和原始内容。
[运行编排](template-preflight-current-run.ts)负责调用与清理，归档完成不证明现场已部署。

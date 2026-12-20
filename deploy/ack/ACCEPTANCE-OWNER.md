# 验收 Owner 登录

`createAcceptanceOwner` 接收调用方核定的 HTTPS origin、部署绑定的 Owner ID 和登录模式。
兼容模式只调用既有登录与 Session 查询，使用返回的会话 Cookie 并逐字核对 Session 的用户 ID。
Cookie 保留在进程内供既有调用使用，Owner 对象的普通序列化只包含角色名称和用户 ID。
等待中的写请求结果未知时，同一适配器终止登录流程。

OIDC 模式复用已核验的员工登录与同源浏览器传输。调用方提供原生或托管启动器、已解析地址和回收清单。
选中员工登录失败或取消时立即停止。浏览器与托管桌面继续由既有生命周期回收。

下游根据已核实的 Owner 和选定模式使用请求与事件连接接口。OIDC 请求保留已核验浏览器上下文，
兼容登录的 Owner 只可使用普通 HTTPS 请求。既定回收使用 `releaseRequest`。运行回执中的真人 Owner
与主体证明仍由既有验收编排生成，正式入口按原分工接线。

## 显式兼容 Owner 绑定

受保护的调用方把已选 Owner 账号和原绑定连同 `bindIdentities`、`stopAgents` 传给同一个
`createAcceptanceOwner`。兼容模式仅在明确启用绑定且未选停止时允许缺少原绑定或更换原身份。
该分支直接使用所选 HTTPS origin 的本机传输，调用一次登录和一次 Session 回读。Session 返回原 Owner 时，
沿用已有运行通道和这次登录。

同源 Session 确认了待绑定的身份时，`loginOwner` 返回 `compatibility-binding` 和不携带身份字段的原对象。
后续写入方在同一个适配器上调用 `consumeCompatibilityBinding(binding, { origin, cancellation })`，
立即取出本次核验的 ID。该操作只接受本次未取消的原对象且只能成功一次。绑定结果不开放请求、事件或回收通道，
不能作为真人登录或验收签收的依据。文件更新和更新后终止验收由受保护入口装配。

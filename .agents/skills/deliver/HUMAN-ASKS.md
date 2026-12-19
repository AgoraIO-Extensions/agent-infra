# 人工事项

需要等人、收到答复或收到到期通知时执行对应步骤。适用原因见 AGENTS.md「何时停下来问人」，
请求写法和到期规则见 [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)。

## 登记

1. 先核对四种可等人的原因。外部方的依赖先登记为用户决定（`--who user --reason scope`），请求写“是否保留对 <外部方> 的依赖”。
   用户保留后再登记外部方事项。
2. `--action` 写用户能执行的一句请求，80 字以内，以业务语言为主。编号、链接等细节写在 Issue 评论里。
   其余选项写推荐答案、不做会怎样、考虑过的绕过方式及为何自行绕不过，以及是否可回退。
3. 满足 ADR-0064 到期按推荐执行的三个条件时写明答复期限，可回退时默认 24 小时。缺任一条件用 `--deadline none`，
   包括不可回退的决定、身份动作和不可逆操作。

```bash
node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> \
  --who user --action "<用户要做的一件事>" --reason irreversible|identity|scope \
  --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" \
  --reversible yes|no [--deadline <带时区的 ISO 时间>|none]
node scripts/dev-agents/state.mjs blocker open human-<n> --agent main --issue <n> \
  --who "<外部方>" --action "<外部方要交付或回复什么>" --reason external \
  --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" \
  --reversible yes|no [--deadline <带时区的 ISO 时间>|none]
```

巡检按下方规则推送。已有明确的复查安排时传一次 `--check-at <带时区的 ISO 时间>`。重报同一事项时沿用原来的答复期限和复查安排，显式提供新时间时更新相应安排。
登记因缺项或理由不符被拒时，由主会话补正或继续处理。已关闭 Issue 上的现场 AC 由 Daily 汇总人工步骤。

## 答复

用户可以在任意会话答复。收到答复的会话执行 `node scripts/dev-agents/state.mjs answer human-<n> "<答复原文>" --from user`。
命令将事项标为 resolved，并向在等它的 Issue 负责会话送达答复原文。负责会话当轮把答复写进 Issue 正文的「已定 / 不做」一节。

## 到期与复查

- 用户本人的事项有答复期限时，巡检到期叫回负责会话（“已到答复期限，按推荐执行”），推送中说明已按推荐执行和如何否决。
  负责会话按推荐继续，用下面的命令记下结果，当轮写进 Issue 的「已定 / 不做」一节并标明可否决。收到否决后回退。

  ```bash
  node scripts/dev-agents/state.mjs answer human-<n> "按推荐默认执行：<推荐答案>" --from <本会话 ID>
  ```

- 用户本人的事项没有答复期限时继续等答复，登记 24 小时后再提醒用户一次。
- 外部方事项继续等外部方的回复或交付，按 [ADR-0064](../../../docs/adr/0064-human-asks-are-written-for-the-user.md)
  的间隔提醒。答复期限到后仍按这个间隔处理。
- 到显式复查时间时只叫回负责会话核对一次。复查确认事项已解决且尚未通过 `answer` 解除时，执行
  `node scripts/dev-agents/state.mjs blocker update human-<n> resolved --conclusion "<结果>"`。

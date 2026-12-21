# 听取和回帖

通过「评审中心 · Review Desk」插件操作。正式中心是 https://review-desk.example.invalid 。若工具缺失，按 Sites 技能的 Site MCP server 说明核对已发布站点与其插件连接。避免新建重复插件。当前插件 ID 为 `REVIEW_DESK_PLUGIN_ID`。

## 读取

- `list_projects()` 返回项目标识、标题和网址。`list_open_reviews({project})` 返回所有未关闭讨论。指定讨论时从 URL 查询参数 `review` 取编号，也可以查看已关闭讨论。
- `get_review_thread({project,thread})` 返回 `anchor`、按时间排列的 `messages`、状态及关闭记录。阅读完整历史，旧回复不豁免本轮复查。`last` 在正式评审时取最新消息的 `id`，不能用讨论编号代替。原文已修改时按区块、版本和引用核对，无可靠匹配就保留原话并说明歧义。
- 对每条有音频的留言，调用 `listen_to_comment({project,message,part:1})`，`message` 取消息 ID。对每个音频内容块调用 `audio(block)`，同时读取文字元数据。按 `totalParts` 顺序取完，`part` 从 1 开始，每段最多 25 秒。每段单独输出，核对 `startSeconds`、`endSeconds` 和 `hasMore`。同一个工具结果不要混入大段文本。禁止向聊天打印音频编码。
- `[omitted … audio items …]` 表示没有听到这段音频。旧录音若 `hasCopy=false` 且原格式无法直接听，按[本地解码](#本地解码)转换成 WAV 再听。严禁用上下文猜写转录、搜缓存找 ASR 或擅自换用转写服务。局部听不清的词标记时间和「听不清」。整段缺失时保留 Open，明确说明缺失的录音和时间段，不按臆测执行。最终汇报披露解码方式、未听清部分、结论更正与影响结论的反例。
- `message.reaction` 为用户对该条回复的评价。被点踩的答复下次优先复查，明确说明检查结果。不得把点赞当作关闭授权或凭点踩猜测具体意见。

## 回复

- 正式评审用 `reply_to_comment({project,thread,last,text,transcript,round})`。同轮使用同一稳定的 `round`，重试沿用，下一轮换新编号。`text` 逐项给出答案、修订位置和本轮核验结果。未解决的部分要说明原因或提出追问。对尚未转写的录音填写忠实的 `transcript`，多个录音按时间分开。已有即时答复时仍须核对更早的留言，勿漏掉未转写的语音。
- 即时请求仅由已核验归属的原生侧聊用 `reply_to_comment({project,thread,last,text,transcript,instant:true})`。此时 `last` 取本次任务的用户消息 ID，核对它与 `instant.message`、来源会话匹配且讨论仍开放。只答这一条，附相应语音转写。新追问会排队，不覆盖当前任务。已被回复或已关闭的请求停止，不改投给别的会话。
- 回读原讨论，按回执消息 ID、回复内容和本轮标识核验。写入超时、冲突或结果不明时先读回，已成功则跳过，有更新就重评，禁止盲重试。正式评审结束时检查每条未关闭讨论本轮都有回复，不能用列表是否为空来判断完成。

## 关闭与重开

- 只有 `open` 和 `closed` 两个讨论状态。用户可以在网页上直接关闭和重开。普通回复和即时答复均保持 `open`。
- `close_thread({project,thread,last,authorization,reason})` 仅用于用户明确委托、已回复且确实处理完的讨论。`authorization` 引用当前对话中适用的授权原话，`reason` 写明关闭依据。按用户限定的项目、问题类别、期限和例外逐一判断。服务端检查状态、最新消息和非空授权记录，授权原话的真实性和适用范围由调用者核对。例子中“这轮只把已修正的错别字关掉”不涵盖定义争议或实验设计。用户仅要求改稿或回复时不得推断关闭许可。
- 用户明确要求时用 `reopen_thread({project,thread,last})` 重新开启讨论。关闭和重开也要回读状态。

## 本地解码

仅在原音没有可听副本时使用 [legacy_audio.py](../scripts/legacy_audio.py)。该脚本只解码，不识别语音。使用同一次 MCP 取回的音频块，在内存中执行，避免下载到文件。在 `functions.exec` 中把原音块作为 `block` 使用。解码失败或输出缺失时停止，不打印原始返回内容。

```js
const p = await tools.exec_command({
  cmd: 'stty -echo && python3 ~/.agents/skills/reviewable-sites/scripts/legacy_audio.py',
  tty: true, yield_time_ms: 1000
})
if (!p.session_id || !p.output.includes('READY')) throw Error('本地解码器不可用')
const send = chars => tools.write_stdin({
  session_id: p.session_id, chars, yield_time_ms: 1500, max_output_tokens: 1050000
})
const count = Number((await send(block.data.match(/.{1,768}/g).join('\n')+'\nEND\n')).output.trim())
if (!Number.isInteger(count) || count < 1 || count > 25) throw Error('未能读取完整音频')
for (let i=0; i<count; i++) {
  const data = (await send('NEXT\n')).output.trim()
  if (!/^UklG[A-Za-z0-9+/=]+$/.test(data)) throw Error('音频分段不完整')
  audio({type:'audio',mimeType:'audio/wav',data})
  if (i+1<count) await yield_control()
}
```

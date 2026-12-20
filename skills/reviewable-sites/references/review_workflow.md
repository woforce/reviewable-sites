# 听取和回帖

通过「评审中心 · Review Desk」插件操作。正式中心是 https://review-desk.example.invalid 。若工具缺失，按 Sites 技能的 Site MCP server 说明核对已发布站点与其插件连接。避免新建重复插件。当前插件 ID 为 `REVIEW_DESK_PLUGIN_ID`。

## 读取

- `list_projects()` 返回项目标识、标题和网址。`list_open_reviews({project})` 返回所有未关闭讨论。指定讨论时从 URL 查询参数 `review` 取编号，也可以查看已关闭讨论。
- `get_review_thread({project,thread})` 返回 `anchor`、按时间排列的 `messages`、状态及关闭记录。阅读完整历史，旧回复不豁免本轮复查。`last` 始终取最新消息的 `id`，不能用讨论编号代替。原文已修改时按区块、版本和引用核对，无可靠匹配就保留原话并说明歧义。
- 对每条有音频的留言，调用 `listen_to_comment({project,message})`，其中 `message` 是消息 ID。工具返回原音频内容块。在 functions.exec 环境里对每个 `type === "audio"` 的内容块调用 `audio(block)`，只把这些内容作为音频送给模型。不要把音频编码打印成文字，不走浏览器外放录音，不把声音交给第三方转写服务。
- 每条原音优先读取一次，确认听到结尾。若有实际截断，先核对返回的格式和大小。确需分段时在同一次内存读取中解码，按需重听不清楚的部分。听不清的词标记时间位置和「听不清」，不要编造转写或把摘要充作原文。音频未取到时保留讨论并报告具体阻碍。

## 回复

- 正式评审用 `reply_to_comment({project,thread,last,text,transcript,round})`。同轮使用同一稳定的 `round`，重试沿用，下一轮换新编号。`text` 逐项给出答案、修订位置和本轮核验结果。未解决的部分要说明原因或提出追问。对尚未转写的录音填写忠实的 `transcript`，多个录音按时间分开。已有即时答复时仍须核对更早的留言，勿漏掉未转写的语音。
- 即时请求仅由已核验归属的原生侧聊用 `reply_to_comment({project,thread,last,text,transcript,instant:true})`。核对任务与最新消息 ID，确认讨论仍开放且请求有效。只答该条，语音附对应转写。失效、已被回复或已关闭的请求停止，不改投给别的会话。
- 回读原讨论，按回执消息 ID、回复内容和本轮标识核验。写入超时、冲突或结果不明时先读回，已成功则跳过，有更新就重评，禁止盲重试。正式评审结束时检查每条未关闭讨论本轮都有回复，不能用列表是否为空来判断完成。

## 关闭与重开

- 只有 `open` 和 `closed` 两个讨论状态。用户可以在网页上直接关闭和重开。普通回复和即时答复均保持 `open`。
- `close_thread({project,thread,last,authorization,reason})` 仅用于用户明确委托、已回复且确实处理完的讨论。`authorization` 引用当前对话中适用的授权原话，`reason` 写明关闭依据。按用户限定的项目、问题类别、期限和例外逐一判断。服务端检查状态、最新消息和非空授权记录，授权原话的真实性和适用范围由调用者核对。例子中“这轮只把已修正的错别字关掉”不涵盖定义争议或实验设计。用户仅要求改稿或回复时不得推断关闭许可。
- 用户明确要求时用 `reopen_thread({project,thread,last})` 重新开启讨论。关闭和重开也要回读状态。

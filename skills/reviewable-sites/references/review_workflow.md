# 听取和回帖

通过「评审中心 · Review Desk」插件操作。正式中心是 https://review-desk.example.invalid 。若工具缺失，按 Sites 技能的 Site MCP server 说明核对已发布站点与其插件连接。避免新建重复插件。当前插件 ID 为 `REVIEW_DESK_PLUGIN_ID`。

## 读取

- `list_projects()` 返回项目标识、标题和内容网址。`list_pending_reviews({project})` 只列待处理讨论。指定讨论链接可直接读取 `?review=` 后的编号，包含待确认及已关闭讨论。
- `get_review_thread({project,thread})` 返回 `anchor`、按时间排列的 `messages`、状态及关闭记录。以最后一个 `role=codex` 为分界，核对之后所有用户留言。`last` 始终取最新消息的 `id`，不能用讨论编号代替。若消息或状态已改变，按最新内容重新判断。原文已修改时，按区块、旧版本和引用核对，无可靠匹配就保留原话并说明歧义。
- 对每条有音频的留言，调用 `listen_to_comment({project,message})`，其中 `message` 是消息 ID。工具返回原音频内容块。在 functions.exec 环境里对每个 `type === "audio"` 的内容块调用 `audio(block)`，只把这些内容作为音频送给模型。不要把音频编码打印成文字，不走浏览器外放录音，不把声音交给第三方转写服务。
- 每条原音优先读取一次，确认听到结尾。若有实际截断，先核对返回的格式和大小。确需分段时在同一次内存读取中解码，按需重听不清楚的部分。听不清的词标记时间位置和「听不清」，不要编造转写或把摘要充作原文。音频未取到时保留待处理状态，报告具体阻碍。

## 写入

- `reply_to_comment({project,thread,last,text,transcript})`。`text` 逐项给出答案、修订位置和具体核验结果。文字意见可省略 `transcript`。有语音时填写忠实转写，多个录音按时间分开，保证转写能在对应答复中查阅。问题没有实际解决时说清限制或提出明确追问。补充回复后用户可继续追问。
- `pending` 表示有待处理的问题，`answered` 表示 Codex 已回复、等待用户确认，`closed` 表示已关闭。用户在网页上可以关闭和重开。用户追加回复、重新打开都会回到待处理。
- `close_thread({project,thread,last,authorization,reason})` 仅用于用户明确委托、已回复且确实处理完的讨论。`authorization` 引用当前对话中适用的授权原话，`reason` 写明关闭依据。按用户限定的项目、问题类别、期限和例外逐一判断。服务端检查状态、最新消息和非空授权记录，授权原话的真实性和适用范围由调用者核对。例子中“这轮只把已修正的错别字关掉”不涵盖定义争议或实验设计。用户仅要求改稿或回复时不得推断关闭许可。
- `reopen_thread({project,thread,last})` 重新开启已关闭的讨论。写入超时、冲突或返回不明时先读回，已成功则跳过，有更新就重评，禁止盲重试。
- 讨论链接用内容项目 URL 的查询参数 `review` 保存讨论 ID，保留已有的查询和片段。正式中心按站点汇总并可点击跳回原文。

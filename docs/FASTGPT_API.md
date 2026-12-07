# FastGPT v4.17.4：接口与行为实测

本文件记录上游 FastGPT 经源码核对与实际调用验证过的接口行为。2026-12-08 起上游从学校 MaaS 平台的内部部署（v4.14.5）换成同学搭建的私有化部署（v4.17.4），同一份应用工作流（v30）。下文以 v4.17.4 为准；v4.14.5 时期的实测只在仍能说明设计原因时保留，并注明版本。版本基线和拉取单个源码文件的命令见 [server/AGENTS.md](../server/AGENTS.md) 的「FastGPT 的版本基线」；本仓库自身的流式中继、停止、重试和 `message` 表设计见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)。

## 一轮问答在上游的生命周期

v4.17.4 把一轮问答的落库提前到了工作流开跑之前（源码 `packages/service/core/chat/utils/prepare.ts`、`saveChat.ts`、`chatGenerateStatus.ts`），这是它和 v4.14.5 差别最大的地方，停止、重试删除和点赞都受影响：

| 阶段 | v4.17.4 行为 |
|---|---|
| 开跑前 | 先抢这场会话的生成锁：把 `MongoChat.chatGenerateStatus` 条件更新为 `0`（生成中），已经是 `0` 就抛 `chatIsGenerating`。抢到后检查 `responseChatItemId` 是否已被本会话的回答记录用过，再预先插入本轮提问和一条空回答两条记录 |
| 编号 | 同一轮的提问和回答两条记录共用 `dataId = responseChatItemId`（v4.14.5 时提问记录的编号是上游随机生成的） |
| 正常结束 | 在发 `[DONE]` 之前写完回答记录，并把状态改为 `1`（已完成） |
| 出错 | 状态改为 `2`（出错），错误写在空回答记录的 `errorMsg` 上 |

2026-12-08 实测：一轮问答结束后调 `getPaginationRecords`，提问和回答两条记录的 `dataId` 都等于传入的 `responseChatItemId`。

`responseChatItemId` 的重复检查不排除软删除过的记录（`dataIdValidation.ts`）。实测把一轮按编号删掉后再用同一编号发问，上游照样报 `Chat dataId already exists`。本仓库每一轮（包括重试和编辑重发）都用新生成的编号，不会撞上。

## 会话状态查询

`POST {访问地址}/core/chat/history/getHistoryStatus`，请求体 `{appId, chatIds: [会话id]}`，支持 API key 鉴权（v4.14.5 没有这个接口）。返回 `data.list[]`，每项带 `chatId`、`updateTime`、`chatGenerateStatus`（`0` 生成中、`1` 已完成、`2` 出错）和 `hasBeenRead`。会话在上游不存在或已删除时 `list` 为空数组（2026-12-08 实测：首轮之前为空，答完后为 `1`）。本仓库用它在叫停后等上游放开生成锁。

## 停止机制

上游工作流根据 `apiVersion` 决定如何判断停止（源码 `packages/service/core/workflow/dispatch/index.ts`）：

- v2 检查 Redis 里的停止标记（v4.17.4 的键名是 `agent_runtime_stopping:app:{appId}:{chatId}`，TTL 60 秒，调度器每 100 毫秒看一次），该键由 `POST {访问地址}/v2/chat/stop` 写入，工作流不检查客户端 HTTP 连接是否断开。键完全由 FastGPT 自己读写，本仓库不碰。
- v1 只看客户端连接是否断开，不读取停止标记。

每轮工作流启动时，调度器都会先删除停止标记。如果上一轮的停止请求晚到，新开的一轮会被自己刚写下的标记误停。

`POST {访问地址}/v2/chat/stop`，请求体 `{appId, chatId}`：

- v4.17.4 写完标记立即返回，不等工作流收尾。实测耗时约 130 毫秒，响应为 `{"code":200,...,"data":{"success":true,"completed":false,"chatGenerateStatus":0}}`，是否成功看 `data.success`。（v4.14.5 时这个接口会轮询等工作流结束，最多 5 秒。）
- 返回时上游多半还占着生成锁。2026-12-08 实测从叫停到状态变为非 `0`：停在短节点上约 0.2 到 0.7 秒，停在「翻教學參考」这类检索节点上约 2.4 秒。
- 锁没放开就在同一会话发下一轮，上游约 0.2 秒内回 HTTP 200，响应头里没有 `content-type`，正文只有一帧：

  ```text
  event: error
  data: {"code":504001,"statusText":"chatIsGenerating","message":"common:code_error.chat_error.chat_generating","data":null}
  ```

  所以本仓库叫停后用 `getHistoryStatus` 每 200 毫秒查一次，等状态不再是 `0` 再开下一轮（最多 5 秒），见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「停止」。
- 被叫停的那一轮，上游在当前节点结束后收手，照常写完记录、发 `[DONE]`，正文为空或只有半截。

在 v2 接口上仅断开连接无法停住上游。2026-12-08 在 v4.17.4 上复测：第 1.5 秒断开连接、不调停止接口，上游继续跑了约 5 秒，把完整回答写进历史后才放开生成锁。v4.14.5 时期（2026-10-31）的对照数据：

| 处理方式 | FastGPT 历史里保存的该轮结果 |
|---|---|
| 调用 `v2/chat/stop` | 提问 22 字，回答 1 字（回答节点未继续生成） |
| 只断连接，不调停止接口 | 提问 22 字，回答 684 字（后台把整篇写完了） |

不调停止接口时，上游会继续跑完整个工作流并消耗模型额度；流中途发生读超时或断连时同样如此。

## v1 与 v2 对话接口

本仓库自 2026-10-31 起固定调用 `POST {访问地址}/v2/chat/completions`，请求体 `{appId, chatId, stream: true, detail: true, responseChatItemId, messages}`，v4.17.4 完全兼容。v1 与 v2 的 `completions.ts` 除停止方式（见上一节）和节点运行明细的写入时机外基本相同。2026-10-31 之前本仓库曾使用 v1，当时在生成第 1 秒调用 `v2/chat/stop` 连续测试 4 次，工作流全部照常跑完，证实 v1 不读停止标记。若在 v1 与 v2 之间切换，停止机制必须同步调整，否则停止功能会失效。

`stream: true` 时上游的业务错误不走 HTTP 状态码（v4.17.4 `completions.ts` 的 `catch` 分支与 `sseErrRes`）：API key 无效或超额、应用不存在、团队积分不足、`chatIsGenerating`、`responseChatItemId` 重复、工作流运行异常，都是 HTTP 200 加一帧 `event: error`，随后结束流、不发 `[DONE]`。载荷有两种形状，实测见过：

- `{"code":504001,"statusText":"chatIsGenerating","message":"...","data":null}`
- `{"message":"Chat dataId already exists: <编号>"}`

只有请求体结构校验失败才返回 HTTP 400 JSON。

## 历史与上下文

模型能看到多少轮历史对话由上游工作流节点配置决定：

| 控制项 | 决定方 | 本仓库能否修改 |
|---|---|---|
| 模型读取的历史轮数 | 上游 AI 对话节点的 `history` 参数（默认 6 轮） | 不能，需由 FastGPT 工作流维护者调整 |
| 上下文窗口内放哪几轮 | 调用方（仅在不传 `chatId`、自行传完整 `messages` 时） | 技术上可行，但会导致同一场会话在上游被打散，停止接口也无法定位 |
| 前端页面展示的历史消息 | 本仓库自己的 PostgreSQL `message` 表 | 完全由本仓库控制 |

源码逻辑（v4.14.5 时核对并实测，v4.17.4 源码核对普通 AI 对话节点未变）：

- 传入非空 `chatId` 时，FastGPT 只取请求体 `messages` 数组的最后一条作为本轮用户提问，其余上下文按 `chatId` 从上游数据库读（跳过软删除的记录）。不传 `chatId` 时上游为每次请求生成随机 `chatId`，同一场会话会被拆散，停止接口也失去固定 `chatId`，所以本项目不这样做。
- 从数据库预取 `max(10, 节点 history 值) × 2` 条，送进模型时保留 System 消息、其余只截取最后 `history × 2` 条（默认 12 条，即 6 轮）。
- v4.17.4 新增的 `agent`、`toolCall` 类节点改为从最近的上下文压缩点起读取历史，当前工作流没用到。

`core/chat/record/getPaginationRecords`（请求体 `{appId, chatId, offset, pageSize}`，单页上限 500）在 v4.17.4 上路径和返回字段都没变：`total`、`list[].obj`（`Human` / `AI`）、`list[].dataId`、`list[].value[].text.content`，以及好评与差评字段 `userGoodFeedback`、`userBadFeedback`。该接口分页返回整场会话的全部历史记录，不受模型上下文 6 轮窗口的截断限制；被叫停或出错时只留下的空回答（`value` 为空数组）本仓库解析时跳过。

项目定下的分工（2026-11-01）：模型上下文交由 FastGPT 按 `chatId` 拼接；用户界面看到的历史由本仓库的 `message` 表自行保存并提供（见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「这一轮的历史从哪儿来」）。换上游后，切换前建的会话在新实例上没有历史，继续发问时上游从这一句开始重新积累上下文，不报错。

## 删除记录

- `DELETE {访问地址}/core/chat/history/delHistory?chatId={会话id}&appId={应用id}`：把整场会话标记为软删除，不支持只删其中一轮。传入不存在的 `chatId` 也返回 HTTP 200（v4.17.4 源码与 2026-12-08 实测一致）。
- `DELETE {访问地址}/core/chat/record/delete`：按 `dataId` 软删除记录，请求体 `{appId, chatId, contentIds: [...]}`（也接受单个 `contentId`，两者合并去重）。参数只能放 JSON 请求体，放查询参数返回 400。按编号删会把同编号的提问和回答两条一起删掉；传入不存在的编号返回 HTTP 200（2026-12-08 实测）。
- v4.14.5 用的 `POST core/chat/item/delete` 在 v4.17.4 上已移除，请求返回 404（2026-12-08 实测）。

重试或编辑重发时，本仓库用 `record/delete` 按旧轮编号删除上游这一轮，见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「重试与编辑重发」。上游收尾时只按编号更新内容、不清删除标记（`saveChat.ts` 的 `finalizeChatRound`），所以上一轮还没收尾就删也删得掉。

## 点赞与点踩

`POST {访问地址}/core/chat/feedback/updateUserFeedback`：

- 鉴权支持 API key。请求体为 `{appId, chatId, dataId, userGoodFeedback?, userBadFeedback?}`，`dataId` 是本仓库传给上游的轮次编号。传入的字段 `$set`，没传的字段 `$unset`：点赞只传 `userGoodFeedback`（同时清掉点踩），点踩只传 `userBadFeedback`，取消两个都不传。响应 `{code: 200, ..., data: null}`。
- 取值必须非空。上游给后台「应用日志」统计好评差评数时按 JS 真假判断（`if (userGoodFeedback && !chatItem.userGoodFeedback)`），空串算假，计数永远不涨。本仓库传 `"yes"`。
- v4.14.5 时刚收到 `[DONE]` 就调会收到 500（回答记录晚几秒才落库）。v4.17.4 在发 `[DONE]` 前就写完了记录，2026-12-08 实测收到 `[DONE]` 后立刻依次点赞、点踩、取消，三次都返回 200。
- 上游另提供 `POST {访问地址}/core/chat/feedback/getFeedbackRecordIds`（支持 API key 鉴权，请求体 `{appId, chatId, feedbackType: "good" | "bad" | "has_feedback", unreadOnly?}`），按时间顺序返回 `{total, dataIds}`；`getPaginationRecords` 的记录项里也带有 `userGoodFeedback` 和 `userBadFeedback`。本仓库为保持日常打开会话只查本地 PostgreSQL、不请求上游的分工，在 `updateUserFeedback` 成功后同步写入本地 `message.feedback` 列，读历史时直接从本地表带回。

## 流式行为

即使请求传入 `stream: true`，上游也是生成完整个回答后再一次性发出正文。v4.14.5 时期（2026-10-29 首次实测，2026-11-04 复测）：`detail: false` 时约 0.3 秒先收到一个仅含换行符的事件，随后静默 2 到 5 秒（长回答可达十余秒至 23 秒），接着整段答案在一帧（偶尔拆成相隔约 0.4 秒的两帧）内全部到达；首帧在 0.3 秒内到达，说明停顿发生在上游工作流等待全文生成期间，不是中间反向代理积压了响应。

2026-11-05 导出该应用的工作流定义（「v28 with anime expert」，共 38 个节点、72 条连线）核实了整块返回的成因。能否逐字输出取决于工作流连线结构，该工作流有三个环节决定了它只能整块输出：

1. 教师回复按渠道由 `rAnim`（文字加动画）、`rStream`（纯文字）或 `rVoice`（语音）三个 AI 对话节点之一生成，但三者的 `answerText` 输出都被下游代码节点 `P`（準備動畫和動手活動）与 `Vrender`（Append validated visual after teacher reply）引用。按 FastGPT 调度规则，AI 节点的输出一旦被下游节点引用，就不会在生成时直接向外流式输出，以免与最终拼装结果重复。
2. 最终文本由代码节点拼装后交给「指定回复」节点输出（`replyAns` 输出 `{{$P.reply$}}`，`Vanswer` 输出 `{{$Vrender.reply$}}`，另有 `preAns` 和 `aSimOffer`），指定回复节点本身就是整块输出。
3. `P` 与 `Vrender` 会在发出前检查回复正文和 SVG 动画标签（含坐标与文字）是否直接把题目答案透露给学生，命中时拦截或替换为提示语。这项审查必须拿到完整文本才能执行。若强行改成 AI 节点直出逐字流，就必须拆掉审查环节并影响所有渠道。维护者据此决定保留上游工作流不动，由前端通过打字机播放实现渐进阅读体验（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「打字机播放」）。

换到 v4.17.4 后上游导入的是 v30 工作流，节点名和整块输出的表现与上述一致。

2026-12-08 在 v4.17.4 上实测（`detail: true`）：

- 响应头很快到达，一轮短问题首段正文约 2.4 到 8 秒到达，整轮 4 到 10 秒。
- 命名事件：`flowNodeStatus`（`{name, status}`，节点名如「翻教學參考（教學卡・常見錯誤・概念・本班筆記）」，每轮约 9 到 17 条）、`flowNodeResponse`（单条可达 13 KB 以上）、`chatTitle`（新会话首轮，`{title}`，本仓库忽略）、`fastAnswer`（正文，通常 2 帧）、`updateVariables`（学生相关变量）、`workflowDuration` 和 `answer`（承载 `finish_reason` 与 `[DONE]`）。本仓库对这些事件的转发与过滤规则见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「上游整块返回答案」。
- v4.17.4 源码里流式响应每 10 秒发一帧正文为空串的 `answer` 当心跳（`streamResponseContext.ts`）。本仓库解析时跳过空串，不影响正文和计时。实测的几轮都在 10 秒内答完，没见到心跳帧。有了心跳，只要上游进程还活着，30 秒读超时（`FASTGPT_READ_TIMEOUT_SECONDS`）就不会再因为工作流长时间静默而触发。

## 杂项

- 上游没有单场会话的分享接口：FastGPT 文档里的「分享」指发布渠道里带 `shareId` 的免登录应用窗口链接，打开的是整个应用，不是某一场具体会话。会话置顶状态也只保存在本仓库自己的数据库中，不调用上游置顶接口。
- 工作流内包含「有沒有上載題目圖／檔案？」和「Append validated visual after teacher reply」等节点：上游回答中内嵌的 Base64 SVG 教学图和 `echarts` 图表已在前端支持渲染（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)）；学生侧上传题目图片或文件的入口目前未做。
- 开场欢迎语存放在上游应用配置顶层的 `chatConfig.welcomeText` 中，不在聊天历史表里，`getPaginationRecords` 和模型上下文里都没有它。本项目前端内置了与它逐字一致的繁体中文欢迎气泡（显示规则见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「新会话欢迎语」）。v4.17.4 的 `GET {访问地址}/core/chat/init?appId=...&chatId=...` 支持 API key 鉴权，返回的 `data.app.chatConfig.welcomeText` 就是上游当前的欢迎语，上游改了欢迎语可以用它核对。2026-12-08 核对时 v30 工作流比前端多了开头一句「想先動手，可以點「玩一關」或「地磚小工房」。」，已同步；输入「玩一關」实测会列出小挑战让学生回编号选择。
- 私有化部署上有自动生成的接口说明页 `/apidoc/devapi` 和 `/apidoc/systemopenapi`（部署根地址下，不在 `/api` 下），2026-12-08 实测可以打开。

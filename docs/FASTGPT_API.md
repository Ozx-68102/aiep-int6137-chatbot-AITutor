# FastGPT v4.17.4：接口与行为实测

本文件记录上游 FastGPT 经源码核对与实际调用验证过的接口行为。2026-12-08 起上游从学校 MaaS 平台的内部部署（v4.14.5）切换至同学搭建的私有化部署（v4.17.4），运行同一份应用工作流（v30）。下文以 v4.17.4 为准；v4.14.5 时期的实测只在仍能说明设计原因时保留，并注明版本。版本基线和拉取单个源码文件的命令见 [server/AGENTS.md](../server/AGENTS.md) 的「FastGPT 的版本基线」；本仓库自身的流式中继、停止、重试和 `message` 表设计见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)。

## 一轮问答在上游的生命周期

v4.17.4 将单轮问答记录写入数据库的时机提前到了工作流启动前（源码 `packages/service/core/chat/utils/prepare.ts`、`saveChat.ts`、`chatGenerateStatus.ts`）。这是该版本与 v4.14.5 差异最大的变更，停止、重试删除与点赞点踩逻辑均受其影响：

| 阶段 | v4.17.4 行为 |
|---|---|
| 工作流启动前 | 先获取当前会话的生成锁：将 `MongoChat.chatGenerateStatus` 条件更新为 `0`（生成中），若已为 `0` 则抛出 `chatIsGenerating`。获取锁后校验 `responseChatItemId` 是否已被本会话的回答记录使用，再预先插入本轮提问与一条空回答两条记录 |
| 编号 | 同一轮的提问和回答两条记录共用 `dataId = responseChatItemId`（v4.14.5 时提问记录的编号是上游随机生成的） |
| 正常结束 | 在发送 `[DONE]` 之前完成回答记录更新，并将状态改为 `1`（已完成） |
| 出错 | 将状态改为 `2`（出错），错误信息写入空回答记录的 `errorMsg` 字段 |

2026-12-08 实测：一轮问答结束后调用 `getPaginationRecords`，提问和回答两条记录的 `dataId` 都等于传入的 `responseChatItemId`。

`responseChatItemId` 的唯一性校验不排除已软删除的记录（`dataIdValidation.ts`）。实测按编号删除某一轮后再复用同一编号发起提问，上游仍会返回 `Chat dataId already exists`。本仓库在每一次请求（包括重试和编辑重发）中均生成全新的轮次编号，不会触发编号冲突。

## 会话状态查询

`POST {访问地址}/core/chat/history/getHistoryStatus`，请求体 `{appId, chatIds: [会话id]}`，支持 API key 鉴权（v4.14.5 无此接口）。响应返回 `data.list[]`，每项包含 `chatId`、`updateTime`、`chatGenerateStatus`（`0` 生成中、`1` 已完成、`2` 出错）和 `hasBeenRead`。会话在上游不存在或已删除时 `list` 为空数组（2026-12-08 实测：首轮对话前为空，首轮完成后为 `1`）。本仓库在发送停止请求后调用该接口轮询等待上游释放生成锁。

## 停止机制

上游工作流根据 `apiVersion` 决定如何判断停止（源码 `packages/service/core/workflow/dispatch/index.ts`）：

- v2 检查 Redis 中的停止标记（v4.17.4 键名为 `agent_runtime_stopping:app:{appId}:{chatId}`，TTL 60 秒，工作流调度器每 100 毫秒轮询一次），该键由 `POST {访问地址}/v2/chat/stop` 写入，工作流不检测客户端 HTTP 连接是否断开。该键完全由 FastGPT 内部读写，本仓库不直接访问。
- v1 仅检测客户端连接是否断开，不读取停止标记。

每轮工作流启动时，调度器都会先删除停止标记。若上一轮的停止请求延迟到达，新启动的一轮工作流会被该标记误停。

`POST {访问地址}/v2/chat/stop`，请求体 `{appId, chatId}`：

- v4.17.4 在写入停止标记后立即返回，不等待工作流结束。实测耗时约 130 毫秒，响应为 `{"code":200,...,"data":{"success":true,"completed":false,"chatGenerateStatus":0}}`，操作是否成功以 `data.success` 为准（v4.14.5 中该接口会在内部轮询等待工作流结束，最长 5 秒）。
- 接口返回时上游通常尚未释放生成锁。2026-12-08 实测从发送停止请求到状态变为非 `0` 的耗时：停在短耗时节点上约 0.2 到 0.7 秒，停在「翻教學參考」等检索节点上约 2.4 秒。
- 若生成锁尚未释放就在同一会话发起下一轮请求，上游会在约 0.2 秒内返回 HTTP 200（响应头不含 `content-type`），响应体仅有一帧：

  ```text
  event: error
  data: {"code":504001,"statusText":"chatIsGenerating","message":"common:code_error.chat_error.chat_generating","data":null}
  ```

  因此本仓库在发送停止请求后每 200 毫秒调用一次 `getHistoryStatus`，等待状态不再为 `0` 后再允许启动下一轮（最多等待 5 秒），详见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「停止」。
- 收到停止标记的轮次中，上游在当前执行节点结束后终止后续调度，正常完成数据库记录更新并发送 `[DONE]`，已保存的正文为空或仅含已生成的部分正文。

在 v2 接口上仅断开客户端连接无法终止上游工作流。2026-12-08 在 v4.17.4 上复测：请求发出后第 1.5 秒断开连接且不调用停止接口，上游继续运行约 5 秒，将完整回答写入历史记录后才释放生成锁。v4.14.5 时期（2026-10-31）的实测对照数据如下：

| 处理方式 | FastGPT 历史里保存的该轮结果 |
|---|---|
| 调用 `v2/chat/stop` | 提问 22 字，回答 1 字（回答节点未继续生成） |
| 仅断开连接，不调用停止接口 | 提问 22 字，回答 684 字（后台继续生成了完整回答） |

若不调用停止接口，上游会继续执行完整个工作流并消耗模型额度；流式传输中途发生读取超时或连接断开时同样如此。

## v1 与 v2 对话接口

本仓库自 2026-10-31 起固定调用 `POST {访问地址}/v2/chat/completions`，请求体 `{appId, chatId, stream: true, detail: true, responseChatItemId, messages}`，v4.17.4 完全兼容。v1 与 v2 的 `completions.ts` 除停止方式（见上一节）和节点运行明细的写入时机外基本相同。2026-10-31 之前本仓库曾使用 v1，当时在生成第 1 秒调用 `v2/chat/stop` 连续测试 4 次，工作流全部继续执行完毕，证实 v1 不读停止标记。若在 v1 与 v2 之间切换，停止机制必须同步调整，否则停止功能会失效。

`stream: true` 时上游的业务错误不通过非 200 HTTP 状态码返回（v4.17.4 `completions.ts` 的 `catch` 分支与 `sseErrRes`）：API key 无效或超额、应用不存在、团队积分不足、`chatIsGenerating`、`responseChatItemId` 重复、工作流运行异常，均返回 HTTP 200 并附带一帧 `event: error`，随后结束流且不发送 `[DONE]`。实测观测到以下两种载荷结构：

- `{"code":504001,"statusText":"chatIsGenerating","message":"...","data":null}`
- `{"message":"Chat dataId already exists: <编号>"}`

仅当请求体结构校验失败时才返回 HTTP 400 JSON。

## 历史与上下文

模型能看到多少轮历史对话由上游工作流节点配置决定：

| 控制项 | 决定方 | 本仓库能否修改 |
|---|---|---|
| 模型读取的历史轮数 | 上游 AI 对话节点的 `history` 参数（默认 6 轮） | 不能，需由 FastGPT 工作流维护者调整 |
| 上下文窗口内放哪几轮 | 调用方（仅在不传 `chatId`、自行传完整 `messages` 时） | 技术上可行，但会导致同一场会话在上游被拆散为多个会话，停止接口也无法按会话定位 |
| 前端页面展示的历史消息 | 本仓库自己的 PostgreSQL `message` 表 | 完全由本仓库控制 |

源码逻辑（v4.14.5 时核对并实测，v4.17.4 源码核对普通 AI 对话节点未变）：

- 传入非空 `chatId` 时，FastGPT 只取请求体 `messages` 数组的最后一条作为本轮用户提问，其余上下文按 `chatId` 从上游数据库读取（跳过软删除的记录）。不传 `chatId` 时上游为每次请求生成随机 `chatId`，同一场会话会被拆散，停止接口也失去固定 `chatId`，所以本项目不这样做。
- 从数据库预取 `max(10, 节点 history 值) × 2` 条，送进模型时保留 System 消息、其余只截取最后 `history × 2` 条（默认 12 条，即 6 轮）。
- v4.17.4 新增的 `agent`、`toolCall` 类节点改为从最近的上下文压缩点起读取历史，当前工作流未使用该类节点。

`core/chat/record/getPaginationRecords`（请求体 `{appId, chatId, offset, pageSize}`，单页上限 500）在 v4.17.4 上路径和返回字段均未改变：`total`、`list[].obj`（`Human` / `AI`）、`list[].dataId`、`list[].value[].text.content`，以及好评与差评字段 `userGoodFeedback`、`userBadFeedback`。该接口分页返回整场会话的全部历史记录，不受模型上下文 6 轮窗口的截断限制；因停止或报错留下的空回答记录（`value` 为空数组）在本仓库解析时自动跳过。

项目自 2026-11-01 起确立的分工：模型推理上下文交由 FastGPT 按 `chatId` 拼接；用户界面展示的历史消息由本仓库的 `message` 表独立持久化并提供（见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「消息历史存储与旧会话回填」）。切换上游实例后，此前创建的会话在新实例中无历史记录，用户继续提问时上游从当前提问开始重新积累上下文，不会报错。

## 删除记录

- `DELETE {访问地址}/core/chat/history/delHistory?chatId={会话id}&appId={应用id}`：把整场会话标记为软删除，不支持只删其中一轮。传入不存在的 `chatId` 也返回 HTTP 200（v4.17.4 源码与 2026-12-08 实测一致）。
- `DELETE {访问地址}/core/chat/record/delete`：按 `dataId` 软删除记录，请求体 `{appId, chatId, contentIds: [...]}`（也接受单个 `contentId`，两者合并去重）。参数必须放在 JSON 请求体中，放在 URL 查询参数中会返回 400。按编号删除时会将同编号的提问和回答两条记录一并软删除；传入不存在的编号返回 HTTP 200（2026-12-08 实测）。
- v4.14.5 用的 `POST core/chat/item/delete` 在 v4.17.4 上已移除，请求返回 404（2026-12-08 实测）。

重试或编辑重发时，本仓库调用 `record/delete` 按旧轮次编号删除上游对应记录，详见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「重试与编辑重发」。上游在工作流结束写入结果时仅按编号更新记录内容，不会清除已写入的软删除标记（`saveChat.ts` 的 `finalizeChatRound`），因此即使在上一轮工作流尚未完全结束时调用删除接口，该软删除依然生效。

## 点赞与点踩

`POST {访问地址}/core/chat/feedback/updateUserFeedback`：

- 鉴权支持 API key。请求体为 `{appId, chatId, dataId, userGoodFeedback?, userBadFeedback?}`，`dataId` 是本仓库传给上游的轮次编号。传入的字段执行 `$set`，未传入的字段执行 `$unset`：点赞仅传 `userGoodFeedback`（同时清除点踩标记），点踩仅传 `userBadFeedback`，取消评价则两个字段均不传。响应 `{code: 200, ..., data: null}`。
- 字段取值必须为非空字符串。上游在更新后台「应用日志」的好评与差评统计计数时，使用 JavaScript 布尔真值判断（`if (userGoodFeedback && !chatItem.userGoodFeedback)`）；若传入空字符串会被判定为假值，导致统计计数无法递增。本仓库统一传入 `"yes"`。
- 在 v4.14.5 中，刚收到 `[DONE]` 立即调用该接口会返回 500（回答记录在流结束后延迟数秒才写入数据库）。v4.17.4 已改为在发送 `[DONE]` 之前完成记录持久化，2026-12-08 实测收到 `[DONE]` 后立即依次执行点赞、点踩与取消评价，三次请求均返回 200。
- 上游另提供 `POST {访问地址}/core/chat/feedback/getFeedbackRecordIds`（支持 API key 鉴权，请求体 `{appId, chatId, feedbackType: "good" | "bad" | "has_feedback", unreadOnly?}`），按时间顺序返回 `{total, dataIds}`；`getPaginationRecords` 的记录项里也带有 `userGoodFeedback` 和 `userBadFeedback`。本仓库为保持日常打开会话只查本地 PostgreSQL、不请求上游的分工，在 `updateUserFeedback` 成功后同步写入本地 `message.feedback` 列，读历史时直接从本地表带回。

## 聊天图片与文档上传

2026-12-08 使用应用级 API key 调用 `GET {访问地址}/core/chat/init?appId={应用id}&chatId={会话id}` 实测，上游应用的 `data.app.chatConfig.fileSelectConfig` 配置为 `canSelectImg: true`、`canSelectFile: true`、`maxFiles: 3`（音频、视频与自定义后缀均为 `false`，31 个工作流变量全部为 `internal`），系统单文件大小上限 `maxSize` 为 `524288000` 字节（500 MB）。

在 v4.17.4 中，图片与文档统一通过「申请预签名上传会话 → 上传字节流 → 对话请求携带 `key`」三步完成（源码 `projects/app/src/pages/api/core/chat/file/presignChatFilePostUrl.ts`、`system/file/u/[token].ts`、`packages/service/common/s3/buckets/base.ts`）：

1. **申请上传短链**：`POST {访问地址}/core/chat/file/presignChatFilePostUrl`，支持 API key 鉴权，请求体 `{appId, chatId, filename, contentType, size}`。上游校验扩展名白名单与每分钟签发频次后，在 `MongoS3TTL` 中登记 1 小时临时过期记录，并返回对象键 `key`（格式固定为 `chat/app/{appId}/{共用tmbId}/{chatId}/file/{32位hex}.{ext}`）：
   - `size < 32 MB` 时返回 `uploadMode: "single"` 及 10 分钟有效的单次代理上传地址 `url`（`/api/system/file/u/{token}`）；
   - `size >= 32 MB` 时返回 `uploadMode: "multipart"`，附带 `url`、`completeUrl`（`.../complete`）、`abortUrl`（`.../abort`）、分片大小 `partSize`、并发度 `concurrency` 与重试次数 `maxRetry`。
2. **传输文件字节**：请求直接发往步骤 1 返回的短链（凭 URL 中的一次性 `token` 鉴权，无需携带 API key 请求头）：
   - `single` 模式直接发起 `PUT {url}`，请求头附带返回的 `headers` 与准确的 `Content-Length`，请求体为文件原始字节流；上游 `createUploadGuardStream` 流式检查空文件、前 8 KB / 64 KB 文件头魔数、Office 容器结构及文本合法性，不匹配时返回 HTTP 400（`UploadFileTypeMismatch`），超限返回 HTTP 413（`EntityTooLarge`）。
   - `multipart` 模式对每个分片发起 `PUT {url}?partNumber={1..N}`（第 1 片同样经过内容类型检查）取回 `data.etag`，全部分片完成后调用 `POST {completeUrl}` 提交 `{parts: [{partNumber, etag}, ...]}` 合并对象；中途异常时调用 `POST {abortUrl}` 释放未完成的分片会话。
3. **发起多模态对话**：`POST {访问地址}/v2/chat/completions` 在本轮包含附件时，将 `messages` 最后一条用户消息的 `content` 传为数组：
   - 图片项为 `{"type": "image_url", "key": "<key>", "image_url": {"url": ""}}`；
   - 文档项必须使用 `{"type": "file_url", "name": "<显示文件名>", "url": "", "key": "<key>"}`（上游 `GPTMessages2Chats` 未处理 `type: "file"`，传入会被静默丢弃）；
   - 非空提问文字追加为 `{"type": "text", "text": "..."}`；携带 `key` 时 `url` 统一传空字符串 `""`，上游 `prepareWorkflowFileContext` 会核对 `key` 中的 `appId`、`tmbId` 与当前 `chatId` 完全一致后直接读取内部存储（图片由上游内部签发 2 小时有效的公网预览链接供视觉模型读取），并在本轮正常完成（`finalizeChatRound`）时调用 `persistChatFiles` 移除 `MongoS3TTL` 的 1 小时临时过期记录。

上游默认放行并内置解析器（含内置 `@fastgpt-sdk/anydoc` 原生包）支持的扩展名共 33 种：图片 7 种（`.jpg`、`.jpeg`、`.png`、`.gif`、`.bmp`、`.webp`、`.svg`），文档 26 种（`.txt`、`.docx`、`.csv`、`.xlsx`、`.pdf`、`.md`、`.html`、`.pptx`、`.ofd`、`.doc`、`.wps`、`.docm`、`.ppt`、`.pps`、`.pot`、`.pptm`、`.ppsx`、`.ppsm`、`.xls`、`.xlsm`、`.xlsb`、`.odt`、`.ods`、`.odp`、`.rtf`、`.epub`）。其中有两处边界在接入时做了专门处理：

- 上游 `canSelectImg` 默认白名单不含苹果设备相册常用的 `.heic` / `.heif`（直接申请预签名会被 `InvalidUploadFileType` 拒绝），本仓库后端在接收 `.heic` / `.heif` 时使用 `pillow-heif` 做方向校正并自动转码为 `.jpg`（含透明通道转 `.png`）后再上传至上游。
- 为避免同源环境下的脚本执行风险，本仓库前后端均不开放 `.svg` 上传，图片仅接受常规位图与 HEIC。

## 流式行为

即使请求传入 `stream: true`，上游也是生成完整个回答后再一次性发出正文。v4.14.5 时期（2026-10-29 首次实测，2026-11-04 复测）：`detail: false` 时约 0.3 秒先收到一个仅含换行符的事件，随后静默 2 到 5 秒（长回答可达十余秒至 23 秒），接着整段答案在一帧（偶尔拆成相隔约 0.4 秒的两帧）内全部到达；首帧在 0.3 秒内即可到达客户端，证明中间反向代理并未积压流式响应，后续停顿源于上游工作流内部等待全文生成。

2026-11-05 导出该应用的工作流定义（「v28 with anime expert」，共 38 个节点、72 条连线）核实了整块返回的成因。能否逐字输出取决于工作流连线结构，该工作流有三个环节决定了它只能整块输出：

1. 教师回复按渠道由 `rAnim`（文字加动画）、`rStream`（纯文字）或 `rVoice`（语音）三个 AI 对话节点之一生成，但三者的 `answerText` 输出都被下游代码节点 `P`（準備動畫和動手活動）与 `Vrender`（Append validated visual after teacher reply）引用。按 FastGPT 调度规则，AI 节点的输出一旦被下游节点引用，就不会在生成时直接向外流式输出，以免与最终拼装结果重复。
2. 最终文本由代码节点拼装后交给「指定回复」节点输出（`replyAns` 输出 `{{$P.reply$}}`，`Vanswer` 输出 `{{$Vrender.reply$}}`，另有 `preAns` 和 `aSimOffer`），指定回复节点本身就是整块输出。
3. `P` 与 `Vrender` 会在输出前检查回复正文和 SVG 动画标签（含坐标与文字）是否直接向学生透露题目答案，命中时予以拦截或替换为引导提示语。该项审查必须获取完整文本后才能执行；若改为由 AI 节点直接输出逐字流，则需移除答案审查节点并影响全部发布渠道。维护者据此决定保留上游工作流现有结构，由前端通过打字机播放组件实现渐进阅读体验（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「打字机播放」）。

切换至 v4.17.4 后上游导入的是 v30 工作流，节点名和整块输出的表现与上述一致。

2026-12-08 在 v4.17.4 上实测（`detail: true`）：

- 响应头很快到达，一轮短问题首段正文约 2.4 到 8 秒到达，整轮 4 到 10 秒。
- 命名事件：`flowNodeStatus`（`{name, status}`，节点名如「翻教學參考（教學卡・常見錯誤・概念・本班筆記）」，每轮约 9 到 17 条）、`flowNodeResponse`（单条可达 13 KB 以上）、`chatTitle`（新会话首轮，`{title}`，本仓库忽略）、`fastAnswer`（正文，通常 2 帧）、`updateVariables`（学生相关变量）、`workflowDuration` 和 `answer`（承载 `finish_reason` 与 `[DONE]`）。本仓库对这些事件的转发与过滤规则见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「上游整块返回答案」。
- v4.17.4 源码在流式响应中每 10 秒发送一帧正文为空字符串的 `answer` 事件作为保活心跳（`streamResponseContext.ts`）。本仓库解析流数据时会自动跳过空字符串帧，不影响正文拼接与首字耗时统计。实测的数轮问答均在 10 秒内完成，未触发该心跳帧。得益于每 10 秒一次的心跳帧，只要上游服务进程正常运行，本仓库 30 秒的读取超时（`FASTGPT_READ_TIMEOUT_SECONDS`）便不会因工作流节点长时间静默计算而误触发。

## 杂项

- 上游未提供单场会话的分享接口：FastGPT 文档中的「分享」指发布渠道中带 `shareId` 的免登录应用入口链接，用于打开整个对话应用，不支持分享单场历史会话。会话置顶状态同样仅保存在本仓库本地数据库中，不调用上游置顶接口。
- 工作流内包含「有沒有上載題目圖／檔案？」和「Append validated visual after teacher reply」等节点：上游回答中内嵌的 Base64 SVG 教学图和 `echarts` 图表已在前端支持渲染（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)）；学生侧上传题目图片或文档文件走上方「聊天图片与文档上传」协议，由本仓库后端完成本地分块持久化与上游转传（见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)）。
- 开场欢迎语存放在上游应用配置顶层的 `chatConfig.welcomeText` 中，不在聊天历史表里，`getPaginationRecords` 和模型上下文里都没有它。本项目前端内置了与它逐字一致的繁体中文欢迎气泡（显示规则见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「新会话欢迎语」）。v4.17.4 的 `GET {访问地址}/core/chat/init?appId=...&chatId=...` 支持 API key 鉴权，返回的 `data.app.chatConfig.welcomeText` 就是上游当前的欢迎语，上游更新欢迎语后可通过该接口核对。2026-12-08 核对时 v30 工作流比前端多了开头一句「想先動手，可以點「玩一關」或「地磚小工房」。」，已同步；输入「玩一關」实测会列出小挑战供学生回复编号选择。
- 私有化部署上有自动生成的接口说明页 `/apidoc/devapi` 和 `/apidoc/systemopenapi`（部署根地址下，不在 `/api` 下），2026-12-08 实测可正常访问。

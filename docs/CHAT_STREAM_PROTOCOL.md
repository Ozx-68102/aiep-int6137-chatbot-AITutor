# 聊天流协议与轮次生命周期

后端 `/api/chat` 通过 SSE 流传输每轮对话，配合 Redis 和 PostgreSQL `message` 表管理单轮问答的开始与结束状态、停止与重试、断线刷新续传及历史记录持久化。

上游 FastGPT 的接口细节与工作流实测见 [FASTGPT_API.md](FASTGPT_API.md)；前端页面的滚动、打字机播放、轮询节奏与会话过期界面见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)；气泡下方的重试、编辑重发、复制与点赞点踩交互见 [MESSAGE_ACTIONS.md](MESSAGE_ACTIONS.md)；日志格式与排查命令见 [TURN_LOGGING_AND_DIAGNOSTICS.md](TURN_LOGGING_AND_DIAGNOSTICS.md)。

## 流里的四种帧

`POST /api/chat` 接收请求并建立响应后返回 `text/event-stream` 流。流内共有四种数据帧，外加建立流之前的非 200 错误响应：

| 页面收到的内容 | 含义 |
|---|---|
| `data: {"choices":[{"delta":{"content":"…"}}]}` | 内容帧：一段回答正文，取 `choices[0].delta.content`（后端 `chunk`，前端 `contentFromPayload`） |
| `event: progress` + `data: {"name","status"}` | 进度帧：上游工作流节点状态，原样转发；不计入回答正文，也不参与结局判定 |
| `event: done` + `data: {turn_id, status, reason, bytes_sent}` | 结局帧：明确告知本轮结局，前端收到后直接按该结局更新界面 |
| `data: [DONE]` | 流正常结束标志，仅在正常完成路径的 `done` 帧之后发送；失败或已停止路径不发送此帧 |
| 非 200 响应 + `{"detail": "中文错误提示"}` | 请求在建立流之前被拒绝（如 401、403、409、422），响应体为普通 JSON |

结局帧对应后端的 `TurnDoneEvent`（[server/src/server/chat/models.py](../server/src/server/chat/models.py)，并由 `api/schemas.py` 重导出）：`status` 取值为 `completed`（正常完成）、`aborted`（用户主动停止）或 `failed`（生成中途出错）；`reason` 在正常完成时为 `null`，其余情况取 `stop`（用户停止）、`upstream`（上游报错或超时）或 `internal`（本服务内部异常）；`bytes_sent` 为本轮已发送的回答正文字节数。

进度帧的 `name` 和 `status` 直接取自上游 `flowNodeStatus` 事件，不做多语言映射（2026-11-05 维护者确定：目标用户为香港小三学生，上游原有的繁体中文节点名可直接使用）。进度帧只写入当前 SSE 队列，不写入 Redis 进行中回复缓存，不计入 `bytes_sent`，也不影响「本轮是否已发出过正文」的判断（见 `chat/streaming/turn.py` 的 `relay_turn`）。

## done 帧是即时判断，数据库是最终事实

流内结局帧与数据库存档按时机分工（2026-11-05 维护者确定）：

- 前端当前页面的即时显示以 `done` 帧为准：`completed` 视为正常完成；`aborted` 视为已停止；`failed` 在前端标记为失败并展示重试入口，随后向后端刷新一次线程状态。
- 刷新页面或重新打开会话时，以 PostgreSQL `message` 表中的记录为准：`GET /api/sessions/{id}/messages` 返回每条消息的 `failed` 和 `aborted` 标志，前端据此渲染气泡下方的状态脚注。
- 流式传输中途报错结束后，后端在 `_write_round_end` 中会等待上游停止生效，再按轮次编号查询上游历史记录核对一次：如果上游对应的回答包含本地已接收的前缀且已完整生成（说明仅在流结束阶段断开），后端会将 `message` 表中的记录文本与状态更新为 `completed`。该核对仅更新数据库，不会撤回已发送给前端的 `done` 帧，因此流内收到 `failed` 而刷新页面后显示完整回答属于预期行为。用户主动触发停止的轮次不执行该核对，保留停止时刻已生成的部分正文。

前端 `streamReply` 同时保留了断流判断：若未收到 `done` 帧但收到了 `[DONE]`，按正常完成处理；若两者均未收到，说明连接中途断开，转入下文的 `/partial` 状态探测流程。

## 心跳与响应头

- 流上连续 15 秒没有新帧发出时，后端自动写入一行 SSE 注释帧 `: ping`（`chat/streaming/sse.py` 的 `HEARTBEAT_SECONDS`），防止反向代理切断空闲连接，并维持前端 60 秒空闲超时定时器的连接活跃判定。前端解析器只处理 `data:` 和 `event:` 行，会自动跳过注释帧。
- SSE 响应统一附带 `Cache-Control: no-store` 和 `X-Accel-Buffering: no`（定义在 `core/headers.py` 的 `SSE_HEADERS`，`/api/events` 推送通道共用同一组响应头），禁止中间层缓存或缓冲响应体。
- `/api/chat` 在 Redis 完成本轮占用登记并启动后台流任务后，立即向浏览器返回 HTTP 响应头（本机实测约 0.013 秒），不阻塞等待上游第一个字节；若需等待上一轮的停止请求生效，该等待也放在后台流任务内部执行。连接建立后发生的上游错误统一通过流内的 `done` 帧（`status: failed`）返回。

## 上游整块返回答案

上游 FastGPT 固定在全文生成完毕后一次性返回正文：通常在 0.3 到 2 秒内先发送一个仅含换行符的数据帧，随后静默数秒（152 轮实测在 0.3 到 12.8 秒之间，个别长回答约 23 秒），通过答案审查节点后再整段返回。开启 `detail: true` 后正文同样整块到达，等待期间则会持续收到 `flowNodeStatus` 等节点事件。成因与实测数据见 [FASTGPT_API.md](FASTGPT_API.md)「流式行为」。

维护者于 2026-11-05 确定保留上游答案审查工作流，后端按上游固定整块返回处理；前端收到本轮新回答后通过打字机组件在 1 到 3 秒内渐进显示（每次间隔 60 毫秒，分 17 到 50 步完成渲染，历史消息与刷新恢复直接完整显示，详见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「打字机播放」）。

后端请求上游时固定开启 `detail: true`（[server/src/server/upstream/chat_api.py](../server/src/server/upstream/chat_api.py)），用于提取 `flowNodeStatus` 转为进度帧。上游同时发来的 `flowNodeResponse`（含历史预览）、`flowResponses`（整轮节点输出汇总）和 `updateVariables`（含 `academy_lesson_id`、`academy_progress`、`cls` 等学生相关变量）属于敏感数据：后端既不转发给前端，也不在任何日志级别（含 `DEBUG=1`）下打印原文，只记录事件名与字节长度（`_SENSITIVE_EVENTS`）。

上游的业务错误在 `stream: true` 模式下不通过非 200 HTTP 状态码返回：鉴权失败、积分不足、会话生成锁未释放（`chatIsGenerating`）、`responseChatItemId` 重复、工作流运行异常，均返回 HTTP 200 并发送一帧 `event: error`，随后直接结束流且不发送 `[DONE]`。后端读取到该帧后截断载荷，记录一行 `FastGPT 流内错误` 日志并抛出 `FastGPTError`，将该轮标记为上游失败结束（`done` 帧 `status: failed, reason: upstream`）。

## 轮次编号

前端每次发起提问都会生成一个 UUID 作为本轮编号（`turnId`）：随请求体传给后端，后端将其连同提问原文存入 Redis（`h2botapp-chat:{会话id}:turn`），并在请求 FastGPT 时作为 `responseChatItemId` 传给上游，上游将其存为本次 AI 回答记录的 `dataId`。这样前端消息列表、后端 Redis 与 `message` 表、上游历史记录三处共享同一个编号，刷新续传与重试删除均按该编号精确匹配。

单轮问答在 Redis 中使用四个键（[server/src/server/chat/reply_store.py](../server/src/server/chat/reply_store.py)）：

| 键名 | 用途 |
|---|---|
| `h2botapp-chat:{会话id}:status` | 当前轮次状态（线上存储值见下文「状态词表」） |
| `h2botapp-chat:{会话id}:text` | 进行中回复缓存（已生成的部分正文） |
| `h2botapp-chat:{会话id}:turn` | 当前轮次的编号、用户提问原文及已绑定附件的轻量元数据列表 |
| `h2botapp-chat:{会话id}:stop` | 停止标记（值为轮次编号，60 秒过期） |

同一个轮次编号具有幂等保护：`POST /api/chat` 先比对请求中的 `turnId` 与 Redis 记录的当前轮次编号；若编号相同且仍在生成中，返回 409「当前会话正在生成回复，请等待完成后再发送」；若编号相同且已经结束，直接返回空流，由前端读取数据库获取最终结果。因此快速重复点击或网络中断后重发同一编号不会触发上游重复生成。

## 单会话并发互斥

`POST /api/chat` 通过 `reply_store.claim_round` 用单条 `SET … EX … GET` 命令同时完成「检查当前是否已有轮次在运行」和「登记新轮次」：写入 `streaming` 状态的同时原子取回旧状态值。如果旧值是 `streaming`，说明该会话已有另一轮在运行，接口直接返回 409；否则占用成功，继续写入 `:turn` 键并清理上一轮残留的 `:text` 键。Redis 暂时不可达时降级放行，保证对话主流程可用，期间暂停单会话并发互斥限制。

这里不使用 Lua 脚本（`EVALSHA`），因为生产环境 Redis 账号 `h2bot_app` 的 ACL 未授权脚本类命令（实测调用 `evalsha` 会报 `NoPermissionError`，在降级逻辑下会导致并发限制静默失效，见 [FINDINGS.md](FINDINGS.md) 2026-11-06 条目）；`SET … GET` 是 Redis 6.2 起支持的普通单条命令（生产环境为 8.10.2），在已授权命令集内。也不使用 `SET NX`，因为上一轮结束后状态键会保留到 TTL 到期，使用 `NX` 会误拦截正常的后续提问。

`claim_round` 先写入 `:status` 键、再写入 `:turn` 键；若两步之间恰好发生 Redis 连接瞬断，或后台结算任务遭遇二次取消，可能留下「`:status` 为 `streaming` 但 `:turn` 键缺失」的不完整状态。为避免会话被 409 阻塞至 600 秒 TTL 到期，`claim_round` 在读到旧值为 `streaming` 时会对 `:turn` 键补充执行一次带相同过期时间的 `SET … NX`：若 `:turn` 键已存在（确有轮次正在运行），`NX` 失败并照常返回 409；若 `:turn` 键缺失（确认为残留状态），仅有一个并发请求能通过 `NX` 成功接管当前轮次，随后清除旧 `:text` 键继续执行，其余并发请求仍收到 409。该补充检查若遇到 Redis 异常，统一按仍在运行处理并返回 409，防止同一会话并发启动两轮请求。

## 停止

等待回答期间，输入区的发送按钮切换为停止按钮。

前端点击停止时，先对当前流的 `AbortController` 调用 `abort()` 断开读取，同时请求 `POST /api/sessions/{会话id}/abort`（携带当前 `turnId`，未携带时后端按当前运行轮次处理），随后通过 `/partial` 与线程刷新读取服务端写入数据库的最终状态。

后端 `abort_session_reply` 收到停止请求后按三步处理：

1. 先在 Redis 写入 `:stop` 停止标记（值为轮次编号，TTL 60 秒），再取消本进程内正在运行的流中继任务。先写入标记是为了兼容停止请求早于对话请求到达服务端的乱序情况。
2. 在后台异步调用上游 `POST {访问地址}/v2/chat/stop` 通知 FastGPT 停止工作流，并轮询上游生成锁直至释放（见下文），两步均不阻塞停止接口返回。该停止任务会登记在当前会话上（`wait=True`），若用户停止后立即发起重试或继续提问，新一轮请求会先等待该停止任务完成。
3. 最多等待 2 秒供本地流中继任务完成取消与状态持久化，确保前端紧接着刷新消息列表时能直接读取到已更新的 `aborted` 状态和已生成的部分正文。中继任务被取消时会在 `done` 帧中写入 `status: aborted, reason: stop`。

停止标记用于处理两条请求乱序到达的场景：若对话请求刚发出即被取消（例如对话请求新建连接较慢，而停止请求复用空闲连接先到达），停止请求到达时后台流任务尚未创建，仅靠取消内存任务无法命中目标。借助按轮次编号记录的 `:stop` 键，后到达的对话请求在 `claim_round` 占用成功后检测到自身编号已被标记停止，便会跳过上游调用，直接将提问和 `aborted` 状态写入 `message` 表，并在流内返回 `status: aborted, reason: stop, bytes_sent: 0` 的 `done` 帧。

刷新页面或关闭标签页只断开浏览器的 SSE 连接，不触发停止接口；后端会继续接收上游回答并写入 Redis 和数据库，用户回到页面即可续读。

启动新一轮请求前必须等待上游上一轮完全结束，原因有两方面：第一，上游 v2 工作流在每轮启动时会先清除 Redis 停止标记，迟到的停止请求可能误停新一轮；第二，FastGPT v4.17.4 起为单场会话引入了生成锁，若上一轮尚未释放生成锁就发起新一轮请求，上游会在流内返回 `chatIsGenerating` 错误。由于 v4.17.4 的停止接口在写入停止标记后立即返回、不等待工作流结束，后端在发送停止请求后会每 200 毫秒调用一次 `core/chat/history/getHistoryStatus`，直至 `chatGenerateStatus` 不再为 `0`（生成中），最多等待 5 秒，查询异常时直接放行。需要等待完成的停止任务（包括用户主动停止、流中途失败后自动补发的停止请求）会登记在会话状态中，`relay_turn` 在登记提问后、请求上游前调用 `stopping.wait_for_stop`（最多等待 7 秒）等待其结束。该等待过程位于后台流任务内部，不阻塞 `/api/chat` 返回响应头，等待期间若用户再次触发停止也能立即响应取消。

流式传输中途失败（超时或连接异常）结束时，后端同样会在流结束后向上游补发 `v2/chat/stop`（`wait=True`），防止上游工作流在后台继续运行并消耗模型额度。

## 附件上传、分块存储与轮次绑定

对话附件（图片与文档，单轮上限 3 个、单文件上限 500 MB）由本仓库后端同时持久化至本地 PostgreSQL 并转发至上游 FastGPT（上游协议见 [FASTGPT_API.md](FASTGPT_API.md)「聊天图片与文档上传」）：

- **原始二进制流上传与前置鉴权**：`POST /api/sessions/{会话id}/attachments?filename=...` 直接读取原始请求体字节流（`request.stream()`），不使用 `multipart/form-data` 的 `UploadFile`。由于 Starlette 解析 `UploadFile` 会在进入路由函数执行登录校验前先把整个文件写入 `/tmp` 临时磁盘，改用原始流可在读取任何请求体字节前先行完成 `login` cookie 与会话归属校验、文件名清洗、扩展名核对与 `Content-Length` 检查。
- **元数据与 4 MB 定长分块隔离存储**：数据库通过 `attachment` 与 `attachment_chunk` 两张表存储附件（ORM 模型 `ChatAttachment`、`ChatAttachmentChunk`，定义在 [server/src/server/db/models.py](../server/src/server/db/models.py)）。`attachment` 表保存会话 ID、绑定的 `turn_id`（上传完成时先置空）、轮次内顺序 `position`、分类 `kind`（`image` / `document`）、文件名、`content_type`、`size_bytes`、仅服务端内部使用的上游对象键 `upstream_key`，以及开启 `deferred` 延迟加载的图片低分辨率缩略图列 `thumbnail`；文件本体按 4 MB 定长切块存入 `attachment_chunk` 表（外键 `ON DELETE CASCADE`）。常规历史消息读取仅查询 `attachment` 的轻量元数据列，不读取缩略图与文件分块，单进程内存峰值保持恒定。
- **图片自动转码与鉴权预览接口**：图片仅开放常规位图（`.jpg`、`.jpeg`、`.png`、`.gif`、`.bmp`、`.webp`，单张上限 80 MB、像素上限 5000 万）及 `.heic` / `.heif`（排除 `.svg`）。常规位图保留原始字节流以维持题目文字清晰度与动图效果，`.heic` / `.heif` 由后端自动转码为 `.jpg` 或 `.png`；所有图片额外生成一张最大边 320px 的 WebP 缩略图。前端仅通过 `GET /api/attachments/{附件id}/thumbnail` 与 `GET /api/attachments/{附件id}` 读取当前登录账号名下的图片（附带 `ETag` / `304` 与 `Cache-Control: private, max-age=86400`，原图按 4 MB 分块流式输出）；文档（含 `.html` 等 26 种格式）仅在界面显示文件胶囊，不提供同源内联读取接口。
- **对话绑定与临时对象过期补传**：`POST /api/chat` 的 `ChatRequest` 支持 `attachmentIds`（最多 3 个不重复 UUID），允许在有附件时 `message` 为空字符串。后端在抢占轮次锁前先核验所有附件均属于当前 `chatId`（且 `upstream_key` 路径中的第 3 段应用 ID 与第 5 段会话 ID 严格匹配，防止共用 API key 下跨学生会话引用文件）；若某附件尚未经历过正常完成的轮次且距上传已满 50 分钟（接近上游 `MongoS3TTL` 的 1 小时临时过期时间），后端自动从本地 `attachment_chunk` 流式补传一次上游并刷新 `upstream_key`。抢占轮次成功后将附件的 `turn_id` 与 `position` 正式绑定至本轮。后台定时清扫任务每 10 分钟顺带删除上传超过 2 小时仍未绑定 `turn_id` 的中断残留记录。

## 重试与编辑重发

失败轮次的重试、已停止轮次的重试以及最后一轮提问的编辑重发，在协议层共用同一个入口：`POST /api/chat` 传入可选字段 `retryOf`（被替换的旧轮次编号），同时用新生成的 `turnId` 开启新一轮。后端不限制旧轮次原先是失败、已停止还是已完成。前端界面层的按钮与回滚逻辑见 [MESSAGE_ACTIONS.md](MESSAGE_ACTIONS.md)。

后端在启动新一轮前先处理附件绑定，再调用 `_clear_failed_turn` 清理本地和上游的旧轮记录：

- 附件由 `attachment_store.commit_turn_attachments` 在抢占轮次后、调用 `_clear_failed_turn` 之前统一处理：保留在本次 `attachmentIds` 中的旧附件连同编辑时新上传的附件迁移绑定至新 `turnId` 并更新顺序；属于 `retryOf` 但未包含在本次 `attachmentIds` 中的旧附件（用户在编辑时移除的附件）从 `attachment` 表删除并级联清理其二进制分块。
- `_clear_failed_turn` 本地删除 `message` 表中属于 `retryOf` 的提问与回答两行，随后在上游侧调用一次 `DELETE core/chat/record/delete`，请求体传入 `contentIds: [retryOf]`。FastGPT v4.17.4 在工作流启动前即已预先创建该轮的提问和回答两条记录，两条记录的 `dataId` 均等于传入的 `responseChatItemId`（即本轮编号）。因此按该编号执行一次删除，即可完整清理已完成、中途停止或报错仅留空回答的轮次记录，且不影响其他轮次。若该编号在上游不存在，接口同样返回成功。
- 上游删除失败时仅记录一行警告日志，新一轮请求继续执行；删除成功后同步清除本地有效期 5 秒的上游历史缓存。

流意外断开时前端 `streamReply` 仅在向 `/partial` 探测明确收到 404（服务端确认该轮未在运行）或请求未送达服务端（`not-started`）时，才用同一个 `turnId` 自动重发一次（后端幂等保证已结束的轮次只会返回空流）；若 `/partial` 返回 200（仍在运行）或网络错误（状态未知），一律不自动重发，避免重复生成。

## 刷新续传与断流恢复

回答生成期间，后端每收到一块正文就追加写入 Redis 的 `:text` 键。`GET /api/sessions/{id}/messages` 返回完整会话消息时，由 `history.merge_current_turn` 把数据库 `message` 表与 Redis 当前轮次按 `turn_id` 合并：表中已结束的轮次直接使用表内数据；表中状态仍为 `streaming` 且与 Redis 当前 `turn_id` 一致时，合并填入 Redis 进行中回复缓存内已生成的部分正文；表中状态为 `streaming` 但 Redis 已无该轮数据时，返回给前端的展示状态标为 `failed`（当表中尚无该轮行时，补提问分支按 `turn_id` 判断最后一条用户消息是否已存在，避免重复展示同一轮提问，同时兼容仅有附件、无提问文字的情况）。

`GET /api/sessions/{id}/partial`（`read_session_partial`）用于查询当前会话是否存在正在生成的轮次：

- Redis 状态为 `streaming` 时返回 HTTP 200，正文为 `{"status": "streaming", "text": "…", "turn_id": "…", "question": "…", "attachments": […]}`。
- 已完成、已失败、已停止或键不存在等所有非运行状态，统一返回 HTTP 404，提示前端直接读取数据库获取最终结果。
- Redis 连接失败时返回 HTTP 500，供前端区分「服务端确认当前无运行中轮次（404）」与「暂时无法查询状态（500）」。

前端将 `/partial` 探测封装为 `probePartial`（[src/api/partial.ts](../src/api/partial.ts)），归纳为四种结果：`streaming`（200，附带已生成的部分正文，继续每 500 毫秒轮询）、`idle`（404，调用 `refreshThread` 从数据库同步最终结果）、`unauthorized`（401，转入会话过期处理）、`unreachable`（5xx 或网络错误，保留界面已接收的文本并显示连接异常警示框）。

## 消息历史存储与旧会话回填

所有对话消息都持久化在本仓库 PostgreSQL 的 `message` 表（ORM 模型 `ChatMessage`，定义在 [server/src/server/db/models.py](../server/src/server/db/models.py)），每条提问和回答各占一行，记录角色、文本、`turn_id`、状态、回答评价 `feedback` 和递增序号 `seq`。

- 模型推理时的上下文仍由 FastGPT 按 `chatId` 自行截取最近 6 轮；前端页面渲染的消息列表直接查询本地 `message` 表（本机 PostgreSQL 单次查询实测中位耗时 0.30 毫秒）。即使上游历史被清空或上游暂时故障，用户仍能查看以往对话。若本地数据库自身不可用，接口直接返回 503，不把数据库故障伪装成空会话。
- 数据库写入不放在流式转发循环内：一轮开始时在一个事务里插入提问和空回答两行（`begin_round`，初始状态 `streaming`）；流式传输期间仅写入 Redis；一轮结束时由独立后台任务 `settle_round` 在一个事务里把最终文本和结局状态写回这两行（`finish_round`），不受流任务取消的影响。
- 在引入 `message` 表之前创建的旧会话，首次被打开时由 `history.backfill_session` 从上游拉取一次历史并写入本地表，后续读取均直接访问本地表；也可在 `server/` 下手动运行 `uv run python -m server.chat.backfill` 批量补录从未重新打开过的旧会话。回填写入 `message` 表的旧消息都会带有非空 `turn_id`（上游记录没有合法 UUID 时会本地生成随机 UUID）；前端在续传定位和隐藏点赞点踩按钮处仍保留了对 `turnId` 为空的兼容处理。

## 异常中断遗留的 streaming 行处理

如果服务进程在一轮生成途中崩溃或被强制终止，`message` 表里会留下 `status = 'streaming'` 的行。系统在读取和启动两个时机清理：

- 查询消息列表时（`history.merge_current_turn`），若表中某行状态为 `streaming`，但 Redis 中无对应的进行中轮次，接口在返回给前端的数据中将其标记为 `failed`，前端随即显示「消息生成失败」与重试按钮，避免界面持续停留在等待思考气泡状态。
- 服务启动时（`lifespan.py`），在单进程部署前提下不存在正在运行的轮次。启动流程会执行 `chat.messages.fail_stuck_rounds` 将表中残留的所有 `streaming` 行批量更新为 `failed`，同时调用 `reply_store.clear_leftover_round_keys`（扫描 `h2botapp-chat:` 下 `:status`、`:text`、`:turn`、`:stop` 四类键并删除，清理失败时仅记录警告日志且不阻塞启动），避免进程重启后 600 秒内 `/partial` 仍误报 200。

`:status`、`:turn`、`:text` 三个 Redis 键的过期时间均取自必填环境变量 `REDIS_KEY_TTL_SECONDS`（`.env.example` 中示例值为 600 秒），每次追加正文块（`append_chunk`）和结束标记（`mark_finished`）时都会刷新 TTL；`:stop` 键固定 60 秒过期。上游实测最长单轮静默约 23 秒，远小于 600 秒；极端情况下若一轮静默超过 600 秒导致 Redis 键提前过期，并发限制和同编号幂等会失效，同编号重发将走 `begin_round` 清理旧行后重新生成。

## 状态词表

[server/src/server/chat/status.py](../server/src/server/chat/status.py) 统一定义 `streaming`、`completed`、`failed`、`aborted` 四个状态常量，供数据库 `message.status`、`turn_summary` 日志行以及 SSE `done` 帧共用。

唯一的历史兼容映射在 `chat/reply_store.py` 内部：Redis `:status` 键在线上把正常完成存为字符串 `"finished"`，`reply_store` 在读写边界处将其与 `completed` 互转，模块外部不再出现 `"finished"`。

## 降级与超时

- 进行中回复缓存属于可降级能力，Redis 读写报错时 `reply_store._tolerate` 只记录警告日志，不中断对话流，前端状态检查检测到后会在输入区上方显示服务降级提示。Redis 客户端采用异步 `redis.asyncio`，连接与读写超时均设为 2 秒且关闭自动重试，单次慢请求只挂起当前协程，不会阻塞整个事件循环。
- `GET /api/status` 返回 `{"database": "ok"|"unavailable", "reply_store": "ok"|"unavailable"}`，无需登录，携带 `login` cookie 也不会触发令牌续期。前端每 30 秒轮询一次，并在标签页切回前台或网络恢复时主动探测。
- `chat/history.py` 中的进程内缓存 `records_cache`（有效期 5 秒）目前仅在旧会话首次打开触发 `backfill_session` 时可能命中；常规 `GET /api/sessions/{id}/messages` 直接查询本地数据库，不经过该缓存。重试删除上游记录后仍会调用 `records_cache.pop` 清除对应缓存项。
- 旧会话首次回填和提交点赞点踩反馈在遇到上游报错时统一返回 HTTP 502。删除会话（`api/sessions.py` 的 `delete_session`）是例外，采用「先删除本地数据库记录、再删除上游历史」的顺序，上游删除失败时仅记录警告日志并仍向前端返回 204，避免本地已删除的会话在界面上提示删除失败。
- 请求上游 FastGPT 时（[server/src/server/upstream/client.py](../server/src/server/upstream/client.py)），TCP 连接超时设为 10 秒，读取超时默认 30 秒（可通过 `.env` 的 `FASTGPT_READ_TIMEOUT_SECONDS` 调整，同时约束首个字节等待和相邻两块数据之间的最大间隔）。

## 单进程前提

运行中流任务表（`chat/streaming/registry.py` 的 `running`、`settle_tasks`）、停止任务等待表（`chat/streaming/stopping.py` 的 `stop_tasks`、`pending_stops`）以及登录态推送总线（`auth/pushbus.py`）全部保存在单进程内存中；启动时的残留 `streaming` 行与 Redis 轮次键清理、每 600 秒一次的过期令牌清扫也都按单进程无锁运行设计。因此生产启动 uvicorn 时不能添加 `--workers` 多进程参数（见 [server/AGENTS.md](../server/AGENTS.md)「边界」）。

## 设计要点

改动流式链路时需保持以下不变量：

- 同一个 `turnId` 绝不触发第二次上游生成，依靠编号幂等抵消重复点击与断线重发。
- 停止标记按 `turnId` 写入 Redis，确保停止请求与对话请求无论谁先到达服务器都能生效。
- 流中途报错或超时后也要向上游补发 `v2/chat/stop`，避免上游工作流在后台继续运行并消耗额度。
- 页面展示的历史消息以本地 `message` 表为准，不依赖上游历史接口在线。
- 浏览器断开 SSE 连接（刷新或关闭标签页）不等于用户点击停止，后台继续接收完本轮回答并写入数据库。
- 流内通过 `done` 帧显式传递结局，前端解析器逐帧容错，单行损坏的 JSON 不影响后续帧，格式不合法的 `done` 帧直接丢弃。

## 已知限制

- 用户点击停止或流式传输中途中断时，上游通常已将该轮提问写入其历史记录表。若用户未对该轮执行重试或编辑重发，直接发送了下一轮新提问，该条无有效回答的旧提问便会保留在上游的 6 轮上下文窗口内且后续不再被清理（本地 `message` 表则完整保留该轮提问、已生成的部分正文与停止状态）。
- 流式传输中途断开时 `done` 帧已即时返回 `failed`；若随后与上游历史核对确认上游已完成全文生成，数据库状态会更新为 `completed`，刷新页面后将直接显示完整回答。
- 受上游答案审查工作流限制，后端无法从 FastGPT 获取逐字流式输出，渐进阅读效果由前端打字机播放组件在浏览器侧完成（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「打字机播放」）。

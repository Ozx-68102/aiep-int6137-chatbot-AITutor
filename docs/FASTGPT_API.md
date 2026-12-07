# FastGPT v4.14.5：接口与行为实测

本文件记录上游 FastGPT（v4.14.5 基线）经源码核对与实际调用验证过的接口行为。版本基线和拉取单个源码文件的命令见 [server/AGENTS.md](../server/AGENTS.md) 的「FastGPT 的版本基线」；本仓库自身的流式中继、停止、重试和 `message` 表设计见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)。

## 停止机制

上游工作流根据 `apiVersion` 决定如何判断停止（源码 `packages/service/core/workflow/dispatch/index.ts`）：

- v2 检查 Redis 里的标记键 `agent_runtime_stopping:{appId}:{chatId}`（TTL 60 秒，调度器每 100 毫秒轮询一次），该键由 `POST {访问地址}/v2/chat/stop` 写入，工作流不检查客户端 HTTP 连接是否断开。
- v1 只看客户端连接是否断开（`res.closed || res.errored`），不读取上述 Redis 标记键。

每轮工作流启动时，调度器都会先删除停止标记（源码注释 `"Remove stopping sign"`）。如果上一轮的停止请求晚到，新开的一轮会被自己刚写下的标记误停。因此主动叫停后、开启下一轮之前，需要等待停止生效。v1 靠连接断开状态判断，不存在这个问题。

`POST {访问地址}/v2/chat/stop` 的实测行为（2026-10-31 验证，当前部署支持 API key 鉴权）：

- 请求体为 `{appId, chatId}`，鉴权走 `authChatCrud`。
- 接口写入上述 Redis 标记后，每 50 毫秒轮询一次、最多等待 5 秒让工作流结束（`waitForWorkflowComplete`，源码 `packages/service/core/workflow/dispatch/workflowStatus.ts`），标记被工作流清除或超时后返回。
- 响应外层包裹 FastGPT 统一结构 `{"code":200,...,"data":{"success":true}}`，是否成功看 `data.success`。
- 因为该接口自身最多阻塞 5 秒，调用方发出请求后不应同步阻塞等待其返回。

在 v2 接口上仅断开连接无法停住上游。2026-10-31 用同一句提问「写一篇 800 字左右的短文」在第 2 秒点停止做过对照：

| 处理方式 | FastGPT 历史里保存的该轮结果 |
|---|---|
| 调用 `v2/chat/stop` | 提问 22 字，回答 1 字（回答节点未继续生成） |
| 只断连接，不调停止接口 | 提问 22 字，回答 684 字（后台把整篇写完了） |

不调停止接口时，上游会继续跑完整个工作流并消耗模型额度；流中途发生读超时或断连时同样如此，上游写完的记录还会滞后写入它的历史表。

2026-10-31 之前本仓库曾使用 v1 接口，当时在生成第 1 秒调用 `v2/chat/stop` 连续测试 4 次，工作流全部照常跑完并返回 `[DONE]`，停止接口耗时（0.98、5.19、5.32、6.17 秒）只是跟着工作流自然结束的时间走，证实 v1 不读停止标记。切到 v2 后统一改为调用 `v2/chat/stop`。对话请求与停止请求的并发先后处理见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「停止」一节。

上游 v4.14.5 没有查询「某一轮是否仍在运行」的接口（2026-11-01 核对全部 chat 路由）：运行进展只通过流内的节点状态事件发出，`waitForWorkflowComplete` 仅供停止接口内部使用。因此服务端只能靠读超时（`FASTGPT_READ_TIMEOUT_SECONDS`，见 [TECH.md](TECH.md)）避免无限等待。

## v1 与 v2 对话接口

对比 `projects/app/src/pages/api/{v1,v2}/chat/completions.ts` 源码，两个文件除两处差异外基本相同：一是传给调度器的 `apiVersion`（决定停止方式），二是节点运行明细是在执行过程中写入还是结束时统一写入。请求体结构、消息解析、历史拼接、将 `responseChatItemId` 存为回答记录的 `dataId` 以及 SSE 文本帧格式均一致。两个接口也都要求应用发布为工作流 v2 版本（`app.version !== 'v2'` 时报错「您的工作流版本过低」）。

- `detail: false` 时，v1 与 v2 返回的帧序列一致（开头换行帧、整块答案帧、结尾换行帧、结束标志帧、`[DONE]`，共 5 帧，2026-10-31 实测）。
- `detail: true` 时，v2 额外发出一组命名事件：`flowNodeStatus`（当前执行到的节点名，如「準備動畫和動手活動」）、`flowNodeResponse`（各节点的输出明细与耗时）、`updateVariables`、`workflowDuration`、`fastAnswer`。当前内部部署已开启运行状态输出，后端从中提取 `flowNodeStatus` 转发为前端思考气泡下方的进度帧。
- v2 会把节点输出一并存入上游历史记录，单条记录体积变大，`getPaginationRecords` 返回体里会多出 `responseData` 字段。

本仓库自 2026-10-31 起固定调用 v2 接口。若在 v1 与 v2 之间切换，停止机制必须同步调整，否则停止功能会失效。

## 历史与上下文

模型能看到多少轮历史对话由上游工作流节点配置决定（2026-11-01 源码核对加实测）：

| 控制项 | 决定方 | 本仓库能否修改 |
|---|---|---|
| 模型读取的历史轮数 | 上游 AI 对话节点的 `history` 参数（默认 6 轮） | 不能，需由 FastGPT 工作流维护者调整 |
| 上下文窗口内放哪几轮 | 调用方（仅在不传 `chatId`、自行传完整 `messages` 时） | 技术上可行，但会导致同一场会话在上游被打散，停止接口也无法定位 |
| 前端页面展示的历史消息 | 本仓库自己的 PostgreSQL `message` 表 | 完全由本仓库控制 |

v4.14.5 源码逻辑如下：

- `v2/chat/completions.ts` 中，`getChatItems({chatId})` 按 `chatId` 查询上游数据库里的历史（`chatId` 为空则返回空），随后 `concatHistories(histories, chatMessages)` 将上游历史与请求体中的 `messages` 合并。
- 传入非空 `chatId` 时，FastGPT 只取请求体 `messages` 数组的最后一条作为本轮用户提问，数组前面的元素全部忽略；只有不传 `chatId` 时才完全使用请求体里的 `messages` 构造上下文。
- 不传 `chatId` 自行拼接上下文在本项目不可行：上游会为每次请求生成随机 `chatId`（`saveChatId = chatId || getNanoid(24)`），导致同一场会话在上游拆成零散的单轮记录，而且停止接口（必填 `{appId, chatId}` 并校验归属）也将失去固定 `chatId`。
- `packages/service/core/workflow/dispatch/ai/chat.ts:83` 中节点参数默认 `history = 6`；`packages/service/core/workflow/dispatch/utils.ts:97` 的 `getHistories` 会保留全部 System 消息，其余对话只截取最后 `history * 2` 条。

上游从数据库读取的条数与真正送给模型的条数是两个值（2026-11-01 实测确认）：`getMaxHistoryLimitFromNodes` 算出的 `limit`（默认 `max(10, 节点配置值) × 2`，即 20 条、10 轮）只是查询数据库时的预留余量；送进模型的上下文仍按 `history × 2` 截取最后 12 条（6 轮）。从上游数据库取出的历史与请求体 `messages` 传入的消息合并后一起按该窗口截断，因此即使传入 7 到 10 轮，模型也只看到最后 6 轮。修改上游节点的 `history` 参数会同时改变这两个数值。

请求体传入 `responseChatItemId` 时，FastGPT 会把它存作本轮 AI 回答记录的 `dataId`（同一 `chatId` 下须唯一）。2026-10-30 实测传入 `responseChatItemId=turn-test-0001`，再调 `getPaginationRecords` 读回，AI 回答记录的 `dataId` 即为该值，而用户提问记录的 `dataId` 由 FastGPT 自行生成（20 多位随机字符串）。本仓库借此把轮次编号绑定到上游回答记录上。

`core/chat/record/getPaginationRecords` 的返回字段固定，不支持按字段筛选；v2 下每条记录包含 `responseData`，本仓库回填旧会话时只取 `value[].text.content`。该接口分页返回整场会话的全部历史记录，不受模型上下文 6 轮窗口的截断限制。

项目定下的分工（2026-11-01）：模型上下文交由 FastGPT 按 `chatId` 拼接；用户界面看到的历史由本仓库的 `message` 表自行保存并提供（见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「这一轮的历史从哪儿来」）。

## 删除记录

- `DELETE {访问地址}/core/chat/history/delHistory?chatId={会话id}&appId={应用id}`：把整场会话标记为软删除，清空该会话在上游的全部上下文，不支持只删其中一轮。传入不存在的 `chatId` 也会返回 HTTP 200（`{"code":200,...,"data":null}`，2026-10-26 实测）。
- `POST {访问地址}/core/chat/item/delete`：按 `dataId` 软删除单条消息记录（写入 `deleteTime`），请求体为 `{appId, chatId, contentId}`，源码位于 `projects/app/src/pages/api/core/chat/item/delete.ts`（官方文档未列出，鉴权走 `authChatCrud` 并支持 API key）。删除后 `getPaginationRecords` 不再返回该条；传入不存在的 `contentId` 同样返回 HTTP 200（2026-10-31 实测；高版本文档中的 `core/chat/record/delete` 在 v4.14.5 中不存在）。

重试或编辑重发时，本仓库利用 `core/chat/item/delete` 删除上游对应的回答记录及其前一条提问记录，匹配规则见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「重试与编辑重发」。

## 点赞与点踩

`POST {访问地址}/core/chat/feedback/updateUserFeedback`（2026-11-04 核对 v4.14.5 源码 `projects/app/src/pages/api/core/chat/feedback/updateUserFeedback.ts` 与 `packages/global/openapi/core/chat/feedback/api.ts`，2026-11-05 实测验证）：

- 鉴权走 `authChatCrud`（`authApiKey: true`），后端凭现有的 API key 即可调用。
- 请求体为 `{appId, chatId, dataId, userGoodFeedback?, userBadFeedback?}`。其中 `dataId` 为 AI 回答记录的 ID，即本仓库传给上游的轮次编号。两个反馈字段均为可选字符串：源码对传入的字段执行 `$set`，对未传入（`undefined`）的字段执行 `$unset`。因此点赞只传 `userGoodFeedback`（会自动清除点踩），点踩只传 `userBadFeedback`，取消反馈则两个字段都不传。
- 响应结构为 `{code: 200, ..., data: {}}`，根据 `code` 判断是否成功；接口只更新上游会话与日志表的反馈统计。
- 该接口位于 `core/chat/feedback/` 下，`v2/chat/` 目录只有 `completions` 和 `stop`。同目录下的 `adminUpdate`、`getFeedbackRecordIds`、`updateFeedbackReadStatus` 等运营接口本项目未用到。
- 2026-11-05 实测验证：新建测试会话完成一轮问答后，依次发送 `{userGoodFeedback: ""}`、`{userBadFeedback: ""}`、`{}`，三次均返回 HTTP 200 且 `code: 200`，随后调用 `delHistory` 清理测试会话。
- 2026-11-05 实测还发现一处写入延迟：对话流刚收到 `[DONE]` 的瞬间立即调用 `updateUserFeedback` 会收到上游 500，因为上游把回答记录写入数据库有数秒延迟，此时按 `dataId` 还查不到记录；等待约 6 秒后再调即返回 200。实际页面里用户在阅读回答后点击按钮一般已过数秒；若恰巧撞上延迟，后端路由（`server/src/server/routes/sessions.py` 的 `update_feedback`，底层调用 `server/src/server/upstream/feedback_api.py`）会返回 502「反馈没送到，稍后再试」，前端回退按钮选中状态。

## 流式行为

即使请求传入 `stream: true` 且响应头为 `text/event-stream`，上游也是生成完整个回答后再一次性发出正文（2026-10-29 首次实测，2026-11-04 复测确认）：

- `detail: false` 时，约 0.3 秒先收到一个仅含换行符的事件，随后静默 2 到 5 秒（长回答可达十余秒至 23 秒），接着整段答案在一帧（偶尔拆成相隔约 0.4 秒的两帧）内全部到达，最后是结尾换行帧、`finish_reason` 和 `[DONE]`。首帧在 0.3 秒内到达，说明停顿发生在上游（`maas.eduhk.hk`）工作流等待全文生成期间，不是中间反向代理积压了响应。
- `detail: true` 时，响应头约 0.19 秒到达，正文同样在 `fastAnswer` 事件里整块送达，不会变成逐字输出。区别在于静默等待期间上游会持续推送命名事件：`flowNodeStatus`（`{name, status}`，每轮约 10 到 14 条）、`flowNodeResponse`（单条可达 11.7 KB，含 `historyPreview` 和 `codeLog`）、`fastAnswer`、`updateVariables`（含 `academy_lesson_id`、`academy_progress`、`cls` 等学生相关变量）、`workflowDuration` 和 `answer`（承载 `finish_reason` 与 `[DONE]`）。一轮短问题合计 30 到 50 条事件，约 55 KB。本仓库对这些事件的转发与过滤规则见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「上游整块返回答案」。

2026-11-05 导出该应用的工作流定义（「v28 with anime expert」，共 38 个节点、72 条连线）核实了整块返回的成因。v4.14.5 没有独立的「流式输出」开关，能否逐字输出取决于工作流连线结构，该工作流有三个环节决定了它只能整块输出：

1. 教师回复按渠道由 `rAnim`（文字加动画）、`rStream`（纯文字）或 `rVoice`（语音）三个 AI 对话节点之一生成，但三者的 `answerText` 输出都被下游代码节点 `P`（準備動畫和動手活動）与 `Vrender`（Append validated visual after teacher reply）引用。按 FastGPT 调度规则，AI 节点的输出一旦被下游节点引用，就不会在生成时直接向外流式输出，以免与最终拼装结果重复。
2. 最终文本由代码节点拼装后交给「指定回复」节点输出（`replyAns` 输出 `{{$P.reply$}}`，`Vanswer` 输出 `{{$Vrender.reply$}}`，另有 `preAns` 和 `aSimOffer`），指定回复节点本身就是整块输出。
3. `P` 与 `Vrender` 会在发出前检查回复正文和 SVG 动画标签（含坐标与文字）是否直接把题目答案透露给学生，命中时拦截或替换为提示语。这项审查必须拿到完整文本才能执行。若强行改成 AI 节点直出逐字流，就必须拆掉审查环节并影响所有渠道。维护者据此决定保留上游工作流不动，由前端通过打字机播放实现渐进阅读体验（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「打字机播放」）。

## 杂项

- 上游没有单场会话的分享接口（2026-10-26 与 2026-10-31 核对文档及 v4.14.5 源码）：围绕单个 `chatId` 的接口只有列出会话、改标题、改置顶、删除会话、取基本信息、取消息记录、取运行详情、删单条记录以及提交点赞点踩。FastGPT 文档里的「分享」指发布渠道里带 `shareId` 的免登录应用窗口链接，打开的是整个应用，不是某一场具体会话。会话置顶状态也只保存在本仓库自己的数据库中，不调用上游置顶接口。
- 工作流内包含「有沒有上載題目圖／檔案？」和「Append validated visual after teacher reply」等节点：上游回答中内嵌的 Base64 SVG 教学图和 `echarts` 图表已在前端支持渲染（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)）；学生侧上传题目图片或文件的入口目前未做。
- 开场欢迎语存放在上游应用配置顶层的 `chatConfig.welcomeText` 中，不在聊天历史表里（2026-11-06 核对工作流导出文件确认 38 个工作流节点均未引用它）。FastGPT 自带网页端在浏览器本地渲染这段欢迎语，不写入历史表（例如界面上显示欢迎气泡加一轮问答时，记录条数仍为「2 筆記錄」），因此 `getPaginationRecords` 和模型上下文里都没有欢迎语。v4.14.5 没有供外部读取 `chatConfig` 的接口，本项目前端直接内置了与上游 `chatConfig.welcomeText` 一致的繁体中文欢迎气泡（显示规则见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「新会话欢迎语」）。

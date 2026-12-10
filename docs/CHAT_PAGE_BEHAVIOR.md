# 聊天页面行为

聊天前端在运行时的主要交互规则包括滚动贴底、思考气泡与节点进度、打字机渐进播放（含内嵌 SVG 图片和 ECharts 图表）、新会话欢迎语、输入与按会话草稿、断线轮询与网络恢复、请求超时重试、错误边界、标签页标题与语言标注、多标签页同步、读屏与键盘焦点管理、会话过期时的原页保留状态，以及首次登录强制改密拦截。

SSE 帧协议与后端轮次状态见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)；气泡下方脚注的按钮、状态提示与编辑重发规则见 [MESSAGE_ACTIONS.md](MESSAGE_ACTIONS.md)；全站提示的位置与配色规则见 [UI_WARNINGS.md](UI_WARNINGS.md)。

## 滚动跟随与回到底部

[ChatMain.tsx](../src/components/chat/ChatMain.tsx) 里的消息滚动容器按距离底部的像素判断跟随状态：

- 滚动条距离底部 48px 以内视为贴底。处于贴底状态时，消息内容增长会自动滚动到底部；用户手动向上滚动超出 48px 后立即停止自动跟随。
- 未贴底时，消息区底部居中显示圆形「回到底部」按钮（`btn btn-circle btn-ghost bg-base-100 shadow` 加 lucide `ArrowDown`，`aria-label` 与 `title` 使用 `backToBottom` 词条）。点击后直接滚动至底部，不使用平滑滚动，避免平滑滚动途中的中间位置将贴底状态误判回未贴底。
- 切换会话时，`App` 通过 `key` 重新挂载整个 `ChatMain`，贴底状态随之重置。

## 等待气泡与进度显示

发出提问后、首个回答正文字节到达前展示的三个点思考气泡（[ThinkingBubble.tsx](../src/components/chat/ThinkingBubble.tsx)）：

- 气泡容器带 `role="status"`，`aria-label` 按当前界面语言播报「正在思考」。
- 收到后端转发的 `event: progress` 帧后，上游工作流节点名称原样显示在思考气泡下方，不做多语言映射（2026-11-05 维护者确定：目标用户为香港本地小三学生，上游自带的繁体节点名可直接使用）；首个进度帧到达前气泡下方不显示文字，只保留三点加载动画，`text.thinking`（「正在思考」）仅写入气泡 `aria-label` 与外部 `sr-only` 状态区供读屏播报。
- 进度文字按会话保存在 `progressBySession`（[use-turn-engine.ts](../src/hooks/use-turn-engine.ts)），只保留当前会话最新收到的一条节点名。首个正文增量到达、流结束或发送流程进入 `finally` 时清空该会话的进度文字；本来为空时保持原引用不变，不触发多余渲染。
- 气泡下方的节点进度文字标记为 `aria-hidden="true"`，仅作视觉展示，避免节点快速切换时打断读屏软件。

## 打字机播放

由于上游固定生成完整回答后才一次性返回（原因见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「上游整块返回答案」），前端通过 [TypewriterText.tsx](../src/components/chat/TypewriterText.tsx) 包裹 [MarkdownText.tsx](../src/components/chat/MarkdownText.tsx)，把本轮刚收到的回答渐进播放出来：

- 轮次引擎在本轮首个正文增量到达（`onDelta`）时即将消息 id 加入 `presentIds`（[use-turn-engine.ts](../src/hooks/use-turn-engine.ts)），不等待 `done` 帧才登记，避免全文先闪现一帧再从头重新播放。定时器固定每 60 毫秒推进一次；目标总时长按 `clamp(文本长度 × 15 毫秒, 1 秒, 3 秒)` 计算（短回答至少播放 1 秒，长回答最多 3 秒），换算为总步数后限制在 17 到 50 步之间。每步推进字符数为 `ceil(全文长度 / 总步数)`，每步按最新文本长度实时重算，即使上游分两帧送达也能按原定步数播放完毕；最多 50 步的上限同时将 `MarkdownText` 的重解析次数控制在低开销范围内。
- 历史记录、刷新页面恢复的消息、断线补查拉取的消息均不加入 `presentIds`，直接完整显示。本轮若以停止、失败或异常断流结束，引擎立即从 `presentIds` 移除该消息 id，组件直接派生出非播放态，停止定时器并在当帧显示已收到的全部文本。系统开启 `prefers-reduced-motion`（减弱动态效果）的用户同样不播放动画，直接显示全文。
- 模块级集合 `everStarted` 记录单次页面生命周期内已启动过播放的消息 id，切换到其他会话再切回时（`ChatMain` 重新挂载）不会重复播放；刷新整个页面后集合清空，而刷新读取的历史消息本就不进入 `presentIds`。
- 播放期间视觉渐显层设为 `aria-hidden="true"`，并在同级渲染一个 `sr-only` 的完整文本节点，使读屏软件一次性读取全文而不会每 60 毫秒重复朗读；播放结束后移除双层包装，DOM 结构与静态消息完全相同。底层 `message.text` 从初始时刻起即为完整文本，播放途中点击复制或点赞点踩获取的均为全文；助手气泡触发错误边界降级时，会先经 `degradedText` 剔除内嵌 SVG Base64 和 `echarts` JSON 后再展示纯文本正文。
- 播放期间消息数组长度不变，仅单个气泡高度每 60 毫秒增长，因此 `TypewriterText` 每步都会触发 `onReveal` 回调通知滚动容器：若当前仍处于贴底状态则继续滚动到底部，一旦用户向上滚动离开贴底区间则立即停止跟随。

### 回答里的图片

上游会在部分回答正文里直接嵌入 `![说明](data:image/svg+xml;base64,…)` 格式的 SVG 教学图。前端在不新增数据库表、不发外部图片请求的前提下渲染这类内嵌图（[message-body.ts](../src/components/chat/message-body.ts)、[image-source.ts](../src/components/chat/image-source.ts)、[image-marks.ts](../src/components/chat/image-marks.ts)）：

- 整条回答先交给 Markdown 解析器定位图片语法节点，将长串 `data:` 地址替换为短占位标记，生成「播放文本」。打字机仅对播放文本按字符切片，避免在数千字符的 Base64 字符串中间截断而导致界面短暂显示未闭合的原始编码字符；依靠语法树识别也能确保代码块内作为示例出现的 `![…](…)` 不会被误判为图片。
- 方括号内的图片说明使用比正文小一号的灰字（`base-content` 加 0.6 透明度）置于图片下方。打字机播放期间先逐字显示这行图注，待整条消息的文本全部播放完毕后，图片才在对应位置渲染；历史消息、刷新恢复或开启减弱动态效果时直接同时显示图片和图注。
- 前端仅接受 `data:image/svg+xml;base64,` 开头的地址，外部链接、`png` 等其他格式一概不加载。地址先做 Base64 解码并按 XML 解析，再交给 DOMPurify 按 SVG 白名单清理并重新编码为 `data:` 地址：`<script>`、`onload` 等事件属性、`foreignObject`、`<set>`、`<animate>` 均被剔除；DOMPurify 默认保留的外部引用（如 `<image href="http://…">`、样式里的 `@import url(…)`）也会额外清除，仅保留指向 SVG 内部元素的 `url(#…)`（供渐变等使用）。解码、XML 解析或校验未通过时，仅显示图注和一行「图片无法显示」，不暴露原始地址。
- Markdown `alt` 文本非空时显式渲染为图注；`alt` 为空时不渲染可见图注，仅按界面语言将「图片」填入 `<img alt>` 作为无障碍替代文本，不回退显示地址。独占一个段落的图片渲染为 `<figure>` 加 `<figcaption>`（避免把块级 `<figure>` 嵌进 `<p>` 标签），与文字同段的内联图片保持行内元素。图片加载完成那一帧同样触发 `onReveal` 回调维持贴底跟随。
- 打字机时长计算和播放期 `sr-only` 读屏文本均基于移除 Base64 地址后的播放文本，不会朗读 Base64 编码内容；复制按钮也会将内嵌图整段剔除（见下文「复制只复制可见文本」）。

### 回答里的 ECharts 图表

上游还会通过 ` ```echarts ` 围栏代码块输出分步交互图表配置（JSON 格式，例如长方形面积网格演示）。前端按与内嵌图片一致的时机渲染（[chart-config.ts](../src/components/chat/chart-config.ts)、[chart-marks.ts](../src/components/chat/chart-marks.ts)、[EChartView.tsx](../src/components/chat/EChartView.tsx)、[message-body.ts](../src/components/chat/message-body.ts)）：

- Markdown 解析器找出语言标记为 `echarts` 的围栏代码块（缩进代码块和其他语言的围栏不受影响），整段替换为块级占位标记，使 JSON 原文不进入打字机播放文本。正文全部播放完毕后图表才在原位置挂载；历史消息、刷新恢复或开启减弱动态效果时直接显示图表。
- 围栏内容按不可信输入严格校验：必须是合法 JSON，且长度不超过 64 KB（65536 个字符）、嵌套不超过 12 层、总节点数不超过 2 万。画布内的标签 `formatter`（如坐标轴、数据标签、`markLine` 标签，在 SVG 渲染器下仅生成纯文本节点）允许使用字符串；一旦在 `tooltip` 子树下出现 `formatter` 或 `content`（默认 HTML 模式下会写入悬浮框 `innerHTML`），或出现 `valueFormatter`、`extraCssText`、`rich`、`graphic`、`toolbox` 等高风险与不支持字段，或包含 `image://`、`path://` 开头的字符串，整份配置直接拒绝渲染（不做局部静默删改，以免渲染出的图形偏离教学原意）；系列类型只允许 `scatter`、`bar`、`line`、`pie` 四种。
- `echarts` 通过动态 `import()` 拆分为独立分块（约 605 KB，压缩后约 205 KB），仅在页面首次需要渲染图表时按需下载，纯文字对话不加载该分块。仅注册上述四种图表及 `grid`、`timeline`、`title`、`tooltip`、`legend`、`markLine`、`aria` 组件，固定使用 SVG 渲染器。
- 校验未通过、分块加载失败或 ECharts 初始化报错时，气泡内仅显示一行三语本地化的灰字「图表无法显示」，不在页面上展示 JSON 源码。具体拒绝原因带 `[frontend]` 前缀输出到浏览器控制台（每条消息的同一原因仅输出一次，只记录原因说明，超长时附带字符数，不含配置原文），由 [chart-debug.ts](../src/components/chat/chart-debug.ts) 中的编译期常量 `CHART_DEBUG` 控制使用 `console.error`（为真时）还是 `console.warn`（为假时）；前端没有直接向服务端 `logs/` 写入文件的通道，代码中仅保留了 TODO，暂不为此单独新增后端日志接口。
- 图表外包一层白底卡片（`bg-base-100`、`base-300` 细边框、`0.75rem` 圆角、`0.5rem` 内边距），与灰底助手气泡区分开，标题由配置自身的 `title` 绘制。容器最大宽度 `28rem`、宽高比 4:3，通过 `ResizeObserver` 随气泡宽度变化自动缩放，首次绘制完成后调用 `onReveal` 保持贴底跟随。读屏标签优先取配置中的 `aria.label.description`，未提供时回退为「图表」。

### 复制只复制可见文本

点击助手气泡下方的复制按钮时，`copyableText`（[message-body.ts](../src/components/chat/message-body.ts)）会剔除回答里的内嵌 Base64 SVG 图片（含方括号图注）和 ` ```echarts ` 围栏代码块（含内部 JSON），只把人类可读的文字写入剪贴板（2026-11-28 维护者确定，避免粘贴出几千字符的 Base64 或大段配置 JSON）：

- 剔除逻辑复用同一套 Markdown 语法树定位，普通代码块里的示例语法不会被误删。
- 只有确实删掉了图片或图表节点时，才会把连续三个以上的换行折叠为标准段落空行并去掉首尾空白；不含内嵌图和图表的回答复制结果与原始 `message.text` 一字不差。
- 用户提问气泡的复制按钮以及普通代码块右上角的复制按钮不受此规则影响，照常复制完整原文。日后若新增其他非文本嵌入块，需同步更新 `collectImages` 和 `copyableText`。

## 新会话欢迎语

尚未发出任何消息的空白会话视图会展示一条前端合成的助手欢迎气泡（2026-11-06 维护者确定）：

- 欢迎气泡仅在新建对话状态（`composingNew`）或已确认消息列表为空（`messagesKnown` 为真且列表长度为 0）时显示；正在拉取历史消息期间（`messagesKnown` 为假）不显示，避免先闪现欢迎语再被加载出的历史消息替换。首条提问发出后欢迎气泡立即消失，已有历史消息的会话永不显示。
- 欢迎语只在前端渲染，不写入本地 `message` 表，不随 `/api/chat` 发送，也不挂载 `MessageActions` 脚注按钮。
- 气泡文字固定为繁体中文，逐字取自上游 FastGPT 应用配置的 `chatConfig.welcomeText`（原因见 [FASTGPT_API.md](FASTGPT_API.md)「杂项」），不随界面语言切换翻译。早先空白态使用的三语占位文字 `text.empty` 已移除。

## 输入

- 底部主提问框与气泡原地编辑框均设 `maxLength={8000}`，与后端 `ChatRequest.message` 的 `Field(max_length=8000)` 一致；超长请求由后端返回一句中文 422 提示，不做静默截断。
- 提问框为自动随行数增高的 `textarea`，`Enter` 发送、`Shift+Enter` 换行，并检查 `isComposing` 防止中文输入法选词回车误发。
- 回答生成期间（`pending`）输入框保持可编辑（仅在创建新会话、上传附件请求进行中或处于会话过期锁定状态时才设 `inputLocked`），方便用户提前输入下一句追问或暂存下一轮附件。`pending` 期间若输入框无文字且无待发附件，右侧显示停止按钮；一旦输入了非空白字符或添加了待发附件，停止按钮切换为禁用态的发送按钮，外层包装 `span` 在鼠标悬停时显示提示「请等待 AI 回答完毕」（`waitForReply` 三语词条；触屏设备点按外层或此时按 `Enter` 键则弹出同文案顶部 Toast）；清空输入与待发附件后停止按钮立即恢复。
- 底部输入栏的 `padding-bottom` 取 `max(1rem, env(safe-area-inset-bottom))`，配合 [index.html](../index.html) 的 `viewport-fit=cover` 避开手机底部安全区圆角；聊天气泡在窄屏下最大宽度为容器的 `85%`，`md` 断点及以上上限 `600px`（[message-class.ts](../src/components/chat/message-class.ts)）；输入框字号固定 `text-base`（16px），防止 iOS Safari 聚焦时自动放大页面。

### 图片与文件上传暂存与预览

底部主提问框与消息原地编辑框均采用 daisyUI `.textarea` 外层容器包裹的一体式结构（待发附件条在框内上方展开，无边框多行文本框与右下角的回形针上传按钮、发送/停止按钮统一收拢在同一输入外框内），并支持直接在文本框内按 `Ctrl+V` / `Cmd+V` 粘贴剪贴板截图（[attachment-rules.ts](../src/session/attachment-rules.ts)、[AttachmentStrip.tsx](../src/components/chat/AttachmentStrip.tsx)、[ImagePreviewModal.tsx](../src/components/chat/ImagePreviewModal.tsx)）：

- **按会话隔离的前端内存暂存**：选定或粘贴的文件在发送前仅保存在当前活跃会话（新建对话使用独立键 `__new__`）的内存字典中，不写入 `localStorage` 或 `sessionStorage`。切换会话或点击「创建新对话」时仅展示目标会话自身的待发列表，互不串用；刷新或关闭网页后暂存文件自然清空，删除会话或退出登录时同步释放本地 `URL.createObjectURL` 预览地址。
- **发送时才触发建会话与上传**：选文件当下不提前请求服务端建空会话。点击发送（允许仅传附件不填文字，此时新建会话默认取首个附件文件名作为会话标题）时：若处于新建对话，先创建会话并将待发列表迁移至新会话键下，再逐个调用上传接口获取持久化元数据，最后携带 `attachmentIds` 发起 `POST /api/chat`；若上传中途失败，已输入的文字和待发附件保留在当前输入框中，错误原因展示在输入区分隔线上方的白底黑字警示框内，移除问题文件后即可继续发送。
- **图片常显缩略图与点击预览、文档胶囊与悬停移除**：无论在主输入框内上方、编辑框内上方还是已发送的用户提问气泡内，图片始终渲染低分辨率缩略图（待发阶段使用本地 `blob:` 地址，历史消息加载 `/api/attachments/{id}/thumbnail`），点击缩略图即通过 `Modal` 外壳打开高清原图预览弹窗；文档渲染为带文件图标、文件名与大小的文件胶囊，不支持点击预览。在待发区与消息编辑模式下，鼠标悬停在图片缩略图或文档胶囊上时右上角浮现 `×` 移除按钮（触屏无悬停设备常显可点），已发送的历史消息气泡不显示移除按钮。
- **粘贴剪贴板截图过滤**：监听文本框 `onPaste` 时，若剪贴板同时含有 `text/html` 与非空 `text/plain`（例如从网页或表格复制的一段富文本，浏览器附带了选区渲染图），保持原生文字粘贴行为而不误判为图片附件；纯截图或复制的本地文件则提取为待发附件，无文件名的截图自动按时间戳生成 `screenshot-YYYYMMDD-HHmmss.png` 文件名。

## 未发送内容缓存与按会话草稿

前端在 `sessionStorage` 中分别保存「已点击发送但未成功送达的提问」和「输入框里正在编辑的草稿」，两者职责分开。

`h2bot-unsent`（[src/session/unsent.ts](../src/session/unsent.ts)）负责保护未送达的提问：

- 收到不带 `reason` 的 401 退回整页登录屏（`enterLogin`）时，或发送请求遇到 409 会话正忙等错误而失败时，将该条提问文本写入 `h2bot-unsent`。
- 下次登录成功（`openAccount`）时自动将暂存内容填回输入框并立即清除该键；若是在当前页面通过弹窗重新登录，输入框原有文本本就保留在原处，无暂存内容时不会覆盖。主动点击退出登录（`signOut`）成功后会清空 `h2bot-unsent`。

`h2bot-draft:{sessionId}` 与新建对话专用的 `h2bot-draft:new`（[src/session/drafts.ts](../src/session/drafts.ts)）负责按会话保存未发草稿：

- 每次击键同步写入对应的 `sessionStorage` 键，不做防抖延迟，避免切换会话或页面卸载前强制刷新待写入草稿的时序问题；遇到浏览器隐私模式限制或存储配额已满报错时静默忽略，不影响正常输入。
- 切换会话（`showSession`）、点击新建对话（`showNewChat`）以及刷新或直接打开深层链接后按 URL 恢复会话（`claimPath` 的新建对话、未找到会话、命中会话三条分支）时，各自读取对应的草稿键；若当时存在 `h2bot-unsent` 暂存内容，优先恢复 `h2bot-unsent`。
- 消息成功发出后调用 `clearDraft` 清除该会话草稿；主动退出登录时调用 `clearAllDrafts()` 清空本标签页所有草稿，收到跨标签页登出信号的其他标签页也会各自清空自己的 `sessionStorage` 草稿；被 401 强制下线时保留草稿，待重新登录后继续编辑。

## 轮询与断线补查

- [src/session/poll.ts](../src/session/poll.ts) 的 `startPartialPolling` 每 500 毫秒请求一次 `GET /api/sessions/{id}/partial`。返回 200 时将已生成的部分文本更新到界面并排入下一周期；返回 404（服务端确认已不在生成状态）或 401（登录态失效）时停止轮询，交由回调分别刷新数据库最终记录或进入会话过期流程；遇到网络错误则继续在下一周期重试。标签页切入后台（`document.hidden`）期间暂停发送请求，切回前台时立即补查一次。
- [use-service-status.ts](../src/hooks/use-service-status.ts) 每 30 秒执行一次常规健康检查，首次探测失败时不立即显示横幅，而是延迟 1.5 秒复查一次，连续失败才标记为不可达，以过滤短暂的网络抖动。监听到浏览器 `offline` 事件时立即显示服务不可用警示横幅，不等待常规轮询。监听到 `online` 事件后，前端会先保留警示横幅并主动请求 `GET /api/status` 验证服务器确实可达，确认可达后再收起横幅；验证失败时按 1 秒、2 秒、4 秒……上限 15 秒指数退避重试。每次触发 `offline` 或新的 `online` 事件都会递增内部计数器 `confirmGeneration` 使旧探测循环失效，且探测进行期间常规 30 秒定时检查与页面可见性检查均暂停执行，确保同一时刻仅有一个 `/api/status` 探测流程运行。探测成功后重置 30 秒定时器，并在 `window` 上派发 `h2bot:network-ok` 事件。
- 服务恢复在线后，`use-service-status.ts` 的 `refreshWorkspace` 重新拉回的会话列表不含各会话已加载的消息数组（每项的 `messages` 为空、`messagesKnown` 为假）。前端按会话 id 合并更新，不整表覆盖：标题和置顶时间取服务端最新值，已加载过的 `messages` 与 `messagesKnown` 保留本地已有数据（服务器上已删除的会话照常移除），避免因 `use-thread-loader.ts` 的 `loadedThreads` 已记录加载过而导致当前聊天区变成空白。
- `h2bot:network-ok` 有两处订阅方：一是 500 毫秒续传轮询，收到事件后立即结束当前等待周期并发起一次 `/partial` 请求；二是轮次引擎的断线补查 `catchUp`（[use-turn-engine.ts](../src/hooks/use-turn-engine.ts)），遍历所有仍处于等待回答状态的会话调用 `refreshThread` 同步进度（跳过当前标签页正在直接读取 SSE 流的会话，避免覆盖实时流）。
- 从上游回填的早期会话消息没有 `turnId`；若遇到等待状态的消息无 `turnId`，`applyPartialText` 退回使用 `message.id` 定位该条等待中的消息。

## 超时与重试

- [http.ts](../src/api/http.ts) 与 [failure.ts](../src/api/failure.ts) 将请求异常分为两类：请求未发出、网络断开、请求超时，或收到 5xx 响应且响应体无法解析出 JSON `detail`（如网关 502 HTML 错误页），归为传输与服务不可达错误，显示「无法连接到服务器」警示横幅；服务器返回了 HTTP 响应（如 200）但正文并非合法 JSON 或字段结构不符合接口约定，则归为响应格式错误，保留真实 HTTP 状态码，单独提示「服务器响应格式异常，请稍后重试或刷新页面」，且不显示连接中断横幅。只有纯传输失败才会触发自动重试。
- 普通 JSON 接口请求超时为 15 秒；`FormData`（头像上传）超时为 60 秒；对话附件上传（[attachments.ts](../src/api/attachments.ts)，最大支持 500 MB）单独设置 15 分钟超时（均使用 `AbortSignal.timeout`，超时归入 `TransportError`）。
- `/api/chat` 流式请求不设整轮总时长上限，改为在 [chat.ts](../src/api/chat.ts) 的读取循环里维护一个 60 秒空闲定时器，每收到任意底层字节（包括后端每 15 秒发出的 `: ping` 心跳帧）就重置计时。连续 60 秒无任何字节到达（如移动网络切换导致的半开连接）时前端主动中止读取，已收到过正文则转入 `/partial` 续传核对，未收到正文则探测该轮在服务端的状态。
- 只有幂等的 `GET` 请求默认开启传输失败自动重试（总共最多尝试 4 次，即首次请求加最多重试 3 次，间隔 300 毫秒）；`POST`、`PATCH`、`DELETE`（登录、建会话、发消息、停止、改名、置顶）默认只发一次，防止网络抖动造成重复创建或状态翻转，除非调用点显式传入 `retry: true`。

## 错误边界与降级

- [BubbleBoundary](../src/components/chat/BubbleBoundary.tsx) 包裹每条消息气泡：若某条消息触发 Markdown、KaTeX 或自定义渲染组件抛错，只有该气泡降级为纯文本（助手气泡经 `degradedText` 剔除内嵌图片 Base64 与 `echarts` JSON 后展示正文，用户气泡直接展示原文本），同会话其他消息和输入框照常工作。
- [PageBoundary](../src/components/shell/PageBoundary.tsx) 包裹在 `App` 根节点外：非消息区的渲染异常会展示整页错误提示「页面发生错误」（`pageError`）和「刷新页面」（`refreshPage`）按钮。
- `/admin` 控制台通过 `React.lazy` 和 `Suspense` 按需加载（加载占位为同底色的 `h-full bg-base-200` 空白块）。新版本发布后，若已打开的旧页面请求已被替换的旧哈希 JS 分块，Vite 会触发 `vite:preloadError` 事件；位于 `PageBoundary` 外层的 `ChunkFailureToast` 捕获该事件后弹出三语 Toast「检测到新版本，请刷新页面以更新」（`newVersionRefresh`，单次页面生命周期仅弹出一次，置于错误边界外层以确保懒加载报错进入错误边界时 Toast 依然可见）。

## 标签页标题与 html lang

[use-document-meta.ts](../src/hooks/use-document-meta.ts) 中的 `useDocumentMeta(locale, pageTitle?)` 统一维护 `<html lang="…">` 属性和浏览器 `document.title`：

- 聊天页在选中已有标题的会话时显示 `{会话名} - H^2 Bot`（会话名超过 30 个字符时截断并加省略号）；新建空白对话、无标题会话或未登录状态显示 `H^2 Bot`。
- `/admin` 控制台固定显示 `{管理员控制台本地化文案} - H^2 Bot`（`adminConsole` 词条）。
- 表单、弹窗与控制台中的行内错误提示文本通过 [failure.ts](../src/api/failure.ts) 的 `errorLang(message, locale)` 标注局部 `lang` 属性：命中当前语言词条表的本地化错误文案标注为 `htmlLang[locale]`，仅在回退显示后端返回的原始简体中文 `detail` 时标注为 `zh-Hans`。

## 多标签页同步

[use-multi-tab-sync.ts](../src/hooks/use-multi-tab-sync.ts) 通过监听 `window` 的 `storage` 事件（浏览器只向同源的其他标签页派发，写入方自身不触发）同步本地状态，辅助函数位于 [profile-cache.ts](../src/session/profile-cache.ts)：

- `h2bot-profile` 或 `h2bot-avatar` 更新时，其他标签页即时同步界面语言、用户名和头像。键被清空（`newValue === null`）时不在此处切换至登录屏，交由下述登出标记或 401 响应处理。
- 用户在任一标签页点击退出登录（`signOut`）成功后，写入 `h2bot-logout` 键（值为当前时间戳）；重新登录（`openAccount`）时清除该键。其他标签页收到 `h2bot-logout` 的非空写入后调用 `enterLoginGuarded`：将当前输入框内未发送的文本存入 `h2bot-unsent`，清空各自标签页的 `sessionStorage` 会话草稿，并退回登录屏（若该标签页原本已处于原页保留的会话过期状态，则维持该状态不变）。
- 修改密码、控制台重置密码和令牌过期不写入本地 `localStorage` 标记，统一由 `/api/events` 推送通道实时通知所有在线标签页进入原页保留的会话过期状态（`sessionInvalid`），下一次接口请求的 401 响应作为后备通知机制。

## 侧栏排序与置顶乐观更新

侧栏会话列表（[pin-order.ts](../src/session/pin-order.ts) 的 `orderSessions`）分两组排列，顺序变化时由 [Sidebar.tsx](../src/components/sidebar/Sidebar.tsx) 播放 FLIP 重排动画：

- 置顶会话固定排在列表顶部，组内按置顶时刻 `pinnedAt` 从早到晚排列；未置顶会话排在下方，按最近一条消息时间 `lastMessageAt`（尚无消息时回退到会话创建时间 `createdAt`）从新到旧排列。后端在返回 `SessionItem` 时直接按 `message` 表聚合 `MAX(message.created_at)` 填入 `last_message_at`，不单设冗余列；前端在已有会话发送新消息、重试或编辑重发时同步更新本地 `lastMessageAt`（若请求因 409 繁忙、401 或重发未生效而撤回，则恢复原时间戳）。

侧栏会话的置顶与取消置顶（[use-session-actions.ts](../src/hooks/use-session-actions.ts) 的 `pinOpenSession`）采用乐观更新：

- 点击菜单项后前端立即更新本地 `pinned` 与 `pinnedAt`（先填本地当前时间）并播放侧栏的 FLIP 重排动画，同时在后台发起请求；请求成功后替换为服务端返回的权威时间戳。
- 请求失败时将 `pinned` 回退为点击前的值，`pinnedAt` 简化重置为 `null`（不额外保存旧时间戳快照，极少发生的取消置顶失败回滚仅影响该会话在置顶分组内的先后顺序），侧栏随之反向播一次重排动画。
- 由于点击菜单项后行级菜单已关闭，置顶失败提示通过顶部 Toast 弹出（若属于网络连接失败则同时显示服务不可用警示横幅；若返回 401 则转入会话过期处理流程，不弹出 Toast）；置顶成功不弹出提示。

## 读屏行为

- 消息滚动容器设为 `role="log"`，附带 `aria-label`（当前会话标题）和 `aria-busy`（当前会话有轮次正在生成时为真），不设置 `aria-live="polite"`，避免流式更新期间反复朗读整个容器。
- 另设一个独立的 `sr-only` 状态区，仅在当前会话开始等待回答时播报一次「正在思考」，空闲时置空；思考气泡本身带 `role="status"`，下方的上游节点进度文字设 `aria-hidden="true"`。

## 焦点管理

弹窗外壳 [Modal.tsx](../src/components/shell/Modal.tsx) 为所有对话框提供统一的键盘与焦点管理：

- 模块级数组 `openPanels` 记录当前打开的弹窗栈；当多个弹窗叠放（如设置弹窗之上又弹出就地重新登录框）时，只有栈顶弹窗响应 `Esc` 关闭和 `Tab` 焦点循环。
- 打开后优先聚焦带有 `autofocus` 的元素，否则聚焦面板内第一个可用控件，两者均不存在时聚焦面板自身（`tabIndex={-1}`）。按 `Tab` 与 `Shift+Tab` 在面板首尾可聚焦元素之间循环切换；若焦点意外移出面板外部，会自动重置回面板首个可聚焦元素。`focusableIn` 自动排除处于 `[inert]` 子树内（如收起的语言菜单）或无渲染尺寸（`display: none`，如隐藏的文件选择框）的节点。
- 按当前打开的弹窗数量对 `document.body` 引用计数设置 `overflow: hidden`，最后一个弹窗关闭时恢复（移动端 Safari 上解除锁定后可能回到页面顶部，相比 `position: fixed` 方案副作用更小，维持现状）。弹窗打开前若焦点位于面板外部则记录触发元素，关闭时检查其 `isConnected` 为真才将焦点归还给该触发元素。面板上的 `opacity-100 scale-100` 类必须保留以覆盖 daisyUI `.modal-box` 的默认隐藏态。

语言切换浮层（[LanguageMenu.tsx](../src/components/language/LanguageMenu.tsx)）与会话行更多菜单（[SessionRow.tsx](../src/components/sidebar/SessionRow.tsx)）两个 `role="menu"` 弹出菜单均支持上下方向键循环移动、`Home` / `End` 移至首尾项（打开时语言菜单默认聚焦当前语言），关闭时若焦点仍在菜单内或落回 `body` 则将焦点移回触发按钮，点击页面其他按钮关闭菜单时不抢夺新目标的焦点。

## 会话过期时的原页保留状态

当已登录的聊天页（`auth === 'ready'`）在请求接口时收到带 `reason` 的 401（见 [LOGIN_SESSIONS_AND_RATE_LIMITING.md](LOGIN_SESSIONS_AND_RATE_LIMITING.md)「401 带原因」），或从 `/api/events` 推送通道收到 `valid: false` 帧时，前端（[use-auth-flow.ts](../src/hooks/use-auth-flow.ts) 的 `handleAuthError` 与 `handlePushInvalid`）进入原页保留的会话过期状态（`sessionInvalid`），保留当前界面不清空：

- 左侧会话列表、当前打开的对话消息、输入框草稿以及本地 `h2bot-profile` 缓存全部原样保留；底部输入框切换为禁用锁定状态，并在输入区分隔线上方显示不可手动关闭的常驻警示条。
- 推送与 401 中的 `expired`、`password_changed`、`admin_reset` 三种原因统一显示琥珀色图标加「会话已过期，请重新登录」和「重新登录」按钮（`logInAgain`），不直接展示后端 401 的 `"未登录"` 字样（若账号是被管理员重置了密码，重新登录时由强制改密页的横幅说明原因）；`disabled` 显示红色图标加「账号已被停用，请联系管理员」，不提供登录按钮；未知 `reason` 按可重新登录的会话失效处理，优先取帧内 `message`。不带 `reason` 的 401 以及初始检查阶段的 401 仍退回整页登录屏。管理员控制台（`/admin`）在手动刷新账号列表、重置密码或自助改密时若收到 401，同样通过 [failure.ts](../src/api/failure.ts) 的 `sessionExpiredText` 显示本地化的会话过期提示并退回控制台登录表单。
- 点击「重新登录」会在 `Modal` 中打开登录表单卡片，报错信息保留在弹窗内；登录成功后调用 `openAccount` 原地恢复，清理旧会话遗留的进行中请求、轮询和已加载标记，触发当前会话重新拉取最新消息，随后移除警示条并关闭弹窗。
- 已处于原页保留的会话过期状态（`sessionInvalid`）时，侧栏或设置等路径再次收到 401 会被 `enterLoginGuarded` 拦截，不会退回整页登录屏而清空界面；断线补查（`refreshThread` 和 `probePartial`）收到的 401 也统一汇入 `onAuthError`。当 `EventSource` 连接变为 `CLOSED` 时，[push-channel.ts](../src/session/push-channel.ts) 会先请求一次 `/api/profile` 区分真实的 401 与网关 502 等临时故障，非 401 故障按 1 秒起、上限 30 秒指数退避自动重连，避免网络抖动后失去实时推送能力。

## 强制修改密码的拦截

预设初始密码账号和被控制台重置过密码的账号带有 `must_change_password = true` 标记（见 [LOGIN_SESSIONS_AND_RATE_LIMITING.md](LOGIN_SESSIONS_AND_RATE_LIMITING.md)「必须改密标记」），后端中间件对非豁免 `/api/` 请求一律返回 HTTP 403（`code: "must_change_password"`）。前端对应的强制拦截流程如下：

- 登录响应中 `must_change_password` 为真、刷新恢复时 `/api/profile` 返回该字段为真，或任意接口收到 403 且 `code === "must_change_password"`（由 [http.ts](../src/api/http.ts) 广播全局事件，[use-auth-flow.ts](../src/hooks/use-auth-flow.ts) 监听接管），都会立即进入强制拦截。
- 拦截期间不挂载聊天主界面，仅渲染强制模式下的 [ChangePasswordPage.tsx](../src/components/settings/ChangePasswordPage.tsx)（标题为「设置新密码」，顶部带白底说明横幅），并将浏览器地址重定向至 `/force-change-pwd`（用户手动修改地址或点击浏览器前进后退均会被重定向回该路径）。进入拦截前若原地址为 `/chat/:id`，由 [password-return.ts](../src/session/password-return.ts) 记录原会话路径，供修改密码完成或放弃登录时返回原路径。
- 此时服务端颁发的只是仅能访问豁免接口的受限会话，用户点击「放弃本次登录」（`cancelGatedLogin`）会调用注销接口（网络不可达时同样执行本地清理）、清空当前页登录态与草稿、通过登出标记同步其他标签页，并返回此前记录的原会话路径渲染登录屏；账号上的 `must_change_password` 标记保留，下次登录仍会进入强制改密页。
- 由于此时未渲染聊天页底部的过期警示条，若在强制改密页停留期间收到推送失效帧或提交改密收到 401，页面会附带「会话已过期，请重新登录」提示直接退回登录屏（正在提交改密请求或刚提交成功等待跳转的短暂窗口内忽略推送帧，避免打断正常的成功跳转）。
- 后端在修改密码成功的同一数据库事务内已吊销该账号全部令牌并清除 cookie，因此修改完成后必须重新登录。前端提交按钮在请求期间处于禁用态并显示加载指示器；收到 204 后先在当前页显示「密码已修改，请用新密码重新登录」横幅，短暂停留后直接切换回此前记录的原路径（无记录则回到 `/`）并在当前页渲染附带同一提示的登录屏（绕过 `enterLoginGuarded`，防止先到达的 `password_changed` 推送帧阻断页面切换）；用户使用新密码登录后，响应中的 `must_change_password` 已变为 `false`，路由自动回到原会话（`claimPath` 对改密路径本身统一回退到根路径，不会重复重定向回改密页）。
- 管理员控制台一侧不启用强制改密拦截，控制台内的「修改我的密码」（[ChangeMyPasswordDialog.tsx](../src/components/admin/ChangeMyPasswordDialog.tsx)）仅作管理员自助改密使用，改完后同样全设备下线并退回控制台登录框。

## SSE 解析器（前端）

[src/api/chat.ts](../src/api/chat.ts) 按标准 SSE 规范解析 `/api/chat` 字节流（各帧业务含义见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「流里的四种帧」）：

- 事件分隔符同时兼容 `\n\n` 与 `\r\n\r\n`。
- 单个事件块内出现多条 `data:` 行时，先按规范用 `\n` 拼接解析；若拼接后不是合法 JSON，则退回逐行尝试解析，单行损坏的 JSON 会被跳过，不影响同一事件块内的其他有效行（如紧随其后的 `[DONE]`）。
- 命名事件按名称分发：`progress` 解析节点名与状态词；`done` 严格校验结局字段，任一字段不合法即整帧丢弃，避免产生错误的结局状态；未识别的命名事件与 `: ping` 注释行直接跳过。

## 进场动画的 id 集合

新消息气泡的进场动画追踪集合 `enteringIds` 使用 `Set` 存储。调用 `markEntering` 加入消息 id 时同步启动一个 500 毫秒的超时清理定时器：常规情况下气泡动画播放完毕触发 `onAnimationEnd` 即将其移除；若气泡在动画结束前即被重试替换或因发送失败回滚而卸载，500 毫秒定时器也会将该 id 清除，避免集合无限累积。开启 `prefers-reduced-motion` 时不写入该集合。

## 已知限制

- 处于原页保留的会话过期状态（`sessionInvalid`）时，用户在侧栏或设置弹窗中触发的 401 会被 `enterLoginGuarded` 拦截以保护当前会话与草稿不被清空，但该次操作不会额外弹出单独的错误说明，统一由底部的常驻过期警示条提示重新登录。
- 滚动贴底自动跟随目前覆盖了新消息进入、编辑框增高、打字机每步播放（`onReveal`）以及内嵌 SVG 图片和 ECharts 图表绘制完成那一帧；代码高亮分块延迟加载、KaTeX 公式排版或思考气泡下方进度文字换行引起的高度变化不会重新触发自动滚底，用户可点击底部居中悬浮的「回到底部」按钮。

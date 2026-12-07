# Findings

本文件按日期记录浏览器、依赖库、运行时与工具链在实测中表现出的反直觉行为。新增记录继续按日期追加在末尾，严禁写入密钥、密码、cookie 或粘贴 `logs/server.log` 中的用户问答原文。

其余主题各自归入专门文档，不往这里堆放：

- FastGPT 上游接口与工作流实测：[FASTGPT_API.md](FASTGPT_API.md)
- 聊天流协议与轮次生命周期（停止、重试、刷新续传、`message` 表）：[CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)
- 登录态、令牌、限流与人机验证：[LOGIN_SESSIONS_AND_RATE_LIMITING.md](LOGIN_SESSIONS_AND_RATE_LIMITING.md)
- 轮次日志与排查工具：[TURN_LOGGING_AND_DIAGNOSTICS.md](TURN_LOGGING_AND_DIAGNOSTICS.md)
- 聊天页面行为：[CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)
- 气泡脚注（失败与停止提示、重试、编辑重发、复制、点赞点踩）：[MESSAGE_ACTIONS.md](MESSAGE_ACTIONS.md)
- 环境变量与工具版本：[TECH.md](TECH.md)
- 账号、密码与控制台：[ACCOUNT_MANAGEMENT.md](ACCOUNT_MANAGEMENT.md)
- 后端开发规范：[server/AGENTS.md](../server/AGENTS.md)

## 2026-10-26 助手回复开头的空行来自上游正文

页面使用 `whitespace-pre-wrap` 显示助手文字，自身不会额外插入换行。后端把 FastGPT 的 `delta.content` 原样放进 SSE，历史记录也是直接读取上游 `text.content`。实测「你好」的回答正文以两个换行符开头，导致气泡顶部空出两行。因此前端在渲染时主动去掉助手文本开头的换行符，正文中间的换行保持不变。

## 2026-10-26 置顶时刻由页面传给服务器

会话置顶时刻由前端在点击置顶时传给后端保存，字段名为 `pinned_at`，取消置顶时清空。前端按该时间戳把较早置顶的会话排在前面，不再只保存在单台浏览器的本地存储里。

## 2026-10-29 会话标题原来只存在浏览器内存里

早先新建会话时，前端把首条提问写进组件内存状态当标题，但没有发给服务器，数据库 `session` 表的 `title` 列一直是 `NULL`；一刷新页面从 `GET /api/sessions` 读回 `NULL`，标题就退回「新对话」占位文字。当时唯一能写标题的 `PATCH /api/sessions/{会话id}` 只在手动重命名时调用，且从不写 `title_locale`，导致 `session.title_locale` 始终为空。

后续改为：创建会话时 `POST /api/sessions` 支持直接传入 `title` 一次写入数据库；`title` 为 `NULL` 的旧会话在下次发消息时通过 `PATCH` 补写一次。标题上限 500 字，超出时后端返回 422，前端在提交前先截断。FastGPT 和本仓库都没有自动摘要标题的接口，因此默认直接用首条提问原文作为标题。`session.title_locale` 列暂不启用（仅有简中、繁中、英文三个枚举值，混合语言标题无法准确标注），表结构保留该列备用，接口不读写它。

## 2026-10-29 重复点「创建新对话」不新建，也不提示

点击「创建新对话」不会立刻请求后端建表记录，页面只是切入「正在写新会话」（`composingNew`）状态：保存草稿、取消当前会话选中态并回到空白聊天视图。真正的 `POST /api/sessions` 推迟到用户发出第一条消息时才调用。

已经处于「正在写新会话」状态时再次点击该按钮，`src/App.tsx` 的 `addSession` 检查到 `composingNew` 为真后直接切回聊天视图返回，不发请求也不弹提示，避免在数据库里制造一堆没有消息的空会话。

## 2026-10-30 刷新页面时，用户提问和「…」会一起消失（已修）

早期 `src/session/thread.ts` 的 `withPartial` 通过判断「线程最后一条助手消息是否以 Redis 里的半截文字开头（`startsWith`）」来匹配正在生成的轮次。如果用户在第一块正文到达前就刷新页面，Redis 里的半截文字还是空字符串 `""`，而任意字符串调用 `startsWith('')` 恒为真，结果上一轮已经完成的回答被误标成了「正在生成」：

- 上一轮回答非空，`waitingForText` 为假，三个点思考气泡不会出现；
- 后续轮询拿到新轮次的文字时，因不是上一轮回答的前缀而拼不进去，新回答在刷新后的页面上一直出不来；
- 当时本地还没有 `message` 表，Redis 也只存助手半截回答，而 FastGPT 要等整轮结束才写入历史表，刷新瞬间服务器上任何地方都查不到刚发出的那句提问。

20:15:33 提问后在 20:15:34 至 20:15:36 连续刷新三次的日志验证了该过程：直到 20:15:41 收到 `[DONE]` 后于 20:15:42 再次刷新，问答才显示出来。随后引入每轮唯一编号 `turnId`，Redis 同时保存编号与提问原文，本地也建了 `message` 表，前后端统一按编号匹配轮次（详见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)）。

## 2026-10-30 刷新得太急，上游承受不住压力，日志会超出容量

在一次实测中发出提问后连续快速刷新页面十余次（当时每次刷新都会直接请求 FastGPT 拉取整场历史），上游 `maas.eduhk.hk` 在几秒后开始报 `httpx2.ConnectTimeout`（TCP 握手超时），连带导致对话流本身也读取失败。同时暴露了三个问题并逐一做了处理：

1. 每次刷新都拉取上游历史容易在高频刷新下造成几十个并发请求，随后在后端 `history.py` 增加了 5 秒进程内缓存（实测连刷十次只请求上游两次）；后续引入本地 `message` 表后，常规读历史已改为直接查本地 PostgreSQL，不再请求上游。
2. 单次连接失败在通用异常处理器和 uvicorn 层各打一遍完整堆栈，一次报错产生约 250 行日志。随后在 `upstream/client.py` 中将连接与读取超时统一捕获转换为 `FastGPTError` 返回 502，并在通用异常处理器（现位于 `server/src/server/errors.py`）中改为只记单行错误摘要。
3. 上游出故障时页面展示可读的中文提示「暂时问不到上游，请稍后重试」。

## 2026-10-30 Safari 的网站图标

Safari 在 26 版本之前不支持 SVG 格式的 favicon（据 [caniuse](https://caniuse.com/link-icon-svg)，Safari 3.1 到 18.7 均不支持，Chrome 80 起支持），因此在旧版 Safari 标签栏显示图标必须同时提供 PNG 格式。

另外，Safari 按完整页面地址缓存「该地址无可用图标」的结果：一旦某个地址被记为无图标，反复刷新同一地址也不会重新请求图标文件，只有访问新路径或加上新查询参数产生新的缓存键时才会重新拉取。

## 2026-10-31 会话行上的 transform 会把行内的浮层关进去

侧栏会话列表在置顶重排动画期间会给行元素直接设置 `row.style.transform = 'translateY(...)'`（`Sidebar.tsx`）。根据 CSS 规范，非 `none` 的 `transform` 会同时触发两条规则：

- 该行建立独立的层叠上下文（stacking context），行内 `fixed z-50` 的「更多」菜单层级被限制在这一行内部，排在它下方的兄弟会话行会盖在菜单上面，点击「重命名」或「删除」实际点到的是下一行会话；
- 带 `transform` 的元素会成为内部 `position: fixed` 子元素的包含块（containing block），导致 `fixed` 菜单相对于当前会话行定位，而不是相对于浏览器视口定位。

因此行级操作菜单（`SessionRow.tsx`）和语言菜单统一改用 `createPortal` 挂载到 `document.body` 下，用触发按钮的 `getBoundingClientRect()` 按视口坐标计算 `top` 与 `right`，点击外部关闭菜单的判断也同步检查菜单节点和触发按钮两边。凡是放在带 `transform` 动画容器内的弹出层，都必须走 `createPortal`，不能改用依赖行内定位的 daisyUI `dropdown`。

## 2026-10-31 接口服务连不上时，页面靠本地缓存保留用户名和界面语言

后端进程停止期间，浏览器的 `login` cookie 仍在，但 `/api/profile` 请求失败，早先会导致左下角用户名变空（看着像被登出），而且全局服务状态和具体操作失败会各自挂出一条「无法连接到服务器」提示。

改进后的处理方式：

- `src/session/profile-cache.ts` 将最近一次读到的用户名和语言写入 `localStorage` 的 `h2bot-profile`（后来头像也单独缓存在 `h2bot-avatar`），主动退出登录时清除。后端离线启动页面时先用本地缓存渲染用户名、头像和界面语言。
- 连接失败统一汇总到服务状态横幅（`markService('unreachable')`），普通按钮操作遇到断网不再重复叠加第二条错误框。
- `/api/status` 轮询或 `online` 恢复探测确认后端重新连通后，自动调用 `refreshWorkspace` 刷新会话列表与个人资料，无需用户手动刷新浏览器。

## 2026-10-31 异步接口里的同步数据库调用会卡住事件循环

FastAPI 中普通 `def` 路由由框架自动放入线程池运行，但 `async def` 路由如果在协程体内直接调用同步的 `with db_session()`，就会把主事件循环阻塞住，导致正在流式转发的回答发不出去，并发到达的停止请求也进不来（当时受影响的异步路由为 `/api/chat`、`/api/sessions/{id}/abort`、`/api/sessions/{id}/messages` 和 `DELETE /api/sessions/{id}`）。

本机实测 PostgreSQL 单次查询中位耗时 0.30 毫秒（首次建连峰值 78 毫秒），而本地 Redis 单次写入中位耗时仅 0.09 毫秒。修复方式是将异步路由和异步中间件里的同步数据库读写与 Argon2id 计算统一通过 `await asyncio.to_thread(...)` 放入工作线程执行（如 `security/accounts.py` 的 `authorize_session`、`routes/auth.py` 的登录与改密事务、`middleware.py` 的令牌续期等），后来 Redis 客户端也切换到了原生的 `redis.asyncio`。挪入线程池后，停止请求从发出到返回实测约 17 毫秒。

## 2026-10-31 pnpm 的 store 目录随环境变，沙箱里装的依赖在维护者终端里加不上

在维护者本机终端执行 `pnpm add react-markdown remark-gfm` 时曾报出 `ERR_PNPM_UNEXPECTED_STORE`：提示当前 `node_modules` 链接的是 `<项目>/node_modules/.pnpm-store/v11`，而终端里的 pnpm 期望使用 `~/Library/pnpm/store/v11`。当时项目内外均无 `.npmrc`，`pnpm config get store-dir` 为 `undefined`，两边 store 版本也都是 v11。

排查确认这是 pnpm 12 在运行期动态选择默认 store 目录的行为（见 `pnpm/pnpm#13525`）：当项目上层目录不支持跨目录硬链接或无写权限时（例如只开放项目工作区写权限的 AI agent 沙箱或容器挂载环境），pnpm 12 会自动退回到 `<project>/node_modules/.pnpm-store` 创建本地 store。实测在沙箱内写 `~/Library/pnpm/store/v11/index.db` 会收到 `Operation not permitted`，`pnpm store path` 直接返回项目内的 `.pnpm-store/v11`。一旦在沙箱里跑过一次 `pnpm install`，`node_modules/.modules.yaml` 就会改指项目内 store，维护者下次在宿主终端执行 `pnpm add` 就会因路径不一致报错。

维护者在宿主终端重跑一次 `pnpm install` 即可把硬链接切回全局 store；在仓库未通过 `.npmrc` 固定统一 `store-dir` 之前，安装与增删依赖统一由维护者在自己的终端执行，agent 在沙箱内不运行 `pnpm install` 或 `pnpm add`。

## 2026-10-31 助手回答改成渲染 Markdown

将助手回答从纯文本切换为 `react-markdown` 加 `remark-gfm` 渲染（样式位于 `src/components/chat/markdown.css`）时，实测确认了以下行为：

- `react-markdown` 未加载 `rehype-raw` 时默认不执行原始 HTML 标签，回答里的 `<div>…</div>` 会当普通文本转义显示。
- 默认协议白名单只放行 `http`、`https`、`irc`、`ircs`、`mailto`、`xmpp` 和相对路径，`javascript:` 与默认的 `data:` 地址都会在渲染前被置空。
- 最初把所有图片降级为纯文本而不发网络请求；2026-11 起仅针对经过 DOMPurify 清理的内嵌 Base64 SVG 单独放行（见下文 2026-11 条目），外部图片地址依然不加载。
- Markdown 转换生成的块级元素之间带有换行符，若外层容器直接设 `white-space: pre-wrap`，列表项之间会撑出大片空行。因此外层容器设为 `white-space: normal`，只对段落 `<p>` 和纯文本列表项单独设 `pre-wrap`，包含嵌套子块的列表项设回 `normal`。
- 气泡外层标签从 `<p>` 改为 `<div>`，以合法容纳列表、表格和代码块等块级节点。引入这两个依赖后，当时前端构建产物 JS 从 278 kB（gzip 85 kB）增至 441 kB（gzip 134 kB）。

## 2026-10-31 公式要另外一层：remark-math + rehype-katex

接入 `remark-math` 与 `rehype-katex` 排版 `$...$` 和 `$$...$$` LaTeX 公式时的实测记录：

- Tailwind CSS v4 支持直接在 `src/index.css` 中写 `@import 'katex/dist/katex.min.css';`。接入后构建产物 JS 从 441 kB（gzip 134 kB）增至 716 kB（gzip 217 kB），CSS 增加约 23 kB，另在 `dist/` 产出 20 个 KaTeX 字体文件的三种格式（合计约 800 kB，浏览器按需只下载实际用到的一两个 `.woff2` 文件）。
- `rehype-katex` 内部捕获语法错误并以原文回退展示，不会触发组件崩溃；我们将 `errorColor` 设为 `currentColor`，使回退文本保持正文颜色而不标红。
- 若中文回答里同一行出现「$5 和 $10」这样的两个美元符号，`remark-math` 会把中间的内容当成行内公式吞掉 `$` 并用数学斜体排版。由于上游工作流固定用单美元符号输出行内公式，无法关闭单美元符号解析，这属于已知的语法歧义。
- 渐进显示未闭合的公式时，前半段先按普通文字渲染，等闭合的 `$` 出现时才切换成数学排版，视觉上会跳动一下。
- KaTeX 默认将行内公式放大为 `1.21em`，在 `src/components/chat/markdown.css` 中调为 `1.05em` 以贴合中文字号。

## 2026-11-02 Starlette 的 multipart 大小限制管不着上传的文件

查阅 `starlette/formparsers.py` 源码确认：`MultiPartParser` 的 `max_part_size`（默认 1 MB）只限制普通文本表单字段，文件字段写入的是 `SpooledTemporaryFile`（超过 1 MB 自动溢写到磁盘临时文件），Starlette 自身没有给上传文件设总字节数上限。

因此文件体积上限必须由应用代码（以及前置反向代理的 `client_max_body_size`）自己控制：`server/src/server/avatar.py` 读取上传字节流并按 `MAX_UPLOAD_BYTES = 5 * 1024 * 1024` 拦截超限文件。

## 2026-11-02 部署的 Redis 只放行 `h2botapp-chat:*` 前缀，新键空间会静默失效

为修改密码接口接入失败限流时实测发现，生产与本地配置的 Redis 账号 `h2bot_app` 在 ACL 中只被授予了 `h2botapp-chat:*` 这一个键前缀的读写权限：

- 读写 `h2botapp-chat:ratelimit:password:x`（`SET`、`GET`、`INCR`、`EXPIRE`、`DEL`、`SCAN`）正常成功；
- 读写 `h2botapp-ratelimit:password:x`、`h2botapp:x` 或无前缀裸键全部抛出 `NoPermissionError: No permissions to access a key`；
- `ACL WHOAMI`、`ACL GETUSER` 和 `INFO` 命令同样被禁止，应用无法在启动时自查权限清单。

由于 `NoPermissionError` 继承自 `RedisError`，凡是采用「Redis 异常就记警告并降级放行」写法的功能，一旦误用了前缀之外的键名，接口表面不会报 500，功能却在后台完全失效（初版限流连错 6 次密码仍全部放行就是由此引起）。因此本项目新增任何 Redis 键都必须挂在 `h2botapp-chat:` 前缀下，验证包含 Redis 降级逻辑的功能时也必须同时检查服务端日志里是否出现了降级警告。

## 2026-11-03 zxcvbn-ts 的中文字典是拼音，收不到无声调的连写

接入 `@zxcvbn-ts/language-zh` 做密码强度提示时实测发现：

- 该包词表里不含汉字，全部是罗马化拼音（源自 OPUS 提供的 OpenSubtitles 2024 语料，ODC-BY 许可，已在 [README.md](../README.md) 署名）。
- 其中 `wordSequences` 是无声调空格分隔拼音，但 `commonWords` 里的词条全部带声调符号（如 `wǒ`、`nǐ`、`shì`）。用户实际设密码敲的是无声调连续字母，导致带声调词条完全匹配不上，`@zxcvbn-ts/language-common` 偏英文的泄露榜单也未收录中文拼音弱口令。
- 不做补充时，`woaini1314`、`wodemingzi`、`xiaoming123` 这类高频弱密码全部被评为 3 分「强」。
- 利用 `zxcvbn-ts` 官方支持的自定义 `dictionary`（`Record<string, string[]>`，数组下标即词频排名），前端补充了一份约 70 个高频拼音词的 `pinyin-common` 词表（涵盖 `woaini`、`520`、`1314`、`mima`、`xiaoming` 等），补充后 `woaini1314`、`wodemingzi`、`mima123` 均降至「太弱」，`xiaoming123` 降至「弱」（像 `banana42` 这类 8 位常见英文词加两位数字也被如实评为「弱」，不再像早先按长度分档那样虚高，但仍允许提交）。简体与繁体共用同一套汉语拼音，一份词表同时适用三语界面。

四个词库包（`core` 33 kB、`common` 435 kB、`zh` 427 kB、`en` 1.2 MB，合计约 2.1 MB、gzip 约 1 MB）全部通过动态 `import()` 在打开改密页时才加载，当时实测首屏包仅从 718.56 kB 增至 727.52 kB（gzip 从 217.31 kB 增至 220.02 kB），增加约 9 kB；单次评分耗时约 2 毫秒，每次击键同步计算即可。

## 2026-11-03 LayerFS 的读取和列目录都是分页的，校验脚本必须拼接

LayerFS 的 `fs.read` 单次调用只返回一个窗口（约 48 KiB，响应带 `truncated` 与 `nextLine`），大文件（如 `pnpm-lock.yaml`、`App.tsx`）只读第一页拿到的是截断前缀；`fs.list` 同样分页，不翻页会漏掉靠后的文件（曾将 `.env.example` 误判为缺失）。编写跨树哈希比对脚本时必须循环翻页直至 `truncated` 为假。

## 2026-11-03 LayerFS 的 fs.apply 不能写不存在的目录

在 LayerFS 中向尚未创建的子目录直接 `fs.apply` 写文件会报 `NoSuchPath`，必须先调用 `fs.mkdir` 建目录。`fs.mkdir` 会产生一笔没有任何文件变更的纯目录提交；Git 不跟踪空目录，用 `git commit-tree` 把提交树同步回 Git 时必须跳过这类纯目录提交，直接将后续有文件内容的提交挂到前一个非空提交上。

## 2026-11-03 LayerFS 合并提交的父指针跟 git 惯例相反

LayerFS 产生的 merge 提交中，`parent` 指向被合入的源分支最新提交，而 `secondParent` 记录的是合并目标分支当时的 layer id（不是 commit id），父指针顺序与 Git 相反（Git 的第一父提交 `p1` 是目标主分支）。同时 `list_commits` 只沿第一父提交链回溯，从合并结果分支遍历不到 `main` 原有的提交链。同步合并拓扑回 Git 时需按 `branch publish` 的先后顺序推算 `main` 侧的第一父提交，并用 `publishedLayer.id` 校验 `secondParent`。

## 2026-11-03 httpx2 的 ASGITransport 只挂 AsyncClient

后端依赖使用的是 `httpx2`（2.16.0，环境中未装 `httpx`）。该版本的 `ASGITransport` 不支持同步 `Client`，编写进程内 ASGI 接口验证脚本时必须配合 `asyncio` 和 `AsyncClient` 使用。另外单次请求上的 `cookies=` 参数在该版本中已被标记弃用（虽会打印弃用警告，请求行为仍正常）。

## 2026-11-03 oxfmt 会把「一行多个元素」的数组展开

`oxfmt` 0.75.0 会将手工排成一行多个元素的长数组（如 `password-strength.ts` 的 `PINYIN_COMMON`）强制展开为每行一个元素。跨工具版本修改代码后应立即运行 `pnpm check` 或 `pnpm fmt`，避免在主分支留下格式检查失败。

## 2026-11-03 LayerFS 项目 store 报 Malformed 的初步排查

当天会话启动 `layerfs-worker` 容器后，所有项目调用（如 `project list_branches`、`fs read`，甚至传入不存在的项目名）均在约 5 毫秒内报错 `Failed: Os NotFound`；执行过一次 CLI `layerfs init` 探测（返回 `Store install: Store destination exists`）后，`sandbox create` 与宿主图形界面的 LayerFS 侧边栏统一报错 `Store open: physical Store I/O: pack persistence: Malformed`，重启图形界面与容器均无效。

对照公开仓库 `Ephemeral-AI-Lab/layerfs`（提交 `35d3657`）源码，`PersistenceError::Malformed` 定义在 `core/crates/layerfs-storage/src/port/persistence.rs`，`Store open:` 前缀来自 `engine/crates/layerfs-store-service`；且 LayerFS 1.x（当时最新 tag `v1.1.0`）尚无任何在线修复或部分抢救工具（上游 `#511`、`#519`、`#485` 均未实现，`#379` 亦指出写坏后只能删除重建）。初步曾以为是 store 卷数据损坏，随后在同日后两条记录中查明真实根因在本地项目记录，store 卷并未损坏。

## 2026-11-03 macOS 上 layerfs init 存在缺陷，重建项目必须走宿主流程

核对上游 issue `#513`（2026-10-30，与 `#534` 同属 macOS 路线未修完的问题，修复排入 LayerFS 2.0 roadmap `#446`）与本机实测一致：在带 `LAYERFS_WORKER_ENDPOINT` 的 macOS worker 模式下，即使传入全新的项目名运行 CLI `layerfs init` 也会报错 `Store destination exists`。原因是 macOS 上唯一能正常完成初始化的路径是 `@layerfs/runtime` 的 `project.start_init`（负责预置卷并设置按项目隔离的 `STORE_PATH`），而 CLI 直接调用了底层 `LayerFS.init`，绕过了这层编排。因此在 macOS 上不能删卷后用 CLI `layerfs init` 手动重建，重建或导入项目必须走宿主图形界面自带的入口。

## 2026-11-03 更正：store 数据完好，丢失的是项目记录，CLI init 探测使故障恶化

对 Docker 卷内的 `global/store.sqlite`（114 MB）做只读直读与源码核查后，更正了第一条的初步判断：

- 卷内 store 数据完好无损：`PRAGMA integrity_check` 返回 `ok`，`foreign_key_check` 为 0 行，22 个分支、91 笔提交、15 个层、25,227 个对象全部可读。`pack persistence: Malformed` 来自打开时的身份绑定校验（`schema.rs` 的 `validate()` 比对本地 `project.record` 中的绑定信息与 store 内的 `binding_key` / `catalog_id` 不一致时返回 `Integrity` 错误并格式化为 `Malformed`）。
- 真正丢失的是宿主插件默认放在系统临时目录下的 `project.record`：macOS 自动清理重建 `tmpdir` 删掉了旧记录，导致最初出现 `Os NotFound`；而随后运行的那次 CLI `layerfs init` 探测虽然在挂载既有卷时被 `Store destination exists` 拒绝，却已经先在本地写下了一份全新的随机绑定密钥记录，直接把原本可识别的「缺记录（`noRecord`）」恶化成了「记录与既有 store 身份不匹配」。
- 老 store 本身可通过官方恢复脚本（`restore-store` 配合 `LAYERFS_READER` 环境变量）只读导出，但因旧记录中随机生成的 `cursor_key` 已随 `tmpdir` 丢失，无法直接原样挂回（当晚通过修复记录层恢复导出并完成了同步）。因此在 macOS 上任何时候都禁止运行 CLI `layerfs init`；为防止记录再次被系统清理，应在宿主配置 `config.js` 中将 `home` 指向用户主目录下的固定目录。

## 2026-11-03 LayerFS Linux 沙箱内的前端构建与平台原生包

老 store 恢复可读后（按分页读取全部跟踪文件比对 md5、逐提交 `fs.apply` 重放并复验零差异），在 LayerFS Linux 沙箱内实测验证了前端命令可用性：

- 早期沙箱内跑 `tsc`、`vite` 报 `Unable to resolve @typescript/typescript-linux-arm64`，是因为当时把 macOS 宿主上的 `node_modules`（仅含 `darwin` 原生二进制包）直接导入了 store，而且在已有 `darwin` 目录树上跑增量 `pnpm install --frozen-lockfile` 会被 pnpm 视为已是最新而跳过平台可选依赖，必须 `rm -rf node_modules` 全量重装才能拉下 Linux 原生包。2026-11-05 重新初始化仓库后，LayerFS `main` 已改为只保留源码、不再提交 `node_modules`：每次挂载沙箱工作区后直接运行 `CI=true pnpm install --frozen-lockfile`（沙箱镜像内置 pnpm 11.28.5 与热缓存，与本机 pnpm 12.16.1 共认 `lockfileVersion 9.0`，实测约 10 秒完成），`pnpm check` 与 `vite build` 均可正常通过。
- 在 pnpm 管理的目录树下不要混跑 `npm i`：npm 11 扫描现有目录树时会因无法识别 pnpm 的 `catalog:` 协议报错 `EUNSUPPORTEDPROTOCOL`（加 `--no-save` 也同样报错）。
- 最后一个工作区卸载 2 分钟后沙箱会自动回收，再次调用报 `NoSuchSandbox` 时重新 `sandbox create` 即可。

## 2026-11-06 生产环境 Redis 的 ACL 不放行脚本命令，单轮占用改用 SET … GET

为把「检查会话是否已有轮次在运行并登记本轮」做成原子操作，最初使用了 `redis` 客户端的 `register_script`（底层发 `EVALSHA` 执行 Lua 脚本）。部署到真实环境测试时立刻触发 `NoPermissionError: User h2bot_app has no permissions to run the 'evalsha' command`：生产环境 Redis 用户的命令白名单只包含基础键值命令，不含 Lua 脚本命令（连 `INFO` 也未授权）；而在「Redis 报错即降级放行」的容错逻辑下，这直接导致并发单轮限制静默失效，并发双发请求全部放行。

随后在 `server/src/server/reply_store.py` 的 `claim_round` 中改用单条 `SET <状态键> streaming EX <ttl> GET` 命令（Redis 6.2 起支持，生产环境为 8.10.2）：写入新状态的同时原子返回旧状态，旧值为 `streaming` 即判定占用失败返回 409。全流程只使用已验证过有权限的 `SET`、`GET`、`DEL`、`SCAN`、`EXPIRE`、`APPEND`。在此项目中引入任何以前没调过的 Redis 命令前，都必须先用真实的 `h2bot_app` 账号实测并核查日志中有无降级警告。

## 2026-11 上游开始返回内嵌图片，渲染前要自己过一遍清理

生产数据库的历史回答中出现了 `![说明](data:image/svg+xml;base64,…)` 格式的静态教学 SVG 图（首批样本为 3 条助手回答，解码后各约 950 字节、420×260 尺寸）。在前端接入解析与渲染时验证了以下细节：

- `react-markdown` 默认的 `urlTransform` 会把所有 `data:` 协议地址清空为 `""`，即使自定义了 `img` 组件拿到的 `src` 也是空串；而放开 `urlTransform` 只看到地址字符串本身，并不会检查编码在里面的 SVG 内容。因此必须自行完成 Base64 解码、XML 解析、DOMPurify 的 SVG profile 白名单清理，再把清理后的节点重新序列化编码为新的 `data:image/svg+xml;base64,…` 地址交给 `<img>`（清理时 `role` 与 `xlink:href` 会被移除，`xmlns` 与 `viewBox` 保留）。
- DOMPurify 的 SVG 白名单默认会保留 `<image href="http://…">` 和 `<style>` 内的 `@import url(…)` 外部引用（虽然通过 `<img src="data:...">` 渲染时浏览器本身处于静态图像模式，不会发起外部子资源请求也不执行脚本，但清理逻辑仍额外删掉了非 `#` 开头的外部引用，只保留渐变的 `url(#…)`）。
- 浏览器 `DOMParser` 按 `image/svg+xml` 解析时执行严格 XML 语法检查：属性值未加引号（如 `src=x`）或使用了未声明命名空间的前缀（如写了 `xlink:href` 却未声明 `xmlns:xlink`）都会直接产出 `parsererror` 节点被拒。编写安全清理验证用例时需注意传入语法合法的 XML，否则测到的是 XML 解析拒绝，测不到白名单过滤规则。
- 上千字符的 Base64 地址若直接送进按字符切片的打字机组件，在闭合右括号打出前会在气泡里露出一大片 `data:image/...` 源码。必须先用 `unified` + `remark-parse` 解析语法树（不能用正则，以免误伤代码块里的 Markdown 示例），按节点字节偏移量将图片替换为短占位标记后再交给打字机切片。
- 正式部署若在 Nginx 层配置了 `Content-Security-Policy`，必须确保 `img-src` 包含 `data:`，否则浏览器会拦截清理后的内嵌图片，页面上只剩图注。

## 2026-11-28 上游开始返回 ECharts 配置，围栏里是一份分步动画

生产数据库出现包含 ` ```echarts ` 代码块的回答（长方形 `6 cm × 4 cm` 面积演示，内部是 2.4 KB 的 JSON，使用 `baseOption`、`timeline` 和 3 步 `options` 的 `scatter` 散点拼出 6×4 方格）。接入按需渲染时的实测要点：

- Node 端用 `echarts` 的 `renderToSVGString`（`ssr: true`）配合 `grid`、`timeline`、`aria`、`scatter` 模块验证该真实配置，第 3 步准确画出 24 个符号（6 蓝 18 橙，6 列 4 行）且无任何警告；但渲染完成后 Node 进程不会自动退出，一次性验证脚本跑完需显式调用 `process.exit`（关闭配置里的 `animation` 输出更稳定）。真正的页面挂载、打字机播完后显现及窗口缩放仍需在真实浏览器中查看。
- 自定义 rehype 插件手工构造 HAST 节点并写入 `data-chart-index` 属性时，React 自定义组件 `props` 收到的键名保持连字符原样 `data-chart-index`（只有走标准 HTML 解析器生成的节点才会被转为驼峰 `dataChartIndex`），按驼峰名读取会拿到 `undefined`。
- `JSON.parse` 抛出的语法错误 `message` 会把出错位置前后的配置原文片段带出来（如 `Unexpected token ',', ..."seOption":,:{"animat"...`），前端打控制台日志时不能直接拼接原始 `error.message`，统一输出固定的「配置不是合法的 JSON」以免泄露用户消息内容。
- `react-markdown` 的 `components` 类型表只接受标准 HTML 标签名，挂自定义标签名（如 `chat-chart`）通不过 TypeScript 类型检查，因此改用带 `data-chart-index` 属性的 `div` 节点在 `div` 组件内分流渲染。
- `echarts/core` 导出的模块注册函数名为 `use`，在 `.ts` / `.tsx` 顶层直接以 `use(...)` 调用会被 `oxlint` 的 `react-hooks/rules-of-hooks` 误判为在组件外调用 React `use` Hook，导入时需重命名（如 `import {use as registerECharts} from 'echarts/core'`）。
- 在当前 macOS agent 沙箱中直接启动无头 Chrome 会因无法向 `~/Library/Application Support/Google/Chrome/Crashpad` 写文件而崩溃，涉及真实浏览器的点击和视觉检查需由维护者在本机终端完成。

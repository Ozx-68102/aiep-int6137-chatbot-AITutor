# $H^2$ Bot

学生遇到没听懂的功课问题时，可以在这里继续追问。项目名里的两个 H 指 Help 和 Higher Understanding：先协助学生梳理学习中的疑难点，再阐明背后的原理。

前端源码在 `src/`，后端接口服务在 `server/`。浏览器只访问本仓库的接口，不直连上游。账号、会话、消息历史和登录令牌存储在 PostgreSQL 中。回答由 `.env` 配置的 FastGPT 应用生成，密钥仅保存在服务端。当前会话 id 记录在 URL 路径中（`/chat/<会话id>`），刷新页面或使用浏览器前进后退均可回到原会话。回答生成途中若连接断开，已接收的部分文本会在 Redis 中暂存一段时间，刷新页面后可继续读取并恢复显示。

## 功能

学生和管理员都通过账号加 Cloudflare Turnstile 人机验证登录。学生聊天页的登录状态存在 `login` cookie 里，每次请求自动续期 7 天；超过有效期没有请求就需要重新登录。使用预设密码或被管理员重置过密码的学生账号，登录聊天页后必须先修改密码才能进入对话。

管理员控制台位于 `/admin`（仅限 `admin` 角色账号访问，使用独立的 `admin_login` cookie），提供查看账号列表、重置密码（新密码仅展示一次，重置后该账号在所有设备下线并标记下次登录必须修改密码）、修改管理员自身密码和退出登录功能。控制台目前的定位与家长端远期规划见 [docs/PARENT_PORTAL_PRIVACY.md](docs/PARENT_PORTAL_PRIVACY.md)。

登录聊天页后可以新建会话、查看历史消息、继续提问。消息历史同步保存在本地数据库中，即使上游清空数据或暂时故障，已有对话仍可正常查看。等待回答时界面显示思考气泡和上游工作流节点进度，发送按钮切换为停止按钮；点击停止后本轮立即结束，已生成的部分文本与「对话已停止」提示一同保留，并支持点击「重试」重新生成回答。上游整块返回文本后，前端对本轮新收到的回答按打字机效果在 1 到 3 秒内渐进显示（历史消息和刷新恢复的消息直接完整显示）。

助手回答按 Markdown 排版，支持标题、列表、表格、链接、带语法高亮的代码块（Python、JavaScript、TypeScript、Java）和 KaTeX 数学公式（`$...$` 与 `$$...$$`）。正文文字播放完毕后，经过 DOMPurify 白名单清理的内嵌 SVG 教学图（`data:image/svg+xml;base64,...`）和通过安全校验的 `echarts` 图表代码块会在气泡内渲染出来；外部图片地址不会加载。

回答失败的轮次在气泡下方显示失败提示和「重试」按钮，重试会替换原轮次记录，消息历史中不会保留重复问答。最后一轮的用户提问支持在原位置展开编辑并重新发送；消息气泡下方还支持复制文本（助手回答只复制可见正文，自动去掉内嵌 SVG 和 ECharts 配置）以及对正常完成的助手回答点赞或点踩。界面支持简体中文、繁体中文和英语，语言偏好和上传的自定义头像（支持 PNG、JPEG、HEIC，上限 5 MB，服务端统一裁剪为 256×256 PNG）都保存在账号上。

左侧是会话列表。新会话发出第一条消息后才写入列表；URL 没有会话 id 时页面处于新建对话状态，显示欢迎气泡。每条会话可以重命名、删除或置顶；置顶时前端将置顶时间传给后端保存，列表将较早置顶的会话排在前面；删除会话时也会请求上游删除对应记录。窄屏幕下会话列表默认收起，可从侧边展开。后端接口暂时无法连接时，页面保留当前视图并提示稍后重试；登录态过期或因在其他设备修改密码而下线时，聊天页同样保留当前会话与输入框草稿，支持在当前页面弹出登录框重新登录。

## 本地运行

工具版本和 Git 钩子见 [docs/TECH.md](docs/TECH.md)，浏览器与依赖库的实测记录见 [docs/FINDINGS.md](docs/FINDINGS.md)，FastGPT 上游接口实测见 [docs/FASTGPT_API.md](docs/FASTGPT_API.md)。

先在本机装好 PostgreSQL 和 Redis 并确认它们正在运行。然后在仓库根目录复制 `.env.example` 为 `.env`，填上 FastGPT、PostgreSQL、Redis 和 Turnstile 的配置。

在仓库根目录安装前端依赖并启动前后端：

```bash
pnpm install
pnpm run dev:frontend
pnpm run dev:backend
```

前端和后端是两个独立进程，需要在两个终端分别启动。前端开发服务器启动后，在浏览器打开终端输出的地址即可访问。后端监听 `127.0.0.1:3001`，前端开发服务器会将 `/api` 请求转发至该端口。

首次使用新数据库时，在 `server/` 目录下建表并创建预设账号：

```bash
uv run python -m server.db.init
```

已有数据库在拉取新代码后如果需要升级表结构（例如补齐 `account.must_change_password` 等迁移新增的列或索引），在 `server/` 目录下执行迁移：

```bash
uv run alembic upgrade head
```

`server.db.init` 在账号已存在时不会覆盖密码，也不会清除已有会话。预设账号有两个（定义在 `server/src/server/db/init.py`）：学生账号 `test01` / `test01`（登录聊天页，首次登录会被强制要求修改密码）和管理员账号 `admin` / `admin`（登录 `/admin` 控制台；虽然数据库记录同样带有必须改密标记，但控制台不启用强制拦截，管理员首次登录后应尽快主动修改密码）。

Python 命令统一在 `server/` 目录下用 `uv run` 执行，不要在仓库根目录直接运行 `python` 或 `pip`。

## 部署

前端构建产物 `dist/` 是纯静态文件，页面使用真实路径路由（`/chat/<会话id>`、`/change-pwd`、`/force-change-pwd`、`/admin`、`/login` 等）。这些路径在磁盘上没有同名静态文件，Web 服务器必须把未知路径回落到 `index.html`，否则直接打开或刷新这些地址会返回 404。Nginx 的完整配置（含 SPA 回落、`/api/` 反向代理、SSE 流关闭缓冲和 5 MB 头像上传的请求体大小设置）、部署步骤和故障排查见 [docs/NGINX_SPA_DEPLOYMENT_GUIDE.md](docs/NGINX_SPA_DEPLOYMENT_GUIDE.md)。

## 第三方数据署名

密码强度检测使用 [zxcvbn-ts](https://github.com/zxcvbn-ts/zxcvbn)（MIT）。它的中文字典（`@zxcvbn-ts/language-zh`）数据来自 OpenSubtitles 2024，由 [OPUS](https://opus.nlpl.eu/)（Helsinki-NLP）按 ODC-BY 许可提供；原始数据归字幕贡献者和版权方所有。

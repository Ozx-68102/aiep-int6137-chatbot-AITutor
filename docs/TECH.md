# TECH

本项目前后端的运行时、依赖版本、启动方式、环境变量与检查钩子说明。

## 运行时

| 工具    | 版本    | 说明                             |
|---------|---------|----------------------------------|
| nvm     | 0.40.7  | 多 Node 版本管理器               |
| Node.js | 22.23.2 | nvm 的 `default`，别名 `lts/jod` |
| npm     | 12.0.2  | Node 自带包管理器                |
| pnpm    | 12.16.1 | 项目使用的包管理器，安装见下一节 |

Node 22 的维护期到 2027 年 4 月。

## 包管理

前端统一使用 pnpm。全局安装命令：

```bash
npm install -g pnpm
```

仓库使用 `pnpm-lock.yaml` 锁定依赖版本，安装依赖和运行脚本均使用 pnpm，不要混用 npm 或 yarn。`package.json` 的 `packageManager` 字段固定为 `pnpm@12.16.1`（供 corepack 与 GitHub Actions 的 `pnpm/action-setup` 读取）；未设置 `engines` 字段，Node.js 版本由 `.nvmrc` 约定。

## 前端

- 构建：Vite 8.3.5，插件 `@vitejs/plugin-react` 6.1.2。
- UI：React 19.3.1、`react-dom` 19.3.1。
- 路由：`react-router` 8.5.1，使用 `BrowserRouter` 真实路径：聊天首页 `/`、会话 `/chat/:id`、强制改密 `/force-change-pwd`、自助改密 `/change-pwd`（旧 `/password` 自动重定向到这里）、登录入口 `/login`、控制台 `/admin`。未登录访问任何聊天侧路径都会原地渲染登录界面，登录成功后恢复对应会话地址（改密路径除外，登录后统一回到根路径，见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「强制修改密码的拦截」）。不带 id 的 `/chat` 和未知路径均重定向至根路径。
- 图标：`lucide-react` 1.61.0。
- 样式：Tailwind CSS 4.3.3，插件 `@tailwindcss/vite` 4.3.3。
- 组件库：daisyUI 5.7.50（在 `src/index.css` 里通过 `@plugin` 接入）。内置主题已关闭，只启用自定义 `aiep` 主题，语义颜色变量（`base-*`、`primary`、`error` 等）对应 stone 和 emerald 色板。组件类按需生成，源码中未使用的类名不会包含在构建产物中。
- 动画：`tw-animate-css` 1.4.0。
- 代码高亮：`react-syntax-highlighter` 16.1.2（走 `dist/esm/prism-light` 按需加载，只注册 `python`、`javascript`、`typescript`、`java` 四种语言；页面遇到第一个命中语言的代码块时动态 `import()`，独立分块约 45.5 kB、gzip 约 13.4 kB，不增加首屏主包体积）。开发依赖 `@types/react-syntax-highlighter` 15.5.13 提供子路径环境模块声明，`tsconfig.json` 通过 `"types": ["react-syntax-highlighter"]` 显式引入。
- Markdown 与内嵌图片：`react-markdown` 10.1.0、`remark-gfm` 4.0.1、`remark-math` 6.0.0、`rehype-katex` 7.0.1、`katex` 0.16.47。上游回答里的内嵌 SVG（`![说明](data:image/svg+xml;base64,…)`）经 `dompurify` 3.4.17 按 SVG 白名单清理后再渲染（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「回答里的图片」）。`unified` 11.0.5 和 `remark-parse` 11.0.0 作为直接依赖声明，用于在打字机播放前解析 Markdown 语法树拆分图片和图表，不依赖 pnpm 间接暴露底层包。
- 图表：`echarts` 6.1.0。遇到 `echarts` 围栏代码块时动态 `import()` 加载独立分块（约 605 kB，压缩后约 205 kB），只注册 `scatter`、`bar`、`line`、`pie` 四类图表及 `grid`、`timeline`、`title`、`tooltip`、`legend`、`markLine`、`aria` 组件，使用 SVG 渲染器（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「回答里的 ECharts 图表」）。
- 密码强度检测：`@zxcvbn-ts/core` 4.2.0、`@zxcvbn-ts/language-common` 4.1.3、`@zxcvbn-ts/language-en` 4.1.1、`@zxcvbn-ts/language-zh` 4.1.1，字典在打开设置密码界面时按需加载。
- 语言：TypeScript 7.0.2。`tsconfig.json` 在开启 `strict` 的基础上额外启用 `noUncheckedIndexedAccess`（下标访问类型包含 `undefined`）和 `exactOptionalPropertyTypes`（可选属性不接受显式传入 `undefined`）。
- 代码检查：`oxlint` 1.89.0，配合 `oxlint-tailwindcss` 1.16.0、`oxlint-tsgolint` 7.0.2005，执行命令为 `pnpm lint`。
- 格式化：`oxfmt` 0.75.0，配置在 `.oxfmtrc.json`。`pnpm fmt` 修改格式，`pnpm fmt:check` 仅检查格式不修改文件。`pnpm check` 依次运行 `oxlint`、`oxfmt --check` 和 `pnpm exec tsc --noEmit`。
- 类型检查与构建：`pnpm build`（等价于 `pnpm exec tsc --noEmit && vite build`），产物输出到已忽略的 `dist/`。
- 构建分块配置：`vite.config.ts` 使用 Vite 8（rolldown 内核）的 `build.rolldownOptions.output.codeSplitting.groups` 拆分第三方包（旧 `manualChunks` 已废弃），拆出 `vendor-react`（react、react-dom、scheduler、react-router，实测约 254.7 kB）和 `vendor-markdown`（react-markdown、remark、rehype、micromark、katex，约 413.6 kB；与代码高亮共用的 14 个底层包排除在分组外，保证高亮分块约 45.6 kB 独立按需加载），首屏主块约 201.2 kB；`/admin` 控制台通过 `React.lazy` 拆为独立分块（`AdminConsole-*.js` 约 15.0 kB，gzip 约 3.9 kB），ECharts（约 604.6 kB，gzip 约 205.0 kB）与 zxcvbn 字典（4 个分块）也都按需加载。`build.sourcemap` 设为 `'hidden'`，构建时生成 `.map` 文件但不在 JS 末尾写 `sourceMappingURL` 注释，`pnpm run deploy`（`scripts/deploy-upload.sh`）上传产物时会排除 `*.map`。
- 多语言文案（i18n）：按功能拆分在 `src/i18n/` 下的 `index`、`common`、`chat`、`auth`、`admin`、`errors`、`format` 七个文件里，每个文件内简体中文、繁体中文、英文并排维护。类型由简体中文对象通过 `typeof` 推导为 `Messages`，繁体中文和英文对象在分域文件与 `index.ts` 汇总处都做显式类型约束，漏掉任何一个键都会在 `tsc` 编译阶段报错。带参数的文案用 `src/i18n/format.ts` 的 `format(template, {name})` 做具名插值。接口错误映射规则在 `src/api/failure.ts` 和 `src/i18n/errors.ts`：简体中文界面优先直接显示后端返回的中文 `detail`；英文和繁体中文界面按 HTTP 状态码映射本地化文案（覆盖 403、404、408、413、422、429、500、502、503，401 按 `reason` 区分 `expired` 和 `disabled`，响应格式异常由 `UnexpectedResponseError` 单独映射），未命中的状态码再回退显示 `detail`。修改密码页客户端校验的简体中文提示与后端 `check_password_policy` 保持逐字一致。
- 部署：真实路径路由要求托管服务器配置 SPA 回落（未知路径返回 `index.html`），完整配置见 [NGINX_SPA_DEPLOYMENT_GUIDE.md](NGINX_SPA_DEPLOYMENT_GUIDE.md)。
- 测试脚本：`pnpm test` 只打印「本项目不使用测试框架，见 AGENTS.md」并以状态码 0 退出。仓库没有自动化测试。

## 后端

后端命令均在 `server/` 目录下通过 `uv run` 执行，不要直接调用全局 `python` 或 `pip`。当前主要依赖版本：

- 语言与包管理：Python 3.13，uv 0.12.13（构建后端 `uv_build`）。
- Web 框架：FastAPI 0.162.0（底层 Starlette 1.10.0），通过 uvicorn 0.54.0 启动，只监听 `127.0.0.1:3001`；表单与文件上传解析依赖 `python-multipart` 0.0.33。访问上游 FastGPT 使用 `httpx2` 2.16.0 的异步客户端，URL 用 `furl` 2.1.4 拼接。
- 数据库：PostgreSQL 18.6（Homebrew），驱动 `psycopg` 3.3.6，ORM 为 SQLAlchemy 2.1.6。
- 数据库迁移：Alembic 1.20.1，脚本在 `server/migrations/`（`0001` 为 `login_token.expires_at` 索引，`0002` 为 `account.must_change_password` 列，`0003` 为 `message.feedback` 列，`0004` 为 `attachment` 与 `attachment_chunk` 两张对话附件表）。表结构改动统一新增迁移脚本，规范见 [server/AGENTS.md](../server/AGENTS.md)「迁移」一节。
- 配置校验：Pydantic 2.14.1，`pydantic-settings` 2.16.1。
- 密码与图像处理：`argon2-cffi` 25.1.0（Argon2id 密码哈希）；`pillow` 13.0.0 与 `pillow-heif` 1.8.1（头像方向纠正、居中裁剪缩放为 256×256 PNG，以及对话附件图片校验、HEIC/HEIF 自动转码与 320px WebP 缩略图生成）。
- 进行中回答缓存与限流：Redis 服务器 8.10.2（Homebrew），Python 客户端 `redis` 8.1.0（使用 `redis.asyncio`）。
- 代码检查与类型检查：`ruff` 0.17.2；`basedpyright` 1.40.2（`standard` 档，配置在 `server/pyproject.toml` 的 `[tool.basedpyright]` 节）。
- 格式化：`ruff format`（配置在 `server/pyproject.toml` 的 `[tool.ruff.format]`）。`uv run ruff format .` 修改代码格式，`uv run ruff format --check .` 仅检查格式不修改文件。在仓库根目录执行 `bash scripts/check-server.sh` 会依次运行 `ruff check`、`ruff format --check` 和 `basedpyright`。

`uv run server` 是 `pyproject.toml` 注册的入口命令，启动监听 `127.0.0.1:3001` 的单进程 uvicorn 服务。路由按功能拆分在 `server/src/server/api/` 下，`app.py` 只负责装配应用、生命周期、中间件和异常处理器；请求与响应模型集中定义在 `server/src/server/api/schemas.py`。

`server/src/server/core/headers.py` 里的 `SecurityHeaders` 是纯 ASGI 中间件，注册在 `app.py` 最外层，为所有 HTTP 响应补充三条安全响应头（若路由端点已自行设置同名响应头则不覆盖）：`X-Content-Type-Options: nosniff`（禁止浏览器猜测 MIME 类型）、`X-Frame-Options: DENY`（禁止任何页面通过 iframe 嵌入本应用）、`Referrer-Policy: same-origin`（跨源跳转不发送 Referer）。`Content-Security-Policy` 和 `Strict-Transport-Security` 这类与证书及反向代理部署绑定的响应头留给 Nginx 统一发送，避免应用层和代理层重复设置。

## 本地启动

仓库根目录没有 `pnpm dev`，前端和后端分两个终端启动：

```bash
pnpm run dev:frontend
pnpm run dev:backend
```

`dev:frontend` 启动 Vite 开发服务器；`dev:backend` 执行 `scripts/start-server.sh` 启动监听 `127.0.0.1:3001` 的接口服务。

新数据库首次运行前需要建表并写入预设账号：

```bash
cd server
uv run python -m server.db.init
```

已有数据库在表结构有更新时执行迁移：

```bash
cd server
uv run alembic upgrade head
```

日常开发命令清单见 [AGENTS.md](../AGENTS.md) 的「常用指令」一节和 [server/AGENTS.md](../server/AGENTS.md) 的「常用指令」一节。

## 环境变量

所有服务端配置都写在仓库根目录的 `.env`（已被 Git 忽略，示例说明见 `.env.example`）：

- FastGPT 连接：`FASTGPT_BASE_URL`（访问地址，以 `/api` 结尾）、`FASTGPT_API_KEY`、`FASTGPT_APP_ID`，以及 `FASTGPT_READ_TIMEOUT_SECONDS`（等待上游首个字节和两次数据块之间的读超时，默认 30 秒）。
- PostgreSQL 连接：`DATABASE_HOST`、`DATABASE_PORT`、`DATABASE_NAME`、`DATABASE_USER`、`DATABASE_PASSWORD`。
- Redis 连接：`REDIS_HOST`、`REDIS_PORT`、`REDIS_KEY_TTL_SECONDS`（进行中轮次键的过期秒数，必填，`.env.example` 中示例值为 600）、`REDIS_USER`、`REDIS_PASSWORD`。
- 调试开关：`DEBUG`（设为 `1` 开启调试日志和全文日志；`0` 或其他值为关闭，关闭时若 FastGPT 三项配置为空则拒绝启动）。
- 登录人机验证：`TURNSTILE_SECRET`（Cloudflare Turnstile 的服务端密钥）和 `TURNSTILE_HOSTNAMES`（允许通过校验的前端主机名列表，逗号分隔；本地开发填 `localhost`，正式部署填真实域名且不要保留 `localhost` 或 `127.0.0.1`）。

变量名不要以 `VITE_` 开头。Vite 会把 `VITE_` 前缀的变量打包进前端静态资源，导致密钥泄露到浏览器。`.env` 只由后端在 `server/src/server/core/config.py` 读取（配置模型 `Settings` 定义在同一模块）。

## Git

提交信息由 `.githooks/commit-msg` 检查：全英文，格式为 `type: subject`，类型后不带括号。分支名在推送前由 `.githooks/pre-push` 按 [Conventional Branch 1.1.0](https://conventionalbranch.org/v1.1.0/spec.json) 的正则（Perl 匹配）检查。详细规则见 [AGENTS.md](../AGENTS.md) 的「Git」一节。

新克隆仓库后在根目录执行一次：

```bash
bash scripts/setup-hooks.sh
```

该脚本会把当前仓库的 `core.hooksPath` 指向 `.githooks` 并为钩子加上可执行权限。

代码检查在本地和远端共用同一套步骤：

- `.githooks/pre-commit`（由 `setup-hooks.sh` 一并启用）在每次提交前调用 `scripts/check-all.sh`，仅执行只读检查而不修改文件，通常在数秒内完成。任一步骤未通过时会输出对应的步骤名称与单独复验命令；紧急情况下可使用 `git commit --no-verify` 跳过本地钩子，但远端 CI 仍会执行完整检查。
- `bash scripts/check-all.sh` 在仓库根目录串联执行四步：前端 `pnpm lint`（`oxlint`）、前端 `pnpm fmt:check`（`oxfmt --check`）、前端 `pnpm exec tsc --noEmit`，以及 `bash scripts/check-server.sh`（后端 `ruff check`、`ruff format --check` 和 `basedpyright`）。
- `.github/workflows/ci.yml` 在推送到 `main` 分支及所有 pull request 时自动触发：前端作业按锁文件安装依赖后执行 `pnpm check` 与 `pnpm build`，后端作业按锁文件同步依赖环境后执行 `ruff` 检查、格式校验与 `basedpyright` 类型检查。CI 环境未配置 PostgreSQL 和 Redis，不执行数据库迁移，也不启动后端服务（2026-11-06 首次推送 GitHub 实测前端作业耗时 29 秒、后端作业耗时 11 秒通过）。

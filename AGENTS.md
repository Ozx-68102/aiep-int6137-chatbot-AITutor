# Agent Guidelines

本仓库是 H^2 Bot：聊天页面在 `src/`，接口服务在 `server/`。本文件只写「从代码里读不出来、猜错代价高」的事。

## 最重要的一条

没有我的明确许可，不要动手实现。我回答你的问题、给你补充信息，都不算许可；只有我明确表示可以动手了，才动手。

在那之前只做只读的事：读文件、搜索、查资料、分析问题、给方案、列下一步能做什么。不写文件、不改代码，也不跑会改动仓库的命令（`pnpm install`、`pnpm fmt`、`pnpm build`、`uv sync`、`git add`、`git commit` 都算改动）。只读的命令随便跑：`pnpm check`、`pnpm exec tsc --noEmit`、`bash scripts/check-server.sh`、`git status`。

遇到大改动，不管前面许没许可，都停下来：说清楚为什么这么改、要动哪些地方、有什么风险，然后等我的明确许可再继续，不准不声不响干大事。算大改动的包括：一次动多个文件、改数据结构或接口契约、加依赖或换工具、动登录/会话/流式这类核心链路、动真实数据、起服务。

## 说话和写文档

- 文档和对话都用人类的自然语言，不用自造词和行话。指代一个概念时，用仓库里已有的叫法，或者拿平常话直接解释，不要发明新词。
- 判断标准：IT 或 AI 领域的教材里不会出现的行话、黑话、缩略语、自造词（例如「孤儿键」「上一世进程」「拍板」）一律不用。有对应的标准术语就用标准术语；没有就用平常话直接解释；不为节省字数发明缩写（2026-11-06 维护者许可下全项目清理过一遍这类词）。
- 文档里的编号和日期标记（FINDINGS 按日期索引的条目、UI_WARNINGS 的第几条规则这类）是给 AI 助手定位原文用的，不是对话用语。跟我说话时不要扔个编号让我自己回去翻条目，把那条内容用自然语言讲出来；要给出处，编号附在话后面。
- 说话用陈述语气，少用问句：全程平等探讨，可以列出下一步能做的事，但不要在结尾用「要不要…」「需要吗…」这种问句逼我做决定，也不要把选项包装成二选一或多选一，更不要推销。

## 去哪儿找什么

- 产品与本地运行：[README.md](README.md)
- 工具版本、环境变量、本地启动、Git 钩子：[docs/TECH.md](docs/TECH.md)
- 实测到的反直觉行为（浏览器、库、平台层）：[docs/FINDINGS.md](docs/FINDINGS.md)。新发现追加到那里，不写密钥、密码、cookie，也不贴 `logs/` 里的内容（`logs/server.log` 里写着用户提问和 FastGPT 的上游原文，超过 5MB 会轮转归档）
- FastGPT 上游的接口与行为实测：[docs/FASTGPT_API.md](docs/FASTGPT_API.md)
- 聊天流协议与轮次生命周期（四种帧、停止、重试、刷新续传、`message` 表）：[docs/CHAT_STREAM_PROTOCOL.md](docs/CHAT_STREAM_PROTOCOL.md)
- 登录态、令牌与限流（cookie、令牌清扫、401 原因、防暴力破解、人机验证）：[docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md](docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md)
- 账号、密码规则、控制台与头像：[docs/ACCOUNT_MANAGEMENT.md](docs/ACCOUNT_MANAGEMENT.md)
- 轮次日志与排查（`turn_summary`、`DEBUG` 开关、`server.chat.dump`）：[docs/TURN_LOGGING_AND_DIAGNOSTICS.md](docs/TURN_LOGGING_AND_DIAGNOSTICS.md)
- 聊天页面行为（滚动、等待气泡、打字机播放、轮询、错误边界、会话过期时的原页保留状态）：[docs/CHAT_PAGE_BEHAVIOR.md](docs/CHAT_PAGE_BEHAVIOR.md)
- 气泡下方的提示、重试、编辑重发、复制与点赞点踩：[docs/MESSAGE_ACTIONS.md](docs/MESSAGE_ACTIONS.md)
- 界面上的提示（警示框、气泡脚注、表单错误行、Toast）放在哪里、什么颜色：[docs/UI_WARNINGS.md](docs/UI_WARNINGS.md)
- UI 组件体系：daisyUI 5（类名速查 daisyui.com/components）；主题变量和插件接线在 `src/index.css`
- Nginx 部署与前端路由回落：[docs/NGINX_SPA_DEPLOYMENT_GUIDE.md](docs/NGINX_SPA_DEPLOYMENT_GUIDE.md)
- 控制台/家长端的定位决定和香港私隐法规依据：[docs/PARENT_PORTAL_PRIVACY.md](docs/PARENT_PORTAL_PRIVACY.md)
- 后端特有的规矩和命令：[server/AGENTS.md](server/AGENTS.md)

## 守则

- 信息不足先问：需求、接口、字段、配置不清楚时停下来问并说明理解，不猜、不臆造。
- 遵循 YAGNI（You Aren't Gonna Need It）：给方案、审代码和写实现都只解决当前明确存在的需求与问题，不为假想的未来场景、理论上的极端情况做预留或过度防御，也不顺手添加未要求的抽象和功能。
- 不推送。推送只能维护者做：远端推送后禁止删除和改写提交树，模型推上去的东西一旦有问题就再也改不了。提交自己做（维护者给了常驻许可），具体规矩见「Git」一节。
- 不擅自加依赖、换包管理器、改目录结构，如有需要直接提出来，不要静默绕过这些问题。
- 依赖优先于手写：成熟三方库能做的事，就点名那个库、让维护者装，不要因为自己装不了依赖就手写一份实现凑合。装不装由维护者定，该说的必须说。
- 依赖目前只能由维护者装：agent 沙箱里 pnpm 会把 store 切到 `node_modules/.pnpm-store`，维护者终端里用的是 `~/Library/pnpm/store`，两边对不上，pnpm 会报 `ERR_PNPM_UNEXPECTED_STORE`。沙箱里装一次，维护者下一次 `pnpm add` 就会碰到这个错。store 目录固定下来之后这条可以放开，细节见 [docs/FINDINGS.md](docs/FINDINGS.md) 里 2026-10-31 那条。
- 聊天页面在 `src/`，接口服务在 `server/`。浏览器只访问本仓库的接口，不直连 FastGPT。FastGPT 的工作流和知识库不在本仓库改，那边的事找 FastGPT 的维护者。我们对接的 FastGPT 是同学搭建的私有化部署，v4.17.4 基线，接口以官方源码为准，不要照文档站抄（见 [server/AGENTS.md](server/AGENTS.md) 的「FastGPT 的版本基线」）。
- 登录状态存在浏览器的 `login` cookie 里，请求都要带上它：普通请求走 `src/api/http.ts` 里的 `requestEmpty` / `requestJson`，流式回答在 `src/api/chat.ts`，两处都已经带上 `credentials: 'include'`。不要另写 fetch，也不要用绝对地址；服务端没有配 CORS，跨源请求会被浏览器拦下。
- 用户名和语言另外记在 localStorage 的 `h2bot-profile` 里，自定义头像数据分键记在 `h2bot-avatar` 里（`src/session/profile-cache.ts`）：接口服务连不上的时候靠它们保留当前用户名、头像和界面语言，退出登录时要一并清掉，别当成冗余删了。
- 密钥只放根目录 `.env`（已忽略）。不进前端代码、不加 `VITE_` 前缀。
- 界面一律用 daisyUI 5 的组件类（`btn`、`input`、`card`、`alert`、`chat`、`table`、`menu`、`avatar`、`loading` 等），不再手写「描边 + 圆角 + hover 变色」这类 utility 组合。颜色优先用语义类（`btn-primary`、`text-error`、`bg-base-200`），它们在 `aiep` 主题下与 stone/emerald 色板同值。类名的权威参考是 `node_modules/daisyui/components/*.css`（按钮在 `button.css`，不在 `btn.css`），别凭记忆猜。
- 聊天气泡是 `.chat` 包装加 `.chat-bubble` 双层结构（`src/components/chat/message-class.ts`），气泡下方的按钮需包裹在 `.chat-footer` 内，否则在 `.chat` 的 grid 布局下会发生位置偏移。
- 提示面（警示框、行内表单错误、Toast、气泡脚注）背景一律 `bg-base-100` 白底、文字一律 `base-content` 黑字，语义色只出现在图标上（红 `text-error`、琥珀 `text-warning`、绿 `text-success`）；不要用 `alert-error` / `alert-warning` / `alert-success` 的整块语义色背景（2026-11-04 维护者决定，规则正文在 [docs/UI_WARNINGS.md](docs/UI_WARNINGS.md)）。
- `src/components/shell/Modal.tsx` 面板上的 `opacity-100 scale-100` 两个类用来覆盖 `.modal-box` 的默认隐藏样式：daisyUI 靠 `.modal-open` 父级解锁可见，而本项目用的是自建 portal 外壳、没有那个父级。删掉这两个类，所有弹窗会保持透明不可见。
- 会话行和语言菜单的浮层保持 `createPortal` 结构，不要换成 daisyUI 的 dropdown：dropdown 依赖行内定位，会受限于行上动画产生的 `transform` 层叠上下文与包含块（原理见 [docs/FINDINGS.md](docs/FINDINGS.md) 2026-10-31 那条）。
- CSS 注释里不要出现 `col-*/offset-*` 这种带 `*/` 的写法：注释会提前终止，后面的 `@plugin` 块被静默丢弃。构建照常成功，只有一条 `Unexpected token` 警告，产物却少了整个插件（2026-11-03 遇到过）。
- 格式交给工具：写完跑对应的 fmt 命令，不要手动改回去对抗格式化结果。
- 工作草稿不进仓库目录：中间稿、对比输出、导入数据、一次性脚本这类临时文件一律放系统临时目录（`/tmp` 或 `$TMPDIR`），用完即删；确实需要放进仓库的，名字用 `.tmp-` 前缀，收尾前自己删掉。结束工作前过一遍 `git status`：除维护者自己的文件外不应有新的未跟踪残留，不要让维护者每次提醒（2026-11-06 遇到过一个会话把 `push-scratch/` 留在根目录十几个小时没人清理）。维护者自己的未跟踪文件（资料、讨论稿）不要动，也不要替维护者决定去留。

## 验收

- 改完 `src/`：`pnpm check`（`oxlint` + `oxfmt --check` + `tsc --noEmit`）和 `pnpm build`（build 里已经带类型检查，几秒就完，产物在 `dist/`）。
- 只想做类型检查、不产出 `dist/` 时：`pnpm exec tsc --noEmit`。
- 改完 `server/` 里的代码：按 [server/AGENTS.md](server/AGENTS.md) 的「验收」一节做。
- 改完界面、跳转或页面状态：在浏览器里点一遍受影响的流程；没有浏览器工具就说明哪一步没验。
- 本仓库没有自动化测试，不要引入测试框架。

## Git

- 一次逻辑改动一个提交；改完自己提交，不用等许可。发现问题了再补一个提交，不改写已推送的历史，不强推；改写历史、删文件这类破坏性操作一律先要许可。
- 远端开着禁止删除和禁止强推，别去关它。要改已经推送的内容，用新提交、`git revert` 或 `git commit-tree`；推送之后不要强推，要解除这两条规则先问维护者。
- 提交说明用英文写成 `feat: add session pinning` 这种样子：类型、冒号、一句话；类型后面不要加括号（`feat(server): ...` 会被钩子拒绝）。
- 类型按语义选：用户能感知到的界面或能力变化（含视觉改版）用 `feat`；纯代码排版用 `style`；行为不变的重构用 `refactor`；依赖增删用 `chore`。
- 提交信息必须自足：只描述改动本身，标题和正文都不得出现只存在于开发会话或特定工具链里的词（wave/波次编号、phase/期数编号、LayerFS 与宿主工具名、复刻、回灌这类一律禁止；2026-11-06 经维护者许可把历史里 23 笔旧消息清理成了自足表述）。从 LayerFS 侧复制提交到 git 时，原信息含这类词就当场改写，不照抄；LayerFS 侧自己的提交信息不受此限。
- 分支名遵循 Conventional Branch（https://conventionalbranch.org）：`main`、`master`、`develop` 不用前缀；其余写成 `<type>/<description>`。类型只用 `feature`、`feat`、`bugfix`、`fix`、`hotfix`、`release`、`chore`，以及 `ai`、`copilot`、`cursor`、`claude`、`codex`。描述只用小写字母、数字、连字符和点，例如 `feature/add-login-page`。推送前由 `.githooks/pre-push` 检查，正则是 https://conventionalbranch.org/v1.1.0/spec.json 里的那条，用 Perl 匹配。
- 远端 GitHub 已经导入同一份分支名规则集（https://conventionalbranch.org/enforce/#rulesets）。不合规的分支名推不上去，本地用 `--no-verify` 跳过钩子也绕不过。
- 用 LayerFS 并行开发时，最终合并在 LayerFS 里做，零冲突才写进 git：用 `git commit-tree` 把那边的分支和提交复制过来，拓扑、每个提交的时间戳、每一步的改动痕迹都原样保留。唯一例外是只建目录的步骤（LayerFS 的 `fs.mkdir` 提交）：git 不跟踪空目录，这类步骤没有对应物，复制时跳过、让后续提交直接挂到上一个有内容的提交上，git 历史里不允许出现零改动的空提交（2026-11-06 遇到过）。分支名和提交信息按上面两条钩子规矩写（`commit-tree` 是底层命令，不触发钩子，所以要逐条拿 `.githooks/commit-msg` 预检）。复制出来的合并提交，信息里引用的分支名要用 git 侧的合规名（`feature/password-relax` 这种），不要原样复制 LayerFS 的合并消息，因为 LayerFS 分支名不允许斜杠，照抄过来必不合规（2026-11-03 遇到过）。有冲突就停下来问维护者怎么合，不自己决定。
- 反方向（本地 git 领先 LayerFS，要同步回去）走这套流程：先 fork 分支，按 git 提交逐个执行 `fs.apply`（文件内容取 `git show <hash>:<path>`，提交信息照抄，保留中间状态），再对比全量文件 md5 复验零差异，在沙箱里构建验证后执行 `branch publish`。不要用 `layerfs init` 重建（macOS 上它本身有缺陷，无法完成初始化且会写坏项目记录，见 [docs/FINDINGS.md](docs/FINDINGS.md) 2026-11-03 两条）。
- LayerFS 沙箱里前端命令可用，但 `main` 已不再带 `node_modules`（2026-11-05 重新初始化后只留源码）：挂载工作区后先运行 `CI=true pnpm install --frozen-lockfile`（镜像里有热缓存，实测约 10 秒），然后 `pnpm check`、`vite build` 都实测通过；npm 不能在 pnpm 树里运行（会报 `catalog:` 协议错误）。早先「main 的 node_modules 按 Linux 重建并发布」的说法已随重新初始化作废，相关历史见 [docs/FINDINGS.md](docs/FINDINGS.md) 2026-11-03 条目。
- 同步完成之后，把本轮在 git 里建的分支删掉（`git branch -d` 只删已合并的，删不丢内容；这一步属于常驻许可，不用再问）。
- 保留合并拓扑是为了防止并行修改同一个文件时出问题：文件不相交时线性提交的信息一样全，但两条线改了同一个文件时，线性重放会静默覆盖掉一边的改动，只有真合并会把冲突报出来。
- 新克隆后执行一次 `bash scripts/setup-hooks.sh`。
- 不提交 `.env`、`server/.venv`、`logs/`。

## 常用指令

### 前端（仓库根目录）

- `pnpm install`：装依赖，只用 pnpm。装依赖由维护者执行，原因见上面「守则」里关于 store 目录的那条。
- `pnpm run dev:frontend`：启动前端开发服务器。
- `pnpm run dev:backend`：启动后端接口服务（`127.0.0.1:3001`）。
- `pnpm lint`：跑 `oxlint`，含类型相关规则。
- `pnpm fmt`：按 `.oxfmtrc.json` 改格式。
- `pnpm fmt:check`：只查格式，不改文件。
- `pnpm check`：`oxlint`、`oxfmt --check` 和 `tsc --noEmit` 一起跑。
- `pnpm build`：类型检查并打包到 `dist/`。
- `pnpm exec tsc --noEmit`：只做类型检查，不产出 `dist/`。
- `pnpm preview`：预览 `dist/`。
- `pnpm run deploy`：通过 `scripts/deploy-upload.sh` 把 `dist/` 和 `server/` 同步到部署服务器。
- 前端开发服务器会把 `/api/...` 转发给 3001 端口的后端接口服务，所以前端只写相对路径。
- 没有 `pnpm dev`：前端与后端是两个独立进程，需在两个终端分别启动；后端服务未启动时页面会提示无法连接到服务器。
- `pnpm test` 只输出一句「本项目不使用测试框架，见 AGENTS.md」并正常退出（退出码 0），仓库没有测试框架。

后端的命令在 [server/AGENTS.md](server/AGENTS.md) 的「常用指令」一节。

# 后端说明

后端是 `server/` 里的 FastAPI 服务，只监听本机 3001 端口。跨项目的规矩见仓库根目录的 [AGENTS.md](../AGENTS.md)；这个文件只写后端特有的事。

## 说话和写文档

（与仓库根目录 AGENTS.md 的同一节。维护者要求两个文件都把这节放在最前面，这里原文重复。）

- 文档和对话都用人类的自然语言，不用自造词和行话。指代一个概念时，用仓库里已有的叫法，或者拿平常话直接解释，不要发明新词。
- 判断标准：IT 或 AI 领域的教材里不会出现的行话、黑话、缩略语、自造词（例如「孤儿键」「上一世进程」「拍板」）一律不用。有对应的标准术语就用标准术语；没有就用平常话直接解释；不为节省字数发明缩写（2026-11-06 维护者许可下全项目清理过一遍这类词）。
- 文档里的编号和日期标记（FINDINGS 按日期索引的条目、UI_WARNINGS 的第几条规则这类）是给 AI 助手定位原文用的，不是对话用语。跟我说话时不要扔个编号让我自己回去翻条目，把那条内容用自然语言讲出来；要给出处，编号附在话后面。
- 说话用陈述语气，少用问句：全程平等探讨，可以列出下一步能做的事，但不要在结尾用「要不要…」「需要吗…」这种问句逼我做决定，也不要把选项包装成二选一或多选一，更不要推销。

## 常用指令

在 `server/` 里执行：

- `uv sync`：按 `uv.lock` 安装依赖（Python 版本锁定 3.13）。
- `uv lock --check`：检查锁文件。
- `uv run ruff check .`：代码规范检查。
- `uv run ruff format .`：按 ruff 规则格式化代码。
- `uv run ruff format --check .`：仅检查代码格式，不修改文件。
- `uv run basedpyright`：类型检查（standard 档，配置在 `pyproject.toml` 的 `[tool.basedpyright]` 节）。
- `uv run server`：启动后端服务，等价于仓库根目录的 `pnpm run dev:backend`。
- `uv run python -m server.db.init`：为新数据库建表并创建预设账号，账号已存在时不修改密码。不要在每次启动服务时执行；已有数据库升级表结构请使用下面的 Alembic 迁移。
- `uv run alembic upgrade head`：将已有数据库升级到最新表结构。
- 前后端全量静态检查在仓库根目录执行：`bash scripts/check-all.sh`（`.githooks/pre-commit` 执行的也是该脚本）。

启动服务前，本机 PostgreSQL 和 Redis 必须处于运行状态。如需一次执行后端三项静态检查，可在仓库根目录运行 `bash scripts/check-server.sh`。

## 验收

- 改完后端代码：`uv run ruff check .`、`uv run ruff format --check .` 和 `uv run basedpyright`。

## 迁移

表结构变更使用 Alembic 管理：配置位于 `alembic.ini`，脚本位于 `migrations/`（入口为 `migrations/env.py`，版本文件位于 `migrations/versions/`）。

- 执行迁移：`cd server && uv run alembic upgrade head`。
- 表结构变更（新增列、新增索引、修改约束）一律编写新的迁移文件，不再往 `db/init.py` 中添加 `_ensure_*_column` 这类手写字段补丁；已有的补丁函数保持原样保留。
- 版本文件的 revision id 使用四位递增编号（`0001`、`0002`……），文件名为 `<rev>_<slug>.py`；新迁移的 `down_revision` 指向当前最新版本。
- 新数据库初始化仍使用 `create_all`：`uv run python -m server.db.init` 继续负责新库建表和创建预设账号。两条路径产出的表结构必须一致：模型中声明的索引（如 `ix_login_token_expires_at`）由 `create_all` 创建，迁移文件中使用 `CREATE INDEX IF NOT EXISTS` 这类幂等写法，无论先后执行顺序如何都不会冲突。
- `migrations/env.py` 复用 `server.db.session.get_engine()` 获取数据库 URL，不在 `alembic.ini` 中另行配置，也不复制密钥读取逻辑。

## FastGPT 的版本基线

FastGPT 是同学搭建的私有化部署，当前基线是 v4.17.4（2026-12-08 从学校 MaaS 平台的 v4.14.5 换过来，差异见 [docs/FASTGPT_API.md](../docs/FASTGPT_API.md)）。

它的接口清单不要照文档站看：

- 文档站 doc.fastgpt.io 的「对话接口」页不一定对应我们的版本。从 4.15.0 起官方不再手工维护接口说明，改成放在部署根地址的 `/apidoc/devapi` 和 `/apidoc/systemopenapi`（不在 `/api` 下），我们这个部署上两个地址都能打开，可以拿来对照实际暴露的路由。
- FastGPT 的接口说明分三层：代码里的 OpenAPI 定义（`packages/global/openapi/**`，每个路由带 summary 和 description）、文档站的手写页（`document/content/docs/**`），以及部署上的自动清单。文档没写而源码里有是常态，两边都不是全集。
- 要确认某个接口是否存在、路径和参数是什么，直接查阅官方仓库 tag `v4.17.4` 的源码，再通过实测确认。聊天相关的实现在 `projects/app/src/pages/api/`，OpenAPI 定义在 `packages/global/openapi/core/chat/`，单轮问答的数据库写入和生成锁在 `packages/service/core/chat/`。

看源码不用克隆整个仓库，取单个文件就行：

```bash
curl -sL https://raw.githubusercontent.com/labring/FastGPT/v4.17.4/<路径>
```

## 对接的上游接口

- 对话生成调用 `POST {访问地址}/v2/chat/completions`（v2 接口）。v1 与 v2 的请求和响应结构基本一致，区别在于工作流的停止判定机制：v2 检查 Redis 中的停止标记，v1 仅检测客户端连接是否断开。`stream: true` 时，上游以 HTTP 200 响应并在流内发送一帧 `event: error` 报告业务错误，不会返回非 200 状态码。
- 停止上游生成需额外调用 `POST {访问地址}/v2/chat/stop`，请求体为 `{appId, chatId}`。在 v2 接口下，仅断开客户端连接无法中止上游工作流（实测若不调用停止接口，上游会继续生成完整回答）。v4.17.4 的停止接口在写入停止标记后立即返回，不等待工作流结束；同时每场会话设有生成锁，在锁释放前发起下一轮请求会被上游以 `chatIsGenerating` 拒绝，因此调用停止接口后需通过 `POST {访问地址}/core/chat/history/getHistoryStatus` 轮询等待生成锁释放（`server/src/server/chat/streaming/stopping.py`）。
- 重试或编辑重发时删除上游旧轮次调用 `DELETE {访问地址}/core/chat/record/delete`（参数置于 JSON 请求体）。v4.14.5 中的 `core/chat/item/delete` 已移除。
- 接口依据与实测记录见 [docs/FASTGPT_API.md](../docs/FASTGPT_API.md)。

## 边界

- 没有我的明确许可，不要动手实现：我回答你的问题、给你补充信息，都不算许可；只有我明确表示可以动手了，才动手。在那之前只做只读的事，不写文件、不改代码、不跑会改动仓库的命令。
- 遇到大改动，不管前面许没许可，都停下来：说清楚为什么这么改、要动哪些地方、有什么风险，然后等我的明确许可再继续，不准不声不响干大事。算大改动的包括：一次动多个文件、改数据结构或接口契约、加依赖或换工具、动登录/会话/流式这类核心链路、动真实数据、起服务。
- 依赖优先于手写：Python 这边一样，PyPI 上成熟的库能做的事，直接提出来让维护者 `uv add`，不要因为 agent 自己装不了依赖就手写一份替代实现凑合。装不装由维护者定，该说的必须说。
- Python 版本锁在 3.13（`.python-version` 和 `pyproject.toml` 的 `requires-python`），不要改。
- FastGPT 的地址、应用 id、变量名、登录方式和接口路径都不臆造，缺了就问。
- 密钥只放仓库根目录 `.env`（已忽略），由 `server/src/server/core/config.py` 读取。不写进代码，也不写进日志。
- 日志在仓库根目录的 `logs/server.log`，超过 5MB 会轮转归档。里面写着用户提问和 FastGPT 的上游原文，不要贴进提交说明、文档或 issue。
- 新增的 Redis 键空间必须统一使用 `h2botapp-chat:` 前缀：应用连接的 Redis 用户 `h2bot_app` 的 ACL 仅放行该前缀，使用其他前缀会触发 `NoPermissionError`；且按照「Redis 不可用时降级放行」的容错逻辑，该错误不会直接抛出，对应功能会静默失效。如需新增其他前缀，须先请维护者更新 ACL。实测记录见 [docs/FINDINGS.md](../docs/FINDINGS.md) 2026-11-02 条目。
- 后端只能以单 worker 模式运行，不要添加 `--workers` 参数：中止单轮问答依赖在当前进程内查找并取消对应的后台任务，服务启动时的残留状态清理、过期令牌清扫以及 `/api/events` 进程内推送总线也均按单进程设计。开启多 worker 时，停止请求很可能被分发到其他进程，因找不到任务而直接返回成功，导致用户点击停止后上游回答仍在继续生成。遇到容量瓶颈时应优先精简数据库查询与提升服务器规格。详见 [docs/CHAT_STREAM_PROTOCOL.md](../docs/CHAT_STREAM_PROTOCOL.md)「单进程前提」一节。
- 环境配置模型在 `server/src/server/core/config.py`，HTTP 接口请求与响应模型统一汇总在 `server/src/server/api/schemas.py`。

## 登录状态

登录凭据保存在名为 `login` 的 cookie 中：cookie 存放令牌明文，数据库的 `login_token` 表存储其哈希值。有效期为 7 天，除 `/api/status` 外，每个携带有效 cookie 的请求都会将有效期顺延 7 天。未通过认证的请求返回 401（JSON 格式；携带已失效 cookie 的会话类 401 还会附带 `reason` 字段，见 [docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md](../docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md)）。返回 401 时服务端不会清除 cookie，主动清除 cookie 的路径仅包括退出登录、控制台退出登录和修改密码；因此携带过期 cookie 的请求会使前端进入原页保留的会话过期状态（在输入区分隔线上方显示提示条并支持在当前页面重新登录），不会直接清空当前页面。

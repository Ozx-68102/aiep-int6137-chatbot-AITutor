# 轮次日志与排查

后端日志的格式、单轮问答摘要字段、`DEBUG` 开关的记录范围及命令行排查工具说明。

日志配置代码在 [server/src/server/core/logging.py](../server/src/server/core/logging.py)，轮次对比工具在 [server/src/server/chat/dump.py](../server/src/server/chat/dump.py)。环境变量与日志文件位置见 [TECH.md](TECH.md) 和 [server/AGENTS.md](../server/AGENTS.md)。

## 日志格式与轮次上下文

写入 `logs/server.log` 的每行格式为：

```
%(asctime)s %(levelname)s %(name)s [turn %(turn_id)s] %(message)s
```

- 对话和停止两个接口在入口处调用 `set_turn_context(turn_id)`，将轮次编号存入 `contextvars`；`logging.Filter`（`_TurnFilter`）会把它注入该上下文产生的每条日志。`asyncio` 创建后台任务时会自动复制上下文，因此流式中继、数据库结算写入等后台任务的日志都会自动带上同一个 `turn_id`；不在轮次上下文内的日志（服务启动、定时清理过期令牌、第三方库）此处输出 `-`。
- 停止接口输出的日志携带同一轮次的 `turn_id`，可与对话接口的日志按编号关联检索。
- 终端控制台输出保持 uvicorn 默认的格式和颜色，不套用文件日志模板。

## 每轮一行：turn_summary

每轮问答结束时（包括请求上游前即命中停止标记的路径），后端通过 `log_turn_summary` 输出一行键值对摘要，便于使用 `grep` 检索与统计。每轮仅输出一次，重试与流结束后的上游历史核对均不会重复输出。

```
turn_summary turn_id=… chat_id=… account_id=… outcome=… duration_ms=… first_byte_ms=… bytes_sent=… stop_sent=… db_written=… progress_events=… done_status=…
```

| 字段 | 含义 |
|---|---|
| `turn_id` / `chat_id` / `account_id` | 轮次编号、会话 id、账号 id（未取到账号时为 `-`） |
| `outcome` | 写入数据库的最终状态：`completed`、`failed` 或 `aborted`（定义在 [chat/status.py](../server/src/server/chat/status.py)） |
| `duration_ms` | 从请求进入到本轮结算完成的耗时（毫秒） |
| `first_byte_ms` | 从开始到收到首个正文内容帧的耗时（毫秒）；未收到任何正文帧时为 `-` |
| `bytes_sent` | 发给前端的正文字节数（不含进度帧） |
| `stop_sent` | 本轮是否向上游发送过停止请求（`yes` / `no`） |
| `db_written` | 结束时的数据库状态更新是否成功（`yes` / `no`） |
| `progress_events` | 本轮转发给前端的进度帧数量 |
| `done_status` | 流内 `done` 帧发给前端的即时结局状态 |

`done_status` 与 `outcome` 在部分场景下会出现差异：流式传输中途报错时，`done` 帧已即时向前端发出 `failed`；随后后端查询上游历史记录核对，若确认上游已在后台完成全文生成，会将数据库中的最终状态更新为 `completed`（职责分工见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「done 帧是即时判断，数据库是最终事实」）。将两个字段并列记录在同一行摘要中，便于排查时直接识别是否发生了流结束后的状态订正。

此外，若上一轮异常结束触发了向 FastGPT 补发停止请求，紧接着发起新一轮请求时，后台流任务会先调用 `wait_for_stop` 等待停止生效（最多 7 秒），该段等待时间会计入新一轮的 `duration_ms` 与 `first_byte_ms`。

## debug 开关与全文日志

默认 `INFO` 级别下，日志只记录请求和响应的元数据，例如 `对话请求 chat_id=… turn_id=… retry_of=… message_len=… attachments=…`、`FastGPT 请求 chat_id=… turn_id=… message_len=… attachments=…`、上游 HTTP 状态码以及每轮的 `turn_summary`。

只有把 `.env` 中的 `DEBUG` 设为 `1`（`settings.debug == 1` 时将 `server` 日志级别切换为 `DEBUG`，见 [server/src/server/core/config.py](../server/src/server/core/config.py)），才会输出以下全文日志：

- 前端发来的对话请求体全文（`logger.debug("对话请求全文 …")`）；
- 发给 FastGPT 的请求体全文；
- 上游流式返回的每一行原文（下节列出的敏感事件除外）；
- 转发给前端页面的每一帧（含进度帧）。

全文日志体量大且包含用户的提问与回答原文，只在复现和排查流式问题时临时开启，日常运行保持关闭。

## 不写入日志的敏感内容

上游在 `detail: true` 下返回的 `flowNodeResponse`（节点输出明细，含历史对话预览）、`flowResponses`（整轮节点输出汇总）和 `updateVariables`（全量工作流变量，含学生相关字段）三类事件，在任何日志级别（包括 `DEBUG=1`）下都不会整行写入日志，只记录事件名和字节长度（见 [server/src/server/upstream/chat_api.py](../server/src/server/upstream/chat_api.py) 的 `_SENSITIVE_EVENTS` 分支）。

上游流内的 `event: error` 帧不受 `DEBUG` 开关影响，始终会记录一行 `FastGPT 流内错误 {...}`（载荷截断至 500 字符）。排查 HTTP 响应状态码为 200 但 `outcome=failed` 的轮次时，可优先检索该日志行：`chatIsGenerating` 表示上游该会话上一轮尚未释放生成锁，`Chat dataId already exists` 表示本轮编号在上游历史记录中已存在（含已软删除的记录）。

日常 `INFO` 级别不含提问和回答正文。无论开启哪种级别，`logs/server.log` 以及下方 `server.chat.dump` 输出的文本预览都不得粘贴到提交说明、文档或公开 issue 中（见 [AGENTS.md](../AGENTS.md) 与 [server/AGENTS.md](../server/AGENTS.md)）。

## 排查工具：server.chat.dump

当某一轮长时间停留在生成中状态、页面报出异常失败，或怀疑 Redis 缓存与 PostgreSQL 表里的记录不一致时，可在 `server/` 目录下运行只读排查脚本：

```bash
uv run python -m server.chat.dump <session_id> [turn_id]
```

- `session_id` 为会话 id（即对话请求中的 `chat_id`）；`turn_id` 为可选参数，传入后会在 `message` 表输出列表中以 `>>` 标记属于该轮的记录行，若表中未找到该轮记录（例如数据库写入失败或已被重试删除）也会输出提示。
- 脚本对照输出两部分数据：Redis 当前保存的进行中回复缓存（状态、轮次编号、提问字数、已生成字数及首尾各 40 字预览），以及数据库 `message` 表按 `seq` 排序的逐行记录（`seq`、角色、`turn_id`、状态、字数和附件数量）。
- 该脚本只读取数据，不会修改 Redis 或 PostgreSQL 中的任何状态；运行前需确保本机 PostgreSQL 和 Redis 正在运行。

## 按轮次编号检索单轮日志

轮次编号同时出现在前端消息、Redis 键和上游回答记录的 `dataId` 中（见 [CHAT_STREAM_PROTOCOL.md](CHAT_STREAM_PROTOCOL.md)「轮次编号」），文件日志里的所有相关行也都带有 `[turn <轮次编号>]` 前缀：

```bash
grep "<轮次编号>" logs/server.log
```

检索结果按时间顺序列出该轮从接收请求、调用上游、转发数据帧、是否触发停止到最终输出 `turn_summary` 的完整执行轨迹；多用户并发提问时也可从交错的日志流中提取单轮完整日志。

## 日志轮转现状

`logs/server.log` 超过 5 MB 时会自动轮转归档（`core/logging.py` 的 `_SizeLogFile`，归档文件命名为 `server-<时间戳>.log`）。程序不自动删除旧归档，归档留存与清理由部署机器的运维人员处理；每次轮转后程序会统计归档文件数量和总体积，一旦超过阈值（默认 20 个文件或 500 MB，由 `core/logging.py` 顶部常量控制），就在日志中输出一行 `WARNING` 提醒人工清理。

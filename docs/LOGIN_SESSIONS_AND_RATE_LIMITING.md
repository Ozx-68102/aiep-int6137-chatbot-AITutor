# 登录态、令牌与限流

登录态与访问保护涵盖登录 cookie 的有效期与续期、`login_token` 表的查询与定时清扫、带 `reason` 的 401 响应、密码尝试限流、首次登录强制改密标记、`/api/events` 登录态推送通道以及 Cloudflare Turnstile 人机验证。

账号功能与密码规则总览见 [ACCOUNT_MANAGEMENT.md](ACCOUNT_MANAGEMENT.md)；会话过期和强制改密在前端页面的交互细节见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)。后端实现分布在 `server/src/server/api/auth.py`、`server/src/server/api/events.py` 和 `server/src/server/auth/`。

## cookie 生命周期

- 学生聊天页的登录凭据保存在名为 `login` 的 cookie 中：cookie 存放随机令牌原文，PostgreSQL 的 `login_token` 表只存令牌的哈希值（`token_hash`，建有唯一索引）。cookie 属性设为 `httponly` 和 `samesite=lax`。
- 除健康检查 `/api/status` 外，每个携带有效 `login` cookie 的请求都会将令牌过期时间顺延至 7 天后（`COOKIE_MAX_AGE`，见 [server/src/server/auth/cookies.py](../server/src/server/auth/cookies.py)），并在响应头中重新设置一次 cookie。
- 维护者决定不设「30 天强制重新登录」这类绝对会话时长上限：用户只要在 7 天有效期内持续使用、未退出登录且未修改密码，登录态即可一直延续。公网部署必须配合 HTTPS 与 `Secure` cookie；一旦怀疑凭据泄露，通过修改密码或控制台重置密码即可立即清空该账号名下的全部令牌（见下文「吊销路径」）。
- 本地开发使用 HTTP，因此当前 cookie 尚未开启 `Secure` 标志，名称也未加 `__Host-` 前缀；正式接入 TLS 部署时需增加配置开关一并启用。
- 管理员控制台使用独立的 `admin_login` cookie，与聊天页的 `login` 互不通用。角色校验位于 `server/src/server/auth/accounts.py` 的 `account_from_cookie` 和 `admin_from_cookie` 中：聊天侧接口只接受 `chat` 角色，`/api/admin/*` 接口只接受 `admin` 角色。

## 令牌表与定时清扫

`login_token` 表（[server/src/server/db/models.py](../server/src/server/db/models.py) 的 `LoginToken`）包含 `id`（UUID 主键）、`account_id`、`token_hash`（唯一）、`created_at` 和 `expires_at` 五列。

- `expires_at` 建有索引 `ix_login_token_expires_at`，供定时删除过期行（`DELETE ... WHERE expires_at <= now()`）和每次请求续期（`WHERE expires_at > now()`）使用。该索引同时声明在 SQLAlchemy 模型元数据（供新库 `create_all` 创建）和 Alembic 迁移 `0001`（使用幂等的 `CREATE INDEX IF NOT EXISTS`）中。
- 过期令牌清扫不在用户请求处理链路中附带执行，由 `lifespan.py` 里的后台循环 `_periodic_sweep_loop` 独立负责（同一循环也会顺带清理超时未绑定的对话附件）：服务启动时立即执行一次，之后每 600 秒执行一次。清扫异常时仅记录警告日志，不退出循环，待数据库恢复后下一轮继续执行。清扫 SQL 带有 `RETURNING account_id`，对被清理了过期令牌的账号，会先核查是否还有其他未过期令牌，确认已无有效令牌时再通过 `/api/events` 发送一条 `reason: "expired"` 的失效推送。
- 表结构变更统一通过 Alembic（`server/alembic.ini` 与 `server/migrations/`）管理，`migrations/env.py` 直接调用应用的 `get_engine()` 读取数据库连接，不重复配置密钥。迁移规范见 [server/AGENTS.md](../server/AGENTS.md)「迁移」一节。

## 每请求的成本

携带 `login` cookie 的请求（`/api/status` 除外）先经过中间件 `RefreshLoginCookie`（[server/src/server/auth/middleware.py](../server/src/server/auth/middleware.py)）：

1. [server/src/server/auth/tokens.py](../server/src/server/auth/tokens.py) 的 `renew_login_token` 将校验与续期合并为一条 SQL：`UPDATE login_token SET expires_at = 新期限 WHERE token_hash = ... AND expires_at > now() AND account_id = account.id RETURNING account_id, must_change_password`（在 PostgreSQL 中编译为 `UPDATE ... FROM account`），单次数据库往返同时完成有效性判断、过期时间顺延和读取该账号的 `must_change_password` 标记，并设 `synchronize_session=False` 省去额外的会话同步查询。令牌不存在或已过期时返回 `None`，由后续端点决定是否返回 401。
2. 中间件是异步函数，而 `psycopg` 使用同步连接，因此 `renew_login_token` 通过 `asyncio.to_thread` 提交至工作线程执行，不阻塞主事件循环。
3. 中间件在每个请求入口先清空再写入 `contextvars` 变量 `REQUEST_ACCOUNT`（保存 `(cookie原文, 账号id, must_change_password)` 三元组，见 [server/src/server/auth/context.py](../server/src/server/auth/context.py)）。后续聊天侧路由里的 `account_from_cookie`（[server/src/server/auth/accounts.py](../server/src/server/auth/accounts.py)）优先读取这份上下文，命中后只需按主键 `session.get(Account, account_id)` 查询一次账号对象，不再重复查询 `login_token` 表；控制台的 `admin_login` cookie 不经过该中间件缓存，由 `admin_from_cookie` 在端点内直接调用 `renew_login_token` 校验并续期。`asyncio.to_thread` 和同步路由线程池都会自动传递 `contextvars`。
4. `Account.avatar`（数十 KB 的 `bytea`）在 ORM 模型上配置为 `deferred` 延迟加载，常规鉴权和账号列表查询不会将图片字节读入内存；需要读取头像或拼接头像地址哈希的接口（`GET /api/avatar`、`GET /api/profile`、`PATCH /api/profile` 和 `POST /api/avatar`）才会触发按主键读取该列。

2026-11-02 改造前在本机 PostgreSQL 实测过基线开销：每次请求查询令牌并续期的中位耗时为 0.53 毫秒，附带执行过期令牌清扫语句的中位耗时为 0.31 毫秒。合并语句、移出定时清扫并放入线程池，是为了避免将来令牌表行数增长后查询线性变慢或阻塞事件循环。

## 401 带原因

请求携带了 `login` 或 `admin_login` cookie，但对应令牌不存在、已过期或已被吊销时，后端抛出 `SessionUnauthorized` 异常（[server/src/server/core/errors.py](../server/src/server/core/errors.py)），返回带 `reason` 字段的 401 JSON（附带 `Cache-Control: no-store`）：

```json
{"detail": "未登录或会话已过期，请重新登录", "reason": "expired"}
```

- `reason` 词表包含两项：`expired`（令牌不存在、已过期或已吊销；目前 `login_token` 表没有 `revoked_at` 列，不做细分）和 `disabled`（账号被停用；前端已支持对应的红色停用提示条，待数据库增加 `account.disabled` 列后由后端发出）。保留字符串类型的 `detail` 字段是为了兼容仅读取 `detail` 的调用方。
- 两类 401 不带 `reason`：一是登录接口用户名或密码错误返回的 401（属于登录表单凭据校验错误，并非已有会话失效）；二是完全未携带 cookie 的匿名请求。退出登录时若所携带的 cookie 已失效，接口直接返回 401 JSON 并附带 `reason: "expired"`（该路径不经 `SessionUnauthorized` 处理器，未附带 `Cache-Control: no-store` 头）。
- 前端在已登录（`ready`）状态下收到带 `reason` 的 401 响应时，进入「原页保留的会话过期状态」（保留当前会话列表、消息记录与未发送草稿，禁用输入框并在其上方常驻显示会话过期提示条，点击「重新登录」打开登录弹窗原地恢复会话，详见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)）。除业务请求收到 401 外，服务端还会通过下文的 `/api/events` 推送通道主动推送失效通知。

## 限流

学生登录（`/api/login`）、管理员登录（`/api/admin/login`）和修改密码（`/api/password`）三个接口均接入了基于 Redis 固定时间窗口的失败次数限流（[server/src/server/auth/ratelimit.py](../server/src/server/auth/ratelimit.py)）：

- 服务端同时按「账号」和「客户端来源 IP」两个维度独立使用限流计数器统计失败次数，任一维度达到阈值即返回 HTTP 429「尝试次数过多，请 15 分钟后再试」。
- 窗口固定为 15 分钟、阈值 5 次（`WINDOW_SECONDS = 900`、`MAX_FAILURES = 5`），从第 1 次失败开始计时，后续失败不延长窗口过期时间。接口在执行 Argon2id 密码校验前先查询限流计数器是否已达上限，锁定期间直接返回 429，不消耗密码哈希计算的 CPU 开销。
- 登录接口的账号维度限流计数键使用去除首尾空白并转小写后的用户名（`username.strip().lower()`），防止攻击者通过大小写或尾随空格变换绕过同一用户名的计数；修改密码接口使用当前已登录账号的 UUID。两条路径的账号维度限流计数器互不干扰。
- 登录与修改密码共用同一个 IP 维度限流计数器（scope 为 `password:ip`），取 `request.client.host`。在校园网 NAT 共享出口 IP 的环境下，同一出口的多名用户连续输错密码可能互相触发 15 分钟 IP 锁定（维护者已知晓并接受这一取舍）。另外需注意反向代理信任前提：uvicorn 默认开启 `proxy_headers=True` 且 `forwarded_allow_ips` 默认仅信任本机回环地址；在「后端只监听 `127.0.0.1:3001`、同机前置 Nginx 设置 `X-Forwarded-For`」的标准部署下，`request.client.host` 能正确获取真实客户端 IP。若将后端改为监听 `0.0.0.0` 直接对外暴露，客户端便可伪造 `X-Forwarded-For` 绕过 IP 限流；若前置代理漏传该请求头，所有用户又会命中 `127.0.0.1` 同一个限流计数键。目前 429 响应尚未附带 `Retry-After` 头，显式固定代理信任配置与补充 `Retry-After` 留待正式部署前处理。
- 登录接口只将 401 计入失败（账号不存在与密码错误统一返回相同提示并同样计入限流计数器，防止攻击者根据多次尝试后是否触发 HTTP 429 来探测用户名是否存在）；403（密码正确但账号角色无权登录当前端）表明密码已校验通过，不计入失败。登录或改密成功后，仅清除该账号维度的限流计数键，IP 维度的限流计数器保留至自然过期，避免一并清除同 IP 下其他账号的失败计数。
- 所有限流计数键统一命名为 `h2botapp-chat:ratelimit:{scope}:{identifier}`，遵守生产环境 Redis ACL 只授权 `h2botapp-chat:*` 前缀的约束（见 [FINDINGS.md](FINDINGS.md) 2026-11-02 条目）；首次写入通过 `SET ... EX ... NX` 加 `INCR` 设置过期时间，不会留下无 TTL 的键。Redis 连接失败或操作异常时记录警告日志并放行登录与改密请求，避免缓存服务故障阻碍正常登录与改密。

## 吊销路径

以下三条操作会删除 `login_token` 表中的令牌：

- 修改密码（`POST /api/password`）：在同一个数据库事务内写入新密码哈希、清除 `must_change_password` 标记并删除该账号名下的全部 `login_token` 行，随后清除响应中的 `login` 和 `admin_login` 两个 cookie，并通过推送总线向该账号所有在线连接广播 `password_changed`。所有设备（含当前设备）均需使用新密码重新登录。
- 控制台重置密码（`POST /api/admin/accounts/reset-password`）：在同一个事务内写入 10 位随机新密码的哈希、将目标账号的 `must_change_password` 设为 `True` 并删除该账号的全部 `login_token` 行，对学生账号和管理员账号均适用；事务提交后向目标账号的所有在线连接广播 `admin_reset`。
- 主动退出登录（`POST /api/logout` 与 `POST /api/admin/logout`）：执行 `DELETE ... RETURNING` 仅删除当前 cookie 对应的那一条未过期令牌，并清除对应 cookie。主动退出不发 `/api/events` 推送，同一浏览器内其他标签页的同步退出由前端写入 localStorage 的 `h2bot-logout` 标记触发（见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「多标签页同步」）。

## 必须改密标记

使用非本人设置的初始密码或临时密码（包括初始化脚本生成的预设密码、管理员在控制台重置生成的随机密码）登录聊天页时，系统要求用户先修改密码。数据库通过 `account.must_change_password` 布尔列（迁移 `0002`，旧数据默认为 `false`）记录该状态，仅以下三处代码修改该列：

- `server/src/server/db/init.py` 新建预设账号（`test01` 和控制台 `admin`）时将其设为 `True`（预设口令本身豁免密码复杂度校验）。
- 控制台重置密码接口在重置目标账号密码的同时将其设为 `True`。
- 用户本人在 `POST /api/password` 成功修改密码后，在同一事务内将其清为 `False`。

`RefreshLoginCookie` 中间件在续期 SQL 中一并读取 `must_change_password`，当该值为真且请求路径属于 `/api/`、又不在豁免名单内时，直接返回 HTTP 403 `{"detail": "请先修改密码，然后才能继续使用", "code": "must_change_password"}`。豁免名单包含七条路径：`/api/login`、`/api/password`、`/api/logout`、`/api/profile`、`/api/status`、`/api/avatar`、`/api/events`。静态资源等非 `/api/` 请求不拦截。

`LoginResponse` 与 `ProfileResponse` 均返回布尔字段 `must_change_password`。前端在登录成功、刷新恢复拉取资料或任意请求收到 `code === "must_change_password"` 的 403 时，只渲染强制改密页并将路径固定在 `/force-change-pwd`（与自助改密的 `/change-pwd` 分开），支持点击「放弃本次登录」注销受限会话退回登录界面；改密成功后先提示「密码已修改，请用新密码重新登录」，再回到原会话路径渲染登录界面供用户以新密码重新登录（完整交互见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「强制修改密码的拦截」）。

2026-11-06 维护者确定服务端永久不对 `/api/admin/*` 路径执行 `must_change_password` 强制拦截：控制台里的「修改我的密码」弹窗（`ChangeMyPasswordDialog.tsx`）仅作为管理员自助改密入口，不与强制拦截联动；管理员重置学生账号（`role = 'chat'`）后标记照常在聊天侧生效，重置管理员账号虽然也会写入该标记，但控制台不会阻断管理员操作。

## 推送通道 `/api/events`

后端通过进程内订阅总线 `server/src/server/auth/pushbus.py` 和路由 `server/src/server/api/events.py` 提供 `GET /api/events` SSE 通道，前端在 `src/session/push-channel.ts`（由 `src/hooks/use-auth-flow.ts` 管理生命周期）建立连接，使在线页面无需等到下次发起请求即可立即获知登录态失效。

- 聊天页登录成功后，每个标签页各自创建 `new EventSource("/api/events")`，同源自动携带 `login` cookie。未登录或只带 `admin_login` cookie 返回 401；`admin` 角色若持令牌访问该接口返回 403。该接口在 `must_change_password` 豁免名单内。
- 通道统一使用命名事件 `state`。连接建立后服务端立即发送首帧 `data: {"valid": true, "account": "<用户名>"}`，网络闪断重连成功后也会先收到这一帧；当登录态失效时，服务端发送 `data: {"valid": false, "reason": "…", "message": "…"}` 并主动关闭该流。空闲期间每 15 秒发送一行 `: ping` 注释帧保持连接，响应头同样附带 `Cache-Control: no-store` 与 `X-Accel-Buffering: no`。
- 推送帧的 `reason` 共三个值：`expired`（定时清扫删除了过期令牌）、`password_changed`（账号修改了密码）和 `admin_reset`（管理员重置了密码）；前端对词表之外的未知 `reason` 也按失效处理。`disabled` 待未来补充 `account.disabled` 列后接入。
- 收到 `valid: false` 后，聊天页进入与收到带 `reason` 的 401 时相同的「原页保留的会话过期状态」（处于强制改密页时则直接带提示退回登录界面）。当 `EventSource` 的 `readyState` 变为 `CLOSED` 时，由于浏览器 `error` 事件不暴露 HTTP 状态码（网关 502 临时故障与 cookie 失效后的 401 表现相同），`push-channel.ts` 会先请求一次 `/api/profile` 核实原因：若返回 401，确认登录态已失效，停止重连并进入原页保留的会话过期状态；若为网络错误或 5xx 临时故障，则按 1 秒起步、每次翻倍、上限 30 秒的退避间隔重新建立 `EventSource` 连接。重新登录成功后会创建全新的推送连接。
- `auth/pushbus.py` 在进程内存中维护 `account_id` 到有界队列集合（单队列上限 32 条，满时丢弃新帧并记录 debug 日志，关闭信号保证送达）的映射，依赖单 worker 运行规则。

## 人机验证（Turnstile）

`/api/login` 和 `/api/admin/login` 在检查限流锁定与校验密码之前，先校验 Cloudflare Turnstile 一次性令牌：

- 登录界面初始不加载验证组件，用户点击「登录」按钮后才由 `src/hooks/use-turnstile.ts` 显式渲染 Turnstile widget（公开的 sitekey 写在该文件中），获取令牌后写入请求体的 `cf-turnstile-response` 字段提交。从点击提交到返回结果期间，登录按钮保持禁用状态并显示加载指示器；脚本加载（超时上限 10 秒）、验证回调与登录请求（超时上限 15 秒）各阶段均设有超时退出机制。
- [server/src/server/auth/turnstile.py](../server/src/server/auth/turnstile.py) 使用服务端密钥调用 Cloudflare `siteverify` 接口，要求 `success` 为真、`action` 匹配当前接口约定值（`login` 或 `admin_login`）、且返回的 `hostname` 在 `.env` 的 `TURNSTILE_HOSTNAMES` 白名单内。任一条件不满足、配置缺失或 `siteverify` 请求本身失败，均拒绝放行并返回 HTTP 403「人机验证未通过，请完成验证后重试」。未通过人机验证的请求不查询数据库、不执行 Argon2id 密码哈希计算，也不计入失败限流计数器。
- 每个 Turnstile 令牌仅限兑换一次。当人机验证失败或后端返回密码错误后，登录按钮保持禁用状态，待用户修改用户名或密码输入内容时销毁旧 widget 并恢复按钮可点击状态，下次提交时重新生成新令牌；若因网络传输异常导致无法连接服务器，按钮不进入禁用锁定状态，用户可直接点击重试。
- `.env` 中需配置 `TURNSTILE_SECRET`（仅保存在服务端）与 `TURNSTILE_HOSTNAMES`（逗号分隔的主机名白名单；本地开发用 `localhost`，正式环境填真实域名且移除 `localhost` / `127.0.0.1`，同时需在 Cloudflare 控制台将该域名加入 widget 允许列表）。已登录后的聊天、改密和控制台业务接口受登录 cookie 保护，不重复要求人机验证。

## 已知限制

- `account.disabled` 列尚未创建（见 [ACCOUNT_MANAGEMENT.md](ACCOUNT_MANAGEMENT.md)「待补充的表结构与令牌吊销」），后端暂未发出 `reason: "disabled"`；前端已实现对应的不带重新登录按钮的红色提示条，建列并接入鉴权层后即可生效。
- `login_token` 表无 `revoked_at` 列，已吊销和已清扫的令牌直接从表中删除，因此会话类 401 统一返回 `reason: "expired"`，不区分自然过期与主动吊销。
- IP 维度限流计数器在同出口用户间共享，反向代理信任边界目前依赖 uvicorn 默认仅信任本机回环地址的配置，且 429 响应尚未附带 `Retry-After` 响应头（见上文「限流」）。
- cookie 未设绝对会话时长上限，且本地默认配置未开启 `Secure` 标志与 `__Host-` 前缀，公网 HTTPS 部署时需一并补齐开关。

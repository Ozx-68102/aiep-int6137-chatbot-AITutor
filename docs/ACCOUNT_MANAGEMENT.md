# 账号管理

本文件记录账号、密码策略、管理员控制台、头像与登录态通知的设计现状及尚未排期的待办项。

相关文档分工：cookie 续期、令牌表定时清扫、失败限流、Turnstile 人机验证与 `/api/events` 契约细节见 [LOGIN_SESSIONS_AND_RATE_LIMITING.md](LOGIN_SESSIONS_AND_RATE_LIMITING.md)；会话过期与强制改密在前端的交互见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)；控制台定位与香港私隐法规依据见 [PARENT_PORTAL_PRIVACY.md](PARENT_PORTAL_PRIVACY.md)。

## 已完成的功能

### role 与预设账号

- `account.role` 列限定为 `chat`（学生，仅可登录聊天页）和 `admin`（管理员，仅可登录 `/admin` 控制台）两种取值，由数据库 `account_role_check` 约束保证。
- 登录校验（[server/src/server/security/accounts.py](../server/src/server/security/accounts.py) 的 `verified_account` 与 `require_role`）统一先核对密码、再检查角色：账号不存在或密码错误一律返回 401「用户名或密码不正确」；密码正确但角色与当前登录端不匹配时返回 403，明确告知该账号不能登录这一侧。
- 接口鉴权按端隔离：聊天侧路由通过 `account_from_cookie` 只接受 `login` cookie 中的 `chat` 账号；`/api/admin/*` 路由通过 `admin_from_cookie` 只接受 `admin_login` cookie 中的 `admin` 账号；修改密码接口 `/api/password` 通过 `password_account` 同时支持两侧登录态。
- 新库初始化脚本 [server/src/server/db/init.py](../server/src/server/db/init.py) 幂等创建两个预设账号：聊天测试账号 `test01` / `test01`（`role = 'chat'`）和控制台管理员账号 `admin` / `admin`（`role = 'admin'`）。两个预设账号创建时均默认打上 `must_change_password = True` 标记（已存在的存量账号不覆盖密码、不回溯改标记）。

### 密码规则与强度检测

前后端共用同一套硬性校验门槛（「前端做即时提示，后端做强制拦截」，后端实现在 [server/src/server/passwords.py](../server/src/server/passwords.py)）：

- 最小长度按角色区分：`chat` 账号为 6 到 128 位，`admin` 账号为 8 到 128 位（`min_length_for_role`）。
- 字符集限制：只允许不含空格的可打印 ASCII 字符（英文键盘连续字符；前端密码框在输入时直接过滤掉非 ASCII 字符与空格，后端执行同样校验）。不收中文字符是因为桌面浏览器 `type="password"` 输入框不启用输入法组字，用户在手机粘贴中文密码后换电脑将无法输入；禁掉空格后虽不能使用空格分隔的多词口令，但无空格连写词组仍可通过长度与选词获得高强度。
- 弱口令拦截：不允许包含当前用户名（不区分大小写），也不允许命中静态极弱口令表（如 `123456`、`qwerty` 等，前后端各维护一份相同清单，修改时需两处同步）。
- 豁免与强制改密衔接：初始化预设密码（`test01`、`admin`）及控制台重置生成的 10 位随机字母数字密码豁免上述策略，但都会设置 `must_change_password = True`，要求学生在聊天页首次登录时必须先改成符合上述规则的新密码。

共用密码模块 `server/src/server/passwords.py` 提供五个函数：`hash_password(password)`、`verify_password(stored_hash, password)`、`needs_rehash(stored_hash)`、`generate_password(length)` 和返回中文错误原因的 `check_password_policy(password, username, *, min_length=...)`。

前端密码强度条（`src/components/settings/password-strength.ts` 与 `PasswordStrength.tsx`）采用 `zxcvbn-ts`，按字典加常见模式估算破解猜测次数，将 0 到 4 分映射为「太弱 / 弱 / 一般 / 强」四档：加载 `common`、`en`、`zh` 三个官方词库，并针对官方 `zh` 包 `commonWords` 带声调导致无法匹配无声调拼音连写的问题，补充了约 70 条常见拼音弱口令词表（实测见 [FINDINGS.md](FINDINGS.md) 2026-11-03 条目）。词库在打开设置密码界面时动态加载，首屏主包仅增加约 9 kB。当输入未达最小长度、包含用户名或命中静态弱口令名单时，直接显示「太弱」；其余情况下强度分仅作提示，不阻止提交。

### 自助改密与首次登录强制改密

- 后端接口 `POST /api/password`（[server/src/server/routes/auth.py](../server/src/server/routes/auth.py)）接收旧密码、新密码与确认新密码，接入与登录相同的双维度失败限流；请求体不写入日志。校验通过后在同一事务内更新 Argon2id 哈希、将 `must_change_password` 清为 `False`、删除该账号全部 `login_token` 行，清除响应中的 `login` 与 `admin_login` cookie，并通过 `pushbus` 广播 `password_changed` 事件，使该账号所有在线设备同时下线。
- 聊天侧拆分为两条独立路径（[ChangePasswordPage.tsx](../src/components/settings/ChangePasswordPage.tsx)）：设置弹窗入口跳转到自助改密页 `/change-pwd`（旧 `/password` 自动重定向至此，点「取消」按浏览器历史后退或回到聊天首页）；带 `must_change_password` 标记的账号登录后则被后端中间件（非豁免 `/api/` 路径回 403 `must_change_password`）和前端路由固定在强制改密页 `/force-change-pwd`，必须改完密码重新登录或点「放弃本次登录」退出受限会话（详见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「强制修改密码的拦截」）。
- 登录页不设自助找回密码入口（系统未接入邮箱或短信，无法核验本人身份），展示三语静态提示「忘记密码？请联系管理员」（`forgotPasswordHint`），由管理员在控制台重置。

### 后端错误响应约定

- 所有接口报错统一返回 `{"detail": "中文提示"}`。Pydantic 请求体校验失败（422）由 [server/src/server/errors.py](../server/src/server/errors.py) 的 `validation_error_handler` 转换为单条中文字符串 `detail`（前端只解析字符串类型的 `detail`，默认数组结构会被误判为无法连接服务器或响应格式错误），因此密码策略校验也在业务函数中调用 `check_password_policy` 返回 400 中文句子，不用 Pydantic 的 `Field(min_length=...)` 报密码规则。

### 管理员控制台

控制台位于独立路由 `/admin`（按需懒加载分块 [AdminConsole.tsx](../src/components/admin/AdminConsole.tsx)，聊天界面不展示任何跳往 `/admin` 的链接），使用独立 `admin_login` cookie 和 `/api/admin/*` 接口（[server/src/server/routes/admin.py](../server/src/server/routes/admin.py)）：

- 已上线接口：`POST /api/admin/login`（带 Turnstile 验证与限流）、`GET /api/admin/accounts`（按 `username` 排序返回账号名与角色）、`POST /api/admin/accounts/reset-password`（通过 `generate_password(10)` 生成一次性随机密码，在同一事务内更新哈希、置 `must_change_password = True`、清空该账号全部令牌并推送 `admin_reset`，对包括管理员自身在内的任意账号可用）、`POST /api/admin/logout`。
- 界面行为（简体中文、繁体中文、英文三语）：包含登录框、账号列表（含无账号空态行与表头手动刷新按钮）、重置确认框、一次性新密码展示面板（带右侧复制按钮，支持 2 秒「已复制」状态反馈；通过传入空关闭回调屏蔽遮罩点击和 `Esc`，只能点显式关闭按钮收起，防止误触丢失只显示一次的新密码）、管理员自助「修改我的密码」弹窗（[ChangeMyPasswordDialog.tsx](../src/components/admin/ChangeMyPasswordDialog.tsx)，不启用强制改密拦截）以及退出确认框。
- 列表静默轮询：已登录停留在列表视图时每 30 秒静默刷新一次账号表；当标签页隐藏（`document.hidden`）、任一弹窗或新密码面板处于打开状态、或手动刷新正在进行时跳过该周期；静默轮询遇到错误（含 401）不打断界面，留待管理员下一次显式操作时再处理。

### 头像上传、缓存与协商

上传接口 `POST /api/avatar`（[server/src/server/avatar.py](../server/src/server/avatar.py) 与 `routes/profile.py`）将图片按 EXIF 方向摆正、居中裁剪缩放为 256×256 的无 EXIF PNG 后存入 `account.avatar` 列（`SVG` 因同源脚本风险拒绝接收）：

- 前端选文件预检（[AvatarPicker.tsx](../src/components/settings/AvatarPicker.tsx)）：在发请求前先检查文件大小不超过 5 MB，且类型为 PNG、JPG、JPEG、HEIC 或 HEIF（同时识别单图与多帧 `image/heic-sequence`、`image/heif-sequence` MIME，对部分浏览器返回空 `file.type` 的 `.heic` 文件退回按扩展名判断），不合要求当场通过 `role="alert"` 提示三语文案，省去无效上传；后端 `avatar.py` 仍执行完整的 5 MB、2000 万像素上限与图像格式校验。
- 本地离线缓存（[profile-cache.ts](../src/session/profile-cache.ts)）：`parseProfile`（[profile.ts](../src/api/profile.ts)）读取后端返回的 `avatar_url` 字段后，若为自定义头像地址，会在后台异步抓取图片转为 `dataURL` 存入独立的 `localStorage` 键 `h2bot-avatar`（与存用户名和语言的 `h2bot-profile` 分键存放，避免几百 KB 的图片撑满配额连累基础资料写入；超过 5 MB 或抓取失败时静默跳过）。应用启动时优先读该缓存，后端暂时不可达时侧栏和设置弹窗也能直接显示本人头像；主动退出登录时随 `clearCachedProfile` 一并清除。
- 服务端 HTTP 缓存协商：`GET /api/avatar` 返回基于图片字节 SHA-256 前 16 位的 `ETag` 和 `Cache-Control: private, max-age=86400`；收到 `If-None-Match`（支持去掉 `W/` 前缀、双引号、多值列表及 `*` 比对）命中时直接返回 304。`/api/profile` 返回的 `avatar_url` 同时附带 `?v=<同一哈希>` 查询参数，更换头像后 URL 立即变化，兼顾强缓存与即时更新。

### 会话状态通道

服务端登录态失效（改密、控制台重置、定时清扫过期令牌）与客户端状态保留已通过两条链路打通：

- 实时推送 `GET /api/events`：基于单进程内存总线 `server/src/server/pushbus.py` 与 `routes/events.py`，连接建立立即推送一次当前有效状态 `{"valid": true, "account": "…"}`（断线重连后自动同步最新状态），每 15 秒发 `: ping` 心跳；令牌失效时推送 `{"valid": false, "reason": "expired|password_changed|admin_reset", "message": "…"}` 并关闭流（主动退出登录不发推送，改由前端 `localStorage` 的 `h2bot-logout` 跨标签页同步）。
- 被动兜底与数据保留：任何请求遇到带 `reason` 的 401，或收到上述 `valid: false` 推送帧时，前端进入留在原页面的会话过期状态（保留会话列表、消息与按会话草稿，底部挂常驻警示条并支持弹窗就地重登）；退回整页登录屏的路径通过 `h2bot-unsent` 保存未发出的提问，半截回答轮询遇到 401 也会立即停止并转入过期处理。

## 未排期的待办项

以下事项在早期规划中留有方案，目前尚未实施：

### 用户名大小写归一化与唯一索引（待做注册或后台建号时一并处理）

2026-11-02 对本机 PostgreSQL 的核查记录了当前 `account.username` 的三点局限（在目前仅有 `test01` 和 `admin` 两个预设账号的场景下暂不触发问题，开放创建新账号前必须补齐）：

- 数据库唯一约束区分大小写与尾随空格：`account.username` 为默认排序规则的 `VARCHAR(64)`，`UNIQUE (username)` 把 `admin`、`Admin` 和 `'admin '` 视为三个不同值。后续需增加函数唯一索引 `CREATE UNIQUE INDEX ... ON account (lower(username))`（或单独维护小写列），并将登录查询 `Account.username == username` 改为按小写匹配，同时保留用户输入的原始大小写用于展示。
- 前后端首尾空格处理未对齐：前端登录框提交前调用了 `trim()`，后端登录查询目前直接拿传入字符串比对（仅限流键做了 `strip().lower()`）；新增创建账号接口时前后端须统一做 `strip()`。
- 重名异常码：目前数据库唯一约束冲突会落入通用异常处理器返回 500，新增创建账号接口时应在应用层先按小写查重（以及对异常兜底转换）返回明确的冲突提示。

### 自助注册与控制台建号（低优先级备用）

按 [PARENT_PORTAL_PRIVACY.md](PARENT_PORTAL_PRIVACY.md) 的决定，学生账号以学校统一发放为主，自助注册暂不开放。备用规格如下：

- 若开放聊天侧 `POST /api/register`：校验用户名匹配 `[A-Za-z0-9_]{3,32}`，先拦截含 `admin`（不区分大小写）的禁用词，再按小写查重；校验 `password` 与 `password_confirm` 一致并通过 6 位起的学生密码策略；创建成功后直接签发 `login` cookie 进入聊天页。
- 若开放控制台创建账号界面：供管理员直接录入新学生账号（「建议以 test 开头」仅作界面提示，不强制限制），初始密码自动打上 `must_change_password = True`。

### 数据库要加的与附加防护

- 停用账号列 `account.disabled`（外加 `created_at`）：建列后登录接口对已停用账号返回专门提示（不与密码错误混用），鉴权层与 `/api/events` 发出 `reason: "disabled"`（前端红色终态横幅已就绪）。
- 令牌表撤销时间 `login_token.revoked_at`：将吊销操作从物理删行改为打时间戳，使服务端能够区分「从未见过的伪造令牌」「自然过期」与「因改密或重置被主动吊销」。
- 统一吊销入口函数 `revoke_tokens(account_id, reason)`：目前删除令牌与触发 `pushbus.publish` 分别写在修改密码、控制台重置和退出登录三处，后续新增停用账号等强制下线入口时应收拢到同一个函数，避免漏推事件。
- 审计日志表 `audit_log`：记录登录成功、登录失败（保留 30 天）、改密、重置密码、创建与停用启用账号等操作，严禁写入任何密码明文或哈希。
- 发送前轻量预检（可选）：在用户点击发送长消息前先做一次轻量鉴权确认，进一步降低连接刚巧过期时的重发成本（目前已有留在原页面的过期状态、`/api/events` 实时推送和 `h2bot-unsent` 兜底，消息不会丢失）。

所有新增表和字段变更一律通过 `server/migrations/` 下的 Alembic 迁移文件实施，不再往 `db/init.py` 中添加 `_ensure_*_column` 手写补丁（见 [server/AGENTS.md](../server/AGENTS.md)「迁移」一节）。

## 验收

修改后端账号与鉴权代码后，在 `server/` 目录运行：

```bash
cd server
uv run ruff check .
uv run ruff format --check .
uv run basedpyright
```

修改前端代码后，在仓库根目录运行：

```bash
pnpm check
pnpm build
```

或直接在仓库根目录执行 `bash scripts/check-all.sh` 一次跑完前后端静态检查。仓库没有自动化测试，涉及界面与登录态流转的改动需在浏览器中手动走通：登录（含首次登录强制改密与放弃登录）、自助改密、旧密码失效且其他标签页收到推送进入就地过期状态、未发草稿保留，以及 `/admin` 控制台的登录、刷新列表、重置密码、复制一次性密码、修改管理员密码与退出登录。

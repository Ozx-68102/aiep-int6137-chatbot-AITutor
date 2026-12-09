# 账号管理

本文汇集账号角色、密码规则、管理员控制台、头像与登录态通知的现有实现，以及暂未实施的备用方案。

cookie 续期、令牌表定时清扫、失败限流、Turnstile 人机验证与 `/api/events` 契约细节见 [LOGIN_SESSIONS_AND_RATE_LIMITING.md](LOGIN_SESSIONS_AND_RATE_LIMITING.md)；会话过期与强制改密在前端的交互见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)；控制台定位与香港私隐法规依据见 [PARENT_PORTAL_PRIVACY.md](PARENT_PORTAL_PRIVACY.md)。

账号体系上线时按四步顺序完成，源码注释中的步骤引用对应如下：第 1 步上线修改密码接口与页面；第 2 步增加 `account.role` 列并拆分聊天页与控制台的双登录接口和双 cookie；第 3 步将早期聊天侧 `admin` 账号改名为 `test01`（密码同步重设为 `test01`，保留原账号 ID 与名下历史会话）并另建控制台管理员账号 `admin` / `admin`；第 4 步上线 `/admin` 管理员控制台界面。

## 已完成的功能

### 账号角色与端侧隔离

`account.role` 列限定为 `chat`（学生，仅可登录聊天页）和 `admin`（管理员，仅可登录 `/admin` 控制台）两种取值，由数据库 `account_role_check` 约束保证（新增该列时，既有记录默认赋值为 `chat`）。

登录校验（[server/src/server/auth/accounts.py](../server/src/server/auth/accounts.py) 的 `verified_account` 与 `require_role`）统一先核对密码、再检查角色：账号不存在或密码错误一律返回 401「用户名或密码不正确」；密码正确但角色与当前登录端不匹配时返回 403，明确告知该账号无权登录当前端。

接口鉴权按端隔离：聊天侧路由通过 `account_from_cookie` 只接受 `login` cookie 中的 `chat` 账号；`/api/admin/*` 路由通过 `admin_from_cookie` 只接受 `admin_login` cookie 中的 `admin` 账号；修改密码接口 `/api/password` 通过 `password_account` 同时支持聊天端与控制台端登录态。

新库初始化脚本 [server/src/server/db/init.py](../server/src/server/db/init.py) 幂等创建两个预设账号：聊天测试账号 `test01` / `test01`（`role = 'chat'`）和控制台管理员账号 `admin` / `admin`（`role = 'admin'`）。两个预设账号创建时均默认设置 `must_change_password = True`（账号已存在时不覆盖密码，也不改动原有标记）。

### 密码规则与强度检测

前后端共用同一套强制校验规则（前端负责即时提示，后端负责强制拦截，两端的简体中文错误提示逐字一致；后端实现在 [server/src/server/auth/passwords.py](../server/src/server/auth/passwords.py)）：

- 最小长度按角色区分：`chat` 账号为 6 到 128 位，`admin` 账号为 8 到 128 位（`min_length_for_role`），长度不符时返回提示「密码长度须为 {min} 至 {max} 个字符」。
- 仅允许不含空格的可打印 ASCII 字符（英文键盘连续字符；前端密码设置输入框在输入时自动过滤非 ASCII 字符与空格，后端执行相同校验，违规时分别提示「密码不能包含空格」与「密码只能包含英文字母、数字和常见英文符号」）。限制非 ASCII 字符是因为桌面浏览器 `type="password"` 输入框默认禁用输入法组字，用户在移动端粘贴中文密码后切换到桌面端将无法输入；禁止空格后无法使用空格分隔的多词短语（例如带空格的 `correct horse` 原本评为「强」，连写为高频双词 `correcthorse` 会降为「弱」），但词频较低的连写词组仍能获得较高强度评分（实测 `dinosaurbirthday` 评为「一般」，`bananahorse42` 评为「强」）。
- 不允许包含当前用户名（不区分大小写，违规提示「密码不能包含用户名」），也不允许命中静态弱口令拒绝名单（如 `123456`、`qwerty` 等，命中时提示「该密码过于常见，请重新设置」；前后端各维护一份相同清单，修改时需两处同步）。
- 初始化预设密码（`test01`、`admin`）及控制台重置生成的 10 位随机字母数字密码豁免上述复杂度策略，但都会设置 `must_change_password = True`，要求学生在聊天页首次登录时先修改为符合上述规则的新密码。

共用密码模块 `server/src/server/auth/passwords.py` 提供六个公开函数：`min_length_for_role(role)`、`hash_password(password)`、`verify_password(stored_hash, password)`、`needs_rehash(stored_hash)`、`generate_password(length)` 和返回中文错误原因的 `check_password_policy(password, username, *, min_length=...)`。

前端密码强度条（`src/components/settings/password-strength.ts` 与 `PasswordStrength.tsx`）采用 `zxcvbn-ts`，按字典加常见模式估算破解猜测次数，将 0 到 4 分映射为「太弱 / 弱 / 一般 / 强」四档：加载 `common`、`en`、`zh` 三个官方词库，并针对官方 `zh` 包 `commonWords` 带声调导致无法匹配无声调拼音连写的问题，补充了 81 条常见拼音弱口令词表（实测见 [FINDINGS.md](FINDINGS.md) 2026-11-03 条目）。词库在打开设置密码界面时动态加载，首屏主包仅增加约 9 kB。当输入未达最小长度、包含用户名或命中静态弱口令名单时，直接显示「太弱」；其余情况下强度分仅作参考建议，不阻止提交。

### 自助改密与首次登录强制改密

后端接口 `POST /api/password`（[server/src/server/api/auth.py](../server/src/server/api/auth.py)）接收旧密码、新密码与确认新密码，接入与登录相同的双维度失败限流；请求体不写入日志。校验通过后在同一事务内更新 Argon2id 哈希、将 `must_change_password` 清为 `False`、删除该账号全部 `login_token` 行，清除响应中的 `login` 与 `admin_login` cookie，并通过 `pushbus` 广播 `password_changed` 事件，使该账号所有在线设备同时下线。

聊天端修改密码界面采用独立页面设计（不使用弹窗，防止误触背景遮罩关闭弹窗导致已输入内容丢失），并拆分为两条独立路径（[ChangePasswordPage.tsx](../src/components/settings/ChangePasswordPage.tsx)）：从设置弹窗进入时跳转至自助改密页 `/change-pwd`（旧路径 `/password` 自动重定向至此，点击「取消」按浏览器历史后退或返回聊天首页）；带有 `must_change_password` 标记的学生账号登录后，由后端中间件（非豁免 `/api/` 路径返回 403 `must_change_password`）和前端路由限制在强制改密页 `/force-change-pwd`，页面顶部展示说明横幅「当前使用的是初始密码或临时密码，请先修改密码后再继续使用。」，用户须完成密码修改后重新登录，或点击「放弃本次登录」注销受限会话（详见 [CHAT_PAGE_BEHAVIOR.md](CHAT_PAGE_BEHAVIOR.md)「强制修改密码的拦截」）。

登录页不设自助找回密码入口（系统未接入邮箱或短信，无法核验本人身份），展示三语静态提示「忘记密码？请联系管理员」（`forgotPasswordHint`），由管理员在控制台重置。

### 后端错误响应约定

所有接口错误响应统一采用 `{"detail": "中文提示"}` 格式。Pydantic 请求体校验失败（422）由 [server/src/server/core/errors.py](../server/src/server/core/errors.py) 的 `validation_error_handler` 转换为单条中文字符串 `detail`（前端仅解析字符串类型的 `detail`，默认错误数组结构无法直接提取为单句提示）。同理，密码策略校验统一在业务函数中调用 `check_password_policy` 并返回带中文错误提示的 HTTP 400 响应，不使用 Pydantic 的 `Field(min_length=...)` 声明密码长度规则。

### 管理员控制台

控制台位于独立路由 `/admin`（按需懒加载分块 [AdminConsole.tsx](../src/components/admin/AdminConsole.tsx)，聊天界面不展示任何跳往 `/admin` 的链接），使用独立 `admin_login` cookie 和 `/api/admin/*` 接口（[server/src/server/api/admin.py](../server/src/server/api/admin.py)）：

- 后端提供四个接口：`POST /api/admin/login`（带 Turnstile 验证与限流）、`GET /api/admin/accounts`（按 `username` 排序返回账号名与角色）、`POST /api/admin/accounts/reset-password`（通过 `generate_password(10)` 生成一次性随机密码，在同一事务内更新哈希、置 `must_change_password = True`、清空该账号全部令牌并推送 `admin_reset`，对包括管理员自身在内的任意账号可用）、`POST /api/admin/logout`。
- 前端提供简体中文、繁体中文、英文三语界面：包含登录框、账号列表（含列表为空时的提示行与表头手动刷新按钮）、重置确认框、一次性新密码展示面板（带右侧复制按钮，支持 2 秒「已复制」状态反馈；通过给 `Modal` 传入空关闭回调屏蔽遮罩点击和 `Esc`，只能点击显式关闭按钮收起，防止误触丢失只显示一次的新密码）、管理员自助「修改我的密码」弹窗（[ChangeMyPasswordDialog.tsx](../src/components/admin/ChangeMyPasswordDialog.tsx)，不与强制改密拦截联动）以及退出确认框。
- 已登录并停留在列表视图时每 30 秒静默轮询刷新一次账号表；当标签页隐藏（`document.hidden`）、任一弹窗或新密码面板处于打开状态、或手动刷新正在进行时跳过该周期。静默轮询遇到错误（含 401）不中断界面；待管理员执行手动刷新、重置密码或修改自身密码等显式操作遇到 401 时，界面退回控制台登录表单，并通过 `sessionExpiredText` 显示本地化提示「会话已过期，请重新登录」。

### 头像上传、缓存与协商

上传接口 `POST /api/avatar`（[server/src/server/auth/avatar.py](../server/src/server/auth/avatar.py) 与 `api/profile.py`）将图片按 EXIF 方向摆正、居中裁剪缩放为 256×256 的无 EXIF PNG 后存入 `account.avatar` 列（`SVG` 因同源脚本风险拒绝接收）：

- 前端在 [AvatarPicker.tsx](../src/components/settings/AvatarPicker.tsx) 选择文件时先做本地预检，要求文件大小不超过 5 MB，且类型为 PNG、JPG、JPEG、HEIC 或 HEIF（同时识别单图与多帧 `image/heic-sequence`、`image/heif-sequence` MIME，对部分浏览器返回空 `file.type` 的 `.heic` 文件回退按扩展名判断），不符合要求时立即通过 `role="alert"` 显示三语错误提示，不发起上传请求；后端 `auth/avatar.py` 仍执行完整的 5 MB、2000 万像素上限与图像格式校验。
- `parseProfile`（[profile.ts](../src/api/profile.ts)）按后端 `ProfileResponse` 的 `avatar_url` 字段读取头像地址（2026-11-06 修复过早先前端误读 `value.avatarUrl` 导致始终回退默认头像的问题）。获取自定义头像地址后，前端在后台异步请求图片并转为 `dataURL`，存入 [profile-cache.ts](../src/session/profile-cache.ts) 管理的独立 `localStorage` 键 `h2bot-avatar`（与存放用户名和语言的 `h2bot-profile` 分键存储，避免图片数据占满存储配额而影响基础资料写入；超过 5 MB 或请求失败时静默跳过）。应用启动时优先读取该缓存，后端暂时不可达时侧栏和设置弹窗仍可直接显示本人头像；主动退出登录时随 `clearCachedProfile` 一并清除。
- `GET /api/avatar` 响应附带基于图片字节 SHA-256 前 16 位的 `ETag` 和 `Cache-Control: private, max-age=86400`；收到 `If-None-Match`（`_etag_matches` 支持去掉 `W/` 前缀、双引号、逗号分隔多值及 `*` 比对）命中时直接返回 304。`/api/profile` 返回的 `avatar_url` 同时附带 `?v=<同一哈希>` 查询参数，更换头像后 URL 立即变化，兼顾强缓存与即时更新。

### 会话状态通道

服务端登录态失效（改密、控制台重置、定时清扫过期令牌）通过实时推送与请求 401 两条路径通知前端，并在失效时保留用户当前页面数据：

- `GET /api/events` 基于单进程内存总线 `server/src/server/auth/pushbus.py` 与 `api/events.py` 提供 SSE 实时推送：连接建立后立即发送一次当前有效状态 `{"valid": true, "account": "…"}`（断线重连后自动同步最新状态），每 15 秒发送 `: ping` 心跳；令牌失效时发送 `{"valid": false, "reason": "expired|password_changed|admin_reset", "message": "…"}` 并关闭流（主动退出登录不发推送，改由前端 `localStorage` 的 `h2bot-logout` 跨标签页同步）。
- 任何业务请求收到带 `reason` 的 401 响应（最小 HTTP 版契约），或收到上述 `valid: false` 推送帧时，聊天页进入原页保留的会话过期状态（保留会话列表、消息与按会话草稿，在输入区上方常驻显示会话过期提示条并支持在登录弹窗中原地重新登录）；退回整页登录界面的路径通过 `h2bot-unsent` 保存未发出的提问，未完成回复的轮询请求遇到 401 时也会立即停止并转入会话过期处理。

## 暂未实施的事项

以下事项在早期规划中留有方案，目前尚未实施：

### 用户名大小写归一化与唯一索引（待开放注册或后台创建账号时一并处理）

2026-11-02 对本机 PostgreSQL 的核查记录了当前 `account.username` 的三点局限（在目前仅有 `test01` 和 `admin` 两个预设账号的场景下暂不触发问题，开放创建新账号前必须补齐）：

- `account.username` 为默认排序规则的 `VARCHAR(64)`，`UNIQUE (username)` 区分大小写与尾随空格，会将 `admin`、`Admin` 和 `'admin '` 视为三个不同值。后续需增加函数唯一索引 `CREATE UNIQUE INDEX ... ON account (lower(username))`（或单独维护小写列 `username_key`），并将登录查询 `Account.username == username` 改为按小写匹配，同时保留用户输入的原始大小写用于展示。
- 前端登录框提交前调用了 `trim()`，后端登录查询目前直接以传入字符串精确比对（仅限流键做了 `strip().lower()`）；新增创建账号接口时前后端须统一执行去除首尾空白处理。
- 目前数据库唯一约束冲突会进入通用异常处理器并返回 500 `{"detail": "服务器错误"}`，新增创建账号接口时应在应用层先按小写查重并对唯一约束异常做转换，返回明确的冲突提示。

### 自助注册与控制台创建账号（备用方案）

按 [PARENT_PORTAL_PRIVACY.md](PARENT_PORTAL_PRIVACY.md) 的决定，学生账号以学校统一发放为主，自助注册暂不开放。备用规格如下：

- 若开放聊天端 `POST /api/register`，需校验用户名匹配 `[A-Za-z0-9_]{3,32}`，先拒绝含 `admin`（不区分大小写）的保留词并返回「该用户名不可使用」，再按小写查重（已被占用时返回「该用户名已被占用，请更换其他用户名」）；校验 `password` 与 `password_confirm` 一致并通过 6 位起的学生密码策略；创建成功后直接签发 `login` cookie 进入聊天页。
- 若开放控制台创建账号界面，供管理员直接录入新学生账号（「建议以 test 开头」仅作界面提示，不强制限制），初始密码自动设置 `must_change_password = True`。

### 待补充的表结构与令牌吊销

- `account` 表待增加停用标记列 `disabled`（及创建时间列 `created_at`）：建列后登录接口对已停用账号返回专门提示（不与密码错误混用），鉴权层与 `/api/events` 发出 `reason: "disabled"`（前端不带重新登录按钮的红色停用提示条已实现）。
- `login_token` 表待增加撤销时间列 `revoked_at`：将吊销操作从物理删除记录改为记录时间戳，使服务端能够区分「未知令牌」「自然过期」与「因改密或重置被主动吊销」。
- 统一吊销入口函数 `revoke_tokens(account_id, reason)`：目前删除令牌与调用 `pushbus.publish` 分别写在修改密码、控制台重置和退出登录三处，后续新增停用账号等强制下线方式时应合并至同一函数，防止遗漏事件推送。
- 新增审计日志表 `audit_log`：记录登录成功、登录失败（保留 30 天）、改密、重置密码、创建与停用启用账号等操作，严禁写入任何密码明文或哈希。
- 发送前轻量鉴权预检（可选）：在用户点击发送长消息前先执行一次轻量鉴权确认，降低发送瞬间恰好遇到连接过期时的重新提交成本（目前已有原页保留的会话过期状态、`/api/events` 实时推送和 `h2bot-unsent` 暂存机制，消息不会丢失）。

所有新增表和字段变更一律通过 `server/migrations/` 下的 Alembic 迁移文件实施，不再向 `db/init.py` 中添加 `_ensure_*_column` 手写补丁（见 [server/AGENTS.md](../server/AGENTS.md)「迁移」一节）。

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

或直接在仓库根目录执行 `bash scripts/check-all.sh` 一次运行全部前后端静态检查。仓库没有自动化测试，涉及界面与登录态流转的改动需在浏览器中手动验证：登录（含首次登录强制改密与放弃登录）、自助改密、旧密码失效且其他标签页收到推送进入原页保留的会话过期状态、未发草稿保留，以及 `/admin` 控制台的登录、刷新列表、重置密码、复制一次性密码、修改管理员密码与退出登录。

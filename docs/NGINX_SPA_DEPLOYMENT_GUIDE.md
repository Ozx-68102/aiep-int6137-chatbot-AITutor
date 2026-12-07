# Nginx 部署指南：H² Bot 前端的 SPA 回落

这份指南面向第一次将本项目部署到 Linux 服务器的维护人员。按步骤配置完成后，前端真实路径刷新、流式对话、登录态推送和头像上传都能正常工作。

## 为什么刷新子路径会 404

`pnpm build` 产出的 `dist/` 是纯静态文件：一个 `index.html`，加上 `assets/` 目录里带内容哈希的 JS 和 CSS。服务器不需要运行 Node 进程就能提供页面。

本项目的前端使用真实路径路由：会话页在 `/chat/<会话id>`，自助改密页在 `/change-pwd`，强制改密页在 `/force-change-pwd`，管理员控制台在 `/admin`，登录入口在 `/login`。这些路径在 `dist/` 里没有对应的物理文件，磁盘上只有一份 `index.html`，具体显示哪个界面由浏览器里的前端路由根据当前地址决定。

当用户在 `/chat/abc123` 按下刷新时，浏览器会向服务器请求 `GET /chat/abc123`。服务器在磁盘上找不到同名文件，默认就会返回 404。解决办法是配置 SPA 回落（SPA fallback）：任何找不到对应静态文件的路径都返回 `index.html`，交给浏览器里的 JS 渲染对应页面。

开发环境下 `pnpm run dev:frontend` 的 Vite 开发服务器和 `pnpm preview` 都自带回落，这份配置只用于正式部署。

## 准备

1. 一台装好 Nginx 的 Linux 服务器（Debian/Ubuntu 执行 `apt install nginx`；CentOS 系执行 `yum install nginx`）。
2. 在本地仓库根目录运行 `pnpm build`，将 `dist/` 上传到服务器（例如 `/var/www/h2bot/dist`，可用 `pnpm run deploy <用户@主机>` 同步）。
3. 后端接口服务（`server/`，启动方式见 [README.md](../README.md)）运行在同一台机器的 `127.0.0.1:3001`。前端只发 `/api/...` 的相对路径请求，由 Nginx 反向代理到本机 3001 端口。

## 完整配置

Debian/Ubuntu 保存为 `/etc/nginx/sites-available/h2bot.conf`（再软链接到 `sites-enabled/`）；CentOS 系保存为 `/etc/nginx/conf.d/h2bot.conf`：

```nginx
server {
    listen 80;
    server_name h2bot.example.com;   # 换成你的域名或服务器 IP

    root /var/www/h2bot/dist;        # dist/ 内容所在的目录

    # ① SPA 回落：
    #    先找真实文件（$uri），再找目录（$uri/），都没有就返回 index.html，
    #    由浏览器里的前端路由处理 /chat/xxx、/change-pwd 等路径。
    location / {
        try_files $uri $uri/ /index.html;
    }

    # ② index.html 不缓存：它记录着 JS/CSS 的哈希文件名清单，
    #    发布新版后文件名会变，浏览器每次都要拿最新的一份。
    location = /index.html {
        add_header Cache-Control "no-cache";
    }

    # ③ assets/ 下的文件名带内容哈希，内容一变文件名就变，可以缓存一年。
    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    # ④ 接口反向代理到本机的接口服务。
    location /api/ {
        # 头像上传接口 POST /api/avatar 允许最大 5 MB 的图片（server/src/server/avatar.py），
        # Nginx 默认上限只有 1 MB，设成 6m 给 multipart 表单头部留出余量。
        client_max_body_size 6m;

        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # /api/chat 和 /api/events 都走 SSE 流，必须关闭代理缓冲：
        # 否则 Nginx 会把后端先发出的帧攒在缓冲区里，导致前端收不到实时进度和心跳。
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }
}
```

Nginx 的 `location` 优先级会自动按预期工作：`location = /index.html` 是精确匹配，优先级最高；`/api/` 和 `/assets/` 比 `/` 前缀更长，优先命中；其余路径落入 ①，内部重写到 `/index.html` 后会再次匹配并命中 ②，带上不缓存的响应头。

关于头像上传大小：后端 `server/src/server/avatar.py` 将单张头像上限设为 5 MB（`MAX_UPLOAD_BYTES = 5 * 1024 * 1024`），手机拍摄的 HEIC 或 JPEG 照片经常超过 1 MB。Nginx 的 `client_max_body_size` 默认值是 `1m`，如果不显式调大，超过 1 MB 的上传会在到达后端前直接被 Nginx 以 `413 Request Entity Too Large` 拦截。配置中设为 `6m`，可容纳 5 MB 原图及 `multipart/form-data` 封装开销。

## 部署步骤

```bash
sudo mkdir -p /var/www/h2bot
sudo cp -r dist /var/www/h2bot/           # 在本地构建好后拷上去，或用 pnpm run deploy 上传
sudo nano /etc/nginx/sites-available/h2bot.conf   # 粘贴上面的配置，改掉域名和路径
sudo ln -s /etc/nginx/sites-available/h2bot.conf /etc/nginx/sites-enabled/
sudo nginx -t                             # 测试配置语法，必须显示 ok / successful
sudo systemctl reload nginx
```

后续发布新版前端时，重新运行 `pnpm build` 并覆盖服务器上的 `/var/www/h2bot/dist` 即可，无需重启 Nginx（② 和 ③ 的缓存策略会让浏览器自动拉取新版静态资源）。

## 验证清单

```bash
# 回落生效：访问任意不存在的前端子路径，应返回 200 和 text/html，而不是 404
curl -I http://你的域名/chat/does-not-exist

# 接口反向代理生效：应拿到后端返回的 JSON，而不是 Nginx 的错误页
curl http://你的域名/api/status
```

再到浏览器里逐项确认：打开首页并登录，点开一条会话（地址变为 `/chat/<id>`），按刷新后页面仍停在该会话；在设置里上传一张 1 MB 到 5 MB 之间的图片，确认头像更新成功且未报 413；再发一条需要几秒生成的提问（例如「写一篇 200 字的短文」）。等待期间上游会先把整篇答案生成完再一次性发回（原因见 [FASTGPT_API.md](FASTGPT_API.md)「流式行为」），随后前端以打字机效果播完。要确认 `proxy_buffering off` 真正生效，可在等待回答时打开浏览器开发者工具的 Network 面板点开 `/api/chat` 请求：请求尚未结束时 Response 里就应该能看到进度帧或心跳数据；如果直到整条请求结束才收到第一个字节，说明代理缓冲没关掉。

## 常见故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| 刷新 `/chat/xxx`、`/admin`、`/change-pwd` 返回 404 | 未配置 SPA 回落 | 检查 ① 的 `try_files` |
| 页面白屏，控制台报 JS/CSS 404 | `root` 目录层级指错 | 确认 `index.html` 和 `assets/` 直接位于 `root` 目录下 |
| 页面能打开但登录报无法连接服务器 | `/api/` 未配反向代理，或后端未启动 | 检查 ④，确认本机 `127.0.0.1:3001` 有进程监听 |
| 上传超过 1 MB 的头像失败（HTTP 413） | Nginx 默认 `client_max_body_size` 为 1 MB | 在 ④（或 `server` 块）加上 `client_max_body_size 6m;` 并 reload |
| 提问后等待数秒正文才开始显示 | 上游正常行为 | FastGPT 生成完整答案后才输出正文，见 [FASTGPT_API.md](FASTGPT_API.md)「流式行为」 |
| `/api/chat` 直到请求结束才收到第一个字节 | Nginx 代理缓冲未关闭 | 确认 ④ 包含 `proxy_buffering off;` 且上层无覆盖配置 |
| 发布新版后用户仍看到旧页面 | `index.html` 被缓存 | 检查 ②，并排查外层网关或 CDN 是否缓存了 HTML |
| 所有路径都返回 404 | 站点配置未启用 | 运行 `nginx -t` 检查语法，确认 `sites-enabled` 软链接已建且已执行 `systemctl reload nginx` |

## HTTPS

正式对外服务应启用 HTTPS。使用 certbot 时执行 `sudo certbot --nginx -d 你的域名`，工具会自动写入证书配置并将 80 端口重定向到 443。手动配置证书时，在 `server` 块中加入 `listen 443 ssl;`、`ssl_certificate` 和 `ssl_certificate_key`，另建一个监听 80 端口的 `server` 块做 301 跳转，① 至 ④ 的规则保持不变。

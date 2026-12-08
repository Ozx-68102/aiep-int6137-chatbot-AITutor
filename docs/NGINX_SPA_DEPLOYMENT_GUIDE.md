# Nginx 部署指南：H² Bot 前端的 SPA 回落

这份指南面向首次将本项目部署到 Linux 服务器的维护人员。按步骤配置完成后，前端真实路径刷新、流式对话、登录态推送和头像上传均可正常工作。

## 为什么刷新子路径会 404

`pnpm build` 产出的 `dist/` 是纯静态文件：一个 `index.html`，加上 `assets/` 目录里带内容哈希的 JS 和 CSS。服务器无需运行 Node 进程即可提供前端页面。

本项目的前端使用真实路径路由：会话页在 `/chat/<会话id>`，自助改密页在 `/change-pwd`，强制改密页在 `/force-change-pwd`，管理员控制台在 `/admin`，登录入口在 `/login`。这些路径在 `dist/` 中没有对应的物理文件，磁盘上只有一份 `index.html`，具体渲染哪个界面由浏览器中的前端路由根据当前 URL 地址决定。

当用户在 `/chat/abc123` 刷新页面时，浏览器会向服务器请求 `GET /chat/abc123`。服务器在磁盘上找不到同名文件，默认返回 404。解决办法是配置 SPA 回落（SPA fallback）：任何找不到对应静态文件的路径均返回 `index.html`，交由浏览器中的 JS 渲染对应页面。

开发环境下 `pnpm run dev:frontend` 的 Vite 开发服务器和 `pnpm preview` 均自带回落机制，以下配置用于正式部署。

## 准备

1. 一台已安装 Nginx 的 Linux 服务器（Debian/Ubuntu 执行 `apt install nginx`；CentOS 系执行 `yum install nginx`）。
2. 在本地仓库根目录运行 `pnpm build`，将 `dist/` 上传到服务器（例如 `/var/www/h2bot/dist`，可用 `pnpm run deploy <用户@主机>` 同步）。
3. 后端接口服务（`server/`，启动方式见 [README.md](../README.md)）运行在同一台机器的 `127.0.0.1:3001`。前端仅发送 `/api/...` 的相对路径请求，由 Nginx 反向代理到本机 3001 端口。

## 完整配置

Debian/Ubuntu 保存为 `/etc/nginx/sites-available/h2bot.conf`（再创建软链接到 `sites-enabled/`）；CentOS 系保存为 `/etc/nginx/conf.d/h2bot.conf`：

```nginx
server {
    listen 80;
    server_name h2bot.example.com;   # 替换为实际域名或服务器 IP

    root /var/www/h2bot/dist;        # dist/ 内容所在的目录

    # 头像上传（POST /api/avatar）上限为 5 MB（server/src/server/auth/avatar.py），
    # 对话图片与文件上传上游允许最大 500 MB。Nginx 默认请求体上限为 1 MB，
    # 设为 600m 以容纳 500 MB 文件及 multipart 表单封装开销。
    client_max_body_size 600m;

    # ① SPA 回落：
    #    依次查找静态文件（$uri）与目录（$uri/），均不存在时返回 /index.html，
    #    交由浏览器中的前端路由处理 /chat/xxx、/change-pwd 等路径。
    location / {
        try_files $uri $uri/ /index.html;
    }

    # ② index.html 禁用强缓存（no-cache）：其中记录着带哈希的 JS/CSS 资源文件名，
    #    发布新版后文件名会更新，浏览器每次访问需向服务器校验并获取最新版本。
    location = /index.html {
        add_header Cache-Control "no-cache";
    }

    # ③ assets/ 下的静态资源文件名带内容哈希，文件内容变更时文件名随之改变，可缓存一年。
    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    # ④ 接口反向代理到本机的接口服务。
    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # /api/chat 和 /api/events 均采用 SSE 流式传输，必须关闭代理缓冲：
        # 否则 Nginx 会缓冲后端已发出的事件帧，导致前端无法实时接收进度和心跳。
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }
}
```

Nginx 的 `location` 优先级会按预期生效：`location = /index.html` 为精确匹配，优先级最高；`/api/` 和 `/assets/` 比 `/` 前缀更长，优先命中；其余路径进入 ①，内部重写到 `/index.html` 后会再次匹配并命中 ②，附带 `Cache-Control: no-cache` 响应头。

关于上传大小：后端 `server/src/server/auth/avatar.py` 将单张头像上限设为 5 MB（`MAX_UPLOAD_BYTES = 5 * 1024 * 1024`），对话中的图片与文件上传上游允许最大 500 MB。Nginx 的 `client_max_body_size` 默认值是 `1m`，如果不显式调大，超过 1 MB 的上传会在到达后端前直接被 Nginx 以 `413 Request Entity Too Large` 拦截。配置中设为 `600m`，可容纳 500 MB 原文件及 `multipart/form-data` 封装开销，具体大小限制由后端与上游分别把关；如果单机只部署本服务，也可以直接写在 `/etc/nginx/nginx.conf` 的 `http` 块内全局生效。

## 部署步骤

```bash
sudo mkdir -p /var/www/h2bot
sudo cp -r dist /var/www/h2bot/           # 将本地构建好的产物复制到服务器，或使用 pnpm run deploy 上传
sudo nano /etc/nginx/sites-available/h2bot.conf   # 粘贴上述配置，修改实际域名与目录路径
sudo ln -s /etc/nginx/sites-available/h2bot.conf /etc/nginx/sites-enabled/
sudo nginx -t                             # 测试配置语法，必须显示 ok / successful
sudo systemctl reload nginx
```

后续发布新版前端时，重新运行 `pnpm build` 并覆盖服务器上的 `/var/www/h2bot/dist` 即可，无需重启 Nginx（② 和 ③ 的缓存策略会让浏览器自动拉取新版静态资源）。

## 验证清单

```bash
# 回落生效：访问任意不存在的前端子路径，应返回 HTTP 200 与 text/html（不应返回 404）
curl -I http://你的域名/chat/does-not-exist

# 接口反向代理生效：应返回后端接口的 JSON 响应（不应返回 Nginx 错误页）
curl http://你的域名/api/status
```

随后在浏览器中逐项确认：打开首页并登录，进入一条会话（地址变为 `/chat/<id>`），刷新页面后仍停留在当前会话；在设置中上传一张 1 MB 到 5 MB 之间的图片，确认头像更新成功且未报 413；再发送一条需要数秒生成的提问（例如「写一篇 200 字的短文」）。等待期间上游会先生成完整答案再一次性发回正文（原因见 [FASTGPT_API.md](FASTGPT_API.md)「流式行为」），随后前端以打字机效果逐字播放完成。若需确认 `proxy_buffering off` 已生效，可在等待回答时打开浏览器开发者工具的 Network 面板查看 `/api/chat` 请求：请求尚未结束时 Response 面板中即应能看到进度帧或心跳数据；如果直到整条请求结束才收到第一个字节，说明代理缓冲未成功关闭。

## 常见故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| 刷新 `/chat/xxx`、`/admin`、`/change-pwd` 返回 404 | 未配置 SPA 回落 | 检查 ① 的 `try_files` |
| 页面白屏，控制台报 JS/CSS 404 | `root` 目录层级指错 | 确认 `index.html` 和 `assets/` 直接位于 `root` 目录下 |
| 页面能打开但登录报无法连接服务器 | `/api/` 未配反向代理，或后端未启动 | 检查 ④，确认本机 `127.0.0.1:3001` 有进程监听 |
| 上传超过 1 MB 的头像或文件失败（HTTP 413） | Nginx 默认 `client_max_body_size` 为 1 MB | 在 `server` 块（或 ④）加上 `client_max_body_size 600m;` 并 reload（注意内层会覆盖外层 `http` 块） |
| 提问后等待数秒正文才开始显示 | 上游正常行为 | FastGPT 生成完整答案后才输出正文，见 [FASTGPT_API.md](FASTGPT_API.md)「流式行为」 |
| `/api/chat` 直到请求结束才收到第一个字节 | Nginx 代理缓冲未关闭 | 确认 ④ 包含 `proxy_buffering off;` 且上层无覆盖配置 |
| 发布新版后用户仍看到旧页面 | `index.html` 被缓存 | 检查 ②，并排查外层网关或 CDN 是否缓存了 HTML |
| 所有路径都返回 404 | 站点配置未启用 | 运行 `nginx -t` 检查语法，确认 `sites-enabled` 软链接已建且已执行 `systemctl reload nginx` |

## HTTPS

正式对外服务应启用 HTTPS。使用 certbot 时执行 `sudo certbot --nginx -d 你的域名`，工具会自动写入证书配置并将 80 端口重定向到 443。手动配置证书时，在 `server` 块中加入 `listen 443 ssl;`、`ssl_certificate` 和 `ssl_certificate_key`，另建一个监听 80 端口的 `server` 块做 301 跳转，① 至 ④ 的规则保持不变。

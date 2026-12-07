#!/usr/bin/env bash
# 同步前端构建产物与后端源码至部署服务器。
#
# 目标服务器地址不在脚本中硬编码，通过命令行参数或环境变量传入：
# 用法：pnpm run deploy <用户@主机>
#       DEPLOY_REMOTE=<用户@主机> pnpm run deploy
# 远端目标目录默认为 /var/www/h2bot，可通过环境变量 DEPLOY_TARGET 覆盖。
set -euo pipefail

# 优先读取命令行参数，未提供时回退读取环境变量；若包管理器透传了双连字符参数分隔符则先行跳过。
if [[ $# -gt 0 && "$1" == "--" ]]; then
  shift
fi
remote="${1:-${DEPLOY_REMOTE:-}}"

target="${DEPLOY_TARGET:-/var/www/h2bot}"

if [[ -z "$remote" ]]; then
  echo "deploy-upload: 未指定目标服务器地址" >&2
  echo "deploy-upload: 用法：pnpm run deploy <用户@主机>，或设置环境变量 DEPLOY_REMOTE" >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# 同步前端构建产物，排除调试用 Source Map（*.map）与 macOS 目录元数据文件（.DS_Store）。
echo "deploy-upload: 上传 dist/"
rsync -av \
  --exclude='*.map' \
  --exclude='.DS_Store' \
  dist/ "${remote}:${target}/dist/"

# 同步后端运行所需的源码、依赖声明与数据库迁移脚本，排除以下开发期与本地环境文件：
#   __pycache__、*.pyc   Python 字节码缓存
#   .venv                本地虚拟环境目录
#   .ruff_cache 等       静态检查工具缓存目录
#   .DS_Store            macOS 目录元数据文件
#   AGENTS.md            仓库开发规范文档
echo "deploy-upload: 上传 server/"
rsync -av \
  --exclude='__pycache__/' \
  --exclude='*.pyc' \
  --exclude='.venv/' \
  --exclude='.ruff_cache/' \
  --exclude='.pytest_cache/' \
  --exclude='.mypy_cache/' \
  --exclude='.DS_Store' \
  --exclude='AGENTS.md' \
  server/ "${remote}:${target}/server/"

echo "deploy-upload: 上传完成"

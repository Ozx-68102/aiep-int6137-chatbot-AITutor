#!/usr/bin/env bash
# 执行全量静态检查：前端（oxlint + oxfmt --check + tsc --noEmit）与后端（ruff check + ruff format --check + basedpyright）。
# 用法：在仓库根目录执行 bash scripts/check-all.sh
# 本脚本与 CI（.github/workflows/ci.yml）静态检查步骤等价（CI 额外执行一次前端生产构建），
# 可用于提交前全量自检或在本地复现 CI 检查结果。
# 所有步骤均为只读检查，不会修改工作区文件。
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# 检查依赖的命令行工具是否已安装，缺失时输出安装文档路径并退出。
if ! command -v pnpm >/dev/null 2>&1; then
  echo "check-all: 未找到 pnpm，安装方法见 docs/TECH.md「包管理」一节" >&2
  exit 1
fi
if ! command -v uv >/dev/null 2>&1; then
  echo "check-all: 未找到 uv，安装方法见 docs/TECH.md「后端」一节" >&2
  exit 1
fi

# 输出失败步骤名称与本地复验命令，并以非零状态码退出。
fail() {
  {
    echo ""
    echo "check-all: 检查未通过：$1（详见上方输出）。"
    echo "check-all: 修复后请重新执行 bash scripts/check-all.sh 进行验证。"
  } >&2
  exit 1
}

echo "check-all: [1/4] 前端代码规范（pnpm lint，即 oxlint）"
pnpm lint || fail "前端代码规范（pnpm lint）"

echo "check-all: [2/4] 前端格式（pnpm fmt:check，即 oxfmt --check，只查不改）"
pnpm fmt:check || fail "前端格式（pnpm fmt:check）"

echo "check-all: [3/4] 前端类型检查（pnpm exec tsc --noEmit）"
pnpm exec tsc --noEmit || fail "前端类型检查（pnpm exec tsc --noEmit）"

echo "check-all: [4/4] 后端检查（scripts/check-server.sh，即 ruff check + ruff format --check + basedpyright 类型检查）"
bash scripts/check-server.sh || fail "后端检查（scripts/check-server.sh）"

echo "check-all: 全部通过"

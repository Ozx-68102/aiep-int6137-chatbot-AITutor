"""仓库路径定位辅助：统一按目录特征定位仓库根目录，消除对文件层级深度的硬编码依赖。"""

from pathlib import Path


def repo_root() -> Path:
    for parent in Path(__file__).resolve().parents:
        has_example = (parent / ".env.example").is_file()
        has_server = (parent / "server" / "pyproject.toml").is_file()
        if has_example and has_server:
            return parent

    raise RuntimeError("找不到仓库根目录，无法读取 .env 或定位日志目录")

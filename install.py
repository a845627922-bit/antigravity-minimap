#!/usr/bin/env python3
"""
Antigravity Minimap - One-line Bootstrap Installer.
Cross-platform support: macOS, Linux, and Windows.
Zero external dependencies (Python 3 standard library only).
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import stat
import sys
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

PLUGIN_ID = "antigravity-minimap"
GITHUB_REPO = os.environ.get("ANTIGRAVITY_MINIMAP_REPO", "a845627922-bit/antigravity-minimap")
ARCHIVE_URL = f"https://github.com/{GITHUB_REPO}/archive/refs/heads/main.zip"
DOWNLOAD_TIMEOUT_SEC = 30
MAX_ARCHIVE_BYTES = 50 * 1024 * 1024  # 50 MiB safety cap

HOME = Path.home()
CONFIG_DIR = HOME / ".gemini" / "config"
PLUGINS_DIR = CONFIG_DIR / "plugins"
PLUGIN_TARGET = PLUGINS_DIR / PLUGIN_ID
CONFIG_FILE = CONFIG_DIR / "config.json"


def print_step(step: str, title: str):
    print(f"\n\033[1;36m==>\033[0m \033[1m[{step}] {title}\033[0m")


def _validate_zip_member(member: zipfile.ZipInfo, root_dir: str, target_root: Path) -> Path | None:
    """Validate zip member against Zip Slip, absolute paths, and symlink attacks."""
    raw_name = member.filename
    if "\\" in raw_name or raw_name.startswith("/"):
        raise ValueError(f"检测到非法压缩包路径: {raw_name}")

    mode = (member.external_attr >> 16) & 0o170000
    if mode == stat.S_IFLNK:
        raise ValueError(f"安全拦截：拒绝解压符号链接条目: {raw_name}")

    posix_path = PurePosixPath(raw_name)
    if posix_path.is_absolute() or ".." in posix_path.parts:
        raise ValueError(f"安全拦截：检测到路径穿越条目: {raw_name}")

    prefix = root_dir + "/"
    if not raw_name.startswith(prefix):
        return None

    rel_path = raw_name[len(prefix):]
    if not rel_path:
        return None

    rel_posix = PurePosixPath(rel_path)
    if rel_posix.is_absolute() or ".." in rel_posix.parts:
        raise ValueError(f"安全拦截：检测到非法相对路径: {rel_path}")
    if rel_posix.parts and ":" in rel_posix.parts[0]:
        raise ValueError(f"安全拦截：检测到驱动器前缀路径: {rel_path}")

    dest_file = (target_root / Path(*rel_posix.parts)).resolve()
    if not dest_file.is_relative_to(target_root):
        raise ValueError(f"安全拦截：解压目标逃逸插件目录: {raw_name}")
    return dest_file


def safe_extract_archive(zip_bytes: bytes, target_dir: Path):
    """Safely extract GitHub archive into a staging directory before atomic replacement."""
    staging_dir = target_dir.parent / f".{target_dir.name}.staging"
    if staging_dir.exists() or staging_dir.is_symlink():
        if staging_dir.is_symlink():
            staging_dir.unlink()
        else:
            shutil.rmtree(staging_dir)
    staging_dir.mkdir(parents=True, exist_ok=True)
    staging_root = staging_dir.resolve()

    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
            names = z.namelist()
            if not names:
                raise ValueError("压缩包为空")
            root_dir = names[0].split("/")[0]
            if not root_dir or root_dir in (".", "..") or "\\" in root_dir:
                raise ValueError(f"非法压缩包根目录: {root_dir}")

            # 预先校验全部条目，任一异常即中止，避免半解压污染
            validated_members = []
            for member in z.infolist():
                dest = _validate_zip_member(member, root_dir, staging_root)
                if dest is not None:
                    validated_members.append((member, dest))

            for member, dest_file in validated_members:
                if member.is_dir():
                    dest_file.mkdir(parents=True, exist_ok=True)
                else:
                    dest_file.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(member) as src, open(dest_file, "wb") as dst:
                        shutil.copyfileobj(src, dst)

        if target_dir.exists() or target_dir.is_symlink():
            if target_dir.is_symlink():
                target_dir.unlink()
            else:
                shutil.rmtree(target_dir)
        staging_dir.rename(target_dir)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise


def load_config_strict(config_file: Path) -> dict:
    """Strictly load config.json; refuse to overwrite if existing file is corrupted."""
    if not config_file.exists():
        return {}
    try:
        data = json.loads(config_file.read_text(encoding="utf-8-sig"))
    except Exception as exc:
        raise RuntimeError(
            f"配置文件 {config_file} 解析失败 ({exc})。"
            "为防止清空您的其他插件配置，安装已中止，请先检查或备份原文件后重试。"
        ) from exc
    if not isinstance(data, dict):
        raise RuntimeError(
            f"配置文件 {config_file} 根结构不是 JSON 对象。"
            "为防止覆盖原有配置，安装已中止，请先检查或备份原文件后重试。"
        )
    return data


def main():
    print("\n\033[1;32m=== Antigravity Minimap 安装向导 ===\033[0m")
    print(f"目标安装路径: {PLUGIN_TARGET}")

    # 1. 预检 config.json（解析失败立即中止，绝不在配置损坏时下载或覆盖插件目录）
    try:
        config = load_config_strict(CONFIG_FILE)
    except RuntimeError as e:
        print(f"\033[1;31m[ERROR]\033[0m {e}")
        sys.exit(1)

    # 2. 确保目录环境
    PLUGINS_DIR.mkdir(parents=True, exist_ok=True)

    # 3. 下载仓库 ZIP 压缩包
    print_step("1/4", f"正在从 GitHub 拉取最新插件源码 ({GITHUB_REPO})...")
    try:
        req = urllib.request.Request(
            ARCHIVE_URL,
            headers={"User-Agent": "Antigravity-Minimap-Installer/2.0"}
        )
        with urllib.request.urlopen(req, timeout=DOWNLOAD_TIMEOUT_SEC) as resp:
            zip_bytes = resp.read(MAX_ARCHIVE_BYTES + 1)
            if len(zip_bytes) > MAX_ARCHIVE_BYTES:
                raise ValueError("下载包体积超过安全上限 (50 MiB)")
    except Exception as e:
        print(f"\033[1;31m[ERROR]\033[0m 下载插件包失败: {e}")
        print("提示：若处于受限网络环境，请先手动 git clone 后运行: python3 manage.py install")
        sys.exit(1)

    # 4. 安全校验与解压部署
    print_step("2/4", "正在校验并部署插件文件...")
    try:
        safe_extract_archive(zip_bytes, PLUGIN_TARGET)
    except Exception as e:
        print(f"\033[1;31m[ERROR]\033[0m 解压安装失败: {e}")
        sys.exit(1)

    # 5. 注册并启用插件配置
    print_step("3/4", "正在宿主配置文件中注册并启用插件...")
    try:
        if "plugins" not in config or not isinstance(config["plugins"], dict):
            config["plugins"] = {}

        config["plugins"][PLUGIN_ID] = {"enabled": True}

        CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
        temp_file = CONFIG_FILE.with_name(CONFIG_FILE.name + ".tmp")
        temp_file.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        temp_file.replace(CONFIG_FILE)
    except Exception as e:
        print(f"\033[1;31m[ERROR]\033[0m 写入 config.json 失败: {e}")
        sys.exit(1)

    cdp_script = PLUGIN_TARGET / "compat" / "cdp_bootstrap.py"
    if cdp_script.is_file():
        print_step("4/4", "正在配置跨平台共享无侵入 CDP 启动入口...")
        spec = importlib.util.spec_from_file_location("minimap_cdp_bootstrap", cdp_script)
        cdp = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cdp)
        cdp.ensure_cdp_bootstrap(PLUGIN_ID, home=HOME)
    else:
        print_step("4/4", "跳过共享 CDP 入口配置（未检测到 compat/cdp_bootstrap.py）")

    print("\n\033[1;32m🎉 安装成功！\033[0m")
    print("--------------------------------------------------")
    print("请完全退出并重新打开 \033[1mAntigravity 桌面客户端\033[0m 即可体验极简缩略导航。")
    print("后续管理（测试/更新/禁用/卸载）可在插件目录运行: python3 manage.py")
    print("--------------------------------------------------\n")


if __name__ == "__main__":
    main()

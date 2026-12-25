#!/usr/bin/env python3
"""Antigravity Minimap - Plugin Lifecycle Manager."""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        try:
            _stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

PLUGIN_ID = "antigravity-minimap"
SIDECAR_KEY = f"{PLUGIN_ID}/engine"
SIDECAR_TAG = f"--plugin-id={PLUGIN_ID}"

SOURCE_DIR = Path(__file__).resolve().parent
HOME = Path.home()
CONFIG_DIR = HOME / ".gemini" / "config"
PLUGINS_DIR = CONFIG_DIR / "plugins"
PLUGIN_TARGET = PLUGINS_DIR / PLUGIN_ID
CONFIG_FILE = CONFIG_DIR / "config.json"
SIDECAR_DATA_DIR = HOME / ".gemini" / "antigravity" / "sidecar_data" / PLUGIN_ID
PLUGIN_DATA_DIR = HOME / ".gemini" / "antigravity" / "plugin_data" / PLUGIN_ID
PREFS_FILE = SIDECAR_DATA_DIR / "engine" / "data" / "preferences.json"


def cdp_module():
    spec = importlib.util.spec_from_file_location('minimap_cdp_bootstrap', SOURCE_DIR / 'compat' / 'cdp_bootstrap.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_json(path: Path, default=None, *, strict: bool = False):
    if not path.exists():
        return default if default is not None else {}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception as exc:
        if strict:
            raise RuntimeError(
                f"配置文件 {path} 解析失败 ({exc})。"
                "为防止清空其他插件配置，操作已中止，请先检查或备份该文件。"
            ) from exc
        return default if default is not None else {}
    if strict and not isinstance(data, dict):
        raise RuntimeError(
            f"配置文件 {path} 根结构不是 JSON 对象。"
            "为防止覆写原有配置，操作已中止，请先检查或备份该文件。"
        )
    return data


def save_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    temp.replace(path)


def _candidate_engine_dirs() -> list[Path]:
    dirs = []
    for base in (SOURCE_DIR, PLUGIN_TARGET):
        engine_dir = base / "sidecars" / "engine"
        dirs.append(engine_dir)
        try:
            resolved = engine_dir.resolve()
            if resolved not in dirs:
                dirs.append(resolved)
        except Exception:
            pass
    return dirs


def _unix_process_cwd(pid: int) -> Path | None:
    proc_cwd = Path(f"/proc/{pid}/cwd")
    if proc_cwd.exists():
        try:
            return proc_cwd.resolve()
        except Exception:
            return None
    try:
        res = subprocess.run(
            ["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        for line in res.stdout.splitlines():
            if line.startswith("n"):
                return Path(line[1:]).resolve()
    except Exception:
        pass
    return None


def get_sidecar_pids() -> list[int]:
    """Find running Node.js Sidecar process PIDs belonging strictly to this plugin."""
    my_pid = os.getpid()
    engine_dirs = _candidate_engine_dirs()
    engine_dir_strs = {str(d).replace("\\", "/").lower() for d in engine_dirs}
    entry_file_strs = {f"{d}/main.mjs" for d in engine_dir_strs}
    tag_lower = SIDECAR_TAG.lower()
    pids = []

    if sys.platform == "win32":
        ps_cmd = (
            "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | "
            "ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"
        )
        try:
            res = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps_cmd],
                capture_output=True,
                text=True,
                timeout=6,
            )
            for line in res.stdout.splitlines():
                if "\t" not in line:
                    continue
                pid_str, cmdline = line.split("\t", 1)
                if not pid_str.strip().isdigit():
                    continue
                pid = int(pid_str.strip())
                if pid == my_pid:
                    continue
                norm_cmd = cmdline.replace("\\", "/").lower()
                if "main.mjs" not in norm_cmd:
                    continue
                if (
                    tag_lower in norm_cmd
                    or any(entry in norm_cmd for entry in entry_file_strs)
                    or (f"/{PLUGIN_ID}/" in norm_cmd and "sidecars/engine/main.mjs" in norm_cmd)
                ):
                    pids.append(pid)
        except Exception:
            pass
        return sorted(set(pids))

    try:
        res = subprocess.run(
            ["ps", "-ax", "-o", "pid=,comm=,args="],
            capture_output=True,
            text=True,
            timeout=5,
        )
        for line in res.stdout.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            parts = stripped.split(None, 2)
            if len(parts) < 3 or not parts[0].isdigit():
                continue
            pid = int(parts[0])
            if pid == my_pid:
                continue
            comm_base = Path(parts[1]).name.lower()
            if comm_base not in ("node", "nodejs"):
                continue
            args_str = parts[2]
            norm_args = args_str.replace("\\", "/").lower()
            if "main.mjs" not in norm_args:
                continue

            if (
                tag_lower in norm_args
                or any(entry in norm_args for entry in entry_file_strs)
                or (f"/{PLUGIN_ID}/" in norm_args and "sidecars/engine/main.mjs" in norm_args)
            ):
                pids.append(pid)
                continue

            # Compatibility fallback for relative `node main.mjs` launched with cwd inside sidecars/engine
            cwd = _unix_process_cwd(pid)
            if cwd and str(cwd).replace("\\", "/").lower() in engine_dir_strs:
                pids.append(pid)
    except Exception:
        pass
    return sorted(set(pids))


def kill_sidecar_processes(verbose: bool = True) -> int:
    """Terminate any running Sidecar processes belonging strictly to this plugin."""
    pids = get_sidecar_pids()
    if not pids:
        if verbose:
            print("[INFO] 当前无后台 Sidecar 进程运行。")
        return 0

    killed = 0
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
            if verbose:
                print(f"[INFO] 已向 Sidecar 进程发送停止信号 (PID: {pid})。")
            killed += 1
        except ProcessLookupError:
            pass
        except Exception as e:
            if verbose:
                print(f"[WARN] 停止进程 PID {pid} 失败: {e}")

    time.sleep(0.5)
    remaining_pids = get_sidecar_pids()
    force_sig = getattr(signal, "SIGKILL", signal.SIGTERM)
    for pid in remaining_pids:
        try:
            if sys.platform == "win32":
                subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)
            else:
                os.kill(pid, force_sig)
            if verbose:
                print(f"[INFO] 强制终止残留 Sidecar 进程 (PID: {pid})。")
        except Exception:
            pass

    return killed


def install_plugin():
    """Install plugin by linking to ~/.gemini/config/plugins and registering in config.json."""
    print("\n--- [1/3] 校验宿主配置文件 ---")
    try:
        config = load_json(CONFIG_FILE, {}, strict=True)
    except RuntimeError as e:
        print(f"[ERROR] {e}")
        return False

    print("\n--- [2/3] 安装插件软链接 ---")
    PLUGINS_DIR.mkdir(parents=True, exist_ok=True)

    if SOURCE_DIR.resolve() == PLUGIN_TARGET.resolve():
        print(f"[INFO] 当前已位于目标插件目录 ({PLUGIN_TARGET})，跳过软链接创建。")
    else:
        if PLUGIN_TARGET.exists() or PLUGIN_TARGET.is_symlink():
            try:
                if PLUGIN_TARGET.is_symlink():
                    PLUGIN_TARGET.unlink()
                else:
                    shutil.rmtree(PLUGIN_TARGET)
                print(f"[OK] 已清理旧安装路径: {PLUGIN_TARGET}")
            except Exception as e:
                print(f"[ERROR] 清理旧安装失败: {e}")
                return False

        try:
            PLUGIN_TARGET.symlink_to(SOURCE_DIR, target_is_directory=True)
            print(f"[OK] 已创建软链接: {PLUGIN_TARGET} -> {SOURCE_DIR}")
        except OSError:
            shutil.copytree(SOURCE_DIR, PLUGIN_TARGET, symlinks=True)
            print(f"[OK] 已拷贝插件到: {PLUGIN_TARGET}")

    print("\n--- [3/3] 注册插件并配置共享 CDP 启动入口 ---")
    plugins = config.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        plugins = {}
        config["plugins"] = plugins
    plugins[PLUGIN_ID] = {"enabled": True}
    save_json(CONFIG_FILE, config)
    print(f"[OK] 已在 {CONFIG_FILE} 中启用插件 ({PLUGIN_ID})。")
    cdp_module().ensure_cdp_bootstrap(PLUGIN_ID, home=HOME)

    print("\n[完成] Antigravity Minimap 插件已安装并启用！")
    print("提示: 请完全退出并重新打开 Antigravity 客户端即可加载缩略导航。")
    return True


def uninstall_plugin(deep: bool = True):
    """Deep clean uninstall: terminate process, remove symlinks, clear config entries & cache."""
    print("\n--- [1/5] 停止运行中的后台引擎 ---")
    killed_count = kill_sidecar_processes(verbose=True)
    if killed_count > 0:
        print(f"[OK] 已停止 {killed_count} 个后台引擎进程。")

    print("\n--- [2/5] 移除插件软链接与安装目录 ---")
    if PLUGIN_TARGET.is_symlink():
        PLUGIN_TARGET.unlink()
        print(f"[OK] 已移除软链接: {PLUGIN_TARGET}")
    elif PLUGIN_TARGET.exists():
        shutil.rmtree(PLUGIN_TARGET)
        print(f"[OK] 已移除插件目录: {PLUGIN_TARGET}")
    else:
        print("[INFO] 插件安装目录/软链接不存在。")

    print("\n--- [3/5] 清理系统配置文件注册项 ---")
    try:
        config = load_json(CONFIG_FILE, {}, strict=True)
    except RuntimeError as e:
        print(f"[ERROR] {e}")
        print("[WARN] 已跳过 config.json 写入以保护您的原有配置，请手动检查该文件。")
        config = None

    if config is not None:
        modified = False
        plugins = config.get("plugins", {})
        if isinstance(plugins, dict) and PLUGIN_ID in plugins:
            del plugins[PLUGIN_ID]
            modified = True
            print("[OK] 已从 config.json 清理 ['plugins'] 注册项。")

        sidecars = config.get("sidecars", {})
        if isinstance(sidecars, dict) and SIDECAR_KEY in sidecars:
            del sidecars[SIDECAR_KEY]
            modified = True
            print("[OK] 已从 config.json 清理 ['sidecars'] 注册项。")

        if modified:
            save_json(CONFIG_FILE, config)
        else:
            print("[INFO] config.json 中无残留注册项。")

    print("\n--- [4/5] 递归清除关联数据目录与宿主残留文件夹 ---")
    if deep:
        if SIDECAR_DATA_DIR.exists():
            try:
                shutil.rmtree(SIDECAR_DATA_DIR)
                print(f"[OK] 已彻底清除 Sidecar 数据目录: {SIDECAR_DATA_DIR}")
            except Exception as e:
                print(f"[WARN] 清除 Sidecar 数据目录失败: {e}")
        else:
            print("[INFO] Sidecar 数据目录不存在。")

        if PLUGIN_DATA_DIR.exists():
            try:
                shutil.rmtree(PLUGIN_DATA_DIR)
                print(f"[OK] 已彻底删除宿主生成的插件数据文件夹: {PLUGIN_DATA_DIR}")
            except Exception as e:
                print(f"[WARN] 删除插件数据文件夹失败: {e}")
        else:
            print("[INFO] 插件数据文件夹不存在。")

    print("\n--- [5/5] 清理本地临时数据并注销共享 CDP 引导 ---")
    local_sidecar_data = SOURCE_DIR / "sidecars" / "engine" / "data"
    if local_sidecar_data.exists():
        shutil.rmtree(local_sidecar_data)
        print(f"[OK] 已清理本地临时数据目录: {local_sidecar_data}")

    local_sidecar_logs = SOURCE_DIR / "sidecars" / "engine" / "logs"
    if local_sidecar_logs.exists():
        shutil.rmtree(local_sidecar_logs)
        print(f"[OK] 已清理本地临时日志目录: {local_sidecar_logs}")

    cdp_module().remove_cdp_bootstrap(PLUGIN_ID, home=HOME)

    print("\n[完成] 彻底纯净卸载完毕！所有相关文件及对应空文件夹已全部清理。")
    return config is not None


def set_enabled(enable: bool):
    """Enable or disable plugin in config.json with state preservation feedback."""
    try:
        config = load_json(CONFIG_FILE, {}, strict=True)
    except RuntimeError as e:
        print(f"[ERROR] {e}")
        return False

    plugins = config.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        plugins = {}
        config["plugins"] = plugins
    entry = plugins.setdefault(PLUGIN_ID, {})
    if not isinstance(entry, dict):
        entry = {}
        plugins[PLUGIN_ID] = entry
    entry["enabled"] = enable
    save_json(CONFIG_FILE, config)

    if not enable:
        kill_sidecar_processes(verbose=False)
        print("\n[OK] 插件已禁用（后台进程已同步释放）。")
        print("[状态保留] 您的偏好配置与本地书签已完好保留，重新启用即可恢复。")
    else:
        print("\n[OK] 插件已重新启用。")
        print("[状态恢复] 已加载偏好配置，重启 Antigravity 后即刻生效。")
    return True


def check_status():
    """Inspect and report current plugin and engine status."""
    installed = PLUGIN_TARGET.exists() or PLUGIN_TARGET.is_symlink()
    link_type = "软链接" if PLUGIN_TARGET.is_symlink() else "实体目录"

    config_error = None
    try:
        config = load_json(CONFIG_FILE, {}, strict=True)
    except RuntimeError as e:
        config = {}
        config_error = str(e)

    plugin_entry = config.get("plugins", {}).get(PLUGIN_ID, {}) if isinstance(config.get("plugins"), dict) else {}
    enabled = bool(plugin_entry.get("enabled", False)) if isinstance(plugin_entry, dict) else False

    prefs = load_json(PREFS_FILE, {})
    if not prefs:
        prefs = load_json(SOURCE_DIR / "sidecars" / "engine" / "data" / "preferences.json", {})

    pids = get_sidecar_pids()

    print("\n=== Antigravity Minimap 状态报告 ===")
    print(f"插件标识: {PLUGIN_ID}")
    print(f"安装状态: {'已安装 (' + link_type + ')' if installed else '未安装'}")
    if installed:
        print(f"安装路径: {PLUGIN_TARGET}")
    if config_error:
        print(f"配置状态: [WARN] {config_error}")
    else:
        print(f"启用状态: {'已启用 (Active)' if enabled else '已禁用 (Disabled)'}")

    if pids:
        print(f"后台引擎: 正在运行 (PID: {', '.join(map(str, pids))})")
    else:
        print("后台引擎: 未运行")

    cdp_info = cdp_module().inspect_cdp_status(home=HOME)
    print(f"共享 CDP 引导: {'已配置' if cdp_info.get('bootstrapInstalled') else '未配置'}")
    if cdp_info.get('cdpReady'):
        print(f"宿主调试端口: 运行中 ({cdp_info['port']})")
    elif cdp_info.get('port'):
        print(f"宿主调试端口: 端口文件存在但未就绪 ({cdp_info['port']})")
    else:
        print("宿主调试端口: 未开启")

    print("\n[偏好配置快照]")
    if prefs:
        print(f"  - 禁止发送后自动滚底: {'是 (已锁定)' if prefs.get('disableAutoScrollOnSend', True) else '否'}")
        print(f"  - 界面语言偏好: {prefs.get('language', 'auto')}")
    else:
        print("  - 暂无持久化配置（使用系统出厂默认值）")
    print("=====================================\n")


def run_e2e_tests(unit_only: bool = False):
    """Run offline syntax/unit tests and optional live E2E automated test pipeline."""
    js_files = [
        SOURCE_DIR / "sidecars" / "engine" / "main.mjs",
        SOURCE_DIR / "sidecars" / "engine" / "transcript.mjs",
        SOURCE_DIR / "sidecars" / "engine" / "test_e2e.mjs",
        SOURCE_DIR / "sidecars" / "engine" / "client" / "panel.js",
        SOURCE_DIR / "sidecars" / "engine" / "client" / "i18n.js",
    ]
    print("\n>>> 正在执行 JS/MJS 语法校验...")
    for js_file in js_files:
        if not js_file.is_file():
            print(f"[ERROR] 缺少关键源码文件: {js_file}")
            return False
        chk = subprocess.run(["node", "--check", str(js_file)], cwd=SOURCE_DIR)
        if chk.returncode != 0:
            return False

    transcript_test = SOURCE_DIR / "tests" / "test_transcript.mjs"
    if transcript_test.is_file():
        print("\n>>> 正在运行 Node 日志解析与引擎安全单测...")
        node_res = subprocess.run(["node", str(transcript_test)], cwd=SOURCE_DIR)
        if node_res.returncode != 0:
            return False

    tests_dir = SOURCE_DIR / "tests"
    if tests_dir.is_dir():
        print("\n>>> 正在运行跨平台 Python 单元测试...")
        unit_res = subprocess.run(
            [sys.executable, "-m", "unittest", "discover", "-s", str(tests_dir), "-v"],
            cwd=SOURCE_DIR,
        )
        if unit_res.returncode != 0:
            return False
    if unit_only:
        return True

    test_script = SOURCE_DIR / "sidecars" / "engine" / "test_e2e.mjs"
    if not test_script.exists():
        print(f"[ERROR] 测试脚本未找到: {test_script}")
        return False

    print("\n>>> 开始执行 Antigravity Minimap 端到端自动化测试...")
    res = subprocess.run(["node", str(test_script)], cwd=SOURCE_DIR)
    if res.returncode == 0:
        print("\n[OK] 端到端自动化测试顺利完成！")
        return True
    print(f"\n[FAIL] 测试异常退出，退出码: {res.returncode}")
    return False


def interactive_menu():
    """Simple terminal interactive menu."""
    while True:
        print("\n" + "=" * 46)
        print("   Antigravity Minimap 插件生命周期管理")
        print("=" * 46)
        print("  1. 安装并启用插件 (Install & Enable)")
        print("  2. 查看状态报告 (Status Report)")
        print("  3. 启用插件 (Enable Plugin)")
        print("  4. 禁用插件 (Disable Plugin)")
        print("  5. 执行端到端自动化测试 (Run E2E Tests)")
        print("  6. 彻底纯净卸载 (Deep Clean Uninstall)")
        print("  0. 退出 (Exit)")
        print("-" * 46)

        try:
            choice = input("请选择操作 [0-6]: ").strip()
        except (KeyboardInterrupt, EOFError):
            print("\n已退出。")
            break

        if choice == "1":
            install_plugin()
        elif choice == "2":
            check_status()
        elif choice == "3":
            set_enabled(True)
        elif choice == "4":
            set_enabled(False)
        elif choice == "5":
            run_e2e_tests()
        elif choice == "6":
            confirm = input("确认彻底纯净卸载插件及所有残留数据？(y/N): ").strip().lower()
            if confirm in ("y", "yes"):
                uninstall_plugin(deep=True)
            else:
                print("已取消卸载。")
        elif choice == "0":
            print("再见！")
            break
        else:
            print("输入无效，请输入 [0-6] 之间的数字。")


def main():
    parser = argparse.ArgumentParser(description="Antigravity Minimap Plugin Lifecycle Manager")
    parser.add_argument("action", nargs="?", choices=["install", "uninstall", "enable", "disable", "status", "setup-cdp", "test"],
                        help="Action to perform")
    parser.add_argument("--deep", action="store_true", default=True, help="Deep clean uninstall (default: True)")
    parser.add_argument("--unit-only", action="store_true", help="Run only offline unit tests")
    args = parser.parse_args()

    if not args.action:
        interactive_menu()
    elif args.action == "install":
        ok = install_plugin()
        raise SystemExit(0 if ok else 1)
    elif args.action == "uninstall":
        ok = uninstall_plugin(deep=args.deep)
        raise SystemExit(0 if ok else 1)
    elif args.action == "enable":
        ok = set_enabled(True)
        raise SystemExit(0 if ok else 1)
    elif args.action == "disable":
        ok = set_enabled(False)
        raise SystemExit(0 if ok else 1)
    elif args.action == "status":
        check_status()
    elif args.action == "setup-cdp":
        cdp_module().ensure_cdp_bootstrap(PLUGIN_ID, home=HOME)
    elif args.action == "test":
        ok = run_e2e_tests(unit_only=args.unit_only)
        raise SystemExit(0 if ok else 1)


if __name__ == "__main__":
    main()

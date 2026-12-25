#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="antigravity-minimap"
SIDECAR_TAG="--plugin-id=$PLUGIN_ID"
TARGET_DIR="$HOME/.gemini/config/plugins/$PLUGIN_ID"

echo -e "\033[1;36m==>\033[0m 正在卸载 Antigravity Minimap 插件..."

if [ -f "$TARGET_DIR/manage.py" ] && command -v python3 &>/dev/null; then
    python3 "$TARGET_DIR/manage.py" uninstall --deep
    exit 0
fi

# 1. 仅精确停止属于本插件的 Node Sidecar 进程（优先匹配 --plugin-id，兼顾完整路径与软链解析后的 cwd）
ENGINE_DIR="$TARGET_DIR/sidecars/engine"
ENGINE_REAL_DIR=""
if [ -d "$ENGINE_DIR" ]; then
    ENGINE_REAL_DIR=$(cd -P "$ENGINE_DIR" 2>/dev/null && pwd -P || true)
fi

while read -r pid comm args; do
    [ -n "${pid:-}" ] || continue
    [ "$pid" = "$$" ] && continue
    base_comm=$(basename "$comm")
    case "$base_comm" in
        node|nodejs) ;;
        *) continue ;;
    esac
    case "$args" in
        *"main.mjs"*) ;;
        *) continue ;;
    esac

    matched=0
    case "$args" in
        *"$SIDECAR_TAG"*|*"$PLUGIN_ID/sidecars/engine/main.mjs"*)
            matched=1
            ;;
    esac
    if [ "$matched" -eq 0 ] && [ -n "$ENGINE_REAL_DIR" ]; then
        case "$args" in
            *"$ENGINE_REAL_DIR/main.mjs"*)
                matched=1
                ;;
        esac
    fi
    if [ "$matched" -eq 0 ]; then
        proc_cwd=""
        if [ -e "/proc/$pid/cwd" ]; then
            proc_cwd=$(cd -P "/proc/$pid/cwd" 2>/dev/null && pwd -P || true)
        elif command -v lsof &>/dev/null; then
            raw_cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)
            if [ -n "$raw_cwd" ]; then
                proc_cwd=$(cd -P "$raw_cwd" 2>/dev/null && pwd -P || echo "$raw_cwd")
            fi
        fi
        if [ -n "$proc_cwd" ]; then
            if [ "$proc_cwd" = "$ENGINE_DIR" ] || { [ -n "$ENGINE_REAL_DIR" ] && [ "$proc_cwd" = "$ENGINE_REAL_DIR" ]; }; then
                matched=1
            fi
        fi
    fi

    if [ "$matched" -eq 1 ]; then
        kill -TERM "$pid" 2>/dev/null || true
    fi
done < <(ps -ax -o pid=,comm=,args= 2>/dev/null || true)

# 2. 若共享 CDP 引导模块存在，优先按引用计数安全注销（在删除插件目录前执行）
if [ -f "$TARGET_DIR/compat/cdp_bootstrap.py" ] && command -v python3 &>/dev/null; then
    python3 - "$TARGET_DIR/compat/cdp_bootstrap.py" "$PLUGIN_ID" <<'PY' || true
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("minimap_cdp_bootstrap", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.remove_cdp_bootstrap(sys.argv[2], home=Path.home())
PY
elif [ -d "$HOME/.gemini/antigravity/cdp-bootstrap" ]; then
    echo -e "\033[1;33m[WARN]\033[0m 无法自动调用 cdp_bootstrap.py，请检查 ~/.gemini/antigravity/cdp-bootstrap 及 LaunchAgent (com.moumouye.antigravity-cdp)。"
fi

# 3. 移除插件目录或软链接
if [ -e "$TARGET_DIR" ] || [ -L "$TARGET_DIR" ]; then
    rm -rf "$TARGET_DIR"
    echo -e "\033[1;32m[OK]\033[0m 已清理插件安装目录: $TARGET_DIR"
fi

# 4. 清理运行时数据与持久化配置
rm -rf "$HOME/.gemini/antigravity/sidecar_data/$PLUGIN_ID"
rm -rf "$HOME/.gemini/antigravity/plugin_data/$PLUGIN_ID"

# 5. 从 config.json 中安全注销 plugins 与 sidecars 键（解析失败时绝不覆写）
CONFIG_FILE="$HOME/.gemini/config/config.json"
if [ -f "$CONFIG_FILE" ]; then
    if command -v python3 &>/dev/null; then
        python3 - "$CONFIG_FILE" "$PLUGIN_ID" <<'PY'
import json, sys
from pathlib import Path

cfg_path = Path(sys.argv[1])
plugin_id = sys.argv[2]
sidecar_key = f"{plugin_id}/engine"

try:
    data = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("root is not an object")
except Exception as exc:
    print(f"[WARN] config.json 解析失败 ({exc})，为保护原配置已跳过修改，请手动检查 {cfg_path}", file=sys.stderr)
    sys.exit(0)

changed = False
if isinstance(data.get("plugins"), dict) and plugin_id in data["plugins"]:
    del data["plugins"][plugin_id]
    changed = True
if isinstance(data.get("sidecars"), dict) and sidecar_key in data["sidecars"]:
    del data["sidecars"][sidecar_key]
    changed = True

if changed:
    tmp = cfg_path.with_name(cfg_path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(cfg_path)
    print("[OK] 已从 config.json 清理插件与 Sidecar 注册项。")
PY
    else
        echo -e "\033[1;33m[WARN]\033[0m 未检测到 python3，请手动从 $CONFIG_FILE 中移除 plugins.$PLUGIN_ID 与 sidecars.$PLUGIN_ID/engine。"
    fi
fi

echo -e "\033[1;32m🎉 卸载完成！\033[0m"
echo "请完全退出并重启 Antigravity 客户端以生效。"

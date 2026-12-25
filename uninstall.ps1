# Antigravity Minimap - One-line Uninstaller for Windows
$ErrorActionPreference = 'Stop'
$PluginId = 'antigravity-minimap'
$SidecarKey = "$PluginId/engine"
$SidecarTag = "--plugin-id=$PluginId"
$TargetDir = Join-Path $HOME ".gemini\config\plugins\$PluginId"
$ManagePy = Join-Path $TargetDir 'manage.py'

Write-Host "==> 正在卸载 Antigravity Minimap 插件..." -ForegroundColor Cyan

if (Test-Path $ManagePy) {
    if (Get-Command python -ErrorAction SilentlyContinue) {
        python $ManagePy uninstall --deep
        exit $LASTEXITCODE
    } elseif (Get-Command python3 -ErrorAction SilentlyContinue) {
        python3 $ManagePy uninstall --deep
        exit $LASTEXITCODE
    } elseif (Get-Command py -ErrorAction SilentlyContinue) {
        py -3 $ManagePy uninstall --deep
        exit $LASTEXITCODE
    }
}

# 1. 仅精确终止属于本插件的 node.exe Sidecar 进程（优先匹配 --plugin-id，兼顾完整路径与反斜杠）
$EngineEntryNorm = $null
$EngineDir = Join-Path $TargetDir 'sidecars\engine'
if (Test-Path $EngineDir) {
    try {
        $resolvedEngine = (Resolve-Path $EngineDir -ErrorAction Stop).Path
        $EngineEntryNorm = ($resolvedEngine.Replace('\', '/').ToLowerInvariant().TrimEnd('/') + '/main.mjs')
    } catch {}
}

try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
        $cmd = [string]$_.CommandLine
        if ($cmd) {
            $norm = $cmd.Replace('\', '/').ToLowerInvariant()
            if ($norm -like '*main.mjs*') {
                $isTarget = ($norm -like "*$($SidecarTag.ToLowerInvariant())*") -or
                            ($norm -like "*/$PluginId/*" -and $norm -like '*sidecars/engine/main.mjs*') -or
                            ($EngineEntryNorm -and $norm -like "*$EngineEntryNorm*")
                if ($isTarget) {
                    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }
} catch {}

# 2. 若共享 CDP 引导模块存在，优先按引用计数安全注销并还原快捷方式 / Run 键
$CdpPy = Join-Path $TargetDir 'compat\cdp_bootstrap.py'
$PyExe = $null
$PyPrefixArgs = @()
if (Get-Command python -ErrorAction SilentlyContinue) { $PyExe = 'python' }
elseif (Get-Command python3 -ErrorAction SilentlyContinue) { $PyExe = 'python3' }
elseif (Get-Command py -ErrorAction SilentlyContinue) { $PyExe = 'py'; $PyPrefixArgs = @('-3') }

if ((Test-Path $CdpPy) -and $PyExe) {
    try {
        & $PyExe @PyPrefixArgs -c "import importlib.util, sys; from pathlib import Path; s=importlib.util.spec_from_file_location('cdp', sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); m.remove_cdp_bootstrap(sys.argv[2], home=Path.home())" $CdpPy $PluginId
    } catch {}
} elseif (Test-Path (Join-Path $HOME '.gemini\antigravity\cdp-bootstrap')) {
    Write-Host "[WARN] 未能自动调用 cdp_bootstrap.py，请检查 ~/.gemini/antigravity/cdp-bootstrap 与 HKCU:\Software\Microsoft\Windows\CurrentVersion\Run 中的 AntigravityCdpGuard。" -ForegroundColor Yellow
}

# 3. 移除插件目录或符号链接
if (Test-Path $TargetDir) {
    Remove-Item -Recurse -Force $TargetDir
    Write-Host "[OK] 已清理插件目录: $TargetDir" -ForegroundColor Green
}

# 4. 清理数据目录
$DataDir1 = Join-Path $HOME ".gemini\antigravity\sidecar_data\$PluginId"
if (Test-Path $DataDir1) { Remove-Item -Recurse -Force $DataDir1 }

$DataDir2 = Join-Path $HOME ".gemini\antigravity\plugin_data\$PluginId"
if (Test-Path $DataDir2) { Remove-Item -Recurse -Force $DataDir2 }

# 5. 从 config.json 中安全注销 plugins 与 sidecars 键（解析失败时绝不覆写；写无 BOM UTF-8）
$ConfigFile = Join-Path $HOME '.gemini\config\config.json'
if (Test-Path $ConfigFile) {
    try {
        $json = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $changed = $false
        if ($json.plugins -and $json.plugins.PSObject.Properties.Name -contains $PluginId) {
            $json.plugins.PSObject.Properties.Remove($PluginId)
            $changed = $true
        }
        if ($json.sidecars -and $json.sidecars.PSObject.Properties.Name -contains $SidecarKey) {
            $json.sidecars.PSObject.Properties.Remove($SidecarKey)
            $changed = $true
        }
        if ($changed) {
            $tmp = "$ConfigFile.tmp"
            $content = ($json | ConvertTo-Json -Depth 10) + "`n"
            [System.IO.File]::WriteAllText($tmp, $content, (New-Object System.Text.UTF8Encoding $false))
            Move-Item -Force $tmp $ConfigFile
            Write-Host "[OK] 已从 config.json 清理插件与 Sidecar 注册项。" -ForegroundColor Green
        }
    } catch {
        Write-Host "[WARN] config.json 解析失败，为保护原配置已跳过修改，请手动检查: $ConfigFile" -ForegroundColor Yellow
    }
}

Write-Host "🎉 卸载完成！请重启 Antigravity 客户端以生效。" -ForegroundColor Green

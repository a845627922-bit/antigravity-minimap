import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_ID = 'antigravity-minimap'


def load_module(name, rel_path):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cdp = load_module('minimap_cdp_bootstrap', 'compat/cdp_bootstrap.py')
manager = load_module('minimap_manager', 'manage.py')
installer = load_module('minimap_installer', 'install.py')


class MinimapCdpBootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.config_dir = self.home / '.gemini' / 'config'
        self.plugins_dir = self.config_dir / 'plugins'
        self.plugins_dir.mkdir(parents=True, exist_ok=True)
        self.plugin_target = self.plugins_dir / PLUGIN_ID
        self.config_file = self.config_dir / 'config.json'
        self.sidecar_data = self.home / '.gemini' / 'antigravity' / 'sidecar_data' / PLUGIN_ID
        self.plugin_data = self.home / '.gemini' / 'antigravity' / 'plugin_data' / PLUGIN_ID
        self.prefs_file = self.sidecar_data / 'engine' / 'data' / 'preferences.json'
        self.fake_source = self.home / 'repo-src'
        (self.fake_source / 'compat').mkdir(parents=True, exist_ok=True)
        (self.fake_source / 'compat' / 'cdp_bootstrap.py').write_text(
            (ROOT / 'compat' / 'cdp_bootstrap.py').read_text(encoding='utf-8'), encoding='utf-8'
        )
        (self.fake_source / 'plugin.json').write_text(json.dumps({'name': PLUGIN_ID}), encoding='utf-8')

    def test_install_from_target_dir_does_not_self_delete(self):
        self.plugin_target.mkdir(parents=True, exist_ok=True)
        (self.plugin_target / 'compat').mkdir(parents=True, exist_ok=True)
        (self.plugin_target / 'compat' / 'cdp_bootstrap.py').write_text(
            (ROOT / 'compat' / 'cdp_bootstrap.py').read_text(encoding='utf-8'), encoding='utf-8'
        )
        (self.plugin_target / 'plugin.json').write_text(json.dumps({'name': PLUGIN_ID}), encoding='utf-8')

        with patch.multiple(
            manager,
            SOURCE_DIR=self.plugin_target,
            HOME=self.home,
            CONFIG_DIR=self.config_dir,
            PLUGINS_DIR=self.plugins_dir,
            PLUGIN_TARGET=self.plugin_target,
            CONFIG_FILE=self.config_file,
            SIDECAR_DATA_DIR=self.sidecar_data,
            PLUGIN_DATA_DIR=self.plugin_data,
            PREFS_FILE=self.prefs_file,
        ):
            self.assertTrue(manager.install_plugin())
            self.assertTrue((self.plugin_target / 'plugin.json').is_file())
            self.assertIn(PLUGIN_ID, cdp._read_json(cdp.shared_paths(self.home)['consumers'], {})['plugins'])

    def test_manage_install_and_uninstall_preserve_other_cdp_consumers_and_clean_sidecars(self):
        other = self.plugins_dir / 'antigravity-pulse'
        other.mkdir(parents=True, exist_ok=True)
        (other / 'plugin.json').write_text(json.dumps({'name': 'antigravity-pulse'}), encoding='utf-8')
        cdp.ensure_cdp_bootstrap('antigravity-pulse', home=self.home, quiet=True)
        self.config_file.write_text(json.dumps({
            'plugins': {'antigravity-pulse': {'enabled': True}},
            'sidecars': {
                'antigravity-pulse/engine': {'enabled': True},
                f'{PLUGIN_ID}/engine': {'enabled': True},
            },
        }), encoding='utf-8')

        with patch.multiple(
            manager,
            SOURCE_DIR=self.fake_source,
            HOME=self.home,
            CONFIG_DIR=self.config_dir,
            PLUGINS_DIR=self.plugins_dir,
            PLUGIN_TARGET=self.plugin_target,
            CONFIG_FILE=self.config_file,
            SIDECAR_DATA_DIR=self.sidecar_data,
            PLUGIN_DATA_DIR=self.plugin_data,
            PREFS_FILE=self.prefs_file,
        ), patch.object(manager, 'kill_sidecar_processes', return_value=0):
            self.assertTrue(manager.install_plugin())
            paths = cdp.shared_paths(self.home)
            self.assertEqual(
                cdp._read_json(paths['consumers'], {})['plugins'],
                [PLUGIN_ID, 'antigravity-pulse'],
            )
            self.assertTrue(manager.uninstall_plugin(deep=True))
            self.assertEqual(cdp._read_json(paths['consumers'], {})['plugins'], ['antigravity-pulse'])
            self.assertTrue(paths['root'].exists())
            updated_cfg = json.loads(self.config_file.read_text(encoding='utf-8'))
            self.assertNotIn(PLUGIN_ID, updated_cfg.get('plugins', {}))
            self.assertNotIn(f'{PLUGIN_ID}/engine', updated_cfg.get('sidecars', {}))
            self.assertIn('antigravity-pulse', updated_cfg.get('plugins', {}))
            self.assertIn('antigravity-pulse/engine', updated_cfg.get('sidecars', {}))

    def test_one_line_installer_configures_cdp_bootstrap_with_timeout(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('antigravity-minimap-main/plugin.json', json.dumps({'name': PLUGIN_ID}))
            zf.writestr('antigravity-minimap-main/compat/cdp_bootstrap.py',
                        (ROOT / 'compat' / 'cdp_bootstrap.py').read_text(encoding='utf-8'))
        payload = buf.getvalue()
        captured_kwargs = {}

        class FakeResp:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, n=-1): return payload if n < 0 else payload[:n]

        def fake_urlopen(req, **kwargs):
            captured_kwargs.update(kwargs)
            return FakeResp()

        with patch.multiple(
            installer,
            HOME=self.home,
            CONFIG_DIR=self.config_dir,
            PLUGINS_DIR=self.plugins_dir,
            PLUGIN_TARGET=self.plugin_target,
            CONFIG_FILE=self.config_file,
        ), patch.object(installer.urllib.request, 'urlopen', side_effect=fake_urlopen):
            installer.main()

        self.assertEqual(captured_kwargs.get('timeout'), installer.DOWNLOAD_TIMEOUT_SEC)
        paths = cdp.shared_paths(self.home)
        self.assertIn(PLUGIN_ID, cdp._read_json(paths['consumers'], {})['plugins'])
        self.assertTrue(cdp._read_json(self.config_file, {})['plugins'][PLUGIN_ID]['enabled'])

    def test_installer_rejects_zip_slip_and_symlinks(self):
        self.plugin_target.mkdir(parents=True, exist_ok=True)
        sentinel = self.plugin_target / 'existing.txt'
        sentinel.write_text('keep-me', encoding='utf-8')

        # 1. Parent traversal Zip Slip
        buf_slip = io.BytesIO()
        with zipfile.ZipFile(buf_slip, 'w') as zf:
            zf.writestr('antigravity-minimap-main/../../pwned.txt', 'evil')
        with self.assertRaises(ValueError):
            installer.safe_extract_archive(buf_slip.getvalue(), self.plugin_target)
        self.assertFalse((self.home / '.gemini' / 'pwned.txt').exists())
        self.assertEqual(sentinel.read_text(encoding='utf-8'), 'keep-me')

        # 2. Absolute path entry
        buf_abs = io.BytesIO()
        with zipfile.ZipFile(buf_abs, 'w') as zf:
            zf.writestr('/tmp/pwned.txt', 'evil')
        with self.assertRaises(ValueError):
            installer.safe_extract_archive(buf_abs.getvalue(), self.plugin_target)

        # 3. Symlink entry
        buf_sym = io.BytesIO()
        with zipfile.ZipFile(buf_sym, 'w') as zf:
            zi = zipfile.ZipInfo('antigravity-minimap-main/evil_link')
            zi.create_system = 3
            zi.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(zi, '/etc/passwd')
        with self.assertRaises(ValueError):
            installer.safe_extract_archive(buf_sym.getvalue(), self.plugin_target)
        self.assertEqual(sentinel.read_text(encoding='utf-8'), 'keep-me')

    def test_corrupted_config_json_aborts_without_overwriting(self):
        broken_content = '{ "plugins": { broken_json '
        self.config_file.write_text(broken_content, encoding='utf-8')
        self.plugin_target.mkdir(parents=True, exist_ok=True)
        sentinel = self.plugin_target / 'keep.txt'
        sentinel.write_text('untouched', encoding='utf-8')

        # 1. install.py aborts BEFORE downloading or touching PLUGIN_TARGET when config.json is broken
        with patch.multiple(
            installer,
            HOME=self.home,
            CONFIG_DIR=self.config_dir,
            PLUGINS_DIR=self.plugins_dir,
            PLUGIN_TARGET=self.plugin_target,
            CONFIG_FILE=self.config_file,
        ), patch.object(installer.urllib.request, 'urlopen') as mock_urlopen:
            with self.assertRaises(SystemExit) as cm:
                installer.main()
            self.assertEqual(cm.exception.code, 1)
            mock_urlopen.assert_not_called()
        self.assertEqual(self.config_file.read_text(encoding='utf-8'), broken_content)
        self.assertEqual(sentinel.read_text(encoding='utf-8'), 'untouched')

        # 2. manage.py install / set_enabled / uninstall refuse to overwrite corrupted config.json
        with patch.multiple(
            manager,
            SOURCE_DIR=self.fake_source,
            HOME=self.home,
            CONFIG_DIR=self.config_dir,
            PLUGINS_DIR=self.plugins_dir,
            PLUGIN_TARGET=self.plugin_target,
            CONFIG_FILE=self.config_file,
            SIDECAR_DATA_DIR=self.sidecar_data,
            PLUGIN_DATA_DIR=self.plugin_data,
            PREFS_FILE=self.prefs_file,
        ), patch.object(manager, 'kill_sidecar_processes', return_value=0):
            self.assertFalse(manager.install_plugin())
            self.assertEqual(self.config_file.read_text(encoding='utf-8'), broken_content)
            self.assertFalse(manager.set_enabled(True))
            self.assertEqual(self.config_file.read_text(encoding='utf-8'), broken_content)
            self.assertFalse(manager.uninstall_plugin(deep=False))
            self.assertEqual(self.config_file.read_text(encoding='utf-8'), broken_content)

    def test_sidecar_tag_and_uninstaller_script_contracts(self):
        sidecar_cfg = json.loads((ROOT / 'sidecars' / 'engine' / 'sidecar.json').read_text(encoding='utf-8'))
        self.assertIn(f'--plugin-id={PLUGIN_ID}', sidecar_cfg.get('args', []))

        ps1_text = (ROOT / 'uninstall.ps1').read_text(encoding='utf-8')
        self.assertIn('--plugin-id=', ps1_text)
        self.assertIn("Get-Command py", ps1_text)
        self.assertIn('UTF8Encoding $false', ps1_text)
        self.assertNotIn('Set-Content $tmp -Encoding UTF8', ps1_text)

        sh_text = (ROOT / 'uninstall.sh').read_text(encoding='utf-8')
        self.assertIn('--plugin-id=', sh_text)
        self.assertIn('cd -P', sh_text)

    def test_macos_scripts_validate_numeric_port_and_syntax(self):
        self.assertIn('*[!0-9]*', cdp.MACOS_CDP_SCRIPT)
        self.assertIn('*[!0-9]*', cdp.MACOS_APPLESCRIPT)
        if sys.platform == 'darwin':
            # Verify generated shell script passes /bin/sh -n syntax check
            sh_res = subprocess.run(['/bin/sh', '-n'], input=cdp.MACOS_CDP_SCRIPT, text=True, capture_output=True)
            self.assertEqual(sh_res.returncode, 0, sh_res.stderr)

            # Verify AppleScript compiles cleanly via osacompile
            out_scpt = self.home / 'launcher.scpt'
            osa_res = subprocess.run(
                ['/usr/bin/osacompile', '-o', str(out_scpt), '-'],
                input=cdp.MACOS_APPLESCRIPT,
                text=True,
                capture_output=True,
            )
            self.assertEqual(osa_res.returncode, 0, osa_res.stderr)

    def test_inspect_cdp_status_rejects_malformed_ports(self):
        port_dir = self.home / 'Library' / 'Application Support' / 'Antigravity'
        port_dir.mkdir(parents=True, exist_ok=True)
        port_file = port_dir / 'DevToolsActivePort'
        for bad in ('80@evil.com\n', '99999\n', '0\n', '../123\n'):
            port_file.write_text(bad, encoding='utf-8')
            status = cdp.inspect_cdp_status(home=self.home, platform='darwin')
            self.assertIsNone(status['port'], f'malformed port {bad!r} should be rejected')

    def test_windows_roaming_and_local_port_candidates(self):
        roaming = self.home / 'AppData' / 'Roaming'
        local = self.home / 'AppData' / 'Local'
        self.assertEqual(
            cdp.active_port_candidates(home=self.home, platform='win32',
                                       env={'APPDATA': str(roaming), 'LOCALAPPDATA': str(local)}),
            [roaming / 'Antigravity' / 'DevToolsActivePort', local / 'Antigravity' / 'DevToolsActivePort'],
        )

    @unittest.skipUnless(sys.platform == 'win32', 'Windows shortcut patching integration test')
    def test_windows_shortcut_patching_and_restore(self):
        desktop = self.home / 'Desktop'
        desktop.mkdir(parents=True, exist_ok=True)
        fake_exe = self.home / 'Antigravity.exe'
        fake_exe.write_bytes(b'MZ')
        lnk = desktop / 'Antigravity.lnk'
        reg_key = f'HKCU:\\Software\\AntigravityMinimapCdpTest_{os.getpid()}'
        self.addCleanup(lambda: subprocess.run(
            ['powershell', '-NoProfile', '-Command', f"Remove-Item -Path '{reg_key}' -Recurse -Force -ErrorAction SilentlyContinue"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ))
        subprocess.run([
            'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
            f"$s = New-Object -ComObject WScript.Shell; $a = $s.CreateShortcut('{lnk}'); $a.TargetPath = '{fake_exe}'; $a.Arguments = ''; $a.Save()",
        ], check=True)
        paths = cdp.shared_paths(self.home)
        paths['root'].mkdir(parents=True, exist_ok=True)
        res = cdp._setup_windows(paths, live=True, search_roots=[desktop], run_reg_path=reg_key)
        self.assertEqual(res['shortcutsUpdated'], 1)
        args = subprocess.check_output([
            'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
            f"(New-Object -ComObject WScript.Shell).CreateShortcut('{lnk}').Arguments",
        ], text=True).strip()
        self.assertEqual(args, cdp.CDP_ARGS)
        cdp._restore_windows(paths, live=True, run_reg_path=reg_key)
        restored = subprocess.check_output([
            'powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
            f"(New-Object -ComObject WScript.Shell).CreateShortcut('{lnk}').Arguments",
        ], text=True).strip()
        self.assertEqual(restored, '')


if __name__ == '__main__':
    unittest.main()

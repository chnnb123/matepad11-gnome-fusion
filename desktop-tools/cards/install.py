#!/usr/bin/python3
"""Run only after the isolated tests pass, from their private project directory."""
from pathlib import Path
import datetime
import hashlib
import json
import os
import shutil
import tempfile
from gi.repository import Gio

os.umask(0o077)
uuid = 'matepad-overview-cards@local'
src = Path(__file__).resolve().parent
shell = Path.home() / '.local/share/gnome-shell'
dest = shell / 'extensions' / uuid
if dest.exists() or dest.is_symlink():
    raise SystemExit('Existing extension left untouched')
settings = Gio.Settings.new('org.gnome.shell')
key = 'enabled-extensions'
before = settings.get_strv(key)
if (uuid in before or uuid in settings.get_strv('disabled-extensions') or
        settings.get_boolean('disable-user-extensions') or not settings.is_writable(key) or
        'matepad-panel-icons@local' not in before):
    raise SystemExit('Unexpected extension settings, installation cancelled')

files = ['metadata.json', 'extension.js', 'grid.js']
def hashes(directory):
    return {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in files}

# 已停用的实验功能。只有隔离测试通过且运行文件逐个匹配时才允许继续。
manifest = hashes(src / uuid)
passed = [path.parent for path in src.glob('run.*/home/result') if path.read_text() == 'PASS' and
          hashes(path.parent.parent / 'data/gnome-shell/extensions' / uuid) == manifest]
if not passed:
    raise SystemExit('Missing successful test with matching source')
backup = Path.home() / '.local/state/matepad-overview-cards' / datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
backup.mkdir(parents=True)
(backup / 'before.json').write_text(json.dumps({
    key: before,
    'disabled-extensions': settings.get_strv('disabled-extensions'),
    'disable-user-extensions': settings.get_boolean('disable-user-extensions'),
}, indent=2) + '\n')
(backup / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
for name in ['rollback.py', 'README.md']:
    shutil.copyfile(src / name, backup / name)
print('Backup', backup, flush=True)
with tempfile.TemporaryDirectory(dir=shell) as folder:
    staging = Path(folder) / uuid
    staging.mkdir()
    for name in files:
        shutil.copyfile(src / uuid / name, staging / name)
    if hashes(staging) != manifest or dest.exists() or dest.is_symlink():
        raise SystemExit('Staging or destination changed')
    staging.rename(dest)
if settings.get_strv(key) != before or not settings.set_strv(key, before + [uuid]):
    raise SystemExit('Files installed but settings changed or refused, verify manually')
Gio.Settings.sync()
if settings.get_strv(key) != before + [uuid] or hashes(dest) != manifest:
    raise SystemExit('Post-install verification failed')
print('Verified', dest, len(before), 'previous entries in order, plus', uuid)
print('SHA256', manifest)

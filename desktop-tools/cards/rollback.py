#!/usr/bin/python3
"""Remove only our UUID and leave later user changes intact."""
from gi.repository import Gio

uuid = 'matepad-overview-cards@local'
settings = Gio.Settings.new('org.gnome.shell')
key = 'enabled-extensions'
before = settings.get_strv(key)
# 只移除当前扩展，不整表恢复，以保留后来启用的其他扩展。
after = [item for item in before if item != uuid]
if before != after:
    if settings.get_strv(key) != before or not settings.set_strv(key, after):
        raise SystemExit('Settings changed or write refused. Retry.')
    Gio.Settings.sync()
if uuid in settings.get_strv(key):
    raise SystemExit('Disable failed')
print('Disabled', uuid)

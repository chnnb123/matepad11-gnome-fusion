import ctypes as C
import os
import pathlib
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib

# 只由隔离脚本启动，不要在真实桌面直接运行或用 -O 关闭断言。
root = pathlib.Path.home()
assert root.parent.parent == pathlib.Path.cwd()
assert os.environ['DBUS_SYSTEM_BUS_ADDRESS'] == os.environ['DBUS_SESSION_BUS_ADDRESS']
assert os.environ['XAUTHORITY'].startswith(str(root.parent))
x = C.CDLL('libX11.so.6')
xt = C.CDLL('libXtst.so.6')
x.XOpenDisplay.restype = C.c_void_p
display = C.c_void_p(x.XOpenDisplay(None))
assert display.value
windows = []

def closed(window, event):
    print('GTK delete-event received', window.get_title(), flush=True)
    if not (root / 'vetoed').exists():
        (root / 'vetoed').write_text(window.get_title())
        return True
    return False

for i in range(6):
    win = Gtk.Window(title='CardsTest-' + str(i))
    win.set_default_size(690 - 55 * i, 320 + 36 * i)
    win.set_skip_taskbar_hint(i == 5)
    win.connect('delete-event', closed)
    win.show_all()
    windows.append(win)

def tick():
    if (root / 'single').exists():
        (root / 'single').unlink()
        for win in windows[2:]:
            win.destroy()
    click = root / 'click'
    if click.exists():
        a, b = map(int, click.read_text().split())
        click.unlink()
        print('Xvfb click', a, b, flush=True)
        xt.XTestFakeMotionEvent(display, 0, a, b, 0)
        xt.XTestFakeButtonEvent(display, 1, 1, 100)
        xt.XTestFakeButtonEvent(display, 1, 0, 70)
        x.XFlush(display)
    if (root / 'result').exists():
        Gtk.main_quit()
        return False
    return True

GLib.timeout_add(50, tick)
Gtk.main()
result = (root / 'result').read_text()
print(result)
assert result == 'PASS'

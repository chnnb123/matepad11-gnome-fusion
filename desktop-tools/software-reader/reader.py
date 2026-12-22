#!/usr/bin/python3
import sys,os,json,pathlib,threading,subprocess,time,gi
gi.require_version('Gtk','4.0')
from gi.repository import Gtk,GLib,Pango
root=pathlib.Path(__file__).resolve().parent
data=sys.stdin.read().split('\x1f',2)
if len(data)!=3:sys.exit(2)
title,uid,original=data
source=uid.split('|')[1] if '|' in uid else ''
Gtk.init()
GLib.set_application_name("中文阅读")
loop=GLib.MainLoop()
window=Gtk.Window(title=title+" · 中文阅读",default_width=570,default_height=580)
main=Gtk.Box(orientation=Gtk.Orientation.VERTICAL,spacing=12)
for side in ['start','end','top','bottom']:getattr(main,'set_margin_'+side)(16)
window.set_child(main)
name=Gtk.Label(label=title,ellipsize=Pango.EllipsizeMode.END,xalign=0)
name.add_css_class("title-2")
main.append(name)
if source:main.append(Gtk.Label(label=source,ellipsize=Pango.EllipsizeMode.END,xalign=0))
bar=Gtk.Box(spacing=10)
main.append(bar)
stack=Gtk.Stack(vexpand=True,hexpand=True)
def page(title,text):
 scroll=Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER)
 label=Gtk.Label(label=text,wrap=True,wrap_mode=Pango.WrapMode.WORD_CHAR,selectable=True,xalign=0,yalign=0,margin_end=10,margin_bottom=12)
 label.add_css_class('body')
 scroll.set_child(label)
 stack.add_titled(scroll,title,title)
 return label
translated=page("中文（机译）","正在加载离线模型…")
page("原文",original)
bar.append(Gtk.StackSwitcher(stack=stack,height_request=44))
spinner=Gtk.Spinner(spinning=True)
bar.append(spinner)
main.append(stack)
status=Gtk.Label(label="仅在本机处理，可随时查看原文。",xalign=0,wrap=True)
status.add_css_class('dim-label')
main.append(status)
retry=Gtk.Button(label="重试",visible=False,height_request=44)
main.append(retry)
stopped=threading.Event()
proc=None
def close(*args):
 stopped.set()
 if proc and proc.poll() is None:proc.terminate()
 loop.quit()
 return False
window.connect("close-request",close)
def display(kind,text):
 if stopped.is_set():return False
 if kind in ('done','part'):translated.set_text(text)
 if kind=='part':status.set_text("正在离线翻译…")
 else:
  spinner.stop()
  if kind=='error':
   status.set_text(text);retry.set_visible(True)
   if translated.get_text().startswith('正在加载'):translated.set_text('请切换到原文查看。')
  else:status.set_text("离线机译仅供参考，准确内容请查看原文。")
 return False
# 推理在子进程中完成，回到 GTK 主循环后才更新控件。
def worker():
 global proc
 try:
  proc=subprocess.Popen(['/usr/bin/python3','-IB',str(root/'engine.py')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
  if stopped.is_set():proc.terminate();proc.wait();return
  proc.stdin.write(json.dumps(data,ensure_ascii=False));proc.stdin.close()
  last=None
  for row in proc.stdout:
   last,text=json.loads(row);GLib.idle_add(display,last,text)
  proc.wait()
  if last not in ('done','error'):raise RuntimeError()
 except Exception:
  GLib.idle_add(display,'error','本次翻译未完成，请稍后重试。')
def start(*args):
 retry.set_visible(False);spinner.start()
 translated.set_text('正在加载离线模型…')
 threading.Thread(target=worker,daemon=True).start()
 return False
retry.connect('clicked',start)
window.present()
GLib.idle_add(start)
loop.run()

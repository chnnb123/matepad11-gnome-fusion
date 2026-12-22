#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$(readlink -f "$0")")"
# 从配套备份目录执行。先还原入口，等现有进程退出后再移动资源。
python3 -IB ./deploy.py restore
(cd "$HOME"; sha256sum --check "$OLDPWD/before")
echo '已原样还原四个入口。正在运行的商店将在自然退出后恢复。'
if pgrep -u "$USER" -x gnome-software >/dev/null || pgrep -u "$USER" -f '^/usr/bin/python3 -IB .*/matepad-software-zh/.*(reader|engine).py' >/dev/null; then
 echo '商店或阅读器仍在运行，保留其文件。关闭后再次执行此脚本可收起资源。'
else
 for path in "$HOME/.local/share/matepad-software-zh" "$HOME/.cache/matepad-software-zh";do
  if test -d "$path" && ! test -L "$path";then
   if [[ "$path" = "$HOME/.local/share/"* ]];then dest=disabled-reader;else dest=disabled-cache;fi
   test ! -e "$dest";mv -T "$path" "$dest"
  fi
 done
fi
